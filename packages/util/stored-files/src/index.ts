/**
 * A size limit for a folder of stored files. The owner reports every write, so the used size is known
 * without reading the folder; {@link StoredFiles.reload} counts what an earlier process left there.
 * This is a library: it takes no `ctx` and never creates a file.
 * @module @deepseek-ai/dsh-stored-files
 */
import { lstatSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'

const DAY_MS = 24 * 60 * 60 * 1000

/** A finished file is never deleted for the limit before it is this old. */
export const PROTECTED_AGE_MS = DAY_MS

/** The limit a store uses unless it is configured: 2 GiB. */
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024

/** One file found in the folder. */
export interface FoundFile {
  /** Absolute path, spelled as the owner spells it when it writes. */
  path: string
  /** Size in bytes. */
  size: number
  /** Last modification, epoch milliseconds. */
  modifiedMs: number
}

interface Entry {
  size: number
  modifiedMs: number
  /** Still being written by this process: never deleted here. */
  open: boolean
  /** Position in the order of changes, to tell a change during a reload from an older one. */
  change: number
}

/** Inputs of {@link StoredFiles}. */
export interface StoredFilesOptions {
  /** Most bytes the folder may hold; `0` means no limit. */
  maxBytes: number
  /**
   * Whether a folder is still one that only the owner can change; a file in any other folder is not deleted.
   * It may throw: a missing folder means its files are gone, any other error is reported and the file stays.
   */
  isPrivate: (folder: string) => boolean
  /** Receives a failed deletion. */
  warn: (message: string) => void
}

/** The files of one store, oldest first, and their total size. */
export class StoredFiles {
  /** Finished files are appended when they are finished, so the order is by age. */
  private files = new Map<string, Entry>()
  private total = 0
  private changes = 0
  /** Paths dropped since the running reload began. */
  private dropped: Set<string> | undefined

  constructor(private readonly options: StoredFilesOptions) {}

  /** Bytes the store holds, as far as reported and counted. */
  get usedBytes(): number { return this.total }

  /** Whether this process still writes the file. */
  isOpen(path: string): boolean { return this.files.get(path)?.open === true }

  /**
   * Ask for room before writing. Old finished files are deleted, oldest first, when that can make enough room.
   * @param path - the file about to grow; it counts as open until {@link finish} or {@link drop}.
   * @param bytes - how many bytes will be added.
   * @returns whether the write may happen; when false, nothing was counted.
   */
  reserve(path: string, bytes: number): boolean {
    if (!this.makeRoom(bytes)) return false
    const entry = this.files.get(path)
    if (entry === undefined) {
      this.files.set(path, { size: bytes, modifiedMs: Date.now(), open: true, change: ++this.changes })
    } else {
      entry.size += bytes
      entry.open = true
      entry.change = ++this.changes
    }
    this.total += bytes
    return true
  }

  /** The file is complete: it may be deleted for the limit once it is old enough. */
  finish(path: string): void {
    const entry = this.files.get(path)
    if (entry === undefined) return
    this.files.delete(path)
    this.files.set(path, { size: entry.size, modifiedMs: Date.now(), open: false, change: ++this.changes })
  }

  /** The file is gone, or was never created. */
  drop(path: string): void {
    this.dropped?.add(path)
    const entry = this.files.get(path)
    if (entry === undefined) return
    this.files.delete(path)
    this.total -= entry.size
  }

  /**
   * Replace the list with what is really in the folder, keeping what was written meanwhile, then apply the limit.
   * One reload at a time.
   * @param find - reads the folder; its rejection leaves the list as it was.
   */
  async reload(find: () => Promise<FoundFile[]>): Promise<void> {
    const before = this.changes
    const dropped = this.dropped = new Set<string>()
    let found: FoundFile[]
    try {
      found = await find()
    } finally {
      this.dropped = undefined
    }
    const next = new Map<string, Entry>()
    for (const { path, size, modifiedMs } of found.sort((a, b) => a.modifiedMs - b.modifiedMs)) {
      const known = this.files.get(path)
      if (dropped.has(path) || known !== undefined && (known.open || known.change > before)) continue
      next.set(path, { size, modifiedMs, open: false, change: 0 })
    }
    for (const [path, entry] of this.files) {
      if (entry.open || entry.change > before) next.set(path, entry)
    }
    this.files = next
    this.total = 0
    for (const entry of next.values()) this.total += entry.size
    // Files from before this process can exceed the limit; delete as many old ones as that takes.
    if (this.options.maxBytes > 0) this.deleteOld(this.options.maxBytes)
  }

  private makeRoom(bytes: number): boolean {
    const { maxBytes } = this.options
    if (maxBytes === 0 || this.total + bytes <= maxBytes) return true
    let left = this.total + bytes
    for (const [, entry] of this.old()) {
      left -= entry.size
      if (left <= maxBytes) break
    }
    if (left > maxBytes) return false // deleting would not be enough, so nothing is deleted
    this.deleteOld(maxBytes - bytes)
    return this.total + bytes <= maxBytes
  }

  /** Finished files past the protected age, oldest first. */
  private * old(): Generator<[string, Entry]> {
    const cutoffMs = Date.now() - PROTECTED_AGE_MS
    for (const file of this.files) {
      if (file[1].open) continue
      if (file[1].modifiedMs >= cutoffMs) return
      yield file
    }
  }

  /** Delete old files, oldest first, until the store holds at most `target` bytes. */
  private deleteOld(target: number): void {
    for (const [path, entry] of this.old()) {
      if (this.total <= target) return
      if (this.delete(path, entry)) this.drop(path)
    }
  }

  /** Delete one file after looking at it again: links are not followed, and a file changed since stays. */
  private delete(path: string, entry: Entry): boolean {
    try {
      if (!this.options.isPrivate(dirname(path))) return false
      const stats = lstatSync(path)
      if (!stats.isFile() || stats.mtimeMs >= Date.now() - PROTECTED_AGE_MS) return false
      unlinkSync(path)
      return true
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      this.options.warn(`could not delete the stored file ${path} (${String(entry.size)} bytes): ${String(error)}`)
      return false
    }
  }
}

/**
 * Run `pass` now and again every day, never two at a time. The timer does not keep the process alive.
 * @param pass - one pass; it must contain its own failures.
 * @returns stops it: no further pass starts, and the promise resolves when a running one has ended.
 */
export function runDaily(pass: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined
  const run = (): void => { running ??= pass().finally(() => { running = undefined }) }
  run()
  const timer = setInterval(run, DAY_MS)
  timer.unref()
  return async () => {
    clearInterval(timer)
    await running
  }
}
