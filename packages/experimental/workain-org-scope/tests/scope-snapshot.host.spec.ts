/**
 * The access snapshot of a person, from the real organization policies (harness-control#3105): it equals the plain
 * computation, and what a person loses is gone at the next refresh.
 */
import { Context } from '@deepseek-ai/cordis'
import RemoteAccessService, { type RemoteAccessGrant } from '@deepseek-ai/dsh-api-remote-access'
import * as Tenancy from '@deepseek-ai/dsh-experimental-tenancy'
import { createTenantAccessPolicy, type TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { choices, plainGrants } from '../../../api/remote-access/tests/snapshot-reference.ts'
import * as OrgScope from '../src/index.ts'

const ORG = '7'
const person = (role: 'tenant-admin' | 'tenant-member' | 'tenant-viewer', tenantId = ORG): TenantPrincipal =>
  ({ kind: 'tenant', tenantId, subjectId: '1', roles: [role] })
const MEMBER = person('tenant-member')
const PEOPLE = [person('tenant-admin'), MEMBER, person('tenant-viewer'), person('tenant-admin', '8')]

interface Folder { readonly id: string; readonly path: string; sessionIds: string[] }

const contexts: Context[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

async function host(folders: Folder[], stored: () => Promise<string[]> = () => Promise.resolve([])) {
  const ctx = new Context()
  contexts.push(ctx)
  const list = vi.fn(() => folders)
  ctx.provide('workainIdentity', { organizationId: ORG } as never)
  ctx.provide('sessionQuery', { listSessions: async () => (await stored()).map(id => ({ header: { id } })) } as never)
  ctx.provide('workspaceRegistry', { list } as never)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(Tenancy, { scopeMaxAgeMs: 30_000 })
  await ctx.plugin(OrgScope, { refreshMs: 10_000, workspaceRoots: [], listPreparedSessions: false })
  const grants = (principal: TenantPrincipal): readonly RemoteAccessGrant[] =>
    (ctx.remoteAccess.snapshotFor(principal) as { readonly grants: readonly RemoteAccessGrant[] }).grants
  const sessions = (principal: TenantPrincipal): string[] =>
    grants(principal).flatMap(({ resource }) => resource.kind === 'session' ? [String(resource.id)] : []).sort()
  const policy = createTenantAccessPolicy(ctx.tenantScope, { nowMs: () => Date.now() }, principal => ctx.tenantBindings.bindings(principal))
  const plain = (principal: TenantPrincipal): RemoteAccessGrant[] => plainGrants(policy.bindings(principal))
  return { ctx, list, grants, sessions, plain }
}

describe('the snapshot of a person in an organization', () => {
  it('equals the plain computation while sessions and workspaces come, go and move', async () => {
    const { ctx, grants, sessions, plain } = await host([{ id: 'w1', path: '/w1', sessionIds: ['s1'] }])
    await vi.waitFor(() => { expect(grants(MEMBER).length).toBeGreaterThan(1) })
    const seen = { expired: 0, 'nothing in scope': 0, 'a session that is new': 0, 'a session that is gone': 0, 'a workspace that is gone': 0 }
    let before = { sessions: ['s1'], workspaces: ['w1'] }
    for (let seed = 1; seed <= 200; seed++) {
      const pick = choices(seed)
      const some = (prefix: string, below: number): string[] => Array.from({ length: below }, (_, i) => `${prefix}${i}`).filter(() => pick(2) === 0)
      const empty = pick(10) === 0
      const now = { sessions: empty ? [] : some('s', 8), workspaces: empty ? [] : some('w', 4) }
      const expired = pick(5) === 0
      const fetchedAtMs = Date.now() - (expired ? 31_000 : 0)
      ctx.tenantScope.put({ tenantId: ORG, sessionIds: now.sessions, workspaceIds: now.workspaces, roles: {}, fetchedAtMs })
      for (const principal of PEOPLE) {
        const shown = grants(principal)
        expect(shown, `seed ${seed}, ${principal.roles.join()}`).toEqual(plain(principal))
        const own = !expired && principal.tenantId === ORG
        expect(sessions(principal), `seed ${seed}`).toEqual(own ? now.sessions : [])
        if (!own) expect(shown, `seed ${seed}`).toEqual([])
      }
      seen.expired += Number(expired)
      seen['nothing in scope'] += Number(empty)
      seen['a session that is new'] += Number(now.sessions.some(id => !before.sessions.includes(id)))
      seen['a session that is gone'] += Number(before.sessions.some(id => !now.sessions.includes(id)))
      seen['a workspace that is gone'] += Number(before.workspaces.some(id => !now.workspaces.includes(id)))
      before = now
    }
    for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(what === 'nothing in scope' ? 10 : 20)
  })

  it('shows another role in the next snapshot', async () => {
    const { grants } = await host([{ id: 'w1', path: '/w1', sessionIds: ['s1'] }])
    await vi.waitFor(() => { expect(grants(MEMBER).length).toBeGreaterThan(1) })
    const has = (principal: TenantPrincipal, action: string): boolean => grants(principal).some(({ actions }) => actions.includes(action))
    expect(has(person('tenant-admin'), 'pluginManager/installBundle')).toBe(true)
    expect(has(MEMBER, 'pluginManager/installBundle')).toBe(false)
    expect(has(MEMBER, 'session/prompt')).toBe(true)
    expect(has(person('tenant-viewer'), 'session/prompt')).toBe(false)
  })

  it('does not read the workspaces per session: a question without a path is refused without them', async () => {
    const { list, grants } = await host([{ id: 'w1', path: '/w1', sessionIds: Array.from({ length: 200 }, (_, i) => `s${i}`) }])
    await vi.waitFor(() => { expect(grants(MEMBER).length).toBeGreaterThan(200) })
    list.mockClear()
    expect(grants(MEMBER).some(({ actions }) => actions.some(action => action.startsWith('workspaceFiles/')))).toBe(false)
    expect(list.mock.calls.length).toBeLessThan(10)
  })
})

describe('a question about files that names no path', () => {
  it('is refused for every role and action, as the check of the path itself refuses it', async () => {
    const { ctx, grants } = await host([{ id: 'w1', path: '/w1', sessionIds: ['s1'] }])
    await vi.waitFor(() => { expect(grants(MEMBER).length).toBeGreaterThan(1) })
    for (const action of OrgScope.ORG_MEMBER_FILES_ROLE.actions) {
      // What the condition asked before harness-control#3105, for a session whose folder is known.
      expect(OrgScope.fileCallContained(action, undefined, '/w1'), action).toBe(false)
      for (const principal of PEOPLE) {
        const { kind } = ctx.remoteAccess.decide({ principal, action, resources: [{ kind: 'session', id: 's1' as never }] })
        expect(kind, `${action}, ${principal.roles.join()}`).toBe('deny')
        expect(grants(principal).some(({ actions }) => actions.includes(action))).toBe(false)
      }
    }
  })
})

describe('the refresh every 10 seconds', () => {
  it('announces each time, also when nothing changed', async () => {
    vi.useFakeTimers()
    const { ctx } = await host([{ id: 'w1', path: '/w1', sessionIds: ['s1'] }])
    await vi.advanceTimersByTimeAsync(100)
    const told = vi.fn()
    ctx.remoteAccess.onInvalidate(told)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(told).toHaveBeenCalledTimes(3)
  })

  it('takes a workspace away that is no longer there, and shows a stored session that came without an event', async () => {
    vi.useFakeTimers()
    const folders: Folder[] = [{ id: 'w1', path: '/w1', sessionIds: ['s1'] }, { id: 'w2', path: '/w2', sessionIds: [] }]
    const stored = ['s1']
    const { grants, sessions } = await host(folders, () => Promise.resolve(stored))
    const workspaces = (): string[] => grants(MEMBER).flatMap(({ resource }) => resource.kind === 'workspace' ? [String(resource.id)] : [])
    await vi.advanceTimersByTimeAsync(100)
    expect([sessions(MEMBER), workspaces()]).toEqual([['s1'], ['w1', 'w2']])
    folders.pop()
    stored.push('s2')
    await vi.advanceTimersByTimeAsync(10_000)
    expect([sessions(MEMBER), workspaces()]).toEqual([['s1', 's2'], ['w1']])
  })

  it('lets every grant expire 30 seconds after the last refresh that worked', async () => {
    vi.useFakeTimers()
    let broken = false
    const { ctx, grants } = await host([{ id: 'w1', path: '/w1', sessionIds: ['s1'] }],
      () => broken ? Promise.reject(new Error('sessions cannot be listed')) : Promise.resolve(['s1']))
    vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    await vi.advanceTimersByTimeAsync(10_000)
    const last = Date.now()
    broken = true
    await vi.advanceTimersByTimeAsync(29_000)
    expect(grants(MEMBER).length).toBeGreaterThan(1)
    vi.setSystemTime(last + 30_001)
    expect(grants(MEMBER)).toEqual([])
    broken = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(grants(MEMBER).length).toBeGreaterThan(1)
  })
})
