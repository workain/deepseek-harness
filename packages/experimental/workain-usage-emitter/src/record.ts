/**
 * Fold one session's live events into one harness-control `usage-turns/1` record per dsh turn.
 *
 * A dsh turn runs from `turn/start` to `turn/end` and holds one or more steps; each step is one model
 * call, possibly with retried attempts. The record sums every step and attempt of the turn
 * (hc#2270, agreed with the hc ingest owner). Token counts come from token-meter's
 * `deriveTurnTokenUsage`, the same exact fold the chat UI uses, so a turn whose accounting cannot be
 * proven sends `null` tokens ("not measured"), never zero.
 *
 * `tool_calls` counts tool calls by tool name, with two refinements so skill and command use is visible per name:
 * a call of the `skill` tool counts as `skill:<name>` (the `name` argument; plain `skill` when it is missing or
 * unreadable), and a user-invoked slash command counts as `cmd:<name>`. A registered command (`command/run`, which
 * dsh-commands appends outside any turn) is counted in the turn it ran in, or else in that session's next turn. A
 * user-invoked skill (`/name` in a user message, injected by dsh-tool-skill as a `skill-invocation` user message)
 * counts as both `cmd:<name>` and `skill:<name>`.
 *
 * Pure: no clock, no I/O. The emitter feeds events in order and ships whatever `observe` returns.
 *
 * @module @deepseek-ai/dsh-workain-usage-emitter/src/record
 */

import { createHash } from 'node:crypto'
import { assistantStreamFirstTokenTime } from '@deepseek-ai/dsh-llm'
import { deriveTurnTokenUsage } from '@deepseek-ai/dsh-token-meter/client'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'

/** The wire contract version this module produces. */
export const CONTRACT_VERSION = 'usage-turns/1'

/** Largest name -> count map the contract accepts. */
export const MAX_COUNTED_NAMES = 200

/** Longest counted name the contract accepts. */
export const MAX_NAME_LENGTH = 200

/** Longest string field the contract accepts (session id, provider, model, error code, user id, title, preset). */
export const MAX_FIELD_LENGTH = 200

/** Most `routes` entries the contract accepts. */
export const MAX_ROUTES = 50

/** Largest integer the contract accepts; hc rejects the whole record above it. */
export const MAX_COUNT = 10 ** 12

/** The model-facing skill loader's tool name (dsh-tool-skill). */
export const SKILL_TOOL = 'skill'

/** Prefix of a counted skill use: `skill:<name>`. */
export const SKILL_PREFIX = 'skill:'

/** Prefix of a counted slash command: `cmd:<name>`. */
export const COMMAND_PREFIX = 'cmd:'

const TURN_ID = /^[A-Za-z0-9._:@/-]{1,128}$/

/** Prefixes hc reserves for its own importers (`reserved_turn_id`). */
const RESERVED_TURN_ID = /^(?:cc|hermes):/

/** Token accounting; `null` means the provider did not report it (not zero). */
export interface UsageTokens {
  readonly input: number | null
  readonly output: number | null
  readonly cache_read: number | null
  readonly cache_write: number | null
}

/** The person whose prompt drove the turn; both `null` for a turn no person started. */
export interface UsageUser {
  readonly hc_user_id: number | null
  readonly dsh_user_id: string | null
}

/** One `usage-turns/1` record. Field names are the wire names. */
export interface UsageTurnRecord {
  readonly turn_id: string
  readonly session_id: string
  readonly workspace_id: string | null
  readonly user: UsageUser
  readonly provider: string
  readonly model: string
  readonly routes?: readonly { readonly provider: string; readonly model: string }[]
  readonly tokens: UsageTokens | null
  readonly ttft_ms: number | null
  readonly duration_ms: number
  readonly started_at: string
  readonly ended_at: string
  readonly steps: number
  readonly llm_ms: number | null
  readonly tool_ms: number | null
  readonly tool_calls: Readonly<Record<string, number>>
  readonly status: 'ok' | 'error' | 'aborted'
  readonly error_code: string | null
  /** The session's title when the turn ended; `null` when it has none or the Host cannot say. */
  readonly session_title: string | null
  /** The agent preset the session runs; `null` when none was recorded or the Host cannot say. */
  readonly agent_preset: string | null
}

/** Host-side facts the fold cannot read from events. */
export interface TurnContext {
  /** The workspace that lists this session, or `null` when none does. */
  readonly workspaceOf: (sessionId: string) => string | null
  /** The session's current request route, used when no attempt named one. */
  readonly currentRoute: (sessionId: string) => { readonly provider: string; readonly model: string } | undefined
  /** The session's current title, or `null` when it has none or the Host has no title service. */
  readonly sessionTitle: (sessionId: string) => string | null
  /** The agent preset the session runs, or `null` when none is recorded. */
  readonly agentPreset: (sessionId: string) => string | null
}

/** Events token-meter's fold reads; everything else is left out of the buffered copy. */
const ACCOUNTING_EVENTS: ReadonlySet<string> = new Set([
  'turn/start', 'turn/end', 'step/start', 'step/end',
  'assistant/message', 'assistant/attempt', 'llm/retry', 'llm/retry-started',
])

interface OpenTurn {
  readonly turn: number
  readonly startTime: number
  /** References to the turn's accounting events, in order (no copies). */
  readonly accounting: SessionEvent[]
  steps: number
  /** Start time of the first step; TTFT is measured on that step only. */
  firstStep: { step: number; startTime: number; firstTokenTime: number | null } | null
  openStepStart: { step: number; time: number } | null
  llmMs: number
  toolMs: number
  readonly pendingTools: Map<string, number>
  readonly toolCalls: Map<string, number>
  /** Skills a user invoked in this turn and already counted; a `skill` call naming one is not counted again. */
  readonly invokedSkills: Set<string>
  user: UsageUser | null
  lastRoute: { provider: string; model: string } | undefined
}

/**
 * The stable idempotency key of one turn. A dsh turn number is monotonic per session, so the pair is
 * stable across resends. A session id outside the contract's charset, or one that would start with a
 * prefix hc reserves for its importers, is hashed instead.
 * @param sessionId - the dsh session id.
 * @param turn - the turn number.
 * @returns a `turn_id` the contract accepts.
 */
export function turnIdOf(sessionId: string, turn: number): string {
  const plain = `${sessionId}:${turn}`
  if (TURN_ID.test(plain) && !RESERVED_TURN_ID.test(plain)) return plain
  return `${hashed(sessionId)}:${turn}`
}

/**
 * The person behind a user message, read from the caller session-controller stamped onto its source.
 * Only a `tenant` principal (a person admitted by workain-identity) is a user; the owner, schedules,
 * bots and subagents carry none and read as "no user".
 * @param source - the user message's source.
 * @returns the user, or `undefined` when the message names no person.
 */
export function userOfSource(source: unknown): UsageUser | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const principal = (source as { principal?: unknown }).principal
  if (typeof principal !== 'object' || principal === null) return undefined
  const { kind, subjectId } = principal as { kind?: unknown; subjectId?: unknown }
  if (kind !== 'tenant' || typeof subjectId !== 'string' || subjectId.length === 0) return undefined
  const numeric = /^\d{1,12}$/.test(subjectId) && Number(subjectId) <= MAX_COUNT ? Number(subjectId) : null
  return { hc_user_id: numeric, dsh_user_id: subjectId }
}

const NO_USER: UsageUser = { hc_user_id: null, dsh_user_id: null }

/**
 * The skill a `skill` tool call loads, read from its raw JSON arguments.
 * @param args - the call's `arguments` as the model sent them.
 * @returns the trimmed skill name, or `undefined` when the arguments are unreadable or name none.
 */
export function skillNameOf(args: unknown): string | undefined {
  if (typeof args !== 'string') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(args)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const name = (parsed as { name?: unknown }).name
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined
}

/**
 * A user's explicit skill invocation: dsh-tool-skill injects the skill body as a user message whose source is
 * `{ kind: 'skill-invocation', name }` when the user's prompt starts a line with `/<name>`.
 * @param source - a user message's source.
 * @returns the invoked skill name, or `undefined` for any other message.
 */
export function invokedSkillOf(source: unknown): string | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const { kind, name } = source as { kind?: unknown; name?: unknown }
  return kind === 'skill-invocation' && typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined
}

/** An optional free-text field: `null` when absent or blank, cut to the bound. */
function boundedText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? cut(value, MAX_FIELD_LENGTH) : null
}

function statusOf(reason: SessionEvent<'turn/end'>['data']['reason']): Pick<UsageTurnRecord, 'status' | 'error_code'> {
  switch (reason.kind) {
    case 'completed':
      return { status: 'ok', error_code: null }
    case 'max-tokens':
      return { status: 'ok', error_code: 'max-tokens' }
    case 'aborted':
      return { status: 'aborted', error_code: null }
    case 'error':
      return { status: 'error', error_code: reason.error.code }
    default:
      return { status: 'error', error_code: reason.kind }
  }
}

function count(map: Map<string, number>, name: string): void {
  // hc rejects an empty key, and with it the whole record.
  if (name.trim().length === 0) return
  const key = cut(name, MAX_NAME_LENGTH)
  const current = map.get(key)
  if (current !== undefined) map.set(key, current + 1)
  else if (map.size < MAX_COUNTED_NAMES) map.set(key, 1)
}

/**
 * Cut to at most `max` code points: slicing UTF-16 units could split a surrogate pair, which hc's store cannot
 * encode (a failed batch, not a rejected record).
 */
function cut(value: string, max: number): string {
  if (value.length <= max) return value
  return Array.from(value).slice(0, max).join('')
}

function hashed(value: string): string {
  return `h:${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 40)}`
}

/** A required id: kept when it fits, hashed (stable) when blank or too long. */
function boundedId(value: string): string {
  return value.trim().length > 0 && value.length <= MAX_FIELD_LENGTH ? value : hashed(value)
}

/** A required name: `unknown` when blank, cut to the bound. */
function boundedName(value: string): string {
  return value.trim().length === 0 ? 'unknown' : cut(value, MAX_FIELD_LENGTH)
}

/** An optional count: `null` ("not measured") rather than a value hc would reject. */
function boundedCount(value: number | null): number | null {
  return value === null || !Number.isSafeInteger(value) || value < 0 || value > MAX_COUNT ? null : value
}

/** A required count: clamped into range (durations and step counts are never unknown). */
function clampedCount(value: number): number {
  return Math.min(MAX_COUNT, Math.max(0, Math.round(value)))
}

/**
 * Bring a record within every per-field bound hc enforces, so no record is rejected (and its turn lost) for one
 * out-of-range field: ids hashed when blank or too long, names cut, out-of-range counts sent as "not measured".
 * @param record - a folded record.
 * @returns the record, valid by construction.
 */
export function conform(input: UsageTurnRecord): UsageTurnRecord {
  // Every string first: hc's store cannot encode a lone surrogate, and one in any field fails the whole batch.
  const record = wellFormed(input)
  const { user, tokens, routes } = record
  const workspace = record.workspace_id
  const dshUser = user.dsh_user_id
  return {
    ...record,
    session_id: boundedId(record.session_id),
    workspace_id: workspace === null || workspace.trim().length === 0 || workspace.length > MAX_FIELD_LENGTH ? null : workspace,
    user: {
      hc_user_id: boundedCount(user.hc_user_id),
      dsh_user_id: dshUser === null || dshUser.trim().length === 0 ? null : boundedId(dshUser),
    },
    provider: boundedName(record.provider),
    model: boundedName(record.model),
    ...(routes === undefined
      ? {}
      : { routes: routes.slice(0, MAX_ROUTES).map(route => ({ provider: boundedName(route.provider), model: boundedName(route.model) })) }),
    tokens: tokens === null
      ? null
      : {
        input: boundedCount(tokens.input),
        output: boundedCount(tokens.output),
        cache_read: boundedCount(tokens.cache_read),
        cache_write: boundedCount(tokens.cache_write),
      },
    ttft_ms: boundedCount(record.ttft_ms),
    duration_ms: clampedCount(record.duration_ms),
    steps: clampedCount(record.steps),
    llm_ms: boundedCount(record.llm_ms),
    tool_ms: boundedCount(record.tool_ms),
    tool_calls: Object.fromEntries(Object.entries(record.tool_calls)
      .filter(([name]) => name.trim().length > 0)
      .map(([name, calls]) => [cut(name, MAX_NAME_LENGTH), clampedCount(calls)])),
    error_code: record.error_code === null || String(record.error_code).trim().length === 0
      ? null
      : cut(String(record.error_code), MAX_FIELD_LENGTH),
    session_title: boundedText(record.session_title),
    agent_preset: boundedText(record.agent_preset),
  }
}

/**
 * Replace every lone surrogate, anywhere in the record (keys included), with U+FFFD. Names come from
 * providers, tools and error payloads, so one can already hold a lone surrogate before any cutting.
 */
function wellFormed<T>(value: T): T {
  if (typeof value === 'string') return value.toWellFormed() as T
  if (Array.isArray(value)) return value.map(wellFormed) as T
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key.toWellFormed(), wellFormed(item)])) as T
  }
  return value
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** Per-session turn folding. One instance serves every session on the Host. */
export class TurnFolder {
  private readonly open = new Map<string, OpenTurn>()
  /** Commands run while no turn was open, per session, counted into that session's next turn. */
  private readonly pendingCommands = new Map<string, Map<string, number>>()

  /** @param context - Host-side lookups for facts events do not carry. */
  constructor(private readonly context: TurnContext) {}

  /** Number of turns in flight (for tests and diagnostics). */
  get openTurns(): number {
    return this.open.size
  }

  /** Forget a session's open turn, e.g. when the session is disposed mid-turn. */
  forget(sessionId: string): void {
    this.open.delete(sessionId)
    this.pendingCommands.delete(sessionId)
  }

  /**
   * Feed one live event.
   * @param sessionId - the owning session.
   * @param event - the appended event.
   * @returns the finished record at a `turn/end` that closes a turn with at least one step.
   */
  observe(sessionId: string, event: SessionEvent): UsageTurnRecord | undefined {
    if (event.type === 'turn/start') {
      const data = (event as SessionEvent<'turn/start'>).data
      const toolCalls = this.pendingCommands.get(sessionId) ?? new Map<string, number>()
      this.pendingCommands.delete(sessionId)
      this.open.set(sessionId, {
        turn: data.turn,
        startTime: event.time,
        accounting: [event],
        steps: 0,
        firstStep: null,
        openStepStart: null,
        llmMs: 0,
        toolMs: 0,
        pendingTools: new Map(),
        toolCalls,
        invokedSkills: new Set(),
        user: null,
        lastRoute: undefined,
      })
      return undefined
    }
    const turn = this.open.get(sessionId)
    // A slash command is appended outside any turn (dsh-commands `execute`); count it where it can land.
    // The event type is declared by dsh-commands, which this package does not depend on.
    if ((event.type as string) === 'command/run') {
      this.countCommand(sessionId, turn, event.data)
      return undefined
    }
    // A turn that started before this emitter mounted (or before a restart) has no start: skip it.
    if (turn === undefined) return undefined
    if (ACCOUNTING_EVENTS.has(event.type)) turn.accounting.push(event)

    switch (event.type) {
      case 'step/start': {
        const { step } = (event as SessionEvent<'step/start'>).data
        turn.openStepStart = { step, time: event.time }
        if (turn.firstStep === null) turn.firstStep = { step, startTime: event.time, firstTokenTime: null }
        return undefined
      }
      case 'assistant/attempt':
      case 'assistant/message': {
        const data = (event as SessionEvent<'assistant/message'>).data
        const first = turn.firstStep
        if (first !== null && first.step === data.step && first.firstTokenTime === null) {
          first.firstTokenTime = assistantStreamFirstTokenTime(data.stream) ?? null
        }
        if (event.type === 'assistant/message') {
          const { provider, model } = data.message.source
          if (provider.length > 0 && model.length > 0) turn.lastRoute = { provider, model }
          const open = turn.openStepStart
          if (open !== null && open.step === data.step) {
            turn.llmMs += Math.max(0, event.time - open.time)
            turn.openStepStart = null
          }
        }
        return undefined
      }
      case 'step/end':
        turn.steps += 1
        turn.openStepStart = null
        return undefined
      case 'user/message': {
        const { source } = (event as SessionEvent<'user/message'>).data
        if (turn.user === null) {
          const user = userOfSource(source)
          if (user !== undefined) turn.user = user
        }
        const skill = invokedSkillOf(source)
        if (skill !== undefined) {
          count(turn.toolCalls, `${COMMAND_PREFIX}${skill}`)
          count(turn.toolCalls, `${SKILL_PREFIX}${skill}`)
          turn.invokedSkills.add(skill)
        }
        return undefined
      }
      case 'tool/call': {
        const { name, callId, arguments: args } = (event as SessionEvent<'tool/call'>).data
        if (name === SKILL_TOOL) {
          const skill = skillNameOf(args)
          // The model loading a skill the user already invoked in this turn is the same use, counted once.
          if (skill === undefined) count(turn.toolCalls, name)
          else if (!turn.invokedSkills.delete(skill)) count(turn.toolCalls, `${SKILL_PREFIX}${skill}`)
        } else {
          count(turn.toolCalls, name)
        }
        turn.pendingTools.set(callId, event.time)
        return undefined
      }
      case 'tool/result': {
        const callId = (event as SessionEvent<'tool/result'>).data.message.source.callId
        const dispatched = turn.pendingTools.get(callId)
        if (dispatched !== undefined) {
          turn.toolMs += Math.max(0, event.time - dispatched)
          turn.pendingTools.delete(callId)
        }
        return undefined
      }
      case 'turn/end': {
        this.open.delete(sessionId)
        const data = (event as SessionEvent<'turn/end'>).data
        if (data.turn !== turn.turn || turn.steps === 0) return undefined
        return this.finish(sessionId, turn, event as SessionEvent<'turn/end'>)
      }
      default:
        return undefined
    }
  }

  /** Count a slash command in the open turn, or hold it for the session's next turn. */
  private countCommand(sessionId: string, turn: OpenTurn | undefined, data: unknown): void {
    const name = (data as { name?: unknown } | undefined)?.name
    if (typeof name !== 'string' || name.trim().length === 0) return
    const key = `${COMMAND_PREFIX}${name.trim()}`
    if (turn !== undefined) {
      count(turn.toolCalls, key)
      return
    }
    let pending = this.pendingCommands.get(sessionId)
    if (pending === undefined) {
      pending = new Map()
      this.pendingCommands.set(sessionId, pending)
    }
    count(pending, key)
  }

  private finish(sessionId: string, turn: OpenTurn, end: SessionEvent<'turn/end'>): UsageTurnRecord {
    const usage = deriveTurnTokenUsage(turn.accounting)
    const route = turn.lastRoute ?? this.context.currentRoute(sessionId) ?? { provider: 'unknown', model: 'unknown' }
    const first = turn.firstStep
    const ttft = first !== null && first.firstTokenTime !== null
      ? Math.max(0, Math.round(first.firstTokenTime - first.startTime))
      : null
    const routes = usage?.routes !== undefined && usage.routes.length > 1
      ? usage.routes.map(({ provider, model }) => ({ provider, model }))
      : undefined
    return conform({
      turn_id: turnIdOf(sessionId, turn.turn),
      session_id: sessionId,
      workspace_id: this.context.workspaceOf(sessionId),
      user: turn.user ?? NO_USER,
      provider: route.provider,
      model: route.model,
      ...(routes === undefined ? {} : { routes }),
      tokens: usage === undefined
        ? null
        : {
          input: usage.uncachedInputTokens,
          output: usage.outputTokens,
          cache_read: usage.cacheReadTokens ?? null,
          cache_write: usage.cacheWriteTokens ?? null,
        },
      ttft_ms: ttft,
      duration_ms: Math.max(0, Math.round(end.time - turn.startTime)),
      started_at: iso(turn.startTime),
      // Event times are wall-clock; a clock stepped back mid-turn must not produce ended_at < started_at (rejected).
      ended_at: iso(Math.max(end.time, turn.startTime)),
      steps: turn.steps,
      llm_ms: Math.round(turn.llmMs),
      tool_ms: Math.round(turn.toolMs),
      tool_calls: Object.fromEntries(turn.toolCalls),
      ...statusOf(end.data.reason),
      session_title: this.context.sessionTitle(sessionId),
      agent_preset: this.context.agentPreset(sessionId),
    })
  }
}
