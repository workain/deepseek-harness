/**
 * Workspace-root containment for the file-reading actions granted to organization members
 * (harness-control#2270). Runs against a REAL directory tree laid out like a Host's DSH_HOME, so the
 * symlink cases are resolved by the real `fs.realpathSync`, not by a fake.
 *
 *   home/.workain/identity.key   the assertion signing key
 *   home/.credentials.yaml       provider credentials
 *   home/ws/                     the session's workspace root
 *   home/ws/notes.md, home/ws/docs/a.md
 *   home/ws/key-link   -> ../.workain/identity.key   (symlink escape to a file)
 *   home/ws/etc-link   -> /etc                       (symlink escape to a directory)
 *   home/ws/inner-link -> docs                       (symlink that stays inside)
 *   home/ws-evil/x     a sibling whose name starts with the root's name
 *   home/.workain/sub/                               (a directory outside the root)
 *   home/ws/out-link   -> ../.workain/sub           (ROAST R1 B2: `out-link/../identity.key`)
 *   home/ws/a/up       -> ..                         (ROAST R1 B3: points INSIDE the root)
 *   home/ws/f.md
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import * as Tenancy from '@deepseek-ai/dsh-experimental-tenancy'
import type { TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy/types'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { containedIn, fileCallContained, hostTarget } from '../src/files.ts'
import { expandHomePrefix, resolveLocalTarget } from '../../../fs/fs-local/src/fsio.ts'
import { orgBindings } from '../src/index.ts'

let home: string
let ws: string
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'hc2270-files-'))
  ws = join(home, 'ws')
  mkdirSync(join(home, '.workain'))
  writeFileSync(join(home, '.workain', 'identity.key'), 'secret')
  writeFileSync(join(home, '.credentials.yaml'), 'secret')
  mkdirSync(join(ws, 'docs'), { recursive: true })
  writeFileSync(join(ws, 'notes.md'), 'ok')
  writeFileSync(join(ws, 'docs', 'a.md'), 'ok')
  symlinkSync('../.workain/identity.key', join(ws, 'key-link'))
  symlinkSync('/etc', join(ws, 'etc-link'))
  symlinkSync('docs', join(ws, 'inner-link'))
  mkdirSync(join(home, 'ws-evil'))
  writeFileSync(join(home, 'ws-evil', 'x'), 'secret')
  mkdirSync(join(home, '.workain', 'sub'))
  symlinkSync('../.workain/sub', join(ws, 'out-link'))
  mkdirSync(join(ws, 'a'))
  symlinkSync('..', join(ws, 'a', 'up'))
  writeFileSync(join(ws, 'f.md'), 'ok')
  // `~` expands to the Host user's home; point it at the fixture so `~/...` reaches the canary key.
  savedHome = process.env.HOME
  process.env.HOME = home
})
let savedHome: string | undefined
afterAll(() => {
  process.env.HOME = savedHome
  rmSync(home, { recursive: true, force: true })
})

/** Every escape the review asked for, by path argument. */
function escapes(): readonly string[] {
  return [
    join(home, '.workain', 'identity.key'),
    join(home, '.credentials.yaml'),
    '/etc/passwd',
    '/etc',
    '../.workain/identity.key',
    '../.credentials.yaml',
    'docs/../../.credentials.yaml',
    join(ws, '..', '.credentials.yaml'),
    'key-link',
    join(ws, 'key-link'),
    'etc-link/passwd',
    'etc-link',
    join(home, 'ws-evil', 'x'),
    '../ws-evil/x',
    'file:///etc/passwd',
    'docs\\..\\..\\.credentials.yaml',
    'notes.md\0',
    '/',
  ]
}

describe('containedIn', () => {
  it('admits the root itself (the Files panel sends the absolute cwd) and paths below it', () => {
    for (const path of [ws, `${ws}/`, '.', 'notes.md', 'docs', 'docs/a.md', join(ws, 'docs', 'a.md'), 'inner-link/a.md', 'not-yet-created.md', 'new-dir/new.md']) {
      expect(containedIn(ws, path), path).toBe(true)
    }
  })

  it('refuses the signing key, the credentials, /etc, ../ and every symlink escape', () => {
    for (const path of escapes()) expect(containedIn(ws, path), path).toBe(false)
  })

  it('refuses everything when the root is missing or relative, instead of widening to an ancestor', () => {
    expect(containedIn(join(home, 'missing-root'), 'x')).toBe(false)
    expect(containedIn(join(home, 'missing-root'), join(home, '.credentials.yaml'))).toBe(false)
    expect(containedIn('ws', 'notes.md')).toBe(false)
  })

  it('refuses a path that is not a string, or is empty', () => {
    for (const path of [undefined, null, 1, {}, ['notes.md'], '', '  ']) expect(containedIn(ws, path)).toBe(false)
  })
})

// ROAST R1 on #52: three escapes the first version ALLOWED, each reaching the canary identity.key.
describe('ROAST R1 canaries', () => {
  it('B1: a leading `~` is refused (the Host expands it to the home directory)', () => {
    for (const path of ['~/.workain/identity.key', '~/.credentials.yaml', '~', '~/ws/notes.md', '~/missing']) {
      expect(containedIn(ws, path), path).toBe(false)
      expect(fileCallContained('workspaceFiles/read', { path }, ws), path).toBe(false)
      expect(fileCallContained('workspaceFiles/readBytes', { path: 'notes.md', options: { baseFile: path } }, ws), path).toBe(false)
    }
  })

  it('B2: `link/..` is refused (the Host resolves `..` physically through the symlink)', () => {
    for (const path of ['out-link/../identity.key', `${ws}/out-link/../identity.key`, 'etc-link/../etc/passwd', 'docs/../notes.md']) {
      expect(containedIn(ws, path), path).toBe(false)
      expect(fileCallContained('workspaceFiles/stat', { path }, ws), path).toBe(false)
    }
  })

  it('B3: readBytes joins onto the REAL base, so an in-root symlink to an ancestor cannot climb out', () => {
    const call = (path: string, baseFile: string) => fileCallContained('workspaceFiles/readBytes', { path, options: { baseFile } }, ws)
    expect(call('../.workain/identity.key', 'a/up/f.md')).toBe(false)
    expect(call('../.credentials.yaml', 'a/up/f.md')).toBe(false)
    // The legitimate shapes of the same call still pass: the real base is ws/f.md.
    expect(call('notes.md', 'a/up/f.md')).toBe(true)
    expect(call('docs/a.md', 'a/up/f.md')).toBe(true)
  })
})

describe('parity with fs-local\'s own resolution', () => {
  // Every spelling the check resolves must land where the Host's resolver lands. A divergence in a
  // future fs-local (a new expansion, a different `..` rule) fails here instead of opening an escape.
  const corpus = [
    'notes.md', 'docs/a.md', 'docs', '.', 'missing.md', 'new-dir/new.md', 'inner-link/a.md', 'key-link', 'etc-link',
    'etc-link/passwd', 'out-link/../identity.key', 'a/up/f.md', 'a/up/a/up/notes.md', 'docs/../notes.md',
    '../.credentials.yaml', '~/.workain/identity.key', '~/missing', '~',
  ]
  it('hostTarget matches resolveLocalTarget(cwd, expandHomePrefix(path)).targetKey', async () => {
    for (const path of corpus) {
      const expected = await resolveLocalTarget(ws, expandHomePrefix(path)).then(target => String(target.targetKey), () => undefined)
      expect(hostTarget(ws, path), path).toBe(expected)
    }
    // Concatenated, not path.join: join would collapse `..` lexically, the very spelling under test.
    for (const path of corpus.filter(path => !path.startsWith('~')).map(path => `${ws}/${path}`)) {
      const expected = await resolveLocalTarget(ws, path).then(target => String(target.targetKey), () => undefined)
      expect(hostTarget(ws, path), path).toBe(expected)
    }
  })
})

describe('fileCallContained, by action and wire argument', () => {
  const single = ['workspaceFiles/changes', 'workspaceFiles/list', 'workspaceFiles/read', 'workspaceFiles/stat', 'officeKit/render']

  it('checks `path` for every single-path action', () => {
    for (const action of single) {
      expect(fileCallContained(action, { workspaceFileScopeId: 's', path: ws }, ws), action).toBe(true)
      expect(fileCallContained(action, { workspaceFileScopeId: 's', path: 'docs/a.md' }, ws), action).toBe(true)
      for (const path of escapes()) expect(fileCallContained(action, { workspaceFileScopeId: 's', path }, ws), `${action} ${path}`).toBe(false)
    }
  })

  it('checks readBytes `path`, its `options.baseFile`, and the path joined onto the base', () => {
    const call = (path: unknown, options: Record<string, unknown> = {}) =>
      fileCallContained('workspaceFiles/readBytes', { workspaceFileScopeId: 's', path, options }, ws)
    expect(call('docs/a.md')).toBe(true)
    expect(call('a.md', { baseFile: 'docs/a.md' })).toBe(true)
    expect(call('../notes.md', { baseFile: 'docs/a.md' })).toBe(true)
    for (const path of escapes()) expect(call(path), path).toBe(false)
    expect(call('../../.credentials.yaml', { baseFile: 'docs/a.md' })).toBe(false)
    expect(call('../.workain/identity.key', { baseFile: 'notes.md' })).toBe(false)
    expect(call('identity.key', { baseFile: join(home, '.workain', 'x.md') })).toBe(false)
    expect(call('passwd', { baseFile: 'etc-link/hosts' })).toBe(false)
    expect(call('/etc/passwd', { baseFile: 'notes.md' })).toBe(false)
  })

  it('checks every search `request.excludedPaths` entry', () => {
    const call = (request: unknown) => fileCallContained('workspaceFiles/search', { workspaceFileScopeId: 's', request }, ws)
    expect(call({ query: 'a', includeHidden: false })).toBe(true)
    expect(call({ query: 'a', excludedPaths: ['node_modules', 'docs'], includeHidden: false })).toBe(true)
    expect(call({ query: 'a', excludedPaths: ['docs', '/etc'], includeHidden: false })).toBe(false)
    expect(call({ query: 'a', excludedPaths: ['../.workain'], includeHidden: false })).toBe(false)
    expect(call({ query: 'a', excludedPaths: 'docs', includeHidden: false })).toBe(false)
  })

  it('refuses without a root, without arguments, and for an action it does not know', () => {
    expect(fileCallContained('workspaceFiles/read', { path: 'notes.md' }, undefined)).toBe(false)
    expect(fileCallContained('workspaceFiles/read', undefined, ws)).toBe(false)
    expect(fileCallContained('workspaceFiles/write', { path: 'notes.md' }, ws)).toBe(false)
  })
})

// The same checks through the real remoteAccess.decide(), with org-scope's bindings contributed to
// tenancy exactly as `apply()` registers them.
const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: 't1', subjectId: 's1', roles: ['tenant-member'] }
const ADMIN: TenantPrincipal = { ...MEMBER, subjectId: 's2', roles: ['tenant-admin'] }
const VIEWER: TenantPrincipal = { ...MEMBER, subjectId: 's3', roles: [] }

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

async function host(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(Tenancy)
  ctx.tenantScope.put({ tenantId: 't1', sessionIds: ['in-ws', 'no-ws'], workspaceIds: ['w1'], roles: {}, fetchedAtMs: Date.now() })
  ctx.tenantBindings.register(principal => orgBindings(principal, ctx.tenantScope.sessionIds(principal.tenantId), id => (id === 'in-ws' ? ws : undefined)))
  return ctx
}

function decide(ctx: Context, principal: TenantPrincipal, action: string, args: Record<string, unknown>, session = 'in-ws') {
  return ctx.remoteAccess.decide({ principal, action: action as never, resources: [{ kind: 'session', id: session }] as never, args })
}

describe('file actions through decide()', () => {
  it('allows members and admins to read inside the workspace (the Files panel\'s changes/list on the cwd)', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN]) {
      expect(decide(ctx, principal, 'workspaceFiles/changes', { workspaceFileScopeId: 'in-ws', path: ws })).toEqual({ kind: 'allow' })
      expect(decide(ctx, principal, 'workspaceFiles/list', { workspaceFileScopeId: 'in-ws', path: ws })).toEqual({ kind: 'allow' })
      expect(decide(ctx, principal, 'workspaceFiles/read', { workspaceFileScopeId: 'in-ws', path: join(ws, 'notes.md'), range: {} })).toEqual({ kind: 'allow' })
    }
  })

  it('refuses the signing key, the credentials, /etc and the symlink escapes with a named reason', async () => {
    const ctx = await host()
    for (const principal of [MEMBER, ADMIN]) {
      for (const path of [join(home, '.workain', 'identity.key'), join(home, '.credentials.yaml'), '/etc/passwd', '../.credentials.yaml', 'key-link', 'etc-link/passwd']) {
        expect(decide(ctx, principal, 'workspaceFiles/read', { workspaceFileScopeId: 'in-ws', path, range: {} }), path)
          .toEqual({ kind: 'deny', reason: 'tenant-path-outside-workspace' })
        expect(decide(ctx, principal, 'workspaceFiles/readBytes', { workspaceFileScopeId: 'in-ws', path, options: {} }).kind, path).toBe('deny')
      }
    }
  })

  it('refuses a session in no workspace, and gives a viewer no file access at all', async () => {
    const ctx = await host()
    expect(decide(ctx, MEMBER, 'workspaceFiles/list', { workspaceFileScopeId: 'no-ws', path: ws }, 'no-ws').kind).toBe('deny')
    expect(decide(ctx, VIEWER, 'workspaceFiles/list', { workspaceFileScopeId: 'in-ws', path: ws }).kind).toBe('deny')
  })
})
