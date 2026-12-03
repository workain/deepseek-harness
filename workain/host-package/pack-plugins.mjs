#!/usr/bin/env node
// Build and pack every plugin listed under `bundled` in plugins.json, each from a pinned source.
//
//   node workain/host-package/pack-plugins.mjs --out <dir>
//
// In-tree plugins build from this checkout; git plugins are fetched at their exact sha (never a
// branch). A plugin with a package-lock.json installs with `npm ci`; the tarball is produced by
// `npm pack --ignore-scripts`. Writes <dir>/*.tgz and <dir>/plugins.lock.json, which records each
// plugin's name, version, source sha, engines.dsh and the tarball's sha256.
//
// A git repo is fetched over https; when PLUGIN_REPO_TOKEN is set it is sent as a basic-auth
// header through GIT_CONFIG_* variables (never on argv), which is how a private repo is read.
// A git source may name `path`, the package directory inside that repository.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../..')

function run(cmd, args, cwd, env = process.env) {
  console.log(`$ (${cwd}) ${cmd} ${args.join(' ')}`)
  return execFileSync(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' })
}

function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  const token = process.env.PLUGIN_REPO_TOKEN
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader'
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`
  }
  return env
}

function sourceDir(entry) {
  const src = entry.source
  if (src.kind === 'in-tree') return { dir: resolve(repoRoot, src.path), sha: run('git', ['rev-parse', 'HEAD'], repoRoot).trim(), repo: 'this checkout', path: src.path }
  if (src.kind !== 'git') throw new Error(`${entry.name}: unknown source kind ${src.kind}`)
  if (!/^[0-9a-f]{40}$/.test(src.sha)) throw new Error(`${entry.name}: source.sha must be a full 40-hex commit, got ${src.sha}`)
  const dir = mkdtempSync(join(tmpdir(), 'workain-plugin-'))
  const env = gitEnv()
  run('git', ['init', '-q'], dir, env)
  run('git', ['remote', 'add', 'origin', `https://github.com/${src.repo}.git`], dir, env)
  try {
    run('git', ['fetch', '-q', '--depth', '1', 'origin', src.sha], dir, env)
  } catch (error) {
    const hint = process.env.PLUGIN_REPO_TOKEN ? 'PLUGIN_REPO_TOKEN is set but cannot read it' : 'a private repository needs the PLUGIN_REPO_TOKEN secret (contents: read on that repository)'
    throw new Error(`${entry.name}: cannot fetch ${src.repo}@${src.sha}: ${hint}`, { cause: error })
  }
  run('git', ['checkout', '-q', '--detach', 'FETCH_HEAD'], dir, env)
  const head = run('git', ['rev-parse', 'HEAD'], dir).trim()
  if (head !== src.sha) throw new Error(`${entry.name}: fetched ${head}, expected ${src.sha}`)
  if (src.path !== undefined && (src.path.startsWith('/') || src.path.split('/').includes('..'))) {
    throw new Error(`${entry.name}: source.path must stay inside the repository, got ${src.path}`)
  }
  return { dir: src.path ? join(dir, src.path) : dir, sha: head, repo: src.repo, ...(src.path ? { path: src.path } : {}) }
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function main() {
  const { values } = parseArgs({ options: { out: { type: 'string' }, list: { type: 'string' } } })
  if (!values.out) throw new Error('usage: pack-plugins.mjs --out <dir> [--list plugins.json]')
  const out = resolve(values.out)
  mkdirSync(out, { recursive: true })
  const list = JSON.parse(readFileSync(values.list ? resolve(values.list) : join(here, 'plugins.json'), 'utf8'))
  const lock = []
  for (const entry of list.bundled) {
    const { dir, sha, repo, path } = sourceDir(entry)
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (manifest.name !== entry.name) throw new Error(`${repo}@${sha} is ${manifest.name}, plugins.json expects ${entry.name}`)
    for (const [cmd, ...args] of entry.build) run(cmd, args, dir)
    const before = new Set(readdirSync(out))
    run('npm', ['pack', '--workspaces=false', '--ignore-scripts', '--pack-destination', out], dir)
    const created = readdirSync(out).filter(name => name.endsWith('.tgz') && !before.has(name))
    if (created.length !== 1) throw new Error(`${entry.name}: npm pack produced ${created.length} tarballs`)
    const tarball = created[0]
    lock.push({
      name: manifest.name,
      version: manifest.version,
      engines_dsh: manifest.engines?.dsh ?? null,
      source: { repo, ...(path ? { path } : {}), sha },
      tarball,
      sha256: sha256(join(out, tarball)),
    })
  }
  writeFileSync(join(out, 'plugins.lock.json'), `${JSON.stringify({ bundled: lock, pending: list.pending ?? [], external: list.external ?? [] }, null, 2)}\n`)
  console.log(`packed ${lock.length} plugin(s) into ${out}`)
}

main()
