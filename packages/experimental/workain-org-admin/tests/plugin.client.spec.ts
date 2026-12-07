// @vitest-environment jsdom
/**
 * The plugin booted in the web profile's real client composition: the Organization page and its sidebar entry exist
 * only for a Peer holding `credentials/describe` (an org admin under the roles overlay); My connections exists for
 * everyone; the hash routes select the pages; and a page's calls go to the door relay, not to the Host.
 */
import { afterEach, expect, vi } from 'vitest'
import { ClientRoster, createClientTest, webApp, type TestClient } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import manifest from '../package.json' with { type: 'json' }
import type { MyConnectionsInjected } from '../src/client/panels.tsx'
import { apply as applyClient, Config, inject } from '../src/client/index.ts'
import { ME_PANEL, ORG_PANEL } from '../src/client/routes.ts'
import { apply as applyHost } from '../src/index.ts'
import { StubHc, stubFetch } from './stub-hc.client.ts'

const SELF = '@deepseek-ai/dsh-workain-org-admin'
const roster = ClientRoster.of([...webApp.rows, { name: SELF, inject: manifest.dsh.client.inject, immediately: false }])
const asAdmin = createClientTest({ roster })
const asMember = createClientTest({ roster }, { access: action => action !== 'credentials/describe' })
const mounted = createClientTest({ roster }, { mount: true })
// The same plugin, applied with a deployment's `hcOrigin` set.
const configured = createClientTest({
  roster,
  provide: { [SELF]: { inject, apply: (ctx) => { applyClient(ctx, Config({ hcApiBase: '/_frontdoor/hc', hcOrigin: 'https://configured.test' })) } } },
}, { access: action => action !== 'credentials/describe' })

afterEach(() => {
  vi.unstubAllGlobals()
  window.location.hash = ''
})

function panelIds(c: TestClient): string[] {
  return c.ctx.slots.entries('sidebar.panellist').map(entry => String(entry.options.id))
}

function mainKeys(c: TestClient): string[] {
  return c.ctx.slots.entries('main').map(entry => String(entry.options.key))
}

asAdmin('gives an org admin both pages, and the org route selects the Organization page', async ({ start }) => {
  const c = await start()
  expect(panelIds(c)).toEqual(expect.arrayContaining([ORG_PANEL, ME_PANEL]))
  expect(mainKeys(c)).toEqual(expect.arrayContaining([ORG_PANEL, ME_PANEL]))
  window.location.hash = '#/org/connections'
  window.dispatchEvent(new HashChangeEvent('hashchange'))
  expect(c.ctx.layout.panelInfo.getSnapshot().activePanelId).toBe(ORG_PANEL)
  c.ctx.layout.selectPanel(ME_PANEL as MainPanelId)
  expect(window.location.hash).toBe('#/me/connections')
}, 60_000)

asMember('gives a member My connections only, and the org route selects nothing', async ({ start }) => {
  const c = await start()
  expect(panelIds(c)).toContain(ME_PANEL)
  expect(panelIds(c)).not.toContain(ORG_PANEL)
  expect(mainKeys(c)).not.toContain(ORG_PANEL)
  window.location.hash = '#/org/connections'
  window.dispatchEvent(new HashChangeEvent('hashchange'))
  expect(c.ctx.layout.panelInfo.getSnapshot().activePanelId).not.toBe(ORG_PANEL)
}, 60_000)

asMember('calls harness-control at the door relay, with the organization the door rendered', async ({ start }) => {
  const calls: { url: string; init: RequestInit }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response('{"connections":[]}', { status: 200 })
  })
  document.body.insertAdjacentHTML('beforeend', '<div id="__hc_door_id" data-hc-ws="7"></div>')
  const c = await start()
  const entry = c.ctx.slots.entries('main').find(candidate => candidate.options.key === ME_PANEL)!
  // The registration's inject face is the plugin's own MyConnectionsInjected.
  const face: object = entry.inject!()
  const { api } = face as MyConnectionsInjected
  await api.list()
  const relayed = calls.filter(call => call.url.includes('/_frontdoor/hc/'))
  expect(relayed.map(call => call.url)).toEqual([new URL('/_frontdoor/hc/api/me/connections', document.baseURI).href])
  expect(relayed[0]!.init.headers).toMatchObject({ 'X-Workain-Expected-Workspace': '7' })
  // No hcOrigin configured and none on the badge: the page knows no origin, so it opens no confirmation.
  expect(api.confirmOrigin()).toBeUndefined()
  document.getElementById('__hc_door_id')!.setAttribute('data-hc-origin', 'https://door.test')
  expect(api.confirmOrigin()).toBe('https://door.test')
  document.getElementById('__hc_door_id')!.remove()
}, 60_000)

configured('trusts the configured harness-control origin when the badge names none', async ({ start }) => {
  const c = await start()
  const entry = c.ctx.slots.entries('main').find(candidate => candidate.options.key === ME_PANEL)!
  const face: object = entry.inject!()
  expect((face as MyConnectionsInjected).api.confirmOrigin()).toBe('https://configured.test')
}, 60_000)

mounted('renders both pages when they are selected, from the door relay', async ({ start }) => {
  const stub = new StubHc()
  stub.seed({ label: 'Org GitHub' })
  const relay = stubFetch(stub)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => String(url).includes('/_frontdoor/hc/') ? relay(String(url), init) : new Response(null, { status: 404 }))
  const c = await start()
  c.ctx.layout.selectPanel(ORG_PANEL as MainPanelId)
  await vi.waitFor(() => expect(document.body.textContent).toContain('Org GitHub'), { timeout: 10_000 })
  c.ctx.layout.selectPanel(ME_PANEL as MainPanelId)
  await vi.waitFor(() => expect(document.body.textContent).toContain('Which connection applies'), { timeout: 10_000 })
  expect(document.querySelectorAll('svg').length).toBeGreaterThan(0)
}, 60_000)

asMember('has no Host behavior', () => {
  expect(applyHost()).toBeUndefined()
})
