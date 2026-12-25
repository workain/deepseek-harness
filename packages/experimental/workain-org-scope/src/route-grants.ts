/**
 * Exact-route grants declared by the plugin that owns the route (harness-control#2443 S7).
 *
 * A plugin declares the exact Fetch routes people may reach in its own `package.json`:
 *
 * ```json
 * "dsh": {
 *   "workainRoutes": {
 *     "version": 1,
 *     "namespace": "better-workspace",
 *     "routes": [{ "path": "/api/better-workspace/presets/list", "methods": ["POST"], "audience": "member" }]
 *   }
 * }
 * ```
 *
 * org-scope reads the declaration of every mounted package and validates it before it grants anything:
 *
 * - the namespace is one or more lowercase segments; a route is *under* it when its path is
 *   `/api/<namespace>`, or continues it with `/` or `.` (`/api/dsh-board.mutate` is under `dsh-board`);
 * - `"view": true` also opens a route to an admin who views a person's work (`views.ts`). It must be a read, so only
 *   `GET` and `HEAD` may carry it, and its answer must not name other people's sessions;
 * - every route is an exact path under the plugin's own namespace, with one or more of the methods an
 *   exact route can own (`GET`, `HEAD`, `POST`) and an audience of `member` or `admin`;
 * - no namespace may overlap a core namespace ({@link RESERVED_NAMESPACES}) or another mounted
 *   package's namespace; when two packages overlap, both are refused, since neither can be told apart
 *   as the owner;
 * - unknown fields, duplicate paths and anything else malformed refuse the WHOLE declaration.
 *
 * A refused declaration grants nothing and is reported; nothing is ever partially granted. A route no
 * declaration grants stays refused for everyone (default deny).
 *
 * Packages that cannot carry the field themselves (third-party packages we do not publish, and our own
 * plugins until their next release) are declared in org-scope's vetted overlay (`vetted-routes.ts`),
 * which goes through exactly the same validation.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/route-grants
 */

/** Who may reach a granted route. */
export type RouteAudience = 'member' | 'admin'

/** One granted route. */
export interface FetchRouteGrant {
  readonly methods: readonly string[]
  /** `member` admits members and admins; `admin` admits admins only. */
  readonly audience: RouteAudience
  /** Package or plugin that registers the route. */
  readonly owner: string
  /** Whether a view of a person's work may read it too; absent means no. */
  readonly view?: true
}

/** Granted exact routes, by path. */
export type RouteGrantMap = Readonly<Record<string, FetchRouteGrant>>

/** A validated declaration of one package. */
export interface RouteDeclaration {
  readonly namespace: string
  readonly routes: readonly {
    readonly path: string
    readonly methods: readonly string[]
    readonly audience: RouteAudience
    readonly view?: true
  }[]
}

/** One mounted package, as org-scope sees it. */
export interface MountedPackage {
  /** Bare package name. */
  readonly name: string
  /** Its parsed `package.json`; `undefined` when it could not be read. */
  readonly manifest: Readonly<Record<string, unknown>> | undefined
}

/** How a vetted overlay entry relates to the package's own declaration. */
export type OverlayMode =
  /** Third-party package: its own declaration, if any, is ignored; the overlay alone decides. */
  | 'authoritative'
  /** Our own package until its next release: used only when the mounted package declares nothing. */
  | 'interim'

/** One vetted overlay entry. */
export interface OverlayEntry {
  readonly mode: OverlayMode
  readonly why: string
  /** Same shape as `dsh.workainRoutes`; validated the same way. */
  readonly declaration: unknown
}

/** A declaration org-scope refused, and why. */
export interface RouteGrantRefusal {
  readonly package: string
  readonly reason: string
}

/** Result of collecting the grants of the mounted packages. */
export interface CollectedRouteGrants {
  readonly grants: RouteGrantMap
  readonly refusals: readonly RouteGrantRefusal[]
  /** Package name to the source its grants came from, for every package that granted something. */
  readonly sources: Readonly<Record<string, 'manifest' | 'overlay'>>
}

/** The `package.json` field a plugin declares its routes in. */
export const MANIFEST_FIELD = 'dsh.workainRoutes'

/** Methods an exact Fetch route can own (`ConnectionFetchMethod`). */
const METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'POST'])
const AUDIENCES: ReadonlySet<string> = new Set(['member', 'admin'])
const SEGMENT = '[a-z0-9]+(?:-[a-z0-9]+)*'
const NAMESPACE = new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`, 'u')
/** Path characters an exact route may use below its namespace; no `%`, `?`, `#`, `*`, `\\` or spaces. */
const PATH = /^\/api\/[A-Za-z0-9._/-]+$/u
const MAX_ROUTES = 256
const MAX_PATH = 256
/** Stands for a `dsh` field that is not an object; refused by {@link parseRouteDeclaration}. */
const MALFORMED_DSH: unique symbol = Symbol('malformed package.json dsh')

/**
 * Namespaces owned by the Host core: every exact route a core package registers is under one of them
 * (`tests/route-grants.spec.ts` scans the sources). No plugin declaration may overlap one; the core's own
 * grants are {@link CORE_ROUTE_GRANTS} in `routes.ts`, shipped with the build.
 */
export const RESERVED_NAMESPACES: readonly string[] = [
  'session',
  'file',
  'present',
  'changes',
  'plugin-manager',
  'plugin-market',
  'liveshare',
  'deepseek-chat-import',
  'experimental-inspector',
]

/**
 * Whether `path` is under `namespace`.
 * @param path - an `/api/...` path or a namespace prefixed with `/api/`.
 * @param namespace - the namespace.
 * @returns true when `path` is `/api/<namespace>` or continues it with `/` or `.`.
 */
export function underNamespace(path: string, namespace: string): boolean {
  const base = `/api/${namespace}`
  return path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}.`)
}

/**
 * Whether two namespaces claim a common path.
 * @param a - a namespace.
 * @param b - another namespace.
 * @returns true when either is under the other.
 */
export function namespacesOverlap(a: string, b: string): boolean {
  return underNamespace(`/api/${a}`, b) || underNamespace(`/api/${b}`, a)
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(value: Readonly<Record<string, unknown>>, allowed: readonly string[], where: string): void {
  const extra = Object.keys(value).filter(key => !allowed.includes(key))
  if (extra.length > 0) throw new Error(`${where}: unknown field ${JSON.stringify(extra[0])}`)
}

/**
 * Validate one declaration.
 * @param value - the `dsh.workainRoutes` value, or an overlay entry's `declaration`.
 * @returns the declaration.
 * @throws Error naming the first problem; the caller refuses the whole declaration.
 */
export function parseRouteDeclaration(value: unknown): RouteDeclaration {
  if (value === MALFORMED_DSH) throw new Error('package.json dsh must be an object')
  if (!isRecord(value)) throw new Error(`${MANIFEST_FIELD} must be an object`)
  onlyKeys(value, ['version', 'namespace', 'routes'], MANIFEST_FIELD)
  if (value.version !== 1) throw new Error(`${MANIFEST_FIELD}.version must be 1`)
  const namespace = value.namespace
  if (typeof namespace !== 'string' || !NAMESPACE.test(namespace)) {
    throw new Error(`${MANIFEST_FIELD}.namespace must be lowercase segments separated by "/", e.g. "my-plugin"`)
  }
  const reserved = RESERVED_NAMESPACES.find(core => namespacesOverlap(namespace, core))
  if (reserved !== undefined) throw new Error(`${MANIFEST_FIELD}.namespace "${namespace}" overlaps the core namespace "${reserved}"`)
  const routes = value.routes
  if (!Array.isArray(routes) || routes.length === 0) throw new Error(`${MANIFEST_FIELD}.routes must be a non-empty array`)
  if (routes.length > MAX_ROUTES) throw new Error(`${MANIFEST_FIELD}.routes has more than ${MAX_ROUTES} entries`)
  const seen = new Set<string>()
  const parsed = routes.map((route: unknown, index) => {
    const where = `${MANIFEST_FIELD}.routes[${index}]`
    if (!isRecord(route)) throw new Error(`${where} must be an object`)
    onlyKeys(route, ['path', 'methods', 'audience', 'view'], where)
    const { path, methods, audience, view } = route
    if (typeof path !== 'string' || path.length > MAX_PATH || !PATH.test(path)
      || path.endsWith('/') || path.endsWith('.') || path.includes('//') || path.includes('..')
      || path.split('/').some(segment => segment === '.' || segment.startsWith('.'))) {
      throw new Error(`${where}.path must be one exact /api/... path`)
    }
    if (!underNamespace(path, namespace)) throw new Error(`${where}.path "${path}" is outside the namespace "${namespace}"`)
    if (seen.has(path)) throw new Error(`${where}.path "${path}" is declared twice`)
    seen.add(path)
    if (!Array.isArray(methods) || methods.length === 0
      || methods.some(method => typeof method !== 'string' || !METHODS.has(method)) || new Set(methods).size !== methods.length) {
      throw new Error(`${where}.methods must be distinct values among GET, HEAD and POST`)
    }
    if (typeof audience !== 'string' || !AUDIENCES.has(audience)) throw new Error(`${where}.audience must be "member" or "admin"`)
    if (view !== undefined && (view !== true || methods.includes('POST'))) {
      throw new Error(`${where}.view must be true, on a route with only GET and HEAD`)
    }
    return { path, methods: [...methods as string[]], audience: audience as RouteAudience, ...view === true ? { view: true as const } : {} }
  })
  return { namespace, routes: parsed }
}

/**
 * The raw `dsh.workainRoutes` value of a manifest.
 * @param manifest - a parsed `package.json`.
 * @returns the value, or `undefined` when the package declares none.
 */
export function manifestDeclaration(manifest: Readonly<Record<string, unknown>>): unknown {
  const dsh = manifest.dsh
  if (dsh === undefined) return undefined
  // A `dsh` that is not an object is malformed, not silence: it must not fall back to an interim overlay entry.
  return isRecord(dsh) ? dsh.workainRoutes : MALFORMED_DSH
}

/**
 * Collect the grants of the mounted packages.
 *
 * For each package: an `authoritative` overlay entry decides alone; otherwise a package whose
 * manifest could not be read grants nothing; otherwise the package's own `dsh.workainRoutes` decides;
 * otherwise an `interim` overlay entry does; otherwise it grants nothing.
 * Every declaration is validated ({@link parseRouteDeclaration}); then namespaces that overlap across
 * packages refuse every package involved.
 * @param mounted - the mounted packages; a name may repeat (several rows of one package), and counts once.
 * @param overlay - the vetted overlay, by package name.
 * @returns the grants and every refusal.
 */
export function collectRouteGrants(
  mounted: readonly MountedPackage[],
  overlay: Readonly<Record<string, OverlayEntry>>,
): CollectedRouteGrants {
  const refusals: RouteGrantRefusal[] = []
  const accepted: { name: string; source: 'manifest' | 'overlay'; declaration: RouteDeclaration }[] = []
  const names = new Set<string>()
  for (const pkg of mounted) {
    if (names.has(pkg.name)) continue
    names.add(pkg.name)
    const vetted = Object.hasOwn(overlay, pkg.name) ? overlay[pkg.name] : undefined
    if (pkg.manifest === undefined && vetted?.mode !== 'authoritative') {
      // Without its manifest nobody can tell what the package declares, so it grants nothing, not
      // even an interim overlay entry, which applies only to a package seen to declare nothing.
      refusals.push({ package: pkg.name, reason: 'package.json could not be read; nothing granted' })
      continue
    }
    const own = pkg.manifest === undefined ? undefined : manifestDeclaration(pkg.manifest)
    let raw: unknown
    let source: 'manifest' | 'overlay'
    if (vetted?.mode === 'authoritative' || (vetted !== undefined && own === undefined)) {
      raw = vetted.declaration
      source = 'overlay'
    } else if (own !== undefined) {
      raw = own
      source = 'manifest'
    } else {
      continue
    }
    try {
      accepted.push({ name: pkg.name, source, declaration: parseRouteDeclaration(raw) })
    } catch (error) {
      refusals.push({ package: pkg.name, reason: `${source === 'overlay' ? 'vetted overlay' : 'package.json'}: ${error instanceof Error ? error.message : String(error)}` })
    }
  }
  const clashing = new Set<string>()
  for (const a of accepted) {
    for (const b of accepted) {
      if (a !== b && namespacesOverlap(a.declaration.namespace, b.declaration.namespace)) {
        clashing.add(a.name)
        refusals.push({ package: a.name, reason: `namespace "${a.declaration.namespace}" overlaps "${b.declaration.namespace}" of ${b.name}` })
      }
    }
  }
  const grants: Record<string, FetchRouteGrant> = {}
  const sources: Record<string, 'manifest' | 'overlay'> = {}
  for (const { name, source, declaration } of accepted) {
    if (clashing.has(name)) continue
    sources[name] = source
    for (const route of declaration.routes) {
      const { path, ...grant } = route
      grants[path] = { ...grant, owner: name }
    }
  }
  return { grants, refusals, sources }
}
