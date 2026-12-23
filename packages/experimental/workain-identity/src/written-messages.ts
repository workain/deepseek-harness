/**
 * Recognizes a message or retry that a person has just written, from the Session events of this Host.
 *
 * What a person submits is put in the Session's queue at once, logged as `agent/inbox/spliced`. The
 * `user/message` event comes when the agent takes it from there. That can be days later, and because of somebody
 * else, when a stopped Session is resumed, so it says nothing about where its author is now.
 *
 * A message counts once, when its id is new in the Session's log. Moving a queued message to the running turn
 * ("steer") removes it and inserts it again, and editing one replaces it under the same id. Any member of the
 * organization can do either to someone else's message, and the event does not name who did. Where each id first
 * appeared is folded from the whole log, a fork's inherited part included, by a Host-only Session projection. So
 * this holds for a message queued before a restart as well.
 *
 * Copies in a fork and messages loaded from storage are part of a Session's seed, for which the core emits no
 * `session/event`.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/written-messages
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { PersonRef } from './people.ts'

/** The tenant principal of a message a person wrote; `undefined` for every other source. */
function authorOf(source: object): PersonRef | undefined {
  // Queued by something acting for the person, an agent for example. Its presence counts, whatever it says.
  if ('via' in source) return undefined
  const { kind, principal } = source as { kind?: unknown; principal?: Record<string, unknown> | null }
  // Schedules, goals, webhooks and agents have kinds of their own; a Telegram sender has another principal kind.
  if ((kind !== 'user' && kind !== 'retry') || principal?.kind !== 'tenant') return undefined
  const { tenantId, subjectId } = principal
  return typeof tenantId === 'string' && typeof subjectId === 'string' ? { tenantId, subjectId } : undefined
}

/**
 * Each message id of one Session with the seq of the event it first appeared in, spread over {@link BUCKETS}. A
 * fold copies what it changes; with one list, opening a Session of ten thousand messages would take seconds.
 */
type FirstSeqs = Record<string, [id: string, seq: number][]>

const BUCKETS = 256

function bucketOf(id: string): string {
  let hash = 0
  for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0
  return String(hash % BUCKETS)
}

function messageIdsOf(event: SessionEvent): string[] {
  if (event.type === 'user/message') return [event.data.id]
  if (event.type === 'agent/inbox/spliced') return event.data.inserted.map(message => message.id)
  return []
}

const firstSeqOf = (state: FirstSeqs, id: string): number | undefined => state[bucketOf(id)]?.find(([known]) => known === id)?.[1]

/**
 * Host-only: without `wire` no client gets it. The core keeps it in the Session's checkpoint, so it holds ids and
 * seqs only. Ids are never keys: one named `__proto__` would be lost.
 */
export const firstSeqsProjection = {
  key: 'workainIdentityMessages',
  stateSchema: z.record(z.string(), z.array(z.tuple([z.string(), z.number().int().nonnegative()]))),
  init: (): FirstSeqs => ({}),
  apply(state: FirstSeqs, event): FirstSeqs {
    let next = state
    for (const id of messageIdsOf(event)) {
      if (firstSeqOf(next, id) !== undefined) continue
      const bucket = bucketOf(id)
      next = { ...next, [bucket]: [...next[bucket] ?? [], [id, event.seq]] }
    }
    return next
  },
  stateVersion: 1,
} satisfies ProjectionDefinition<'workainIdentityMessages', FirstSeqs>

/**
 * Report each message a person writes, for as long as `ctx` lives. It waits for `sessionProjections` by itself, so
 * nothing else of this plugin does.
 * @param ctx - owning Host plugin Context.
 * @param onWritten - receives the author the core recorded and the event's time, in Unix milliseconds.
 */
export function observeWrittenMessages(ctx: Context, onWritten: (author: PersonRef, timeMs: number) => void): void {
  ctx.inject(['sessionProjections'], async (scope) => {
    const firstSeqs = await scope.sessionProjections.register(firstSeqsProjection)
    scope.on('session/event', (session, event) => {
      if (event.type !== 'agent/inbox/spliced') return
      for (const message of event.data.inserted) {
        const author = authorOf(message.source)
        // Compared by seq: the state covers this event, and later ones when another listener appended them.
        if (author !== undefined && firstSeqOf(firstSeqs.stateOf(session), message.id) === event.seq) onWritten(author, event.time)
      }
    })
  })
}
