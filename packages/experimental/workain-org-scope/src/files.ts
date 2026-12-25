/**
 * Workspace-root containment for the file-reading actions and the file route a tenant may call
 * (harness-control#2270, #2905).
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
 * ## The rule: decide on exactly the path the Host opens
 *
 * The first version normalized paths lexically and was bypassed three ways (ROAST R1 on #52): a leading
 * `~` (the Host expands it, the check took it as relative), `link/../x` (the Host resolves `..`
 * physically through the symlink, the check collapsed it lexically), and readBytes' `path` joined onto
 * a `baseFile` reached through an in-root symlink (the Host joins onto the REAL base, the check joined
 * onto the lexical one). So this module:
 *
 * 1. refuses outright any path with a leading `~` or any `..` segment, in `path`, `options.baseFile`
 *    and `request.excludedPaths` -- with ONE exception, readBytes' `path` when a `baseFile` is given,
 *    which the Host itself joins lexically onto the realpath'd base (`workspace-files` `relativePath`):
 *    previews resolve relative assets (`../img.png`) that way, and the check computes the same join;
 * 2. resolves each remaining path the way `fs-local` does (`expandHomePrefix`, then `localDisplayPath`,
 *    then a physical `realpath` of the spelling, else of the nearest existing ancestor with the missing
 *    suffix re-appended: `resolveLocalTarget`), using the NATIVE realpath, which resolves `..`
 *    physically as the kernel does (Node's JS `realpathSync` collapses it lexically first);
 * 3. requires the result to be the realpath of the session's workspace root or below it.
 *
 * `tests/files.spec.ts` compares this resolution with `fs-local`'s own `resolveLocalTarget` over a
 * corpus of spellings, so a future divergence between the two fails a test, not a review.
 *
 * ## Stated limits
 *
 * - The check runs when the call is decided. A symlink created or swapped AFTER that, before the
 *   Host opens the file, is not seen (time-of-check to time-of-use). Only the agent, running as the
 *   Host user, can create such a link in the workspace; it can already read those files itself.
 * - A session that belongs to no workspace has no root here and gets no file access.
 * - POSIX only, as the Hosts are: a backslash, NUL or URL-like scheme is refused rather than
 *   interpreted.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/files
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix } from 'node:path'

/** Resolves a path through symlinks PHYSICALLY (as the kernel does), throwing when it does not exist. */
export type Realpath = (path: string) => string

/** The default: the native realpath, which does not collapse `..` before following symlinks. */
const nativeRealpath: Realpath = path => realpathSync.native(path)

/** A path that names a URL-like scheme (`file:`, `C:`) rather than a POSIX path. */
const SCHEME = /^[a-z][a-z\d+.-]*:/iu
/** A `..` segment anywhere in a POSIX spelling. */
const PARENT_SEGMENT = /(?:^|\/)\.\.(?:\/|$)/u

/** Whether a requested spelling is acceptable at all: a POSIX string with no `~` prefix and no `..`. */
function plainSpelling(path: unknown, allowParent = false): path is string {
  if (typeof path !== 'string' || path.trim().length === 0) return false
  if (path.includes('\0') || path.includes('\\') || SCHEME.test(path)) return false
  if (path.startsWith('~')) return false
  return allowParent || !PARENT_SEGMENT.test(path)
}

/** `fs-local`'s `expandHomePrefix` on POSIX. */
function expandHomePrefix(path: string): string {
  return path === '~' || path.startsWith('~/') ? `${homedir()}${path.slice(1)}` : path
}

/** `fs-local`'s `localDisplayPath` on POSIX: keep a raw spelling with `..` for physical traversal. */
function localDisplayPath(cwd: string, path: string): string {
  const raw = posix.isAbsolute(path) ? path : `${cwd}/${path}`
  return PARENT_SEGMENT.test(raw) ? raw : posix.resolve(cwd, path)
}

/**
 * The target `fs-local`'s `resolveLocalTarget(cwd, expandHomePrefix(path))` resolves to: the
 * physical realpath of the spelling, else of its nearest existing ancestor with the missing suffix.
 * @param cwd - the base a relative path resolves against (the session's workspace root).
 * @param path - the requested spelling.
 * @param realpath - physical symlink resolution.
 * @returns the target key, or `undefined` where fs-local refuses (a missing directory crossed by `..`).
 */
export function hostTarget(cwd: string, path: string, realpath: Realpath = nativeRealpath): string | undefined {
  const display = localDisplayPath(cwd, expandHomePrefix(path))
  try {
    return realpath(display)
  } catch {
    // Missing: walk to the nearest existing ancestor below.
  }
  const missing = [posix.basename(display)]
  let ancestor = posix.dirname(display)
  for (;;) {
    try {
      const real = realpath(ancestor)
      if (missing.includes('..')) return undefined
      return posix.join(real, ...missing.toReversed())
    } catch {
      if (ancestor === '/' || ancestor === '.') return undefined
      missing.push(posix.basename(ancestor))
      ancestor = posix.dirname(ancestor)
    }
  }
}

/** Whether a resolved target is the real root or below it. */
function within(realRoot: string, target: string | undefined): target is string {
  return target !== undefined && (target === realRoot || target.startsWith(realRoot === '/' ? '/' : `${realRoot}/`))
}

/** The realpath of an existing absolute root; `undefined` refuses (never widened to an ancestor). */
function realRootOf(root: string, realpath: Realpath): string | undefined {
  if (!posix.isAbsolute(root)) return undefined
  try {
    return realpath(root)
  } catch {
    return undefined
  }
}

/**
 * Whether `path`, as the Host would resolve it against `root`, lands inside `root`.
 * @param root - the session's workspace root.
 * @param path - the requested path: absolute, or relative to the root.
 * @param realpath - physical symlink resolution; the native realpath on the Host.
 * @returns true only for an acceptable spelling whose real target is the real root or below it.
 */
export function containedIn(root: string, path: unknown, realpath: Realpath = nativeRealpath): boolean {
  const realRoot = realRootOf(root, realpath)
  if (realRoot === undefined || !plainSpelling(path)) return false
  return within(realRoot, hostTarget(root, path, realpath))
}

/**
 * Whether an absolute Host path may be used to browse, create a folder or register a workspace
 * (harness-control#2270), or be read through `/api/file` (harness-control#2905). It must resolve
 * inside one of `roots`, and:
 * - be neither inside nor above any of `forbidden` (this Host's `DSH_HOME`: a workspace there, or
 *   around it, would expose its key file to the organization's file reads);
 * - not be inside ANY Host's home, recognised by its `.workain/identity.key` (`isHostHome`). On a
 *   harness-control box every organization's `DSH_HOME` sits next to this one
 *   (`.../dsh-homes/workspace-<id>`); a directory beside them that is not a home (a Host's
 *   `workspace-<id>-project` cwd, or a smoke's scratch workspace) stays usable. A parent of the
 *   homes is refused because it is above this Host's own `DSH_HOME`.
 * @param path - the requested path; only an absolute plain spelling is accepted.
 * @param roots - the organization's workspace roots.
 * @param forbidden - directories no such path may contain or be contained in.
 * @param realpath - physical symlink resolution.
 * @param isHostHome - whether a real directory is a Host's home.
 * @returns true to allow.
 */
export function pathAdmitted(
  path: unknown,
  roots: readonly string[],
  forbidden: readonly string[],
  realpath: Realpath = nativeRealpath,
  isHostHome: (directory: string) => boolean = hostHomeMarker,
): boolean {
  if (!plainSpelling(path) || !posix.isAbsolute(path)) return false
  if (!roots.some(root => containedIn(root, path, realpath))) return false
  const target = hostTarget('/', path, realpath)
  return target !== undefined && outsideHostHomes(target, forbidden, realpath, isHostHome)
}

/** Whether a resolved path is in no Host's home, and neither in nor around any of `forbidden`. */
function outsideHostHomes(
  target: string, forbidden: readonly string[], realpath: Realpath, isHostHome: (directory: string) => boolean,
): boolean {
  for (let directory = target; ; directory = posix.dirname(directory)) {
    if (isHostHome(directory)) return false
    if (directory === '/') break
  }
  return forbidden.every((directory) => {
    const real = realRootOf(directory, realpath) ?? (posix.isAbsolute(directory) ? posix.resolve(directory) : undefined)
    return real !== undefined && !within(real, target) && !within(target, real)
  })
}

/** Whether something exists at a path, a dangling link included. An unreadable path counts as existing. */
function entryExists(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined
  } catch {
    return true
  }
}

/**
 * Whether a path leads through no link: it is its own real path or, where it does not exist, so is its nearest
 * existing ancestor.
 * @param path - absolute path.
 * @param realpath - physical symlink resolution.
 * @returns false for any other spelling of a directory, and for a dangling link on the way.
 */
export function isRealSpelling(path: string, realpath: Realpath = nativeRealpath): boolean {
  if (!plainSpelling(path) || !posix.isAbsolute(path) || posix.resolve(path) !== path) return false
  for (let current = path; ; current = posix.dirname(current)) {
    try {
      return realpath(current) === current
    } catch {
      if (current === '/' || entryExists(current)) return false
    }
  }
}

/**
 * Whether new sessions may use a folder (harness-control#2906): it is, as text, the folder of a workspace of the
 * organization, and that text is its own real path. A link to a workspace is refused, because the link would be stored
 * as the session's folder and resolved again for every later action. A folder below a workspace is refused too. A
 * workspace whose folder was deleted passes, because creating a session there makes it again.
 * @param path - the requested folder.
 * @param workspaces - folders of the organization's workspaces, as registered.
 * @param forbidden - directories no such folder may contain or be contained in.
 * @param realpath - physical symlink resolution.
 * @param isHostHome - whether a real directory is a Host's home.
 * @returns true to allow.
 */
export function workspaceFolder(
  path: unknown,
  workspaces: readonly string[],
  forbidden: readonly string[],
  realpath: Realpath = nativeRealpath,
  isHostHome: (directory: string) => boolean = hostHomeMarker,
): path is string {
  return typeof path === 'string' && workspaces.includes(path) && isRealSpelling(path, realpath)
    && outsideHostHomes(path, forbidden, realpath, isHostHome)
}

/** The default `isHostHome`: the directory holds a Host identity key (`<DSH_HOME>/.workain/identity.key`). */
function hostHomeMarker(directory: string): boolean {
  return existsSync(posix.join(directory, '.workain', 'identity.key'))
}

/** Read one own property of an object argument, `undefined` for anything else. */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Reflect.get(value, key) : undefined
}

/**
 * readBytes with a `baseFile`: the Host locates the base (a realpath), then joins `path` LEXICALLY
 * onto that real base's directory (`posix.resolve`), then locates the result. Compute the same thing.
 * @returns the joined path, or `undefined` when the base or the result is outside the root.
 */
function baseRelative(root: string, baseFile: unknown, path: unknown, realpath: Realpath): string | undefined {
  const realRoot = realRootOf(root, realpath)
  if (realRoot === undefined || !plainSpelling(baseFile)) return undefined
  // The Host refuses an absolute, empty or scheme-like `path` here; `..` is how relative assets climb.
  if (!plainSpelling(path, true) || posix.isAbsolute(path)) return undefined
  const realBase = hostTarget(root, baseFile, realpath)
  if (!within(realRoot, realBase)) return undefined
  const joined = posix.resolve(posix.dirname(realBase), path)
  return within(realRoot, hostTarget(root, joined, realpath)) ? joined : undefined
}

/**
 * The file a call that {@link fileCallContained} allows will open.
 * @param args - wire arguments with a `path`, and for readBytes maybe an `options.baseFile`.
 * @param root - the session's workspace root.
 * @param realpath - physical symlink resolution.
 * @returns the path as asked for and the real one, or `undefined` when there is no such file in the root.
 */
export function fileCallTarget(
  args: Readonly<Record<string, unknown>> | undefined, root: string, realpath: Realpath = nativeRealpath,
): { readonly spelled: string; readonly real: string } | undefined {
  const baseFile = field(args?.options, 'baseFile')
  const spelled = baseFile === undefined ? args?.path : baseRelative(root, baseFile, args?.path, realpath)
  if (typeof spelled !== 'string') return undefined
  const real = hostTarget(root, spelled, realpath)
  return real === undefined ? undefined : { spelled, real }
}

/**
 * Decide one file-reading call: every path it names, resolved as the Host resolves it, must be
 * contained in the session's root. Keyed by action, with the call's wire arguments (`path`,
 * `options.baseFile`, `request.excludedPaths`) exactly as the gateway passes them.
 * @param action - the Remote action.
 * @param args - wire arguments; absent for snapshots and list filtering, which are refused.
 * @param root - the session's workspace root, or `undefined` when the session has none.
 * @param realpath - physical symlink resolution.
 * @returns true to allow.
 */
export function fileCallContained(
  action: string,
  args: Readonly<Record<string, unknown>> | undefined,
  root: string | undefined,
  realpath: Realpath = nativeRealpath,
): boolean {
  if (root === undefined || args === undefined) return false
  switch (action) {
    case 'workspaceFiles/changes':
    case 'workspaceFiles/list':
    case 'workspaceFiles/read':
    case 'workspaceFiles/stat':
    case 'officeKit/render':
      return containedIn(root, args.path, realpath)
    case 'workspaceFiles/readBytes': {
      const baseFile = field(args.options, 'baseFile')
      return baseFile === undefined
        ? containedIn(root, args.path, realpath)
        : baseRelative(root, baseFile, args.path, realpath) !== undefined
    }
    case 'workspaceFiles/search': {
      const excluded = field(args.request, 'excludedPaths')
      if (excluded === undefined) return realRootOf(root, realpath) !== undefined
      return Array.isArray(excluded) && excluded.every(path => containedIn(root, path, realpath))
    }
    default:
      return false
  }
}
