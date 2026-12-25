/**
 * Scheduled tasks open sessions only in the organization's workspaces (harness-control#2906).
 *
 * The real schedule service, session command, access decision and organization scope run together over real temporary
 * folders, on a Host launched for tenants. Only the Agent composition behind `createSession` is a stand-in; it makes the
 * folder, as the real one does, so a refusal that came too late would leave a folder behind.
 *
 *   base/ws/            a workspace of the organization
 *   base/ws/sub/
 *   base/ws/link     -> ../outside
 *   base/ws-link     -> ws
 *   base/outside/       in no workspace
 *   base/gone/          a registered workspace whose folder was deleted
 *   base/swapped     -> outside, registered while it was a folder
 *   base/dangling    -> nowhere, registered while it was a folder
 *   base/default/       the Host's own default folder
 *   base/home/          this Host's DSH_HOME, also registered
 *   base/other-host/    another Host's home, also registered
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import * as Tenancy from '@deepseek-ai/dsh-experimental-tenancy'
import type { TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy'
import { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiSessionAgentController } from '../../../api/session-controller/src/agent.ts'
import { SessionCommandController } from '../../../api/session-controller/src/commands.ts'
import { createRRuleScheduleRecord, ScheduleId } from '../../../schedule/schedule/src/domain.ts'
import type { ScheduleTask } from '../../../schedule/schedule/src/storage.ts'
import type { ScheduleSessionCreateSpec } from '../../../schedule/schedule/src/types.ts'
import { agentFor, harness, seededTask, seedTasks, type HarnessAgent } from '../../../schedule/schedule/tests/harness.ts'
import * as OrgScope from '../src/index.ts'

// The marker is read once, when the connection package is loaded.
vi.hoisted(() => { process.env.WORKAIN_TENANT_ADMISSION = '1' })

const ORG = '7'
const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: ORG, subjectId: '1', roles: ['tenant-member'] }
const ADMIN: TenantPrincipal = { ...MEMBER, subjectId: '2', roles: ['tenant-admin'] }
const PEOPLE = [['member', MEMBER], ['admin', ADMIN]] as const
const WORKSPACE_REQUIRED = 'deny:tenant-schedule-workspace-required'

let base: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'hc2906-schedule-folders-')))
  for (const folder of ['ws/sub', 'outside', 'default', 'home/.workain', 'other-host/.workain']) mkdirSync(join(base, folder), { recursive: true })
  writeFileSync(join(base, 'other-host/.workain/identity.key'), 'canary')
  symlinkSync('ws', join(base, 'ws-link'))
  symlinkSync('../outside', join(base, 'ws/link'))
  symlinkSync('outside', join(base, 'swapped'))
  symlinkSync('nowhere', join(base, 'dangling'))
  vi.stubEnv('DSH_HOME', join(base, 'home'))
})

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(base, { recursive: true, force: true })
})

const REGISTERED = ['ws', 'gone', 'swapped', 'dangling', 'home', 'other-host']

/** An active daily task that was due while the Host was down. */
function overdue(id: string, create: ScheduleSessionCreateSpec, kind: 'new' | 'new_once' = 'new_once'): ScheduleTask {
  const record = createRRuleScheduleRecord(ScheduleId(id), id, 'Do work', 'DTSTART:20260916T000001Z\nRRULE:FREQ=DAILY', Date.parse('2026-09-16T00:00:00Z'))
  return seededTask(record, kind === 'new' ? { kind, create } : { kind, sessionId: SessionId(`session-${id}`), create })
}

interface HostOptions {
  readonly tasks?: readonly ScheduleTask[]
  /** Workspace folders below `base`; the live list, so a test can change it. */
  readonly registered?: string[]
  /** `later` leaves mounting the organization scope to the test. */
  readonly scope?: 'mounted' | 'later'
  /** Services and listeners present before the schedule starts. */
  readonly before?: (ctx: Context) => void
}

async function host({ tasks = [], registered = [...REGISTERED], scope = 'mounted', before }: HostOptions = {}) {
  const agents = new Map<string, HarnessAgent>()
  let mountScope!: () => Promise<void>
  let commands!: SessionCommandController
  const test = await harness({
    onContext: (ctx) => { contexts.push(ctx) },
    beforeService: async (ctx, facility) => {
      await seedTasks(facility, tasks)
      ctx.provide('workspaceRegistry', {
        list: () => registered.map((name, index) => ({ id: `w${index}`, path: join(base, name), sessionIds: [], attachSession: async () => {} })),
        get: (id: string) => registered.map((name, index) => ({ id: `w${index}`, path: join(base, name), sessionIds: [], attachSession: async () => {} })).find(item => item.id === id),
        resolveByPath: async () => undefined,
        archivedSessionIds: [],
      } as never)
      ctx.provide('workainIdentity', { organizationId: ORG } as never)
      await ctx.plugin(RemoteAccessService)
      await ctx.plugin(Tenancy)
      mountScope = async () => { await ctx.plugin(OrgScope, { refreshMs: 10_000, workspaceRoots: [join(base, 'outside')], listPreparedSessions: false }) }
      if (scope === 'mounted') await mountScope()
      before?.(ctx)
      const controller = new ApiSessionAgentController(ctx)
      vi.spyOn(controller, 'createSession').mockImplementation(async (request) => {
        mkdirSync(request.cwd, { recursive: true })
        const agent = agentFor(ctx, request.sessionId, { cwd: request.cwd })
        agents.set(agent.id, agent)
        return { agent, agentPreset: undefined }
      })
      commands = new SessionCommandController(ctx, controller, join(base, 'default'))
      // The harness provides the session controller before this hook, and the schedule starts after it.
      Object.assign(ctx.get('sessionController') as object, {
        create: (request: Parameters<SessionCommandController['create']>[0]) => commands.create(request),
        resolveAgent: async (id: string) => {
          const agent = agents.get(id)
          return agent === undefined ? { error: new RemoteError('session/not-found', `missing ${id}`, { sessionId: SessionId(id) }) } : { agent }
        },
      })
    },
  })
  const { ctx } = test
  if (scope === 'mounted') await vi.waitFor(() => { expect(ctx.tenantScope.isFresh(ORG, Date.now())).toBe(true) })
  const decide = (principal: TenantPrincipal, action: string, request?: unknown): string => {
    const decision = ctx.remoteAccess.decide({
      principal, action: action as never, resources: [{ kind: 'global' }], ...(request === undefined ? {} : { args: { request } }),
    })
    return decision.kind === 'allow' ? 'allow' : `deny:${decision.reason}`
  }
  const status = async (id: string) => (await ctx.schedule.catalog()).find(task => task.id === id)?.status
  return { ctx, agents, commands, decide, status, mountScope: () => mountScope(), registered }
}

const create = (target?: unknown) => ({ title: 'T', prompt: 'P', timing: { kind: 'rrule', rrule: 'x' }, ...(target === undefined ? {} : { target }) })
const update = (patch: unknown) => ({ id: 't', action: 'update', patch })
const inFolder = (cwd: string) => ({ kind: 'new', create: { cwd } })

describe('what a person may name', () => {
  it('accepts exactly a workspace folder, on create and on an edit that adds or changes the destination', async () => {
    const { decide } = await host()
    for (const [who, principal] of PEOPLE) {
      for (const kind of ['new', 'new_once']) {
        const target = { kind, create: { cwd: join(base, 'ws') } }
        expect([who, kind, decide(principal, 'schedule/create', create(target)), decide(principal, 'schedule/edit', update({ target }))])
          .toEqual([who, kind, 'allow', 'allow'])
      }
    }
  })

  it('refuses every other folder, for members and admins', async () => {
    const { decide } = await host()
    const folders = [
      'outside', 'ws/sub', 'ws/link', 'ws-link', 'swapped', 'dangling', 'missing', 'missing/deep', 'default', 'home', 'other-host', 'ws/', 'ws/.', 'ws/sub/..', '',
    ].map(name => `${base}/${name}`)
    for (const [who, principal] of PEOPLE) {
      for (const cwd of [...folders, '/', 'ws', '~', 7, null]) {
        const target = { kind: 'new', create: { cwd } }
        expect([who, cwd, decide(principal, 'schedule/create', create(target)), decide(principal, 'schedule/edit', update({ target }))])
          .toEqual([who, cwd, WORKSPACE_REQUIRED, WORKSPACE_REQUIRED])
      }
    }
  })

  it('refuses a task without a folder, in each form', async () => {
    const { decide } = await host()
    for (const [, principal] of PEOPLE) {
      for (const target of [undefined, { kind: 'new_once' }, { kind: 'new', create: {} }]) {
        expect(decide(principal, 'schedule/create', create(target))).toBe(WORKSPACE_REQUIRED)
      }
      for (const target of [{ kind: 'new_once' }, { kind: 'new', create: {} }]) {
        expect(decide(principal, 'schedule/edit', update({ target }))).toBe(WORKSPACE_REQUIRED)
      }
    }
  })

  it('leaves every other call alone: an existing session, text, time, pause, deletion, and the access snapshot', async () => {
    const { decide } = await host()
    for (const [, principal] of PEOPLE) {
      expect(decide(principal, 'schedule/create', create({ kind: 'session', sessionId: 's' }))).toBe('allow')
      for (const request of [
        update({ title: 'New' }), update({ prompt: 'New' }), update({ timing: { kind: 'rrule', rrule: 'y' } }), update({ active: false }),
        update({ active: true }), update({ target: { kind: 'session', sessionId: 's' } }), { id: 't', action: 'delete' },
      ]) expect(decide(principal, 'schedule/edit', request)).toBe('allow')
      expect(decide(principal, 'schedule/create')).toBe('allow')
      expect(decide(principal, 'schedule/edit')).toBe('allow')
    }
    expect(decide({ ...MEMBER, tenantId: '8' }, 'schedule/create', create(inFolder(join(base, 'ws'))))).not.toBe('allow')
  })
})

describe('a session that a task opens', () => {
  it.each(['new', 'new_once'] as const)('opens in a workspace and in the Host default folder (%s)', async (kind) => {
    const { agents, status } = await host({
      tasks: [overdue('ws', { cwd: join(base, 'ws') }, kind), overdue('default', { cwd: join(base, 'default') }, kind), overdue('none', {}, kind)],
    })
    await vi.waitFor(() => { expect(agents.size).toBe(3) })
    expect([...agents.values()].map(agent => agent.session.header.cwd)).toEqual([join(base, 'ws'), join(base, 'default'), join(base, 'default')])
    for (const id of ['ws', 'default', 'none']) expect(await status(id)).toBe('active')
  })

  it('makes a deleted workspace folder again, as opening a session there does', async () => {
    const { agents } = await host({ tasks: [overdue('gone', { cwd: join(base, 'gone') })] })
    await vi.waitFor(() => { expect(agents.size).toBe(1) })
    expect(existsSync(join(base, 'gone'))).toBe(true)
  })

  it.each(['outside', 'ws/sub', 'ws/link', 'ws-link', 'swapped', 'dangling', 'missing/deep', 'home', 'other-host'].flatMap(
    name => [[name, 'new'], [name, 'new_once']] as const,
  ))(
    'is refused in %s (%s) for a stored task: nothing is created, the task is paused, and another due task still runs', async (name, kind) => {
      const { agents, status, ctx } = await host({
        tasks: [overdue('bad', { cwd: join(base, name) }, kind), overdue('good', { cwd: join(base, 'ws') })],
      })
      await vi.waitFor(async () => { expect(await status('bad')).toBe('paused') })
      await vi.waitFor(() => { expect([...agents.keys()]).toEqual(['session-good']) })
      expect(await status('good')).toBe('active')
      expect(existsSync(join(base, 'missing'))).toBe(false)
      expect(existsSync(join(base, 'nowhere'))).toBe(false)
      // The queue is free again: a delivery that waited for its own pause would hold it for ever.
      expect(await ctx.schedule.edit({ id: ScheduleId('good'), action: 'update', patch: { title: 'Renamed' } })).toMatchObject({ title: 'Renamed' })
    },
  )

  it('names the reason when a person runs it, and stops once its workspace is removed', async () => {
    const paused = { ...overdue('task', { cwd: join(base, 'ws') }, 'new'), status: 'paused' as const }
    const { ctx, registered, agents } = await host({ tasks: [paused] })
    registered.splice(0)
    await expect(ctx.schedule.run({ id: ScheduleId('task') })).rejects.toMatchObject({ code: 'session/directory-refused', details: { reason: 'refused' } })
    expect(agents.size).toBe(0)
  })

  it('is refused for a stored task that a person runs, before the folder is made', async () => {
    const stored = { ...overdue('task', { cwd: join(base, 'missing/deep') }, 'new'), status: 'paused' as const }
    const { ctx, agents } = await host({ tasks: [stored] })
    await expect(ctx.schedule.run({ id: ScheduleId('task') })).rejects.toMatchObject({ code: 'session/directory-refused', details: { reason: 'refused' } })
    expect([agents.size, existsSync(join(base, 'missing'))]).toEqual([0, false])
  })

  it.each([
    ['resumed', { active: true }],
    ['given another time', { active: true, timing: { kind: 'rrule', rrule: 'DTSTART:20990101T000001Z\nRRULE:FREQ=DAILY' } }],
  ] as const)('is refused for a stored task that was only %s, which names no folder in the call', async (_change, patch) => {
    const stored = { ...overdue('task', { cwd: join(base, 'outside') }, 'new'), status: 'paused' as const }
    const { ctx, agents, decide, status } = await host({ tasks: [stored] })
    expect(decide(MEMBER, 'schedule/edit', update(patch))).toBe('allow')
    expect(await ctx.schedule.edit({ id: ScheduleId('task'), action: 'update', patch })).toMatchObject({ status: 'active' })
    await expect(ctx.schedule.run({ id: ScheduleId('task') })).rejects.toMatchObject({ code: 'session/directory-refused' })
    expect(agents.size).toBe(0)
    await vi.waitFor(async () => { expect(await status('task')).toBe('paused') })
  })

  it('pauses only the tasks that name the refused folder', async () => {
    const bad = join(base, 'outside')
    const later = { ...overdue('later', { cwd: bad }, 'new'), record: { ...overdue('later', {}).record, scheduledAt: '2999-01-01T00:00:00.000Z' } } as ScheduleTask
    const other = { ...overdue('other', { cwd: join(base, 'ws/sub') }, 'new'), record: { ...overdue('other', {}).record, scheduledAt: '2999-01-01T00:00:00.000Z' } } as ScheduleTask
    const { status } = await host({ tasks: [overdue('bad', { cwd: bad }), later, other] })
    await vi.waitFor(async () => { expect([await status('bad'), await status('later')]).toEqual(['paused', 'paused']) })
    expect(await status('other')).toBe('active')
  })

  it('does not pause a task that was corrected before the pause', async () => {
    const bad = { ...overdue('task', { cwd: join(base, 'outside') }, 'new'), status: 'paused' as const }
    const { ctx, status } = await host({ tasks: [bad] })
    const catalog = ctx.schedule.catalog.bind(ctx.schedule)
    const corrected = Promise.withResolvers<undefined>()
    // The pause reads the task, and the person's correction lands before it writes.
    vi.spyOn(ctx.schedule, 'catalog').mockImplementationOnce(async () => {
      const [task] = await catalog()
      await ctx.schedule.edit({
        id: ScheduleId('task'), action: 'update', patch: { active: true, target: { kind: 'new', create: { cwd: join(base, 'ws') } } },
      })
      corrected.resolve(undefined)
      return [{ ...task!, status: 'active' }]
    })
    await expect(ctx.schedule.run({ id: ScheduleId('task') })).rejects.toMatchObject({ code: 'session/directory-refused' })
    await corrected.promise
    await ctx.schedule.edit({ id: ScheduleId('task'), action: 'update', patch: { title: 'Queued after the pause' } })
    expect(await status('task')).toBe('active')
  })

  it('does not pause after an error of another kind', async () => {
    const { status, agents } = await host({
      tasks: [overdue('task', { cwd: join(base, 'ws') })],
      before: (ctx) => { ctx.on('api-session/admit-directory', () => { throw new Error('broken policy') }, { prepend: true }) },
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(agents.size).toBe(0)
    expect(await status('task')).toBe('active')
  })
})

describe('before the organization scope is ready', () => {
  it('holds an overdue task until the Host has started, then decides it', async () => {
    const started = Promise.withResolvers<undefined>()
    const { agents, status, mountScope } = await host({
      tasks: [overdue('bad', { cwd: join(base, 'outside') }), overdue('good', { cwd: join(base, 'ws') })],
      scope: 'later',
      before: (ctx) => { ctx.provide('loader', { entries: () => [], await: () => started.promise } as never) },
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect([agents.size, await status('bad'), await status('good')]).toEqual([0, 'active', 'active'])
    await mountScope()
    started.resolve(undefined)
    await vi.waitFor(async () => { expect([[...agents.keys()], await status('bad')]).toEqual([['session-good'], 'paused']) })
  })

  it('refuses without pausing when the scope never answers', async () => {
    const { ctx, agents, status, commands } = await host({
      tasks: [overdue('bad', { cwd: join(base, 'outside') })],
      scope: 'later',
      before: (ctx) => { ctx.provide('loader', { entries: () => [], await: async () => {} } as never) },
    })
    await expect(commands.create({ cwd: join(base, 'ws') })).rejects.toMatchObject({ code: 'session/directory-refused', details: { reason: 'undecided' } })
    await ctx.schedule.edit({ id: ScheduleId('bad'), action: 'update', patch: { title: 'After the refusal' } })
    expect([agents.size, await status('bad')]).toEqual([0, 'active'])
  })

  it('refuses on a Host whose organization is unknown', async () => {
    const { commands, agents } = await host({ before: (ctx) => { Object.assign(ctx.workainIdentity, { organizationId: undefined }) } })
    await expect(commands.create({ cwd: join(base, 'ws') })).rejects.toMatchObject({ details: { reason: 'undecided' } })
    expect(agents.size).toBe(0)
  })
})

describe('the other callers', () => {
  it('opens a session by workspace id, as the page, the messenger and harness-control do', async () => {
    const { commands, agents, registered } = await host()
    await commands.create({ workspaceId: 'w0' as never })
    expect([...agents.values()][0]!.session.header.cwd).toBe(join(base, 'ws'))
    // A workspace whose folder became a link is refused by id too.
    const swapped = `w${registered.indexOf('swapped')}` as never
    await expect(commands.create({ workspaceId: swapped })).rejects.toMatchObject({ code: 'session/directory-refused' })
  })
})
