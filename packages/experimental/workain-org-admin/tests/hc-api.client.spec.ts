// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { createHcAdminApi, errorOf, exactOrigin, HcApiError, relayBase, renderedOrganization, trustedHcOrigin, type ConnectionId } from '../src/client/hc-api.ts'

type Call = { url: string; init: RequestInit }

function recorder(status: number, body: string | null): { calls: Call[]; fetch: (url: string, init: RequestInit) => Promise<Response> } {
  const calls: Call[] = []
  return { calls, fetch: async (url, init) => { calls.push({ url, init }); return new Response(body, { status }) } }
}

afterEach(() => { document.body.innerHTML = '' })

describe('hc client transport', () => {
  it('reads with the session cookie and no body, and names the rendered organization when known', async () => {
    const { calls, fetch } = recorder(200, '{"connections":[],"can_manage":true}')
    await createHcAdminApi('https://dsh.test/_frontdoor/hc', fetch, () => '7', () => undefined).list({ scope: 'org' })
    expect(calls[0]!.url).toBe('https://dsh.test/_frontdoor/hc/api/connections?scope=org')
    expect(calls[0]!.init).toEqual({ method: 'GET', credentials: 'same-origin', headers: { 'accept': 'application/json', 'X-Workain-Expected-Workspace': '7' } })
  })

  it('sends every write as JSON, with an empty object when there is nothing else, and no organization header when unknown', async () => {
    const { calls, fetch } = recorder(204, null)
    const outcome = await createHcAdminApi('https://dsh.test/_frontdoor/hc', fetch, () => undefined, () => undefined).remove(12 as ConnectionId)
    expect(outcome).toEqual({ kind: 'done', warnings: [] })
    expect(calls[0]!.init).toEqual({ method: 'DELETE', credentials: 'same-origin', headers: { 'accept': 'application/json', 'content-type': 'application/json' }, body: '{}' })
  })

  it('returns a held write as an intent, and refuses a 202 that names none', async () => {
    const intent = { intent_id: 'Qm9', status: 'pending', expires_at: 'x', summary: ['Delete it.'], confirm_path: '/c' }
    const held = await createHcAdminApi('https://d', recorder(202, JSON.stringify({ intent })).fetch, () => undefined, () => undefined).remove(1 as ConnectionId)
    expect(held).toEqual({ kind: 'intent', intent })
    await expect(createHcAdminApi('https://d', recorder(202, '{}').fetch, () => undefined, () => undefined).remove(1 as ConnectionId))
      .rejects.toMatchObject({ status: 202, code: 'intent_missing' })
  })

  it('carries a done write\'s warnings', async () => {
    const warnings = [{ code: 'broad_wildcard', message: 'wide' }]
    const api = createHcAdminApi('https://d', recorder(200, JSON.stringify({ connection: {}, warnings })).fetch, () => undefined, () => undefined)
    expect(await api.update(1 as ConnectionId, { state: 'disabled' })).toEqual({ kind: 'done', warnings })
  })

  it('reports an unreachable door as status 0', async () => {
    const api = createHcAdminApi('https://d', async () => { throw new TypeError('network') }, () => undefined, () => undefined)
    await expect(api.catalog()).rejects.toMatchObject({ status: 0, code: 'unreachable' })
  })

  it('reads harness-control\'s error fields, FastAPI\'s plain detail, and a body with neither', () => {
    expect(errorOf(409, { detail: { code: 'duplicate_label', message: 'taken' } })).toMatchObject({ status: 409, code: 'duplicate_label', message: 'taken' })
    expect(errorOf(401, { detail: 'Not authenticated' })).toMatchObject({ code: 'http_401', message: 'Not authenticated' })
    expect(errorOf(502, undefined)).toMatchObject({ code: 'http_502', message: 'harness-control answered 502' })
    expect(errorOf(500, { detail: { code: 1 } })).toBeInstanceOf(HcApiError)
  })

  it('treats a non-JSON error page by its status', async () => {
    const api = createHcAdminApi('https://d', recorder(503, '<html>down</html>').fetch, () => undefined, () => undefined)
    await expect(api.catalog()).rejects.toMatchObject({ status: 503, code: 'http_503' })
  })
})

describe('relay and organization', () => {
  it('resolves the relay under a mount path', () => {
    expect(relayBase('https://dsh.test/app/', '/_frontdoor/hc')).toBe('https://dsh.test/_frontdoor/hc')
    expect(relayBase('https://dsh.test/', '/_frontdoor/hc/')).toBe('https://dsh.test/_frontdoor/hc')
  })

  it('reads the organization from the door badge only when it is an integer', () => {
    expect(renderedOrganization(document)).toBeUndefined()
    document.body.innerHTML = '<div id="__hc_door_id" data-hc-ws="12"></div>'
    expect(renderedOrganization(document)).toBe('12')
    document.body.innerHTML = '<div id="__hc_door_id" data-hc-ws="1 2"></div>'
    expect(renderedOrganization(document)).toBeUndefined()
    document.body.innerHTML = '<div id="__hc_door_id"></div>'
    expect(renderedOrganization(document)).toBeUndefined()
  })
})

describe('trusted harness-control origin', () => {
  it('accepts only a bare http(s) origin', () => {
    expect(exactOrigin('https://app.example.test')).toBe('https://app.example.test')
    expect(exactOrigin('https://APP.example.test:443/')).toBe('https://app.example.test')
    expect(exactOrigin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
    for (const value of [undefined, null, '', 'app.example.test', 'javascript:alert(1)', 'ftp://app.example.test',
      'https://app.example.test/login', 'https://app.example.test/?x=1', 'https://app.example.test/#x', 'https://u:p@app.example.test']) {
      expect(exactOrigin(value)).toBeUndefined()
    }
  })

  it('takes the door badge\'s origin over the configured one, and trusts nothing when the badge names a bad one', () => {
    expect(trustedHcOrigin(document, '')).toBeUndefined()
    expect(trustedHcOrigin(document, 'https://configured.test')).toBe('https://configured.test')
    document.body.innerHTML = '<div id="__hc_door_id" data-hc-ws="7"></div>'
    expect(trustedHcOrigin(document, 'https://configured.test')).toBe('https://configured.test')
    document.body.innerHTML = '<div id="__hc_door_id" data-hc-ws="7" data-hc-origin="https://door.test"></div>'
    expect(trustedHcOrigin(document, 'https://configured.test')).toBe('https://door.test')
    document.body.innerHTML = '<div id="__hc_door_id" data-hc-ws="7" data-hc-origin="https://door.test/evil"></div>'
    expect(trustedHcOrigin(document, 'https://configured.test')).toBeUndefined()
  })

  it('hands the bound origin to the page', () => {
    const api = createHcAdminApi('https://d', recorder(200, '{}').fetch, () => undefined, () => 'https://app.example.test')
    expect(api.confirmOrigin()).toBe('https://app.example.test')
  })
})
