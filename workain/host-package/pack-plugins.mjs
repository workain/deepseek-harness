#!/usr/bin/env node
// Build and pack every plugin listed under `bundled` in plugins.json, each from a pinned source.
//
//   node workain/host-package/pack-plugins.mjs --out <dir>
//
// In-tree plugins build from this checkout; git plugins are fetched at their exact sha (never a
// branch). A plugin with a package-lock.json installs with `npm ci`; the tarball is produced by
// `npm pack --ignore-scripts`. A `vendored` plugin is not built here: its tarball, packed by the
// plugin's own repository (`npm run pack:host`) and committed under vendor/, is checked against the
// row's sha256 and source commit (the packed `workainSource` stamp, tree-packages.mjs) and copied as
// is; that is how a private source repository is bundled without a token (harness-control#2272).
// Writes <dir>/*.tgz and <dir>/plugins.lock.json, which records each plugin's name, version, source
// sha, engines.dsh and the tarball's sha256.
//
// A git repo is fetched over https; when PLUGIN_REPO_TOKEN is set it is sent as a basic-auth
// header through GIT_CONFIG_* variables (never on argv), which is how a private repo is read.
// A git source may name `path`, the package directory inside that repository.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { verifyVendoredTarball } from './tree-packages.mjs'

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

/** A `vendored` bundled row: verify the committed tarball against its pins and copy it unchanged. */
function vendored(entry, index, out, base = here) {
  const at = `plugins.json bundled[${index}] (${entry.name ?? 'unnamed'})`
  if (Array.isArray(entry.build) && entry.build.length > 0) throw new Error(`${at}: a vendored plugin is packed by its own repository; \`build\` must be empty`)
  const verified = verifyVendoredTarball(entry, at, base)
  const tarball = basename(verified.file)
  if (existsSync(join(out, tarball))) throw new Error(`${at}: ${tarball} already exists in ${out}`)
  copyFileSync(verified.file, join(out, tarball))
  if (sha256(join(out, tarball)) !== verified.sha256) throw new Error(`${at}: tarball changed while copying`)
  console.log(`vendored ${verified.name}@${verified.version} from ${verified.source.repo}@${verified.source.commit} (sha256 ${verified.sha256})`)
  return {
    name: verified.name,
    version: verified.version,
    engines_dsh: verified.manifest.engines?.dsh ?? null,
    source: { repo: verified.source.repo, sha: verified.source.commit },
    tarball,
    sha256: verified.sha256,
  }
}

/**
 * Refuse a `bundled` list in which a row has no name or two rows share one (harness-control#2272). Two rows
 * of one name, at different versions or sources, would both be packed and installed; which one the Host
 * loads is then an accident of order. `tree` rows get the same check in tree-packages.mjs.
 */
function checkBundledNames(bundled) {
  if (!Array.isArray(bundled)) throw new Error('plugins.json: `bundled` must be a list')
  const seen = new Map()
  for (const [index, entry] of bundled.entries()) {
    const at = `plugins.json bundled[${index}]`
    if (typeof entry?.name !== 'string' || entry.name === '') throw new Error(`${at}: \`name\` must be a non-empty string`)
    if (seen.has(entry.name)) throw new Error(`${at} (${entry.name}): listed twice, also at bundled[${seen.get(entry.name)}]`)
    seen.set(entry.name, index)
  }
}

function verifySourceManifest(entry, manifest, source) {
  if (manifest.name !== entry.name) throw new Error(`${source} is ${manifest.name}, plugins.json expects ${entry.name}`)
  if (entry.version !== undefined && manifest.version !== entry.version) {
    throw new Error(`${source} contains ${entry.name}@${manifest.version}, plugins.json expects ${entry.name}@${entry.version}`)
  }
}

/** Pack every `bundled` row of `listFile` into `out` and write plugins.lock.json. */
function pack(listFile, out) {
  mkdirSync(out, { recursive: true })
  const list = JSON.parse(readFileSync(listFile, 'utf8'))
  checkBundledNames(list.bundled)
  const lock = []
  for (const [index, entry] of list.bundled.entries()) {
    if (entry.source?.kind === 'vendored') {
      // A vendored row's `tarball` is relative to the directory of the list that names it.
      lock.push(vendored(entry, index, out, dirname(listFile)))
      continue
    }
    const { dir, sha, repo, path } = sourceDir(entry)
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    verifySourceManifest(entry, manifest, `${repo}@${sha}`)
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

function main() {
  const { values } = parseArgs({ options: { out: { type: 'string' }, list: { type: 'string' } } })
  if (!values.out) throw new Error('usage: pack-plugins.mjs --out <dir> [--list plugins.json]')
  pack(values.list ? resolve(values.list) : join(here, 'plugins.json'), resolve(values.out))
}

/** Prove a vendored row is copied with its engines.dsh, and that each refusal fires. Offline. */
function selfTest() {
  const pin = { name: '@local/dsh-session-messenger', version: '0.3.2' }
  verifySourceManifest(pin, pin, 'fixture')
  let mismatch
  try { verifySourceManifest(pin, { ...pin, version: '0.3.1' }, 'fixture') } catch (error) { mismatch = error }
  if (!mismatch?.message.includes('plugins.json expects @local/dsh-session-messenger@0.3.2')) {
    throw new Error('self-test: source older than the declared version was not refused', { cause: mismatch })
  }
  console.log('  ok: the declared source version is required')
  const dir = mkdtempSync(join(tmpdir(), 'pack-plugins-'))
  try {
    const commit = 'a'.repeat(40)
    mkdirSync(join(dir, 'stage', 'package'), { recursive: true })
    writeFileSync(join(dir, 'stage', 'package', 'package.json'), JSON.stringify({ name: '@x/p', version: '1.0.0', engines: { dsh: '>=1' }, workainSource: { repo: 'o/r', commit } }))
    execFileSync('tar', ['-czf', join(dir, 'p-1.0.0.tgz'), '-C', join(dir, 'stage'), 'package'])
    const row = { name: '@x/p', version: '1.0.0', source: { kind: 'vendored', repo: 'o/r', commit }, tarball: 'p-1.0.0.tgz', sha256: sha256(join(dir, 'p-1.0.0.tgz')), build: [] }
    let n = 0
    const attempt = entry => {
      const out = join(dir, `out-${n++}`)
      mkdirSync(out)
      return { out, record: vendored(entry, 0, out, dir) }
    }
    const { out, record } = attempt(row)
    if (record.engines_dsh !== '>=1' || record.source.sha !== commit || record.source.repo !== 'o/r' || record.tarball !== 'p-1.0.0.tgz' || sha256(join(out, record.tarball)) !== row.sha256) {
      throw new Error(`self-test: a good vendored row gave ${JSON.stringify(record)}`)
    }
    console.log('  ok: a good vendored row is copied unchanged, with engines.dsh and source')
    const cases = [
      ['a build step', { ...row, build: [['npm', 'ci']] }, /`build` must be empty/],
      ['a changed tarball', { ...row, sha256: 'b'.repeat(64) }, /has sha256/],
      ['another commit', { ...row, source: { ...row.source, commit: 'c'.repeat(40) } }, /workainSource\.commit/],
      ['another repository', { ...row, source: { ...row.source, repo: 'o/other' } }, /workainSource\.repo/],
      ['another version', { ...row, version: '2.0.0' }, /version "1\.0\.0"/],
      ['a path outside', { ...row, tarball: '../p-1.0.0.tgz' }, /must stay inside/],
    ]
    for (const [label, entry, expected] of cases) {
      let error = null
      try { attempt(entry) } catch (caught) { error = caught }
      if (error === null || !expected.test(error.message)) throw new Error(`self-test: ${label} was ${error === null ? 'accepted' : `refused for the wrong reason: ${error.message}`}`)
      console.log(`  ok: ${label} is refused`)
    }
    // Duplicate bundled names are refused at load, before anything is packed (harness-control#2272).
    const other = { name: '@x/q', source: { kind: 'git', repo: 'o/q', sha: 'd'.repeat(40) }, build: [] }
    checkBundledNames([row, other])
    console.log('  ok: distinct bundled names are accepted')
    // Vendored rows only, so the check runs offline. Both versions are real, valid tarballs: without the
    // check, [row, row2] packs cleanly and both reach the Host.
    mkdirSync(join(dir, 'stage2', 'package'), { recursive: true })
    writeFileSync(join(dir, 'stage2', 'package', 'package.json'), JSON.stringify({ name: '@x/p', version: '2.0.0', engines: { dsh: '>=1' }, workainSource: { repo: 'o/r', commit } }))
    execFileSync('tar', ['-czf', join(dir, 'p-2.0.0.tgz'), '-C', join(dir, 'stage2'), 'package'])
    const row2 = { ...row, version: '2.0.0', tarball: 'p-2.0.0.tgz', sha256: sha256(join(dir, 'p-2.0.0.tgz')) }
    attempt(row2)
    const lists = [
      ['one name at two versions', [row, row2], /bundled\[1\] \(@x\/p\): listed twice, also at bundled\[0\]/],
      ['one name from two sources', [row, other, { ...other, name: '@x/p' }], /bundled\[2\] \(@x\/p\): listed twice/],
      ['a bundled name listed twice', [row, row], /listed twice/],
      ['a row without a name', [row, { ...row, name: undefined }], /`name` must be a non-empty string/],
    ]
    for (const [label, bundled, expected] of lists) {
      const listFile = join(dir, `list-${n}.json`)
      writeFileSync(listFile, JSON.stringify({ bundled }))
      const out = join(dir, `out-${n++}`)
      let error = null
      try { pack(listFile, out) } catch (caught) { error = caught }
      if (error === null || !expected.test(error.message)) throw new Error(`self-test: ${label} was ${error === null ? 'accepted' : `refused for the wrong reason: ${error.message}`}`)
      if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`self-test: ${label} packed ${readdirSync(out).join(', ')} before it was refused`)
      console.log(`  ok: ${label} is refused at load`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv.includes('--self-test')) {
  selfTest()
  console.log('pack-plugins self-test passed')
} else {
  main()
}
