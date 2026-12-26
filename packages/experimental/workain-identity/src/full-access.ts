/**
 * The question this Host asks harness-control before a session starts with full access, and the check of the answer.
 *
 * The contract is harness-control's `docs/full-access-api.md`. `POST <hc>/api/internal/full-access/starts` names the
 * person who turned the mode on, the session, and for a child agent its parent, signed like the question about a view
 * (`view-check.ts`) under a purpose of its own.
 * harness-control writes its audit record before it says yes. The yes repeats the question with its random value and
 * names the Host's organization and launch, so one that was given before, for another session or person, or to another
 * Host says nothing here.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/full-access
 */

import { randomBytes } from 'node:crypto'
import type { FullAccessAuthority } from '@deepseek-ai/dsh-sandbox'
import { z } from 'zod'
import { openYes, signQuestion, VIEW_AUTH_HEADER, type ViewCheckOptions } from './view-check.ts'

/** Path of the question under the harness-control base URL. */
export const FULL_ACCESS_PATH = '/api/internal/full-access/starts'
/** What the question is signed for. */
export const FULL_ACCESS_QUESTION = 'workain-full-access-start/v1\n'
/** What the yes is signed for. */
export const FULL_ACCESS_YES = 'workain-full-access-yes/v1\n'

const yesSchema = z.object({
  v: z.literal(1), ws: z.number(), hgen: z.number(), nonce: z.string(),
  person: z.number(), session: z.string(), start: z.string(), parent: z.string().nullable(),
})

/**
 * @param options - as for a view; `onRefusal` is told why there was no yes.
 * @returns the authority for one Host launch.
 */
export function fullAccessAuthority({ baseUrl, hostKey, timeoutMs, signal, onRefusal }: ViewCheckOptions): FullAccessAuthority {
  // Appended, not resolved: a base URL may carry a path prefix.
  const url = `${baseUrl.replace(/\/+$/u, '')}${FULL_ACCESS_PATH}`
  const no = (cause: string): false => {
    onRefusal(cause)
    return false
  }
  return {
    async request({ subjectId, sessionId }, start) {
      const asked = {
        v: 1, nonce: randomBytes(24).toString('base64url'), person: Number(subjectId), session: sessionId,
        start: start.kind, parent: start.kind === 'child' ? start.parentSessionId : null,
      }
      const body = JSON.stringify(asked)
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [VIEW_AUTH_HEADER]: signQuestion(hostKey, body, Math.floor(Date.now() / 1000), FULL_ACCESS_QUESTION),
          },
          body,
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        })
        const text = await response.text()
        if (response.status !== 200) return no(`HTTP ${response.status}`)
        const payload = openYes(hostKey, z.object({ yes: z.string() }).parse(JSON.parse(text)).yes, FULL_ACCESS_YES)
        if (payload === undefined) return no('the answer is not signed for this Host launch')
        const yes = yesSchema.parse(payload)
        const expected = { ...asked, ws: Number(hostKey.organizationId), hgen: hostKey.generation }
        const other = Object.entries(expected).some(([field, value]) => yes[field as keyof typeof expected] !== value)
        return other ? no('the answer is for another question') : true
      } catch (error) {
        // The message of a parser quotes what it read, so only the name is told.
        return no(error instanceof Error ? error.name : 'unknown')
      }
    },
  }
}
