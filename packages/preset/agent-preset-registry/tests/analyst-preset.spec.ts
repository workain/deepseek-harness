/**
 * harness-control#2270 M7: the «AI-аналитик» preset must compose a session with NO tools, even on a
 * Host whose MCP fleet has a server connected and whose plugins register tools globally.
 *
 * Since harness-control#2443 S6 the preset ships as the plugin release `@workain/dsh-ai-analyst-preset`
 * (workain/dsh-workain-plugins), not in `roles.patch.yml`. Its behaviour rests on this tree's core
 * (`excludeGlobalTools`, the complete persona), so this spec stays here and reads the byte-identical copy of
 * the release's bundle patch in `workain/host-package/fixtures/` (see the README there), mounted through the real
 * registry, persona row, tools runtime and MCP manager; the MCP server is a real stdio process
 * (the mcp-client fixture server). "Tool list" is what the model is offered: the assembled prompt's
 * `tools`, i.e. the executor's description of the visible definitions (a PTC executor adds `run_code`
 * there with no definitions at all). Every case has a control on the same Host that DOES see what the
 * analyst must not, so an empty result cannot pass by accident.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { load } from 'js-yaml'
import type { Context } from '@deepseek-ai/cordis'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import McpServerManager from '@deepseek-ai/dsh-mcp-manager'
import * as Persona from '@deepseek-ai/dsh-persona'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as PtcToolExecutor from '@deepseek-ai/dsh-tool-executor-ptc'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { PresetDefinition } from '../src/index.ts'
import { agentOn, declare, harness } from './harness.ts'

const PRESET_PATCH = new URL('../../../../workain/host-package/fixtures/ai-analyst-preset.cordis.patch.yml', import.meta.url)
const FIXTURE_SERVER = fileURLToPath(new URL('../../../mcp/mcp-client/tests/fixture-server.ts', import.meta.url))
const PERSONA = 'Ты — AI-аналитик инстанса Workain. Ты получаешь только агрегированные метрики использования '
  + '(токены, стоимость-оценка, скорость, доля решённых задач, ошибки) по организациям, воркспейсам, папкам, '
  + 'пользователям и моделям. Содержимого сессий у тебя нет и не будет — не проси его и не додумывай. '
  + 'Не выдумывай чисел: каждая рекомендация опирается на значения из данных, ссылайся на них в evidence. '
  + 'Если данных мало — так и скажи и рекомендаций не давай. Когда задача — выдать рекомендации, отвечай '
  + 'ТОЛЬКО JSON-объектом формата, который указан в задаче, без текста вокруг. Когда задают вопрос — отвечай '
  + 'коротко по-русски, с цифрами из данных.'

interface Row { readonly id: string; readonly name: string; readonly config: PresetDefinition }

/** The analyst row exactly as the released preset's bundle patch declares it. */
async function shippedRow(): Promise<Row> {
  const patch = load(await readFile(PRESET_PATCH, 'utf8'), { schema: entryListSchema }) as { insert?: Row[] }[]
  const rows = patch.flatMap(layer => layer.insert ?? [])
  const row = rows.find(entry => entry.config?.id === 'workain-ai-analyst')
  if (row === undefined) throw new Error('the preset fixture declares no workain-ai-analyst preset')
  return row
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** A PTC program backend that is never asked to run anything here. */
class IdleProgramRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fixture'
  resolve(request: PtcRunRequest) { return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 1_000 } }
  run(_request: PtcRunRequest): Promise<PtcRunResult> { return Promise.reject(new Error('no program runs in this test')) }
}

/** The Host root executor an admin can switch to: PTC, with a program runtime available. */
async function ptcRoot(ctx: Context): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-analyst-ptc-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  await ctx.plugin(FsLocal)
  await ctx.plugin(WorkingDirectory, { defaultDirectory: root })
  await ctx.plugin(IdleProgramRuntime)
  await ctx.plugin(PtcToolExecutor, {})
}

const INSTRUCTIONS = { instance: 'INSTANCE-LAYER', organization: 'ORG-LAYER', workspace: 'WORKSPACE-LAYER' }

/**
 * The workain instruction layers (hc#2270 M4) with all three filled. `@deepseek-ai/dsh-workain-instructions` left
 * this tree in harness-control#2443 S6 (it is released from workain/dsh-workain-plugins), so this stands in for it:
 * the same three sections, names and orders as that plugin registers, with literal text.
 */
async function instructionLayers(ctx: Context): Promise<void> {
  const layers = [
    { name: 'workain:instance', order: 100, text: INSTRUCTIONS.instance },
    { name: 'workain:organization', order: 110, text: INSTRUCTIONS.organization },
    { name: 'workain:workspace', order: 120, text: INSTRUCTIONS.workspace },
  ]
  await ctx.plugin({
    name: 'workain-instructions-stand-in',
    inject: ['systemPrompt'],
    apply(child: Context) {
      for (const layer of layers) child.systemPrompt.section({ name: layer.name, order: layer.order, interpolate: false, text: () => layer.text })
    },
  })
}

/**
 * A Host with a global tool, a connected MCP server, the plain `standard` preset (no rows) and the
 * given analyst definition; optionally a different root executor and the workain instruction layers.
 */
async function host(definition: PresetDefinition, options: {
  rootExecutor?: (ctx: Context) => Promise<unknown>
  instructions?: boolean
} = {}): Promise<Context> {
  const ctx = await harness(options.rootExecutor === undefined ? {} : { rootExecutor: options.rootExecutor })
  cleanups.push(() => ctx.fiber.dispose())
  Object.assign(ctx.loader.builtins, {
    '@deepseek-ai/dsh-persona': Persona,
    '@deepseek-ai/dsh-tool-executor-native': NativeToolExecutor,
  })
  if (options.instructions === true) await instructionLayers(ctx)
  // A Host plugin registering a tool on the unscoped context (forge, schedules, ...).
  ctx.tools.register(globalTool('host_global_tool'))
  // The Host's MCP fleet, as `mcp-manager` mounts it in the web profile, with one real server.
  await ctx.plugin(McpServerManager, {
    servers: { fixture: { transport: 'stdio', command: process.execPath, args: [FIXTURE_SERVER], startupTimeoutMs: 30_000 } },
  })
  await vi.waitFor(() => {
    expect(ctx.mcpManager.list().find(entry => entry.name === 'fixture')?.status.state).toBe('connected')
  }, { timeout: 30_000 })
  await declare(ctx, { id: 'standard', plugins: [] })
  // Resolve the shipped package names to the workspace sources (the Loader's `cordis:` builtins);
  // a Host resolves the same names from its profile's node_modules.
  await declare(ctx, { ...definition, plugins: definition.plugins.map(row => ({ ...row, name: `cordis:${row.name}` })) })
  return ctx
}

function globalTool(name: string) {
  return {
    name,
    description: `a tool some Host plugin registers globally (${name})`,
    parameters: { type: 'object' as const, properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' as const }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }] },
    execute: () => Promise.resolve(name),
  }
}

type AgentArg = Parameters<typeof assembleContextFor>[0]

/** What the model is offered and told for one session. */
async function modelInput(ctx: Context, agent: AgentArg): Promise<{ tools: string[]; prompt: string }> {
  const assembly = await ctx.systemPrompt.assemble(assembleContextFor(agent))
  return { tools: assembly.tools.map(tool => tool.name), prompt: renderPrompt(assembly) }
}

const definitionNames = (ctx: Context, agent?: object): string[] => ctx.tools.schemas(agent).map(row => row.name)
const shippedDefinition = async (): Promise<PresetDefinition> => (await shippedRow()).config

describe('hc#2270 M7 workain-ai-analyst preset', () => {
  it('is shipped with the spec identity, the persona and a pinned native executor, and no tool rows', async () => {
    const row = await shippedRow()
    expect(row.name).toBe('@deepseek-ai/dsh-agent-preset')
    expect(row.config.name).toBe('AI-аналитик')
    expect(row.config.description).toBe('Аналитик использования инстанса: только агрегаты, без содержимого сессий')
    expect(row.config.excludeGlobalTools).toBe(true)
    expect(row.config.plugins).toEqual([
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: PERSONA, complete: true, includeRuntimeContext: false } },
      { id: 'tool-executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    ])
  })

  it('offers no tools and only the persona on a Host with MCP and global tools', { timeout: 60_000 }, async () => {
    const ctx = await host(await shippedDefinition())
    const control = await agentOn(ctx, 'control-session', 'standard')
    const analyst = await agentOn(ctx, 'analyst-session', 'workain-ai-analyst')

    // Control: the same Host hands both kinds of global tool to an ordinary preset.
    const offered = (await modelInput(ctx, control)).tools
    expect(offered).toContain('host_global_tool')
    expect(offered.some(name => name.startsWith('mcp__fixture__'))).toBe(true)

    expect(await modelInput(ctx, analyst)).toEqual({ tools: [], prompt: PERSONA })
    expect(definitionNames(ctx, analyst)).toEqual([])
    const step = await ctx.tools.resolve({ agent: analyst, signal: new AbortController().signal } as never)
    expect([...step.view(analyst).keys()]).toEqual([])
    step.dispose()

    // A global tool that appears after the session started does not reach it either.
    ctx.tools.register(globalTool('late_global_tool'))
    expect((await modelInput(ctx, control)).tools).toContain('late_global_tool')
    expect((await modelInput(ctx, analyst)).tools).toEqual([])
  })

  it('leaks the Host tools without the switch, which is why the row sets it', { timeout: 60_000 }, async () => {
    const { excludeGlobalTools: _, ...withoutSwitch } = await shippedDefinition()
    const ctx = await host(withoutSwitch)
    const analyst = await agentOn(ctx, 'analyst-session', 'workain-ai-analyst')
    const leaked = (await modelInput(ctx, analyst)).tools
    expect(leaked).toContain('host_global_tool')
    expect(leaked.some(name => name.startsWith('mcp__fixture__'))).toBe(true)
  })

  it('is not offered run_code when the Host root executor is PTC', { timeout: 60_000 }, async () => {
    const ctx = await host(await shippedDefinition(), { rootExecutor: ptcRoot })
    const control = await agentOn(ctx, 'control-session', 'standard')
    const analyst = await agentOn(ctx, 'analyst-session', 'workain-ai-analyst')
    // Control: a preset without its own executor runs under the root PTC executor.
    expect((await modelInput(ctx, control)).tools).toEqual(['run_code'])
    expect(await modelInput(ctx, analyst)).toEqual({ tools: [], prompt: PERSONA })
  })

  it('is offered run_code under a PTC root without its executor row, which is why the row pins native', { timeout: 60_000 }, async () => {
    const shipped = await shippedDefinition()
    const ctx = await host({ ...shipped, plugins: shipped.plugins.filter(row => row.id !== 'tool-executor') }, { rootExecutor: ptcRoot })
    const analyst = await agentOn(ctx, 'analyst-session', 'workain-ai-analyst')
    expect((await modelInput(ctx, analyst)).tools).toEqual(['run_code'])
  })

  it('keeps the workain instruction layers out of its prompt', { timeout: 60_000 }, async () => {
    const ctx = await host(await shippedDefinition(), { instructions: true })
    const control = await agentOn(ctx, 'control-session', 'standard')
    const analyst = await agentOn(ctx, 'analyst-session', 'workain-ai-analyst')
    // Control: an ordinary session in the same workspace gets all three layers.
    const controlPrompt = (await modelInput(ctx, control)).prompt
    for (const layer of Object.values(INSTRUCTIONS)) expect(controlPrompt).toContain(layer)
    expect((await modelInput(ctx, analyst)).prompt).toBe(PERSONA)
  })

  it('carries the layers without the complete persona, which is what keeps them out', { timeout: 60_000 }, async () => {
    const shipped = await shippedDefinition()
    const plugins = shipped.plugins.map(row => row.id === 'persona'
      ? { ...row, config: { ...(row.config as object), complete: false } }
      : row)
    const ctx = await host({ ...shipped, plugins }, { instructions: true })
    const analyst = await agentOn(ctx, 'analyst-session', 'workain-ai-analyst')
    const prompt = (await modelInput(ctx, analyst)).prompt
    for (const layer of Object.values(INSTRUCTIONS)) expect(prompt).toContain(layer)
  })
})
