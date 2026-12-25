/**
 * The vetted overlay: route declarations for mounted packages that do not carry their own
 * `dsh.workainRoutes` (harness-control#2443 S7). Each entry goes through the same validation as a
 * package's own declaration (`route-grants.ts`) and applies only while that package is mounted.
 *
 * - `authoritative`: a third-party package we do not publish. Its own declaration, should it ever ship
 *   one, is ignored; what members and admins may reach there is decided and reviewed here.
 * - `interim`: one of our own plugins, until its next release carries `dsh.workainRoutes`. From then on
 *   the package's own declaration wins and the entry here is dead; delete it in the next org-scope change.
 *
 * `workain/host-package/ROLES.md` (F5) records the decision behind every route.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/vetted-routes
 */

import type { OverlayEntry } from './route-grants.ts'

/**
 * `dsh-codex-subscription` (the ChatGPT/Codex subscription plugin harness-control installs on every
 * organization Host through `DSH_HOST_PLUGINS`, hc#1945) serves each RPC as an exact
 * `POST /api/codex-subscription/<endpoint>` route. Its sign-in is one credential for the whole Host,
 * that is, the whole organization. Using it is daily use; signing it in or out, choosing accounts,
 * changing its Host-wide defaults and spending its reset credits is configuration. Endpoints in
 * neither list stay refused: `voice/native/*` needs the Host machine's own desktop, and `remote/*`
 * pairs a phone that then drives this Host outside the organization roles. Session-bound endpoints
 * name their session in the JSON body, which the admission cannot read; on an organization Host every
 * session belongs to that organization.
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

const codexRoutes = (endpoints: readonly string[], audience: 'member' | 'admin') =>
  endpoints.map(endpoint => ({ path: `/api/codex-subscription/${endpoint}`, methods: ['POST'], audience }))

/** The vetted overlay, by package name. */
export const VETTED_ROUTE_OVERLAY: Readonly<Record<string, OverlayEntry>> = {
  'dsh-codex-subscription': {
    mode: 'authoritative',
    why: 'third-party npm package installed by harness-control DSH_HOST_PLUGINS (hc#1945); we cannot edit its package.json',
    declaration: {
      version: 1,
      namespace: 'codex-subscription',
      routes: [...codexRoutes(CODEX_SUBSCRIPTION_MEMBER_ENDPOINTS, 'member'), ...codexRoutes(CODEX_SUBSCRIPTION_ADMIN_ENDPOINTS, 'admin')],
    },
  },
  // Board carries every write in one `.mutate` route that cannot be split by action here, so the whole
  // route is granted to members (ROLES.md, F5).
  'dsh-board': {
    mode: 'interim',
    why: 'workain/dsh-board, until its next release declares dsh.workainRoutes',
    declaration: {
      version: 1,
      namespace: 'dsh-board',
      routes: [
        { path: '/api/dsh-board', methods: ['GET'], audience: 'member', view: true },
        { path: '/api/dsh-board.mutate', methods: ['POST'], audience: 'member' },
        { path: '/api/dsh-board.tracker', methods: ['GET'], audience: 'member', view: true },
        { path: '/api/dsh-board.tracker.mutate', methods: ['POST'], audience: 'member' },
      ],
    },
  },
  // Interim behaviour for the forge owner to split (hc#2272): connection settings belong with admins.
  '@workain/dsh-forge': {
    mode: 'interim',
    why: 'workain/forge, until its next release declares dsh.workainRoutes',
    declaration: {
      version: 1,
      namespace: 'workain-forge',
      routes: [
        { path: '/api/workain-forge', methods: ['GET'], audience: 'member', view: true },
        { path: '/api/workain-forge.mutate', methods: ['POST'], audience: 'member' },
        { path: '/api/workain-forge.trees', methods: ['POST'], audience: 'member' },
      ],
    },
  },
  // The admin console's system-prompt view (harness-control#2270 M4): the whole assembled prompt, admin only.
  // Released from workain/dsh-workain-plugins since hc#2443 S6; 0.3.1 does not declare its route yet.
  '@deepseek-ai/dsh-workain-prompt-dryrun': {
    mode: 'interim',
    why: 'workain/dsh-workain-plugins prompt-dryrun, until a release declares dsh.workainRoutes',
    declaration: {
      version: 1,
      namespace: 'workain/system-prompt',
      routes: [{ path: '/api/workain/system-prompt/dry-run', methods: ['POST'], audience: 'admin' }],
    },
  },
  '@workain/dsh-better-workspace': {
    mode: 'interim',
    why: 'workain/dsh-better-workspace, until its next release declares dsh.workainRoutes',
    declaration: {
      version: 1,
      namespace: 'better-workspace',
      routes: [
        { path: '/api/better-workspace/presets/list', methods: ['POST'], audience: 'member' },
        // Sets a workspace's default agent preset for everyone working in it: admin.
        { path: '/api/better-workspace/presets/set', methods: ['POST'], audience: 'admin' },
      ],
    },
  },
}
