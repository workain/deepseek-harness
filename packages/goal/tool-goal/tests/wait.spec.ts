/** Waiting for something outside keeps one round open, so it uses up none (harness-control#3196). */
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import GoalService from '@deepseek-ai/dsh-goal'
import * as goalRoundDriver from '@deepseek-ai/dsh-goal-round-driver'
import { createUserMessage, LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as toolGoal from '@deepseek-ai/dsh-tool-goal'

type Reply = string | { name: string; arguments: Record<string, unknown> }

class ScriptedModel extends LlmAdapter {
  constructor(private readonly replies: (() => Reply)[]) { super() }

  override async * stream(): AsyncIterable<StreamChunk> {
    const reply = this.replies.shift()?.()
    if (reply === undefined) throw new Error('the model was asked once more than expected')
    if (typeof reply === 'string') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`call-${this.replies.length}`), name: reply.name, arguments: JSON.stringify(reply.arguments) } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

async function start(replies: ((goal: () => { id: string; revision: number }) => Reply)[]) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  await ctx.plugin(goalRoundDriver)
  await ctx.plugin(toolGoal, { maxWaitMinutes: 30 })
  await ctx.plugin(AgentLoop, { agents: [] })
  // Only the timers of the waits: those that last at least a minute.
  const waits: { ms: number; end: () => void }[] = []
  const real = globalThis.setTimeout
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== undefined && ms >= 60_000 && ms % 60_000 === 0) {
      waits.push({ ms, end: run })
      return real(() => {}, 0)
    }
    return real(run, ms, ...rest)
  }) as typeof setTimeout)
  onTestFinished(() => { spy.mockRestore() })
  const goal = () => ctx.goals.get(agent)!
  ctx.llm.registerAdapter(['mock'], new ScriptedModel(replies.map(reply => () => reply(goal))))
  const agent = await ctx.agentLoop.create(SessionId('waits'), { provider: 'mock', model: 'mock' })
  ctx.goals.create(agent, { objective: 'merge once CI is green', maxGoalRounds: 2 })
  const outcomes = () => agent.session.snapshotEvents().flatMap(event =>
    event.type === 'tool/result' ? [JSON.stringify(event.data.message.content)] : [])
  return { ctx, agent, goal, waits, outcomes }
}
const wait = (minutes = 10) => (): Reply => ({ name: 'wait_for_goal', arguments: { minutes, waiting_for: 'CI' } })
const complete = (goal: () => { id: string; revision: number }): Reply =>
  ({ name: 'update_goal', arguments: { goal_id: goal().id, revision: goal().revision, action: 'complete' } })

it('checks again after each wait and stays in its first round', async () => {
  const { agent, goal, waits, outcomes } = await start([wait(), wait(), wait(500), complete, () => 'Merged.'])
  for (const [index, ms] of [600_000, 600_000, 1_800_000].entries()) {
    await vi.waitFor(() => { expect(waits).toHaveLength(index + 1) })
    expect(waits[index]!.ms).toBe(ms)
    waits[index]!.end()
  }
  await vi.waitFor(() => { expect(goal().phase).toBe('complete') })
  await agent.whenIdle()
  expect(goal().roundsStarted).toBe(1)
  expect(outcomes().slice(0, 3).every(text => text.includes('time'))).toBe(true)
})

it.each(['steer', 'followup'] as const)('goes on at once when a message comes in (%s)', async (way) => {
  const { agent, goal, waits, outcomes } = await start([
    wait(), () => 'I look at the message.', ...way === 'followup' ? [() => 'Read.'] : [], complete, () => 'Merged.'])
  await vi.waitFor(() => { expect(waits).toHaveLength(1) })
  agent[way](createUserMessage({
    content: [{ type: 'text', text: 'The review is done.' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: SessionId('reviewer') } as never,
  }))
  await vi.waitFor(() => { expect(goal().phase).toBe('complete') })
  await agent.whenIdle()
  expect(outcomes()[0]).toContain('message')
})

it('ends the wait when a person pauses the goal', async () => {
  const { ctx, agent, goal, waits } = await start([wait()])
  await vi.waitFor(() => { expect(waits).toHaveLength(1) })
  ctx.goals.pause(agent, goal())
  await agent.whenIdle()
  expect(goal()).toMatchObject({ phase: 'paused', roundsStarted: 1 })
})

it.each([{ minutes: 0, waiting_for: 'CI' }, { minutes: 1.5, waiting_for: 'CI' }, { minutes: 1, waiting_for: ' ' }])('refuses %o', async (args) => {
  const { goal, waits, outcomes } = await start([() => ({ name: 'wait_for_goal', arguments: args }), complete, () => 'Done.'])
  await vi.waitFor(() => { expect(goal().phase).toBe('complete') })
  expect(waits).toEqual([])
  expect(outcomes()[0]).toContain('positive whole number')
})
