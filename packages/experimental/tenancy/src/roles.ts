/**
 * The roles one tenant user may hold, as action sets over dsh's resource kinds.
 *
 * ## The two rules that make these sets a boundary rather than a menu
 *
 * 1. **Only two resource kinds exist** — `session` and `workspace` (declared in
 *    `core/session/src/types.ts` and `workspace/workspace/src/types.ts`); everything else resolves
 *    to `global`. Upstream states the consequence plainly: "putting an action in a `global` role
 *    lets the principal call it on any resource the call does not name." So an action goes in
 *    `TENANT_GLOBAL_ROLE` only when it is either (a) harmless Host-level metadata, or (b) a LIST
 *    method that filters every item through `allows()` — verified per method, not assumed.
 *
 * 2. **Deny-by-default does the rest.** `decide()` returns `no-allow` for any action no role lists,
 *    so the dangerous surfaces are excluded by SILENCE rather than by a blocklist that must be kept
 *    in step with upstream. Credentials are the worked example: `credentials/describe`, `/set` and
 *    `/unset` declare no resource and so answer on `global` alone — they are listed in NO role
 *    here, and a tenant asking for them is refused `no-allow`. Adding a blocklist would be strictly
 *    worse: a new upstream endpoint would default to reachable.
 *
 * This is why the role sets below are short and why that is the point. Anything absent is refused.
 *
 * @module @deepseek-ai/dsh-experimental-tenancy/src/roles
 */

import type { RemoteAccessAction, RemoteAccessRole } from '@deepseek-ai/dsh-api-remote-access/types'

/**
 * Host-level reads and the two filtered collection methods every tenant user may call.
 *
 * `session/list` and `session/search` are safe to grant globally ONLY because the Session
 * controller filters their results per item: `index.ts:284` filters `list` and `:298` filters
 * `search` through `allows({kind:'session', id})`. `workspace/follow` likewise decides each item
 * inline. If a future upstream change dropped that filtering, this grant would become a leak —
 * which is exactly what the committed `enumeration` check in this package's demo pins.
 */
export const TENANT_GLOBAL_ROLE: RemoteAccessRole<'global'> = {
  name: 'tenancy:global',
  resource: 'global',
  actions: [
    'session/list',
    'session/search',
    'session/control',
    'session/modelCatalog',
    'workspace/follow',
  ],
}

/**
 * Reading one session the tenant may see, and the forwarded notifications about it.
 *
 * `workspace/follow` is here as well as on the workspace: the Workspace controller filters each
 * Workspace's `sessionIds` (and the archived/pinned lists) through `allows({kind:'session', id})`
 * under its OWN action, `workspace/follow`. Without this action every session id was dropped for
 * every tenant, so a member's Workspaces arrived with `sessionIds: []`, the new-chat hero found no
 * Workspace owning the blank Session it had just created, and the picker fell back to "Choose
 * workspace" after each pick (harness-control#2270). liveshare's viewer session role carries the
 * same action for the same reason.
 *
 * `event:api-session/added` carries the Session's whole list row (`SessionSummary`: parent, folder, title and
 * the other list projections), so it belongs only to those who may also list the Session. Without it an open
 * page never learned of a Session made elsewhere: `workspace/follow` named its id, but the sidebar draws no
 * row without the summary (harness-control#2934). A rule that hides Sessions from some members has to cover
 * this event too.
 */
export const TENANT_SESSION_READ_ROLE: RemoteAccessRole<'session'> = {
  name: 'tenancy:session-read',
  resource: 'session',
  actions: [
    'session/attachment',
    'session/control',
    'session/events',
    'session/follow',
    'session/list',
    'session/observeEvent',
    'session/observeProjections',
    'session/observeState',
    'session/page',
    'session/projections',
    'session/state',
    'session/wait',
    'workspace/follow',
    'event:api-session/activity',
    'event:api-session/added',
    'event:api-session/status',
  ],
}

/**
 * Finding one session the tenant may see by its text.
 *
 * `session/search` on `global` only says the person may search: the Session controller then keeps the hits
 * `allows({kind:'session', id})` admits under that same action. Without this role every hit was dropped.
 *
 * A role of its own because it is not bound on `hidden-` sessions, a plugin's internal steps: their text must not
 * become easier to find than it already is.
 */
export const TENANT_SESSION_SEARCH_ROLE: RemoteAccessRole<'session'> = {
  name: 'tenancy:session-search',
  resource: 'session',
  actions: ['session/search'],
}

/**
 * Driving one session the tenant may see: prompting it and cancelling its turn.
 *
 * `session/prompt` is "resume" in the acceptance criteria's vocabulary — admitting a prompt resumes
 * a cold Session (`session-controller`'s own wording: "Admit one prompt after explicitly resuming
 * its Session"). A viewer never holds this role.
 */
export const TENANT_SESSION_WRITE_ROLE: RemoteAccessRole<'session'> = {
  name: 'tenancy:session-write',
  resource: 'session',
  // harness-control#2270 class sweep: fork takes its cwd and workspace from the SOURCE session
  // (`commands.ts` `fork`/`forkWorkspace`), never from the caller; updateQueue edits this session's
  // own queued turns; insertSessionBefore reorders it inside its own workspace (and returns only that
  // workspace). pin/unpin are NOT here: they return the Host's whole pin set. None of
  // them reads a caller-supplied path or writes Host-wide state. `session/selectModel` changes this
  // session's model; it saves the Host's GLOBAL default model only for a caller that also holds it on
  // `global` (session-controller checks `allows({kind:'global'})`), which no role here grants.
  actions: [
    'session/prompt',
    'session/selectModel',
    'session/cancel',
    'session/rename',
    'session/fork',
    'session/updateQueue',
    'workspace/insertSessionBefore',
  ],
}

/**
 * Workspace lifecycle verbs, on the SESSION resource they also name.
 *
 * `workspace/archiveSession` resolves TWO resources -- the workspace by its `workspaceId` field and
 * the session by its `sessionId` -- and upstream's rule is that a call is allowed only when EVERY
 * resolved resource allows the action ("Resources are independent: a grant on `global` implies
 * nothing on any other resource"). So the action has to be listed on a session-kind role as well,
 * or a tenant admin cannot archive even its own session.
 *
 * This is not a redundant grant: it is the session half of a two-resource call, and it is bound
 * only on sessions already in the tenant's scope and only for `tenant-admin`. It was found by the
 * separation demo's positive control, which refused a legitimate own-tenant archive.
 */
export const TENANT_SESSION_ADMIN_ROLE: RemoteAccessRole<'session'> = {
  name: 'tenancy:session-admin',
  resource: 'session',
  actions: ['workspace/archiveSession', 'workspace/unarchiveSession'],
}

/**
 * Creating a Session INSIDE one workspace the tenant already owns — "spawn" in the acceptance
 * criteria's vocabulary (harness-control#1952, hc#1955).
 *
 * ## Why this is a WORKSPACE role and must never become a global one
 *
 * `session/create` accepts `workspaceId` OR `cwd` (`session-controller/src/types.ts:270-274`), and
 * the controller derives the directory rather than trusting it:
 * `cwd = workspace?.path ?? request.cwd ?? defaultCwd` (`commands.ts:135`). The workspace resource
 * kind is registered by FIELD (`api/workspace-controller/src/index.ts:73`,
 * `{ field: 'workspaceId' }`), and `defaultFieldId` (`gateway/src/access.ts:165`) reads that field
 * off the request object, returning `undefined` when the request does not own it. That produces
 * exactly the asymmetry this grant relies on:
 *
 * - `create({ workspaceId, sessionId })` resolves THAT workspace, so `decide()` checks it against
 *   the tenant's scope projection. Cross-tenant is refused `tenant-object-not-in-scope`. The `cwd`
 *   is `workspace.path` — never a value the caller supplied.
 * - `create({ cwd })` resolves NO workspace and is therefore decided on `global` alone. Because
 *   `session/create` is absent from `TENANT_GLOBAL_ROLE`, deny-by-default refuses it.
 *
 * So the caller cannot choose a directory on the one path that is granted. Putting this action in
 * `TENANT_GLOBAL_ROLE` instead would destroy that: `cwd` is not a resource kind (only `session` and
 * `workspace` exist), no policy can inspect it, and `createAgent` does not merely record it —
 * `await mkdir(cwd, { recursive: true })` (`api/session-controller/src/agent.ts:438`). Any tenant
 * could then own any absolute path on the Host and bring it into existence.
 *
 * That one-line edit is guarded mechanically by `global_role_cwd_gate.py`, which is demonstrated
 * going red on precisely it. Do not move this action without reading hc#1955.
 */
export const TENANT_WORKSPACE_SPAWN_ROLE: RemoteAccessRole<'workspace'> = {
  name: 'tenancy:workspace-spawn',
  resource: 'workspace',
  actions: ['session/create'],
}

/**
 * The SESSION half of `session/create` when the call reuses a blank Session (harness-control#2270).
 *
 * The web client's new-chat path reuses the workspace's blank Session when it has one:
 * `createInWorkspace()` sends `create({ workspaceId, sessionId: <blank> })`. That call resolves TWO
 * resources: the workspace by its `workspaceId` field and the session by `sessionId`
 * (`resolveSessionResource`). `decide()` allows a call only when EVERY resource allows it, the same
 * rule {@link TENANT_SESSION_ADMIN_ROLE} documents for `workspace/archiveSession`. With
 * `session/create` listed on the workspace alone, every reuse was refused
 * `tenant-action-not-granted` for admins and members alike. The bug stayed hidden while
 * `workspace/follow` sent tenants `sessionIds: []`, because the client then never found a blank to
 * reuse. Fork #42 fixed that, and new chat broke on dev for every org member.
 *
 * The binding is CONDITIONAL on the request naming a workspace (see `createNamesWorkspace` in
 * access-policy.ts). Without that condition, `create({ cwd, sessionId: <in scope> })` would resolve
 * the session alone and be allowed, which reopens exactly the arbitrary-directory hole
 * {@link TENANT_WORKSPACE_SPAWN_ROLE} closes (hc#1955). With it, a granted create always resolves
 * the workspace too, and that workspace is checked against the tenant's scope and write role.
 */
export const TENANT_SESSION_SPAWN_ROLE: RemoteAccessRole<'session'> = {
  name: 'tenancy:session-spawn',
  resource: 'session',
  actions: ['session/create'],
}

/**
 * The WORKSPACE half of `workspace/insertSessionBefore` (harness-control#2270 class sweep).
 *
 * That call names `{ workspaceId, sessionId }` and so resolves both resources; the session half is
 * in {@link TENANT_SESSION_WRITE_ROLE}. Reordering sessions inside a workspace the tenant owns is a
 * daily act, so it carries the write condition, not the admin one.
 */
export const TENANT_WORKSPACE_WRITE_ROLE: RemoteAccessRole<'workspace'> = {
  name: 'tenancy:workspace-write',
  resource: 'workspace',
  actions: ['workspace/insertSessionBefore'],
}

/** Following one workspace that holds a session the tenant may see. */
export const TENANT_WORKSPACE_READ_ROLE: RemoteAccessRole<'workspace'> = {
  name: 'tenancy:workspace-read',
  resource: 'workspace',
  actions: ['workspace/follow'],
}

/**
 * Lifecycle verbs on one workspace: archiving a session out of it, and deleting it.
 *
 * These are "kill" in the acceptance criteria's vocabulary. `tenant-admin` alone holds this role,
 * and only on its OWN tenant's workspaces.
 */
export const TENANT_WORKSPACE_ADMIN_ROLE: RemoteAccessRole<'workspace'> = {
  name: 'tenancy:workspace-admin',
  resource: 'workspace',
  actions: [
    'workspace/archiveSession',
    'workspace/unarchiveSession',
    'workspace/delete',
    'workspace/rename',
  ],
}

/** Every role this package binds. */
export const TENANT_ROLES = [
  TENANT_GLOBAL_ROLE,
  TENANT_SESSION_READ_ROLE,
  TENANT_SESSION_SEARCH_ROLE,
  TENANT_SESSION_WRITE_ROLE,
  TENANT_SESSION_ADMIN_ROLE,
  TENANT_SESSION_SPAWN_ROLE,
  TENANT_WORKSPACE_READ_ROLE,
  TENANT_WORKSPACE_SPAWN_ROLE,
  TENANT_WORKSPACE_WRITE_ROLE,
  TENANT_WORKSPACE_ADMIN_ROLE,
] as const

/**
 * Actions this package's roles decide, for the demo's completeness check.
 *
 * Deliberately NOT a whitelist consulted at decision time — `decide()` already refuses anything no
 * binding lists. It exists so a test can assert that a surface we mean to refuse (credentials,
 * settings, plugin inventory, workspace files) is absent from every role, rather than trusting that
 * nobody added it.
 */
export const TENANT_DECIDED_ACTIONS: ReadonlySet<RemoteAccessAction> = new Set<RemoteAccessAction>(
  TENANT_ROLES.flatMap(role => [...role.actions]),
)
