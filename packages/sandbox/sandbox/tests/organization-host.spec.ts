/**
 * Requests for one wider command on a Host launched for an organization (harness-control#2908). The marker is set before
 * any import below is evaluated; `escalation.spec.ts` runs without it and pins the single-owner Host.
 */
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => { process.env.WORKAIN_TENANT_ADMISSION = '1' })

import { ESCALATION_TARGETS, admittedSandboxMode, approveEscalation, escalationHintMarker, fullAccessAvailable } from '@deepseek-ai/dsh-sandbox'

const request = { justification: 'the task needs it', subject: 'command' }

function approval() {
  const ask = vi.fn(() => Promise.resolve('allowed-once' as const))
  return { ask, ingredients: { approver: { request: ask }, agent: {}, callId: 'call', toolName: 'bash' } }
}

describe('wider commands on a Host launched for an organization', () => {
  it('has no full access to offer', () => {
    expect(fullAccessAvailable()).toBe(false)
    expect(ESCALATION_TARGETS).toEqual(['workspace-write'])
    expect((['read-only', 'workspace-write', 'danger-full-access'] as const).map(mode => admittedSandboxMode(mode)))
      .toEqual(['read-only', 'workspace-write', 'workspace-write'])
  })

  it.each(['read-only', 'workspace-write'] as const)('refuses full access from %s without asking anybody', async (effectiveMode) => {
    const { ask, ingredients } = approval()
    await expect(approveEscalation({ ...request, requestedMode: 'danger-full-access', effectiveMode }, ingredients))
      .rejects.toMatchObject({ code: 'SANDBOX_ESCALATION_UNAVAILABLE', message: expect.stringContaining('Do not retry') as string })
    expect(ask).not.toHaveBeenCalled()
  })

  it('says what to do when nobody can approve, and does not grant the mode', async () => {
    const { ingredients } = approval()
    const approver = { request: () => Promise.resolve('unavailable' as const) }
    await expect(approveEscalation({ ...request, requestedMode: 'workspace-write', effectiveMode: 'read-only' }, { ...ingredients, approver }))
      .rejects.toMatchObject({ code: 'SANDBOX_ESCALATION_UNAVAILABLE', message: expect.stringContaining('This is not a yes') as string })
  })

  it('tells the model what it may write instead of offering a retry', () => {
    const hint = escalationHintMarker('command', 'workspace-write')
    expect(hint).toContain('do not retry it with sandbox_permissions')
    expect(hint).toContain('only in its workspace folder')
    expect(hint).not.toContain('full access')
    expect(escalationHintMarker('operation', 'read-only')).toContain('may not write files')
  })

  it('still asks for a write inside the workspace', async () => {
    const { ask, ingredients } = approval()
    await expect(approveEscalation({ ...request, requestedMode: 'workspace-write', effectiveMode: 'read-only' }, ingredients))
      .resolves.toBe('workspace-write')
    expect(ask).toHaveBeenCalledOnce()
  })
})
