/**
 * Client access mount: follows the calling Peer's access snapshot, provides
 * the `remoteAccess` Client service, and publishes the global-resource `useRemoteAccess` Hook.
 * The entry module supplies the generated `remoteAccess` contribution, so
 * specs mount a fake one.
 * @module @deepseek-ai/dsh-api-remote-access/src/client/mount
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import {
  RemoteSnapshotStream,
  RemoteStreamCarrierError,
  resubscribeBackoff,
  type ClientRemote,
} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/remote'
import type { HostObservable, RootStandardSourceContribution } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: the SlotRegistry (`ctx.slots`) merge.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TypertRemoteContribution, TypertRemoteMap, TypertResourceKind } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteAccessFrame } from '../types.ts'
import { ClientAccessState, type Baseline } from './state.ts'
import { whenAllowed, type AccessEffect } from './when-allowed.ts'

export type { AccessEffect } from './when-allowed.ts'

/** Every endpoint the Client Remote namespaces declare. */
export type RemoteEndpoint = Extract<keyof TypertRemoteMap, string>

/** Client access answers over the calling Peer's snapshot; it never issues a request. */
export interface ClientRemoteAccess {
  /**
   * Whether the current Peer may call `action` on one resource.
   * True for the owner; false without a baseline and after a non-owner
   * stream fails; otherwise whether the resource's grant lists the action.
   * Only the package that owns a resource kind calls it, to build that kind's
   * access Hook; other plugins read access through the access Hooks or
   * `whenAccess`.
   * @param kind - resource kind declared in `TypertResourceMap`.
   * @param id - resource identity.
   * @param action - endpoint action the caller would invoke.
   * @returns identity-stable boolean source for this `(kind, id, action)`.
   */
  source(kind: TypertResourceKind, id: string, action: string): HostObservable<boolean>
  /**
   * Keep `callback`'s effects installed while the current Peer may call
   * `action` on the global resource: run it when the answer becomes true,
   * dispose its effects in reverse order when it becomes false, and run it
   * again on the next true. The callback runs synchronously when the answer
   * is already true, as it always is for the owner. Effect forms and fiber
   * ownership match `ctx.slots.inject`.
   * @param action - endpoint action the guarded effects depend on.
   * @param callback - creates one disposer or an iterable of disposers.
   * @returns idempotent disposer for the observation and any installed effects.
   */
  whenAccess(action: RemoteEndpoint, callback: () => AccessEffect): () => void
  /**
   * {@link whenAccess} for one resource of a declared kind. Only the package
   * that owns a resource kind calls it, to build that kind's `whenAccess`, as
   * it builds the kind's access Hook over {@link source}.
   * @param kind - resource kind declared in `TypertResourceMap`.
   * @param id - resource identity.
   * @param action - endpoint action the guarded effects depend on.
   * @param callback - creates one disposer or an iterable of disposers.
   * @returns idempotent disposer for the observation and any installed effects.
   */
  whenResourceAccess(kind: TypertResourceKind, id: string, action: RemoteEndpoint, callback: () => AccessEffect): () => void
  /**
   * True from a non-owner's terminal snapshot-stream failure until the reconnected stream's
   * opening baseline is applied. Every answer is false meanwhile (fail closed); UI that gates on
   * access reads this to say "reconnecting" instead of silently hiding what it gates. Always
   * false for the owner.
   */
  readonly reconnecting: HostObservable<boolean>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Client access answers for the calling Peer. */
    remoteAccess: ClientRemoteAccess
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface GlobalStandardProps {
    /** Whether the current Peer may call `action` on the global resource. */
    useRemoteAccess: (action: RemoteEndpoint) => boolean
  }
}

type IncrementFrame = Exclude<RemoteAccessFrame, { type: 'baseline' }>

/** The `remoteAccess` Client service over one snapshot owner. */
class ClientRemoteAccessService extends Service implements ClientRemoteAccess {
  /**
   * @param ctx - Client Context the service is provided on.
   * @param state - snapshot owner answering every source.
   */
  constructor(ctx: Context, private readonly state: ClientAccessState) {
    super(ctx, 'remoteAccess')
  }

  get reconnecting(): HostObservable<boolean> {
    return this.state.reconnecting
  }

  source(kind: TypertResourceKind, id: string, action: string): HostObservable<boolean> {
    return this.state.resource(kind, id, action)
  }

  // Prototype methods: the Cordis service proxy binds `this.ctx` to the caller's Context.
  whenAccess(action: RemoteEndpoint, callback: () => AccessEffect): () => void {
    return whenAllowed(this.ctx, this.state.global(action), callback, `remoteAccess.whenAccess(${JSON.stringify(action)})`)
  }

  whenResourceAccess(kind: TypertResourceKind, id: string, action: RemoteEndpoint, callback: () => AccessEffect): () => void {
    return whenAllowed(this.ctx, this.state.resource(kind, id, action), callback,
      `remoteAccess.whenResourceAccess(${JSON.stringify(kind)}, ${JSON.stringify(id)}, ${JSON.stringify(action)})`)
  }
}

/**
 * Mount the `remoteAccess` namespace, follow the access snapshot, provide the
 * `remoteAccess` Client service, and publish the global-resource `useRemoteAccess` Hook.
 * Answers start from the page's injected baseline, or false without one,
 * and follow the stream's frames from then on.
 * @param ctx - Client root Context injecting `remote` and `slots`.
 * @param contribution - generated `remoteAccess` Remote contribution.
 * @param initial - the page's injected opening baseline, read before the stream connects.
 * @param resubscribeDelayMs - a non-owner's backoff after its n-th consecutive terminal stream
 *   failure; defaults to capped exponential backoff (1 s doubling to 30 s, ±20% jitter).
 * @returns disposer that withdraws the namespace after the stream stops.
 */
export async function mountAccess(
  ctx: Context,
  contribution: TypertRemoteContribution,
  initial?: Baseline,
  resubscribeDelayMs?: (attempt: number) => number,
): Promise<() => Promise<void>> {
  const state = new ClientAccessState(initial)
  new ClientRemoteAccessService(ctx, state)
  ctx.slots.provideRoot({
    keyedHooks: { remoteAccess: action => state.global(action) },
  } satisfies RootStandardSourceContribution)
  const unmount = await ctx.remote.$mount(contribution)
  const follow = ctx.inject(['remote.remoteAccess'], (remoteCtx) => {
    const control = createAccessStream(remoteCtx.remote, state, remoteCtx.logger, resubscribeDelayMs)
    control.start()
    remoteCtx.effect(() => async () => { await control.dispose() }, 'remote-access.client.follow')
  })
  return async () => {
    await follow.dispose()
    await unmount()
  }
}

/**
 * Create the reconnecting access snapshot stream. A carrier loss keeps the
 * last snapshot while the stream reconnects. A terminal failure keeps the
 * owner's answers and ends the owner's stream as before; a non-owner's answers
 * turn false (fail closed) and its stream resubscribes with capped backoff, so
 * a Host restart no longer leaves the page degraded until a reload. Answers
 * come back only from the new stream's opening baseline.
 * @param remote - Client Remote face carrying the stream factory and the namespace.
 * @param state - snapshot owner.
 * @param logger - failure reports.
 * @param delayMs - backoff for the n-th consecutive terminal failure; injectable for tests.
 * @returns an unstarted stream.
 */
export function createAccessStream(
  remote: ClientRemote,
  state: ClientAccessState,
  logger: Context['logger'],
  delayMs: (attempt: number) => number = resubscribeBackoff(),
): RemoteSnapshotStream<Baseline, IncrementFrame> {
  const open = () => remote.$stream<RemoteAccessFrame>({
    name: 'Remote access stream',
    open: signal => remote.remoteAccess.follow(signal),
    ended: accepted => accepted
      ? new RemoteStreamCarrierError('Remote access stream ended without a terminal result')
      : new Error('Remote access stream ended before its opening snapshot'),
  })
  return new RemoteSnapshotStream<Baseline, IncrementFrame>(open(), {
    name: 'Remote access stream',
    isSnapshot: (frame): frame is Baseline => frame.type === 'baseline',
    replace: (frame) => { state.replace(frame) },
    update: (frame) => { state.update(frame) },
    failed: (error) => {
      if (state.owner) {
        logger.error('access snapshot stream failed; owner access answers are unaffected', error)
        return
      }
      // One report per outage: a Host that keeps refusing must not flood the console every backoff step.
      if (!state.reconnecting.getSnapshot()) logger.error('access snapshot stream failed; reconnecting', error)
      state.unavailable()
    },
    resubscribe: {
      reopen: open,
      // The owner's stream ends as before; only a non-owner, whose answers are now false, reconnects.
      delayMs: (_error, attempt) => (state.owner ? undefined : delayMs(attempt)),
    },
  })
}
