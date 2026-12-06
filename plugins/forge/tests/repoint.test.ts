/** Re-point plan for imported repository workspaces: read-only, git checkouts only. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { overridesYaml, parseArgs, plan } from '../scripts/repoint-workspaces.mjs'

test('plans level overrides for canonical checkouts only and writes nothing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-repoint-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const canonical = join(root, 'proj'); const folder = join(root, 'notes'); const linked = join(root, 'task')
  execFileSync('git', ['init', '--quiet', canonical]); await mkdir(folder); await mkdir(linked); await writeFile(join(linked, '.git'), 'gitdir: /x\n')
  const home = join(root, 'dsh'); await mkdir(join(home, 'storages'), { recursive: true })
  const store = { unit: { name: 'workspace', version: 1 }, global: { initialized: true, workspaceIds: ['w1', 'w2', 'w3', 'w4'] }, tables: { workspaces: {
    w1: { path: canonical, title: 'proj', sessionIds: ['s1'] }, w2: { path: folder, title: 'notes', sessionIds: [] },
    w3: { path: linked, title: 'task', sessionIds: [] }, w4: { path: join(root, 'gone'), title: 'gone', sessionIds: [] },
  } } }
  const text = JSON.stringify(store); await writeFile(join(home, 'storages', 'workspace.json'), text)
  const result = await plan(parseArgs(['--dsh-home', home, '--level', 'L3']))
  assert.deepEqual(result.overrides, { w1: { level: 'L3' } })
  assert.deepEqual(result.anchors, [{ id: 'w1', title: 'proj', from: canonical, to: join(root, '.worktrees', 'dsh', 'ws-w1', 'anchor') }])
  assert.deepEqual(result.skipped.map(s => [s.id, s.reason]), [['w2', 'not a git checkout (stays L0)'], ['w3', 'already a per-task worktree'], ['w4', 'path does not exist']])
  assert.equal(overridesYaml(result.overrides), 'branchesInSessions:\n  workspaces:\n    "w1": { level: L3 }')
  assert.equal(await readFile(join(home, 'storages', 'workspace.json'), 'utf8'), text, 'the store is not written')
  assert.throws(() => parseArgs(['--dsh-home', 'relative']), /absolute/)
  assert.throws(() => parseArgs(['--dsh-home', '/x', '--level', 'L0']), /--level/)
})
