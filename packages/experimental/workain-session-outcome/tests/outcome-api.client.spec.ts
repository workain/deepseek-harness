// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import {
  createOutcomeApi,
  EXPECTED_ORGANIZATION_HEADER,
  OutcomeApiError,
  relayBase,
  renderedOrganization,
} from '../src/client/outcome-api.ts'

interface Call { readonly url: string; readonly init: RequestInit }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const VIEW = { session_id: 'session-1', state: 'solved', source: 'user', decided_by: 'member' }

function harness(answer: (call: Call) => Response | Promise<Response>, { door = true }: { door?: boolean } = {}) {
  const calls: Call[] = []
  const api = createOutcomeApi('https://host.example/_frontdoor/hc', async (url, init) => {
    const call = { url, init }
    calls.push(call)
    return answer(call)
  }, () => (door ? '3' : undefined))
  return { api, calls }
}

afterEach(() => { document.body.innerHTML = '' })

describe('outcome API client', () => {
  it('reads, marks and clears through the relay with the rendered organization', async () => {
    const { api, calls } = harness(() => json(200, VIEW))
    await expect(api.get('session-1')).resolves.toEqual(VIEW)
    await api.mark('session-1', true)
    await api.mark('session-1', false)
    await api.clear('session-1')
    expect(calls.map(c => [c.init.method, c.url, c.init.body])).toEqual([
      ['GET', 'https://host.example/_frontdoor/hc/api/org/usage/sessions/session-1/outcome', undefined],
      ['PUT', 'https://host.example/_frontdoor/hc/api/org/usage/sessions/session-1/outcome', '{"solved":true}'],
      ['PUT', 'https://host.example/_frontdoor/hc/api/org/usage/sessions/session-1/outcome', '{"solved":false}'],
      ['DELETE', 'https://host.example/_frontdoor/hc/api/org/usage/sessions/session-1/outcome', undefined],
    ])
    for (const { init } of calls) {
      expect(init.credentials).toBe('same-origin')
      expect((init.headers as Record<string, string>)[EXPECTED_ORGANIZATION_HEADER]).toBe('3')
    }
    // Every write, the bodiless DELETE included, is JSON-typed: the door refuses others with 415.
    expect(calls.map(c => (c.init.headers as Record<string, string>)['content-type'])).toEqual([
      undefined, 'application/json', 'application/json', 'application/json',
    ])
  })

  it('encodes the session id as one path segment', async () => {
    const { api, calls } = harness(() => json(200, VIEW))
    await api.get('a/b?c')
    expect(calls[0]?.url).toBe('https://host.example/_frontdoor/hc/api/org/usage/sessions/a%2Fb%3Fc/outcome')
  })

  it('carries harness-control error codes', async () => {
    const { api } = harness(() => json(409, { detail: { code: 'admin_marked', message: 'only an admin' } }))
    await expect(api.mark('s', true)).rejects.toMatchObject({ status: 409, code: 'admin_marked', message: 'only an admin' })
  })

  it('reports a plain-string detail, a non-JSON body and an unreachable door', async () => {
    await expect(harness(() => json(401, { detail: 'Not authenticated' })).api.get('s'))
      .rejects.toMatchObject({ status: 401, code: 'http_401', message: 'Not authenticated' })
    await expect(harness(() => new Response('<html>', { status: 502 })).api.get('s'))
      .rejects.toMatchObject({ status: 502, code: 'http_502' })
    await expect(harness(() => { throw new TypeError('fetch failed') }).api.get('s'))
      .rejects.toMatchObject({ status: 0, code: 'unreachable' })
  })

  it('refuses an answer that is not an outcome', async () => {
    await expect(harness(() => json(200, { state: 'maybe' })).api.get('s')).rejects.toMatchObject({ code: 'bad_answer' })
  })

  it('calls nothing on a page the door did not serve', async () => {
    const { api, calls } = harness(() => json(200, VIEW), { door: false })
    expect(api.available()).toBe(false)
    await expect(api.get('s')).rejects.toBeInstanceOf(OutcomeApiError)
    expect(calls).toEqual([])
  })

  it('reads the organization from the door badge only', () => {
    expect(renderedOrganization(document)).toBeUndefined()
    document.body.innerHTML = '<div id="__hc_door_id" data-hc-ws="12"></div>'
    expect(renderedOrganization(document)).toBe('12')
    document.body.innerHTML = '<div id="__hc_door_id" data-hc-ws="12; x"></div>'
    expect(renderedOrganization(document)).toBeUndefined()
  })

  it('resolves the relay under a mount path', () => {
    expect(relayBase('https://h.example/app/', '/_frontdoor/hc')).toBe('https://h.example/_frontdoor/hc')
    expect(relayBase('https://h.example/', '/_frontdoor/hc/')).toBe('https://h.example/_frontdoor/hc')
  })
})
