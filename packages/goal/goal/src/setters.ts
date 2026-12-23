/**
 * Who set each goal: the Agent turns and Remote callers that created, edited, or resumed it.
 *
 * The record is a Host-side domain of its own, because older builds reject a `goal/change` event with an extra member.
 * It never crosses a Remote method; only the message of a goal round names the setters.
 */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { principalOf, type Principal } from '@deepseek-ai/dsh-typert-protocol'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import type { GoalAttribution, GoalChangeMeta, GoalSetter } from './domain.ts'
import type { GoalRef } from './types.ts'

/** Id prefix of every goal whose creation recorded its setters. Older builds keep the id, so it outlives a rollback. */
export const RECORDED_GOAL_PREFIX = 'goal-p-'

/** Setters named by one goal; a longer list counts as unknown. */
export const MAX_GOAL_SETTERS = 64

const setterSchema = z.union([
  z.object({ sessionId: z.string().min(1).transform(SessionId), turn: z.number().int().nonnegative().exactOptional() }).strict(),
  z.object({ principal: z.looseObject({ kind: z.string().min(1) }).transform(value => value as unknown as Principal) }).strict(),
])

const recordSchema = z.object({
  goalId: z.string().min(1),
  /** Last recorded revision. Another build that changes the goal leaves this one behind. */
  revision: z.number().int().positive(),
  setBy: z.array(setterSchema).max(MAX_GOAL_SETTERS),
  /** Somebody is missing from `setBy`; never reset for this goal, because nobody can tell who. */
  incomplete: z.literal(true).exactOptional(),
}).strict()

type GoalSettersRecord = z.infer<typeof recordSchema>

/** One document per Session, which has at most one current goal. */
export const goalSettersDomain = defineDomain({
  name: 'goal_setters', version: 1, layout: 'per-record', invalidRecords: 'backup-and-skip',
  tables: { setters: domainTable<SessionId, GoalSettersRecord>(recordSchema) },
})

/** Members of a principal that can change between two calls of one person. */
const CHANGING_MEMBERS: ReadonlySet<string> = new Set(['roles', 'displayName'])

/** Add setters; a repeated person or turn takes no second place, and the newest principal of a person stays. */
function withSetters(known: readonly GoalSetter[], added: readonly GoalSetter[]): GoalSetter[] {
  const identity = (setter: GoalSetter): unknown =>
    JSON.parse(JSON.stringify(setter, (key, value: unknown) => CHANGING_MEMBERS.has(key) ? undefined : value))
  const result = [...known]
  for (const setter of added) {
    const index = result.findIndex(other => isDeepStrictEqual(identity(other), identity(setter)))
    if (index === -1) result.push(setter)
    else result[index] = setter
  }
  return result
}

/**
 * Name who acts now: the running Agent's turn and the Remote caller, both when both are present. No request field
 * reaches it. It names the turn that is open now, so a plugin that works on after its turn is recorded under a later one.
 * @param ctx - Context of the call, whose `invocation` names a Remote caller.
 * @returns The setters to record; empty for the owner and for in-process code outside a turn.
 */
export function actingGoalSetters(ctx: Context): readonly GoalSetter[] {
  const principal = principalOf(ctx.invocation)
  const caller = principal === undefined ? [] : [{ principal }]
  const agent = ctx.agents.currentInitiator()
  if (agent === undefined) return caller
  const { openTurnStartSeq, lastTurn } = ctx.agents.turnBoundaryOf(agent.session)
  return [{ sessionId: agent.session.id, ...(openTurnStartSeq === null ? {} : { turn: lastTurn }) }, ...caller]
}

/** Record after one committed change; undefined when no recorded goal remains. */
function recordAfter(
  known: GoalSettersRecord | undefined, change: GoalChangeMeta, setters: readonly GoalSetter[],
): GoalSettersRecord | undefined {
  if (change.operation === 'clear' || !change.goal.id.startsWith(RECORDED_GOAL_PREFIX)) return undefined
  const { id: goalId, revision } = change.goal
  const created = change.operation === 'create'
  const complete = created || (known?.goalId === goalId && known.revision === revision - 1 && known.incomplete !== true)
  const acts = created || change.operation === 'edit' || change.operation === 'resume'
  const setBy = withSetters(!created && known?.goalId === goalId ? known.setBy : [], acts ? setters : [])
  return {
    goalId, revision, setBy: setBy.slice(0, MAX_GOAL_SETTERS),
    ...(complete && setBy.length <= MAX_GOAL_SETTERS ? {} : { incomplete: true as const }),
  }
}

/**
 * Setters of the current goal of every Session. The change is in the Session log first and the record follows, so after
 * a crash between them the revisions differ and the setters count as unknown.
 */
export class GoalSetters {
  /** Records of this process; without storage they are the only ones. */
  private readonly records = new Map<SessionId, GoalSettersRecord>()
  private chain: Promise<void> = Promise.resolve()
  private domain: Domain<typeof goalSettersDomain> | undefined
  private opened = false

  /** @param ctx - Host services; `storageDomain` is optional. */
  constructor(private readonly ctx: Context) {}

  /** Open the domain at the first use, when every service of the Host has started. */
  private async open(): Promise<void> {
    if (this.opened) return
    this.opened = true
    const storage = this.ctx.get('storageDomain')
    if (storage === undefined) return
    try {
      this.domain = await storage.open(goalSettersDomain)
      for (const [id, record] of this.domain.table('setters').entries()) this.records.set(id, record)
    } catch (error: unknown) {
      this.ctx.logger.error(`goal: the record of who set each goal could not be opened; goal rounds say so: ${String(error)}`)
    }
  }

  /**
   * Record one committed change behind earlier ones. A failure is logged, and the goal counts as unknown after a restart.
   * @param sessionId - Session that owns the goal.
   * @param change - Change that its log already contains.
   * @param setters - Result of {@link actingGoalSetters}.
   */
  record(sessionId: SessionId, change: GoalChangeMeta, setters: readonly GoalSetter[]): void {
    this.chain = this.chain.then(async () => {
      await this.open()
      const known = this.records.get(sessionId)
      const next = recordAfter(known, change, setters)
      if (next === undefined) this.records.delete(sessionId)
      else this.records.set(sessionId, next)
      try {
        const table = this.domain?.table('setters')
        if (next !== undefined) await table?.put(sessionId, next)
        else if (known !== undefined) await table?.delete(sessionId)
      } catch (error: unknown) {
        this.ctx.logger.warn(`goal: who set the goal of Session "${sessionId}" was not recorded: ${String(error)}`)
      }
    })
  }

  /**
   * Name everyone behind one goal revision, after all earlier changes were recorded.
   * @param sessionId - Session that owns the goal.
   * @param ref - Current goal revision.
   * @returns Members of the message source.
   */
  async attribution(sessionId: SessionId, ref: GoalRef): Promise<GoalAttribution> {
    if (!ref.id.startsWith(RECORDED_GOAL_PREFIX)) return { setBy: [], settersUnknown: 'older-build' }
    this.chain = this.chain.then(() => this.open())
    await this.chain
    const record = this.records.get(sessionId)
    if (record?.goalId !== ref.id || record.revision !== ref.revision) return { setBy: [], settersUnknown: 'record-lost' }
    return { setBy: record.setBy, ...(record.incomplete === true ? { settersUnknown: 'record-lost' as const } : {}) }
  }

  /** Write everything accepted so far and release the domain. */
  async close(): Promise<void> {
    await this.chain
    await this.domain?.close()
  }
}
