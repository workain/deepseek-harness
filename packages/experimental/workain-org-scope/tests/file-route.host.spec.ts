/**
 * `/api/file` serves only files inside the organization's workspaces (harness-control#2905).
 *
 * The exact-route dispatch, the admission `apply()` registers and the production file handler run
 * together over real temporary folders: what is asserted is the response a person gets. Canary files
 * stand in for everything that must stay unread.
 *
 *   base/ws/                    a workspace of the organization
 *   base/ws/image.png, base/ws/docs/a b%20ü.txt
 *   base/ws/inside-link      -> image.png
 *   base/ws/file-link        -> ../outside/canary.txt
 *   base/ws/dir-link         -> ../outside
 *   base/ws/docs/up          -> ..
 *   base/ws/other-host/         another Host's home, inside the workspace
 *   base/outside/canary.txt
 *   base/ws-evil/canary.txt     a sibling whose name starts with the workspace's
 *   base/project/canary.txt     inside `workspaceRoots`, in no workspace
 *   base/home/canary.txt        this Host's DSH_HOME (no marker file, so only `forbidden` refuses it)
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { TenantScopeStore, type TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { SessionMediaReferences } from '../../../api/session-controller/src/media-references.ts'
import { HostConnectionService } from '../../../client/connection/src/rpc-host.ts'
import { LocalFileSystem } from '../../../fs/fs-local/src/index.ts'
import * as OrgScope from '../src/index.ts'

const ORG = '7'
const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: ORG, subjectId: '1', roles: ['tenant-member'] }
const ADMIN: TenantPrincipal = { ...MEMBER, subjectId: '2', roles: ['tenant-admin'] }
const PEOPLE = [['member', MEMBER], ['admin', ADMIN]] as const
const CANARY = 'canary: must not be served'

let base: string
let ws: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'hc2905-file-route-')))
  ws = join(base, 'ws')
  for (const directory of ['ws/docs', 'ws/other-host/.workain', 'outside', 'ws-evil', 'project', 'home']) mkdirSync(join(base, directory), { recursive: true })
  writeFileSync(join(ws, 'image.png'), 'image')
  writeFileSync(join(ws, 'docs', 'a b%20ü.txt'), 'named')
  // The marker of a Host's home; its content is irrelevant here.
  writeFileSync(join(ws, 'other-host', '.workain', 'identity.key'), CANARY)
  for (const file of ['ws/other-host/canary.txt', 'outside/canary.txt', 'ws-evil/canary.txt', 'project/canary.txt', 'home/canary.txt']) writeFileSync(join(base, file), CANARY)
  symlinkSync('image.png', join(ws, 'inside-link'))
  symlinkSync('../outside/canary.txt', join(ws, 'file-link'))
  symlinkSync('../outside', join(ws, 'dir-link'))
  symlinkSync('..', join(ws, 'docs', 'up'))
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

const contexts: Context[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

/** A Host with the production dispatch, admission and file handler, whose only workspaces are `roots`. */
async function host(roots: readonly string[] = [ws]) {
  vi.stubEnv('DSH_HOME', join(base, 'home'))
  const ctx = new Context()
  contexts.push(ctx)
  const store = new TenantScopeStore(30_000)
  ctx.provide('tenantScope', store)
  ctx.provide('tenantBindings', { register: () => () => {} } as never)
  ctx.provide('workainIdentity', { organizationId: ORG } as never)
  ctx.provide('workspaceRegistry', { list: () => roots.map((path, index) => ({ id: `w${index}`, path, sessionIds: ['s1'] })) } as never)
  ctx.provide('attachments', { imageLimits: { maxImageBytes: 1024 } } as never)
  const connection = new HostConnectionService(ctx, [], {} as never)
  await ctx.plugin(LocalFileSystem, { cwd: base }).await()
  await ctx.plugin(SessionMediaReferences).await()
  await ctx.plugin(OrgScope, { refreshMs: 10_000, workspaceRoots: [join(base, 'project')], listPreparedSessions: false }).await()
  await vi.waitFor(() => { expect(store.isFresh(ORG, Date.now())).toBe(true) })
  const shared = connection.createSharedFetchHandler('/api')
  const raw = (principal: TenantPrincipal, query: string, method = 'GET') =>
    shared.fetch(new Request(`http://dsh.internal/api/file${query}`, { method }), { principal } as PeerScope)
  /** Request a path and follow its version redirect, as an image element does. */
  const read = async (principal: TenantPrincipal, path: string, method = 'GET') => {
    const query = `?path=${encodeURIComponent(path)}`
    const first = await raw(principal, query, method)
    const location = first.headers.get('location')
    return location === null ? first : raw(principal, location, method)
  }
  return { raw, read, store }
}

describe('/api/file inside a workspace', () => {
  it('serves files to members and admins, through the version redirect, by any encoding of the name', async () => {
    const { read } = await host()
    for (const [who, principal] of PEOPLE) {
      for (const [path, content] of [['image.png', 'image'], ['docs/a b%20ü.txt', 'named'], ['inside-link', 'image'], ['docs/up/image.png', 'image']] as const) {
        const response = await read(principal, join(ws, path))
        expect({ who, path, status: response.status, body: await response.text() }).toEqual({ who, path, status: 200, body: content })
      }
      const head = await read(principal, join(ws, 'image.png'), 'HEAD')
      expect({ who, status: head.status, length: head.headers.get('content-length') }).toEqual({ who, status: 200, length: '5' })
    }
  })

  it('leaves a missing file to the handler', async () => {
    const { read } = await host()
    expect((await read(MEMBER, join(ws, 'not-there.png'))).status).toBe(404)
  })
})

describe('/api/file anywhere else', () => {
  // The workspace is `base/ws`; in the `wide` cases it is `base` itself, so that only the Host-home rules can refuse.
  it.each([
    ['a file outside', false, 'outside/canary.txt'],
    ['a missing file outside', false, 'outside/missing.txt'],
    ['a sibling with the same name prefix', false, 'ws-evil/canary.txt'],
    ['a file in workspaceRoots but in no workspace', false, 'project/canary.txt'],
    ['a symlink to a file outside', false, 'ws/file-link'],
    ['a symlink to a directory outside', false, 'ws/dir-link/canary.txt'],
    ['.. out of the workspace', false, 'ws/../outside/canary.txt'],
    ['.. through a symlink', false, 'ws/dir-link/../outside/canary.txt'],
    ['another Host\'s home in the workspace', false, 'ws/other-host/canary.txt'],
    ['another Host\'s home under a wide workspace', true, 'ws/other-host/canary.txt'],
    ['this Host\'s home under a wide workspace', true, 'home/canary.txt'],
    ['a ~ spelling', false, '~/canary.txt'],
    ['a relative path', false, './ws/image.png'],
  ])('refuses members and admins %s, for GET and HEAD', async (_name, wide, path) => {
    const { raw } = await host([wide ? base : ws])
    // Plain concatenation: `join` would collapse the `..` under test.
    const query = `?path=${encodeURIComponent(/^[~.]/u.test(path) ? path : `${base}/${path}`)}`
    for (const [who, principal] of PEOPLE) {
      for (const method of ['GET', 'HEAD']) {
        const response = await raw(principal, query, method)
        expect({ who, method, status: response.status, location: response.headers.get('location') }).toEqual({ who, method, status: 403, location: null })
        expect(await response.text()).not.toContain(CANARY)
      }
    }
  })

  it('decides the versioned address again: a version obtained elsewhere opens nothing', async () => {
    const { raw } = await host()
    // The address the handler redirects to when the check does not stand in front of it.
    const outside = join(base, 'outside')
    const permitted = await host([outside])
    const versioned = (await permitted.raw(MEMBER, `?path=${encodeURIComponent(join(outside, 'canary.txt'))}`)).headers.get('location')
    expect(versioned).toMatch(/[?&]v=/u)
    expect(await (await permitted.raw(MEMBER, versioned!)).text()).toBe(CANARY)
    for (const [, principal] of PEOPLE) expect((await raw(principal, versioned!)).status).toBe(403)
  })

  it('refuses a missing, empty or repeated path, in either order', async () => {
    const { raw } = await host()
    const inside = `path=${encodeURIComponent(join(ws, 'image.png'))}`
    const outside = `path=${encodeURIComponent(join(base, 'outside', 'canary.txt'))}`
    for (const [who, principal] of PEOPLE) {
      for (const query of ['', '?path=', `?${inside}&${outside}`, `?${outside}&${inside}`, `?${inside}&p%61th=${encodeURIComponent(join(base, 'outside', 'canary.txt'))}`]) {
        expect({ who, query, status: (await raw(principal, query)).status }).toEqual({ who, query, status: 403 })
      }
      expect((await raw(principal, `?${inside}`)).status).toBe(302)
    }
  })

  it('refuses a file inside a workspace without a fresh projection, a role, or this organization', async () => {
    const { raw, store } = await host()
    const query = `?path=${encodeURIComponent(join(ws, 'image.png'))}`
    expect((await raw({ ...MEMBER, roles: ['tenant-viewer'] }, query)).status).toBe(403)
    expect((await raw({ ...ADMIN, tenantId: '8' }, query)).status).toBe(403)
    expect((await raw(MEMBER, query)).status).toBe(302)
    store.put({ tenantId: ORG, sessionIds: ['s1'], workspaceIds: ['w0'], roles: {}, fetchedAtMs: Date.now() - 60_000 })
    expect((await raw(MEMBER, query)).status).toBe(403)
    expect((await raw(ADMIN, query)).status).toBe(403)
  })
})
