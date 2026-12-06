import { Context } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import type { RemoteAccessBinding, RemoteAccessRole } from '@deepseek-ai/dsh-api-remote-access/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Tenancy from '../src/index.ts'
import { createTenantAccessPolicy } from '../src/access-policy.ts'
import { TenantBindingRegistry } from '../src/contributions.ts'
import type { TenantPrincipal } from '../src/principal.ts'
import { TenantScopeStore } from '../src/scope.ts'

const NOW = 1_000_000
const clock = { nowMs: () => NOW }
const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: 't1', subjectId: 's1', roles: ['tenant-member'] }
const ADMIN: TenantPrincipal = { ...MEMBER, subjectId: 's2', roles: ['tenant-admin'] }
const EXTRA: RemoteAccessRole<'global'> = { name: 'test:extra', resource: 'global', actions: ['settings/describe'] }
const EXTRA_BINDING: RemoteAccessBinding = { role: EXTRA, resource: { kind: 'global' } }

function store(fetchedAtMs = NOW): TenantScopeStore {
  const scope = new TenantScopeStore(30_000)
  scope.put({ tenantId: 't1', sessionIds: ['a'], workspaceIds: ['w'], roles: {}, fetchedAtMs })
  return scope
}

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

describe('tenant binding contributions', () => {
  it('leaves the policy identical when nothing is contributed', () => {
    const facts = store()
    const before = createTenantAccessPolicy(facts, clock)
    const empty = new TenantBindingRegistry()
    const after = createTenantAccessPolicy(facts, clock, principal => empty.bindings(principal))
    for (const principal of [MEMBER, ADMIN]) {
      expect(after.bindings(principal).map(binding => [binding.role.name, binding.resource]))
        .toEqual(before.bindings(principal).map(binding => [binding.role.name, binding.resource]))
    }
  })

  it('appends contributions after tenancy\'s own bindings, only while the projection is fresh', () => {
    const registry = new TenantBindingRegistry()
    registry.register(principal => (principal.roles.includes('tenant-admin') ? [EXTRA_BINDING] : []))
    const fresh = createTenantAccessPolicy(store(), clock, principal => registry.bindings(principal))
    expect(fresh.bindings(ADMIN).at(-1)).toBe(EXTRA_BINDING)
    expect(fresh.bindings(MEMBER)).not.toContain(EXTRA_BINDING)
    const stale = createTenantAccessPolicy(store(NOW - 60_000), clock, principal => registry.bindings(principal))
    expect(stale.bindings(ADMIN)).toEqual([])
  })

  it('notifies on register and on effective removal only', () => {
    const registry = new TenantBindingRegistry()
    const listener = vi.fn()
    registry.onChange(listener)
    const remove = registry.register(() => [EXTRA_BINDING])
    expect(registry.bindings(ADMIN)).toEqual([EXTRA_BINDING])
    remove()
    remove()
    expect(registry.bindings(ADMIN)).toEqual([])
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('invalidates open snapshots when a contribution is added and when its fiber is disposed', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(RemoteAccessService)
    await ctx.plugin(Tenancy)
    ctx.tenantScope.put({ tenantId: 't1', sessionIds: [], workspaceIds: [], roles: {}, fetchedAtMs: Date.now() })
    const invalidate = vi.spyOn(ctx.remoteAccess, 'invalidate')
    const decide = (principal: TenantPrincipal) =>
      ctx.remoteAccess.decide({ principal, action: 'settings/describe', resources: [{ kind: 'global' }] }).kind
    expect(decide(ADMIN)).toBe('deny')
    const fiber = await ctx.plugin(Object.assign((child: Context) => {
      child.effect(() => child.tenantBindings.register(principal => (principal.roles.includes('tenant-admin') ? [EXTRA_BINDING] : [])))
    }, { inject: ['tenantBindings'] }))
    expect(invalidate).toHaveBeenCalled()
    expect(decide(ADMIN)).toBe('allow')
    expect(decide(MEMBER)).toBe('deny')
    invalidate.mockClear()
    await fiber.dispose()
    expect(invalidate).toHaveBeenCalled()
    expect(decide(ADMIN)).toBe('deny')
  })
})
