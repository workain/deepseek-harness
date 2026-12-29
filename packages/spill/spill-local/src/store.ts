/**
 * Cordis-free storage mechanics for the local spill backend: private
 * session-scoped directory selection, safe-name derivation, path-traversal
 * protection, and the exclusive owner-only write.
 *
 * @module @deepseek-ai/dsh-spill-local/store
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { lstat, mkdir, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SpillRefusedError } from '@deepseek-ai/dsh-spill'
import type { StoredFiles } from '@deepseek-ai/dsh-stored-files'

/** Prefix shared by default-root creation and startup discovery. */
export const DEFAULT_ROOT_PREFIX = 'dsh-spill-'

/**
 * Test a caught value for a Node system error code.
 *
 * @param error The caught value.
 * @param code The expected system error code.
 * @returns Whether the code matches.
 */
export function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code
}

let defaultRoot: string | undefined

/**
 * Return the lazily-created private per-process spill root.
 *
 * @returns The private root path.
 */
export function privateRoot(): string {
  defaultRoot ??= mkdtempSync(join(tmpdir(), DEFAULT_ROOT_PREFIX))
  return defaultRoot
}

// Spill keeps its empty-name policy local so storage backends stay decoupled.
/* jscpd:ignore-start */
/**
 * Encode an arbitrary string as one safe path segment, injectively over ALL JS
 * (UTF-16) strings. A session id / suggested name is untrusted input, so this
 * neutralizes `../`, absolute paths, NUL, and separators before any filesystem
 * use. Each code unit is kept literal (`[A-Za-z0-9._-]`, minus `~`) or escaped
 * as `~XXXX`; `~` is itself escaped, so the mapping is reversible and distinct
 * inputs never collide. The whole-segment tokens `.`/`..` are escaped so they
 * can never traverse. An empty string encodes to `~` (never an empty segment).
 *
 * @param raw Untrusted text.
 * @returns One injective filesystem-safe path segment.
 */
export function encodeSegment(raw: string): string {
  if (raw.length === 0) return '~'
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    out += ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)
      ? ch
      : '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}
/* jscpd:ignore-end */

/**
 * Derive the stable session-scoped directory under a spill root.
 *
 * @param root The spill root.
 * @param sessionId The owning session id.
 * @returns The stable session-scoped directory.
 */
export function sessionDir(root: string, sessionId: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
  return join(root, `session-${hash}`)
}

/** Inputs needed to save a local spill file. */
export interface SaveTextOptions {
  /** Spill root. */
  root: string
  /** Owning session id. */
  sessionId: string
  /** Caller-suggested filename. */
  suggestedName: string
  /** Full text to persist. */
  content: string
  /** Refuse a symbolic link in place of the root itself. A link in place of the session directory is always refused. */
  refuseRootLink?: boolean
  /** The size limit of the root; omitted means none. */
  files?: StoredFiles | undefined
}

/** A written spill file. */
export interface SavedText {
  /** Absolute saved path. */
  path: string
  /** UTF-8 content length. */
  bytes: number
}

/** Refuse a symbolic link at `path`; a missing entry is left to the following step. */
async function refuseLink(path: string): Promise<void> {
  let stats
  try {
    stats = await lstat(path)
  } catch (error: unknown) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return
    /* v8 ignore next -- other lstat failures depend on the host's permissions. */
    throw error
  }
  if (stats.isSymbolicLink()) throw new SpillRefusedError(`spill-local: ${path} is a symbolic link; nothing was written there`)
}

/** Refuse a session directory that another OS user owns or can change. */
async function refuseShared(path: string): Promise<void> {
  /* v8 ignore next -- POSIX ownership and mode bits have no Windows equivalent. */
  if (process.platform === 'win32' || process.geteuid === undefined) return
  const stats = await lstat(path)
  if (stats.uid !== process.geteuid() || (stats.mode & 0o022) !== 0) {
    throw new SpillRefusedError(`spill-local: ${path} is not private to the current user; nothing was written there`)
  }
}

/**
 * Write text to a fresh 0600 file below its private session directory.
 * The directories are checked right before the write; only a root that other
 * programs cannot change rules out a replacement between the check and the write.
 * @param options The save request.
 * @returns The saved path and UTF-8 byte length.
 * @throws SpillRefusedError when a directory on the way was replaced by a link or is not private, or the store is full.
 */
export async function saveTextFile(options: SaveTextOptions): Promise<SavedText> {
  const dir = sessionDir(options.root, options.sessionId)
  const path = join(dir, `${randomBytes(6).toString('hex')}-${encodeSegment(options.suggestedName)}`)
  const bytes = Buffer.byteLength(options.content, 'utf8')
  if (options.files?.reserve(path, bytes) === false) {
    throw new SpillRefusedError(`spill-local: ${options.root} is full; nothing was written there`)
  }
  try {
    await writeNew(options, dir, path)
  } catch (error: unknown) {
    options.files?.drop(path)
    throw error
  }
  options.files?.finish(path)
  return { path, bytes }
}

/** Create the file and write the whole text; an incomplete file is removed again. */
async function writeNew(options: SaveTextOptions, dir: string, path: string): Promise<void> {
  let handle
  for (;;) {
    if (options.refuseRootLink === true) await refuseLink(options.root)
    await refuseLink(dir)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      await refuseLink(dir)
      await refuseShared(dir)
      handle = await open(path, 'wx', 0o600)
      break
    } catch (error: unknown) {
      /* v8 ignore start -- requires another process to remove the directory
         between mkdir and open, or an external permission/IO race. */
      if (isErrno(error, 'ENOENT')) continue
      throw error
      /* v8 ignore stop */
    }
  }
  try {
    await handle.writeFile(options.content)
  } catch (error: unknown) {
    /* v8 ignore next 2 -- requires a write that fails after the open, for example on a full disk. */
    await unlink(path).catch(() => {})
    throw error
  } finally {
    await handle.close()
  }
}
