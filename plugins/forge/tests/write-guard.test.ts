/**
 * harness-control#2263 merge-policy P0: forge_request refuses writes that land code on the default branch without review
 * (branch protection, contents without a branch or on the default branch) BEFORE asking for approval. Positive controls
 * show the guard is not a blanket write refusal.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { refuseProtectedWrite } from '../write-guard.js'
import type { CredentialStore } from '../connections.ts'
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'

async function fixture(t: { after: (fn: () => Promise<void>) => void }, provider = 'github', defaultBranch: unknown = 'main') {
  const root = await mkdtemp(join(tmpdir(), 'forge-guard-'))
  let record: CredentialRecord | undefined
  const credentials: CredentialStore = {
    async readRecord() { return structuredClone(record) },
    async modifyRecord(_key, mutate) { const next = await mutate(structuredClone(record)); if (next) record = next; return record },
  }
  const tools = new Map<string, any>()
  const routes: any[] = []
  const dispose: Array<() => unknown> = []
  let approvals = 0
  const requests: Array<{ method: string, path: string }> = []
  const oldFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    requests.push({ method: init?.method ?? 'GET', path })
    if (/^\/(api\/v3\/)?repos\/[^/]+\/[^/]+$/.test(path)) return new Response(JSON.stringify({ default_branch: defaultBranch }))
    return new Response(JSON.stringify({ login: 'owner', ok: true }))
  }
  t.after(async () => { for (const fn of dispose.reverse()) await fn(); globalThis.fetch = oldFetch; await rm(root, { recursive: true, force: true }) })
  apply({
    credentials,
    effect(fn: () => (() => unknown)) { const cleanup = fn(); dispose.push(cleanup); return cleanup },
    connection: { fetch: { register(route: unknown) { routes.push(route); return () => {} } } },
    tools: { register(tool: any) { tools.set(tool.name, tool); return () => { tools.delete(tool.name) } } },
    approval: { request: async () => { approvals++; return 'allowed-once' } },
    workingDirectory: { ensure: async () => root },
    workspaceRegistry: { list: () => [{ id: 'workspace', sessionIds: ['session'] }] },
  })
  const post = async (input: object) => {
    const route = routes.find(item => item.path === '/api/workain-forge.mutate')
    const response = await route.fetch(new Request('http://localhost/api/workain-forge.mutate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }))
    assert.equal(response.status, 200, await response.clone().text())
  }
  await post({ action: 'save', connection: { id: 'c', name: 'C', provider, host: provider === 'github' ? 'github.com' : 'gitlab.example.test' }, token: 'guard-secret' })
  await post({ action: 'bindFolder', folder: root, connectionId: 'c' })
  requests.length = 0
  const exec = { agent: { session: { id: 'session' } }, signal: new AbortController().signal, callId: 'call' }
  const call = (path: string, method: string, body?: object) => tools.get('forge_request').execute({ path, method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, exec)
  return { call, approvals: () => approvals, writes: () => requests.filter(r => r.method !== 'GET') }
}

test('branch protection writes are refused for every method and branch shape, before approval', async t => {
  const f = await fixture(t)
  for (const method of ['PUT', 'POST', 'PATCH', 'DELETE']) {
    for (const path of [
      'repos/o/r/branches/main/protection',
      'repos/o/r/branches/main/protection/required_pull_request_reviews',
      'repos/o/r/branches/main/protection/enforce_admins',
      'repos/o/r/branches/feature/x/protection',
      'repos/o/r/branches/main/%70rotection',
      'repos/o/r/branches/main/PROTECTION',
      'repos/o/r/branches/main/Protection/enforce_admins',
      'repos/o/r/branches/main/%50rotection',
    ]) {
      await assert.rejects(f.call(path, method, {}), /branch protection is not available/, `${method} ${path}`)
    }
  }
  assert.equal(f.approvals(), 0)
  assert.deepEqual(f.writes(), [])
})

test('reading branch protection stays allowed', async t => {
  const f = await fixture(t)
  await f.call('repos/o/r/branches/main/protection', 'GET')
  assert.equal(f.approvals(), 0)
})

test('contents writes with no branch or on the default branch are refused before approval', async t => {
  const f = await fixture(t)
  for (const method of ['PUT', 'DELETE']) {
    for (const body of [{ message: 'm', content: 'eA==' }, { message: 'm', branch: '' }, { message: 'm', branch: 7 }]) {
      await assert.rejects(f.call('repos/o/r/contents/a.txt', method, body), /without a "branch"/, `${method} ${JSON.stringify(body)}`)
    }
    for (const branch of ['main', 'Main', 'refs/heads/main', 'heads/main', 'REFS/HEADS/main', ' main', 'main\n']) {
      await assert.rejects(f.call('repos/o/r/contents/dir/a.txt', method, { message: 'm', branch }), /default branch \(main\)/, `${method} ${branch}`)
    }
  }
  await assert.rejects(f.call('repos/o/r/contents/a.txt', 'PUT'), /without a "branch"/)
  assert.equal(f.approvals(), 0)
  assert.deepEqual(f.writes(), [])
})

test('the default branch is read from the repository, not assumed to be main', async t => {
  const f = await fixture(t, 'github', 'trunk')
  await assert.rejects(f.call('repos/o/r/contents/a.txt', 'PUT', { message: 'm', branch: 'trunk' }), /default branch \(trunk\)/)
  await f.call('repos/o/r/contents/a.txt', 'PUT', { message: 'm', branch: 'main' })
  assert.equal(f.approvals(), 1)
})

test('an unreadable default branch fails closed', async t => {
  const f = await fixture(t, 'github', null)
  await assert.rejects(f.call('repos/o/r/contents/a.txt', 'PUT', { message: 'm', branch: 'feature' }), /could not be read/)
  assert.equal(f.approvals(), 0)
  assert.deepEqual(f.writes(), [])
})

test('positive controls: feature-branch contents, PR create, comment and branch read still reach approval and dispatch', async t => {
  const f = await fixture(t)
  await f.call('repos/o/r/contents/a.txt', 'PUT', { message: 'm', content: 'eA==', branch: 'feature/x' })
  await f.call('repos/o/r/contents/a.txt', 'DELETE', { message: 'm', sha: 'abc', branch: 'feature/x' })
  await f.call('repos/o/r/pulls', 'POST', { title: 't', head: 'feature/x', base: 'main' })
  await f.call('repos/o/r/issues/1/comments', 'POST', { body: 'b' })
  await f.call('repos/o/r/branches/main', 'GET')
  assert.equal(f.approvals(), 4)
  assert.deepEqual(f.writes().map(w => `${w.method} ${w.path}`), [
    'PUT /repos/o/r/contents/a.txt', 'DELETE /repos/o/r/contents/a.txt', 'POST /repos/o/r/pulls', 'POST /repos/o/r/issues/1/comments',
  ])
})

test('paths outside the allow-list stay unreachable for writes (merges, git refs, graphql, GitLab protected branches)', async t => {
  const github = await fixture(t)
  for (const path of ['repos/o/r/merges', 'repos/o/r/git/refs/heads/main', 'graphql', 'repos/o/r/actions/secrets/X']) {
    await assert.rejects(github.call(path, 'POST', {}), /Only repository issue, change request, CI and source APIs/, path)
  }
  const gitlab = await fixture(t, 'gitlab')
  await assert.rejects(gitlab.call('projects/g%2Fr/protected_branches/main', 'DELETE'), /Only repository issue, change request, CI and source APIs/)
  assert.equal(github.approvals() + gitlab.approvals(), 0)
})

test('the guard ignores reads and GitLab, and never reads the repository for unrelated writes', async () => {
  let reads = 0
  const read = async () => { reads++; return { default_branch: 'main' } }
  assert.equal(await refuseProtectedWrite({ provider: 'github', pathname: 'repos/o/r/branches/main/protection', method: 'GET', body: undefined, read }), undefined)
  assert.equal(await refuseProtectedWrite({ provider: 'gitlab', pathname: 'projects/p/repository/files/a', method: 'PUT', body: {}, read }), undefined)
  assert.equal(await refuseProtectedWrite({ provider: 'github', pathname: 'repos/o/r/issues', method: 'POST', body: {}, read }), undefined)
  assert.equal(await refuseProtectedWrite({ provider: 'github', pathname: 'repos/o/r/contents/a', method: 'POST', body: {}, read }), undefined)
  assert.equal(reads, 0)
  const thrown = await refuseProtectedWrite({ provider: 'github', pathname: 'repos/o/r/contents/a', method: 'PUT', body: { branch: 'x' }, read: async () => { throw new Error('down') } })
  assert.match(thrown ?? '', /could not be read/)
})
