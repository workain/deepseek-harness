/**
 * Smart archiving of session trees (harness-control#2263 W1.3, design §5): capture the full state of a
 * tree into an archive commit in the Host-only pool mirror, verify it, remove the tree, and restore it
 * into the same path when the session wakes.
 *
 * The Host never runs Git with a session-written repository as its repository. Capture uses a Host-owned
 * scratch repository: the tree's files are read as its work tree, the tree's object directory is one
 * of its alternates, and the tree's index is copied before Git reads it. Refs and `HEAD` of the tree are
 * parsed as text and validated. The tree's `.git/config`, hooks and attributes database are never read
 * by Host Git.
 */

import { randomBytes } from 'node:crypto'
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join, matchesGlob, relative, sep } from 'node:path'
import { git } from './git.ts'
import { GIT_TIMEOUT_MS, MIRROR_CONFIG, type ArchiveEntry, type TreePool, type TreeRecord } from './pool.ts'
import type { ArchiveSettings } from './settings.ts'

const HEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
const MAX_INDEX_BYTES = 268_435_456
const SIZE_WALK_LIMIT = 20_000
const COMMIT_CONFIG = { 'user.name': 'dsh', 'user.email': 'dsh@localhost', 'commit.gpgSign': 'false', 'core.untrackedCache': 'false', 'core.sparseCheckout': 'false', 'core.autocrlf': 'false', 'core.symlinks': 'true' }

/** An archive could not be made or restored; the tree, if any, stays in place. */
export class ArchiveError extends Error {}

/** Ref-safe component for a session id. */
export function sessionRefName(sessionId: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/.test(sessionId) ? sessionId : `x${Buffer.from(sessionId).toString('hex').slice(0, 64)}`
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

async function regularFile(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined)
  return info?.isFile() === true
}

/** Text of a file that must be a regular file (never followed through a symlink), or undefined. */
async function readRegular(path: string, limit = 65_536): Promise<string | undefined> {
  const info = await lstat(path).catch(() => undefined)
  if (info === undefined || !info.isFile() || info.size > limit) return undefined
  return readFile(path, 'utf8')
}

/** Bytes below a path, counted up to a bound; null when the bound was reached. */
async function sizeOf(path: string): Promise<number | null> {
  let total = 0; let seen = 0
  const walk = async (current: string): Promise<boolean> => {
    const info = await lstat(current).catch(() => undefined)
    if (info === undefined) return true
    if (++seen > SIZE_WALK_LIMIT) return false
    if (!info.isDirectory()) { total += info.size; return true }
    for (const entry of await readdir(current).catch(() => [])) if (!await walk(join(current, entry))) return false
    return true
  }
  return await walk(path) ? total : null
}

/** What the Host needs from a tree, read as data. */
interface TreeState { gitDir: string; branch: string | null; head: string; index: string | null }

/**
 * Read `HEAD`, its branch tip and the index location of a tree without running Git in it. The tree and
 * its `.git` must be real directories; refs are read from loose files or `packed-refs`.
 */
async function readTreeState(path: string): Promise<TreeState> {
  const top = await lstat(path).catch(() => undefined)
  if (top === undefined || !top.isDirectory()) throw new ArchiveError(`tree ${path} is not a directory`)
  const gitDir = join(path, '.git')
  const info = await lstat(gitDir).catch(() => undefined)
  if (info === undefined || !info.isDirectory()) throw new ArchiveError(`${gitDir} is not a directory`)
  const objects = join(gitDir, 'objects')
  const objectsInfo = await lstat(objects).catch(() => undefined)
  if (objectsInfo === undefined || !objectsInfo.isDirectory()) throw new ArchiveError(`${objects} is not a directory`)
  const headText = (await readRegular(join(gitDir, 'HEAD')))?.trim()
  if (headText === undefined) throw new ArchiveError('the tree has no readable HEAD')
  let branch: string | null = null; let head: string | undefined
  if (headText.startsWith('ref: refs/heads/')) {
    branch = headText.slice('ref: refs/heads/'.length)
    if (branch.split('/').some(part => part === '' || part === '.' || part === '..')) throw new ArchiveError(`HEAD names an invalid branch ${JSON.stringify(branch)}`)
    head = (await readRegular(join(gitDir, 'refs', 'heads', ...branch.split('/'))))?.trim()
    if (head === undefined) {
      const packed = await readRegular(join(gitDir, 'packed-refs'), 64 * 1_048_576) ?? ''
      head = packed.split('\n').map(line => line.split(' ')).find(([, name]) => name === `refs/heads/${branch}`)?.[0]
    }
  } else head = headText
  if (head === undefined || !HEX.test(head)) throw new ArchiveError('HEAD does not resolve to a commit id')
  const index = await regularFile(join(gitDir, 'index')) ? join(gitDir, 'index') : null
  return { gitDir, branch, head, index }
}

/** Result of capturing a tree into a scratch repository. */
interface Capture {
  scratch: string
  head: string
  branch: string
  indexTree: string
  indexNote: string | null
  workTree: string
  trackedWorkTree: string
  ignoredCaptured: string[]
  ignoredSkipped: Array<{ path: string; bytes: number | null }>
}

/** Archive, verify, reclaim and restore session trees of one pool. */
export class TreeArchiver {
  /**
   * @param pool - the pool whose trees this archives.
   * @param now - clock.
   * @param hooks - test seam: `beforeRecapture` runs after an attempt is stored and verified, before the second capture.
   */
  constructor(
    private readonly pool: TreePool,
    private readonly now: () => Date = () => new Date(),
    private readonly hooks: { beforeRecapture?(attempt: number): Promise<void> | void } = {},
  ) {}

  /**
   * Capture a tree's full state into a fresh Host-owned scratch repository: the branch tip H, a tree I of
   * the staged index, and a tree W of the working state with untracked files and the chosen ignored files.
   */
  private async capture(workspaceDir: string, record: TreeRecord, settings: Pick<ArchiveSettings, 'captureIgnored' | 'captureIgnoredMaxBytes'>, signal?: AbortSignal): Promise<Capture> {
    const mirror = join(workspaceDir, 'mirror.git')
    const state = await readTreeState(record.path)
    const scratch = join(workspaceDir, `.scratch-${randomBytes(6).toString('hex')}`)
    await mkdir(scratch)
    const run = (args: string[], options: { allow?: number[]; env?: Record<string, string>; config?: Record<string, string>; input?: string } = {}) =>
      git(['--git-dir', scratch, ...args], { cwd: scratch, timeoutMs: GIT_TIMEOUT_MS, signal, ...options, config: { ...COMMIT_CONFIG, ...MIRROR_CONFIG, ...options.config } })
    // File names in the tree are written by the session; literal pathspecs keep a name like `:(glob)*` from matching other files.
    const inTree = (args: string[], index: string, options: { allow?: number[]; config?: Record<string, string> } = {}) =>
      git(['--git-dir', scratch, '--work-tree', record.path, ...args], { cwd: record.path, timeoutMs: GIT_TIMEOUT_MS, signal, allow: options.allow, env: { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: '1' }, config: { ...COMMIT_CONFIG, ...MIRROR_CONFIG, ...options.config } })
    await git(['init', '--quiet', '--bare', scratch], { cwd: workspaceDir, timeoutMs: GIT_TIMEOUT_MS, signal })
    // The tree's own objects (its new commits and blobs) and the mirror's (everything it borrowed) are read as data.
    await writeFile(join(scratch, 'objects', 'info', 'alternates'), `${await realpath(join(state.gitDir, 'objects'))}\n${join(mirror, 'objects')}\n`)
    if ((await run(['cat-file', '-e', `${state.head}^{commit}`], { allow: [0, 1, 128] })).code !== 0) throw new ArchiveError(`the branch tip ${state.head} is not a commit`)
    const headTree = (await run(['rev-parse', `${state.head}^{tree}`])).stdout.trim()
    const branch = state.branch ?? record.branch
    if ((await run(['check-ref-format', `refs/heads/${branch}`], { allow: [0, 1] })).code !== 0) throw new ArchiveError(`invalid branch name ${JSON.stringify(branch)}`)

    let indexTree = headTree; let indexNote: string | null = state.index === null ? 'no index; the staged state equals the branch tip' : null
    const indexCopy = join(scratch, 'index.staged')
    if (state.index !== null) {
      if ((await stat(state.index)).size > MAX_INDEX_BYTES) throw new ArchiveError('the index is larger than 256 MiB')
      await copyFile(state.index, indexCopy)
      const written = await run(['write-tree'], { env: { GIT_INDEX_FILE: indexCopy }, allow: [0, 128] })
      if (written.code === 0) indexTree = written.stdout.trim()
      else indexNote = `the index could not be read (${written.stderr.trim().split('\n').at(-1) ?? 'unknown error'}); the staged state equals the branch tip`
    }
    const filters = await this.pool.filterOverrides(scratch, (cwd, args, allow) => git(['--git-dir', scratch, ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS, allow, signal }))
    const workTreeOf = async (captureIgnored: boolean) => {
      const index = join(scratch, `index.work-${randomBytes(4).toString('hex')}`)
      await run(['read-tree', indexTree], { env: { GIT_INDEX_FILE: index } })
      await inTree(['add', '--all', '--', '.'], index, { config: filters })
      const captured: string[] = []; const skipped: Array<{ path: string; bytes: number | null }> = []
      const listed = (await inTree(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], index)).stdout.split('\0').filter(Boolean)
      let budget = settings.captureIgnoredMaxBytes
      for (const entry of listed) {
        const path = entry.replace(/\/$/, '')
        const absolute = join(record.path, ...path.split('/'))
        const info = await lstat(absolute).catch(() => undefined)
        const wanted = info?.isFile() === true && settings.captureIgnored.some(pattern => matchesGlob(path, pattern) || matchesGlob(path.split('/').at(-1)!, pattern))
        if (captureIgnored && wanted && info!.size <= budget) { captured.push(path); budget -= info!.size; continue }
        skipped.push({ path, bytes: info?.isFile() ? info.size : await sizeOf(absolute) })
      }
      if (captured.length > 0) await inTree(['add', '--force', '--', ...captured], index, { config: filters })
      const tree = (await run(['write-tree'], { env: { GIT_INDEX_FILE: index } })).stdout.trim()
      await rm(index, { force: true })
      return { tree, captured, skipped }
    }
    const work = await workTreeOf(true)
    const tracked = work.captured.length === 0 ? work : await workTreeOf(false)
    return { scratch, head: state.head, branch, indexTree, indexNote, workTree: work.tree, trackedWorkTree: tracked.tree, ignoredCaptured: work.captured, ignoredSkipped: work.skipped }
  }

  /**
   * Put a tree's branch tip into the mirror and tell whether the tree has uncommitted work, without running
   * Git in the tree (the same scratch-repository capture as an archive). Used to start a stacked or
   * read-only child, or a stacked branch on a held branch, from the committed state.
   * @param workspaceDir - workspace pool directory.
   * @param record - the tree to read.
   * @returns the tip, stored as `refs/dsh/branches/<session>/<branch>`, and whether index and files match it (untracked files count as changes).
   */
  async snapshot(workspaceDir: string, record: TreeRecord, signal?: AbortSignal): Promise<{ head: string; branch: string; clean: boolean }> {
    const mirror = join(workspaceDir, 'mirror.git')
    const capture = await this.capture(workspaceDir, record, { captureIgnored: [], captureIgnoredMaxBytes: 0 }, signal)
    try {
      const headTree = (await git(['--git-dir', capture.scratch, 'rev-parse', `${capture.head}^{tree}`], { cwd: capture.scratch, timeoutMs: GIT_TIMEOUT_MS, signal })).stdout.trim()
      await git(['--git-dir', capture.scratch, 'update-ref', 'refs/branch', capture.head], { cwd: capture.scratch, timeoutMs: GIT_TIMEOUT_MS, signal })
      await git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', capture.scratch, `+refs/branch:refs/dsh/branches/${sessionRefName(record.sessionId)}/${capture.branch}`],
        { cwd: mirror, timeoutMs: GIT_TIMEOUT_MS, signal, config: MIRROR_CONFIG })
      return { head: capture.head, branch: capture.branch, clean: capture.workTree === headTree && capture.indexTree === headTree }
    } finally {
      await rm(capture.scratch, { recursive: true, force: true })
    }
  }

  /**
   * Archive a tree and remove it. The tree is removed only after the archive is stored in the mirror,
   * every object it needs is present there, and a second capture shows no late change.
   * @param workspaceDir - workspace pool directory.
   * @param record - the tree to archive.
   * @param settings - the workspace's archive settings.
   * @param reason - the trigger.
   * @returns the updated record.
   * @throws {@link ArchiveError} or a Git error; the tree then stays and the record notes the failure.
   */
  async archive(workspaceDir: string, record: TreeRecord, settings: ArchiveSettings, reason: string, signal?: AbortSignal): Promise<TreeRecord> {
    const mirror = join(workspaceDir, 'mirror.git')
    if (relative(join(workspaceDir, 'trees'), record.path).split(sep).length !== 1) throw new ArchiveError(`refusing to archive ${record.path}: not a pool tree`)
    let capture: Capture | undefined
    try {
      for (let attempt = 0; ; attempt++) {
        capture = await this.capture(workspaceDir, record, settings, signal)
        const at = this.now()
        const session = sessionRefName(record.sessionId)
        const trailers = [
          `Dsh-Session: ${record.sessionId}`, `Dsh-Workspace: ${record.workspaceId}`, `Dsh-Branch: ${capture.branch}`, `Dsh-Base: ${record.baseCommit}`,
          `Dsh-Parent-Session: ${record.parentSessionId ?? '-'}`, `Dsh-Reason: ${reason}`,
          `Dsh-Ignored-Captured: ${capture.ignoredCaptured.join(', ') || '-'}`,
          `Dsh-Ignored-Skipped: ${capture.ignoredSkipped.map(item => `${item.path} (${item.bytes ?? '>limit'} B)`).join(', ') || '-'}`,
          ...capture.indexNote === null ? [] : [`Dsh-Index-Note: ${capture.indexNote}`],
        ]
        const commit = async (tree: string, parents: string[], message: string) =>
          (await git(['--git-dir', capture!.scratch, 'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-F', '-'], { cwd: capture!.scratch, timeoutMs: GIT_TIMEOUT_MS, signal, input: message, config: COMMIT_CONFIG })).stdout.trim()
        const indexCommit = await commit(capture.indexTree, [capture.head], `dsh archive index of ${record.sessionId}\n`)
        const archiveCommit = await commit(capture.workTree, [capture.head, indexCommit], `dsh archive\n\n${trailers.join('\n')}\n`)
        const ref = `refs/dsh/archive/${session}/${stamp(at)}`
        const branchRef = `refs/dsh/branches/${session}/${capture.branch}`
        await git(['--git-dir', capture.scratch, 'update-ref', 'refs/archive', archiveCommit], { cwd: capture.scratch, timeoutMs: GIT_TIMEOUT_MS, signal })
        await git(['--git-dir', capture.scratch, 'update-ref', 'refs/branch', capture.head], { cwd: capture.scratch, timeoutMs: GIT_TIMEOUT_MS, signal })
        // The scratch repository is Host-owned, so its upload-pack reads only Host configuration.
        await git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', capture.scratch, `+refs/archive:${ref}`, `+refs/branch:${branchRef}`],
          { cwd: mirror, timeoutMs: GIT_TIMEOUT_MS, signal, config: MIRROR_CONFIG })
        const inMirror = (args: string[]) => git(args, { cwd: mirror, timeoutMs: GIT_TIMEOUT_MS, signal, config: MIRROR_CONFIG })
        const [tree, first, indexOf] = (await inMirror(['rev-parse', `${ref}^{tree}`, `${ref}^1`, `${ref}^2^{tree}`])).stdout.trim().split('\n')
        if (tree !== capture.workTree || first !== capture.head || indexOf !== capture.indexTree) throw new ArchiveError('the stored archive does not match the capture')
        await inMirror(['rev-list', '--objects', '--quiet', ref])
        await this.hooks.beforeRecapture?.(attempt)
        const again = await this.capture(workspaceDir, record, settings, signal)
        await rm(again.scratch, { recursive: true, force: true })
        if (again.workTree !== capture.workTree || again.head !== capture.head || again.indexTree !== capture.indexTree) {
          await inMirror(['update-ref', '-d', ref])
          await rm(capture.scratch, { recursive: true, force: true }); capture = undefined
          if (attempt === 0) continue
          throw new ArchiveError('the tree kept changing during capture')
        }
        let pushed: string | null = null
        if (settings.push === 'when_allowed') {
          const tracked = capture.trackedWorkTree === capture.workTree ? archiveCommit
            : await commit(capture.trackedWorkTree, [capture.head, indexCommit], `dsh archive (tracked files only)\n\n${trailers.join('\n')}\n`)
          if (tracked !== archiveCommit) {
            await git(['--git-dir', capture.scratch, 'update-ref', 'refs/tracked', tracked], { cwd: capture.scratch, timeoutMs: GIT_TIMEOUT_MS, signal })
            await inMirror(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', capture.scratch, `+refs/tracked:${ref.replace('refs/dsh/archive/', 'refs/dsh/archive-tracked/')}`])
          }
          await inMirror(['push', '--quiet', '--no-verify', settings.pushRemote, `${tracked}:${ref}`])
          pushed = settings.pushRemote
        }
        const entry: ArchiveEntry = {
          ref, commit: archiveCommit, at: at.toISOString(), reason, branch: capture.branch, head: capture.head, indexTree: capture.indexTree,
          workTree: capture.workTree, ignoredCaptured: capture.ignoredCaptured, ignoredSkipped: capture.ignoredSkipped, pushed,
        }
        // Verified: only now is the tree removed. fs.rm does not follow symlinks inside it.
        await rm(record.path, { recursive: true, force: true })
        const updated = await this.pool.updateRecord(workspaceDir, record.sessionId, current => {
          current.state = 'archived'; current.branch = capture!.branch; current.archiveRequested = null; current.archiveError = null
          current.archives = [...current.archives ?? [], entry]
        })
        return updated ?? record
      }
    } catch (error) {
      await this.pool.updateRecord(workspaceDir, record.sessionId, current => { current.archiveError = { at: this.now().toISOString(), reason: error instanceof Error ? error.message : String(error) } })
      throw error
    } finally {
      if (capture !== undefined) await rm(capture.scratch, { recursive: true, force: true })
    }
  }

  /**
   * Restore an archived tree into its original path from the newest archive: the branch at H, the index
   * at I, and the files of W (untracked and captured ignored files come back as files). Runs before the
   * session's next step, so Host Git works in a directory the session has not written yet.
   * @param workspaceDir - workspace pool directory.
   * @param record - the archived tree.
   * @param remoteUrl - the credential-free origin URL for the restored tree.
   * @returns the updated record.
   */
  async restore(workspaceDir: string, record: TreeRecord, remoteUrl: string, signal?: AbortSignal): Promise<TreeRecord> {
    const entry = record.archives?.at(-1)
    if (entry === undefined) throw new ArchiveError(`session ${record.sessionId} has no archive to restore`)
    if (await lstat(record.path).catch(() => undefined) !== undefined) throw new ArchiveError(`${record.path} already exists; not restoring over it`)
    const mirror = join(workspaceDir, 'mirror.git')
    const run = (cwd: string, args: string[], options: { env?: Record<string, string>; config?: Record<string, string> } = {}) =>
      git(args, { cwd, timeoutMs: GIT_TIMEOUT_MS, signal, ...options })
    try {
      await run(workspaceDir, ['clone', '--quiet', '--shared', '--no-checkout', '--origin', 'pool', '--', mirror, record.path])
      await run(record.path, ['remote', 'remove', 'pool'])
      await run(record.path, ['remote', 'add', 'origin', remoteUrl])
      await run(record.path, ['update-ref', `refs/remotes/origin/${record.defaultBranch}`, record.baseCommit])
      await run(record.path, ['update-ref', `refs/heads/${entry.branch}`, entry.head])
      await run(record.path, ['symbolic-ref', 'HEAD', `refs/heads/${entry.branch}`])
      const filters = await this.pool.filterOverrides(record.path, (cwd, args, allow) => git(args, { cwd, timeoutMs: GIT_TIMEOUT_MS, allow, signal }))
      const work = join(record.path, '.git', 'index.restore')
      await run(record.path, ['read-tree', entry.workTree], { env: { GIT_INDEX_FILE: work } })
      await run(record.path, ['checkout-index', '--all', '--force'], { env: { GIT_INDEX_FILE: work }, config: filters })
      await rm(work, { force: true })
      await run(record.path, ['read-tree', entry.indexTree])
    } catch (error) {
      await rm(record.path, { recursive: true, force: true })
      throw error
    }
    return await this.pool.updateRecord(workspaceDir, record.sessionId, current => {
      current.state = 'active'; current.restoredFrom = entry.ref; current.lastActiveAt = this.now().toISOString()
    }) ?? record
  }

  /**
   * Apply retention to a session's archives (design §5.7): keep the newest `live_session` (or
   * `deleted_session`) archives and drop archives older than `max_age_days`, except the newest archive
   * of a live session. Dropped archives lose their mirror ref; a pushed copy is left on the remote.
   * @param workspaceDir - workspace pool directory.
   * @param record - the session's tree record.
   * @param settings - archive settings.
   * @param deleted - whether the session no longer exists.
   * @returns the updated record.
   */
  async applyRetention(workspaceDir: string, record: TreeRecord, settings: ArchiveSettings, deleted: boolean, signal?: AbortSignal): Promise<TreeRecord> {
    const archives = record.archives ?? []
    const keep = deleted ? settings.retention.deletedSession : settings.retention.liveSession
    const cutoff = settings.retention.maxAgeDays === null ? null : this.now().getTime() - settings.retention.maxAgeDays * 86_400_000
    const kept = archives.filter((entry, index) => {
      if (index < archives.length - keep) return false
      if (cutoff === null || Date.parse(entry.at) >= cutoff) return true
      return !deleted && index === archives.length - 1
    })
    const dropped = archives.filter(entry => !kept.includes(entry))
    if (dropped.length === 0) return record
    const mirror = join(workspaceDir, 'mirror.git')
    for (const entry of dropped) {
      for (const ref of [entry.ref, entry.ref.replace('refs/dsh/archive/', 'refs/dsh/archive-tracked/')]) await git(['update-ref', '-d', ref], { cwd: mirror, timeoutMs: GIT_TIMEOUT_MS, signal, config: MIRROR_CONFIG, allow: [0, 1] })
    }
    if (kept.length === 0) {
      const branches = (await git(['for-each-ref', '--format=%(refname)', `refs/dsh/branches/${sessionRefName(record.sessionId)}/`], { cwd: mirror, timeoutMs: GIT_TIMEOUT_MS, signal, config: MIRROR_CONFIG })).stdout.split('\n').filter(Boolean)
      for (const ref of branches) await git(['update-ref', '-d', ref], { cwd: mirror, timeoutMs: GIT_TIMEOUT_MS, signal, config: MIRROR_CONFIG })
    }
    return await this.pool.updateRecord(workspaceDir, record.sessionId, current => { current.archives = kept }) ?? record
  }
}
