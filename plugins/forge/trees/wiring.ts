/**
 * Session-tree wiring for the forge plugin (harness-control#2263, W1.0). Before a session's step runs,
 * a session whose settings require a tree and whose working directory is a source checkout gets its own
 * tree, its working directory moves there, and its sandbox write root is confined to the tree. A session
 * already working inside a registered tree (a subagent that inherited its parent's directory) is
 * confined to that tree. Nothing is removed here; reclaiming is the smart-archiving lifecycle (W1.3).
 */

import { realpath, statfs } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { TreeArchiver } from './archive.ts'
import { git } from './git.ts'
import { issueFromText, slugFromText, type NameVariables } from './naming.ts'
import { TreePool, type TreeRecord } from './pool.ts'
import { parseConfig, parseSessionSettings, placementOf, resolveSettings, type ArchiveSettings, type Layer, type LayerValues, type Placement, type TreeSettings } from './settings.ts'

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
  /** Run one archive sweep now (it also runs every `archive.sweep_interval_ms`); resolves when it is done. */
  sweep(): Promise<void>
  /** Resolve when archive work started by events has settled. */
  drain(): Promise<void>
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
  const archiver = new TreeArchiver(pool)
  /** Serialises steps, restores and archives that touch one key (a session id or a tree path). */
  const locks = new Map<string, Promise<unknown>>()
  const exclusive = <T>(key: string, body: () => Promise<T>): Promise<T> => {
    const run = (locks.get(key) ?? Promise.resolve()).then(body, body)
    const tail = run.then(() => undefined, () => undefined)
    locks.set(key, tail)
    void tail.then(() => { if (locks.get(key) === tail) locks.delete(key) })
    return run
  }
  /** Live sessions confined to each tree path in this Host; a tree with one is never archived. */
  const live = new Map<string, Set<SessionLike>>()
  const lastActive = new Map<string, number>()
  const ACTIVE_WRITE_MS = 3_600_000
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() })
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
    const release = sandboxPolicy!.confineWorkspaceRoot!(session, record.path)
    current?.dispose()
    const holders = live.get(record.path) ?? new Set<SessionLike>()
    holders.add(session); live.set(record.path, holders)
    const dispose = () => { release(); holders.delete(session); if (holders.size === 0 && live.get(record.path) === holders) live.delete(record.path) }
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

  /**
   * Make a recorded tree usable and confine the session to it: an archived tree is restored into its
   * path first (`archive.restore_on_wake: auto`), or the step is refused (`never`). A tree that is gone
   * without an archive blocks the session instead of falling back to the shared checkout.
   */
  const enter = (session: SessionLike, record: TreeRecord, required: boolean, signal: AbortSignal): Promise<TreeRecord> => exclusive(`tree:${record.path}`, async () => {
    const workspaceDir = dirname(dirname(record.path))
    let current = (await pool.readRegistry(workspaceDir)).trees[record.sessionId] ?? record
    if (current.state === 'archived') {
      const settings = resolveSettings(config, current.workspaceId, sessionSettingsOf(session)).archive
      if (settings.restoreOnWake !== 'auto') throw new Error(`workain-forge: the tree ${current.path} is archived as ${current.archives?.at(-1)?.ref ?? '(none)'}; archive.restore_on_wake is "never", so the session stays blocked until it is restored.`)
      const remote = (await git(['config', '--get', 'remote.origin.url'], { cwd: join(workspaceDir, 'mirror.git'), timeoutMs: GIT_PROBE_MS })).stdout.trim()
      current = await archiver.restore(workspaceDir, current, remote, signal)
      ctx.logger?.info?.(`workain-forge: restored ${current.path} from ${current.restoredFrom ?? 'its archive'} for session ${String(session.id)}`)
    }
    if (!await pool.present(current.path)) throw new Error(`workain-forge: the tree ${current.path} is missing and has no archive; the session stays blocked instead of falling back to the shared checkout.`)
    confine(session, current, required)
    return current
  })

  /** Record activity of a tree at most hourly; the idle trigger reads it. */
  const touch = (record: TreeRecord) => {
    const now = Date.now()
    if (now - (lastActive.get(record.path) ?? 0) < ACTIVE_WRITE_MS) return
    lastActive.set(record.path, now)
    void pool.updateRecord(dirname(dirname(record.path)), record.sessionId, current => { current.lastActiveAt = new Date(now).toISOString() })
      .catch(error => ctx.logger?.warn?.(`workain-forge: could not record activity of ${record.path}: ${String(error)}`))
  }

  const ensure = async (agent: AgentLike, signal: AbortSignal, messages: readonly MessageLike[]): Promise<void> => {
    const session = agent.session
    const confined = confinements.get(session)
    if (confined !== undefined) {
      if (!await pool.present(confined.path)) throw new Error(`workain-forge: this session's tree ${confined.path} is missing; the session stays blocked instead of falling back to the shared checkout.`)
      touch(confined.record)
      return
    }
    const cwd = ctx.workingDirectory.get(session)
    const shared = await pool.treeContaining(cwd, await workspaceDirectories())
    if (shared !== undefined) {
      touch(await enter(session, shared, true, signal))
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
    if (record.staleReason !== null && record.state !== 'archived') ctx.logger?.warn?.(`workain-forge: session ${String(session.id)} tree is based on a stale origin/${record.defaultBranch}: ${record.staleReason}`)
    touch(await enter(session, record, settings.guard.require, signal))
    const target = below !== '' && await pool.present(join(record.path, below)) ? join(record.path, below) : record.path
    await ctx.workingDirectory.set(agent, target, signal)
  }

  ctx.on('session/event', (session: { id: unknown }, event: { type?: string; data?: { title?: unknown } }) => {
    if (event.type === 'session/title' && typeof event.data?.title === 'string') titles.set(String(session.id), event.data.title)
  })
  ctx.on('agent/pre-step', async (payload: { agent: AgentLike; signal: AbortSignal; messages?: readonly MessageLike[] }, next: () => Promise<unknown>) => {
    await exclusive(`session:${String(payload.agent.session.id)}`, () => ensure(payload.agent, payload.signal, payload.messages ?? []))
    return next()
  })
  ctx.on('agent/disposed', ({ agent }: { agent: AgentLike }) => {
    titles.delete(String(agent.session.id))
    confinements.get(agent.session)?.dispose()
    confinements.delete(agent.session)
  })
  /** Every tree record of every git workspace, with its pool directory and the workspace's settings. */
  const allTrees = async () => {
    const found: Array<{ workspace: WorkspaceLike; workspaceDir: string; settings: ArchiveSettings; record: TreeRecord }> = []
    for (const workspace of await ctx.workspaceRegistry.list()) {
      const source = await sourceOf(workspace)
      if (source === undefined) continue
      const resolved = resolveSettings(config, workspace.id)
      const workspaceDir = await pool.workspaceDirectory(source, resolved, workspace.id).catch(() => undefined /* refused pool root: no trees there */)
      if (workspaceDir === undefined) continue
      for (const record of Object.values((await pool.readRegistry(workspaceDir)).trees)) found.push({ workspace, workspaceDir, settings: resolved.archive, record })
    }
    return found
  }

  /**
   * Archive one tree unless a live session is confined to it; then the request is recorded and the
   * sweep retries once the tree is idle. Failures leave the tree in place with the reason recorded.
   */
  const archiveTree = (workspaceDir: string, record: TreeRecord, settings: ArchiveSettings, reason: string, deleted: boolean) => exclusive(`tree:${record.path}`, async () => {
    const current = (await pool.readRegistry(workspaceDir)).trees[record.sessionId]
    if (current === undefined) return
    if (current.state !== 'archived') {
      if (live.has(current.path)) {
        if (current.archiveRequested !== reason) await pool.updateRecord(workspaceDir, current.sessionId, next => { next.archiveRequested = reason })
        return
      }
      try {
        await archiver.archive(workspaceDir, current, settings, reason, lifetime.signal)
        ctx.logger?.info?.(`workain-forge: archived ${current.path} (${reason})`)
      } catch (error) {
        ctx.logger?.warn?.(`workain-forge: archiving ${current.path} failed; the tree stays: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
    }
    const latest = (await pool.readRegistry(workspaceDir)).trees[record.sessionId]
    if (latest !== undefined) await archiver.applyRetention(workspaceDir, latest, settings, deleted, lifetime.signal)
  })

  const background = new Set<Promise<unknown>>()
  const track = (work: Promise<unknown>) => {
    const tracked = work.catch(error => ctx.logger?.warn?.(`workain-forge: ${String(error)}`)).finally(() => background.delete(tracked))
    background.add(tracked)
  }
  ctx.effect(() => async () => { await Promise.allSettled(background) })

  ctx.on('workspace/session-archived', async ({ sessionId }: { sessionId: unknown }) => {
    // Children's trees are pool siblings, never inside the parent's tree, so archiving a parent's tree leaves them alone.
    for (const { workspaceDir, settings, record } of await allTrees()) {
      if (record.sessionId !== String(sessionId)) continue
      await pool.markArchived(record)
      if (settings.on.includes('session_archived')) track(archiveTree(workspaceDir, record, settings, 'session_archived', false))
    }
  })
  ctx.on('workspace/session-unarchiving', async ({ sessionId }: { sessionId: unknown }) => {
    for (const { workspaceDir, record } of await allTrees()) {
      if (record.sessionId !== String(sessionId)) continue
      await exclusive(`tree:${record.path}`, async () => {
        await pool.updateRecord(workspaceDir, record.sessionId, current => { current.archivedAt = null; current.archiveRequested = null })
      })
    }
  })

  /**
   * One sweep (design §5.2): requested archives, deleted sessions, idle trees, the per-workspace tree
   * cap and disk pressure, longest-idle first, never a tree a live session is confined to; then retention.
   */
  const sweep = async (): Promise<void> => {
    const now = Date.now()
    const trees = await allTrees()
    const byWorkspace = new Map<string, typeof trees>()
    for (const entry of trees) byWorkspace.set(entry.workspaceDir, [...byWorkspace.get(entry.workspaceDir) ?? [], entry])
    for (const [workspaceDir, entries] of byWorkspace) {
      const settings = entries[0]!.settings
      const idleSince = (record: TreeRecord) => Date.parse(record.lastActiveAt ?? record.createdAt)
      const deleted = (entry: (typeof entries)[number]) => !(entry.workspace.sessionIds ?? []).some(id => String(id) === entry.record.sessionId)
      const active = entries.filter(entry => entry.record.state !== 'archived' && !live.has(entry.record.path)).sort((a, b) => idleSince(a.record) - idleSince(b.record))
      const done = new Set<TreeRecord>()
      const run = async (entry: (typeof entries)[number], reason: string) => {
        if (done.has(entry.record)) return
        done.add(entry.record)
        await archiveTree(workspaceDir, entry.record, settings, reason, deleted(entry))
      }
      for (const entry of active) {
        const requested = entry.record.archiveRequested
        if (requested !== undefined && requested !== null) await run(entry, requested)
        else if (settings.on.includes('session_deleted') && deleted(entry)) await run(entry, 'session_deleted')
        else if (settings.on.includes('idle') && now - idleSince(entry.record) >= settings.idleAfterDays * 86_400_000) await run(entry, 'idle')
      }
      if (settings.on.includes('cap')) {
        const present = entries.filter(entry => entry.record.state !== 'archived').length - done.size
        for (const entry of active.filter(item => !done.has(item.record)).slice(0, Math.max(0, present - settings.treesPerWorkspace))) await run(entry, 'cap')
      }
      if (settings.on.includes('disk_pressure')) {
        for (const entry of active.filter(item => !done.has(item.record))) {
          const disk = await statfs(workspaceDir)
          if (disk.bavail / disk.blocks * 100 >= settings.diskPressureFreePercent) break
          await run(entry, 'disk_pressure')
        }
      }
      for (const entry of entries) if (!done.has(entry.record) && (entry.record.archives?.length ?? 0) > 0) {
        await exclusive(`tree:${entry.record.path}`, () => archiver.applyRetention(workspaceDir, entry.record, settings, deleted(entry), lifetime.signal))
      }
    }
  }
  const interval = resolveSettings(config, undefined).archive.sweepIntervalMs
  ctx.effect(() => {
    let running: Promise<void> | undefined
    const timer = setInterval(() => { if (running === undefined) running = sweep().catch(error => ctx.logger?.warn?.(`workain-forge: archive sweep failed: ${String(error)}`)).finally(() => { running = undefined }) }, interval)
    timer.unref?.()
    return () => clearInterval(timer)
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
    sweep,
    drain: async () => { while (background.size > 0) await Promise.allSettled([...background]) },
  }
}
