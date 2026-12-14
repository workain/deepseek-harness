// harness-control#2443 N1. A Host that harness-control launches for an organization carries the
// tenant-admission marker. If its identity plugin is installed but not running (it crashed, failed to
// activate, or has not mounted yet), no principal resolver is registered. Before fork#71, `admit()`
// then fell back to owner admission, so the owner cookie a front door brokers onto every routed
// request admitted every member as the Host OWNER.
//
// This file's process is launched WITH the marker: `vi.hoisted` sets it before any import below is
// evaluated, which is when Connection latches it. The unmarked behaviour is pinned in
// node-half.host.spec.ts.
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { WebServer, WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'

const MARKER = vi.hoisted(() => {
  const name = 'WORKAIN_TENANT_ADMISSION'
  // A whitespace-only value: present, so it marks the launch (fail closed on an odd value).
  process.env[name] = '  '
  return name
})

import {
  API_PATH,
  CONNECT_PATH,
  HostConnectionService,
  TENANT_ADMISSION_ENV,
  apply,
  inject,
  launchRequiresTenantAdmission,
  tenantAdmissionRequired,
  type HostConnectionHandle,
  type PeerPrincipalResolver,
} from '../src/index.ts'
import { BrowserAuth } from '../src/browser-auth.ts'
import { RecordCredentials } from './browser-credentials.ts'

function fakeHttpServer(routes: WebRoute[], upgrades: WebUpgradeRoute[]): Pick<WebServer, 'register' | 'registerUpgrade' | 'tapIndex' | 'port' | 'host' | 'protocol'> {
  return {
    host: '127.0.0.1',
    protocol: 'http:',
    register(route: WebRoute) {
      routes.push(route)
      return () => { routes.splice(routes.indexOf(route), 1) }
    },
    registerUpgrade(route) {
      upgrades.push(route)
      return () => { upgrades.splice(upgrades.indexOf(route), 1) }
    },
    tapIndex: () => () => {},
    port: 0,
  }
}

function fakeRequest(headers: Record<string, string>, url = `${API_PATH}/session.list`): IncomingMessage {
  const request = Readable.from([]) as IncomingMessage
  Object.assign(request, { url, method: 'GET', headers })
  return request
}

function fakeResponse(): { response: ServerResponse; state: { status?: number; headers?: Record<string, string> } } {
  const state: { status?: number; headers?: Record<string, string> } = {}
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writeHead(value: number, headers?: Record<string, string>) {
      state.status = value
      if (headers !== undefined) state.headers = headers
      return this
    },
    write() { return true },
    end(this: { writableEnded: boolean }) { this.writableEnded = true; return this },
  }) as unknown as ServerResponse
  return { response, state }
}

/** Connection mounted as a Host boots it: through the plugin, so the latched marker applies. */
async function marked(credentials: RecordCredentials) {
  const ctx = new Context()
  const routes: WebRoute[] = []
  const upgrades: WebUpgradeRoute[] = []
  ctx.provide('credentials', provider(credentials))
  ctx.provide('webServer', fakeHttpServer(routes, upgrades) as WebServer)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { connection: ctx.get('connection') as HostConnectionHandle, routes, dispose: () => fiber.dispose() }
}

/**
 * The owner cookie a front door holds: minted by a single-owner service over the same credential
 * record, i.e. signed with this Host's own secret. Built directly, since every plugin mount in this
 * process is marked.
 */
async function ownerCookie(credentials: RecordCredentials): Promise<string> {
  const ctx = new Context()
  const service = new HostConnectionService(ctx, [], await BrowserAuth.create(ctx.root, provider(credentials), 30))
  const url = new URL(service.authenticatedUrl('http://localhost'))
  const exchanged = fakeResponse()
  service.authorizeIndex(fakeRequest({ host: 'localhost' }, `${url.pathname}${url.search}`), exchanged.response)
  const setCookie = exchanged.state.headers?.['set-cookie']
  if (setCookie === undefined) throw new Error('the single-owner exchange did not set a cookie')
  return setCookie.split(';', 1)[0]!
}

/** The record double as the provider Connection reads; one cast, as in `provideBrowserCredentials`. */
function provider(credentials: RecordCredentials): CredentialProvider {
  return credentials as unknown as CredentialProvider
}

const tenantResolver: PeerPrincipalResolver = (request) => {
  const name = (request.headers as Record<string, string | undefined>)['x-tenant']
  return name === undefined
    ? { rejection: 401 }
    : { principal: { kind: 'test-tenant', tenant: name }, peerKey: `tenant:${name}` }
}

describe('tenant-admission marker (hc#2443 N1)', () => {
  it('latched the marker at module load, from a whitespace-only value', () => {
    expect(MARKER).toBe(TENANT_ADMISSION_ENV)
    expect(launchRequiresTenantAdmission()).toBe(true)
  })

  it('reads the marker fail-closed: present with any value marks the launch', () => {
    expect(tenantAdmissionRequired({})).toBe(false)
    expect(tenantAdmissionRequired({ [TENANT_ADMISSION_ENV]: undefined })).toBe(false)
    for (const value of ['', ' ', '\t', '1', 'true', '0', 'off', 'false', 'garbage']) {
      expect(tenantAdmissionRequired({ [TENANT_ADMISSION_ENV]: value })).toBe(true)
    }
  })

  it('refuses the brokered owner cookie on every admission path while no resolver is registered', async () => {
    const credentials = new RecordCredentials()
    const cookie = await ownerCookie(credentials)
    const { connection, routes, dispose } = await marked(credentials)
    try {
      const withCookie = (url?: string) => fakeRequest({ host: 'localhost', cookie }, url)
      expect(connection.admit(withCookie())).toEqual({ rejection: 401 })
      expect(connection.requestRejection(withCookie())).toBe(401)
      expect(connection.requestRejection(withCookie(), { nonOwner: 'allow' })).toBe(401)
      expect(connection.admitConnection(withCookie())).toEqual({ rejection: 401 })
      const index = fakeResponse()
      expect(connection.admitIndex(withCookie('/'), index.response)).toBeUndefined()
      expect(index.state.status).toBe(401)
      const ownerIndex = fakeResponse()
      expect(connection.authorizeIndex(withCookie('/'), ownerIndex.response)).toBe(false)
      expect(ownerIndex.state.status).toBe(401)
      const api = routes.find(route => route.kind === 'prefix' && route.path === API_PATH)!
      const answered = fakeResponse()
      await api.handler(withCookie(), answered.response)
      expect(answered.state.status).toBe(401)
      // An untrusted authority is still the fence's 403.
      expect(connection.admit(fakeRequest({ host: 'evil.example', cookie }))).toEqual({ rejection: 403 })
    } finally { await dispose() }
  })

  it('mints no owner credential: the launch-token exchange and /connect are refused', async () => {
    const { connection, routes, dispose } = await marked(new RecordCredentials())
    try {
      const url = new URL(connection.authenticatedUrl('http://localhost'))
      const exchanged = fakeResponse()
      expect(connection.admitIndex(fakeRequest({ host: 'localhost' }, `${url.pathname}${url.search}`), exchanged.response)).toBeUndefined()
      expect(exchanged.state.status).toBe(401)
      expect(exchanged.state.headers?.['set-cookie']).toBeUndefined()
      const connect = routes.find(route => route.kind === 'exact' && route.path === CONNECT_PATH)!
      const connected = fakeResponse()
      await connect.handler(fakeRequest({ host: 'localhost' }, `${CONNECT_PATH}${url.search}`), connected.response)
      expect(connected.state.status).toBe(401)
      expect(connected.state.headers?.['set-cookie']).toBeUndefined()
    } finally { await dispose() }
  })

  it('refuses /connect with a valid launch token even while a resolver is registered', async () => {
    const { connection, routes, dispose } = await marked(new RecordCredentials())
    try {
      const remove = connection.registerPrincipalResolver(tenantResolver)
      const url = new URL(connection.authenticatedUrl('http://localhost'))
      const connect = routes.find(route => route.kind === 'exact' && route.path === CONNECT_PATH)!
      for (const headers of [{ host: 'localhost' }, { host: 'localhost', 'x-tenant': 'a' }]) {
        const connected = fakeResponse()
        await connect.handler(fakeRequest(headers, `${CONNECT_PATH}${url.search}`), connected.response)
        expect(connected.state.status).toBe(401)
        expect(connected.state.headers?.['set-cookie']).toBeUndefined()
      }
      remove()
    } finally { await dispose() }
  })

  it('lets the resolver decide once registered, and closes again (never owner) when it goes away', async () => {
    const credentials = new RecordCredentials()
    const cookie = await ownerCookie(credentials)
    const { connection, dispose } = await marked(credentials)
    try {
      const remove = connection.registerPrincipalResolver(tenantResolver)
      expect(connection.admit(fakeRequest({ host: 'localhost', cookie }))).toEqual({ rejection: 401 })
      const tenant = connection.admit(fakeRequest({ host: 'localhost', 'x-tenant': 'a' }))
      expect('peer' in tenant && tenant.peer.principal).toEqual({ kind: 'test-tenant', tenant: 'a' })
      remove()
      await Promise.resolve()
      expect(connection.admit(fakeRequest({ host: 'localhost', cookie }))).toEqual({ rejection: 401 })
      expect(connection.admit(fakeRequest({ host: 'localhost', 'x-tenant': 'a' }))).toEqual({ rejection: 401 })
    } finally { await dispose() }
  })

  it('stays marked after the variable is deleted and Connection is reloaded', async () => {
    const credentials = new RecordCredentials()
    const cookie = await ownerCookie(credentials)
    const saved = process.env[MARKER]
    // What an environment-editing plugin (env.set / unset) could do after boot.
    delete process.env.WORKAIN_TENANT_ADMISSION
    try {
      expect(tenantAdmissionRequired()).toBe(false)
      expect(launchRequiresTenantAdmission()).toBe(true)
      const first = await marked(credentials)
      await first.dispose()
      const reloaded = await marked(credentials)
      try {
        expect(reloaded.connection.admit(fakeRequest({ host: 'localhost', cookie }))).toEqual({ rejection: 401 })
      } finally { await reloaded.dispose() }
    } finally { process.env[MARKER] = saved }
  })
})
