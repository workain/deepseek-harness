/**
 * What an admin sees while they view a person's work (harness-control#2938): a list of allowed reads.
 *
 * Every action and route that is not listed here is refused, also one that a plugin adds later. An action belongs here
 * only when it changes nothing and wakes nothing: a method that looks up an `Agent` or `Session` may load a sleeping
 * session, and that can add to its log. {@link VIEW_REFUSED_READS} names the reads that are left out for this.
 *
 * What a listed action may show is harness-control's to say, call by call (`workainViews`):
 *
 * - names, in lists and in the events that update them: the sessions of the view. A row carries more than names, so
 *   {@link ROW_PROJECTIONS} says what stays in it until the session is opened;
 * - content, and files in the folder of a session: a session that harness-control has put on record and said yes to
 *   within the last 10 seconds;
 * - a search: the same, for its text.
 *
 * A subagent's session counts as the session that started it, for scope and for the record.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/views
 */

import { posix } from 'node:path'
import type {
  RemoteAccessAction, RemoteAccessBinding, RemoteAccessDecision, RemoteAccessPolicy, RemoteAccessRequest, RemoteAccessRole,
} from '@deepseek-ai/dsh-api-remote-access/types'
import type {
  ConnectionFetchAdmission, ConnectionFetchAdmissionAnswer, ConnectionFetchAdmissionRequest,
} from '@deepseek-ai/dsh-client-connection'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { viewOf, type ViewPrincipal, type WorkainViews } from '@deepseek-ai/dsh-workain-identity'
import { containedIn, fileCallContained, fileCallTarget, hostTarget } from './files.ts'
import type { FetchRouteGrant } from './route-grants.ts'
import { isSecretPath } from './secret-paths.ts'

const SEARCH = 'session/search'
const CONTROL = 'session/control'
const JOB_FOLLOW = 'job/follow'

/** Reads about no session in particular. Those that list sessions are filtered by the session roles below. */
export const VIEW_GLOBAL_ROLE: RemoteAccessRole<'global'> = {
  name: 'workain:view',
  resource: 'global',
  actions: [
    'session/list', SEARCH, CONTROL, 'session/modelCatalog', 'workspace/follow',
    'agentPresets/list', 'permissionPresets/catalog', 'officeKit/generation', 'betterWorkspaceTitles/read',
  ],
}

/** Names and states of the sessions of the view. */
export const VIEW_NAMES_ROLE: RemoteAccessRole<'session'> = {
  name: 'workain:view-names',
  resource: 'session',
  actions: [
    'session/list', SEARCH, 'workspace/follow', 'betterWorkspaceTitles/read',
    'event:api-session/activity', 'event:api-session/added', 'event:api-session/status',
  ],
}

/** The content of one opened session. */
export const VIEW_CONTENT_ROLE: RemoteAccessRole<'session'> = {
  name: 'workain:view-content',
  resource: 'session',
  actions: [
    'session/attachment', 'session/events', 'session/follow', 'session/observeEvent', 'session/observeProjections',
    'session/observeState', 'session/page', 'session/projections', 'session/state', 'session/wait',
    'messageFeedback/list', 'toolResults/watch', 'job/list', 'job/follow',
  ],
}

/** The queue and other live state of the opened sessions, in the one stream that carries all of them. */
export const VIEW_CONTROL_ROLE: RemoteAccessRole<'session'> = {
  name: 'workain:view-control',
  resource: 'session',
  actions: [CONTROL],
}

/** File actions that answer with content; the others in {@link VIEW_FILES_ROLE} answer with names and sizes. */
const FILE_CONTENT: ReadonlySet<string> = new Set(['workspaceFiles/read', 'workspaceFiles/readBytes', 'officeKit/render'])

/** Files in the folder of one opened session. */
export const VIEW_FILES_ROLE: RemoteAccessRole<'session'> = {
  name: 'workain:view-files',
  resource: 'session',
  actions: [
    'workspaceFiles/changes', 'workspaceFiles/list', 'workspaceFiles/search', 'workspaceFiles/stat',
    ...FILE_CONTENT as Set<RemoteAccessAction>,
  ],
}

/** A workspace that holds a session of the view. */
export const VIEW_WORKSPACE_ROLE: RemoteAccessRole<'workspace'> = {
  name: 'workain:view-workspace',
  resource: 'workspace',
  actions: ['workspace/follow'],
}

/** Every role of a view. */
export const VIEW_ROLES = [
  VIEW_GLOBAL_ROLE, VIEW_NAMES_ROLE, VIEW_CONTENT_ROLE, VIEW_CONTROL_ROLE, VIEW_FILES_ROLE, VIEW_WORKSPACE_ROLE,
] as const

/** Reads that people or the design (§9.2) have and a view has not, and why. */
export const VIEW_REFUSED_READS: Readonly<Partial<Record<RemoteAccessAction, string>>> = {
  'goals/get': 'loads a sleeping session',
  'commands/list': 'loads a sleeping session',
  'fileReferences/list': 'loads a sleeping session',
  'skills/list': 'can write the working folder into the log of a running session',
  'schedule/list': 'answers with the tasks of everybody in the organization',
  'schedule/catalog': 'answers with the tasks of everybody in the organization',
  'schedule/view': 'answers for any task, also of sessions outside the view',
  'schedule/history': 'answers for any task, also of sessions outside the view',
  'terminal/list': 'refused to everybody here; so a view does not say that a terminal is open',
  'terminal/watch': 'refused to everybody here; so a view does not say that a terminal is open',
  'extendedSchedules/invoke': 'reads and writes through one action',
}

/**
 * What a row of a session that is not opened shows of its projections: the title, and whether and when it was used.
 * The others can hold content, such as queued messages, open questions and goals, and a new one may too.
 */
export const ROW_PROJECTIONS: ReadonlySet<string> = new Set(['title', 'sessionListMetadata'])

/** What the rules of a view need to know about this Host. */
export interface ViewHost {
  readonly views: WorkainViews
  /** Every session of this Host. */
  sessions(): Iterable<string>
  /**
   * @param sessionId - any session id.
   * @returns the session a person started that this one belongs to, itself for most; `undefined` when it is not known.
   */
  rootOf(sessionId: string): string | undefined
  /** @returns every workspace of this Host with its sessions. */
  workspaces(): readonly { readonly id: string; readonly sessionIds: readonly string[] }[]
  /**
   * @param sessionId - a session.
   * @returns the folder its files are read in; `undefined` refuses.
   */
  folderOf(sessionId: string): string | undefined
  /**
   * @param path - an absolute path.
   * @returns whether it lies in a workspace of the organization and in no Host's own directory.
   */
  admitFile(path: string): boolean
  /**
   * @param sessionId - the session that recorded a change summary.
   * @param seq - the summary's event.
   * @param index - a file in it.
   * @returns the file's path, and the one it had before if it was renamed; `undefined` when the Host does not have it.
   */
  changedFile(sessionId: string, seq: number, index: number): { readonly path: string; readonly oldPath?: string } | undefined
  /**
   * @param sessionId - a session.
   * @param jobId - a background job.
   * @returns whether the job belongs to exactly this session. A job without an owner belongs to none, and can be anybody's.
   */
  ownsJob(sessionId: string, jobId: string): boolean
}

/** Whether content at `target`, asked for as `spelled`, may be shown: no link leads from a harmless name to a secret. */
function contentAllowed(host: ViewHost, root: string, spelled: string, target: string): boolean {
  const realRoot = hostTarget('/', root)
  const below = (base: string, path: string): string => path.startsWith(`${base}/`) ? path.slice(base.length + 1) : posix.basename(path)
  return realRoot !== undefined && host.admitFile(target)
    && !isSecretPath(below(root, posix.resolve(root, spelled))) && !isSecretPath(below(realRoot, target))
}

/** Whether one file call stays in the folder of the session, and shows no secret file. */
function fileCallAllowed(host: ViewHost, sessionId: string, action: string, args: Readonly<Record<string, unknown>> | undefined): boolean {
  const root = host.folderOf(sessionId)
  if (root === undefined || !fileCallContained(action, args, root)) return false
  if (!FILE_CONTENT.has(action)) return true
  const target = fileCallTarget(args, root)
  return target !== undefined && contentAllowed(host, root, target.spelled, target.real)
}

/** The part of `SessionSummary` a view decides on. */
interface Row {
  readonly sessionId: string
  readonly projections?: { readonly values: Readonly<Record<string, unknown>> }
}

/** One row of a session list, without the content of a session that is not opened. */
function narrowRow(row: Row, opened: boolean): Row {
  if (opened || row.projections === undefined) return row
  const { projections, ...rest } = row
  const values = Object.entries(projections.values).filter(([key]) => ROW_PROJECTIONS.has(key))
  return values.length === 0 ? rest : { ...rest, projections: { ...projections, values: Object.fromEntries(values) } }
}

function jobOf(args: Readonly<Record<string, unknown>>): string {
  return String(Reflect.get(args.request as object, 'jobId'))
}

function searchText(args: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const request = args?.request
  const query: unknown = typeof request === 'object' && request !== null ? Reflect.get(request, 'query') : undefined
  return typeof query === 'string' && query.trim() !== '' ? query : undefined
}

/** One question to a condition; without `args` it is about the action alone. */
interface Asked {
  readonly action: string
  readonly args?: Readonly<Record<string, unknown>>
}

const answer = (allowed: boolean, reason: string): RemoteAccessDecision => allowed ? { kind: 'allow' } : { kind: 'deny', reason }

/**
 * @param host - this Host.
 * @returns the access policy of `tenant-view` callers.
 */
export function viewPolicy(host: ViewHost): RemoteAccessPolicy<ViewPrincipal> {
  const { views } = host
  const needsSession: ReadonlySet<string> = new Set([...VIEW_CONTENT_ROLE.actions, ...VIEW_FILES_ROLE.actions])
  const listed: ReadonlySet<string> = new Set(VIEW_ROLES.flatMap(role => [...role.actions]))
  return {
    passive: true,

    async prepare(request: RemoteAccessRequest<ViewPrincipal>): Promise<void> {
      const { principal, action, resources, args } = request
      if (!listed.has(action)) return
      await views.confirm(principal)
      const text = action === SEARCH ? searchText(args) : undefined
      if (text !== undefined) await views.confirm(principal, { kind: 'search', id: text })
      if (!needsSession.has(action)) return
      for (const resource of resources) {
        const root = resource.kind === 'session' ? host.rootOf(resource.id) : undefined
        if (root !== undefined) await views.confirm(principal, { kind: 'session', id: root })
      }
    },

    bindings(principal): readonly RemoteAccessBinding[] {
      const names = views.sessions(principal)
      if (names === undefined) return []
      const opened = views.opened(principal)
      const shown = new Map<string, string>()
      for (const id of host.sessions()) {
        const root = host.rootOf(id)
        if (root !== undefined && (names.has(root) || opened.has(root))) shown.set(id, root)
      }
      return [
        {
          role: VIEW_GLOBAL_ROLE,
          resource: { kind: 'global' },
          condition: ({ action, args }: Asked) => {
            if (action !== SEARCH || args === undefined) return answer(true, '')
            const text = searchText(args)
            return answer(text !== undefined && views.searched(principal, text), 'view-not-confirmed')
          },
        },
        ...[...shown].flatMap(([id, root]): RemoteAccessBinding[] => {
          const resource = { kind: 'session', id: id as SessionId } as const
          const confirmed = (): boolean => views.opened(principal).has(root)
          return [
            { role: VIEW_NAMES_ROLE, resource },
            // Without arguments this is the page's list of what it may call; each call then asks for its own yes.
            {
              role: VIEW_CONTENT_ROLE,
              resource,
              condition: ({ action, args }: Asked) => args !== undefined && !confirmed() ? answer(false, 'view-not-confirmed')
                : answer(args === undefined || action !== JOB_FOLLOW || host.ownsJob(id, jobOf(args)), 'view-job-not-shown'),
            },
            { role: VIEW_CONTROL_ROLE, resource, condition: () => answer(confirmed(), 'view-not-confirmed') },
            {
              role: VIEW_FILES_ROLE,
              resource,
              condition: ({ action, args }: Asked) => args !== undefined && !confirmed() ? answer(false, 'view-not-confirmed')
                : answer(args === undefined || fileCallAllowed(host, id, action, args), 'view-file-not-shown'),
            },
          ]
        }),
        ...host.workspaces().filter(workspace => workspace.sessionIds.some(id => shown.has(id)))
          .map(({ id }) => ({ role: VIEW_WORKSPACE_ROLE, resource: { kind: 'workspace', id: id as WorkspaceId } as const })),
      ]
    },

    narrow(principal, action, value) {
      const row = (each: Row): Row => {
        const root = host.rootOf(each.sessionId)
        return narrowRow(each, root !== undefined && views.opened(principal).has(root))
      }
      switch (action) {
        case 'session/list': {
          const list = value as { readonly items: readonly Row[] }
          return { ...list, items: list.items.map(row) }
        }
        case 'event:api-session/added':
          return (value as readonly Row[]).map(row)
        case 'job/list': {
          // It also lists the jobs without an owner, to every session.
          const frame = value as { readonly jobs: readonly { readonly owner?: string }[] }
          return { ...frame, jobs: frame.jobs.filter(job => job.owner !== undefined) }
        }
        default:
          return value
      }
    },

    explain: request => listed.has(request.action) ? undefined : 'view-read-only',
    // Two views are two callers, also of one admin; nothing a person recorded belongs to a view.
    sameCaller: () => false,
  }
}

/** A whole, non-negative number in a query. */
function coordinate(value: string | null): number | undefined {
  return value !== null && /^\d{1,15}$/u.test(value) ? Number(value) : undefined
}

/**
 * Build the exact-route admission for views. Only routes granted with `view` are open, and each asks for a yes.
 * @param host - this Host.
 * @param grantOf - the grant of a path, as for people.
 * @returns the admission; it refuses everybody who is not a view, and lets no cache keep what it admits, so that
 *   nothing stays readable in the browser after the view.
 */
export function createViewAdmission(host: ViewHost, grantOf: (path: string) => FetchRouteGrant | undefined): ConnectionFetchAdmission {
  const { views } = host
  const admits = async ({ path, method, url, peer }: ConnectionFetchAdmissionRequest): Promise<boolean> => {
    const view = viewOf(peer.principal)
    const grant = grantOf(path)
    if (view === undefined || grant?.view !== true || !grant.methods.includes(method)) return false
    const query = url.searchParams
    // The handlers read the first value, so a second one would be decided by nobody.
    if ([...query.keys()].some((name, index, all) => all.indexOf(name) !== index)) return false
    const sessionId = query.get('sessionId')
    const root = sessionId === null ? undefined : host.rootOf(sessionId)
    if (sessionId !== null && root === undefined) return false
    await views.confirm(view, root === undefined ? undefined : { kind: 'session', id: root })
    if (views.sessions(view) === undefined || root !== undefined && !views.opened(view).has(root)) return false
    switch (path) {
      case '/api/file': {
        const file = query.get('path')
        // The page names no session here, so the file must be in the folder of one that is open.
        return file !== null && posix.isAbsolute(file) && [...views.opened(view)].some((id) => {
          const folder = host.folderOf(id)
          const target = folder !== undefined && containedIn(folder, file) ? hostTarget(folder, file) : undefined
          return folder !== undefined && target !== undefined && contentAllowed(host, folder, file, target)
        })
      }
      case '/api/changes.diff': {
        const seq = coordinate(query.get('seq'))
        const index = coordinate(query.get('index'))
        const file = sessionId === null || seq === undefined || index === undefined ? undefined : host.changedFile(sessionId, seq, index)
        return file !== undefined && !isSecretPath(file.path) && (file.oldPath === undefined || !isSecretPath(file.oldPath))
      }
      case '/api/changes.summary':
      case '/api/present.host':
        return sessionId !== null
      default:
        return true
    }
  }
  return async (request): Promise<ConnectionFetchAdmissionAnswer> => await admits(request) ? 'no-store' : false
}
