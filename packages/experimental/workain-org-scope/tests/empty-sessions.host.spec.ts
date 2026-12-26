/**
 * A person gets only an empty session they started themselves (harness-control#2977, #3011).
 *
 * Real parts: the Gateway's dispatch and access decision, tenancy, this plugin, the session controller, the session
 * store, the projections and their stored cache. Stand-ins: the Agent factory and the stored logs, so that a session can
 * be put to sleep and every opening of a stored log is counted.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AgentFactory } from '@deepseek-ai/dsh-agent'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import * as Tenancy from '@deepseek-ai/dsh-experimental-tenancy'
import type { TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy'
import SessionStore, { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { RemoteError, type PeerId, type Principal } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionCreateRequest, SessionCreateValue, SessionListValue } from '../../../api/session-controller/src/types.ts'
import { createSessionTestController, testSessionPersistence } from '../../../api/session-controller/tests/test-remote.ts'
import * as OrgScope from '../src/index.ts'

const ORG = '7'
const ADMIN: TenantPrincipal = { kind: 'tenant', tenantId: ORG, subjectId: 'person-a', roles: ['tenant-admin'] }
const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: ORG, subjectId: 'person-b', roles: ['tenant-member'] }
const OWNER: Principal = { kind: 'owner' }
const PRESETS = ['standard', 'accountant', 'lawyer', 'broken']

const contexts: Context[] = []
const folders: string[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
  vi.restoreAllMocks()
})

interface HostOptions {
  /** The switch; the shipped default when omitted. */
  readonly listPrepared?: boolean
  /** Whether this Host serves an organization; without one the plugin is not mounted. */
  readonly organization?: boolean
  /** Whether the plugin is mounted on an organization's Host. */
  readonly plugin?: boolean
  /** The stopped Host whose files and workspace this one takes over. */
  readonly after?: { readonly base: string; readonly stored: ReadonlyMap<SessionId, StoredLog>; readonly sessionIds: readonly SessionId[] }
}

interface StoredLog { readonly header: SessionHeader; readonly events: readonly SessionEvent[] }

async function host({ listPrepared, organization = true, plugin = organization, after }: HostOptions = {}) {
  const base = after?.base ?? realpathSync(mkdtempSync(join(tmpdir(), 'hc2977-')))
  if (after === undefined) folders.push(base)
  const ctx = new Context()
  contexts.push(ctx)
  const warn = vi.fn()
  ctx.logger.warn = warn as never
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(base, 'storage') } as never)
  await ctx.plugin(StorageDomain, { prefix: '', backend: 'json' } as never)
  await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 1, writeIntervalMs: 10 })
  const preset = await ctx.sessionProjections.register(agentPresetProjectionDefinition)
  const roster = { default: 'standard', removed: new Set<string>() }
  const known = (id = roster.default): string => {
    if (!PRESETS.includes(id) || roster.removed.has(id)) {
      throw new RemoteError('agent-preset/not-found', `Unknown agent preset: ${id}`, { agentPreset: id, available: PRESETS })
    }
    return id
  }
  ctx.provide('agentPresets', {
    presetForSession: (session: Session) => preset.stateOf(session),
    resolve: async (id?: string) => ({ id: known(id) }),
    mount: async (_ctx: Context, id?: string) => {
      if (id === 'broken') throw new RemoteError('agent-preset/invalid', 'activation failed', { agentPreset: id, reason: 'activation failed' })
      return { id: known(id) }
    },
    select: async (agent: Agent, agentPreset: string) => {
      agent.session.append('agent-preset/selected', { agentPreset: known(agentPreset) })
      return agentPreset
    },
  } as never)

  const stored = new Map<SessionId, StoredLog>(after?.stored)
  const opened: SessionId[] = []
  const unreadable = new Set<SessionId>()
  const persistence = testSessionPersistence(ctx, {
    list: async () => [...stored.values()].map(record => record.header),
    // As with a real file, a log that has grown has another revision, so a copy read earlier is not used again.
    stat: async (id: SessionId) => {
      const record = stored.get(id)
      return record === undefined ? undefined : { header: record.header, revision: `test:${id}:${record.events.length}` as never }
    },
    inspect: async (id: SessionId) => {
      const record = stored.get(id)
      if (record === undefined) return undefined
      opened.push(id)
      if (unreadable.has(id)) throw new Error('damaged log')
      return { meta: record.header, events: [...record.events] }
    },
  })
  ctx.provide('sessionPersistence', persistence as never)

  const running = new Map<SessionId, () => Promise<void>>()
  const publish = async (session: Session, setup: Parameters<AgentFactory['createAgent']>[1]['setup']) => {
    const agent = { id: session.id, session, status: 'idle', ctx } as unknown as Agent
    const detach = ctx.effect(() => ctx.sessions.enter(session))
    try {
      ctx.sessions.announce(session)
      const commit = await setup?.(ctx, agent)
      commit?.commit()
    } catch (error) {
      await detach()
      throw error
    }
    const unregister = await ctx.agents.register(agent)
    const dispose = async (): Promise<void> => { await unregister(); await detach() }
    running.set(session.id, dispose)
    return { agent, dispose }
  }
  ctx.agents.setFactory({
    createAgent: (_owner, create) => publish(
      ctx.sessions.prepare(create.sessionId, create.meta === undefined ? {} : { meta: create.meta }), create.setup),
    resume: (_owner, resume) => {
      const record = stored.get(resume.resumeSessionId)!
      return publish(ctx.sessions.prepare(resume.resumeSessionId, { meta: record.header, seed: [...record.events] }), resume.setup)
    },
  })

  const workspace = {
    id: 'w1', path: join(base, 'work'), sessionIds: [...after?.sessionIds ?? []],
    attachSession: async (id: SessionId) => { if (!workspace.sessionIds.includes(id)) workspace.sessionIds.push(id) },
  }
  const archived: SessionId[] = []
  ctx.provide('workspaceRegistry', {
    get: (id: string) => id === workspace.id ? workspace : undefined, list: () => [workspace], archivedSessionIds: archived,
  } as never)
  await ctx.plugin(RemoteAccessService)
  if (organization) {
    ctx.provide('workainIdentity', { organizationId: ORG } as never)
    await ctx.plugin(Tenancy)
    ctx.tenantScope.put({ tenantId: ORG, sessionIds: [], workspaceIds: ['w1'], roles: {}, fetchedAtMs: Date.now() })
  }
  await createSessionTestController(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: base })
  if (plugin) {
    await ctx.plugin(OrgScope, OrgScope.Config({
      refreshMs: 10_000, ...(listPrepared === undefined ? {} : { listPreparedSessions: listPrepared }),
    } as never))
    await vi.waitFor(() => { expect(ctx.get('blankSessionPolicy')).toBeDefined() })
  }
  await ctx.plugin(TypertGatewayService)
  ctx.typert.resources.register('workspace', { field: 'workspaceId' } as never)

  const call = async <Value>(principal: Principal, method: string, args: Record<string, unknown>): Promise<Value> => {
    // The scope a real Host keeps fresh from its own events; it holds every session of the Host.
    if (organization) {
      ctx.tenantScope.put({
        tenantId: ORG, sessionIds: workspace.sessionIds.filter(id => !hidden.has(id)).map(String), workspaceIds: ['w1'], roles: {}, fetchedAtMs: Date.now(),
      })
    }
    return await ctx.typertGateway.invoke({
      peer: { id: 'page' as PeerId, ctx, principal, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
      namespace: 'session', method, args,
    }) as Value
  }
  const hidden = new Set<SessionId>()
  const create = (principal: Principal, request: Omit<SessionCreateRequest, 'workspaceId'> = {}): Promise<SessionCreateValue> =>
    call(principal, 'create', { request: { workspaceId: 'w1', ...request } })
  const live = (id: SessionId): Session => ctx.sessions.get(id)!
  /** Dispose the Agent and keep the log, as the Host does with an idle session. */
  const sleep = async (id: SessionId): Promise<void> => {
    const session = live(id)
    const events = session.snapshotEvents()
    stored.set(id, { header: session.header, events })
    await running.get(id)!()
    running.delete(id)
    const last = events.at(-1)?.seq ?? -1
    await vi.waitFor(() => { expect(ctx.sessionProjectionCache.cachedSnapshot(session.header, ['sessionListMetadata'])?.asOfSeq).toBe(last) })
  }
  return {
    sleep,
    /** Stop this Host and start another one on the same files; `older` ones have their state from an earlier version. */
    restart: async (older: readonly SessionId[] = []) => {
      for (const id of [...running.keys()]) await sleep(id)
      contexts.splice(contexts.indexOf(ctx), 1)
      await ctx.fiber.dispose()
      for (const id of older) {
        const path = join(base, 'storage', 'session_projcache', 'sessions', `${id}.json`)
        const document = JSON.parse(readFileSync(path, 'utf8')) as { record: { rows: Record<string, { ver: number; val: object }> } }
        const row = document.record.rows.listedWhileEmpty!
        const { modeFrom: _absent, ...val } = row.val as { modeFrom: string }
        document.record.rows.listedWhileEmpty = { ...row, ver: 1, val }
        writeFileSync(path, JSON.stringify(document))
      }
      return host({
        organization, plugin, ...(listPrepared === undefined ? {} : { listPrepared }),
        after: { base, stored, sessionIds: workspace.sessionIds },
      })
    },
    ctx, warn, opened, unreadable, hidden, roster, archived, stored, workspace, create, live,
    list: async (principal: Principal) => (await call<SessionListValue>(principal, 'list', {})).items,
    modeOf: (id: SessionId) => preset.stateOf(live(id)),
    switches: (id: SessionId) => live(id).snapshotEvents().filter(event => event.type === 'agent-preset/selected'),
    title: (id: SessionId, title: string, kind: 'user' | 'fallback' = 'user') => {
      live(id).append('session/title', { title, messageSeqs: [], source: { kind } } as never)
    },
  }
}

const POSITIONS = [['hidden', false], ['listed', true]] as const

describe.each(POSITIONS)('empty sessions of several people, prepared ones %s', (_name, listPrepared) => {
  it('gives a person another session than the empty one somebody else started', async () => {
    const test = await host({ listPrepared })
    const theirs = await test.create(ADMIN)
    const mine = await test.create(MEMBER, { sessionId: theirs.sessionId })
    expect(mine.sessionId).not.toBe(theirs.sessionId)
    expect(test.workspace.sessionIds).toEqual([theirs.sessionId, mine.sessionId])
  })

  it('gives a person their own empty session back, awake or asleep', async () => {
    const test = await host({ listPrepared })
    const mine = await test.create(MEMBER)
    expect((await test.create(MEMBER, { sessionId: mine.sessionId })).sessionId).toBe(mine.sessionId)
    await test.sleep(mine.sessionId)
    expect((await test.create(MEMBER, { sessionId: mine.sessionId })).sessionId).toBe(mine.sessionId)
  })

  it('finds the person\'s own empty session when the page names somebody else\'s', async () => {
    const test = await host({ listPrepared })
    const mine = await test.create(MEMBER)
    const theirs = await test.create(ADMIN)
    expect((await test.create(MEMBER, { sessionId: theirs.sessionId })).sessionId).toBe(mine.sessionId)
    await test.sleep(mine.sessionId)
    await test.sleep(theirs.sessionId)
    test.opened.length = 0
    expect((await test.create(MEMBER, { sessionId: theirs.sessionId })).sessionId).toBe(mine.sessionId)
    expect(new Set(test.opened)).toEqual(new Set([theirs.sessionId, mine.sessionId]))
  })

  it('leaves one empty session after the page was opened five times with a restart in between', async () => {
    let test = await host({ listPrepared })
    const theirs = await test.create(ADMIN)
    const mine = new Set<SessionId>()
    for (let opening = 0; opening < 5; opening += 1) {
      if (opening === 2) test = await test.restart()
      // The page names the first empty session of its list, which is somebody else's here.
      mine.add((await test.create(MEMBER, { sessionId: theirs.sessionId })).sessionId)
    }
    expect(mine.size).toBe(1)
    expect(test.workspace.sessionIds).toEqual([theirs.sessionId, ...mine])
  })

  it('opens no log of the other sessions while it searches', async () => {
    const test = await host({ listPrepared })
    const others = []
    for (let index = 0; index < 12; index += 1) others.push((await test.create(ADMIN)).sessionId)
    const mine: SessionId[] = []
    for (let index = 0; index < 5; index += 1) mine.push((await test.create(MEMBER)).sessionId)
    for (const id of [...others, ...mine]) await test.sleep(id)
    test.opened.length = 0
    const reused = await test.create(MEMBER, { sessionId: others[0]! })
    expect(mine).toContain(reused.sessionId)
    expect(new Set(test.opened)).toEqual(new Set([others[0], reused.sessionId]))
  })

  it('makes one session when two windows of one person ask at the same moment', async () => {
    const test = await host({ listPrepared })
    const theirs = await test.create(ADMIN)
    const both = await Promise.all([
      test.create(MEMBER, { sessionId: theirs.sessionId }), test.create(MEMBER, { sessionId: theirs.sessionId }),
    ])
    expect(both[0].sessionId).toBe(both[1].sessionId)
    expect(test.workspace.sessionIds).toHaveLength(2)
  })

  it('answers two people who name each other\'s empty session at the same moment', async () => {
    const test = await host({ listPrepared })
    const a = await test.create(ADMIN)
    const b = await test.create(MEMBER)
    const [forA, forB] = await Promise.all([
      test.create(ADMIN, { sessionId: b.sessionId }), test.create(MEMBER, { sessionId: a.sessionId }),
    ])
    expect([forA.sessionId, forB.sessionId]).toEqual([a.sessionId, b.sessionId])
  })

  it('gives each of two people who start at the same moment a session of their own', async () => {
    const test = await host({ listPrepared })
    const [a, b] = await Promise.all([test.create(ADMIN), test.create(MEMBER)])
    expect(a.sessionId).not.toBe(b.sessionId)
  })

  it('starts a new session when the page names none', async () => {
    const test = await host({ listPrepared })
    const first = await test.create(MEMBER)
    expect((await test.create(MEMBER)).sessionId).not.toBe(first.sessionId)
  })

  it('knows a person by their id alone, whatever role they have by then', async () => {
    const test = await host({ listPrepared })
    const mine = await test.create(MEMBER)
    const promoted: TenantPrincipal = { ...MEMBER, roles: ['tenant-admin'], displayName: 'New name' }
    expect((await test.create(promoted, { sessionId: mine.sessionId })).sessionId).toBe(mine.sessionId)
  })

  it('does not reuse a session whose maker is unknown', async () => {
    const test = await host({ listPrepared })
    const unknown = await test.create(OWNER)
    expect((await test.create(MEMBER, { sessionId: unknown.sessionId })).sessionId).not.toBe(unknown.sessionId)
    await test.sleep(unknown.sessionId)
    expect((await test.create(ADMIN, { sessionId: unknown.sessionId })).sessionId).not.toBe(unknown.sessionId)
  })

  it('does not take the maker from a log a fork carries', async () => {
    const test = await host({ listPrepared })
    const mine = await test.create(MEMBER)
    const events = test.live(mine.sessionId).snapshotEvents()
    const definition = OrgScope.emptySessionProjection(listPrepared)
    const fold = (inherited: number) => events.reduce(
      definition.apply, definition.init(test.live(mine.sessionId).header, SessionLogOffset(inherited)))
    expect(fold(0).startedBy).toMatchObject({ subjectId: 'person-b' })
    expect(fold(events.length).startedBy).toBeNull()
  })

  it('does not reuse a session that has started', async () => {
    const test = await host({ listPrepared })
    const mine = await test.create(MEMBER)
    test.live(mine.sessionId).append('turn/start', { turn: 1 })
    expect((await test.create(MEMBER, { sessionId: mine.sessionId })).sessionId).not.toBe(mine.sessionId)
  })

  it('finds the empty session behind newer ones that have started', async () => {
    const test = await host({ listPrepared })
    const mine = await test.create(MEMBER)
    const theirs = await test.create(ADMIN)
    for (let index = 0; index < OrgScope.OWN_SESSIONS_OFFERED; index += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
      test.live((await test.create(MEMBER)).sessionId).append('turn/start', { turn: 1 })
    }
    expect((await test.create(MEMBER, { sessionId: theirs.sessionId })).sessionId).toBe(mine.sessionId)
  })

  it('leaves archived sessions and sessions the person may no longer use out of the search', async () => {
    const test = await host({ listPrepared })
    const theirs = await test.create(ADMIN)
    const archivedOne = await test.create(MEMBER)
    const lost = await test.create(MEMBER)
    test.archived.push(archivedOne.sessionId)
    test.hidden.add(lost.sessionId)
    const next = await test.create(MEMBER, { sessionId: theirs.sessionId })
    expect([theirs.sessionId, archivedOne.sessionId, lost.sessionId]).not.toContain(next.sessionId)
    await expect(test.create(MEMBER, { sessionId: lost.sessionId })).rejects.toMatchObject({ code: 'remote-access/denied' })
  })

  it('starts a new session when the person\'s own one cannot be read or the search fails', async () => {
    const test = await host({ listPrepared })
    const theirs = await test.create(ADMIN)
    const mine = await test.create(MEMBER)
    await test.sleep(mine.sessionId)
    test.unreadable.add(mine.sessionId)
    const next = await test.create(MEMBER, { sessionId: theirs.sessionId })
    expect([theirs.sessionId, mine.sessionId]).not.toContain(next.sessionId)
    expect(test.warn.mock.calls.filter(([text]) => String(text).includes('cannot be reused'))).toHaveLength(1)

    vi.spyOn(test.ctx.blankSessionPolicy, 'own').mockRejectedValue(new Error('listing failed'))
    const last = await test.create(MEMBER, { sessionId: theirs.sessionId })
    expect([theirs.sessionId, mine.sessionId, next.sessionId]).not.toContain(last.sessionId)
  })

  it('keeps mode and title of a session an administrator prepared when a member opens the page', async () => {
    const test = await host({ listPrepared })
    const prepared = await test.create(ADMIN, { agentPreset: 'accountant' })
    test.title(prepared.sessionId, 'Annual accounts')
    const awake = await test.create(MEMBER, { sessionId: prepared.sessionId })
    expect(awake.sessionId).not.toBe(prepared.sessionId)
    expect(awake.agentPreset).toBe('standard')
    expect(test.modeOf(prepared.sessionId)).toBe('accountant')
    expect(test.switches(prepared.sessionId)).toEqual([])

    await test.sleep(prepared.sessionId)
    await test.create(MEMBER, { sessionId: prepared.sessionId })
    expect(test.ctx.sessions.get(prepared.sessionId)).toBeUndefined()
    const row = (await test.list(MEMBER)).find(item => item.sessionId === prepared.sessionId)
    expect(row).toMatchObject({ blank: true, projections: { values: { agentPreset: 'accountant', listedWhileEmpty: listPrepared } } })
  })

  it('tells the page nothing about the person', async () => {
    const test = await host({ listPrepared })
    await test.create(ADMIN, { agentPreset: 'accountant' })
    expect(JSON.stringify(await test.list(MEMBER))).not.toContain('person-')
  })

  it('creates the session and says so once when its maker cannot be recorded', async () => {
    const test = await host({ listPrepared })
    vi.spyOn(test.ctx.blankSessionPolicy, 'started').mockImplementation(() => { throw new Error('disk full') })
    const mine = await test.create(MEMBER)
    expect(test.workspace.sessionIds).toEqual([mine.sessionId])
    expect(test.warn.mock.calls.filter(([text]) => String(text).includes('is not recorded'))).toHaveLength(1)
    expect((await test.create(MEMBER, { sessionId: mine.sessionId })).sessionId).not.toBe(mine.sessionId)
  })
})

describe('prepared sessions while they are hidden', () => {
  it('is what a Host without a setting does', async () => {
    const test = await host()
    const prepared = await test.create(ADMIN, { agentPreset: 'accountant' })
    expect((await test.list(MEMBER))[0]).toMatchObject({
      sessionId: prepared.sessionId, projections: { values: { listedWhileEmpty: false } },
    })
  })

  it('lets their maker back in without a change of mode', async () => {
    const test = await host({ listPrepared: false })
    const prepared = await test.create(ADMIN, { agentPreset: 'accountant' })
    test.title(prepared.sessionId, 'Annual accounts')
    for (const asleep of [false, true]) {
      if (asleep) await test.sleep(prepared.sessionId)
      expect(await test.create(ADMIN, { sessionId: prepared.sessionId })).toEqual({ sessionId: prepared.sessionId, agentPreset: 'accountant' })
      expect(test.switches(prepared.sessionId)).toEqual([])
    }
  })

  it('does not hand one out for another mode', async () => {
    const test = await host({ listPrepared: false })
    const prepared = await test.create(ADMIN, { agentPreset: 'accountant' })
    const next = await test.create(ADMIN, { sessionId: prepared.sessionId, agentPreset: 'standard' })
    expect(next.sessionId).not.toBe(prepared.sessionId)
    expect(next.agentPreset).toBe('standard')
    expect(test.modeOf(prepared.sessionId)).toBe('accountant')
    expect(test.switches(prepared.sessionId)).toEqual([])
  })

  it('offers a plain one first', async () => {
    const test = await host({ listPrepared: false })
    const plain = await test.create(ADMIN)
    const prepared = await test.create(ADMIN, { agentPreset: 'accountant' })
    const theirs = await test.create(MEMBER)
    expect((await test.create(ADMIN, { sessionId: theirs.sessionId })).sessionId).toBe(plain.sessionId)
    expect(test.modeOf(prepared.sessionId)).toBe('accountant')
  })

  it('starts a new session when the kept mode is gone or no longer starts', async () => {
    for (const mode of ['accountant', 'broken']) {
      const test = await host({ listPrepared: false })
      const prepared = await test.create(ADMIN, { agentPreset: 'standard' })
      test.live(prepared.sessionId).append('agent-preset/selected', { agentPreset: mode })
      await test.sleep(prepared.sessionId)
      if (mode === 'accountant') test.roster.removed.add(mode)
      const next = await test.create(ADMIN, { sessionId: prepared.sessionId })
      expect(next.sessionId).not.toBe(prepared.sessionId)
      expect(next.agentPreset).toBe('standard')
    }
  })
})

describe('prepared sessions while they are listed', () => {
  it('leaves a titled one alone, also for its maker', async () => {
    const test = await host({ listPrepared: true })
    const prepared = await test.create(ADMIN)
    test.title(prepared.sessionId, 'For a colleague')
    expect((await test.create(ADMIN, { sessionId: prepared.sessionId })).sessionId).not.toBe(prepared.sessionId)
  })

  it('leaves a titled one alone, also when the request names its mode', async () => {
    const test = await host({ listPrepared: true })
    const prepared = await test.create(ADMIN, { agentPreset: 'accountant' })
    test.title(prepared.sessionId, 'For a colleague')
    const next = await test.create(ADMIN, { sessionId: prepared.sessionId, agentPreset: 'accountant' })
    expect(next.sessionId).not.toBe(prepared.sessionId)
  })

  it('reuses one with a chosen mode only for that mode', async () => {
    const test = await host({ listPrepared: true })
    const prepared = await test.create(ADMIN, { agentPreset: 'accountant' })
    expect((await test.create(ADMIN, { sessionId: prepared.sessionId, agentPreset: 'accountant' })).sessionId).toBe(prepared.sessionId)
    expect((await test.create(ADMIN, { sessionId: prepared.sessionId })).sessionId).not.toBe(prepared.sessionId)
  })

  it('stops listing it with its first turn', async () => {
    const test = await host({ listPrepared: true })
    const prepared = await test.create(ADMIN, { agentPreset: 'accountant' })
    test.live(prepared.sessionId).append('turn/start', { turn: 1 })
    expect((await test.list(MEMBER))[0]).toMatchObject({ blank: false, projections: { values: { listedWhileEmpty: false } } })
  })

  it('does not list a plain one or one with a title from its text', async () => {
    const test = await host({ listPrepared: true })
    const plain = await test.create(ADMIN)
    test.title(plain.sessionId, 'Generated', 'fallback')
    expect((await test.list(MEMBER))[0]).toMatchObject({ projections: { values: { listedWhileEmpty: false } } })
  })
})

/** The mode of the folder, as a caller of the session controller names it for a person who named none. */
const folder = (agentPreset: string) => ({ agentPreset, agentPresetIsDefault: true })

const STATES = ['awake', 'asleep', 'after a restart'] as const

describe.each(STATES)('the mode of the folder and an empty session that is %s', (state) => {
  type Test = Awaited<ReturnType<typeof host>>
  const settle = async (test: Test, ...ids: SessionId[]): Promise<Test> => {
    if (state === 'awake') return test
    if (state === 'after a restart') return test.restart()
    for (const id of ids) await test.sleep(id)
    return test
  }
  const select = (test: Test, id: SessionId, mode: string) => {
    test.live(id).append('agent-preset/selected', { agentPreset: mode })
  }

  it.each([
    ['nobody chose anything', undefined, undefined, 'accountant', 'accountant'],
    ['the person chose another mode', 'lawyer', undefined, 'accountant', 'lawyer'],
    ['the person chose the standard mode', 'standard', undefined, 'accountant', 'standard'],
    ['the person chose the mode of the folder, which changed later', 'accountant', undefined, 'lawyer', 'accountant'],
    ['the person gave it a title', undefined, 'Annual accounts', 'accountant', 'accountant'],
    ['the person gave it a title and the folder changed', undefined, 'Annual accounts', 'lawyer', 'accountant'],
    ['the folder changed', undefined, undefined, 'lawyer', 'lawyer'],
  ])('gives the person the same session back: %s', async (_what, chosen, title, next, expected) => {
    let test = await host()
    const mine = (await test.create(MEMBER, folder('accountant'))).sessionId
    if (chosen !== undefined) select(test, mine, chosen)
    if (title !== undefined) test.title(mine, title)
    test = await settle(test, mine)
    expect(await test.create(MEMBER, { sessionId: mine, ...folder(next) })).toEqual({ sessionId: mine, agentPreset: expected })
    expect(test.modeOf(mine)).toBe(expected)
    expect(test.workspace.sessionIds).toEqual([mine])
  })

  it('moves an untouched one again with every change of the folder', async () => {
    let test = await host()
    const mine = (await test.create(MEMBER, folder('accountant'))).sessionId
    for (const mode of ['lawyer', 'standard', 'accountant']) {
      test = await settle(test, mine)
      expect(await test.create(MEMBER, { sessionId: mine, ...folder(mode) })).toEqual({ sessionId: mine, agentPreset: mode })
    }
    select(test, mine, 'lawyer')
    test = await settle(test, mine)
    expect((await test.create(MEMBER, { sessionId: mine, ...folder('standard') })).agentPreset).toBe('lawyer')
  })

  it('moves an untouched one that started before the folder had a mode', async () => {
    let test = await host()
    const mine = (await test.create(MEMBER)).sessionId
    test = await settle(test, mine)
    expect(await test.create(MEMBER, { sessionId: mine, ...folder('lawyer') })).toEqual({ sessionId: mine, agentPreset: 'lawyer' })
  })

  it('keeps the mode when the folder has none any more', async () => {
    let test = await host()
    const mine = (await test.create(MEMBER, folder('accountant'))).sessionId
    test = await settle(test, mine)
    expect(await test.create(MEMBER, { sessionId: mine })).toEqual({ sessionId: mine, agentPreset: 'accountant' })
  })

  it('takes a mode that a request without the mark names for the choice of a person', async () => {
    let test = await host()
    const mine = (await test.create(MEMBER, { agentPreset: 'lawyer' })).sessionId
    test = await settle(test, mine)
    expect((await test.create(MEMBER, { sessionId: mine, ...folder('accountant') }))).toEqual({ sessionId: mine, agentPreset: 'lawyer' })
    test = await settle(test, mine)
    const other = await test.create(MEMBER, { sessionId: mine, agentPreset: 'accountant' })
    expect(other.sessionId).not.toBe(mine)
    expect(other.agentPreset).toBe('accountant')
  })

  it('gives nobody the session of another person, and each their own', async () => {
    let test = await host()
    const theirs = (await test.create(ADMIN, folder('accountant'))).sessionId
    const mine = (await test.create(MEMBER, { sessionId: theirs, ...folder('accountant') })).sessionId
    expect(mine).not.toBe(theirs)
    select(test, mine, 'lawyer')
    test = await settle(test, theirs, mine)
    expect(await test.create(MEMBER, { sessionId: theirs, ...folder('standard') })).toEqual({ sessionId: mine, agentPreset: 'lawyer' })
    expect(await test.create(ADMIN, { sessionId: mine, ...folder('standard') })).toEqual({ sessionId: theirs, agentPreset: 'standard' })
  })

  it('answers as without the mark while prepared sessions are listed', async () => {
    const outcome = async (mark: boolean, chosen: string | undefined, title: boolean, next: string) => {
      const mode = (agentPreset: string) => mark ? folder(agentPreset) : { agentPreset }
      let test = await host({ listPrepared: true })
      const mine = (await test.create(MEMBER, mode('accountant'))).sessionId
      if (chosen !== undefined) select(test, mine, chosen)
      if (title) test.title(mine, 'Annual accounts')
      test = await settle(test, mine)
      const again = await test.create(MEMBER, { sessionId: mine, ...mode(next) })
      return [again.sessionId === mine, again.agentPreset]
    }
    for (const [chosen, title, next, expected] of [
      [undefined, false, 'accountant', [true, 'accountant']],
      ['lawyer', false, 'accountant', [false, 'accountant']],
      ['standard', false, 'accountant', [true, 'accountant']],
      [undefined, true, 'accountant', [false, 'accountant']],
      [undefined, false, 'lawyer', [false, 'lawyer']],
    ] as const) {
      expect(await outcome(false, chosen, title, next)).toEqual(expected)
      expect(await outcome(true, chosen, title, next)).toEqual(expected)
    }
  })
})

describe('the mode of the folder', () => {
  it('starts a new session in it when the kept mode is gone', async () => {
    const test = await host()
    const mine = (await test.create(MEMBER, { agentPreset: 'lawyer' })).sessionId
    test.roster.removed.add('lawyer')
    const next = await test.create(MEMBER, { sessionId: mine, ...folder('accountant') })
    expect(next.sessionId).not.toBe(mine)
    expect(next.agentPreset).toBe('accountant')
  })

  it('means nothing without a mode', async () => {
    const test = await host()
    const mine = (await test.create(MEMBER, { agentPresetIsDefault: true })).sessionId
    expect(test.live(mine).snapshotEvents().map(event => event.type)).not.toContain(OrgScope.DEFAULT_MODE_RECORD)
    test.live(mine).append('agent-preset/selected', { agentPreset: 'lawyer' })
    expect(await test.create(MEMBER, { sessionId: mine, agentPresetIsDefault: true })).toEqual({ sessionId: mine, agentPreset: 'lawyer' })
  })

  it('gives the session back and says so once when the reason of the move cannot be recorded', async () => {
    const test = await host()
    const mine = (await test.create(MEMBER, folder('accountant'))).sessionId
    const { reuse } = test.ctx.blankSessionPolicy
    vi.spyOn(test.ctx.blankSessionPolicy, 'reuse').mockImplementation((...args) => {
      const allowed = reuse(...args)
      return allowed === undefined ? undefined : { ...allowed, presetChanged: () => { throw new Error('disk full') } }
    })
    expect(await test.create(MEMBER, { sessionId: mine, ...folder('lawyer') })).toEqual({ sessionId: mine, agentPreset: 'lawyer' })
    expect(test.warn.mock.calls.filter(([text]) => String(text).includes('is not recorded'))).toHaveLength(1)
  })

  it('changes nothing for the owner of a Host without an organization', async () => {
    const test = await host({ organization: false })
    const first = await test.create(OWNER, { agentPreset: 'lawyer' })
    expect(await test.create(OWNER, { sessionId: first.sessionId, ...folder('accountant') })).toEqual({ sessionId: first.sessionId, agentPreset: 'accountant' })
    expect(test.live(first.sessionId).snapshotEvents().map(event => event.type)).toEqual(['agent-preset/selected'])
  })
})

describe('an own empty session whose stored state is of an earlier version', () => {
  const later = () => new Promise(resolve => setTimeout(resolve, 5))

  it.each([
    ['without a mode of the folder', {}],
    ['with one', folder('accountant')],
  ])('is found when the page names somebody else\'s, %s', async (_what, mode) => {
    let test = await host()
    const theirs = (await test.create(ADMIN, mode)).sessionId
    const mine = (await test.create(MEMBER, mode)).sessionId
    const started = (await test.create(MEMBER, mode)).sessionId
    test.live(mine).append('agent-preset/selected', { agentPreset: 'lawyer' })
    test.live(started).append('turn/start', { turn: 1 })
    test = await test.restart([theirs, mine, started])
    expect(await test.create(MEMBER, { sessionId: theirs, ...mode })).toEqual({ sessionId: mine, agentPreset: 'lawyer' })
    expect(test.workspace.sessionIds).toEqual([theirs, mine, started])
    expect(test.opened, 'a session that has started is not read').not.toContain(started)
    expect(test.warn).not.toHaveBeenCalled()
  })

  it('is found behind another one whose log cannot be read', async () => {
    let test = await host()
    const mine = (await test.create(MEMBER)).sessionId
    await later()
    const damaged = (await test.create(ADMIN)).sessionId
    const theirs = (await test.create(ADMIN)).sessionId
    test = await test.restart([mine, damaged, theirs])
    test.unreadable.add(damaged)
    expect((await test.create(MEMBER, { sessionId: theirs })).sessionId).toBe(mine)
    expect(test.warn.mock.calls.filter(([text]) => String(text).includes('cannot be read'))).toHaveLength(1)
  })

  it('is not offered any more once it was opened, used and put to sleep again', async () => {
    let test = await host()
    const mine = (await test.create(MEMBER)).sessionId
    test = await test.restart([mine])
    const search = () => test.ctx.blankSessionPolicy.own(MEMBER, [mine], undefined, false)
    expect(await search()).toEqual([mine])
    await test.create(MEMBER, { sessionId: mine })
    test.live(mine).append('turn/start', { turn: 1 })
    await test.sleep(mine)
    expect(await search(), 'the state stored since then goes before the one read from the log').toEqual([])
  })

  it('is reached by the next search when the first one met only logs that cannot be read', async () => {
    let test = await host()
    const mine = (await test.create(MEMBER)).sessionId
    await later()
    const damaged: SessionId[] = []
    for (let index = 0; index < OrgScope.UNKNOWN_SESSIONS_READ; index += 1) damaged.push((await test.create(ADMIN)).sessionId)
    test = await test.restart([mine, ...damaged])
    for (const id of damaged) test.unreadable.add(id)
    const search = () => test.ctx.blankSessionPolicy.own(MEMBER, test.workspace.sessionIds, undefined, false)
    const warnings = () => test.warn.mock.calls.filter(([text]) => String(text).includes('cannot be read')).length

    expect(await search()).toEqual([])
    expect(new Set(test.opened)).toEqual(new Set(damaged))
    expect(warnings()).toBe(damaged.length)

    test.opened.length = 0
    expect(await search(), 'the damaged ones take no place any more').toEqual([mine])
    expect(new Set(test.opened), 'and are not read again').toEqual(new Set([mine]))
    expect(warnings(), 'nor named again').toBe(damaged.length)
  })

  it('is searched for in a limited number of logs, the newest first, and none is read twice', async () => {
    let test = await host()
    const older = [(await test.create(ADMIN)).sessionId, (await test.create(ADMIN)).sessionId]
    await later()
    const mine = (await test.create(MEMBER)).sessionId
    await later()
    const newer: SessionId[] = []
    for (let index = 1; index < OrgScope.UNKNOWN_SESSIONS_READ; index += 1) newer.push((await test.create(ADMIN)).sessionId)
    test = await test.restart([...older, mine, ...newer])
    const limits = () => test.warn.mock.calls.filter(([text]) => String(text).includes('its maximum, and left out 2 older'))

    expect(await test.ctx.blankSessionPolicy.own(MEMBER, test.workspace.sessionIds, undefined, false)).toEqual([mine])
    expect(new Set(test.opened)).toEqual(new Set([mine, ...newer]))
    expect(limits()).toHaveLength(1)

    test.opened.length = 0
    expect(await test.ctx.blankSessionPolicy.own(MEMBER, test.workspace.sessionIds, undefined, false)).toEqual([mine])
    expect(new Set(test.opened), 'only what the first search left out').toEqual(new Set(older))
    expect(limits()).toHaveLength(1)
  })
})

describe('other Hosts', () => {
  it('reuse an empty session as before without an organization', async () => {
    const test = await host({ organization: false })
    const first = await test.create(OWNER, { agentPreset: 'accountant' })
    const again = await test.create(OWNER, { sessionId: first.sessionId })
    expect(again).toEqual({ sessionId: first.sessionId, agentPreset: 'standard' })
    expect(test.live(first.sessionId).snapshotEvents().map(event => event.type)).toEqual(['agent-preset/selected'])
    expect(test.warn).not.toHaveBeenCalled()
  })

  it('reuse no session for a person while the plugin is not mounted', async () => {
    const test = await host({ plugin: false })
    const first = await test.create(MEMBER)
    expect((await test.create(MEMBER, { sessionId: first.sessionId })).sessionId).not.toBe(first.sessionId)
    expect(test.warn.mock.calls.filter(([text]) => String(text).includes('is not recorded'))).toHaveLength(2)
  })
})

describe('the record', () => {
  it('is skipped when it is damaged, and the first good one counts', () => {
    const definition = OrgScope.emptySessionProjection(true)
    const header = { agentPreset: 'standard' } as SessionHeader
    const record = (seq: number, data: unknown, type: string = OrgScope.STARTED_BY_RECORD) =>
      ({ type, seq, time: 1, data, ignorable: true }) as unknown as SessionEvent
    const good = { tenantId: ORG, subjectId: 'person-a', defaultMode: 'standard' }
    const fold = (...events: SessionEvent[]) => events.reduce(definition.apply, definition.init(header, SessionLogOffset(0)))
    expect(fold(record(0, { tenantId: '', subjectId: 'x', defaultMode: null })).startedBy).toBeNull()
    expect(fold(record(0, good, 'plugin:other/record')).startedBy).toBeNull()
    expect(fold(record(0, good), record(1, { ...good, subjectId: 'person-b' })).startedBy).toEqual(good)
  })

  it('of a default mode counts only when it is whole and names the mode the session runs', () => {
    const definition = OrgScope.emptySessionProjection(false)
    const record = (seq: number, data: unknown) =>
      ({ type: OrgScope.DEFAULT_MODE_RECORD, seq, time: 1, data, ignorable: true }) as unknown as SessionEvent
    const start = definition.init({ agentPreset: 'standard' } as SessionHeader, SessionLogOffset(0))
    expect(definition.apply(start, record(0, { mode: 'standard' })).modeFrom).toBe('default')
    expect(definition.apply(start, record(0, { mode: 'lawyer' }))).toBe(start)
    expect(definition.apply(start, record(0, { mode: 7 }))).toBe(start)
  })

  it('changes no more once the session has started', () => {
    const definition = OrgScope.emptySessionProjection(true)
    const event = (seq: number, type: string, data: unknown) => ({ type, seq, time: 1, data }) as unknown as SessionEvent
    const started = definition.apply(
      definition.init({ agentPreset: 'standard' } as SessionHeader, SessionLogOffset(0)), event(0, 'turn/start', { turn: 1 }))
    expect(started.empty).toBe(false)
    expect(definition.apply(started, event(1, 'agent-preset/selected', { agentPreset: 'accountant' }))).toBe(started)
    expect(definition.apply(started, event(2, 'turn/start', { turn: 2 }))).toBe(started)
  })

  it('names no default mode on a Host without modes, so a mode alone prepares nothing', () => {
    const state = { inheritedEventCount: 0, empty: true, startedBy: { tenantId: ORG, subjectId: 'x', defaultMode: null }, mode: null, modeFrom: 'start' as const, titled: false }
    expect(OrgScope.reuseOf(state, true, undefined, true, false)).toEqual({})
    expect(OrgScope.reuseOf(state, true, 'accountant', true, false)).toEqual({ agentPreset: 'accountant' })
    expect(OrgScope.reuseOf({ ...state, titled: true }, true, undefined, false, false)).toEqual({})
    expect(OrgScope.reuseOf({ ...state, titled: true }, true, 'accountant', false, true)).toEqual({})
    expect(OrgScope.reuseOf(state, true, 'accountant', false, true)).toEqual({ agentPreset: 'accountant' })
  })

  it('refuses a caller who is no person of an organization', async () => {
    const test = await host()
    const session = await test.create(ADMIN)
    const guest = { kind: 'share-viewer' } as unknown as Principal
    expect(() => { test.ctx.blankSessionPolicy.started(test.live(session.sessionId), guest, undefined, false) }).toThrow(/no person/)
    expect(test.ctx.blankSessionPolicy.callerKey(guest)).toBe('')
  })
})
