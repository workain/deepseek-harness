/** Who may reuse an empty Session, answered by a deployment whose Host serves several people. */

import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'

/** One empty Session in the form the Host holds it: attached, or read from storage and not resumed. */
export type BlankSessionSource =
  | { readonly live: Session }
  | { readonly stored: Pick<SessionObservation, 'header' | 'inheritedEventCount' | 'events'> }

/** Permission to reuse one empty Session. */
export interface BlankSessionReuse {
  /** Preset the reused Session runs; the Host's default when omitted. */
  readonly agentPreset?: string
  /**
   * Called once after the reuse has recorded another preset in the Session's log.
   * @param session - the reused Session, before it is returned to the caller.
   */
  readonly presetChanged?: (session: Session) => void
}

/**
 * Optional Host service that decides which empty Session a caller other than the owner may reuse.
 *
 * It narrows the Session controller's own conditions and never replaces them: a Session it admits must still be blank,
 * an unarchived member of the requested Workspace, and open to the caller. While it is absent, such a caller reuses no
 * Session. The owner and the Host's own work are not asked about.
 */
export interface BlankSessionPolicy {
  /**
   * @param source - the empty Session.
   * @param caller - who asks for a new conversation.
   * @param requested - preset the request names, if any.
   * @param requestedIsDefault - whether that preset is only the default of the place, not the caller's choice.
   * @returns the permission, or undefined to refuse.
   */
  reuse(
    source: BlankSessionSource, caller: Principal, requested: string | undefined, requestedIsDefault: boolean,
  ): BlankSessionReuse | undefined
  /**
   * Find the caller's own empty Sessions without opening a Session log.
   * @param caller - who asks for a new conversation.
   * @param members - Sessions of the requested Workspace.
   * @param requested - preset the request names, if any.
   * @param requestedIsDefault - whether that preset is only the default of the place, not the caller's choice.
   * @returns a short list, best candidate first; each is still decided by {@link reuse}.
   */
  own(
    caller: Principal, members: readonly SessionId[], requested: string | undefined, requestedIsDefault: boolean,
  ): Promise<readonly SessionId[]>
  /**
   * Record who started a new Session.
   * @param session - the Session just created for the caller.
   * @param caller - who asked for it.
   * @param defaultPreset - the Host's default preset at that moment, if it composes any.
   * @param presetIsDefault - whether the Session runs the default of the place, which the caller did not choose.
   */
  started(session: Session, caller: Principal, defaultPreset: string | undefined, presetIsDefault: boolean): void
  /**
   * Name the caller in this process, so that the requests of one person run in order.
   * @param caller - who asks for a new conversation.
   * @returns a key equal for two calls of the same person only.
   */
  callerKey(caller: Principal): string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional decision about reusing empty Sessions, for a Host that serves several people. */
    blankSessionPolicy: BlankSessionPolicy
  }
}
