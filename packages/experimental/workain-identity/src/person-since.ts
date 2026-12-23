/**
 * Since when harness-control has known each person, from the agent policy file `agent-policy.json` that it writes
 * beside the launch key file: the latest of when they became a member, and when their Telegram link or webhook
 * entry was made.
 *
 * Nobody counts as absent from before that time. Otherwise someone added or linked today, whom this Host has never
 * seen or saw long ago, would be absent at once. Only `version` and `personSince` are read here; the rest of the file belongs to other plugins.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/person-since
 */

import { readFileSync, statSync } from 'node:fs'
import { z } from 'zod'
import { codeOf, SUBJECT_ID } from './last-seen-file.ts'

/** The file's name; it lives in the key file's directory, `DSH_HOME/.workain`. */
export const POLICY_FILE = 'agent-policy.json'

/** Largest policy file read, in bytes. */
export const MAX_POLICY_BYTES = 4 * 1024 * 1024

const policySchema = z.object({
  version: z.literal(1),
  personSince: z.record(z.string().regex(SUBJECT_ID), z.number().int().nonnegative()).optional(),
})

/**
 * Look up one person's time, re-reading the file only when its identity changes.
 * @param path - absolute path of the policy file.
 * @param onBroken - told why the file is not used, once for each broken file and cause, however often it is looked up;
 *   the cause never quotes the file.
 * @returns a lookup by user id, in Unix milliseconds. Without the file, the map or the entry it answers
 *   `undefined`; while the file is broken it keeps answering from the last good one. It never throws.
 */
export function personSinceReader(path: string, onBroken: (cause: string) => void): (subjectId: string) => number | undefined {
  let identity = 'absent'
  let since: ReadonlyMap<string, number> = new Map()
  let reported: string | undefined

  const broken = (file: string, cause: string): void => {
    const report = `${file} ${cause}`
    if (report !== reported) onBroken(cause)
    reported = report
  }

  const refresh = (): void => {
    let next: string
    let size: number
    try {
      const stat = statSync(path)
      next = `${stat.ino}:${stat.size}:${stat.mtimeMs}`
      size = stat.size
    } catch (error) {
      const code = codeOf(error)
      next = code === 'ENOENT' ? 'absent' : `error:${code}`
      if (next === identity) return
      identity = next
      if (code === 'ENOENT') {
        since = new Map()
        reported = undefined
      } else {
        broken(next, `unreadable (${code})`)
      }
      return
    }
    if (next === identity) return
    identity = next
    if (size > MAX_POLICY_BYTES) {
      broken(next, `over ${MAX_POLICY_BYTES} bytes`)
      return
    }
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      // It may have been replaced between the two calls: read again on the next lookup.
      identity = `error:${codeOf(error)}`
      broken(next, `unreadable (${codeOf(error)})`)
      return
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      broken(next, 'not JSON')
      return
    }
    const parsed = policySchema.safeParse(json)
    if (!parsed.success) {
      broken(next, 'not a version 1 policy with a valid personSince')
      return
    }
    since = new Map(Object.entries(parsed.data.personSince ?? {}))
    reported = undefined
  }

  return (subjectId) => {
    refresh()
    return since.get(subjectId)
  }
}
