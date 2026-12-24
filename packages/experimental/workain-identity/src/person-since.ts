/**
 * Since when harness-control has known each person, from the agent policy file `agent-policy.json` that it writes
 * beside the launch key file: the latest of when they became a member, and when their Telegram link or webhook
 * entry was made.
 *
 * Nobody counts as absent from before that time. Otherwise someone added or linked today, whom this Host has never
 * seen or saw long ago, would be absent at once. Only `version` and `personSince` are read here.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/person-since
 */

import { z } from 'zod'
import { SUBJECT_ID } from './last-seen-file.ts'
import { brokenOnce, policyFile } from './policy-file.ts'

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
  const look = policyFile(path)
  const report = brokenOnce(onBroken)
  let since: ReadonlyMap<string, number> = new Map()

  const refresh = (): void => {
    const found = look()
    switch (found.kind) {
      case 'unchanged':
        return
      case 'absent':
        since = new Map()
        report.usable()
        return
      case 'unusable':
        report.broken(found.file, found.cause)
        return
      case 'read': {
        const parsed = policySchema.safeParse(found.json)
        if (!parsed.success) {
          report.broken(found.file, 'not a version 1 policy with a valid personSince')
          return
        }
        since = new Map(Object.entries(parsed.data.personSince ?? {}))
        report.usable()
        return
      }
      /* v8 ignore next 2 -- closed union. */
      default:
        found satisfies never
    }
  }

  return (subjectId) => {
    refresh()
    return since.get(subjectId)
  }
}
