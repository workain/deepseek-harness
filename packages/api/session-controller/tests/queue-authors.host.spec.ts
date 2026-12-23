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
    await call(principal, 'prompt', { requestId, mode: 'queue', clientTimeZone: 'Asia/Shanghai', content: [{ type: 'text', text }] })
    const queued = agent.inbox.nextTurn.at(-1)
    if (queued === undefined) throw new Error('the prompt is not waiting')
    // The browser sends its time zone with every prompt, so an own message has it.
    expect(queued.source).toHaveProperty('clientTimeZone', 'Asia/Shanghai')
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

/** Every kind of message that no person wrote. */
const NOTICES: Readonly<Record<string, (agent: Agent) => UserMessage>> = {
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
const byAdmin = (source: object): (() => UserMessage) => () => createUserMessage({
  content: [{ type: 'text', text: 'secret words' }], source: { kind: 'user', rpcId: 'r', principal: ADMIN, ...source } as never,
})
/** Every kind of message the member did not send. */
const OTHERS: Readonly<Record<string, (agent: Agent) => UserMessage>> = {
  ...NOTICES,
  'a message of the admin': byAdmin({}),
  'a retry of the admin': byAdmin({ kind: 'retry' }),
  'a message without a recorded person': () => createUserMessage({ content: [{ type: 'text', text: 'local' }], source: { kind: 'user' } }),
  'a message of the same subject in another tenant': byAdmin({ principal: { ...MEMBER, tenantId: 't2' } }),
  'a message a plugin queued in the member\'s name': byAdmin({ principal: MEMBER, via: 'plugin', cause: { sessionId: 'other', turn: 1 } }),
  'a message whose recorded person is null': byAdmin({ principal: null }),
  'a message of an unknown kind that names the member': byAdmin({ kind: 'later-kind', principal: MEMBER }),
}
const everywhere = (messages: typeof OTHERS) => Object.keys(messages)
  .flatMap(kind => (['next-turn', 'next-step'] as const).map(target => [kind, target] as const))

describe('editing a waiting message somebody else sent', () => {
  it.each(everywhere(OTHERS))('is refused and changes nothing: %s in %s', async (kind, target) => {
    const { agent, update, finish } = await host()
    const queued = OTHERS[kind]!(agent)
    const before = createUserMessage({ content: [{ type: 'text', text: 'before' }], source: { kind: 'user' } })
    const after = createUserMessage({ content: [{ type: 'text', text: 'after' }], source: { kind: 'user' } })
    for (const message of [before, queued, after]) agent.inbox.append(target, message)
    const inbox = structuredClone({ turn: agent.inbox.nextTurn, step: agent.inbox.nextStep })
    const { seq } = agent.session
    const refusal: unknown = await update(MEMBER, queued.id, edit).catch((error: unknown) => error)
    expect(refusal).toMatchObject({ code: 'session/queue-item-not-yours', details: { itemId: queued.id } })
    expect((refusal as Error).message).toBe('only the sender of a queued message can edit it')
    expect((refusal as { details: unknown }).details).toEqual({ itemId: queued.id })
    expect({ turn: agent.inbox.nextTurn, step: agent.inbox.nextStep }).toEqual(inbox)
    expect(agent.session.seq).toBe(seq)
    const taken = await finish()
    expect(taken.map(textOf)).not.toContain(REWRITTEN)
    expect(taken.find(message => message.id === queued.id)).toMatchObject({ source: queued.source, content: queued.content })
  })

  it('is refused to an admin too', async () => {
    const { agent, prompt, update } = await host()
    const queued = await prompt(MEMBER, 'mine')
    await expect(update(ADMIN, queued.id, edit)).rejects.toMatchObject({ code: 'session/queue-item-not-yours' })
    expect(agent.inbox.nextTurn).toEqual([queued])
  })

  it('stays refused after they steered it, and removing it and sending again records the new sender', async () => {
    const { agent, prompt, update, finish } = await host()
    const steered = await prompt(ADMIN, 'summarize the log')
    await update(MEMBER, steered.id, { kind: 'steer' })
    await expect(update(MEMBER, steered.id, edit)).rejects.toMatchObject({ code: 'session/queue-item-not-yours' })
    const removed = await prompt(ADMIN, 'then stop')
    await update(MEMBER, removed.id, { kind: 'remove' })
    await prompt(MEMBER, REWRITTEN)
    expect(agent.inbox.nextTurn).toHaveLength(1)
    const people = (await finish()).flatMap(message => 'principal' in message.source ? [[textOf(message), message.source.principal]] : [])
    expect(people).toEqual([['summarize the log', ADMIN], [REWRITTEN, MEMBER]])
  })
})

describe('steering and removing a waiting message somebody else sent', () => {
  it.each(Object.keys(OTHERS))('keeps text and source: %s', async (kind) => {
    const { agent, update, finish } = await host()
    const steered = OTHERS[kind]!(agent)
    const removed = OTHERS[kind]!(agent)
    agent.inbox.append('next-turn', steered)
    agent.inbox.append('next-turn', removed)
    await update(MEMBER, steered.id, { kind: 'steer' })
    expect(agent.inbox.nextStep).toEqual([steered])
    await update(MEMBER, removed.id, { kind: 'remove' })
    expect(agent.inbox.nextTurn).toEqual([])
    const taken = await finish()
    expect(taken.find(message => message.id === steered.id)).toMatchObject({ source: steered.source, content: steered.content })
    expect(taken.some(message => message.id === removed.id)).toBe(false)
  })
})

describe('editing one\'s own waiting message', () => {
  const say = (text: string): QueueAction => ({ kind: 'edit', content: [{ type: 'text', text }] })

  it('works several times in a row, also after somebody else steered it, and keeps id and request', async () => {
    const { agent, prompt, update, finish } = await host()
    const queued = await prompt(MEMBER, 'one')
    await update(MEMBER, queued.id, say('two'))
    await update(MEMBER, queued.id, say('three'))
    expect(agent.inbox.nextTurn).toEqual([{ ...queued, content: [{ type: 'text', text: 'three' }] }])
    await update(ADMIN, queued.id, { kind: 'steer' })
    await update(MEMBER, queued.id, say('four'))
    expect(agent.inbox.nextStep).toEqual([{ ...queued, content: [{ type: 'text', text: 'four' }] }])
    expect((await finish()).filter(message => message.id === queued.id).map(textOf)).toEqual(['four'])
    await expect(update(MEMBER, queued.id, say('five'))).rejects.toMatchObject({ code: 'session/queue-item-not-found' })
  })

  it('works for one\'s own retry', async () => {
    const { agent, update } = await host()
    const retry = byAdmin({ kind: 'retry', principal: MEMBER })()
    agent.inbox.append('next-turn', retry)
    await update(MEMBER, retry.id, say('again'))
    expect(agent.inbox.nextTurn).toEqual([{ ...retry, content: [{ type: 'text', text: 'again' }] }])
  })

  it.each([['tenant-admin', 'tenant-member'], ['tenant-member', 'tenant-admin']] as const)(
    'records the current role and name after a change from %s to %s', async (from, to) => {
      const { agent, prompt, update } = await host()
      const queued = await prompt({ ...MEMBER, roles: [from] }, 'one')
      const now: TenantPrincipal = { ...MEMBER, roles: [to], displayName: 'New name' }
      await update(now, queued.id, say('two'))
      expect(agent.inbox.nextTurn).toEqual([
        { ...queued, content: [{ type: 'text', text: 'two' }], source: { ...queued.source, principal: now } },
      ])
    })
})

describe('a caller without a principal', () => {
  it.each(Object.keys(OTHERS))('edits every message as before, and its source stays: %s', async (kind) => {
    const { agent, update } = await host()
    const queued = OTHERS[kind]!(agent)
    agent.inbox.append('next-turn', queued)
    await update({ kind: 'owner' }, queued.id, edit)
    expect(agent.inbox.nextTurn).toEqual([{ ...queued, content: [{ type: 'text', text: REWRITTEN }] }])
  })
})
