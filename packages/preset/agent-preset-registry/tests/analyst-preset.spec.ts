/**
 * harness-control#2270 M7: the «AI-аналитик» preset that `workain/host-package/roles.patch.yml`
 * ships must compose a session with NO tools, even on a Host whose MCP fleet has a server
 * connected and whose plugins register tools globally.
 *
 * The preset row is read from the shipped overlay itself (not a copy), mounted through the real
 * registry, persona row, tools runtime and MCP manager; the MCP server is a real stdio process
 * (the mcp-client fixture server). Every case has a control on the same Host that DOES see the
 * global tools, so an empty list cannot pass by accident.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { load } from 'js-yaml'
import type { Context } from '@deepseek-ai/cordis'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import McpServerManager from '@deepseek-ai/dsh-mcp-manager'
import * as Persona from '@deepseek-ai/dsh-persona'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { PresetDefinition } from '../src/index.ts'
import { agentOn, declare, harness } from './harness.ts'

const ROLES_PATCH = new URL('../../../../workain/host-package/roles.patch.yml', import.meta.url)
const FIXTURE_SERVER = fileURLToPath(new URL('../../../mcp/mcp-client/tests/fixture-server.ts', import.meta.url))
const PERSONA = 'Ты — AI-аналитик инстанса Workain. Ты получаешь только агрегированные метрики использования '
  + '(токены, стоимость-оценка, скорость, доля решённых задач, ошибки) по организациям, воркспейсам, папкам, '
  + 'пользователям и моделям. Содержимого сессий у тебя нет и не будет — не проси его и не додумывай. '
  + 'Не выдумывай чисел: каждая рекомендация опирается на значения из данных, ссылайся на них в evidence. '
  + 'Если данных мало — так и скажи и рекомендаций не давай. Когда задача — выдать рекомендации, отвечай '
  + 'ТОЛЬКО JSON-объектом формата, который указан в задаче, без текста вокруг. Когда задают вопрос — отвечай '
  + 'коротко по-русски, с цифрами из данных.'

interface Row { readonly id: string; readonly name: string; readonly config: PresetDefinition }

/** The analyst row exactly as the overlay declares it. */
async function shippedRow(): Promise<Row> {
  const patch = load(await readFile(ROLES_PATCH, 'utf8'), { schema: entryListSchema }) as { insert?: Row[] }[]
  const rows = patch.flatMap(layer => layer.insert ?? [])
  const row = rows.find(entry => entry.config?.id === 'workain-ai-analyst')
  if (row === undefined) throw new Error('roles.patch.yml declares no workain-ai-analyst preset')
  return row
}

const contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })

/** A Host with a global tool, a connected MCP server, the plain `standard` preset and the shipped analyst row. */
async function host(definition: PresetDefinition): Promise<Context> {
  const ctx = await harness()
  contexts.push(ctx)
  ctx.loader.builtins['@deepseek-ai/dsh-persona'] = Persona
  // A Host plugin registering a tool on the unscoped context (forge, schedules, ...).
  ctx.tools.register({
    name: 'host_global_tool',
    description: 'a tool some Host plugin registers globally',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: () => Promise.resolve('global'),
  })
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

const toolNames = (ctx: Context, agent?: object): string[] => ctx.tools.schemas(agent).map(row => row.name)

describe('hc#2270 M7 workain-ai-analyst preset', () => {
  it('is shipped with the spec identity and a persona-only composition', async () => {
    const row = await shippedRow()
    expect(row.name).toBe('@deepseek-ai/dsh-agent-preset')
    expect(row.config.name).toBe('AI-аналитик')
    expect(row.config.description).toBe('Аналитик использования инстанса: только агрегаты, без содержимого сессий')
    expect(row.config.excludeGlobalTools).toBe(true)
    expect(row.config.plugins).toEqual([{
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: { prefix: PERSONA, complete: true, includeRuntimeContext: false },
    }])
  })

  it('reports an empty tool list and only the persona as prompt on a Host with MCP and global tools', { timeout: 60_000 }, async () => {
    const ctx = await host((await shippedRow()).config)
    const control = await agentOn(ctx, 'control-session', 'standard')
    const analyst = await agentOn(ctx, 'analyst-session', 'workain-ai-analyst')

    // Control: the same Host hands both kinds of global tool to an ordinary preset.
    const global = toolNames(ctx, control)
    expect(global).toContain('host_global_tool')
    expect(global.some(name => name.startsWith('mcp__fixture__'))).toBe(true)

    expect(toolNames(ctx, analyst)).toEqual([])
    const step = await ctx.tools.resolve({ agent: analyst, signal: new AbortController().signal } as never)
    expect([...step.view(analyst).keys()]).toEqual([])
    step.dispose()
    expect(renderPrompt(await ctx.systemPrompt.assemble(assembleContextFor(analyst)))).toBe(PERSONA)

    // A global tool that appears after the session started does not reach it either.
    ctx.tools.register({
      name: 'late_global_tool',
      description: 'registered after the analyst session exists',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      execute: () => Promise.resolve('late'),
    })
    expect(toolNames(ctx, control)).toContain('late_global_tool')
    expect(toolNames(ctx, analyst)).toEqual([])
  })

  it('leaks the Host tools without the switch, which is why the row sets it', { timeout: 60_000 }, async () => {
    const { excludeGlobalTools: _, ...withoutSwitch } = (await shippedRow()).config
    const ctx = await host(withoutSwitch)
    const analyst = await agentOn(ctx, 'analyst-session', 'workain-ai-analyst')
    const leaked = toolNames(ctx, analyst)
    expect(leaked).toContain('host_global_tool')
    expect(leaked.some(name => name.startsWith('mcp__fixture__'))).toBe(true)
  })
})
