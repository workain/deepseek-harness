#!/usr/bin/env node
// The outside packages of a Host build come from outside-packages.json, a committed lock file, and from nowhere
// else (harness-control#2958). It holds the package-lock.json entries of every package that is not built here:
// path in the tree, version, address and integrity.
//
// assemble.mjs uses it in three steps:
//   1. writeLock() writes <out>/package-lock.json: the committed entries, plus one entry for each tarball of this
//      build, made from the package.json inside it. Without these npm drops nested entries, because the
//      package they belong to is unknown.
//   2. `npm install --package-lock-only` resolves the tree. npm keeps every entry that satisfies the ranges and
//      looks up the rest in the registry.
//   3. checkLock() refuses the build if an outside package was changed, added or dropped, and names the package
//      and both versions. Only after that does `npm ci` install, exactly from this lock file.
//
// To change an outside package on purpose, change outside-packages.json in the same commit. The refusal prints
// the entries npm resolved, in the form this file needs.
//
//   node workain/host-package/outside-packages.mjs --self-test                  # prove every refusal below fires
//   node workain/host-package/outside-packages.mjs --from <package-lock.json>   # rewrite outside-packages.json
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const committedFile = join(import.meta.dirname, 'outside-packages.json')
const COMPARED = ['name', 'version', 'resolved', 'integrity']
const COPIED = ['license', 'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'engines', 'os', 'cpu', 'bin']

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
const sorted = packages => Object.fromEntries(Object.keys(packages).sort().map(path => [path, packages[path]]))

/** The package.json inside a .tgz, read with tar (always present on the runner and the box). */
export function packedManifest(tarball) {
  return JSON.parse(execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8' }))
}

/** Every entry of a package-lock.json that is neither the root nor one of this build's own tarballs. */
function outsideOf(lock) {
  return Object.fromEntries(Object.entries(lock.packages).filter(([path, entry]) => path !== '' && !entry.resolved?.startsWith('file:')))
}

/** The lock file entry of one of this build's own tarballs. */
function ownEntry(out, spec, optional) {
  const file = join(out, spec.slice('file:'.length))
  const manifest = packedManifest(file)
  const entry = { version: manifest.version, resolved: spec, integrity: `sha512-${createHash('sha512').update(readFileSync(file)).digest('base64')}` }
  for (const key of COPIED) if (manifest[key] !== undefined) entry[key] = manifest[key]
  if (['preinstall', 'install', 'postinstall'].some(name => manifest.scripts?.[name] !== undefined)) entry.hasInstallScript = true
  if (optional) entry.optional = true
  return entry
}

/** Write <out>/package-lock.json from the committed outside packages and the tarballs <out>/package.json names. */
export function writeLock(out, committed = readJson(committedFile)) {
  const { name, version, dependencies = {}, optionalDependencies = {} } = readJson(join(out, 'package.json'))
  const packages = { ...committed.packages }
  for (const [list, optional] of [[dependencies, false], [optionalDependencies, true]]) {
    for (const [pkg, spec] of Object.entries(list)) packages[`node_modules/${pkg}`] = ownEntry(out, spec, optional)
  }
  const root = { name, version, dependencies, optionalDependencies }
  writeJson(join(out, 'package-lock.json'), { name, version, lockfileVersion: 3, requires: true, packages: { '': root, ...sorted(packages) } })
}

/** Throw unless the outside packages npm resolved in <out>/package-lock.json are the committed ones. */
export function checkLock(out, committed = readJson(committedFile)) {
  const resolved = outsideOf(readJson(join(out, 'package-lock.json')))
  const problems = []
  const changed = {}
  for (const path of [...new Set([...Object.keys(committed.packages), ...Object.keys(resolved)])].sort()) {
    const was = committed.packages[path]
    const is = resolved[path]
    const fields = COMPARED.filter(key => was?.[key] !== is?.[key])
    if (was && is && fields.length === 0) continue
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)
    const detail = was?.version === is?.version ? ` (same version, different ${fields.join(' and ')})` : ''
    problems.push(`${name}: outside-packages.json has ${was?.version ?? 'no version'}, npm resolved ${is?.version ?? 'none'}${detail} [${path}]`)
    if (is) changed[path] = is
  }
  if (problems.length === 0) return Object.keys(resolved).length
  throw new Error(`${problems.length} outside package(s) differ from workain/host-package/outside-packages.json:\n  ${problems.join('\n  ')}\n`
    + `If this is intended, change outside-packages.json. The entries npm resolved:\n${JSON.stringify(changed, null, 2)}`)
}

function selfTest() {
  const out = mkdtempSync(join(tmpdir(), 'outside-packages-'))
  try {
    mkdirSync(join(out, 'stage', 'package'), { recursive: true })
    mkdirSync(join(out, 'packages'))
    writeJson(join(out, 'stage', 'package', 'package.json'), { name: '@x/own', version: '1.0.0', dependencies: { dep: '^1.0.0' }, scripts: { postinstall: 'true' } })
    execFileSync('tar', ['-czf', join(out, 'packages', 'own.tgz'), '-C', join(out, 'stage'), 'package'])
    writeJson(join(out, 'package.json'), { name: 'host', version: '1.0.0', dependencies: { '@x/own': 'file:packages/own.tgz' } })
    const entry = (name, version) => ({ version, resolved: `https://registry.example/${name}-${version}.tgz`, integrity: `sha512-${name}-${version}` })
    const nested = 'node_modules/@x/own/node_modules/dep'
    const committed = { packages: { 'node_modules/dep': entry('dep', '1.0.0'), [nested]: entry('dep', '1.1.0') } }
    const lockFile = join(out, 'package-lock.json')

    writeLock(out, committed)
    const own = readJson(lockFile).packages['node_modules/@x/own']
    if (own?.version !== '1.0.0' || own.dependencies?.dep !== '^1.0.0' || own.hasInstallScript !== true || !own.integrity.startsWith('sha512-')) {
      throw new Error(`self-test: the entry of an own tarball is wrong: ${JSON.stringify(own)}`)
    }
    console.log('  ok: an own tarball gets its lock file entry')

    const cases = [
      ['the committed tree', () => {}, null],
      ['another version', p => { p['node_modules/dep'] = entry('dep', '1.2.0') }, /^ {2}dep: outside-packages\.json has 1\.0\.0, npm resolved 1\.2\.0 \[node_modules\/dep\]$/m],
      ['another nested version', p => { p[nested] = entry('dep', '1.3.0') }, /has 1\.1\.0, npm resolved 1\.3\.0 \[node_modules\/@x\/own\/node_modules\/dep\]/],
      ['an added package', p => { p['node_modules/@y/new'] = entry('new', '3.0.0') }, /@y\/new: outside-packages\.json has no version, npm resolved 3\.0\.0/],
      ['a dropped package', p => { delete p[nested] }, /dep: outside-packages\.json has 1\.1\.0, npm resolved none/],
      ['other content under the same version', p => { p['node_modules/dep'].integrity = 'sha512-other' }, /1\.0\.0 \(same version, different integrity\)/],
    ]
    for (const [label, change, expected] of cases) {
      writeLock(out, committed)
      const lock = readJson(lockFile)
      change(lock.packages)
      writeJson(lockFile, lock)
      let error = null
      try { checkLock(out, committed) } catch (caught) { error = caught }
      if (expected === null && error !== null) throw new Error(`self-test: ${label} was refused: ${error.message}`)
      if (expected !== null && (error === null || !expected.test(error.message))) {
        throw new Error(`self-test: ${label} was ${error === null ? 'accepted' : `refused for the wrong reason: ${error.message}`}`)
      }
      console.log(`  ok: ${label} ${expected === null ? 'passes' : 'is refused'}`)
    }
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--self-test') {
    selfTest()
    console.log('outside-packages self-test passed')
  } else if (process.argv[2] === '--from' && process.argv[3]) {
    const packages = sorted(outsideOf(readJson(process.argv[3])))
    writeJson(committedFile, { packages })
    console.log(`outside-packages.json: ${Object.keys(packages).length} packages`)
  } else {
    throw new Error('usage: outside-packages.mjs --self-test | --from <package-lock.json>')
  }
}
