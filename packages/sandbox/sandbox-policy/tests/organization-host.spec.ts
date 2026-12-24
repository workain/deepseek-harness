/**
 * The policy every tool asks on a Host launched for an organization (harness-control#2908). The marker is set before any
 * import below is evaluated; `policy.spec.ts` runs without it and pins the single-owner Host.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'

vi.hoisted(() => { process.env.WORKAIN_TENANT_ADMISSION = '' })

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'

async function mounted(mode: SandboxMode = 'workspace-write'): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: '/workspace' })
  return ctx
}

describe('sandbox policy on a Host launched for an organization', () => {
  it('starts in the workspace when it is configured with full access', async () => {
    const ctx = await mounted('danger-full-access')
    expect(ctx.sandboxPolicy.defaultMode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve().mode).toBe('workspace-write')
  })

  it.each(['read-only', 'workspace-write'] as const)('leaves a configured %s as it is', async (mode) => {
    expect((await mounted(mode)).sandboxPolicy.resolve().mode).toBe(mode)
  })

  it('confines a session whose log says full access, also one written by a delegation', async () => {
    const ctx = await mounted('read-only')
    const session = Session.create(SessionId('stored-wide'))
    session.append('sandbox/mode', { mode: 'danger-full-access', source: 'delegation' })
    // What a new child agent takes over from this session.
    expect(ctx.sandboxPolicy.overrideOf(session)).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session })).toMatchObject({ mode: 'workspace-write', workspaceRoot: '/workspace' })
    const text = (await ctx.systemPrompt.assemble({ agent: { session } as Agent }))
      .contexts.find(context => context.name === 'sandbox:policy')?.text
    expect(text).toContain('Current DSH file policy: workspace-write.')

    session.append('sandbox/mode', { mode: 'read-only' })
    expect(ctx.sandboxPolicy.resolve({ session }).mode).toBe('read-only')
  })

  it('does not grant full access to one call that names it', async () => {
    const ctx = await mounted('read-only')
    expect(ctx.sandboxPolicy.resolve({ mode: 'danger-full-access' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ mode: 'read-only' }).mode).toBe('read-only')
  })

  it('refuses to record the mode', () => {
    const session = Session.create(SessionId('refused'))
    expect(() => { setSandboxMode(session, 'danger-full-access') }).toThrow(/not available on a Host that belongs to an organization/)
    expect(session.snapshotEvents()).toEqual([])
    setSandboxMode(session, 'read-only')
    expect(session.snapshotEvents()).toHaveLength(1)
  })
})
