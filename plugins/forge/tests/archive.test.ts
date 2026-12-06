/** Smart archiving of session trees (harness-control#2263 W1.3): capture, verify, reclaim, restore, triggers, retention, push. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, lstat, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { agent, harness, repos, sh } from './helpers.ts'

type Harness = ReturnType<typeof harness>
type Fixture = Awaited<ReturnType<typeof repos>>

/** A session with every kind of state in its tree: an unpushed commit, staged and unstaged changes, untracked, ignored and a symlink. */
async function busyTree(r: Fixture, h: Harness, id: string) {
  const session = agent(id, r.canonical)
  await h.step(session, 'busy work')
  const tree = h.cwd.get(session.session)!
  const git = (...args: string[]) => sh(tree, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args)
  await writeFile(join(tree, '.gitignore'), '.env\nnode_modules/\n'); git('add', '.gitignore'); git('commit', '--quiet', '-m', 'local commit')
  const head = sh(tree, 'rev-parse', 'HEAD')
  await writeFile(join(tree, 'a.txt'), 'staged\n'); git('add', 'a.txt')
  await writeFile(join(tree, 'a.txt'), 'staged then edited\n')
  await writeFile(join(tree, 'new.txt'), 'untracked\n')
  await writeFile(join(tree, '.env'), 'TOKEN=local-only\n')
  await mkdir(join(tree, 'node_modules', 'pkg'), { recursive: true }); await writeFile(join(tree, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(1000))
  await symlink('a.txt', join(tree, 'link'))
  return { session, tree, head }
}

const workspaceDirOf = (tree: string) => dirname(dirname(tree))
const registryOf = async (tree: string) => JSON.parse(await readFile(join(workspaceDirOf(tree), 'registry.json'), 'utf8'))
const mirrorRefs = (tree: string) => sh(join(workspaceDirOf(tree), 'mirror.git'), 'for-each-ref', '--format=%(refname)', 'refs/dsh/').split('\n').filter(Boolean)

test('archive: the full state is captured, verified, the tree removed, and restored into the same path on the next step', async t => {
  const r = await repos(t)
  const before = r.snapshot()
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1'] }] })
  const { session, tree, head } = await busyTree(r, h, 's1')
  h.listeners.get('agent/disposed')!({ agent: session })
  await h.listeners.get('workspace/session-archived')!({ sessionId: 's1' })
  await h.wiring.drain()
  await assert.rejects(lstat(tree), { code: 'ENOENT' }, 'the tree is removed after a verified archive')
  const record = (await registryOf(tree)).trees.s1
  assert.equal(record.state, 'archived')
  const [entry] = record.archives
  assert.equal(entry.reason, 'session_archived'); assert.equal(entry.head, head)
  assert.deepEqual(entry.ignoredCaptured, ['.env'])
  assert.deepEqual(entry.ignoredSkipped.map((item: { path: string }) => item.path), ['node_modules'])
  assert.equal(entry.ignoredSkipped[0].bytes, 1000)
  assert.deepEqual(mirrorRefs(tree), [entry.ref, `refs/dsh/branches/s1/${record.branch}`])
  assert.match(sh(join(workspaceDirOf(tree), 'mirror.git'), 'log', '-1', '--format=%B', entry.ref), /Dsh-Session: s1\nDsh-Workspace: ws1\n[\s\S]*Dsh-Reason: session_archived/)
  assert.equal(r.snapshot(), before, 'the shared checkout is untouched')

  const woken = agent('s1', tree)
  assert.equal(await h.step(woken), true)
  assert.equal(sh(tree, 'rev-parse', 'HEAD'), head, 'branch tip with the unpushed commit')
  assert.equal(sh(tree, 'branch', '--show-current'), record.branch)
  assert.equal(sh(tree, 'diff', '--cached', '--name-only'), 'a.txt', 'staged change restored')
  assert.equal(sh(tree, 'show', ':a.txt'), 'staged')
  assert.equal(await readFile(join(tree, 'a.txt'), 'utf8'), 'staged then edited\n', 'unstaged change restored')
  assert.equal(await readFile(join(tree, 'new.txt'), 'utf8'), 'untracked\n')
  assert.equal(await readFile(join(tree, '.env'), 'utf8'), 'TOKEN=local-only\n', 'captured ignored file restored')
  assert.equal(await readlink(join(tree, 'link')), 'a.txt')
  await assert.rejects(lstat(join(tree, 'node_modules')), { code: 'ENOENT' }, 'skipped ignored directories are not restored')
  assert.deepEqual(h.confinedTo.at(-1), ['s1', tree])
  assert.equal((await registryOf(tree)).trees.s1.restoredFrom, entry.ref)
  assert.equal(r.snapshot(), before)
})

test('archive: a live session\'s tree is never archived; the request waits for the sweep after the session sleeps', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1'] }] })
  const session = agent('s1', r.canonical)
  await h.step(session)
  const tree = h.cwd.get(session.session)!
  await h.listeners.get('workspace/session-archived')!({ sessionId: 's1' })
  await h.wiring.drain()
  assert.ok((await stat(tree)).isDirectory())
  assert.equal((await registryOf(tree)).trees.s1.archiveRequested, 'session_archived')
  await h.wiring.sweep()
  assert.ok((await stat(tree)).isDirectory(), 'still live')
  h.listeners.get('agent/disposed')!({ agent: session })
  await h.wiring.sweep()
  await assert.rejects(lstat(tree), { code: 'ENOENT' })
  assert.equal((await registryOf(tree)).trees.s1.archives[0].reason, 'session_archived')
})

test('archive: unarchiving cancels a pending request', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1'] }] })
  const session = agent('s1', r.canonical)
  await h.step(session)
  const tree = h.cwd.get(session.session)!
  await h.listeners.get('workspace/session-archived')!({ sessionId: 's1' })
  await h.listeners.get('workspace/session-unarchiving')!({ sessionId: 's1' })
  h.listeners.get('agent/disposed')!({ agent: session })
  await h.wiring.sweep()
  assert.ok((await stat(tree)).isDirectory())
  assert.equal((await registryOf(tree)).trees.s1.archiveRequested, null)
})

test('archive: idle, deleted and cap triggers archive the longest-idle trees first; retention keeps deleted sessions\' last archive only', async t => {
  const r = await repos(t)
  const workspaces = [{ id: 'ws1', path: r.canonical, sessionIds: ['old', 'mid', 'new', 'gone'] }]
  const h = harness({ level: 'L3', archive: { idle_after_days: 7, cap: { trees_per_workspace: 2 }, retention: { deleted_session: 1 } } }, { workspaces })
  const trees: Record<string, string> = {}
  for (const id of ['old', 'mid', 'new', 'gone']) {
    const session = agent(id, r.canonical)
    await h.step(session)
    trees[id] = h.cwd.get(session.session)!
    h.listeners.get('agent/disposed')!({ agent: session })
  }
  const workspaceDir = workspaceDirOf(trees.old!)
  const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()
  await h.wiring.pool.updateRecord(workspaceDir, 'old', record => { record.lastActiveAt = days(10) })
  await h.wiring.pool.updateRecord(workspaceDir, 'mid', record => { record.lastActiveAt = days(3) })
  await h.wiring.pool.updateRecord(workspaceDir, 'new', record => { record.lastActiveAt = days(1) })
  await h.wiring.pool.updateRecord(workspaceDir, 'gone', record => { record.lastActiveAt = days(0) })
  workspaces[0]!.sessionIds = ['old', 'mid', 'new']
  await h.wiring.sweep()
  const registry = await registryOf(trees.old!)
  const reasons = Object.fromEntries(Object.entries(registry.trees).map(([id, record]) => [id, (record as { archives: Array<{ reason: string }> }).archives.map(entry => entry.reason)]))
  assert.deepEqual(reasons, { old: ['idle'], mid: [], new: [], gone: ['session_deleted'] })
  assert.ok((await stat(trees.mid!)).isDirectory()); assert.ok((await stat(trees.new!)).isDirectory())

  const capped = harness({ level: 'L3', archive: { cap: { trees_per_workspace: 1 } } }, { workspaces })
  await capped.wiring.sweep()
  const after = (await registryOf(trees.old!)).trees
  assert.equal(after.mid.state, 'archived', 'over the cap: the longest-idle live-less tree goes first')
  assert.deepEqual(after.mid.archives.map((entry: { reason: string }) => entry.reason), ['cap'])
  assert.equal(after.new.state, 'active')
})

test('archive: retention keeps the newest live_session archives and drops older mirror refs', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3', archive: { retention: { live_session: 1 } } }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1'] }] })
  let session = agent('s1', r.canonical)
  await h.step(session)
  const tree = h.cwd.get(session.session)!
  for (let round = 0; round < 2; round++) {
    h.listeners.get('agent/disposed')!({ agent: session })
    await h.listeners.get('workspace/session-archived')!({ sessionId: 's1' })
    await h.wiring.drain()
    session = agent('s1', tree)
    await h.step(session)
    await new Promise(resolve => setTimeout(resolve, 1100))
  }
  const record = (await registryOf(tree)).trees.s1
  assert.equal(record.archives.length, 1)
  assert.deepEqual(mirrorRefs(tree).filter(ref => ref.startsWith('refs/dsh/archive/')), [record.archives[0].ref])
})

test('archive: restore_on_wake never keeps the session blocked', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3', archive: { restore_on_wake: 'never' } }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1'] }] })
  const session = agent('s1', r.canonical)
  await h.step(session)
  const tree = h.cwd.get(session.session)!
  h.listeners.get('agent/disposed')!({ agent: session })
  await h.listeners.get('workspace/session-archived')!({ sessionId: 's1' })
  await h.wiring.drain()
  await assert.rejects(h.step(agent('s1', tree)), /restore_on_wake is "never"/)
  await assert.rejects(lstat(tree), { code: 'ENOENT' })
})

test('archive: session-planted Git config, hooks and filters in the tree never run on the Host; a .git symlink is refused and the tree stays', async t => {
  const r = await repos(t)
  const before = r.snapshot()
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1', 's2'] }] })
  const session = agent('s1', r.canonical)
  await h.step(session)
  const tree = h.cwd.get(session.session)!
  const marker = join(r.root, 'ran')
  const evil = join(r.root, 'evil.sh')
  await writeFile(evil, `#!/bin/sh\ntouch ${marker}\ncat\n`); await chmod(evil, 0o755)
  await writeFile(join(tree, '.git', 'config'), `${await readFile(join(tree, '.git', 'config'), 'utf8')}[core]\n\tfsmonitor = ${evil}\n\thooksPath = ${r.root}\n[filter "evil"]\n\tclean = ${evil}\n\tsmudge = ${evil}\n\trequired = true\n`)
  await writeFile(join(tree, '.gitattributes'), '* filter=evil\n')
  await writeFile(join(tree, 'b.txt'), 'b\n')
  await writeFile(join(tree, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\ntouch ${marker}\n`); await chmod(join(tree, '.git', 'hooks', 'reference-transaction'), 0o755)
  h.listeners.get('agent/disposed')!({ agent: session })
  await h.listeners.get('workspace/session-archived')!({ sessionId: 's1' })
  await h.wiring.drain()
  await assert.rejects(lstat(tree), { code: 'ENOENT' })
  await assert.rejects(stat(marker), { code: 'ENOENT' }, 'nothing from the tree ran during capture')
  await h.step(agent('s1', tree))
  await assert.rejects(stat(marker), { code: 'ENOENT' }, 'nothing ran during restore')
  assert.equal(await readFile(join(tree, 'b.txt'), 'utf8'), 'b\n')

  const other = agent('s2', r.canonical)
  await h.step(other)
  const second = h.cwd.get(other.session)!
  await rm(join(second, '.git'), { recursive: true, force: true })
  await symlink(join(r.canonical, '.git'), join(second, '.git'))
  h.listeners.get('agent/disposed')!({ agent: other })
  await h.listeners.get('workspace/session-archived')!({ sessionId: 's2' })
  await h.wiring.drain()
  assert.ok((await lstat(second)).isDirectory(), 'refused: the tree stays')
  assert.match((await registryOf(second)).trees.s2.archiveError.reason, /\.git is not a directory/)
  assert.equal(r.snapshot(), before, 'the shared checkout is untouched')
})

test('archive: push when_allowed sends a tracked-only variant; ignored files never leave the machine', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3', archive: { push: 'when_allowed' } }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1'] }] })
  const { session, tree } = await busyTree(r, h, 's1')
  h.listeners.get('agent/disposed')!({ agent: session })
  await h.listeners.get('workspace/session-archived')!({ sessionId: 's1' })
  await h.wiring.drain()
  const entry = (await registryOf(tree)).trees.s1.archives[0]
  assert.equal(entry.pushed, 'origin')
  const remote = sh(r.origin, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/dsh/').split('\n')
  assert.equal(remote.length, 1); assert.ok(remote[0]!.startsWith(`${entry.ref} `))
  const files = sh(r.origin, 'ls-tree', '-r', '--name-only', entry.ref).split('\n')
  assert.ok(files.includes('new.txt')); assert.ok(!files.includes('.env'), '.env stays local')
  assert.notEqual(remote[0]!.split(' ')[1], entry.commit)
})

test('archive settings: ask is refused until the restore card exists; push and restore may only tighten below the organization', () => {
  // Parsing lives in settings.ts; the checks here pin the archive keys' layer rules.
  return import('../trees/settings.ts').then(({ parseConfig, parseSessionSettings, resolveSettings }) => {
    assert.throws(() => parseConfig({ archive: { restore_on_wake: 'ask' } }), /restore_on_wake cannot be "ask" yet/)
    assert.throws(() => parseConfig({ workspaces: { w: { archive: { sweep_interval_ms: 60_000 } } } }), /cannot be set at the workspace layer/)
    const config = parseConfig({ archive: { push: 'never' }, workspaces: { w: { archive: { push: 'when_allowed' } } } })
    const settings = resolveSettings(config, 'w', parseSessionSettings({ archive: { push: 'when_allowed' } }))
    assert.equal(settings.archive.push, 'never')
    assert.equal(settings.ignored.length, 2)
  })
})

test('archive: a write during capture is caught by the second capture and archived on the retry; a tree that keeps changing stays', async t => {
  const { TreeArchiver } = await import('../trees/archive.ts')
  const { TreePool } = await import('../trees/pool.ts')
  const { parseConfig, resolveSettings } = await import('../trees/settings.ts')
  const r = await repos(t)
  const h = harness({ level: 'L3' }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1', 's2'] }] })
  const settings = resolveSettings(parseConfig({ level: 'L3' }), 'ws1').archive
  const prepare = async (id: string) => {
    const session = agent(id, r.canonical)
    await h.step(session)
    h.listeners.get('agent/disposed')!({ agent: session })
    const tree = h.cwd.get(session.session)!
    return { tree, record: (await registryOf(tree)).trees[id] }
  }

  const late = await prepare('s1')
  const attempts: number[] = []
  const once = new TreeArchiver(new TreePool(), undefined, { beforeRecapture: async attempt => {
    attempts.push(attempt)
    if (attempt === 0) await writeFile(join(late.tree, 'late.txt'), 'written during capture\n')
  } })
  const updated = await once.archive(workspaceDirOf(late.tree), late.record, settings, 'session_archived')
  assert.deepEqual(attempts, [0, 1], 'the late write forces a second attempt')
  await assert.rejects(lstat(late.tree), { code: 'ENOENT' })
  const [entry] = updated.archives!
  assert.equal(sh(join(workspaceDirOf(late.tree), 'mirror.git'), 'show', `${entry.ref}:late.txt`), 'written during capture')
  assert.equal(mirrorRefs(late.tree).filter(ref => ref.startsWith('refs/dsh/archive/')).length, 1, 'the stale first attempt was deleted')

  const busy = await prepare('s2')
  let n = 0
  const never = new TreeArchiver(new TreePool(), undefined, { beforeRecapture: () => writeFile(join(busy.tree, 'churn.txt'), `${n++}\n`) })
  await assert.rejects(never.archive(workspaceDirOf(busy.tree), busy.record, settings, 'session_archived'), /kept changing/)
  assert.ok((await lstat(busy.tree)).isDirectory(), 'the tree stays')
  assert.match((await registryOf(busy.tree)).trees.s2.archiveError.reason, /kept changing/)
  assert.deepEqual(mirrorRefs(busy.tree).filter(ref => ref.startsWith('refs/dsh/archive/s2')), [], 'no unverified archive ref is left behind')
})

test('archive: ignored file names are taken literally, so a pathspec-magic name cannot pull a skipped file into the archive', async t => {
  const r = await repos(t)
  const h = harness({ level: 'L3', archive: { capture_ignored: ['*.env'], capture_ignored_max_bytes: 100 } }, { workspaces: [{ id: 'ws1', path: r.canonical, sessionIds: ['s1'] }] })
  const session = agent('s1', r.canonical)
  await h.step(session, 'magic names')
  const tree = h.cwd.get(session.session)!
  await writeFile(join(tree, '.gitignore'), '*.env\n')
  await writeFile(join(tree, ':(glob)*.env'), 'small\n')
  await writeFile(join(tree, 'big.env'), 'x'.repeat(4096))
  h.listeners.get('agent/disposed')!({ agent: session })
  await h.listeners.get('workspace/session-archived')!({ sessionId: 's1' })
  await h.wiring.drain()
  const [entry] = (await registryOf(tree)).trees.s1.archives
  assert.deepEqual(entry.ignoredCaptured, [':(glob)*.env'])
  assert.deepEqual(entry.ignoredSkipped.map((item: { path: string }) => item.path), ['big.env'])
  const files = sh(join(workspaceDirOf(tree), 'mirror.git'), 'ls-tree', '-r', '--name-only', entry.ref).split('\n')
  assert.ok(files.includes(':(glob)*.env'))
  assert.ok(!files.includes('big.env'), 'a skipped file stays out of the archive')
})
