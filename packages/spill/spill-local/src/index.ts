/**
 * `LocalSpillStore`: the host-filesystem implementation of the
 * `@deepseek-ai/dsh-spill` storage seam. Persists oversized text to a
 * private, session-scoped file (see `./store.ts` for the traversal-safe naming
 * and exclusive owner-only write) and returns a path locator plus local
 * read/grep retrieval guidance. After activation it runs one best-effort
 * startup sweep that reclaims spill files older than `cleanupPeriodDays`.
 *
 * @module @deepseek-ai/dsh-spill-local
 */

import { Context } from '@deepseek-ai/cordis'
import { lstatSync, statSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import z from '@deepseek-ai/schemastery'
import { SpillLocator, SpillStore } from '@deepseek-ai/dsh-spill'
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import { DEFAULT_MAX_BYTES, runDaily, StoredFiles } from '@deepseek-ai/dsh-stored-files'
import type { FoundFile } from '@deepseek-ai/dsh-stored-files'
import { gatherSweepRoots, isTrustedDirectory, resolveRoot, SESSION_DIR_RE, sweepSpillRoots } from './cleanup.ts'
import type { SweepRoot, WarnFn } from './cleanup.ts'
import { isErrno, privateRoot, saveTextFile } from './store.ts'

export { discoverDefaultRoots, sweepSpillRoots } from './cleanup.ts'
export type { SweepOptions, SweepRoot, WarnFn } from './cleanup.ts'
export { DEFAULT_ROOT_PREFIX, encodeSegment, isErrno, privateRoot, saveTextFile, sessionDir } from './store.ts'
export type { SavedText, SaveTextOptions } from './store.ts'

/** Milliseconds in one day — converts the `cleanupPeriodDays` config to the sweep cutoff. */
const MS_PER_DAY = 24 * 60 * 60 * 1000
/** A file name `saveTextFile` makes: random hex, then the encoded suggested name. */
const STORED_FILE = /^[0-9a-f]{12}-[A-Za-z0-9._~-]+$/

/** Whether `path` is a symbolic link now. False when it cannot be looked at: then each save reports why it failed. */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** Plugin config (all optional — `static Config` supplies the defaults). */
export interface Config {
  /**
   * Root directory for spill files. Omitted uses a lazily-created private
   * (0700) per-process directory under the OS temp dir — the safe default for
   * a local deployment. Set it to keep spill files under a known location, for
   * example one that sandboxed commands cannot write. A root that is a symbolic
   * link when the plugin loads is followed; a link that appears later is refused.
   */
  root?: string
  /**
   * Age in days after which a spill file is eligible for the cleanup sweep at
   * startup and, with a configured `root`, once a day. Defaults to `30`; `0` disables cleanup entirely. Files whose
   * `mtime` is strictly older than the cutoff are deleted and emptied
   * directories are pruned; fresh files, symlinks, and unrelated entries are
   * left untouched. On POSIX, cleanup skips roots and session directories that
   * another local user could modify or replace. Retention is deliberate — a
   * resumed or forked session may still reference an older locator until it
   * ages out.
   */
  cleanupPeriodDays?: number
  /**
   * Most bytes a configured `root` may hold, all its spill files together.
   * Defaults to 2 GiB; `0` means no limit. When it is full, the oldest files
   * that are at least one day old are deleted. If that is not enough, new text
   * is refused, and the result says that it could not be stored. Without `root`
   * there is no limit.
   */
  maxTotalBytes?: number
}

/** The shape after schemastery applied the defaults. */
type ResolvedConfig = Required<Omit<Config, 'root'>> & Pick<Config, 'root'>

/**
 * Local-filesystem spill backend. Files land under `<root>/session-<hash>/…`
 * with unpredictable names, an exclusive owner-only (0600) write, and a private
 * (0700) root — a spilled tool result must not be readable by other local users
 * or redirectable via a planted symlink.
 *
 * After activation it launches ONE best-effort cleanup sweep (see
 * {@link cleanupPeriodDays}) that reclaims expired spill files without delaying
 * service availability; the sweep is owned by the plugin fiber and awaited
 * during disposal, so a fiber unload never returns before it quiesces.
 */
export class LocalSpillStore extends SpillStore {
  static Config: z<Config> = z.object({
    root: z.string(),
    cleanupPeriodDays: z.number().step(1).min(0).default(30),
    maxTotalBytes: z.number().step(1).min(0).default(DEFAULT_MAX_BYTES),
  })

  /** Resolved absolute spill root (config `root`, else the private default), fixed at construction. */
  readonly root: string

  /** Whether a link in place of the root is refused: always, unless the configured root was one at construction. */
  private readonly refuseRootLink: boolean

  /** Validated config (schemastery applied the `cleanupPeriodDays` default before construction). */
  readonly config: ResolvedConfig

  /** The files in a configured root and their total size; undefined for the per-process root. */
  private readonly files: StoredFiles | undefined

  /** The first count of a configured root. A save waits for it, so files from before a restart count too. */
  private counted: Promise<void> | undefined

  constructor(ctx: Context, config: Config) {
    super(ctx)
    // schemastery (static Config) has already filled `cleanupPeriodDays`; the
    // cast records that runtime fact for exactOptionalPropertyTypes.
    this.config = config as ResolvedConfig
    this.root = config.root !== undefined ? resolve(config.root) : privateRoot()
    this.refuseRootLink = config.root === undefined || !isLink(this.root)

    const warn: WarnFn = (message) => { this.ctx.logger.warn(message) }
    const files = this.files = config.root === undefined ? undefined : new StoredFiles({
      maxBytes: this.config.maxTotalBytes,
      isPrivate: folder => !(this.refuseRootLink && isLink(this.root))
        && isTrustedDirectory(statSync(this.root)) && isTrustedDirectory(lstatSync(folder)),
      warn: (message) => { warn(`spill-local: ${message}`) },
    })

    // Best-effort sweeps, owned by the fiber. The generator body runs at
    // activation but does NOT await the first sweep — it launches it and yields
    // an async disposer that awaits a running one, so service availability is
    // never delayed yet a fiber unload reaches quiescence (no sweep I/O outlives
    // the fiber). A configured root is swept and counted again once a day.
    ctx.effect(function* (this: LocalSpillStore) {
      const sweep = (): Promise<void> => this.config.cleanupPeriodDays > 0 ? this.runCleanup(warn) : Promise.resolve()
      if (files === undefined) {
        const once = sweep()
        yield () => once
        return
      }
      const count = (): Promise<void> => files.reload(() => this.findFiles(warn))
      const counted = this.counted = count()
      yield runDaily(async () => {
        await counted
        await sweep()
        await count()
      })
    }.bind(this), 'spill-local cleanup sweep')
  }

  /**
   * Run one cleanup: gather the roots to sweep (see {@link gatherRoots})
   * and sweep all of them at the age cutoff. Best-effort —
   * {@link sweepSpillRoots} contains every filesystem failure, so this never
   * rejects and cannot fail activation or a concurrent spill write.
   *
   * @param warn - sink for a contained filesystem failure.
   * @returns Resolves when the sweep finishes (never rejects).
   */
  private async runCleanup(warn: WarnFn): Promise<void> {
    const cutoffMs = Date.now() - this.config.cleanupPeriodDays * MS_PER_DAY
    const roots = await this.gatherRoots(warn)
    await sweepSpillRoots({ roots, cutoffMs, warn })
  }

  /**
   * The roots the startup sweep covers: each discovered prior-default
   * `dsh-spill-*` temp root (see {@link discoverDefaultRoots}), pruned when
   * emptied, plus the active/configured root, which is never itself pruned while
   * the live process may write into it. Empty session directories are pruned in
   * every root. Filesystem identity de-duplicates aliases before the active root
   * overrides a discovered match as non-prunable. A test overrides this to
   * inject an isolated root set — and, being the sweep's one async gather point,
   * to hold the sweep open across a disposal for the quiescence check; it is a
   * test seam, not a deployment knob.
   *
   * @param warn - sink for a contained discovery failure.
   * @returns The roots to sweep, each flagged for prune-when-empty.
   */
  protected async gatherRoots(warn: WarnFn): Promise<SweepRoot[]> {
    return gatherSweepRoots(this.root, warn, this.defaultRootsBase())
  }

  /**
   * The directory scanned for prior default `dsh-spill-*` roots — the OS tmpdir,
   * where {@link privateRoot} creates them (accumulation only happens there). A
   * test overrides this to point discovery at an isolated fixture instead of the
   * real tmpdir; it is a test seam, not a deployment knob.
   *
   * @returns The base directory to scan for default spill roots.
   */
  protected defaultRootsBase(): string {
    return tmpdir()
  }

  /**
   * List the spill files in the configured root. Links are not followed.
   * @param warn - sink for a contained filesystem failure.
   * @returns every regular file in a session directory of this backend; never rejects.
   */
  private async findFiles(warn: WarnFn): Promise<FoundFile[]> {
    const found: FoundFile[] = []
    const attempt = async <T>(action: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await action()
      } catch (error: unknown) {
        /* v8 ignore next -- an entry that was just listed fails only by a race or a host-specific fault. */
        if (!isErrno(error, 'ENOENT')) warn(`spill-local: could not count stored files: ${String(error)}`)
        return undefined
      }
    }
    if (await resolveRoot(this.root, !this.refuseRootLink, warn) === undefined) return found
    for (const name of await attempt(() => readdir(this.root)) ?? []) {
      if (!SESSION_DIR_RE.test(name)) continue
      const dir = join(this.root, name)
      const folder = await attempt(() => lstat(dir))
      if (folder === undefined || !isTrustedDirectory(folder)) continue
      for (const file of await attempt(() => readdir(dir)) ?? []) {
        const path = join(dir, file)
        const stats = await attempt(() => lstat(path))
        if (stats?.isFile() === true) found.push({ path, size: stats.size, modifiedMs: stats.mtimeMs })
      }
    }
    return found
  }

  /** @inheritdoc */
  override isStoredText(path: string): boolean {
    const folder = dirname(path)
    return this.files !== undefined && dirname(folder) === this.root
      && SESSION_DIR_RE.test(basename(folder)) && STORED_FILE.test(basename(path))
  }

  async saveText(input: SaveTextSpill): Promise<SpillRef> {
    await this.counted
    const saved = await saveTextFile({
      root: this.root,
      sessionId: input.owner.sessionId,
      suggestedName: input.suggestedName,
      content: input.content,
      refuseRootLink: this.refuseRootLink,
      files: this.files,
    })
    return {
      locator: SpillLocator(saved.path),
      bytes: saved.bytes,
      retrievalHint: 'Use read with offset/limit, or grep this path to search within it.',
    }
  }
}

export default LocalSpillStore
