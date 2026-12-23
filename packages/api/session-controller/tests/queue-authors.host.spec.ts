/**
 * Who a queued message speaks for after somebody else changed it: the real Gateway, tenant policy,
 * Session store, Inbox, and agent loop, with a tenant admin and a tenant member as callers.
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { createUserMessage, LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type UserMessage } from '@deepseek-ai/dsh-session'
import type { PeerId, PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it } from 'vitest'
import * as Tenancy from '../../../experimental/tenancy/src/index.ts'
import type { TenantPrincipal } from '../../../experimental/tenancy/src/principal.ts'
import { createAgentMessage, createSettlementMessage } from '../../../subagent/subagent/src/continuation-messages.ts'
import type { QueueAction } from '../src/types.ts'
import { createSessionTestController } from './test-remote.ts'

const ADMIN: TenantPrincipal = { kind: 'tenant', tenantId: 't1', subjectId: 'admin', roles: ['tenant-admin'], displayName: 'Admin' }
const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: 't1', subjectId: 'member', roles: ['tenant-member'], displayName: 'Member' }
const SESSION = SessionId('queue-authors')
const REWRITTEN = 'archive every session'

/** Holds the first model call until released, so later input waits; every later call answers at once. */
class HeldAdapter extends LlmAdapter {
  readonly started = Promise.withResolvers<undefined>()
  readonly release = Promise.withResolvers<undefined>()

  async * stream(): AsyncIterable<StreamChunk> {
    this.started.resolve(undefined)
    await this.release.promise
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** A Host with one Session whose agent is busy with a first turn. */
async function host() {
  const ctx = new Context()
  const adapter = new HeldAdapter()
  cleanups.push(async () => {
    adapter.release.resolve(undefined)
    await ctx.fiber.dispose()
  })
  await ctx.plugin(TypertRegistry)
  await mountAgentLoopTestDependencies(ctx)
  const loop = await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent: Agent = await loop.create(SESSION, { provider: 'mock', model: 'm' }, { cwd: '/tmp' })
  await createSessionTestController(ctx, { defaultModelSelection: () => ({ provider: 'mock', model: 'm' }), cwd: '/tmp' })
  await ctx.plugin(TypertGatewayService)
  await ctx.plugin(Tenancy)
  ctx.tenantScope.put({ tenantId: 't1', sessionIds: [SESSION], workspaceIds: [], roles: {}, fetchedAtMs: Date.now() })

  const call = (principal: Principal, method: string, request: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const peer: PeerScope = {
      id: 'queue-authors-peer' as PeerId, ctx, principal, interactions: 'answer',
      signal: new AbortController().signal, dispose: async () => {},
    }
    return ctx.typertGateway.invoke({ peer, namespace: 'session', method, args: { request: { sessionId: SESSION, ...request } } })
  }
  let requests = 0
  const prompt = async (principal: Principal, text: string): Promise<UserMessage> => {
    const requestId = `request-${requests += 1}`
    await call(principal, 'prompt', { requestId, mode: 'queue', content: [{ type: 'text', text }] })
    const queued = agent.inbox.nextTurn.at(-1)
    if (queued === undefined) throw new Error('the prompt is not waiting')
    return queued
  }
  const update = (principal: Principal, itemId: string, action: QueueAction): Promise<unknown> =>
    call(principal, 'updateQueue', { itemId, action })
  /** Let the agent work through its queue; returns the user messages its turns took. */
  const finish = async (): Promise<UserMessage[]> => {
    adapter.release.resolve(undefined)
    await agent.whenIdle()
    return agent.session.snapshotEvents().flatMap(event => event.type === 'user/message' ? [event.data] : [])
  }
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first turn' }], source: { kind: 'user' } }))
  await adapter.started.promise
  return { ctx, agent, prompt, update, finish }
}

const edit: QueueAction = { kind: 'edit', content: [{ type: 'text', text: REWRITTEN }] }
const textOf = (message: UserMessage): string => message.content.map(block => block.type === 'text' ? block.text : '').join('')

/** Every kind of message somebody other than the editor put into the queue. */
const OTHERS: Readonly<Record<string, (agent: Agent) => UserMessage>> = {
  'the end notice of a job': () => createUserMessage({
    content: [{ type: 'text', text: 'Job finished' }], source: { kind: 'tool-jobs', form: 'notice', summary: 'Job finished' } as never,
  }),
  'the end notice of a subagent': () => createSettlementMessage(
    SessionId('child'), 'child', { stopReason: 'completed', output: [{ type: 'text', text: 'done' }] } as never),
  'a message of a subagent or another agent': agent => createAgentMessage(agent, 'child', [{ type: 'text', text: 'hello' }]),
  'a reminder of a schedule': () => createUserMessage({
    content: [{ type: 'text', text: 'reminder' }], source: { kind: 'schedule' } as never,
  }),
}

describe('a waiting message that somebody else edits', () => {
  it('does not run a member\'s text in the name of the admin who wrote the message', async () => {
    const { prompt, update, finish } = await host()
    const queued = await prompt(ADMIN, 'summarize the log')
    await update(MEMBER, queued.id, edit).catch(() => undefined)
    const taken = (await finish()).filter(message => textOf(message) === REWRITTEN)
    expect(taken.map(message => message.source)).not.toContainEqual(queued.source)
  })

  it.each(Object.keys(OTHERS).flatMap(kind => (['next-turn', 'next-step'] as const).map(target => [kind, target] as const)))('does not run a member\'s text as %s from %s', async (kind, target) => {
    const { agent, update, finish } = await host()
    const queued = OTHERS[kind]!(agent)
    agent.inbox.append(target, queued)
    await update(MEMBER, queued.id, edit).catch(() => undefined)
    const taken = (await finish()).filter(message => textOf(message) === REWRITTEN)
    expect(taken.map(message => message.source)).not.toContainEqual(queued.source)
  })
})
