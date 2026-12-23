/**
 * A build that does not know `setBy` on a goal round still opens the saved Session (workain/harness-control#2878).
 * The goal fold, Session, and persistence sources used here are those of host build 52, unchanged.
 */
import { afterEach, expect, it } from 'vitest'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import GoalService from '@deepseek-ai/dsh-goal'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const model = { provider: 'mock', model: 'mock' }
async function host(root: string): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(GoalService)
  await ctx.plugin(AgentLoop, { agents: [] })
  return ctx
}

it('opens a saved Session whose goal round names its setters, and continues the goal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-goal-rollback-'))
  roots.push(root)
  const id = SessionId('own')
  const before = await host(root)
  const agent = await before.agentLoop.create(id, model)
  const goal = before.goals.create(agent, { objective: 'Finish', maxGoalRounds: 3 })
  const setBy = [{ sessionId: id, turn: 1 }, { principal: { kind: 'tenant', tenantId: 'org', subjectId: 'alice', roles: ['tenant-member'] } }]
  const source = { kind: 'goal', goalId: goal.id, revision: goal.revision, round: 1, setBy, settersUnknown: 'record-lost' } as never
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Go on' }], source }), { surfaceOp: 'append' })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } } as never)
  expect(await before.sessions.flush(agent.session)).toBe(true)
  contexts.splice(0)
  await before.fiber.dispose()
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
  const saved = await Promise.all(files.map(file => readFile(join(file.parentPath, file.name), 'utf8')))
  expect(saved.join('\n')).toContain('"settersUnknown":"record-lost"')

  const after = await host(root)
  const { agent: resumed } = await after.agents.resume({ resumeSessionId: id, agentOptions: model })
  expect(after.goals.get(resumed)).toMatchObject({ id: goal.id, roundsStarted: 1, phase: 'active' })
  expect(resumed.session.snapshotEvents().find(event => event.type === 'user/message')?.data).toMatchObject({ source: { setBy } })
  expect(after.goals.pause(resumed, { id: goal.id, revision: goal.revision })).toMatchObject({ phase: 'paused' })
})
