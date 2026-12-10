/**
 * Workspace-root containment for the file-reading actions a tenant may call (harness-control#2270).
 *
 * ## Why this exists
 *
 * `workspaceFiles` resolves only a SESSION resource, and by design it accepts absolute paths ("files
 * outside it are allowed", `api/workspace-files/src/index.ts`). The Host runs as one OS user, so a bare
 * grant would let any organization member read every file that user can read, including
 * `DSH_HOME/.workain/identity.key` (the key that signs every X-Workain-Assertion, so a member could
 * mint itself an admin) and `DSH_HOME/.credentials.yaml`. The grant is therefore conditional on every
 * path the call names resolving INSIDE the session's workspace root.
 *
 * ## What "inside" means
 *
 * The root is the path of the workspace holding the session (`workspaceRegistry`), resolved with
 * `realpath`. A candidate is resolved against that root (absolute paths are taken as they are, which
 * is how the Files panel sends the session's own cwd), normalized, and then resolved with `realpath`
 * through its deepest existing ancestor. A `..` segment or a symlink inside the workspace that points
 * out of it therefore lands outside the real root and is refused. Anything that cannot be resolved
 * (no workspace, an unreadable root, NUL, a backslash, a URL-like scheme) is refused: fail closed.
 *
 * ## Stated limits
 *
 * - The check runs when the call is decided. A symlink created or swapped AFTER that, before the
 *   Host opens the file, is not seen (time-of-check to time-of-use). Only the agent, running as the
 *   Host user, can create such a link in the workspace; it can already read those files itself.
 * - A session that belongs to no workspace has no root here and gets no file access.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/files
 */
import { realpathSync } from 'node:fs'
import { posix } from 'node:path'

/** Resolves a path through symlinks, throwing when it does not exist. */
export type Realpath = (path: string) => string

/** A path that names a URL-like scheme (`file:`, `C:`) rather than a POSIX path. */
const SCHEME = /^[a-z][a-z\d+.-]*:/iu

/** Real path of `absolute`: the realpath of its deepest existing ancestor, with the rest appended. */
function realOf(absolute: string, realpath: Realpath): string | undefined {
  let existing = absolute
  const rest: string[] = []
  for (;;) {
    try {
      const real = realpath(existing)
      return rest.length === 0 ? real : posix.join(real, ...rest.reverse())
    } catch {
      if (existing === '/') return undefined
      rest.push(posix.basename(existing))
      existing = posix.dirname(existing)
    }
  }
}

/**
 * The absolute, normalized form of one requested path against a root, or `undefined` when the
 * string is not an acceptable POSIX path at all.
 */
function absoluteOf(root: string, path: unknown): string | undefined {
  if (typeof path !== 'string' || path.includes('\0') || path.includes('\\') || SCHEME.test(path)) return undefined
  return posix.isAbsolute(path) ? posix.normalize(path) : posix.resolve(root, path)
}

/**
 * Whether `path` resolves inside `root` once both are resolved through symlinks.
 * @param root - the session's workspace root.
 * @param path - the requested path: absolute, or relative to the root.
 * @param realpath - symlink resolution; `fs.realpathSync` on the Host.
 * @returns true only when the real path is the real root or below it.
 */
export function containedIn(root: string, path: unknown, realpath: Realpath = realpathSync): boolean {
  if (!posix.isAbsolute(root)) return false
  // The root itself must exist: walking up from a missing root would widen it to an ancestor.
  let realRoot: string
  try {
    realRoot = realpath(posix.normalize(root))
  } catch {
    return false
  }
  const absolute = absoluteOf(root, path)
  if (absolute === undefined) return false
  const real = realOf(absolute, realpath)
  if (real === undefined) return false
  return real === realRoot || real.startsWith(realRoot === '/' ? '/' : `${realRoot}/`)
}

/** Read one own property of an object argument, `undefined` for anything else. */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Reflect.get(value, key) : undefined
}

/**
 * Every path one file-reading call names, as the Host will resolve it, or `undefined` when the call
 * names a path this check cannot account for. Keyed by action, with the call's wire arguments
 * (`path`, `options.baseFile`, `request.excludedPaths`) exactly as the gateway passes them.
 * @param action - the Remote action being decided.
 * @param args - the call's validated wire arguments.
 * @param root - the session's workspace root, for resolving relative paths.
 * @returns the absolute paths to check; `undefined` refuses.
 */
export function requestedPaths(
  action: string,
  args: Readonly<Record<string, unknown>> | undefined,
  root: string,
): readonly unknown[] | undefined {
  if (args === undefined) return undefined
  switch (action) {
    case 'workspaceFiles/changes':
    case 'workspaceFiles/list':
    case 'workspaceFiles/read':
    case 'workspaceFiles/stat':
    case 'officeKit/render':
      return [args.path]
    case 'workspaceFiles/readBytes': {
      const baseFile = field(args.options, 'baseFile')
      if (baseFile === undefined) return [args.path]
      // The Host resolves `path` against the base file's directory (`relativePath`), and refuses an
      // absolute one there; checking the joined form covers a `../` that climbs out of the base.
      const base = absoluteOf(root, baseFile)
      if (base === undefined || typeof args.path !== 'string' || posix.isAbsolute(args.path)) return undefined
      return [baseFile, posix.resolve(posix.dirname(base), args.path)]
    }
    case 'workspaceFiles/search': {
      const excluded = field(args.request, 'excludedPaths')
      if (excluded === undefined) return []
      return Array.isArray(excluded) ? excluded : undefined
    }
    default:
      return undefined
  }
}

/**
 * Decide one file-reading call: every path it names must be contained in the session's root.
 * @param action - the Remote action.
 * @param args - wire arguments; absent for snapshots and list filtering, which are refused.
 * @param root - the session's workspace root, or `undefined` when the session has none.
 * @param realpath - symlink resolution.
 * @returns true to allow.
 */
export function fileCallContained(
  action: string,
  args: Readonly<Record<string, unknown>> | undefined,
  root: string | undefined,
  realpath: Realpath = realpathSync,
): boolean {
  if (root === undefined) return false
  const paths = requestedPaths(action, args, root)
  return paths !== undefined && paths.every(path => containedIn(root, path, realpath))
}
