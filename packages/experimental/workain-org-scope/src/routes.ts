/**
 * Which people may reach which exact Fetch routes on an organization Host.
 *
 * Exact Fetch routes (`connection.fetch.register`) bypass the Gateway's access decision and are
 * owner-only by default. With `workain-identity` nobody is the owner, so each route a person uses
 * must be opened here. The rule (harness-control#2268 R1): a member keeps every daily-use feature,
 * and admin-only applies to configuration and to actions that change other people's work. A path
 * granted neither by {@link CORE_ROUTE_GRANTS} nor by a mounted plugin's declaration
 * (`route-grants.ts`, harness-control#2443 S7) stays refused for everyone;
 * `workain/host-package/ROLES.md` records why for each refused route.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/routes
 */

import type { ConnectionFetchAdmission } from '@deepseek-ai/dsh-client-connection'
import { hasRole, tenantOf, type TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy/types'
import type { TenantScopeFacts } from '@deepseek-ai/dsh-experimental-tenancy'
import type { FetchRouteGrant, RouteGrantMap } from './route-grants.ts'

export type { FetchRouteGrant, RouteAudience, RouteGrantMap } from './route-grants.ts'

const READ = ['GET', 'HEAD'] as const

/** The route that serves the file named by its `path` query parameter (chat images and files). */
const FILE_ROUTE = '/api/file'

/**
 * Exact routes registered by core Host packages, shipped with the build. Every other grant is declared
 * by the plugin that owns the route (`route-grants.ts`), or for packages that cannot declare it, by the
 * vetted overlay (`vetted-routes.ts`). Core routes are in `RESERVED_NAMESPACES`, which no plugin
 * declaration may enter.
 * `view` opens a route to a view of a person's work as well; `views.ts` decides its parameters. An export is not
 * one of them: a copy would leave the record.
 */
export const CORE_ROUTE_GRANTS: RouteGrantMap = {
  // Chat: attachments, files and images, export, and what the agent changed.
  '/api/session/uploadFileBinary': { methods: ['POST'], audience: 'member', owner: 'client/file-upload' },
  '/api/file': { methods: READ, audience: 'member', owner: 'session-controller media references', view: true },
  '/api/session.export': { methods: READ, audience: 'member', owner: 'session-log-export' },
  '/api/session.markdown': { methods: READ, audience: 'member', owner: 'session-log-export' },
  '/api/present.host': { methods: ['GET'], audience: 'member', owner: 'ui-deliverables', view: true },
  '/api/changes.summary': { methods: ['GET'], audience: 'member', owner: 'ui-deliverables', view: true },
  '/api/changes.diff': { methods: ['GET'], audience: 'member', owner: 'ui-deliverables', view: true },
  // Plugin pages: configuration, admin only.
  '/api/plugin-manager/detail-file': { methods: ['GET'], audience: 'admin', owner: 'plugin-manager' },
  '/api/plugin-market/detail-file': { methods: ['GET'], audience: 'admin', owner: 'plugin-market' },
}

/**
 * The grant of one exact route.
 * @param path - the route.
 * @param plugins - the grants of the mounted plugins.
 * @returns its grant, or `undefined` when it is refused for everybody.
 */
export function routeGrantOf(path: string, plugins: RouteGrantMap): FetchRouteGrant | undefined {
  // A plugin grant never replaces a core one: plugin namespaces cannot overlap the core's.
  return Object.hasOwn(CORE_ROUTE_GRANTS, path) ? CORE_ROUTE_GRANTS[path]
    : Object.hasOwn(plugins, path) ? plugins[path] : undefined
}

/**
 * Check a person's roles against an exact route, without applying request-specific restrictions.
 * @param principal - the tenant caller.
 * @param method - the requested HTTP method.
 * @param grant - the current grant, if any.
 * @returns whether this method and audience are granted.
 */
export function allowsMethod(principal: TenantPrincipal, method: string, grant: FetchRouteGrant | undefined): boolean {
  return grant !== undefined && grant.methods.includes(method)
    && (hasRole(principal, 'tenant-admin') || (grant.audience === 'member' && hasRole(principal, 'tenant-member')))
}

/**
 * Build the exact-route admission for one organization.
 * @param facts - the organization's scope projection.
 * @param tenantId - the organization this Host serves.
 * @param nowMs - clock for the projection's freshness.
 * @param pluginGrants - the grants of the mounted plugins (`collectRouteGrants`), read per request.
 * @param admitFile - whether a Host path lies in one of the organization's workspaces (`pathAdmitted`);
 *   without it no file is served. Decides `/api/file` for members and admins alike.
 * @returns the admission to register with `connection.fetch.registerAdmission()`.
 */
export function createFetchAdmission(
  facts: TenantScopeFacts, tenantId: string, nowMs: () => number, pluginGrants: () => RouteGrantMap,
  admitFile: (path: unknown) => boolean = () => false,
): ConnectionFetchAdmission {
  return ({ path, method, url, peer }) => {
    const principal = tenantOf(peer.principal)
    if (principal?.tenantId !== tenantId) return false
    // The same fail-closed rule as the tenant policy: no fresh projection, no access.
    if (!facts.isFresh(tenantId, nowMs())) return false
    if (!allowsMethod(principal, method, routeGrantOf(path, pluginGrants()))) return false
    // The handler opens any absolute path the Host user can read, so the path is decided here, on the value
    // the handler reads. It takes the first `path`; a request naming several is refused. Its redirect to
    // the versioned URL is a new request and is decided again.
    if (path === FILE_ROUTE) {
      const paths = url.searchParams.getAll('path')
      if (paths.length !== 1 || !admitFile(paths[0])) return false
    }
    const sessionId = url.searchParams.get('sessionId')
    return sessionId === null || facts.allowsSession(tenantId, sessionId)
  }
}
