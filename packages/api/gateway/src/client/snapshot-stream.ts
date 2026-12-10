/** Baseline-and-delta protocol layered over a reconnecting Remote stream. */

import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteStream } from './remote-stream.ts'

/** Host-side stream protocol violation, marked so consumers surface it as an error state. */
function protocolViolation(message: string): RemoteError<'gateway/internal'> {
  return new RemoteError('gateway/internal', message, {})
}

/** Domain operations for one snapshot stream. */
export interface RemoteSnapshotStreamOptions<Snapshot, Delta> {
  /** Diagnostic stream name used in protocol failures. */
  readonly name: string
  /** Distinguish the opening snapshot from later deltas. */
  readonly isSnapshot: (value: Snapshot | Delta) => value is Snapshot
  /** Atomically replace the domain model from a complete snapshot. */
  readonly replace: (snapshot: Snapshot) => void
  /** Apply one incremental update after the generation snapshot. */
  readonly update: (delta: Delta) => void
  /** Publish a terminal business or protocol failure. */
  readonly failed: (error: unknown) => void
  /**
   * Opt-in recovery from a terminal failure. Without it, a terminal failure ends the stream for good
   * (the default every existing consumer keeps). With it, `failed` is still called first -- so the
   * domain owner publishes its failed state -- and then, unless `delayMs` declines, a fresh logical
   * stream is opened after the delay. The failed state stays published until the new generation's
   * opening snapshot is applied: recovery never republishes anything from before the failure.
   */
  readonly resubscribe?: RemoteSnapshotResubscribe<Snapshot, Delta>
}

/** How a snapshot stream reopens after a terminal failure (see {@link RemoteSnapshotStreamOptions.resubscribe}). */
export interface RemoteSnapshotResubscribe<Snapshot, Delta> {
  /** Open a fresh logical stream; the failed one has already closed itself. */
  readonly reopen: () => RemoteStream<Snapshot | Delta>
  /**
   * Delay before the next reopen.
   * @param error - the terminal failure just published.
   * @param attempt - consecutive terminal failures, from 1. A generation counts as recovered (and
   *   the count starts over) only once its opening snapshot was applied AND it then stayed up for
   *   {@link healthyMs}; a Host that sends a baseline and fails right after keeps the count growing.
   * @returns milliseconds to wait, or `undefined` to stay failed.
   */
  readonly delayMs: (error: unknown, attempt: number) => number | undefined
  /**
   * How long a generation must stay up after its opening snapshot before the failure count resets.
   * Default {@link RESUBSCRIBE_HEALTHY_MS}.
   */
  readonly healthyMs?: number
}

/**
 * Default {@link RemoteSnapshotResubscribe.healthyMs}: 10 s. Long enough that a baseline followed at
 * once by a refusal is not mistaken for a recovery (which reset the backoff to its ~1 s base and
 * re-followed such a Host about once a second per tab, forever); short enough that a real
 * recovery's next outage starts again from the base delay.
 */
export const RESUBSCRIBE_HEALTHY_MS = 10_000

/** Bounds for {@link resubscribeBackoff}. */
export interface ResubscribeBackoffOptions {
  /** First delay, before jitter. Default 1000 ms. */
  readonly baseMs?: number
  /** Ceiling on every delay, jitter included. Default 30000 ms. */
  readonly maxMs?: number
  /** Uniform [0, 1) source for the ±20% jitter; injectable for tests. Default `Math.random`. */
  readonly random?: () => number
}

/**
 * Capped exponential backoff with jitter for {@link RemoteSnapshotResubscribe.delayMs}: about
 * base, 2·base, 4·base … never above `maxMs`, so a Host that keeps refusing is asked at most once
 * per `maxMs` and many tabs reconnecting after one Host restart do not arrive in lockstep.
 * @param options - bounds and jitter source.
 * @returns the delay for attempt `n` (1-based).
 */
export function resubscribeBackoff(options: ResubscribeBackoffOptions = {}): (attempt: number) => number {
  const baseMs = options.baseMs ?? 1000
  const maxMs = options.maxMs ?? 30_000
  const random = options.random ?? Math.random
  return (attempt) => {
    const exponential = baseMs * 2 ** Math.min(Math.max(attempt, 1) - 1, 30)
    return Math.min(maxMs, Math.round(exponential * (0.8 + 0.4 * random())))
  }
}

/**
 * Consumes generations that each contain exactly one opening snapshot followed by deltas.
 *
 * The previous domain snapshot remains published while the underlying stream retries. A
 * replacement becomes accepted only after the domain owner applies it successfully.
 */
export class RemoteSnapshotStream<Snapshot, Delta> {
  private started = false
  private disposed = false
  private done: Promise<void> | undefined
  /** Wakes a pending resubscribe delay when the stream is disposed. */
  private readonly lifetime = new AbortController()

  /**
   * @param stream - reconnecting physical-generation stream.
   * @param options - frame discriminator and domain state destinations.
   */
  constructor(
    private stream: RemoteStream<Snapshot | Delta>,
    private readonly options: RemoteSnapshotStreamOptions<Snapshot, Delta>,
  ) {}

  /** Start the single consumer; repeated calls are inert. */
  start(): void {
    if (this.started) return
    this.started = true
    this.done = this.consume()
  }

  /** Replace the active physical generation without discarding the published snapshot. */
  restart(): void {
    this.stream.restart()
  }

  /**
   * Permanently stop the stream and wait for its consumer to become quiescent.
   * @returns when no generation or callback can still run.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    await this.stream.dispose()
    await this.done
  }

  private async consume(): Promise<void> {
    let failures = 0
    // When the current generation's opening snapshot was applied; undefined until then.
    let appliedAt: number | undefined
    while (!this.disposed) {
      appliedAt = undefined
      try {
        await this.consumeOne(() => { appliedAt = Date.now() })
        return
      } catch (error) {
        if (this.disposed) return
        this.options.failed(error)
        const resubscribe = this.options.resubscribe
        if (resubscribe === undefined) return
        // Only a generation that stayed up for `healthyMs` after its baseline counts as a recovery.
        const healthyMs = resubscribe.healthyMs ?? RESUBSCRIBE_HEALTHY_MS
        if (appliedAt !== undefined && Date.now() - appliedAt >= healthyMs) failures = 0
        failures++
        const delay = resubscribe.delayMs(error, failures)
        if (delay === undefined || !(await this.wait(delay)) || this.disposed) return
        this.stream = resubscribe.reopen()
      }
    }
  }

  /** Consume one logical stream until it ends (disposal) or throws a terminal failure. */
  private async consumeOne(applied: () => void): Promise<void> {
    let generation = 0
    let snapshotSeen = false
    for await (const item of this.stream) {
      if (item.generation !== generation) {
        generation = item.generation
        snapshotSeen = false
      }
      if (this.options.isSnapshot(item.value)) {
        if (snapshotSeen) {
          throw protocolViolation(`${this.options.name} emitted more than one opening snapshot`)
        }
        this.options.replace(item.value)
        snapshotSeen = true
        item.accept()
        applied()
        continue
      }
      if (!snapshotSeen) {
        throw protocolViolation(`${this.options.name} emitted an update before its opening snapshot`)
      }
      this.options.update(item.value)
    }
  }

  /** @returns true after `ms`, false as soon as the stream is disposed. */
  private async wait(ms: number): Promise<boolean> {
    const signal = this.lifetime.signal
    if (signal.aborted) return false
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', aborted)
        resolve(true)
      }, ms)
      const aborted = (): void => {
        clearTimeout(timer)
        resolve(false)
      }
      signal.addEventListener('abort', aborted, { once: true })
    })
  }
}
