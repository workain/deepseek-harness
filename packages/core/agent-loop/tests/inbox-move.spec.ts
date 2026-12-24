/** Reordering pending messages through `Inbox.move()`, driven by the real loop and the real session store. */

import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type UserMessage } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse } from './mock-adapter.ts'

const OPTIONS = { provider: 'mock', model: 'mock' }

async function harness(adapter: MockAdapter, root?: string): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  if (root !== undefined) await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function message(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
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

/** Record live Inbox notifications as `kind:text`, in emission order. */
function recordNotifications(ctx: Context): string[] {
  const seen: string[] = []
  for (const kind of ['inserted', 'claimed', 'discarded'] as const) {
    ctx.on(`agent/inbox/${kind}`, (payload: { message: UserMessage }) => {
      seen.push(`${kind}:${texts([payload.message]).join()}`)
    })
  }
  return seen
}

describe('Inbox.move() in a running loop', () => {
  it('moves a message ahead of older ones from its own inserted listener, before the driver wakes', async () => {
    const adapter = new MockAdapter([textResponse('one'), textResponse('two'), textResponse('three')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('move-on-insert'), OPTIONS)
    agent.send(message('older 1'), 'next-turn', false)
    agent.send(message('older 2'), 'next-turn', false)
    const person = message('person')
    const seen = recordNotifications(ctx)
    const observed: { status: string; order: string[] }[] = []
    ctx.on('agent/inbox/inserted', ({ agent: subject, message: inserted }) => {
      if (inserted.id !== person.id) return
      expect(subject.inbox.move(inserted.id, 0)).toBe(true)
      observed.push({ status: subject.status, order: texts(subject.inbox.nextTurn) })
    })

    agent.followup(person)
    await agent.whenIdle()

    expect(observed).toEqual([{ status: 'idle', order: ['person', 'older 1', 'older 2'] }])
    expect(turnInputs(agent)).toEqual([['person'], ['older 1'], ['older 2']])
    expect(seen).toEqual(['inserted:person', 'claimed:person', 'claimed:older 1', 'claimed:older 2'])
  })

  it('moves a message ahead from the idle listener after a stop, before the kept wake replays', async () => {
    const adapter = new MockAdapter(['hang', textResponse('one'), textResponse('two'), textResponse('three')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('move-on-idle'), OPTIONS)
    agent.followup(message('active'))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    agent.send(message('older 1'), 'next-turn', false)
    agent.send(message('older 2'), 'next-turn', false)
    const person = message('person')
    const moves: boolean[] = []
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (status === 'idle' && moves.length === 0) moves.push(subject.inbox.move(person.id, 0))
    })

    agent.cancel({ kind: 'user' }, { keepInbox: true })
    agent.followup(person)
    const seen = recordNotifications(ctx)
    await agent.whenIdle()

    expect(moves).toEqual([true])
    expect(turnInputs(agent)).toEqual([['active'], ['person'], ['older 1'], ['older 2']])
    expect(seen).toEqual(['claimed:person', 'claimed:older 1', 'claimed:older 2'])
  })

  it('restores the moved order from a stored log and runs it after a restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-inbox-move-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const id = SessionId('move-restored')
    const first = await harness(new MockAdapter([textResponse('opening')]))
    const before = await first.agentLoop.create(id, OPTIONS)
    before.followup(message('opening'))
    await before.whenIdle()
    before.send(message('older 1'), 'next-turn', false)
    before.send(message('older 2'), 'next-turn', false)
    const person = message('person')
    before.send(person, 'next-turn', false)
    expect(before.inbox.move(person.id, 0)).toBe(true)
    // A clean shutdown would cancel pending input, so store the log as an abrupt stop leaves it.
    const log = before.session.snapshotEvents()

    const second = await harness(new MockAdapter([textResponse('1'), textResponse('2'), textResponse('3'), textResponse('4')]), root)
    const handle = await second.sessionPersistence.create(second.sessions.prepare(id).header)
    await handle.append(log)
    await handle.close()
    const { agent } = await second.agents.resume({ resumeSessionId: id, agentOptions: OPTIONS })
    const stored = agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')
    expect(stored.at(-1)?.data).toMatchObject({ outcome: 'canceled', moved: true })
    expect(texts(agent.inbox.nextTurn)).toEqual(['person', 'older 1', 'older 2'])
    agent.followup(message('wake'))
    await agent.whenIdle()
    expect(turnInputs(agent)).toEqual([['opening'], ['person'], ['older 1'], ['older 2'], ['wake']])
  })
})
