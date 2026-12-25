import { createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostKey } from '../src/assertion.ts'
import { openYes, signQuestion, VIEW_CHECK_PATH, viewCheck, type ViewObject } from '../src/view-check.ts'
import type { ViewPrincipal } from '../src/view-principal.ts'

const HOST_KEY: HostKey = { organizationId: '5', generation: 3, key: Buffer.from(Array.from({ length: 32 }, (_, index) => index)) }
const VIEW: ViewPrincipal = { kind: 'tenant-view', tenantId: '5', viewId: 'v_1', adminId: '12', personId: '34' }
const SESSION: ViewObject = { kind: 'session', id: 's-1' }

const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

/** harness-control's side, written from its contract and not from this package. */
function yesText(payload: object, key = HOST_KEY.key): string {
  const segment = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `v1.${segment}.${createHmac('sha256', key).update(`workain-view-yes/v1\n${segment}`).digest('base64url')}`
}

type Asked = Record<string, unknown> & { readonly nonce: string }

/** An HTTP server that answers with what `reply` makes of the question; `undefined` never answers. */
async function hc(reply: (asked: Asked) => { status?: number; body: string; headers?: Record<string, string> } | undefined) {
  const seen: { path: string | undefined; header: string; body: string }[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk.toString() })
    request.on('end', () => {
      seen.push({ path: request.url, header: String(request.headers['x-workain-host-auth']), body })
      const answer = reply(JSON.parse(body) as Asked)
      if (answer !== undefined) response.writeHead(answer.status ?? 200, answer.headers).end(answer.body)
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  cleanups.push(() => { server.closeAllConnections(); server.close() })
  const refusals: string[] = []
  const lifetime = new AbortController()
  const check = viewCheck({
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/prefix/`,
    hostKey: HOST_KEY, timeoutMs: 300, signal: lifetime.signal, onRefusal: (cause) => { refusals.push(cause) },
  })
  return { check, seen, refusals, lifetime }
}
const good = (asked: Asked, more: object = {}) => ({ ...asked, ws: 5, hgen: 3, iat: 100, exp: 110, confirm_by: 3700, ...more })

describe('the test vectors shared with harness-control', () => {
  it('signs the question', () => {
    expect(signQuestion(HOST_KEY, '{"v":1}', 1766620800)).toBe('v1.5.3.1766620800.7pvaf12dL3Z1cQadIQQus8m8uAXcvC42FyHxyFMw0nE')
  })

  it('opens the yes', () => {
    const yes = 'v1.eyJub25jZSI6Im4iLCJ2IjoxLCJ2aWV3Ijoidl8xIn0.RmvWYUVwbmocqM8OyPxENY5UTpqigoGzZqJmFY7tMwc'
    expect(openYes(HOST_KEY, yes)).toEqual({ v: 1, view: 'v_1', nonce: 'n' })
    expect(openYes({ ...HOST_KEY, key: Buffer.alloc(32) }, yes)).toBeUndefined()
    for (const broken of [yes.replace('v1', 'v2'), `${yes}.x`, yes.slice(0, -1), 'v1']) expect(openYes(HOST_KEY, broken)).toBeUndefined()
  })
})

describe('a question', () => {
  it('names the view, both people and one object, signed, with a new random value each time', async () => {
    const { check, seen } = await hc(asked => ({ body: JSON.stringify({ yes: yesText(good(asked)) }) }))
    expect(await check(VIEW, SESSION)).toEqual({ seconds: 10, confirmBy: 3700, sessions: [] })
    await check(VIEW, SESSION)
    const [first, second] = seen.map(({ body }) => JSON.parse(body) as Asked)
    expect(first).toEqual({ v: 1, nonce: first!.nonce, view: 'v_1', admin: 12, person: 34, object: { kind: 'session', id: 's-1' } })
    expect(first!.nonce.length).toBeGreaterThanOrEqual(16)
    expect(second!.nonce).not.toBe(first!.nonce)
    expect(seen[0]!.path).toBe(`/prefix${VIEW_CHECK_PATH}`)
    const [, ws, hgen, ts, mac] = seen[0]!.header.split('.')
    const message = `workain-view-check/v1\n${ws}\n${hgen}\n${ts}\n${createHash('sha256').update(seen[0]!.body).digest('hex')}`
    expect(mac).toBe(createHmac('sha256', HOST_KEY.key).update(message).digest('base64url'))
  })

  it('returns the sessions of a list', async () => {
    const { check } = await hc(asked => ({ body: JSON.stringify({ yes: yesText(good(asked, { sessions: ['a', 'b'], truncated: false, exp: 104 })) }) }))
    expect(await check(VIEW, { kind: 'list', id: null })).toEqual({ seconds: 4, confirmBy: 3700, sessions: ['a', 'b'] })
  })
})

describe('what is not a yes', () => {
  it('a yes that was given before', async () => {
    let old: string | undefined
    const { check, refusals } = await hc(asked => ({ body: old ??= JSON.stringify({ yes: yesText(good(asked)) }) }))
    expect(await check(VIEW, SESSION)).toBeDefined()
    expect(await check(VIEW, SESSION)).toBeUndefined()
    expect(refusals).toEqual(['the answer is for another question'])
  })

  it.each([
    ['another session', { object: { kind: 'session', id: 's-2' } }],
    ['another kind of object', { object: { kind: 'search', id: 's-1' } }],
    ['another view', { view: 'v_2' }],
    ['another admin', { admin: 13 }],
    ['another person', { person: 35 }],
    ['another organization', { ws: 6 }],
    ['another launch', { hgen: 2 }],
  ])('a yes for %s', async (_name, change) => {
    const { check, refusals } = await hc(asked => ({ body: JSON.stringify({ yes: yesText(good(asked, change)) }) }))
    expect(await check(VIEW, SESSION)).toBeUndefined()
    expect(refusals).toEqual(['the answer is for another question'])
  })

  it('a yes signed with the key of another Host', async () => {
    const { check, refusals } = await hc(asked => ({ body: JSON.stringify({ yes: yesText(good(asked), Buffer.alloc(32, 9)) }) }))
    expect(await check(VIEW, SESSION)).toBeUndefined()
    expect(refusals).toEqual(['the answer is not signed for this Host launch'])
  })

  it.each([[403, 'no'], [404, 'no'], [409, 'no'], [400, undefined], [401, undefined], [500, undefined], [503, undefined]])(
    'status %i, which means %s', async (status, expected) => {
      const { check, refusals } = await hc(asked => ({ status, body: JSON.stringify({ yes: yesText(good(asked)) }) }))
      expect(await check(VIEW, SESSION)).toBe(expected)
      expect(refusals).toEqual([`HTTP ${status}`])
    })

  it('an answer that is not the contract, a redirect, silence, or a Host that stops', async () => {
    let body = 'no json'
    const broken = await hc(() => ({ body }))
    expect(await broken.check(VIEW, SESSION)).toBeUndefined()
    body = '{}'
    expect(await broken.check(VIEW, SESSION)).toBeUndefined()
    body = JSON.stringify({ yes: yesText({ v: 1 }) })
    expect(await broken.check(VIEW, SESSION)).toBeUndefined()
    const moved = await hc(() => ({ status: 307, body: '', headers: { location: 'http://127.0.0.1:1/' } }))
    expect(await moved.check(VIEW, SESSION)).toBeUndefined()
    const silent = await hc(() => undefined)
    expect(await silent.check(VIEW, SESSION)).toBeUndefined()
    expect(silent.refusals).toEqual(['TimeoutError'])
    silent.lifetime.abort('stopped')
    expect(await silent.check(VIEW, SESSION)).toBeUndefined()
    expect(silent.refusals).toEqual(['TimeoutError', 'unknown'])
  })
})
