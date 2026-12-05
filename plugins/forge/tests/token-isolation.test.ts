/**
 * hc#2262 acceptance through the real Loader, credentials-local file store and Cordis inject guard: the stored
 * code-host token is unreadable from an agent-like child shell, a token persisted by an earlier version is moved out
 * of the file, and every write needs approval under every permission preset while GET does not.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import * as Forge from '../index.js'

const PRESETS = ['read-only', 'workspace-write', 'danger-full-access']

interface Host {
  root: string
  tools: Map<string, any>
  routes: Map<string, any>
  approvals: any[]
  calls: Array<{ url: string; method: string; authorization?: string }>
  setApproval(outcome: string): void
  setPreset(name: string): void
  post(input: object): Promise<any>
  exec: { agent: { session: { id: string } }; signal: AbortSignal; callId: string }
}

async function boot(t: { after: (fn: () => unknown) => void }, seed?: (root: string) => Promise<void>): Promise<Host> {
  const root = await mkdtemp(join(tmpdir(), 'forge-isolation-'))
  if (seed) await seed(root)
  const calls: Host['calls'] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({ url: String(url), method: init?.method ?? 'GET', authorization: headers.Authorization })
    return new Response(JSON.stringify({ login: 'owner-account', echo: headers.Authorization }))
  }
  const ctx = new Context()
  t.after(async () => { globalThis.fetch = previousFetch; await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  const tools = new Map<string, any>() // Captures the public JavaScript tool registrations.
  const routes = new Map<string, any>() // Captures the public JavaScript HTTP handlers.
  const approvals: any[] = []
  let outcome = 'rejected'
  let preset = 'workspace-write'
  const Captures = {
    name: 'captures',
    apply(scope: any) {
      scope.provide('connection', { fetch: { register(route: any) { routes.set(route.path, route); return () => routes.delete(route.path) } } })
      scope.provide('tools', { register(tool: any) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } })
      scope.provide('approval', { request: async (request: any) => { approvals.push(request); return outcome } })
      // A present preset service must not change the approval decision for any preset.
      scope.provide('permissionPresets', { current: () => preset })
      scope.provide('workingDirectory', { ensure: async () => root })
      scope.provide('workspaceRegistry', { list: () => [{ id: 'workspace', title: 'Workspace', sessionIds: ['session'] }] })
    },
  }
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, `- name: 'cordis:credentials'\n  config:\n    path: ${JSON.stringify(join(root, '.credentials.yaml'))}\n    watch: false\n- name: 'cordis:captures'\n- name: 'cordis:forge'\n`)
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.builtins.credentials = LocalCredentials
  ctx.loader.builtins.captures = Captures
  ctx.loader.builtins.forge = Forge
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  const post = async (input: object) => {
    const response = await routes.get('/api/workain-forge.mutate').fetch(new Request('http://localhost/api/workain-forge.mutate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }))
    return response.json()
  }
  return {
    root, tools, routes, approvals, calls, post,
    setApproval: value => { outcome = value },
    setPreset: value => { preset = value },
    exec: { agent: { session: { id: 'session' } }, signal: new AbortController().signal, callId: 'call' },
  }
}

/** Runs the probes an agent's `bash` would run, as a child of this process (the Host analogue). The canary arrives on stdin, never in argv or env. */
function agentShell(canary: string, root: string): Promise<string> {
  const probe = `
const fs = require('node:fs'); const path = require('node:path')
const canary = fs.readFileSync(0, 'utf8'); const found = []
const walk = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
  const file = path.join(dir, entry.name)
  if (entry.isDirectory()) walk(file); else if (fs.readFileSync(file).includes(canary)) found.push('FILE ' + file) } }
walk(process.argv[1])
for (const pid of ['self', String(process.ppid)]) for (const name of ['environ', 'cmdline']) {
  if (fs.readFileSync('/proc/' + pid + '/' + name).includes(canary)) found.push('PROC ' + pid + '/' + name) }
const scan = (pid, label) => {
  let mem
  try { mem = fs.openSync('/proc/' + pid + '/mem', 'r') } catch (error) { found.push(label + '-DENIED ' + error.code); return }
  for (const line of fs.readFileSync('/proc/' + pid + '/maps', 'utf8').split('\\n')) {
    const [range, perms] = line.split(' '); if (!range || !perms.startsWith('r')) continue
    const [start, end] = range.split('-').map(value => BigInt('0x' + value)); const size = Number(end - start)
    if (size > 1 << 28) continue
    const buffer = Buffer.alloc(size)
    try { fs.readSync(mem, buffer, 0, size, Number(start)) } catch { continue }
    if (buffer.includes(canary)) { found.push(label + '-FOUND'); return } }
  found.push(label + '-CLEAN') }
// Positive control: the same scanner finds the canary in this probe's own memory.
scan('self', 'SELF'); scan(String(process.ppid), 'HOST')
process.stdout.write(found.join('\\n'))`
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['-e', probe, root], { env: { PATH: process.env.PATH ?? '' } }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin!.end(canary)
  })
}

test('an agent shell cannot read the stored token from files, environment or the Host process', async t => {
  const host = await boot(t)
  const canary = `ghp_canary_${process.pid}_${Date.now()}`
  const saved = await host.post({ action: 'save', connection: { id: 'work', name: 'Work', provider: 'github', host: 'github.com' }, token: canary })
  assert.equal(saved.connections[0].tokenState, 'loaded')
  assert.ok(!(await readFile(join(host.root, '.credentials.yaml'), 'utf8')).includes(canary), 'saving never writes the token to the credential file')
  await host.post({ action: 'bindWorkspace', workspaceId: 'workspace', connectionId: 'work' })
  // The token is usable: the call carries it to the code host.
  host.setApproval('allowed-once')
  const read = await host.tools.get('forge_request').execute({ path: 'repos/o/r/issues' }, host.exec)
  const write = await host.tools.get('forge_request').execute({ path: 'repos/o/r/issues', method: 'POST', body: '{"title":"x"}' }, host.exec)
  assert.equal(host.calls.at(-1)!.authorization, `Bearer ${canary}`)
  const outputs = [
    JSON.stringify(saved), read, write,
    await host.tools.get('forge_connection').execute({}, host.exec),
    await (await host.routes.get('/api/workain-forge').fetch(new Request('http://localhost/api/workain-forge'))).text(),
    JSON.stringify(await host.post({ action: 'test', id: 'work' })),
    JSON.stringify(host.approvals.map(({ agent: _agent, signal: _signal, ...request }) => request)),
  ]
  for (const output of outputs) assert.ok(!output.includes(canary), `tool or settings output leaked the token: ${output}`)
  assert.ok(outputs[1]!.includes('[REDACTED]'), 'a reflected token is redacted')
  assert.ok(!JSON.stringify(process.env).includes(canary))
  const report = (await agentShell(canary, host.root)).split('\n')
  assert.deepEqual(report.filter(line => line.startsWith('FILE') || line.startsWith('PROC')), [])
  const scope = await readFile('/proc/sys/kernel/yama/ptrace_scope', 'utf8').then(Number, () => 0)
  assert.ok(report.includes('SELF-FOUND'), `memory scanner control failed: ${report.join(', ')}`)
  if (scope >= 1) assert.ok(report.some(line => line.startsWith('HOST-DENIED')), report.join('\n'))
  else t.diagnostic(`ptrace_scope=${scope}: same-user memory reads are not blocked on this machine (documented limit); probe: ${report.join(', ')}`)
})

test('a token persisted by an earlier version is moved into memory, removed from the file and flagged for rotation', async t => {
  const legacy = 'ghp_legacy_plaintext_token'
  const host = await boot(t, async root => {
    const payload = { version: 1, connections: [{ id: 'old', name: 'Old', provider: 'github', host: 'https://github.com', token: legacy }], workspaceBindings: { workspace: 'old' }, folderBindings: {} }
    await writeFile(join(root, '.credentials.yaml'), `version: 1\nrecords:\n  workain-forge/configuration: ${JSON.stringify({ kind: 'grant', payload })}\n`, { mode: 0o600 })
  })
  const listed = await (await host.routes.get('/api/workain-forge').fetch(new Request('http://localhost/api/workain-forge'))).json()
  assert.equal(listed.connections[0].rotateToken, true)
  assert.equal(listed.connections[0].tokenState, 'loaded')
  assert.ok(!(await readFile(join(host.root, '.credentials.yaml'), 'utf8')).includes(legacy))
  await host.tools.get('forge_request').execute({ path: 'repos/o/r/pulls' }, host.exec)
  assert.equal(host.calls.at(-1)!.authorization, `Bearer ${legacy}`)
})

test('every write needs one-time approval under every preset; GET never asks', async t => {
  const host = await boot(t)
  await host.post({ action: 'save', connection: { id: 'work', name: 'Work', provider: 'github', host: 'github.com' }, token: 'preset-token' })
  await host.post({ action: 'bindWorkspace', workspaceId: 'workspace', connectionId: 'work' })
  const request = host.tools.get('forge_request')
  for (const preset of PRESETS) {
    host.setPreset(preset)
    const before = { approvals: host.approvals.length, calls: host.calls.length }
    await request.execute({ path: 'repos/o/r/issues' }, host.exec)
    assert.equal(host.approvals.length, before.approvals, `${preset}: GET asked for approval`)
    assert.equal(host.calls.length, before.calls + 1, `${preset}: GET was not dispatched`)
    for (const [method, path] of [['POST', 'repos/o/r/issues'], ['PUT', 'repos/o/r/pulls/1/merge'], ['PATCH', 'repos/o/r/issues/1'], ['DELETE', 'repos/o/r/issues/1/labels/x']]) {
      host.setApproval('rejected')
      await assert.rejects(request.execute({ path, method, body: '{}' }, host.exec), /not approved/, `${preset} ${method}`)
      host.setApproval('allowed-once')
      await request.execute({ path, method, body: '{}' }, host.exec)
      assert.equal(host.calls.at(-1)!.method, method)
    }
    assert.equal(host.approvals.length, before.approvals + 8, `${preset}: each write attempt asks exactly once`)
    assert.equal(host.calls.length, before.calls + 5, `${preset}: only approved writes were dispatched`)
    assert.match(host.approvals.at(-1).reason, /^Work: DELETE repos\/o\/r\/issues\/1\/labels\/x/)
  }
})

test('without a loaded key requests fail with a settings instruction and never reach the network', async t => {
  const host = await boot(t, async root => {
    const payload = { version: 1, connections: [{ id: 'old', name: 'Old', provider: 'github', host: 'https://github.com' }], workspaceBindings: { workspace: 'old' }, folderBindings: {} }
    await writeFile(join(root, '.credentials.yaml'), `version: 1\nrecords:\n  workain-forge/configuration: ${JSON.stringify({ kind: 'grant', payload })}\n`, { mode: 0o600 })
  })
  const listed = await (await host.routes.get('/api/workain-forge').fetch(new Request('http://localhost/api/workain-forge'))).json()
  assert.equal(listed.connections[0].tokenState, 'missing')
  host.setApproval('allowed-once')
  await assert.rejects(host.tools.get('forge_request').execute({ path: 'repos/o/r/issues' }, host.exec), /not loaded in this Host/)
  await assert.rejects(host.tools.get('forge_request').execute({ path: 'repos/o/r/issues', method: 'POST', body: '{}' }, host.exec), /not loaded in this Host/)
  assert.equal(host.approvals.length, 0)
  assert.equal(host.calls.length, 0)
})
