/**
 * Organization scope and Host administration for a dsh Host that serves one organization.
 *
 * harness-control launches one Host per organization, so every session and workspace in this Host
 * belongs to the organization `workain-identity` admits callers for. This plugin:
 *
 * - feeds `tenantScope.put()` with every session and workspace this Host holds: at boot, when a
 *   session is created, when the workspace domain changes, and on a timer shorter than tenancy's
 *   `scopeMaxAgeMs` so the projection never ages into a refusal;
 * - contributes the {@link ORG_ADMIN_HOST_ROLE} bindings for `tenant-admin` callers.
 *
 * Every source it reads is Host-local; no control-plane call is made. When a refresh fails, the last
 * projection is kept and expires on tenancy's own clock, so a broken feeder refuses rather than
 * admits.
 *
 * @module @deepseek-ai/dsh-workain-org-scope
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RemoteAccessBinding } from '@deepseek-ai/dsh-api-remote-access/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-experimental-tenancy'
import { hasRole, type TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy/types'
import type {} from '@deepseek-ai/dsh-workain-identity'
import z from '@deepseek-ai/schemastery'
import { ORG_ADMIN_HOST_ROLE, ORG_ADMIN_SESSION_ROLE } from './roles.ts'

export { ORG_ADMIN_HOST_REFUSED, ORG_ADMIN_HOST_ROLE, ORG_ADMIN_SESSION_ROLE } from './roles.ts'

/** Deployment configuration. */
export interface Config {
  /** Interval of the full rebuild, in ms; must be shorter than tenancy's `scopeMaxAgeMs`. */
  readonly refreshMs: number
}

export const Config: z<Config> = z.object({
  refreshMs: z.natural().min(1).default(10_000),
})

/**
 * The bindings an organization admin holds beyond tenancy's own roles.
 * @param principal - the tenant caller.
 * @param sessionIds - sessions in the caller's scope.
 * @returns nothing for a member; the Host-admin role on `global` and the dynamic-plugin role on each
 *   in-scope session for an admin.
 */
export function orgAdminBindings(principal: TenantPrincipal, sessionIds: readonly string[]): readonly RemoteAccessBinding[] {
  if (!hasRole(principal, 'tenant-admin')) return []
  return [
    { role: ORG_ADMIN_HOST_ROLE, resource: { kind: 'global' } },
    // Session ids are opaque strings in the scope store; brand at this boundary, as tenancy does.
    ...sessionIds.map(id => ({ role: ORG_ADMIN_SESSION_ROLE, resource: { kind: 'session', id: id as SessionId } } as const)),
  ]
}

/**
 * Mount the organization scope feeder and the Host-admin role.
 * @param ctx - owning Host plugin Context.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const store = ctx.tenantScope
  if (config.refreshMs >= store.maxAgeMs) {
    throw new Error(`workain-org-scope: refreshMs (${config.refreshMs}) must be shorter than tenancy scopeMaxAgeMs (${store.maxAgeMs})`)
  }
  ctx.effect(() => ctx.tenantBindings.register(
    principal => orgAdminBindings(principal, store.sessionIds(principal.tenantId)),
  ), 'workain-org-scope: org admin bindings')

  const tenantId = ctx.workainIdentity.organizationId
  if (tenantId === undefined) {
    // workain-identity already refuses every request and logged why; there is no scope to feed.
    ctx.logger.warn('workain-org-scope: no organization id; the scope projection stays empty')
    return
  }

  const sessions = new Set<string>()
  let workspaces: readonly string[] = []
  const publish = (): void => {
    store.put({ tenantId, sessionIds: [...sessions], workspaceIds: workspaces, roles: {}, fetchedAtMs: Date.now() })
  }
  const readWorkspaces = (): void => {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined) return
    const list = registry.list()
    workspaces = list.map(workspace => String(workspace.id))
    for (const workspace of list) for (const id of workspace.sessionIds) sessions.add(String(id))
  }

  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() }, 'workain-org-scope: rebuild cancellation')
  let rebuilding = false
  const rebuild = async (): Promise<void> => {
    if (rebuilding) return
    rebuilding = true
    try {
      const query = ctx.get('sessionQuery')
      if (query !== undefined) {
        for (const record of await query.listSessions(lifetime.signal)) sessions.add(String(record.header.id))
      }
      readWorkspaces()
      publish()
    } catch (error) {
      if (lifetime.signal.aborted) return
      ctx.logger.warn('workain-org-scope: rebuilding the scope projection failed; the previous one expires on its own clock')
      ctx.logger.warn(error)
    } finally {
      rebuilding = false
    }
  }

  ctx.on('session/created', (session) => {
    sessions.add(String(session.id))
    publish()
  })
  ctx.on('domain/changed', (change) => {
    if (change.domain !== 'workspace') return
    readWorkspaces()
    publish()
  })
  ctx.effect(() => {
    const timer = setInterval(() => { void rebuild() }, config.refreshMs)
    return () => { clearInterval(timer) }
  }, 'workain-org-scope: refresh timer')
  void rebuild()
}

export const name = 'workain-org-scope'
export const inject = ['tenantScope', 'tenantBindings', 'workainIdentity']
