#!/usr/bin/env node
// Fail if any shipped profile of an installed dsh tree mounts the fork's identity and tenancy
// packages. They are switched on only by the organization-roles overlay harness-control passes at
// launch (<tree>/workain-roles.patch.yml, harness-control#2268 R1), never by a profile: a profile that
// mounts them would switch admission on for every dsh run of this build, including ones with no key
// file. frontdoor-identity (unsigned header) is never mounted at all (harness-control#2235 B2).
//
//   node workain/host-package/check-shipped-profiles.mjs <installed tree> [--with-plugins <dir>]
//
// Two independent arms, both must pass:
//  1. static: no YAML/JSON file under the installed node_modules (outside the two packages
//     themselves) and no bundled plugin's cordis.patch.yml names either package;
//  2. composed: for every profile template the build ships (acp, web, headless, sdk,
//     sdk-minimal), `dsh --profile <p> --dump-default-config` -- the tree a fresh profile boots
//     from -- names neither package. Runs against a scratch DSH_HOME that is removed afterwards.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

export const FORBIDDEN = [
  '@deepseek-ai/dsh-experimental-tenancy',
  '@deepseek-ai/dsh-experimental-frontdoor-identity',
  '@deepseek-ai/dsh-workain-identity',
  '@deepseek-ai/dsh-workain-org-scope',
  '@deepseek-ai/dsh-workain-usage-emitter',
  // Released from workain/dsh-workain-plugins since harness-control#2443 S6 and no longer in this tree; still never
  // to be named by a shipped profile.
  '@deepseek-ai/dsh-workain-session-outcome',
  '@deepseek-ai/dsh-workain-instructions',
  '@deepseek-ai/dsh-workain-prompt-dryrun',
  // Released from workain/org_admin since harness-control#2443 S6b and no longer in this tree; same rule.
  '@deepseek-ai/dsh-workain-org-admin',
]
// Relative to node_modules, the root configFiles walks.
const OWN_DIRS = FORBIDDEN.map(name => join(...name.split('/')))
const PROFILES = ['acp', 'web', 'headless', 'sdk', 'sdk-minimal']

function* configFiles(root, rel = '') {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = join(rel, entry.name)
    if (OWN_DIRS.some(own => path === own || path.startsWith(`${own}/`))) continue
    if (entry.isDirectory()) yield* configFiles(root, path)
    else if (/\.(ya?ml|json)$/.test(entry.name) && !entry.name.endsWith('package-lock.json')) yield path
  }
}

function mentions(text) {
  return FORBIDDEN.filter(name => text.includes(name))
}

/** Arm 1 over one tree's node_modules. package.json files are skipped: a package may DEPEND on
 * the forbidden packages without mounting them; what mounts a plugin is a cordis YAML/JSON config. */
function staticScan(tree, failures) {
  let scanned = 0
  for (const path of configFiles(join(tree, 'node_modules'))) {
    if (path.endsWith('package.json')) continue
    if (statSync(join(tree, 'node_modules', path)).size > 4 * 1024 * 1024) continue
    scanned++
    for (const name of mentions(readFileSync(join(tree, 'node_modules', path), 'utf8'))) failures.push(`static: node_modules/${path} names ${name}`)
  }
  return scanned
}

/** Prove arm 1 rejects a mounting config and ignores the forbidden packages' own files. */
function selfTest() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-profile-selftest-'))
  try {
    const write = (rel, text) => { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), text) }
    write('bad/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml', `- name: ${FORBIDDEN[0]}\n`)
    write('bad/node_modules/@deepseek-ai/dsh-base/cordis.yml', `- name: ${FORBIDDEN[1]}\n`)
    write('good/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml', '- name: \'@deepseek-ai/dsh-web\'\n')
    write(`good/node_modules/${OWN_DIRS[0]}/cordis.patch.yml`, `- name: ${FORBIDDEN[0]}\n`)
    write('good/node_modules/@deepseek-ai/dsh-base/package.json', JSON.stringify({ dependencies: { [FORBIDDEN[1]]: '1.0.0' } }))
    const bad = []
    const good = []
    staticScan(join(root, 'bad'), bad)
    staticScan(join(root, 'good'), good)
    if (bad.length !== 2) throw new Error(`self-test: expected 2 hits in the mounting tree, got ${JSON.stringify(bad)}`)
    if (good.length !== 0) throw new Error(`self-test: expected 0 hits in the clean tree, got ${JSON.stringify(good)}`)
    console.log('self-test PASS: a mounting config is rejected; own-package files and dependency declarations are not')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function main() {
  const { values, positionals } = parseArgs({ options: { 'with-plugins': { type: 'string' }, 'self-test': { type: 'boolean' } }, allowPositionals: true })
  if (values['self-test']) return selfTest()
  if (positionals.length !== 1) throw new Error('usage: check-shipped-profiles.mjs <installed tree> [--with-plugins <dir>] | --self-test')
  const tree = resolve(positionals[0])
  const failures = []

  const scanned = staticScan(tree, failures)
  if (values['with-plugins']) {
    for (const file of readdirSync(values['with-plugins']).filter(f => f.endsWith('.tgz'))) {
      let patch = ''
      try { patch = execFileSync('tar', ['-xzOf', join(values['with-plugins'], file), 'package/cordis.patch.yml'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { patch = '' }
      for (const name of mentions(patch)) failures.push(`static: bundled plugin ${file} cordis.patch.yml names ${name}`)
    }
  }
  console.log(`arm 1 (static): scanned ${scanned} YAML/JSON config file(s)`)
  if (scanned === 0) failures.push('static: scanned nothing -- wrong tree?')

  // Arm 2, composed default config per shipped profile template.
  const bin = join(tree, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const home = mkdtempSync(join(tmpdir(), 'dsh-profile-check-'))
  try {
    for (const profile of PROFILES) {
      const dump = execFileSync(process.execPath, [bin, '--profile', profile, '--dump-default-config'], {
        cwd: home, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, DSH_HOME: join(home, 'home'), DSH_AGENTS_HOME: join(home, 'agents'), DSH_TELEMETRY_DISABLED: '1' },
      })
      if (dump.trim() === '') failures.push(`composed: profile ${profile} dumped an empty config`)
      const hit = mentions(dump)
      for (const name of hit) failures.push(`composed: profile ${profile} mounts ${name}`)
      console.log(`arm 2 (composed): profile ${profile}: ${dump.length} bytes, ${hit.length === 0 ? 'clean' : hit.join(', ')}`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }

  if (failures.length > 0) {
    console.error(`FAIL: a shipped profile can mount an identity/tenancy package:\n  ${failures.join('\n  ')}`)
    process.exit(1)
  }
  console.log('PASS: no shipped profile mounts an identity/tenancy package')
}

main()
