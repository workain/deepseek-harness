/**
 * On a Host launched for an organization a question ends at once, and an active goal waits for the user instead of
 * starting its next round (harness-control#2908). The marker is set before any import below is evaluated.
 */
import { expect, it, onTestFinished, vi } from 'vitest'

vi.hoisted(() => { process.env.WORKAIN_TENANT_ADMISSION = '1' })

import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import GoalService, { GoalId } from '@deepseek-ai/dsh-goal'
import * as goalRoundDriver from '@deepseek-ai/dsh-goal-round-driver'
import { createUserMessage, HarnessError, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as askUser from '@deepseek-ai/dsh-tool-ask-user'
import * as toolGoal from '@deepseek-ai/dsh-tool-goal'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'

type Reply = string | { name: string; arguments: Record<string, unknown> }

/** A model that gives these replies in order and records what it was sent. */
class ScriptedModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly replies: (() => Reply)[]) { super() }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const reply = this.replies.shift()?.()
    if (reply === undefined) throw new Error('the model was asked once more than expected')
    if (typeof reply === 'string') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const id = ToolCallId(`call-${this.requests.length}`)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: reply.name, arguments: JSON.stringify(reply.arguments) } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

const alice = { kind: 'tenant', tenantId: 'org', subjectId: 'alice', roles: ['tenant-member'] }

it('blocks the goal after an unanswered question, and lets the model resume it once the user has written', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  await ctx.plugin(goalRoundDriver)
  await ctx.plugin(toolGoal)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(askUser)
  await ctx.plugin(AgentLoop, { agents: [] })
  const update = (action: string): Reply => {
    const goal = ctx.goals.get(agent)!
    return { name: 'update_goal', arguments: { goal_id: goal.id, revision: goal.revision, action } }
  }
  const model = new ScriptedModel([
    () => ({ name: 'ask_user_question', arguments: { questions: [{ id: 'send', question: 'Send it?', options: [{ label: 'Yes' }, { label: 'No' }] }] } }),
    () => 'Shall I send it?',
    () => update('resume'), () => 'I go on.',
    () => update('complete'), () => 'Sent.',
  ])
  ctx.llm.registerAdapter(['mock'], model)
  const agent = await ctx.agentLoop.create(SessionId('goal'), { provider: 'mock', model: 'mock' })
  ctx.goals.create(agent, { objective: 'send the report' })
  const rounds = (): number[] => agent.session.snapshotEvents().flatMap(event =>
    event.type === 'user/message' && event.data.source.kind === 'goal' && event.data.source.round > 0 ? [event.data.source.round] : [])

  await vi.waitFor(() => { expect(ctx.goals.get(agent)?.phase).toBe('blocked') })
  await agent.whenIdle()
  expect(ctx.goals.get(agent)).toMatchObject({ activation: 'disarmed', blockedReason: { code: 'unanswered-request' } })
  expect(rounds()).toEqual([1])
  expect(model.requests).toHaveLength(2)
  const [question] = agent.session.snapshotEvents().filter(event => event.type === 'tool/result')
  expect(JSON.stringify(question!.data.message.content)).toContain('its automatic next round is not an answer: do not ask again there')

  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Yes, go on.' }], source: { kind: 'user' } }))
  await vi.waitFor(() => { expect(ctx.goals.get(agent)?.phase).toBe('complete') })
  await agent.whenIdle()
  expect(rounds()).toEqual([1, 2])
  expect(model.requests).toHaveLength(6)
})

/** The real loop on an organization's Host with a goal from an older build, which names nobody who set it. */
async function olderGoal(replies: (() => Reply)[]) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  await ctx.plugin(goalRoundDriver)
  await ctx.plugin(toolGoal)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], new ScriptedModel(replies))
  const agent = await ctx.agentLoop.create(SessionId('older'), { provider: 'mock', model: 'mock' })
  const goal = { id: GoalId('goal-older'), revision: 1, objective: 'watch the build', phase: 'active' as const, maxGoalRounds: 30 }
  agent.session.append('goal/change', { kind: 'goal/change', version: 1, operation: 'create', goal, roundsStarted: 0, createdAt: 1, updatedAt: 1 })
  const say = (source: object) => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Please watch the build and then publish it.' }], source: source as never }))
  }
  const rounds = () => agent.session.snapshotEvents().flatMap(event =>
    event.type === 'user/message' && event.data.source.kind === 'goal' ? [event.data.source] : [])
  return { ctx, agent, goal, say, rounds }
}
const create = (): Reply => ({ name: 'create_goal', arguments: { objective: 'watch the build and publish it', max_goal_rounds: 1 } })

it('replaces a goal from an older build when a person asks in ordinary words', async () => {
  const { ctx, agent, say, rounds } = await olderGoal([create, () => 'I set it anew.', () => 'Working.'])
  say({ kind: 'user', rpcId: 'rpc-1', principal: alice })
  await vi.waitFor(() => { expect(ctx.goals.get(agent)?.blockedReason?.code).toBe('round-limit') })
  expect(ctx.goals.get(agent)).toMatchObject({ objective: 'watch the build and publish it', roundsStarted: 1 })
  // The round stands on the turn of the person's request and on nothing of the old goal.
  expect(rounds()).toEqual([expect.objectContaining({ round: 1, setBy: [{ sessionId: 'older', turn: 1 }] })])
  expect(rounds()[0]).not.toHaveProperty('settersUnknown')
})

it('stops the goal of a person after the round in which a tool refused for missing rights', async () => {
  const { ctx, agent, say, rounds } = await olderGoal([
    () => ({ name: 'create_goal', arguments: { objective: 'publish the build', max_goal_rounds: 5 } }), () => 'Set.',
    () => ({ name: 'publish', arguments: {} }), () => 'It was refused.',
  ])
  ctx.tools.register(defineTool({
    name: 'publish', description: 'Publish.', parameters: {},
    output: { schema: { type: 'string' }, render: () => [] },
    execute: () => Promise.reject(new HarnessError('no rights', 'GOAL_RIGHTS_MISSING')),
  }))
  say({ kind: 'user', rpcId: 'rpc-1', principal: alice })
  await vi.waitFor(() => { expect(ctx.goals.get(agent)?.blockedReason?.code).toBe('rights-missing') })
  expect(rounds()).toHaveLength(1)
})

it.each([
  ['another agent', { kind: 'agent-message', senderSessionId: 'other' }],
  ['another agent in a person\'s name', { kind: 'user', principal: alice, via: 'agent' }],
  ['an automatic notice in a person\'s name', { kind: 'user', principal: alice, rpcId: 'workflow-notice-1' }],
  ['somebody without a principal', { kind: 'user' }],
  ['a sender who is no member', { kind: 'user', principal: { kind: 'other', id: '1' } }],
  ['a timer', { kind: 'schedule' }],
])('keeps the goal when %s asks to replace it', async (_who, source) => {
  const { ctx, agent, goal, say } = await olderGoal([create, () => 'Not allowed.'])
  say(source)
  await vi.waitFor(() => { expect(agent.session.snapshotEvents().filter(event => event.type === 'tool/result')).toHaveLength(1) })
  await agent.whenIdle()
  expect(ctx.goals.get(agent)).toMatchObject({ ...goal, activation: 'disarmed' })
  for (const event of agent.session.snapshotEvents()) {
    if (event.type === 'tool/result') expect(event.data.error).toMatchObject({ code: 'GOAL_TOOL_AUTHORITY_REQUIRED' })
  }
})
