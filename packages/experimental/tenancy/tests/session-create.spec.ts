import { Context } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { afterEach, describe, expect, it } from 'vitest'
import * as Tenancy from '../src/index.ts'
import type { TenantPrincipal } from '../src/principal.ts'

// harness-control#2270: on dev, "New session failed: remote-access/denied: remote access: session/create:
// access denied (tenant-action-not-granted)" for an org admin. The web client's new-chat path reuses the
// workspace's blank Session, `create({ workspaceId, sessionId: <blank> })`. The gateway resolves BOTH a
// workspace and a session resource for that call, and `decide()` requires every resource to allow it.
// `session/create` was listed on the workspace only. These cases drive the real decide() with the
// resources and args the gateway passes (`args` = the validated call arguments, `{ request }`).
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
  ctx.tenantScope.put({ tenantId: 't1', sessionIds: ['blank'], workspaceIds: ['w1'], roles: {}, fetchedAtMs: Date.now() })
  return ctx
}

type Resource = { kind: 'session' | 'workspace' | 'global'; id?: string }

function create(ctx: Context, principal: TenantPrincipal, request: Record<string, unknown>, resources: Resource[]) {
  return ctx.remoteAccess.decide({
    principal,
    action: 'session/create',
    resources: resources as never,
    args: { request },
  })
}

const WS = { kind: 'workspace', id: 'w1' } as const
const BLANK = { kind: 'session', id: 'blank' } as const

describe('session/create for tenants', () => {
  it('allows reusing a blank session in an own workspace, for members and admins', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN]) {
      expect(create(ctx, principal, { workspaceId: 'w1', sessionId: 'blank' }, [WS, BLANK])).toEqual({ kind: 'allow' })
    }
  })

  it('still allows a plain create in an own workspace', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN]) {
      expect(create(ctx, principal, { workspaceId: 'w1' }, [WS]).kind).toBe('allow')
    }
  })

  it('refuses a viewer, read-only', async () => {
    const ctx = await host()
    expect(create(ctx, VIEWER, { workspaceId: 'w1', sessionId: 'blank' }, [WS, BLANK])).toEqual({ kind: 'deny', reason: 'tenant-read-only' })
  })

  it('refuses a create that names a session but no workspace, so a tenant cannot choose the directory (hc#1955)', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN]) {
      expect(create(ctx, principal, { cwd: '/etc/owned', sessionId: 'blank' }, [BLANK]))
        .toEqual({ kind: 'deny', reason: 'tenant-create-needs-workspace' })
      expect(create(ctx, principal, { sessionId: 'blank' }, [BLANK]))
        .toEqual({ kind: 'deny', reason: 'tenant-create-needs-workspace' })
      expect(create(ctx, principal, { cwd: '/etc/owned' }, [{ kind: 'global' }]).kind).toBe('deny')
    }
  })

  it('refuses out-of-scope objects and other tenants', async () => {
    const ctx = await host()
    expect(create(ctx, MEMBER, { workspaceId: 'w1', sessionId: 'elsewhere' }, [WS, { kind: 'session', id: 'elsewhere' }]))
      .toEqual({ kind: 'deny', reason: 'tenant-object-not-in-scope' })
    expect(create(ctx, MEMBER, { workspaceId: 'w9', sessionId: 'blank' }, [{ kind: 'workspace', id: 'w9' }, BLANK]))
      .toEqual({ kind: 'deny', reason: 'tenant-object-not-in-scope' })
    expect(create(ctx, OTHER, { workspaceId: 'w1', sessionId: 'blank' }, [WS, BLANK]).kind).toBe('deny')
  })
})
