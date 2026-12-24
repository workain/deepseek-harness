/** Host-owned storage of the recorders: the byte limit they share, each snapshot's own directory, and what an ended process left behind. */
import { chmod, lstat, mkdir, mkdtemp, readdir, unlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'

/** Shortest wait between two measurements of a directory that is being written. */
const MEASURE_INTERVAL_MS = 250
/** Directory depth of a snapshot: object fan-out plus the storage of a content filter. */
const MEASURE_DEPTH = 8
/** Earlier snapshots a new one reads objects from; bounds the environment passed to git. */
const REUSED_SNAPSHOTS = 64

/** Thrown when a snapshot does not fit into the limit all recorders share. */
export class StorageLimitError extends Error {
  override name = 'StorageLimitError'
}

/** One holder's share of a {@link StorageBudget}. */
export interface StorageLease {
  /** Bytes currently held. */
  readonly bytes: number
  /**
   * Change the held bytes.
   * @param bytes - the new amount.
   * @returns false, with the held amount unchanged, when growing would exceed the limit.
   */
  resize(bytes: number): boolean
}

/** Byte limit over everything the recorders of one plugin instance store. */
export class StorageBudget {
  private used = 0

  /** @param limit - inclusive byte limit. */
  constructor(readonly limit: number) {}

  /** Bytes nobody holds. */
  get free(): number {
    return this.limit - this.used
  }

  /** An empty share of this budget. */
  lease(): StorageLease {
    let held = 0
    return {
      get bytes() { return held },
      resize: (bytes) => {
        if (bytes > held && this.used - held + bytes > this.limit) return false
        this.used += bytes - held
        held = bytes
        return true
      },
    }
  }
}

/**
 * Disk bytes under a directory, without following links; entries that disappear meanwhile count nothing.
 * @returns the bytes, or Infinity when a directory inside cannot be listed or lies too deep, so its size is unknown.
 */
async function storedBytes(directory: string, depth = MEASURE_DEPTH): Promise<number> {
  if (depth < 0) return Infinity
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    const { code } = error as { code?: unknown }
    return code === 'ENOENT' || code === 'ENOTDIR' ? [] : undefined
  })
  if (entries === undefined) return Infinity
  let total = 0
  for (const entry of entries) {
    const path = join(directory, entry.name)
    const info = await lstat(path).catch(() => undefined)
    if (info === undefined) continue
    // Small files occupy whole blocks, so many of them cost more than their contents.
    total += Math.max(info.size, (info.blocks ?? 0) * 512)
    if (info.isDirectory()) total += await storedBytes(path, depth - 1)
  }
  return total
}

/** One tree and the object directories that hold everything it needs beyond the repository's own store, its own last. */
export interface Snapshot {
  tree: string
  stores: readonly string[]
}

/** The directory of one snapshot while git writes it; no later snapshot writes there. */
export interface SnapshotDirectory {
  path: string
  objects: string
  lease: StorageLease
}

/**
 * The snapshots of one Session. Each one gets a directory of its own, so git
 * writes only there, while earlier snapshots stay readable and unchanged.
 */
export class SnapshotStore {
  private readonly stores: string[] = []
  private readonly leases: StorageLease[] = []
  private latest: Snapshot | undefined

  /**
   * @param directory - existing private directory for the snapshots of one Session.
   * @param budget - limit shared with every other recorder.
   * @param remove - removes one directory with its contents.
   */
  constructor(
    private readonly directory: string,
    private readonly budget: StorageBudget,
    private readonly remove: (path: string) => Promise<void>,
  ) {}

  /** Object directories a new snapshot may read, oldest first. */
  reusable(): readonly string[] {
    return this.stores.slice(-REUSED_SNAPSHOTS)
  }

  /** Create the directory of the next snapshot. */
  async open(): Promise<SnapshotDirectory> {
    const path = await mkdtemp(join(this.directory, 'snapshot-'))
    const objects = join(path, 'objects')
    await mkdir(objects)
    return { path, objects, lease: this.budget.lease() }
  }

  /**
   * Run the commands that fill a directory and stop them once it exceeds the shared limit.
   * @param directory - the directory being written.
   * @param signal - the caller's cancellation.
   * @param work - commands to run under the signal they are given.
   * @returns the result of `work`.
   * @throws {@link StorageLimitError} when the directory does not fit.
   */
  async within<T>(directory: SnapshotDirectory, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const limit = new AbortController()
    const fits = async (): Promise<boolean> => directory.lease.resize(await storedBytes(directory.path))
    let timer: NodeJS.Timeout | undefined
    let measuring: Promise<void> = Promise.resolve()
    const schedule = (delay: number): void => {
      timer = setTimeout(() => {
        measuring = (async () => {
          const started = performance.now()
          if (!await fits()) { limit.abort(); return }
          // A large directory is measured less often, so measuring stays a small share of the work.
          if (timer !== undefined) schedule(Math.max(MEASURE_INTERVAL_MS, (performance.now() - started) * 4))
        })()
      }, delay)
    }
    schedule(MEASURE_INTERVAL_MS)
    const stop = async (): Promise<void> => {
      clearTimeout(timer)
      timer = undefined
      await measuring
    }
    const exceeded = (): StorageLimitError => new StorageLimitError(`stored snapshots would exceed ${this.budget.limit} bytes`)
    let result: T
    try {
      result = await work(AbortSignal.any([signal, limit.signal]))
    } catch (error: unknown) {
      await stop()
      throw limit.signal.aborted ? exceeded() : error
    }
    await stop()
    if (limit.signal.aborted || !await fits()) throw exceeded()
    return result
  }

  /**
   * Keep a finished snapshot, or drop it when it equals the previous one.
   * @param directory - the directory git filled.
   * @param tree - the tree it holds.
   * @param reused - object directories the snapshot was allowed to read.
   * @returns the snapshot to compare with.
   */
  async keep(directory: SnapshotDirectory, tree: string, reused: readonly string[]): Promise<Snapshot> {
    if (this.latest?.tree === tree) {
      await this.discard(directory)
      return this.latest
    }
    // Only the objects are read again.
    await unlink(join(directory.path, 'index')).catch(() => undefined)
    this.stores.push(directory.objects)
    this.leases.push(directory.lease)
    this.latest = { tree, stores: [...reused, directory.objects] }
    return this.latest
  }

  /** Give back the bytes of every kept snapshot once their directory is gone. */
  release(): void {
    for (const lease of this.leases) lease.resize(0)
  }

  /**
   * Remove a snapshot nothing will read. Its bytes stay counted when the removal fails.
   * @param directory - the directory to remove.
   */
  async discard(directory: SnapshotDirectory): Promise<void> {
    await this.remove(directory.path)
    directory.lease.resize(0)
  }
}

/** Session directories this process holds; tells its own from those of an ended process that had the same id. */
const held = new Set<string>()
const SESSION_DIRECTORY = /^(\d+)@(.+)\.[^.]+$/

/**
 * Create the private directory of one Session. The name records the owning
 * process, so {@link leftovers} recognizes it once that process is gone.
 * @param root - directory that holds every Session's directory; created when missing.
 * @returns the new directory.
 */
export async function createSessionDirectory(root: string): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  await chmod(root, 0o700)
  const directory = await mkdtemp(join(root, `${process.pid}@${hostname()}.`))
  held.add(directory)
  return directory
}

/**
 * Forget a Session directory after its removal.
 * @param directory - the removed directory.
 */
export function releaseSessionDirectory(directory: string): void {
  held.delete(directory)
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return (error as { code?: unknown }).code !== 'ESRCH'
  }
}

/**
 * Session directories whose process on this machine has ended.
 * @param root - directory that holds every Session's directory.
 * @returns absolute paths; directories of another machine sharing the root are left out.
 */
export async function leftovers(root: string): Promise<string[]> {
  const names = await readdir(root).catch(() => [])
  return names.filter((name) => {
    const match = SESSION_DIRECTORY.exec(name)
    if (match === null || match[2] !== hostname()) return false
    const pid = Number(match[1])
    return pid === process.pid ? !held.has(join(root, name)) : !running(pid)
  }).map(name => join(root, name))
}
