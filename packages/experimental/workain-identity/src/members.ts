/**
 * Who is a member of this organization, and as what, from `members` in the agent policy file. It is how the Host
 * learns that somebody was removed or got another role while their connection is open.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/members
 */

import { z } from 'zod'
import type { VerifiedAssertion } from './assertion.ts'
import { SUBJECT_ID } from './last-seen-file.ts'
import { brokenOnce, policyFile } from './policy-file.ts'

// A role this build does not know must not make the whole list unusable: that would keep everybody connected.
const membersSchema = z.object({
  version: z.literal(1),
  members: z.record(z.string().regex(SUBJECT_ID), z.string()),
})

/** The members as of one version of the file. */
export interface Members {
  /** When harness-control wrote that version, in Unix milliseconds. */
  readonly writtenAtMs: number
  /**
   * @param subjectId - the harness-control user id.
   * @returns their role, or `undefined` for somebody who is no member or whose role this build cannot admit.
   */
  roleOf(subjectId: string): VerifiedAssertion['role'] | undefined
}

/**
 * Read the members, again whenever the file changes.
 * @param path - absolute path of the policy file.
 * @param onBroken - told why the file is not used, once for each broken file and cause.
 * @returns a lookup of the last good list, which stays in use while the file is missing or broken; `undefined`
 *   until there was one. The same version is returned as the same object. It never throws.
 */
export function membersReader(path: string, onBroken: (cause: string) => void): () => Members | undefined {
  const look = policyFile(path)
  const report = brokenOnce(onBroken)
  let members: Members | undefined
  return () => {
    const found = look()
    if (found.kind === 'unusable') report.broken(found.file, found.cause)
    if (found.kind === 'absent') report.usable()
    if (found.kind !== 'read') return members
    const parsed = membersSchema.safeParse(found.json)
    if (!parsed.success) {
      report.broken(found.file, 'not a version 1 policy with valid members')
      return members
    }
    report.usable()
    const roles = new Map(Object.entries(parsed.data.members))
    members = {
      writtenAtMs: found.writtenAtMs,
      roleOf: (subjectId) => {
        const role = roles.get(subjectId)
        return role === 'admin' || role === 'member' ? role : undefined
      },
    }
    return members
  }
}
