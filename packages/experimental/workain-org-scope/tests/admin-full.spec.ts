/**
 * The organization admin's full rights on its own Host, and the line they stop at
 * (harness-control#2270, operator decision 2026-12-12: «админ должен полные права иметь, а остальные
 * роли мы будем чуть позже делать»). Decided through the real `remoteAccess.decide()`, with
 * org-scope's bindings contributed to tenancy exactly as `apply()` registers them.
 */
import { Context } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import * as Tenancy from '@deepseek-ai/dsh-experimental-tenancy'
import type { TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy/types'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { containedPathCall, forbiddenRootsOf, orgBindings, pathAdmitted } from '../src/index.ts'
import {
  ORG_ADMIN_FULL_ACTIONS,
  ORG_ADMIN_HOST_REFUSED,
  ORG_ADMIN_HOST_ROLE,
  ORG_ADMIN_OUTSIDE_TENANT_REFUSED,
  ORG_TENANT_UI_REFUSED,
} from '../src/roles.ts'

const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: 't1', subjectId: 's1', roles: ['tenant-member'] }
const ADMIN: TenantPrincipal = { ...MEMBER, subjectId: 's2', roles: ['tenant-admin'] }
const VIEWER: TenantPrincipal = { ...MEMBER, subjectId: 's3', roles: [] }
/** The admin of ANOTHER organization, calling this organization's Host. */
const OTHER_ADMIN: TenantPrincipal = { ...ADMIN, tenantId: 't2', subjectId: 's4' }

type Resource = { readonly kind: 'global' } | { readonly kind: 'session' | 'workspace'; readonly id: string }
const GLOBAL = { kind: 'global' } as const
const S = { kind: 'session', id: 's' } as const
const W = { kind: 'workspace', id: 'w1' } as const
const OUT_S = { kind: 'session', id: 'elsewhere' } as const
const OUT_W = { kind: 'workspace', id: 'w9' } as const

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

// A machine with two organizations' directories and this Host's DSH_HOME, like a dev box:
// <base>/org/ws (this organization's workspace), <base>/org/home (this Host's DSH_HOME, placed INSIDE the
// workspace root's parent on purpose, so the parent is refused), <base>/other (another organization), and a symlink escape.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'org-admin-paths-')))
const ws = join(base, 'org', 'ws')
const dshHome = join(base, 'org', 'home')
const other = join(base, 'other')
mkdirSync(join(ws, 'sub'), { recursive: true })
mkdirSync(join(dshHome, '.workain'), { recursive: true })
mkdirSync(other, { recursive: true })
symlinkSync(other, join(ws, 'escape'))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const admit = (path: unknown) => pathAdmitted(path, [ws], [dshHome])

async function host(start: string | null = ws): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(Tenancy)
  ctx.tenantScope.put({ tenantId: 't1', sessionIds: ['s'], workspaceIds: ['w1'], roles: {}, fetchedAtMs: Date.now() })
  ctx.tenantBindings.register(principal => orgBindings(
    principal, ctx.tenantScope.sessionIds(principal.tenantId), () => undefined, undefined,
    ctx.tenantScope.workspaceIds(principal.tenantId), admit, () => start ?? undefined,
  ))
  return ctx
}

function decideArgs(ctx: Context, principal: TenantPrincipal, action: string, args: Record<string, unknown>): string {
  const decision = ctx.remoteAccess.decide({ principal, action: action as never, resources: [GLOBAL] as never, args })
  return decision.kind === 'allow' ? 'allow' : `deny:${decision.reason}`
}

function decide(ctx: Context, principal: TenantPrincipal, action: string, resources: readonly Resource[]): string {
  const decision = ctx.remoteAccess.decide({ principal, action: action as never, resources: resources as never, args: {} })
  return decision.kind === 'allow' ? 'allow' : `deny:${decision.reason}`
}

describe('the admin holds every full-rights action, on whichever resource the call names', () => {
  it('allows each one on global, on an in-scope session and on an in-scope workspace', async () => {
    const ctx = await host()
    for (const action of ORG_ADMIN_FULL_ACTIONS) {
      for (const resources of [[GLOBAL], [S], [W], [W, S]]) expect(decide(ctx, ADMIN, action, resources), `${action} ${JSON.stringify(resources)}`).toBe('allow')
    }
  })

  it('lets only the admin run slash commands, on whichever resource the call names', async () => {
    const ctx = await host()
    for (const resources of [[GLOBAL], [S], [W], [W, S]]) {
      expect(decide(ctx, ADMIN, 'commands/execute', resources)).toBe('allow')
      for (const principal of [MEMBER, VIEWER]) expect(decide(ctx, principal, 'commands/execute', resources)).toMatch(/^deny:/)
    }
  })

  it('names the actions the operator\'s screenshot and the inventory named', () => {
    for (const action of ['session/selectModel', 'session/initializeDefaultModel', 'commands/execute', 'agentPresets/select', 'workspace/pinSession']) {
      expect(ORG_ADMIN_FULL_ACTIONS).toContain(action)
    }
  })

  it('holds the DeepSeek account of its own Host (per-organization DSH_HOME)', async () => {
    const ctx = await host()
    for (const action of ['account/getState', 'account/startSignIn', 'account/signOut', 'account/watch']) {
      expect(ORG_ADMIN_HOST_ROLE.actions).toContain(action)
      expect(decide(ctx, ADMIN, action, [GLOBAL]), action).toBe('allow')
      expect(decide(ctx, MEMBER, action, [GLOBAL]), action).toBe('deny:tenant-action-not-granted')
    }
  })
})

describe('cross-tenant isolation stays', () => {
  it('refuses every full-rights action on a session or workspace outside the organization', async () => {
    const ctx = await host()
    for (const action of ORG_ADMIN_FULL_ACTIONS) {
      expect(decide(ctx, ADMIN, action, [OUT_S]), action).toBe('deny:tenant-object-not-in-scope')
      expect(decide(ctx, ADMIN, action, [OUT_W]), action).toBe('deny:tenant-object-not-in-scope')
      expect(decide(ctx, ADMIN, action, [W, OUT_S]), action).toBe('deny:tenant-object-not-in-scope')
    }
  })

  it('lets a member and an admin answer a Forge approval of the organization\'s sessions only, and no other approval (hc#2917)', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN]) {
      expect(decide(ctx, principal, 'answer:approval/forge_request', [S])).toBe('allow')
      expect(decide(ctx, principal, 'answer:approval/forge_request', [OUT_S])).toBe('deny:tenant-object-not-in-scope')
      expect(decide(ctx, principal, 'answer:approval/bash', [S])).toBe('deny:tenant-action-not-granted')
    }
    expect(decide(ctx, OTHER_ADMIN, 'answer:approval/forge_request', [S])).not.toBe('allow')
  })

  it('refuses another organization\'s admin everything, on every resource', async () => {
    const ctx = await host()
    for (const action of [...ORG_ADMIN_FULL_ACTIONS, ...ORG_ADMIN_HOST_ROLE.actions]) {
      for (const resources of [[GLOBAL], [S], [W]]) expect(decide(ctx, OTHER_ADMIN, action, resources), action).not.toBe('allow')
    }
  })

  it('refuses the admin every action that reaches past the organization: shell, Host paths, desktop', async () => {
    const ctx = await host()
    const kept = [
      ...Object.keys(ORG_ADMIN_OUTSIDE_TENANT_REFUSED),
      ...Object.keys(ORG_TENANT_UI_REFUSED),
      ...Object.keys(ORG_ADMIN_HOST_REFUSED),
    ]
    expect(kept).toEqual(expect.arrayContaining(['terminal/create', 'directoryPicker/pick', 'workspace/initializeDefault', 'session/openWorkspacePath', 'settings/openSettingsDocument']))
    for (const action of kept) {
      expect(ORG_ADMIN_FULL_ACTIONS, action).not.toContain(action)
      for (const resources of [[GLOBAL], [S], [W]]) expect(decide(ctx, ADMIN, action, resources), `${action} ${JSON.stringify(resources)}`).toBe('deny:tenant-action-not-granted')
    }
  })

  it('refuses the admin a session/create that names a cwd instead of a workspace', async () => {
    const ctx = await host()
    expect(decide(ctx, ADMIN, 'session/create', [GLOBAL])).toBe('deny:tenant-action-not-granted')
  })
})

describe('folders and workspaces: inside the organization\'s roots only (admin)', () => {
  const calls = (path: string) => [
    ['workspace/create', { request: { path } }],
    ['directoryPicker/list', { path }],
    ['directoryPicker/createDirectory', { path, name: 'new' }],
  ] as const

  it('allows the admin inside a workspace root', async () => {
    const ctx = await host()
    for (const path of [ws, join(ws, 'sub'), join(ws, 'sub', 'not-yet')]) {
      for (const [action, args] of calls(path)) expect(decideArgs(ctx, ADMIN, action, args), `${action} ${path}`).toBe('allow')
    }
  })

  it('refuses the admin anywhere else: another organization, a symlink out, DSH_HOME and around it, relative, .., /', async () => {
    const ctx = await host()
    for (const path of [other, join(ws, 'escape'), join(ws, 'escape', 'x'), dshHome, join(dshHome, '.workain'), join(base, 'org'), '/', '/etc', 'ws/sub', `${ws}/../other`, '~/x']) {
      for (const [action, args] of calls(path)) expect(decideArgs(ctx, ADMIN, action, args), `${action} ${path}`).toBe('deny:tenant-path-outside-workspace')
    }
    // A path that CONTAINS DSH_HOME is refused even under a root: a workspace there would expose the key.
    expect(pathAdmitted(join(base, 'org'), [base], [dshHome])).toBe(false)
    expect(pathAdmitted(join(base, 'other'), [base], [dshHome])).toBe(true)
    // No path for the other verbs is refused.
    expect(decideArgs(ctx, ADMIN, 'workspace/create', { request: {} })).toBe('deny:tenant-path-outside-workspace')
    expect(decideArgs(ctx, ADMIN, 'directoryPicker/createDirectory', { name: 'x' })).toBe('deny:tenant-path-outside-workspace')
  })

  it('lets the browser open with no path when the admin has a start root, and only then (hc#2270 R1)', async () => {
    expect(decideArgs(await host(ws), ADMIN, 'directoryPicker/list', {})).toBe('allow')
    expect(decideArgs(await host(null), ADMIN, 'directoryPicker/list', {})).toBe('deny:tenant-path-outside-workspace')
    expect(decideArgs(await host(ws), MEMBER, 'directoryPicker/list', {})).toBe('deny:tenant-action-not-granted')
    expect(containedPathCall('directoryPicker/list', {}, () => true, () => undefined)).toBe(false)
  })

  it('reports the contained-path actions in the admin\'s access snapshot, and not the member\'s (hc#2270 R1)', async () => {
    const ctx = await host()
    const actionsOf = (principal: TenantPrincipal) => {
      const snapshot = ctx.remoteAccess.snapshotFor(principal)
      if (snapshot.owner) throw new Error('a tenant principal must not get the owner snapshot')
      return snapshot.grants.filter(grant => grant.resource.kind === 'global').flatMap(grant => [...grant.actions])
    }
    for (const action of ['workspace/create', 'directoryPicker/list', 'directoryPicker/createDirectory']) {
      expect(actionsOf(ADMIN), action).toContain(action)
      expect(actionsOf(MEMBER), action).not.toContain(action)
    }
    // The snapshot grants the action; every real call is still decided on its path.
    expect(decideArgs(ctx, ADMIN, 'workspace/create', { request: { path: other } })).toBe('deny:tenant-path-outside-workspace')
  })

  it('refuses every organization\'s DSH_HOME, not only this Host\'s, but not their siblings (hc#2270 build 40)', () => {
    // A harness-control box: <data>/dsh-homes/workspace-<id> is each Host's DSH_HOME (with its identity
    // key), and <data>/dsh-homes/workspace-<id>-project is that Host's cwd, a legitimate directory.
    const homes = join(base, 'data', 'dsh-homes')
    const mine = join(homes, 'workspace-10')
    const theirs = join(homes, 'workspace-4')
    const project = join(homes, 'workspace-10-project')
    for (const home of [mine, theirs]) {
      mkdirSync(join(home, '.workain'), { recursive: true })
      writeFileSync(join(home, '.workain', 'identity.key'), '{}')
    }
    mkdirSync(join(project, 'sub'), { recursive: true })
    const forbidden = forbiddenRootsOf(mine)
    expect(forbidden).toEqual([mine])
    // Even under a (misconfigured) root that spans the data directory:
    for (const path of [theirs, join(theirs, '.workain'), join(theirs, 'new-dir'), homes, join(base, 'data'), mine]) {
      expect(pathAdmitted(path, [base], forbidden), path).toBe(false)
    }
    for (const path of [project, join(project, 'sub'), join(project, 'new-dir'), join(base, 'org', 'ws')]) {
      expect(pathAdmitted(path, [base], forbidden), path).toBe(true)
    }
  })

  it('admits the build smoke\'s workspace next to its DSH_HOME in one scratch dir (hc#2270 build 40)', () => {
    // smoke.sh: DSH_HOME=$SCRATCH/home (with the identity key), WS_DIR=$SCRATCH/member-ws, and an
    // in-workspace symlink to $DSH_HOME/.workain/sub.
    const scratch = join(base, 'smoke-scratch')
    const home = join(scratch, 'home')
    const wsDir = join(scratch, 'member-ws')
    mkdirSync(join(home, '.workain', 'sub'), { recursive: true })
    writeFileSync(join(home, '.workain', 'identity.key'), '{}')
    mkdirSync(wsDir, { recursive: true })
    symlinkSync(join(home, '.workain', 'sub'), join(wsDir, 'out-link'))
    const forbidden = forbiddenRootsOf(home)
    expect(pathAdmitted(wsDir, [wsDir], forbidden)).toBe(true)
    expect(pathAdmitted(join(wsDir, 'smoke-sub'), [wsDir], forbidden)).toBe(true)
    for (const path of [join(wsDir, 'out-link'), home, scratch]) {
      expect(pathAdmitted(path, [wsDir, scratch], forbidden), path).toBe(false)
    }
  })

  it('gives members, viewers and another organization\'s admin none of it', async () => {
    const ctx = await host()
    for (const [action, args] of calls(ws)) {
      expect(decideArgs(ctx, MEMBER, action, args), action).toBe('deny:tenant-action-not-granted')
      expect(decideArgs(ctx, VIEWER, action, args), action).not.toBe('allow')
      expect(decideArgs(ctx, OTHER_ADMIN, action, args), action).not.toBe('allow')
    }
  })
})

describe('members are unchanged except a session-only model pick and the id of the document renderer', () => {
  it('refuses members every full-rights action except session/selectModel on their own session and officeKit/generation', async () => {
    const ctx = await host()
    for (const action of ORG_ADMIN_FULL_ACTIONS) {
      expect(decide(ctx, MEMBER, action, [GLOBAL]), action).toBe(action === 'officeKit/generation' ? 'allow' : 'deny:tenant-action-not-granted')
      expect(decide(ctx, MEMBER, action, [S]), action).toBe(action === 'session/selectModel' ? 'allow' : 'deny:tenant-action-not-granted')
    }
  })

  it('gives members and admins @ path completion on their sessions, not outside the organization', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN]) {
      expect(decide(ctx, principal, 'fileReferences/list', [S])).toBe('allow')
      expect(decide(ctx, principal, 'fileReferences/list', [OUT_S])).toBe('deny:tenant-object-not-in-scope')
    }
    expect(decide(ctx, OTHER_ADMIN, 'fileReferences/list', [S])).not.toBe('allow')
  })

  it('gives a viewer none of them', async () => {
    const ctx = await host()
    for (const action of ORG_ADMIN_FULL_ACTIONS) expect(decide(ctx, VIEWER, action, [S]), action).not.toBe('allow')
  })
})
