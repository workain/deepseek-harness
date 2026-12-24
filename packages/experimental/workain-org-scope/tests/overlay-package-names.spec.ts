/**
 * The roles overlay must pass harness-control's launcher scan, or no Host starts (hc#2270, dev 2026-12-10:
 * workain.25 was refused because the «AI-аналитик» preset's display name sat on a `name:` line).
 *
 * harness-control reads `workain-roles.patch.yml` (this repo's `workain/host-package/roles.patch.yml`, copied by
 * `assemble.mjs`) with a line regex, not a YAML parser: every line matching `_PATCH_NAME_LINE` must name a
 * package it can link from the build tree, else the launch is refused. The two patterns below are COPIES of
 * harness-control `gateway/src/gateway/dsh_host_supervisor.py` (`_PATCH_NAME_LINE`, `_ROLES_PACKAGE` over
 * `_ROLES_PACKAGE_SCOPES`). Change them only together with that file.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { load } from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'

/** harness-control dsh_host_supervisor._PATCH_NAME_LINE (Python `re.MULTILINE`). */
const HC_PATCH_NAME_LINE = /^\s*(?:-\s+)?name:\s*(.*?)\s*$/gmu
/** harness-control dsh_host_supervisor._ROLES_PACKAGE, scopes `@deepseek-ai/` and `@workain/`. */
const HC_ROLES_PACKAGE = /^(?:@deepseek-ai\/|@workain\/)[a-z0-9][a-z0-9._-]*$/u

const OVERLAY = fileURLToPath(new URL('../../../../workain/host-package/roles.patch.yml', import.meta.url))
const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))

const PLUGINS_JSON = fileURLToPath(new URL('../../../../workain/host-package/plugins.json', import.meta.url))

/**
 * Packages the build tree holds: this repository's workspace packages (`packages/<group>/<package>`) plus the
 * vendored tree packages pinned in `workain/host-package/plugins.json` (`tree`, e.g. the org-admin plugin).
 */
function treePackages(): Set<string> {
  const pinned = JSON.parse(readFileSync(PLUGINS_JSON, 'utf8')) as { tree?: { name: string }[] }
  const found = new Set<string>((pinned.tree ?? []).map(entry => entry.name))
  for (const group of readdirSync(PACKAGES, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    for (const pkg of readdirSync(`${PACKAGES}${group.name}`, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
      try {
        found.add((JSON.parse(readFileSync(`${PACKAGES}${group.name}/${pkg.name}/package.json`, 'utf8')) as { name: string }).name)
      } catch {
        // A directory without a manifest is not a package.
      }
    }
  }
  return found
}

/** What harness-control's `_roles_package_names` extracts: each hit, one pair of matching quotes removed. */
function hcNames(text: string): string[] {
  return [...text.matchAll(HC_PATCH_NAME_LINE)].map(([line, raw]) => {
    // The pattern always captures group 1; a miss means the copy above no longer matches hc's, so fail loudly.
    if (raw === undefined) throw new Error(`hc name pattern matched without its value group: ${JSON.stringify(line)}`)
    const value = raw.trim()
    const quote = value[0]
    return value.length >= 2 && quote !== undefined && quote === value.at(-1) && '\'"'.includes(quote) ? value.slice(1, -1) : value
  })
}

/** Every `{ id, name }` row anywhere in the parsed overlay, nested preset plugin rows included. */
function rows(node: unknown, found: { id: string; name: string }[] = []): { id: string; name: string }[] {
  if (Array.isArray(node)) for (const item of node) rows(item, found)
  else if (node !== null && typeof node === 'object') {
    const { id, name } = node as { id?: unknown; name?: unknown }
    if (typeof id === 'string' && typeof name === 'string') found.push({ id, name })
    for (const value of Object.values(node)) rows(value, found)
  }
  return found
}

describe('roles overlay against harness-control\'s launcher scan', () => {
  const text = readFileSync(OVERLAY, 'utf8')
  const names = hcNames(text)

  it('names only packages harness-control can link', () => {
    expect(names.length).toBeGreaterThan(0)
    expect(names.filter(name => !HC_ROLES_PACKAGE.test(name))).toEqual([])
  })

  it('hides no package row from the scan, and every scanned package exists in this tree', () => {
    const packages = rows(load(text, { schema: entryListSchema })).map(row => row.name).filter(name => name.startsWith('@'))
    expect([...new Set(packages)].sort()).toEqual([...new Set(names)].sort())
    const tree = treePackages()
    expect(names.filter(name => !tree.has(name))).toEqual([])
  })

  it('keeps complete output in the Host\'s own folder, on the base bundle\'s rows (hc#2975)', () => {
    const base = readFileSync(`${PACKAGES}bundle/base/cordis.patch.yml`, 'utf8')
    const overlay = load(text, { schema: entryListSchema }) as { id?: string; config?: Record<string, unknown> }[]
    for (const [id, field] of [['subprocess', 'outputDirectory'], ['spill-local', 'root']] as const) {
      expect(rows(load(base, { schema: entryListSchema })).filter(row => row.id === id)).toHaveLength(1)
      const [row] = overlay.filter(entry => entry.id === id)
      expect(JSON.stringify(row?.config?.[field])).toContain("dshHomePath('cache', ")
    }
  })

  it('mounts none of the packages released on their own (harness-control#2443 S6)', () => {
    // Their own bundle patches mount them, under these ids; an overlay row too would mount them twice.
    // S6b: the organization-admin plugin and the UI kit its client requires.
    const released = ['workain-session-outcome', 'workain-instructions', 'workain-prompt-dryrun', 'preset-workain-ai-analyst', 'workain-org-admin', 'ui-kit']
    const ids = rows(load(text, { schema: entryListSchema })).map(row => row.id)
    expect(ids.filter(id => released.includes(id))).toEqual([])
    expect(names.filter(name => /dsh-workain-(session-outcome|instructions|prompt-dryrun|org-admin)$|^@workain\/ui-kit$/.test(name))).toEqual([])
  })

  it('carries none of them in the build tree either (harness-control#2443 S6b)', () => {
    // dsh resolves a bundle from its installation before the profile, so a tree copy would shadow the release.
    const pinned = JSON.parse(readFileSync(PLUGINS_JSON, 'utf8')) as { tree?: { name: string }[] }
    expect((pinned.tree ?? []).map(entry => entry.name)).toEqual([])
  })

  it('the scan copy refuses what harness-control refuses', () => {
    // The exact dev failure: an unquoted display-name key under a preset row.
    expect(hcNames('      config:\n        name: AI-аналитик\n').filter(name => !HC_ROLES_PACKAGE.test(name))).toEqual(['AI-аналитик'])
    expect(hcNames('    - id: x\n      name: \'@deepseek-ai/dsh-x\'\n')).toEqual(['@deepseek-ai/dsh-x'])
  })
})
