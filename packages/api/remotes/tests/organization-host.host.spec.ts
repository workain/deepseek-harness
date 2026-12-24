/**
 * On a Host launched for an organization nobody is the owner, and only the owner answers approvals and questions. They
 * end at once there, and never as a yes (harness-control#2908). The marker is set before any import below is evaluated;
 * `single-owner-host.host.spec.ts` runs the same chain without it.
 */
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => { process.env.WORKAIN_TENANT_ADMISSION = '1' })

import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { unansweredFixture } from './unanswered-fixture.ts'

const NEXT_STEP = 'Nobody can answer such requests on this Host. Ask in your chat text instead, end your turn and wait for the next user message. '
  + 'This is not a yes: do nothing that needs the answer before it is there.'
const GOAL_STEP = 'If you are working on a goal, its automatic next round is not an answer: do not ask again there, '
  + 'and report the goal as blocked by this as soon as update_goal accepts it.'

describe('a request nobody can answer on a Host launched for an organization', () => {
  it.each([
    ['nobody is connected', false],
    ['a member is connected', true],
  ])('ends an approval without running the tool when %s', async (_name, member) => {
    const host = await unansweredFixture()
    if (member) await host.connect({ kind: 'test-member' })
    const result = await host.approvalCall()
    expect(result).toMatchObject({ isError: true, error: { info: { name: 'ApprovalError', code: 'APPROVAL_UNAVAILABLE' } } })
    expect(result.content).toEqual([{
      type: 'text',
      text: `Error: tool "needs-approval" requires approval, but no approval channel is available. ${NEXT_STEP} `
        + 'A yes in the chat does not approve this call, so do not repeat it; say what you could not do. '
        + GOAL_STEP,
    }])
    expect(host.body).not.toHaveBeenCalled()
    expect(host.agent.session.snapshotEvents().filter(event => event.type === 'approval/decided'))
      .toMatchObject([{ data: { outcome: 'unavailable' } }])
    expect(host.waiting()).toEqual([])
  })

  it.each([
    ['nobody is connected', false],
    ['a member is connected', true],
  ])('ends a question with an error and no answer when %s', async (_name, member) => {
    const host = await unansweredFixture()
    if (member) await host.connect({ kind: 'test-member' })
    const result = await host.questionCall()
    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: `Error: no user-questions answerer accepted the request. ${NEXT_STEP} ${GOAL_STEP}` }])
    expect(result).not.toHaveProperty('value')
    expect(host.waiting()).toEqual([])
  })

  it('reports a question with a time limit as unanswered after the limit, never as an answer', async () => {
    const host = await unansweredFixture()
    const result = await host.ctx.userQuestions.askTimed(
      { questions: [{ id: 'send', question: 'Send it?' }], agent: host.agent }, ToolCallId('timed'), 30,
    )
    expect(result).toEqual({ pending: true, callId: 'timed' })
    expect(host.waiting()).toEqual([])
  })

  it('still takes an answer from an answerer on the Host, which is how Telegram answers', async () => {
    const host = await unansweredFixture()
    host.agent.ctx.on('approval/request', () => Promise.resolve('allowed-once' as const), { prepend: true })
    host.agent.ctx.on('user-questions/request', () => Promise.resolve({ answers: [{ id: 'send', selected: ['No'] }] }), { prepend: true })
    expect((await host.approvalCall()).isError).toBe(false)
    expect(host.body).toHaveBeenCalledOnce()
    expect((await host.questionCall()).content).toEqual([{ type: 'text', text: '{"answers":[{"id":"send","selected":["No"]}]}' }])
  })

  it('waits while somebody who may answer is connected, and ends when they leave', async () => {
    const host = await unansweredFixture()
    const leave = await host.connect({ kind: 'owner' })
    const approval = host.approvalCall()
    const question = host.questionCall()
    await vi.waitFor(() => { expect(host.waiting().sort()).toEqual(['approval/request', 'user-questions/request']) })
    await leave()
    expect((await approval).isError).toBe(true)
    expect((await question).isError).toBe(true)
    expect(host.body).not.toHaveBeenCalled()
  })
})
