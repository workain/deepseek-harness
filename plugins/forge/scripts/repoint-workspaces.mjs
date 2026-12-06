#!/usr/bin/env node
/**
 * Plan for moving imported repository workspaces off their shared canonical checkouts (harness-control#2263 W1.0,
 * design §7.4, operator decision C7: keep the workspace path, protect it with session trees).
 *
 * Read-only: reads `<DSH_HOME>/storages/workspace.json` and each workspace path, and prints
 *   A. the `branchesInSessions.workspaces` overrides that put every git-checkout workspace at a tree-creating level,
 *      as YAML to merge into the forge plugin's row config with dsh's config editor (or a profile patch), and
 *   B. for reference, the anchor-clone alternative (not recommended by C7): which workspaces would move where.
 * It never writes the store, the profile, or any repository. Run it against a copy of DSH_HOME or a stopped Host.
 *
 * Usage: node repoint-workspaces.mjs --dsh-home <dir> [--level L2|L3|L4] [--pool-root <abs>] [--json]
 */
import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const LEVELS = ['L2', 'L3', 'L4']

/**
 * Parse argv.
 * @param {string[]} argv - arguments after the script path.
 * @returns {{dshHome: string, level: string, poolRoot: string | null, json: boolean}}
 */
export function parseArgs(argv) {
  const options = { dshHome: '', level: 'L2', poolRoot: null, json: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const value = () => { const next = argv[++index]; if (next === undefined) throw new Error(`${arg} needs a value`); return next }
    if (arg === '--dsh-home') options.dshHome = value()
    else if (arg === '--level') options.level = value()
    else if (arg === '--pool-root') options.poolRoot = value()
    else if (arg === '--json') options.json = true
    else throw new Error(`unknown argument ${arg}`)
  }
  if (!options.dshHome.startsWith('/')) throw new Error('--dsh-home must be an absolute path')
  if (!LEVELS.includes(options.level)) throw new Error(`--level must be one of ${LEVELS.join(', ')}`)
  if (options.poolRoot !== null && !options.poolRoot.startsWith('/')) throw new Error('--pool-root must be an absolute path')
  return options
}

async function kind(path) {
  const git = await stat(join(path, '.git')).catch(() => undefined)
  if (git === undefined) return (await stat(path).catch(() => undefined))?.isDirectory() ? 'folder' : 'missing'
  return git.isDirectory() ? 'checkout' : 'linked-worktree'
}

/**
 * Build the plan from a workspace store.
 * @param {{dshHome: string, level: string, poolRoot: string | null}} options - parsed options.
 * @returns {Promise<{overrides: Record<string, {level: string}>, anchors: Array<{id: string, title: string, from: string, to: string}>, skipped: Array<{id: string, path: string, reason: string}>}>}
 */
export async function plan(options) {
  const store = JSON.parse(await readFile(join(options.dshHome, 'storages', 'workspace.json'), 'utf8'))
  const records = store?.tables?.workspaces
  if (store?.unit?.name === undefined || records === null || typeof records !== 'object') throw new Error('unrecognised workspace store: expected {unit, global, tables.workspaces}')
  const overrides = {}; const anchors = []; const skipped = []
  for (const [id, record] of Object.entries(records)) {
    if (record === null || typeof record !== 'object' || typeof record.path !== 'string') continue
    const found = await kind(record.path)
    if (found !== 'checkout') { skipped.push({ id, path: record.path, reason: found === 'linked-worktree' ? 'already a per-task worktree' : found === 'folder' ? 'not a git checkout (stays L0)' : 'path does not exist' }); continue }
    overrides[id] = { level: options.level }
    const pool = options.poolRoot ?? join(dirname(record.path), '.worktrees', 'dsh')
    anchors.push({ id, title: String(record.title ?? basename(record.path)), from: record.path, to: join(pool, `ws-${/^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : Buffer.from(id).toString('hex').slice(0, 64)}`, 'anchor') })
  }
  return { overrides, anchors, skipped }
}

/**
 * Render option A as YAML for the forge row config.
 * @param {Record<string, {level: string}>} overrides - per-workspace overrides.
 * @returns {string}
 */
export function overridesYaml(overrides) {
  const lines = ['branchesInSessions:', '  workspaces:']
  for (const [id, value] of Object.entries(overrides)) lines.push(`    ${JSON.stringify(id)}: { level: ${value.level} }`)
  if (lines.length === 2) lines.push('    {}')
  return lines.join('\n')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const options = parseArgs(process.argv.slice(2))
    const result = await plan(options)
    if (options.json) console.log(JSON.stringify(result, null, 2))
    else {
      console.log('# A (recommended, C7): merge into the @workain/dsh-forge row config; existing sessions are unaffected.')
      console.log(overridesYaml(result.overrides))
      console.log('\n# B (reference only, not applied by this script): anchor clones the workspace paths would move to.')
      for (const anchor of result.anchors) console.log(`#   ${anchor.id} (${anchor.title}): ${anchor.from} -> ${anchor.to}`)
      for (const skip of result.skipped) console.log(`# skipped ${skip.id} ${skip.path}: ${skip.reason}`)
    }
  } catch (error) {
    console.error(`repoint-workspaces: ${error.message}`)
    process.exitCode = 1
  }
}
