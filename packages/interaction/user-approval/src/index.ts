/**
 * Service Definition for the approval capability seam, covering requests, cancellation, audit, and per-session policy. Missing
 * answerers fail closed; grants apply only to the requested action.
 * @module @deepseek-ai/dsh-user-approval
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'user-approval': { kind: 'user-approval' } & ContextFormed
  }
}

import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'

declare module '@deepseek-ai/cordis' {
  interface Context {
    approval: ApprovalService
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * The session's approval policy was switched — log-only, durable,
     * replayable, never in the model transcript (the model learns the policy
     * from the runtime-context snapshot and live switch notices). The LAST
     * such event is the session's override.
     * `source: 'delegation'` marks an override seeded into a child; an absent
     * source is a runtime switch.
     */
    'approval/policy': {
      policy: ApprovalPolicy
      /** Marks an override seeded into a child at delegation. */
      source?: 'delegation'
    }
  }
}

import { ApprovalRequestId } from './types.ts'
import type { ApprovalOutcome, ApprovalRequestEvent } from './types.ts'

export { ApprovalRequestId } from './types.ts'
export type { ApprovalOutcome } from './types.ts'

/** Every {@link ApprovalOutcome}, for runtime normalization of answerer returns. */
const OUTCOMES: readonly ApprovalOutcome[] = ['allowed-once', 'rejected', 'cancelled', 'unavailable']

/**
 * A session's approval policy — what happens to an {@link ApprovalService}
 * ask BEFORE any interactive answerer sees it:
 *
 * - `'ask'` (the default) — delegate to the composed answerers; with none
 *   composed the chain falls through to the fail-closed `'unavailable'`.
 * - `'never'` — never prompt anyone: every ask resolves `'rejected'`
 *   deterministically. The strict headless stance (CI, unattended runs) and
 *   the policy whose outcome is knowable without asking.
 */
export type ApprovalPolicy = 'ask' | 'never'

/** Every {@link ApprovalPolicy}, for option advertisement and runtime validation of untrusted policy strings. */
export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['ask', 'never']

/** Model-facing statement for the deterministic `'never'` policy. */
const NEVER_SENTENCE = 'Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set `sandbox_permissions`).'
/** Model-facing statement for an interactive policy that may still fail closed. */
const ASK_SENTENCE = 'Approval prompts are enabled in this session: operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.'
/** Model-facing policy names in switch notices; a bare `never` reads as "approval is never granted". */
const POLICY_NOTICE_NAMES: Readonly<Record<ApprovalPolicy, string>> = {
  ask: 'ask the user for approval',
  never: 'never ask the user for approval',
}

interface ApprovalState {
  policy: ApprovalPolicy | null
  // Mirrors AgentRegistry's turn enclosure without requiring an agent registry.
  turnOpen: boolean
}

const approvalStateDefinition = {
  key: 'approvalState',
  stateVersion: 1,
  stateSchema: zod.object({
    policy: zod.enum(['ask', 'never']).nullable(),
    turnOpen: zod.boolean(),
  }),
  init: (): ApprovalState => ({ policy: null, turnOpen: false }),
  apply(state: ApprovalState, event: SessionEvent): ApprovalState {
    switch (event.type) {
      case 'approval/policy':
        return state.policy === event.data.policy ? state : { ...state, policy: event.data.policy }
      case 'turn/start':
        return state.turnOpen ? state : { ...state, turnOpen: true }
      case 'turn/end':
        return state.turnOpen ? { ...state, turnOpen: false } : state
      default:
        return state
    }
  },
} satisfies ProjectionDefinition<'approvalState', ApprovalState>

/**
 * Append the sole durable representation of a session policy override. Invalid
 * values throw before the log changes; projected state follows the committed record.
 * @param session - the session the override belongs to.
 * @param policy - the policy in effect until the next switch.
 */
export function setApprovalPolicy(session: Session, policy: ApprovalPolicy): void {
  if (!APPROVAL_POLICIES.includes(policy)) {
    throw new TypeError('approval policy must be one of "ask" or "never"')
  }
  session.append('approval/policy', { policy })
}

/**
 * Readonly same-process permission question. `callId` links to an already
 * presented tool call, so arguments are not duplicated here.
 */
export interface ApprovalRequest extends ApprovalRequestEvent {
  /**
   * The agent on whose behalf the question is asked. Routes the question (a
   * UI answerer only answers for agents it owns) and receives the audit
   * events on its session log.
   */
  readonly agent: Agent
  /** The tool the question is about (presentation and audit). */
  readonly toolName: string
  /**
   * The exact tool call being decided, when the asker has one — lets a UI
   * attach the prompt to the tool call it already streamed.
   */
  readonly callId?: ToolCallId
  /** The asker's human-readable explanation of WHY it is asking. */
  readonly reason?: string
  /**
   * Aborting withdraws the question: the request settles `'cancelled'`
   * immediately and a late answer from a still-pending answerer is discarded.
   * With a reason named `TimeoutError`, as `AbortSignal.timeout()` gives, the
   * caller's time ran out without an answer, and it settles `'unavailable'`.
   */
  readonly signal?: AbortSignal
  /**
   * The asking plugin lets everybody who may use this Session answer. Only effective for {@link MEMBER_ANSWERED_TOOL};
   * an approval that a permission hook asks for never sets it. Such a request waits {@link MEMBER_ANSWER_LIMIT_MS} at
   * most, also without a `signal`, and then settles `'unavailable'`.
   */
  readonly membersMayAnswer?: true
}

/**
 * The one tool whose requests members of an organization may answer (harness-control#2917): a write to the
 * organization's code host. An approval of any other tool, such as a wider sandbox for `bash`, can reach the Host
 * itself and stays with the owner.
 */
export const MEMBER_ANSWERED_TOOL = 'forge_request'

/** Access-control action, on the asking Session, of answering a {@link MEMBER_ANSWERED_TOOL} request. */
export const MEMBER_ANSWER_ACTION = 'answer:approval/forge_request'

/** How long a {@link MEMBER_ANSWERED_TOOL} request waits for a member, whatever limit its caller sets: 30 minutes. */
export const MEMBER_ANSWER_LIMIT_MS = 30 * 60_000

/** Whether a caller withdrew its question because its time ran out, not because somebody stopped the work. */
function ranOutOfTime(signal: AbortSignal): boolean {
  return signal.reason instanceof Error && signal.reason.name === 'TimeoutError'
}

/** Plugin config. All optional — `static Config` supplies the defaults. */
export interface Config {
  /**
   * The deployment's default {@link ApprovalPolicy} for sessions without an
   * `approval/policy` override — `'ask'` delegates to the composed answerers
   * (fail-closed with none); `'never'` auto-rejects every ask without
   * prompting (the deterministic CI/unattended stance).
   */
  readonly policy?: ApprovalPolicy
}

/**
 * Approval service that applies session policy before answerers and logs every
 * ask/outcome pair to the requesting session. It exposes deterministic policy
 * changes to the model through the runtime-context snapshot and switch notices.
 */
export class ApprovalService extends Service {
  static inject = ['sessionProjections']

  static Config: z<Config> = z.object({
    policy: z.union(['ask', 'never'] as const).default('ask'),
  })

  private approvalProjectionHandle!: ProjectionHandle<ApprovalState>
  private readonly pending = new Set<{
    session: Session
    close: (outcome: Exclude<ApprovalOutcome, 'allowed-once'>) => void
    done: Promise<ApprovalOutcome>
  }>()

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'approval')
    ctx.effect(() => async () => {
      const pending = [...this.pending]
      for (const request of pending) request.close('cancelled')
      await Promise.allSettled(pending.map(request => request.done))
    }, 'approval: pending requests')
  }

  protected async [Service.init](): Promise<void> {
    this.approvalProjectionHandle = await this.ctx.sessionProjections.register(approvalStateDefinition)
    // Registration can finish after an unload has started. Do not add effects then.
    if (this.ctx.fiber.uid === null) return

    const effective = (agent: Agent): ApprovalPolicy => this.effectivePolicy(agent.session)

    // The complete current value travels after retained history, so switching
    // policy does not rewrite the stable system-prompt cache prefix.
    await this.ctx.inject(['systemPrompt'], (scope: Context) => {
      scope.systemPrompt.context({
        name: 'approval:policy',
        order: scope.systemPrompt.getContextOrder('APPROVAL_POLICY'),
        text: (context) => {
          const agent = context.agent
          // A bare assemble() (tests, diagnostics) has no session to state.
          if (agent === undefined) return ''
          const policy = effective(agent)
          return policy === 'never' ? NEVER_SENTENCE : ASK_SENTENCE
        },
      })
    })
  }

  /**
   * Switch one live agent's policy and queue the transition for its next model
   * step. Switching to `never` rejects pending questions for that session and
   * withdraws their answerer requests. Session initialization uses {@link setApprovalPolicy} directly
   * because there is no previously visible policy to change.
   * @param agent - the live agent whose policy is changing.
   * @param policy - the new effective policy.
   */
  setPolicy(agent: Agent, policy: ApprovalPolicy): void {
    const previous = this.effectivePolicy(agent.session)
    if (previous === policy) return
    setApprovalPolicy(agent.session, policy)
    if (policy === 'never') {
      for (const request of this.pending) {
        if (request.session === agent.session) request.close('rejected')
      }
    }
    agent.inject(createUserMessage({
      content: [{
        type: 'text',
        text: `The user changed the approval policy from "${POLICY_NOTICE_NAMES[previous]}" to "${POLICY_NOTICE_NAMES[policy]}".`,
      }],
      source: { kind: 'user-approval' },
    }))
  }

  /**
   * Ask the composed answerers to decide one readonly same-process request.
   * The service borrows the agent and session, and gives answerers a request
   * copy with a signal combining caller cancellation and service withdrawal.
   * The request requires an open turn because the audit pair must be enclosed
   * by the durable log's commit/replay boundary; an idle ask rejects before
   * appending anything. The answerer phase always produces an outcome: an
   * aborted signal or service unload yields `'cancelled'`, a time limit that ran
   * out yields `'unavailable'`, switching the session to `never` yields
   * `'rejected'`, a missing or throwing answerer yields `'unavailable'` (fail
   * closed), and a rogue non-vocabulary return value is
   * normalized to `'unavailable'`. A failure that prevents either audit append
   * from committing still rejects because returning an unlogged decision would
   * violate the pair. Session contains post-commit observer failures, so an
   * authoritative append cannot reject the request or suppress its matching
   * audit event.
   * @param req - the pending decision (agent, tool identity, reason, signal).
   * @returns the closed outcome; `'allowed-once'` is the only grant.
   * @throws when no turn is open or either audit event fails before the session
   *   append commit point.
   */
  async request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    const session = req.agent.session
    if (!this.approvalStateOf(session).turnOpen) {
      throw new Error(
        'approval.request() outside an open turn: the approval/asked + approval/decided audit pair '
        + 'must be turn-enclosed (a bare event between turns is crash-tail garbage on reload). '
        + 'Ask from inside the turn that needs the decision.',
      )
    }
    const id = ApprovalRequestId(randomUUID())
    session.append('approval/asked', {
      id,
      toolName: req.toolName,
      ...req.callId !== undefined ? { callId: req.callId } : {},
      ...req.reason !== undefined ? { reason: req.reason } : {},
    })
    return await this.decide(req, session, id)
  }

  /**
   * The session's effective policy: its projected override, else the
   * configured default (the schema already defaulted an omitted policy to
   * `'ask'`; the `??` only narrows the optional-input TYPE).
   * @param session - the exact accepted session whose policy applies.
   * @returns the policy every ask for this session resolves under right now.
   */
  private effectivePolicy(session: Session): ApprovalPolicy {
    return this.overrideOf(session) ?? this.config.policy ?? 'ask'
  }

  /**
   * Read the session override without applying the configured default.
   * @param session - session whose log supplies the override.
   * @returns the last logged policy, or `undefined` without one.
   */
  overrideOf(session: Session): ApprovalPolicy | undefined {
    return this.approvalStateOf(session).policy ?? undefined
  }

  private approvalStateOf(session: Session): ApprovalState {
    return this.approvalProjectionHandle.stateOf(session)
  }

  /**
   * Dispatch the waterfall with owned cancellation and exactly one audit outcome.
   * @param req - the borrowed public request.
   * @param session - the request agent's session used for policy lookup.
   * @param id - the committed question's audit identity.
   * @returns the normalized closed outcome.
   */
  private async decide(req: ApprovalRequest, session: Session, id: ApprovalRequestId): Promise<ApprovalOutcome> {
    const record = (outcome: ApprovalOutcome, decidedBy?: Principal): ApprovalOutcome => {
      session.append('approval/decided', { id, outcome, ...decidedBy === undefined ? {} : { decidedBy } })
      return outcome
    }
    const signal = req.signal
    if (signal?.aborted) return record(ranOutOfTime(signal) ? 'unavailable' : 'cancelled')
    // The 'never' policy is decided HERE, before any dispatch: a listener
    // registered with `prepend: true` after this service mounts would sit
    // ahead of any gate LISTENER, so a listener-shaped gate cannot keep the
    // documented promise that 'never' rejects deterministically regardless
    // of registration order — only the service's own request path can.
    if (this.effectivePolicy(session) === 'never') return record('rejected')
    const withdrawal = new AbortController()
    const answererSignal = signal === undefined
      ? withdrawal.signal
      : AbortSignal.any([signal, withdrawal.signal])
    const completion = Promise.withResolvers<ApprovalOutcome>()
    const finish = (outcome: ApprovalOutcome, decidedBy?: Principal) => {
      if (!this.pending.delete(pending)) return
      clearTimeout(limit)
      signal?.removeEventListener('abort', onAbort)
      try {
        completion.resolve(record(outcome, decidedBy))
      } catch (error) {
        completion.reject(error)
      }
    }
    const pending = {
      session,
      close: (outcome: Exclude<ApprovalOutcome, 'allowed-once'>) => {
        // Commit the closed outcome before abort callbacks can return a grant. Nobody's answer ended this request,
        // so it names nobody, also when somebody answered at the same moment.
        finish(outcome)
        withdrawal.abort()
      },
      done: completion.promise,
    }
    const onAbort = () => { pending.close(signal !== undefined && ranOutOfTime(signal) ? 'unavailable' : 'cancelled') }
    const forMembers = req.membersMayAnswer === true && req.toolName === MEMBER_ANSWERED_TOOL
    const limit = forMembers ? setTimeout(() => { pending.close('unavailable') }, MEMBER_ANSWER_LIMIT_MS) : undefined
    this.pending.add(pending)
    signal?.addEventListener('abort', onAbort, { once: true })

    // Contain synchronous throws and late rejections, even for answerers that
    // ignore cancellation. A withdrawn request must not enter the waterfall.
    let answeredBy: Principal | undefined
    void Promise.resolve().then(() => {
      if (!this.pending.has(pending)) return 'cancelled' as const
      const { membersMayAnswer: _members, answerAction: _action, answeredBy: _answeredBy, ...question } = req
      return this.ctx.waterfall(
        scopeTarget(req.agent, req.agent), 'approval/request', {
          ...question,
          signal: answererSignal,
          ...forMembers
            ? { answerAction: MEMBER_ANSWER_ACTION, answeredBy: (principal: Principal) => { answeredBy = principal } }
            : {},
        },
        () => Promise.resolve<ApprovalOutcome>('unavailable'),
      )
    }).then(
      (outcome) => { finish(OUTCOMES.includes(outcome) ? outcome : 'unavailable', answeredBy) },
      () => { finish('unavailable') },
    )
    return await completion.promise
  }
}

export default ApprovalService
