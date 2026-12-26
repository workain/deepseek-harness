import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostKey } from '../src/assertion.ts'
import { FULL_ACCESS_PATH, FULL_ACCESS_QUESTION, FULL_ACCESS_YES, fullAccessAuthority } from '../src/full-access.ts'
import { openYes, signQuestion } from '../src/view-check.ts'

const HOST_KEY: HostKey = { organizationId: '5', generation: 3, key: Buffer.from(Array.from({ length: 32 }, (_, index) => index)) }
const GRANT = { subjectId: '1', displayName: 'Ann', sessionId: 's-1' }

const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

/** harness-control's side, written from its contract and not from this package. */
function yesText(payload: object, { key = HOST_KEY.key, prefix = 'workain-full-access-yes/v1\n' } = {}): string {
  const segment = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return JSON.stringify({ yes: `v1.${segment}.${createHmac('sha256', key).update(prefix + segment).digest('base64url')}` })
}

type Asked = Record<string, unknown>
const good = (asked: Asked, more: object = {}) => ({ ...asked, ws: 5, hgen: 3, ...more })

/** An HTTP server that answers with what `reply` makes of the question; `undefined` never answers. */
async function hc(reply: (asked: Asked) => { status?: number; body: string } | undefined) {
  const seen: { path: string | undefined; header: string; body: string }[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk.toString() })
    request.on('end', () => {
      seen.push({ path: request.url, header: String(request.headers['x-workain-host-auth']), body })
      const answer = reply(JSON.parse(body) as Asked)
      if (answer !== undefined) response.writeHead(answer.status ?? 200).end(answer.body)
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  cleanups.push(() => { server.closeAllConnections(); server.close() })
  const refusals: string[] = []
  const lifetime = new AbortController()
  const authority = fullAccessAuthority({
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/prefix/`,
    hostKey: HOST_KEY, timeoutMs: 300, signal: lifetime.signal, onRefusal: (cause) => { refusals.push(cause) },
  })
  return { authority, seen, refusals, lifetime }
}

describe('a question about a start of full access', () => {
  it('names the person, the session and the start, signed for this purpose', async () => {
    const { authority, seen } = await hc(asked => ({ body: yesText(good(asked)) }))
    expect(await authority.request(GRANT, { kind: 'turned-on' })).toBe(true)
    expect(await authority.request({ ...GRANT, sessionId: 'c-1' }, { kind: 'child', parentSessionId: 's-1' })).toBe(true)
    const [first, second] = seen.map(({ body }) => JSON.parse(body) as Asked)
    expect(first).toEqual({ v: 1, nonce: expect.any(String) as string, person: 1, session: 's-1', start: 'turned-on', parent: null })
    expect(second).toEqual({ v: 1, nonce: expect.any(String) as string, person: 1, session: 'c-1', start: 'child', parent: 's-1' })
    expect(second!.nonce).not.toBe(first!.nonce)
    expect(seen[0]!.path).toBe(`/prefix${FULL_ACCESS_PATH}`)
    const seconds = Number(seen[0]!.header.split('.')[3])
    expect(seen[0]!.header).toBe(signQuestion(HOST_KEY, seen[0]!.body, seconds, 'workain-full-access-start/v1\n'))
    expect(seen[0]!.header).not.toBe(signQuestion(HOST_KEY, seen[0]!.body, seconds))
  })
})

describe('the test vectors shared with harness-control', () => {
  it('signs the question and opens the yes', () => {
    expect(signQuestion(HOST_KEY, '{"v":1}', 1766620800, FULL_ACCESS_QUESTION)).toBe('v1.5.3.1766620800.dz9eoX0WfR-d8xf0JW4nhhXfRmOF1y5LUFjNUtAASaw')
    expect(openYes(HOST_KEY, 'v1.eyJub25jZSI6Im4iLCJ2IjoxfQ.4NG9ZApY784nuE8UWV6urPVnGFVW7cO4C_Pm_qKoKHw', FULL_ACCESS_YES)).toEqual({ v: 1, nonce: 'n' })
  })
})

describe('what is not a yes', () => {
  it('a yes that was given before', async () => {
    let old: string | undefined
    const { authority, refusals } = await hc(asked => ({ body: old ??= yesText(good(asked)) }))
    expect(await authority.request(GRANT, { kind: 'turned-on' })).toBe(true)
    expect(await authority.request(GRANT, { kind: 'turned-on' })).toBe(false)
    expect(refusals).toEqual(['the answer is for another question'])
  })

  it.each([
    ['another organization', { ws: 6 }], ['another launch', { hgen: 4 }], ['another session', { session: 's-2' }],
    ['another person', { person: 2 }], ['another start', { start: 'reopened' }], ['another parent', { parent: 'p' }], ['no person', { person: undefined }],
  ])('a yes for %s', async (_name, more) => {
    const { authority } = await hc(asked => ({ body: yesText(good(asked, more)) }))
    expect(await authority.request(GRANT, { kind: 'turned-on' })).toBe(false)
  })

  it.each([
    ['another key', { key: Buffer.alloc(32) }], ['a yes to a view', { prefix: 'workain-view-yes/v1\n' }],
  ])('one signed with %s', async (_name, signing) => {
    const { authority } = await hc(asked => ({ body: yesText(good(asked), signing) }))
    expect(await authority.request(GRANT, { kind: 'turned-on' })).toBe(false)
  })

  it.each([403, 401, 500, 503])('HTTP %i, even with a signed yes', async (status) => {
    const { authority, refusals } = await hc(asked => ({ status, body: yesText(good(asked)) }))
    expect(await authority.request(GRANT, { kind: 'turned-on' })).toBe(false)
    expect(refusals).toEqual([`HTTP ${status}`])
  })

  it('no JSON, no answer in time, and no answer because the plugin stopped', async () => {
    expect(await (await hc(() => ({ body: '<html>' }))).authority.request(GRANT, { kind: 'turned-on' })).toBe(false)
    const silent = await hc(() => undefined)
    expect(await silent.authority.request(GRANT, { kind: 'turned-on' })).toBe(false)
    expect(silent.refusals).toEqual(['TimeoutError'])
    silent.lifetime.abort()
    expect(await silent.authority.request(GRANT, { kind: 'turned-on' })).toBe(false)
  })
})
