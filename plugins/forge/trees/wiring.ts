/**
 * Session-tree wiring for the forge plugin (harness-control#2263, W1.0). Before a session's step runs,
 * a session whose settings require a tree and whose working directory is a source checkout gets its own
 * tree, its working directory moves there, and its sandbox write root is confined to the tree. A session
 * already working inside a registered tree (a subagent that inherited its parent's directory) is
 * confined to that tree. Nothing is removed here; reclaiming is the smart-archiving lifecycle (W1.3).
 */

import { randomBytes } from 'node:crypto'
import { mkdir, realpath, statfs } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { TreeArchiver } from './archive.ts'
import { git } from './git.ts'
import { issueFromText, sessionLabel, slugFromText, type NameVariables } from './naming.ts'
import { MIRROR_CONFIG, TreePool, type TreeRecord } from './pool.ts'
import { CHILD_MODES, defaultChildMode, parseConfig, parseSessionSettings, placementOf, resolveSettings, type ArchiveSettings, type ChildMode, type Layer, type LayerValues, type Placement, type TreeSettings } from './settings.ts'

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

/** A session's start choice from the new-session dialog (W1.5): create a new branch, or pick an existing one. */
export type StartChoice = { kind: 'create' } | { kind: 'pick'; branch: string }

/** Branches a new session in a workspace can pick, for the start dialog. */
export interface StartOptions {
  workspaceId: string
  level: string
  /** Whether the session will work in an own tree, so the dialog applies. */
  tree: boolean
  defaultBranch: string | null
  /** Branches of existing session trees; picking one starts a stacked branch on it. */
  held: Array<{ branch: string; sessionId: string; state: 'active' | 'archived'; live: boolean }>
  /** Branches on `origin`; picking one checks it out in the new tree. Empty when listing failed. */
  remote: string[]
  remoteError: string | null
  choice: StartChoice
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
  /**
   * Record a session's start choice before its first step. A picked branch that a session tree holds gets
   * a stacked branch `<branch>--<session>` on its committed tip; any other is fetched from `origin`.
   * @throws when the branch name is invalid.
   */
  setStartChoice(sessionId: string, choice: StartChoice): void
  /**
   * What the start dialog offers a session: its workspace level and the branches it can pick.
   * @returns undefined when the session is in no git workspace.
   */
  startOptions(sessionId: string, signal?: AbortSignal): Promise<StartOptions | undefined>
  /** Effective settings of every registered workspace, with sources and refused values. */
  workspaceSettings(): Promise<WorkspaceSettingsView[]>
  /** Run one archive sweep now (it also runs every `archive.sweep_interval_ms`); resolves when it is done. */
  sweep(): Promise<void>
  /** Resolve when archive work started by events has settled. */
  drain(): Promise<void>
}

const GIT_PROBE_MS = 30_000
/** A tree a parent prepared for a child that never claimed it counts as deleted after this long. */
const RESERVATION_MS = 86_400_000
const BRANCH_NAME = /^(?!\/|.*\/\/|.*\.\.|.*\.lock$|.*\/$|.*@\{)[A-Za-z0-9._\/-]{1,200}$/
/** Why a branch name typed or chosen in the start dialog is refused, or undefined when it may be picked. */
const pickRefusal = (branch: string): string | undefined =>
  branch.startsWith('-') ? 'starts with a dash'
    : branch.split('/').some(part => part.startsWith('.')) ? 'has a path component that starts with a dot'
      : branch === 'HEAD' || branch.startsWith('refs/') ? 'names a ref, not a branch'
        : BRANCH_NAME.test(branch) ? undefined : 'is not a valid branch name'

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
  const startChoices = new Map<string, StartChoice>()
  /** Direct parent of every session seen, from its header; walked to decide whose tree a session may write. */
  const parents = new Map<string, string>()
  const parentOf = (sessionId: string, records: Record<string, TreeRecord>): string | undefined =>
    parents.get(sessionId) ?? records[sessionId]?.parentSessionId ?? undefined
  const isAncestor = (ancestor: string, sessionId: string, records: Record<string, TreeRecord>): boolean => {
    const seen = new Set<string>()
    for (let current = parentOf(sessionId, records); current !== undefined && !seen.has(current); current = parentOf(current, records)) {
      if (current === ancestor) return true
      seen.add(current)
    }
    return false
  }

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

  const confine = (session: SessionLike, record: TreeRecord, required: boolean, writeRoot = record.path) => {
    const current = confinements.get(session)
    if (current?.path === record.path) return
    if (!guardAvailable(session, required)) return
    // The tree (or, for a read-only child, an empty Host directory) is the only write root: no directory
    // outside it (mirror, registry, source, another session's tree) is ever granted.
    const release = sandboxPolicy!.confineWorkspaceRoot!(session, writeRoot)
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
    if (current.mode === 'read_only' && current.sessionId === String(session.id)) {
      // Reads go to the tree; writes only reach this empty directory beside `trees/`, which nothing keeps.
      const empty = join(workspaceDir, 'readonly', current.sessionId)
      await mkdir(empty, { recursive: true })
      confine(session, current, true, empty)
    } else confine(session, current, required)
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

  /**
   * Create a child's own tree from its parent's tree (design §2.4). `stacked` needs the parent's index and
   * files to match its branch tip ("commit first"); `read_only` starts detached at the committed tip;
   * `fresh` starts from fresh `origin/<default>` like a new session.
   * @param parent - the parent's tree record.
   * @param mode - `stacked`, `fresh` or `read_only`.
   * @param child - the child session id, or undefined when the tree is reserved for the parent's next child.
   * @param task - text the branch slug of a `fresh` child is taken from.
   */
  const createChildTree = async (parent: TreeRecord, parentSettings: TreeSettings, mode: Exclude<ChildMode, 'share'>, child: string | undefined, task: string, signal: AbortSignal): Promise<TreeRecord> => {
    const workspaceDir = dirname(dirname(parent.path))
    const key = child ?? `reserved-${randomBytes(4).toString('hex')}`
    const label = child === undefined ? key.slice('reserved-'.length) : sessionLabel(child)
    const common = {
      source: parent.source, workspaceId: parent.workspaceId, sessionId: key, parentSessionId: parent.sessionId, settings: parentSettings, signal, mode,
      vars: { slug: slugFromText(task) ?? `child-${label}`, date: new Date().toISOString().slice(0, 10).replaceAll('-', '') },
      ...child === undefined ? { key, reservedFor: parent.sessionId } : {},
    }
    if (mode === 'fresh') return pool.create(common)
    const tip = await exclusive(`tree:${parent.path}`, () => archiver.snapshot(workspaceDir, parent, signal))
    if (mode === 'stacked' && !tip.clean) throw new Error(`workain-forge: a stacked child starts from the parent's committed branch tip, and the parent tree ${parent.path} has uncommitted changes or untracked files. Commit first, or use mode "share", "fresh" or "read_only".`)
    return pool.create({ ...common, start: { kind: 'commit', commit: tip.head }, branch: mode === 'stacked' ? `${tip.branch}--${label}` : null })
  }

  /** The committed tip of a branch held by a session tree, put into the mirror: snapshot of a present tree, else its newest archive. */
  const heldTip = async (workspaceDir: string, holder: TreeRecord, signal: AbortSignal): Promise<string> => {
    if (holder.state !== 'archived') return (await exclusive(`tree:${holder.path}`, () => archiver.snapshot(workspaceDir, holder, signal))).head
    const head = holder.archives?.at(-1)?.head
    if (head === undefined) throw new Error(`workain-forge: the archived tree of branch ${holder.branch} has no archive to start from.`)
    return head
  }

  const ensure = async (agent: AgentLike, signal: AbortSignal, messages: readonly MessageLike[]): Promise<void> => {
    const session = agent.session
    const confined = confinements.get(session)
    if (confined !== undefined) {
      if (!await pool.present(confined.path)) throw new Error(`workain-forge: this session's tree ${confined.path} is missing; the session stays blocked instead of falling back to the shared checkout.`)
      touch(confined.record)
      return
    }
    const me = String(session.id)
    if (session.header.parentSession !== undefined) parents.set(me, String(session.header.parentSession))
    const cwd = ctx.workingDirectory.get(session)
    const shared = await pool.treeContaining(cwd, await workspaceDirectories())
    if (shared !== undefined) {
      const workspaceDir = dirname(dirname(shared.path))
      const records = (await pool.readRegistry(workspaceDir)).trees
      if (shared.sessionId === me) { touch(await enter(session, shared, true, signal)); return }
      if (shared.reservedFor != null) {
        // A tree the parent prepared with child_tree: its first child that enters it owns it.
        if (parentOf(me, records) !== shared.reservedFor) throw new Error(`workain-forge: ${shared.path} is reserved for a child of session ${shared.reservedFor}; this session may not write there.`)
        const claimed = await pool.claim(workspaceDir, shared.sessionId, me)
        if (claimed === undefined) throw new Error(`workain-forge: the child tree ${shared.path} was already taken; ask the parent for another child_tree.`)
        owned.set(me, claimed)
        touch(await enter(session, claimed, true, signal))
        return
      }
      // Only a descendant of the tree's owner may work in it (harness-control#2263 ROAST R2 N1).
      if (!isAncestor(shared.sessionId, me, records)) throw new Error(`workain-forge: ${cwd} is in the tree of session ${shared.sessionId}. A session writes only in its own tree or, as a subagent, in an ancestor's; start in the workspace directory instead.`)
      const parentSettings = resolveSettings(config, shared.workspaceId, sessionValues.get(shared.sessionId) ?? {})
      const mode = defaultChildMode(parentSettings)
      if (mode === 'share') { touch(await enter(session, shared, true, signal)); return }
      const record = await createChildTree(shared, parentSettings, mode, me, '', signal)
      owned.set(me, record)
      touch(await enter(session, record, true, signal))
      const below = relative(shared.path, await realpath(cwd).catch(() => cwd))
      await ctx.workingDirectory.set(agent, below !== '' && await pool.present(join(record.path, below)) ? join(record.path, below) : record.path, signal)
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
    const choice = startChoices.get(me)
    let start: Pick<Parameters<TreePool['create']>[0], 'start' | 'branch' | 'mode'> = {}
    if (choice?.kind === 'pick') {
      const workspaceDir = await pool.workspaceDirectory(source, settings, workspace.id)
      const holder = Object.values((await pool.readRegistry(workspaceDir)).trees).find(candidate => candidate.branch === choice.branch && candidate.reservedFor == null)
      start = holder === undefined
        ? { start: { kind: 'origin', branch: choice.branch }, mode: 'picked' }
        : { start: { kind: 'commit', commit: await heldTip(workspaceDir, holder, signal) }, branch: `${choice.branch}--${sessionLabel(me)}`, mode: 'stacked' }
    }
    const record: TreeRecord = await pool.create({
      source, workspaceId: workspace.id, sessionId: me, settings, signal,
      vars: nameVariables(session, workspace, messages), ...start,
    })
    startChoices.delete(me)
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
      const records = Object.fromEntries(entries.map(entry => [entry.record.sessionId, entry.record]))
      // A subagent is never a workspace member (its cwd is a tree, not the workspace path), so a session
      // counts as present while it, or the nearest ancestor reached through recorded parents, is a member.
      const inWorkspace = (entry: (typeof entries)[number], sessionId: string): boolean => {
        const seen = new Set<string>()
        for (let current: string | undefined = sessionId; current !== undefined && !seen.has(current); current = parentOf(current, records)) {
          if ((entry.workspace.sessionIds ?? []).some(id => String(id) === current)) return true
          seen.add(current)
        }
        return false
      }
      // An unclaimed child tree counts as deleted once its parent is gone or nobody claimed it for a day.
      const deleted = (entry: (typeof entries)[number]) => entry.record.reservedFor != null
        ? !inWorkspace(entry, entry.record.reservedFor) || now - Date.parse(entry.record.createdAt) >= RESERVATION_MS
        : !inWorkspace(entry, entry.record.sessionId)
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

  ctx.effect(() => ctx.tools.register({
    name: 'child_tree',
    description: 'Prepare where your next subagent works, then pass the returned cwd to the subagent tool. Modes: "share" works in your tree and can change your files and branch; "stacked" gets its own tree and branch from your last commit (commit first); "fresh" gets its own tree from the latest default branch, for an independent task; "read_only" gets a copy of your last commit that it cannot change. A subagent started without a prepared cwd gets the workspace default mode.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['mode'],
      properties: {
        mode: { type: 'string', enum: [...CHILD_MODES] },
        task: { type: 'string', description: 'Short task description; names the branch of a "fresh" subagent.' },
      },
    },
    output: { schema: { type: 'string' }, render: (_args: unknown, result: string) => [{ type: 'text', text: result }] },
    execute: async (args: { mode?: unknown; task?: unknown }, exec: { agent?: AgentLike; signal?: AbortSignal }) => {
      if (exec.agent === undefined) throw new Error('A calling session is required.')
      const session = exec.agent.session
      const record = confinements.get(session)?.record
      if (record === undefined) throw new Error('You work in the workspace directory, not in an own tree; start the subagent without a prepared cwd.')
      if (record.mode === 'read_only' && record.sessionId === String(session.id)) throw new Error('A read-only session cannot prepare trees for subagents.')
      const mode = args.mode
      if (typeof mode !== 'string' || !(CHILD_MODES as readonly string[]).includes(mode)) throw new Error(`mode must be one of ${CHILD_MODES.join(', ')}.`)
      const task = typeof args.task === 'string' ? args.task.slice(0, 500) : ''
      const settings = resolveSettings(config, record.workspaceId, sessionSettingsOf(session))
      if (!settings.children.allowed.includes(mode as ChildMode)) throw new Error(`Mode "${mode}" is not allowed in this workspace; allowed: ${settings.children.allowed.join(', ')}.`)
      if (mode === 'share') return JSON.stringify({ cwd: record.path, mode, branch: record.branch })
      const child = await createChildTree(record, settings, mode as Exclude<ChildMode, 'share'>, undefined, task, AbortSignal.any([exec.signal ?? lifetime.signal, lifetime.signal]))
      return JSON.stringify({ cwd: child.path, mode, branch: mode === 'read_only' ? null : child.branch, baseCommit: child.baseCommit })
    },
  }))

  const startOptions = async (sessionId: string, signal = lifetime.signal): Promise<StartOptions | undefined> => {
    const workspace = [...await ctx.workspaceRegistry.list()].find(candidate => candidate.sessionIds?.some(id => String(id) === sessionId))
    if (workspace === undefined) return undefined
    const source = await sourceOf(workspace)
    if (source === undefined) return undefined
    const settings = resolveSettings(config, workspace.id, sessionValues.get(sessionId) ?? {})
    const placement = placementOf(settings, 'git')
    const workspaceDir = await pool.workspaceDirectory(source, settings, workspace.id)
    const records = Object.values((await pool.readRegistry(workspaceDir)).trees).filter(record => record.reservedFor == null)
    let remote: string[] = []; let remoteError: string | null = null
    const mirror = join(workspaceDir, 'mirror.git')
    // Listed only through the Host-only mirror (its credential-free URL), bounded like the base fetch; never in the shared checkout.
    const listed = !await pool.present(mirror)
      ? (remoteError = 'no session tree exists in this workspace yet; type the branch name', undefined)
      : await git(['ls-remote', '--heads', 'origin'], { cwd: mirror, timeoutMs: settings.base.fetchTimeoutMs, signal, config: MIRROR_CONFIG })
        .catch((error: unknown) => { remoteError = error instanceof Error ? error.message : String(error); return undefined })
    const defaultBranch = settings.base.defaultBranch ?? records[0]?.defaultBranch ?? null
    if (listed !== undefined) remote = listed.stdout.split('\n').map(line => line.split('\trefs/heads/')[1]).filter((name): name is string => name !== undefined && name !== '' && name !== defaultBranch).slice(0, 500)
    return {
      workspaceId: workspace.id, level: placement.level, tree: placement.placement === 'tree', defaultBranch,
      held: records.map(record => ({ branch: record.branch, sessionId: record.sessionId, state: record.state === 'archived' ? 'archived' : 'active', live: live.has(record.path) })),
      remote, remoteError, choice: startChoices.get(sessionId) ?? { kind: 'create' },
    }
  }

  return {
    pool,
    confinedPath: session => confinements.get(session)?.path,
    setSessionSettings: (sessionId, raw) => { sessionValues.set(sessionId, parseSessionSettings(raw)) },
    setStartChoice: (sessionId, choice) => {
      const refusal = choice.kind === 'pick' ? pickRefusal(choice.branch) : undefined
      if (refusal !== undefined) throw new Error(`workain-forge: cannot pick ${JSON.stringify(choice.kind === 'pick' ? choice.branch : '')}: it ${refusal}.`)
      if (choice.kind === 'create') startChoices.delete(sessionId)
      else startChoices.set(sessionId, choice)
    },
    startOptions,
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
