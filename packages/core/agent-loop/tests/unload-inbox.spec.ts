/** Waiting messages across an unload (process stop, plugin reload) compared with closing the Agent on purpose. */

import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AgentHandle } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse } from './mock-adapter.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'other-session': { kind: 'other-session' } & ContextFormed
    'timer': { kind: 'timer' } & ContextFormed
  }
}

const agentOptions = { provider: 'mock', model: 'mock' }
type Script = ConstructorParameters<typeof MockAdapter>[0]

interface Host {
  readonly ctx: Context
  readonly adapter: MockAdapter
  readonly loop: Awaited<ReturnType<Context['plugin']>>
}

/** One process lifetime over a store that outlives it. */
async function start(root: string, script: Script): Promise<Host> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  const loop = await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx, adapter, loop }
}

async function storage(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-unload-inbox-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return root
}

async function resume({ ctx }: Host, id: SessionId): Promise<Agent> {
  return (await ctx.agents.resume({ resumeSessionId: id, agentOptions })).agent
}

function message(text: string, source: UserMessage['source'] = { kind: 'user' }): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source })
}

function texts(messages: readonly UserMessage[]): string[] {
  return messages.flatMap(({ content }) => content.flatMap(block => block.type === 'text' ? [block.text] : []))
}

/** Texts of the user messages each turn ran with, in turn order. */
function turnInputs(agent: Agent): string[][] {
  const turns: string[][] = []
  for (const event of agent.session.snapshotEvents()) {
    if (event.type === 'turn/start') turns.push([])
    if (event.type === 'user/message') turns.at(-1)?.push(...texts([event.data]))
  }
  return turns
}

function discarded(events: readonly SessionEvent[]): number {
  return events.reduce((sum, event) => event.type === 'agent/inbox/spliced' && event.data.outcome === 'canceled'
    ? sum + (event.data.removedCount ?? 0)
    : sum, 0)
}

async function storedEvents({ ctx }: Host, id: SessionId): Promise<readonly SessionEvent[]> {
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
    return (await handle.read()).events
  } finally {
    await handle.close()
  }
}

/** Run one unfinished turn and queue a person's and another session's message behind it. */
async function workWithWaitingMessages(host: Host, agent: Agent): Promise<void> {
  agent.followup(message('active'))
  await vi.waitFor(() => { expect(host.adapter.requests).toHaveLength(1) })
  agent.followup(message('person'))
  agent.followup(message('other session', { kind: 'other-session' }))
}

describe('waiting messages after an unload', () => {
  it.each(['stopped by the user', 'still working'] as const)(
    'keeps them in order through three process stops when the session was %s', async (state) => {
      const root = await storage()
      const id = SessionId('unload-process')
      const first = await start(root, ['hang'])
      const agent = await first.ctx.agentLoop.create(id, agentOptions)
      await workWithWaitingMessages(first, agent)
      if (state === 'stopped by the user') {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        await agent.whenIdle()
      }
      await first.ctx.fiber.dispose()
      expect(first.adapter.requests).toHaveLength(1)

      for (let restart = 0; restart < 2; restart++) {
        const host = await start(root, [])
        const restored = await resume(host, id)
        await restored.whenIdle()
        expect(restored.status).toBe('idle')
        expect(texts(restored.inbox.nextTurn)).toEqual(['person', 'other session'])
        await host.ctx.fiber.dispose()
        expect(host.adapter.requests).toHaveLength(0)
      }

      const last = await start(root, [textResponse('1'), textResponse('2'), textResponse('3')])
      const restored = await resume(last, id)
      expect(turnInputs(restored)).toEqual([['active']])
      restored.followup(message('next'))
      await restored.whenIdle()

      expect(turnInputs(restored)).toEqual([['active'], ['person'], ['other session'], ['next']])
      expect(restored.inbox.nextTurn).toEqual([])
      expect(discarded(restored.session.snapshotEvents())).toBe(0)
    })

  it('keeps steering and injected context for the next turn', async () => {
    const root = await storage()
    const id = SessionId('unload-steering')
    const first = await start(root, ['hang'])
    const agent = await first.ctx.agentLoop.create(id, agentOptions)
    await workWithWaitingMessages(first, agent)
    agent.steer(message('steering'))
    agent.inject(message('context'))
    await first.ctx.fiber.dispose()

    const second = await start(root, [textResponse('1'), textResponse('2'), textResponse('3')])
    const restored = await resume(second, id)
    expect(texts(restored.inbox.nextStep)).toEqual(['steering', 'context'])
    restored.followup(message('next'))
    await restored.whenIdle()
    expect(turnInputs(restored)).toEqual([['active'], ['steering', 'context', 'person'], ['other session'], ['next']])
  })

  it.each(['owner', 'loop'] as const)('keeps them when only the %s plugin unloads', async (unloaded) => {
    const host = await start(await storage(), ['hang'])
    const id = SessionId('unload-plugin')
    let handle: AgentHandle | undefined
    const owner = await host.ctx.plugin({
      name: 'unload-inbox-owner',
      inject: ['agents'],
      async apply(ctx: Context) { handle = await ctx.agents.create({ sessionId: id, agentOptions }) },
    })
    if (handle === undefined) throw new Error('the owner did not create its Agent')
    await workWithWaitingMessages(host, handle.agent)

    await (unloaded === 'owner' ? owner : host.loop).dispose()
    // Closing a handle after its Agent already unloaded changes nothing.
    await handle.dispose()

    expect(host.ctx.agents.get(id)).toBeUndefined()
    const stored = await storedEvents(host, id)
    expect(stored).toEqual(handle.agent.session.snapshotEvents())
    expect(texts(handle.agent.inbox.nextTurn)).toEqual(['person', 'other session'])
    expect(discarded(stored)).toBe(0)
  })

  // Pins the current rule: one wake runs everything that waits, whoever sent the wake.
  it.each(['a new reminder', 'its own waiting reminder'] as const)(
    'runs all of them when a timer wakes a stopped session with %s', async (delivery) => {
      const root = await storage()
      const id = SessionId('unload-timer')
      const first = await start(root, ['hang'])
      const agent = await first.ctx.agentLoop.create(id, agentOptions)
      agent.followup(message('active'))
      await vi.waitFor(() => { expect(first.adapter.requests).toHaveLength(1) })
      const reminder = message('reminder', { kind: 'timer' })
      if (delivery === 'its own waiting reminder') agent.followup(reminder)
      agent.followup(message('person'))
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      await agent.whenIdle()
      await first.ctx.fiber.dispose()

      const second = await start(root, [textResponse('1'), textResponse('2')])
      const restored = await resume(second, id)
      // Schedule recovery requeues a reminder that still waits instead of sending a copy.
      if (delivery === 'its own waiting reminder') expect(restored.inbox.remove(reminder.id)).toBe(true)
      restored.followup(reminder)
      await restored.whenIdle()

      expect(turnInputs(restored)).toEqual([['active'], ['person'], ['reminder']])
      expect(restored.inbox.nextTurn).toEqual([])
    })
})

describe('waiting messages after a close', () => {
  it('discards them when the holder closes the Agent', async () => {
    const host = await start(await storage(), ['hang'])
    const id = SessionId('close-handle')
    const handle = await host.ctx.agents.create({ sessionId: id, agentOptions })
    await workWithWaitingMessages(host, handle.agent)

    await handle.dispose()

    expect(handle.agent.inbox.nextTurn).toEqual([])
    expect(discarded(await storedEvents(host, id))).toBe(2)
  })

  it('discards the messages of a subagent when the process stops', async () => {
    const root = await storage()
    const id = SessionId('close-subagent')
    const first = await start(root, ['hang'])
    const { agent } = await first.ctx.agents.create({ sessionId: id, agentOptions, meta: { origin: 'subagent' } })
    await workWithWaitingMessages(first, agent)
    agent.steer(message('steering'))
    await first.ctx.fiber.dispose()

    const second = await start(root, [textResponse('1')])
    const restored = await resume(second, id)
    expect([...restored.inbox.nextTurn, ...restored.inbox.nextStep]).toEqual([])
    restored.followup(message('new order'))
    await restored.whenIdle()
    expect(turnInputs(restored)).toEqual([['active'], ['new order']])
  })
})
