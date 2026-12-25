/**
 * Whose empty session it is (harness-control#2977, #3011).
 *
 * The page asks for a new conversation and may name an empty session to reuse. On an organization's Host that session
 * can be somebody else's: a colleague is still writing in it, or an administrator has prepared it with a title and a
 * mode. So the Host records who started each session, and a person gets only an empty session they started themselves.
 *
 * - The record is written by the Host from the caller of `session/create`, whom the Gateway has verified. Nothing in the
 *   request names a person. It goes into the session's log as a plugin record, which a build without this plugin skips.
 * - A session without a record, such as one from an earlier build, a fork, or one a scheduled task opened, is nobody's:
 *   it is never reused.
 * - A session is **prepared** when a person gave it a title or it runs another mode than the Host's default at its start.
 *   {@link EmptySessionOptions.listPrepared} is the one switch for whether people see prepared sessions while they are
 *   empty. The answer reaches every page as the session's `listedWhileEmpty` projection, so no page repeats the rule.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/empty-sessions
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type { BlankSessionPolicy, BlankSessionReuse } from '@deepseek-ai/dsh-api-session-controller'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type {} from '@deepseek-ai/dsh-session-title/types'
import { tenantIdentityKey, tenantOf } from '@deepseek-ai/dsh-experimental-tenancy/types'
import { z } from 'zod'

/** Plugin record type of {@link StartedByRecord}. */
export const STARTED_BY_RECORD = 'plugin:workain-org-scope/started-by'

/** Own empty sessions offered per request; each one offered costs the reading of one empty session's log. */
export const OWN_SESSIONS_OFFERED = 3

/** Who started a session, and the Host's default mode at that moment. */
export interface StartedByRecord {
  readonly tenantId: string
  readonly subjectId: string
  readonly defaultMode: string | null
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Who started the Session and the Host's default Agent preset at that moment. */
    'plugin:workain-org-scope/started-by': StartedByRecord
  }
}

const startedBySchema: z.ZodType<StartedByRecord> = z.object({
  tenantId: z.string().min(1),
  subjectId: z.string().min(1),
  defaultMode: z.string().nullable(),
})

/** What the Host knows about one session as long as it is empty. */
export interface EmptySessionState {
  /** Events before this position belong to the session it was forked from. */
  readonly inheritedEventCount: number
  /** False once a turn has started. */
  readonly empty: boolean
  /** Who started it; null while nobody is recorded. */
  readonly startedBy: StartedByRecord | null
  /** Agent preset it runs. */
  readonly mode: string | null
  /** Whether a person gave it its title. */
  readonly titled: boolean
}

const stateSchema: z.ZodType<EmptySessionState> = z.object({
  inheritedEventCount: z.number().int().nonnegative(),
  empty: z.boolean(),
  startedBy: startedBySchema.nullable(),
  mode: z.string().nullable(),
  titled: z.boolean(),
}).strict()

/** Whether the session has a title from a person or another mode than the Host's default at its start. */
function prepared(state: EmptySessionState): boolean {
  return state.titled || state.startedBy !== null && state.startedBy.defaultMode !== null && state.mode !== state.startedBy.defaultMode
}

/** The `listedWhileEmpty` unit with its client view. */
export type EmptySessionProjection = Omit<ProjectionDefinition<'listedWhileEmpty', EmptySessionState>, 'wire'> & {
  readonly wire: NonNullable<ProjectionDefinition<'listedWhileEmpty', EmptySessionState>['wire']>
}

/**
 * Build the projection. The person stays in the Host's state; the page receives only whether to list the session.
 * @param listPrepared - whether people see prepared sessions while they are empty.
 * @returns the unit to register.
 */
export function emptySessionProjection(listPrepared: boolean): EmptySessionProjection {
  return {
    key: 'listedWhileEmpty',
    stateVersion: 1,
    stateSchema,
    init: (header, inheritedEventCount) => ({
      inheritedEventCount, empty: true, startedBy: null, mode: header.agentPreset ?? null, titled: false,
    }),
    apply: (state, event: SessionEvent) => {
      if (!state.empty) return state
      switch (event.type) {
        case 'turn/start':
          return { ...state, empty: false }
        case 'agent-preset/selected':
          return { ...state, mode: event.data.agentPreset }
        case 'session/title':
          return { ...state, titled: event.data.source.kind === 'user' }
        default: {
          // A fork carries the log of its source, but the person who forked it is not the one recorded there.
          if (state.startedBy !== null || event.seq < state.inheritedEventCount) return state
          const record = pluginRecordOf(event)
          if (record?.type !== STARTED_BY_RECORD) return state
          const startedBy = startedBySchema.safeParse(record.data)
          return startedBy.success ? { ...state, startedBy: startedBy.data } : state
        }
      }
    },
    wire: {
      viewSchema: z.boolean(),
      view: state => listPrepared && state.empty && prepared(state),
    },
  }
}

/** Deployment choices. */
export interface EmptySessionOptions {
  /** Whether people see a prepared session while it is empty. */
  readonly listPrepared: boolean
}

/**
 * Decide whether a person may reuse an empty session, and in which mode.
 *
 * While prepared sessions are listed, "New session" leaves them alone: a titled one is opened from the list, and one
 * with a chosen mode is reused only by a request for that mode. While they are hidden, their maker has no other way
 * back, so a request without a mode reopens them, in the mode they have.
 * @param state - the empty session.
 * @param mine - whether the caller started it.
 * @param requested - mode the request names, if any.
 * @param listPrepared - whether prepared sessions are listed.
 * @returns the permission, or undefined to refuse.
 */
export function reuseOf(
  state: EmptySessionState, mine: boolean, requested: string | undefined, listPrepared: boolean,
): BlankSessionReuse | undefined {
  if (!mine || !state.empty) return undefined
  if (!prepared(state)) return requested === undefined ? {} : { agentPreset: requested }
  if (listPrepared && (state.titled || requested === undefined)) return undefined
  if (requested !== undefined && requested !== state.mode) return undefined
  return state.mode === null ? {} : { agentPreset: state.mode }
}

/**
 * Answer the session controller's questions about empty sessions, once the session projections are there. Until then
 * no person reuses a session.
 * @param ctx - owning Host plugin Context.
 * @param options - deployment choices.
 */
export function guardEmptySessions(ctx: Context, options: EmptySessionOptions): void {
  const definition = emptySessionProjection(options.listPrepared)
  ctx.inject(['remoteAccess', 'sessionProjections', 'sessionQuery', 'sessions'], async (scope) => {
    const projection = await scope.sessionProjections.register(definition)
    const startedBy = (state: EmptySessionState, caller: Principal): boolean => state.startedBy !== null
      && scope.remoteAccess.sameCaller(caller, { kind: 'tenant', ...state.startedBy, roles: [] })
    const policy: BlankSessionPolicy = {
      reuse: (source, caller, requested) => {
        const state = 'live' in source
          ? projection.stateOf(source.live)
          : source.stored.events.reduce(definition.apply, definition.init(source.stored.header, source.stored.inheritedEventCount))
        return reuseOf(state, startedBy(state, caller), requested, options.listPrepared)
      },
      own: async (caller, members, requested) => {
        const wanted = new Set<SessionId>(members)
        const cache = scope.get('sessionProjectionCache')
        const found: { readonly id: SessionId; readonly plain: boolean; readonly createdAt: number }[] = []
        // Headers and stored projection states only. A session without a stored state is left out, not opened.
        for (const { header } of await scope.sessionQuery.listSessions()) {
          if (!wanted.has(header.id)) continue
          const live = scope.sessions.get(header.id)
          const state = live === undefined ? cache?.cachedState(header, definition) : projection.stateOf(live)
          if (state === undefined || reuseOf(state, startedBy(state, caller), requested, options.listPrepared) === undefined) continue
          found.push({ id: header.id, plain: !prepared(state), createdAt: header.createdAt })
        }
        return found
          .sort((left, right) => Number(right.plain) - Number(left.plain) || right.createdAt - left.createdAt)
          .slice(0, OWN_SESSIONS_OFFERED).map(session => session.id)
      },
      started: (session, caller, defaultMode) => {
        const person = tenantOf(caller)
        if (person === undefined) throw new Error('the caller is no person of an organization')
        appendPluginRecord(session, STARTED_BY_RECORD, {
          tenantId: person.tenantId, subjectId: person.subjectId, defaultMode: defaultMode ?? null,
        })
      },
      callerKey: (caller) => {
        const person = tenantOf(caller)
        return person === undefined ? '' : tenantIdentityKey(person)
      },
    }
    scope.provide('blankSessionPolicy', policy)
  })
}
