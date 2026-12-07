/**
 * The real client over real HTTP against a stand-in harness-control served at the relay path. The real door relay
 * is tested in harness-control (`test_hc2264_door_hc_relay.py`); this pins what the client puts on the wire and
 * how it reads the answers, including the role refusal and the intent round trip.
 */
import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHcAdminApi, createHcUserApi, type ConnectionId, type HcAdminApi, type HcUserApi } from '../src/client/hc-api.ts'
import { ORG_ID, StubHc } from './stub-hc.client.ts'

const RELAY = '/_frontdoor/hc'
const CANARY = 'ghp_http_canary_0000'

let server: Server
let stub: StubHc
let base: string
const bodies: string[] = []

/** Listen on a free port in 39000-39999 (the range this box reserves for specs). */
async function listen(target: Server): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = 39000 + Math.floor(Math.random() * 1000)
    const bound = await new Promise<boolean>((resolve) => {
      target.once('error', () => resolve(false))
      target.listen(port, '127.0.0.1', () => resolve(true))
    })
    if (bound) return port
  }
  throw new Error('no free port in 39000-39999')
}

beforeEach(async () => {
  stub = new StubHc()
  bodies.length = 0
  server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.on('end', () => {
      const url = request.url ?? '/'
      if (!url.startsWith(`${RELAY}/`)) {
        response.writeHead(404).end()
        return
      }
      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(request.headers)) if (typeof value === 'string') headers[key] = value
      const answer = stub.handle({ method: request.method ?? 'GET', url: url.slice(RELAY.length), headers, body })
      bodies.push(answer.body)
      response.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.status === 204 ? undefined : answer.body)
    })
  })
  base = `http://127.0.0.1:${await listen(server)}${RELAY}`
})

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
})

function admin(): HcAdminApi {
  return createHcAdminApi(base, (input, init) => fetch(input, init), () => ORG_ID, () => undefined)
}

function user(): HcUserApi {
  return createHcUserApi(base, (input, init) => fetch(input, init), () => ORG_ID, () => undefined)
}

describe('connection APIs over HTTP through the relay path', () => {
  it('lets a member read org connections with can_manage false and refuses the member\'s write with 403 admin_required', async () => {
    stub.role = 'member'
    const row = stub.seed({ label: 'GitHub (org)' })
    const list = await admin().list({ scope: 'org' })
    expect(list.can_manage).toBe(false)
    expect(list.connections.map(connection => connection.label)).toEqual(['GitHub (org)'])
    await expect(admin().create({ scope: 'org', service_type: 'github', kind: 'bearer_token', label: 'x', match: {}, config: {}, policy: {} }))
      .rejects.toMatchObject({ status: 403, code: 'admin_required' })
    await expect(admin().rotateSecret(row.id as ConnectionId, { token: CANARY })).rejects.toMatchObject({ status: 403, code: 'admin_required' })
    await expect(admin().usage(row.id as ConnectionId)).rejects.toMatchObject({ status: 403, code: 'admin_required' })
    expect(stub.intents.size).toBe(0)
  })

  it('holds an admin create as an intent, applies it only on confirmation, and never returns the secret', async () => {
    const outcome = await admin().create({ scope: 'org', service_type: 'github', kind: 'bearer_token', label: 'Acme', match: { host: 'github.com' }, config: {}, policy: { read_only: true, enforced: false }, visibility: 'all', secret: { token: CANARY } })
    if (outcome.kind !== 'intent') throw new Error('expected an intent')
    expect(stub.rows).toHaveLength(0)
    expect((await admin().intent(outcome.intent.intent_id)).status).toBe('pending')
    stub.confirm(outcome.intent.intent_id)
    const confirmed = await admin().intent(outcome.intent.intent_id)
    expect(confirmed).toMatchObject({ status: 'confirmed', result: { http_status: 201, warnings: [] } })
    const [created] = (await admin().list({ scope: 'org' })).connections
    expect(created).toMatchObject({ label: 'Acme', has_secret: true })
    await admin().test(created!.id)
    expect(bodies.join('\n')).not.toContain(CANARY)
  })

  it('refuses a sixth open intent with 429, and answers 410 for an intent lost on restart', async () => {
    const row = stub.seed({ label: 'GitHub (org)' })
    const held: string[] = []
    for (let index = 0; index < 5; index++) {
      const outcome = await admin().rotateSecret(row.id as ConnectionId, { token: CANARY })
      if (outcome.kind === 'intent') held.push(outcome.intent.intent_id)
    }
    expect(held).toHaveLength(5)
    await expect(admin().remove(row.id as ConnectionId)).rejects.toMatchObject({ status: 429, code: 'too_many_intents' })
    stub.restart()
    await expect(admin().intent(held[0]!)).rejects.toMatchObject({ status: 410, code: 'intent_lost_on_restart' })
    expect(stub.secrets.get(row.id)).toEqual({ token: 'seeded-secret' })
  })

  it('refuses a stale tab\'s write with 409 organization_mismatch', async () => {
    const stale = createHcAdminApi(base, (input, init) => fetch(input, init), () => '8', () => undefined)
    await expect(stale.remove(1 as ConnectionId)).rejects.toMatchObject({ status: 409, code: 'organization_mismatch' })
  })

  it('reaches the user routes and the intent read for a personal connection', async () => {
    const outcome = await user().create({ service_type: 'github', kind: 'bearer_token', label: 'mine', match: {}, config: {}, policy: { read_only: false }, secret: { token: CANARY } })
    if (outcome.kind !== 'intent') throw new Error('expected an intent')
    stub.confirm(outcome.intent.intent_id)
    expect((await user().list()).map(row => [row.label, row.source, row.editable])).toEqual([['mine', 'mine', true]])
    expect((await user().effective('github', '')).winner?.label).toBe('mine')
    expect(await user().usage()).toEqual([])
    await expect(user().intent('missing')).rejects.toMatchObject({ status: 404, code: 'intent_not_found' })
    expect(bodies.join('\n')).not.toContain(CANARY)
  })
})
