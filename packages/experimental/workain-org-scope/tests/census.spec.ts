/**
 * Census of the Host-admin namespaces: every `@Remote` action in the files that own plugins,
 * settings, credentials, dynamic plugins and the Host owner's account is decided exactly once,
 * either granted by `workain:org-admin-host` or refused with a reason. A new action in any of these
 * files fails this test until someone decides it in `src/roles.ts`.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ORG_ADMIN_HOST_REFUSED, ORG_ADMIN_HOST_ROLE, ORG_ADMIN_SESSION_ROLE } from '../src/roles.ts'

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

/** Wire namespace of each censused service, with the file declaring its Remote methods. */
const CENSUS: readonly { readonly namespace: string; readonly file: string }[] = [
  { namespace: 'pluginManager', file: 'packages/boot/plugin-manager/src/index.ts' },
  { namespace: 'pluginMarket', file: 'packages/boot/plugin-market/src/index.ts' },
  { namespace: 'pluginInventory', file: 'packages/host/plugin-inventory/src/index.ts' },
  { namespace: 'pluginRecommendations', file: 'packages/experimental/plugin-recommendations/src/index.ts' },
  { namespace: 'pluginRegistryProbe', file: 'packages/client/ui-plugin-manager/src/index.ts' },
  { namespace: 'settings', file: 'packages/api/settings-controller/src/index.ts' },
  { namespace: 'credentials', file: 'packages/api/settings-controller/src/credentials.ts' },
  { namespace: 'dynamicCordisRunner', file: 'packages/extensions/cordis-host-runner/src/index.ts' },
  { namespace: 'account', file: 'packages/credentials/deepseek-account/src/index.ts' },
]

/**
 * Endpoint names of the `@Remote` methods declared in one source file: the decorator's string
 * argument when it renames the endpoint, else the decorated member's name.
 */
function remoteEndpoints(source: string): string[] {
  const lines = source.split('\n')
  const endpoints: string[] = []
  for (let index = 0; index < lines.length; index++) {
    const decorator = /^\s*@Remote\b(.*)$/.exec(lines[index]!)
    if (decorator === null) continue
    let argument = decorator[1]!
    let depth = (argument.match(/\(/g) ?? []).length - (argument.match(/\)/g) ?? []).length
    while (depth > 0) {
      index++
      argument += lines[index]!
      depth += (lines[index]!.match(/\(/g) ?? []).length - (lines[index]!.match(/\)/g) ?? []).length
    }
    index++
    while (/^\s*@/.test(lines[index]!)) index++
    // `name:` renames too (`@Remote({ name: 'watch', ... })`): without it the census listed the member
    // `account/watchState` and never saw the real endpoint `account/watch` (harness-control#2270).
    const renamed = /^\s*\(\s*'([^']+)'/.exec(argument) ?? /\bname:\s*'([^']+)'/.exec(argument)
    const member = /^\s*(?:public\s+)?(?:async\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/.exec(lines[index]!)
    if (renamed === null && member === null) throw new Error(`cannot read the member after @Remote: ${lines[index]}`)
    endpoints.push(renamed?.[1] ?? member![1]!)
  }
  return endpoints
}

const granted = new Set<string>(ORG_ADMIN_HOST_ROLE.actions)
const refused = new Set<string>(Object.keys(ORG_ADMIN_HOST_REFUSED))
const censused = CENSUS.flatMap(({ namespace, file }) =>
  remoteEndpoints(readFileSync(`${ROOT}${file}`, 'utf8')).map(method => `${namespace}/${method}`))

describe('workain:org-admin-host census', () => {
  it('reads Remote endpoints from every censused file', () => {
    for (const { namespace } of CENSUS) expect(censused.some(action => action.startsWith(`${namespace}/`)), namespace).toBe(true)
  })

  it('decides every censused action exactly once', () => {
    const undecided = censused.filter(action => !granted.has(action) && !refused.has(action))
    const both = censused.filter(action => granted.has(action) && refused.has(action))
    expect(undecided).toEqual([])
    expect(both).toEqual([])
  })

  it('names no action that the censused files do not declare', () => {
    const declared = new Set(censused)
    expect([...granted, ...refused].filter(action => !declared.has(action))).toEqual([])
    expect(ORG_ADMIN_SESSION_ROLE.actions.every(action => action.startsWith('dynamicCordisRunner/'))).toBe(true)
  })

  it('fails when a new action appears', () => {
    const extended = `${readFileSync(`${ROOT}${CENSUS[5]!.file}`, 'utf8')}\n  @Remote\n  exportAll(): void {}\n`
    const actions = remoteEndpoints(extended).map(method => `settings/${method}`)
    expect(actions.filter(action => !granted.has(action) && !refused.has(action))).toEqual(['settings/exportAll'])
  })

  it('reads renamed endpoints and multi-line decorators', () => {
    expect(remoteEndpoints([
      '  @Remote(\'attachment\')',
      '  read(request: Request): void {}',
      '  @Remote({',
      '    mode: \'stream\',',
      '  })',
      '  async *follow(signal: AbortSignal): AsyncIterable<number> {}',
    ].join('\n'))).toEqual(['attachment', 'follow'])
  })
})
