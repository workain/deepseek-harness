import { Context } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { afterEach, describe, expect, it } from 'vitest'
import * as Tenancy from '../src/index.ts'
import type { TenantPrincipal } from '../src/principal.ts'

// harness-control#2270: the Workspace controller's `follow` filters every Workspace's `sessionIds`
// through `remoteAccess.allows({kind:'session', id})`, which decides under the stream's own action,
// `workspace/follow`. A tenant must therefore hold `workspace/follow` on each session in its scope,
// or every Workspace reaches it with no sessions and the new-chat workspace picker resets.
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
  ctx.tenantScope.put({ tenantId: 't1', sessionIds: ['in-scope'], workspaceIds: ['w1'], roles: {}, fetchedAtMs: Date.now() })
  return ctx
}

function follows(ctx: Context, principal: TenantPrincipal, resource: { kind: 'session' | 'workspace'; id: string }): string {
  return ctx.remoteAccess.decide({ principal, action: 'workspace/follow', resources: [resource as never] }).kind
}

describe('workspace/follow per-item filtering for tenants', () => {
  it('admits a session in the tenant scope, for every tenant role', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN, VIEWER]) {
      expect(follows(ctx, principal, { kind: 'session', id: 'in-scope' })).toBe('allow')
      expect(follows(ctx, principal, { kind: 'workspace', id: 'w1' })).toBe('allow')
    }
  })

  it('still refuses a session outside the scope and every session of another tenant', async () => {
    const ctx = await host()
    expect(follows(ctx, MEMBER, { kind: 'session', id: 'elsewhere' })).toBe('deny')
    expect(follows(ctx, OTHER, { kind: 'session', id: 'in-scope' })).toBe('deny')
  })

  it('admits a session created after the stream opened, from the next put on', async () => {
    const ctx = await host()
    expect(follows(ctx, MEMBER, { kind: 'session', id: 'fresh' })).toBe('deny')
    ctx.tenantScope.put({ tenantId: 't1', sessionIds: ['in-scope', 'fresh'], workspaceIds: ['w1'], roles: {}, fetchedAtMs: Date.now() })
    expect(follows(ctx, MEMBER, { kind: 'session', id: 'fresh' })).toBe('allow')
  })
})
