import { Context } from '@deepseek-ai/cordis'
import { TenantScopeStore, type TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy'
import type { CurrentRole } from '@deepseek-ai/dsh-workain-identity'
import { expect, it, onTestFinished } from 'vitest'
import * as OrgScope from '../src/index.ts'

const member: TenantPrincipal = { kind: 'tenant', tenantId: '7', subjectId: '1', roles: ['tenant-member'] }
const admin: TenantPrincipal = { ...member, roles: ['tenant-admin'] }

async function host(organizationId: string | undefined) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const store = new TenantScopeStore(30_000)
  const identity = { organizationId, role: 'tenant-member' as CurrentRole | undefined, currentRole: () => identity.role }
  const workspace = { id: 'w1', sessionIds: ['s1'] }
  const entry = { options: { name: 'dsh-board' }, disabled: false, fiber: { state: 2 }, parent: { tree: { ctx: { baseUrl: 'file:///host/' } } } }
  const pkg = { name: 'dsh-board', manifest: { name: 'dsh-board' } as Record<string, unknown> }
  ctx.provide('tenantScope', store)
  ctx.provide('tenantBindings', { register: () => () => {} } as never)
  ctx.provide('workainIdentity', identity as never)
  ctx.provide('workspaceRegistry', { list: () => [workspace], get: () => workspace } as never)
  ctx.provide('loader', { entries: () => [entry] } as never)
  ctx.provide('pluginPackages', { packageOf: () => pkg } as never)
  const plugin = ctx.plugin(OrgScope, { refreshMs: 10_000, workspaceRoots: [], listPreparedSessions: false })
  await plugin.await()
  const access = ctx.workainPeerBoardAccess
  const allows = (principal: Parameters<typeof access.allows>[0], source: 'board' | 'tracker' = 'board') =>
    access.allows(principal, 'w1', 's1', source)
  const scope = (workspaceIds: string[], sessionIds: string[], fetchedAtMs = Date.now()) => {
    store.put({ tenantId: '7', workspaceIds, sessionIds, fetchedAtMs, roles: {} })
  }
  return { allows, entry, identity, pkg, plugin, scope, store, workspace }
}

it('checks the live mounted package and exact GET grant for each board source', async () => {
  const { allows, entry, pkg, identity } = await host('7')
  expect(allows(member)).toBe(true)
  expect(allows(member, 'tracker')).toBe(true)
  entry.disabled = true
  expect(allows(member)).toBe(false)
  entry.disabled = false
  entry.fiber.state = 0
  expect(allows(member, 'tracker')).toBe(false)
  entry.fiber.state = 2
  pkg.manifest = { name: pkg.name, dsh: { workainRoutes: { version: 1, namespace: 'dsh-board', routes: [
    { path: '/api/dsh-board', methods: ['HEAD'], audience: 'member' },
    { path: '/api/dsh-board.tracker', methods: ['GET'], audience: 'admin', view: true },
  ] } } }
  identity.role = 'tenant-admin'
  expect(allows(member, 'tracker')).toBe(false)
  expect(allows(admin, 'tracker')).toBe(true)
  expect(allows(admin)).toBe(false)
  expect(allows({ kind: 'tenant-view', tenantId: '7', adminId: '1', personId: '2', viewId: '3' }, 'tracker')).toBe(false)
  pkg.manifest = { name: pkg.name, dsh: { workainRoutes: {} } }
  expect(allows(admin, 'tracker')).toBe(false)
  entry.options.name = pkg.name = 'other-plugin'
  pkg.manifest = { name: pkg.name, dsh: { workainRoutes: { version: 1, namespace: 'dsh-board', routes: [
    { path: '/api/dsh-board', methods: ['GET'], audience: 'member' },
  ] } } }
  expect(allows(member)).toBe(false)
})

it('honors a member ceiling without reviving stale admin rights or accepting views', async () => {
  const { allows, identity } = await host('7')
  expect(allows(admin)).toBe(false)
  identity.role = 'tenant-admin'
  expect(allows(member)).toBe(true)
  expect(allows(admin)).toBe(true)
  identity.role = 'tenant-member'
  expect(allows(admin)).toBe(false)
  expect(allows(undefined)).toBe(false)
  expect(allows({ kind: 'owner' })).toBe(false)
  expect(allows({ ...member, tenantId: '8' })).toBe(false)
  expect(allows({ ...member, subjectId: '' })).toBe(false)
  expect(allows({ ...member, roles: [] })).toBe(false)
  expect(allows({ ...member, roles: ['tenant-viewer'] })).toBe(false)
  expect(allows({ ...member, roles: ['tenant-member', 'tenant-admin'] })).toBe(false)
  expect(allows(member, 'constructor' as 'board')).toBe(false)
  identity.role = undefined
  expect(allows(member)).toBe(false)
  identity.role = 'tenant-member'
  identity.organizationId = '8'
  expect(allows(member)).toBe(false)
})

it('requires fresh scope for both ids and the live workspace association', async () => {
  const { allows, scope, store, workspace } = await host('7')
  scope([], ['s1'])
  expect(allows(member)).toBe(false)
  scope(['w1'], [])
  expect(allows(member)).toBe(false)
  scope(['w1'], ['s1'], Date.now() - 31_000)
  expect(allows(member)).toBe(false)
  scope(['w1'], ['s1'], Date.now() + 31_000)
  expect(allows(member)).toBe(false)
  scope(['w1'], ['s1'])
  expect(allows(member)).toBe(true)
  workspace.sessionIds = []
  expect(allows(member)).toBe(false)
  workspace.sessionIds = ['s1']
  workspace.id = 'w2'
  expect(allows(member)).toBe(false)
  workspace.id = 'w1'
  store.drop('7')
  expect(allows(member)).toBe(false)
})

it('denies on failed lookups, disposal and missing startup organization', async () => {
  const { allows, identity, plugin } = await host('7')
  expect(allows(member)).toBe(true)
  identity.currentRole = () => { throw new Error('unavailable') }
  expect(allows(member)).toBe(false)
  identity.currentRole = () => identity.role
  await plugin.dispose()
  expect(allows(member)).toBe(false)
  const missing = await host(undefined)
  missing.identity.organizationId = '7'
  missing.scope(['w1'], ['s1'])
  expect(missing.allows(member)).toBe(false)
})
