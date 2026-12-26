/** The wait of a goal round: it ends at a time or with the next message and starts no further round. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** Why a wait ended. */
export type WaitOutcome = 'time' | 'message'

/**
 * Wait inside the open turn, so that the goal starts no round meanwhile.
 * @param ctx - Context that receives the agent's inbox events.
 * @param agent - Agent whose turn waits.
 * @param ms - longest wait in milliseconds.
 * @param signal - cancellation of the tool call, for example because a person pauses the goal.
 * @returns `message` once a message waits for the agent, `time` when the wait is over without one.
 */
export async function waitForMessage(ctx: Context, agent: Agent, ms: number, signal: AbortSignal): Promise<WaitOutcome> {
  signal.throwIfAborted()
  const ended = Promise.withResolvers<WaitOutcome>()
  const check = (): void => {
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) ended.resolve('message')
  }
  const abort = (): void => { ended.reject(signal.reason) }
  // Subscribed before the first look, so no message can fall between the two.
  const unsubscribe = ctx.on('agent/inbox/inserted', ({ agent: subject }) => { if (subject === agent) check() })
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => { ended.resolve('time') }, ms)
  try {
    check()
    return await ended.promise
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    unsubscribe()
  }
}
