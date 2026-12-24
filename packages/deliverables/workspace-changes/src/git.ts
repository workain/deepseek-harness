/** Git working-tree snapshots, tree diffs, and ignore checks through the subprocess capability. */
import { constants, createWriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { delimiter, join, relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { parseNumstat, type NumstatEntry } from './numstat.ts'
import { canonicalPath, isInside, toPosix } from './paths.ts'
import type { Snapshot, SnapshotStore } from './store.ts'

/** Milliseconds a git child gets to exit after termination starts; a fixed lifecycle constant. */
const TERMINATE_GRACE_MS = 2_000
/** Retained stderr tail for diagnostics. */
const STDERR_TAIL_BYTES = 16 * 1024
/** Settings before every subcommand: a snapshot needs no hook or file monitor and keeps its index in one file. */
const GIT_SETTINGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false'] as const

/** Settled git command facts; a nonzero exit is a result, not an exception. */
export interface GitRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  /** True when stdout exceeded the output cap and lost its head. */
  truncated: boolean
}

/** Per-command spawn facts. */
export interface GitRunOptions {
  cwd: string
  env?: Readonly<Record<string, string>> | undefined
  stdin?: string | undefined
  /** In-memory stdout cap for this command, replacing the runner's `outputMaxBytes`. */
  maxBytes?: number | undefined
  /** The one directory this command may write to under a confined policy; absent for a command that only reads. */
  writable?: string | undefined
  signal: AbortSignal
}

/**
 * Applies the Session's current file policy to one command.
 * @param argv - the command.
 * @param writable - the one directory it may write to, if any.
 * @param signal - cancellation.
 * @returns the command to spawn, and whether it is confined.
 * @throws when the policy requires confinement and none is available.
 */
export type Confine = (argv: readonly string[], writable: string | undefined, signal: AbortSignal) =>
Promise<{ argv: readonly string[]; confined: boolean }>

/** Bounds every git command runs under. */
export interface GitLimits {
  /** Milliseconds before a command is terminated. */
  timeoutMs: number
  /** In-memory stdout cap in bytes. */
  outputMaxBytes: number
}

/** Runs one resolved git executable under a Session's file policy, with scrubbed environment, timeout, and bounded output. */
export class GitRunner {
  /** Whether the latest command was confined, or had to be and could not. */
  confined = false
  /** Whether a confined command was ever allowed to write, so only a confined removal may touch what it wrote. */
  wroteConfined = false

  constructor(
    private readonly subprocess: SubprocessRuntime,
    private readonly executable: string,
    private readonly limits: GitLimits,
    private readonly confine: Confine = argv => Promise.resolve({ argv, confined: false }),
  ) {}

  /** Apply the file policy; a policy that cannot be applied runs nothing. */
  private async command(args: readonly string[], writable: string | undefined, signal: AbortSignal): Promise<readonly string[]> {
    this.confined = true
    const { argv, confined } = await this.confine([this.executable, ...GIT_SETTINGS, ...args], writable, signal)
    this.confined = confined
    if (confined && writable !== undefined) this.wroteConfined = true
    return argv
  }

  /**
   * Run `git <args>` to completion.
   * @param args - git arguments; never shell-interpreted.
   * @param options - working directory, extra environment, stdin data, and cancellation.
   * @returns exit facts and collected output.
   * @throws when the command times out, is aborted, cannot be confined as the policy requires, or cannot spawn.
   */
  async run(args: readonly string[], options: GitRunOptions): Promise<GitRunResult> {
    const timeout = AbortSignal.timeout(this.limits.timeoutMs)
    const signal = AbortSignal.any([options.signal, timeout])
    const handle = this.subprocess.spawn({
      argv: [...await this.command(args, options.writable, signal)],
      cwd: options.cwd,
      stdio: {
        stdin: options.stdin === undefined ? 'ignore' : { data: options.stdin },
        stdout: { maxBytes: options.maxBytes ?? this.limits.outputMaxBytes },
        stderr: { maxBytes: STDERR_TAIL_BYTES },
      },
      graceMs: TERMINATE_GRACE_MS,
      signal,
      // The subprocess credential scrub removes ambient GIT_CONFIG_KEY_n entries.
      env: { GIT_CONFIG_COUNT: '0', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...options.env },
    })
    const outcome = await handle.done
    if (signal.aborted) {
      if (timeout.aborted) throw new GitTimeoutError(`git ${args.join(' ')} timed out after ${this.limits.timeoutMs}ms`)
      throw new Error(`git ${args.join(' ')} was aborted`)
    }
    /* v8 ignore start -- collect-mode stdio always yields both readers. */
    const stdout = handle.collected.stdout?.readFrom(0) ?? { text: '', lossy: false }
    const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
    /* v8 ignore stop */
    return { exitCode: outcome.exitCode, stdout: stdout.text, stderr, truncated: stdout.lossy }
  }
}

/** Thrown when a git command ran longer than {@link GitLimits.timeoutMs}. */
export class GitTimeoutError extends Error {
  override name = 'GitTimeoutError'
}

/**
 * Reject a failed command with its stderr.
 * @param result - settled command facts.
 * @param what - command description for the error message.
 * @returns the same result when it exited zero.
 */
function ok(result: GitRunResult, what: string): GitRunResult {
  if (result.exitCode !== 0) throw new Error(`${what} failed: ${result.stderr.trim()}`)
  return result
}

/** The repository enclosing a Session working directory. */
export interface GitWorkspace {
  /** Repository top-level directory, the root every diff path is relative to. */
  root: string
  /** Absolute git directory holding the repository's index. */
  gitDir: string
  /** The repository's own object directory, which snapshots read and never write. */
  objects: string
  /** Work-tree paths a snapshot must skip: the recorders' storage when it lies inside the work tree. */
  excludes: readonly string[]
}

/** Whether a filesystem error names a missing path. */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Locate the repository enclosing a working directory. Snapshots read committed
 * content from its object store and write nothing into it. Recorder storage
 * that lies inside the work tree is excluded from every snapshot. A directory
 * outside any repository yields null; any other git failure throws.
 * @param git - command runner.
 * @param cwd - absolute Session working directory.
 * @param storage - directory holding every recorder's data.
 * @param signal - cancellation.
 * @returns the repository, or null when the directory is not inside one.
 */
export async function locateGitWorkspace(
  git: GitRunner, cwd: string, storage: string, signal: AbortSignal,
): Promise<GitWorkspace | null> {
  const found = await git.run(['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'objects'], { cwd, signal })
  if (found.exitCode === 128 && /not a git repository/i.test(found.stderr)) return null
  const lines = ok(found, 'git rev-parse').stdout.split('\n').map(line => resolve(cwd, line))
  const [root, gitDir, objects] = lines as [string, string, string]
  // git reports the canonical root; compare the storage in the same spelling.
  const directory = await canonicalPath(storage)
  return { root, gitDir, objects, excludes: isInside(root, directory) ? [toPosix(relative(root, directory))] : [] }
}

/**
 * Copy the repository's index. Only a regular file is read, so a link or a
 * pipe in its place fails the snapshot. A repository without an index yet
 * (fresh `git init`) starts from scratch.
 */
async function copyIndex(source: string, target: string, signal: AbortSignal): Promise<void> {
  let handle
  try {
    // Windows defines neither flag; there the type check below decides alone.
    handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (error: unknown) {
    if (isMissing(error)) return
    throw error
  }
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${source} is not a regular file`)
    await pipeline(handle.createReadStream({ autoClose: false }), createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal })
  } finally {
    await handle.close()
  }
}

/** Environment that writes objects to one directory and also reads them from others. */
function objectEnv(objects: string, alternates: readonly string[]): Record<string, string> {
  // git separates alternates like PATH and unquotes an entry that starts with a double quote.
  const entry = (path: string): string => path.includes(delimiter) || path.startsWith('"')
    ? `"${path.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
    : path
  return { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.map(entry).join(delimiter) }
}

/** Environment that reads everything the given snapshots hold. */
function readEnv(workspace: GitWorkspace, ...snapshots: readonly Snapshot[]): Record<string, string> {
  const stores = [...new Set(snapshots.flatMap(snapshot => snapshot.stores))]
  return objectEnv(stores.at(-1) ?? workspace.objects, [workspace.objects, ...stores.slice(0, -1)])
}

/**
 * Write the complete work tree, including untracked and modified files but
 * not ignored ones, as a tree object through a private index seeded from the
 * repository's index. The index, new blobs, and the tree land in a directory
 * of this snapshot's own, filled by the Host before git may write to it; the
 * repository's index, object store, work tree, and refs stay unchanged, and an
 * in-progress merge keeps its unmerged entries.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param store - the Session's snapshots.
 * @param signal - cancellation.
 * @returns the snapshot; the previous one when nothing changed since.
 * @throws `StorageLimitError` when the snapshot does not fit into the recorders' storage.
 */
export async function snapshotTree(git: GitRunner, workspace: GitWorkspace, store: SnapshotStore, signal: AbortSignal): Promise<Snapshot> {
  const directory = await store.open()
  try {
    const index = join(directory.path, 'index')
    const reused = store.reusable()
    const env = { ...objectEnv(directory.objects, [workspace.objects, ...reused]), GIT_INDEX_FILE: index }
    // `--ignore-errors` skips unreadable files and reports them through exit code 1; the index is still complete.
    const pathspec = workspace.excludes.length === 0 ? [] : ['--', '.', ...workspace.excludes.map(path => `:(exclude)${path}`)]
    const tree = await store.within(directory, signal, async (bounded) => {
      await copyIndex(join(workspace.gitDir, 'index'), index, bounded)
      const options = { cwd: workspace.root, env, writable: directory.path, signal: bounded }
      // git-lfs stores a changed file's content beside the pointer it returns; that copy belongs to the snapshot too.
      const added = await git.run(['-c', `lfs.storage=${join(directory.path, 'lfs')}`, 'add', '--all', '--ignore-errors', ...pathspec], options)
      /* v8 ignore next -- git reports a skipped unreadable file only on hosts whose permissions the tests can revoke. */
      if (added.exitCode !== 1) ok(added, `git add in ${workspace.root}`)
      return ok(await git.run(['write-tree'], options), 'git write-tree').stdout.trim()
    })
    return await store.keep(directory, tree, reused)
  } catch (error: unknown) {
    // The snapshot's own failure is the one to report.
    await store.discard(directory).catch(() => undefined)
    throw error
  }
}

/** A blob one snapshot tree holds at a path. */
export interface TreeBlob {
  oid: string
  /** Object size in bytes. */
  size: number
}

/**
 * The blob a snapshot tree holds at one path.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param snapshot - snapshot to look in.
 * @param path - slash-separated path relative to the repository root.
 * @param signal - cancellation.
 * @returns the blob, or null when the tree holds nothing at the path or holds a gitlink or tree there.
 */
export async function treeBlob(
  git: GitRunner, workspace: GitWorkspace, snapshot: Snapshot, path: string, signal: AbortSignal,
): Promise<TreeBlob | null> {
  // The path is a pathspec; literal matching keeps `*`, `?`, and `[` in a file name from selecting another entry.
  const result = ok(await git.run(['ls-tree', '-z', '-l', snapshot.tree, '--', path], {
    cwd: workspace.root, env: { ...readEnv(workspace, snapshot), GIT_LITERAL_PATHSPECS: '1' }, signal,
  }), 'git ls-tree')
  const entry = result.stdout.split('\0')[0] as string
  const match = /^\d+ (\S+) ([0-9a-f]+) +(\d+)\t/.exec(entry)
  if (match === null || match[1] !== 'blob') return null
  return { oid: match[2] as string, size: Number(match[3]) }
}

/**
 * The text of one blob whose size {@link treeBlob} reported within the cap.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param snapshot - snapshot that holds the blob.
 * @param oid - blob id.
 * @param maxBytes - inclusive byte cap the caller checked the blob's size against.
 * @param signal - cancellation.
 * @returns the blob decoded as UTF-8.
 */
export async function blobText(
  git: GitRunner, workspace: GitWorkspace, snapshot: Snapshot, oid: string, maxBytes: number, signal: AbortSignal,
): Promise<string> {
  const result = ok(await git.run(['cat-file', 'blob', oid], {
    cwd: workspace.root, env: readEnv(workspace, snapshot), maxBytes, signal,
  }), 'git cat-file')
  /* v8 ignore next -- callers size the blob with treeBlob first; a blob is immutable, so the cap cannot be exceeded here. */
  if (result.truncated) throw new Error(`blob ${oid} exceeds ${maxBytes} bytes`)
  return result.stdout
}

/**
 * Per-file line counts between two snapshot trees, with renames detected.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param before - turn-start snapshot.
 * @param after - turn-end snapshot.
 * @param signal - cancellation.
 * @returns changed files relative to the repository root.
 * @throws when git fails or the output exceeded the cap.
 */
export async function diffTrees(
  git: GitRunner, workspace: GitWorkspace, before: Snapshot, after: Snapshot, signal: AbortSignal,
): Promise<NumstatEntry[]> {
  if (before.tree === after.tree) return []
  const result = ok(await git.run(['diff-tree', '-r', '-M', '-z', '--numstat', before.tree, after.tree], {
    cwd: workspace.root, env: readEnv(workspace, before, after), signal,
  }), 'git diff-tree')
  if (result.truncated) throw new Error('git diff-tree output exceeded the configured cap')
  return parseNumstat(result.stdout)
}

/**
 * Work-tree directories the index records as gitlinks: nested repositories and
 * submodules, whose contents snapshots never descend into and `check-ignore`
 * refuses to classify.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param signal - cancellation.
 * @returns slash-separated gitlink paths relative to the repository root.
 */
export async function gitlinkPaths(git: GitRunner, workspace: GitWorkspace, signal: AbortSignal): Promise<Set<string>> {
  const result = ok(await git.run(['ls-files', '-z', '--stage'], { cwd: workspace.root, signal }), 'git ls-files')
  const links = new Set<string>()
  for (const entry of result.stdout.split('\0')) {
    if (entry.startsWith('160000 ')) links.add(entry.slice(entry.indexOf('\t') + 1))
  }
  return links
}

/**
 * The subset of work-tree paths that the repository ignores. Tracked files
 * are never reported, so a tracked file matching an ignore pattern still
 * counts as covered by snapshots.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param paths - slash-separated paths relative to the repository root.
 * @param signal - cancellation.
 * @returns the ignored members of `paths`.
 */
export async function ignoredPaths(
  git: GitRunner, workspace: GitWorkspace, paths: readonly string[], signal: AbortSignal,
): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  const result = await git.run(['check-ignore', '-z', '--stdin'], {
    cwd: workspace.root, stdin: `${paths.join('\0')}\0`, signal,
  })
  if (result.exitCode === 1) return new Set()
  return new Set(ok(result, 'git check-ignore').stdout.split('\0').filter(path => path !== ''))
}
