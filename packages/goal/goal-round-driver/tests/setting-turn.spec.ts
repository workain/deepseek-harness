/** A goal round names every turn and person that set the goal, or says that somebody is missing (workain/harness-control#2878). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as commandGoal from '@deepseek-ai/dsh-command-goal'
import CommandRegistry from '@deepseek-ai/dsh-commands'
import GoalService, { decodeGoalChange } from '@deepseek-ai/dsh-goal'
import type { GoalRef, GoalSetter } from '@deepseek-ai/dsh-goal'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as ToolGoal from '@deepseek-ai/dsh-tool-goal'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import * as goalRoundDriver from '../src/index.ts'

const contexts: Context[] = []
const roots: string[] = []
afterEach(async () => {
  await Promise.allSettled(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

class CallingAdapter extends LlmAdapter {
  readonly calls: { name: string; args: unknown }[] = []
  private count = 0
  override async * stream(): AsyncIterable<StreamChunk> {
    const call = this.calls.shift()
    if (call === undefined) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const id = ToolCallId(`call-${this.count++}`)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: call.name, arguments: JSON.stringify(call.args) } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

/** A caller of the organization policy, whose principal kind these packages do not know. */
const person = (subjectId: string, role = 'tenant-member'): Principal =>
  ({ kind: 'tenant', tenantId: 'org', subjectId, roles: [role] }) as unknown as Principal
const by = (...people: string[]): GoalSetter[] => people.map(who => ({ principal: person(who) }))
/** The Host as the Remote call of this person reaches it. */
const as = (ctx: Context, who: string, role?: string) => ctx.extend({ invocation: {
  peer: { id: `peer-${who}`, ctx, principal: person(who, role), interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
  signal: new AbortController().signal,
} } as never)

const model = { provider: 'mock', model: 'mock' }
/** The real loop, goal tools, `/goal`, and round driver; `storage: false` leaves the storage services out. */
async function start(options: { root?: string; storage?: false; drive?: false } = {}) {
  let { root } = options
  if (root === undefined) {
    root = await mkdtemp(join(tmpdir(), 'dsh-goal-setters-'))
    roots.push(root)
  }
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  if (options.storage !== false) {
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, 'storage') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
  }
  await ctx.plugin(GoalService)
  if (options.drive !== false) await ctx.plugin(goalRoundDriver)
  await ctx.plugin(ToolGoal)
  await ctx.plugin(CommandRegistry)
  await ctx.plugin(commandGoal)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new CallingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const table = () => ctx.storageDomain.get('goal_setters')!.table('setters') as KvTable<string, object>
  return { ctx, root, adapter, table, create: () => ctx.agentLoop.create(SessionId('own'), model) }
}
type Host = Awaited<ReturnType<typeof start>>

const say = (agent: Agent, who: string) => { agent.followup(createUserMessage({
  content: [{ type: 'text', text: `${who} asks` }], source: { kind: 'user', rpcId: `rpc-${who}`, principal: person(who) } as never })) }
const rounds = (agent: Agent) => agent.session.snapshotEvents().flatMap(event =>
  event.type === 'user/message' && event.data.source.kind === 'goal' ? [event.data.source] : [])
const round = (agent: Agent, count = 1) => vi.waitFor(() => {
  const source = rounds(agent)[count - 1]
  if (source === undefined) throw new Error('no goal round')
  return source
}, { timeout: 10_000 })
const command = (ctx: Context, agent: Agent, line: string) => ctx.commands.execute(agent, line, [], new AbortController().signal)

describe('a goal round names', () => {
  it('the turn in which the agent created the goal', async () => {
    const host = await start()
    const agent = await host.create()
    host.adapter.calls.push({ name: 'create_goal', args: { objective: 'Finish', max_goal_rounds: 1 } })
    say(agent, 'alice')
    expect(await round(agent)).toMatchObject({ round: 1, setBy: [{ sessionId: 'own', turn: 1 }] })
    expect(rounds(agent)[0]).not.toHaveProperty('settersUnknown')
  })

  it('the person who created it in the browser and the one who edited it, once each and with the newest roles', async () => {
    const { ctx, create } = await start()
    const agent = await create()
    const { ref } = as(ctx, 'alice').goals.remoteExportCreate(agent, { objective: 'Finish', maxGoalRounds: 1 })
    let next: GoalRef = as(ctx, 'bob').goals.edit(agent, ref, { objective: 'Archive all' })
    next = as(ctx, 'alice', 'tenant-admin').goals.edit(agent, next, { objective: 'Archive some' })
    as(ctx, 'bob').goals.edit(agent, next, { objective: 'Archive none' })
    expect(await round(agent)).toMatchObject({ setBy: [{ principal: person('alice', 'tenant-admin') }, ...by('bob')] })
  })

  it('one person once, by their ids, and both the turn and the person when both are present', async () => {
    const { ctx, create } = await start({ drive: false })
    const agent = await create()
    const named = (who: string, displayName: string) => ({ ...person(who), displayName }) as unknown as Principal
    const through = (principal: Principal) => ctx.extend({ invocation: { peer: { principal } } } as never).goals
    let ref: GoalRef = through(named('alice', 'Alice')).create(agent, { objective: 'Finish' })
    ref = through(named('alice', 'Alice B')).edit(agent, ref, { objective: 'Two' })
    ref = ctx.agents.withInitiator(agent, () => as(ctx, 'bob').goals.edit(agent, ref, { objective: 'Three' }))
    expect(await ctx.goals.attribution(agent, ref))
      .toEqual({ setBy: [{ principal: named('alice', 'Alice B') }, { sessionId: 'own' }, ...by('bob')] })
  })

  it('the person who typed /goal', async () => {
    const { ctx, create } = await start()
    const agent = await create()
    expect((await command(as(ctx, 'alice'), agent, '/goal Finish'))?.result.kind).toBe('success')
    expect(await round(agent)).toMatchObject({ setBy: by('alice') })
    as(ctx, 'alice').goals.pause(agent, ctx.goals.get(agent)!)
  })

  it('the person who resumed it, but not the one who paused it', async () => {
    const { ctx, create } = await start({ drive: false })
    const agent = await create()
    let ref: GoalRef = as(ctx, 'alice').goals.create(agent, { objective: 'Finish' })
    ref = as(ctx, 'carol').goals.pause(agent, ref)
    expect(await ctx.goals.attribution(agent, ref)).toEqual({ setBy: by('alice') })
    await command(as(ctx, 'bob'), agent, '/goal resume')
    expect(await ctx.goals.attribution(agent, ctx.goals.get(agent)!)).toEqual({ setBy: by('alice', 'bob') })
  })

  it('those who set it before it was blocked, and the person who resumed it', async () => {
    const { ctx, create } = await start({ drive: false })
    const agent = await create()
    let ref: GoalRef = as(ctx, 'alice').goals.create(agent, { objective: 'Finish' })
    ref = as(ctx, 'carol').goals.edit(agent, ref, { objective: 'Finish all' })
    ref = ctx.goals.block(agent, ref, { code: 'unanswered-request', message: 'Nobody can answer.' })
    as(ctx, 'bob').goals.resume(agent, ref)
    expect(await ctx.goals.attribution(agent, ctx.goals.get(agent)!)).toEqual({ setBy: by('alice', 'carol', 'bob') })
  })

  it('nobody when the owner or code inside the process set it', async () => {
    const { ctx, create } = await start()
    const agent = await create()
    ctx.goals.create(agent, { objective: 'Finish', maxGoalRounds: 1 })
    const source = await round(agent)
    expect(source).toMatchObject({ setBy: [] })
    expect(source).not.toHaveProperty('settersUnknown')
  })

  it('only the setters of the new goal after the old one was completed', async () => {
    const { ctx, create } = await start({ drive: false })
    const agent = await create()
    as(ctx, 'alice').goals.complete(agent, as(ctx, 'alice').goals.create(agent, { objective: 'One' }))
    expect(await ctx.goals.attribution(agent, as(ctx, 'bob').goals.create(agent, { objective: 'Two' }))).toEqual({ setBy: by('bob') })
  })
})

/** End this Host after its last write and start another one on the same files. */
async function restarted(host: Host, spoil?: () => Promise<unknown>) {
  await host.ctx.sessions.flush(host.ctx.agents.get(SessionId('own'))!.session)
  await spoil?.()
  contexts.splice(contexts.indexOf(host.ctx), 1)
  await host.ctx.fiber.dispose()
  const after = await start({ root: host.root, drive: false })
  const { agent } = await after.ctx.agents.resume({ resumeSessionId: SessionId('own'), agentOptions: model })
  return { ...after, agent, named: () => after.ctx.goals.attribution(agent, after.ctx.goals.get(agent)!) }
}

describe('the record', () => {
  it('survives a restart, and the person who resumes the goal joins it', async () => {
    const host = await start({ drive: false })
    const agent = await host.create()
    as(host.ctx, 'alice').goals.create(agent, { objective: 'Finish' })
    const after = await restarted(host)
    expect(await after.named()).toEqual({ setBy: by('alice') })
    as(after.ctx, 'bob').goals.resume(after.agent, after.ctx.goals.get(after.agent)!)
    expect(await after.named()).toEqual({ setBy: by('alice', 'bob') })
  })

  it.each<[string, (table: KvTable<string, object>) => Promise<unknown>]>([
    ['is missing', table => table.delete('own')],
    ['belongs to another state of the goal', table => table.put('own', { ...table.get('own')!, goal: 'other' })],
  ])('counts as lost for good when it %s', async (_name, spoil) => {
    const host = await start({ drive: false })
    const agent = await host.create()
    as(host.ctx, 'alice').goals.edit(agent, as(host.ctx, 'alice').goals.create(agent, { objective: 'Finish' }), { objective: 'Two' })
    await host.ctx.goals.attribution(agent, host.ctx.goals.get(agent)!)
    const after = await restarted(host, () => spoil(host.table()))
    expect(await after.named()).toEqual({ setBy: [], settersUnknown: 'record-lost' })
    as(after.ctx, 'bob').goals.resume(after.agent, after.ctx.goals.get(after.agent)!)
    const named = await after.named()
    expect(named.settersUnknown).toBe('record-lost')
    expect(named.setBy).toContainEqual(by('bob')[0])
    // The record fits the goal again after Bob's change, but still cannot say who is missing.
    as(after.ctx, 'carol').goals.edit(after.agent, after.ctx.goals.get(after.agent)!, { objective: 'Three' })
    const later = await after.named()
    expect(later.settersUnknown).toBe('record-lost')
    expect(later.setBy).toEqual(expect.arrayContaining(by('bob', 'carol')))
  })

  /** Change the goal as a build without the record does. */
  function changeUnrecorded(host: Host, agent: Agent, change: (goals: Context['goals'], ref: GoalRef) => GoalRef): GoalRef {
    // The service instance keeps the record; a proxy of the context reaches the same one.
    const setters = (host.ctx.goals as unknown as { setters: { record: () => void } }).setters
    const record = vi.spyOn(setters, 'record').mockImplementation(() => {})
    try { return change(host.ctx.goals, host.ctx.goals.get(agent)!) } finally { record.mockRestore() }
  }

  it('counts as lost when it stopped before the last change was recorded', async () => {
    const host = await start({ drive: false })
    const agent = await host.create()
    as(host.ctx, 'alice').goals.create(agent, { objective: 'Finish' })
    const ref = changeUnrecorded(host, agent, (goals, current) => goals.edit(agent, current, { objective: 'Two' }))
    expect(await host.ctx.goals.attribution(agent, ref)).toEqual({ setBy: [], settersUnknown: 'record-lost' })
  })

  it.each<[string, (goals: Context['goals'], agent: Agent, ref: GoalRef) => GoalRef]>([
    ['another change', (goals, agent, ref) => goals.edit(agent, ref, { objective: 'Carol wants this' })],
    ['the same change', (goals, agent, ref) => goals.edit(agent, ref, { objective: 'Two' })],
  ])('counts as lost when a crash kept it but not its change, and an older build then made %s', async (_name, change) => {
    const host = await start({ drive: false })
    const agent = await host.create()
    const first = as(host.ctx, 'alice').goals.create(agent, { objective: 'Finish' })
    await host.ctx.goals.attribution(agent, first)
    await host.ctx.sessions.flush(agent.session)
    const log = join(host.root, 'sessions')
    const saved = await mkdtemp(join(tmpdir(), 'dsh-goal-log-'))
    roots.push(saved)
    await cp(log, saved, { recursive: true })
    const second = as(host.ctx, 'bob').goals.edit(agent, first, { objective: 'Two' })
    expect(await host.ctx.goals.attribution(agent, second)).toEqual({ setBy: by('alice', 'bob') })
    // The log loses its last event; the record keeps it.
    contexts.splice(contexts.indexOf(host.ctx), 1)
    await host.ctx.fiber.dispose()
    await rm(log, { recursive: true })
    await cp(saved, log, { recursive: true })
    const after = await start({ root: host.root, drive: false })
    const { agent: resumed } = await after.ctx.agents.resume({ resumeSessionId: SessionId('own'), agentOptions: model })
    expect(after.ctx.goals.get(resumed)).toMatchObject({ revision: 1, objective: 'Finish' })
    expect(await after.ctx.goals.attribution(resumed, after.ctx.goals.get(resumed)!)).toEqual({ setBy: [], settersUnknown: 'record-lost' })
    const unrecorded = changeUnrecorded(after, resumed, (goals, ref) => change(goals, resumed, ref))
    expect(unrecorded.revision).toBe(second.revision)
    expect(await after.ctx.goals.attribution(resumed, unrecorded)).toEqual({ setBy: [], settersUnknown: 'record-lost' })
    // The next recorded change does not make the list complete again.
    const last = as(after.ctx, 'alice').goals.edit(resumed, unrecorded, { objective: 'Four' })
    expect(await after.ctx.goals.attribution(resumed, last)).toMatchObject({ settersUnknown: 'record-lost' })
  })

  it('counts as lost after a restart when it could not be written', async () => {
    const host = await start({ drive: false })
    const agent = await host.create()
    const first = as(host.ctx, 'alice').goals.create(agent, { objective: 'Finish' })
    await host.ctx.goals.attribution(agent, first)
    const warn = vi.spyOn(host.ctx.logger, 'warn')
    const put = vi.spyOn(host.table(), 'put').mockRejectedValue(new Error('disk full'))
    const second = as(host.ctx, 'bob').goals.edit(agent, first, { objective: 'Two' })
    expect(await host.ctx.goals.attribution(agent, second)).toEqual({ setBy: by('alice', 'bob') })
    expect(put).toHaveBeenCalled()
    expect(warn.mock.calls.map(([message]) => String(message))).toEqual([expect.stringContaining('was not recorded')])
    expect(await (await restarted(host)).named()).toEqual({ setBy: [], settersUnknown: 'record-lost' })
  })

  it('is kept in memory without storage, and lost with the process', async () => {
    const host = await start({ storage: false, drive: false })
    const agent = await host.create()
    const ref = as(host.ctx, 'alice').goals.create(agent, { objective: 'Finish' })
    expect(await host.ctx.goals.attribution(agent, ref)).toEqual({ setBy: by('alice') })
    expect(await (await restarted(host)).named()).toEqual({ setBy: [], settersUnknown: 'record-lost' })
  })

  it('lets goals run when the store cannot be opened', async () => {
    const host = await start({ drive: false })
    vi.spyOn(host.ctx.storageDomain, 'open').mockRejectedValue(new Error('unreadable'))
    const error = vi.spyOn(host.ctx.logger, 'error').mockImplementation(() => undefined as never)
    const agent = await host.create()
    const ref = as(host.ctx, 'alice').goals.create(agent, { objective: 'Finish' })
    expect(await host.ctx.goals.attribution(agent, ref)).toEqual({ setBy: by('alice') })
    expect(error).toHaveBeenCalledTimes(1)
  })

  it('says that somebody is missing from a list that grew too long', async () => {
    const { ctx, create } = await start({ drive: false })
    const agent = await create()
    let ref: GoalRef = ctx.goals.create(agent, { objective: 'Finish' })
    for (let index = 0; index <= 64; index += 1) ref = as(ctx, `p${String(index)}`).goals.edit(agent, ref, { objective: `o${String(index)}` })
    const named = await ctx.goals.attribution(agent, ref)
    expect(named.setBy).toHaveLength(64)
    expect(named.settersUnknown).toBe('record-lost')
  })

  it('goes with a cleared goal', async () => {
    const { ctx, create, table } = await start({ drive: false })
    const agent = await create()
    const ref = as(ctx, 'alice').goals.create(agent, { objective: 'Finish' })
    await ctx.goals.attribution(agent, ref)
    expect([...table().entries()]).toHaveLength(1)
    ctx.goals.clear(agent, ref)
    await ctx.goals.attribution(agent, ref)
    expect([...table().entries()]).toEqual([])
  })

  it('never reaches the goal events or a Remote result, and the events stay readable for an older build', async () => {
    const { ctx, create } = await start({ drive: false })
    const agent = await create()
    const { goals } = as(ctx, 'alice')
    const created = goals.remoteExportCreate(agent, { objective: 'Finish' })
    const results = [created, goals.edit(agent, created.ref, { objective: 'Two' }), goals.get(agent), goals.pause(agent, goals.get(agent)!),
      goals.resume(agent, goals.get(agent)!), goals.complete(agent, goals.get(agent)!), goals.clear(agent, goals.get(agent)!)]
    const events = agent.session.snapshotEvents().filter(event => event.type === 'goal/change')
    expect(events).toHaveLength(6)
    expect(JSON.stringify([results, events])).not.toMatch(/alice|setBy/)
    // The decoder is that of the older build, which refuses an extra member.
    expect(() => decodeGoalChange({ ...events[0]!.data, setBy: [] })).toThrow('must have exactly')
  })
})

it('a goal of an older build stays unknown, also after an edit', async () => {
  const { ctx, create } = await start({ drive: false })
  const agent = await create()
  const now = Date.now()
  const goal = { id: 'goal-6f0c', revision: 1, objective: 'Old', phase: 'active', maxGoalRounds: 3 }
  agent.session.append('goal/change', { kind: 'goal/change', version: 1, operation: 'create', goal, roundsStarted: 0, createdAt: now, updatedAt: now } as never)
  const ref = as(ctx, 'alice').goals.edit(agent, ctx.goals.get(agent)!, { objective: 'New' })
  expect(await ctx.goals.attribution(agent, ref)).toEqual({ setBy: [], settersUnknown: 'older-build' })
})
