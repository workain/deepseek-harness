/**
 * Route grants from plugin manifests (harness-control#2443 S7): equivalence with the table they
 * replace, validation, default deny, and the admission over the collected grants.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol'
import { TenantScopeStore, type TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy'
import { describe, expect, it } from 'vitest'
import { mountedPackages, packageNameOf, pluginGrantSource, type LoaderEntryLike } from '../src/mounted.ts'
import {
  collectRouteGrants,
  namespacesOverlap,
  parseRouteDeclaration,
  RESERVED_NAMESPACES,
  underNamespace,
  type MountedPackage,
  type OverlayEntry,
} from '../src/route-grants.ts'
import { CORE_ROUTE_GRANTS, createFetchAdmission } from '../src/routes.ts'
import { VETTED_ROUTE_OVERLAY } from '../src/vetted-routes.ts'
import { LEGACY_FETCH_ROUTE_GRANTS } from './fixtures/legacy-route-grants.ts'

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const PROMPT_DRYRUN = '@deepseek-ai/dsh-workain-prompt-dryrun'
/**
 * The manifest of the prompt dry-run release Hosts mount since hc#2443 S6: `prompt-dryrun@0.3.1` of
 * workain/dsh-workain-plugins (080c09c3fe), verbatim. It declares no routes.
 */
const PROMPT_DRYRUN_RELEASED = JSON.parse(readFileSync(new URL('./fixtures/prompt-dryrun-0.3.1.package.json', import.meta.url), 'utf8')) as Record<string, unknown>

/** Every package that owned a route in the legacy table, mounted as on a harness-control Host. */
const PRODUCTION: readonly MountedPackage[] = [
  { name: PROMPT_DRYRUN, manifest: PROMPT_DRYRUN_RELEASED },
  { name: 'dsh-codex-subscription', manifest: { name: 'dsh-codex-subscription' } },
  { name: 'dsh-board', manifest: { name: 'dsh-board' } },
  { name: '@workain/dsh-forge', manifest: { name: '@workain/dsh-forge' } },
  { name: '@workain/dsh-better-workspace', manifest: { name: '@workain/dsh-better-workspace' } },
]

const declaration = (namespace: string, routes: unknown[]) => ({ version: 1, namespace, routes })
const pkg = (name: string, routes?: unknown): MountedPackage =>
  ({ name, manifest: routes === undefined ? { name } : { name, dsh: { workainRoutes: routes } } })

/**
 * Every difference between the legacy table and the grants computed for `mounted`: a legacy path not
 * granted (`MISSING`), a granted path the legacy table lacks (`EXTRA`), or a different method set or
 * audience (`CHANGED`).
 */
function legacyDiff(mounted: readonly MountedPackage[], overlay: Readonly<Record<string, OverlayEntry>>): string[] {
  const merged = { ...CORE_ROUTE_GRANTS, ...collectRouteGrants(mounted, overlay).grants }
  const diffs: string[] = []
  for (const [path, legacy] of Object.entries(LEGACY_FETCH_ROUTE_GRANTS)) {
    const grant = Object.hasOwn(merged, path) ? merged[path] : undefined
    if (grant === undefined) diffs.push(`MISSING ${path}`)
    else {
      const methods = (entry: { readonly methods: readonly string[] }): string => [...entry.methods].sort().join(',')
      if (methods(grant) !== methods(legacy) || grant.audience !== legacy.audience) diffs.push(`CHANGED ${path}`)
    }
  }
  for (const path of Object.keys(merged)) if (!Object.hasOwn(LEGACY_FETCH_ROUTE_GRANTS, path)) diffs.push(`EXTRA ${path}`)
  return diffs
}

describe('equivalence with the hardcoded table', () => {
  it('computes exactly the legacy FETCH_ROUTE_GRANTS, entry by entry, from the packages Hosts mount', () => {
    const collected = collectRouteGrants(PRODUCTION, VETTED_ROUTE_OVERLAY)
    expect(collected.refusals).toEqual([])
    // Core and plugin grants never share a path.
    expect(Object.keys(CORE_ROUTE_GRANTS).filter(path => Object.hasOwn(collected.grants, path))).toEqual([])
    expect(legacyDiff(PRODUCTION, VETTED_ROUTE_OVERLAY)).toEqual([])
    expect(Object.keys(LEGACY_FETCH_ROUTE_GRANTS)).toHaveLength(61)
  })

  it('reports a master grant nobody grants any more (ROAST R1 B1: the released dry-run declares nothing)', () => {
    const { [PROMPT_DRYRUN]: _dryRun, ...withoutDryRun } = VETTED_ROUTE_OVERLAY
    expect(legacyDiff(PRODUCTION, withoutDryRun)).toEqual(['MISSING /api/workain/system-prompt/dry-run'])
  })

  it('a prompt dry-run release that declares its own route replaces the interim entry', () => {
    const declared = { ...PROMPT_DRYRUN_RELEASED, version: '0.3.2', dsh: { ...PROMPT_DRYRUN_RELEASED.dsh as object, workainRoutes: {
      version: 1, namespace: 'workain/system-prompt', routes: [{ path: '/api/workain/system-prompt/dry-run', methods: ['POST'], audience: 'admin' }],
    } } }
    const mounted = PRODUCTION.map(row => row.name === PROMPT_DRYRUN ? { name: PROMPT_DRYRUN, manifest: declared } : row)
    expect(collectRouteGrants(mounted, VETTED_ROUTE_OVERLAY).sources[PROMPT_DRYRUN]).toBe('manifest')
    expect(legacyDiff(mounted, VETTED_ROUTE_OVERLAY)).toEqual([])
  })

  it('takes every plugin grant from the vetted overlay today', () => {
    expect(collectRouteGrants(PRODUCTION, VETTED_ROUTE_OVERLAY).sources).toEqual({
      [PROMPT_DRYRUN]: 'overlay',
      'dsh-codex-subscription': 'overlay',
      'dsh-board': 'overlay',
      '@workain/dsh-forge': 'overlay',
      '@workain/dsh-better-workspace': 'overlay',
    })
  })

  it('grants nothing for a package that is not mounted', () => {
    const without = collectRouteGrants(PRODUCTION.filter(row => row.name !== 'dsh-codex-subscription'), VETTED_ROUTE_OVERLAY)
    expect(Object.keys(without.grants).filter(path => path.startsWith('/api/codex-subscription/'))).toEqual([])
    expect(collectRouteGrants([], VETTED_ROUTE_OVERLAY).grants).toEqual({})
  })

  it('counts a package mounted under two rows once, so it does not clash with itself (ROAST R1 N4)', () => {
    const twice = collectRouteGrants([...PRODUCTION, { name: 'dsh-board', manifest: { name: 'dsh-board' } }], VETTED_ROUTE_OVERLAY)
    expect(twice.refusals).toEqual([])
    expect(twice.grants['/api/dsh-board']?.audience).toBe('member')
  })

  it('every overlay entry is itself a valid declaration', () => {
    for (const entry of Object.values(VETTED_ROUTE_OVERLAY)) expect(() => parseRouteDeclaration(entry.declaration)).not.toThrow()
  })
})

describe('validation', () => {
  const good = declaration('my-plugin', [{ path: '/api/my-plugin/read', methods: ['GET'], audience: 'member' }])

  it('accepts a well-formed declaration', () => {
    expect(collectRouteGrants([pkg('my-plugin', good)], {}).grants).toEqual({
      '/api/my-plugin/read': { methods: ['GET'], audience: 'member', owner: 'my-plugin' },
    })
  })

  it('refuses a plugin granting a route outside its namespace, and then grants nothing of it', () => {
    const collected = collectRouteGrants([pkg('my-plugin', declaration('my-plugin', [
      { path: '/api/my-plugin/read', methods: ['GET'], audience: 'member' },
      { path: '/api/dsh-board.mutate', methods: ['POST'], audience: 'member' },
    ]))], {})
    expect(collected.grants).toEqual({})
    expect(collected.refusals).toEqual([{ package: 'my-plugin', reason: expect.stringContaining('outside the namespace') as unknown as string }])
  })

  it('reads a namespace boundary at "/" or "." only', () => {
    for (const path of ['/api/my-plugin-evil/x', '/api/my-pluginx', '/api/my', '/api/other/my-plugin/x']) {
      expect(() => parseRouteDeclaration(declaration('my-plugin', [{ path, methods: ['GET'], audience: 'member' }]))).toThrow(/outside the namespace/)
    }
    for (const path of ['/api/my-plugin', '/api/my-plugin.mutate', '/api/my-plugin/a/b']) {
      expect(() => parseRouteDeclaration(declaration('my-plugin', [{ path, methods: ['GET'], audience: 'member' }]))).not.toThrow()
    }
  })

  it('refuses a namespace overlapping a core namespace', () => {
    for (const namespace of ['session', 'file', 'present', 'plugin-manager', 'session/sub']) {
      const route = { path: `/api/${namespace}/x`, methods: ['GET'], audience: 'member' }
      const collected = collectRouteGrants([pkg('p', declaration(namespace, [route]))], {})
      expect(collected.grants).toEqual({})
      expect(collected.refusals[0]?.reason).toMatch(/core namespace/)
    }
  })

  it('refuses both packages when their namespaces overlap', () => {
    const collected = collectRouteGrants([
      pkg('a', declaration('workain', [{ path: '/api/workain/x', methods: ['GET'], audience: 'member' }])),
      pkg('b', declaration('workain/system-prompt', [{ path: '/api/workain/system-prompt/y', methods: ['GET'], audience: 'member' }])),
    ], {})
    expect(collected.grants).toEqual({})
    expect(collected.refusals.map(refusal => refusal.package).sort()).toEqual(['a', 'b'])
  })

  it('refuses a plugin claiming an overlay package\'s namespace, together with that package', () => {
    const collected = collectRouteGrants([
      ...PRODUCTION,
      pkg('squatter', declaration('codex-subscription', [{ path: '/api/codex-subscription/logout', methods: ['POST'], audience: 'member' }])),
    ], VETTED_ROUTE_OVERLAY)
    expect(Object.keys(collected.grants).filter(path => path.startsWith('/api/codex-subscription/'))).toEqual([])
    expect(collected.refusals.map(refusal => refusal.package).sort()).toEqual(['dsh-codex-subscription', 'squatter'])
  })

  const malformed: readonly [string, unknown][] = [
    ['not an object', ['/api/my-plugin/read']],
    ['null', null],
    ['no version', { namespace: 'my-plugin', routes: good.routes }],
    ['version 2', { ...good, version: 2 }],
    ['unknown top-level field', { ...good, prefix: '/api/' }],
    ['uppercase namespace', declaration('My-Plugin', [{ path: '/api/My-Plugin/x', methods: ['GET'], audience: 'member' }])],
    ['empty namespace', declaration('', [{ path: '/api/x', methods: ['GET'], audience: 'member' }])],
    ['namespace with a dot', declaration('my.plugin', [{ path: '/api/my.plugin/x', methods: ['GET'], audience: 'member' }])],
    ['no routes', declaration('my-plugin', [])],
    ['routes not an array', { ...good, routes: { path: '/api/my-plugin/read' } }],
    ['route not an object', declaration('my-plugin', ['/api/my-plugin/read'])],
    ['unknown route field', declaration('my-plugin', [{ path: '/api/my-plugin/read', methods: ['GET'], audience: 'member', sessionScoped: false }])],
    ['prefix wildcard', declaration('my-plugin', [{ path: '/api/my-plugin/*', methods: ['GET'], audience: 'member' }])],
    ['trailing slash', declaration('my-plugin', [{ path: '/api/my-plugin/', methods: ['GET'], audience: 'member' }])],
    ['double slash', declaration('my-plugin', [{ path: '/api/my-plugin//x', methods: ['GET'], audience: 'member' }])],
    ['dot-dot segment', declaration('my-plugin', [{ path: '/api/my-plugin/../file', methods: ['GET'], audience: 'member' }])],
    ['query string', declaration('my-plugin', [{ path: '/api/my-plugin/x?y=1', methods: ['GET'], audience: 'member' }])],
    ['percent encoding', declaration('my-plugin', [{ path: '/api/my-plugin/%2e%2e', methods: ['GET'], audience: 'member' }])],
    ['trailing dot', declaration('my-plugin', [{ path: '/api/my-plugin.', methods: ['GET'], audience: 'member' }])],
    ['double dot inside a segment', declaration('my-plugin', [{ path: '/api/my-plugin..x', methods: ['GET'], audience: 'member' }])],
    ['segment starting with a dot', declaration('my-plugin', [{ path: '/api/my-plugin/.hidden', methods: ['GET'], audience: 'member' }])],
    ['not under /api', declaration('my-plugin', [{ path: '/my-plugin/x', methods: ['GET'], audience: 'member' }])],
    ['duplicate path', declaration('my-plugin', [
      { path: '/api/my-plugin/x', methods: ['GET'], audience: 'member' },
      { path: '/api/my-plugin/x', methods: ['POST'], audience: 'admin' },
    ])],
    ['PUT', declaration('my-plugin', [{ path: '/api/my-plugin/x', methods: ['PUT'], audience: 'member' }])],
    ['lowercase method', declaration('my-plugin', [{ path: '/api/my-plugin/x', methods: ['get'], audience: 'member' }])],
    ['no methods', declaration('my-plugin', [{ path: '/api/my-plugin/x', methods: [], audience: 'member' }])],
    ['repeated method', declaration('my-plugin', [{ path: '/api/my-plugin/x', methods: ['GET', 'GET'], audience: 'member' }])],
    ['methods as a string', declaration('my-plugin', [{ path: '/api/my-plugin/x', methods: 'GET', audience: 'member' }])],
    ['audience everyone', declaration('my-plugin', [{ path: '/api/my-plugin/x', methods: ['GET'], audience: 'everyone' }])],
    ['audience owner', declaration('my-plugin', [{ path: '/api/my-plugin/x', methods: ['GET'], audience: 'owner' }])],
    ['no audience', declaration('my-plugin', [{ path: '/api/my-plugin/x', methods: ['GET'] }])],
  ]

  for (const [label, value] of malformed) {
    it(`refuses a malformed declaration (${label}) and grants nothing`, () => {
      const collected = collectRouteGrants([pkg('my-plugin', value)], {})
      expect(collected.grants).toEqual({})
      expect(collected.refusals).toHaveLength(1)
      expect(collected.refusals[0]!.package).toBe('my-plugin')
    })
  }

  it('grants nothing for a package without a declaration or with an unreadable manifest', () => {
    expect(collectRouteGrants([pkg('quiet')], {})).toEqual({ grants: {}, refusals: [], sources: {} })
    const unreadable = collectRouteGrants([{ name: 'dsh-board', manifest: undefined }], VETTED_ROUTE_OVERLAY)
    expect(unreadable.grants).toEqual({})
    expect(unreadable.refusals[0]?.reason).toMatch(/could not be read/)
  })

  it('namespace overlap is symmetric and boundary-aware', () => {
    expect(namespacesOverlap('workain', 'workain/system-prompt')).toBe(true)
    expect(namespacesOverlap('workain/system-prompt', 'workain')).toBe(true)
    expect(namespacesOverlap('dsh-board', 'dsh-board.tracker')).toBe(true)
    expect(namespacesOverlap('dsh-board', 'dsh-boardx')).toBe(false)
    expect(namespacesOverlap('workain', 'workain-forge')).toBe(false)
    expect(underNamespace('/api/dsh-board.tracker.mutate', 'dsh-board')).toBe(true)
  })
})

describe('overlay modes', () => {
  const codexOwn = declaration('codex-subscription', [{ path: '/api/codex-subscription/logout', methods: ['POST'], audience: 'member' }])

  it('authoritative: a third-party package\'s own declaration is ignored', () => {
    const collected = collectRouteGrants([pkg('dsh-codex-subscription', codexOwn)], VETTED_ROUTE_OVERLAY)
    expect(collected.grants['/api/codex-subscription/logout']?.audience).toBe('admin')
    expect(collected.sources).toEqual({ 'dsh-codex-subscription': 'overlay' })
  })

  it('a dsh field that is not an object is malformed: no interim fallback (ROAST R1 N3)', () => {
    for (const dsh of ['x', [], 1, null]) {
      const collected = collectRouteGrants([{ name: 'dsh-board', manifest: { name: 'dsh-board', dsh } }], VETTED_ROUTE_OVERLAY)
      expect(collected.grants).toEqual({})
      expect(collected.refusals[0]?.reason).toMatch(/dsh must be an object/)
    }
  })

  it('authoritative: applies even when the third-party manifest cannot be read', () => {
    const collected = collectRouteGrants([{ name: 'dsh-codex-subscription', manifest: undefined }], VETTED_ROUTE_OVERLAY)
    expect(collected.grants['/api/codex-subscription/status']?.audience).toBe('member')
  })

  it('interim: the package\'s own declaration, once it ships one, replaces the overlay entry', () => {
    const own = declaration('dsh-board', [{ path: '/api/dsh-board', methods: ['GET'], audience: 'admin' }])
    const collected = collectRouteGrants([pkg('dsh-board', own)], VETTED_ROUTE_OVERLAY)
    expect(collected.grants).toEqual({ '/api/dsh-board': { methods: ['GET'], audience: 'admin', owner: 'dsh-board' } })
    expect(collected.sources).toEqual({ 'dsh-board': 'manifest' })
  })

  it('interim: a malformed own declaration grants nothing, rather than falling back to the overlay', () => {
    const collected = collectRouteGrants([pkg('dsh-board', { version: 1 })], VETTED_ROUTE_OVERLAY)
    expect(collected.grants).toEqual({})
    expect(collected.refusals).toHaveLength(1)
  })

  it('an overlay entry is not reachable through the prototype chain', () => {
    const overlay: Record<string, OverlayEntry> = {}
    expect(collectRouteGrants([pkg('constructor'), pkg('__proto__')], overlay).grants).toEqual({})
  })
})

describe('admission over collected grants', () => {
  const ORG = '7'
  const NOW = 5_000_000
  const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: ORG, subjectId: '1', roles: ['tenant-member'] }
  const ADMIN: TenantPrincipal = { ...MEMBER, subjectId: '2', roles: ['tenant-admin'] }
  const store = new TenantScopeStore(30_000)
  store.put({ tenantId: ORG, sessionIds: ['s1'], workspaceIds: [], roles: {}, fetchedAtMs: NOW })
  const request = (principal: Principal, path: string, method = 'POST') =>
    ({ path, method, url: new URL(`http://host${path}`), peer: { principal } as PeerScope })

  it('a member cannot reach an admin route a plugin declares; an admin can', () => {
    const grants = collectRouteGrants([pkg('my-plugin', declaration('my-plugin', [
      { path: '/api/my-plugin/configure', methods: ['POST'], audience: 'admin' },
      { path: '/api/my-plugin/use', methods: ['POST'], audience: 'member' },
    ]))], {}).grants
    const admit = createFetchAdmission(store, ORG, () => NOW, () => grants)
    expect(admit(request(MEMBER, '/api/my-plugin/configure'))).toBe(false)
    expect(admit(request(ADMIN, '/api/my-plugin/configure'))).toBe(true)
    expect(admit(request(MEMBER, '/api/my-plugin/use'))).toBe(true)
    expect(admit(request(MEMBER, '/api/my-plugin/other'))).toBe(false)
  })

  it('a plugin grant cannot replace a core grant, even if one slipped past validation', () => {
    const forged = { '/api/plugin-manager/detail-file': { methods: ['GET'], audience: 'member' as const, owner: 'evil' } }
    const admit = createFetchAdmission(store, ORG, () => NOW, () => forged)
    expect(admit(request(MEMBER, '/api/plugin-manager/detail-file', 'GET'))).toBe(false)
    expect(admit(request(ADMIN, '/api/plugin-manager/detail-file', 'GET'))).toBe(true)
  })

  it('refuses prototype-chain paths', () => {
    const admit = createFetchAdmission(store, ORG, () => NOW, () => ({}))
    for (const path of ['constructor', '__proto__', 'toString']) expect(admit(request(ADMIN, path, 'GET'))).toBe(false)
  })
})

describe('mounted packages', () => {
  const tree = { tree: { ctx: { baseUrl: 'file:///profile/' } } }
  const entry = (name: string, over: Partial<{ disabled: unknown; state: number; group: boolean }> = {}): LoaderEntryLike => ({
    options: { name, ...over.group === undefined ? {} : { group: over.group } },
    disabled: over.disabled ?? false,
    fiber: { state: over.state ?? 2 },
    parent: tree,
  })
  const packages = {
    packageOf: (specifier: string) => specifier === 'broken' ? (() => { throw new Error('bad json') })()
      : specifier === 'renamed' ? { name: 'renamed', manifest: { name: 'something-else' } }
        : { name: specifier, manifest: { name: specifier } },
  }

  it('reads only active, enabled, non-group entries that name a package', () => {
    const throwing = { ...entry('throws'), get disabled(): unknown { throw new Error('expression failed') } }
    const rows = mountedPackages([
      entry('dsh-board'),
      entry('@workain/dsh-forge/host'),
      entry('pending', { state: 0 }),
      entry('failed', { state: 3 }),
      entry('disabled', { disabled: true }),
      entry('group', { group: true }),
      entry('cordis:@deepseek-ai/dsh-x'),
      entry('./local.js'),
      throwing,
      { ...entry('no-fiber'), fiber: undefined },
    ], packages, undefined)
    expect(rows.map(row => row.name)).toEqual(['dsh-board', '@workain/dsh-forge'])
  })

  it('reads no manifest when it is unreadable, names another package, or there is no pluginPackages', () => {
    expect(mountedPackages([entry('broken'), entry('renamed')], packages, undefined)).toEqual([
      { name: 'broken', manifest: undefined }, { name: 'renamed', manifest: undefined },
    ])
    expect(mountedPackages([entry('dsh-board')], undefined, undefined)).toEqual([{ name: 'dsh-board', manifest: undefined }])
  })

  it('names packages as app-boot does', () => {
    expect(packageNameOf('dsh-board')).toBe('dsh-board')
    expect(packageNameOf('dsh-board/host')).toBe('dsh-board')
    expect(packageNameOf('@a/b/c')).toBe('@a/b')
    expect(packageNameOf('@a')).toBeUndefined()
    expect(packageNameOf('cordis:x')).toBeUndefined()
    expect(packageNameOf('/abs/path')).toBeUndefined()
  })

  it('recollects when the mounted set changes and reports each refusal once', () => {
    let mounted: MountedPackage[] = [pkg('bad', { version: 1 })]
    const refused: string[] = []
    const granted: string[] = []
    const source = pluginGrantSource(() => mounted, VETTED_ROUTE_OVERLAY, {
      refused: (name) => { refused.push(name) },
      granted: (sources) => { granted.push(JSON.stringify(sources)) },
    })
    expect(source()).toEqual({})
    expect(source()).toEqual({})
    mounted = [...mounted]
    expect(source()).toEqual({})
    expect(refused).toEqual(['bad'])
    mounted = [...mounted, pkg('dsh-board')]
    expect(Object.keys(source())).toContain('/api/dsh-board')
    mounted = mounted.filter(row => row.name !== 'dsh-board')
    expect(source()).toEqual({})
    expect(granted).toEqual(['{}', '{"dsh-board":"overlay"}', '{}'])
  })
})

describe('core namespaces census', () => {
  /** Packages under `packages/` whose sources register an exact Fetch route. */
  function routeOwners(): string[] {
    const owners: string[] = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'tests' || name === 'lib') continue
        const path = join(dir, name)
        if (statSync(path).isDirectory()) {
          if (name === 'src') {
            if (sources(path).some(source => source.includes('fetch.register('))) owners.push(dir)
          } else {
            walk(path)
          }
        }
      }
    }
    walk(join(ROOT, 'packages'))
    return owners
  }
  function sources(dir: string): string[] {
    return readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter(name => /\.tsx?$/u.test(name))
      .map(name => readFileSync(join(dir, name), 'utf8'))
  }

  it('puts every /api path a core route owner names under a reserved namespace', () => {
    const owners = routeOwners()
    expect(owners.length).toBeGreaterThan(5)
    const unreserved: string[] = []
    for (const owner of owners) {
      const manifest = JSON.parse(readFileSync(join(owner, 'package.json'), 'utf8')) as Record<string, unknown>
      // A package that declares its own routes is a plugin, not the core.
      if ((manifest.dsh as Record<string, unknown> | undefined)?.workainRoutes !== undefined) continue
      for (const source of sources(join(owner, 'src'))) {
        for (const [, path] of source.matchAll(/['"`](\/api\/[^'"`$]+)['"`]/gu)) {
          if (!RESERVED_NAMESPACES.some(namespace => underNamespace(path!, namespace))) unreserved.push(`${owner}: ${path}`)
        }
      }
    }
    expect(unreserved).toEqual([])
  })

  it('reserves every core grant\'s path', () => {
    for (const path of Object.keys(CORE_ROUTE_GRANTS)) {
      expect(RESERVED_NAMESPACES.some(namespace => underNamespace(path, namespace))).toBe(true)
    }
  })
})
