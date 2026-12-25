/**
 * An admin views a person's work on a running Host (harness-control#2938).
 *
 * The Host core boots through the Loader as in `revocation.host.spec.ts`, with the production Session and Workspace
 * controllers, file reads, and sessions stored on disk. The view and the people are real HTTP and WebSocket clients on
 * loopback. harness-control is a server that answers by its contract (`docs/view-as-user-api.md` there).
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import WorkspaceController from '@deepseek-ai/dsh-api-workspace-controller'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import * as Tenancy from '@deepseek-ai/dsh-experimental-tenancy'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { LlmAdapter, type LlmModelInfo, type LlmProviderInfo } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as WorkainIdentity from '@deepseek-ai/dsh-workain-identity'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { createSessionTestController } from '../../../api/session-controller/tests/test-remote.ts'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import SqliteSessionQueryEngine from '../../../session-query/session-query-sqlite/src/index.ts'
import { LocalFileSystem } from '../../../fs/fs-local/src/index.ts'
import * as OrgScope from '../src/index.ts'

const ORGANIZATION = 7
const GENERATION = 3
const ADMIN = 11
const PERSON = 12
const VIEW_ID = 'v_0123456789abcdef'
/** Longest accepted time from the last yes to the end of the last connection. */
const LIMIT_MS = 10_000

vi.setConfig({ testTimeout: 90_000 })

class SilentAdapter extends LlmAdapter {
  /** While set, an answer waits for it, so the session keeps running and queues what comes next. */
  static busy: Promise<void> | undefined
  override providerInfo(provider: string): LlmProviderInfo { return { id: provider, name: 'Fixture' } }
  override listModels(): Promise<readonly LlmModelInfo[]> { return Promise.resolve([{ provider: 'fixture', id: 'small', name: 'Small' }]) }
  override async *stream(): AsyncIterable<never> { await SilentAdapter.busy }
}

const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const mac = (key: Buffer, text: string) => createHmac('sha256', key).update(text).digest('base64url')

/** harness-control's side of the check, with one open view. */
async function harnessControl(key: Buffer) {
  const state = {
    open: true,
    reachable: true,
    /** The sessions of the person. */
    scope: [] as string[],
    /** What it put on record, before the yes. */
    record: [] as string[],
    /** Answers with the last yes it gave instead of a new one. */
    replay: false,
  }
  let last = ''
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk.toString() })
    request.on('end', () => {
      if (!state.reachable) { request.socket.destroy(); return }
      const refuse = (status: number, code: string) => { response.writeHead(status).end(JSON.stringify({ detail: { code } })) }
      const [version, ws, hgen, ts, signature] = String(request.headers['x-workain-host-auth']).split('.')
      const digest = createHash('sha256').update(body).digest('hex')
      if (request.url !== '/api/internal/views/check' || version !== 'v1' || signature !== mac(key, `workain-view-check/v1\n${ws}\n${hgen}\n${ts}\n${digest}`)) {
        refuse(401, 'bad_signature')
        return
      }
      const asked = JSON.parse(body) as {
        nonce: string
        view: string
        admin: number
        person: number
        object: { kind: string; id: string | null }
      }
      if (asked.view !== VIEW_ID || asked.admin !== ADMIN || asked.person !== PERSON) { refuse(404, 'no_view'); return }
      if (!state.open) { refuse(409, 'view_closed'); return }
      const { kind, id } = asked.object
      if (kind === 'session' && !state.scope.includes(id!)) { refuse(403, 'not_in_scope'); return }
      if (kind !== 'list' && !state.record.includes(`${kind} ${String(id)}`)) state.record.push(`${kind} ${String(id)}`)
      const iat = Math.floor(Date.now() / 1000)
      const segment = Buffer.from(JSON.stringify({
        ...asked, v: 1, ws: Number(ws), hgen: Number(hgen), iat, exp: iat + 10, confirm_by: iat + 3600,
        ...kind === 'session' ? {} : { sessions: state.scope, truncated: false },
      })).toString('base64url')
      if (!state.replay || last === '') last = JSON.stringify({ yes: `v1.${segment}.${mac(key, `workain-view-yes/v1\n${segment}`)}` })
      response.writeHead(200).end(last)
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  cleanups.push(() => { server.closeAllConnections(); server.close() })
  return Object.assign(state, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
}

/** Everything that stays when a Host stops. */
async function disk() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-workain-views-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const key = randomBytes(32)
  await mkdir(join(root, 'work'))
  await mkdir(join(root, 'home'))
  await writeFile(join(root, 'work', 'notes.md'), 'notes of the person')
  await writeFile(join(root, 'work', '.env'), 'SECRET=canary')
  await writeFile(join(root, 'home', 'identity.key'), JSON.stringify({ v: 1, ws: ORGANIZATION, hgen: GENERATION, key: key.toString('base64url') }), { mode: 0o600 })
  await writeFile(join(root, 'home', 'agent-policy.json'), JSON.stringify({ version: 1, members: { [ADMIN]: 'admin', [PERSON]: 'member' } }))
  return { root, key, hc: await harnessControl(key) }
}
type Disk = Awaited<ReturnType<typeof disk>>

async function boot({ root, key, hc }: Disk, search = false) {
  const keyFile = join(root, 'home', 'identity.key')
  const plugins = {
    '@deepseek-ai/dsh-credentials-local': [LocalCredentials, { path: join(root, '.credentials.yaml'), watch: false }],
    '@deepseek-ai/dsh-host-webserver': [WebServer, { host: '127.0.0.1', port: 0 }],
    '@deepseek-ai/dsh-client-connection': [Connection, undefined],
    '@deepseek-ai/dsh-typert-registry': [TypertRegistry, undefined],
    '@deepseek-ai/dsh-api-remote-access': [RemoteAccess, undefined],
    '@deepseek-ai/dsh-api-gateway': [TypertGateway, undefined],
    '@deepseek-ai/dsh-experimental-tenancy': [Tenancy, undefined],
    '@deepseek-ai/dsh-workain-identity': [WorkainIdentity, { keyFile, hcUrl: hc.url }],
    '@deepseek-ai/dsh-workain-org-scope': [OrgScope, { refreshMs: 500 }],
  } as const
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, Object.entries(plugins)
    .map(([name, [, config]]) => `- ${JSON.stringify({ name: `cordis:${name}`, ...config === undefined ? {} : { config } })}\n`).join(''))
  const ctx = new Context()
  let running = true
  const stop = async () => { if (running) { running = false; await ctx.fiber.dispose() } }
  cleanups.push(stop)
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include })
  for (const [name, [plugin]] of Object.entries(plugins)) Object.assign(ctx.loader.builtins, { [name]: plugin })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  await mountAgentLoopTestDependencies(ctx)
  ctx.effect(() => ctx.llm.registerAdapter(['fixture'], new SilentAdapter()))
  await mountAgentLoopTestHarness(ctx)
  if (search) await ctx.plugin(SqliteSessionQueryEngine, { path: join(root, 'session-query.db') })
  await createSessionTestController(ctx, {
    defaultModelSelection: () => ({ provider: 'fixture', model: 'small' }), cwd: join(root, 'work'), saveDefaultModelSelection: () => {},
  })
  await ctx.plugin(LocalFileSystem, { cwd: join(root, 'work') })
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(WorkspaceController, { documentsDirectory: root })
  const workspace = await ctx.workspaceRegistry.create(join(root, 'work'))
  await vi.waitFor(() => { expect(ctx.tenantScope.isFresh(String(ORGANIZATION), Date.now())).toBe(true) })
  const origin = `http://127.0.0.1:${ctx.webServer.port}`

  const sign = (payload: object): string => {
    const iat = Math.floor(Date.now() / 1000)
    const segment = Buffer.from(JSON.stringify({ exp: iat + 60, hgen: GENERATION, iat, username: 'fixture', ws: ORGANIZATION, ...payload })).toString('base64url')
    return `v1.${segment}.${mac(key, segment)}`
  }
  const as = {
    admin: () => sign({ uid: ADMIN, role: 'admin' }),
    person: () => sign({ uid: PERSON, role: 'member' }),
    // `expires` is long over: only the yes of harness-control counts.
    view: (view: object = {}, claims: object = {}) => sign({ uid: ADMIN, role: 'view-as', view: { id: VIEW_ID, person: PERSON, expires: 1, ...view }, ...claims }),
  }
  /** Call one method; the answer is its value, an error code, or an HTTP status. */
  const call = async (assertion: string, endpoint: string, args: object): Promise<unknown> => {
    const response = await fetch(`${origin}/api/${endpoint}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-workain-assertion': assertion },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args } }),
    })
    if (response.status !== 200) return response.status
    const { result } = await response.json() as { result: { ok: boolean; value?: unknown; error?: { code: string } } }
    return result.ok ? result.value ?? 'ok' : result.error!.code
  }
  /** A browser tab with one WebSocket. */
  const tab = async (assertion: string) => {
    const socket = new WebSocket(`${origin.replace('http', 'ws')}/api/remote.mux`, { headers: { 'x-workain-assertion': assertion } })
    cleanups.push(() => { socket.terminate() })
    const state = { closedAtMs: undefined as number | undefined, refusedWith: undefined as number | undefined, received: [] as string[] }
    socket.on('message', (data: Buffer) => { state.received.push(data.toString()) })
    socket.on('close', () => { state.closedAtMs = performance.now() })
    socket.on('error', () => {})
    await new Promise<void>((resolve) => {
      socket.once('open', () => { resolve() })
      socket.once('close', () => { resolve() })
      socket.once('unexpected-response', (_request: unknown, response: { statusCode: number }) => { state.refusedWith = response.statusCode; resolve() })
    })
    const of = (streamId: string) => state.received.filter(frame => frame.includes(`"streamId":"${streamId}"`))
    const open = async (streamId: string, endpoint: string, args: object) => {
      socket.send(JSON.stringify({ type: 'open', streamId, endpoint, payload: { args } }))
      await vi.waitFor(() => { expect(of(streamId)).not.toEqual([]) }, { timeout: 10_000 })
      return of(streamId)[0]!
    }
    const got = (text: string) => state.received.some(frame => frame.includes(text))
    return { state, open, got }
  }
  /** A session that a person started and wrote in. */
  const session = async (text: string): Promise<SessionId> => {
    const created = await call(as.person(), 'session/create', { request: { workspaceId: workspace.id } }) as { sessionId: SessionId }
    expect(await call(as.person(), 'session/prompt', {
      request: { sessionId: created.sessionId, requestId: 'r1', mode: 'queue', content: [{ type: 'text', text }] },
    })).toBeTypeOf('object')
    await vi.waitFor(() => { expect(ctx.sessions.get(created.sessionId)!.snapshotEvents().some(event => event.type === 'turn/end')).toBe(true) }, { timeout: 10_000 })
    await ctx.sessions.flush(ctx.sessions.get(created.sessionId)!)
    return created.sessionId
  }
  const lastSeen = () => [ADMIN, PERSON].map(id =>
    ctx.workainIdentity.lastSeenAtMs({ tenantId: String(ORGANIZATION), subjectId: String(id) }))
  return { ctx, workspace, as, call, tab, session, lastSeen, stop }
}

const follow = (sessionId: string, more: object = {}) => ({ request: { address: { kind: 'session', sessionId }, ...more } })
const page = (sessionId: string) => ({ request: { address: { kind: 'session', sessionId } } })

/** Name and digest of every file below a folder. */
function filesIn(directory: string): Record<string, string> {
  if (!existsSync(directory)) return {}
  return Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort()
    .map(file => [file, createHash('sha256').update(readFileSync(file)).digest('hex')]))
}

describe('a sleeping session', () => {
  it('is shown without waking it, and its log stays byte for byte the same', async () => {
    const files = await disk()
    const first = await boot(files)
    const id = await first.session('a question from last week')
    await first.stop()

    const host = await boot(files)
    files.hc.scope = [id]
    await vi.waitFor(() => { expect(host.ctx.tenantScope.allowsSession(String(ORGANIZATION), id)).toBe(true) }, { timeout: 5000 })
    const before = filesIn(join(files.root, 'sessions'))
    expect(Object.keys(before).length).toBeGreaterThan(0)
    const seen = host.lastSeen()

    const view = await host.tab(host.as.view())
    expect(await view.open('follow', 'session/follow', follow(id, { activate: true }))).toContain('a question from last week')
    await view.open('control', 'session/control', {})
    await view.open('state', 'session/observeState', { request: { sessionId: id } })
    await view.open('workspaces', 'workspace/follow', {})
    expect(JSON.stringify(await host.call(host.as.view(), 'session/page', page(id)))).toContain('a question from last week')
    expect(await host.call(host.as.view(), 'session/list', {})).toMatchObject({ items: [{ sessionId: id }] })
    await new Promise((resolve) => { setTimeout(resolve, 2000) })
    expect(host.ctx.agents.get(id)).toBeUndefined()
    expect(host.ctx.sessions.get(id)).toBeUndefined()
    expect(filesIn(join(files.root, 'sessions'))).toEqual(before)
    expect(host.lastSeen()).toEqual(seen)
    expect(files.hc.record).toEqual([`session ${id}`])

    // The same request from the person wakes it, so the test would notice.
    const person = await host.tab(host.as.person())
    await person.open('follow', 'session/follow', follow(id, { activate: true }))
    await vi.waitFor(() => { expect(host.ctx.agents.get(id)).toBeDefined() }, { timeout: 10_000 })
  })
})

describe('a running session', () => {
  it('shows a queued message only after it was opened on record', async () => {
    const files = await disk()
    const host = await boot(files)
    const id = await host.session('first question')
    files.hc.scope = [id]
    let release = (): void => {}
    SilentAdapter.busy = new Promise((resolve) => { release = resolve })
    try {
      for (const [requestId, text] of [['r2', 'in work'], ['r3', 'queued and private']]) {
        await host.call(host.as.person(), 'session/prompt', { request: { sessionId: id, requestId, mode: 'queue', content: [{ type: 'text', text }] } })
      }
      const list = async (assertion: string) => JSON.stringify(await host.call(assertion, 'session/list', {}))
      await vi.waitFor(async () => { expect(await list(host.as.person())).toContain('queued and private') }, { timeout: 10_000 })
      const seen = await list(host.as.view())
      expect(seen).toContain(id)
      expect(seen).toContain('sessionListMetadata')
      expect(seen).not.toContain('queued and private')
      expect(files.hc.record).toEqual([])
      await host.call(host.as.view(), 'session/page', page(id))
      expect(files.hc.record).toEqual([`session ${id}`])
      expect(await list(host.as.view())).toContain('queued and private')
    } finally {
      SilentAdapter.busy = undefined
      release()
    }
  })

  it('is followed live, read only, and gets no line in its log from the view', async () => {
    const files = await disk()
    const host = await boot(files)
    const id = await host.session('first question')
    const other = await host.session('a colleague asks')
    files.hc.scope = [id]
    const session = host.ctx.sessions.get(id)!
    const before = filesIn(join(files.root, 'sessions'))
    const events = session.snapshotEvents().length
    const seen = host.lastSeen()

    const view = await host.tab(host.as.view())
    await view.open('follow', 'session/follow', follow(id, { activate: true }))
    await view.open('control', 'session/control', {})
    // Only the person's session is in the list, and only it can be opened.
    expect(await host.call(host.as.view(), 'session/list', {})).toMatchObject({ items: [{ sessionId: id }] })
    expect(await host.call(host.as.view(), 'session/page', page(other))).toBe('remote-access/denied')
    expect(await view.open('other', 'session/follow', follow(other))).toContain('remote-access/denied')

    const writes: readonly (readonly [string, object])[] = [
      ['session/prompt', { request: { sessionId: id, requestId: 'v1', mode: 'queue', content: [{ type: 'text', text: 'x' }] } }],
      ['session/cancel', { request: { sessionId: id } }],
      ['session/rename', { request: { sessionId: id, title: 'x' } }],
      ['session/fork', { request: { sessionId: id } }],
      ['session/create', { request: { workspaceId: host.workspace.id } }],
      ['session/selectModel', { request: { sessionId: id, provider: 'fixture', model: 'small' } }],
      ['workspace/archiveSession', { request: { sessionId: id } }],
      ['workspace/delete', { request: { workspaceId: host.workspace.id } }],
      ['workspace/rename', { request: { workspaceId: host.workspace.id, title: 'x' } }],
    ]
    for (const [endpoint, args] of writes) expect(await host.call(host.as.view(), endpoint, args), endpoint).toBe('remote-access/denied')
    expect(session.snapshotEvents()).toHaveLength(events)
    expect(filesIn(join(files.root, 'sessions'))).toEqual(before)
    expect(host.lastSeen()).toEqual(seen)

    session.append('session/title', { title: 'written while viewed' } as never)
    await vi.waitFor(() => { expect(view.got('written while viewed')).toBe(true) }, { timeout: 5000 })
    expect(view.got('a colleague asks')).toBe(false)
  })

  it('serves its files over the exact route, except those that hold secrets', async () => {
    const files = await disk()
    const host = await boot(files)
    const id = await host.session('question')
    files.hc.scope = [id]
    // Two routes of packages that are not mounted here; the admission decides by path.
    for (const [path, method] of [['/api/session.export', 'GET'], ['/api/session/uploadFileBinary', 'POST']] as const) {
      host.ctx.effect(() => host.ctx.connection.fetch.register({ path, methods: [method], requestBody: 'buffered', fetch: () => Promise.resolve(new Response('reached')) }))
    }
    const status = async (route: string, assertion: string, method = 'GET') =>
      (await fetch(`http://127.0.0.1:${host.ctx.webServer.port}${route}`, { method, redirect: 'manual', headers: { 'x-workain-assertion': assertion } })).status
    const cached = async (route: string, assertion: string) => {
      const response = await fetch(`http://127.0.0.1:${host.ctx.webServer.port}${route}`, { headers: { 'x-workain-assertion': assertion } })
      return [response.status, response.headers.get('cache-control')]
    }
    const file = (name: string) => `/api/file?path=${encodeURIComponent(join(files.root, 'work', name))}`
    expect(await status(file('notes.md'), host.as.view())).toBe(403)
    await host.call(host.as.view(), 'session/page', page(id))
    // 302: the handler sends the reader to the address of this version.
    expect(await status(file('notes.md'), host.as.view())).toBe(302)
    // Followed to that address, the browser may keep the file for a person, and never for a view.
    expect(await cached(file('notes.md'), host.as.view())).toEqual([200, 'no-store'])
    expect(await cached(file('notes.md'), host.as.person())).toEqual([200, 'private, max-age=31536000, immutable'])
    expect(await status(file('.env'), host.as.view())).toBe(403)
    expect(await status(file('.env'), host.as.person())).toBe(302)
    expect(await status(`/api/session.export?sessionId=${id}`, host.as.view())).toBe(403)
    expect(await status(`/api/session.export?sessionId=${id}`, host.as.person())).toBe(200)
    expect(await status('/api/session/uploadFileBinary', host.as.view(), 'POST')).toBe(403)
  })
})

describe('a search', () => {
  it('finds the person\'s session behind 25 sessions of colleagues', async () => {
    const files = await disk()
    const host = await boot(files, true)
    const id = await host.session(`${'some more words around it '.repeat(20)} needle`)
    for (let index = 0; index < 25; index += 1) await host.session('needle')
    files.hc.scope = [id]
    const search = { request: { query: 'needle' } }
    // Among everybody's sessions the person's is not in the first 20.
    const first = await host.ctx.sessionQuery.searchSessions({ query: 'needle', limit: 20 })
    expect([first.items.length, first.items.some(item => item.header.id === id)]).toEqual([20, false])
    expect(await host.call(host.as.view(), 'session/search', search)).toMatchObject({ items: [{ sessionId: id }], hasMore: false })
    expect(files.hc.record).toEqual(['search needle'])
  })
})

describe('without a yes', () => {
  it('requests are refused and connections end within 10 seconds, and it comes back by itself', async () => {
    const files = await disk()
    const host = await boot(files)
    const id = await host.session('question')
    files.hc.scope = [id]
    const view = await host.tab(host.as.view())
    await view.open('follow', 'session/follow', follow(id))
    // Longer than a yes: it is renewed.
    await new Promise((resolve) => { setTimeout(resolve, 12_000) })
    expect(view.state.closedAtMs).toBeUndefined()

    files.hc.reachable = false
    const since = performance.now()
    await vi.waitFor(() => { expect(view.state.closedAtMs).toBeDefined() }, { timeout: LIMIT_MS, interval: 10 })
    process.stdout.write(`VIEW harness-control gone: ${(view.state.closedAtMs! - since).toFixed(0)} ms to the closed WebSocket\n`)
    expect(await host.call(host.as.view(), 'session/page', page(id))).toBe('remote-access/denied')
    host.ctx.sessions.get(id)!.append('session/title', { title: 'written after' } as never)
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    expect(view.got('written after')).toBe(false)

    files.hc.reachable = true
    expect(await host.call(host.as.view(), 'session/page', page(id))).toBeTypeOf('object')
    files.hc.open = false
    const again = await host.tab(host.as.view())
    const endedAt = performance.now()
    await vi.waitFor(() => { expect(again.state.closedAtMs).toBeDefined() }, { timeout: LIMIT_MS, interval: 10 })
    process.stdout.write(`VIEW ended by the admin: ${(again.state.closedAtMs! - endedAt).toFixed(0)} ms to the closed WebSocket\n`)
    expect(await host.call(host.as.view(), 'session/list', {})).toBe('remote-access/denied')
  })

  it('a repeated yes, another view, another person, and another Host open nothing', async () => {
    const files = await disk()
    const host = await boot(files)
    const id = await host.session('question')
    files.hc.scope = [id]
    for (const assertion of [host.as.view({ id: 'v_other' }), host.as.view({ person: 13 }), host.as.view({}, { uid: 14 })]) {
      expect(await host.call(assertion, 'session/page', page(id))).toBe('remote-access/denied')
    }
    for (const claims of [{ ws: ORGANIZATION + 1 }, { hgen: GENERATION - 1 }]) expect(await host.call(host.as.view({}, claims), 'session/page', page(id))).toBe(401)
    files.hc.replay = true
    // The first answer is new, and good for the list; the next question gets it again.
    expect(await host.call(host.as.view(), 'session/list', {})).toMatchObject({ items: [{ sessionId: id }] })
    expect(await host.call(host.as.view(), 'session/page', page(id))).toBe('remote-access/denied')
  })
})

describe('the admin\'s own tab and the view, used in turn', () => {
  it('neither ends nor widens the other', async () => {
    const files = await disk()
    const host = await boot(files)
    const id = await host.session('question')
    const other = await host.session('a colleague asks')
    files.hc.scope = [id]
    const own = await host.tab(host.as.admin())
    const view = await host.tab(host.as.view())
    await own.open('follow', 'session/follow', follow(other))
    await view.open('follow', 'session/follow', follow(id))
    const rename = (assertion: string, title: string) => host.call(assertion, 'workspace/rename', { request: { workspaceId: host.workspace.id, title } })
    for (let round = 0; round < 3; round += 1) {
      expect(await rename(host.as.admin(), `round ${round}`)).toBeTypeOf('object')
      expect(await rename(host.as.view(), 'by the view')).toBe('remote-access/denied')
      expect(await host.call(host.as.admin(), 'session/page', page(other))).toBeTypeOf('object')
      expect(await host.call(host.as.view(), 'session/page', page(other))).toBe('remote-access/denied')
    }
    expect([own.state.closedAtMs, view.state.closedAtMs]).toEqual([undefined, undefined])
    expect(host.ctx.workainIdentity.currentRole({ tenantId: String(ORGANIZATION), subjectId: String(ADMIN) })).toBe('tenant-admin')

    // The end of the view is not the end of the admin's own work.
    files.hc.open = false
    await vi.waitFor(() => { expect(view.state.closedAtMs).toBeDefined() }, { timeout: LIMIT_MS })
    expect(own.state.closedAtMs).toBeUndefined()
    expect(await rename(host.as.admin(), 'after the view')).toBeTypeOf('object')

    // Nor the other way round.
    files.hc.open = true
    const next = await host.tab(host.as.view())
    await next.open('follow', 'session/follow', follow(id))
    await writeFile(join(files.root, 'home', 'agent-policy.json'), JSON.stringify({ version: 1, members: { [PERSON]: 'member' } }))
    await vi.waitFor(() => { expect(own.state.closedAtMs).toBeDefined() }, { timeout: LIMIT_MS })
    expect(next.state.closedAtMs).toBeUndefined()
  })
})
