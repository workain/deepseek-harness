/**
 * Provider-routed model-request retry policy on the agent loop's request
 * recovery extension point. Each scheduled retry is durable before its cancellable wait.
 *
 * @module @deepseek-ai/dsh-llm-retry
 */

import { randomUUID } from 'node:crypto'
import type { Context, Events } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { LlmFailure, ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-projection'
import { RetryId } from './brand.ts'
import type { LlmRetryEventData } from './types.ts'

export type { LlmRetryEventData, LlmRetryStartedEventData } from './types.ts'
export { RetryId } from './brand.ts'

export const name = 'llm-retry'
export const inject = ['agents', 'sessionProjections']

/**
 * Default wall-clock budget of one step's normal-mode recovery, in milliseconds: 10 minutes.
 *
 * Counted from the step's start, so it covers the time every failed attempt took as well as the
 * waits between them. A gateway that queues a request for up to 5 minutes before refusing it
 * (`workain_queue_timeout`, with a 1 s retry hint) otherwise costs five such attempts, about
 * 25 minutes, before the turn fails. Ten minutes still admits one full queue wait and its retry, and
 * leaves the usual fast recoveries (seconds of backoff between short attempts) untouched.
 */
export const DEFAULT_MAX_ELAPSED_MS = 600_000

/** Executor config. Providers own `retryPolicy`; this executor owns only the elapsed-time budget. */
export interface Config {
  /**
   * Wall-clock budget of one step's normal-mode recovery, counted from the step's start, in
   * milliseconds. A retry whose wait would end past it is not scheduled; the failure goes to the
   * next recovery handler, as when `maxRetries` is spent. `always` policies are unbounded by design
   * and ignore it. Defaults to {@link DEFAULT_MAX_ELAPSED_MS}.
   */
  readonly maxElapsedMs?: number
}

type ResolvedConfig = Config & { readonly maxElapsedMs: number }

/** Runtime schema for {@link Config}. */
export const Config: z<Config, ResolvedConfig> = z.object({
  maxElapsedMs: z.natural().min(1).default(DEFAULT_MAX_ELAPSED_MS),
})

function validateConfig(config: Config): void {
  for (const key of Object.keys(config)) {
    if (key === 'maxElapsedMs') {
      const value = config.maxElapsedMs
      if (value !== undefined && !(Number.isSafeInteger(value) && value > 0)) {
        throw new Error('llm-retry: maxElapsedMs must be a positive integer number of milliseconds')
      }
      continue
    }
    if (key === 'retryPolicy') {
      throw new Error('llm-retry: retryPolicy belongs under each provider configuration')
    }
    throw new Error(`llm-retry: unknown key "${key}"`)
  }
}

/** Non-serializable hooks used to make timing policy deterministic in tests. */
export interface RetryInternals {
  /** Random sample in the inclusive zero-to-one range used for jitter. */
  random?: () => number
  /** Wall clock in epoch milliseconds, on the same scale as session event `time`. */
  now?: () => number
}

type DownstreamOutcome =
  | { readonly type: 'decision'; readonly decision: RequestErrorAction }
  | { readonly type: 'error'; readonly error: unknown }

async function settleDownstream(
  next: () => Promise<RequestErrorAction>,
): Promise<DownstreamOutcome> {
  try {
    return { type: 'decision', decision: await next() }
  } catch (error: unknown) {
    return { type: 'error', error }
  }
}

function localDelay(config: ResolvedRetryPolicy, retry: number, random: () => number): number {
  const exponent = Math.min(retry - 1, 1024)
  const exponential = Math.min(config.initialDelayMs * 2 ** exponent, config.maxDelayMs)
  const jitter = 1 - config.jitterRatio + 2 * config.jitterRatio * random()
  return Math.min(exponential * jitter, config.maxDelayMs)
}

function retryPolicyKey(policy: ResolvedRetryPolicy): string {
  return policy.mode === 'always'
    ? JSON.stringify([policy.mode, policy.initialDelayMs, policy.maxDelayMs, policy.jitterRatio])
    : JSON.stringify([
      policy.mode,
      policy.maxRetries,
      [...policy.retryableCodes].sort(),
      policy.initialDelayMs,
      policy.maxDelayMs,
      policy.jitterRatio,
    ])
}

function retryStateKey(provider: string, policyKey: string): string {
  return JSON.stringify([provider, policyKey])
}

function cancellableDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort(): void {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface RetryStateEntry {
  retry: number
  retryId: RetryId
}

type LlmRetryState = Record<string, RetryStateEntry>

// The cast bridges the branded retry id, which Zod cannot express directly.
const llmRetryStateSchema: zod.ZodType<LlmRetryState> = zod.record(zod.string(), zod.object({
  retry: zod.number().int().nonnegative(),
  retryId: zod.string(),
})) as unknown as zod.ZodType<LlmRetryState>

interface LlmRetryProjectionState {
  /** `time` of the current step's `step/start`; null outside a step. The elapsed budget counts from it. */
  stepStartedAt: number | null
  retries: LlmRetryState
}

const llmRetryProjectionStateSchema: zod.ZodType<LlmRetryProjectionState> = zod.object({
  stepStartedAt: zod.number().nullable(),
  retries: llmRetryStateSchema,
})

const EMPTY_RETRY_STATE: LlmRetryProjectionState = { stepStartedAt: null, retries: {} }

/**
 * Install provider-routed normal or unbounded request recovery.
 * Recovery admitted during activation awaits projection registration. A
 * registration failure propagates; cancellation or disposal suppresses retries.
 * @param ctx - plugin context that owns the listener and active waits.
 * @param config - empty executor config; provider registrations own policy.
 * @param internals - non-serializable deterministic hooks for tests.
 * @returns when recovery listeners and their projection are ready.
 */
export async function apply(ctx: Context, config: Config = {}, internals: RetryInternals = {}): Promise<void> {
  validateConfig(config)
  const projectionReady = ctx.sessionProjections.register({
    key: 'llmRetry',
    // 2: the step start time for the elapsed budget (harness-control#2588 WS-D/D7).
    stateVersion: 2,
    stateSchema: llmRetryProjectionStateSchema,
    init: () => EMPTY_RETRY_STATE,
    apply: (state, event) => {
      if (event.type === 'step/start') return { stepStartedAt: event.time, retries: {} }
      if (event.type === 'turn/end') return EMPTY_RETRY_STATE
      if (event.type !== 'llm/retry') return state
      const key = retryStateKey(event.data.provider, event.data.policyKey)
      const entry = state.retries[key]
      if (entry?.retry === event.data.retry && entry.retryId === event.data.retryId) return state
      return { ...state, retries: { ...state.retries, [key]: { retry: event.data.retry, retryId: event.data.retryId } } }
    },
  })
  const random = internals.random ?? Math.random
  const now = internals.now ?? (() => Date.now())
  const maxElapsedMs = config.maxElapsedMs ?? DEFAULT_MAX_ELAPSED_MS
  const lifetime = new AbortController()
  const active = new Set<Promise<RequestErrorAction>>()

  function track(operation: Promise<RequestErrorAction>): Promise<RequestErrorAction> {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  async function backoff(
    agent: Agent,
    turn: number,
    step: number,
    failure: LlmFailure,
    provider: string,
    policy: ResolvedRetryPolicy,
    policyKey: string,
    retry: number,
    retryId: RetryId,
    delayMs: number,
    signal: AbortSignal,
  ): Promise<RequestErrorAction> {
    const fusedSignal = AbortSignal.any([signal, lifetime.signal])
    const eventData: LlmRetryEventData = policy.mode === 'normal'
      ? {
        retryId,
        turn,
        step,
        provider,
        mode: policy.mode,
        policyKey,
        retry,
        maxRetries: policy.maxRetries,
        delayMs,
        failure,
      }
      : {
        retryId,
        turn,
        step,
        provider,
        mode: policy.mode,
        policyKey,
        retry,
        delayMs,
        failure,
      }
    agent.session.append('llm/retry', eventData)
    if (!await cancellableDelay(delayMs, fusedSignal)) return
    agent.session.append('llm/retry-started', { retryId, turn, step, retry })
    return { kind: 'retry' }
  }

  async function recover(
    { agent, turn, step, provider, failure, retryPolicy: policy, signal }: Parameters<Events['agent/request-error']>[0],
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> {
    if (policy === undefined) return next()
    const llmRetryProjectionHandle = await projectionReady
    if (signal.aborted || ctx.fiber.uid === null || lifetime.signal.aborted) return
    if (policy.mode === 'always') {
      const fusedSignal = AbortSignal.any([signal, lifetime.signal])
      // The loop and plugin lifetime stay open until delegated recovery settles.
      // An abort then wins before the decision or fallback can mutate later state.
      const downstream = await settleDownstream(next)
      if (fusedSignal.aborted) return
      if (downstream.type === 'error') {
        ctx.logger.warn(
          `llm-retry: provider "${provider}" always policy ignored a downstream recovery failure: %o`,
          downstream.error,
        )
      }
      if (downstream.type === 'decision' && downstream.decision?.kind === 'retry') {
        return downstream.decision
      }
    } else if (!policy.retryableCodes.includes(failure.code)) {
      return next()
    }

    const policyKey = retryPolicyKey(policy)
    const retryState = llmRetryProjectionHandle.stateOf(agent.session)
    const previous = retryState.retries[retryStateKey(provider, policyKey)]
    const previousRetry = previous?.retry ?? 0
    if (policy.mode === 'normal' && previousRetry >= policy.maxRetries) return next()
    const retry = previousRetry + 1
    const retryId = previous?.retryId ?? RetryId(randomUUID())
    let delayMs: number
    if (failure.providerRetryAfterMs !== undefined
      && Number.isFinite(failure.providerRetryAfterMs)
      && failure.providerRetryAfterMs > 0) {
      if (failure.providerRetryAfterMs > policy.maxDelayMs) {
        if (policy.mode === 'normal') return next()
        delayMs = localDelay(policy, retry, random)
      } else {
        delayMs = failure.providerRetryAfterMs
      }
    } else {
      delayMs = localDelay(policy, retry, random)
    }
    // The elapsed budget: the step's attempts so far plus this wait must fit, or the failure goes
    // to the next handler as if the retries were spent (harness-control#2588 WS-D/D7). A step with
    // no recorded start (none folded yet) counts from now.
    if (policy.mode === 'normal' && now() - (retryState.stepStartedAt ?? now()) + delayMs > maxElapsedMs) {
      return next()
    }

    return backoff(agent, turn, step, failure, provider, policy, policyKey, retry, retryId, delayMs, signal)
  }

  const disposeListener = ctx.on('agent/request-error', (
    payload,
    next: () => Promise<RequestErrorAction>,
  ) => {
    // A waterfall may have captured this callback before its registration was
    // removed. Lifetime cancellation must prevent that stale callback from
    // entering a downstream policy after disposal.
    if (lifetime.signal.aborted) return Promise.resolve<RequestErrorAction>(undefined)
    return track(recover(payload, next))
  })

  ctx.effect(() => async () => {
    disposeListener()
    lifetime.abort(new Error('llm-retry plugin disposed'))
    await Promise.allSettled([...active])
  }, 'llm-retry: abort and drain active recovery')
  await projectionReady
}
