/**
 * Request signing for harness-control's usage ingest (`usage-turns/1`), with the Host's EXISTING
 * per-launch key (`DSH_HOME/.workain/identity.key`, the key workain-identity verifies assertions
 * with). No new secret is introduced.
 *
 * ```
 * msg = "workain-usage-ingest/v1\n" + ws + "\n" + hgen + "\n" + ts + "\n" + hex(sha256(body))
 * X-Workain-Host-Auth: v1.<ws>.<hgen>.<ts>.<b64url_nopad(HMAC-SHA256(key, msg))>
 * ```
 *
 * The message prefix contains newlines, which a base64url assertion segment never does, so a usage
 * signature can never be replayed as an identity assertion or the other way round.
 *
 * @module @deepseek-ai/dsh-workain-usage-emitter/src/signer
 */

import { createHash, createHmac } from 'node:crypto'
import type { HostKey } from '@deepseek-ai/dsh-workain-identity'

/** The request header carrying the signature. */
export const HOST_AUTH_HEADER = 'x-workain-host-auth'

/** Domain-separation prefix of the signed message. */
export const SIGNING_DOMAIN = 'workain-usage-ingest/v1'

/**
 * Sign one request body.
 * @param hostKey - this launch's key.
 * @param body - the exact bytes that will be sent.
 * @param nowSeconds - Unix seconds.
 * @returns the `X-Workain-Host-Auth` header value.
 */
export function signUsageRequest(hostKey: HostKey, body: Uint8Array | string, nowSeconds: number): string {
  const ts = Math.floor(nowSeconds)
  // hc requires canonical decimal integers; the key file may spell the organization as a string.
  const ws = BigInt(hostKey.organizationId).toString()
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const message = `${SIGNING_DOMAIN}\n${ws}\n${hostKey.generation}\n${ts}\n${bodyHash}`
  const mac = createHmac('sha256', hostKey.key).update(message, 'ascii').digest('base64url')
  return `v1.${ws}.${hostKey.generation}.${ts}.${mac}`
}
