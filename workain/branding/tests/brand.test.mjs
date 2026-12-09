// Unit tests of the brand transform and the brand plugin's browser module (harness-control#2368).
//   node --test workain/branding/tests/
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { languageBlock, rewriteKey, rewritePhrases } from '../apply.mjs'
import { outputs } from '../generate.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const phrases = JSON.parse(readFileSync(join(here, '../rules/phrases.json'), 'utf8'))

test('phrase rules rewrite the product name and leave technical identifiers alone', () => {
  const source = [
    "export const en = {",
    "  a: 'Restart DSH to apply. This plugin ships with DSH.',",
    "  b: 'Upgrade Harness and try again; can damage DeepSeek Harness.',",
    "  c: 'the part after dsh plugin add, like dsh-xxx or @author/plugin',",
    "  d: 'Set DSH_HOME or $DSH_HOME; see .dsh-created-plugins/ and dsh.keybindings.v1',",
    "  e: 'powered-by-DSH badge, @deepseek-ai/dsh-web, https://x.test/DSH/y',",
    "  f: 'Run `DSH web` exactly as shown',",
    "  backToHarness: 'x', HarnessHost: 'y',",
    "}",
    "// DSH in a comment stays",
    "declare module '@deepseek-ai/dsh-client-ui-slots' {",
  ].join('\n')
  const { text, hits } = rewritePhrases(source, phrases)
  assert.match(text, /a: 'Restart Workain to apply\. This plugin ships with Workain\.'/)
  assert.match(text, /b: 'Upgrade Workain and try again; can damage Workain\.'/)
  assert.match(text, /c: 'the part after dsh plugin add, like dsh-xxx or @author\/plugin'/)
  assert.match(text, /d: 'Set DSH_HOME or \$DSH_HOME; see \.dsh-created-plugins\/ and dsh\.keybindings\.v1'/)
  assert.match(text, /e: 'powered-by-DSH badge, @deepseek-ai\/dsh-web, https:\/\/x\.test\/DSH\/y'/)
  assert.match(text, /f: 'Run `DSH web` exactly as shown'/)
  assert.match(text, /backToHarness: 'x', HarnessHost: 'y'/)
  assert.match(text, /\/\/ DSH in a comment stays/)
  assert.deepEqual(hits, { 'product-name': 1, 'dsh-word': 2, 'harness-word': 1 })
})

test('key rewrites hit exactly one key in the requested language block', () => {
  const source = [
    "export const zh = {",
    "  'hero.headline': '探索未至之境',",
    "}",
    "export const en = {",
    "  'hero.headline': 'Into the Unknown',",
    "  other: \"it's\", 'hero.headlineX': 'no',",
    "}",
    "export const ru = {",
    "  'hero.headline': 'В неизвестность',",
    "}",
  ].join('\n')
  const en = languageBlock(source, 'x/locales.ts', 'en')
  const result = rewriteKey(source, en, 'hero.headline', "What's next?")
  assert.equal(result.hits, 1)
  assert.match(result.text, /'hero\.headline': 'What\\'s next\?'/)
  assert.match(result.text, /'hero\.headline': '探索未至之境'/)
  assert.match(result.text, /'hero\.headline': 'В неизвестность'/)
  assert.equal(rewriteKey(source, en, 'missing', 'x').hits, 0)
  assert.equal(languageBlock(source, 'x/locales.ts', 'ja'), null)
  // A single-language file is its own block.
  assert.deepEqual(languageBlock('a', 'packages/client/locale/src/locales/ru.ts', 'ru'), [0, 1])
  assert.equal(languageBlock('a', 'packages/client/locale/src/locales/ru.ts', 'en'), null)
})

test('the committed generated outputs match brand.json', () => {
  for (const [path, content] of Object.entries(outputs())) {
    assert.equal(readFileSync(join(here, '..', path), 'utf8'), content, `${path} is stale: run node workain/branding/generate.mjs`)
  }
})

test('the brand plugin registers its occupants below upstream priority and overrides theme tokens', () => {
  const brand = JSON.parse(readFileSync(join(here, '../brand.json'), 'utf8'))
  let loaded
  const sandbox = { window: { __ModuleLoader__: { load: (m) => { loaded = m } } } }
  vm.runInNewContext(readFileSync(join(here, '../plugin/client.js'), 'utf8'), sandbox)
  assert.equal(loaded.id, '@workain/dsh-brand')
  const react = { createElement: (...args) => args, useEffect: (fn) => fn() }
  const plugin = loaded.factory((name) => { assert.equal(name, 'react'); return react })
  const registrations = []
  let overrides
  const ctx = {
    effect: (fn) => fn(),
    slots: { inject: (_name, fn) => fn(), register: (options, component) => { registrations.push({ options, component }); return () => {} } },
    inject: (deps, fn) => { assert.deepEqual([...deps], ['theme']); fn({ effect: (f) => f(), theme: { overrideTokens: (source, tokens) => { overrides = { source, tokens } } } }) },
  }
  assert.deepEqual([...plugin.inject], ['slots']) // the module runs in its own realm: compare by value
  plugin.apply(ctx)
  const names = registrations.map(r => `${r.options.name}${r.options.id ? `#${r.options.id}` : ''}`)
  assert.deepEqual(names, ['sidebar.brand.mark', 'sidebar.brand.name', 'conversation.hero.brand.mark', 'conversation.hero.frame#pixel-whale', 'settings.onboarding#welcome-notice'])
  for (const r of registrations) assert.ok(r.options.priority < 0, `${r.options.name} must shadow the upstream occupant (priority < 0)`)
  assert.equal(overrides.source, '@workain/dsh-brand')
  assert.deepEqual(JSON.parse(JSON.stringify(overrides.tokens)), brand.theme.tokens)
  // The preview-notice occupant completes its step instead of rendering anything.
  let completed = 0
  const skip = registrations.find(r => r.options.id === 'welcome-notice').component
  assert.equal(skip({ complete: () => { completed += 1 } }), null)
  assert.equal(completed, 1)
  // The sidebar mark renders the generated mark SVG at the requested size.
  const [, props] = registrations[0].component({ size: 24 })
  assert.equal(props.style.width, '24px')
  assert.match(props.dangerouslySetInnerHTML.__html, /^<svg width="100%" height="100%"/)
})
