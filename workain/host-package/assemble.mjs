#!/usr/bin/env node
// Assemble an installed, self-contained dsh Host tree from packed tarballs.
//
//   node workain/host-package/assemble.mjs --version <v> --source-sha <sha> \
//     --from dist/npm --from dist/npm-vendor --from dist/npm-landlock --plugins dist/plugins --out <dir>
//
// The layout mirrors scripts/release/verify-packed-install.ts (every harness package comes from
// its own tarball; only third-party dependencies come from the registry), except that the result is
// kept: <out>/packages/*.tgz are the tarballs, <out>/package.json depends on them through relative
// `file:` specs, and <out>/package-lock.json records the exact tree npm resolved. Third-party
// versions come from the committed outside-packages.json (outside-packages.mjs, harness-control#2958);
// a tree that resolves differently is refused before anything is installed. Bundled plugin tarballs
// are copied to <out>/bundled-plugins/ with an index the gateway reads; nothing is published anywhere. Packages plugins.json lists under `tree`
// (vendored tarballs pinned by sha256 and source commit, tree-packages.mjs) are verified before anything
// is installed and are installed into the tree like the harness tarballs (harness-control#2270).
//
// Launcher: <out>/node_modules/@deepseek-ai/dsh/lib/bin.js
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { checkInstalled, checkLock, packedManifest, writeLock } from './outside-packages.mjs'
import { verifyTreePackages } from './tree-packages.mjs'

function run(cmd, args, cwd, env = process.env) {
  console.log(`$ (${cwd}) ${cmd} ${args.join(' ')}`)
  return execFileSync(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' })
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function accepts(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true
  const denied = list.filter(item => item.startsWith('!')).map(item => item.slice(1))
  if (denied.includes(value)) return false
  const allowed = list.filter(item => !item.startsWith('!'))
  return allowed.length === 0 || allowed.includes(value)
}

function main() {
  const { values } = parseArgs({
    options: {
      version: { type: 'string' },
      'source-sha': { type: 'string' },
      from: { type: 'string', multiple: true },
      plugins: { type: 'string' },
      out: { type: 'string' },
    },
  })
  for (const key of ['version', 'source-sha', 'from', 'plugins', 'out']) {
    if (values[key] === undefined) throw new Error(`missing --${key}`)
  }
  // Refuse a vendored tree package whose bytes or source commit is not the pinned one, before any work.
  const treePackages = verifyTreePackages(JSON.parse(readFileSync(join(import.meta.dirname, 'plugins.json'), 'utf8')))
  const out = resolve(values.out)
  if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`${out} is not empty`)
  const packagesDir = join(out, 'packages')
  mkdirSync(packagesDir, { recursive: true })

  const dependencies = {}
  const optionalDependencies = {}
  const harnessPackages = []
  for (const dir of values.from.map(d => resolve(d))) {
    const tarballs = readdirSync(dir).filter(name => name.endsWith('.tgz')).sort()
    if (tarballs.length === 0) throw new Error(`${dir} holds no tarball`)
    for (const file of tarballs) {
      const manifest = packedManifest(join(dir, file))
      copyFileSync(join(dir, file), join(packagesDir, file))
      const spec = `file:packages/${file}`
      const compatible = accepts(manifest.os, process.platform) && accepts(manifest.cpu, process.arch)
      ;(compatible ? dependencies : optionalDependencies)[manifest.name] = spec
      harnessPackages.push({ name: manifest.name, version: manifest.version, tarball: file, sha256: sha256(join(packagesDir, file)) })
    }
  }
  if (!dependencies['@deepseek-ai/dsh']) throw new Error('@deepseek-ai/dsh is not among the tarballs')
  const treeRecords = []
  for (const pkg of treePackages) {
    if (pkg.name in dependencies || pkg.name in optionalDependencies) throw new Error(`${pkg.name}: a tree package is also among the harness tarballs`)
    const file = basename(pkg.file)
    if (existsSync(join(packagesDir, file))) throw new Error(`${pkg.name}: ${file} collides with a harness tarball`)
    copyFileSync(pkg.file, join(packagesDir, file))
    if (sha256(join(packagesDir, file)) !== pkg.sha256) throw new Error(`${pkg.name}: tarball changed while copying`)
    dependencies[pkg.name] = `file:packages/${file}`
    treeRecords.push({ name: pkg.name, version: pkg.version, source: pkg.source, tarball: file, sha256: pkg.sha256 })
  }

  writeFileSync(join(out, 'package.json'), `${JSON.stringify({
    name: 'workain-dsh-host',
    version: values.version,
    private: true,
    description: 'dsh Host built from workain/deepseek-harness; installed tree, not for publishing',
    dependencies,
    optionalDependencies,
  }, null, 2)}\n`)

  const env = { ...process.env }
  delete env.NODE_OPTIONS
  delete env.npm_config_user_agent
  const npmFlags = ['--no-audit', '--no-fund', '--cache', join(out, '.npm-cache'), '--loglevel=http']
  writeLock(out)
  run('npm', ['install', '--package-lock-only', ...npmFlags], out, env)
  console.log(`outside packages as committed: ${checkLock(out)}`)
  run('npm', ['ci', ...npmFlags], out, env)
  console.log(`outside packages installed as committed: ${checkInstalled(out)}`)
  run('rm', ['-rf', join(out, '.npm-cache')], out)

  const bin = join(out, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const reported = run(process.execPath, [bin, '--version'], out, { ...env, DSH_HOME: join(out, '.verify-home'), DSH_TELEMETRY_DISABLED: '1' }).trim()
  run('rm', ['-rf', join(out, '.verify-home')], out)
  if (reported !== values.version) throw new Error(`installed dsh --version reported ${JSON.stringify(reported)}, expected ${values.version}`)

  // Plugins: copy the tarballs and check each declared engines.dsh with the installed tree's own semver,
  // using the same rule dsh applies (prereleases participate).
  const pluginsIn = resolve(values.plugins)
  const pluginLock = JSON.parse(readFileSync(join(pluginsIn, 'plugins.lock.json'), 'utf8'))
  const bundledDir = join(out, 'bundled-plugins')
  mkdirSync(bundledDir)
  const requireFromTree = createRequire(join(out, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'))
  const semver = requireFromTree('semver')
  const satisfied = range => typeof range === 'string' && range.trim() !== '' && semver.satisfies(values.version, range, { includePrerelease: true })
  const problems = []
  for (const plugin of pluginLock.bundled) {
    copyFileSync(join(pluginsIn, plugin.tarball), join(bundledDir, plugin.tarball))
    if (sha256(join(bundledDir, plugin.tarball)) !== plugin.sha256) problems.push(`${plugin.name}: tarball changed while copying`)
    if (plugin.engines_dsh !== null && !satisfied(plugin.engines_dsh)) problems.push(`${plugin.name}@${plugin.version}: engines.dsh ${plugin.engines_dsh} does not accept ${values.version}`)
  }
  const external = []
  for (const ext of pluginLock.external) {
    const answer = JSON.parse(run('npm', ['view', ext.spec, 'engines', '--json'], out, env) || '{}')
    const range = answer?.dsh ?? null
    external.push({ ...ext, engines_dsh: range })
    if (range !== null && !satisfied(range)) problems.push(`${ext.spec}: engines.dsh ${range} does not accept ${values.version}`)
  }
  if (problems.length > 0) throw new Error(`plugin compatibility:\n  ${problems.join('\n  ')}`)
  writeFileSync(join(bundledDir, 'index.json'), `${JSON.stringify({
    dsh_version: values.version,
    plugins: pluginLock.bundled.map(p => ({ name: p.name, version: p.version, file: p.tarball, sha256: p.sha256 })),
  }, null, 2)}\n`)

  // The organization-roles overlay harness-control passes with --patch (hc#2268 R1); no shipped
  // profile mounts its packages.
  copyFileSync(join(import.meta.dirname, 'roles.patch.yml'), join(out, 'workain-roles.patch.yml'))

  const lockfile = join(out, 'package-lock.json')
  writeFileSync(join(out, 'BUILD-MANIFEST.json'), `${JSON.stringify({
    version: values.version,
    source: { repo: 'workain/deepseek-harness', sha: values['source-sha'] },
    toolchain: { node: process.version, npm: run('npm', ['--version'], out).trim(), platform: `${process.platform}-${process.arch}` },
    launcher: 'node_modules/@deepseek-ai/dsh/lib/bin.js',
    package_lock_sha256: sha256(lockfile),
    harness_packages: harnessPackages,
    tree_packages: treeRecords,
    bundled_plugins: pluginLock.bundled,
    pending_plugins: pluginLock.pending,
    external_plugins: external,
  }, null, 2)}\n`)
  console.log(`assembled ${values.version} in ${out}: ${harnessPackages.length} harness tarballs, ${treeRecords.length} tree package(s), ${pluginLock.bundled.length} bundled plugin(s)`)
}

main()
