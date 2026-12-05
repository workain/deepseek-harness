/**
 * Session-tree wiring for the forge plugin (harness-control#2263, W1.0). Before a session's step runs,
 * a session whose settings require a tree and whose working directory is a source checkout gets its own
 * tree, its working directory moves there, and its sandbox write root is confined to the tree. A session
 * already working inside a registered tree (a subagent that inherited its parent's directory) is
 * confined to that tree. Nothing is removed here; reclaiming is the smart-archiving lifecycle (W1.3).
 */

import { realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { git } from './git.ts'
import { issueFromText, slugFromText, type NameVariables } from './naming.ts'
import { TreePool, type TreeRecord } from './pool.ts'
import { parseConfig, parseSessionSettings, placementOf, resolveSettings, type Layer, type LayerValues, type Placement, type TreeSettings } from './settings.ts'

interface SessionLike { id: unknown; header: { cwd?: string; parentSession?: unknown } }
interface AgentLike { session: SessionLike }
/** The text parts of a user message as the pre-step hands them over; other blocks are ignored. */
interface MessageLike { content?: readonly { type?: string; text?: string }[] }
interface WorkspaceLike { id: string; title?: string; path?: string; sessionIds?: readonly unknown[] }

/** Services the wiring uses; a structural subset of the plugin context. */
export interface TreeContext {
  on(event: string, listener: (...args: any[]) => unknown): unknown // Cordis event listeners are typed by declaration merging in their packages.
  inject(deps: string[], callback: (scope: any) => void): unknown // Cordis scope, typed by the injected services.
  effect(fn: () => () => unknown): unknown
  workingDirectory: { get(session: SessionLike): string; set(agent: AgentLike, path: string, signal?: AbortSignal): Promise<string> }
  workspaceRegistry: { list(): Iterable<WorkspaceLike> | Promise<Iterable<WorkspaceLike>> }
  tools: { register(tool: object): () => unknown }
  logger?: { warn?(message: string): void; info?(message: string): void }
}

interface Confinement { path: string; record: TreeRecord; dispose: () => unknown }
interface SandboxPolicyLike {
  confineWorkspaceRoot?(session: SessionLike, directory: string): () => unknown
}

/** Effective settings of one workspace, as shown by the settings card. */
export interface WorkspaceSettingsView {
  id: string
  title?: string
  kind: 'git' | 'folder'
  placement: Placement
  settings: TreeSettings
  sources: Record<string, Layer>
  ignored: string[]
}

/** The tree wiring's handles, returned for tests and disposal. */
export interface TreeWiring {
  pool: TreePool
  /** The tree each live session is confined to. */
  confinedPath(session: SessionLike): string | undefined
  /**
   * Record a session's own settings (a start option or a spawn parameter). They can only tighten the
   * organization and workspace values; a subagent without its own values uses its parent's.
   * @throws when a key is unknown, invalid, or not settable by a session.
   */
  setSessionSettings(sessionId: string, raw: unknown): void
  /** Effective settings of every registered workspace, with sources and refused values. */
  workspaceSettings(): Promise<WorkspaceSettingsView[]>
}

const GIT_PROBE_MS = 30_000

/**
 * Register the session-tree hooks and the read-only `session_tree` tool.
 * @param ctx - the plugin context.
 * @param raw - the plugin's `branchesInSessions` config; validated here, so misconfiguration fails the load.
 * @param pool - tree pool; a new one by default.
 * @returns handles for inspection.
 */
export function applyTrees(ctx: TreeContext, raw: unknown, pool = new TreePool()): TreeWiring {
  const config = parseConfig(raw)
  let sandboxPolicy: SandboxPolicyLike | undefined
  ctx.inject(['sandboxPolicy'], scope => {
    sandboxPolicy = scope.sandboxPolicy
    scope.effect(() => () => { sandboxPolicy = undefined })
  })
  const confinements = new WeakMap<SessionLike, Confinement>()
  const owned = new Map<string, TreeRecord>()
  const pending = new WeakMap<SessionLike, Promise<void>>()
  // Held for the Host's lifetime; W1.2 records start options in the session log and re-registers them on resume.
  const sessionValues = new Map<string, LayerValues>()
  const titles = new Map<string, string>()
  const sessionSettingsOf = (session: SessionLike): LayerValues =>
    sessionValues.get(String(session.id)) ?? (session.header.parentSession === undefined ? {} : sessionValues.get(String(session.header.parentSession)) ?? {})

  const workspaceOf = async (session: SessionLike, cwd: string): Promise<WorkspaceLike | undefined> => {
    const workspaces = [...await ctx.workspaceRegistry.list()]
    const members = workspaces.filter(workspace => workspace.sessionIds?.some(id => String(id) === String(session.id)))
    if (members.length > 1) throw new Error('workain-forge: the session belongs to more than one workspace.')
    return members[0] ?? workspaces.find(workspace => workspace.path !== undefined && (workspace.path === session.header.cwd || workspace.path === cwd))
  }

  const guardAvailable = (session: SessionLike, required: boolean): boolean => {
    if (sandboxPolicy?.confineWorkspaceRoot !== undefined) return true
    if (required) throw new Error('workain-forge: this Host cannot confine a session to its own tree (sandbox-policy without confineWorkspaceRoot), so writing steps are blocked to protect the shared checkout. Update the Host, or set branchesInSessions.guard.require to false to accept unprotected trees.')
    ctx.logger?.warn?.(`workain-forge: session ${String(session.id)} works in its tree without write confinement; the source checkout stays writable.`)
    return false
  }

  const confine = (session: SessionLike, record: TreeRecord, required: boolean) => {
    const current = confinements.get(session)
    if (current?.path === record.path) return
    if (!guardAvailable(session, required)) return
    // The tree is the only write root: no directory outside it (mirror, registry, source) is ever granted.
    const dispose = sandboxPolicy!.confineWorkspaceRoot!(session, record.path)
    current?.dispose()
    confinements.set(session, { path: record.path, record, dispose })
  }

  /**
   * The Git checkout root of a workspace, probed at the workspace's own path (never at a directory a
   * session chose), or undefined when the workspace is not in a checkout. Cached per path for the Host's lifetime.
   */
  const sources = new Map<string, Promise<string | undefined>>()
  const sourceOf = (workspace: WorkspaceLike): Promise<string | undefined> => {
    const path = workspace.path
    if (path === undefined) return Promise.resolve(undefined)
    let found = sources.get(path)
    if (found === undefined) {
      found = (async () => {
        const real = await realpath(path).catch(() => undefined)
        if (real === undefined) return undefined
        const top = await git(['rev-parse', '--show-toplevel'], { cwd: real, timeoutMs: GIT_PROBE_MS, allow: [0, 128] }).catch(() => undefined)
        return top?.code === 0 ? top.stdout.trim() : undefined
      })()
      sources.set(path, found)
      void found.then(value => { if (value === undefined) sources.delete(path) })
    }
    return found
  }

  /** Pool directories the Host computes from the workspace registry and settings; never derived from a session's path. */
  const workspaceDirectories = async (): Promise<string[]> => {
    const directories: string[] = []
    for (const workspace of await ctx.workspaceRegistry.list()) {
      const source = await sourceOf(workspace)
      if (source === undefined) continue
      const directory = await pool.workspaceDirectory(source, resolveSettings(config, workspace.id), workspace.id).catch(() => undefined /* refused pool root: that workspace never gets trees */)
      if (directory !== undefined) directories.push(directory)
    }
    return directories
  }

  /**
   * Name variables for a new tree, known before its first step: the slug from the session title when
   * one exists, else from the first user message, else a `session-<4>` placeholder; the issue from the
   * same text. The branch is named once, at creation: renaming it later would run Host Git in a tree
   * the session can write.
   */
  const nameVariables = (session: SessionLike, workspace: WorkspaceLike, messages: readonly MessageLike[]): Omit<NameVariables, 'session'> => {
    const text = messages.flatMap(message => message.content ?? []).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
    const title = titles.get(String(session.id))
    const issue = issueFromText(title ?? '') ?? issueFromText(text)
    const workspaceSlug = slugFromText(workspace.title ?? '')
    return {
      slug: slugFromText(title ?? '') ?? slugFromText(text) ?? `session-${String(session.id).replace(/[^a-z0-9]/gi, '').slice(-4).toLowerCase() || 'new'}`,
      date: new Date().toISOString().slice(0, 10).replaceAll('-', ''),
      ...issue === undefined ? {} : { issue },
      ...workspaceSlug === undefined ? {} : { workspace: workspaceSlug },
    }
  }

  const ensure = async (agent: AgentLike, signal: AbortSignal, messages: readonly MessageLike[]): Promise<void> => {
    const session = agent.session
    const confined = confinements.get(session)
    if (confined !== undefined) {
      if (!await pool.present(confined.path)) throw new Error(`workain-forge: this session's tree ${confined.path} is missing; the session stays blocked instead of falling back to the shared checkout. Restoring a removed tree arrives with smart archiving (W1.3).`)
      return
    }
    const cwd = ctx.workingDirectory.get(session)
    const shared = await pool.treeContaining(cwd, await workspaceDirectories())
    if (shared !== undefined) {
      if (!await pool.present(shared.path)) throw new Error(`workain-forge: the tree ${shared.path} is missing.`)
      confine(session, shared, true)
      return
    }
    const workspace = await workspaceOf(session, cwd)
    if (workspace === undefined) return
    const settings = resolveSettings(config, workspace.id, sessionSettingsOf(session))
    for (const message of settings.ignored) ctx.logger?.warn?.(`workain-forge: ${message}`)
    // The source is the workspace's own checkout: a session working elsewhere (say, its own repository in a
    // temporary directory) gets no tree from it, and Host Git never runs in that directory.
    const source = await sourceOf(workspace)
    if (placementOf(settings, source === undefined ? 'folder' : 'git').placement !== 'tree' || source === undefined) return
    const below = relative(source, await realpath(cwd).catch(() => cwd))
    if (below === '..' || below.startsWith('../')) return
    guardAvailable(session, settings.guard.require)
    const record: TreeRecord = await pool.create({
      source, workspaceId: workspace.id, sessionId: String(session.id), settings, signal,
      vars: nameVariables(session, workspace, messages),
    })
    owned.set(record.sessionId, record)
    if (record.staleReason !== null) ctx.logger?.warn?.(`workain-forge: session ${String(session.id)} tree is based on a stale origin/${record.defaultBranch}: ${record.staleReason}`)
    confine(session, record, settings.guard.require)
    const target = below !== '' && await pool.present(join(record.path, below)) ? join(record.path, below) : record.path
    await ctx.workingDirectory.set(agent, target, signal)
  }

  ctx.on('session/event', (session: { id: unknown }, event: { type?: string; data?: { title?: unknown } }) => {
    if (event.type === 'session/title' && typeof event.data?.title === 'string') titles.set(String(session.id), event.data.title)
  })
  ctx.on('agent/pre-step', async (payload: { agent: AgentLike; signal: AbortSignal; messages?: readonly MessageLike[] }, next: () => Promise<unknown>) => {
    const session = payload.agent.session
    const previous = pending.get(session) ?? Promise.resolve()
    const run = previous.then(() => ensure(payload.agent, payload.signal, payload.messages ?? []))
    pending.set(session, run.catch(() => undefined))
    await run
    return next()
  })
  ctx.on('agent/disposed', ({ agent }: { agent: AgentLike }) => {
    titles.delete(String(agent.session.id))
    confinements.get(agent.session)?.dispose()
    confinements.delete(agent.session)
  })
  ctx.on('workspace/session-archived', async ({ sessionId }: { sessionId: unknown }) => {
    // Recorded only: no tree is removed, and children's trees are pool siblings, never inside the parent's tree.
    const record = owned.get(String(sessionId))
    if (record !== undefined) owned.set(record.sessionId, await pool.markArchived(record))
  })

  ctx.effect(() => ctx.tools.register({
    name: 'session_tree',
    description: 'Show this session\'s own Git tree: path, branch, the default branch it started from, the base commit and whether that base was freshly fetched. Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args: unknown, result: string) => [{ type: 'text', text: result }] },
    execute: async (_args: unknown, exec: { agent?: AgentLike }) => {
      if (exec.agent === undefined) throw new Error('A calling session is required.')
      const record = confinements.get(exec.agent.session)?.record
      if (record === undefined) return JSON.stringify({ tree: null, reason: 'This session works in its workspace directory, not in an own tree.' })
      const { source: _source, ...visible } = record
      return JSON.stringify({ tree: visible, shared: record.sessionId !== String(exec.agent.session.id) })
    },
  }))

  return {
    pool,
    confinedPath: session => confinements.get(session)?.path,
    setSessionSettings: (sessionId, raw) => { sessionValues.set(sessionId, parseSessionSettings(raw)) },
    workspaceSettings: async () => {
      const views: WorkspaceSettingsView[] = []
      for (const workspace of await ctx.workspaceRegistry.list()) {
        const { sources, ignored, ...settings } = resolveSettings(config, workspace.id)
        const kind = await sourceOf(workspace) === undefined ? 'folder' : 'git'
        views.push({ id: workspace.id, ...workspace.title === undefined ? {} : { title: workspace.title }, kind, placement: placementOf(settings, kind), settings, sources, ignored })
      }
      return views
    },
  }
}
