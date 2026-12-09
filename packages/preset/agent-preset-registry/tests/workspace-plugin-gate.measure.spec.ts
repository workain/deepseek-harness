/**
 * hc#2270 M2 stream C — MEASURE: can one Host process run a plugin ON for one
 * dsh workspace and OFF for another?
 *
 * One Cordis Context (one Host process). Agent `ws-a` stands for a Session in
 * workspace A, `ws-b` for a Session in workspace B (dsh maps a Session to a
 * workspace by its cwd; the mapping itself is a lookup and is not what is
 * measured here). The plugin under test is the fixture `host-board.js`: an
 * agent-facing part (tool + prompt section) and a Host-facing part (a
 * process-wide `agent/created` observer, standing in for RPC routes, client
 * UI modules and background services).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { agentOn, contribution, declare, harness, plugin } from './harness.ts'

/** Filled by the fixture's Host-level observer (see host-board.js). */
const observed = ((globalThis as { __hostBoardObserved?: Map<string, string[]> }).__hostBoardObserved ??= new Map())

const contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })
async function setup() { const ctx = await harness(); contexts.push(ctx); return ctx }

const toolNames = (ctx: Context, agent?: object) => ctx.tools.schemas(agent).map(row => row.name)
async function sectionNames(ctx: Context, agent: Parameters<typeof assembleContextFor>[0]) {
  return (await ctx.systemPrompt.assemble(assembleContextFor(agent))).sections.map(row => row.name)
}

describe('hc#2270 M2 measure: per-workspace plugin enable in one Host process', () => {
  it('M1 — a Host Loader row is process-wide: its on/off switch has no workspace dimension', async () => {
    const ctx = await setup()
    await declare(ctx, contribution('standard'))
    const id = await ctx.loader.create({ name: plugin('host-board'), config: { tool: 'board_m1' } })
    const a = await agentOn(ctx, 'ws-a')
    const b = await agentOn(ctx, 'ws-b')
    expect(toolNames(ctx, a)).toContain('board_m1')
    expect(toolNames(ctx, b)).toContain('board_m1')

    // The only switch a row has is `disabled`; it removes the plugin for every workspace at once.
    await ctx.loader.update(id, { disabled: true })
    expect(toolNames(ctx, a)).not.toContain('board_m1')
    expect(toolNames(ctx, b)).not.toContain('board_m1')

    // A `!!js` disabled condition is evaluated against the Loader's own context, once per
    // reconcile, never per Session: no Agent, Session or workspace is in scope there.
    await ctx.loader.update(id, { disabled: { __jsExpr: 'typeof agent !== "undefined" || typeof session !== "undefined" || typeof workspace !== "undefined"' } as never })
    expect(toolNames(ctx, a)).toContain('board_m1')
    expect(toolNames(ctx, b)).toContain('board_m1')
  })

  it('M2 — per-Agent masking hides a Host row\'s TOOLS from workspace B only; its prompt sections and Host-level effects still reach B', async () => {
    const ctx = await setup()
    await declare(ctx, contribution('standard'))
    await ctx.loader.create({ name: plugin('host-board'), config: { tool: 'board_m2' } })
    const a = await agentOn(ctx, 'ws-a')
    const b = await agentOn(ctx, 'ws-b')
    // Gate for workspace B: mask the plugin's global tools in B's Agent scope.
    b.ctx.tools.restrict({ deny: ['board_m2'] })
    expect(toolNames(ctx, a)).toContain('board_m2')
    expect(toolNames(ctx, b)).not.toContain('board_m2')
    expect(ctx.tools.get('board_m2', b)).toBeUndefined()

    // No equivalent mask exists for prompt sections registered globally.
    expect(await sectionNames(ctx, a)).toContain('host:board_m2')
    expect(await sectionNames(ctx, b)).toContain('host:board_m2')
    // Host-facing parts are not per-Agent at all: the observer saw both workspaces.
    expect(observed.get('board_m2')).toEqual(['ws-a', 'ws-b'])
  })

  it('M3 — a plugin mounted as an agent-preset child is ON for workspace A and absent for workspace B (tools, sections, scoped events), in one process', async () => {
    const ctx = await setup()
    await declare(ctx, contribution('standard'))
    await declare(ctx, {
      id: 'standard+board',
      plugins: [
        { name: plugin('contribute'), config: { tool: 'standard' } },
        { name: plugin('host-board'), config: { tool: 'board_m3' } },
      ],
    })
    const a = await agentOn(ctx, 'ws-a', 'standard+board')
    const b = await agentOn(ctx, 'ws-b', 'standard')
    expect(toolNames(ctx, a).sort()).toEqual(['board_m3', 'standard'])
    expect(toolNames(ctx, b)).toEqual(['standard'])
    expect(await sectionNames(ctx, a)).toContain('host:board_m3')
    expect(await sectionNames(ctx, b)).not.toContain('host:board_m3')
    expect(toolNames(ctx)).toEqual([])
    // Scope-filtered Agent events reach a preset child only for Agents bound to it.
    // (A preset child that publishes a process-global service is reported as a leak:
    // registry.spec.ts 'reports every process-global service published by a preset'.)
    expect(observed.get('board_m3')).toEqual(['ws-a'])
  })
})
