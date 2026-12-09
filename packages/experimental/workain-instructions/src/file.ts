/**
 * The instruction-layer file harness-control writes for an organization Host.
 *
 * `DSH_HOME/.workain/instructions.json`, written atomically (temporary file, fsync, rename, mode
 * 0600) by harness-control's sync, also while the Host is running (harness-control#2270 M4):
 *
 * ```json
 * { "version": 1, "instance": "…", "organization": "…", "workspaces": { "<dsh workspace id>": "…" } }
 * ```
 *
 * Every layer is optional; a missing or empty one contributes nothing. A workspace whose
 * harness-control project has no layer is absent from `workspaces`.
 *
 * @module @deepseek-ai/dsh-workain-instructions/src/file
 */

import { readFileSync, statSync } from 'node:fs'

/** The only file format version this reader accepts. */
export const INSTRUCTIONS_FILE_VERSION = 1

/**
 * Upper bound on the file size: 256 KiB, about 64k tokens at dsh's chars/4 estimate. Every layer is
 * sent with every request, so a file near this size already crowds most model windows; a larger
 * one is refused (no layers) rather than making every request on the Host overflow.
 */
export const MAX_FILE_BYTES = 256 * 1024

/** The three layers, as harness-control wrote them. */
export interface InstructionLayers {
  readonly instance: string
  readonly organization: string
  /** Workspace layer text by dsh workspace id. */
  readonly workspaces: Readonly<Record<string, string>>
}

/** No layers: the state of a Host harness-control never wrote a file for. */
export const NO_LAYERS: InstructionLayers = Object.freeze({ instance: '', organization: '', workspaces: Object.freeze({}) })

/**
 * The outcome of one read. `reason` names why the file is unusable and never quotes its contents,
 * because it reaches logs and the admin dry-run.
 */
export type LayersRead =
  | { readonly ok: true; readonly present: boolean; readonly layers: InstructionLayers }
  | { readonly ok: false; readonly reason: string }

/**
 * Validate the file's text.
 * @param text - the file's contents.
 * @returns the layers, or why they are unusable.
 */
export function parseInstructions(text: string): LayersRead {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'not valid JSON' }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, reason: 'not a JSON object' }
  const record = value as Record<string, unknown>
  if (record.version !== INSTRUCTIONS_FILE_VERSION) {
    return { ok: false, reason: `unsupported version ${JSON.stringify(record.version) ?? 'undefined'} (expected ${INSTRUCTIONS_FILE_VERSION})` }
  }
  const instance = record.instance ?? ''
  const organization = record.organization ?? ''
  if (typeof instance !== 'string') return { ok: false, reason: '"instance" is not a string' }
  if (typeof organization !== 'string') return { ok: false, reason: '"organization" is not a string' }
  const rawWorkspaces = record.workspaces ?? {}
  if (typeof rawWorkspaces !== 'object' || rawWorkspaces === null || Array.isArray(rawWorkspaces)) {
    return { ok: false, reason: '"workspaces" is not an object' }
  }
  const workspaces: Record<string, string> = Object.create(null) as Record<string, string>
  for (const [id, text] of Object.entries(rawWorkspaces)) {
    if (typeof text !== 'string') return { ok: false, reason: `"workspaces" entry ${JSON.stringify(id)} is not a string` }
    workspaces[id] = text
  }
  return { ok: true, present: true, layers: { instance, organization, workspaces } }
}

/** Filesystem access, replaceable in tests. */
export interface FileAccess {
  /** `undefined` when the file does not exist; throws on any other failure. */
  stat(path: string): { readonly mtimeMs: number; readonly size: number; readonly ino: number } | undefined
  read(path: string): string
}

const nodeFiles: FileAccess = {
  stat(path) {
    try {
      const { mtimeMs, size, ino } = statSync(path)
      return { mtimeMs, size, ino }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  },
  read: path => readFileSync(path, 'utf8'),
}

/**
 * The file, re-read only when its identity changes.
 *
 * Each prompt assembly asks for the layers, so the file is stat-ed per assembly and parsed again
 * only when its inode, size or modification time differs from the last read. harness-control
 * replaces the file by rename, which always gives a new inode, so an edit is seen on the next turn
 * without a restart.
 */
export class InstructionsFile {
  private cached: { readonly key: string; readonly result: LayersRead } | undefined

  /**
   * @param path - absolute path of the file.
   * @param onChange - observer of each newly read result, for logging.
   * @param files - filesystem access.
   */
  constructor(
    readonly path: string,
    private readonly onChange: (result: LayersRead) => void = () => {},
    private readonly files: FileAccess = nodeFiles,
  ) {}

  /** @returns the current layers, or why the file is unusable. Never throws. */
  read(): LayersRead {
    let key: string
    let stat: ReturnType<FileAccess['stat']>
    try {
      stat = this.files.stat(this.path)
      key = stat === undefined ? 'absent' : `${stat.ino}:${stat.size}:${stat.mtimeMs}`
    } catch (error) {
      return this.remember(`stat-error:${errorCode(error)}`, { ok: false, reason: `cannot stat the file (${errorCode(error)})` })
    }
    if (this.cached?.key === key) return this.cached.result
    if (stat === undefined) return this.remember(key, { ok: true, present: false, layers: NO_LAYERS })
    if (stat.size > MAX_FILE_BYTES) return this.remember(key, { ok: false, reason: `the file is ${stat.size} bytes, over the ${MAX_FILE_BYTES}-byte limit` })
    let text: string
    try {
      text = this.files.read(this.path)
    } catch (error) {
      // Not cached: a read that raced the rename is retried on the next assembly.
      const result: LayersRead = { ok: false, reason: `cannot read the file (${errorCode(error)})` }
      this.onChange(result)
      return result
    }
    return this.remember(key, parseInstructions(text))
  }

  private remember(key: string, result: LayersRead): LayersRead {
    this.cached = { key, result }
    this.onChange(result)
    return result
  }
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' ? code : 'error'
}
