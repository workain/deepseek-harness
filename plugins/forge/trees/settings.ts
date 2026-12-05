/** "Branches in sessions" settings: validation at load and organization → workspace resolution where a workspace may only tighten. */

export const LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4'] as const
export type Level = typeof LEVELS[number]
export type L2Mode = 'ask' | 'auto'
export type FetchFailure = 'stale' | 'fail'
/**
 * `clone`: a per-session clone that reads the pool's Host-only mirror objects through alternates and
 * writes only its own. `worktree` (a linked worktree) is reserved and refused at load: a linked
 * worktree writes its common repository, so the Host would run Git against session-written config and
 * refs (harness-control#2263 ROAST R1 B3).
 */
export type TreeKind = 'clone'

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
}

/** Resolved settings plus the workspace values that tried to loosen an organization value and were ignored. */
export interface ResolvedSettings extends TreeSettings {
  ignored: string[]
}

/** Validated plugin configuration: the organization layer and the per-workspace overrides. */
export interface BranchesConfig {
  organization: TreeSettings
  workspaces: Record<string, WorkspaceOverride>
}

/** Keys a workspace may set. Pool location and fetch timings stay organization-wide. */
export interface WorkspaceOverride {
  level?: Level
  l2Mode?: L2Mode
  shared?: boolean
  tree?: { kind?: TreeKind }
  branch?: { template?: string; prefix?: string }
  base?: { onFetchFailure?: FetchFailure; defaultBranch?: string }
  guard?: { require?: boolean }
}

type Raw = Record<string, unknown>

const ORGANIZATION_KEYS = ['level', 'l2_mode', 'shared', 'tree', 'branch', 'base', 'pool', 'guard', 'workspaces']
const WORKSPACE_KEYS = ['level', 'l2_mode', 'shared', 'tree', 'branch', 'base', 'guard']

function fail(path: string, message: string): never {
  throw new Error(`workain-forge: branchesInSessions${path} ${message}`)
}

function object(value: unknown, path: string, keys: readonly string[]): Raw {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(path, 'must be an object.')
  for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`${path}.${key}`, 'is not a known setting.')
  return value as Raw
}

function optional<T>(raw: Raw, key: string, path: string, check: (value: unknown) => value is T, expected: string): T | undefined {
  if (raw[key] === undefined) return undefined
  if (!check(raw[key])) fail(`${path}.${key}`, `must be ${expected}.`)
  return raw[key]
}

const isLevel = (value: unknown): value is Level => LEVELS.includes(value as Level)
const isMode = (value: unknown): value is L2Mode => value === 'ask' || value === 'auto'
const isKind = (value: unknown): value is TreeKind => value === 'clone'
const isFailure = (value: unknown): value is FetchFailure => value === 'stale' || value === 'fail'
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean'
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\0\n]/.test(value)
const isPrefix = (value: unknown): value is string => typeof value === 'string' && value.length <= 40 && !/[\0\n]/.test(value)
const isDuration = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 86_400_000
const isAbsolute = (value: unknown): value is string => typeof value === 'string' && value.startsWith('/') && !value.includes('\0') && !value.split('/').includes('..')

const DEFAULTS: TreeSettings = {
  level: 'L2',
  l2Mode: 'auto',
  shared: true,
  tree: { kind: 'clone' },
  branch: { template: '{issue?issue-{issue}-}{slug}', prefix: 'dsh/' },
  base: { fetchTimeoutMs: 15_000, fetchFreshMs: 60_000, onFetchFailure: 'stale', defaultBranch: null },
  pool: { root: null },
  guard: { require: true },
}

const WORKSPACE_BASE_KEYS = ['on_fetch_failure', 'default_branch']
const ORGANIZATION_BASE_KEYS = ['fetch_timeout_ms', 'fetch_fresh_ms', ...WORKSPACE_BASE_KEYS]

function override(raw: Raw, path: string, baseKeys: readonly string[] = WORKSPACE_BASE_KEYS): WorkspaceOverride {
  const branch = raw.branch === undefined ? undefined : object(raw.branch, `${path}.branch`, ['template', 'prefix'])
  const base = raw.base === undefined ? undefined : object(raw.base, `${path}.base`, baseKeys)
  const guard = raw.guard === undefined ? undefined : object(raw.guard, `${path}.guard`, ['require'])
  const tree = raw.tree === undefined ? undefined : object(raw.tree, `${path}.tree`, ['kind'])
  if (tree?.kind === 'worktree') fail(`${path}.tree.kind`, 'cannot be "worktree" yet: a linked worktree writes the repository the Host fetches into, so session-written config and refs would reach Host Git. Use "clone".')
  return {
    level: optional(raw, 'level', path, isLevel, 'one of L0, L1, L2, L3, L4'),
    l2Mode: optional(raw, 'l2_mode', path, isMode, '"ask" or "auto"'),
    shared: optional(raw, 'shared', path, isBoolean, 'a boolean'),
    ...tree === undefined ? {} : { tree: { kind: optional(tree, 'kind', `${path}.tree`, isKind, '"clone"') } },
    ...branch === undefined ? {} : { branch: {
      template: optional(branch, 'template', `${path}.branch`, isText, 'a non-empty template'),
      prefix: optional(branch, 'prefix', `${path}.branch`, isPrefix, 'a short prefix'),
    } },
    ...base === undefined ? {} : { base: {
      onFetchFailure: optional(base, 'on_fetch_failure', `${path}.base`, isFailure, '"stale" or "fail"'),
      defaultBranch: optional(base, 'default_branch', `${path}.base`, isText, 'a branch name'),
    } },
    ...guard === undefined ? {} : { guard: { require: optional(guard, 'require', `${path}.guard`, isBoolean, 'a boolean') } },
  }
}

/**
 * Validate the plugin's `branchesInSessions` config; any unknown key or invalid value fails the plugin load.
 * @param value - the raw config object from the Host profile.
 * @returns the organization settings with defaults applied and the validated workspace overrides.
 */
export function parseConfig(value: unknown): BranchesConfig {
  const raw = object(value, '', ORGANIZATION_KEYS)
  const own = override(raw, '', ORGANIZATION_BASE_KEYS)
  const base = raw.base === undefined ? {} : object(raw.base, '.base', ORGANIZATION_BASE_KEYS)
  const pool = raw.pool === undefined ? {} : object(raw.pool, '.pool', ['root'])
  const organization: TreeSettings = {
    level: own.level ?? DEFAULTS.level,
    l2Mode: own.l2Mode ?? DEFAULTS.l2Mode,
    shared: own.shared ?? DEFAULTS.shared,
    tree: { kind: own.tree?.kind ?? DEFAULTS.tree.kind },
    branch: { template: own.branch?.template ?? DEFAULTS.branch.template, prefix: own.branch?.prefix ?? DEFAULTS.branch.prefix },
    base: {
      fetchTimeoutMs: optional(base, 'fetch_timeout_ms', '.base', isDuration, 'a positive number of milliseconds up to one day') ?? DEFAULTS.base.fetchTimeoutMs,
      fetchFreshMs: optional(base, 'fetch_fresh_ms', '.base', isDuration, 'a positive number of milliseconds up to one day') ?? DEFAULTS.base.fetchFreshMs,
      onFetchFailure: own.base?.onFetchFailure ?? DEFAULTS.base.onFetchFailure,
      defaultBranch: own.base?.defaultBranch ?? DEFAULTS.base.defaultBranch,
    },
    pool: { root: optional(pool, 'root', '.pool', isAbsolute, 'an absolute path without ".." segments') ?? DEFAULTS.pool.root },
    guard: { require: own.guard?.require ?? DEFAULTS.guard.require },
  }
  const workspaces: Record<string, WorkspaceOverride> = {}
  if (raw.workspaces !== undefined) {
    const entries = object(raw.workspaces, '.workspaces', Object.keys(raw.workspaces as Raw))
    for (const [id, entry] of Object.entries(entries)) workspaces[id] = override(object(entry, `.workspaces.${id}`, WORKSPACE_KEYS), `.workspaces.${id}`)
  }
  return { organization, workspaces }
}

/** Keep the stricter of two ordered values; report the attempted loosening. */
function tighten<T>(name: string, current: T, wanted: T | undefined, order: readonly T[], ignored: string[]): T {
  if (wanted === undefined) return current
  if (order.indexOf(wanted) >= order.indexOf(current)) return wanted
  ignored.push(`${name}: workspace sets ${String(wanted)}, organization requires ${String(current)}`)
  return current
}

/**
 * Resolve the effective settings of one session from the organization layer and its workspace's override.
 * Ordered keys may only move towards stricter values; a looser workspace value is ignored and reported.
 * @param config - validated configuration.
 * @param workspaceId - the session's workspace, or undefined when it has none.
 * @returns the effective settings and the ignored loosening attempts.
 */
export function resolveSettings(config: BranchesConfig, workspaceId: string | undefined): ResolvedSettings {
  const org = config.organization
  const ws = workspaceId === undefined ? undefined : config.workspaces[workspaceId]
  const ignored: string[] = []
  return {
    level: tighten('level', org.level, ws?.level, LEVELS, ignored),
    l2Mode: tighten('l2_mode', org.l2Mode, ws?.l2Mode, ['ask', 'auto'], ignored),
    shared: tighten('shared', org.shared, ws?.shared, [false, true], ignored),
    tree: { kind: tighten('tree.kind', org.tree.kind, ws?.tree?.kind, ['clone'], ignored) },
    branch: { template: ws?.branch?.template ?? org.branch.template, prefix: ws?.branch?.prefix ?? org.branch.prefix },
    base: {
      ...org.base,
      onFetchFailure: tighten('base.on_fetch_failure', org.base.onFetchFailure, ws?.base?.onFetchFailure, ['stale', 'fail'], ignored),
      defaultBranch: ws?.base?.defaultBranch ?? org.base.defaultBranch,
    },
    pool: org.pool,
    guard: { require: tighten('guard.require', org.guard.require, ws?.guard?.require, [false, true], ignored) },
    ignored,
  }
}

/**
 * Whether the session must work in its own tree. L1 on a shared checkout behaves as L2. Until the
 * W1.2 start dialog and the W1.6 first-write trigger exist, both L2 modes create the tree before the
 * first step, so no L2 session writes a shared checkout.
 * @param settings - effective settings.
 * @returns true for L2, L3, L4, and for L1 on a shared checkout.
 */
export function needsTree(settings: TreeSettings): boolean {
  if (settings.level === 'L0') return false
  if (settings.level === 'L1') return settings.shared
  return true
}
