/**
 * The mounted plugin against the real prompt registry: the three layers land as named sections in
 * the R8.2 position, the workspace layer follows the session's workspace, edits apply on the next
 * assembly, and an unusable file contributes nothing.
 */

import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as instructions from '../src/index.ts'
import { layerText, workspaceOfSession } from '../src/index.ts'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function writeAtomically(path: string, content: unknown): void {
  writeFileSync(`${path}.tmp`, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

interface StubWorkspace { readonly id: string; readonly path: string; readonly sessionIds: readonly string[] }

async function mount(workspaces: StubWorkspace[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'workain-instructions-plugin-'))
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
  const file = join(dir, 'instructions.json')
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt, { personaPrefix: 'Persona.' })
  ctx.provide('workspaceRegistry', { list: () => workspaces } as never)
  const warn = vi.fn()
  ctx.logger.warn = warn as never
  await ctx.plugin(instructions, { file })
  // A first-party plugin section at its allocated position (plan-mode, order 500).
  ctx.systemPrompt.section({ name: 'plan:policy', order: ctx.systemPrompt.getSectionOrder('PLAN_POLICY'), text: 'Plan policy.' })
  return { ctx, file, warn }
}

/** A stand-in for the agent fields the plugin reads. */
function agent(id: string, cwd?: string): Agent {
  return { id, session: { header: cwd === undefined ? {} : { cwd } } } as unknown as Agent
}

describe('workain-instructions', () => {
  it('places the layers after the identity and persona and before plugin sections', async () => {
    const { ctx, file } = await mount([{ id: 'w1', path: '/srv/org/proj', sessionIds: ['s1'] }])
    writeAtomically(file, { version: 1, instance: 'Instance rules.', organization: 'Org rules.', workspaces: { w1: 'Project rules.' } })
    const assembly = await ctx.systemPrompt.assemble({ workainWorkspaceId: 'w1' })
    expect(assembly.sections.map(section => section.name)).toEqual([
      'harness:identity', 'deployment:persona-prefix',
      'workain:instance', 'workain:organization', 'workain:workspace',
      'plan:policy', 'deployment:persona-suffix',
    ])
    expect(renderPrompt(assembly)).toBe([
      'You are an AI agent powered by DeepSeek Harness.', 'Persona.',
      'Instance rules.', 'Org rules.', 'Project rules.', 'Plan policy.',
    ].join('\n\n'))
  })

  it('gives each session the layer of its own workspace', async () => {
    const { ctx, file } = await mount([
      { id: 'w1', path: '/srv/org/a', sessionIds: ['s1'] },
      { id: 'w2', path: '/srv/org/b', sessionIds: ['s2'] },
    ])
    writeAtomically(file, { version: 1, workspaces: { w1: 'A rules.', w2: 'B rules.' } })
    const text = async (a: Agent) => renderPrompt(await ctx.systemPrompt.assemble({ agent: a, scope: a }))
    expect(await text(agent('s1'))).toContain('A rules.')
    expect(await text(agent('s1'))).not.toContain('B rules.')
    expect(await text(agent('s2'))).toContain('B rules.')
    // A subagent's child session is not listed; its working directory places it.
    expect(await text(agent('child', '/srv/org/b/sub'))).toContain('B rules.')
    expect(await text(agent('stray', '/elsewhere'))).not.toMatch(/rules\./)
    // An explicit null (organization-level preview) wins over the agent.
    expect(renderPrompt(await ctx.systemPrompt.assemble({ agent: agent('s1'), workainWorkspaceId: null }))).not.toContain('A rules.')
  })

  it('applies an edit on the next assembly, without a restart', async () => {
    const { ctx, file } = await mount()
    expect(renderPrompt(await ctx.systemPrompt.assemble())).not.toContain('Org')
    writeAtomically(file, { version: 1, organization: 'Org v1.' })
    expect(renderPrompt(await ctx.systemPrompt.assemble())).toContain('Org v1.')
    writeAtomically(file, { version: 1, organization: 'Org v2.' })
    const prompt = renderPrompt(await ctx.systemPrompt.assemble())
    expect(prompt).toContain('Org v2.')
    expect(prompt).not.toContain('Org v1.')
  })

  it('keeps an admin\'s braces literally instead of failing the assembly', async () => {
    const { ctx, file } = await mount()
    writeAtomically(file, { version: 1, instance: 'Use {{placeholders}} and {{}} as written.' })
    expect(renderPrompt(await ctx.systemPrompt.assemble())).toContain('Use {{placeholders}} and {{}} as written.')
  })

  it('drops every layer and warns once, naming the cause but not the text, when the file is unusable', async () => {
    const { ctx, file, warn } = await mount()
    writeAtomically(file, '{"version":7,"instance":"SECRET-LAYER-TEXT"}')
    for (let i = 0; i < 3; i += 1) expect(renderPrompt(await ctx.systemPrompt.assemble())).not.toContain('SECRET')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('unsupported version 7')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET')
    expect(ctx.workainInstructions.read()).toEqual({ ok: false, reason: 'unsupported version 7 (expected 1)' })
  })

  it('withdraws its sections when unloaded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'workain-instructions-unload-'))
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    const fiber = await ctx.plugin(instructions, { file: join(dir, 'none.json') })
    expect((await ctx.systemPrompt.assemble()).sections.map(section => section.name)).toContain('workain:instance')
    await fiber.dispose()
    expect((await ctx.systemPrompt.assemble()).sections.map(section => section.name)).not.toContain('workain:instance')
  })
})

describe('helpers', () => {
  it('picks the deepest containing workspace and never a sibling with a shared prefix', () => {
    const workspaces = [
      { id: 'root', path: '/srv/org', sessionIds: [] },
      { id: 'deep', path: '/srv/org/a', sessionIds: [] },
      { id: 'ab', path: '/srv/org/ab', sessionIds: [] },
    ]
    expect(workspaceOfSession(workspaces, 'x', '/srv/org/a/b')).toBe('deep')
    expect(workspaceOfSession(workspaces, 'x', '/srv/org/abc')).toBe('root')
    expect(workspaceOfSession(workspaces, 'x', '/srv/org/ab')).toBe('ab')
    expect(workspaceOfSession(workspaces, 'x', undefined)).toBeUndefined()
  })

  it('reads no workspace layer for an unknown or inherited id', () => {
    const layers = { instance: 'i', organization: 'o', workspaces: Object.assign(Object.create(null) as Record<string, string>, { w: 'W' }) }
    expect(layerText(layers, 'workspace', 'w')).toBe('W')
    expect(layerText(layers, 'workspace', 'toString')).toBe('')
    expect(layerText(layers, 'workspace', undefined)).toBe('')
  })
})
