/**
 * A person who lost access, or got another role, stops receiving session content in pages that are already open
 * (harness-control#2947).
 *
 * The Host core boots through the Loader as in `http.host.spec.ts`: webserver, connection, typert registry, remote
 * access, gateway, tenancy, workain-identity and workain-org-scope, with the production Session controller and Agent
 * loop. The people are real WebSocket and HTTP clients on loopback, and the members list is replaced the way
 * harness-control replaces it.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { createWebConnectionRpc } from '@deepseek-ai/dsh-client-connection/src/client/rpc.ts'
import { watchUserInput } from '@deepseek-ai/dsh-client-connection/src/client/user-input.ts'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import * as Tenancy from '@deepseek-ai/dsh-experimental-tenancy'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { LlmAdapter, type GenerateOptions, type LlmModelInfo, type LlmProviderInfo } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as WorkainIdentity from '@deepseek-ai/dsh-workain-identity'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { createSessionTestController } from '../../../api/session-controller/tests/test-remote.ts'
import * as OrgScope from '../src/index.ts'

const ORGANIZATION = 7
const GENERATION = 3
const SESSION = SessionId('workain-revocation-session')
const PEOPLE = { anna: 11, boris: 12, vera: 13 } as const
type Person = keyof typeof PEOPLE
type Role = 'admin' | 'member'
/** Longest accepted time from the new members list to the end of the last connection. */
const LIMIT_MS = 10_000

vi.setConfig({ testTimeout: 60_000 })

/** A model whose answer waits for the test, so a turn is running for as long as it needs. */
class WaitingAdapter extends LlmAdapter {
  readonly calls: AbortSignal[] = []
  readonly answer = Promise.withResolvers<undefined>()

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Fixture' }
  }

  override listModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider: 'fixture', id: 'small', name: 'Small' }])
  }

  override async *stream(options: GenerateOptions): AsyncIterable<never> {
    if (options.signal !== undefined) this.calls.push(options.signal)
    await this.answer.promise
  }
}

/** Stand-in for an admin-only method; the access decision depends only on its name. */
class PluginManagerStandIn extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'pluginManagerStandIn', { namespace: 'pluginManager' })
  }

  @Remote
  installBundle(spec: string): { readonly installed: string } {
    return { installed: spec }
  }
}

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function boot(identity: Partial<WorkainIdentity.Config> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-workain-revocation-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const key = randomBytes(32)
  const keyFile = join(root, 'identity.key')
  await writeFile(keyFile, JSON.stringify({ v: 1, ws: ORGANIZATION, hgen: GENERATION, key: key.toString('base64url') }), { mode: 0o600 })
  const publish = async (members: Partial<Record<Person, Role>>): Promise<void> => {
    const file = join(root, 'agent-policy.json')
    const byId = Object.fromEntries(Object.entries(members).map(([person, role]) => [PEOPLE[person as Person], role]))
    await writeFile(`${file}.new`, JSON.stringify({ version: 1, members: byId }))
    await rename(`${file}.new`, file)
  }
  await publish({ anna: 'admin', boris: 'member', vera: 'member' })

  const plugins = {
    '@deepseek-ai/dsh-credentials-local': [LocalCredentials, { path: join(root, '.credentials.yaml'), watch: false }],
    '@deepseek-ai/dsh-host-webserver': [WebServer, { host: '127.0.0.1', port: 0 }],
    '@deepseek-ai/dsh-client-connection': [Connection, undefined],
    '@deepseek-ai/dsh-typert-registry': [TypertRegistry, undefined],
    '@deepseek-ai/dsh-api-remote-access': [RemoteAccess, undefined],
    '@deepseek-ai/dsh-api-gateway': [TypertGateway, undefined],
    '@deepseek-ai/dsh-experimental-tenancy': [Tenancy, undefined],
    '@deepseek-ai/dsh-workain-identity': [WorkainIdentity, { keyFile, ...identity }],
    '@deepseek-ai/dsh-workain-org-scope': [OrgScope, { refreshMs: 500 }],
  } as const
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, Object.entries(plugins)
    .map(([name, [, config]]) => `- ${JSON.stringify({ name: `cordis:${name}`, ...config === undefined ? {} : { config } })}\n`).join(''))
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include })
  for (const [name, [plugin]] of Object.entries(plugins)) Object.assign(ctx.loader.builtins, { [name]: plugin })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  await mountAgentLoopTestDependencies(ctx)
  const model = new WaitingAdapter()
  ctx.effect(() => ctx.llm.registerAdapter(['fixture'], model))
  const loop = await mountAgentLoopTestHarness(ctx)
  await createSessionTestController(ctx, {
    defaultModelSelection: () => ({ provider: 'fixture', model: 'small' }), cwd: root, saveDefaultModelSelection: () => {},
  })
  await loop.create(SESSION, { provider: 'fixture', model: 'small' }, { cwd: root })
  new PluginManagerStandIn(ctx)
  ctx.provide('sessionPersistence', { list: () => Promise.resolve([]) } as never)
  ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
  await vi.waitFor(() => {
    expect(ctx.tenantScope.isFresh(String(ORGANIZATION), Date.now())).toBe(true)
    expect(ctx.tenantScope.allowsSession(String(ORGANIZATION), SESSION)).toBe(true)
  })
  const { port } = ctx.webServer
  /** Paths of the API requests that were admitted. From then on, ending their Peer cuts them off. */
  const admitted: (string | undefined)[] = []
  ctx.on('connection/request', (request, _response, next) => {
    admitted.push(request.url)
    return next()
  })
  const session = ctx.sessions.get(SESSION)!

  /** What harness-control signs for this person now, or `ageSeconds` ago. */
  const sign = (person: Person, role: Role, ageSeconds = 0): string => {
    const iat = Math.floor(Date.now() / 1000) - ageSeconds
    const segment = Buffer.from(JSON.stringify({
      exp: iat + 60, hgen: GENERATION, iat, role, uid: PEOPLE[person], username: person, ws: ORGANIZATION,
    })).toString('base64url')
    return `v1.${segment}.${createHmac('sha256', key).update(segment, 'ascii').digest('base64url')}`
  }
  const envelope = (endpoint: string, args: object) =>
    JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args } })
  /** Call one method; the answer is `ok`, an error code, an HTTP status, or `cut off`. */
  const call = async (assertion: string, endpoint: string, args: object): Promise<string> => {
    let response: Response
    try {
      response = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-workain-assertion': assertion }, body: envelope(endpoint, args),
      })
    } catch { return 'cut off' }
    if (response.status !== 200) return String(response.status)
    const { result } = await response.json() as { result: { ok: boolean; error?: { code: string } } }
    return result.ok ? 'ok' : result.error!.code
  }
  /** Open one WebSocket, and wait until it is open, refused or closed again. */
  const connect = async (assertion: string) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/remote.mux`, { headers: { 'x-workain-assertion': assertion } })
    cleanups.push(() => { socket.terminate() })
    const received: string[] = []
    const state = { closedAtMs: undefined as number | undefined, refusedWith: undefined as number | undefined }
    socket.on('message', (data: Buffer) => { received.push(data.toString()) })
    socket.on('close', () => { state.closedAtMs = performance.now() })
    socket.on('error', () => {})
    await new Promise<void>((resolve) => {
      socket.once('open', () => { resolve() })
      socket.once('close', () => { resolve() })
      socket.once('unexpected-response', (_request: unknown, response: { statusCode: number }) => { state.refusedWith = response.statusCode; resolve() })
    })
    return { socket, received, state }
  }
  /** A browser tab: one WebSocket that follows the session, its control state and the Host's events. */
  const tab = async (assertion: string) => {
    const { socket, received, state } = await connect(assertion)
    if (state.refusedWith !== undefined) return { received, state }
    const open = (streamId: string, endpoint: string, args: object) => { socket.send(JSON.stringify({ type: 'open', streamId, endpoint, payload: { args } })) }
    open('follow', 'session/follow', { request: { address: { kind: 'session', sessionId: SESSION } } })
    open('control', 'session/control', {})
    await vi.waitFor(() => {
      for (const id of ['follow', 'control']) expect(received.some(frame => frame.includes(`"streamId":"${id}"`))).toBe(true)
    }, { timeout: 10_000 })
    return { received, state }
  }
  const write = (title: string) => { session.append('session/title', { title } as never) }
  const personOf = (person: Person) => ({ tenantId: String(ORGANIZATION), subjectId: String(PEOPLE[person]) })
  const lastSeenAtMs = (person: Person) => ctx.workainIdentity.lastSeenAtMs(personOf(person))
  const currentRole = (person: Person) => ctx.workainIdentity.currentRole(personOf(person))
  return { port, admitted, lastSeenAtMs, currentRole, session, model, publish, sign, envelope, call, connect, tab, write }
}

type Tab = Awaited<ReturnType<Awaited<ReturnType<typeof boot>>['tab']>>
const got = (tab: Tab, text: string) => tab.received.some(frame => frame.includes(text))

/** Wait for every tab's WebSocket to close; the time since `sinceMs` in milliseconds. */
async function closed(tabs: readonly Tab[], sinceMs: number): Promise<number> {
  await vi.waitFor(() => { for (const tab of tabs) expect(tab.state.closedAtMs).toBeDefined() }, { timeout: LIMIT_MS, interval: 10 })
  return Math.max(...tabs.map(tab => tab.state.closedAtMs!)) - sinceMs
}

describe('a person removed from the organization', () => {
  it('receives nothing more in any tab, and nobody else is interrupted', async () => {
    const host = await boot()
    const old = host.sign('boris', 'member', 20)
    const boris = [await host.tab(old), await host.tab(old)]
    const others = [await host.tab(host.sign('vera', 'member')), await host.tab(host.sign('anna', 'admin'))]
    // Their own turn is running when they are removed.
    expect(await host.call(old, 'session/prompt', {
      request: { sessionId: SESSION, requestId: 'r1', mode: 'queue', content: [{ type: 'text', text: 'work' }] },
    })).toBe('ok')
    await vi.waitFor(() => { expect(host.model.calls).toHaveLength(1) }, { timeout: 10_000 })
    host.write('written before')
    await vi.waitFor(() => { for (const tab of [...boris, ...others]) expect(got(tab, 'written before')).toBe(true) })

    await host.publish({ anna: 'admin', vera: 'member' })
    const tookMs = await closed(boris, performance.now())
    process.stdout.write(`REVOKED member, 2 tabs: ${tookMs.toFixed(0)} ms from the new members list to the last closed WebSocket\n`)
    host.write('written after')
    await vi.waitFor(() => { for (const tab of others) expect(got(tab, 'written after')).toBe(true) })
    for (const tab of boris) expect(got(tab, 'written after')).toBe(false)
    for (const tab of others) expect(tab.state.closedAtMs).toBeUndefined()

    // The front door may still hold the assertion from before.
    expect((await host.tab(old)).state.refusedWith).toBe(401)
    expect(await host.call(old, 'session/list', {})).toBe('401')

    // The turn goes on and ends as it would have.
    expect(host.model.calls.map(signal => signal.aborted)).toEqual([false])
    host.model.answer.resolve(undefined)
    await vi.waitFor(() => {
      const end = host.session.snapshotEvents().find(event => event.type === 'turn/end')
      expect(end).toBeDefined()
      expect(JSON.stringify(end)).not.toContain('"aborted"')
    }, { timeout: 10_000 })
  })

  it('gets no answer to a call that was still waiting for one, and an upload stops', async () => {
    const host = await boot()
    const old = host.sign('boris', 'member', 20)
    expect(await host.call(old, 'session/prompt', {
      request: { sessionId: SESSION, requestId: 'r1', mode: 'queue', content: [{ type: 'text', text: 'work' }] },
    })).toBe('ok')
    await vi.waitFor(() => { expect(host.model.calls).toHaveLength(1) }, { timeout: 10_000 })
    const wait = { request: { sessionId: SESSION, timeoutMs: 50_000 } }
    const boris = host.call(old, 'session/wait', wait)
    const vera = host.call(host.sign('vera', 'member'), 'session/wait', wait)
    const uploading = new Promise<string>((resolve) => {
      const body = host.envelope('session/list', {})
      const request = httpRequest({
        host: '127.0.0.1', port: host.port, path: '/api/session/list', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': body.length, 'x-workain-assertion': old },
      }, () => { resolve('answered') })
      request.on('error', () => { resolve('cut off') })
      request.write(body.slice(0, 10))
    })
    await vi.waitFor(() => {
      expect([...host.admitted].sort()).toEqual(['/api/session/list', '/api/session/prompt', '/api/session/wait', '/api/session/wait'])
    }, { timeout: 10_000 })
    await host.publish({ anna: 'admin', vera: 'member' })
    expect(await Promise.all([boris, uploading])).toEqual(['cut off', 'cut off'])
    host.model.answer.resolve(undefined)
    expect(await vera).toBe('ok')
  })
})

describe('an admin who became a member', () => {
  it('is disconnected, and connects again as a member', async () => {
    const host = await boot()
    const old = host.sign('anna', 'admin', 20)
    const before = await host.tab(old)
    const other = await host.tab(host.sign('boris', 'member'))
    const adminOnly = ['pluginManager/installBundle', { spec: 'fixture' }] as const
    expect(await host.call(old, ...adminOnly)).toBe('ok')

    await host.publish({ anna: 'member', boris: 'member', vera: 'member' })
    const tookMs = await closed([before], performance.now())
    process.stdout.write(`REVOKED admin role: ${tookMs.toFixed(0)} ms from the new members list to the closed WebSocket\n`)
    // Also with the assertion the front door may still hold.
    for (const assertion of [old, host.sign('anna', 'member')]) {
      expect(await host.call(assertion, ...adminOnly)).toBe('remote-access/denied')
      expect(await host.call(assertion, 'session/list', {})).toBe('ok')
    }
    const after = [await host.tab(old), await host.tab(host.sign('anna', 'member'))]
    // Longer than a check: the new connections stay.
    await new Promise((resolve) => { setTimeout(resolve, 2500) })
    host.write('written after')
    await vi.waitFor(() => { for (const tab of [...after, other]) expect(got(tab, 'written after')).toBe(true) })
    expect(got(before, 'written after')).toBe(false)
    expect([...after, other].map(tab => tab.state.closedAtMs)).toEqual([undefined, undefined, undefined])
  })
})

describe('a Host that is told nothing', () => {
  it('ends a connection at the maximum, and the person connects again', async () => {
    const host = await boot({ accessCheckMs: 50, maxUnconfirmedMs: 1500 })
    const before = await host.tab(host.sign('boris', 'member'))
    await closed([before], performance.now())
    const after = await host.tab(host.sign('boris', 'member'))
    host.write('written after')
    await vi.waitFor(() => { expect(got(after, 'written after')).toBe(true) })
    expect(got(before, 'written after')).toBe(false)
  })

  it('does not take a page that nobody touches for the person, and does once they use it', async () => {
    const host = await boot({ accessCheckMs: 50, maxUnconfirmedMs: 1500 })
    // The web client's own caller; only the browser's window and the front door are stood in for.
    let use = (): void => {}
    const input = watchUserInput({
      addEventListener: (type, listener) => { if (type === 'keydown') use = () => { listener({ isTrusted: true }) } },
    }, new AbortController().signal)
    let role: Role = 'admin'
    const page = createWebConnectionRpc((path, init) => fetch(`http://127.0.0.1:${host.port}/${String(path)}`, {
      ...init, headers: { ...init.headers as Record<string, string>, 'x-workain-assertion': host.sign('anna', role) },
    }), undefined, input)
    const reload = async () => { expect(await page.call('/api', 'session/list', { args: {} })).toMatchObject({ ok: true }) }

    const start = host.lastSeenAtMs('anna')
    for (let round = 0; round < 3; round += 1) {
      // Only the WebSocket: on a slow machine the maximum can end it before its streams have answered.
      const tab = await host.connect(host.sign('anna', role))
      await reload()
      await closed([tab], performance.now())
      expect(host.lastSeenAtMs('anna')).toBe(start)
    }
    expect(host.currentRole('anna')).toBe('tenant-admin')
    // The next reconnect still brings the new role.
    role = 'member'
    await host.connect(host.sign('anna', role))
    expect(host.currentRole('anna')).toBe('tenant-member')
    expect(host.lastSeenAtMs('anna')).toBe(start)

    const usedAtMs = Date.now()
    use()
    await reload()
    const seen = host.lastSeenAtMs('anna')!
    // The report is in whole milliseconds, and the request takes some to arrive.
    expect(seen).toBeGreaterThanOrEqual(usedAtMs - 1)
    expect(seen).toBeLessThanOrEqual(Date.now())
    // The same input is not reported again.
    await host.connect(host.sign('anna', role))
    await reload()
    expect(host.lastSeenAtMs('anna')).toBe(seen)
  })
})
