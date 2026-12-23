/** Who set a task: kept beside the task, never lost silently, and shown only on the delivered message (hc#2878). */
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { MemoryMediaPool } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import type { ScheduleAttribution, ScheduleService } from '../src/index.ts'
import { createRRuleScheduleRecord, ScheduleId } from '../src/domain.ts'
import type { ScheduleId as TaskId } from '../src/types.ts'
import { MAX_SETTERS, settersDomain } from '../src/setters.ts'
import { scheduleDomain, scheduleTaskSchema, type ScheduleTask } from '../src/storage.ts'
import { agentFor, boundTask, gatedScheduleBackend, harness, seedTasks, taskTable } from './harness.ts'

const daily = 'DTSTART:20990101T000000Z\nRRULE:FREQ=DAILY'
const roots: string[] = []
const active: Awaited<ReturnType<typeof harness>>[] = []

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime('2026-09-16T00:00:00Z') })
afterEach(async () => {
  await Promise.all(active.splice(0).map(test => test.ctx.fiber.dispose()))
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** Service with one target Agent; its spy collects every delivered message. */
async function setup(options: Parameters<typeof harness>[0] = {}) {
  const test = await harness({ pool: new MemoryMediaPool(), ...options })
  active.push(test)
  const target = agentFor(test.ctx, 'target')
  test.resolve.mockResolvedValue({ agent: target })
  const create = async (service: ScheduleService = test.service, title = 'Task') => (await service.create({
    title, prompt: 'Prompt', timing: { kind: 'rrule', rrule: daily }, target: { kind: 'session', sessionId: target.session.id },
  })).id
  /** Deliver the task now, without a person who asks for it, and read what the message says. */
  const delivered = async (id: TaskId, service: ScheduleService = test.service): Promise<UserMessage['source']> => {
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await service.run({ id })).toMatchObject({ id, scheduledAt: expect.any(String) })
    return target.followup.mock.lastCall![0].source
  }
  return { ...test, target, create, delivered }
}
type Test = Awaited<ReturnType<typeof setup>>

/** A caller of the organization policy, whose principal kind this package does not know. */
const person = (subjectId: string, role = 'tenant-member'): Principal =>
  ({ kind: 'tenant', tenantId: 'org', subjectId, roles: [role] }) as unknown as Principal
const by = (...people: string[]) => people.map(who => ({ principal: person(who) }))
/** The service as the Remote call of this person reaches it. */
const as = (ctx: Context, who: string, role?: string): ScheduleService => ctx.extend({ invocation: {
  peer: { id: `peer-${who}`, ctx, principal: person(who, role), interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
  signal: new AbortController().signal,
} } as never).schedule
const rename = (service: ScheduleService, id: TaskId, title: string) => service.edit({ id, action: 'update', patch: { title } })
const source = (setBy: ScheduleAttribution['setBy'], settersUnknown?: string) =>
  ({ kind: 'schedule', setBy, ...(settersUnknown === undefined ? {} : { settersUnknown }) })
const records = (pool: MemoryMediaPool) => pool.media.get(settersDomain.name)?.tables.get('setters') ?? new Map<string, unknown>()

/** Open a turn of this Agent that contains these messages. */
function openTurn(agent: Agent, turn: number, ...sources: UserMessage['source'][]): void {
  agent.session.append('turn/start', { turn })
  for (const item of sources) {
    agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'x' }], source: item }), { surfaceOp: 'append' })
  }
}

describe('who counts', () => {
  it('names each person once, with the newest principal', async () => {
    const test = await setup()
    const id = await test.create(as(test.ctx, 'alice'))
    await rename(as(test.ctx, 'bob'), id, 'one')
    await rename(as(test.ctx, 'alice', 'tenant-admin'), id, 'two')
    await rename(as(test.ctx, 'bob'), id, 'three')
    expect(await test.delivered(id)).toEqual(source([{ principal: person('alice', 'tenant-admin') }, ...by('bob')]))
  })

  it('compares people by their ids: a new display name is no new person, another organization is', async () => {
    const test = await setup()
    const caller = (principal: object) => ({ kind: 'tenant', tenantId: 'org', subjectId: 'alice', roles: ['tenant-member'], ...principal }) as unknown as Principal
    const through = (principal: Principal): ScheduleService => test.ctx.extend({ invocation: { peer: { principal } } } as never).schedule
    const id = await test.create(through(caller({ roles: ['tenant-admin'], displayName: 'Alice' })))
    const renamed = caller({ displayName: 'Alice B' })
    await rename(through(renamed), id, 'one')
    const other = caller({ tenantId: 'other', displayName: 'Alice B' })
    await rename(through(other), id, 'two')
    expect(await test.delivered(id)).toEqual(source([{ principal: renamed }, { principal: other }]))
  })

  it('names nobody for the owner and for code inside the process, whatever Session the request names', async () => {
    const test = await setup()
    const { id } = await test.service.create({ title: 'Task', prompt: 'Prompt', timing: { kind: 'rrule', rrule: daily },
      target: { kind: 'session', sessionId: test.target.session.id } }, SessionId('claimed'))
    const message = await test.delivered(id)
    expect(message).toEqual(source([]))
    expect(JSON.stringify(message)).not.toContain('claimed')
  })

  it('names the person who ran the task on that delivery only', async () => {
    const test = await setup()
    const id = await test.create(as(test.ctx, 'alice'))
    expect(await test.delivered(id, as(test.ctx, 'bob'))).toEqual(source(by('alice', 'bob')))
    expect(await test.delivered(id)).toEqual(source(by('alice')))
  })

  it('names the turn of the running Agent and the Remote caller around it', async () => {
    const test = await setup()
    const agent = agentFor(test.ctx, 'setter')
    openTurn(agent, 3, { kind: 'user' })
    const id = await test.ctx.agents.withInitiator(agent, () => test.create(as(test.ctx, 'alice')))
    expect(await test.delivered(id)).toEqual(source([{ sessionId: agent.session.id, turn: 3 }, ...by('alice')]))
  })

  it('names the Session alone when its Agent has no open turn', async () => {
    const test = await setup()
    const agent = agentFor(test.ctx, 'setter')
    const id = await test.ctx.agents.withInitiator(agent, () => test.create())
    expect(await test.delivered(id)).toEqual(source([{ sessionId: agent.session.id }]))
  })

  it.each<[string, UserMessage['source'][], 'reminder' | 'turn']>([
    ['only reminders', [source(by('alice')) as never, source(by('bob')) as never], 'reminder'],
    ['a reminder and context that dsh adds', [source(by('alice', 'bob')) as never, { kind: 'time-context' } as never], 'reminder'],
    ['a reminder and a message', [source(by('alice')) as never, { kind: 'user' }], 'turn'],
    ['a reminder of an older build', [{ kind: 'schedule' }], 'turn'],
    ['a reminder that nobody set', [source([]) as never], 'turn'],
    ['a reminder whose setters are not all known', [source(by('alice'), 'record-lost') as never], 'turn'],
    ['a reminder and the notice of an action card', [source(by('alice')) as never, { kind: 'action-cards', through: 0 } as never], 'turn'],
    ['a reminder and the result of a background job', [source(by('alice')) as never, { kind: 'tool-jobs' } as never], 'turn'],
    ['a reminder and the message of another agent', [source(by('alice')) as never, { kind: 'agent-message' } as never], 'turn'],
    ['a reminder and the report of a subagent', [source(by('alice')) as never, { kind: 'subagent-settled' } as never], 'turn'],
    ['a reminder and a message of its team', [source(by('alice')) as never, { kind: 'team-message' } as never], 'turn'],
    ['a reminder and a late answer', [source(by('alice')) as never, { kind: 'user-question-reply' } as never], 'turn'],
    ['a reminder and a goal round', [source(by('alice')) as never, { kind: 'goal' } as never], 'turn'],
    ['a reminder and a webhook', [source(by('alice')) as never, { kind: 'webhook' } as never], 'turn'],
    ['a reminder and a kind that nobody here knows', [source(by('alice')) as never, { kind: 'later-kind' } as never], 'turn'],
    ['only context that dsh adds', [{ kind: 'time-context' } as never], 'turn'],
  ])('a task set in a turn with %s', async (_name, sources, expected) => {
    const test = await setup()
    const agent = agentFor(test.ctx, 'setter')
    openTurn(agent, 1, ...sources)
    const id = await test.ctx.agents.withInitiator(agent, () => test.create())
    expect(await test.delivered(id)).toEqual(source(expected === 'reminder' ? by('alice', 'bob') : [{ sessionId: agent.session.id, turn: 1 }]))
  })

  it('keeps the recorded principal of a person whom the reminder of another task passes on', async () => {
    const test = await setup()
    const agent = agentFor(test.ctx, 'setter')
    const id = await test.create(as(test.ctx, 'bob'))
    openTurn(agent, 1, source([{ principal: person('bob', 'tenant-admin') }]) as never)
    await test.ctx.agents.withInitiator(agent, () => rename(test.service, id, 'one'))
    expect(await test.delivered(id)).toEqual(source(by('bob')))
    expect(await test.ctx.agents.withInitiator(agent, () => test.delivered(id))).toEqual(source(by('bob')))
    // The person's own call is newer than both.
    await rename(as(test.ctx, 'bob', 'tenant-owner'), id, 'two')
    expect(await test.delivered(id)).toEqual(source([{ principal: person('bob', 'tenant-owner') }]))
  })

  it('names the Remote caller beside the setters of the reminder that started the turn', async () => {
    const test = await setup()
    const agent = agentFor(test.ctx, 'setter')
    openTurn(agent, 1, source(by('bob')) as never)
    const id = await test.ctx.agents.withInitiator(agent, () => test.create(as(test.ctx, 'alice')))
    expect(await test.delivered(id)).toEqual(source(by('bob', 'alice')))
  })

  it.each([
    ['a question', 'ask_user_question', 'turn'], ['another tool', 'read', 'reminder'],
  ])('a task set after %s in a turn that a reminder started', async (_name, tool, expected) => {
    for (const nested of [false, true]) {
      const test = await setup()
      const agent = agentFor(test.ctx, 'setter')
      openTurn(agent, 1, source(by('alice')) as never)
      if (nested) agent.session.append('tool/ptc-dispatch-start', { name: tool } as never)
      else agent.session.append('tool/call', { turn: 1, name: tool } as never)
      const id = await test.ctx.agents.withInitiator(agent, () => test.create())
      expect(await test.delivered(id)).toEqual(source(expected === 'turn' ? [{ sessionId: agent.session.id, turn: 1 }] : by('alice')))
    }
  })

  it('says that somebody is missing from a list that grew too long, for good', async () => {
    const test = await setup()
    const id = await test.create()
    for (let index = 0; index <= MAX_SETTERS; index += 1) await rename(as(test.ctx, `p${String(index)}`), id, `t${String(index)}`)
    const message = await test.delivered(id) as ScheduleAttribution
    expect(message.setBy).toHaveLength(MAX_SETTERS)
    expect(message.settersUnknown).toBe('record-lost')
    await rename(as(test.ctx, 'p1'), id, 'again')
    expect(await test.delivered(id)).toMatchObject({ settersUnknown: 'record-lost' })
  })

  it('says so for one delivery, too, when only its joined list is too long', async () => {
    const test = await setup()
    const id = await test.create()
    for (let index = 0; index < MAX_SETTERS; index += 1) await rename(as(test.ctx, `p${String(index)}`), id, `t${String(index)}`)
    expect(await test.delivered(id, as(test.ctx, 'one more'))).toMatchObject({ settersUnknown: 'record-lost' })
    expect(await test.delivered(id)).not.toHaveProperty('settersUnknown')
  })

  it('joins the setters of tasks that share one message, and one unknown task makes the message unknown', async () => {
    const pool = new MemoryMediaPool()
    const soon = (id: string) => boundTask(SessionId('target'),
      createRRuleScheduleRecord(ScheduleId(id), 'Old', 'Old', 'DTSTART:20260916T010000Z\nRRULE:FREQ=DAILY', Date.now()))
    const test = await setup({ pool, beforeService: async (_ctx, facility) => { await seedTasks(facility, [soon('schedule-old')]) } })
    await as(test.ctx, 'alice').create({ title: 'New', prompt: 'New', timing: { kind: 'rrule', rrule: 'DTSTART:20260916T010000Z\nRRULE:FREQ=DAILY' },
      target: { kind: 'session', sessionId: test.target.session.id } })
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(test.target.followup).toHaveBeenCalledTimes(1)
    expect(test.target.followup.mock.lastCall![0].source).toEqual(source(by('alice'), 'older-build'))
  })
})

describe('a task from an older build', () => {
  it('stays unknown after an edit by this build', async () => {
    const id = ScheduleId('schedule-6f0c')
    const old = boundTask(SessionId('target'), createRRuleScheduleRecord(id, 'Old', 'Old', daily, Date.now()))
    const test = await setup({ beforeService: async (_ctx, facility) => { await seedTasks(facility, [old]) } })
    expect(await test.delivered(id)).toEqual(source([], 'older-build'))
    await rename(as(test.ctx, 'alice'), id, 'Renamed')
    expect(await test.delivered(id)).toEqual(source([], 'older-build'))
    expect(records(test.pool)).toEqual(new Map())
  })
})

describe('two edits and a stop', () => {
  it('lists both people who edit at the same moment', async () => {
    const test = await setup()
    const id = await test.create()
    await Promise.all([rename(as(test.ctx, 'alice'), id, 'one'), rename(as(test.ctx, 'bob'), id, 'two')])
    expect(await test.delivered(id)).toEqual(source(by('alice', 'bob')))
  })

  /** Stop the Host while this write of the task row is pending, then start another one on the same media. */
  async function restartedAfter(pool: MemoryMediaPool, change: (test: Test, id: TaskId) => Promise<unknown>) {
    let fail = false
    const backend = gatedScheduleBackend(pool, { putRecord: () => fail ? Promise.reject(new Error('stopped')) : undefined })
    const before = await setup({ pool, backend })
    const id = await before.create(as(before.ctx, 'alice'))
    fail = true
    await expect(change(before, id)).rejects.toThrow('stopped')
    active.splice(active.indexOf(before), 1)
    await before.ctx.fiber.dispose()
    return { id, after: await setup({ pool }) }
  }

  it('names the editor, too, after a stop between the record and the task', async () => {
    const pool = new MemoryMediaPool()
    const { id, after } = await restartedAfter(pool, (test, task) => rename(as(test.ctx, 'bob'), task, 'New'))
    expect(await after.service.view({ id })).toMatchObject({ title: 'Task' })
    expect(await after.delivered(id)).toEqual(source(by('alice', 'bob')))
  })

  it('leaves only an unused record after a stop during creation', async () => {
    const pool = new MemoryMediaPool()
    const { id, after } = await restartedAfter(pool, test => test.create(as(test.ctx, 'bob'), 'Second'))
    expect((await after.service.catalog()).map(entry => entry.id)).toEqual([id])
    expect(await after.delivered(id)).toEqual(source(by('alice')))
  })
})

describe('a record that cannot be trusted', () => {
  it('lets a task be created without it, and an edit does not hide the loss', async () => {
    const test = await setup()
    test.pool.failNextWrites = 1
    const id = await test.create(as(test.ctx, 'alice'))
    expect(await test.delivered(id)).toEqual(source([], 'record-lost'))
    await rename(as(test.ctx, 'bob'), id, 'Renamed')
    expect(await test.delivered(id)).toEqual(source(by('bob'), 'record-lost'))
  })

  it('refuses an edit whose editor cannot be recorded', async () => {
    const test = await setup()
    const id = await test.create(as(test.ctx, 'alice'))
    test.pool.failNextWrites = 1
    const warn = vi.spyOn(test.ctx.logger, 'warn')
    await expect(as(test.ctx, 'bob').remoteEdit({ id, action: 'update', patch: { title: 'Renamed' } })).rejects.toMatchObject({
      code: 'schedule/setters-unavailable', details: {}, message: expect.stringContaining('Pausing or deleting the task still works'),
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('injected write failure'))
    expect(await test.service.view({ id })).toMatchObject({ title: 'Task' })
    expect(await test.delivered(id)).toEqual(source(by('alice')))
  })

  it('pauses a task whose editor cannot be recorded, but refuses to resume it or to change it with the pause', async () => {
    const test = await setup()
    const id = await test.create(as(test.ctx, 'alice'))
    const edit = (patch: object) => {
      test.pool.failNextWrites = 1
      return as(test.ctx, 'bob').edit({ id, action: 'update', patch })
    }
    await expect(edit({ active: false, title: 'Renamed' })).rejects.toMatchObject({ code: 'schedule/setters-unavailable' })
    expect(await test.service.view({ id })).toMatchObject({ title: 'Task', status: 'active' })
    expect(await edit({ active: false, title: undefined })).toMatchObject({ id, status: 'paused' })
    await expect(edit({ active: true })).rejects.toMatchObject({ code: 'schedule/setters-unavailable' })
    expect(await test.service.view({ id })).toMatchObject({ title: 'Task', status: 'paused' })
    test.pool.failNextWrites = 0
    await as(test.ctx, 'carol').edit({ id, action: 'update', patch: { active: true } })
    expect(await test.delivered(id)).toEqual(source(by('alice', 'carol')))
  })

  it.each<[string, (test: Test, id: TaskId) => unknown]>([
    ['is missing', (test, id) => records(test.pool).delete(id)],
    ['belongs to a task that an older build edited after a rollback', (test, id) => {
      const rows = test.pool.media.get(scheduleDomain.name)!.tables.get('tasks')!
      const row = rows.get(id) as ScheduleTask
      rows.set(id, { ...row, record: { ...row.record, prompt: 'Changed' } })
    }],
    ['belongs to a task that an older build sent to another Session', (test, id) => {
      const rows = test.pool.media.get(scheduleDomain.name)!.tables.get('tasks')!
      const row = rows.get(id) as ScheduleTask
      const elsewhere = SessionId('elsewhere')
      rows.set(id, { ...row, target: { kind: 'session', sessionId: elsewhere }, involvedSessionIds: [...row.involvedSessionIds, elsewhere] })
    }],
  ])('counts as lost when it %s', async (_name, spoil) => {
    const pool = new MemoryMediaPool()
    const before = await setup({ pool })
    const id = await before.create(as(before.ctx, 'alice'))
    const good = await before.create(as(before.ctx, 'carol'))
    active.splice(active.indexOf(before), 1)
    await before.ctx.fiber.dispose()
    spoil(before, id)
    const after = await setup({ pool })
    expect(await after.delivered(id)).toEqual(source([], 'record-lost'))
    expect(await after.delivered(good)).toEqual(source(by('carol')))
  })

  it.each([
    ['is not JSON', () => '{'],
    ['is truncated', (text: string) => text.slice(0, -20)],
    ['has an entry of an unknown form', (text: string) => text.replaceAll('"principal"', '"name"')],
  ])('costs only its own task when its file %s', async (_name, spoil) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-schedule-setters-'))
    roots.push(root)
    const before = await setup({ backend: new JsonStorageBackend(root) })
    const id = await before.create(as(before.ctx, 'alice'))
    const good = await before.create(as(before.ctx, 'carol'))
    active.splice(active.indexOf(before), 1)
    await before.ctx.fiber.dispose()
    const folder = join(root, settersDomain.name)
    const name = (await readdir(folder, { recursive: true })).find(file => file.includes(id))!
    await writeFile(join(folder, name), spoil(await readFile(join(folder, name), 'utf8')))
    const after = await setup({ backend: new JsonStorageBackend(root) })
    expect(await after.delivered(id)).toEqual(source([], 'record-lost'))
    expect(await after.delivered(good)).toEqual(source(by('carol')))
  })

  it('keeps delivering and deleting tasks when the store fails later', async () => {
    const test = await setup()
    const id = await test.create(as(test.ctx, 'alice'))
    const warn = vi.spyOn(test.ctx.logger, 'warn')
    await test.ctx.storageDomain.get(settersDomain.name)!.close()
    expect(await test.delivered(id)).toEqual(source([], 'record-lost'))
    expect(await test.service.edit({ id, action: 'delete' })).toEqual({ id, deleted: true })
    expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
      expect.stringContaining('could not be read'), expect.stringContaining('was not removed'),
    ])
  })

  it('keeps delivering, creating, pausing, and deleting tasks when the store cannot be opened, and refuses edits', async () => {
    const pool = new MemoryMediaPool()
    pool.versions.set(settersDomain.name, 99)
    const test = await setup({ pool })
    const id = await test.create(as(test.ctx, 'alice'))
    expect(await test.delivered(id)).toEqual(source([], 'record-lost'))
    await expect(rename(as(test.ctx, 'bob'), id, 'Renamed')).rejects.toMatchObject({ code: 'schedule/setters-unavailable' })
    expect(await as(test.ctx, 'bob').edit({ id, action: 'update', patch: { active: false } })).toMatchObject({ status: 'paused' })
    expect(await test.service.edit({ id, action: 'delete' })).toEqual({ id, deleted: true })
  })
})

describe('where the record is', () => {
  it('leaves the stored task readable for an older build', async () => {
    const test = await setup()
    const id = await test.create(as(test.ctx, 'alice'))
    await rename(as(test.ctx, 'bob'), id, 'Renamed')
    const row: unknown = JSON.parse(JSON.stringify(test.pool.media.get(scheduleDomain.name)!.tables.get('tasks')!.get(id)))
    // The task schema is that of the older build, which refuses an extra member.
    expect(scheduleTaskSchema.safeParse(row).success).toBe(true)
    expect(scheduleTaskSchema.safeParse({ ...row as object, setBy: [] }).success).toBe(false)
    expect(JSON.stringify(row)).not.toMatch(/alice|bob/)
  })

  it('goes with its task', async () => {
    const test = await setup()
    const [first, second] = [await test.create(as(test.ctx, 'alice')), await test.create(as(test.ctx, 'bob'))]
    await test.service.edit({ id: first, action: 'delete' })
    expect([...records(test.pool).keys()]).toEqual([second])
    await taskTable(test.ctx).put(second, { ...taskTable(test.ctx).get(second)!, status: 'ended' })
    await test.service.deleteInactive()
    expect(records(test.pool)).toEqual(new Map())
  })

  it('is returned by no Remote method and written to no Session log', async () => {
    const test = await setup()
    const agent = agentFor(test.ctx, 'setter')
    openTurn(agent, 1, { kind: 'user' })
    const service = as(test.ctx, 'alice')
    const seen: unknown[] = []
    test.ctx.on('schedule/changed', (...args: unknown[]) => { seen.push(args) })
    test.ctx.on('session/event', (_session, event) => { seen.push(event) })
    const created = await service.remoteCreate({ title: 'Task', prompt: 'Prompt', timing: { kind: 'rrule', rrule: daily },
      target: { kind: 'session', sessionId: test.target.session.id } })
    const { id } = created as { id: TaskId }
    await vi.advanceTimersByTimeAsync(60_000)
    seen.push(created, service.deliveryLimits(),
      await service.remoteEdit({ id, action: 'update', patch: { title: 'Renamed' } }), await service.run({ id }),
      await service.catalog(), await service.view({ id }), await service.remoteHistory({ id, limit: 100 }),
      await service.remoteList({}))
    const [record] = [...records(test.pool).values()] as { tasks: string[] }[]
    const text = JSON.stringify([seen, test.target.session.snapshotEvents()])
    expect(record!.tasks).toHaveLength(2)
    for (const secret of ['alice', 'setBy', ...record!.tasks]) expect(text).not.toContain(secret)
    // The delivered message is the only place, and it carries no fingerprint.
    expect(JSON.stringify(test.target.followup.mock.calls)).toContain('alice')
    expect(JSON.stringify(test.target.followup.mock.calls)).not.toContain(record!.tasks[0])
    seen.push(await service.remoteEdit({ id, action: 'delete' }), await service.deleteInactive())
    expect(JSON.stringify(seen)).not.toContain('alice')
  })
})
