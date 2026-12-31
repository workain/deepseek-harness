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
  const plugin = loaded.factory((name) => { assert.ok(name === 'react' || name === 'react-dom', name); return name === 'react' ? react : {} })
  const registrations = []
  let overrides
  const ctx = {
    effect: (fn) => fn(),
    slots: { inject: (_name, fn) => fn(), register: (options, component) => { registrations.push({ options, component }); return () => {} } },
    inject: (deps, fn) => { if (deps[0] === 'locale') return; assert.deepEqual([...deps], ['theme']); fn({ effect: (f) => f(), theme: { overrideTokens: (source, tokens) => { overrides = { source, tokens } } } }) },
  }
  assert.deepEqual([...plugin.inject], ['slots']) // the module runs in its own realm: compare by value
  plugin.apply(ctx)
  const names = registrations.map(r => `${r.options.name}${r.options.id ? `#${r.options.id}` : ''}`)
  assert.deepEqual(names, ['sidebar.brand.mark', 'sidebar.brand.name', 'conversation.hero.brand.mark', 'conversation.hero.frame#pixel-whale', 'settings.onboarding#welcome-notice', 'sidebar.footer.action#workain-account'])
  // Single-occupant slots shadow upstream; the footer action is a list entry beside upstream's.
  for (const r of registrations.filter(r => r.options.name !== 'sidebar.footer.action')) assert.ok(r.options.priority < 0, `${r.options.name} must shadow the upstream occupant (priority < 0)`)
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

/** Load the plugin with a fake DOM and React whose `open` state is `open`; returns the account row component. */
function accountRow({ badge, open = false, lang = 'ru', locale, browser = {} }) {
  let loaded
  const doc = { body: { tag: 'body' }, documentElement: { lang }, getElementById: id => (id === '__hc_door_id' ? badge : null), head: { appendChild() {} }, createElement: () => ({ setAttribute() {}, remove() {} }), addEventListener() {}, removeEventListener() {} }
  vm.runInNewContext(readFileSync(join(here, '../plugin/client.js'), 'utf8'), { window: { __ModuleLoader__: { load: (m) => { loaded = m } }, ...browser }, document: doc })
  browser.document = doc
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: init => [typeof init === 'function' ? init() : (init === false ? open : init === null && open ? { left: 64, bottom: 8, maxWidth: 300 } : init), () => {}],
    useRef: () => ({ current: null }),
    useEffect: () => {},
  }
  const plugin = loaded.factory(name => (name === 'react' ? react : { createPortal: (el, target) => ({ type: 'portal', props: { target }, children: [el] }) }))
  let row
  plugin.apply({ effect: fn => fn(), slots: { inject: (_n, fn) => fn(), register: (o, c) => { if (o.id === 'workain-account') row = c; return () => {} } }, inject(deps, fn) { if (locale && deps[0] === 'locale') fn({ effect: f => f(), locale }) } })
  return row
}
function find(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const c of node.children || []) find(c, pred, out)
  return out
}
function text(node) { return typeof node === 'string' ? node : (node && node.children ? node.children.map(text).join('') : '') }
function fakeForm(action, label) {
  const form = { submitted: 0, getAttribute: k => (k === 'action' ? action : null), requestSubmit() { this.submitted += 1 }, querySelector: () => (label ? { textContent: label } : null) }
  return form
}
function fakeBadge({ user = 'max', org = 'Workain Lab', orgs = [] } = {}) {
  const signOut = fakeForm('/_frontdoor/logout')
  const switches = orgs.map(o => fakeForm('/_frontdoor/select-workspace', o))
  return {
    signOut, switches,
    children: [{ tagName: 'SPAN' }, { tagName: 'B', textContent: user }, { tagName: 'SPAN' }, { tagName: 'B', textContent: org }],
    querySelectorAll: sel => (sel === 'form' ? [...switches, signOut] : sel === '#__hc_door_orgs form' ? switches : []),
  }
}

test('the account row renders nothing when the page did not come through the front door', () => {
  const Row = accountRow({ badge: null })
  assert.equal(Row({ wide: true }), null)
})

test('the account row shows the door badge user and organization, and its menu submits the door forms', () => {
  const badge = fakeBadge({ orgs: ['Acme', 'Beta Org'] })
  const closed = accountRow({ badge })({ wide: true })
  assert.match(text(closed), /max/)
  assert.match(text(closed), /Workain Lab/)
  assert.equal(find(closed, n => n.props && n.props['data-testid'] === 'workain-account-menu').length, 0)
  const tree = accountRow({ badge, open: true })({ wide: true })
  // The open menu is portalled to <body> with fixed placement, so the sidebar column cannot clip it.
  const [portal] = find(tree, n => n.type === 'portal')
  assert.ok(portal, 'the menu must render through a portal')
  assert.equal(portal.props.target.tag, 'body')
  const [menu] = find(portal, n => n.props && n.props['data-testid'] === 'workain-account-menu')
  assert.equal(menu.props.style.left, '64px')
  const switches = find(tree, n => n.props && n.props['data-testid'] === 'workain-account-switch')
  assert.deepEqual(switches.map(text), ['Acme', 'Beta Org'])
  assert.match(text(tree), /Сменить организацию/)
  switches[1].props.onClick()
  assert.equal(badge.switches[1].submitted, 1)
  assert.equal(badge.switches[0].submitted, 0)
  const [signOut] = find(tree, n => n.props && n.props['data-testid'] === 'workain-account-signout')
  assert.equal(text(signOut), 'Выйти')
  signOut.props.onClick()
  assert.equal(badge.signOut.submitted, 1)
  // English, one organization: no switch section, and the rail shows only the avatar.
  const one = fakeBadge()
  const en = accountRow({ badge: one, open: true, lang: 'en' })({ wide: false })
  assert.equal(find(en, n => n.props && n.props['data-testid'] === 'workain-account-switch').length, 0)
  assert.match(text(en), /Sign out/)
  assert.equal(find(en, n => n.props && n.props.className === 'wk-acct-txt').length, 0)
})

test('the account menu switches the language and keeps the choice where the start page and the login page read it', () => {
  const chosen = []
  const kept = new Map()
  const locale = { getLocale: () => ({ active: 'ru' }), setLocale: id => chosen.push(id) }
  const browser = { localStorage: { setItem: (k, v) => kept.set(k, v) } }
  const tree = accountRow({ badge: fakeBadge(), open: true, locale, browser })({ wide: true })
  const items = find(tree, n => n.props && n.props['data-testid'] === 'workain-account-language')
  assert.deepEqual(items.map(n => [text(n), n.props['aria-checked']]), [['Русский', 'true'], ['English', 'false']])
  items[1].props.onClick()
  assert.deepEqual(chosen, ['en'])
  assert.equal(kept.get('workain.language'), 'en')
  assert.match(browser.document.cookie, /^workain_lang=en;/)
  // Without dsh's locale service there is nothing to switch.
  const bare = accountRow({ badge: fakeBadge(), open: true })({ wide: true })
  assert.equal(find(bare, n => n.props && n.props['data-testid'] === 'workain-account-language').length, 0)
})

test('the account row shows what a settings plugin adds to the badge, and the menu leads to its page', () => {
  const added = { 'data-wk-name': 'Maxim L', 'data-wk-photo': 'data:image/jpeg;base64,AA==', 'data-wk-settings': '#/me/settings' }
  const badge = { ...fakeBadge(), getAttribute: name => added[name] ?? null }
  const browser = { location: { hash: '' } }
  const tree = accountRow({ badge, open: true, browser })({ wide: true })
  assert.match(text(tree), /Maxim L/)
  assert.equal(find(tree, n => n.type === 'img')[0].props.src, added['data-wk-photo'])
  const [item] = find(tree, n => n.props && n.props['data-testid'] === 'workain-account-settings')
  assert.equal(text(item), 'Мои настройки')
  item.props.onClick()
  assert.equal(browser.location.hash, '#/me/settings')
  // Without one there is no item and no picture.
  const plain = accountRow({ badge: fakeBadge(), open: true })({ wide: true })
  assert.equal(find(plain, n => n.props && n.props['data-testid'] === 'workain-account-settings').length, 0)
  assert.equal(find(plain, n => n.type === 'img').length, 0)
  // An address that leaves the page, or a picture that is not inline, is not taken.
  Object.assign(added, { 'data-wk-photo': 'https://elsewhere.example/p.png', 'data-wk-settings': 'https://elsewhere.example/' })
  const odd = accountRow({ badge, open: true })({ wide: true })
  assert.equal(find(odd, n => n.type === 'img' || (n.props && n.props['data-testid'] === 'workain-account-settings')).length, 0)
})

test('the account row ignores a badge without its sign-out form', () => {
  const badge = fakeBadge()
  badge.querySelectorAll = () => []
  assert.equal(accountRow({ badge })({ wide: true }), null)
})
