/**
 * The list of reads of a view (harness-control#2938): everything that is not on it is refused, whatever the Host says
 * yes to, and nothing on it can wake a session. The endpoints are read from the sources, so a new one is covered too.
 */
import { globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RemoteAccessBinding, RemoteAccessResource } from '@deepseek-ai/dsh-api-remote-access/types'
import type { ConnectionFetchAdmissionRequest } from '@deepseek-ai/dsh-client-connection'
import type { ViewObject, ViewPrincipal, WorkainViews } from '@deepseek-ai/dsh-workain-identity'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { collectRouteGrants, parseRouteDeclaration } from '../src/route-grants.ts'
import { CORE_ROUTE_GRANTS, routeGrantOf } from '../src/routes.ts'
import { isSecretPath } from '../src/secret-paths.ts'
import { VETTED_ROUTE_OVERLAY } from '../src/vetted-routes.ts'
import { createViewAdmission, ROW_PROJECTIONS, VIEW_REFUSED_READS, VIEW_ROLES, viewPolicy, type ViewHost } from '../src/views.ts'
import { remoteEndpoints } from './remote-endpoints.ts'

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const VIEW: ViewPrincipal = { kind: 'tenant-view', tenantId: '7', viewId: 'v_1', adminId: '11', personId: '12' }

let base: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'hc2938-views-')))
  mkdirSync(join(base, 'ws', 'docs'), { recursive: true })
  mkdirSync(join(base, 'ws', '.ssh'))
  mkdirSync(join(base, 'other'))
  for (const file of ['ws/notes.md', 'ws/docs/page.html', 'ws/.env', 'ws/.ssh/config', 'other/notes.md']) writeFileSync(join(base, file), 'x')
  symlinkSync('../.env', join(base, 'ws', 'docs', 'harmless.txt'))
  symlinkSync('notes.md', join(base, 'ws', 'server.pem'))
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

/** A Host with sessions `own` (of the person, with subagent `child`), `second` (theirs too) and `foreign`. */
function rig() {
  const state = { asked: [] as ViewObject[], open: true, refuse: new Set<string>(), opened: new Set<string>(), searched: new Set<string>() }
  const views: WorkainViews = {
    confirm: (_view, object = { kind: 'list', id: null }) => {
      state.asked.push(object)
      if (state.open && object.id !== null && !state.refuse.has(object.id)) (object.kind === 'session' ? state.opened : state.searched).add(object.id)
      return Promise.resolve()
    },
    sessions: () => state.open ? new Set(['own', 'second']) : undefined,
    opened: () => state.open ? state.opened : new Set(),
    searched: (_view, text) => state.open && state.searched.has(text),
    confirmBy: () => undefined,
    onChange: () => () => {},
  }
  const known = ['own', 'child', 'second', 'foreign', 'orphan']
  const host: ViewHost = {
    views,
    sessions: () => known,
    rootOf: id => id === 'child' ? 'own' : id === 'orphan' || !known.includes(id) ? undefined : id,
    workspaces: () => [{ id: 'w1', sessionIds: ['foreign', 'own'] }, { id: 'w2', sessionIds: ['foreign'] }],
    folderOf: id => id === 'own' ? join(base, 'ws') : id === 'foreign' ? join(base, 'other') : undefined,
    admitFile: path => !path.includes('home'),
    changedFile: (_id, seq, index) => seq === 4 ? [
      { path: 'src/a.ts' }, { path: '.env' }, { path: '../x/id_rsa' },
      { path: 'example.ini', oldPath: 'credentials.ini' }, { path: 'src/b.ts', oldPath: 'src/a.ts' },
    ][index] : undefined,
    ownsJob: (sessionId, jobId) => jobId === `job-of-${sessionId}`,
  }
  const policy = viewPolicy(host)
  /** Decide as `remoteAccess.decide()` does. */
  const decide = (action: string, resources: readonly RemoteAccessResource[], args?: Readonly<Record<string, unknown>>): string => {
    for (const resource of resources) {
      let reason: string | undefined
      const allowed = policy.bindings(VIEW).some((binding: RemoteAccessBinding) => {
        if (JSON.stringify(binding.resource) !== JSON.stringify(resource)) return false
        if (!(binding.role.actions as readonly string[]).includes(action)) return false
        const decision = (binding.condition as ((request: object) => { kind: string; reason?: string }) | undefined)
          ?.({ action, resource, ...args === undefined ? {} : { args } }) ?? { kind: 'allow' }
        reason ??= decision.reason
        return decision.kind === 'allow'
      })
      if (!allowed) return reason ?? policy.explain!({ principal: VIEW, action: action as never, resources }) ?? 'no-allow'
    }
    return 'allow'
  }
  /** One call as the Gateway makes it: prepare, then decide. */
  const call = async (action: string, resources: readonly RemoteAccessResource[], args: Readonly<Record<string, unknown>> = {}) => {
    await policy.prepare!({ principal: VIEW, action: action as never, resources, args })
    return decide(action, resources, args)
  }
  const plugins = collectRouteGrants(
    Object.keys(VETTED_ROUTE_OVERLAY).map(name => ({ name, manifest: { name } })),
    VETTED_ROUTE_OVERLAY,
  ).grants
  const admission = createViewAdmission(host, path => routeGrantOf(path, plugins))
  const admit = async (target: string, method = 'GET', principal: object = VIEW) => {
    const url = new URL(target, 'http://dsh.internal')
    const answer = await admission({ path: url.pathname, method, url, peer: { principal } } as unknown as ConnectionFetchAdmissionRequest)
    // What a view reads is never kept by a cache.
    expect(answer).not.toBe(true)
    return answer === 'no-store'
  }
  return { state, policy, decide, call, admit, plugins }
}
const session = (id: string) => ({ kind: 'session', id }) as unknown as RemoteAccessResource
const workspace = (id: string) => ({ kind: 'workspace', id }) as unknown as RemoteAccessResource
const GLOBAL = { kind: 'global' } as const

const ENDPOINTS = globSync('packages/*/*/src/**/*.ts', { cwd: ROOT }).flatMap((file) => {
  const source = readFileSync(join(ROOT, file), 'utf8')
  if (!/^\s*@Remote\b/mu.test(source)) return []
  const names = [...source.matchAll(/super\(ctx, '([^']+)'(?:, \{ namespace: '([^']+)' \})?/gu)].map(match => match[2] ?? match[1]!)
  if (names.length === 0) throw new Error(`cannot read the Remote namespace in ${file}`)
  return names.flatMap(name => remoteEndpoints(source).map(method => ({ action: `${name}/${method}`, source })))
})
const LISTED = new Set(VIEW_ROLES.flatMap(role => [...role.actions as readonly string[]]))

describe('the list', () => {
  it('is exactly this one', () => {
    expect([...LISTED].sort()).toEqual([
      'agentPresets/list', 'betterWorkspaceTitles/read', 'event:api-session/activity', 'event:api-session/added', 'event:api-session/status',
      'job/follow', 'job/list', 'messageFeedback/list', 'officeKit/generation', 'officeKit/render', 'permissionPresets/catalog',
      'session/attachment', 'session/control', 'session/events', 'session/follow', 'session/list', 'session/modelCatalog', 'session/observeEvent',
      'session/observeProjections', 'session/observeState', 'session/page', 'session/projections', 'session/search', 'session/state', 'session/wait',
      'toolResults/watch', 'workspace/follow', 'workspaceFiles/changes', 'workspaceFiles/list', 'workspaceFiles/read', 'workspaceFiles/readBytes',
      'workspaceFiles/search', 'workspaceFiles/stat',
    ])
    expect(Object.keys(VIEW_REFUSED_READS).filter(action => LISTED.has(action))).toEqual([])
  })

  it('refuses every other Remote endpoint of the core and its plugins, on an open session too', async () => {
    expect(ENDPOINTS.length).toBeGreaterThan(150)
    const { call } = rig()
    await call('session/page', [session('own')])
    const answers = await Promise.all(ENDPOINTS.filter(({ action }) => !LISTED.has(action)).flatMap(({ action }) =>
      [[GLOBAL], [session('own')], [workspace('w1')]].map(async resources => `${action}: ${await call(action, resources)}`)))
    expect(answers.length).toBeGreaterThan(300)
    expect(answers.filter(answer => !answer.endsWith(': view-read-only'))).toEqual([])
  })

  it('names only endpoints that exist, and none that takes an Agent or a Session', () => {
    const known = new Map(ENDPOINTS.map(({ action, source }) => [action, source]))
    // `betterWorkspaceTitles` is a plugin of its own repository.
    const core = [...LISTED].filter(action => !action.startsWith('event:') && action !== 'betterWorkspaceTitles/read')
    expect(core.filter(action => !known.has(action))).toEqual([])
    const waking = core.filter((action) => {
      const method = action.split('/')[1]!
      const signature = new RegExp(String.raw`@Remote[^\n]*\n\s*(?:async )?\*?\s*(?:${method}|\w+)\(([^)]*)\)`, 'gu')
      return [...known.get(action)!.matchAll(signature)]
        .filter(match => match[0].includes(method))
        .some(match => /:\s*(?:Agent|Session)\b(?!\w)/u.test(match[1]!))
    })
    expect(waking).toEqual([])
  })

  it('opens no route that writes, and only these', () => {
    const { plugins } = rig()
    const open = Object.entries({ ...CORE_ROUTE_GRANTS, ...plugins }).filter(([, grant]) => grant.view)
    expect(open.map(([path]) => path).sort()).toEqual([
      '/api/changes.diff', '/api/changes.summary', '/api/file', '/api/present.host',
    ])
    expect(open.filter(([, grant]) => grant.methods.includes('POST'))).toEqual([])
  })
})

describe('a call', () => {
  it('needs a yes for the session it names', async () => {
    const { state, call, decide } = rig()
    expect(decide('session/page', [session('own')], {})).toBe('view-not-confirmed')
    expect(await call('session/page', [session('own')])).toBe('allow')
    // Another session of the same person asks for itself, and harness-control may refuse.
    state.refuse.add('second')
    expect(await call('session/page', [session('second')])).toBe('view-not-confirmed')
    expect(await call('job/list', [session('own'), session('second')])).toBe('view-not-confirmed')
    expect(state.asked.filter(object => object.kind === 'session').map(object => object.id)).toEqual(['own', 'second', 'own', 'second'])
  })

  it('refuses a session outside the view, and one this Host does not know', async () => {
    const { state, call, decide } = rig()
    state.refuse.add('foreign')
    for (const id of ['foreign', 'orphan', 'unknown']) {
      expect(await call('session/page', [session(id)]), id).toBe('no-allow')
      expect(decide('session/list', [session(id)]), id).toBe('no-allow')
    }
    expect(state.asked.some(object => object.id === 'unknown' || object.id === 'orphan')).toBe(false)
  })

  it('counts a subagent as the session that started it', async () => {
    const { state, call } = rig()
    expect(await call('session/page', [session('child')])).toBe('allow')
    expect(state.asked).toContainEqual({ kind: 'session', id: 'own' })
    expect(state.asked).not.toContainEqual({ kind: 'session', id: 'child' })
  })

  it('lists names in the view, and live state only of opened sessions', async () => {
    const { call, decide } = rig()
    expect(await call('session/list', [GLOBAL])).toBe('allow')
    for (const action of ['session/list', 'event:api-session/status']) expect(decide(action, [session('second')])).toBe('allow')
    expect(decide('session/control', [session('own')])).toBe('view-not-confirmed')
    await call('session/page', [session('own')])
    expect(decide('session/control', [session('own')])).toBe('allow')
    expect(decide('session/control', [session('second')])).toBe('view-not-confirmed')
    expect(decide('workspace/follow', [workspace('w1')])).toBe('allow')
    expect(decide('workspace/follow', [workspace('w2')])).toBe('no-allow')
  })

  it('searches only for a text that is on record', async () => {
    const { state, call, decide } = rig()
    const search = (query: unknown) => ({ request: { query } })
    expect(decide('session/search', [GLOBAL], search('one'))).toBe('view-not-confirmed')
    expect(await call('session/search', [GLOBAL], search('one'))).toBe('allow')
    expect(state.asked).toContainEqual({ kind: 'search', id: 'one' })
    expect(decide('session/search', [GLOBAL], search('two'))).toBe('view-not-confirmed')
    for (const args of [search(' '), search(1), {}, { request: 'x' }]) expect(await call('session/search', [GLOBAL], args)).toBe('view-not-confirmed')
  })

  it('gets nothing without a yes to the view', async () => {
    const { state, policy, call } = rig()
    await call('session/page', [session('own')])
    state.open = false
    expect(policy.bindings(VIEW)).toEqual([])
    expect(await call('session/list', [GLOBAL])).toBe('no-allow')
  })

  it('tells the page what it may call before anything is opened', () => {
    const { decide, policy } = rig()
    for (const action of ['session/follow', 'workspaceFiles/read']) expect(decide(action, [session('own')])).toBe('allow')
    expect(decide('session/search', [GLOBAL])).toBe('allow')
    expect(policy.passive).toBe(true)
    expect(policy.sameCaller!(VIEW, VIEW)).toBe(false)
  })
})

describe('what leaves the Host', () => {
  const row = (sessionId: string, values: object) => ({ sessionId, running: true, projections: { kind: 'sequenced', asOfSeq: 9, values } })
  const full = { title: 'a title', sessionListMetadata: { blank: false }, inbox: ['queued text'], userQuestions: ['q'], goal: 'g', newOne: 'x' }

  it('is only the title and state of a session that is not opened, in the list and in events', async () => {
    const { policy, call } = rig()
    const names = { title: 'a title', sessionListMetadata: { blank: false } }
    const list = { items: [row('own', full), row('child', full), row('second', full), row('unknown', full), row('second', { goal: 'g' }), { sessionId: 'own' }] }
    expect(policy.narrow!(VIEW, 'session/list', list)).toEqual({ items: [
      row('own', names), row('child', names), row('second', names), row('unknown', names), { sessionId: 'second', running: true }, { sessionId: 'own' },
    ] })
    expect(policy.narrow!(VIEW, 'event:api-session/added', [row('own', full)])).toEqual([row('own', names)])
    // The value is shared with everybody else who gets it.
    expect(list.items[0]).toEqual(row('own', full))
    expect([...ROW_PROJECTIONS]).toEqual(['title', 'sessionListMetadata'])

    await call('session/page', [session('own')])
    expect(policy.narrow!(VIEW, 'session/list', { items: [row('own', full), row('child', full), row('second', full)] }))
      .toEqual({ items: [row('own', full), row('child', full), row('second', names)] })
    expect(policy.narrow!(VIEW, 'event:api-session/added', [row('own', full)])).toEqual([row('own', full)])
  })

  it('has no job without an owner', async () => {
    const { policy, call } = rig()
    const jobs = [{ id: 'a', owner: 'own' }, { id: 'b' }]
    expect(policy.narrow!(VIEW, 'job/list', { type: 'rows', jobs })).toEqual({ type: 'rows', jobs: [jobs[0]] })
    const read = (jobId: string) => call('job/follow', [session('own')], { request: { sessionId: 'own', jobId } })
    expect(await read('job-of-own')).toBe('allow')
    expect(await read('job-without-owner')).toBe('view-job-not-shown')
    expect(await call('job/follow', [GLOBAL], { request: { jobId: 'job-without-owner' } })).toBe('no-allow')
  })

  it('is everything else as it is', () => {
    const value = { any: 'thing' }
    expect(rig().policy.narrow!(VIEW, 'session/page', value)).toBe(value)
  })
})

describe('files', () => {
  it('shows content in the folder of the session, but not of files that hold secrets', async () => {
    const { call } = rig()
    const ask = (action: string, args: object) => call(action, [session('own')], args as Record<string, unknown>)
    for (const [path, expected] of [
      ['notes.md', 'allow'], [`${base}/ws/notes.md`, 'allow'], ['.env', 'view-file-not-shown'], ['.ssh/config', 'view-file-not-shown'],
      // A link cannot give a secret another name, nor a secret name another content.
      ['docs/harmless.txt', 'view-file-not-shown'], ['server.pem', 'view-file-not-shown'], ['../other/notes.md', 'view-file-not-shown'],
      [`${base}/other/notes.md`, 'view-file-not-shown'], ['home/x.md', 'view-file-not-shown'],
    ] as const) {
      for (const action of ['workspaceFiles/read', 'officeKit/render']) expect(await ask(action, { path }), `${action} ${path}`).toBe(expected)
      expect(await ask('workspaceFiles/readBytes', { path, options: {} }), path).toBe(expected)
    }
    expect(await ask('workspaceFiles/readBytes', { path: '../notes.md', options: { baseFile: 'docs/page.html' } })).toBe('allow')
    expect(await ask('workspaceFiles/readBytes', { path: '../.env', options: { baseFile: 'docs/page.html' } })).toBe('view-file-not-shown')
    expect(await ask('workspaceFiles/readBytes', { path: '../../other/notes.md', options: { baseFile: 'docs/page.html' } })).toBe('view-file-not-shown')
    // The name of a secret file is shown.
    for (const action of ['workspaceFiles/stat', 'workspaceFiles/changes', 'workspaceFiles/list']) expect(await ask(action, { path: '.env' })).toBe('allow')
    expect(await ask('workspaceFiles/search', { request: {} })).toBe('allow')
  })

  it('shows none of a session without a folder, or without a yes', async () => {
    const { call, decide } = rig()
    expect(decide('workspaceFiles/read', [session('own')], { path: 'notes.md' })).toBe('view-not-confirmed')
    expect(await call('workspaceFiles/read', [session('second')], { path: 'notes.md' })).toBe('view-file-not-shown')
  })

  it.each([
    '.env', '.env.local', 'prod.env', 'a/.envrc', '.git/config', 'x/.AWS/anything', 'deploy/secrets/readme', '.npmrc', '.netrc', 'id_rsa', 'ID_ED25519',
    'server.key', 'cert.PEM', 'vault.kdbx', 'terraform.tfstate', 'credentials', 'credentials.json', '.credentials.yaml', 'aws-credentials', 'token',
    'api_token.txt', 'client.secret.yml', 'tokens.json', 'service-account-prod.json', 'client_secret_1.json', 'kubeconfig-dev', '.docker/config.json',
    'terraform.tfstate.backup', 'prod.env.bak', 'server.key.bak', 'credentials.csv', 'auth.json', '.s3cfg', '.npmrc~', 'id_rsa.old',
  ])('takes %s for a secret', (path) => { expect(isSecretPath(path)).toBe(true) })

  it.each([
    '', 'README.md', 'src/token.ts', 'src/secrets.test.ts', 'id_rsa.pub', 'environment.md', 'docs/keyboard.md', 'tokenizer.json', 'gitignore', '.gitignore', 'package.json',
    'notes.md.bak', 'auth.ts', 'data.csv', '.bak',
  ])('does not take %s for a secret', (path) => { expect(isSecretPath(path)).toBe(false) })
})

describe('exact routes', () => {
  it('serve what belongs to an opened session', async () => {
    const { state, admit } = rig()
    const file = (path: string) => `/api/file?path=${encodeURIComponent(path)}`
    // No session is named here, so nothing is served before one is open.
    expect(await admit(file(`${base}/ws/notes.md`))).toBe(false)
    expect(await admit('/api/changes.summary?sessionId=own&seq=4')).toBe(true)
    expect(state.asked).toContainEqual({ kind: 'session', id: 'own' })
    expect(await admit(file(`${base}/ws/notes.md`))).toBe(true)
    expect(await admit(file(`${base}/ws/notes.md`), 'HEAD')).toBe(true)
    for (const path of [`${base}/ws/.env`, `${base}/ws/docs/harmless.txt`, `${base}/other/notes.md`, 'notes.md', '']) expect(await admit(file(path)), path).toBe(false)
    expect(await admit('/api/file')).toBe(false)
    expect(await admit(`${file(`${base}/ws/notes.md`)}&path=x`)).toBe(false)
    const diff = (index: string) => admit(`/api/changes.diff?sessionId=child&seq=4&index=${index}`)
    expect(await Promise.all(['0', '1', '2', '9', '-1'].map(diff))).toEqual([true, false, false, false, false])
    // A rename shows what the file held under its old name.
    expect(await Promise.all(['3', '4'].map(diff))).toEqual([false, true])
    expect(await admit('/api/changes.diff?sessionId=own&seq=5&index=0')).toBe(false)
    expect(await admit('/api/present.host?sessionId=own&seq=1&index=0')).toBe(true)
    for (const path of ['/api/changes.summary', '/api/changes.diff', '/api/present.host']) expect(await admit(path), path).toBe(false)
  })

  it('refuse another session, no yes, another method, and everybody who is not a view', async () => {
    const { state, admit } = rig()
    state.refuse.add('foreign')
    for (const id of ['foreign', 'unknown']) expect(await admit(`/api/changes.summary?sessionId=${id}&seq=1`)).toBe(false)
    expect(await admit('/api/changes.summary?sessionId=own&sessionId=foreign&seq=1')).toBe(false)
    expect(await admit('/api/present.host?sessionId=own', 'POST')).toBe(false)
    const own = '/api/changes.summary?sessionId=own&seq=4'
    expect(await admit(own)).toBe(true)
    expect(await admit(own, 'GET', { kind: 'tenant', tenantId: '7', subjectId: '11', roles: ['tenant-admin'] })).toBe(false)
    for (const path of ['/api/dsh-board', '/api/dsh-board.tracker', '/api/workain-forge']) expect(await admit(path), path).toBe(false)
    state.open = false
    expect(await admit(own)).toBe(false)
  })

  it('are closed unless the grant names views, for every route and method', async () => {
    const { admit, plugins } = rig()
    const all = Object.entries({ ...CORE_ROUTE_GRANTS, ...plugins })
    expect(all.length).toBeGreaterThan(55)
    for (const [path, grant] of all) {
      for (const method of ['GET', 'HEAD', 'POST']) {
        if (grant.view && method !== 'POST') continue
        expect(await admit(`${path}?sessionId=own`, method), `${method} ${path}`).toBe(false)
      }
    }
    expect(await admit('/api/not-granted')).toBe(false)
  })

  it('can be declared by a plugin, for reads only', () => {
    const declare = (route: object) => () => parseRouteDeclaration({ version: 1, namespace: 'x', routes: [{ path: '/api/x', audience: 'member', ...route }] })
    expect(declare({ methods: ['GET', 'HEAD'], view: true })().routes[0]).toEqual({ path: '/api/x', methods: ['GET', 'HEAD'], audience: 'member', view: true })
    expect(declare({ methods: ['GET'] })().routes[0]).not.toHaveProperty('view')
    for (const route of [{ methods: ['POST'], view: true }, { methods: ['GET', 'POST'], view: true }, { methods: ['GET'], view: false }, { methods: ['GET'], view: 'yes' }]) {
      expect(declare(route)).toThrow(/view must be true, on a route with only GET and HEAD/)
    }
  })
})
