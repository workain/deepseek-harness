/**
 * The dry-run against the real prompt registry and the real instruction-layer plugin. Host services
 * the registry does not own (workspaces, agents, default model, model info, tools, working
 * directory) are stand-ins provided on the same Context, so `hostOf()` is exercised as mounted.
 */

import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as instructions from '@deepseek-ai/dsh-workain-instructions'
import { DryRunError, dryRun, handle, hostOf, parseRequest, type DryRunResult } from '../src/index.ts'

const DEFAULT: ModelSelection = { provider: 'local', model: 'qwen-32k' }

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function writeAtomically(path: string, content: unknown): void {
  writeFileSync(`${path}.tmp`, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

interface Rig {
  readonly ctx: Context
  readonly dir: string
  readonly layers: string
  /** Workspace `w1` at `<dir>/org/proj`, holding sessions `s-live` and `s-asleep`. */
  readonly project: string
  readonly agent: Agent
  readonly toolSets: { disposed: number; resolved: { agent: Agent; modelSelection: ModelSelection }[] }
  readonly host: ReturnType<typeof hostOf>
}

async function rig(): Promise<Rig> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'workain-dryrun-')))
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
  const project = join(dir, 'org', 'proj')
  mkdirSync(join(project, 'sub'), { recursive: true })
  // The project root marker dsh-agent-instructions climbs to.
  mkdirSync(join(project, '.git'))
  mkdirSync(join(dir, 'outside'), { recursive: true })
  writeFileSync(join(project, 'AGENTS.md'), 'Run the tests before committing.\n')
  writeFileSync(join(dir, 'outside', 'AGENTS.md'), 'Outside instructions.\n')
  const layers = join(dir, 'instructions.json')

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  const workspaces = [{ id: 'w1', path: project, sessionIds: ['s-live', 's-asleep'] }]
  ctx.provide('workspaceRegistry', { list: () => workspaces } as never)
  const agent = { id: 's-live', model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }, session: { header: { cwd: project } } } as unknown as Agent
  ctx.provide('agents', { get: (id: string) => (id === 's-live' ? agent : undefined) } as never)
  ctx.provide('agentDefaultModel', { currentSelection: () => DEFAULT } as never)
  ctx.provide('llm', {
    resolveModelInfo: (provider: string, model: string) => Promise.resolve(
      provider === 'local' ? { provider, model, context: { contextWindow: 32_768 } }
        : provider === 'deepseek' ? { provider, model, context: { contextWindow: 131_072 } }
          : { provider, model },
    ),
  } as never)
  const toolSets = { disposed: 0, resolved: [] as { agent: Agent; modelSelection: ModelSelection }[] }
  ctx.provide('tools', {
    resolve: (request: { agent: Agent; modelSelection: ModelSelection }) => {
      toolSets.resolved.push(request)
      return Promise.resolve({ step: true, dispose: () => { toolSets.disposed += 1 } })
    },
  } as never)
  ctx.provide('workingDirectory', { get: () => join(project, 'sub') } as never)
  await ctx.plugin(instructions, { file: layers })
  // A tool provider that, like ToolRuntime, shows the step's tools only for a resolved step tool set.
  ctx.systemPrompt.tools(({ toolSet }) => ({
    schemas: toolSet === undefined
      ? [{ name: 'read', description: 'Read a file.', parameters: { type: 'object' } }]
      : [{ name: 'bash', description: 'Run a command.', parameters: { type: 'object' } }, { name: 'read', description: 'Read a file.', parameters: { type: 'object' } }],
  }))
  // A first-party section and a runtime context that depend on the agent, like working-directory does.
  ctx.systemPrompt.section({ name: 'tool:bash', order: 1000, text: 'Prefer bash for {{model}}.' })
  ctx.systemPrompt.variable('model', context => context.modelSelection?.model)
  ctx.systemPrompt.context({ name: 'working-directory:current', order: 100, required: true, text: context => (context.agent === undefined ? '' : `cwd of ${String(context.agent.id)}`) })
  return { ctx, dir, layers, project, agent, toolSets, host: hostOf(ctx, { agentInstructionsMaxBytes: 65_536 }) }
}

const signal = new AbortController().signal

function byName(result: DryRunResult): Record<string, DryRunResult['sections'][number]> {
  return Object.fromEntries(result.sections.map(entry => [entry.name, entry]))
}

describe('parseRequest', () => {
  it('accepts the two request shapes', () => {
    expect(parseRequest({ sessionId: 's1' })).toEqual({ kind: 'session', sessionId: 's1' })
    expect(parseRequest({})).toEqual({ kind: 'preview', workspaceId: null, cwd: null, model: null })
    expect(parseRequest({ workspaceId: 'w', cwd: '/a', model: 'openrouter/qwen/qwen3' })).toEqual({ kind: 'preview', workspaceId: 'w', cwd: '/a', model: 'openrouter/qwen/qwen3' })
  })

  it.each([
    [null], [[]], ['x'], [{ sessionId: 's', model: null }], [{ sessionId: '' }], [{ sessionId: 3 }],
    [{ workspace: 'w' }], [{ workspaceId: '' }], [{ workspaceId: 5 }], [{ cwd: '/a' }], [{ workspaceId: 'w', cwd: 'rel' }],
    [{ model: 'nomodel' }], [{ model: '/m' }], [{ model: 'p/' }],
  ])('refuses %j with 400 request/invalid', (body) => {
    expect(() => parseRequest(body)).toThrowError(expect.objectContaining({ status: 400, code: 'request/invalid' }) as Error)
  })
})

describe('organization-level preview', () => {
  it('lists the assembly with owners, the default model and its window, and no workspace or folder', async () => {
    const { host, layers } = await rig()
    writeAtomically(layers, { version: 1, instance: 'Be careful.', organization: 'We are a clinic.', workspaces: { w1: 'Project rules.' } })
    const result = await dryRun(host, parseRequest({ workspaceId: null, cwd: null, model: null }), signal)
    expect(result).toMatchObject({ version: 1, source: 'preview', model: { id: 'local/qwen-32k', window: 32_768 }, tokenizer: 'estimate:chars/4' })
    expect(result.request).toMatchObject({ resolvedWorkspaceId: null, resolvedCwd: null })
    expect(result.sections.map(entry => [entry.name, entry.kind, entry.owner, entry.excluded])).toEqual([
      ['harness:identity', 'section', '@deepseek-ai/dsh-system-prompt', null],
      ['workain:instance', 'section', '@deepseek-ai/dsh-workain-instructions', null],
      ['workain:organization', 'section', '@deepseek-ai/dsh-workain-instructions', null],
      ['workain:workspace', 'section', '@deepseek-ai/dsh-workain-instructions', 'no workspace in this preview'],
      ['tool:bash', 'section', '@deepseek-ai/dsh-tool-bash', null],
      ['tools', 'tools', '@deepseek-ai/dsh-tools', null],
    ])
    const entries = byName(result)
    expect(entries['workain:organization']).toMatchObject({ text: 'We are a clinic.', tokens: 4 })
    // Variables are interpolated as the model sees them.
    expect(entries['tool:bash']!.text).toBe('Prefer bash for qwen-32k.')
    expect(JSON.parse(entries.tools!.text)).toEqual([{ name: 'read', description: 'Read a file.', parameters: { type: 'object' } }])
    expect(result.sections.map(entry => entry.order)).toEqual([0, 1, 2, 3, 4, 5])
    expect(result.total).toBe(result.sections.reduce((sum, entry) => sum + entry.tokens, 0))
    expect(result.total).toBeGreaterThan(0)
  })

  it('previews a chosen model, with a null window when the provider does not say', async () => {
    const { host } = await rig()
    const result = await dryRun(host, parseRequest({ model: 'other/big' }), signal)
    expect(result.model).toEqual({ id: 'other/big', window: null })
    expect(byName(result)['tool:bash']!.text).toBe('Prefer bash for big.')
  })
})

describe('workspace and folder preview', () => {
  it('adds the workspace layer and the folder instruction chain of the workspace root', async () => {
    const { host, layers, project } = await rig()
    writeAtomically(layers, { version: 1, workspaces: { w1: 'Project rules.' } })
    const result = await dryRun(host, parseRequest({ workspaceId: 'w1' }), signal)
    const entries = byName(result)
    expect(result.request).toMatchObject({ resolvedWorkspaceId: 'w1', resolvedCwd: project })
    expect(entries['workain:workspace']).toMatchObject({ text: 'Project rules.', excluded: null })
    expect(entries['workain:instance']).toMatchObject({ text: '', tokens: 0, excluded: 'not set' })
    expect(entries['agent-instructions:baseline']).toMatchObject({ kind: 'context', owner: '@deepseek-ai/dsh-agent-instructions', excluded: null })
    expect(entries['agent-instructions:baseline']!.text).toContain('Run the tests before committing.')
    // R8.2 order: sections, then the folder chain, then the tool schemas.
    expect(result.sections.map(entry => entry.name).slice(-2)).toEqual(['agent-instructions:baseline', 'tools'])
  })

  it('reads a subfolder inside the workspace', async () => {
    const { host, project } = await rig()
    const result = await dryRun(host, parseRequest({ workspaceId: 'w1', cwd: join(project, 'sub') }), signal)
    expect(result.request.resolvedCwd).toBe(join(project, 'sub'))
    expect(byName(result)['agent-instructions:baseline']!.text).toContain('Run the tests before committing.')
    writeFileSync(join(project, 'sub', 'AGENTS.md'), 'Sub rules.\n')
    const nested = byName(await dryRun(host, parseRequest({ workspaceId: 'w1', cwd: join(project, 'sub') }), signal))['agent-instructions:baseline']!.text
    expect(nested.indexOf('Run the tests')).toBeLessThan(nested.indexOf('Sub rules.'))
  })

  it('refuses a folder outside the workspace, including through a symlink, and never reads it', async () => {
    const { host, dir, project } = await rig()
    symlinkSync(join(dir, 'outside'), join(project, 'escape'))
    for (const cwd of [join(dir, 'outside'), join(project, 'escape'), join(project, '..', 'proj-sibling'), '/']) {
      const failure = await dryRun(host, parseRequest({ workspaceId: 'w1', cwd }), signal).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(DryRunError)
      expect((failure as DryRunError).status).toBe(400)
      expect(['request/cwd-outside-workspace', 'request/cwd-not-found']).toContain((failure as DryRunError).code)
    }
    await expect(dryRun(host, parseRequest({ workspaceId: 'w1', cwd: join(project, 'missing') }), signal))
      .rejects.toMatchObject({ status: 400, code: 'request/cwd-not-found' })
  })

  it('answers 404 workspace/not-found for an unknown workspace', async () => {
    const { host } = await rig()
    await expect(dryRun(host, parseRequest({ workspaceId: 'nope' }), signal)).rejects.toMatchObject({ status: 404, code: 'workspace/not-found' })
  })
})

describe('live session', () => {
  it('assembles exactly as the agent loop does: the agent, its model and its step tool set', async () => {
    const { host, layers, agent, toolSets, project } = await rig()
    writeAtomically(layers, { version: 1, workspaces: { w1: 'Project rules.' } })
    const result = await dryRun(host, parseRequest({ sessionId: 's-live' }), signal)
    expect(result.source).toBe('live')
    expect(result.request.resolvedWorkspaceId).toBe('w1')
    expect(result.model).toEqual({ id: 'deepseek/deepseek-chat', window: 131_072 })
    expect(toolSets.resolved).toHaveLength(1)
    expect(toolSets.resolved[0]).toMatchObject({ agent, modelSelection: { provider: 'deepseek', model: 'deepseek-chat' } })
    expect(toolSets.disposed).toBe(1)
    const entries = byName(result)
    expect(entries['workain:workspace']!.text).toBe('Project rules.')
    expect(entries['working-directory:current']).toMatchObject({ kind: 'context', text: 'cwd of s-live', owner: '@deepseek-ai/dsh-working-directory' })
    expect(JSON.parse(entries.tools!.text).map((tool: { name: string }) => tool.name)).toEqual(['bash', 'read'])
    // The folder chain comes from the session's current directory (working-directory service).
    expect(result.request.resolvedCwd).toBe(join(project, 'sub'))
    expect(result.sections.map(entry => entry.kind)).toEqual([...result.sections.map(entry => entry.kind)].sort((a, b) => ['section', 'context', 'tools'].indexOf(a) - ['section', 'context', 'tools'].indexOf(b)))
  })

  it("resolves the session's workspace, so an unset workspace layer reads 'not set'", async () => {
    const { host, layers } = await rig()
    writeAtomically(layers, { version: 1, instance: 'Host rules.', workspaces: { other: 'Elsewhere.' } })
    const result = await dryRun(host, parseRequest({ sessionId: 's-live' }), signal)
    expect(result.request.resolvedWorkspaceId).toBe('w1')
    expect(byName(result)['workain:workspace']).toMatchObject({ text: '', excluded: 'not set' })
    expect(byName(result)['workain:instance']).toMatchObject({ text: 'Host rules.', excluded: null })
  })

  it('disposes the step tool set when assembly fails', async () => {
    const { host, ctx, toolSets } = await rig()
    ctx.systemPrompt.section({ name: 'broken', order: 5, text: context => (context.agent === undefined ? '' : 'Hello {{nobody}}') })
    await expect(dryRun(host, parseRequest({ sessionId: 's-live' }), signal)).rejects.toMatchObject({ status: 500, code: 'assembly/failed' })
    expect(toolSets.disposed).toBe(1)
  })

  it('previews a session that is not loaded in its workspace, without waking it', async () => {
    const { host, project } = await rig()
    const result = await dryRun(host, parseRequest({ sessionId: 's-asleep' }), signal)
    expect(result).toMatchObject({ source: 'preview', model: { id: 'local/qwen-32k' }, request: { resolvedWorkspaceId: 'w1', resolvedCwd: project } })
  })

  it('answers 404 session/not-found for a session this Host does not hold', async () => {
    const { host } = await rig()
    await expect(dryRun(host, parseRequest({ sessionId: 'other' }), signal)).rejects.toMatchObject({ status: 404, code: 'session/not-found' })
  })
})

describe('excluded layers', () => {
  it('names an unusable instructions file as the reason, without quoting it', async () => {
    const { host, layers } = await rig()
    writeAtomically(layers, '{"version":1,"organization":"SECRET')
    const result = await dryRun(host, parseRequest({ workspaceId: 'w1' }), signal)
    for (const name of ['workain:instance', 'workain:organization', 'workain:workspace']) {
      expect(byName(result)[name]).toMatchObject({ excluded: 'instructions file unusable: not valid JSON', tokens: 0 })
    }
    expect(JSON.stringify(result)).not.toContain('SECRET')
  })

  it('lists layers a complete prompt replaced with their tokens, outside the total', async () => {
    const { host, ctx, layers } = await rig()
    writeAtomically(layers, { version: 1, organization: 'Twelve chars' })
    ctx.systemPrompt.section({ name: 'acme:complete', order: 1, text: 'Only this.', complete: true })
    const result = await dryRun(host, parseRequest({}), signal)
    const entries = byName(result)
    expect(entries['acme:complete']).toMatchObject({ owner: 'unknown', text: 'Only this.', excluded: null })
    expect(entries['workain:organization']).toMatchObject({ text: 'Twelve chars', tokens: 3 })
    expect(entries['workain:organization']!.excluded).toMatch(/^not in this assembly/)
    expect(entries['harness:identity']).toBeUndefined()
    expect(result.total).toBe(result.sections.filter(entry => entry.excluded === null).reduce((sum, entry) => sum + entry.tokens, 0))
    expect(result.total).toBeLessThan(result.sections.reduce((sum, entry) => sum + entry.tokens, 0))
  })
})

describe('HTTP handler', () => {
  async function call(host: ReturnType<typeof hostOf>, body: string, method = 'POST') {
    const response = await handle(host, new Request('http://host/api/workain/system-prompt/dry-run', method === 'GET' ? { method } : { method, body }))
    return { status: response.status, type: response.headers.get('content-type'), body: await response.json() as Record<string, unknown> }
  }

  it('answers 200 with the result and JSON errors with a code', async () => {
    const { host } = await rig()
    const ok = await call(host, '{"workspaceId":"w1"}')
    expect(ok).toMatchObject({ status: 200, type: 'application/json; charset=utf-8', body: { version: 1, source: 'preview' } })
    expect(await call(host, '{"sessionId":"other"}')).toMatchObject({ status: 404, body: { code: 'session/not-found' } })
    expect(await call(host, '{"workspaceId":"nope"}')).toMatchObject({ status: 404, body: { code: 'workspace/not-found' } })
    expect(await call(host, '{"sessionId":"s","workspaceId":"w"}')).toMatchObject({ status: 400, body: { code: 'request/invalid' } })
    expect(await call(host, 'not json')).toMatchObject({ status: 400, body: { code: 'request/invalid' } })
    expect(await call(host, JSON.stringify({ workspaceId: 'x'.repeat(20_000) }))).toMatchObject({ status: 400, body: { code: 'request/invalid' } })
    expect(await call(host, '', 'GET')).toMatchObject({ status: 405 })
  })

  it('answers 500 assembly/failed with dsh\'s reason and logs it', async () => {
    const { host, ctx } = await rig()
    ctx.systemPrompt.section({ name: 'broken', order: 5, text: 'Hello {{nobody}}' })
    const log = vi.fn()
    const response = await handle(host, new Request('http://host/x', { method: 'POST', body: '{}' }), log)
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ code: 'assembly/failed', message: expect.stringContaining('unknown prompt variable "{{nobody}}"') as string })
    expect(log).toHaveBeenCalledOnce()
  })
})

describe('plugin', () => {
  it('registers the route on the connection and withdraws it when unloaded', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    const routes = new Map<string, { methods: readonly string[]; fetch: (request: Request) => Promise<Response> }>()
    ctx.provide('connection', {
      fetch: {
        register: (route: { path: string; methods: readonly string[]; fetch: (request: Request) => Promise<Response> }) => {
          routes.set(route.path, route)
          return () => { routes.delete(route.path) }
        },
      },
    } as never)
    const plugin = await import('../src/index.ts')
    const fiber = await ctx.plugin(plugin, {})
    const route = routes.get('/api/workain/system-prompt/dry-run')
    expect(route?.methods).toEqual(['POST'])
    const response = await route!.fetch(new Request('http://host/api/workain/system-prompt/dry-run', { method: 'POST', body: '{}' }))
    expect(response.status).toBe(200)
    // Without the instructions plugin, no layer entries are invented.
    expect(((await response.json()) as DryRunResult).sections.map(entry => entry.name)).toEqual(['harness:identity'])
    await fiber.dispose()
    expect(routes.size).toBe(0)
  })
})
