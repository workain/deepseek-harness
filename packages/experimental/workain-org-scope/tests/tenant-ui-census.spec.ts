/**
 * Census of the namespaces the dsh web UI calls in daily use (harness-control#2270 class sweep).
 * Every `@Remote` endpoint in them is decided for tenants exactly once: granted by a tenancy or
 * organization role, or refused in ORG_TENANT_UI_REFUSED with a reason. A new endpoint fails this
 * test until someone decides it. This is the check that would have caught session/create and
 * workspaceFiles/changes being undecided.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { TENANT_ROLES } from '@deepseek-ai/dsh-experimental-tenancy'
import { describe, expect, it } from 'vitest'
import {
  ORG_ADMIN_CONTAINED_PATH_ROLE,
  ORG_ADMIN_FULL_GLOBAL_ROLE,
  ORG_ADMIN_FULL_SESSION_ROLE,
  ORG_ADMIN_FULL_WORKSPACE_ROLE,
  ORG_ADMIN_HOST_ROLE,
  ORG_ADMIN_PLUGIN_ROLE,
  ORG_ADMIN_SESSION_ROLE,
  ORG_MEMBER_FILES_ROLE,
  ORG_MEMBER_PLUGIN_ROLE,
  ORG_MEMBER_PLUGIN_SESSION_ROLE,
  ORG_MEMBER_SESSION_ROLE,
  ORG_SCHEDULE_WRITE_ROLE,
  ORG_TENANT_UI_REFUSED,
} from '../src/roles.ts'

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

const CENSUS: readonly { readonly namespace: string; readonly file: string }[] = [
  { namespace: 'session', file: 'packages/api/session-controller/src/index.ts' },
  { namespace: 'workspace', file: 'packages/api/workspace-controller/src/index.ts' },
  { namespace: 'workspaceFiles', file: 'packages/api/workspace-files/src/index.ts' },
  { namespace: 'officeKit', file: 'packages/document/office-kit/src/index.ts' },
  { namespace: 'fileUploads', file: 'packages/client/file-upload/src/index.ts' },
  { namespace: 'userQuestions', file: 'packages/interaction/user-questions/src/index.ts' },
  { namespace: 'goals', file: 'packages/goal/goal/src/index.ts' },
  { namespace: 'messageFeedback', file: 'packages/feedback/message-feedback/src/index.ts' },
  { namespace: 'sessionFeedback', file: 'packages/feedback/command-feedback/src/index.ts' },
  { namespace: 'commands', file: 'packages/interaction/commands/src/index.ts' },
  { namespace: 'agentPresets', file: 'packages/preset/agent-preset-registry/src/index.ts' },
  { namespace: 'agentTeams', file: 'packages/team/agent-team/src/index.ts' },
  { namespace: 'subagents', file: 'packages/subagent/subagent/src/index.ts' },
]

/** Endpoint names of the `@Remote` methods in one file: a string or `name:` rename, else the member. */
export function remoteEndpoints(source: string): string[] {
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
    const renamed = /^\s*\(\s*'([^']+)'/.exec(argument) ?? /\bname:\s*'([^']+)'/.exec(argument)
    const member = /^\s*(?:public\s+)?(?:async\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/.exec(lines[index]!)
    if (renamed === null && member === null) throw new Error(`cannot read the member after @Remote: ${lines[index]}`)
    endpoints.push(renamed?.[1] ?? member![1]!)
  }
  return endpoints
}

const ROLES = [
  ...TENANT_ROLES,
  ORG_MEMBER_SESSION_ROLE,
  ORG_MEMBER_FILES_ROLE,
  ORG_MEMBER_PLUGIN_ROLE,
  ORG_SCHEDULE_WRITE_ROLE,
  ORG_MEMBER_PLUGIN_SESSION_ROLE,
  ORG_ADMIN_HOST_ROLE,
  ORG_ADMIN_PLUGIN_ROLE,
  ORG_ADMIN_SESSION_ROLE,
  ORG_ADMIN_FULL_GLOBAL_ROLE,
  ORG_ADMIN_FULL_SESSION_ROLE,
  ORG_ADMIN_FULL_WORKSPACE_ROLE,
  ORG_ADMIN_CONTAINED_PATH_ROLE,
]
const granted = new Set<string>(ROLES.flatMap(role => [...role.actions]))
const refused = new Set<string>(Object.keys(ORG_TENANT_UI_REFUSED))
const censused = CENSUS.flatMap(({ namespace, file }) =>
  remoteEndpoints(readFileSync(`${ROOT}${file}`, 'utf8')).map(method => `${namespace}/${method}`))

describe('tenant web-UI census', () => {
  it('reads endpoints from every censused file', () => {
    for (const { namespace } of CENSUS) expect(censused.some(action => action.startsWith(`${namespace}/`)), namespace).toBe(true)
  })

  it('decides every censused endpoint exactly once', () => {
    expect(censused.filter(action => !granted.has(action) && !refused.has(action))).toEqual([])
    expect(censused.filter(action => granted.has(action) && refused.has(action))).toEqual([])
  })

  it('refuses nothing the censused files do not declare', () => {
    const declared = new Set(censused)
    expect([...refused].filter(action => !declared.has(action))).toEqual([])
  })

  it('fails when a new endpoint appears', () => {
    const extended = `${readFileSync(`${ROOT}${CENSUS[2]!.file}`, 'utf8')}\n  @Remote\n  write(): void {}\n`
    const actions = remoteEndpoints(extended).map(method => `workspaceFiles/${method}`)
    expect(actions.filter(action => !granted.has(action) && !refused.has(action))).toEqual(['workspaceFiles/write'])
  })

  it('reads `name:` renames, as subagents declares them', () => {
    expect(remoteEndpoints("  @Remote({ name: 'prompt', resources: { session: request => request.childSessionId } })\n  async prompt(request: R): Promise<void> {}"))
      .toEqual(['prompt'])
  })
})
