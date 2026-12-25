/**
 * No scope before the first complete read of the workspaces (harness-control#3002).
 *
 * The workspace stream filters its opening list once, by the scope of that moment. A scope published while the
 * workspace registry still loads therefore left a page without workspaces until a reload. The registry here becomes
 * available only when the test says so, as the production one does: it is registered at once and hidden while it loads.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import * as Tenancy from '@deepseek-ai/dsh-experimental-tenancy'
import type { TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy'
import { workspaceDomainSpec } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as OrgScope from '../src/index.ts'

const ORG = '7'
const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: ORG, subjectId: '1', roles: ['tenant-member'] }
/** Longer than any case here: what a case waits for must not come from the timer. */
const REFRESH_MS = 20_000

interface Gate { readonly opened: Promise<void>; open(): void }
function gate(): Gate {
  let open = (): void => {}
  const opened = new Promise<void>((resolve) => { open = resolve })
  return { opened, open: () => { open() } }
}

class Registry extends Service {
  constructor(ctx: Context, private readonly loaded: Promise<void>) {
    super(ctx, 'workspaceRegistry')
  }

  protected async [Service.init](): Promise<void> { await this.loaded }
  list(): unknown[] { return [{ id: 'w1', path: '/w1', sessionIds: ['s1'] }, { id: 'w2', path: '/w2', sessionIds: [] }] }
}

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

async function host(listSessions?: () => Promise<unknown[]>) {
  const ctx = new Context()
  contexts.push(ctx)
  const query = (list: () => Promise<unknown[]>): void => { ctx.provide('sessionQuery', { listSessions: list } as never) }
  if (listSessions !== undefined) query(listSessions)
  ctx.provide('workainIdentity', { organizationId: ORG } as never)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(Tenancy)
  const put = vi.spyOn(ctx.tenantScope, 'put')
  await ctx.plugin(OrgScope, { refreshMs: REFRESH_MS, workspaceRoots: [], listPreparedSessions: false })
  /** Mount a registry that loads until the returned gate opens. */
  const registry = (): Gate => {
    const loading = gate()
    void ctx.plugin(Registry as never, loading.opened as never)
    return loading
  }
  const follow = () => ctx.remoteAccess.decide({ principal: MEMBER, action: 'workspace/follow', resources: [{ kind: 'global' }] })
  const scope = () => ({ workspaces: ctx.tenantScope.workspaceIds(ORG), sessions: [...ctx.tenantScope.sessionIds(ORG)].sort() })
  return { ctx, put, registry, query, follow, scope }
}

const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 20) })

describe('before the workspaces were read once', () => {
  it('publishes nothing while the registry is missing or loads, so a page is refused and tries again', async () => {
    const { put, registry, follow, scope } = await host(() => Promise.resolve([{ header: { id: 's2' } }]))
    await settle()
    expect(put).not.toHaveBeenCalled()
    const loading = registry()
    await settle()
    expect(put).not.toHaveBeenCalled()
    expect(follow()).toEqual({ kind: 'deny', reason: 'tenant-scope-stale' })

    loading.open()
    await vi.waitFor(() => { expect(follow()).toEqual({ kind: 'allow' }) })
    expect(scope()).toEqual({ workspaces: ['w1', 'w2'], sessions: ['s1', 's2'] })
    // The first scope anybody could see was already the complete one.
    expect(put.mock.calls[0]?.[0].workspaceIds).toEqual(['w1', 'w2'])
  })

  it('publishes nothing for a new session or a stored workspace change, and keeps both for the first read', async () => {
    const { ctx, put, registry, scope } = await host()
    ctx.emit('session/created', { id: 's3', header: { id: 's3' } } as never)
    ctx.emit('domain/changed', {
      domain: workspaceDomainSpec.name, table: 'workspaces', key: 'w1', operation: 'put',
      value: { path: '/w1', title: 'w1', sessionIds: ['s4'], createdAt: '2026-12-24T00:00:00.000Z', updatedAt: '2026-12-24T00:00:00.000Z' },
    } as never)
    await settle()
    expect(put).not.toHaveBeenCalled()

    registry().open()
    await vi.waitFor(() => { expect(scope()).toEqual({ workspaces: ['w1', 'w2'], sessions: ['s1', 's3', 's4'] }) })
  })

  it('reads a registry that arrives while the stored sessions are still being listed', async () => {
    const listing = gate()
    const { put, registry, scope } = await host(async () => { await listing.opened; return [] })
    registry().open()
    await settle()
    expect(put).not.toHaveBeenCalled()
    listing.open()
    await vi.waitFor(() => { expect(scope().workspaces).toEqual(['w1', 'w2']) })
  })
})

describe('after the first read', () => {
  it('publishes a new session at once', async () => {
    const { ctx, registry, scope } = await host()
    registry().open()
    await vi.waitFor(() => { expect(scope().workspaces).toEqual(['w1', 'w2']) })
    ctx.emit('session/created', { id: 's5', header: { id: 's5' } } as never)
    expect(scope().sessions).toEqual(['s1', 's5'])
  })

  it('adds the stored sessions as soon as they can be listed, not at the next timer', async () => {
    const { registry, query, scope } = await host()
    registry().open()
    await vi.waitFor(() => { expect(scope().sessions).toEqual(['s1']) })
    query(() => Promise.resolve([{ header: { id: 's6' } }]))
    await vi.waitFor(() => { expect(scope().sessions).toEqual(['s1', 's6']) })
  })
})
