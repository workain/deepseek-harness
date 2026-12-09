#!/usr/bin/env node
// Apply the Workain brand to a checked-out dsh tree, at build time (harness-control#2368, design.md 3.2).
//
//   node workain/branding/apply.mjs [--root <checkout>] [--report <file>]
//
// Runs in CI right before `pnpm run build:official`, on the runner's checkout only: nothing it changes
// is ever committed, so upstream merges never conflict with the brand. In order:
//   0. the committed generated outputs must match brand.json (generate.mjs --check);
//   1. assets: copies assets/ favicons and PWA icons over apps/web/public (each target must already
//      exist there) and writes apps/web/public/manifest.webmanifest names and colours from brand.json;
//   2. anchors (rules/anchors.json): exact file + string rewrites, each must match EXACTLY ONCE;
//   3. key rewrites (rules/keys.json): whole en/ru messages by key, each key exactly once per block;
//   4. phrase rules (rules/phrases.json) over every shipped locale source; a rule with ZERO hits fails.
// Every step prints its hit counts. Any failure exits 1 before the build spends the runner. A second
// run on the same tree fails (the anchors no longer match), which is intended: apply to a fresh tree.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { outputs } from './generate.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const brand = JSON.parse(readFileSync(join(here, 'brand.json'), 'utf8'))
const rules = name => JSON.parse(readFileSync(join(here, 'rules', name), 'utf8'))
const fill = text => text.replaceAll('{{name}}', brand.name)

/** Web public files replaced by our generated ones. The target must exist: a renamed upstream file is a failure, not a new file. */
export const PUBLIC_ASSETS = ['favicon.svg', 'favicon-dark.svg', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']

/** Upstream source assets with no slot, replaced byte for byte (the target must exist, else exit 1). */
export const SOURCE_ASSETS = [
  // Chat "agent is running" indicator: an animated alpha mask painted with currentColor. Upstream's is a
  // whale tail; ours is the W (tools/render_running.py, same 28x28 LA APNG container). Operator 2026-12-09.
  { src: 'running-w@2x.png', target: 'packages/client/ui-chat/src/client/assets/running-whale@2x.png' },
]

class BrandError extends Error {}
const fail = message => { throw new BrandError(message) }
const count = (text, needle) => text.split(needle).length - 1

function checkGenerated() {
  const stale = Object.entries(outputs()).filter(([path, content]) => !existsSync(join(here, path)) || readFileSync(join(here, path), 'utf8') !== content).map(([path]) => path)
  if (stale.length > 0) fail(`generated brand outputs are stale (run node workain/branding/generate.mjs): ${stale.join(', ')}`)
  console.log('generated: committed outputs match brand.json')
}

function applyAssets(root, report) {
  const pub = join(root, 'apps/web/public')
  for (const name of PUBLIC_ASSETS) {
    const target = join(pub, name)
    if (!existsSync(target)) fail(`asset ${name}: apps/web/public/${name} does not exist upstream any more; update PUBLIC_ASSETS and index.html anchors`)
    copyFileSync(join(here, 'assets', name), target)
    report.assets.push(name)
    console.log(`asset ${name}: replaced`)
  }
  for (const { src, target } of SOURCE_ASSETS) {
    if (!existsSync(join(root, target))) fail(`asset ${src}: ${target} does not exist upstream any more; update SOURCE_ASSETS`)
    copyFileSync(join(here, 'assets', src), join(root, target))
    report.assets.push(src)
    console.log(`asset ${src}: replaced ${target}`)
  }
  const manifestFile = join(pub, 'manifest.webmanifest')
  if (!existsSync(manifestFile)) fail('manifest: apps/web/public/manifest.webmanifest does not exist')
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  for (const key of ['name', 'short_name', 'background_color', 'theme_color', 'icons']) {
    if (!(key in manifest)) fail(`manifest: upstream manifest has no "${key}" any more`)
  }
  for (const icon of manifest.icons) {
    if (!PUBLIC_ASSETS.includes(icon.src)) fail(`manifest: icon ${icon.src} is not one of the replaced assets`)
  }
  Object.assign(manifest, { name: brand.name, short_name: brand.shortName, background_color: brand.colors.manifestBackground, theme_color: brand.colors.manifestTheme })
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
  report.assets.push('manifest.webmanifest')
  console.log(`asset manifest.webmanifest: name=${manifest.name} short_name=${manifest.short_name}`)
}

function applyAnchors(root, report) {
  for (const anchor of rules('anchors.json').anchors) {
    const file = join(root, anchor.file)
    if (!existsSync(file)) fail(`anchor ${anchor.id}: ${anchor.file} does not exist`)
    const text = readFileSync(file, 'utf8')
    const hits = count(text, anchor.find)
    console.log(`anchor ${anchor.id}: ${hits} hit(s) in ${anchor.file}`)
    if (hits !== 1) fail(`anchor ${anchor.id}: expected exactly 1 occurrence of ${JSON.stringify(anchor.find)} in ${anchor.file}, found ${hits}`)
    writeFileSync(file, text.replace(anchor.find, fill(anchor.replace)))
    report.anchors[anchor.id] = hits
  }
}

/** [start, end) of `export const <lang> = {` up to the next `export const`, or the whole single-language file. */
export function languageBlock(text, file, lang) {
  const single = /\/locales\/([a-z]{2})\.ts$/.exec(file)
  if (single) return single[1] === lang ? [0, text.length] : null
  const re = new RegExp(`^export const ${lang} = \\{`, 'm')
  const m = re.exec(text)
  if (!m) return null
  const next = /^export const /mg
  next.lastIndex = m.index + m[0].length
  const n = next.exec(text)
  return [m.index, n ? n.index : text.length]
}

const escapeRe = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const literal = value => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`

/** Replace one key's string value inside [start, end); the key may be bare or quoted, the value '...' or "...". */
export function rewriteKey(text, [start, end], key, value) {
  const re = new RegExp(`(^|[\\s{,])((['"]?)${escapeRe(key)}\\3\\s*:\\s*)('(?:[^'\\\\\\n]|\\\\.)*'|"(?:[^"\\\\\\n]|\\\\.)*")`, 'g')
  const block = text.slice(start, end)
  const matches = [...block.matchAll(re)]
  if (matches.length !== 1) return { hits: matches.length, text }
  const m = matches[0]
  const at = start + m.index + m[1].length + m[2].length
  return { hits: 1, text: text.slice(0, at) + literal(value) + text.slice(at + m[4].length) }
}

function applyKeys(root, report) {
  for (const rule of rules('keys.json').keys) {
    const file = join(root, rule.file)
    if (!existsSync(file)) fail(`key ${rule.key}: ${rule.file} does not exist`)
    let text = readFileSync(file, 'utf8')
    for (const [lang, value] of Object.entries(rule.values)) {
      const block = languageBlock(text, rule.file, lang)
      if (block === null) fail(`key ${rule.key} [${lang}]: no ${lang} block in ${rule.file}`)
      const result = rewriteKey(text, block, rule.key, fill(value))
      console.log(`key ${rule.key} [${lang}]: ${result.hits} hit(s) in ${rule.file}`)
      if (result.hits !== 1) fail(`key ${rule.key} [${lang}]: expected exactly 1 occurrence in ${rule.file}, found ${result.hits}`)
      text = result.text
      report.keys[`${rule.file}#${rule.key}[${lang}]`] = 1
    }
    writeFileSync(file, text)
  }
}

/** Apply the phrase rules to one file's text; returns the new text and per-rule hit counts. */
export function rewritePhrases(text, phrases) {
  const prefixes = phrases.exclude.linePrefixes
  const compiled = phrases.rules.map(rule => ({ id: rule.id, re: new RegExp(rule.pattern, 'g'), replace: fill(rule.replace) }))
  const hits = Object.fromEntries(compiled.map(rule => [rule.id, 0]))
  const lines = text.split('\n').map((line) => {
    if (prefixes.some(prefix => line.trimStart().startsWith(prefix))) return line
    // Mask backtick code spans (pairs, no template substitution) so command text inside them is kept.
    const spans = []
    let masked = line
    if (!line.includes('${') && count(line, '`') % 2 === 0) {
      masked = line.replace(/`[^`]*`/g, (span) => { spans.push(span); return `\u0000${spans.length - 1}\u0000` })
    }
    for (const rule of compiled) {
      masked = masked.replace(rule.re, () => { hits[rule.id] += 1; return rule.replace })
    }
    return masked.replace(/\u0000(\d+)\u0000/g, (_, i) => spans[Number(i)])
  })
  return { text: lines.join('\n'), hits }
}

function applyPhrases(root, report) {
  const phrases = rules('phrases.json')
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', ...phrases.targets], { encoding: 'utf8' }).split('\0').filter(Boolean)
    .filter(file => !new RegExp(phrases.excludeFiles).test(file))
  if (files.length === 0) fail('phrases: the target pathspecs match no file')
  const totals = Object.fromEntries(phrases.rules.map(rule => [rule.id, 0]))
  const perFile = {}
  for (const file of files) {
    const path = join(root, file)
    const before = readFileSync(path, 'utf8')
    const { text, hits } = rewritePhrases(before, phrases)
    if (text === before) continue
    if (file.endsWith('.json')) JSON.parse(text) // a rule must never break a JSON file
    writeFileSync(path, text)
    perFile[file] = hits
    for (const [id, n] of Object.entries(hits)) totals[id] += n
  }
  console.log(`phrases: ${files.length} target file(s), ${Object.keys(perFile).length} changed`)
  for (const rule of phrases.rules) console.log(`phrase ${rule.id}: ${totals[rule.id]} hit(s)`)
  report.phrases = { targets: files.length, changed: Object.keys(perFile).length, totals, perFile }
  const dead = phrases.rules.filter(rule => totals[rule.id] === 0).map(rule => rule.id)
  if (dead.length > 0) fail(`phrase rule(s) with zero hits: ${dead.join(', ')} (upstream removed the text, or the rule no longer matches it)`)
}

function main() {
  const { values } = parseArgs({ options: { root: { type: 'string' }, report: { type: 'string' } } })
  const root = resolve(values.root ?? join(here, '../..'))
  const report = { brand: brand.name, root, assets: [], anchors: {}, keys: {}, phrases: null }
  try {
    checkGenerated()
    applyAssets(root, report)
    applyAnchors(root, report)
    applyKeys(root, report)
    applyPhrases(root, report)
  } catch (error) {
    if (!(error instanceof BrandError)) throw error
    console.error(`brand apply FAILED: ${error.message}`)
    process.exit(1)
  }
  if (values.report) writeFileSync(resolve(values.report), `${JSON.stringify(report, null, 2)}\n`)
  console.log(`brand apply: done (${report.assets.length} assets, ${Object.keys(report.anchors).length} anchors, ${Object.keys(report.keys).length} keys, ${Object.keys(report.phrases.totals).length} phrase rules)`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
