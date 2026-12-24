/** A goal whose model requests write chosen entries to the Session log, for the specs of both launch modes. */
import { expect, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import GoalService, { type GoalRef } from '@deepseek-ai/dsh-goal'
import { createUserMessage, LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { ApprovalRequestId } from '@deepseek-ai/dsh-user-approval'
import * as goalRoundDriver from '../src/index.ts'

/** What happens in the Session log while each request of the model runs. */
type Step = (session: Session, agent: Agent) => void

/** A model that runs one step per request and then answers with text. */
class SteppingModel extends LlmAdapter {
  requests = 0
  agent: Agent | undefined

  constructor(private readonly steps: Step[]) { super() }

  override async * stream(): AsyncIterable<StreamChunk> {
    this.steps[this.requests]?.(this.agent!.session, this.agent!)
    this.requests += 1
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'round' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const answer = () => createUserMessage({ content: [{ type: 'text', text: 'Yes.' }], source: { kind: 'user' } })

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
  answered: (_session: Session, agent: Agent) => agent.steer(answer()),
  answeredNext: (_session: Session, agent: Agent) => { agent.followup(answer()) },
}

/**
 * Drive a goal of at most two rounds.
 * @param steps - log entries written during each model request.
 * @returns the goal once it is blocked, and the services.
 */
export async function drive(steps: Step[]) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  await ctx.plugin(goalRoundDriver)
  await ctx.plugin(AgentLoop, { agents: [] })
  const model = new SteppingModel(steps)
  ctx.llm.registerAdapter(['mock'], model)
  const agent = await ctx.agentLoop.create(SessionId('waiting'), { provider: 'mock', model: 'mock' })
  model.agent = agent
  ctx.goals.create(agent, { objective: 'finish', maxGoalRounds: 2 })
  const settled = async () => {
    await vi.waitFor(() => { expect(ctx.goals.get(agent)?.phase).toBe('blocked') })
    await agent.whenIdle()
    const goal = ctx.goals.get(agent)!
    return { rounds: goal.roundsStarted, code: goal.blockedReason?.code }
  }
  return { ctx, agent, settled }
}

/** Ref of the fixture's current goal. */
export function goalRef({ ctx, agent }: Awaited<ReturnType<typeof drive>>): GoalRef {
  const { id, revision } = ctx.goals.get(agent)!
  return { id, revision }
}
