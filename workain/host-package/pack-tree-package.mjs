#!/usr/bin/env node
// Pack a `tree` package (plugins.json) from a checkout of its source repository, for a repository
// that has no `pack:host` of its own (harness-control#2270). Unused since harness-control#2443 S6b: the UI kit
// `@workain/ui-kit` (workain/ui_kit), which it packed, ships as a plugin release packed by that repository's
// own scripts/pack-release.mjs.
//
//   node workain/host-package/pack-tree-package.mjs --src <checkout> --repo <owner/name> [--commit <sha>] [--out <dir>]
//
// Packs exactly the committed tree of `--commit` (default HEAD), never the working tree: the files
// come from `git archive`, so local edits cannot reach the tarball. The packed package.json gains one
// field, `workainSource: { repo, commit }`, the stamp tree-packages.mjs checks against the row's
// `source`. `npm pack` fixes every entry's mtime and order, so two runs at one commit with the same
// npm produce the same bytes; the row's sha256 is the one this prints. Prints the plugins.json row.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  src: { type: 'string' }, repo: { type: 'string' }, commit: { type: 'string', default: 'HEAD' },
  out: { type: 'string', default: join(import.meta.dirname, 'vendor') },
} })
if (!values.src || !values.repo) throw new Error('usage: --src <checkout> --repo <owner/name> [--commit <sha>] [--out <dir>]')
if (!/^[\w.-]+\/[\w.-]+$/.test(values.repo)) throw new Error(`--repo must be owner/name, got ${values.repo}`)
const src = resolve(values.src)
const commit = execFileSync('git', ['rev-parse', '--verify', `${values.commit}^{commit}`], { cwd: src, encoding: 'utf8' }).trim()

const stage = mkdtempSync(join(tmpdir(), 'tree-package-'))
try {
  const archive = join(stage, 'source.tar')
  execFileSync('git', ['archive', '--format=tar', '-o', archive, commit], { cwd: src })
  const pkg = join(stage, 'pkg')
  mkdirSync(pkg)
  execFileSync('tar', ['-xf', archive, '-C', pkg])
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
  writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ ...manifest, workainSource: { repo: values.repo, commit } }, null, 2)}\n`)
  const out = resolve(values.out)
  mkdirSync(out, { recursive: true })
  const before = new Set(readdirSync(out))
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', out], { cwd: pkg, stdio: ['ignore', 'ignore', 'inherit'] })
  const created = readdirSync(out).filter(name => name.endsWith('.tgz') && !before.has(name))
  if (created.length !== 1) throw new Error(`npm pack produced ${created.length} new tarballs in ${out}`)
  const file = join(out, created[0])
  const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex')
  const row = {
    name: manifest.name,
    version: manifest.version,
    source: { repo: values.repo, commit },
    tarball: relative(import.meta.dirname, file),
    sha256,
  }
  console.log(JSON.stringify(row, null, 2))
} finally {
  rmSync(stage, { recursive: true, force: true })
}
