/**
 * The packages mounted on this Host, read from the Loader, and the route grants they declare
 * (harness-control#2443 S7).
 *
 * "Mounted" is what `plugin-package-inventory-deepseek` already uses: a Loader entry that is not a
 * group, not disabled and whose fiber is active. A disabled or failed plugin registers no route, so it
 * grants none either; when it comes up, the next request sees its grants. Manifests come from the boot
 * `pluginPackages` service, the same `package.json` the Loader resolved the package from.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/mounted
 */

import { collectRouteGrants, type CollectedRouteGrants, type MountedPackage, type OverlayEntry, type RouteGrantMap } from './route-grants.ts'

/** The part of a Loader entry this reads. */
export interface LoaderEntryLike {
  readonly options: { readonly name: string; readonly group?: unknown }
  /** May throw when its expression fails; such an entry counts as not mounted. */
  readonly disabled: unknown
  readonly fiber?: { readonly state: number } | undefined
  readonly parent: { readonly tree: { readonly ctx: { readonly baseUrl?: string | undefined } } }
}

/** The part of the boot `pluginPackages` service this reads. */
export interface PluginPackagesLike {
  packageOf(specifier: string, parentURL: string): { readonly name: string; readonly manifest: Record<string, unknown> } | undefined
}

/** `FiberState.ACTIVE` in `@deepseek-ai/cordis`. */
const FIBER_ACTIVE = 2

/**
 * The package a Loader module name belongs to, as `app-boot`'s `barePackageName` reads it.
 * @param request - a Loader entry's module name.
 * @returns the bare package name, or `undefined` for builtins (`cordis:...`), paths and URLs.
 */
export function packageNameOf(request: string): string | undefined {
  if (request === '' || /^[./\\#]/u.test(request) || request.includes(':')) return undefined
  const first = request.indexOf('/')
  if (!request.startsWith('@')) return first < 0 ? request : request.slice(0, first)
  if (first < 0) return undefined
  const second = request.indexOf('/', first + 1)
  return second < 0 ? request : request.slice(0, second)
}

function mounted(entry: LoaderEntryLike): boolean {
  try {
    return !entry.options.group && entry.disabled !== true && entry.fiber?.state === FIBER_ACTIVE
  } catch (_error) {
    return false
  }
}

/**
 * The mounted packages with their manifests.
 * @param entries - the Loader's entries.
 * @param packages - the boot `pluginPackages` service; without it no manifest is read.
 * @param hostBaseUrl - fallback resolution base for an entry whose tree carries none.
 * @returns one row per mounted entry that names a package; `manifest` is `undefined` when unreadable.
 */
export function mountedPackages(
  entries: Iterable<LoaderEntryLike>, packages: PluginPackagesLike | undefined, hostBaseUrl: string | undefined,
): MountedPackage[] {
  const rows: MountedPackage[] = []
  for (const entry of entries) {
    if (!mounted(entry)) continue
    const name = packageNameOf(entry.options.name)
    if (name === undefined) continue
    const base = entry.parent.tree.ctx.baseUrl ?? hostBaseUrl
    let manifest: Record<string, unknown> | undefined
    try {
      const pkg = base === undefined ? undefined : packages?.packageOf(name, base)
      // The manifest must be the package's own: `packageOf` falls back to the specifier as the name.
      manifest = pkg !== undefined && pkg.manifest.name === name ? pkg.manifest : undefined
    } catch (_error) {
      manifest = undefined
    }
    rows.push({ name, manifest })
  }
  return rows
}

/** Reports what the collection refused or granted, once per change. */
export interface GrantReporter {
  refused(packageName: string, reason: string): void
  granted(summary: Readonly<Record<string, 'manifest' | 'overlay'>>): void
}

/**
 * A cached source of plugin grants: recollected when the mounted set or a manifest changes.
 *
 * Manifests compare by identity. The boot `pluginPackages` service caches each parsed manifest per
 * package directory and drops the cache only when the runtime resolution is replaced, so a steady Host
 * recollects only when its mounted set changes (ROAST R1 N6); a fresh object per read would cost a
 * recollection per request, never a wrong grant.
 * @param read - the current mounted packages.
 * @param overlay - the vetted overlay.
 * @param report - where refusals and the granted sources go; each distinct refusal is reported once.
 * @returns a function giving the current grants.
 */
export function pluginGrantSource(
  read: () => readonly MountedPackage[],
  overlay: Readonly<Record<string, OverlayEntry>>,
  report: GrantReporter,
): () => RouteGrantMap {
  let last: readonly MountedPackage[] | undefined
  let current: CollectedRouteGrants | undefined
  const reported = new Set<string>()
  let summary = ''
  return () => {
    const now = read()
    const previous = last
    if (current !== undefined && previous !== undefined && now.length === previous.length
      && now.every((row, index) => row.name === previous[index]?.name && row.manifest === previous[index]?.manifest)) {
      return current.grants
    }
    last = now
    current = collectRouteGrants(now, overlay)
    for (const refusal of current.refusals) {
      const key = `${refusal.package}\u0000${refusal.reason}`
      if (reported.has(key)) continue
      reported.add(key)
      report.refused(refusal.package, refusal.reason)
    }
    const next = JSON.stringify(current.sources)
    if (next !== summary) {
      summary = next
      report.granted(current.sources)
    }
    return current.grants
  }
}
