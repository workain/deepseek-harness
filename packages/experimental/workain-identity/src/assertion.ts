/**
 * The harness-control identity assertion and the per-launch Host key it is signed with.
 *
 * The gateway mints, per request, `"v1." + b64url(payload JSON) + "." + b64url(HMAC-SHA256(K, segment))`
 * where `segment` is the ASCII base64url payload text and `K` is this Host launch's key. The key file
 * the gateway writes before starting the Host names the same launch: its organization (`ws`) and
 * launch generation (`hgen`). An assertion is accepted only for that organization and generation and
 * only inside its own lifetime.
 *
 * Everything here is pure: the verifier takes the clock as an argument and never touches the file
 * system, so each refusal is testable without a Host.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/assertion
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { ViewPrincipal } from './view-principal.ts'

/** The assertion's version prefix; any other prefix is malformed. */
export const ASSERTION_VERSION = 'v1'

/** Longest lifetime (`exp - iat`) an assertion may claim, in seconds. The gateway mints 60. */
export const MAX_LIFETIME_SECONDS = 60

/** Tolerated difference between the gateway's clock and the Host's for `iat`, in seconds. */
export const CLOCK_SKEW_SECONDS = 5

/** Shortest accepted key, in bytes; HMAC-SHA256 keys shorter than the digest weaken it. */
export const MIN_KEY_BYTES = 32

const BASE64URL = /^[A-Za-z0-9_-]+$/

/** Organization ids cross the wire as a number or a decimal string; compared as decimal strings. */
const organizationId = z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]).transform(String)

/** The key file `DSH_HOME/.workain/identity.key`, written by the gateway before each launch. */
const keyFileSchema = z.object({
  v: z.literal(1),
  ws: organizationId,
  hgen: z.number().int().nonnegative(),
  key: z.string().regex(BASE64URL),
}).strict()

const payloadSchema = z.object({
  uid: z.number().int().nonnegative(),
  username: z.string().min(1),
  ws: organizationId,
  role: z.enum(['admin', 'member', 'view-as']),
  iat: z.number().int(),
  exp: z.number().int(),
  hgen: z.number().int().nonnegative(),
  ephemeral: z.boolean().optional(),
  // `expires` is not read: the view may have been confirmed since, and only harness-control's yes says until when it is open.
  view: z.object({
    id: z.string().regex(BASE64URL).max(200),
    person: z.number().int().positive(),
    expires: z.number().int(),
  }).strict().optional(),
})

/** One Host launch's verification material. */
export interface HostKey {
  /** The organization this Host serves, as a decimal string. */
  readonly organizationId: string
  /** The launch generation; an assertion for any other generation is stale. */
  readonly generation: number
  /** HMAC-SHA256 key bytes. */
  readonly key: Buffer
}

/** A verified assertion. */
export interface VerifiedAssertion {
  readonly userId: number
  readonly username: string
  readonly organizationId: string
  /** The person's membership role in this organization, as harness-control stores it. */
  readonly role: 'admin' | 'member'
  /** When the gateway minted it (`iat`), in Unix seconds; orders two assertions for one person. */
  readonly issuedAt: number
  readonly expiresAt: number
  /**
   * `true` when the gateway minted it for one request of its own making, not as a statement about the person:
   * it admits that request, and nothing about the person is remembered from it. Absent means `false`.
   */
  readonly ephemeral?: boolean | undefined
}

/** Why an assertion was refused; each value names one cause. */
export type AssertionRefusal =
  | 'missing'
  | 'malformed'
  | 'bad-mac'
  | 'expired'
  | 'not-yet-valid'
  | 'wrong-organization'
  | 'stale-generation'

/** Result of {@link verifyAssertion}. */
export type AssertionResult =
  | { readonly ok: true; readonly assertion: VerifiedAssertion }
  /** An admin who looks at a person's work: nothing here is a statement about the role of either. */
  | { readonly ok: true; readonly view: ViewPrincipal }
  | { readonly ok: false; readonly refusal: AssertionRefusal }

/**
 * Parse the key file's text.
 * @param text - the file's UTF-8 content.
 * @returns the launch's verification material.
 * @throws Error when the text is not a valid key file or the key is shorter than {@link MIN_KEY_BYTES}. Callers log
 *   it, so it carries nothing of the text: the JSON parser quotes what it could not read, and zod quotes unknown
 *   field names.
 */
export function parseHostKey(text: string): HostKey {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('workain-identity: the key file is not JSON')
  }
  const parsed = keyFileSchema.safeParse(json)
  if (!parsed.success) {
    // A path only ever names a field of the schema.
    const faults = parsed.error.issues.map(issue => `${issue.path.join('.') || 'file'}: ${issue.code}`)
    throw new Error(`workain-identity: the key file is invalid (${faults.join(', ')})`)
  }
  const key = Buffer.from(parsed.data.key, 'base64url')
  if (key.length < MIN_KEY_BYTES) {
    throw new Error(`workain-identity: the key is ${key.length} bytes; at least ${MIN_KEY_BYTES} are required`)
  }
  return { organizationId: parsed.data.ws, generation: parsed.data.hgen, key }
}

function refuse(refusal: AssertionRefusal): AssertionResult {
  return { ok: false, refusal }
}

/**
 * Verify one assertion against this launch's key.
 *
 * The MAC is checked before the payload is parsed, so an unsigned payload is never interpreted.
 * @param value - the header value; `undefined` when the header is absent or ambiguous.
 * @param hostKey - this launch's verification material.
 * @param nowSeconds - current Unix time in seconds.
 * @returns the verified assertion, or the first refusal that applies.
 */
export function verifyAssertion(value: string | undefined, hostKey: HostKey, nowSeconds: number): AssertionResult {
  if (value === undefined || value === '') return refuse('missing')
  const parts = value.split('.')
  if (parts.length !== 3 || parts[0] !== ASSERTION_VERSION) return refuse('malformed')
  const [, segment = '', mac = ''] = parts
  if (!BASE64URL.test(segment) || !BASE64URL.test(mac)) return refuse('malformed')
  const expected = createHmac('sha256', hostKey.key).update(segment, 'ascii').digest()
  const given = Buffer.from(mac, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return refuse('bad-mac')

  let json: unknown
  try {
    json = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
  } catch {
    // A signed payload that is not JSON is a minting fault; it is refused, never interpreted.
    return refuse('malformed')
  }
  const parsed = payloadSchema.safeParse(json)
  if (!parsed.success) return refuse('malformed')
  const payload = parsed.data
  const lifetime = payload.exp - payload.iat
  if (lifetime <= 0 || lifetime > MAX_LIFETIME_SECONDS) return refuse('malformed')
  if (payload.exp <= nowSeconds) return refuse('expired')
  if (payload.iat > nowSeconds + CLOCK_SKEW_SECONDS) return refuse('not-yet-valid')
  if (payload.ws !== hostKey.organizationId) return refuse('wrong-organization')
  if (payload.hgen !== hostKey.generation) return refuse('stale-generation')
  const { role, view } = payload
  if (role === 'view-as' || view !== undefined) {
    if (role !== 'view-as' || view === undefined || payload.ephemeral !== undefined) return refuse('malformed')
    return {
      ok: true,
      view: { kind: 'tenant-view', tenantId: payload.ws, viewId: view.id, adminId: String(payload.uid), personId: String(view.person) },
    }
  }
  return {
    ok: true,
    assertion: {
      userId: payload.uid,
      username: payload.username,
      organizationId: payload.ws,
      role,
      issuedAt: payload.iat,
      expiresAt: payload.exp,
      ephemeral: payload.ephemeral,
    },
  }
}
