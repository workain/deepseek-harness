/**
 * `workain:org-admin-host`: the Host-local administration verbs an organization admin holds.
 *
 * tenancy grants nothing on plugins, settings, credentials or dynamic plugins, and deny-by-default
 * refuses every action no role lists. This file is the census of those namespaces: every Remote
 * action in them is listed exactly once, either in a role below or in {@link ORG_ADMIN_HOST_REFUSED}
 * with the reason. `tests/census.spec.ts` scans the owning sources and fails when an action appears
 * that is in neither list, so a new upstream action stays refused until someone decides it here.
 *
 * Members hold none of these actions.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/roles
 */

import type { RemoteAccessAction, RemoteAccessRole } from '@deepseek-ai/dsh-api-remote-access/types'

/** Plugin inventory, install, enable/disable, update, removal and market indexes. */
const PLUGIN_ACTIONS: readonly RemoteAccessAction[] = [
  'pluginManager/readBundleDetail',
  'pluginManager/listVersionExemptions',
  'pluginManager/setVersionExemption',
  'pluginManager/listPlugins',
  'pluginManager/listBundles',
  'pluginManager/registries',
  'pluginManager/inspect',
  'pluginManager/listVersions',
  'pluginManager/updateBundle',
  'pluginManager/setPluginEnabled',
  'pluginManager/setBundleEnabled',
  'pluginManager/installBundle',
  'pluginManager/waitForInstall',
  'pluginManager/cancelInstall',
  'pluginManager/removeBundle',
  'pluginMarket/listIndexes',
  'pluginMarket/setIndexes',
  'pluginMarket/search',
  'pluginMarket/readEntryDetail',
  'pluginInventory/list',
  'pluginRecommendations/describe',
  'pluginRegistryProbe/fastest',
]

/** Host settings reads and writes; every read is secret-redacted by the controller. */
const SETTINGS_ACTIONS: readonly RemoteAccessAction[] = [
  'settings/describe',
  'settings/update',
  'settings/replace',
  'settings/mutate',
]

/** Host credentials: describe, set and unset. No method returns a secret value. */
const CREDENTIAL_ACTIONS: readonly RemoteAccessAction[] = [
  'credentials/describe',
  'credentials/set',
  'credentials/unset',
]

/**
 * Agent-written (dynamic) plugins: activation approval, panel stop/removal and the calls a running
 * plugin's page makes. Members are refused all of them until harness-control#2268 R3 (F9) decides
 * which a member may use; approving agent-written Host code is an admin act.
 */
const DYNAMIC_PLUGIN_ACTIONS: readonly RemoteAccessAction[] = [
  'dynamicCordisRunner/undefineFromPanel',
  'dynamicCordisRunner/runHostHalf',
  'dynamicCordisRunner/getClientCode',
  'dynamicCordisRunner/resolveRequestRun',
  'dynamicCordisRunner/settleUserRun',
  'dynamicCordisRunner/stopFromPanel',
  'dynamicCordisRunner/syncInspectManifest',
  'dynamicCordisRunner/resolveInspectQuery',
  'dynamicCordisRunner/inventory',
  'dynamicCordisRunner/reportRenderFailure',
  'dynamicCordisRunner/reportClientGuardFailure',
  'dynamicCordisRunner/invoke',
]

/** Host-wide administration, bound on `global` for `tenant-admin` only. */
export const ORG_ADMIN_HOST_ROLE: RemoteAccessRole<'global'> = {
  name: 'workain:org-admin-host',
  resource: 'global',
  actions: [...PLUGIN_ACTIONS, ...SETTINGS_ACTIONS, ...CREDENTIAL_ACTIONS, ...DYNAMIC_PLUGIN_ACTIONS],
}

/**
 * The dynamic-plugin actions again, on the `session` resource: those methods name the Agent whose
 * Session owns the plugin, and a call is allowed only when every resource it resolves allows it.
 * Bound for `tenant-admin` on each session in the organization's scope.
 */
export const ORG_ADMIN_SESSION_ROLE: RemoteAccessRole<'session'> = {
  name: 'workain:org-admin-session',
  resource: 'session',
  actions: DYNAMIC_PLUGIN_ACTIONS,
}

/** Actions in the censused namespaces that no human holds, with the reason. */
export const ORG_ADMIN_HOST_REFUSED: Readonly<Partial<Record<RemoteAccessAction, string>>> = {
  'settings/openSettingsDocument': 'opens a text editor on the Host machine itself; a remote person never sees it',
  'account/getState': 'DeepSeek web account of the Host owner; organization connections come from harness-control (hc#2264)',
  'account/getProfile': 'DeepSeek web account of the Host owner',
  'account/getBalance': 'DeepSeek web account of the Host owner',
  'account/getNotifications': 'DeepSeek web account of the Host owner',
  'account/getNotificationContent': 'DeepSeek web account of the Host owner',
  'account/reportNotificationEvent': 'DeepSeek web account of the Host owner',
  'account/startSignIn': 'DeepSeek web account of the Host owner',
  'account/cancelSignIn': 'DeepSeek web account of the Host owner',
  'account/signOut': 'DeepSeek web account of the Host owner',
  'account/hasRunningAccountTasks': 'DeepSeek web account of the Host owner',
  'account/watchExpiry': 'DeepSeek web account of the Host owner',
  'account/watchState': 'DeepSeek web account of the Host owner',
}

/**
 * Daily-use Remote actions of bundled plugins and of `schedule`, for members and admins.
 *
 * - `schedule/*` except `deleteInactive`: reading, creating, editing and running scheduled tasks
 *   is normal use. `edit` and `run` cannot be limited to the caller's own tasks here, because tasks
 *   carry no owner the policy can read (ROLES.md, F5).
 * - `extendedSchedules/invoke`: one method carrying every operation; granted whole. The plugin
 *   itself still refuses non-owner callers until `workain/dsh-automation-plugins` changes that.
 * - `betterWorkspaceTitles/read`: titles of sessions; also bound per in-scope session below.
 */
export const ORG_MEMBER_PLUGIN_ROLE: RemoteAccessRole<'global'> = {
  name: 'workain:org-member-plugins',
  resource: 'global',
  actions: [
    'schedule/deliveryLimits',
    'schedule/list',
    'schedule/catalog',
    'schedule/view',
    'schedule/history',
    'schedule/create',
    'schedule/edit',
    'schedule/run',
    'extendedSchedules/invoke',
    'betterWorkspaceTitles/read',
  ],
}

/** The session half of `betterWorkspaceTitles/read`, which names the sessions it reads. */
export const ORG_MEMBER_PLUGIN_SESSION_ROLE: RemoteAccessRole<'session'> = {
  name: 'workain:org-member-plugins-session',
  resource: 'session',
  actions: ['betterWorkspaceTitles/read'],
}

/** Plugin actions that remove other people's work: admin only. */
export const ORG_ADMIN_PLUGIN_ROLE: RemoteAccessRole<'global'> = {
  name: 'workain:org-admin-plugins',
  resource: 'global',
  actions: ['schedule/deleteInactive'],
}

/**
 * Session-scoped actions of the plugin namespaces the web UI calls in an open conversation
 * (harness-control#2270 class sweep), granted to members and admins on sessions in scope.
 *
 * Each one acts on the named session's own state and nothing Host-wide:
 * - `fileUploads/upload` stages a file for this session's next prompt (content-addressed store);
 * - `userQuestions/answer`, `userQuestions/attachWait` answer, or wait on, a question this session's
 *   agent asked;
 * - `goals/*` read and change this session's goal (state lives on `agent.session`);
 * - `messageFeedback/*`, `sessionFeedback/record` append feedback events to this session;
 * - `agentTeams/setEnabled` appends `team/mode` to this session;
 * - `subagents/prompt`, `subagents/interruptByUser` act on a child session, the resource they name;
 * - `commands/list` reads this session's slash-command view (execution stays refused, see
 *   {@link ORG_TENANT_UI_REFUSED}).
 */
export const ORG_MEMBER_SESSION_ROLE: RemoteAccessRole<'session'> = {
  name: 'workain:org-member-session',
  resource: 'session',
  actions: [
    'fileUploads/upload',
    'userQuestions/answer',
    'userQuestions/attachWait',
    'goals/get',
    'goals/create',
    'goals/edit',
    'goals/pause',
    'goals/resume',
    'goals/complete',
    'goals/clear',
    'messageFeedback/list',
    'messageFeedback/put',
    'messageFeedback/delete',
    'sessionFeedback/record',
    'agentTeams/setEnabled',
    'subagents/prompt',
    'subagents/interruptByUser',
    'commands/list',
  ],
}

/**
 * File-reading actions on a session's workspace (the Files panel and document preview), granted to
 * members and admins ONLY under a containment condition: every path the call names must resolve,
 * through symlinks, inside the session's workspace root. See `files.ts` for why a bare grant would
 * expose every file the Host user can read, the signing key included.
 */
export const ORG_MEMBER_FILES_ROLE: RemoteAccessRole<'session'> = {
  name: 'workain:org-member-files',
  resource: 'session',
  actions: [
    'workspaceFiles/changes',
    'workspaceFiles/list',
    'workspaceFiles/read',
    'workspaceFiles/readBytes',
    'workspaceFiles/search',
    'workspaceFiles/stat',
    'officeKit/render',
  ],
}

/**
 * Actions of the namespaces the web UI calls that NO tenant role grants, each with the reason. The
 * census (`tests/tenant-ui-census.spec.ts`) requires every endpoint of those namespaces to be either
 * granted by a role or listed here, exactly once.
 */
export const ORG_TENANT_UI_REFUSED: Readonly<Partial<Record<RemoteAccessAction, string>>> = {
  'session/selectModel': 'also saves the Host-wide default model (agentDefaultModel.saveSelection); needs a session-only variant (follow-up)',
  'session/initializeDefaultModel': 'writes the Host-wide default model',
  'session/canOpenWorkspacePath': 'asks whether the Host machine can open a path in a desktop app; a remote person never sees it',
  'session/openWorkspacePath': 'opens a caller-supplied path in a desktop app on the Host machine',
  'session/workspacePathApplications': 'lists desktop applications installed on the Host machine for a caller-supplied path',
  'workspace/create': 'registers a caller-supplied directory as a workspace; workspaces come from harness-control',
  'workspace/initializeDefault': 'creates the Host default workspace directory; workspaces come from harness-control',
  'commands/execute': 'a command may do anything its plugin does, including Host-wide changes (e.g. the default model); needs a per-command allowlist (follow-up)',
  'agentPresets/list': 'the roster includes the instance AI-analyst preset; preset choice for members is an open product question (follow-up)',
  'agentPresets/read': 'dumps a preset\'s plugin configuration, which may carry Host configuration values',
  'agentPresets/select': 'would let a member switch a session to any preset, the AI-analyst one included; same open question as agentPresets/list',
  'workspace/insertBefore': 'does not scope-check beforeWorkspaceId and returns the full Host workspace order; needs a scope check and a filtered response (follow-up)',
  'workspace/pinSession': 'returns the Host\'s complete pin set, other tenants\' sessions included; needs a filtered response (follow-up)',
  'workspace/unpinSession': 'returns the Host\'s complete pin set, other tenants\' sessions included; needs a filtered response (follow-up)',
  'officeKit/generation': 'Host renderer generation counter, global; not needed to render a file',
}
