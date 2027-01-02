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

/**
 * The DeepSeek web account signed in on this Host. Its grant lives in the Host's own credential store
 * under `DSH_HOME`, and every organization Host has its own `DSH_HOME`, so the account is the
 * organization's (harness-control#2270, operator decision 2026-12-12: the admin has full rights).
 */
const ACCOUNT_ACTIONS: readonly RemoteAccessAction[] = [
  'account/getState',
  'account/getProfile',
  'account/getBalance',
  'account/getNotifications',
  'account/getNotificationContent',
  'account/reportNotificationEvent',
  'account/startSignIn',
  'account/cancelSignIn',
  'account/signOut',
  'account/hasRunningAccountTasks',
  'account/watchExpiry',
  'account/watch',
]

/** Host-wide administration, bound on `global` for `tenant-admin` only. */
export const ORG_ADMIN_HOST_ROLE: RemoteAccessRole<'global'> = {
  name: 'workain:org-admin-host',
  resource: 'global',
  actions: [...PLUGIN_ACTIONS, ...SETTINGS_ACTIONS, ...CREDENTIAL_ACTIONS, ...ACCOUNT_ACTIONS, ...DYNAMIC_PLUGIN_ACTIONS],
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

/**
 * Everything else the organization admin may call on its own Host (harness-control#2270, operator
 * decision 2026-12-12: «админ должен полные права иметь»). Each was refused or simply ungranted
 * before; none reaches past this organization, because every organization Host has its own
 * `DSH_HOME` (settings, credentials, default model, sessions) and serves that organization alone:
 *
 * - `session/selectModel` on `global` also saves the Host default model (session-controller reads
 *   `allows({kind:'global'})`); `session/initializeDefaultModel` writes it. Both are this Host's.
 * - `commands/execute` runs a slash command in one of the organization's sessions.
 * - `agentPresets/*` read and pick this Host's presets.
 * - `workspace/insertBefore`, `pinSession`, `unpinSession` return the Host's whole order or pin set,
 *   which on an organization Host is this organization's.
 * - `officeKit/generation`, `llm/*`, `mcpManager/*`, `permissionPresets/catalog`, `web/listProviders`,
 *   `productAnalytics/*`: this Host's renderer, providers, MCP servers and catalogs.
 * - `skills/list`, `toolResults/watch`, `job/*`, `sessionReferenceResolver/candidates`: one of the
 *   organization's sessions, its jobs, and the Host's other sessions (all the organization's).
 *
 * Bound on `global`, on every in-scope session and on every in-scope workspace, so an action is
 * allowed whichever of those resources it names -- and still refused for a session or workspace
 * outside the organization. What stays refused, and why, is {@link ORG_ADMIN_OUTSIDE_TENANT_REFUSED}
 * and the path entries of {@link ORG_TENANT_UI_REFUSED}.
 */
export const ORG_ADMIN_FULL_ACTIONS: readonly RemoteAccessAction[] = [
  'session/selectModel',
  'session/initializeDefaultModel',
  'commands/execute',
  'agentPresets/list',
  'agentPresets/read',
  'agentPresets/select',
  'workspace/insertBefore',
  'workspace/pinSession',
  'workspace/unpinSession',
  'officeKit/generation',
  'llm/listProviders',
  'llm/listConfigurableProviders',
  'llm/discoverModels',
  'mcpManager/watch',
  'mcpManager/restart',
  'mcpManager/probe',
  'permissionPresets/catalog',
  'web/listProviders',
  'productAnalytics/enabled',
  'productAnalytics/watchPolicy',
  'productAnalytics/report',
  'skills/list',
  'toolResults/watch',
  'job/list',
  'job/follow',
  'job/kill',
  'sessionReferenceResolver/candidates',
]

/** {@link ORG_ADMIN_FULL_ACTIONS} on `global`. */
export const ORG_ADMIN_FULL_GLOBAL_ROLE: RemoteAccessRole<'global'> = {
  name: 'workain:org-admin-full',
  resource: 'global',
  actions: ORG_ADMIN_FULL_ACTIONS,
}

/** {@link ORG_ADMIN_FULL_ACTIONS} on each in-scope session. */
export const ORG_ADMIN_FULL_SESSION_ROLE: RemoteAccessRole<'session'> = {
  name: 'workain:org-admin-full-session',
  resource: 'session',
  actions: ORG_ADMIN_FULL_ACTIONS,
}

/** {@link ORG_ADMIN_FULL_ACTIONS} on each in-scope workspace. */
export const ORG_ADMIN_FULL_WORKSPACE_ROLE: RemoteAccessRole<'workspace'> = {
  name: 'workain:org-admin-full-workspace',
  resource: 'workspace',
  actions: ORG_ADMIN_FULL_ACTIONS,
}

/**
 * Actions no person holds, the organization admin included, because they reach past the
 * organization. Every organization Host runs as the same OS user with the same `HOME`; only
 * `DSH_HOME` is per organization. Anything that browses or names an arbitrary Host path, or runs a
 * shell, can therefore read another organization's `DSH_HOME` -- its key file included, from which
 * that organization's assertions can be minted. Refused by deny-by-default (no role lists them);
 * recorded here so the refusal is a decision with a reason, and pinned by tests.
 */
export const ORG_ADMIN_OUTSIDE_TENANT_REFUSED: Readonly<Partial<Record<RemoteAccessAction, string>>> = {
  'terminal/create': 'an interactive shell as the Host OS user, shared by every organization Host',
  'terminal/attach': 'an interactive shell as the Host OS user, shared by every organization Host',
  'terminal/list': 'terminals of the Host OS user',
  'terminal/watch': 'terminals of the Host OS user',
  'terminal/retain': 'terminals of the Host OS user',
  'terminal/rename': 'terminals of the Host OS user',
  'terminal/close': 'terminals of the Host OS user',
  'terminal/environment': 'the Host process environment',
  'terminal/shells': 'shells installed for the Host OS user',
  'directoryPicker/pick': 'opens the Host machine\'s native chooser, which can return any path on the machine',
}

/**
 * Creating workspaces and folders INSIDE the organization's own directories (harness-control#2270,
 * operator decision 2026-12-12): the new-workspace flow browses (`directoryPicker/list`), may create a
 * folder (`directoryPicker/createDirectory`) and registers the chosen one (`workspace/create`). Admin
 * only, and only when the path the call names resolves -- physically, through symlinks -- inside one of
 * the organization's workspace roots, and neither inside nor above the Host's `DSH_HOME` (its key file
 * signs every assertion). Anywhere else on the machine stays refused (`tenant-path-outside-workspace`).
 */
export const ORG_ADMIN_CONTAINED_PATH_ROLE: RemoteAccessRole<'global'> = {
  name: 'workain:org-admin-contained-paths',
  resource: 'global',
  actions: ['workspace/create', 'directoryPicker/list', 'directoryPicker/createDirectory'],
}

/** The path a contained-path call names, or `undefined` when it names none. */
export function containedPathArgument(action: string, args: Readonly<Record<string, unknown>> | undefined): unknown {
  if (action === 'workspace/create') {
    const request = args?.request
    return typeof request === 'object' && request !== null ? (request as { readonly path?: unknown }).path : undefined
  }
  return args?.path
}


/** Actions in the censused namespaces that no human holds, with the reason. */
export const ORG_ADMIN_HOST_REFUSED: Readonly<Partial<Record<RemoteAccessAction, string>>> = {
  'settings/openSettingsDocument': 'opens a text editor on the Host machine itself; a remote person never sees it',
}

/**
 * Daily-use Remote actions of bundled plugins and of `schedule`, for members and admins.
 *
 * - `schedule/*` except `deleteInactive`: reading, creating, editing and running scheduled tasks
 *   is normal use. `create` and `edit` are in {@link ORG_SCHEDULE_WRITE_ROLE}, because one role
 *   without a condition would be enough to allow them. `edit` and `run` cannot be limited to the caller's own tasks here, because tasks
 *   carry no owner the policy can read (ROLES.md, F5).
 * - `extendedSchedules/invoke`: one method carrying every operation; granted whole. The plugin
 *   itself still refuses non-owner callers until `workain/dsh-automation-plugins` changes that.
 * - `betterWorkspaceTitles/read`: titles of sessions; also bound per in-scope session below.
 * - `officeKit/generation`: a random id of this Host's running document renderer, which the page reads
 *   before every Office preview. It names no session or file, so it is granted here and not in
 *   {@link ORG_MEMBER_FILES_ROLE}; the preview itself (`officeKit/render`) stays under that role's condition.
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
    'schedule/run',
    'extendedSchedules/invoke',
    'betterWorkspaceTitles/read',
    'officeKit/generation',
  ],
}

/**
 * Creating and editing scheduled tasks, for members and admins, always bound with the condition of
 * `schedule-calls.ts` (harness-control#2906): a task that opens new sessions names a workspace of the
 * organization.
 */
export const ORG_SCHEDULE_WRITE_ROLE: RemoteAccessRole<'global'> = {
  name: 'workain:org-schedule-write',
  resource: 'global',
  actions: ['schedule/create', 'schedule/edit'],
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
 * - `answer:approval/forge_request` answers this session's request to write to the code host, and no other approval
 *   (harness-control#2917);
 * - `commands/list` reads this session's slash-command view (execution is the admin's, see
 *   {@link ORG_ADMIN_FULL_ACTIONS}).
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
    'answer:approval/forge_request',
    'commands/list',
    // `@` path completion, members and admins (hc#2270): file-reference-local lists only below the
    // session's cwd -- `..`, absolute paths outside it and symlinks list nothing (its search.spec.ts).
    'fileReferences/list',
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
  'session/canOpenWorkspacePath': 'asks whether the Host machine can open a path in a desktop app; a remote person never sees it',
  'session/openWorkspacePath': 'starts a desktop app on the Host machine on a caller-supplied path, as the OS user every organization Host shares',
  'session/workspacePathApplications': 'lists desktop applications installed on the Host machine for a caller-supplied path',
  'workspace/initializeDefault': 'creates the default workspace under the OS user\'s Documents directory, which every organization Host shares (HOME is not per organization)',
}
