/** Session trees (harness-control#2263 W1.0): settings, naming, the Host-side pool with real Git, and the plugin wiring. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { needsTree, parseConfig, resolveSettings } from '../trees/settings.ts'
import { branchName, normaliseBranch, renderTemplate, treeDirectoryName } from '../trees/naming.ts'
import { sanitizeRemoteUrl } from '../trees/git.ts'
import { TreePool } from '../trees/pool.ts'
import { applyTrees } from '../trees/wiring.ts'

const SECRET = 'ghp_SECRETSECRETSECRET'
const REMOTE = `https://x-access-token:${SECRET}@example.invalid/acme/proj.git`

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim()
}

async function walk(directory: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) out.push(...await walk(path)); else if (entry.isFile()) out.push(path)
  }
  return out
}

/** Origin with main one commit ahead of the canonical clone, which sits on a dirty feature branch. */
async function repos(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'forge-trees-')))
  const previousHome = process.env.HOME
  t.after(async () => { process.env.HOME = previousHome; await rm(root, { recursive: true, force: true }) })
  const home = join(root, 'home'); await mkdir(home)
  const origin = join(root, 'origin.git')
  sh(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin)
  const seed = join(root, 'seed')
  sh(root, 'clone', '--quiet', origin, seed)
  await writeFile(join(seed, 'a.txt'), 'one\n'); sh(seed, 'add', '.'); sh(seed, 'commit', '--quiet', '-m', 'A'); sh(seed, 'push', '--quiet', 'origin', 'HEAD:main')
  const projects = join(root, 'projects'); await mkdir(projects)
  const canonical = join(projects, 'proj')
  sh(root, 'clone', '--quiet', origin, canonical)
  sh(canonical, 'checkout', '--quiet', '-b', 'feature-x')
  await writeFile(join(canonical, 'a.txt'), 'dirty\n'); await writeFile(join(canonical, 'untracked.txt'), 'u\n')
  sh(canonical, 'remote', 'set-url', 'origin', REMOTE)
  await writeFile(join(seed, 'b.txt'), 'two\n'); sh(seed, 'add', '.'); sh(seed, 'commit', '--quiet', '-m', 'B'); sh(seed, 'push', '--quiet', 'origin', 'HEAD:main')
  const fresh = sh(seed, 'rev-parse', 'HEAD')
  const stale = sh(canonical, 'rev-parse', 'origin/main')
  // The sanitized https URL reaches the bare origin through the Host user's Git config, as a credential helper would.
  await writeFile(join(home, '.gitconfig'), `[url "file://${origin}"]\n\tinsteadOf = https://example.invalid/acme/proj.git\n`)
  process.env.HOME = home
  const snapshot = () => [sh(canonical, 'status', '--porcelain=v1', '--branch'), sh(canonical, 'for-each-ref'), sh(canonical, 'stash', 'list'), sh(canonical, 'config', '--local', '--list')].join('\n')
  return { root, home, origin, seed, projects, canonical, fresh, stale, snapshot }
}

const L3 = parseConfig({ level: 'L3' })

test('settings: organization default, workspace may only tighten, loosening is reported, unknown keys fail the load', () => {
  const config = parseConfig({ level: 'L2', workspaces: { strict: { level: 'L3', base: { on_fetch_failure: 'fail' } }, loose: { level: 'L0', guard: { require: false } } } })
  assert.equal(resolveSettings(config, undefined).level, 'L2')
  const strict = resolveSettings(config, 'strict')
  assert.deepEqual([strict.level, strict.base.onFetchFailure, strict.ignored], ['L3', 'fail', []])
  const loose = resolveSettings(config, 'loose')
  assert.equal(loose.level, 'L2'); assert.equal(loose.guard.require, true)
  assert.equal(loose.ignored.length, 2)
  assert.throws(() => parseConfig({ levle: 'L3' }), /levle is not a known setting/)
  assert.throws(() => parseConfig({ workspaces: { w: { pool: { root: '/x' } } } }), /pool cannot be set at the workspace layer/)
  assert.throws(() => parseConfig({ level: 'L9' }), /one of L0/)
  assert.throws(() => parseConfig({ pool: { root: 'relative' } }), /absolute path/)
  assert.equal(needsTree(resolveSettings(parseConfig({ level: 'L0' }), undefined)), false)
  assert.equal(needsTree(resolveSettings(parseConfig({ level: 'L1' }), undefined)), true, 'L1 on a shared checkout behaves as L2')
  assert.equal(needsTree(resolveSettings(parseConfig({ level: 'L1', shared: false }), undefined)), false)
  assert.equal(needsTree(resolveSettings(parseConfig({ level: 'L2', l2_mode: 'ask' }), undefined)), true)
})

test('naming: template sections, prefix without an issue, normalisation, refusal of the default branch', () => {
  const template = '{issue?issue-{issue}-}{slug}'
  assert.equal(branchName(template, 'dsh/', { slug: 'Login Timeout', session: 'abcd1234', issue: '2250' }, 'main'), 'issue-2250-login-timeout')
  assert.equal(branchName(template, 'dsh/', { slug: 'Login Timeout', session: 'abcd1234' }, 'main'), 'dsh/login-timeout')
  assert.equal(normaliseBranch('../A..b//.lock/x.lock/-x-'), 'a.b/lock/x-lock/x')
  assert.throws(() => branchName('{slug}', '', { slug: 'main', session: 's' }, 'main'), /default branch/)
  assert.throws(() => renderTemplate('{nope}', { slug: 's', session: 's' }), /unknown variable/)
  assert.throws(() => renderTemplate('{slug', { slug: 's', session: 's' }), /unclosed/)
  assert.equal(treeDirectoryName('dsh/login', 'SESS-0001-ffff'), 'dsh--login-sess0001')
  assert.equal(sanitizeRemoteUrl(REMOTE), 'https://example.invalid/acme/proj.git')
  assert.equal(sanitizeRemoteUrl('git@github.com:acme/proj.git'), 'git@github.com:acme/proj.git')
})

test('pool: tree from freshly fetched origin/main, outside the checkout, objects through alternates, credential-free; the checkout is untouched', async t => {
  const r = await repos(t)
  const before = r.snapshot()
  const pool = new TreePool()
  const settings = resolveSettings(L3, 'ws1')
  const record = await pool.create({ source: r.canonical, workspaceId: 'ws1', sessionId: 'sess-0001', settings, vars: { slug: 'first' } })
  assert.equal(record.baseCommit, r.fresh, 'base is the fetched origin/main, not the stale remote-tracking ref or local HEAD')
  assert.notEqual(record.baseCommit, r.stale)
  assert.equal(record.staleReason, null)
  assert.equal(record.path, join(r.projects, '.worktrees', 'dsh', 'ws-ws1', 'trees', 'dsh--first-sess0001'))
  assert.ok(!record.path.startsWith(r.canonical + '/'))
  assert.equal(sh(record.path, 'rev-parse', 'HEAD'), r.fresh)
  assert.equal(sh(record.path, 'branch', '--show-current'), 'dsh/first')
  assert.equal(sh(record.path, 'status', '--porcelain'), '', 'dirty and untracked files of the checkout are not carried')
  assert.ok((await lstat(join(record.path, '.git'))).isDirectory(), 'a self-contained clone, not a linked worktree')
  assert.equal(sh(record.path, 'config', '--get', 'remote.origin.url'), 'https://example.invalid/acme/proj.git')
  for (const file of [...await walk(record.path), ...await walk(join(r.projects, '.worktrees'))]) {
    assert.ok(!(await readFile(file)).includes(SECRET), `credential leaked into ${file}`)
  }
  const mirror = join(r.projects, '.worktrees', 'dsh', 'ws-ws1', 'mirror.git')
  assert.equal((await readFile(join(record.path, '.git', 'objects', 'info', 'alternates'), 'utf8')).trim(), join(mirror, 'objects'), 'objects are read from the mirror, not copied')
  assert.equal(sh(mirror, 'config', '--get', 'gc.auto'), '0', 'the mirror never drops objects the trees read')
  assert.equal(r.snapshot(), before, 'branch, status, refs, stash and config of the shared checkout are unchanged')
  assert.deepEqual(await pool.create({ source: r.canonical, workspaceId: 'ws1', sessionId: 'sess-0001', settings, vars: { slug: 'again' } }), record)
  const second = await pool.create({ source: r.canonical, workspaceId: 'ws1', sessionId: 'sess-0002', settings, vars: { slug: 'first' } })
  assert.equal(second.branch, 'dsh/first-2')
  assert.equal((await pool.treeContaining(join(second.path, 'sub'), [dirname(dirname(second.path))]))?.sessionId, 'sess-0002')
  assert.equal(await pool.treeContaining(join(second.path, 'sub'), []), undefined, 'only Host-computed pool directories are consulted')
})

test('pool: writing every file of a tree\'s own .git leaves the checkout and the mirror intact (no shared inodes)', async t => {
  const r = await repos(t)
  sh(r.canonical, 'gc', '--quiet')
  const record = await new TreePool().create({ source: r.canonical, workspaceId: 'ws1', sessionId: 'sess-0001', settings: resolveSettings(L3, 'ws1'), vars: { slug: 'x' } })
  const mirror = join(r.projects, '.worktrees', 'dsh', 'ws-ws1', 'mirror.git')
  const inodes = async (directory: string) => new Set(await Promise.all((await walk(directory)).map(async file => (await stat(file)).ino)))
  const protectedInodes = new Set([...await inodes(join(r.canonical, '.git')), ...await inodes(mirror)])
  const sessionFiles = await walk(join(record.path, '.git'))
  for (const file of sessionFiles) assert.ok(!protectedInodes.has((await stat(file)).ino), `${file} shares an inode with the checkout or the mirror`)
  const canonicalInodes = await inodes(join(r.canonical, '.git', 'objects'))
  for (const file of await walk(join(mirror, 'objects'))) assert.ok(!canonicalInodes.has((await stat(file)).ino), `mirror object ${file} is hardlinked to the checkout`)
  // What a session may do inside its write root: make each file writable and overwrite it.
  for (const file of sessionFiles) { await chmod(file, 0o644); await writeFile(file, 'garbage\n') }
  sh(r.canonical, 'fsck', '--full', '--no-progress')
  sh(mirror, 'fsck', '--full', '--no-progress')
  assert.equal(sh(r.canonical, 'log', '--format=%s', '-1', 'origin/main'), 'A')
})

test('pool: a failed fetch is a named stale base, or refuses under on_fetch_failure fail; never the local HEAD', async t => {
  const r = await repos(t)
  await writeFile(join(r.home, '.gitconfig'), '[url "file:///nonexistent/origin.git"]\n\tinsteadOf = https://example.invalid/acme/proj.git\n')
  const pool = new TreePool()
  const stale = await pool.create({ source: r.canonical, workspaceId: 'ws1', sessionId: 'sess-stale', settings: resolveSettings(L3, 'ws1'), vars: { slug: 's' } })
  assert.equal(stale.baseCommit, r.stale)
  assert.match(stale.staleReason ?? '', /fetch of origin\/main failed/)
  const failing = resolveSettings(parseConfig({ level: 'L3', workspaces: { ws2: { base: { on_fetch_failure: 'fail' } } } }), 'ws2')
  await assert.rejects(pool.create({ source: r.canonical, workspaceId: 'ws2', sessionId: 'sess-fail', settings: failing, vars: { slug: 'f' } }), /fetch failed/)
})

test('pool: refuses a pool inside the checkout or below an npm workspace root', async t => {
  const r = await repos(t)
  const pool = new TreePool()
  const inside = resolveSettings(parseConfig({ level: 'L3', pool: { root: join(r.canonical, '.agents', 'trees') } }), 'ws1')
  await assert.rejects(pool.create({ source: r.canonical, workspaceId: 'ws1', sessionId: 's1', settings: inside, vars: { slug: 'x' } }), /inside the source checkout/)
  await writeFile(join(r.projects, 'package.json'), JSON.stringify({ workspaces: ['vendor/*'] }))
  await assert.rejects(pool.create({ source: r.canonical, workspaceId: 'ws1', sessionId: 's1', settings: resolveSettings(L3, 'ws1'), vars: { slug: 'x' } }), /npm workspace root/)
})

/** A capture context: Cordis hooks, working directories and sandbox confinements as plain maps. */
function harness(raw: unknown, options: { guard?: boolean; workspaces?: Array<{ id: string; path?: string; sessionIds: string[] }> } = {}) {
  const listeners = new Map<string, (...args: any[]) => unknown>() // Captured Cordis listeners.
  const cwd = new Map<unknown, string>()
  const confinedTo: Array<[string, string]> = []
  const granted: Array<[string, string]> = []
  const released: string[] = []
  const tools = new Map<string, any>() // Captured tool registrations.
  const sandboxPolicy = options.guard === false ? {} : {
    confineWorkspaceRoot(session: { id: string }, directory: string) { confinedTo.push([session.id, directory]); return () => released.push(session.id) },
    registerWritableRoot(session: { id: string }, directory: string) { granted.push([session.id, directory]); return () => released.push(`grant:${session.id}`) },
  }
  const ctx = {
    on(event: string, listener: (...args: any[]) => unknown) { listeners.set(event, listener) },
    inject(_deps: string[], callback: (scope: unknown) => void) { callback({ sandboxPolicy, effect: () => undefined }) },
    effect(fn: () => () => unknown) { fn() },
    workingDirectory: {
      get: (session: { id: string; header: { cwd?: string } }) => cwd.get(session) ?? session.header.cwd!,
      set: async (agent: { session: unknown }, path: string) => { cwd.set(agent.session, path); return path },
    },
    workspaceRegistry: { list: () => options.workspaces ?? [] },
    tools: { register(tool: any) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    logger: { warn: () => undefined },
  }
  const wiring = applyTrees(ctx, raw)
  const step = async (agent: { session: unknown }, text?: string) => {
    let entered = false
    const messages = text === undefined ? [] : [{ role: 'user', content: [{ type: 'text', text }] }]
    await listeners.get('agent/pre-step')!({ agent, messages, signal: new AbortController().signal }, async () => { entered = true; return { kind: 'enter', messages } })
    return entered
  }
  return { wiring, listeners, cwd, confinedTo, granted, released, tools, step }
}

const agent = (id: string, cwd: string) => ({ session: { id, header: { cwd } } })

test('wiring: an L3 session gets its own tree before its first step, moves there, and is confined to it', async t => {
  const r = await repos(t)
  const before = r.snapshot()
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['sess-0001'] }] })
  const parent = agent('sess-0001', r.canonical)
  assert.equal(await h.step(parent), true)
  const tree = h.cwd.get(parent.session)!
  assert.match(tree, /\/\.worktrees\/dsh\/ws-ws1\/trees\/dsh--session-0001-sess0001$/)
  assert.deepEqual(h.confinedTo, [['sess-0001', tree]])
  assert.equal(await h.step(parent), true)
  assert.equal(h.confinedTo.length, 1, 'confined once per live session')
  assert.equal(JSON.parse(await h.tools.get('session_tree').execute({}, { agent: parent })).tree.branch, 'dsh/session-0001')
  assert.ok(!(await h.tools.get('session_tree').execute({}, { agent: parent })).includes(r.canonical), 'the tool does not point the model back at the shared checkout')

  // A subagent inherits the parent's current directory: it shares the parent's tree and is confined to it.
  const subagent = { session: { id: 'sub-1', header: { cwd: tree } } }
  assert.equal(await h.step(subagent), true)
  assert.deepEqual(h.confinedTo.at(-1), ['sub-1', tree])

  // A separate child session gets its own tree as a sibling in the pool, never nested in the parent's.
  const child = agent('sess-0002', r.canonical)
  const workspaces = [{ id: 'ws1', path: r.canonical, sessionIds: ['sess-0001', 'sess-0002'] }]
  const h2 = harness({ level: 'L3' }, { workspaces })
  assert.equal(await h2.step(child), true)
  const childTree = h2.cwd.get(child.session)!
  assert.ok(!childTree.startsWith(tree + '/'))
  await writeFile(join(childTree, 'unsaved.txt'), 'child work\n')
  await h.listeners.get('workspace/session-archived')!({ sessionId: 'sess-0001' })
  assert.ok((await stat(tree)).isDirectory(), 'archiving the parent removes nothing in W1.0')
  assert.equal(await readFile(join(childTree, 'unsaved.txt'), 'utf8'), 'child work\n', 'the child tree and its uncommitted work survive the parent archive')
  const registry = JSON.parse(await readFile(join(tree, '..', '..', 'registry.json'), 'utf8'))
  assert.ok(registry.trees['sess-0001'].archivedAt !== null)
  assert.equal(registry.trees['sess-0002'].archivedAt, null)

  assert.deepEqual(h.granted, [], 'a clone needs no write grant outside its tree')
  h.listeners.get('agent/disposed')!({ agent: parent })
  assert.deepEqual(h.released, ['sess-0001'])
  assert.equal(r.snapshot(), before)
})

test('wiring: a missing guard blocks the step before any tree exists unless guard.require is false', async t => {
  const r = await repos(t)
  const workspaces = [{ id: 'ws1', path: r.canonical, sessionIds: ['s1', 's2'] }]
  const blocked = harness({ level: 'L3' }, { guard: false, workspaces })
  await assert.rejects(blocked.step(agent('s1', r.canonical)), /cannot confine a session/)
  await assert.rejects(stat(join(r.projects, '.worktrees')), { code: 'ENOENT' })
  const allowed = harness({ level: 'L3', guard: { require: false } }, { guard: false, workspaces })
  const session = agent('s2', r.canonical)
  assert.equal(await allowed.step(session), true)
  assert.match(allowed.cwd.get(session.session)!, /trees\/dsh--session-s2-s2$/)
})

test('wiring: L0, L1 on an unshared checkout, non-git folders and sessions outside workspaces get no tree', async t => {
  const r = await repos(t)
  const plain = join(r.root, 'plain'); await mkdir(plain)
  const cases: Array<[unknown, string, string, string[]]> = [
    [{ level: 'L0' }, 'a', r.canonical, ['a']],
    [{ level: 'L1', shared: false }, 'b', r.canonical, ['b']],
    [{ level: 'L3' }, 'c', plain, ['c']],
    [{ level: 'L3' }, 'd', join(r.root, 'seed'), []],
  ]
  for (const [raw, id, cwd, members] of cases) {
    const h = harness(raw, { workspaces: [{ id: 'ws1', path: cwd === join(r.root, 'seed') ? '/elsewhere' : cwd, sessionIds: members }] })
    const session = agent(id, cwd)
    assert.equal(await h.step(session), true)
    assert.equal(h.cwd.get(session.session), undefined, `session ${id} stays where it is`)
    assert.deepEqual(h.confinedTo, [])
  }
  await assert.rejects(stat(join(r.projects, '.worktrees')), { code: 'ENOENT' })
})

test('wiring: a tree that disappears blocks the session instead of falling back to the shared checkout; an unregistered look-alike path is not a tree', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1'] }] })
  const session = agent('s1', r.canonical)
  await h.step(session)
  await rm(h.cwd.get(session.session)!, { recursive: true, force: true })
  await assert.rejects(h.step(session), /is missing; the session stays blocked/)
  const fake = join(r.root, 'evil', 'ws-x', 'trees', 'mine'); await mkdir(fake, { recursive: true })
  const forged = harness({ level: 'L3' }, { workspaces: [] })
  assert.equal(await forged.step({ session: { id: 'f', header: { cwd: fake } } }), true)
  assert.deepEqual(forged.confinedTo, [])
})

test('wiring: a registry forged inside a session\'s own tree is never read; its subagent stays confined to the real tree', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1'] }] })
  const parent = agent('s1', r.canonical)
  await h.step(parent)
  const tree = h.cwd.get(parent.session)!
  const evil = join(tree, 'notes', 'ws-evil')
  await mkdir(join(evil, 'trees', 'x'), { recursive: true })
  const forgedRecord = { kind: 'clone', sessionId: 'evil', workspaceId: 'evil', path: join(evil, 'trees', 'x'), writableGitDirs: [r.canonical], branch: 'b', defaultBranch: 'main', baseCommit: r.fresh, baseFetchedAt: null, staleReason: null, source: r.canonical, parentSessionId: null, createdAt: '', archivedAt: null }
  await writeFile(join(evil, 'registry.json'), JSON.stringify({ version: 1, mirror: { fetchedAt: null }, trees: { evil: forgedRecord } }))
  const subagent = { session: { id: 'sub-evil', header: { cwd: join(evil, 'trees', 'x') } } }
  assert.equal(await h.step(subagent), true)
  assert.deepEqual(h.confinedTo.at(-1), ['sub-evil', tree], 'confined to the tree that really contains the directory')
  assert.deepEqual(h.granted, [], 'nothing outside a tree is ever granted')
})

test('wiring: a workspace member working in another repository gets no tree from it, and Host Git does not run there', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1'] }] })
  const session = agent('s1', r.seed)
  await writeFile(join(r.seed, '.git', 'config'), '[core]\n\tfsmonitor = false\n[alias]\n', { flag: 'a' })
  assert.equal(await h.step(session), true)
  assert.equal(h.cwd.get(session.session), undefined)
  assert.deepEqual(h.confinedTo, [])
  await assert.rejects(stat(join(r.root, '.worktrees')), { code: 'ENOENT' })
  await assert.rejects(stat(join(r.projects, '.worktrees')), { code: 'ENOENT' })
})

test('tree kind worktree is refused at load: a linked worktree would let session-written config and refs reach Host Git', () => {
  assert.throws(() => parseConfig({ tree: { kind: 'worktree' } }), /tree\.kind cannot be "worktree"/)
  assert.throws(() => parseConfig({ workspaces: { w: { tree: { kind: 'worktree' } } } }), /workspaces\.w\.tree\.kind cannot be "worktree"/)
  assert.equal(resolveSettings(parseConfig({ tree: { kind: 'clone' } }), undefined).tree.kind, 'clone')
})

test('pool: a clean/smudge filter from the Host config and the repository attributes never runs while a tree is checked out', async t => {
  const r = await repos(t)
  await writeFile(join(r.seed, '.gitattributes'), '* filter=evil\n'); sh(r.seed, 'add', '.'); sh(r.seed, 'commit', '--quiet', '-m', 'attrs'); sh(r.seed, 'push', '--quiet', 'origin', 'HEAD:main')
  const marker = join(r.root, 'smudged')
  await writeFile(join(r.home, '.gitconfig'), `${await readFile(join(r.home, '.gitconfig'), 'utf8')}[filter "evil"]\n\tsmudge = sh -c 'touch ${marker}; cat'\n\tprocess = sh -c 'touch ${marker}'\n\trequired = true\n`)
  const record = await new TreePool().create({ source: r.canonical, workspaceId: 'ws1', sessionId: 'sess-0001', settings: resolveSettings(L3, 'ws1'), vars: { slug: 'x' } })
  assert.equal(await readFile(join(record.path, 'a.txt'), 'utf8'), 'one\n')
  await assert.rejects(stat(marker), { code: 'ENOENT' })
})

test('wiring: session settings tighten (never loosen) and a subagent inherits its parent\'s; the settings view reports kind, placement and sources', async t => {
  const r = await repos(t)
  const plain = join(r.root, 'plain'); await mkdir(plain)
  const workspaces = [{ id: 'ws1', title: 'Proj', path: r.canonical, sessionIds: ['s1', 's2', 'sub'] }, { id: 'notes', path: plain, sessionIds: ['s3'] }]
  const h = harness({ level: 'L1', shared: false }, { workspaces })
  h.wiring.setSessionSettings('s1', { level: 'L3' })
  const tightened = agent('s1', r.canonical)
  await h.step(tightened)
  assert.match(h.cwd.get(tightened.session) ?? '', /trees\/dsh--session-s1-s1$/, 'a session may raise L1 to L3')
  const subagent = { session: { id: 'sub', header: { cwd: r.canonical, parentSession: 's1' } } }
  await h.step(subagent)
  assert.match(h.cwd.get(subagent.session) ?? '', /trees\/dsh--session-sub-sub$/, 'the subagent uses its parent\'s session settings')
  const plainSession = agent('s2', r.canonical)
  await h.step(plainSession)
  assert.equal(h.cwd.get(plainSession.session), undefined, 'without session settings L1 on an unshared checkout stays in place')
  const strict = harness({ level: 'L3' }, { workspaces })
  strict.wiring.setSessionSettings('s1', { level: 'L0' })
  const lowered = agent('s1', r.canonical)
  await strict.step(lowered)
  assert.ok(strict.cwd.get(lowered.session) !== undefined, 'a session cannot lower L3 to L0')
  assert.throws(() => strict.wiring.setSessionSettings('s1', { pool: { root: '/x' } }), /cannot be set at the session layer/)
  const views = await strict.wiring.workspaceSettings()
  assert.deepEqual(views.map(view => [view.id, view.title, view.kind, view.placement.placement, view.placement.level, view.sources.level]),
    [['ws1', 'Proj', 'git', 'tree', 'L3', 'organization'], ['notes', undefined, 'folder', 'in_place', 'L0', 'organization']])
})

test('naming: the branch comes from the first user message or an existing title, with the issue it names; a later title does not rename', async t => {
  const r = await repos(t)
  const workspaces = [{ id: 'ws1', title: 'Harness Control', path: r.canonical, sessionIds: ['s1', 's2', 's3'] }]
  const h = harness({ level: 'L3', branch: { template: '{issue?issue-{issue}-}{slug}' } }, { workspaces })
  const first = agent('s1', r.canonical)
  await h.step(first, 'Почини таймаут логина, см. workain/harness-control#2250 пожалуйста')
  assert.equal(sh(h.cwd.get(first.session)!, 'branch', '--show-current'), 'issue-2250-pochini-taimaut-logina-sm-pozhaluista')
  h.listeners.get('session/event')!({ id: 's1' }, { type: 'session/title', data: { title: 'Something else' } })
  await h.step(first, 'next message')
  assert.equal(sh(h.cwd.get(first.session)!, 'branch', '--show-current'), 'issue-2250-pochini-taimaut-logina-sm-pozhaluista', 'no rename after creation')
  const titled = agent('s2', r.canonical)
  h.listeners.get('session/event')!({ id: 's2' }, { type: 'session/title', data: { title: 'Login timeout' } })
  await h.step(titled, 'whatever the message says')
  assert.equal(sh(h.cwd.get(titled.session)!, 'branch', '--show-current'), 'dsh/login-timeout', 'an existing title wins over the message')
  const workspaceTemplate = harness({ level: 'L3', branch: { template: '{workspace}/{slug}', prefix: '' } }, { workspaces })
  const third = agent('s3', r.canonical)
  await workspaceTemplate.step(third)
  assert.equal(sh(workspaceTemplate.cwd.get(third.session)!, 'branch', '--show-current'), 'harness-control/session-s3', 'placeholder slug without any text')
})

test('wiring: a tree is mandatory for agent- and API-started sessions (no one to ask), and moving the working directory back does not lift the confinement', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L2', l2_mode: 'ask' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['parent', 'child'] }] })
  const child = { session: { id: 'child', header: { cwd: r.canonical, parentSession: 'parent', origin: 'subagent' } } }
  await h.step(child, 'do the task')
  const tree = h.cwd.get(child.session)!
  assert.match(tree, /\/trees\/dsh--do-the-task-child$/)
  h.cwd.set(child.session, r.canonical)
  await h.step(child)
  assert.deepEqual(h.confinedTo, [['child', tree]], 'confined once, to its tree, whatever its working directory says')
})
