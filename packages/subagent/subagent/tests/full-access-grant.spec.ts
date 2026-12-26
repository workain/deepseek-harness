/** Delegating full access that a listed person turned on in the parent (harness-control#3191). */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { appendDelegatedPolicyOverrides, captureDelegatedPolicyOverrides } from '../src/child-agent.ts'

const grant = { subjectId: '7', displayName: 'Ann', sessionId: 'parent' }

/** What a parent under one mode hands to a child, as the child's session records it. */
function delegated(mode: string) {
  const services: Record<string, unknown> = {
    sandboxPolicy: { overrideOf: () => mode, grantOf: () => grant },
  }
  const parent = { session: {}, ctx: { get: (name: string) => services[name] } } as unknown as Agent
  const events: unknown[] = []
  const child = { id: SessionId('child'), append: (type: string, data: unknown) => { events.push({ type, data }) } } as unknown as Session
  appendDelegatedPolicyOverrides(child, captureDelegatedPolicyOverrides(parent))
  return events
}

describe('a parent with full access from a listed person', () => {
  it('hands the person on, for the session of the child', () => {
    expect(delegated('danger-full-access')).toEqual([
      { type: 'sandbox/mode', data: { mode: 'danger-full-access', source: 'delegation', grant: { ...grant, sessionId: 'child' } } },
    ])
  })

  it('hands on no person with another mode', () => {
    expect(delegated('workspace-write')).toEqual([
      { type: 'sandbox/mode', data: { mode: 'workspace-write', source: 'delegation' } },
    ])
  })
})
