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
 * - registers the exact-route admission (`routes.ts`), which opens the Fetch routes people use: the
 *   core's own, and those each mounted plugin declares in its `package.json` (`route-grants.ts`) or the
 *   vetted overlay declares for it (`vetted-routes.ts`).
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
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import { workspaceDomainSpec, workspaceDomainState, workspaceRecord } from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-experimental-tenancy'
import { hasRole, tenantOf, type TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy/types'
import { viewOf } from '@deepseek-ai/dsh-workain-identity'
import z from '@deepseek-ai/schemastery'
import { allowsMethod, createFetchAdmission, routeGrantOf } from './routes.ts'
import { mountedPackages, pluginGrantSource, type LoaderEntryLike, type PluginPackagesLike } from './mounted.ts'
import { VETTED_ROUTE_OVERLAY } from './vetted-routes.ts'
import { createViewAdmission, viewPolicy, type ViewHost } from './views.ts'
import {
  containedPathArgument,
  ORG_ADMIN_CONTAINED_PATH_ROLE,
  ORG_ADMIN_FULL_GLOBAL_ROLE,
  ORG_ADMIN_FULL_SESSION_ROLE,
  ORG_ADMIN_FULL_WORKSPACE_ROLE,
  ORG_ADMIN_HOST_ROLE,
  ORG_ADMIN_PLUGIN_ROLE,
  ORG_ADMIN_SESSION_ROLE,
  ORG_MEMBER_FILES_ROLE,
  ORG_MEMBER_PLUGIN_ROLE,
  ORG_MEMBER_PLUGIN_SESSION_ROLE,
  ORG_MEMBER_SESSION_ROLE,
  ORG_SCHEDULE_WRITE_ROLE,
} from './roles.ts'
import { fileCallContained, pathAdmitted, workspaceFolder, type Realpath } from './files.ts'
import { SCHEDULE_WORKSPACE_REQUIRED, scheduleCallAllowed } from './schedule-calls.ts'
import { guardSessionFolders } from './session-folders.ts'
import { guardEmptySessions } from './empty-sessions.ts'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

export {
  containedPathArgument,
  ORG_ADMIN_CONTAINED_PATH_ROLE,
  ORG_ADMIN_FULL_ACTIONS,
  ORG_ADMIN_FULL_GLOBAL_ROLE,
  ORG_ADMIN_FULL_SESSION_ROLE,
  ORG_ADMIN_FULL_WORKSPACE_ROLE,
  ORG_ADMIN_HOST_REFUSED,
  ORG_ADMIN_OUTSIDE_TENANT_REFUSED,
  ORG_ADMIN_HOST_ROLE,
  ORG_ADMIN_PLUGIN_ROLE,
  ORG_ADMIN_SESSION_ROLE,
  ORG_MEMBER_PLUGIN_ROLE,
  ORG_MEMBER_FILES_ROLE,
  ORG_MEMBER_PLUGIN_SESSION_ROLE,
  ORG_MEMBER_SESSION_ROLE,
  ORG_SCHEDULE_WRITE_ROLE,
  ORG_TENANT_UI_REFUSED,
} from './roles.ts'
export { containedIn, fileCallContained, hostTarget, isRealSpelling, pathAdmitted, workspaceFolder, type Realpath } from './files.ts'
export { SCHEDULE_WORKSPACE_REQUIRED, scheduleCallAllowed } from './schedule-calls.ts'
export { guardSessionFolders } from './session-folders.ts'
export {
  DEFAULT_MODE_RECORD, emptySessionProjection, guardEmptySessions, OWN_SESSIONS_OFFERED, reuseOf, STARTED_BY_RECORD,
  UNKNOWN_SESSIONS_READ,
  type EmptySessionOptions, type EmptySessionProjection, type EmptySessionState, type StartedByRecord,
} from './empty-sessions.ts'
export { CORE_ROUTE_GRANTS, createFetchAdmission, type FetchRouteGrant, type RouteAudience, type RouteGrantMap } from './routes.ts'
export {
  collectRouteGrants, MANIFEST_FIELD, parseRouteDeclaration, RESERVED_NAMESPACES,
  type MountedPackage, type OverlayEntry, type RouteDeclaration, type RouteGrantRefusal,
} from './route-grants.ts'
export { mountedPackages, packageNameOf, pluginGrantSource } from './mounted.ts'
export { VIEW_REFUSED_READS, VIEW_ROLES } from './views.ts'
export { VETTED_ROUTE_OVERLAY } from './vetted-routes.ts'

/** Host-only authorization for a peer reading board data from a session. */
export interface WorkainPeerBoardAccess {
  /**
   * @param principal - the verified peer with its single effective role, or undefined to deny.
   * @param workspaceId - the workspace whose board is requested.
   * @param sessionId - the session that must belong to that workspace.
   * @param source - the board or Tracker read route, never a mutation.
   * @returns true only for the current read; missing facts, views and disposed services deny.
   */
  allows(principal: Parameters<typeof tenantOf>[0] | undefined, workspaceId: string, sessionId: string, source: 'board' | 'tracker'): boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    workainPeerBoardAccess: WorkainPeerBoardAccess
  }
}

/** The part of the core's `workspaceChanges` service a view needs, which not every Host mounts. */
interface ChangeSummaries {
  summary(sessionId: string, seq: number): { readonly files: readonly { readonly path: string; readonly oldPath?: string }[] } | undefined
}

/** The part of the core's `jobs` service a view needs, which not every Host mounts. */
interface JobOwners {
  get(jobId: string, sessionId: string): { readonly owner?: string }
}

/** Deployment configuration. */
export interface Config {
  /** Interval of the full rebuild, in ms; must be shorter than tenancy's `scopeMaxAgeMs`. */
  readonly refreshMs: number
  /**
   * Directories of the organization, besides its existing workspaces, under which an admin may create
   * folders and workspaces (harness-control#2270), e.g. the organization's project directory.
   */
  readonly workspaceRoots: string[]
  /**
   * Whether the session list shows an empty session that has a title from a person or was started in another mode than
   * the default, to everyone in the organization (harness-control#3011). Every page follows this one switch.
   */
  readonly listPreparedSessions: boolean
}

export const Config: z<Config> = z.object({
  refreshMs: z.natural().min(1).default(10_000),
  workspaceRoots: z.array(z.string()).default([]),
  listPreparedSessions: z.boolean().default(false),
})

/**
 * The bindings a tenant caller holds beyond tenancy's own roles.
 * @param principal - the tenant caller.
 * @param sessionIds - sessions in the caller's scope.
 * @param rootOf - workspace root of a session, for the file-read containment.
 * @param realpath - symlink resolution for that containment; the Host's by default.
 * @param workspaceIds - workspaces in the caller's scope.
 * @param admitPath - whether a Host path is inside the organization's roots (see `pathAdmitted`).
 * @param startRoot - where a browse with no path starts for this admin (`directoryPickerStart`).
 * @param sessionFolder - whether a scheduled task may open sessions in a folder (`schedule-calls.ts`).
 * @returns for a member, the daily-use plugin roles; for an admin, those plus the Host-admin, admin
 *   plugin and full-rights roles; nothing for any other role.
 */
export function orgBindings(
  principal: TenantPrincipal,
  sessionIds: readonly string[],
  rootOf: (sessionId: string) => string | undefined = () => undefined,
  realpath?: Realpath,
  workspaceIds: readonly string[] = [],
  admitPath: (path: unknown) => boolean = () => false,
  startRoot: () => string | undefined = () => undefined,
  sessionFolder: (path: unknown) => boolean = () => false,
): readonly RemoteAccessBinding[] {
  const admin = hasRole(principal, 'tenant-admin')
  if (!admin && !hasRole(principal, 'tenant-member')) return []
  // Session ids are opaque strings in the scope store; brand at this boundary, as tenancy does.
  const sessions = sessionIds.map(id => ({ kind: 'session', id: id as SessionId } as const))
  const bindings: RemoteAccessBinding[] = [
    { role: ORG_MEMBER_PLUGIN_ROLE, resource: { kind: 'global' } },
    // harness-control#2906: a scheduled task opens sessions only in a workspace of the organization.
    {
      role: ORG_SCHEDULE_WRITE_ROLE,
      resource: { kind: 'global' },
      condition: ({ action, args }: { readonly action: string; readonly args?: Readonly<Record<string, unknown>> }) =>
        scheduleCallAllowed(action, args, sessionFolder)
          ? { kind: 'allow' as const }
          : { kind: 'deny' as const, reason: SCHEDULE_WORKSPACE_REQUIRED },
    },
    ...sessions.map(resource => ({ role: ORG_MEMBER_PLUGIN_SESSION_ROLE, resource })),
    ...sessions.map(resource => ({ role: ORG_MEMBER_SESSION_ROLE, resource })),
    // harness-control#2270: file reads only inside the session's own workspace root (files.ts). Without arguments
    // there is no path to admit, so the root is not looked up: that reads every workspace (harness-control#3105).
    ...sessions.map(resource => ({
      role: ORG_MEMBER_FILES_ROLE,
      resource,
      condition: ({ action, args }: { readonly action: string; readonly args?: Readonly<Record<string, unknown>> }) =>
        args !== undefined && fileCallContained(action, args, rootOf(resource.id), realpath)
          ? { kind: 'allow' as const }
          : { kind: 'deny' as const, reason: 'tenant-path-outside-workspace' },
    })),
  ]
  if (admin) {
    bindings.push(
      { role: ORG_ADMIN_HOST_ROLE, resource: { kind: 'global' } },
      { role: ORG_ADMIN_PLUGIN_ROLE, resource: { kind: 'global' } },
      ...sessions.map(resource => ({ role: ORG_ADMIN_SESSION_ROLE, resource })),
      // harness-control#2270: full rights on this organization's Host, on whichever resource a call names.
      { role: ORG_ADMIN_FULL_GLOBAL_ROLE, resource: { kind: 'global' } },
      ...sessions.map(resource => ({ role: ORG_ADMIN_FULL_SESSION_ROLE, resource })),
      ...workspaceIds.map(id => ({ role: ORG_ADMIN_FULL_WORKSPACE_ROLE, resource: { kind: 'workspace', id: id as WorkspaceId } as const })),
      // harness-control#2270: create folders and workspaces, only inside the organization's own roots.
      {
        role: ORG_ADMIN_CONTAINED_PATH_ROLE,
        resource: { kind: 'global' },
        condition: ({ action, args }: { readonly action: string; readonly args?: Readonly<Record<string, unknown>> }) =>
          containedPathCall(action, args, admitPath, startRoot)
            ? { kind: 'allow' as const }
            : { kind: 'deny' as const, reason: 'tenant-path-outside-workspace' },
      },
    )
  }
  return bindings
}

/**
 * Decide one contained-path call (harness-control#2270).
 *
 * - No arguments: the access snapshot (and list filtering), which asks about the action alone. The
 *   admin may use these actions, so the snapshot reports them and the UI shows them; every real
 *   call carries arguments and is decided on its path below.
 * - `directoryPicker/list` with no path: the browser's first view. Allowed only when this admin has
 *   a start root, because `directoryPickerStart` then lists that root instead of the Host home.
 * - Otherwise: the path must be admitted.
 * @param action - the Remote action.
 * @param args - wire arguments; absent for snapshots.
 * @param admitPath - the organization's path check.
 * @param startRoot - this admin's start directory.
 * @returns true to allow.
 */
export function containedPathCall(
  action: string,
  args: Readonly<Record<string, unknown>> | undefined,
  admitPath: (path: unknown) => boolean,
  startRoot: () => string | undefined,
): boolean {
  if (args === undefined) return true
  const path = containedPathArgument(action, args)
  if (action === 'directoryPicker/list' && path === undefined) return startRoot() !== undefined
  return admitPath(path)
}

/**
 * Directories no organization path may be in or around: this Host's `DSH_HOME`. Every OTHER Host's home
 * is refused by its identity-key marker (`pathAdmitted`), not by refusing the homes' shared parent: that
 * parent's other children (the Host's own cwd on harness-control, the workspace of a smoke whose scratch
 * dir also holds `DSH_HOME`) are legitimate roots (build 40, hc#2270).
 * @param dshHome - this Host's `DSH_HOME`.
 * @returns the forbidden directories.
 */
export function forbiddenRootsOf(dshHome: string): string[] {
  return [dshHome]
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
 * The directories of the organization's workspaces on this Host.
 * @param ctx - owning Host plugin Context.
 * @param workspaceIds - workspaces in the organization's scope.
 * @returns their paths.
 */
function workspaceRootsOf(ctx: Context, workspaceIds: readonly string[]): string[] {
  const inScope = new Set(workspaceIds)
  return (ctx.get('workspaceRegistry')?.list() ?? []).filter(workspace => inScope.has(workspace.id)).map(workspace => workspace.path)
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
  const forbidden = forbiddenRootsOf(resolveDshHome())
  const rootsOf = (tenant: string): string[] => [...config.workspaceRoots, ...workspaceRootsOf(ctx, store.workspaceIds(tenant))]
  const admitFor = (tenant: string) => (path: unknown): boolean => pathAdmitted(path, rootsOf(tenant), forbidden)
  // Files shown in chat (`/api/file`): only the workspaces themselves. `config.workspaceRoots` is where an
  // admin may create workspaces, not something people read through, so it is left out here.
  const admitFile = (tenant: string) => (path: unknown): boolean =>
    pathAdmitted(path, workspaceRootsOf(ctx, store.workspaceIds(tenant)), forbidden)
  const startFor = (tenant: string): string | undefined => rootsOf(tenant).find(admitFor(tenant))
  ctx.effect(() => ctx.tenantBindings.register(
    principal => orgBindings(
      principal, store.sessionIds(principal.tenantId), sessionId => fileRootOf(ctx, sessionId), undefined,
      store.workspaceIds(principal.tenantId), admitFor(principal.tenantId), () => startFor(principal.tenantId),
      path => workspaceFolder(path, workspaceRootsOf(ctx, store.workspaceIds(principal.tenantId)), forbidden),
    ),
  ), 'workain-org-scope: organization role bindings')
  // harness-control#2906: before the early return below, so that a Host without an organization id refuses as well.
  // Every workspace of this Host is the organization's, so the registry answers, not the projection built from it.
  guardSessionFolders(
    ctx,
    () => ctx.workainIdentity.organizationId === undefined
      ? undefined : ctx.get('workspaceRegistry')?.list().map(workspace => workspace.path),
    forbidden,
  )
  // harness-control#2977: also before the early return, so that such a Host reuses nobody's session.
  guardEmptySessions(ctx, { listPrepared: config.listPreparedSessions })
  // harness-control#2270: an admin's browse with no path starts at its first admitted root, not at the
  // Host account's home (which it may not list). Everyone else keeps the default.
  ctx.provide('directoryPickerStart', {
    start: (invocation: { readonly peer: { readonly principal: Parameters<typeof tenantOf>[0] } } | undefined): string | undefined => {
      const principal = invocation === undefined ? undefined : tenantOf(invocation.peer.principal)
      if (principal === undefined || !hasRole(principal, 'tenant-admin')) return undefined
      return startFor(principal.tenantId)
    },
  })

  const tenantId = ctx.workainIdentity.organizationId
  // harness-control#2443 S7: plugin route grants come from the mounted packages, read per request
  // and recollected when the mounted set changes. Without a Loader nothing is mounted: core grants only.
  const pluginGrants = pluginGrantSource(
    () => {
      const loader = ctx.get('loader') as { entries(): Iterable<LoaderEntryLike> } | undefined
      if (loader === undefined) return []
      const packages = ctx.get('pluginPackages') as PluginPackagesLike | undefined
      return mountedPackages(loader.entries(), packages, ctx.baseUrl)
    },
    VETTED_ROUTE_OVERLAY,
    {
      refused: (pkg, reason) => { ctx.logger.error(`workain-org-scope: route grants of ${pkg} refused, nothing granted: ${reason}`) },
      granted: (sources) => { ctx.logger.info(`workain-org-scope: plugin route grants from ${JSON.stringify(sources)}`) },
    },
  )
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() }, 'workain-org-scope: rebuild and board access cancellation')
  ctx.provide('workainPeerBoardAccess', {
    allows(principal, workspaceId, sessionId, source) {
      if (lifetime.signal.aborted || !tenantId || !principal || !workspaceId || !sessionId) return false
      const paths = { board: '/api/dsh-board', tracker: '/api/dsh-board.tracker' }
      if (!Object.hasOwn(paths, source)) return false
      try {
        const tenant = tenantOf(principal)
        const identity = ctx.get('workainIdentity')
        if (identity?.organizationId !== tenantId || tenant?.tenantId !== tenantId || !tenant.subjectId) return false
        // The peer's effective role is a ceiling, even if the Host now knows the person as an admin.
        const current = identity.currentRole(tenant)
        if (current !== 'tenant-admin' && current !== 'tenant-member') return false
        if (!Array.isArray(tenant.roles) || tenant.roles.length !== 1) return false
        const role: unknown = tenant.roles[0]
        if (role !== 'tenant-member' && !(role === 'tenant-admin' && current === 'tenant-admin')) return false
        if (!store.isFresh(tenantId, Date.now()) || !store.allowsWorkspace(tenantId, workspaceId)
          || !store.allowsSession(tenantId, sessionId)) return false
        const workspace = ctx.get('workspaceRegistry')?.get(workspaceId as WorkspaceId)
        if (workspace?.id !== workspaceId || !workspace.sessionIds.includes(sessionId as SessionId)) return false
        const grant = routeGrantOf(paths[source], pluginGrants())
        return grant?.owner === 'dsh-board' && allowsMethod(tenant, 'GET', grant)
      } catch (_error) {
        // Unreadable identity, scope or plugin state cannot authorize a read.
        return false
      }
    },
  })
  if (tenantId === undefined) {
    // workain-identity already refuses every request and logged why; there is no scope to feed.
    ctx.logger.warn('workain-org-scope: no organization id; the scope projection stays empty')
    return
  }
  const sessions = new Set<string>()
  /** The session that started a subagent's session. */
  const startedBy = new Map<string, string>()
  const know = ({ id, origin, parentSession }: Pick<SessionHeader, 'id' | 'origin' | 'parentSession'>): void => {
    sessions.add(String(id))
    if (origin === 'subagent' && parentSession !== undefined) startedBy.set(String(id), String(parentSession))
  }
  const peopleAdmission = createFetchAdmission(store, tenantId, () => Date.now(), pluginGrants, admitFile(tenantId))
  const views = ctx.get('workainViews')
  const viewHost: ViewHost | undefined = views && {
    views,
    sessions: () => sessions,
    rootOf: (sessionId) => {
      if (!startedBy.has(sessionId)) return sessions.has(sessionId) ? sessionId : undefined
      let root = sessionId
      const seen = new Set<string>()
      for (let parent = startedBy.get(root); parent !== undefined; parent = startedBy.get(root)) {
        if (seen.has(root)) return undefined
        seen.add(root)
        root = parent
      }
      return sessions.has(sessionId) && sessions.has(root) ? root : undefined
    },
    workspaces: () => ctx.get('workspaceRegistry')?.list() ?? [],
    folderOf: sessionId => fileRootOf(ctx, sessionId),
    admitFile: admitFile(tenantId),
    changedFile: (sessionId, seq, index) =>
      (ctx.get('workspaceChanges') as ChangeSummaries | undefined)?.summary(sessionId, seq)?.files[index],
    ownsJob: (sessionId, jobId) => {
      try {
        return (ctx.get('jobs') as JobOwners | undefined)?.get(jobId, sessionId).owner === sessionId
      } catch {
        // It throws for a job of another session and for one it does not know.
        return false
      }
    },
  }
  const viewAdmission = viewHost && createViewAdmission(viewHost, path => routeGrantOf(path, pluginGrants()))
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => scope.connection.fetch.registerAdmission(
      request => viewOf(request.peer.principal) === undefined ? peopleAdmission(request) : viewAdmission?.(request) ?? false,
    ), 'workain-org-scope: exact-route admission')
  })
  if (viewHost !== undefined) {
    ctx.inject(['remoteAccess'], (scope) => {
      scope.effect(() => scope.remoteAccess.registerPolicy('tenant-view', viewPolicy(viewHost)), 'workain-org-scope: views')
      scope.effect(() => viewHost.views.onChange((view) => { scope.remoteAccess.invalidate(view) }), 'workain-org-scope: view changes')
    })
  }

  let workspaces: readonly string[] = []
  /**
   * Whether the workspaces were read once. Until then nothing is published (harness-control#3002): a page's workspace
   * stream filters its opening list by the scope of that moment and gets no other one, while a refused page tries again.
   */
  let complete = false
  const publish = (): void => {
    if (!complete) return
    store.put({ tenantId, sessionIds: [...sessions], workspaceIds: workspaces, roles: {}, fetchedAtMs: Date.now() })
  }
  const readWorkspaces = (): void => {
    // Absent while it loads, too.
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined) return
    const list = registry.list()
    complete = true
    workspaces = list.map(workspace => String(workspace.id))
    for (const workspace of list) for (const id of workspace.sessionIds) sessions.add(String(id))
  }

  let rebuilding = false
  const rebuild = async (): Promise<void> => {
    if (rebuilding) return
    rebuilding = true
    try {
      const query = ctx.get('sessionQuery')
      if (query !== undefined) {
        for (const record of await query.listSessions(lifetime.signal)) know(record.header)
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
    know(session.header)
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
  // The first scope waits for the registry, not for the timer. A rebuild that is running reads it at its end.
  ctx.inject(['workspaceRegistry'], () => { void rebuild() })
  // Stored sessions are listed as soon as they can be.
  ctx.inject(['sessionQuery'], () => { void rebuild() })
  void rebuild()
}

export const name = 'workain-org-scope'
export const inject = ['tenantScope', 'tenantBindings', 'workainIdentity']
