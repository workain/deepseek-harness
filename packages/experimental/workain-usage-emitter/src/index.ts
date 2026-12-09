/**
 * Per-turn usage records from a harness-control-launched dsh Host to harness-control
 * (harness-control#2270 M5, contract `usage-turns/1`).
 *
 * Listens to the session firehose (`session/event`), folds each dsh turn into one record (tokens,
 * model, time to first token, duration, steps, model and tool time, tool calls, the person who
 * prompted it, workspace, status), spools records on disk under `DSH_HOME`, and posts them in batches
 * to hc signed with the Host's existing launch key. hc being down, slow or refusing only grows the
 * bounded spool; nothing here runs on the turn path beyond an in-memory fold step, and nothing is
 * ever thrown into a session.
 *
 * Inert without `hcUrl`: nothing is collected or written.
 *
 * @module @deepseek-ai/dsh-workain-usage-emitter
 */

import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import { parseHostKey } from '@deepseek-ai/dsh-workain-identity'
import z from '@deepseek-ai/schemastery'
import { TurnFolder, type UsageTurnRecord } from './record.ts'
import { UsageSender } from './sender.ts'
import { Spool } from './spool.ts'

export { CONTRACT_VERSION, conform, MAX_COUNT, MAX_FIELD_LENGTH, TurnFolder, turnIdOf, userOfSource, type UsageTurnRecord, type TurnContext } from './record.ts'
export { HOST_AUTH_HEADER, SIGNING_DOMAIN, signUsageRequest } from './signer.ts'
export { INGEST_PATH, UsageSender, type SenderOptions } from './sender.ts'
export { Spool, type SpoolLimits } from './spool.ts'

/** Deployment configuration. */
export interface Config {
  /** harness-control base URL (`WORKAIN_HC_URL`); unset or empty keeps the emitter inert. */
  readonly hcUrl?: string
  /** The launch key file: `DSH_HOME/.workain/identity.key`. */
  readonly keyFile: string
  /** Spool directory: `DSH_HOME/.workain/usage-spool`. */
  readonly spoolDir: string
  /** How often buffered records are spooled and the spool is sent, ms. */
  readonly flushMs: number
  /** Most records kept in the spool; the oldest are dropped beyond it. */
  readonly maxSpoolRecords: number
  /** Oldest spooled record kept, ms. */
  readonly maxSpoolAgeMs: number
  /** Most records per request. */
  readonly batchRecords: number
  /** Timeout of one request, ms. */
  readonly requestTimeoutMs: number
}

export const Config: z<Config> = z.object({
  hcUrl: z.string(),
  keyFile: z.string().required(),
  spoolDir: z.string().required(),
  flushMs: z.natural().min(100).default(5000),
  maxSpoolRecords: z.natural().min(1).default(100_000),
  maxSpoolAgeMs: z.natural().min(1).default(7 * 24 * 60 * 60 * 1000),
  batchRecords: z.natural().min(1).max(500).default(500),
  requestTimeoutMs: z.natural().min(100).default(10_000),
})

/**
 * Mount the emitter.
 * @param ctx - owning Host plugin Context.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const baseUrl = config.hcUrl?.trim() ?? ''
  if (baseUrl.length === 0) {
    ctx.logger.info('workain-usage-emitter: no hc URL configured (WORKAIN_HC_URL); usage is not collected')
    return
  }
  try {
    const parsed = new URL(baseUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`unsupported protocol ${parsed.protocol}`)
    // The ingest path is appended to the base, so a query, fragment or credentials would misroute every request.
    // A bare trailing `?` or `#` parses to an empty search/hash, so the raw text is checked too.
    if (/[?#]/u.test(baseUrl) || parsed.username !== '' || parsed.password !== '') {
      throw new Error('it carries a query, fragment or credentials')
    }
  } catch (error) {
    ctx.logger.warn(`workain-usage-emitter: the hc URL is not usable (${error instanceof Error ? error.message : String(error)}); usage is not collected`)
    return
  }

  let spool: Spool
  try {
    spool = new Spool(config.spoolDir, {
      maxRecords: config.maxSpoolRecords,
      maxAgeMs: config.maxSpoolAgeMs,
      segmentRecords: config.batchRecords,
    })
  } catch (error) {
    ctx.logger.warn('workain-usage-emitter: cannot open the spool directory; usage is not collected')
    ctx.logger.warn(error)
    return
  }

  const folder = new TurnFolder({
    workspaceOf: (sessionId) => {
      const registry = ctx.get('workspaceRegistry')
      if (registry === undefined) return null
      for (const workspace of registry.list()) {
        if (workspace.sessionIds.some(id => String(id) === sessionId)) return String(workspace.id)
      }
      return null
    },
    currentRoute: (sessionId) => {
      const session = ctx.get('sessions')?.list().find(candidate => String(candidate.id) === sessionId)
      const config = session?.requestHeader()?.config
      return config === undefined ? undefined : { provider: config.provider, model: config.model }
    },
  })

  let buffered: UsageTurnRecord[] = []
  let foldFailureLogged = false
  ctx.on('session/event', (session, event) => {
    // cordis emit is stop-on-throw: a failure here must never reach the session or other listeners.
    try {
      const record = folder.observe(String(session.id), event)
      if (record !== undefined) buffered.push(record)
    } catch (error) {
      if (foldFailureLogged) return
      foldFailureLogged = true
      ctx.logger.warn('workain-usage-emitter: folding a session event failed; the turn is not recorded (logged once)')
      ctx.logger.warn(error)
    }
  })
  ctx.on('session/disposed', (session) => {
    folder.forget(String(session.id))
  })

  const spoolBuffered = (): void => {
    if (buffered.length === 0) return
    const records = buffered
    buffered = []
    try {
      spool.append(records, Date.now())
    } catch (error) {
      ctx.logger.warn(`workain-usage-emitter: spooling ${records.length} record(s) failed; they are lost`)
      ctx.logger.warn(error)
    }
    const dropped = spool.enforce(Date.now())
    if (dropped > 0) ctx.logger.warn(`workain-usage-emitter: spool bound reached; dropped the ${dropped} oldest record(s)`)
  }

  const sender = new UsageSender({
    baseUrl,
    spool,
    readKey: () => parseHostKey(readFileSync(config.keyFile, 'utf8')),
    fetch: (input, init) => globalThis.fetch(input, init),
    now: () => Date.now(),
    random: () => Math.random(),
    requestTimeoutMs: config.requestTimeoutMs,
    logger: { info: message => ctx.logger.info(message), warn: message => ctx.logger.warn(message) },
  })

  const lifetime = new AbortController()
  let pumping = false
  const tick = async (): Promise<void> => {
    if (pumping) return
    pumping = true
    try {
      spoolBuffered()
      await sender.pump(lifetime.signal)
    } catch (error) {
      ctx.logger.warn('workain-usage-emitter: delivery pass failed')
      ctx.logger.warn(error)
    } finally {
      pumping = false
    }
  }

  ctx.effect(() => {
    const timer = setInterval(() => { void tick() }, config.flushMs)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      lifetime.abort()
      // Records of turns that ended since the last tick survive a restart in the spool.
      spoolBuffered()
    }
  }, 'workain-usage-emitter: delivery timer')
  ctx.logger.info(`workain-usage-emitter: sending per-turn usage to hc (${spool.size} record(s) already spooled)`)
}

export const name = 'workain-usage-emitter'
export const inject = ['sessions']
