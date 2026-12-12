#!/usr/bin/env node
// Verify the packages plugins.json lists under `tree`: packages installed into the Host tree itself (its
// node_modules), not into a profile (harness-control#2270). There are none since harness-control#2443 S6b: the
// organization-admin plugin (workain/org_admin) and the UI kit its client requires (workain/ui_kit), the two that
// were here, ship as plugin releases into the profile, and a tree copy would shadow them. This workflow's token cannot read another private
// repository and no long-lived secret is wanted, so its packed tarball is vendored here and pinned twice:
//
//   - `sha256` of the vendored file, and
//   - `source.commit` (with `source.repo`, `name` and `version`), which must equal the `workainSource` stamp
//     that the pack (`npm run pack:host`, or pack-tree-package.mjs) writes into the packed package.json.
//
// The pack is reproducible, so anyone who can read the source repository can rebuild that commit and compare
// the sha256. assemble.mjs calls verifyTreePackages() before it installs anything; a mismatch throws.
//
//   node workain/host-package/tree-packages.mjs --self-test   # prove every refusal below fires
//   node workain/host-package/tree-packages.mjs               # verify plugins.json's tree rows, print them
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = import.meta.dirname

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** The package.json inside a .tgz, read with tar (always present on the runner and the box). */
function packedManifest(tarball) {
  return JSON.parse(execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8' }))
}

/**
 * Check every `tree` row against its vendored tarball.
 * @param list - parsed plugins.json.
 * @param base - directory the rows' `tarball` paths are relative to (this directory).
 * @returns one record per row: name, version, source, the tarball's absolute path and its sha256.
 * @throws when a row is malformed, a tarball is missing or outside `base`, its sha256 differs from the pin,
 *   or its packed manifest names another package, version, repository or commit.
 */
export function verifyTreePackages(list, base = here) {
  const rows = list.tree ?? []
  if (!Array.isArray(rows)) throw new Error('plugins.json: `tree` must be a list')
  const seen = new Set()
  return rows.map((row, index) => {
    const at = `plugins.json tree[${index}] (${row?.name ?? 'unnamed'})`
    if (seen.has(row?.name)) throw new Error(`${at}: listed twice`)
    seen.add(row?.name)
    return verifyVendoredTarball(row, at, base)
  })
}

/**
 * Check one vendored-tarball row: a `tree` row, or a `bundled` row whose `source.kind` is `vendored`
 * (pack-plugins.mjs; harness-control#2272). Same pins either way: the file's sha256, and the packed
 * manifest's name, version and `workainSource` stamp against the row's name, version and source.
 * @param row - { name, version, source: { repo, commit }, tarball, sha256 }.
 * @param at - how errors name the row.
 * @param base - directory the row's `tarball` path is relative to.
 * @returns name, version, source, the tarball's absolute path, its sha256 and the packed manifest.
 */
export function verifyVendoredTarball(row, at, base = here) {
  for (const key of ['name', 'version', 'tarball', 'sha256']) {
    if (typeof row?.[key] !== 'string' || row[key] === '') throw new Error(`${at}: \`${key}\` must be a non-empty string`)
  }
  if (typeof row.source?.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(row.source.repo)) throw new Error(`${at}: \`source.repo\` must be owner/name`)
  if (typeof row.source?.commit !== 'string' || !/^[0-9a-f]{40}$/.test(row.source.commit)) throw new Error(`${at}: \`source.commit\` must be a full 40-hex commit`)
  if (!/^[0-9a-f]{64}$/.test(row.sha256)) throw new Error(`${at}: \`sha256\` must be 64 lowercase hex digits`)
  const file = resolve(base, row.tarball)
  const inside = relative(base, file)
  if (isAbsolute(row.tarball) || inside.startsWith('..') || isAbsolute(inside)) throw new Error(`${at}: \`tarball\` must stay inside ${base}, got ${row.tarball}`)
  if (!existsSync(file)) throw new Error(`${at}: ${row.tarball} is missing`)
  const actual = sha256(file)
  if (actual !== row.sha256) throw new Error(`${at}: ${row.tarball} has sha256 ${actual}, plugins.json pins ${row.sha256}`)
  const manifest = packedManifest(file)
  const stamp = manifest.workainSource ?? {}
  const problems = []
  if (manifest.name !== row.name) problems.push(`name ${JSON.stringify(manifest.name)}`)
  if (manifest.version !== row.version) problems.push(`version ${JSON.stringify(manifest.version)}`)
  if (stamp.repo !== row.source.repo) problems.push(`workainSource.repo ${JSON.stringify(stamp.repo)}`)
  if (stamp.commit !== row.source.commit) problems.push(`workainSource.commit ${JSON.stringify(stamp.commit)}`)
  if (problems.length > 0) {
    throw new Error(`${at}: ${row.tarball} is not the pinned package: it carries ${problems.join(', ')}; plugins.json pins ${row.name}@${row.version} from ${row.source.repo}@${row.source.commit}`)
  }
  return { name: row.name, version: row.version, source: { repo: row.source.repo, commit: row.source.commit }, file, sha256: actual, manifest }
}

/** Build a stand-in tarball and prove each refusal fires and a good row passes. */
function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'tree-packages-'))
  try {
    const commit = 'a'.repeat(40)
    const pack = (name, manifest) => {
      const stage = join(dir, `${name}-stage`)
      mkdirSync(join(stage, 'package'), { recursive: true })
      writeFileSync(join(stage, 'package', 'package.json'), JSON.stringify(manifest))
      execFileSync('tar', ['-czf', join(dir, `${name}.tgz`), '-C', stage, 'package'])
      return `${name}.tgz`
    }
    const good = { name: '@x/p', version: '1.0.0', workainSource: { repo: 'o/r', commit } }
    const row = file => ({ name: '@x/p', version: '1.0.0', source: { repo: 'o/r', commit }, tarball: file, sha256: sha256(join(dir, file)) })
    const ok = pack('good', good)
    const cases = [
      ['a good row', { tree: [row(ok)] }, null],
      ['a changed tarball', { tree: [{ ...row(ok), sha256: 'b'.repeat(64) }] }, /has sha256/],
      ['another commit', { tree: [row(pack('commit', { ...good, workainSource: { repo: 'o/r', commit: 'c'.repeat(40) } }))] }, /workainSource\.commit/],
      ['no stamp', { tree: [row(pack('nostamp', { name: '@x/p', version: '1.0.0' }))] }, /workainSource\.repo/],
      ['another repository', { tree: [row(pack('repo', { ...good, workainSource: { repo: 'o/other', commit } }))] }, /workainSource\.repo/],
      ['another package', { tree: [row(pack('name', { ...good, name: '@x/q' }))] }, /name "@x\/q"/],
      ['another version', { tree: [row(pack('version', { ...good, version: '2.0.0' }))] }, /version "2\.0\.0"/],
      ['a short commit pin', { tree: [{ ...row(ok), source: { repo: 'o/r', commit: 'abc1234' } }] }, /full 40-hex/],
      ['a path outside', { tree: [{ ...row(ok), tarball: '../good.tgz' }] }, /must stay inside/],
      ['a missing file', { tree: [{ ...row(ok), tarball: 'absent.tgz' }] }, /is missing/],
      ['a duplicate', { tree: [row(ok), row(ok)] }, /listed twice/],
    ]
    for (const [label, list, expected] of cases) {
      let error = null
      try { verifyTreePackages(list, dir) } catch (caught) { error = caught }
      if (expected === null && error !== null) throw new Error(`self-test: ${label} was refused: ${error.message}`)
      if (expected !== null && (error === null || !expected.test(error.message))) {
        throw new Error(`self-test: ${label} was ${error === null ? 'accepted' : `refused for the wrong reason: ${error.message}`}`)
      }
      console.log(`  ok: ${label} ${expected === null ? 'passes' : 'is refused'}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--self-test')) {
    selfTest()
    console.log('tree-packages self-test passed')
  } else {
    const verified = verifyTreePackages(JSON.parse(readFileSync(join(here, 'plugins.json'), 'utf8')))
    for (const p of verified) console.log(`verified ${p.name}@${p.version} from ${p.source.repo}@${p.source.commit} (sha256 ${p.sha256})`)
  }
}
