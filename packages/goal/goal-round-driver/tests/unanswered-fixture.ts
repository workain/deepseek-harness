/** A goal whose model requests write chosen entries to the Session log, for the specs of both launch modes. */
import { expect, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import GoalService, { type GoalRef } from '@deepseek-ai/dsh-goal'
import { createToolResultMessage, createUserMessage, LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import ApprovalService, { ApprovalRequestId, MEMBER_ANSWERED_TOOL, type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import * as goalRoundDriver from '../src/index.ts'

/** What happens in the Session log while each request of the model runs. */
type Step = (session: Session, agent: Agent) => unknown

/** A model that runs one step per request and then answers with text. */
class SteppingModel extends LlmAdapter {
  requests = 0
  agent: Agent | undefined

  constructor(private readonly steps: Step[]) { super() }

  override async * stream(): AsyncIterable<StreamChunk> {
    const step = this.steps[this.requests]
    this.requests += 1
    await step?.(this.agent!.session, this.agent!)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'round' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const answer = () => createUserMessage({ content: [{ type: 'text', text: 'Yes.' }], source: { kind: 'user' } })

const automatic = () => createUserMessage({ content: [{ type: 'text', text: 'Time for the report.' }], source: { kind: 'schedule' } as never })

/** The log entries of requests that ended, by kind. */
export const ENDED = {
  /** `run_code` logs the outcome of each call made from code. */
  question: (session: Session, code = 'NO_PROVIDER') => session.append('tool/ptc-dispatch', {
    rootCallId: ToolCallId('root'), parentCallId: ToolCallId('root'), subCallId: ToolCallId('sub'), name: 'ask_user_question', arguments: {},
    isError: true, error: { name: 'UserQuestionError', code }, content: [],
  }),
  approval: (session: Session, outcome: 'unavailable' | 'rejected' | 'allowed-once' = 'unavailable') =>
    session.append('approval/decided', { id: ApprovalRequestId('approval'), outcome }),
  /** A refusal nobody could have lifted, so no answer is missing. */
  refusal: (session: Session) => session.append('tool/ptc-dispatch', {
    rootCallId: ToolCallId('root'), parentCallId: ToolCallId('root'), subCallId: ToolCallId('sub'), name: 'bash', arguments: {},
    isError: true, error: { name: 'SandboxEscalationError', code: 'SANDBOX_ESCALATION_UNAVAILABLE' }, content: [],
  }),
  /** A tool that refuses with a code of its own, and by default because the goal has no rights. */
  rights: (session: Session, code = 'GOAL_RIGHTS_MISSING') => session.append('tool/ptc-dispatch', {
    rootCallId: ToolCallId('root'), parentCallId: ToolCallId('root'), subCallId: ToolCallId('sub'), name: 'publish', arguments: {},
    isError: true, error: { name: 'HarnessError', code }, content: [{ type: 'text', text: 'Error: GOAL_RIGHTS_MISSING' }],
  }),
  /** The same refusal of a tool the model called itself. */
  rightsResult: (session: Session) => session.append('tool/result', {
    turn: 1, step: 1, error: { name: 'HarnessError', code: 'GOAL_RIGHTS_MISSING' },
    message: createToolResultMessage({ callId: ToolCallId('publish'), content: [{ type: 'text', text: 'Error: no rights' }], isError: true }),
  }, { surfaceOp: 'append' }),
  /** A shortened copy in the place of an older result, as the pruner writes it. */
  shortened: (session: Session, { seq, data }: SessionEvent<'tool/result'>) => session.append('tool/result', {
    ...data, message: { ...data.message, content: [{ type: 'text', text: 'Error' }] },
  }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }),
  answered: (_session: Session, agent: Agent) => agent.steer(answer()),
  answeredNext: (_session: Session, agent: Agent) => { agent.followup(answer()) },
  /** A message no person wrote, in this turn or as the next one. */
  automatic: (_session: Session, agent: Agent) => agent.steer(automatic()),
  automaticNext: (_session: Session, agent: Agent) => { agent.followup(automatic()) },
}

/** A Host with the goal services, for one goal or several. */
export async function host() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  await ctx.plugin(goalRoundDriver)
  await ctx.plugin(AgentLoop, { agents: [] })
  return ctx
}

/**
 * Mount the approval service with a card that everybody sees and nobody answers.
 * @param ctx - the Host.
 * @param signal - the caller's signal for one request.
 * @returns a step that asks as the Forge plugin does and waits, and the outcomes so far.
 */
export async function openCard(ctx: Context, signal: () => AbortSignal) {
  await ctx.plugin(ApprovalService)
  ctx.on('approval/request', () => new Promise<never>(() => {}))
  const outcomes: ApprovalOutcome[] = []
  const step: Step = async (_session, agent) => {
    outcomes.push(await ctx.approval.request({ agent, toolName: MEMBER_ANSWERED_TOOL, membersMayAnswer: true, signal: signal() }))
  }
  return { step, outcomes }
}

/**
 * Drive a goal of at most two rounds in a Session of its own.
 * @param steps - log entries written during each model request.
 * @param ctx - the Host; a new one by default.
 * @param name - id of the Session.
 * @returns the goal once it is blocked, and the services.
 */
export async function drive(steps: Step[], ctx?: Context, name = 'waiting') {
  ctx ??= await host()
  const services = ctx
  const model = new SteppingModel(steps)
  services.llm.registerAdapter([name], model)
  const agent = await services.agentLoop.create(SessionId(name), { provider: name, model: 'mock' })
  model.agent = agent
  services.goals.create(agent, { objective: 'finish', maxGoalRounds: 2 })
  const settled = async () => {
    await vi.waitFor(() => { expect(services.goals.get(agent)?.phase).toBe('blocked') })
    await agent.whenIdle()
    const goal = services.goals.get(agent)!
    return { rounds: goal.roundsStarted, code: goal.blockedReason?.code }
  }
  return { ctx: services, agent, settled }
}

/** Ref of the fixture's current goal. */
export function goalRef({ ctx, agent }: Awaited<ReturnType<typeof drive>>): GoalRef {
  const { id, revision } = ctx.goals.get(agent)!
  return { id, revision }
}
