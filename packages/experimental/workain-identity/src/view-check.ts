/**
 * The question this Host asks harness-control before it shows anything in a view, and the check of the answer.
 *
 * The contract is harness-control's `docs/view-as-user-api.md`: `POST <hc>/api/internal/views/check` asks about one
 * object, signed with the launch key like a usage record but for a purpose of its own:
 *
 * ```
 * msg = "workain-view-check/v1\n" + ws + "\n" + hgen + "\n" + ts + "\n" + hex(sha256(body))
 * X-Workain-Host-Auth: v1.<ws>.<hgen>.<ts>.<b64url_nopad(HMAC-SHA256(key, msg))>
 * ```
 *
 * A yes is `200 {"yes": "v1.<P>.<b64url_nopad(HMAC-SHA256(key, "workain-view-yes/v1\n" + P))>"}`. `P` repeats the
 * view, the admin, the person, the object, the Host's organization and launch, and the random value of the question.
 * A yes that was given before, for another object, or to another Host therefore says nothing here.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/view-check
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { HostKey } from './assertion.ts'
import type { ViewPrincipal } from './view-principal.ts'

/** Path of the check under the harness-control base URL. */
export const VIEW_CHECK_PATH = '/api/internal/views/check'
/** The header that carries the signature of the question. */
export const VIEW_AUTH_HEADER = 'x-workain-host-auth'
const QUESTION_PREFIX = 'workain-view-check/v1\n'
const YES_PREFIX = 'workain-view-yes/v1\n'

/** What a view is asked about: the names of its sessions, the content of one session, or one search. */
export type ViewObject =
  | { readonly kind: 'list'; readonly id: null }
  | { readonly kind: 'session' | 'search'; readonly id: string }

/** A verified yes. */
export interface ViewYes {
  /** How long it is valid from the moment it was given, in seconds. */
  readonly seconds: number
  /** When the view closes unless the admin confirms it, in Unix seconds. */
  readonly confirmBy: number
  /** For `list` and `search`: the sessions of the view, the newest ones. */
  readonly sessions: readonly string[]
}

/**
 * One answer: a verified yes; `no` when harness-control refused the view or the object; `undefined` when there is no
 * usable answer. Only the first one opens anything.
 */
export type ViewAnswer = ViewYes | 'no' | undefined

/** Asks about one object of one view. It never rejects. */
export type ViewCheck = (view: ViewPrincipal, object: ViewObject) => Promise<ViewAnswer>

const yesSchema = z.object({
  v: z.literal(1),
  ws: z.number(),
  hgen: z.number(),
  nonce: z.string(),
  view: z.string(),
  admin: z.number(),
  person: z.number(),
  object: z.object({ kind: z.string(), id: z.string().nullable() }),
  iat: z.number().int(),
  exp: z.number().int(),
  confirm_by: z.number().int(),
  sessions: z.array(z.string()).optional(),
})

/** Statuses that say no to this question, as opposed to "could not be answered". */
const REFUSED: ReadonlySet<number> = new Set([403, 404, 409])

/**
 * Sign one question.
 * @param key - this launch's key.
 * @param body - the exact text that is sent.
 * @param seconds - Unix seconds.
 * @param prefix - what the signature is for; one made for another purpose is refused.
 * @returns the value of {@link VIEW_AUTH_HEADER}.
 */
export function signQuestion(key: HostKey, body: string, seconds: number, prefix = QUESTION_PREFIX): string {
  const ws = Number(key.organizationId)
  const message = `${prefix}${ws}\n${key.generation}\n${seconds}\n${createHash('sha256').update(body).digest('hex')}`
  return `v1.${ws}.${key.generation}.${seconds}.${createHmac('sha256', key.key).update(message).digest('base64url')}`
}

/**
 * Read a yes that this launch's key signed.
 * @param key - this launch's key.
 * @param text - the `yes` of the answer.
 * @param prefix - what the yes must have been signed for.
 * @returns its payload, not yet compared with any question; `undefined` when the signature is not valid.
 */
export function openYes(key: HostKey, text: string, prefix = YES_PREFIX): unknown {
  const [version, segment = '', mac = '', ...more] = text.split('.')
  if (version !== 'v1' || more.length > 0) return undefined
  const expected = Buffer.from(createHmac('sha256', key.key).update(prefix + segment).digest('base64url'))
  const given = Buffer.from(mac)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
}

/** Everything the check needs from outside. */
export interface ViewCheckOptions {
  /** harness-control base URL, without the path. */
  readonly baseUrl: string
  readonly hostKey: HostKey
  /** Longest time one question may take, in milliseconds. */
  readonly timeoutMs: number
  /** Ends every open question. */
  readonly signal: AbortSignal
  /** Told why there was no yes; never with a name, a searched text, or a session. */
  readonly onRefusal: (cause: string) => void
}

/**
 * @param options - see {@link ViewCheckOptions}.
 * @returns the check for one Host launch.
 */
export function viewCheck({ baseUrl, hostKey, timeoutMs, signal, onRefusal }: ViewCheckOptions): ViewCheck {
  // Appended, not resolved: a base URL may carry a path prefix.
  const url = `${baseUrl.replace(/\/+$/u, '')}${VIEW_CHECK_PATH}`
  const unusable = (cause: string): undefined => { onRefusal(cause) }
  return async ({ viewId, adminId, personId }, object) => {
    const asked = { v: 1, nonce: randomBytes(24).toString('base64url'), view: viewId, admin: Number(adminId), person: Number(personId) }
    const body = JSON.stringify({ ...asked, object })
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [VIEW_AUTH_HEADER]: signQuestion(hostKey, body, Math.floor(Date.now() / 1000)) },
        body,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      })
      const text = await response.text()
      if (response.status !== 200) {
        onRefusal(`HTTP ${response.status}`)
        return REFUSED.has(response.status) ? 'no' : undefined
      }
      const payload = openYes(hostKey, z.object({ yes: z.string() }).parse(JSON.parse(text)).yes)
      if (payload === undefined) return unusable('the answer is not signed for this Host launch')
      const yes = yesSchema.parse(payload)
      const expected = { ...asked, ws: Number(hostKey.organizationId), hgen: hostKey.generation }
      const other = Object.entries(expected).some(([field, value]) => yes[field as keyof typeof expected] !== value)
      if (other || yes.object.kind !== object.kind || yes.object.id !== object.id) return unusable('the answer is for another question')
      return { seconds: yes.exp - yes.iat, confirmBy: yes.confirm_by, sessions: yes.sessions ?? [] }
    } catch (error) {
      // The message of a parser quotes what it read, so only the name is told.
      return unusable(error instanceof Error ? error.name : 'unknown')
    }
  }
}
