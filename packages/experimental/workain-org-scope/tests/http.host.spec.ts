/**
 * Organization admission and roles over real HTTP (harness-control#2268 R1 AC1.1, AC1.2, AC1.6).
 *
 * The Host core boots through the Loader exactly as a profile composes it: webserver, connection,
 * typert registry, remote access, gateway, tenancy, workain-identity and workain-org-scope. The
 * Session, Workspace, settings and credentials controllers are the production services, mounted on
 * the same root. `pluginManager` is a same-namespace stand-in: the production manager needs the
 * Loader's profile context and a package manager, and the access decision depends only on the
 * action name, which the stand-in declares identically (`pluginManager/installBundle`, ...).
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as ApiRemotes from '../../../api/remotes/src/index.ts'
import SettingsController from '@deepseek-ai/dsh-api-settings-controller'
import WorkspaceController from '@deepseek-ai/dsh-api-workspace-controller'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import * as Tenancy from '@deepseek-ai/dsh-experimental-tenancy'
import * as FrontendStatic from '@deepseek-ai/dsh-host-frontend-static'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as WorkainIdentity from '@deepseek-ai/dsh-workain-identity'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSessionTestController } from '../../../api/session-controller/tests/test-remote.ts'
import { PluginPackages } from '../../../boot/app-boot/src/profile-resolution/service.ts'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { LocalFileSystem } from '../../../fs/fs-local/src/index.ts'
import * as OrgScope from '../src/index.ts'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { load } from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import Group from '@deepseek-ai/cordis-plugin-group'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import McpServerManager from '@deepseek-ai/dsh-mcp-manager'
import * as Persona from '@deepseek-ai/dsh-persona'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { LlmAdapter, type LlmModelInfo, type LlmProviderInfo } from '@deepseek-ai/dsh-llm'

const ORGANIZATION = 7
const GENERATION = 3
const SESSION = SessionId('workain-http-session')

/** Stand-in for the production plugin manager's Remote namespace; see the module comment. */
class PluginManagerStandIn extends TypertRemoteService {
  readonly calls: string[] = []
  constructor(ctx: Context) {
    super(ctx, 'pluginManagerStandIn', { namespace: 'pluginManager' })
  }

  @Remote
  installBundle(spec: string): { readonly ok: true } {
    this.calls.push(`install:${spec}`)
    return { ok: true }
  }

  @Remote
  setPluginEnabled(id: string, enabled: boolean): { readonly ok: true } {
    this.calls.push(`plugin:${id}:${String(enabled)}`)
    return { ok: true }
  }

  @Remote
  setBundleEnabled(name: string, enabled: boolean): { readonly ok: true } {
    this.calls.push(`bundle:${name}:${String(enabled)}`)
    return { ok: true }
  }
}

/** Stand-in for the `schedule` namespace (upstream Schedule and the extended-schedules clock). */
class ScheduleStandIn extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'scheduleStandIn', { namespace: 'schedule' })
  }

  @Remote('create')
  remoteCreate(request: { readonly title: string }): { readonly created: string } {
    return { created: request.title }
  }

  @Remote
  deleteInactive(): { readonly deleted: number } {
    return { deleted: 0 }
  }
}

/** Stand-in for `betterWorkspaceTitles/read`, which names the sessions it reads. */
class TitlesStandIn extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'titlesStandIn', { namespace: 'betterWorkspaceTitles' })
  }

  @Remote({ resources: { session: (request: { readonly sessionIds: readonly SessionId[] }) => request.sessionIds } })
  read(request: { readonly sessionIds: readonly SessionId[] }): { readonly count: number } {
    return { count: request.sessionIds.length }
  }
}

/** A provider with two models and no streaming, so `session/selectModel` has something to select. */
class TwoModelAdapter extends LlmAdapter {
  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Fixture' }
  }

  override listModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([
      { provider: 'fixture', id: 'small', name: 'Small' },
      { provider: 'fixture', id: 'large', name: 'Large' },
    ])
  }

  override async *stream(): AsyncIterable<never> {}
}

/** Exact routes registered at granted paths; the admission decides by path, method and session. */
/** Core routes, registered on the root Context. */
const GRANTED_FIXTURE_ROUTES = [
  ['/api/session/uploadFileBinary', 'POST'],
  ['/api/plugin-manager/detail-file', 'GET'],
] as const

/** The released prompt dry-run's manifest (`prompt-dryrun@0.3.1`, hc#2443 S6), verbatim: it declares no routes. */
const PROMPT_DRYRUN_MANIFEST_URL = new URL('./fixtures/prompt-dryrun-0.3.1.package.json', import.meta.url)
const PROMPT_DRYRUN_MANIFEST = JSON.parse(await readFile(PROMPT_DRYRUN_MANIFEST_URL, 'utf8')) as Record<string, unknown>

/**
 * Plugin packages, installed in the Host's `node_modules` and mounted by the Loader by their bare
 * name, as a profile mounts them (harness-control#2443 S7). Each registers its routes; what people may
 * reach comes from its own `package.json` (`dsh.workainRoutes`) or from org-scope's vetted overlay.
 */
interface FixturePlugin {
  readonly manifest: Record<string, unknown>
  readonly routes: readonly (readonly [string, string])[]
}

const FIXTURE_PLUGINS: readonly FixturePlugin[] = [
  // The released prompt dry-run's real manifest: it declares nothing, so the interim overlay grants its route (admins only).
  { manifest: { ...PROMPT_DRYRUN_MANIFEST, main: 'index.js', exports: { '.': './index.js', './package.json': './package.json' } }, routes: [['/api/workain/system-prompt/dry-run', 'POST']] },
  // No declaration of their own: org-scope's interim overlay grants their routes.
  { manifest: { name: 'dsh-board' }, routes: [['/api/dsh-board', 'GET'], ['/api/dsh-board.mutate', 'POST']] },
  { manifest: { name: '@workain/dsh-better-workspace' }, routes: [['/api/better-workspace/presets/list', 'POST'], ['/api/better-workspace/presets/set', 'POST']] },
  // Declares a member grant on a core route besides its own: refused whole, so its own route stays closed too.
  {
    manifest: { name: 'rogue-plugin', dsh: { workainRoutes: { version: 1, namespace: 'rogue', routes: [
      { path: '/api/rogue/use', methods: ['POST'], audience: 'member' },
      { path: '/api/plugin-manager/detail-file', methods: ['GET'], audience: 'member' },
    ] } } },
    routes: [['/api/rogue/use', 'POST']],
  },
  // A well-formed declaration with an admin route.
  {
    manifest: { name: 'tidy-plugin', dsh: { workainRoutes: { version: 1, namespace: 'tidy', routes: [
      { path: '/api/tidy/use', methods: ['POST'], audience: 'member' },
      { path: '/api/tidy/configure', methods: ['POST'], audience: 'admin' },
    ] } } },
    routes: [['/api/tidy/use', 'POST'], ['/api/tidy/configure', 'POST'], ['/api/tidy/undeclared', 'POST']],
  },
]

/** Write each fixture plugin into `<root>/node_modules`. */
async function installFixturePlugins(root: string): Promise<void> {
  for (const plugin of FIXTURE_PLUGINS) {
    const name = plugin.manifest.name as string
    const dir = join(root, 'node_modules', ...name.split('/'))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js', ...plugin.manifest }))
    await writeFile(join(dir, 'index.js'), [
      `export const name = ${JSON.stringify(name)}`,
      'export const inject = [\'connection\']',
      'export function apply(ctx) {',
      ...plugin.routes.map(([path, method]) => `  ctx.effect(() => ctx.connection.fetch.register({ path: ${JSON.stringify(path)}, methods: [${JSON.stringify(method)}], requestBody: 'buffered', fetch: () => Promise.resolve(new Response('reached ${path}')) }))`),
      '}',
      '',
    ].join('\n'))
  }
}

interface Host {
  readonly ctx: Context
  readonly origin: string
  readonly key: Buffer
  readonly root: string
  readonly plugins: PluginManagerStandIn
  /** Every Host-wide default model save, in order (`agentDefaultModel.saveSelection`). */
  readonly defaultSaves: { readonly provider: string; readonly model: string }[]
}

const hosts: Host[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) {
    await host.ctx.fiber.dispose()
    await rm(host.root, { recursive: true, force: true })
  }
})

async function boot(options: { readonly analyst?: boolean } = {}): Promise<Host> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-workain-http-')))
  const key = randomBytes(32)
  const keyFile = join(root, 'identity.key')
  await writeFile(keyFile, JSON.stringify({ v: 1, ws: ORGANIZATION, hgen: GENERATION, key: key.toString('base64url') }), { mode: 0o600 })
  const distIndex = join(root, 'index.html')
  await writeFile(distIndex, '<head></head><body>workain fixture</body>')
  const rows = [
    { name: '@deepseek-ai/dsh-credentials-local', config: { path: join(root, '.credentials.yaml'), watch: false } },
    { name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: 0 } },
    { name: '@deepseek-ai/dsh-client-connection' },
    { name: '@deepseek-ai/dsh-host-frontend-static', config: { distIndex } },
    { name: '@deepseek-ai/dsh-typert-registry' },
    { name: '@deepseek-ai/dsh-api-remote-access' },
    { name: '@deepseek-ai/dsh-api-gateway' },
    { name: '@deepseek-ai/dsh-experimental-tenancy' },
    { name: '@deepseek-ai/dsh-workain-identity', config: { keyFile } },
    // Longer than any case here: scope changes must arrive through the feeder's events, not its timer.
    { name: '@deepseek-ai/dsh-workain-org-scope', config: { refreshMs: 20_000 } },
  ]
  await installFixturePlugins(root)
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    ...rows.map(row => `- ${JSON.stringify({ ...row, name: `cordis:${row.name}` })}`),
    // Bare package names: the Loader imports these from the Host's node_modules.
    ...FIXTURE_PLUGINS.map(plugin => `- ${JSON.stringify({ name: plugin.manifest.name })}`),
  ].join('\n') + '\n')
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(root).href + '/'
  try {
    await ctx.plugin(PluginPackages, {})
    await ctx.plugin(Loader)
    Object.assign(ctx.loader.builtins, {
      include: Include,
      '@deepseek-ai/dsh-credentials-local': LocalCredentials,
      '@deepseek-ai/dsh-host-webserver': WebServer,
      '@deepseek-ai/dsh-client-connection': Connection,
      '@deepseek-ai/dsh-host-frontend-static': FrontendStatic,
      '@deepseek-ai/dsh-typert-registry': TypertRegistry,
      '@deepseek-ai/dsh-api-remote-access': RemoteAccess,
      '@deepseek-ai/dsh-api-gateway': TypertGateway,
      '@deepseek-ai/dsh-experimental-tenancy': Tenancy,
      '@deepseek-ai/dsh-workain-identity': WorkainIdentity,
      '@deepseek-ai/dsh-workain-org-scope': OrgScope,
    })
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await ctx.loader.await()

    // Production Session, Workspace and settings controllers on the same root.
    await mountAgentLoopTestDependencies(ctx)
    ctx.effect(() => ctx.llm.registerAdapter(['fixture'], new TwoModelAdapter()))
    const loop = await mountAgentLoopTestHarness(ctx)
    const defaultSaves: { provider: string; model: string }[] = []
    await createSessionTestController(ctx, {
      defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      cwd: root,
      saveDefaultModelSelection: (selection) => { defaultSaves.push({ provider: selection.provider, model: selection.model }) },
    })
    // Created before the Workspace stand-in for session persistence below, which only lists.
    await loop.create(SESSION, {}, { cwd: root })
    await ctx.plugin(Storage)
    ctx.storage.backend.register('memory', new MemoryStorageBackend())
    const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
    ctx.storage.mount('domain', storageDomain)
    ctx.provide('storageDomain', storageDomain)
    // The analyst case creates sessions over HTTP, so it stores them; the others only list.
    if (options.analyst === true) await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    else ctx.provide('sessionPersistence', { list: () => Promise.resolve([]) } as never)
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(WorkspaceController, { documentsDirectory: root })
    await ctx.plugin(SettingsController)
    if (options.analyst === true) await mountAnalystPreset(ctx, root)
    const plugins = new PluginManagerStandIn(ctx)
    new ScheduleStandIn(ctx)
    new TitlesStandIn(ctx)
    for (const [path, method] of GRANTED_FIXTURE_ROUTES) {
      ctx.effect(() => ctx.connection.fetch.register({
        path, methods: [method], requestBody: 'buffered', fetch: () => Promise.resolve(new Response(`reached ${path}`)),
      }))
    }
    // One route of each owner-only class (F3): an exact Fetch route and a raw route gated by requestRejection.
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/workain-fixture.owner', methods: ['GET'], requestBody: 'buffered', fetch: () => Promise.resolve(new Response('owner route')),
    }))
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact', path: '/workain-fixture/raw',
      handler: (request, response) => {
        const rejection = ctx.connection.requestRejection(request)
        response.writeHead(rejection ?? 200)
        response.end(rejection === undefined ? 'raw route' : 'refused')
      },
    }))
    expect(ctx.webServer.port).toBeGreaterThan(0)
    const host = { ctx, origin: `http://127.0.0.1:${ctx.webServer.port}`, key, root, plugins, defaultSaves }
    hosts.push(host)
    return host
  } catch (error) {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

const ANALYST = 'workain-ai-analyst'
// harness-control#2443 S6: the preset ships as the release @workain/dsh-ai-analyst-preset; this is the byte-identical
// copy of its bundle patch (workain/host-package/fixtures/README.md).
const PRESET_PATCH = new URL('../../../../workain/host-package/fixtures/ai-analyst-preset.cordis.patch.yml', import.meta.url)
const MCP_FIXTURE_SERVER = fileURLToPath(new URL('../../../mcp/mcp-client/tests/fixture-server.ts', import.meta.url))

/**
 * The Host composition the analyst preset meets in production: the preset registry, a plain
 * default preset, a tool some Host plugin registers globally, the MCP fleet with one real stdio
 * server connected, and the released preset's own `preset-workain-ai-analyst` row mounted by the Loader
 * through the real `@deepseek-ai/dsh-agent-preset` schema.
 */
async function mountAnalystPreset(ctx: Context, root: string): Promise<void> {
  ctx.loader.builtins.group = Group
  Object.assign(ctx.loader.builtins, {
    '@deepseek-ai/dsh-agent-preset': AgentPreset,
    '@deepseek-ai/dsh-persona': Persona,
    '@deepseek-ai/dsh-tool-executor-native': NativeToolExecutor,
  })
  await ctx.plugin(AgentPresets, { default: 'standard' })
  await ctx.plugin({ inject: ['agentPresets'], async* apply(child: Context) { yield await child.agentPresets.register({ id: 'standard', plugins: [] }) } })
  ctx.tools.register({
    name: 'host_global_tool',
    description: 'a tool some Host plugin registers globally',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: () => Promise.resolve('global'),
  })
  await ctx.plugin(McpServerManager, {
    servers: { fixture: { transport: 'stdio', command: process.execPath, args: [MCP_FIXTURE_SERVER], startupTimeoutMs: 30_000 } },
  })
  await vi.waitFor(() => {
    expect(ctx.mcpManager.list().find(entry => entry.name === 'fixture')?.status.state).toBe('connected')
  }, { timeout: 30_000 })
  const patch = load(await readFile(PRESET_PATCH, 'utf8'), { schema: entryListSchema }) as { insert?: { id: string; name: string; config: { id?: string; plugins: { name: string }[] } }[] }[]
  const row = patch.flatMap(layer => layer.insert ?? []).find(entry => entry.config?.id === ANALYST)
  if (row === undefined) throw new Error(`the preset fixture declares no ${ANALYST} preset`)
  // Shipped names resolve through the Loader's builtins here, from the profile's node_modules on a Host.
  const config = { ...row.config, plugins: row.config.plugins.map(child => ({ ...child, name: `cordis:${child.name}` })) }
  // Mounted the way a bundle patch's `insert` is: an entry list read by the Loader, which keeps each
  // row's own id (`Loader.create` assigns ids itself). JSON is valid YAML.
  const file = join(root, 'workain-analyst.cordis.yml')
  await writeFile(file, JSON.stringify([{ id: row.id, name: `cordis:${row.name}`, config }]))
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(file).href } })
  await ctx.loader.await()
  const mounted = [...ctx.loader.entries()].find(entry => entry.options.id === row.id)
  expect(mounted?.options.name).toBe(`cordis:${row.name}`)
  expect(mounted?.fiber).toBeDefined()
}

type Role = 'admin' | 'member'

function assertion(host: Host, role: Role, overrides: Readonly<Record<string, unknown>> = {}, key: Buffer = host.key): string {
  const now = Math.floor(Date.now() / 1000)
  const payload = { exp: now + 60, hgen: GENERATION, iat: now, role, uid: role === 'admin' ? 11 : 12, username: role, ws: ORGANIZATION, ...overrides }
  const segment = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `v1.${segment}.${createHmac('sha256', key).update(segment, 'ascii').digest('base64url')}`
}

interface RpcResult { status: number; ok: boolean; code: string | undefined; body: unknown }

async function rpc(host: Host, header: string | undefined, endpoint: string, args: object): Promise<RpcResult> {
  const response = await fetch(`${host.origin}/api/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...header === undefined ? {} : { 'x-workain-assertion': header } },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args } }),
  })
  const text = await response.text()
  let body: unknown = text
  try { body = JSON.parse(text) } catch { /* plain-text refusal (401/403 from admission) stays text */ }
  const result = typeof body === 'object' && body !== null && 'result' in body
    ? (body as { result?: { ok?: boolean; error?: { code?: string } } }).result
    : undefined
  return { status: response.status, ok: result?.ok === true, code: result?.error?.code, body }
}

/** Wait until the feeder has published this Host's organization scope. */
async function scopeReady(host: Host, workspaceId?: string): Promise<void> {
  await vi.waitFor(() => {
    expect(host.ctx.tenantScope.isFresh(String(ORGANIZATION), Date.now())).toBe(true)
    expect(host.ctx.tenantScope.allowsSession(String(ORGANIZATION), SESSION)).toBe(true)
    if (workspaceId !== undefined) expect(host.ctx.tenantScope.allowsWorkspace(String(ORGANIZATION), workspaceId)).toBe(true)
  })
}

describe('AC1.1 admission refuses 401 without a valid assertion', () => {
  it('refuses missing, forged, expired, other-organization and stale-generation assertions and admits a valid one', async () => {
    const host = await boot()
    await scopeReady(host)
    const call = (header: string | undefined) => rpc(host, header, 'session/list', {})
    const now = Math.floor(Date.now() / 1000)
    expect((await call(undefined)).status).toBe(401)
    expect((await call(assertion(host, 'member', {}, randomBytes(32)))).status).toBe(401)
    expect((await call(assertion(host, 'member', { iat: now - 120, exp: now - 60 }))).status).toBe(401)
    expect((await call(assertion(host, 'member', { ws: ORGANIZATION + 1 }))).status).toBe(401)
    expect((await call(assertion(host, 'member', { hgen: GENERATION - 1 }))).status).toBe(401)
    // The door's retry carries a fresh assertion for this generation and is admitted.
    expect((await call(assertion(host, 'member'))).ok).toBe(true)
    // The Host's own cookie path is not a fall-through once the resolver is registered.
    const exchange = await fetch(host.ctx.connection.authenticatedUrl(`${host.origin}/`), {
      redirect: 'manual', headers: { 'x-workain-assertion': assertion(host, 'member') },
    })
    const setCookie = exchange.headers.get('set-cookie')?.split(';')[0]
    expect(setCookie).toMatch(/^dsh-auth-/)
    const owner = await fetch(`${host.origin}/api/session/list`, {
      method: 'POST', headers: { cookie: setCookie ?? '', 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'session/list', payload: { args: {} } }),
    })
    expect(owner.status).toBe(401)
  })

  it('admits the front door asserted paths: the token handshake and re-check, the document GET, and the API', async () => {
    const host = await boot()
    await scopeReady(host)
    const tokenUrl = host.ctx.connection.authenticatedUrl(`${host.origin}/`)
    // (c) HostBroker handshake: the launch token alone is refused, and so is an asserted wrong token.
    const bare = await fetch(tokenUrl, { redirect: 'manual' })
    expect(bare.status).toBe(401)
    expect(bare.headers.get('set-cookie')).toBeNull()
    const wrong = await fetch(`${host.origin}/?token=${'x'.repeat(43)}`, { redirect: 'manual', headers: { 'x-workain-assertion': assertion(host, 'admin') } })
    expect(wrong.status).toBe(401)
    expect(wrong.headers.get('set-cookie')).toBeNull()
    // The asserted handshake mints the cookie the door routes on.
    const handshake = await fetch(tokenUrl, { redirect: 'manual', headers: { 'x-workain-assertion': assertion(host, 'admin') } })
    expect(handshake.status).toBe(303)
    const cookie = handshake.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(cookie).toMatch(/^dsh-auth-/)
    // (c) re-check and (b) document GET: the cookie plus an assertion; the cookie alone is refused.
    expect((await fetch(`${host.origin}/`, { headers: { cookie } })).status).toBe(401)
    const document = await fetch(`${host.origin}/`, { headers: { cookie, 'x-workain-assertion': assertion(host, 'admin') } })
    expect(document.status).toBe(200)
    expect(await document.text()).toContain('workain fixture')
    // (a) forward_auth: the door forwards an empty header when it has no assertion; that is refused.
    expect((await rpc(host, '', 'session/list', {})).status).toBe(401)
    expect((await rpc(host, assertion(host, 'admin'), 'session/list', {})).ok).toBe(true)
  })

  it('serves the index only to an admitted caller, rendered with that caller and not the owner', async () => {
    const host = await boot()
    await scopeReady(host)
    expect((await fetch(`${host.origin}/`)).status).toBe(401)
    const page = await fetch(`${host.origin}/`, { headers: { 'x-workain-assertion': assertion(host, 'member') } })
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain('workain fixture')
    expect(html).not.toMatch(/"owner":true/)
  })
})

describe('AC1.2 a member is refused Host administration that an org admin is allowed', () => {
  it('decides plugins, settings, credentials and workspace delete by role, over HTTP', async () => {
    const host = await boot()
    const workspace = await host.ctx.workspaceRegistry.create(host.root)
    await scopeReady(host, String(workspace.id))
    const member = assertion(host, 'member')
    const admin = assertion(host, 'admin')
    const cases: readonly (readonly [string, object])[] = [
      ['pluginManager/installBundle', { spec: 'dsh-example@1.0.0' }],
      ['pluginManager/setPluginEnabled', { id: 'example', enabled: true }],
      ['pluginManager/setBundleEnabled', { name: 'dsh-example', enabled: false }],
      ['settings/update', { ns: 'example', patch: { a: 1 }, expectedRevision: undefined }],
      ['credentials/describe', { refs: ['EXAMPLE_KEY'] }],
      ['credentials/set', { ref: 'EXAMPLE_KEY', value: 'example-value' }],
      ['credentials/unset', { ref: 'EXAMPLE_KEY' }],
    ]
    for (const [endpoint, args] of cases) {
      const refused = await rpc(host, member, endpoint, args)
      expect({ endpoint, code: refused.code }).toEqual({ endpoint, code: 'remote-access/denied' })
      const allowed = await rpc(host, admin, endpoint, args)
      expect({ endpoint, code: allowed.code }).not.toEqual({ endpoint, code: 'remote-access/denied' })
    }
    // Every admin call reached its service; no member call did.
    expect(host.plugins.calls).toEqual(['install:dsh-example@1.0.0', 'plugin:example:true', 'bundle:dsh-example:false'])
    // Credentials are the production controller over the local credential file.
    expect((await rpc(host, admin, 'credentials/set', { ref: 'EXAMPLE_KEY', value: 'v' })).ok).toBe(true)

    const deleteArgs = { request: { workspaceId: workspace.id } }
    expect((await rpc(host, member, 'workspace/delete', deleteArgs)).code).toBe('remote-access/denied')
    expect(host.ctx.workspaceRegistry.get(workspace.id)).toBeDefined()
    const deleted = await rpc(host, admin, 'workspace/delete', deleteArgs)
    expect(deleted.ok).toBe(true)
    expect(host.ctx.workspaceRegistry.get(workspace.id)).toBeUndefined()
  })

  it('leaves a member the session surface: list and prompt are allowed', async () => {
    const host = await boot()
    await scopeReady(host)
    const member = assertion(host, 'member')
    expect((await rpc(host, member, 'session/list', {})).ok).toBe(true)
    const prompt = await rpc(host, member, 'session/prompt', {
      request: { sessionId: SESSION, requestId: 'member-1', mode: 'queue', content: [{ type: 'text', text: 'hello' }] },
    })
    expect(prompt.ok).toBe(true)
  })
})

describe('AC1.4 owner-only routes are refused for every human', () => {
  it('refuses exact Fetch routes and requestRejection routes for a member and an admin', async () => {
    const host = await boot()
    await scopeReady(host)
    for (const role of ['member', 'admin'] as const) {
      const headers = { 'x-workain-assertion': assertion(host, role) }
      expect((await fetch(`${host.origin}/api/workain-fixture.owner`, { headers })).status, role).toBe(403)
      expect((await fetch(`${host.origin}/workain-fixture/raw`, { headers })).status, role).toBe(403)
    }
    expect((await fetch(`${host.origin}/workain-fixture/raw`)).status).toBe(401)
  })
})

describe('F5 daily-use grants: members keep chat and plugin use; configuration stays with admins', () => {
  async function route(host: Host, header: string, path: string, method: string): Promise<number> {
    return (await fetch(`${host.origin}${path}`, { method, headers: { 'x-workain-assertion': header } })).status
  }

  it('opens member routes to members and admins and admin routes to admins only', async () => {
    const host = await boot()
    await scopeReady(host)
    const member = assertion(host, 'member')
    const admin = assertion(host, 'admin')
    const upload = `/api/session/uploadFileBinary?sessionId=${SESSION}`
    expect(await route(host, member, upload, 'POST')).toBe(200)
    expect(await route(host, member, '/api/session/uploadFileBinary?sessionId=not-in-this-org', 'POST')).toBe(403)
    for (const path of ['/api/dsh-board', '/api/dsh-board.mutate', '/api/better-workspace/presets/list']) {
      const method = path === '/api/dsh-board' ? 'GET' : 'POST'
      expect({ path, status: await route(host, member, path, method) }).toEqual({ path, status: 200 })
      expect({ path, status: await route(host, admin, path, method) }).toEqual({ path, status: 200 })
    }
    for (const [path, method] of [['/api/better-workspace/presets/set', 'POST'], ['/api/plugin-manager/detail-file', 'GET'], ['/api/workain/system-prompt/dry-run', 'POST']] as const) {
      expect({ path, status: await route(host, member, path, method) }).toEqual({ path, status: 403 })
      expect({ path, status: await route(host, admin, path, method) }).toEqual({ path, status: 200 })
    }
  })

  it('serves chat files over HTTP only from the organization\'s workspaces (hc#2905)', async () => {
    const host = await boot()
    // The session controller mounts its file route once a filesystem provider is there.
    await host.ctx.plugin(LocalFileSystem, { cwd: host.root })
    const directory = join(host.root, 'files-ws')
    await mkdir(directory)
    await writeFile(join(directory, 'image.png'), 'image')
    await writeFile(join(host.root, 'canary.txt'), 'canary')
    const workspace = await host.ctx.workspaceRegistry.create(directory)
    await scopeReady(host, String(workspace.id))
    for (const role of ['member', 'admin'] as const) {
      const get = (path: string) => fetch(`${host.origin}/api/file?path=${encodeURIComponent(path)}`, { headers: { 'x-workain-assertion': assertion(host, role) } })
      // `fetch` follows the redirect to the versioned address.
      const image = await get(join(directory, 'image.png'))
      expect({ role, status: image.status, body: await image.text(), redirected: image.redirected }).toEqual({ role, status: 200, body: 'image', redirected: true })
      expect({ role, status: (await get(join(host.root, 'canary.txt'))).status }).toEqual({ role, status: 403 })
    }
  })

  it('grants a mounted plugin\'s own declared routes, and nothing of a refused or undeclared one (hc#2443 S7)', async () => {
    const host = await boot()
    await scopeReady(host)
    const member = assertion(host, 'member')
    const admin = assertion(host, 'admin')
    const orgScope = [...host.ctx.loader.entries()].find(entry => entry.options.name === 'cordis:@deepseek-ai/dsh-workain-org-scope')
    const errors = vi.spyOn(orgScope!.fiber!.ctx.logger, 'error').mockImplementation(() => {})
    expect(await route(host, member, '/api/tidy/use', 'POST')).toBe(200)
    expect(await route(host, member, '/api/tidy/configure', 'POST')).toBe(403)
    expect(await route(host, admin, '/api/tidy/configure', 'POST')).toBe(200)
    // Registered, but declared by nobody: default deny.
    expect(await route(host, admin, '/api/tidy/undeclared', 'POST')).toBe(403)
    // The rogue declaration reaches into the core's namespace: refused whole, its own route stays closed.
    expect(await route(host, admin, '/api/rogue/use', 'POST')).toBe(403)
    expect(await route(host, member, '/api/plugin-manager/detail-file', 'GET')).toBe(403)
    // Refused loudly, once.
    expect(errors.mock.calls.map(call => String(call[0]))).toEqual([
      expect.stringMatching(
        /route grants of rogue-plugin refused, nothing granted: .*"\/api\/plugin-manager\/detail-file" is outside the namespace "rogue"/u,
      ),
    ])
  })

  it('lets members use schedules and session titles, and keeps deleteInactive with admins', async () => {
    const host = await boot()
    await scopeReady(host)
    const member = assertion(host, 'member')
    const admin = assertion(host, 'admin')
    // harness-control#2906: a task that opens new sessions names a workspace; one for an existing session names none.
    const directory = join(host.root, 'schedule-ws')
    await mkdir(directory)
    const workspace = await host.ctx.workspaceRegistry.create(directory)
    await scopeReady(host, String(workspace.id))
    const task = (target?: unknown) => ({ request: { title: 'daily', ...(target === undefined ? {} : { target }) } })
    for (const person of [member, admin]) {
      expect((await rpc(host, person, 'schedule/create', task({ kind: 'new', create: { cwd: directory } }))).ok).toBe(true)
      expect((await rpc(host, person, 'schedule/create', task({ kind: 'session', sessionId: SESSION }))).ok).toBe(true)
      for (const target of [undefined, { kind: 'new', create: { cwd: host.root } }]) {
        expect((await rpc(host, person, 'schedule/create', task(target))).code).toBe('remote-access/denied')
      }
    }
    expect((await rpc(host, member, 'schedule/deleteInactive', {})).code).toBe('remote-access/denied')
    expect((await rpc(host, admin, 'schedule/deleteInactive', {})).ok).toBe(true)
    expect((await rpc(host, member, 'betterWorkspaceTitles/read', { request: { sessionIds: [SESSION] } })).ok).toBe(true)
    expect((await rpc(host, member, 'betterWorkspaceTitles/read', { request: { sessionIds: ['not-in-this-org'] } })).code)
      .toBe('remote-access/denied')
  })
})

describe('AC1.6 a prompt records the prompting member', () => {
  it('writes the member principal onto the accepted prompt source', async () => {
    const host = await boot()
    await scopeReady(host)
    const result = await rpc(host, assertion(host, 'member'), 'session/prompt', {
      request: { sessionId: SESSION, requestId: 'member-attributed', mode: 'queue', content: [{ type: 'text', text: 'who am I' }] },
    })
    expect(result.ok).toBe(true)
    const session = host.ctx.sessions.get(SESSION)
    if (session === undefined) throw new Error('fixture session is not live')
    const sources = session.snapshotEvents()
      .flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted.map(item => item.source) : [])
    expect(sources).toContainEqual({
      kind: 'user',
      rpcId: 'member-attributed',
      principal: { kind: 'tenant', tenantId: String(ORGANIZATION), subjectId: '12', roles: ['tenant-member'], displayName: 'member' },
    })
  })
})

describe('hc#2270 M7 the AI-analyst preset over HTTP', () => {
  it('lets a member create a workspace session on it, with no tools although the Host has MCP and global tools', { timeout: 90_000 }, async () => {
    const host = await boot({ analyst: true })
    const workspace = await host.ctx.workspaceRegistry.create(host.root)
    await scopeReady(host, String(workspace.id))
    const member = assertion(host, 'member')
    const admin = assertion(host, 'admin')

    const created = await rpc(host, member, 'session/create', { request: { workspaceId: workspace.id, agentPreset: ANALYST } })
    expect(created.ok, JSON.stringify(created.body)).toBe(true)
    const value = (created.body as { result: { value: { sessionId: SessionId; agentPreset?: string } } }).result.value
    expect(value.agentPreset).toBe(ANALYST)
    const analyst = host.ctx.agents.get(value.sessionId)
    if (analyst === undefined) throw new Error('created session has no live agent')
    expect(host.ctx.tools.schemas(analyst).map(row => row.name)).toEqual([])
    // What the model is offered: the executor's description in the assembled prompt.
    expect((await host.ctx.systemPrompt.assemble(assembleContextFor(analyst))).tools).toEqual([])

    // Control on the same Host: the default preset does receive both kinds of global tool.
    const plain = await rpc(host, member, 'session/create', { request: { workspaceId: workspace.id } })
    expect(plain.ok).toBe(true)
    const plainId = (plain.body as { result: { value: { sessionId: SessionId } } }).result.value.sessionId
    const plainAgent = host.ctx.agents.get(plainId)
    if (plainAgent === undefined) throw new Error('control session has no live agent')
    const plainTools = (await host.ctx.systemPrompt.assemble(assembleContextFor(plainAgent))).tools.map(row => row.name)
    expect(plainTools).toContain('host_global_tool')
    expect(plainTools.some(name => name.startsWith('mcp__fixture__'))).toBe(true)

    // A cwd instead of a workspace names no resource the tenant owns: refused for every tenant role.
    for (const header of [member, admin]) {
      expect((await rpc(host, header, 'session/create', { request: { cwd: host.root, agentPreset: ANALYST } })).code).toBe('remote-access/denied')
    }
  })
})

describe('hc#2270 a member chooses the model of its own session over HTTP', () => {
  it('admits session/selectModel for member and admin; only the admin pick becomes the Host default', async () => {
    const host = await boot()
    await scopeReady(host)
    const member = assertion(host, 'member')
    const admin = assertion(host, 'admin')
    const agent = host.ctx.agents.get(SESSION)
    if (agent === undefined) throw new Error('fixture session has no live agent')

    const picked = await rpc(host, member, 'session/selectModel', { request: { sessionId: SESSION, provider: 'fixture', model: 'large' } })
    expect(picked.code, JSON.stringify(picked.body)).toBeUndefined()
    expect(picked.ok).toBe(true)
    expect(agent.model.current()).toMatchObject({ provider: 'fixture', model: 'large' })
    // A member holds the action on the session only: the Host-wide default is untouched.
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(host.defaultSaves).toEqual([])

    expect((await rpc(host, admin, 'session/selectModel', { request: { sessionId: SESSION, provider: 'fixture', model: 'small' } })).ok).toBe(true)
    expect(agent.model.current()).toMatchObject({ provider: 'fixture', model: 'small' })
    await vi.waitFor(() => { expect(host.defaultSaves).toEqual([{ provider: 'fixture', model: 'small' }]) })

    // Still scoped: a session outside the organization is refused, and no assertion is no access.
    expect((await rpc(host, member, 'session/selectModel', { request: { sessionId: 'not-in-this-org', provider: 'fixture', model: 'large' } })).code)
      .toBe('remote-access/denied')
    expect((await rpc(host, undefined, 'session/selectModel', { request: { sessionId: SESSION, provider: 'fixture', model: 'large' } })).ok).toBe(false)
  })
})

describe('hc#2934 an open page learns of a new session', () => {
  it('sends the session\'s list row to members and admins of the organization, and to no other', async () => {
    // This variant stores the sessions it creates.
    const host = await boot({ analyst: true })
    await host.ctx.plugin(ApiRemotes)
    await scopeReady(host)
    const lifetime = new AbortController()
    const received = async (tenantId: string, role: 'tenant-member' | 'tenant-admin') => {
      const events: { readonly event: string; readonly args: readonly unknown[] }[] = []
      const peer = new Peer(host.ctx, { principal: { kind: 'tenant', tenantId, subjectId: role, roles: [role] } as never })
      const stream = await host.ctx.typertGateway.wireStream.open('$events', { args: {} }, (async function* () {})(), peer, lifetime.signal)
      const frames = stream[Symbol.asyncIterator]()
      expect((await frames.next()).value).toMatchObject({ type: 'ready' })
      void (async () => {
        for (;;) {
          const frame = await frames.next()
          if (frame.done === true) return
          events.push(frame.value as never)
        }
      })().catch(() => undefined)
      return events
    }
    const added = (events: Awaited<ReturnType<typeof received>>) => events
      .filter(frame => frame.event === 'api-session/added').map(frame => frame.args[0] as Record<string, unknown>)
    const member = await received(String(ORGANIZATION), 'tenant-member')
    const admin = await received(String(ORGANIZATION), 'tenant-admin')
    const other = await received(String(ORGANIZATION + 1), 'tenant-member')

    const parent = SessionId('hc2934-parent')
    const child = SessionId('hc2934-child')
    await host.ctx.agentLoop.create(parent, {}, { cwd: host.root })
    // The loop's typed options name the folder only; the parent is a header field like any other.
    await host.ctx.agentLoop.create(child, {}, { cwd: host.root, parentSession: parent } as { cwd: string })
    for (const events of [member, admin]) {
      await vi.waitFor(() => {
        expect(added(events)).toContainEqual(expect.objectContaining({ sessionId: parent, cwd: host.root, blank: true }))
        expect(added(events)).toContainEqual(expect.objectContaining({ sessionId: child, parentSessionId: parent }))
      })
    }
    expect(added(other)).toEqual([])
    lifetime.abort()
  })
})
