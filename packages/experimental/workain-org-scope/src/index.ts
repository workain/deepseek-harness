/**
 * Organization scope and Host administration for a dsh Host that serves one organization.
 *
 * harness-control launches one Host per organization, so every session and workspace in this Host
 * belongs to the organization `workain-identity` admits callers for. This plugin:
 *
 * - feeds `tenantScope.put()` with every session and workspace this Host holds: at boot, when a
 *   session is created, when the workspace domain changes, and on a timer shorter than tenancy's
 *   `scopeMaxAgeMs` so the projection never ages into a refusal;
 * - contributes the organization roles through `ctx.tenantBindings`: daily-use plugin actions for
 *   members and admins, and {@link ORG_ADMIN_HOST_ROLE} with the admin plugin actions for admins;
 * - registers the exact-route admission (`routes.ts`), which opens the Fetch routes people use.
 *
 * Every source it reads is Host-local; no control-plane call is made. When a refresh fails, the last
 * projection is kept and expires on tenancy's own clock, so a broken feeder refuses rather than
 * admits.
 *
 * @module @deepseek-ai/dsh-workain-org-scope
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RemoteAccessBinding } from '@deepseek-ai/dsh-api-remote-access/types'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { workspaceDomainSpec, workspaceDomainState, workspaceRecord } from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-experimental-tenancy'
import { hasRole, type TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy/types'
import type {} from '@deepseek-ai/dsh-workain-identity'
import z from '@deepseek-ai/schemastery'
import { createFetchAdmission } from './routes.ts'
import {
  ORG_ADMIN_HOST_ROLE,
  ORG_ADMIN_PLUGIN_ROLE,
  ORG_ADMIN_SESSION_ROLE,
  ORG_MEMBER_FILES_ROLE,
  ORG_MEMBER_PLUGIN_ROLE,
  ORG_MEMBER_PLUGIN_SESSION_ROLE,
  ORG_MEMBER_SESSION_ROLE,
} from './roles.ts'
import { fileCallContained, type Realpath } from './files.ts'

export {
  ORG_ADMIN_HOST_REFUSED,
  ORG_ADMIN_HOST_ROLE,
  ORG_ADMIN_PLUGIN_ROLE,
  ORG_ADMIN_SESSION_ROLE,
  ORG_MEMBER_PLUGIN_ROLE,
  ORG_MEMBER_FILES_ROLE,
  ORG_MEMBER_PLUGIN_SESSION_ROLE,
  ORG_MEMBER_SESSION_ROLE,
  ORG_TENANT_UI_REFUSED,
} from './roles.ts'
export { containedIn, fileCallContained, hostTarget, type Realpath } from './files.ts'
export { FETCH_ROUTE_GRANTS, createFetchAdmission, type FetchRouteGrant, type RouteAudience } from './routes.ts'

/** Deployment configuration. */
export interface Config {
  /** Interval of the full rebuild, in ms; must be shorter than tenancy's `scopeMaxAgeMs`. */
  readonly refreshMs: number
}

export const Config: z<Config> = z.object({
  refreshMs: z.natural().min(1).default(10_000),
})

/**
 * The bindings a tenant caller holds beyond tenancy's own roles.
 * @param principal - the tenant caller.
 * @param sessionIds - sessions in the caller's scope.
 * @returns for a member, the daily-use plugin roles; for an admin, those plus the Host-admin and
 *   admin plugin roles; nothing for any other role.
 */
export function orgBindings(
  principal: TenantPrincipal,
  sessionIds: readonly string[],
  rootOf: (sessionId: string) => string | undefined = () => undefined,
  realpath?: Realpath,
): readonly RemoteAccessBinding[] {
  const admin = hasRole(principal, 'tenant-admin')
  if (!admin && !hasRole(principal, 'tenant-member')) return []
  // Session ids are opaque strings in the scope store; brand at this boundary, as tenancy does.
  const sessions = sessionIds.map(id => ({ kind: 'session', id: id as SessionId } as const))
  const bindings: RemoteAccessBinding[] = [
    { role: ORG_MEMBER_PLUGIN_ROLE, resource: { kind: 'global' } },
    ...sessions.map(resource => ({ role: ORG_MEMBER_PLUGIN_SESSION_ROLE, resource })),
    ...sessions.map(resource => ({ role: ORG_MEMBER_SESSION_ROLE, resource })),
    // harness-control#2270: file reads only inside the session's own workspace root (files.ts).
    ...sessions.map(resource => ({
      role: ORG_MEMBER_FILES_ROLE,
      resource,
      condition: ({ action, args }: { readonly action: string; readonly args?: Readonly<Record<string, unknown>> }) =>
        fileCallContained(action, args, rootOf(resource.id), realpath)
          ? { kind: 'allow' as const }
          : { kind: 'deny' as const, reason: 'tenant-path-outside-workspace' },
    })),
  ]
  if (admin) {
    bindings.push(
      { role: ORG_ADMIN_HOST_ROLE, resource: { kind: 'global' } },
      { role: ORG_ADMIN_PLUGIN_ROLE, resource: { kind: 'global' } },
      ...sessions.map(resource => ({ role: ORG_ADMIN_SESSION_ROLE, resource })),
    )
  }
  return bindings
}

/**
 * The root a tenant's file reads are contained in: the path of the workspace holding the session.
 *
 * The Host resolves file paths against the session's header `cwd` (the `workspaceFileScope` lookup).
 * The two are equal for every session `session/create { workspaceId }` and `session/fork` make; when
 * a live session's `cwd` is known and differs, the check would be deciding about a different tree
 * than the Host reads, so no root is returned and every file read is refused (ROAST R1 hardening).
 * @param ctx - owning Host plugin Context.
 * @param sessionId - the session the call names.
 * @returns the workspace path, or `undefined` to refuse.
 */
function fileRootOf(ctx: Context, sessionId: string): string | undefined {
  const root = ctx.get('workspaceRegistry')?.list().find(workspace => workspace.sessionIds.includes(sessionId as SessionId))?.path
  if (root === undefined) return undefined
  const cwd = ctx.get('sessions')?.get(sessionId as SessionId)?.header.cwd
  return cwd === undefined || cwd === root ? root : undefined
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
    principal => orgBindings(principal, store.sessionIds(principal.tenantId), sessionId => fileRootOf(ctx, sessionId)),
  ), 'workain-org-scope: organization role bindings')

  const tenantId = ctx.workainIdentity.organizationId
  if (tenantId === undefined) {
    // workain-identity already refuses every request and logged why; there is no scope to feed.
    ctx.logger.warn('workain-org-scope: no organization id; the scope projection stays empty')
    return
  }

  ctx.inject(['connection'], (scope) => {
    scope.effect(() => scope.connection.fetch.registerAdmission(
      createFetchAdmission(store, tenantId, () => Date.now()),
    ), 'workain-org-scope: exact-route admission')
  })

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
  // The workspace domain emits during the registry's write, before `workspaceRegistry.list()`
  // reflects it, so the scope is taken from the event's committed snapshot instead. The domain
  // validated the value before the write, as `workspace-controller`'s feed also relies on.
  ctx.on('domain/changed', (change) => {
    if (change.domain !== workspaceDomainSpec.name || change.operation !== 'put') return
    if (change.table === '') {
      workspaces = workspaceDomainState.parse(change.value).workspaceIds.map(String)
    } else {
      for (const id of workspaceRecord.parse(change.value).sessionIds) sessions.add(String(id))
    }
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
