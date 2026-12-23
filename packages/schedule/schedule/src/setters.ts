/**
 * Who set each task: the Agent turns and Remote callers that created, edited, or ran it.
 *
 * The record is a Host-side domain of its own, because older builds reject a task row with an extra member.
 * It never crosses a Remote method; only a delivered message names the setters.
 */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, SessionLogOffset, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { principalOf, RemoteError, type Principal } from '@deepseek-ai/dsh-typert-protocol'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import { isRecurringScheduleRecord } from './domain.ts'
import type { ScheduleTask } from './storage.ts'
import type { ScheduleId } from './types.ts'

/** Id prefix of every task whose creation recorded its setters. Older builds keep the id, so it outlives a rollback. */
export const RECORDED_ID_PREFIX = 'schedule-p-'

/** What a refused editor reads, an Agent as well as a person. */
const SETTERS_UNAVAILABLE_MESSAGE = 'The change was not saved, because the Host cannot record who made it. '
  + 'Pausing or deleting the task still works and stops it.'

/** Setters named by one task or message; a longer list counts as unknown. */
export const MAX_SETTERS = 64

/** One action that set, edited, or ran a task. */
export type ScheduleSetter =
  /** Turn of the acting Agent; `turn` is absent when that Agent had no open turn. */
  | { readonly sessionId: SessionId; readonly turn?: number }
  /** Non-owner Remote caller, in the form that a prompt records. */
  | { readonly principal: Principal }

/** Turn that only fully attributed reminders started. */
interface ReminderTurn {
  readonly sessionId: SessionId
  readonly turn: number
  /** Turns of this Session that can stand for this one: since each of them, nothing but such reminders came in. */
  readonly equivalent: ReadonlySet<number>
}

/** Who acts in one call. */
export interface ActingSetters {
  /** Turn of the running Agent, or the setters that its reminders passed on. */
  readonly turn: readonly ScheduleSetter[]
  /** The running turn, when `turn` holds the setters of its reminders. */
  readonly reminderTurn?: ReminderTurn
  /** Remote caller; its roles are those of this moment. */
  readonly caller?: ScheduleSetter
}

/** Why the setters of a delivery are not all known. */
export type ScheduleSettersUnknown =
  /** An older build created the task and recorded nobody. */
  | 'older-build'
  /** The record is missing, unreadable, too long, or does not match the stored task. */
  | 'record-lost'

/** What a delivered message says about the setters of its tasks. */
export interface ScheduleAttribution {
  /** Known setters. Empty when only the owner or in-process code acted. */
  readonly setBy: readonly ScheduleSetter[]
  /** Present when `setBy` may leave somebody out. */
  readonly settersUnknown?: ScheduleSettersUnknown
}

const setterSchema = z.union([
  z.object({ sessionId: z.string().min(1).transform(SessionId), turn: z.number().int().nonnegative().exactOptional() }).strict(),
  z.object({ principal: z.looseObject({ kind: z.string().min(1) }).transform(value => value as unknown as Principal) }).strict(),
])

const recordSchema = z.object({
  setBy: z.array(setterSchema).max(MAX_SETTERS),
  /** Somebody is missing from `setBy`; never reset, because nobody can tell who. */
  incomplete: z.literal(true).exactOptional(),
  /** Fingerprints of the task before and after the last recorded change; either may be the stored one after a crash. */
  tasks: z.array(z.string().min(1)).max(2),
}).strict()

type SettersRecord = z.infer<typeof recordSchema>

/** One document per task, so that a damaged one costs only its own task. */
export const settersDomain = defineDomain({
  name: 'schedule_setters', version: 1, layout: 'per-record', invalidRecords: 'backup-and-skip',
  tables: { setters: domainTable<ScheduleId, SettersRecord>(recordSchema) },
})

/**
 * Message kinds that dsh and its hooks add to a running turn. They bring nobody's work into it. A kind that is missing
 * here only keeps the turn itself in the list. `action-cards` is missing on purpose: its notice can quote text that a
 * person typed into a card.
 */
const CONTEXT_KINDS: ReadonlySet<string> = new Set(['agent-instructions', 'compact-checkpoint',
  'dsh-session-title-llm', 'hooks-claude-code', 'hooks-codex', 'model-selection', 'plan-mode', 'ptc-mode',
  'repeat-tool-reminder', 'runtime-context', 'session-reference', 'skill-catalog', 'skill-invocation', 'system-prompt',
  'time-context', 'tmux-context', 'tool-goal', 'tool-registry', 'user-approval', 'working-directory'])

/** Tools whose result can be what a person answered while the turn waited: a question, and the review of a plan. */
const QUESTION_TOOLS: ReadonlySet<unknown> = new Set(['ask_user_question', 'exit_plan_mode'])

/**
 * Events that name a tool before it runs: a direct call, and one from code mode, whose event type this package does not
 * import. The outcome event `tool/ptc-dispatch` comes too late, because the program can set a task before it is logged.
 */
const CALL_EVENTS: ReadonlySet<string> = new Set(['tool/call', 'tool/ptc-dispatch-start'])

/**
 * Events that hold a person's text without a message of their own. A goal's text can also come from the Agent; the event
 * does not say so.
 */
const TEXT_EVENTS: ReadonlySet<string> = new Set(['command/run', 'feedback/message-put', 'feedback/record', 'goal/change'])

/** Events read to find earlier turns that can stand for the running one. Beyond it, the running turn is recorded. */
export const MAX_LOOK_BACK = 10_000

/** Members of a principal that can change between two calls of one person. */
const CHANGING_MEMBERS: ReadonlySet<string> = new Set(['roles', 'displayName'])

/** Whether two setters are one turn, or one person by the ids that name them. */
function sameSetter(left: ScheduleSetter, right: ScheduleSetter): boolean {
  const identity = (setter: ScheduleSetter): unknown =>
    JSON.parse(JSON.stringify(setter, (key, value: unknown) => CHANGING_MEMBERS.has(key) ? undefined : value))
  return isDeepStrictEqual(identity(left), identity(right))
}

/** Add setters; a person or turn that is already named keeps its entry. */
function withSetters(known: readonly ScheduleSetter[], added: readonly ScheduleSetter[]): ScheduleSetter[] {
  const result = [...known]
  for (const setter of added) {
    if (!result.some(other => sameSetter(other, setter))) result.push(setter)
  }
  return result
}

/**
 * Add who acts now. Only the caller replaces an earlier entry of the same person. An entry that a reminder passed on
 * was recorded for another task, at a time that nobody knows here. A turn that reminders started is added beside their
 * setters, unless the list already names a turn that can stand for it; so a task that edits itself at each delivery
 * keeps a list of constant length.
 */
function withActing(known: readonly ScheduleSetter[], { turn, reminderTurn, caller }: ActingSetters): ScheduleSetter[] {
  const result = withSetters(known, turn)
  if (reminderTurn !== undefined && !result.some(other => 'sessionId' in other
    && other.sessionId === reminderTurn.sessionId && other.turn !== undefined && reminderTurn.equivalent.has(other.turn))) {
    result.push({ sessionId: reminderTurn.sessionId, turn: reminderTurn.turn })
  }
  if (caller === undefined) return result
  const index = result.findIndex(other => sameSetter(other, caller))
  if (index === -1) result.push(caller)
  else result[index] = caller
  return result
}

/**
 * Name who acts now: the running Agent's turn and the Remote caller, both when both are present. Call it before the
 * first `await` of a management operation. No request field reaches it.
 *
 * It names the turn that is open now. A plugin that keeps working after its turn ended is therefore recorded under a
 * later turn, or under the Session alone.
 * @param ctx - Context of the call, whose `invocation` names a Remote caller.
 * @returns The setters to record; nobody for the owner and for in-process code outside a turn.
 */
export function actingSetters(ctx: Context): ActingSetters {
  const agent = ctx.agents.currentInitiator()
  const principal = principalOf(ctx.invocation)
  return {
    ...(agent === undefined ? { turn: [] } : agentSetters(ctx, agent)),
    ...(principal === undefined ? {} : { caller: { principal } }),
  }
}

/** Setters of a reminder whose list is complete and not empty. */
function reminderSetters(source: UserMessage['source']): readonly ScheduleSetter[] | undefined {
  return source.kind === 'schedule' && source.settersUnknown === undefined && source.setBy?.length !== 0 ? source.setBy : undefined
}

/** Whether a message is neither context nor a reminder with a complete list. */
function isForeign({ source }: UserMessage): boolean {
  return !CONTEXT_KINDS.has(source.kind) && reminderSetters(source) === undefined
}

/** Whether an event names a tool that asks a person. */
function asks(event: SessionEvent): boolean {
  return CALL_EVENTS.has(event.type) && QUESTION_TOOLS.has((event.data as { name?: unknown }).name)
}

/**
 * Name the open turn of an Agent. A turn that only fully attributed reminders started also passes their setters on. A
 * question in the turn keeps the turn alone, because the log does not say who answered it.
 */
function agentSetters(ctx: Context, { session }: Agent): Pick<ActingSetters, 'turn' | 'reminderTurn'> {
  const { openTurnStartSeq, lastTurn } = ctx.agents.turnBoundaryOf(session)
  if (openTurnStartSeq === null) return { turn: [{ sessionId: session.id }] }
  const from = Math.min(openTurnStartSeq, Math.max(0, session.seq - MAX_LOOK_BACK))
  // oxlint-disable-next-line typescript/no-deprecated -- Bounded read of the latest turns; no projection carries their messages.
  const events = session.snapshotEvents(SessionLogOffset(from))
  const inherited: ScheduleSetter[] = []
  for (const event of events.slice(openTurnStartSeq - from)) {
    if (asks(event) || (event.type === 'user/message' && isForeign(event.data))) {
      return { turn: [{ sessionId: session.id, turn: lastTurn }] }
    }
    if (event.type === 'user/message') inherited.push(...reminderSetters(event.data.source) ?? [])
  }
  if (inherited.length === 0) return { turn: [{ sessionId: session.id, turn: lastTurn }] }
  return {
    turn: withSetters([], inherited),
    reminderTurn: { sessionId: session.id, turn: lastTurn, equivalent: equivalentTurns(events, lastTurn) },
  }
}

/**
 * Find the turns that can stand for the open one, from the newest event back. The search ends at the first event that
 * can bring in anybody else, also one between two turns or a message that still waits, and at a turn without a reminder.
 */
function equivalentTurns(events: readonly SessionEvent[], openTurn: number): ReadonlySet<number> {
  const turns = new Set([openTurn])
  let reminders = 0
  for (const event of events.toReversed()) {
    if (asks(event) || TEXT_EVENTS.has(event.type)
      || (event.type === 'user/message' && isForeign(event.data))
      || (event.type === 'agent/inbox/spliced' && event.data.inserted.some(isForeign))) break
    if (event.type === 'user/message' && reminderSetters(event.data.source) !== undefined) reminders += 1
    if (event.type !== 'turn/start') continue
    if (reminders === 0) break
    turns.add(event.data.turn)
    reminders = 0
  }
  return turns
}

/** Serialize a JSON value with sorted object keys. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === 'object' && item !== null && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : 1))
    : item)
}

/** Identify what a task does, without the members that a delivery changes. */
function fingerprint({ record, target }: ScheduleTask): string {
  const rule = isRecurringScheduleRecord(record) ? { ...record, scheduledAt: undefined } : record
  // The first delivery turns a reserved Session into an existing one with the same id.
  const destination = target.kind === 'new' ? target : target.sessionId
  return createHash('sha256').update(canonical({ rule, destination })).digest('hex')
}

/** Durable setters of every task. Its writes run inside the management FIFO of the service. */
export class ScheduleSetters {
  /**
   * @param ctx - Host services for warnings.
   * @param domain - Open domain, or undefined when it could not be opened; then every task counts as unknown.
   */
  constructor(private readonly ctx: Context, private readonly domain: Domain<typeof settersDomain> | undefined) {}

  /**
   * Open the domain. A failure is logged and leaves task delivery running without setters.
   * @param ctx - Host services owning storage.
   * @returns The setters of this Host.
   */
  static async open(ctx: Context): Promise<ScheduleSetters> {
    try {
      return new ScheduleSetters(ctx, await ctx.storageDomain.open(settersDomain))
    } catch (error: unknown) {
      ctx.logger.error(`schedule: the record of who set each task could not be opened; delivered reminders say so: ${String(error)}`)
      return new ScheduleSetters(ctx, undefined)
    }
  }

  /** Record that still describes the stored task, or undefined. */
  private valid(task: ScheduleTask): SettersRecord | undefined {
    try {
      const record = this.domain?.table('setters').get(task.record.id)
      return record?.tasks.includes(fingerprint(task)) === true ? record : undefined
    } catch (error: unknown) {
      this.ctx.logger.warn(`schedule: who set task "${task.record.id}" could not be read: ${String(error)}`)
      return undefined
    }
  }

  /**
   * Record who creates a task, before its row is written. A failure is logged, and the task then counts as unknown.
   * @param task - Task about to be stored.
   * @param setters - Result of {@link actingSetters}.
   */
  async create(task: ScheduleTask, setters: ActingSetters): Promise<void> {
    try {
      await this.put(task.record.id, withActing([], setters), false, [fingerprint(task)])
    } catch (error: unknown) {
      this.ctx.logger.warn(`schedule: who set task "${task.record.id}" was not recorded: ${String(error)}`)
    }
  }

  /**
   * Add who edits a task, before its row is written. The caller must not store the edit after a rejection, because the
   * earlier record could still match the task and would leave this editor out. A pause goes on after a failed write:
   * it only stops work, and the earlier record still names everyone who let the task run.
   * @param current - Stored task.
   * @param next - Task about to be stored.
   * @param setters - Result of {@link actingSetters}.
   * @param pauseOnly - Whether the edit does nothing but pause the task.
   */
  async edit(current: ScheduleTask, next: ScheduleTask, setters: ActingSetters, pauseOnly: boolean): Promise<void> {
    const { id } = current.record
    if (!id.startsWith(RECORDED_ID_PREFIX)) return
    const known = this.valid(current)
    try {
      await this.put(id, withActing(known?.setBy ?? [], setters), known === undefined || known.incomplete === true,
        [...new Set([fingerprint(current), fingerprint(next)])])
    } catch (error: unknown) {
      this.ctx.logger.warn(`schedule: who ${pauseOnly ? 'paused' : 'edits'} task "${id}" was not recorded: ${String(error)}`)
      if (!pauseOnly) throw new RemoteError('schedule/setters-unavailable', SETTERS_UNAVAILABLE_MESSAGE, {})
    }
  }

  private async put(id: ScheduleId, setBy: readonly ScheduleSetter[], incomplete: boolean, tasks: string[]): Promise<void> {
    if (this.domain === undefined) throw new Error('the record could not be opened when the Host started')
    const long = setBy.length > MAX_SETTERS
    await this.domain.table('setters').put(id, {
      setBy: setBy.slice(0, MAX_SETTERS), ...(incomplete || long ? { incomplete: true as const } : {}), tasks,
    })
  }

  /**
   * Forget deleted tasks. A failure is logged; the leftover names no task, because ids are never reused.
   * @param ids - Deleted tasks.
   */
  async delete(ids: readonly ScheduleId[]): Promise<void> {
    try {
      await this.domain?.table('setters').deleteMany(ids)
    } catch (error: unknown) {
      this.ctx.logger.warn(`schedule: who set ${String(ids.length)} deleted tasks was not removed: ${String(error)}`)
    }
  }

  /**
   * Name everyone behind one delivery.
   * @param tasks - Tasks that share the message.
   * @param runBy - Who asked for this delivery outside the schedule.
   * @returns Members of the message source.
   */
  attribution(tasks: readonly ScheduleTask[], runBy: ActingSetters = { turn: [] }): ScheduleAttribution {
    let setBy: ScheduleSetter[] = []
    let settersUnknown: ScheduleSettersUnknown | undefined
    for (const task of tasks) {
      if (!task.record.id.startsWith(RECORDED_ID_PREFIX)) {
        settersUnknown = 'older-build'
        continue
      }
      const record = this.valid(task)
      if (record === undefined || record.incomplete === true) settersUnknown ??= 'record-lost'
      setBy = withSetters(setBy, record?.setBy ?? [])
    }
    setBy = withActing(setBy, runBy)
    if (setBy.length > MAX_SETTERS) settersUnknown ??= 'record-lost'
    return { setBy: setBy.slice(0, MAX_SETTERS), ...(settersUnknown === undefined ? {} : { settersUnknown }) }
  }

  /** Release the domain after the last write. */
  async close(): Promise<void> {
    await this.domain?.close()
  }
}
