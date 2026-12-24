/** The decision about a new Session's directory, taken before anything creates that directory. */

import type { Context } from '@deepseek-ai/cordis'
import { launchRequiresTenantAdmission } from '@deepseek-ai/dsh-client-connection'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionDirectoryTarget } from './types.ts'

/** Longest wait for the plugins of a starting tenant Host. */
export const STARTUP_WAIT_MS = 30_000

/** Wait until the Loader has no pending plugin, or until the limit passes. */
async function startupSettled(ctx: Context, limitMs: number): Promise<void> {
  const loader = ctx.get('loader') as { await(): Promise<void> } | undefined
  if (loader === undefined) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, limitMs) })
  try {
    await Promise.race([loader.await(), limit])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Ask the mounted policies about one directory and reject when a Session may not use it.
 *
 * A Host launched for tenants needs an answer: without one it waits once for its plugins to start, because an overdue
 * task can arrive before the policy does, and then refuses. Any other Host creates the Session when nobody answers.
 * @param ctx - Host Context the policies listen on.
 * @param target - resolved directory and the Host's default directory.
 * @param options - launch kind and wait limit, replaceable by tests.
 */
export async function admitSessionDirectory(
  ctx: Context,
  target: SessionDirectoryTarget,
  options: { readonly tenantHost?: boolean; readonly waitMs?: number } = {},
): Promise<void> {
  const ask = () => ctx.waterfall('api-session/admit-directory', target, () => Promise.resolve(undefined))
  const tenantHost = options.tenantHost ?? launchRequiresTenantAdmission()
  let decision = await ask()
  if (decision === undefined && tenantHost) {
    await startupSettled(ctx, options.waitMs ?? STARTUP_WAIT_MS)
    decision = await ask()
  }
  if (decision === 'admit' || decision === undefined && !tenantHost) return
  throw decision === 'refuse'
    ? new RemoteError('session/directory-refused', 'this Host does not allow a session in that folder; choose a workspace', { reason: 'refused' })
    : new RemoteError('session/directory-refused', 'this Host cannot check the session\'s folder yet; try again', { reason: 'undecided' })
}
