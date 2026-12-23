/** A fired task names every turn and person that set or edited it (workain/harness-control#2878). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import type { ScheduleTargetRequest } from '@deepseek-ai/dsh-schedule'
import { createScope } from '@deepseek-ai/dsh-scope'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as PtcToolExecutor from '@deepseek-ai/dsh-tool-executor-ptc'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as ToolSchedule from '../src/index.ts'

const model = { provider: 'mock', model: 'mock' }
const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** Answers with text, or first with each queued tool call. */
class CallingAdapter extends LlmAdapter {
  readonly calls: { name: string; args: unknown | (() => unknown) }[] = []
  private count = 0

  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    const call = this.calls.shift()
    if (call === undefined) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const id = ToolCallId(`call-${this.count++}`)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: call.name, arguments: JSON.stringify(typeof call.args === 'function' ? call.args() : call.args) } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

/** The real loop, queue, tools, Schedule service, and disk storage under `root`. */
async function start(root?: string) {
  if (root === undefined) {
    root = await mkdtemp(join(tmpdir(), 'dsh-setting-turn-'))
    roots.push(root)
  }
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new CallingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const live = async (id: SessionId): Promise<Agent> => ctx.agents.get(id)
    ?? (await ctx.agents.resume({ resumeSessionId: id, agentOptions: model })).agent
  ctx.provide('sessionController', {
    resolveAgent: async (id: SessionId) => {
      try { return { agent: await live(id) } } catch (error: unknown) { return { error } }
    },
    create: async ({ sessionId }: { sessionId: SessionId }) => {
      await ctx.agentLoop.create(sessionId, model)
      return { sessionId }
    },
  } as never)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(root, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(ScheduleService)
  await ctx.plugin(ToolSchedule)
  return { ctx, root, adapter, live, create: (id: string) => ctx.agentLoop.create(SessionId(id), model) }
}

const person = (subjectId: string) => ({ kind: 'tenant', tenantId: 'org', subjectId, roles: ['tenant-member'] })

/** A prompt of this person. */
const prompt = (who: string) => createUserMessage({
  content: [{ type: 'text', text: `${who} asks` }],
  source: { kind: 'user', rpcId: `rpc-${who}`, principal: person(who) } as never,
})
const say = (agent: Agent, who: string) => { agent.followup(prompt(who)) }
/** A tool call of the next step, during which this person writes into the running turn. */
const joining = (agent: Agent, who: string) => ({ name: 'schedule_list', args: () => {
  agent.steer(prompt(who))
  return {}
} })
/** Who wrote the prompts that this Session read. */
const writers = (session: Session) => session.snapshotEvents().flatMap(event =>
  event.type === 'user/message' && event.data.source.kind === 'user'
    ? [(event.data.source as unknown as { principal: { subjectId: string } }).principal.subjectId] : [])

/** One turn in which this person asks and the agent makes one tool call. */
async function ask(host: Awaited<ReturnType<typeof start>>, agent: Agent, who: string, name: string, args: unknown): Promise<number> {
  host.adapter.calls.push({ name, args })
  say(agent, who)
  await agent.whenIdle()
  const result = agent.session.snapshotEvents().findLast(event => event.type === 'tool/result')
  expect(JSON.stringify(result?.data)).not.toContain('"isError":true')
  return host.ctx.agents.turnBoundaryOf(agent.session).lastTurn
}

/** A rule whose first occurrence is about two seconds away. */
function soon(rest: string): string {
  return `DTSTART:${new Date(Date.now() + 2000).toISOString().replace(/[-:]|\.\d+/g, '')}\nRRULE:${rest}`
}
const distant = 'DTSTART:20990101T000000Z\nRRULE:FREQ=DAILY'
const task = (title: string, rrule: string, target = 'this_session') => ({ title, prompt: title, rrule, target })

/** Reminders that a turn read; change notices have the same kind and are left out. */
function fired(session: Session): UserMessage[] {
  return session.snapshotEvents().flatMap(event => event.type === 'user/message' && event.data.source.kind === 'schedule'
    && !JSON.stringify(event.data.content).includes('[SCHEDULE CHANGE]') ? [event.data] : [])
}
async function firstFired(session: () => Session | undefined): Promise<UserMessage> {
  return vi.waitFor(() => {
    const found = session()
    const message = found === undefined ? undefined : fired(found)[0]
    if (message === undefined) throw new Error('nothing fired')
    return message
  }, { timeout: 15_000, interval: 50 })
}
const taskIds = async (ctx: Context) => (await ctx.schedule.catalog()).map(entry => entry.id)

const setBy = (...turns: { sessionId: string; turn: number }[]) => ({ kind: 'schedule', setBy: turns })

/** The service as this person's Remote call reaches it. */
const as = (ctx: Context, who: string) => ctx.extend({ invocation: {
  peer: { id: `peer-${who}`, ctx, principal: person(who), interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
  signal: new AbortController().signal,
} } as never).schedule

describe('a person who manages a task in the browser', () => {
  it('is named on the reminder of a task they created', async () => {
    const host = await start()
    const agent = await host.create('own')
    await as(host.ctx, 'alice').remoteCreate({ title: 'one', prompt: 'one',
      timing: { kind: 'rrule', rrule: soon('FREQ=DAILY;COUNT=1') }, target: { kind: 'session', sessionId: agent.session.id } })
    expect(JSON.stringify((await firstFired(() => agent.session)).source)).toContain('alice')
  })

  it('is named beside the turn that set the task they edited', async () => {
    const host = await start()
    const agent = await host.create('own')
    const turn = await ask(host, agent, 'alice', 'schedule_create', task('one', distant))
    const [id] = await taskIds(host.ctx)
    await as(host.ctx, 'bob').remoteEdit({ id: id!, action: 'update',
      patch: { timing: { kind: 'rrule', rrule: soon('FREQ=DAILY;COUNT=1') } } })
    const source = JSON.stringify((await firstFired(() => agent.session)).source)
    expect(source).toContain('bob')
    expect(source).toContain(`"turn":${turn}`)
  })

  it('is named on the reminder of a task they ran by hand', async () => {
    const host = await start()
    const agent = await host.create('own')
    await ask(host, agent, 'alice', 'schedule_create', task('one', distant))
    const [id] = await taskIds(host.ctx)
    await as(host.ctx, 'bob').run({ id: id! })
    expect(JSON.stringify((await firstFired(() => agent.session)).source)).toContain('bob')
  })
})

describe('what a fired task records about who set it', () => {
  it.each([['single', 'FREQ=DAILY;COUNT=1'], ['repeating', 'FREQ=MINUTELY']])('%s, in this session', async (_name, rest) => {
    const host = await start()
    const agent = await host.create('own')
    const turn = await ask(host, agent, 'alice', 'schedule_create', task('one', soon(rest)))
    expect((await firstFired(() => agent.session)).source).toEqual(setBy({ sessionId: 'own', turn }))
  })

  it.each(['new_once', 'new'])('delivered to a session of its own (%s)', async (target) => {
    const host = await start()
    const agent = await host.create('own')
    const turn = await ask(host, agent, 'alice', 'schedule_create', task('one', soon('FREQ=DAILY;COUNT=1'), target))
    const other = () => host.ctx.agents.list().find(item => item.id !== agent.id)?.session
    expect((await firstFired(other)).source).toEqual(setBy({ sessionId: 'own', turn }))
  })

  it('delivered to another existing session', async () => {
    const host = await start()
    const agent = await host.create('own')
    const other = await host.create('other')
    const turn = await ask(host, agent, 'alice', 'schedule_create', task('one', soon('FREQ=DAILY;COUNT=1')))
    const [id] = await taskIds(host.ctx)
    const target: ScheduleTargetRequest = { kind: 'session', sessionId: other.session.id }
    await host.ctx.schedule.edit({ id: id!, action: 'update', patch: { target } }, agent.session.id)
    expect((await firstFired(() => other.session)).source).toMatchObject({ kind: 'schedule', setBy: [{ sessionId: 'own', turn }] })
  })

  it('one reminder that carries the tasks of two people', async () => {
    const host = await start()
    const agent = await host.create('own')
    const rule = `DTSTART:${new Date(Date.now() + 4000).toISOString().replace(/[-:]|\.\d+/g, '')}\nRRULE:FREQ=MINUTELY`
    const alice = await ask(host, agent, 'alice', 'schedule_create', task('one', rule))
    const bob = await ask(host, agent, 'bob', 'schedule_create', task('two', rule))
    const message = await firstFired(() => agent.session)
    expect(JSON.stringify(message.content)).toMatch(/one.*two|two.*one/s)
    expect(message.source).toEqual(setBy({ sessionId: 'own', turn: alice }, { sessionId: 'own', turn: bob }))
  })

  it('edited in the turn of another person', async () => {
    const host = await start()
    const agent = await host.create('own')
    const alice = await ask(host, agent, 'alice', 'schedule_create', task('one', distant))
    const [id] = await taskIds(host.ctx)
    const bob = await ask(host, agent, 'bob', 'schedule_edit', { id, action: 'update', rrule: soon('FREQ=DAILY;COUNT=1') })
    expect((await firstFired(() => agent.session)).source)
      .toEqual(setBy({ sessionId: 'own', turn: alice }, { sessionId: 'own', turn: bob }))
  })

  it('set in a turn that itself only a task started: that turn and the setters of that task', async () => {
    const host = await start()
    const agent = await host.create('own')
    const turn = await ask(host, agent, 'alice', 'schedule_create', task('one', soon('FREQ=DAILY;COUNT=1')))
    host.adapter.calls.push({ name: 'schedule_create', args: () => task('two', soon('FREQ=DAILY;COUNT=1')) })
    await firstFired(() => agent.session)
    const second = await vi.waitFor(() => {
      const message = fired(agent.session)[1]
      if (message === undefined) throw new Error('nothing fired')
      return message
    }, { timeout: 15_000 })
    expect(second.source).toEqual(setBy({ sessionId: 'own', turn }, { sessionId: 'own', turn: turn + 1 }))
  })

  it('set by each delivery of the task before it: the list does not grow', async () => {
    const host = await start()
    const agent = await host.create('own')
    const turn = await ask(host, agent, 'alice', 'schedule_create', task('0', soon('FREQ=DAILY;COUNT=1')))
    for (let count = 1; count <= 3; count += 1) {
      host.adapter.calls.push({ name: 'schedule_create', args: () => task(String(count), soon('FREQ=DAILY;COUNT=1')) })
      await vi.waitFor(() => { expect(fired(agent.session)).toHaveLength(count) }, { timeout: 15_000, interval: 50 })
      await agent.whenIdle()
    }
    const last = await vi.waitFor(() => {
      const message = fired(agent.session)[3]
      if (message === undefined) throw new Error('nothing fired')
      return message
    }, { timeout: 15_000 })
    expect(last.source).toEqual(setBy({ sessionId: 'own', turn }, { sessionId: 'own', turn: turn + 1 }))
  }, 30_000)

  // The person who owns `c` may be stopped by then. Without this turn, nothing in the message of `b` would lead to them.
  it('edited by the agent of another session in a turn that only a task started, and moved later', async () => {
    const host = await start()
    const [b, c, d] = [await host.create('b'), await host.create('c'), await host.create('d')]
    const setting = await ask(host, b, 'bob', 'schedule_create', task('for b', distant))
    const [forB] = await taskIds(host.ctx)
    const forC = async (title: string) => (await as(host.ctx, 'bob').remoteCreate({ title, prompt: title,
      timing: { kind: 'rrule', rrule: distant }, target: { kind: 'session', sessionId: c.session.id } })).id
    const [starting, moving] = [await forC('starts the turn'), await forC('moves later')]
    const alice = await ask(host, c, 'alice', 'schedule_list', {})
    host.adapter.calls.push({ name: 'schedule_edit', args: { id: forB, action: 'update', prompt: 'text from c' } },
      { name: 'schedule_edit', args: { id: moving, action: 'update', prompt: 'text for c' } })
    await host.ctx.schedule.run({ id: starting })
    await firstFired(() => c.session)
    await c.whenIdle()
    const turn = { sessionId: 'c', turn: alice + 1 }
    await host.ctx.schedule.run({ id: forB! })
    const changed = await firstFired(() => b.session)
    expect(JSON.stringify(changed.content)).toContain('text from c')
    expect(changed.source).toEqual({ kind: 'schedule', setBy: [{ sessionId: 'b', turn: setting }, { principal: person('bob') }, turn] })
    // Somebody else moves a task of c away from it.
    const target: ScheduleTargetRequest = { kind: 'session', sessionId: d.session.id }
    await as(host.ctx, 'carol').remoteEdit({ id: moving, action: 'update',
      patch: { target, timing: { kind: 'rrule', rrule: soon('FREQ=DAILY;COUNT=1') } } })
    const moved = await firstFired(() => d.session)
    expect(JSON.stringify(moved.content)).toContain('text for c')
    expect(moved.source).toEqual({ kind: 'schedule', setBy: [{ principal: person('bob') }, turn, { principal: person('carol') }] })
  }, 30_000)

  // Code mode logs the outcome of a tool call when its listeners are done, which can be after the program went on.
  it('set by a program that first asks a question, in a turn that only a task started: the turn', async () => {
    const host = await start()
    const agent = await host.create('own')
    const first = await ask(host, agent, 'alice', 'schedule_create', task('one', soon('FREQ=DAILY;COUNT=1')))
    const programEnded = Promise.withResolvers<undefined>()
    const logged: string[] = []
    class ScriptedRuntime extends PtcRuntime {
      readonly language = 'typescript'
      readonly isolation = 'fake' as const
      resolve(request: PtcRunRequest): PtcRunSpec { return { ...request, cwd: '/', timeoutMs: 60_000 } }
      async run(request: PtcRunRequest): Promise<PtcRunResult> {
        const { functions } = request.bindings[0]!
        try {
          await functions.ask_user_question!({})
          await functions.schedule_create!(task('two', soon('FREQ=DAILY;COUNT=1')))
          logged.push(...agent.session.snapshotEvents().map(event => event.type))
          return { logs: [] }
        } finally { programEnded.resolve(undefined) }
      }
    }
    host.ctx.provide('workingDirectory', { ensure: async () => '/' } as never)
    await host.ctx.plugin(ScriptedRuntime)
    // The test loop has the direct executor; this Agent gets code mode in its own scope.
    await createScope(host.ctx, agent).ctx.plugin(PtcToolExecutor)
    host.ctx.tools.register(defineContentToolFixture({ name: 'ask_user_question', description: 'Ask.', parameters: {},
      execute: async () => [{ type: 'text', text: 'yes' }] }))
    host.ctx.on('tools/ptc-dispatch-log', async (_dispatch, next) => { await programEnded.promise; return next() })
    host.adapter.calls.push({ name: 'run_code', args: { code: 'program', description: 'Ask, then set a task' } })
    const second = await vi.waitFor(() => {
      const message = fired(agent.session)[1]
      if (message === undefined) throw new Error('nothing fired')
      return message
    }, { timeout: 15_000 })
    expect(fired(agent.session)[0]!.source).toEqual(setBy({ sessionId: 'own', turn: first }))
    expect(logged).toContain('tool/ptc-dispatch-start')
    expect(logged).not.toContain('tool/ptc-dispatch')
    expect(second.source).toEqual(setBy({ sessionId: 'own', turn: first + 1 }))
  })

  // The turn stands for everyone whose message it contains, also one who wrote after the task was set. That list can
  // only be too long, and a longer list never gives a delivery more rights.
  it('set in a turn that a message of another person joins afterwards: the whole turn', async () => {
    const host = await start()
    const agent = await host.create('own')
    host.adapter.calls.push({ name: 'schedule_create', args: task('one', soon('FREQ=DAILY;COUNT=1')) }, joining(agent, 'bob'))
    say(agent, 'alice')
    await agent.whenIdle()
    expect(host.ctx.agents.turnBoundaryOf(agent.session).lastTurn).toBe(1)
    expect(writers(agent.session)).toEqual(['alice', 'bob'])
    expect((await firstFired(() => agent.session)).source).toEqual(setBy({ sessionId: 'own', turn: 1 }))
  })

  it('set in a turn that only a task started and a person joins afterwards: that turn and the setters of that task', async () => {
    const host = await start()
    const agent = await host.create('own')
    const turn = await ask(host, agent, 'alice', 'schedule_create', task('one', soon('FREQ=DAILY;COUNT=1')))
    host.adapter.calls.push({ name: 'schedule_create', args: () => task('two', soon('FREQ=DAILY;COUNT=1')) }, joining(agent, 'bob'))
    await firstFired(() => agent.session)
    const second = await vi.waitFor(() => {
      const message = fired(agent.session)[1]
      if (message === undefined) throw new Error('nothing fired')
      return message
    }, { timeout: 15_000 })
    expect(writers(agent.session)).toEqual(['alice', 'bob'])
    expect(second.source).toEqual(setBy({ sessionId: 'own', turn }, { sessionId: 'own', turn: turn + 1 }))
  })

  it('after a restart of the Host', async () => {
    const before = await start()
    const agent = await before.create('own')
    const turn = await ask(before, agent, 'alice', 'schedule_create', task('one', soon('FREQ=DAILY;COUNT=1')))
    contexts.splice(contexts.indexOf(before.ctx), 1)
    await before.ctx.fiber.dispose()
    const after = await start(before.root)
    expect((await firstFired(() => after.ctx.agents.get(SessionId('own'))?.session)).source)
      .toEqual(setBy({ sessionId: 'own', turn }))
  })

  it('set in a session where nobody ever wrote', async () => {
    const host = await start()
    const agent = await host.create('own')
    host.adapter.calls.push({ name: 'schedule_create', args: task('one', soon('FREQ=DAILY;COUNT=1')) })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: SessionId('sender') } as never }))
    expect((await firstFired(() => agent.session)).source).toEqual(setBy({ sessionId: 'own', turn: 1 }))
  })

  it('set in a fork, whose inherited turns have the same numbers', async () => {
    const host = await start()
    const agent = await host.create('own')
    await ask(host, agent, 'alice', 'schedule_list', {})
    const events = agent.session.snapshotEvents()
    const { agent: fork } = await host.ctx.agents.create({
      sessionId: SessionId('fork'), agentOptions: model, seed: buildForkSeed(events, events.at(-1)!.seq),
      meta: { parentSession: agent.session.id, isSeeded: true }, inheritedEventCount: SessionLogOffset(events.length),
    })
    const turn = await ask(host, fork, 'bob', 'schedule_create', task('one', soon('FREQ=DAILY;COUNT=1')))
    expect((await firstFired(() => fork.session)).source).toEqual(setBy({ sessionId: 'fork', turn }))
    expect(fired(agent.session)).toEqual([])
  })
})
