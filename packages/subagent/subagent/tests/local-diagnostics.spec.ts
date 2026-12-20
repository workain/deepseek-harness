/** Local failures remain actionable without assistant output or unrelated error history. */
import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { createUserMessage, HarnessError, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime from '../src/index.ts'
import { captureLocalResult, requireLocalActivation } from '../src/activation.ts'
import { managerState } from './manager-internals.ts'
import { mountLocalActivations } from './local-activation.ts'

async function setup(script: ConstructorParameters<typeof MockAdapter>[0]) {
  const ctx = new Context()
  await mountLocalActivations(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' })
  const start = (delivery: 'caller' | 'parent' = 'caller', structured = false) => ctx.subagents.startActivation({
    provider: 'spawn', label: 'child task', delivery, signal: new AbortController().signal,
    parent, prompt: [{ type: 'text', text: 'child task' }],
    ...structured ? { outputSchema: { type: 'object' as const, properties: { answer: { type: 'number' as const } }, required: ['answer'] } } : {},
  })
  return { ctx, parent, adapter, start }
}

function failure(code: string, message: string): StreamChunk[] {
  return [{ type: 'finish', reason: { kind: 'error', failure: { code, message } } }]
}

it.each([
  ['TRANSPORT', 'Provider connection failed. Check connectivity before retrying.'],
  ['ACCOUNT_QUOTA', 'Account quota exhausted. Check the account balance before retrying.'],
  ['SERVER', 'Provider unavailable or busy. Try again later.'],
])('delivers %s and its summary to the parent without a closing message', async (code, message) => {
  const { parent, adapter, start } = await setup([failure(code, message), textResponse('Parent received failure.')])
  const run = await start('parent')
  try {
    const result = await run.result
    expect(result).toEqual({ output: [], stopReason: 'error', diagnostic: `Child execution failed [${code}]: ${message}` })
    await parent.whenIdle()
    const notices = JSON.stringify(adapter.requests.at(-1)?.messages)
    expect(notices).toContain(result.diagnostic)
    expect(notices).toContain('It left no closing message.')
  } finally {
    await run.dispose()
  }
})

it('captures only the latest accounting turn failure and clears it after recovery', async () => {
  const { ctx, parent, start } = await setup([
    failure('QUOTA', 'old quota failure'), failure('SERVER', 'latest busy failure'), textResponse('recovered'),
  ])
  const captured: ReturnType<typeof captureLocalResult>[] = []
  ctx.on('agent/status', ({ agent, status }) => {
    if (agent === parent || status !== 'idle') return
    const activation = requireLocalActivation(managerState(ctx).resident.get(agent.id)!)
    captured.push(captureLocalResult(activation))
    if (captured.length < 3) agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'retry' }], source: { kind: 'user' },
    }))
  })
  const run = await start()
  try {
    expect(await run.result).toEqual({ output: [{ type: 'text', text: 'recovered' }], stopReason: 'completed' })
    expect(captured.map(result => result.diagnostic)).toEqual([
      'Child execution failed [QUOTA]: Provider quota exhausted. Check the account quota before retrying.',
      'Child execution failed [SERVER]: Provider unavailable or busy. Try again later.',
      undefined,
    ])
  } finally {
    await run.dispose()
  }
})

it.each(['turn/start', 'turn/end'] as const)('retains a thrown failure before %s commits without its stack or cause', async (eventType) => {
  const { ctx, start } = await setup([textResponse('partial answer')])
  ctx.on('subagent/start', ({ id }) => {
    const child = ctx.agents.get(id)!
    const append = child.session.append.bind(child.session)
    const spy = vi.spyOn(child.session, 'append')
    spy.mockImplementation(((type: string, ...rest: never[]) => {
      if (type === eventType) {
        spy.mockRestore()
        const error = new HarnessError('Session write unavailable.\nprivate config dump', 'SESSION_WRITE_FAILED', {
          cause: new Error('private cause'),
        })
        error.stack = 'private stack'
        throw error
      }
      return (append as (...args: never[]) => unknown)(type as never, ...rest)
    }) as never)
  })
  const run = await start()
  try {
    expect(await run.result).toMatchObject({
      stopReason: 'error', diagnostic: 'Child execution failed [SESSION_WRITE_FAILED]. Inspect the child session before retrying.',
    })
  } finally {
    await run.dispose()
  }
})

it('does not stringify non-Error thrown objects or accept another agent failure', async () => {
  const { ctx, parent, start } = await setup([textResponse('normal answer')])
  ctx.on('subagent/start', ({ id }) => {
    const child = ctx.agents.get(id)!
    child.ctx.emit('agent/error', { agent: parent, turn: 0, step: 0, error: new Error('unrelated') })
    agentEvents(ctx, child).emit('agent/error', { turn: 0, step: 0, error: { secret: 'private value' } })
    const activation = requireLocalActivation(managerState(ctx).resident.get(id)!)
    expect(captureLocalResult(activation).diagnostic)
      .toBe('Child execution failed [UNKNOWN]. Inspect the child session before retrying.')
  })
  const run = await start()
  try {
    expect(await run.result).toEqual({ output: [{ type: 'text', text: 'normal answer' }], stopReason: 'completed' })
  } finally {
    await run.dispose()
  }
})

it.each([
  ['QUOTA', 'Provider rejected request: {"error":{"message":"quota","key":"private-value"}}'],
  ['SERVER', 'Authorization: Bearer private-value'],
  ['SERVER', 'Request failed api_key=private-value'],
  ['UNKNOWN', 'Unexpected private-value'],
])('withholds unsafe same-line %s details from parent diagnostics', async (code, message) => {
  const { start } = await setup([failure(code, message)])
  const run = await start()
  try {
    const diagnostic = (await run.result).diagnostic!
    expect(diagnostic).not.toContain('private-value')
    expect(diagnostic).not.toContain(message)
    expect(Buffer.byteLength(diagnostic, 'utf8')).toBeLessThanOrEqual(4096)
  } finally {
    await run.dispose()
  }
})

it.each(['X'.repeat(4096), 'QUOTA\nprivate-value', 'private-value'])('bounds and sanitizes an unrecognized diagnostic code', async (code) => {
  const { start } = await setup([failure(code, 'private-value')])
  const run = await start()
  try {
    expect((await run.result).diagnostic)
      .toBe('Child execution failed [UNKNOWN]. Inspect the child session before retrying.')
  } finally {
    await run.dispose()
  }
})

it('keeps the terminal provider diagnostic when structured output was requested', async () => {
  const { start } = await setup([failure('ACCOUNT_QUOTA', 'Account quota exhausted.')])
  const run = await start('caller', true)
  try {
    expect(await run.result).toEqual({
      output: [], stopReason: 'error', diagnostic: 'Child execution failed [ACCOUNT_QUOTA]: Account quota exhausted. Check the account balance before retrying.',
    })
  } finally {
    await run.dispose()
  }
})
