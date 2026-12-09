#!/usr/bin/env node
// Post-build brand guard over what the Host actually ships to a browser (harness-control#2368, design.md 3.4).
//
//   node workain/branding/check.mjs [--root <checkout>]     after `build:official` (and apply.mjs before it)
//   node workain/branding/check.mjs --self-test             fixture: proves the guard goes red and green
//
// Scans, under <root>:
//   apps/web/dist/**                 the web shell (index.html, manifest, icons, boot bundle)
//   packages/*/*/lib/client*.js      every client plugin bundle the Host serves
//   packages/*/*/lib/assets/**       assets those bundles reference
//   packages/*/*/locale/*.json       plugin titles/descriptions shown by the Plugin manager
// for the denylist below: brand strings (line by line, skipping comment-only lines, which no user sees),
// and the sha256 of every upstream brand asset (the committed list plus, when <root> is a git checkout,
// the current upstream bytes at HEAD, which apply.mjs never changes). Source maps are not scanned.
// Each hit must be covered by check-allowlist.json, whose entries carry a reason; anything else exits 1.
// Positive checks too: the built index.html title, manifest name and favicons must be Workain's, so a build
// that skipped apply.mjs cannot pass by having nothing to find.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const here = dirname(fileURLToPath(import.meta.url))
const brand = JSON.parse(readFileSync(join(here, 'brand.json'), 'utf8'))

/** Brand strings that must not reach a browser. Case-sensitive regexes. */
export const DENY_STRINGS = [
  { id: 'deepseek-harness', re: /DeepSeek Harness/, why: 'upstream product name' },
  { id: 'dsh-local-build', re: /DSH Local Build/, why: 'upstream fallback title' },
  { id: 'harness-wordmark', re: /["'`]HARNESS["'`]/, why: 'boot-page wordmark literal' },
  { id: 'harness.deepseek.com', re: /harness\.deepseek\.com/, why: 'DeepSeek Harness service host' },
  { id: 'platform.deepseek.com', re: /platform\.deepseek\.com/, why: 'DeepSeek account/billing host' },
  { id: 'deepseeksvc.com', re: /deepseeksvc\.com/, why: 'DeepSeek telemetry collector host' },
  { id: 'feishu', re: /[a-z0-9]+\.feishu\.cn/, why: "DeepSeek's Feishu feedback form host" },
]

/** sha256 of upstream brand assets at fc6d9ecf54 (`git show HEAD:<path> | sha256sum`). */
export const DENY_ASSETS = {
  '9e983b4f649c25c6ca0623a50be1a6e705fd8f49f756638b980fa13b40575ab6': 'apps/web/public/favicon.svg (whale)',
  'dde7db781f41e7aeb4709ff5485af2bdcf7f4b4ea81b4500cfd5df44efdbd817': 'apps/web/public/favicon-dark.svg (whale)',
  '30a68c6871fc3974968cd285c63c42ddc80aa0e4d37a349cb4dbe824fa52ab92': 'apps/web/public/apple-touch-icon.png (whale tile)',
  'dfbf42e79fa2a44fedb67497efa81e897e446f64b313531738f32974a117602c': 'apps/web/public/icon-192.png (whale tile)',
  '0aa6ff8cac04541957b937465341e1840e0323d6076f0c7f3c61ff937b7e6d63': 'apps/web/public/icon-512.png (whale tile)',
  '0b80994078a417bf33370e6c4e5b6174313bbece29ce7f3e8c6dc538d6ec46eb': 'apps/web/public/icon-maskable-512.png (whale tile)',
  '6ab7c778b7085b0248525bd5640933eee2891c836ba33129a1bd6bbae80eaf63': 'ui-brand-official breach-atlas.webp (whale animation)',
  '0fd990d118113d19af7af4480f2b55d610b103451a08be6f7bf5a146823f8bd3': 'ui-chat running-whale@2x.png (running indicator)',
}

/** Upstream asset paths re-hashed from git HEAD, so a changed upstream whale is still recognised. */
const UPSTREAM_ASSET_PATHS = [
  'apps/web/public/favicon.svg', 'apps/web/public/favicon-dark.svg', 'apps/web/public/apple-touch-icon.png',
  'apps/web/public/icon-192.png', 'apps/web/public/icon-512.png', 'apps/web/public/icon-maskable-512.png',
  'packages/client/ui-brand-official/src/client/assets/breach-atlas.webp', 'packages/client/ui-chat/src/client/assets/running-whale@2x.png',
]

const TEXT = /\.(js|mjs|cjs|css|html|json|webmanifest|svg|txt)$/
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function* walk(dir) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(path)
    else if (entry.isFile()) yield path
  }
}

/** Every shipped file in scope, as paths relative to root. */
export function scope(root) {
  const files = [...walk(join(root, 'apps/web/dist'))]
  const packages = join(root, 'packages')
  if (existsSync(packages)) {
    for (const group of readdirSync(packages, { withFileTypes: true }).filter(d => d.isDirectory())) {
      for (const pkg of readdirSync(join(packages, group.name), { withFileTypes: true }).filter(d => d.isDirectory())) {
        const base = join(packages, group.name, pkg.name)
        const lib = join(base, 'lib')
        if (existsSync(lib)) {
          for (const name of readdirSync(lib)) if (/^client.*\.js$/.test(name)) files.push(join(lib, name))
          files.push(...walk(join(lib, 'assets')))
        }
        const locale = join(base, 'locale')
        if (existsSync(locale)) for (const name of readdirSync(locale)) if (name.endsWith('.json')) files.push(join(locale, name))
      }
    }
  }
  return files.map(file => relative(root, file)).filter(file => !file.endsWith('.map')).sort()
}

/**
 * The revision whose upstream assets are denied. In CI, apply.mjs's result is committed on the runner
 * before the build (the official profile wants a clean tree), so HEAD there already holds OUR icons;
 * the workflow therefore passes the pre-apply commit as WORKAIN_BRAND_UPSTREAM_REF (host build 12
 * denied our own six icons because this was hardcoded to HEAD).
 */
const UPSTREAM_REF = process.env.WORKAIN_BRAND_UPSTREAM_REF || 'HEAD'

function upstreamHashes(root) {
  const hashes = { ...DENY_ASSETS }
  for (const path of UPSTREAM_ASSET_PATHS) {
    try {
      const bytes = execFileSync('git', ['-C', root, 'show', `${UPSTREAM_REF}:${path}`], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 })
      hashes[sha256(bytes)] ??= `${path} at ${UPSTREAM_REF}`
    } catch {}
  }
  // Misconfiguration guard: if a "denied upstream" asset is byte-identical to one of OUR assets,
  // the reference revision is already branded and every icon would be denied as a false positive.
  const assetsDir = join(here, 'assets')
  for (const name of existsSync(assetsDir) ? readdirSync(assetsDir) : []) {
    const ours = sha256(readFileSync(join(assetsDir, name)))
    if (hashes[ours] !== undefined) {
      throw new Error(`upstream reference ${UPSTREAM_REF} already contains workain/branding/assets/${name} `
        + `(${hashes[ours]}); set WORKAIN_BRAND_UPSTREAM_REF to the pre-apply commit`)
    }
  }
  return hashes
}

/** Find every denylisted string and asset in the shipped files. */
export function scan(root) {
  const hashes = upstreamHashes(root)
  const hits = []
  for (const file of scope(root)) {
    const bytes = readFileSync(join(root, file))
    const digest = sha256(bytes)
    if (hashes[digest]) hits.push({ needle: `asset:${digest}`, file, line: 0, context: hashes[digest] })
    if (!TEXT.test(file)) continue
    bytes.toString('utf8').split('\n').forEach((line, index) => {
      const trimmed = line.trimStart()
      if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return
      for (const deny of DENY_STRINGS) {
        const m = deny.re.exec(line)
        if (m) hits.push({ needle: deny.id, file, line: index + 1, context: line.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60) })
      }
    })
  }
  return hits
}

/** Positive checks on the built web shell: Workain's title, manifest and favicons are what shipped. */
export function positives(root) {
  const problems = []
  const dist = join(root, 'apps/web/dist')
  const read = name => existsSync(join(dist, name)) ? readFileSync(join(dist, name)) : null
  const index = read('index.html')
  if (index === null) problems.push('apps/web/dist/index.html is missing (did the build run?)')
  else if (!index.toString('utf8').includes(`<title>${brand.name}</title>`)) problems.push(`apps/web/dist/index.html does not carry <title>${brand.name}</title>`)
  const manifest = read('manifest.webmanifest')
  if (manifest === null) problems.push('apps/web/dist/manifest.webmanifest is missing')
  else if (JSON.parse(manifest.toString('utf8')).name !== brand.name) problems.push(`apps/web/dist/manifest.webmanifest name is not ${brand.name}`)
  for (const name of ['favicon.svg', 'favicon-dark.svg', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) {
    const shipped = read(name)
    if (shipped === null) problems.push(`apps/web/dist/${name} is missing`)
    else if (sha256(shipped) !== sha256(readFileSync(join(here, 'assets', name)))) problems.push(`apps/web/dist/${name} is not workain/branding/assets/${name}`)
  }
  return problems
}

/** Split hits into allowed (with the allowlist entry that covers them) and denied. */
export function judge(hits, allowlist) {
  const used = new Set()
  const denied = []
  for (const hit of hits) {
    const entry = allowlist.find(e => e.needle === hit.needle && new RegExp(e.path).test(hit.file) && (e.context === undefined || new RegExp(e.context).test(hit.context)))
    if (entry) used.add(entry)
    else denied.push(hit)
  }
  return { denied, unused: allowlist.filter(e => !used.has(e)) }
}

function loadAllowlist(file = join(here, 'check-allowlist.json')) {
  const list = JSON.parse(readFileSync(file, 'utf8')).allow
  for (const entry of list) {
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 10) throw new Error(`check-allowlist.json: entry ${JSON.stringify(entry)} needs a reason`)
  }
  return list
}

export function check(root, allowlist = loadAllowlist(), log = console.log) {
  const files = scope(root)
  const hits = scan(root)
  const { denied, unused } = judge(hits, allowlist)
  const problems = positives(root)
  log(`brand check: ${files.length} shipped file(s) scanned, ${hits.length} hit(s), ${hits.length - denied.length} allowlisted, ${denied.length} denied, ${problems.length} positive-check failure(s)`)
  for (const hit of denied) log(`  DENIED ${hit.needle} in ${hit.file}${hit.line ? `:${hit.line}` : ''}: ${hit.context}`)
  for (const problem of problems) log(`  MISSING ${problem}`)
  for (const entry of unused) log(`  note: allowlist entry not used: ${entry.needle} ${entry.path}`)
  return denied.length === 0 && problems.length === 0
}

/** Fixture: a clean Workain build passes; one planted upstream asset and one planted brand string fail. */
function selfTest() {
  const root = mkdtempSync(join(tmpdir(), 'brand-check-'))
  const quiet = () => {}
  let failures = 0
  const expect = (label, want, got) => {
    console.log(`  ${got === want ? 'ok' : 'FAIL'}: ${label} -> ${got ? 'green' : 'red'}`)
    if (got !== want) failures += 1
  }
  try {
    const dist = join(root, 'apps/web/dist')
    mkdirSync(join(dist, 'assets'), { recursive: true })
    writeFileSync(join(dist, 'index.html'), `<!doctype html><title>${brand.name}</title>`)
    writeFileSync(join(dist, 'manifest.webmanifest'), JSON.stringify({ name: brand.name }))
    for (const name of ['favicon.svg', 'favicon-dark.svg', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) {
      writeFileSync(join(dist, name), readFileSync(join(here, 'assets', name)))
    }
    writeFileSync(join(dist, 'assets/boot.js'), "const w = div(css.wordmark, 'WORKAIN')\n")
    const lib = join(root, 'packages/client/ui-x/lib')
    mkdirSync(lib, { recursive: true })
    writeFileSync(join(lib, 'client.js'), `const t = { title: '${brand.name}' }\n`)
    expect('clean Workain build', true, check(root, [], quiet))

    // One planted upstream asset: the whale favicon, byte for byte, under a new name.
    const whale = Object.keys(DENY_ASSETS)[0]
    let upstream
    try { upstream = execFileSync('git', ['-C', join(here, '../..'), 'show', `${UPSTREAM_REF}:apps/web/public/favicon.svg`], { stdio: ['ignore', 'pipe', 'ignore'] }) } catch {}
    if (upstream === undefined || sha256(upstream) !== whale) {
      console.log('  FAIL: cannot read the upstream whale favicon from git HEAD to plant it'); failures += 1
    } else {
      writeFileSync(join(dist, 'assets/icon-abc123.svg'), upstream)
      const hits = scan(root)
      expect('planted upstream favicon', false, check(root, [], quiet))
      if (!hits.some(h => h.needle === `asset:${whale}` && h.file === 'apps/web/dist/assets/icon-abc123.svg')) { console.log('  FAIL: the asset hit is not attributed to the planted file'); failures += 1 }
      rmSync(join(dist, 'assets/icon-abc123.svg'))
      expect('planted asset removed', true, check(root, [], quiet))
    }

    // One planted "DeepSeek Harness" string in a client bundle.
    writeFileSync(join(lib, 'client.js'), "const t = { title: 'DeepSeek Harness' }\n")
    expect('planted "DeepSeek Harness" string', false, check(root, [], quiet))
    // An allowlist entry with a reason turns exactly that hit green, and only for its path.
    const allow = [{ needle: 'deepseek-harness', path: '^packages/client/ui-x/lib/client\\.js$', reason: 'fixture: allowlisted on purpose' }]
    expect('same string, allowlisted for its file', true, check(root, allow, quiet))
    expect('same allowlist entry, other file', false, check(root, [{ ...allow[0], path: '^packages/client/ui-y/' }], quiet))
    // A comment-only line is not shipped copy.
    writeFileSync(join(lib, 'client.js'), "/**\n * Official DeepSeek Harness occupants\n */\nconst t = 1\n")
    expect('the name inside a doc comment', true, check(root, [], quiet))

    // A build that skipped apply.mjs fails the positive checks even with nothing denylisted in it.
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Some Other Title</title>')
    expect('index.html without the Workain title', false, check(root, [], quiet))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  if (failures > 0) { console.error(`brand check self-test FAILED (${failures})`); process.exit(1) }
  console.log('brand check self-test passed')
}

function main() {
  const { values } = parseArgs({ options: { root: { type: 'string' }, 'self-test': { type: 'boolean' } } })
  if (values['self-test']) return selfTest()
  const root = resolve(values.root ?? join(here, '../..'))
  if (!check(root)) {
    console.error('brand check FAILED: fix the brand rule in workain/branding/ (or allowlist with a reason in check-allowlist.json)')
    process.exit(1)
  }
  console.log('brand check passed')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
