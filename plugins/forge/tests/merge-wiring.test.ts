/**
 * The master merge into W1 (harness-control#2263) put the session-tree wiring into the same apply() as the hc#2262
 * credential isolation. These tests load index.js with `branchesInSessions` configured through the real Loader and
 * pin what the merge resolution must keep: the inspector refusal runs before any tree wiring, the trees route and
 * the settings extension are registered, and the settings output still carries no token.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import inspector from 'node:inspector'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import * as Forge from '../index.js'

const TREES = { level: 'L2', archive: { disk_pressure_free_percent: 1 } }

async function boot(t: { after: (fn: () => unknown) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'forge-merge-'))
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ login: 'owner-account' }))
  const ctx = new Context()
  t.after(async () => { globalThis.fetch = previousFetch; await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  const routes = new Map<string, any>()
  const Captures = {
    name: 'captures',
    apply(scope: any) {
      scope.provide('connection', { fetch: { register(route: any) { routes.set(route.path, route); return () => routes.delete(route.path) } } })
      scope.provide('tools', { register: () => () => {} })
      scope.provide('approval', { request: async () => 'approved' })
      scope.provide('permissionPresets', { current: () => 'workspace-write' })
      scope.provide('workingDirectory', { ensure: async () => root })
      scope.provide('workspaceRegistry', { list: () => [{ id: 'workspace', title: 'Workspace', sessionIds: ['session'] }] })
    },
  }
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, `- name: 'cordis:credentials'\n  config:\n    path: ${JSON.stringify(join(root, '.credentials.yaml'))}\n    watch: false\n- name: 'cordis:captures'\n- name: 'cordis:forge'\n  config:\n    branchesInSessions: ${JSON.stringify(TREES)}\n`)
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.builtins.credentials = LocalCredentials
  ctx.loader.builtins.captures = Captures
  ctx.loader.builtins.forge = Forge
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  const call = async (path: string, init?: RequestInit) => routes.get(path).fetch(new Request(`http://localhost${path}`, init))
  return { routes, call }
}

test('with branchesInSessions, the trees route and settings block are registered and settings carry no token', async t => {
  const host = await boot(t)
  assert.ok(host.routes.has('/api/workain-forge.trees'), [...host.routes.keys()].join(','))
  const saved = await host.call('/api/workain-forge.mutate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'save', connection: { id: 'work', name: 'Work', provider: 'github', host: 'github.com' }, token: 'ghp_merge_canary' }) })
  assert.equal(saved.status, 200, await saved.clone().text())
  const text = await (await host.call('/api/workain-forge')).text()
  assert.ok(!text.includes('ghp_merge_canary'), 'settings output contains the token')
  const body = JSON.parse(text)
  assert.equal(body.branchesInSessions?.length, 1, text)
  assert.equal(body.connections[0].tokenState, 'loaded')
})

test('with branchesInSessions and the inspector open, apply refuses before touching the context', t => {
  inspector.open(0, '127.0.0.1')
  t.after(() => inspector.close())
  let touched = 0
  const ctx: any = new Proxy({}, { get: () => { touched++; return () => {} } })
  assert.throws(() => Forge.apply(ctx, { branchesInSessions: TREES }), /inspector is open/)
  assert.equal(touched, 0, 'the context was used before the inspector refusal')
})
