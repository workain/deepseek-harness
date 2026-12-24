/**
 * The agent policy file `agent-policy.json`, which harness-control writes beside the launch key file and replaces
 * in one step. `person-since.ts` and `members.ts` each read one field of it; the rest belongs to other plugins.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/policy-file
 */

import { readFileSync, statSync } from 'node:fs'
import { codeOf } from './last-seen-file.ts'

/** The file's name; it lives in the key file's directory, `DSH_HOME/.workain`. */
export const POLICY_FILE = 'agent-policy.json'

/** Largest policy file read, in bytes. */
export const MAX_POLICY_BYTES = 4 * 1024 * 1024

/** What one look at the file found. */
export type PolicyRead =
  /** The same file, or the same failure, as at the previous look. */
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'absent' }
  /** `file` identifies the file that cannot be used; `cause` never quotes it. */
  | { readonly kind: 'unusable'; readonly file: string; readonly cause: string }
  /** Parsed JSON that is not validated yet, and when the file was written, in Unix milliseconds. */
  | { readonly kind: 'read'; readonly file: string; readonly json: unknown; readonly writtenAtMs: number }

/**
 * Look at the file, re-reading it only when its identity changes.
 * @param path - absolute path of the policy file.
 * @returns a look that reports what changed since the previous one. It never throws.
 */
export function policyFile(path: string): () => PolicyRead {
  let identity: string | undefined
  return () => {
    let file: string
    let size: number
    let writtenAtMs: number
    try {
      const stat = statSync(path)
      file = `${stat.ino}:${stat.size}:${stat.mtimeMs}`
      size = stat.size
      writtenAtMs = stat.mtimeMs
    } catch (error) {
      const code = codeOf(error)
      file = code === 'ENOENT' ? 'absent' : `error:${code}`
      if (file === identity) return { kind: 'unchanged' }
      identity = file
      return code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unusable', file, cause: `unreadable (${code})` }
    }
    if (file === identity) return { kind: 'unchanged' }
    identity = file
    if (size > MAX_POLICY_BYTES) return { kind: 'unusable', file, cause: `over ${MAX_POLICY_BYTES} bytes` }
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      // It may have been replaced between the two calls: read again at the next look.
      identity = `error:${codeOf(error)}`
      return { kind: 'unusable', file, cause: `unreadable (${codeOf(error)})` }
    }
    try {
      return { kind: 'read', file, json: JSON.parse(text), writtenAtMs }
    } catch {
      // The parser's message quotes the text.
      return { kind: 'unusable', file, cause: 'not JSON' }
    }
  }
}

/**
 * Report each unusable file once for each cause, however often it is looked at.
 * @param onBroken - told the cause.
 * @returns `broken` to call for an unusable file, and `usable` to call once the file is absent or good again.
 */
export function brokenOnce(onBroken: (cause: string) => void): { broken(file: string, cause: string): void; usable(): void } {
  let reported: string | undefined
  return {
    broken(file, cause) {
      const report = `${file} ${cause}`
      if (report !== reported) onBroken(cause)
      reported = report
    },
    usable() { reported = undefined },
  }
}
