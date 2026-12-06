/** Children and branch pick (harness-control#2263 W1.4/W1.5): child modes, the foreign-tree rule, start choices and the start route. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { agent, harness, repos, sh } from './helpers.ts'
import { startRoute } from '../trees/route.ts'
import { defaultChildMode, parseConfig, resolveSettings } from '../trees/settings.ts'

type Harness = ReturnType<typeof harness>

const workspaceDirOf = (tree: string) => dirname(dirname(tree))
const registryOf = async (tree: string) => JSON.parse(await readFile(join(workspaceDirOf(tree), 'registry.json'), 'utf8'))
const subagent = (id: string, cwd: string, parent: string) => ({ session: { id, header: { cwd, parentSession: parent } } })
const commitIn = (tree: string, file: string) => {
  sh(tree, 'add', file)
  sh(tree, 'commit', '--quiet', '-m', `add ${file}`)
  return sh(tree, 'rev-parse', 'HEAD')
}
const childTree = async (h: Harness, parent: { session: unknown }, args: object) => JSON.parse(await h.tools.get('child_tree').execute(args, { agent: parent }))

/** A session `p` in its own tree with one local commit on top of fresh main. */
async function parentWithCommit(t: Parameters<typeof repos>[0], raw: object, ids: string[] = ['p']) {
  const r = await repos(t)
  const h = harness(raw, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ids }] })
  const parent = agent('p', r.canonical)
  await h.step(parent, 'parent work')
  const tree = h.cwd.get(parent.session)!
  await writeFile(join(tree, 'p.txt'), 'parent\n')
  const head = commitIn(tree, 'p.txt')
  return { r, h, parent, tree, head }
}

test('children: stacked gets its own tree and branch from the parent\'s committed tip; only the parent\'s next child can claim it', async t => {
  const { r, h, parent, tree, head } = await parentWithCommit(t, { level: 'L3' }, ['p', 'other'])
  const before = r.snapshot()
  const prepared = await childTree(h, parent, { mode: 'stacked' })
  assert.equal(prepared.mode, 'stacked')
  assert.notEqual(prepared.cwd, tree)
  const parentBranch = sh(tree, 'branch', '--show-current')
  assert.match(prepared.branch, new RegExp(`^${parentBranch}--[0-9a-f]{8}$`))
  assert.equal(sh(prepared.cwd, 'rev-parse', 'HEAD'), head, 'the child starts at the parent\'s commit')
  assert.equal(sh(prepared.cwd, 'branch', '--show-current'), prepared.branch)

  await assert.rejects(h.step(subagent('stranger', prepared.cwd, 'other')), /reserved for a child of session p/)
  const child = subagent('c1', prepared.cwd, 'p')
  assert.equal(await h.step(child), true)
  assert.deepEqual(h.confinedTo.at(-1), ['c1', prepared.cwd])
  const record = (await registryOf(tree)).trees.c1
  assert.equal(record.mode, 'stacked'); assert.equal(record.reservedFor, null); assert.equal(record.parentSessionId, 'p')
  assert.equal(Object.keys((await registryOf(tree)).trees).filter(key => key.startsWith('reserved-')).length, 0, 'the reservation is re-keyed to the child')
  await assert.rejects(h.step(subagent('c2', prepared.cwd, 'p')), /in the tree of session c1/, 'a claimed tree is the child\'s own')

  await writeFile(join(tree, 'dirty.txt'), 'not committed\n')
  await assert.rejects(childTree(h, parent, { mode: 'stacked' }), /Commit first/)
  assert.equal(r.snapshot(), before, 'the shared checkout is untouched')
})

test('children: fresh starts from fresh origin/main with a branch named from the task; share returns the parent\'s tree', async t => {
  const { r, h, parent, tree } = await parentWithCommit(t, { level: 'L3' })
  const fresh = await childTree(h, parent, { mode: 'fresh', task: 'Fix login timeout' })
  assert.equal(sh(fresh.cwd, 'rev-parse', 'HEAD'), r.fresh)
  assert.equal(fresh.branch, 'dsh/fix-login-timeout')
  const shared = await childTree(h, parent, { mode: 'share' })
  assert.equal(shared.cwd, tree)
  assert.equal(await h.step(subagent('s1', shared.cwd, 'p')), true)
  assert.deepEqual(h.confinedTo.at(-1), ['s1', tree])
})

test('children: read_only gets a detached copy of the parent\'s commit and its write root is an empty Host directory', async t => {
  const { h, parent, tree, head } = await parentWithCommit(t, { level: 'L3' })
  await writeFile(join(tree, 'wip.txt'), 'uncommitted work is not copied\n')
  const prepared = await childTree(h, parent, { mode: 'read_only' })
  assert.equal(prepared.branch, null)
  assert.equal(sh(prepared.cwd, 'rev-parse', 'HEAD'), head)
  assert.equal(sh(prepared.cwd, 'branch', '--show-current'), '', 'detached')
  await assert.rejects(lstat(join(prepared.cwd, 'wip.txt')), { code: 'ENOENT' })
  const child = subagent('ro', prepared.cwd, 'p')
  assert.equal(await h.step(child), true)
  const [id, root] = h.confinedTo.at(-1)!
  assert.equal(id, 'ro')
  assert.equal(root, join(workspaceDirOf(tree), 'readonly', 'ro'), 'writes reach only an empty directory beside trees/')
  assert.ok(!root.startsWith(prepared.cwd))
  await assert.rejects(h.tools.get('child_tree').execute({ mode: 'share' }, { agent: child }), /read-only session/)
})

test('children: a subagent without a prepared tree gets the default mode: stacked at L4, the only allowed mode when narrowed', async t => {
  const { h, parent, tree, head } = await parentWithCommit(t, { level: 'L4' })
  await h.step(parent)
  const child = subagent('auto-1', join(tree), 'p')
  assert.equal(await h.step(child), true)
  const moved = h.cwd.get(child.session)!
  assert.notEqual(moved, tree, 'the child moved into its own tree')
  assert.equal(sh(moved, 'rev-parse', 'HEAD'), head)
  assert.match(sh(moved, 'branch', '--show-current'), /--auto1$/)
  assert.deepEqual(h.confinedTo.at(-1), ['auto-1', moved])

  const narrowed = await parentWithCommit(t, { level: 'L3', workspaces: { ws1: { children: { allowed: ['read_only'] } } } })
  await assert.rejects(childTree(narrowed.h, narrowed.parent, { mode: 'share' }), /not allowed in this workspace; allowed: read_only/)
  const reader = subagent('auto-2', narrowed.tree, 'p')
  assert.equal(await narrowed.h.step(reader), true)
  assert.equal(narrowed.h.confinedTo.at(-1)![1], join(workspaceDirOf(narrowed.tree), 'readonly', 'auto-2'))
})

test('children: a session in another session\'s tree is refused write access (ROAST R2 N1); a grandchild may share an ancestor\'s tree', async t => {
  const { h, tree } = await parentWithCommit(t, { level: 'L3' }, ['p', 'q'])
  const confined = h.confinedTo.length
  await assert.rejects(h.step(subagent('q-child', tree, 'q')), /in the tree of session p/)
  await assert.rejects(h.step(agent('q', tree)), /in the tree of session p/)
  assert.equal(h.confinedTo.length, confined, 'nothing was confined to the foreign tree')
  assert.equal(await h.step(subagent('kid', tree, 'p')), true)
  assert.equal(await h.step(subagent('grandkid', join(tree), 'kid')), true)
  assert.deepEqual(h.confinedTo.at(-1), ['grandkid', tree])
})

test('pick: an origin branch is checked out under its own name; a held branch gets a stacked branch on its committed tip', async t => {
  const r = await repos(t)
  sh(r.seed, 'checkout', '--quiet', '-b', 'feature-y')
  await writeFile(join(r.seed, 'y.txt'), 'y\n'); sh(r.seed, 'add', '.'); sh(r.seed, 'commit', '--quiet', '-m', 'Y'); sh(r.seed, 'push', '--quiet', 'origin', 'HEAD:feature-y')
  const featureY = sh(r.seed, 'rev-parse', 'HEAD')
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['a', 'b', 'c'] }] })
  h.wiring.setStartChoice('a', { kind: 'pick', branch: 'feature-y' })
  const a = agent('a', r.canonical)
  await h.step(a, 'continue the feature')
  const treeA = h.cwd.get(a.session)!
  assert.equal(sh(treeA, 'branch', '--show-current'), 'feature-y')
  assert.equal(sh(treeA, 'rev-parse', 'HEAD'), featureY)
  assert.equal((await registryOf(treeA)).trees.a.mode, 'picked')

  await writeFile(join(treeA, 'a.txt'), 'by a\n')
  const tipA = commitIn(treeA, 'a.txt')
  h.wiring.setStartChoice('b', { kind: 'pick', branch: 'feature-y' })
  const b = agent('b', r.canonical)
  await h.step(b)
  const treeB = h.cwd.get(b.session)!
  assert.equal(sh(treeB, 'branch', '--show-current'), 'feature-y--b')
  assert.equal(sh(treeB, 'rev-parse', 'HEAD'), tipA, 'starts at the holder\'s committed tip, unpushed commit included')
  assert.equal((await registryOf(treeA)).trees.b.mode, 'stacked')

  await assert.rejects(h.wiring.pool.create({ source: r.canonical, workspaceId: 'ws1', sessionId: 'c', settings: resolveSettings(parseConfig({ level: 'L3' }), 'ws1'), vars: { slug: 'x', date: '20260101' }, start: { kind: 'origin', branch: 'feature-y' } }),
    /already has a session tree/, 'the pool never gives one branch name to two trees')
  assert.throws(() => h.wiring.setStartChoice('c', { kind: 'pick', branch: '../evil' }), /component that starts with a dot/)
  const options = (await h.wiring.startOptions('c'))!
  assert.equal(options.tree, true); assert.equal(options.level, 'L3')
  assert.deepEqual(options.held.map(item => item.branch).sort(), ['feature-y', 'feature-y--b'])
  assert.ok(options.remote.includes('feature-y'), options.remoteError ?? '')
  assert.ok(!options.remote.includes('main'), 'the default branch is not offered')
  assert.deepEqual(options.choice, { kind: 'create' })
})

test('start route: options and choose', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s'] }] })
  const route = startRoute(h.wiring, new AbortController().signal)
  const post = (body: unknown) => route(new Request('http://host/api/workain-forge.trees', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  const options = await (await post({ action: 'options', sessionId: 's' })).json()
  assert.equal(options.options.tree, true)
  assert.match(options.options.remoteError, /no session tree exists/)
  assert.deepEqual(await (await post({ action: 'choose', sessionId: 's', choice: { kind: 'pick', branch: 'feature-z' } })).json(), { choice: { kind: 'pick', branch: 'feature-z' } })
  assert.deepEqual((await h.wiring.startOptions('s'))!.choice, { kind: 'pick', branch: 'feature-z' })
  assert.equal((await post({ action: 'choose', sessionId: 's', choice: { kind: 'pick', branch: 'a b' } })).status, 400)
  assert.equal((await post({ action: 'choose', sessionId: 's', choice: { kind: 'other' } })).status, 400)
  assert.equal((await route(new Request('http://host/x', { method: 'POST', body: 'x' }))).status, 415)
  assert.deepEqual(await (await post({ action: 'options', sessionId: 'unknown' })).json(), { options: null })
})

test('children settings: allowed narrows only to a subset; own_files and stage_only are refused at load; the default follows the level', () => {
  const config = parseConfig({ children: { allowed: ['stacked', 'read_only'] }, workspaces: { w: { children: { allowed: ['stacked', 'share'], default: 'fresh' } }, n: { children: { allowed: ['read_only'] } } } })
  const wide = resolveSettings(config, 'w')
  assert.deepEqual(wide.children.allowed, ['stacked', 'read_only'])
  assert.match(wide.ignored.join('\n'), /children\.allowed: workspace sets stacked,share, organization allows only stacked,read_only/)
  assert.equal(defaultChildMode(wide), 'stacked', 'a default that is not allowed falls back to the first allowed')
  assert.equal(defaultChildMode(resolveSettings(config, 'n')), 'read_only')
  assert.equal(defaultChildMode(resolveSettings(parseConfig({}), undefined)), 'share')
  assert.equal(defaultChildMode(resolveSettings(parseConfig({ level: 'L4' }), undefined)), 'stacked')
  assert.throws(() => parseConfig({ children: { allowed: ['own_files'] } }), /own_files" or "stage_only" yet/)
  assert.throws(() => parseConfig({ children: { allowed: [] } }), /non-empty list/)
  assert.throws(() => parseConfig({ workspaces: { w: { level: 'L3' } }, children: { default: 'bogus' } }), /children\.default must be/)
})

test('children: an unclaimed tree is archived as deleted once its parent is gone; a tree whose parent is live stays', async t => {
  const r = await repos(t)
  const workspaces = [{ id: 'ws1', path: r.canonical, sessionIds: ['p'] }]
  const h = harness({ level: 'L3' }, { workspaces })
  const parent = agent('p', r.canonical)
  await h.step(parent)
  const prepared = await childTree(h, parent, { mode: 'fresh', task: 'never used' })
  h.listeners.get('agent/disposed')!({ agent: parent })
  await h.wiring.sweep()
  assert.ok((await lstat(prepared.cwd)).isDirectory(), 'kept while the parent is in its workspace')
  workspaces[0]!.sessionIds = []
  await h.wiring.sweep()
  await assert.rejects(lstat(prepared.cwd), { code: 'ENOENT' })
  const record = Object.values((await registryOf(prepared.cwd)).trees).find((item: any) => item.path === prepared.cwd) as any
  assert.equal(record.state, 'archived'); assert.equal(record.archives.at(-1).reason, 'session_deleted')
})

test('children: a claimed child tree stays while its parent is in the workspace, after the child returns and after a restart', async t => {
  const raw = { level: 'L3', archive: { retention: { deleted_session: 0 } } }
  const { r, h, parent } = await parentWithCommit(t, raw)
  const prepared = await childTree(h, parent, { mode: 'stacked' })
  const child = subagent('c1', prepared.cwd, 'p')
  await h.step(child)
  await writeFile(join(prepared.cwd, 'child.txt'), 'child\n')
  const work = commitIn(prepared.cwd, 'child.txt')
  h.listeners.get('agent/disposed')!({ agent: child })
  await h.wiring.sweep()
  assert.ok((await lstat(join(prepared.cwd, 'child.txt'))).isFile(), 'kept after the child returns while its parent is a member')
  const workspaces = [{ id: 'ws1', path: r.canonical, sessionIds: ['p'] }]
  const restarted = harness(raw, { workspaces })
  await restarted.wiring.sweep()
  assert.ok((await lstat(join(prepared.cwd, 'child.txt'))).isFile(), 'kept after a restart, with no session live in memory')
  assert.equal(sh(prepared.cwd, 'rev-parse', 'HEAD'), work)
  workspaces[0]!.sessionIds = []
  await restarted.wiring.sweep()
  await assert.rejects(lstat(prepared.cwd), { code: 'ENOENT' })
  const record = (await registryOf(prepared.cwd)).trees.c1
  assert.equal(record.state, 'archived')
  assert.deepEqual(record.archives ?? [], [], 'retention.deleted_session 0 applies once the parent has left the workspace')
})

test('pick: the default branch, refs, and names starting with a dash or a dot are refused with the reason', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['a'] }] })
  const refused = (branch: string, reason: RegExp) => assert.throws(() => h.wiring.setStartChoice('a', { kind: 'pick', branch }), reason, branch)
  refused('-x', /starts with a dash/); refused('--force', /starts with a dash/)
  refused('.hidden', /component that starts with a dot/); refused('team/.x', /component that starts with a dot/)
  refused('HEAD', /names a ref, not a branch/); refused('refs/heads/main', /names a ref, not a branch/)
  refused('a..b', /not a valid branch name/)

  h.wiring.setStartChoice('a', { kind: 'pick', branch: 'main' })
  const a = agent('a', r.canonical)
  await assert.rejects(h.step(a, 'work on main'), /main is the default branch/)
  assert.equal(h.cwd.get(a.session), undefined, 'the session is not moved into a tree')
})

test('pool: a tree whose checkout fails leaves no directory behind and no registry entry', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['a'] }] })
  const a = agent('a', r.canonical)
  await h.step(a, 'first')
  const tree = h.cwd.get(a.session)!
  const head = sh(tree, 'rev-parse', 'HEAD')
  const settings = resolveSettings(parseConfig({ level: 'L3' }), 'ws1')
  await assert.rejects(h.wiring.pool.create({ source: r.canonical, workspaceId: 'ws1', sessionId: 'b', settings, vars: { slug: 'x', date: '20260101' }, start: { kind: 'commit', commit: head }, branch: '-x' }))
  assert.deepEqual(await readdir(dirname(tree)), [basename(tree)])
  assert.deepEqual(Object.keys((await registryOf(tree)).trees), ['a'])
})

test('children: trees down a three-level chain of subagents stay while the root parent is in the workspace, also after a restart', async t => {
  const raw = { level: 'L3', archive: { retention: { deleted_session: 0 } } }
  const { r, h, parent } = await parentWithCommit(t, raw)
  const t1 = (await childTree(h, parent, { mode: 'stacked' })).cwd
  const c1 = subagent('c1', t1, 'p'); await h.step(c1)
  await writeFile(join(t1, 'c.txt'), 'c\n'); commitIn(t1, 'c.txt')
  const t2 = (await childTree(h, c1, { mode: 'stacked' })).cwd
  const g1 = subagent('g1', t2, 'c1'); await h.step(g1)
  await writeFile(join(t2, 'g.txt'), 'g\n'); commitIn(t2, 'g.txt')
  const t3 = (await childTree(h, g1, { mode: 'fresh', task: 'k' })).cwd
  const k1 = subagent('k1', t3, 'g1'); await h.step(k1)
  await writeFile(join(t3, 'k.txt'), 'k\n'); commitIn(t3, 'k.txt')
  for (const child of [k1, g1, c1]) h.listeners.get('agent/disposed')!({ agent: child })
  const present = async () => Promise.all([t1, t2, t3].map(tree => lstat(tree).then(() => true, () => false)))
  await h.wiring.sweep()
  assert.deepEqual(await present(), [true, true, true], 'kept after the subagents return')
  const workspaces = [{ id: 'ws1', path: r.canonical, sessionIds: ['p'] }]
  const restarted = harness(raw, { workspaces })
  await restarted.wiring.sweep()
  assert.deepEqual(await present(), [true, true, true], 'kept after a restart, through recorded parents')
  workspaces[0]!.sessionIds = []
  await restarted.wiring.sweep()
  assert.deepEqual(await present(), [false, false, false], 'archived once the root parent left')
})

test('children: a tree a non-member subagent prepared for its own child stays until that child claims it', async t => {
  const { h, parent } = await parentWithCommit(t, { level: 'L3' })
  const t1 = (await childTree(h, parent, { mode: 'stacked' })).cwd
  const c1 = subagent('c1', t1, 'p'); await h.step(c1)
  const prepared = (await childTree(h, c1, { mode: 'fresh', task: 'g' })).cwd
  await h.wiring.sweep()
  assert.ok((await lstat(prepared)).isDirectory(), 'the reservation of c1, whose parent p is a member, is not deleted')
  const g1 = subagent('g1', prepared, 'c1')
  await h.step(g1)
  assert.equal(h.wiring.confinedPath(g1.session), prepared)
})
