/** "Branches in sessions" settings (harness-control#2263 W1.1): layers, strictness, locked keys, sources and auto-L0. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { issueFromText, slugFromText } from '../trees/naming.ts'
import { parseConfig, parseSessionSettings, placementOf, resolveSettings, SETTING_NAMES } from '../trees/settings.ts'

test('settings: defaults apply with source "default"', () => {
  const settings = resolveSettings(parseConfig({}), undefined)
  assert.deepEqual([settings.level, settings.l2Mode, settings.shared, settings.tree.kind, settings.guard.require], ['L2', 'auto', true, 'clone', true])
  assert.ok(SETTING_NAMES.every(name => settings.sources[name] === 'default'))
  assert.deepEqual(settings.ignored, [])
})

test('settings: organization → workspace → session; lower layers only tighten, each refusal is reported with its layer', () => {
  const config = parseConfig({ level: 'L2', workspaces: { ws: { level: 'L3' } } })
  const tighter = resolveSettings(config, 'ws', parseSessionSettings({ level: 'L4', base: { on_fetch_failure: 'fail' } }))
  assert.equal(tighter.level, 'L4'); assert.equal(tighter.sources.level, 'session')
  assert.equal(tighter.base.onFetchFailure, 'fail'); assert.equal(tighter.sources['base.on_fetch_failure'], 'session')
  const looser = resolveSettings(config, 'ws', parseSessionSettings({ level: 'L1', guard: { require: false } }))
  assert.equal(looser.level, 'L3'); assert.equal(looser.sources.level, 'workspace')
  assert.equal(looser.guard.require, true)
  assert.deepEqual(looser.ignored, ['level: session sets L1, workspace requires L3', 'guard.require: session sets false, default requires true'])
  assert.equal(resolveSettings(config, 'other', parseSessionSettings({ l2_mode: 'ask' })).l2Mode, 'auto', 'ask is looser than auto')
})

test('settings: a locked key keeps the organization value even against a tightening workspace or session', () => {
  const config = parseConfig({ level: 'L2', locked: ['level'], workspaces: { ws: { level: 'L3', base: { on_fetch_failure: 'fail' } } } })
  const settings = resolveSettings(config, 'ws', parseSessionSettings({ level: 'L4' }))
  assert.equal(settings.level, 'L2'); assert.equal(settings.sources.level, 'organization')
  assert.equal(settings.base.onFetchFailure, 'fail', 'other keys are not locked')
  assert.deepEqual(settings.ignored, ['level: workspace sets L3, but the organization locked it at L2', 'level: session sets L4, but the organization locked it at L2'])
  assert.throws(() => parseConfig({ locked: ['levle'] }), /locked must be a list of setting names/)
})

test('settings: unordered workspace values replace the organization value; organization-only keys are refused below it', () => {
  const config = parseConfig({ branch: { prefix: 'org/' }, workspaces: { ws: { branch: { template: '{slug}', prefix: 'ws/' } } } })
  const settings = resolveSettings(config, 'ws')
  assert.deepEqual(settings.branch, { template: '{slug}', prefix: 'ws/' })
  assert.equal(settings.sources['branch.prefix'], 'workspace')
  assert.throws(() => parseConfig({ workspaces: { ws: { base: { fetch_timeout_ms: 1 } } } }), /base\.fetch_timeout_ms cannot be set at the workspace layer/)
  assert.throws(() => parseSessionSettings({ shared: false }), /session\.shared cannot be set at the session layer/)
  assert.throws(() => parseSessionSettings({ branch: { template: '{slug}' } }), /session\.branch cannot be set at the session layer/)
  assert.throws(() => parseSessionSettings({ level: 'L9' }), /session\.level must be one of L0/)
  assert.throws(() => parseConfig({ tree: 'clone' }), /tree must be an object/)
  assert.throws(() => parseConfig({ workspaces: { ws: { colour: 'red' } } }), /workspaces\.ws\.colour is not a known setting/)
})

test('placement: auto-L0 for a non-git workspace whatever the level; L1 follows "shared"; L2+ own tree', () => {
  const at = (raw: object) => resolveSettings(parseConfig(raw), undefined)
  assert.deepEqual(placementOf(at({ level: 'L4' }), 'folder'), { placement: 'in_place', level: 'L0', reason: 'not a git checkout: auto-L0 (configured L4)' })
  assert.equal(placementOf(at({ level: 'L0' }), 'git').placement, 'in_place')
  assert.equal(placementOf(at({ level: 'L1' }), 'git').placement, 'tree')
  assert.equal(placementOf(at({ level: 'L1', shared: false }), 'git').placement, 'in_place')
  for (const level of ['L2', 'L3', 'L4']) assert.equal(placementOf(at({ level }), 'git').placement, 'tree')
})

test('naming: slug and issue from free text', () => {
  assert.equal(slugFromText('Fix the login timeout in the gateway, see https://x/y and #12 please'), 'fix-the-login-timeout-in-the')
  assert.equal(slugFromText('Добавить ёлку в Шапку'), 'dobavit-elku-v-shapku')
  assert.equal(slugFromText('!!! ??? 🙂'), undefined)
  assert.ok((slugFromText('a'.repeat(30) + ' ' + 'b'.repeat(30)) ?? '').length <= 48)
  for (const [text, issue] of [['see #2250', '2250'], ['workain/harness-control#77 broke', '77'], ['https://github.com/o/r/issues/31', '31'], ['https://github.com/o/r/pull/9', '9'], ['Issue-404 again', '404'], ['задача 15 срочно', '15'], ['C# is fine, version 2', undefined], ['color#fff', undefined], ['build step2#3 failed', undefined]] as const) {
    assert.equal(issueFromText(text), issue, text)
  }
})
