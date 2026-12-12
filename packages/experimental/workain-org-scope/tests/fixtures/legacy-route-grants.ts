/**
 * `FETCH_ROUTE_GRANTS` exactly as `src/routes.ts` held it on master 2d408bf6bf, before route grants
 * moved to plugin manifests (harness-control#2443 S7). Frozen: `route-grants.spec.ts` proves the grant
 * map computed from the new sources equals it, entry by entry. Do not edit to make a test pass.
 */

type RouteAudience = 'member' | 'admin'
interface FetchRouteGrant {
  readonly methods: readonly string[]
  readonly audience: RouteAudience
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
const CODEX_SUBSCRIPTION_MEMBER_ENDPOINTS: readonly string[] = [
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
const CODEX_SUBSCRIPTION_ADMIN_ENDPOINTS: readonly string[] = [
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
export const LEGACY_FETCH_ROUTE_GRANTS: Readonly<Record<string, FetchRouteGrant>> = {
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
