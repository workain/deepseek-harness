/**
 * What this Host knows about the people it admits: their current role and when they were last seen
 * (workain/dsh-workain-plugins#27).
 *
 * A message in a Session log carries the roles its author held when it was sent. A plugin that acts for that
 * person later needs the role they hold now and whether they are still around, and only this plugin sees verified
 * assertions. It only reports. How a caller combines the two roles, and how long an absence it tolerates, is the
 * caller's policy.
 *
 * The two facts have different sources and lifetimes, and neither ever stands in for the other:
 * - the **role** comes from verified assertions alone and lives in memory alone, so it is unknown until the
 *   person's first request after a start;
 * - **last seen** moves only when the person does something: they use an open page, which its next request reports,
 *   or they write a message. A request by itself does not count, because an open page also makes requests when
 *   nobody is there. It is kept in a file, so it survives a restart.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/people
 */

import type { TenantPrincipal, TenantRole } from '@deepseek-ai/dsh-experimental-tenancy/types'
import type { VerifiedAssertion } from './assertion.ts'
import { codeOf, SUBJECT_ID, type LastSeenFile } from './last-seen-file.ts'

/** People remembered at once, in memory and in the file. At the bound the person seen longest ago is forgotten. */
export const MAX_REMEMBERED_PEOPLE = 10_000

/** A person's stored time may trail their real one by this much; it is also how rarely they cause a write. */
export const SAVE_INTERVAL_MS = 60 * 60 * 1000

/**
 * How far ahead of the clock a last-seen time is still taken for a small clock correction and read as now.
 * Further ahead it is not believed at all: it must not keep its person present until the clock catches up.
 */
export const CLOCK_STEP_MS = SAVE_INTERVAL_MS

/** How long a failed write is left alone before the next attempt. */
export const RETRY_INTERVAL_MS = 60 * 1000

/** Names one person: the same `subjectId` in two tenants is two people. A tenant principal satisfies it. */
export type PersonRef = Pick<TenantPrincipal, 'tenantId' | 'subjectId'>

/** A role an assertion can carry; see `tenantRolesOf`. */
export type CurrentRole = Extract<TenantRole, 'tenant-admin' | 'tenant-member'>

interface Verified {
  readonly role: VerifiedAssertion['role']
  readonly issuedAt: number
}

interface Entry {
  /** The start of the record for someone who was admitted, but has not been seen doing anything. */
  readonly lastSeenAtMs: number
  /** The time the file holds for this person, when it holds one. */
  savedAtMs: number | undefined
  /** `undefined` until an assertion is verified for them in this process. */
  readonly verified: Verified | undefined
}

/** Where {@link People} reports a file it cannot use. Messages carry a cause and never a person. */
export interface PeopleLogger {
  info(message: string): void
  warn(message: string): void
}

/** The people of one organization; see the module comment. */
export class People {
  /** Of two people seen at the same time, the one seen first comes first: every sighting re-inserts its entry. */
  private readonly entries = new Map<string, Entry>()
  /** When the record was started; see {@link lastSeenAtMs} for someone without an entry. */
  private since: number
  /** No earlier than any time held here, `since` included; what {@link clock} compares with the clock. */
  private newestMs: number
  private failedAtMs: number | undefined

  /**
   * Load the stored times. A record that is missing or unusable is started anew, so nobody counts as absent
   * because of it.
   * @param organizationId - the organization this Host serves; nobody else's people are known here.
   * @param file - where last-seen times are kept.
   * @param logger - told when the file cannot be read or written.
   * @param personSince - since when harness-control has known a person, in Unix milliseconds, when it says so.
   * @param now - the Host clock, in Unix milliseconds.
   * @param limit - people remembered at once; at least 1.
   */
  constructor(
    private readonly organizationId: string,
    private readonly file: LastSeenFile,
    private readonly logger: PeopleLogger,
    private readonly personSince: (subjectId: string) => number | undefined,
    private readonly now: () => number,
    private readonly limit: number = MAX_REMEMBERED_PEOPLE,
  ) {
    const start = now()
    const read = file.read()
    const stored = 'unusable' in read || believed(read.since, start) !== undefined ? read : { unusable: 'ahead of the clock' }
    if ('unusable' in stored) {
      const message = `workain-identity: the last-seen file is ${stored.unusable}; it is started anew and everyone counts as seen now`
      if (stored.unusable === 'missing') logger.info(message)
      else logger.warn(message)
      this.since = start
      this.newestMs = start
      this.save(start)
      return
    }
    this.since = Math.min(stored.since, start)
    let corrected = stored.since > start
    let ahead = 0
    const newest = [...stored.seen].sort(([, a], [, b]) => a - b)
    for (const [subjectId, time] of newest) {
      const lastSeenAtMs = believed(time, start)
      if (lastSeenAtMs !== time) corrected = true
      if (lastSeenAtMs === undefined) ahead += 1
      else this.entries.set(subjectId, { lastSeenAtMs, savedAtMs: lastSeenAtMs, verified: undefined })
    }
    if (ahead > 0) this.reportReplaced(ahead, false)
    for (const subjectId of [...this.entries.keys()].slice(0, Math.max(0, this.entries.size - limit))) this.entries.delete(subjectId)
    // Nothing just loaded is ahead of the clock.
    this.newestMs = start
    // Stored as corrected at once, or the next start would find it ahead of the clock again.
    if (corrected) this.save(start)
  }

  /**
   * Record one assertion that `verifyAssertion` accepted. Never call it with anything else.
   *
   * The front door reuses an assertion within its lifetime, so one issued before a role change can arrive after
   * one issued since. Only a strictly newer assertion can raise the role; any other can only lower it.
   *
   * The last-seen time becomes that of the reported input, and never an earlier one than is known. Without a report
   * it stays as it is.
   *
   * An ephemeral assertion says nothing about the person, so it leaves role and time as they are.
   * @param assertion - the verified assertion.
   * @param inputAgeMs - how long ago the person used the page that made the request, when the request says so.
   */
  verified(assertion: VerifiedAssertion, inputAgeMs?: number): void {
    if (assertion.ephemeral === true || assertion.organizationId !== this.organizationId) return
    const subjectId = String(assertion.userId)
    const now = this.clock()
    const entry = this.entries.get(subjectId)
    const previous = entry?.verified
    const newer = previous === undefined || assertion.issuedAt > previous.issuedAt
    const inputAtMs = inputAgeMs === undefined ? undefined : now - inputAgeMs
    const known = Math.min(entry?.lastSeenAtMs ?? this.since, now)
    this.record(subjectId, inputAtMs !== undefined && inputAtMs >= known ? inputAtMs : undefined, {
      role: newer || assertion.role === 'member' ? assertion.role : previous.role,
      issuedAt: newer ? assertion.issuedAt : previous.issuedAt,
    })
  }

  /**
   * Record that a person wrote a message. It moves their last-seen time and nothing else.
   * @param person - the tenant principal the core recorded on the message.
   * @param timeMs - when they wrote it, in Unix milliseconds.
   */
  wrote(person: PersonRef, timeMs: number): void {
    if (person.tenantId !== this.organizationId || !SUBJECT_ID.test(person.subjectId)) return
    this.record(person.subjectId, timeMs, this.entries.get(person.subjectId)?.verified)
  }

  /**
   * @param person - the tenant and subject to look up.
   * @returns their role as last verified in this process, or `undefined` when it is not known.
   */
  currentRole(person: PersonRef): CurrentRole | undefined {
    if (person.tenantId !== this.organizationId) return undefined
    const role = this.entries.get(person.subjectId)?.verified?.role
    if (role === undefined) return undefined
    return role === 'admin' ? 'tenant-admin' : 'tenant-member'
  }

  /**
   * @param person - the tenant and subject to look up.
   * @returns the time they count as last seen, in Unix milliseconds and never ahead of the clock: their entry, or
   *   the start of the record without one, or {@link personSince} when that is later. `undefined` for a person of
   *   another organization.
   */
  lastSeenAtMs(person: PersonRef): number | undefined {
    if (person.tenantId !== this.organizationId) return undefined
    const now = this.clock()
    // Stores what an earlier write could not, a corrected time for example; `save` keeps the pause between tries.
    if (this.failedAtMs !== undefined) this.save(now)
    const entry = this.entries.get(person.subjectId)
    const seen = (entry && believed(entry.lastSeenAtMs, now)) ?? Math.min(this.since, now)
    const known = this.personSince(person.subjectId)
    return known !== undefined && known <= now ? Math.max(seen, known) : seen
  }

  /**
   * The Host clock. When it was set back so far that a time held here is no longer believed, that time is replaced
   * and the record stored: the start of the record by now, a person's time by the start of the record. Left as it
   * is, it would make people present again once the clock caught up. Roles stay, they do not come from this clock.
   *
   * Which of the two is wrong cannot be told here. When it is the clock, briefly behind, correct times are lost.
   */
  private clock(): number {
    const now = this.now()
    if (believed(this.newestMs, now) === undefined) {
      const restarted = believed(this.since, now) === undefined
      if (restarted) this.since = now
      const ahead = [...this.entries.values()].filter(entry => believed(entry.lastSeenAtMs, now) === undefined).length
      if (restarted || ahead > 0) this.reportReplaced(ahead, restarted)
      // Sorted, so that the last one is the newest.
      const corrected = [...this.entries]
        .map(([id, entry]): [string, Entry] =>
          [id, believed(entry.lastSeenAtMs, now) === undefined ? { ...entry, lastSeenAtMs: this.since } : entry])
        .sort(([, a], [, b]) => a.lastSeenAtMs - b.lastSeenAtMs)
      this.entries.clear()
      for (const [id, entry] of corrected) this.entries.set(id, entry)
      this.newestMs = Math.max(this.since, corrected.at(-1)?.[1].lastSeenAtMs ?? 0)
      this.save(now)
    }
    return now
  }

  /** Says how many people's times were replaced, and nothing about who they are. */
  private reportReplaced(people: number, restarted: boolean): void {
    this.logger.warn(`workain-identity: the Host clock is more than an hour behind the last-seen record; ${restarted ? 'the record starts again now, and ' : ''}times replaced by the start of the record: ${people}`)
  }

  /** Record a role, and a sighting unless `timeMs` is `undefined`. */
  private record(subjectId: string, timeMs: number | undefined, verified: Verified | undefined): void {
    const now = this.clock()
    const previous = this.entries.get(subjectId)
    if (previous === undefined && this.entries.size >= this.limit) this.forgetOldest()
    if (timeMs !== undefined) this.entries.delete(subjectId)
    const lastSeenAtMs = timeMs ?? previous?.lastSeenAtMs ?? this.since
    const savedAtMs = previous?.savedAtMs
    this.entries.set(subjectId, { lastSeenAtMs, savedAtMs, verified })
    this.newestMs = Math.max(this.newestMs, lastSeenAtMs)
    // The distance, not the difference: after the clock is set back the stored time is ahead of this one.
    const due = timeMs !== undefined && (savedAtMs === undefined || Math.abs(timeMs - savedAtMs) >= SAVE_INTERVAL_MS)
    if (due || this.failedAtMs !== undefined) this.save(now)
  }

  /** Make room for one more person; somebody is remembered, because the limit is at least 1. */
  private forgetOldest(): void {
    const [subjectId] = [...this.entries].reduce((oldest, entry) => entry[1].lastSeenAtMs < oldest[1].lastSeenAtMs ? entry : oldest)
    this.entries.delete(subjectId)
  }

  /**
   * Store everyone's current time, which also restarts everyone's interval, so each person causes at most one write
   * per interval. That is no bound for the whole Host: a hundred people returning one after another after a pause
   * cause a hundred writes. Runs on the admission path, so it never throws.
   */
  private save(nowMs: number): void {
    if (this.failedAtMs !== undefined && Math.abs(nowMs - this.failedAtMs) < RETRY_INTERVAL_MS) return
    try {
      this.file.write({ since: this.since, seen: new Map([...this.entries].map(([id, entry]) => [id, entry.lastSeenAtMs])) })
    } catch (error) {
      if (this.failedAtMs === undefined) {
        this.logger.warn(`workain-identity: cannot write the last-seen file (${codeOf(error)}); times are kept in memory only until a write succeeds`)
      }
      this.failedAtMs = nowMs
      return
    }
    this.failedAtMs = undefined
    for (const entry of this.entries.values()) entry.savedAtMs = entry.lastSeenAtMs
  }
}

/** A last-seen time as it may be used at `nowMs`; `undefined` when it is too far ahead to mean anything. */
function believed(timeMs: number, nowMs: number): number | undefined {
  return timeMs - nowMs > CLOCK_STEP_MS ? undefined : Math.min(timeMs, nowMs)
}
