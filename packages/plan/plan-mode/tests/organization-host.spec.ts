/**
 * On a Host launched for an organization nobody can answer the plan review (harness-control#2908). The marker is set
 * before any import below is evaluated; `plan-mode.spec.ts` covers the same call without it.
 */
import { expect, it, onTestFinished, vi } from 'vitest'

vi.hoisted(() => { process.env.WORKAIN_TENANT_ADMISSION = '1' })

import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import PlanModeController, { EXIT_PLAN_MODE } from '../src/index.ts'

it('sends the user to the plan mode switch, and leaves plan mode only when a person uses it', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(PlanModeController, { section: 'Plan first.' })
  const { agent } = await ctx.agents.create({ sessionId: SessionId('plan') })
  ctx.planMode.set(agent, true)
  const { signal } = new AbortController()
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'test', model: 'test' }, signal })
  agent.session.append('turn/start', { turn: 1 })
  const result = await executeToolFixture(ctx, {
    toolSet, callId: ToolCallId('exit'), name: EXIT_PLAN_MODE, arguments: { plan: '# The plan' }, agent, signal,
  })
  expect(result.isError).toBe(true)
  expect(result.content).toEqual([{
    type: 'text',
    text: 'Error: the plan was not reviewed. Nobody can answer such requests on this Host. Do not present the plan with this tool again. '
      + 'Write the plan in your chat text, ask for an organization admin to switch plan mode off on the page, end your turn and wait. '
      + 'This is not a yes, and a yes in the chat does not leave plan mode: only that switch does. '
      + 'If you are working on a goal, its automatic next round is not an answer: do not ask again there, '
      + 'and report the goal as blocked by this as soon as update_goal accepts it.',
  }])
  expect(ctx.planMode.get(agent)).toEqual({ active: true })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(ctx.planMode.set(agent, false)).toBe('committed')
  expect(ctx.planMode.get(agent)).toEqual({ active: false })
})
