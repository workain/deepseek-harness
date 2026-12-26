#!/usr/bin/env node
// The outside packages of a Host build come from outside-packages.json, a committed lock file, and from nowhere
// else (harness-control#2958). `packages` holds the package-lock.json entries of every package that is not built
// here: path in the tree, version, address and integrity. `notInstalled` names those npm leaves out on linux-x64,
// the platform of the build. All others must be installed. The list is taken from a real install: a rule made
// from `os`, `cpu` and `libc` would expect packages npm does not install.
//
// assemble.mjs uses it in four steps:
//   1. writeLock() writes <out>/package-lock.json: the committed entries, plus one entry for each tarball of this
//      build, made from the package.json inside it. Without these npm drops nested entries, because the
//      package they belong to is unknown.
//   2. `npm install --package-lock-only` resolves the tree. npm keeps every entry that satisfies the ranges and
//      looks up the rest in the registry.
//   3. checkLock() refuses the build if an outside package was changed, added or dropped, and names the package
//      and both versions. It also refuses an address outside the public registry and an entry without sha512.
//      Only after that does `npm ci` install, exactly from this lock file.
//   4. checkInstalled() compares what is installed. `npm ci` leaves out an optional package it cannot download, or
//      whose content is wrong, and still reports success.
//
// To change an outside package on purpose, change outside-packages.json in the same commit. The refusal prints
// the entries npm resolved, in the form this file needs.
//
//   node workain/host-package/outside-packages.mjs --self-test                  # prove every refusal below fires
//   node workain/host-package/outside-packages.mjs --from <installed Host tree> # rewrite outside-packages.json
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const committedFile = join(import.meta.dirname, 'outside-packages.json')
const REGISTRY = 'https://registry.npmjs.org/'
const COMPARED = ['name', 'version', 'resolved', 'integrity']
const COPIED = ['license', 'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'engines', 'os', 'cpu', 'bin']

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
const sorted = packages => Object.fromEntries(Object.keys(packages).sort().map(path => [path, packages[path]]))

/** The package.json inside a .tgz, read with tar (always present on the runner and the box). */
export function packedManifest(tarball) {
  return JSON.parse(execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8' }))
}

/** Every entry of <out>/<lockPath> except the root and exactly the tarballs <out>/package.json names. */
function outsideOf(out, lockPath) {
  const { dependencies = {}, optionalDependencies = {} } = readJson(join(out, 'package.json'))
  const own = new Map(Object.entries({ ...dependencies, ...optionalDependencies }).map(([name, spec]) => [`node_modules/${name}`, spec]))
  const { packages } = readJson(join(out, lockPath))
  return Object.fromEntries(Object.entries(packages).filter(([path, entry]) => path !== '' && !(own.has(path) && own.get(path) === entry.resolved)))
}

const nameOf = path => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)

/** The outside packages npm recorded as installed in <out>, without those whose folder is not there. */
function installedIn(out) {
  return Object.fromEntries(Object.entries(outsideOf(out, 'node_modules/.package-lock.json')).filter(([path]) => existsSync(join(out, path, 'package.json'))))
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
  const resolved = outsideOf(out, 'package-lock.json')
  const problems = []
  const changed = {}
  for (const path of [...new Set([...Object.keys(committed.packages), ...Object.keys(resolved)])].sort()) {
    const was = committed.packages[path]
    const is = resolved[path]
    const fields = COMPARED.filter(key => was?.[key] !== is?.[key])
    const name = nameOf(path)
    if (is && !is.resolved?.startsWith(REGISTRY)) problems.push(`${name}: the address ${is.resolved} is not on ${REGISTRY} [${path}]`)
    if (is && !is.integrity?.startsWith('sha512-')) problems.push(`${name}: no sha512 integrity [${path}]`)
    if (was && is && fields.length === 0) continue
    const detail = was?.version === is?.version ? ` (same version, different ${fields.join(' and ')})` : ''
    problems.push(`${name}: outside-packages.json has ${was?.version ?? 'no version'}, npm resolved ${is?.version ?? 'none'}${detail} [${path}]`)
    if (is) changed[path] = is
  }
  if (problems.length === 0) return Object.keys(resolved).length
  throw new Error(`the outside packages are not the ones in workain/host-package/outside-packages.json:\n  ${problems.join('\n  ')}\n`
    + `If this is intended, change outside-packages.json. The entries npm resolved:\n${JSON.stringify(changed, null, 2)}`)
}

/** Throw unless exactly the committed outside packages are installed in <out>, except those in `notInstalled`. */
export function checkInstalled(out, committed = readJson(committedFile)) {
  const installed = installedIn(out)
  const leftOut = new Set(committed.notInstalled)
  const problems = []
  for (const path of [...new Set([...Object.keys(committed.packages), ...Object.keys(installed)])].sort()) {
    const was = committed.packages[path]
    const is = installed[path]
    const label = `${nameOf(path)}@${(was ?? is).version}`
    if (!is && !leftOut.has(path)) problems.push(`${label}: not installed [${path}]`)
    else if (is && (!was || leftOut.has(path))) problems.push(`${label}: installed, but not expected on this platform [${path}]`)
    else if (is && COMPARED.some(key => was[key] !== is[key])) problems.push(`${label}: installed as ${is.version} with ${is.integrity} [${path}]`)
  }
  if (problems.length === 0) return Object.keys(installed).length
  throw new Error(`the installed outside packages are not the ones in workain/host-package/outside-packages.json:\n  ${problems.join('\n  ')}\n`
    + 'npm leaves out an optional package it cannot download or whose content is wrong; its log above has the reason.')
}

function selfTest() {
  const out = mkdtempSync(join(tmpdir(), 'outside-packages-'))
  try {
    mkdirSync(join(out, 'stage', 'package'), { recursive: true })
    mkdirSync(join(out, 'packages'))
    writeJson(join(out, 'stage', 'package', 'package.json'), { name: '@x/own', version: '1.0.0', dependencies: { dep: '^1.0.0' }, scripts: { postinstall: 'true' } })
    execFileSync('tar', ['-czf', join(out, 'packages', 'own.tgz'), '-C', join(out, 'stage'), 'package'])
    writeJson(join(out, 'package.json'), { name: 'host', version: '1.0.0', dependencies: { '@x/own': 'file:packages/own.tgz' } })
    const entry = (name, version) => ({ version, resolved: `${REGISTRY}${name}/-/${name}-${version}.tgz`, integrity: `sha512-${name}-${version}` })
    const nested = 'node_modules/@x/own/node_modules/dep'
    const committed = {
      packages: { 'node_modules/dep': entry('dep', '1.0.0'), [nested]: entry('dep', '1.1.0'), 'node_modules/other-os': { ...entry('other-os', '1.0.0'), optional: true } },
      notInstalled: ['node_modules/other-os'],
    }
    const lockFile = join(out, 'package-lock.json')

    writeLock(out, committed)
    const own = readJson(lockFile).packages['node_modules/@x/own']
    if (own?.version !== '1.0.0' || own.dependencies?.dep !== '^1.0.0' || own.hasInstallScript !== true || !own.integrity.startsWith('sha512-')) {
      throw new Error(`self-test: the entry of an own tarball is wrong: ${JSON.stringify(own)}`)
    }
    console.log('  ok: an own tarball gets its lock file entry')

    /** Run one case and compare the refusal; `expected` null means it must pass. */
    const expectCase = (label, check, expected) => {
      let error = null
      try { check() } catch (caught) { error = caught }
      if (expected === null && error !== null) throw new Error(`self-test: ${label} was refused: ${error.message}`)
      if (expected !== null && (error === null || !expected.test(error.message))) {
        throw new Error(`self-test: ${label} was ${error === null ? 'accepted' : `refused for the wrong reason: ${error.message}`}`)
      }
      console.log(`  ok: ${label} ${expected === null ? 'passes' : 'is refused'}`)
    }
    const cases = [
      ['the committed tree', () => {}, null],
      ['another version', p => { p['node_modules/dep'] = entry('dep', '1.2.0') }, /^ {2}dep: outside-packages\.json has 1\.0\.0, npm resolved 1\.2\.0 \[node_modules\/dep\]$/m],
      ['another nested version', p => { p[nested] = entry('dep', '1.3.0') }, /has 1\.1\.0, npm resolved 1\.3\.0 \[node_modules\/@x\/own\/node_modules\/dep\]/],
      ['an added package', p => { p['node_modules/@y/new'] = entry('new', '3.0.0') }, /@y\/new: outside-packages\.json has no version, npm resolved 3\.0\.0/],
      ['a dropped package', p => { delete p[nested] }, /dep: outside-packages\.json has 1\.1\.0, npm resolved none/],
      ['other content under the same version', p => { p['node_modules/dep'].integrity = 'sha512-other' }, /1\.0\.0 \(same version, different integrity\)/],
      ['a file address this build did not write', p => { p['node_modules/extra'] = { version: '1.0.0', resolved: 'file:packages/extra.tgz', integrity: 'sha512-x' } }, /extra: outside-packages\.json has no version/],
    ]
    for (const [label, change, expected] of cases) {
      writeLock(out, committed)
      const lock = readJson(lockFile)
      change(lock.packages)
      writeJson(lockFile, lock)
      expectCase(label, () => checkLock(out, committed), expected)
    }
    for (const [label, change, expected] of [
      ['a committed address outside the registry', { resolved: 'https://elsewhere.example/dep.tgz' }, /dep: the address https:\/\/elsewhere\.example\/dep\.tgz is not on/],
      ['a committed entry without sha512', { integrity: 'sha1-x' }, /dep: no sha512 integrity/],
    ]) {
      const list = { ...committed, packages: { ...committed.packages, 'node_modules/dep': { ...committed.packages['node_modules/dep'], ...change } } }
      writeLock(out, list)
      expectCase(label, () => checkLock(out, list), expected)
    }

    const install = (change = () => {}) => {
      rmSync(join(out, 'node_modules'), { recursive: true, force: true })
      writeLock(out, committed)
      const { packages } = readJson(lockFile)
      delete packages['']
      delete packages['node_modules/other-os']
      change(packages)
      for (const [path, { version }] of Object.entries(packages)) {
        mkdirSync(join(out, path), { recursive: true })
        writeJson(join(out, path, 'package.json'), { version })
      }
      writeJson(join(out, 'node_modules', '.package-lock.json'), { packages })
    }
    for (const [label, change, expected] of [
      ['the committed install', () => {}, null],
      ['an install that lacks a package', p => { delete p[nested] }, /dep@1\.1\.0: not installed \[node_modules\/@x\/own\/node_modules\/dep\]/],
      ['an install with a package of another platform', p => { p['node_modules/other-os'] = committed.packages['node_modules/other-os'] }, /other-os@1\.0\.0: installed, but not expected/],
      ['an install with an unknown package', p => { p['node_modules/new'] = entry('new', '3.0.0') }, /new@3\.0\.0: installed, but not expected/],
      ['an install with another version', p => { p['node_modules/dep'] = entry('dep', '1.2.0') }, /dep@1\.0\.0: installed as 1\.2\.0/],
    ]) {
      install(change)
      expectCase(label, () => checkInstalled(out, committed), expected)
    }
    install()
    rmSync(join(out, 'node_modules', 'dep'), { recursive: true })
    expectCase('an install npm recorded without its folder', () => checkInstalled(out, committed), /dep@1\.0\.0: not installed/)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--self-test') {
    selfTest()
    console.log('outside-packages self-test passed')
  } else if (process.argv[2] === '--from' && process.argv[3]) {
    const packages = sorted(outsideOf(process.argv[3], 'package-lock.json'))
    const installed = installedIn(process.argv[3])
    const notInstalled = Object.keys(packages).filter(path => !(path in installed))
    writeJson(committedFile, { packages, notInstalled })
    console.log(`outside-packages.json: ${Object.keys(packages).length} packages, ${notInstalled.length} of them not installed on this platform`)
  } else {
    throw new Error('usage: outside-packages.mjs --self-test | --from <installed Host tree>')
  }
}
