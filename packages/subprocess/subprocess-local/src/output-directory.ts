/** A configured directory for complete command output: one private folder per process, and an age-based cleanup at startup. */
import { lstatSync, mkdirSync, mkdtempSync, rmdirSync, type Stats } from 'node:fs'
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { FoundFile, StoredFiles } from '@deepseek-ai/dsh-stored-files'

/** Prefix of a process's own folder, in the configured directory as in the OS temp directory. */
export const OUTPUT_FOLDER_PREFIX = 'dsh-subprocess-'
const OUTPUT_FOLDER = /^dsh-subprocess-[A-Za-z0-9]{6}$/
const OUTPUT_FILE = /^dsh-subprocess-\d+-\d+-[0-9a-f]{12}-.*\.log$/

/** Whether `stats` describe a real directory that only the current user can change. */
function isPrivate(stats: Stats): boolean {
  if (!stats.isDirectory()) return false
  /* v8 ignore next -- POSIX ownership and mode bits have no Windows equivalent. */
  if (process.platform === 'win32' || process.geteuid === undefined) return true
  return stats.uid === process.geteuid() && (stats.mode & 0o022) === 0
}

/**
 * Refuse a link, or a directory other users can change, in place of a private folder.
 * A missing path or a plain file is left to the following open, which reports it.
 * @param path - the folder about to receive a file.
 */
export function assertPrivateFolder(path: string): void {
  const stats = lstatSync(path)
  if (stats.isSymbolicLink() || stats.isDirectory() && !isPrivate(stats)) {
    throw new Error(`${path} is not a private directory of the current user; nothing was written there`)
  }
}

/** Receives a contained cleanup failure. */
export type OutputWarning = (message: string) => void

/** The configured directory and this process's folder in it. */
export class OutputDirectory {
  private folder: string | undefined

  /** @param root - absolute path of the configured directory; created with mode 0700 when absent. */
  constructor(readonly root: string) {}

  /**
   * This process's folder, created on first use and again when something removed it.
   * It never throws: when no folder can be made, the returned path is one the
   * collector's own check or open refuses, so the command runs and its output is
   * shortened with a log line.
   * @returns the folder for output files.
   */
  current(): string {
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      if (!isPrivate(lstatSync(this.root))) return this.root
      if (this.folder === undefined || lstatSync(this.folder, { throwIfNoEntry: false }) === undefined) {
        this.folder = mkdtempSync(join(this.root, OUTPUT_FOLDER_PREFIX))
      }
      return this.folder
    } catch {
      return join(this.root, 'unavailable')
    }
  }

  /**
   * Whether `path` has the place and name of an output file here. The folder is not looked at, so the answer
   * says nothing about whether such a file exists or did.
   * @param path - an absolute path.
   * @returns whether this package could have written it.
   */
  names(path: string): boolean {
    const folder = dirname(path)
    return OUTPUT_FILE.test(basename(path)) && OUTPUT_FOLDER.test(basename(folder)) && dirname(folder) === this.root
  }

  /**
   * Whether an output folder, and the directory it is in, are still private.
   * @param folder - a folder directly in the directory.
   * @returns whether files in it may be deleted; throws when one of the two cannot be looked at.
   */
  owns(folder: string): boolean {
    return isPrivate(lstatSync(this.root)) && isPrivate(lstatSync(folder))
  }

  /** Remove this process's folder if no output file is left in it. */
  release(): void {
    if (this.folder === undefined) return
    try { rmdirSync(this.folder) } catch { /* It holds output that may still be read, or is gone already. */ }
    this.folder = undefined
  }

  /**
   * Delete output files older than the cutoff, then folders that were already old and are empty now.
   * Links are neither followed nor deleted, and anything this package did not create stays, as does a file this
   * process still writes.
   * @param cutoffMs - files modified strictly before this time are deleted.
   * @param warn - receives each contained failure; the sweep never rejects.
   * @param open - the files this process still writes; omitted when it writes none yet.
   * @returns the output files that are left.
   */
  async sweep(cutoffMs: number, warn: OutputWarning, open?: Pick<StoredFiles, 'isOpen'>): Promise<FoundFile[]> {
    const left: FoundFile[] = []
    const attempt = async <T>(action: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await action()
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') warn(`subprocess-local: output cleanup: ${String(error)}`)
        return undefined
      }
    }
    const root = await attempt(() => lstat(this.root))
    if (root === undefined) return left
    if (!isPrivate(root)) {
      warn(`subprocess-local: output cleanup skipped ${this.root}: not a private directory of the current user`)
      return left
    }
    for (const name of await attempt(() => readdir(this.root)) ?? []) {
      if (!OUTPUT_FOLDER.test(name)) continue
      const folder = join(this.root, name)
      const stats = await attempt(() => lstat(folder))
      if (stats === undefined || !isPrivate(stats)) continue
      for (const file of await attempt(() => readdir(folder)) ?? []) {
        if (!OUTPUT_FILE.test(file)) continue
        const path = join(folder, file)
        const entry = await attempt(() => lstat(path))
        if (entry?.isFile() !== true) continue
        const expired = entry.mtimeMs < cutoffMs && open?.isOpen(path) !== true
        if (expired && await attempt(async () => { await unlink(path); return true }) === true) continue
        left.push({ path, size: entry.size, modifiedMs: entry.mtimeMs })
      }
      // The time from before the deletions: a folder of a running process is young or gets recreated.
      if (stats.mtimeMs < cutoffMs && folder !== this.folder) await attempt(() => rmdir(folder))
    }
    return left
  }
}
