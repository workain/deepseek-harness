/**
 * The file that carries last-seen times over a Host restart: `last-seen.json` beside the launch key file.
 *
 * It holds the organization id, the time the record was started, and one time per harness-control user id.
 * No name, no role and no message. Like the key file, it can be read and changed by any process running under
 * the Host's uid; it is no stronger than that.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/last-seen-file
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'

/** The file's name; it lives in the key file's directory, `DSH_HOME/.workain`. */
export const LAST_SEEN_FILE = 'last-seen.json'

/** A harness-control user id as a principal carries it. Nothing else becomes a key of the file. */
export const SUBJECT_ID = /^\d{1,16}$/

const time = z.number().int().nonnegative()
const fileSchema = z.object({
  v: z.literal(1),
  ws: z.string(),
  since: time,
  seen: z.record(z.string().regex(SUBJECT_ID), time),
}).strict()

/** The stored record; every time is Unix milliseconds on the Host clock. */
export interface LastSeenRecord {
  /** When the record was started. Someone without an entry counts as last seen then. */
  readonly since: number
  /** Last-seen time by user id. */
  readonly seen: ReadonlyMap<string, number>
}

/** Reads and replaces the record of one organization. */
export interface LastSeenFile {
  /**
   * @returns the stored record, or why there is none to use. The reason never quotes the file.
   */
  read(): LastSeenRecord | { readonly unusable: string }
  /**
   * Replace the record in one step, so a reader or a crash finds the old one or the new one.
   * @throws when the file system refuses.
   */
  write(record: LastSeenRecord): void
}

/**
 * @param path - absolute path of the file.
 * @param organizationId - the organization this Host serves; a record of any other is unusable.
 */
export function lastSeenFile(path: string, organizationId: string): LastSeenFile {
  return {
    read() {
      let text: string
      try {
        text = readFileSync(path, 'utf8')
      } catch (error) {
        return { unusable: codeOf(error) === 'ENOENT' ? 'missing' : `unreadable (${codeOf(error)})` }
      }
      let json: unknown
      try {
        json = JSON.parse(text)
      } catch {
        return { unusable: 'not JSON' }
      }
      const parsed = fileSchema.safeParse(json)
      if (!parsed.success) return { unusable: 'not a last-seen record' }
      if (parsed.data.ws !== organizationId) return { unusable: 'of another organization' }
      return { since: parsed.data.since, seen: new Map(Object.entries(parsed.data.seen)) }
    },
    write(record) {
      const text = JSON.stringify({ v: 1, ws: organizationId, since: record.since, seen: Object.fromEntries(record.seen) })
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const temporary = `${path}.tmp`
      try {
        // One fixed name, so an interrupted write leaves at most one file behind and the next one replaces it.
        // `wx` never follows a link someone left there.
        rmSync(temporary, { force: true })
        writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' })
        renameSync(temporary, path)
      } catch (error) {
        try {
          rmSync(temporary, { force: true })
        } catch {
          // The write's own failure is the one to report.
        }
        throw error
      }
    },
  }
}

/** The error's system code; its message could carry more than belongs in a log. */
export function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : 'unknown error'
}
