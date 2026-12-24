/**
 * Ends the Peers of people who lost access or got another role (harness-control#2947).
 *
 * An assertion is checked when a request arrives, so a WebSocket opened by one would keep its role for as long as
 * it stays open. This class remembers what each Peer was admitted with and compares it with what the Host learns
 * later: the members list harness-control writes, and newer assertions.
 *
 * **Which of the two is newer decides.** harness-control signs only for a current member, with their current role.
 * So an assertion issued after the list was written wins, and somebody added a moment ago is not refused because
 * the Host still holds an older list. A list written after the assertion wins over it, also for a new request: the
 * front door reuses an assertion for up to 60 seconds, and a removed person must not come back with it.
 *
 * A list can be written just after an assertion and still have been put together just before it. So when the two
 * are close, the list counts only once it has stood for `settleMs`; by then a newer one has replaced it.
 *
 * A list only takes away. Nobody gets a higher role from it than their assertion names.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/access
 */

import type { VerifiedAssertion } from './assertion.ts'
import type { Members } from './members.ts'

/** Why Peers were ended: the person lost access or got another role, or nothing confirmed their access in time. */
export type EndCause = 'changed' | 'unconfirmed'

/** Timing of {@link Access}, in milliseconds. */
export interface AccessTimes {
  /** How long a list written close to an assertion must stand before it counts against it. */
  readonly settleMs: number
  /** How long a Peer lasts without a new assertion. */
  readonly maxUnconfirmedMs: number
}

/** The clocks {@link Access} reads, in milliseconds. */
export interface AccessClock {
  /** Unix time; compared with when a list was written and an assertion was issued. */
  now(): number
  /** Time that only moves forward, so a corrected clock never prolongs a Peer. */
  elapsed(): number
}

type Role = VerifiedAssertion['role']

/** When one assertion was issued, in Unix milliseconds. */
interface Issue {
  /** By harness-control's clock; orders assertions among themselves. */
  readonly atMs: number
  /**
   * The same, but never later than its arrival by the Host clock; compared with when a list was written. With
   * harness-control's clock ahead, an assertion would otherwise look newer than a list written after it.
   */
  readonly byHostClockMs: number
}

interface Admitted {
  readonly subjectId: string
  readonly role: Role
  /** The newest assertion about the person; `undefined` while there were only ephemeral ones. */
  newest: Issue | undefined
  /** {@link AccessClock.elapsed} at the newest assertion. */
  confirmedAt: number
}

const RANK: Readonly<Record<Role, number>> = { member: 1, admin: 2 }

/** What each Peer of one organization was admitted with; see the module comment. */
export class Access {
  /** By Peer key. */
  private readonly admitted = new Map<string, Admitted>()
  private list: Members | undefined
  private listSeenAt = 0

  /**
   * @param members - the current members list, or `undefined` while the Host never had a usable one.
   * @param peerKeyOf - the Peer key of one person in one role.
   * @param end - ends the Peers with these keys.
   * @param times - see {@link AccessTimes}.
   * @param clock - see {@link AccessClock}.
   */
  constructor(
    private readonly members: () => Members | undefined,
    private readonly peerKeyOf: (subjectId: string, role: Role) => string,
    private readonly end: (peerKeys: ReadonlySet<string>, cause: EndCause) => void,
    private readonly times: AccessTimes,
    private readonly clock: AccessClock,
  ) {}

  /**
   * Decide a request whose assertion was verified, and remember what it is admitted with.
   *
   * An ephemeral assertion says nothing about the person, so it is admitted as it is.
   * @param assertion - the verified assertion.
   * @returns the role to admit the request with, never above the assertion's, or `undefined` to refuse it.
   */
  admit(assertion: VerifiedAssertion): Role | undefined {
    const subjectId = String(assertion.userId)
    if (assertion.ephemeral === true) {
      this.remember(subjectId, assertion.role, undefined)
      return assertion.role
    }
    const atMs = assertion.issuedAt * 1000
    const issue: Issue = { atMs, byHostClockMs: Math.min(atMs, this.clock.now()) }
    const allowed = this.allowed(this.current(), subjectId, assertion.role, issue)
    if (allowed === undefined) return undefined
    const asMember = this.admitted.get(this.peerKeyOf(subjectId, 'member'))?.newest
    const role = asMember !== undefined && asMember.atMs > atMs ? 'member' : allowed
    this.remember(subjectId, role, issue)

    const otherKey = this.peerKeyOf(subjectId, role === 'admin' ? 'member' : 'admin')
    const other = this.admitted.get(otherKey)?.newest
    if (other !== undefined && other.atMs < atMs) this.endAll([otherKey], 'changed')
    return role
  }

  /** End every Peer that a later list contradicts or that no assertion has confirmed for too long. */
  check(): void {
    const list = this.current()
    const changed: string[] = []
    const unconfirmed: string[] = []
    for (const [key, { subjectId, role, newest, confirmedAt }] of this.admitted) {
      if (newest !== undefined && this.allowed(list, subjectId, role, newest) !== role) changed.push(key)
      else if (this.clock.elapsed() - confirmedAt >= this.times.maxUnconfirmedMs) unconfirmed.push(key)
    }
    this.endAll(changed, 'changed')
    this.endAll(unconfirmed, 'unconfirmed')
  }

  private remember(subjectId: string, role: Role, issue: Issue | undefined): void {
    const key = this.peerKeyOf(subjectId, role)
    const known = this.admitted.get(key)
    if (known === undefined) {
      this.admitted.set(key, { subjectId, role, newest: issue, confirmedAt: this.clock.elapsed() })
      return
    }
    // An ephemeral assertion confirms nothing about a person who is known.
    if (issue === undefined && known.newest !== undefined) return
    if (issue !== undefined && (known.newest === undefined || issue.atMs > known.newest.atMs)) known.newest = issue
    known.confirmedAt = this.clock.elapsed()
  }

  private current(): Members | undefined {
    const list = this.members()
    if (list !== this.list) {
      this.list = list
      this.listSeenAt = this.clock.elapsed()
    }
    return list
  }

  /** `role`, or the lower one that the list leaves the person, or `undefined` when it leaves them none. */
  private allowed(list: Members | undefined, subjectId: string, role: Role, { byHostClockMs }: Issue): Role | undefined {
    if (list === undefined || byHostClockMs >= list.writtenAtMs) return role
    const listed = list.roleOf(subjectId)
    if (listed !== undefined && RANK[listed] >= RANK[role]) return role
    const settled = list.writtenAtMs - byHostClockMs > this.times.settleMs
      || this.clock.now() - list.writtenAtMs >= this.times.settleMs
      || this.clock.elapsed() - this.listSeenAt >= this.times.settleMs
    return settled ? listed : role
  }

  private endAll(peerKeys: readonly string[], cause: EndCause): void {
    if (peerKeys.length === 0) return
    for (const key of peerKeys) this.admitted.delete(key)
    this.end(new Set(peerKeys), cause)
  }
}
