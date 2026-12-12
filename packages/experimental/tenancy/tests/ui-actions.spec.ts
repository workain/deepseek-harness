import { Context } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { afterEach, describe, expect, it } from 'vitest'
import * as Tenancy from '../src/index.ts'
import type { TenantPrincipal } from '../src/principal.ts'

// harness-control#2270 class sweep: the session/workspace actions the dsh web UI calls in daily use,
// decided through the real decide() with the resources the gateway resolves for each call.
const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: 't1', subjectId: 's1', roles: ['tenant-member'] }
const ADMIN: TenantPrincipal = { ...MEMBER, subjectId: 's2', roles: ['tenant-admin'] }
const VIEWER: TenantPrincipal = { ...MEMBER, subjectId: 's3', roles: [] }
const OTHER: TenantPrincipal = { ...MEMBER, tenantId: 't2', subjectId: 's4' }

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

async function host(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(Tenancy)
  ctx.tenantScope.put({ tenantId: 't1', sessionIds: ['s'], workspaceIds: ['w1'], roles: {}, fetchedAtMs: Date.now() })
  return ctx
}

const S = { kind: 'session', id: 's' } as const
const W = { kind: 'workspace', id: 'w1' } as const
const OUT = { kind: 'session', id: 'elsewhere' } as const
type Resource = { readonly kind: 'session' | 'workspace' | 'global'; readonly id?: string }

function decide(ctx: Context, principal: TenantPrincipal, action: string, resources: readonly Resource[]): string {
  const decision = ctx.remoteAccess.decide({ principal, action: action as never, resources: resources as never, args: {} })
  return decision.kind === 'allow' ? 'allow' : `deny:${decision.reason}`
}

describe('read actions on an in-scope session: every tenant role', () => {
  for (const action of ['session/attachment', 'session/observeEvent', 'session/observeProjections']) {
    it(action, async () => {
      const ctx = await host()
      for (const principal of [MEMBER, ADMIN, VIEWER]) expect(decide(ctx, principal, action, [S])).toBe('allow')
      expect(decide(ctx, MEMBER, action, [OUT])).toBe('deny:tenant-object-not-in-scope')
      expect(decide(ctx, OTHER, action, [S])).not.toBe('allow')
    })
  }
})

describe('write actions on an in-scope session: members and admins, not viewers', () => {
  for (const action of ['session/fork', 'session/updateQueue']) {
    it(action, async () => {
      const ctx = await host()
      for (const principal of [MEMBER, ADMIN]) expect(decide(ctx, principal, action, [S])).toBe('allow')
      expect(decide(ctx, VIEWER, action, [S])).toBe('deny:tenant-read-only')
      expect(decide(ctx, MEMBER, action, [OUT])).toBe('deny:tenant-object-not-in-scope')
      expect(decide(ctx, OTHER, action, [S])).not.toBe('allow')
    })
  }

  it('workspace/insertSessionBefore needs both halves: the workspace and the session', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN]) expect(decide(ctx, principal, 'workspace/insertSessionBefore', [W, S])).toBe('allow')
    expect(decide(ctx, VIEWER, 'workspace/insertSessionBefore', [W, S])).toBe('deny:tenant-read-only')
    expect(decide(ctx, MEMBER, 'workspace/insertSessionBefore', [{ kind: 'workspace', id: 'w9' }, S])).toBe('deny:tenant-object-not-in-scope')
    expect(decide(ctx, MEMBER, 'workspace/insertSessionBefore', [W, OUT])).toBe('deny:tenant-object-not-in-scope')
  })
})

describe('admin-only and refused', () => {
  it('workspace/insertBefore stays refused: no scope check on beforeWorkspaceId, full order in the response', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN]) expect(decide(ctx, principal, 'workspace/insertBefore', [W])).toBe('deny:tenant-action-not-granted')
  })

  it('pin/unpin stay refused: they return the Host\'s complete pin set', async () => {
    const ctx = await host()
    for (const action of ['workspace/pinSession', 'workspace/unpinSession']) {
      for (const principal of [MEMBER, ADMIN]) expect(decide(ctx, principal, action, [S])).toBe('deny:tenant-action-not-granted')
    }
  })

  it('session/selectModel: members and admins on an in-scope session; tenancy grants it on no global (hc#2270)', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN]) expect(decide(ctx, principal, 'session/selectModel', [S])).toBe('allow')
    expect(decide(ctx, VIEWER, 'session/selectModel', [S])).toBe('deny:tenant-read-only')
    expect(decide(ctx, MEMBER, 'session/selectModel', [OUT])).toBe('deny:tenant-object-not-in-scope')
    expect(decide(ctx, OTHER, 'session/selectModel', [S])).not.toBe('allow')
    // The global half is what saves the Host-wide default model (session-controller): not tenancy's to give.
    for (const principal of [MEMBER, ADMIN]) expect(decide(ctx, principal, 'session/selectModel', [{ kind: 'global' }])).toBe('deny:tenant-action-not-granted')
  })

  it('Host-desktop and Host-default actions stay refused', async () => {
    const ctx = await host()
    for (const action of ['session/openWorkspacePath', 'session/canOpenWorkspacePath', 'session/workspacePathApplications', 'session/initializeDefaultModel', 'workspace/create', 'workspace/initializeDefault']) {
      expect(decide(ctx, ADMIN, action, [{ kind: 'global' }]), action).toBe('deny:tenant-action-not-granted')
    }
  })

  it('workspace files are still not a tenancy grant (org-scope grants them under containment)', async () => {
    const ctx = await host()
    expect(decide(ctx, ADMIN, 'workspaceFiles/read', [S])).toBe('deny:tenant-action-not-granted')
  })
})
