/**
 * Session-tree pool outside the source checkout. Per workspace it keeps a bare mirror that only the
 * Host writes, and one clone per session that reads the mirror's objects through alternates and writes
 * only its own. No object file is hardlinked: a hardlink shares the inode, so a session writing its own
 * `.git` would write the mirror and the source checkout too. The Host never runs Git in a directory a
 * session can write after the tree exists, and finds trees only at its own registry paths.
 */

import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { git, GitError, sanitizeRemoteUrl } from './git.ts'
import { branchName, sessionLabel, treeDirectoryName, type NameVariables } from './naming.ts'
import type { TreeKind, TreeSettings } from './settings.ts'

/** One session tree as recorded in the workspace registry. */
export interface TreeRecord {
  kind: TreeKind
  sessionId: string
  workspaceId: string
  path: string
  branch: string
  defaultBranch: string
  baseCommit: string
  /** When the mirror last fetched the default branch successfully, or null when it never did. */
  baseFetchedAt: string | null
  /** Why the base is not freshly fetched, or null when it is. */
  staleReason: string | null
  source: string
  parentSessionId: string | null
  createdAt: string
  /** When the session was archived in the workspace (recorded only; reclaiming is {@link state}). */
  archivedAt: string | null
  /** `active`: the tree exists; `archived`: the tree was archived and removed, restorable from {@link archives}. */
  state?: 'active' | 'archived'
  /** Last step of the session in this tree, written at most hourly; the idle trigger reads it. */
  lastActiveAt?: string
  /** A trigger that asked for an archive while the session was still live; the sweep runs it later. */
  archiveRequested?: string | null
  /** Why the last archive attempt failed, with its time; the tree stays in place. */
  archiveError?: { at: string; reason: string } | null
  /** Archives, oldest first. */
  archives?: ArchiveEntry[]
  /** The archive the tree was last restored from. */
  restoredFrom?: string | null
  /**
   * How the tree started (W1.4/W1.5): `own` from fresh `origin/<default>`; `stacked`, `fresh` or `read_only`
   * for a child (design §2.4); `picked` on an existing `origin/<branch>`. Absent on W1.0–W1.3 records: `own`.
   */
  mode?: TreeMode
  /** A tree prepared by a parent for its next child; the first child of that parent that enters it claims it. */
  reservedFor?: string | null
}

/** How a tree started; see {@link TreeRecord.mode}. */
export type TreeMode = 'own' | 'stacked' | 'fresh' | 'read_only' | 'picked'

/** Where a new tree starts instead of fresh `origin/<default>`. */
export type TreeStart =
  /** A commit already in the mirror (a parent's or another tree's branch tip). */
  | { kind: 'commit'; commit: string }
  /** An existing remote branch, fetched into the mirror with the base fetch bounds; the tree checks it out under the same name. */
  | { kind: 'origin'; branch: string }

/** One archive of a tree, stored in the pool mirror (design §5.3). */
export interface ArchiveEntry {
  /** `refs/dsh/archive/<session>/<stamp>` in the mirror. */
  ref: string
  commit: string
  at: string
  reason: string
  branch: string
  head: string
  indexTree: string
  workTree: string
  ignoredCaptured: string[]
  ignoredSkipped: Array<{ path: string; bytes: number | null }>
  /** Where the tracked-only variant was pushed, or null. */
  pushed: string | null
}

/** Per-workspace registry beside `trees/`. */
export interface Registry {
  version: 1
  mirror: { fetchedAt: string | null }
  trees: Record<string, TreeRecord>
}

/** Request to create one session tree. */
export interface CreateTreeRequest {
  /** Source checkout root (the workspace's canonical checkout). */
  source: string
  workspaceId: string
  sessionId: string
  parentSessionId?: string
  settings: TreeSettings
  vars: Omit<NameVariables, 'session'>
  signal?: AbortSignal
  /** Registry key and tree directory label; the session id unless the tree is reserved for a parent's next child. */
  key?: string
  /** Start point; fresh `origin/<default>` when absent. */
  start?: TreeStart
  /** Branch name to use (a numeric suffix keeps it unique) instead of the template; null checks the start out detached. */
  branch?: string | null
  mode?: TreeMode
  reservedFor?: string
}

export const GIT_TIMEOUT_MS = 600_000
const REGISTRY = 'registry.json'

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Settings for every Host Git command in the mirror: no automatic gc, which could drop objects that session trees read through alternates. */
export const MIRROR_CONFIG = { 'gc.auto': '0', 'maintenance.auto': 'false' }

async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error })) !== undefined
}

/** Canonical form of a path whose tail may not exist yet: realpath of the nearest existing ancestor plus the rest. */
async function canonicalPath(path: string): Promise<string> {
  let head = path; const tail: string[] = []
  while (true) {
    try { return join(await realpath(head), ...tail.reverse()) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(head) === head) throw error
      tail.push(basename(head)); head = dirname(head)
    }
  }
}

/** Workspace directory component: workspace ids are opaque, so anything outside `[A-Za-z0-9_-]` is hex-encoded. */
export function workspaceDirectoryName(workspaceId: string): string {
  if (workspaceId.length === 0) throw new Error('workain-forge: workspace id is empty.')
  return `ws-${/^[A-Za-z0-9_-]{1,64}$/.test(workspaceId) ? workspaceId : Buffer.from(workspaceId).toString('hex').slice(0, 64)}`
}

/** Owns the pool directories, mirrors, registries and tree creation; one instance per plugin. */
export class TreePool {
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Serialise operations on one workspace directory within this Host. */
  exclusive<T>(key: string, body: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(key) ?? Promise.resolve()).then(body, body)
    const tail = run.then(() => undefined, () => undefined)
    this.locks.set(key, tail)
    void tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key) })
    return run
  }

  /**
   * Resolve and check the pool root for a source checkout: the configured absolute root, else
   * `<parent of source>/.worktrees/dsh`. Refused inside the source checkout, and below any directory
   * whose `package.json` declares npm `workspaces` (npm resolves a workspace root by walking upwards).
   * @param source - canonical source checkout root.
   * @param settings - effective settings.
   * @returns the canonical pool root.
   */
  async poolRoot(source: string, settings: TreeSettings): Promise<string> {
    const configured = settings.pool.root ?? join(dirname(source), '.worktrees', 'dsh')
    const root = await canonicalPath(configured)
    if (inside(root, source)) throw new Error(`workain-forge: the tree pool ${root} is inside the source checkout ${source}.`)
    for (let directory = root; ; directory = dirname(directory)) {
      const manifest = await readFile(join(directory, 'package.json'), 'utf8').catch(() => undefined)
      if (manifest !== undefined) {
        let workspaces: unknown
        try { workspaces = (JSON.parse(manifest) as { workspaces?: unknown }).workspaces } catch { workspaces = undefined /* not JSON: npm cannot treat it as a workspace root either */ }
        if (workspaces !== undefined) throw new Error(`workain-forge: the tree pool ${root} is below the npm workspace root ${directory}; npm exec would fail in every tree.`)
      }
      if (dirname(directory) === directory) break
    }
    return root
  }

  /** @internal Registry of a workspace pool directory; callers hold {@link exclusive} when they write it back. */
  async readRegistry(workspaceDir: string): Promise<Registry> {
    const text = await readFile(join(workspaceDir, REGISTRY), 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error })
    if (text === undefined) return { version: 1, mirror: { fetchedAt: null }, trees: {} }
    const registry = JSON.parse(text) as Registry
    if (registry.version !== 1 || typeof registry.trees !== 'object' || registry.trees === null) throw new Error(`workain-forge: unreadable tree registry in ${workspaceDir}.`)
    return registry
  }

  /** @internal Atomically replace a workspace registry. */
  async writeRegistry(workspaceDir: string, registry: Registry): Promise<void> {
    const temporary = join(workspaceDir, `.${REGISTRY}.${randomBytes(6).toString('hex')}`)
    await writeFile(temporary, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o644, flag: 'wx' })
    await rename(temporary, join(workspaceDir, REGISTRY))
  }

  /**
   * The Host's own pool directory of a workspace. Session trees live below it in `trees/`, while the
   * registry and the mirror sit beside `trees/`, outside every session's write root.
   * @param source - canonical source checkout root.
   * @param settings - effective settings (pool location).
   * @param workspaceId - workspace id.
   * @returns the workspace pool directory.
   */
  async workspaceDirectory(source: string, settings: TreeSettings, workspaceId: string): Promise<string> {
    return join(await this.poolRoot(source, settings), workspaceDirectoryName(workspaceId))
  }

  /**
   * Find the registered tree that contains a directory. Only the given Host-computed workspace pool
   * directories are consulted, and only the first path segment below their `trees/`: a registry or
   * `ws-*` directory a session builds inside its own tree is never read.
   * @param directory - a session's working directory.
   * @param workspaceDirs - workspace pool directories from {@link workspaceDirectory}.
   * @returns the tree record, or undefined when the directory is in no registered tree.
   */
  async treeContaining(directory: string, workspaceDirs: Iterable<string>): Promise<TreeRecord | undefined> {
    const path = await canonicalPath(directory)
    for (const workspaceDir of workspaceDirs) {
      const trees = join(workspaceDir, 'trees')
      if (!inside(path, trees) || path === trees) continue
      const treePath = join(trees, relative(trees, path).split(sep)[0]!)
      const record = Object.values((await this.readRegistry(workspaceDir)).trees).find(candidate => candidate.path === treePath)
      if (record !== undefined) return record
    }
    return undefined
  }

  /**
   * The tree a session already owns in a workspace's pool.
   * @param source - canonical source checkout root.
   * @param settings - effective settings (pool location).
   * @param workspaceId - workspace id.
   * @param sessionId - session id.
   * @returns the record, or undefined.
   */
  async treeOf(source: string, settings: TreeSettings, workspaceId: string, sessionId: string): Promise<TreeRecord | undefined> {
    const workspaceDir = await this.workspaceDirectory(source, settings, workspaceId)
    return (await this.readRegistry(workspaceDir)).trees[sessionId]
  }

  /**
   * Record that a session was archived. Nothing is removed: reclaiming trees is the smart-archiving
   * lifecycle (W1.3), which archives a tree's full state before removal and removes dependants first.
   * @param record - the archived session's tree.
   * @returns the updated record.
   */
  async markArchived(record: TreeRecord): Promise<TreeRecord> {
    const workspaceDir = dirname(dirname(record.path))
    return this.exclusive(workspaceDir, async () => {
      const registry = await this.readRegistry(workspaceDir)
      const current = registry.trees[record.sessionId]
      if (current === undefined) return record
      current.archivedAt = this.now().toISOString()
      await this.writeRegistry(workspaceDir, registry)
      return current
    })
  }

  /**
   * Create the session's tree: ensure the mirror, fetch the default branch (bounded), clone with the
   * mirror as alternate object store, and check out a new branch at the fetched base. Never uses the
   * source's local HEAD.
   * @param request - source checkout, workspace, session, settings and name variables.
   * @returns the new record, or the existing one when the session already has a tree.
   * @throws on a refused pool root, a missing remote, a failed fetch under `on_fetch_failure: fail`, or a Git failure.
   */
  async create(request: CreateTreeRequest): Promise<TreeRecord> {
    const { source, settings, signal } = request
    const workspaceDir = await this.workspaceDirectory(source, settings, request.workspaceId)
    return this.exclusive(workspaceDir, async () => {
      await mkdir(join(workspaceDir, 'trees'), { recursive: true })
      const registry = await this.readRegistry(workspaceDir)
      const key = request.key ?? request.sessionId
      const existing = registry.trees[key]
      if (existing !== undefined) return existing
      const run = (cwd: string, args: string[], allow?: number[], config?: Record<string, string>) =>
        git(args, { cwd, timeoutMs: GIT_TIMEOUT_MS, allow, config: cwd === mirror ? { ...MIRROR_CONFIG, ...config } : config, signal })
      const mirror = join(workspaceDir, 'mirror.git')
      // The configured URL, not `remote get-url`: an insteadOf rewrite in the Host's config may carry a credential.
      const originUrl = (await run(source, ['config', '--get', 'remote.origin.url'], [0, 1])).stdout.trim()
      if (originUrl === '') throw new Error(`workain-forge: ${source} has no "origin" remote; a session tree needs a remote default branch as its base.`)
      const remoteUrl = sanitizeRemoteUrl(originUrl)
      if (!await exists(mirror)) await this.createMirror(source, mirror, remoteUrl, run)
      else await run(mirror, ['remote', 'set-url', 'origin', remoteUrl])
      const defaultBranch = settings.base.defaultBranch ?? await this.defaultBranch(source, mirror, run)
      await run(mirror, ['check-ref-format', `refs/heads/${defaultBranch}`])
      let staleReason: string | null = null
      const fetchedAt = registry.mirror.fetchedAt === null ? null : Date.parse(registry.mirror.fetchedAt)
      if (fetchedAt === null || this.now().getTime() - fetchedAt >= settings.base.fetchFreshMs) {
        try {
          await git(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`],
            { cwd: mirror, timeoutMs: settings.base.fetchTimeoutMs, config: MIRROR_CONFIG, signal })
          registry.mirror.fetchedAt = this.now().toISOString()
        } catch (error) {
          signal?.throwIfAborted()
          if (!(error instanceof GitError) || settings.base.onFetchFailure === 'fail') throw error
          staleReason = `fetch of origin/${defaultBranch} failed: ${error.message}`
        }
      }
      let baseRef = `refs/remotes/origin/${defaultBranch}`
      const start = request.start
      if (start?.kind === 'origin') {
        if (start.branch === defaultBranch) throw new Error(`workain-forge: ${start.branch} is the default branch; a session tree never works on it. Start a new branch instead.`)
        await run(mirror, ['check-ref-format', `refs/heads/${start.branch}`])
        baseRef = `refs/remotes/origin/${start.branch}`
        // Bounded like the base fetch; a picked branch that cannot be fetched is never guessed from a stale copy.
        await git(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', `+refs/heads/${start.branch}:${baseRef}`],
          { cwd: mirror, timeoutMs: settings.base.fetchTimeoutMs, config: MIRROR_CONFIG, signal })
      }
      const base = start?.kind === 'commit'
        ? await run(mirror, ['rev-parse', '--verify', '--quiet', `${start.commit}^{commit}`], [0, 1, 128])
        : await run(mirror, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], [0, 1])
      if (base.code !== 0) throw new Error(start?.kind === 'commit' ? `workain-forge: the start commit ${start.commit} is not in the pool mirror.` : `workain-forge: no ${baseRef.slice('refs/remotes/'.length)} is known for ${source}${staleReason === null ? '' : `; ${staleReason}`}.`)
      const baseCommit = base.stdout.trim()
      const taken = new Set(Object.values(registry.trees).map(record => record.branch))
      let branch: string
      if (start?.kind === 'origin') {
        if (taken.has(start.branch)) throw new Error(`workain-forge: branch ${start.branch} already has a session tree; start a stacked branch on it instead.`)
        branch = start.branch
      } else {
        const first = request.branch ?? branchName(settings.branch.template, settings.branch.prefix, { ...request.vars, session: sessionLabel(request.sessionId) }, defaultBranch)
        branch = first
        for (let suffix = 2; taken.has(branch); suffix++) branch = `${first}-${suffix}`
      }
      await run(mirror, ['check-ref-format', `refs/heads/${branch}`])
      const path = join(workspaceDir, 'trees', treeDirectoryName(branch, key))
      if (await exists(path)) throw new Error(`workain-forge: tree path already exists: ${path}`)
      // --shared: objects are read from the mirror through alternates and never copied or hardlinked, so the
      // tree's .git holds only files the session itself creates. The session cannot write the mirror.
      try {
        await run(workspaceDir, ['clone', '--quiet', '--shared', '--no-checkout', '--origin', 'pool', '--', mirror, path])
        await run(path, ['remote', 'remove', 'pool'])
        await run(path, ['remote', 'add', 'origin', remoteUrl])
        const defaultTip = (await run(mirror, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${defaultBranch}^{commit}`], [0, 1])).stdout.trim()
        if (defaultTip !== '') await run(path, ['update-ref', `refs/remotes/origin/${defaultBranch}`, defaultTip])
        if (start?.kind === 'origin') await run(path, ['update-ref', baseRef, baseCommit])
        const filters = await this.filterOverrides(path, run)
        if (request.branch === null) await run(path, ['checkout', '--quiet', '--detach', baseCommit], undefined, filters)
        else await run(path, ['checkout', '--quiet', '--no-track', '-b', branch, baseCommit], undefined, filters)
        const record: TreeRecord = {
          kind: settings.tree.kind,
          sessionId: key, workspaceId: request.workspaceId, path, branch, defaultBranch, baseCommit,
          baseFetchedAt: registry.mirror.fetchedAt, staleReason, source, parentSessionId: request.parentSessionId ?? null,
          createdAt: this.now().toISOString(), archivedAt: null, state: 'active', lastActiveAt: this.now().toISOString(), archives: [],
          mode: request.mode ?? 'own', ...request.reservedFor === undefined ? {} : { reservedFor: request.reservedFor },
        }
        registry.trees[key] = record
        await this.writeRegistry(workspaceDir, registry)
        return record
      } catch (error) {
        // A failed clone or checkout leaves no half-made tree; the registry is written only after it succeeded.
        await rm(path, { recursive: true, force: true })
        throw error
      }
    })
  }

  /** Bare mirror with copied (not hardlinked) objects, only `origin/*` refs, and the credential-free remote URL. */
  private async createMirror(source: string, mirror: string, remoteUrl: string, run: (cwd: string, args: string[], allow?: number[], config?: Record<string, string>) => Promise<{ stdout: string }>): Promise<void> {
    const temporary = `${mirror}.tmp-${randomBytes(6).toString('hex')}`
    try {
      await run(dirname(mirror), ['clone', '--quiet', '--bare', '--local', '--no-hardlinks', '--no-tags', '--', source, temporary], undefined, MIRROR_CONFIG)
      const heads = (await run(temporary, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])).stdout.split('\n').filter(Boolean)
      for (const ref of heads) await run(temporary, ['update-ref', '-d', ref])
      await run(temporary, ['remote', 'set-url', 'origin', remoteUrl])
      await run(temporary, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'])
      for (const [key, value] of Object.entries(MIRROR_CONFIG)) await run(temporary, ['config', key, value])
      await run(temporary, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', source, '+refs/remotes/origin/*:refs/remotes/origin/*'])
      await rename(temporary, mirror)
    } catch (error) {
      await rm(temporary, { recursive: true, force: true })
      throw error
    }
  }

  /** `origin/HEAD` of the source checkout, else `main` when the mirror knows it. */
  private async defaultBranch(source: string, mirror: string, run: (cwd: string, args: string[], allow?: number[]) => Promise<{ code: number; stdout: string }>): Promise<string> {
    const head = await run(source, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], [0, 1, 128])
    if (head.code === 0 && head.stdout.trim().startsWith('refs/remotes/origin/')) return head.stdout.trim().slice('refs/remotes/origin/'.length)
    if ((await run(mirror, ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/main'], [0, 1])).code === 0) return 'main'
    throw new Error(`workain-forge: cannot tell the default branch of ${source}; set branchesInSessions.base.default_branch.`)
  }

  /** `-c` settings that disable every configured clean, smudge and process filter for the checkout. */
  /** @internal */
  async filterOverrides(path: string, run: (cwd: string, args: string[], allow?: number[]) => Promise<{ stdout: string }>): Promise<Record<string, string>> {
    const configured = (await run(path, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], [0, 1])).stdout.split('\0')
    const overrides: Record<string, string> = {}
    for (const key of configured) {
      const separator = key.lastIndexOf('.')
      if (separator <= 'filter.'.length) continue
      const driver = key.slice('filter.'.length, separator)
      for (const attribute of ['clean', 'smudge', 'process']) overrides[`filter.${driver}.${attribute}`] = ''
      overrides[`filter.${driver}.required`] = 'false'
    }
    return overrides
  }

  /**
   * Update one tree record under the workspace lock.
   * @param workspaceDir - workspace pool directory.
   * @param sessionId - owning session.
   * @param change - mutates the record in place.
   * @returns the updated record, or undefined when the session has none.
   */
  async updateRecord(workspaceDir: string, sessionId: string, change: (record: TreeRecord) => void): Promise<TreeRecord | undefined> {
    return this.exclusive(workspaceDir, async () => {
      const registry = await this.readRegistry(workspaceDir)
      const record = registry.trees[sessionId]
      if (record === undefined) return undefined
      change(record)
      await this.writeRegistry(workspaceDir, registry)
      return record
    })
  }

  /**
   * Hand a reserved tree to the child that entered it: the registry key and `sessionId` become the child's.
   * @param workspaceDir - workspace pool directory.
   * @param key - the reservation key.
   * @param sessionId - the claiming child.
   * @returns the claimed record, or undefined when the reservation is gone or already claimed.
   */
  async claim(workspaceDir: string, key: string, sessionId: string): Promise<TreeRecord | undefined> {
    return this.exclusive(workspaceDir, async () => {
      const registry = await this.readRegistry(workspaceDir)
      const record = registry.trees[key]
      if (record === undefined || record.reservedFor == null || registry.trees[sessionId] !== undefined) return undefined
      delete registry.trees[key]
      record.sessionId = sessionId; record.reservedFor = null
      registry.trees[sessionId] = record
      await this.writeRegistry(workspaceDir, registry)
      return record
    })
  }

  /**
   * Whether a directory still exists and is a directory.
   * @param path - directory path.
   * @returns true when present.
   */
  async present(path: string): Promise<boolean> {
    return (await stat(path).catch(() => undefined))?.isDirectory() === true
  }
}
