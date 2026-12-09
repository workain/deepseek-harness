/**
 * Delivery of spooled usage records to harness-control (`POST /api/internal/usage/turns`).
 *
 * One `pump()` sends segments oldest first until the spool is empty, a failure schedules a backoff,
 * or the caller's signal aborts. Every outcome the contract names is handled:
 *
 * | answer | effect |
 * |---|---|
 * | 200 | records named `accepted`, `duplicates` or `rejected` leave the spool; `rejected` is logged |
 * | 400 `malformed` | the segment is dropped and logged (it can never be accepted) |
 * | 401 `stale_generation` | the key file is re-read and the request re-signed once, at once |
 * | 413 | the segment is split in two and resent (one record that is too large is dropped) |
 * | any other 4xx/5xx, timeout, network error | backoff: 1 s doubling to 5 min, with jitter |
 *
 * Nothing here throws to the caller; every failure becomes a log line and a backoff.
 *
 * @module @deepseek-ai/dsh-workain-usage-emitter/src/sender
 */

import type { HostKey } from '@deepseek-ai/dsh-workain-identity'
import { CONTRACT_VERSION } from './record.ts'
import { HOST_AUTH_HEADER, signUsageRequest } from './signer.ts'
import type { Segment, Spool } from './spool.ts'

/** Path of the ingest endpoint under the hc base URL. */
export const INGEST_PATH = '/api/internal/usage/turns'

/** Largest request body the contract accepts. */
export const MAX_BODY_BYTES = 1024 * 1024

/** First backoff delay, ms. */
export const BACKOFF_MIN_MS = 1000

/** Backoff cap, ms. */
export const BACKOFF_MAX_MS = 5 * 60 * 1000

/** Minimal logger the sender writes to. */
export interface SenderLogger {
  info(message: string): void
  warn(message: string): void
}

/** Everything the sender needs from outside; injected so tests drive it without a Host. */
export interface SenderOptions {
  /** hc base URL, without the path. */
  readonly baseUrl: string
  readonly spool: Spool
  /** Read this launch's key; throws when the file is missing or invalid. */
  readonly readKey: () => HostKey
  readonly fetch: typeof globalThis.fetch
  readonly now: () => number
  readonly random: () => number
  readonly requestTimeoutMs: number
  readonly logger: SenderLogger
}

interface IngestResult {
  readonly accepted?: unknown
  readonly duplicates?: unknown
  readonly rejected?: unknown
}

type Attempt =
  | { readonly kind: 'settled' }
  | { readonly kind: 'retry-now' }
  | { readonly kind: 'backoff'; readonly reason: string }

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
}

function rejectedIds(value: unknown): { id: string; code: string }[] {
  if (!Array.isArray(value)) return []
  const out: { id: string; code: string }[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const { turn_id: id, code } = item as { turn_id?: unknown; code?: unknown }
    if (typeof id === 'string') out.push({ id, code: typeof code === 'string' ? code : 'unknown' })
  }
  return out
}

function turnIdOfLine(line: string): string | undefined {
  try {
    const value = (JSON.parse(line) as { turn_id?: unknown }).turn_id
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const body = await response.json() as { detail?: { code?: unknown } }
    return typeof body.detail?.code === 'string' ? body.detail.code : undefined
  } catch {
    return undefined
  }
}

/** Delivers the spool to hc. One instance per emitter. */
export class UsageSender {
  private backoffMs = 0
  private nextAttemptAtMs = 0
  private readonly url: string

  /** @param options - injected dependencies. */
  constructor(private readonly options: SenderOptions) {
    // Appended, not resolved: a base URL may carry a path prefix, which `new URL(path, base)` would drop.
    this.url = `${options.baseUrl.replace(/\/+$/u, '')}${INGEST_PATH}`
  }

  /** When the next attempt may run (ms); 0 when not backing off. */
  get nextAttemptAt(): number {
    return this.nextAttemptAtMs
  }

  /**
   * Send what the spool holds, oldest first, unless a backoff is pending.
   * @param signal - stops between and during requests (emitter disposal).
   */
  async pump(signal: AbortSignal): Promise<void> {
    if (this.options.now() < this.nextAttemptAtMs) return
    this.options.spool.compactHead()
    let segment = this.options.spool.oldest()
    while (segment !== undefined && !signal.aborted) {
      let attempt = await this.send(segment, signal)
      if (attempt.kind === 'retry-now') attempt = await this.send(segment, signal)
      if (attempt.kind === 'retry-now') attempt = { kind: 'backoff', reason: 'stale generation after re-reading the key' }
      if (attempt.kind === 'backoff') {
        this.scheduleBackoff(attempt.reason)
        return
      }
      this.backoffMs = 0
      this.nextAttemptAtMs = 0
      this.options.spool.compactHead()
      segment = this.options.spool.oldest()
    }
  }

  private scheduleBackoff(reason: string): void {
    this.backoffMs = this.backoffMs === 0 ? BACKOFF_MIN_MS : Math.min(BACKOFF_MAX_MS, this.backoffMs * 2)
    // Full jitter on the upper half keeps Hosts that failed together from retrying together.
    const delay = Math.round(this.backoffMs / 2 + this.options.random() * this.backoffMs / 2)
    this.nextAttemptAtMs = this.options.now() + delay
    this.options.logger.warn(
      `workain-usage-emitter: delivery to hc failed (${reason}); ${this.options.spool.size} record(s) spooled, retrying in ${delay} ms`,
    )
  }

  private async send(segment: Segment, signal: AbortSignal): Promise<Attempt> {
    const { spool, logger } = this.options
    const lines = spool.lines(segment)
    if (lines.length === 0) {
      spool.replace(segment, [])
      return { kind: 'settled' }
    }
    const body = `{"v":${JSON.stringify(CONTRACT_VERSION)},"records":[${lines.join(',')}]}`
    if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) return this.tooLarge(segment, lines)

    let key: HostKey
    try {
      key = this.options.readKey()
    } catch (error) {
      return { kind: 'backoff', reason: `no usable key file: ${error instanceof Error ? error.message : String(error)}` }
    }

    let response: Response
    try {
      response = await this.options.fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [HOST_AUTH_HEADER]: signUsageRequest(key, body, this.options.now() / 1000),
        },
        body,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.options.requestTimeoutMs)]),
      })
    } catch (error) {
      return { kind: 'backoff', reason: error instanceof Error ? error.name === 'TimeoutError' ? 'timeout' : error.message : String(error) }
    }

    if (response.status === 200) {
      let result: IngestResult
      try {
        result = await response.json() as IngestResult
      } catch {
        return { kind: 'backoff', reason: 'unreadable 200 answer' }
      }
      const rejected = rejectedIds(result.rejected)
      const settled = new Set([...ids(result.accepted), ...ids(result.duplicates), ...rejected.map(r => r.id)])
      if (rejected.length > 0) {
        const codes = [...new Set(rejected.map(r => r.code))].join(', ')
        logger.warn(`workain-usage-emitter: hc rejected ${rejected.length} record(s) (${codes}); dropped`)
      }
      const remaining = lines.filter((line) => {
        const id = turnIdOfLine(line)
        return id !== undefined && !settled.has(id)
      })
      spool.replace(segment, remaining)
      // hc answered for the batch but named none of these: retrying at once would spin.
      if (remaining.length === lines.length) return { kind: 'backoff', reason: 'hc settled none of the batch' }
      return { kind: 'settled' }
    }

    const code = await errorCode(response)
    if (response.status === 400 && code === 'malformed') {
      logger.warn(`workain-usage-emitter: hc refused a batch of ${lines.length} as malformed; dropped`)
      spool.replace(segment, [])
      return { kind: 'settled' }
    }
    if (response.status === 401 && code === 'stale_generation') return { kind: 'retry-now' }
    if (response.status === 413) return this.tooLarge(segment, lines)
    return { kind: 'backoff', reason: `HTTP ${response.status}${code === undefined ? '' : ` ${code}`}` }
  }

  private tooLarge(segment: Segment, lines: readonly string[]): Attempt {
    if (lines.length > 1) {
      this.options.spool.split(segment)
      return { kind: 'settled' }
    }
    this.options.logger.warn('workain-usage-emitter: one record is larger than hc accepts; dropped')
    this.options.spool.replace(segment, [])
    return { kind: 'settled' }
  }
}
