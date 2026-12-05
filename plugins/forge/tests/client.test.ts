import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

test('browser module registers localized settings and keeps saved tokens out of storage', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let definition: { factory: (require: (id: string) => object) => { apply: (ctx: object) => void } } | undefined
  vm.runInNewContext(source, {window: {__ModuleLoader__: {load(value: typeof definition) { definition = value }}}})
  assert.ok(definition)
  const plugin = definition.factory(id => { assert.ok(['react','@deepseek-ai/dsh-client-ui-primitives'].includes(id)); return id === 'react' ? { createElement: () => undefined } : {} })
  const dictionaries: Record<string, Record<string, string>>[] = []
  let registration: {id: string; label: () => string; inject: () => {t: (key: string) => string}} | undefined
  const slotNames: string[] = []
  plugin.apply({
    effect: (start: () => unknown) => start(),
    locale: {register: (_ns: string, value: Record<string, Record<string, string>>) => { dictionaries.push(value); return () => undefined }, bind: () => (key: string) => key},
    slots: {inject: (slot: string, start: () => unknown) => {slotNames.push(slot); return start()}, register: (value: typeof registration & {name: string}) => { if (value.name === 'plugins.item') registration=value; return () => undefined }},
  })
  assert.deepEqual(slotNames.sort(), ['conversation.hero.options', 'plugins.item'])
  assert.equal(registration?.id, 'workain-forge')
  assert.equal(registration?.label(), 'title')
  assert.equal(registration?.inject().t('description'),'description')
  assert.deepEqual(Object.keys(dictionaries[0]!.en!).sort(), Object.keys(dictionaries[0]!.ru!).sort())
  assert.match(source, /type:'password'/)
  assert.doesNotMatch(source, /localStorage|sessionStorage|innerHTML/)
  assert.match(source, /h\('table'/)
  assert.match(source, /\['name','type','key','workspaces'\]/)
  assert.doesNotMatch(source, /h\('form'/)
  assert.doesNotMatch(source, /h\('h3',null,t\('bindings'\)\)/)
  assert.match(source, /credentials:'same-origin'/)
})

/** Minimal React stand-in: elements are plain objects; state changes re-render; effects run once after the first render. */
function fakeReact() {
  const states: unknown[] = []; const effects: Array<() => unknown> = []
  let cursor = 0; let rerender = () => undefined as unknown
  const react = {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: (initial: unknown) => {
      const index = cursor++
      if (!(index in states)) states[index] = initial
      return [states[index], (value: unknown) => { states[index] = value; rerender() }]
    },
    useEffect: (fn: () => unknown) => { effects.push(fn) },
    useRef: (value: unknown) => ({ current: value }),
  }
  const mount = (component: (props: object) => unknown, props: object) => {
    let tree: unknown
    rerender = () => { cursor = 0; const pending = effects.length; tree = component(props); effects.length = pending; return tree }
    cursor = 0; tree = component(props)
    for (const effect of effects.splice(0)) effect()
    return () => tree
  }
  return { react, mount }
}

type Node = { type: unknown; props: Record<string, any>; children: unknown[] } // Rendered element objects from fakeReact.
const nodes = (tree: unknown): Node[] => tree === null || typeof tree !== 'object' ? [] : [tree as Node, ...(tree as Node).children.flatMap(nodes)]

test('new-session start option: hidden below L3; at L3 create is preselected and picking a branch posts the choice', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const { react, mount } = fakeReact()
  const posted: unknown[] = []
  let level = 'L2'
  const fetch = async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body); posted.push(body)
    const value = body.action === 'options'
      ? { options: { tree: true, level, defaultBranch: 'main', held: [{ branch: 'dsh/a', sessionId: 's1', state: 'active', live: true }], remote: ['main', 'feature-y'], remoteError: null, choice: { kind: 'create' } } }
      : { choice: body.choice }
    return { ok: true, json: async () => value }
  }
  let definition: { factory: (require: (id: string) => object) => { apply: (ctx: object) => void } } | undefined
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load(value: typeof definition) { definition = value } } }, fetch, AbortController })
  const plugin = definition!.factory(id => id === 'react' ? react : { Input: 'Input', Button: 'Button', Checkbox: 'Checkbox', Tag: 'Tag' })
  let hero: { inject: (sessionId: string) => object } | undefined; let component: ((props: object) => unknown) | undefined
  plugin.apply({
    effect: (start: () => unknown) => start(),
    locale: { register: () => () => undefined, bind: () => (key: string) => key },
    slots: { inject: (_slot: string, start: () => unknown) => start(), register: (value: { name: string; inject: (sessionId: string) => object }, render: (props: object) => unknown) => { if (value.name === 'conversation.hero.options') { hero = value; component = render } return () => undefined } },
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))

  let view = mount(component!, hero!.inject('sess-1'))
  await settle()
  assert.equal(view(), null, 'no dialog at L2')
  assert.deepEqual(posted, [{ action: 'options', sessionId: 'sess-1' }])

  level = 'L3'; posted.length = 0
  view = mount(component!, hero!.inject('sess-1'))
  await settle()
  const radios = nodes(view()).filter(node => node.props.type === 'radio')
  assert.equal(radios.length, 2)
  assert.equal(radios[0]!.props.checked, true, 'create is preselected')
  radios[1]!.props.onChange()
  await settle()
  const select = nodes(view()).find(node => node.type === 'select')!
  assert.deepEqual(select.children.map(option => (option as Node).props.value), ['dsh/a', 'main', 'feature-y'])
  select.props.onChange({ target: { value: 'feature-y' } })
  await settle()
  assert.deepEqual(posted.at(-1), { action: 'choose', sessionId: 'sess-1', choice: { kind: 'pick', branch: 'feature-y' } })
})
