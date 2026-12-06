/**
 * "Branches in sessions" settings (harness-control#2263): validation at load and the organization →
 * workspace → session resolution. Every key is declared once in {@link KEYS} with the layers that may
 * set it and, for ordered keys, a strictness order; a lower layer may only move an ordered key towards
 * stricter values, may not touch a key the organization locked, and every refused value is reported.
 */

export const LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4'] as const
export type Level = typeof LEVELS[number]
/** `auto` is stricter than `ask`: the tree is created without offering the shared checkout. */
export type L2Mode = 'ask' | 'auto'
export type FetchFailure = 'stale' | 'fail'
/**
 * `clone`: a per-session clone that reads the pool's Host-only mirror objects through alternates and
 * writes only its own. `worktree` (a linked worktree) is reserved and refused at load: a linked
 * worktree writes its common repository, so the Host would run Git against session-written config and
 * refs (harness-control#2263 ROAST R1 B3).
 */
export type TreeKind = 'clone'
/** Workspace kind inferred from the workspace path: `.git` present, or a plain folder. */
export type WorkspaceKind = 'git' | 'folder'
/** Layer a value came from. */
export type Layer = 'default' | 'organization' | 'workspace' | 'session'

/** Effective settings for one session. */
export interface TreeSettings {
  level: Level
  l2Mode: L2Mode
  /** Whether the workspace checkout is shared by several sessions; L1 behaves as L2 when it is. */
  shared: boolean
  tree: { kind: TreeKind }
  branch: { template: string; prefix: string }
  base: { fetchTimeoutMs: number; fetchFreshMs: number; onFetchFailure: FetchFailure; defaultBranch: string | null }
  pool: { root: string | null }
  guard: { require: boolean }
  archive: ArchiveSettings
  children: ChildSettings
}

/**
 * Where a child session works (design §2.4): `share` the parent's tree; `stacked` an own tree from the
 * parent's committed tip on `<parent-branch>--<child>`; `fresh` an own tree from fresh `origin/<default>`;
 * `read_only` a detached tree at the parent's committed tip that the child cannot write.
 */
export const CHILD_MODES = ['share', 'stacked', 'fresh', 'read_only'] as const
export type ChildMode = typeof CHILD_MODES[number]

/** Child policy: the modes a parent may choose, and the mode of a child that chose none. */
export interface ChildSettings {
  allowed: readonly ChildMode[]
  /** Null: `stacked` at L4, `share` otherwise. */
  default: ChildMode | null
}

/** Smart-archiving settings (design §5). */
export interface ArchiveSettings {
  on: readonly ArchiveTrigger[]
  idleAfterDays: number
  diskPressureFreePercent: number
  treesPerWorkspace: number
  captureIgnored: readonly string[]
  captureIgnoredMaxBytes: number
  push: 'never' | 'when_allowed'
  pushRemote: string
  restoreOnWake: 'auto' | 'never'
  retention: { liveSession: number; deletedSession: number; maxAgeDays: number | null }
  sweepIntervalMs: number
}

/** Resolved settings with the layer each key came from and the lower-layer values that were refused. */
export interface ResolvedSettings extends TreeSettings {
  /** Dotted setting name (as written in the config) → the layer its effective value came from. */
  sources: Record<string, Layer>
  /** One line per refused value: a loosening attempt or a change of a locked key. */
  ignored: string[]
}

/** Raw values of one layer, keyed by dotted setting name, already validated. */
export type LayerValues = Readonly<Record<string, unknown>>

/** Validated plugin configuration. */
export interface BranchesConfig {
  organization: LayerValues
  workspaces: Readonly<Record<string, LayerValues>>
  /** Settings lower layers may not change at all, not even to tighten. */
  locked: readonly string[]
}

type Check = (value: unknown) => boolean
interface KeySpec {
  /** Expected value, for error messages. */
  expected: string
  check: Check
  /** Loosest first. Absent: an unordered value the permitted layers may replace. */
  order?: readonly unknown[]
  /** A list a lower layer may only narrow to a subset of. */
  subset?: true
  /** Layers below the organization that may set it. */
  layers: readonly ('workspace' | 'session')[]
  default: unknown
}

const isText: Check = value => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\0\n]/.test(value)
const isPrefix: Check = value => typeof value === 'string' && value.length <= 40 && !/[\0\n]/.test(value)
const isDuration: Check = value => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 86_400_000
const isAbsolute: Check = value => typeof value === 'string' && value.startsWith('/') && !value.includes('\0') && !value.split('/').includes('..')
const oneOf = (values: readonly unknown[]): Check => value => values.includes(value)
const isCount = (min: number, max: number): Check => value => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
const isNullableCount = (min: number, max: number): Check => value => value === null || isCount(min, max)(value)
const isSubsetOf = (values: readonly string[]): Check => value => Array.isArray(value) && value.every(item => values.includes(item)) && new Set(value).size === value.length
const isNonEmptySubsetOf = (values: readonly string[]): Check => value => isSubsetOf(values)(value) && (value as unknown[]).length > 0
const isGlobList: Check = value => Array.isArray(value) && value.length <= 50 && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 200 && !/[\0\n]/.test(item) && !item.startsWith('/') && !item.split('/').includes('..'))
const isRemote: Check = value => typeof value === 'string' && (/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value) || /^(https:\/\/|ssh:\/\/|file:\/\/\/)[^\s@]+$/.test(value))

/** Archive triggers (design §5.2). */
export const ARCHIVE_TRIGGERS = ['session_archived', 'session_deleted', 'idle', 'disk_pressure', 'cap'] as const
export type ArchiveTrigger = typeof ARCHIVE_TRIGGERS[number]

/** Every setting, by its dotted config name. */
const KEYS: Record<string, KeySpec> = {
  level: { expected: 'one of L0, L1, L2, L3, L4', check: oneOf(LEVELS), order: LEVELS, layers: ['workspace', 'session'], default: 'L2' },
  l2_mode: { expected: '"ask" or "auto"', check: oneOf(['ask', 'auto']), order: ['ask', 'auto'], layers: ['workspace', 'session'], default: 'auto' },
  shared: { expected: 'a boolean', check: oneOf([false, true]), order: [false, true], layers: ['workspace'], default: true },
  'tree.kind': { expected: '"clone"', check: oneOf(['clone']), order: ['clone'], layers: ['workspace'], default: 'clone' },
  'branch.template': { expected: 'a non-empty template', check: isText, layers: ['workspace'], default: '{issue?issue-{issue}-}{slug}' },
  'branch.prefix': { expected: 'a short prefix', check: isPrefix, layers: ['workspace'], default: 'dsh/' },
  'base.fetch_timeout_ms': { expected: 'a positive number of milliseconds up to one day', check: isDuration, layers: [], default: 15_000 },
  'base.fetch_fresh_ms': { expected: 'a positive number of milliseconds up to one day', check: isDuration, layers: [], default: 60_000 },
  'base.on_fetch_failure': { expected: '"stale" or "fail"', check: oneOf(['stale', 'fail']), order: ['stale', 'fail'], layers: ['workspace', 'session'], default: 'stale' },
  'base.default_branch': { expected: 'a branch name', check: isText, layers: ['workspace'], default: null },
  'pool.root': { expected: 'an absolute path without ".." segments', check: isAbsolute, layers: [], default: null },
  'guard.require': { expected: 'a boolean', check: oneOf([false, true]), order: [false, true], layers: ['workspace', 'session'], default: true },
  'archive.on': { expected: `a list of ${ARCHIVE_TRIGGERS.join(', ')}`, check: isSubsetOf(ARCHIVE_TRIGGERS), layers: ['workspace'], default: [...ARCHIVE_TRIGGERS] },
  'archive.idle_after_days': { expected: 'a whole number of days from 1 to 3650', check: isCount(1, 3650), layers: ['workspace'], default: 7 },
  'archive.disk_pressure_free_percent': { expected: 'a whole percentage from 1 to 90', check: isCount(1, 90), layers: [], default: 10 },
  'archive.cap.trees_per_workspace': { expected: 'a whole number from 1 to 10000', check: isCount(1, 10_000), layers: ['workspace'], default: 20 },
  'archive.capture_ignored': { expected: 'a list of relative glob patterns', check: isGlobList, layers: ['workspace'], default: ['.env', '.env.*'] },
  'archive.capture_ignored_max_bytes': { expected: 'a byte count up to 1 GiB', check: isCount(0, 1_073_741_824), layers: ['workspace'], default: 52_428_800 },
  'archive.push': { expected: '"never" or "when_allowed"', check: oneOf(['when_allowed', 'never']), order: ['when_allowed', 'never'], layers: ['workspace', 'session'], default: 'never' },
  'archive.push_remote': { expected: 'a remote name of the pool mirror, or an https://, ssh:// or file:/// URL without credentials', check: isRemote, layers: ['workspace'], default: 'origin' },
  'archive.restore_on_wake': { expected: '"auto" or "never"', check: oneOf(['auto', 'never']), layers: ['workspace'], default: 'auto' },
  'archive.retention.live_session': { expected: 'a whole number from 1 to 1000', check: isCount(1, 1000), layers: ['workspace'], default: 3 },
  'archive.retention.deleted_session': { expected: 'a whole number from 0 to 1000', check: isCount(0, 1000), layers: ['workspace'], default: 1 },
  'archive.retention.max_age_days': { expected: 'null or a whole number of days from 1 to 36500', check: isNullableCount(1, 36_500), layers: ['workspace'], default: null },
  'children.allowed': { expected: `a non-empty list of ${CHILD_MODES.join(', ')}`, check: isNonEmptySubsetOf(CHILD_MODES), subset: true, layers: ['workspace'], default: [...CHILD_MODES] },
  'children.default': { expected: `null or one of ${CHILD_MODES.join(', ')}`, check: value => value === null || oneOf(CHILD_MODES)(value), layers: ['workspace'], default: null },
  'archive.sweep_interval_ms': { expected: 'milliseconds from one minute to one day', check: isCount(60_000, 86_400_000), layers: [], default: 3_600_000 },
}

/** Dotted names of every setting, for UIs and the effective-settings report. */
export const SETTING_NAMES: readonly string[] = Object.keys(KEYS)

function fail(path: string, message: string): never {
  throw new Error(`workain-forge: branchesInSessions${path} ${message}`)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate one layer's nested values against the keys that layer may set.
 * @param raw - nested object as written in the config (snake_case keys).
 * @param path - config path for error messages, e.g. `.workspaces.ws1`.
 * @param layer - which layer the object belongs to.
 * @param extra - additional top-level keys this object may carry (handled by the caller).
 * @returns the values by dotted name.
 */
function parseLayer(raw: unknown, path: string, layer: 'organization' | 'workspace' | 'session', extra: readonly string[] = []): Record<string, unknown> {
  const allowed = SETTING_NAMES.filter(name => layer === 'organization' || KEYS[name]!.layers.includes(layer))
  const values: Record<string, unknown> = {}
  const walk = (node: unknown, prefix: string) => {
    if (!isObject(node)) fail(`${path}${prefix === '' ? '' : `.${prefix.slice(0, -1)}`}`, 'must be an object.')
    for (const [key, value] of Object.entries(node)) {
      const name = `${prefix}${key}`
      if (prefix === '' && extra.includes(key)) continue
      if (name === 'archive.restore_on_wake' && value === 'ask') fail(`${path}.archive.restore_on_wake`, 'cannot be "ask" yet: the restore card needs the session UI. Use "auto" or "never".')
      if (name === 'children.allowed' && Array.isArray(value) && value.some(mode => mode === 'own_files' || mode === 'stage_only')) fail(`${path}.children.allowed`, 'cannot list "own_files" or "stage_only" yet: per-file write limits and the outbox are not built. Use share, stacked, fresh or read_only.')
      if (name === 'tree.kind' && value === 'worktree') fail(`${path}.tree.kind`, 'cannot be "worktree" yet: a linked worktree writes the repository the Host fetches into, so session-written config and refs would reach Host Git. Use "clone".')
      if (allowed.includes(name)) {
        if (value === undefined) continue
        if (!KEYS[name]!.check(value)) fail(`${path}.${name}`, `must be ${KEYS[name]!.expected}.`)
        values[name] = value
      } else if (allowed.some(candidate => candidate.startsWith(`${name}.`))) walk(value, `${name}.`)
      else fail(`${path}.${name}`, SETTING_NAMES.includes(name) || SETTING_NAMES.some(candidate => candidate.startsWith(`${name}.`)) ? `cannot be set at the ${layer} layer.` : 'is not a known setting.')
    }
  }
  walk(raw, '')
  return values
}

/**
 * Validate the plugin's `branchesInSessions` config; any unknown key, invalid value, or key set at a
 * layer that may not set it fails the plugin load.
 * @param value - the raw config object from the Host profile.
 * @returns the organization values, the workspace overrides and the locked keys.
 */
export function parseConfig(value: unknown): BranchesConfig {
  const organization = parseLayer(value, '', 'organization', ['workspaces', 'locked'])
  const raw = value as Record<string, unknown>
  const locked = raw.locked === undefined ? [] : raw.locked
  if (!Array.isArray(locked) || !locked.every(name => typeof name === 'string' && SETTING_NAMES.includes(name))) fail('.locked', `must be a list of setting names (${SETTING_NAMES.join(', ')}).`)
  const workspaces: Record<string, LayerValues> = {}
  if (raw.workspaces !== undefined) {
    if (!isObject(raw.workspaces)) fail('.workspaces', 'must be an object keyed by workspace id.')
    for (const [id, entry] of Object.entries(raw.workspaces)) workspaces[id] = parseLayer(entry, `.workspaces.${id}`, 'workspace')
  }
  return { organization, workspaces, locked: locked as string[] }
}

/**
 * Validate a session's own settings (a start option or a spawn parameter). Only keys a session may
 * set are accepted; whether they tighten is decided by {@link resolveSettings}.
 * @param value - nested object with snake_case keys, or undefined.
 * @returns the session values.
 * @throws when a key is unknown, invalid, or not settable by a session.
 */
export function parseSessionSettings(value: unknown): LayerValues {
  return value === undefined ? {} : parseLayer(value, '.session', 'session')
}

/**
 * Resolve the effective settings of one session: defaults, then the organization, the workspace and
 * the session. Ordered keys only move towards stricter values; unordered keys are replaced; a locked
 * key keeps the organization value. Every refused lower-layer value is reported in `ignored`.
 * @param config - validated configuration.
 * @param workspaceId - the session's workspace, or undefined when it has none.
 * @param session - the session's own values from {@link parseSessionSettings}.
 * @returns the effective settings with per-key sources and the refused values.
 */
export function resolveSettings(config: BranchesConfig, workspaceId: string | undefined, session: LayerValues = {}): ResolvedSettings {
  const values: Record<string, unknown> = {}
  const sources: Record<string, Layer> = {}
  const ignored: string[] = []
  const workspace = workspaceId === undefined ? {} : config.workspaces[workspaceId] ?? {}
  for (const [name, spec] of Object.entries(KEYS)) {
    let value = spec.default; let source: Layer = 'default'
    if (name in config.organization) { value = config.organization[name]; source = 'organization' }
    for (const [layer, layerValues] of [['workspace', workspace], ['session', session]] as const) {
      if (!(name in layerValues)) continue
      const wanted = layerValues[name]
      if (wanted === value) continue
      if (config.locked.includes(name)) { ignored.push(`${name}: ${layer} sets ${String(wanted)}, but the organization locked it at ${String(value)}`); continue }
      if (spec.subset === true && !(wanted as unknown[]).every(item => (value as unknown[]).includes(item))) { ignored.push(`${name}: ${layer} sets ${String(wanted)}, ${source} allows only ${String(value)}`); continue }
      if (spec.order !== undefined && spec.order.indexOf(wanted) < spec.order.indexOf(value)) { ignored.push(`${name}: ${layer} sets ${String(wanted)}, ${source} requires ${String(value)}`); continue }
      value = wanted; source = layer
    }
    values[name] = value; sources[name] = source
  }
  return {
    level: values.level as Level,
    l2Mode: values.l2_mode as L2Mode,
    shared: values.shared as boolean,
    tree: { kind: values['tree.kind'] as TreeKind },
    branch: { template: values['branch.template'] as string, prefix: values['branch.prefix'] as string },
    base: {
      fetchTimeoutMs: values['base.fetch_timeout_ms'] as number,
      fetchFreshMs: values['base.fetch_fresh_ms'] as number,
      onFetchFailure: values['base.on_fetch_failure'] as FetchFailure,
      defaultBranch: values['base.default_branch'] as string | null,
    },
    pool: { root: values['pool.root'] as string | null },
    guard: { require: values['guard.require'] as boolean },
    archive: {
      on: values['archive.on'] as ArchiveTrigger[],
      idleAfterDays: values['archive.idle_after_days'] as number,
      diskPressureFreePercent: values['archive.disk_pressure_free_percent'] as number,
      treesPerWorkspace: values['archive.cap.trees_per_workspace'] as number,
      captureIgnored: values['archive.capture_ignored'] as string[],
      captureIgnoredMaxBytes: values['archive.capture_ignored_max_bytes'] as number,
      push: values['archive.push'] as 'never' | 'when_allowed',
      pushRemote: values['archive.push_remote'] as string,
      restoreOnWake: values['archive.restore_on_wake'] as 'auto' | 'never',
      retention: {
        liveSession: values['archive.retention.live_session'] as number,
        deletedSession: values['archive.retention.deleted_session'] as number,
        maxAgeDays: values['archive.retention.max_age_days'] as number | null,
      },
      sweepIntervalMs: values['archive.sweep_interval_ms'] as number,
    },
    children: { allowed: values['children.allowed'] as ChildMode[], default: values['children.default'] as ChildMode | null },
    sources,
    ignored,
  }
}

/** Where a session writes, and why. */
export interface Placement {
  /** `tree`: own tree outside the shared checkout; `in_place`: the workspace directory itself. */
  placement: 'tree' | 'in_place'
  /** Effective level after workspace-kind rules (a non-git workspace is always L0). */
  level: Level
  reason: string
}

/**
 * Decide where a session writes. A non-git workspace is L0 whatever the configured level (auto-L0:
 * there is no branch or tree to offer; non-git placements are W2). L1 on a shared checkout behaves as
 * L2. Until the W1.6 first-write trigger exists, both L2 modes place the session in a tree before its
 * first step, so no L2 session writes a shared checkout.
 * @param settings - effective settings.
 * @param kind - the workspace kind.
 * @returns the placement, the effective level and a one-line reason.
 */
export function placementOf(settings: TreeSettings, kind: WorkspaceKind): Placement {
  if (kind === 'folder') return { placement: 'in_place', level: 'L0', reason: `not a git checkout: auto-L0 (configured ${settings.level})` }
  switch (settings.level) {
    case 'L0': return { placement: 'in_place', level: 'L0', reason: 'L0: writes in place' }
    case 'L1': return settings.shared
      ? { placement: 'tree', level: 'L1', reason: 'L1 on a shared checkout behaves as L2' }
      : { placement: 'in_place', level: 'L1', reason: 'L1 on a checkout held by one session' }
    case 'L2': case 'L3': case 'L4': return { placement: 'tree', level: settings.level, reason: `${settings.level}: own tree` }
  }
}

/**
 * The mode of a child that chose none: `children.default`, else `stacked` at L4 and `share` below; when
 * that mode is not allowed, the first allowed of `stacked`, `read_only`, `fresh`, `share`.
 * @param settings - the parent's effective settings.
 * @returns the child mode.
 */
export function defaultChildMode(settings: TreeSettings): ChildMode {
  const wanted = settings.children.default ?? (settings.level === 'L4' ? 'stacked' : 'share')
  if (settings.children.allowed.includes(wanted)) return wanted
  return (['stacked', 'read_only', 'fresh', 'share'] as const).find(mode => settings.children.allowed.includes(mode))!
}

/**
 * Whether the session must work in its own tree in a git workspace.
 * @param settings - effective settings.
 * @returns true for L2, L3, L4, and for L1 on a shared checkout.
 */
export function needsTree(settings: TreeSettings): boolean {
  return placementOf(settings, 'git').placement === 'tree'
}
