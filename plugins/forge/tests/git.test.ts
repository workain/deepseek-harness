/** Host-side Git hardening of the tree pool (harness-control#2263): environment, hooks, fs monitor and filters. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, realpath, rm, writeFile, chmod, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, gitEnvironment } from '../trees/git.ts'

test('git: inherited GIT_* variables are dropped and prompts are off', () => {
  const env = gitEnvironment({ PATH: '/bin', GIT_DIR: '/elsewhere', GIT_CONFIG_PARAMETERS: "'core.hooksPath=/tmp/x'", GIT_SSH_COMMAND: 'evil', HOME: '/h' })
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '0', LC_ALL: 'C' })
})

test('git: repository hooks, the fs monitor and an inherited GIT_DIR never run or redirect a Host command', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'forge-git-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo'); await mkdir(repo)
  execFileSync('git', ['init', '--quiet', repo])
  const marker = join(root, 'ran')
  await writeFile(join(repo, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\necho hook > ${marker}-hook\n`); await chmod(join(repo, '.git', 'hooks', 'pre-commit'), 0o755)
  await writeFile(join(root, 'monitor.sh'), `#!/bin/sh\necho monitor > ${marker}-monitor\n`); await chmod(join(root, 'monitor.sh'), 0o755)
  execFileSync('git', ['config', 'core.fsmonitor', join(root, 'monitor.sh')], { cwd: repo })
  await writeFile(join(repo, 'a.txt'), 'a\n')
  const previous = process.env.GIT_DIR
  process.env.GIT_DIR = join(root, 'nowhere')
  try {
    await git(['add', 'a.txt'], { cwd: repo, timeoutMs: 30_000 })
    await git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', 'x'], { cwd: repo, timeoutMs: 30_000 })
    await git(['status', '--porcelain'], { cwd: repo, timeoutMs: 30_000 })
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = previous
  }
  assert.equal(execFileSync('git', ['log', '--format=%s'], { cwd: repo, encoding: 'utf8' }).trim(), 'x', 'the commit landed in the working directory repository, not GIT_DIR')
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith('ran')), [], 'neither the hook nor the fs monitor ran')
})

test('git: a timeout kills the command and reports it', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'forge-git-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await assert.rejects(git(['-c', 'alias.wait=!sleep 5', 'wait'], { cwd: root, timeoutMs: 200 }), /timed out after 200 ms/)
})
