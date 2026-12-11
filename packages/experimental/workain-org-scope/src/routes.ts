/**
 * Which people may reach which exact Fetch routes on an organization Host.
 *
 * Exact Fetch routes (`connection.fetch.register`) bypass the Gateway's access decision and are
 * owner-only by default. With `workain-identity` nobody is the owner, so each route a person uses
 * must be opened here. The rule (harness-control#2268 R1): a member keeps every daily-use feature,
 * and admin-only applies to configuration and to actions that change other people's work. A path
 * absent from {@link FETCH_ROUTE_GRANTS} stays refused for everyone; `workain/host-package/ROLES.md`
 * records why for each refused route.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/routes
 */

import type { ConnectionFetchAdmission } from '@deepseek-ai/dsh-client-connection'
import { hasRole, tenantOf } from '@deepseek-ai/dsh-experimental-tenancy/types'
import type { TenantScopeFacts } from '@deepseek-ai/dsh-experimental-tenancy'

/** Who may reach a granted route. */
export type RouteAudience = 'member' | 'admin'

/** One granted route. */
export interface FetchRouteGrant {
  readonly methods: readonly string[]
  /** `member` admits members and admins; `admin` admits admins only. */
  readonly audience: RouteAudience
  /** Package or plugin that registers the route. */
  readonly owner: string
}

const READ = ['GET', 'HEAD'] as const

/**
 * `dsh-codex-subscription` (the ChatGPT/Codex subscription plugin harness-control installs on every
 * organization Host through `DSH_HOST_PLUGINS`, hc#1945) serves each RPC as an exact
 * `POST /api/codex-subscription/<endpoint>` route. Its sign-in is one credential for the whole Host,
 * that is, the whole organization. Using it is daily use; signing it in or out, choosing accounts,
 * changing its Host-wide defaults and spending its reset credits is configuration. Endpoints in
 * neither list stay refused: `voice/native/*` needs the Host machine's own desktop, and `remote/*`
 * pairs a phone that then drives this Host outside the organization roles. `ROLES.md` (F5) records
 * each decision. Session-bound endpoints name their session in the JSON body, which the admission
 * cannot read; on an organization Host every session belongs to that organization.
 */
export const CODEX_SUBSCRIPTION_MEMBER_ENDPOINTS: readonly string[] = [
  'status',
  'usage',
  'usage/history',
  'preferences/status',
  'preferences/models',
  'default-model/status',
  'predictions/generate',
  'predictions/models',
  'runtime/status',
  'storage/status',
  'reset-credit/inspect',
  'voice/start',
  'voice/stop',
  'voice/status',
  'voice/playback',
  'voice/preview',
  'voice/catalog',
  'image/original/chunk',
  'sketch/connect',
  'sketch/poll',
  'sketch/claim',
  'sketch/result',
  'sketch/disconnect',
]

/** See {@link CODEX_SUBSCRIPTION_MEMBER_ENDPOINTS}. */
export const CODEX_SUBSCRIPTION_ADMIN_ENDPOINTS: readonly string[] = [
  'login/start',
  'login/status',
  'login/submit',
  'login/cancel',
  'logout',
  'account/select',
  'account/remove',
  'usage/accounts',
  'usage/profile',
  'diagnostics',
  'preferences/update',
  'default-model/select',
  'default-model/reset',
  'runtime/install',
  'runtime/remove',
  'runtime/cancel',
  'storage/clear-forecast',
  'reset-credit/prepare',
  'reset-credit/consume',
]

function codexSubscriptionGrants(endpoints: readonly string[], audience: RouteAudience): Record<string, FetchRouteGrant> {
  return Object.fromEntries(endpoints.map(endpoint => [
    `/api/codex-subscription/${endpoint}`,
    { methods: ['POST'], audience, owner: 'dsh-codex-subscription (hc#1945)' },
  ]))
}

/** Granted exact routes, by path. A `sessionId` query parameter, when present, must be in scope. */
export const FETCH_ROUTE_GRANTS: Readonly<Record<string, FetchRouteGrant>> = {
  // Chat: attachments, files and images, export, and what the agent changed.
  '/api/session/uploadFileBinary': { methods: ['POST'], audience: 'member', owner: 'client/file-upload' },
  '/api/file': { methods: READ, audience: 'member', owner: 'session-controller media references' },
  '/api/session.export': { methods: READ, audience: 'member', owner: 'session-log-export' },
  '/api/session.markdown': { methods: READ, audience: 'member', owner: 'session-log-export' },
  '/api/present.host': { methods: ['GET'], audience: 'member', owner: 'ui-deliverables' },
  '/api/changes.summary': { methods: ['GET'], audience: 'member', owner: 'ui-deliverables' },
  '/api/changes.diff': { methods: ['GET'], audience: 'member', owner: 'ui-deliverables' },
  // Plugin pages: configuration, admin only.
  '/api/plugin-manager/detail-file': { methods: ['GET'], audience: 'admin', owner: 'plugin-manager' },
  '/api/plugin-market/detail-file': { methods: ['GET'], audience: 'admin', owner: 'plugin-market' },
  // Bundled plugins. Board and Forge carry every write in one `.mutate` route that cannot be split
  // by action here, so the whole route is granted to members (ROLES.md, F5).
  '/api/dsh-board': { methods: ['GET'], audience: 'member', owner: 'dsh-board' },
  '/api/dsh-board.mutate': { methods: ['POST'], audience: 'member', owner: 'dsh-board' },
  '/api/dsh-board.tracker': { methods: ['GET'], audience: 'member', owner: 'dsh-board' },
  '/api/dsh-board.tracker.mutate': { methods: ['POST'], audience: 'member', owner: 'dsh-board' },
  '/api/workain-forge': { methods: ['GET'], audience: 'member', owner: '@workain/dsh-forge (interim)' },
  '/api/workain-forge.mutate': { methods: ['POST'], audience: 'member', owner: '@workain/dsh-forge (interim)' },
  '/api/workain-forge.trees': { methods: ['POST'], audience: 'member', owner: '@workain/dsh-forge (interim)' },
  '/api/better-workspace/presets/list': { methods: ['POST'], audience: 'member', owner: '@workain/dsh-better-workspace' },
  // Sets a workspace's default agent preset for everyone working in it: admin.
  '/api/better-workspace/presets/set': { methods: ['POST'], audience: 'admin', owner: '@workain/dsh-better-workspace' },
  // The admin console's system-prompt view (harness-control#2270 M4): the whole assembled prompt, admin only.
  '/api/workain/system-prompt/dry-run': { methods: ['POST'], audience: 'admin', owner: '@deepseek-ai/dsh-workain-prompt-dryrun' },
  // The Codex subscription plugin harness-control installs (hc#1945); see the lists above.
  ...codexSubscriptionGrants(CODEX_SUBSCRIPTION_MEMBER_ENDPOINTS, 'member'),
  ...codexSubscriptionGrants(CODEX_SUBSCRIPTION_ADMIN_ENDPOINTS, 'admin'),
}

/**
 * Build the exact-route admission for one organization.
 * @param facts - the organization's scope projection.
 * @param tenantId - the organization this Host serves.
 * @param nowMs - clock for the projection's freshness.
 * @returns the admission to register with `connection.fetch.registerAdmission()`.
 */
export function createFetchAdmission(facts: TenantScopeFacts, tenantId: string, nowMs: () => number): ConnectionFetchAdmission {
  return ({ path, method, url, peer }) => {
    const principal = tenantOf(peer.principal)
    if (principal?.tenantId !== tenantId) return false
    // The same fail-closed rule as the tenant policy: no fresh projection, no access.
    if (!facts.isFresh(tenantId, nowMs())) return false
    const grant = FETCH_ROUTE_GRANTS[path]
    if (grant === undefined || !grant.methods.includes(method)) return false
    const admin = hasRole(principal, 'tenant-admin')
    if (grant.audience === 'admin' ? !admin : !admin && !hasRole(principal, 'tenant-member')) return false
    const sessionId = url.searchParams.get('sessionId')
    return sessionId === null || facts.allowsSession(tenantId, sessionId)
  }
}
