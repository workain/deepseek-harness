/** Execution-time authority checks for the model-facing goal tools. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GoalView } from '@deepseek-ai/dsh-goal'
import { launchRequiresTenantAdmission } from '@deepseek-ai/dsh-launch-environment'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

/** The calling agent plus the immutable event cut and open-turn start seq used for authority checks. */
export interface GoalToolExecution {
  readonly agent: Agent
  readonly events: readonly SessionEvent[]
  readonly openTurnStartSeq: SessionSeq
}

/** Hard authority granted to one state-changing call. */
export type GoalToolAuthority =
  | { readonly kind: 'direct-human' }
  | { readonly kind: 'goal-round'; readonly goal: GoalView }

/** Throw one structured tool-policy failure. */
function reject(message: string, code = 'GOAL_TOOL_AUTHORITY_REQUIRED'): never {
  throw new HarnessError(message, code)
}

/** Resolve the immutable event cut and open-turn boundary without copying the turn suffix. */
function openTurnEvents(
  ctx: Context,
  agent: Agent,
): Pick<GoalToolExecution, 'events' | 'openTurnStartSeq'> {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  const events = agent.session.snapshotEvents()
  const boundary = ctx.agents.turnBoundaryOf(agent.session)
  if (boundary.openTurnStartSeq === null) {
    reject('goal tools require an open model turn', 'GOAL_TOOL_DRIVER_REQUIRED')
  }
  return { events, openTurnStartSeq: boundary.openTurnStartSeq }
}

/**
 * Resolve and authenticate the calling agent and its driver boundary.
 * @param ctx - Context carrying the live agent registry.
 * @param exec - Tool execution metadata supplied by the registry.
 * @returns The authenticated agent, immutable event cut, and open-turn boundary.
 */
export function goalToolExecution(ctx: Context, exec: ToolRunContext): GoalToolExecution {
  const agent = exec.agent
  if (agent === undefined) {
    return reject('goal tools require a calling agent', 'GOAL_TOOL_AGENT_REQUIRED')
  }
  if (ctx.agents.get(agent.id) !== agent || agent.status !== 'running'
    || ctx.agents.currentInitiator() !== agent) {
    return reject(
      'goal tools require the exact live calling agent inside its active driver',
      'GOAL_TOOL_DRIVER_REQUIRED',
    )
  }
  return { agent, ...openTurnEvents(ctx, agent) }
}

/** Whether the captured open turn contains an event accepted by `predicate`. */
function someOpenTurnEvent(
  execution: GoalToolExecution,
  predicate: (event: SessionEvent) => boolean,
): boolean {
  for (let seq = execution.openTurnStartSeq + 1; seq < execution.events.length; seq += 1) {
    const event = execution.events[seq]
    if (event !== undefined && predicate(event)) return true
  }
  return false
}

/**
 * Whether host-attested human input appears in the current root-agent turn.
 * An omitted `Agent.followup()` / `steer()` source resolves to `user`, so non-human
 * producers must supply their own source rather than inheriting this authority.
 */
function hasDirectHumanInput(ctx: Context, execution: GoalToolExecution): boolean {
  if (ctx.agents.get(execution.agent.id) !== execution.agent || execution.agent.session.header.origin === 'subagent') return false
  return someOpenTurnEvent(execution, event =>
    event.type === 'user/message' && event.data.source.kind === 'user')
}

/**
 * Whether a person wrote this message themselves. A sender that passes on somebody else's text in a person's name sets
 * `via`, to any value. On a Host launched for an organization the principal says who wrote; without one nobody knows.
 */
function isWrittenByPerson(source: MessageSource): boolean {
  if (source.kind !== 'user' || Object.hasOwn(source, 'via')) return false
  const { principal, rpcId } = source as { principal?: { kind?: unknown }; rpcId?: unknown }
  // An automatic notice carries the principal of the person it is for; only its request id tells it apart.
  if (typeof rpcId === 'string' && rpcId.startsWith('workflow-notice-')) return false
  return !launchRequiresTenantAdmission() || principal?.kind === 'tenant'
}

/** Messages that bring somebody else's request or rights into a turn. Every other kind is context. */
const OTHER_AUTHORS: ReadonlySet<string> = new Set([
  'goal', 'schedule', 'extended-schedule', 'webhook', 'agent-message', 'subagent-settled', 'retry',
])

/**
 * Require that only people wrote in this turn, for the replacement of a stopped goal. The new goal gets the rights of
 * everybody behind the turn that set it, so a round of the old goal or a message of another agent must not be among them.
 * @param ctx - Context carrying the live agent graph.
 * @param execution - Authenticated current tool execution.
 */
export function requirePersonsRequest(ctx: Context, execution: GoalToolExecution): void {
  requireDirectHuman(ctx, execution)
  let written = false
  const other = someOpenTurnEvent(execution, (event) => {
    if (event.type !== 'user/message') return false
    const { source } = event.data
    if (isWrittenByPerson(source)) {
      written = true
      return false
    }
    return source.kind === 'user' || OTHER_AUTHORS.has(source.kind)
  })
  if (written && !other) return
  reject('only a person can replace a goal, with a message of their own in a turn that nothing else started. '
    + 'Do not retry in this turn; say what the goal should be and ask the person to confirm it in the chat')
}

/** Whether this turn is the current goal's exact admitted round. */
function isMatchingGoalRound(execution: GoalToolExecution, goal: GoalView): boolean {
  return someOpenTurnEvent(execution, event => event.type === 'user/message'
    && event.data.source.kind === 'goal'
    && event.data.source.goalId === goal.id
    && event.data.source.revision === goal.revision
    && event.data.source.round === goal.roundsStarted)
}

/**
 * Require authority originating in a human message accepted by a runtime root.
 * @param ctx - Context carrying the live agent graph.
 * @param execution - Authenticated current tool execution.
 */
export function requireDirectHuman(ctx: Context, execution: GoalToolExecution): void {
  if (hasDirectHumanInput(ctx, execution)) return
  reject('this goal operation requires a direct human turn on a top-level agent')
}

/**
 * Resolve completion authority from either direct human input or the exact goal round.
 * @param ctx - Context carrying live agents and goal state.
 * @param execution - Authenticated current tool execution.
 * @returns The direct-human or exact-goal-round authority grant.
 */
export function completionAuthority(ctx: Context, execution: GoalToolExecution): GoalToolAuthority {
  if (hasDirectHumanInput(ctx, execution)) return { kind: 'direct-human' }
  const goal = ctx.goals.get(execution.agent)
  if (goal !== undefined && isMatchingGoalRound(execution, goal)) {
    return { kind: 'goal-round', goal }
  }
  return reject('complete and blocked require a direct human turn or the current goal round')
}
