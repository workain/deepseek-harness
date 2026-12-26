/** A goal stops after a tool really refused because the goal has no rights (harness-control#3196), and only then. */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { drive, ENDED, goalRef } from './unanswered-fixture.ts'

it('stops after the first round in which a tool refused for missing rights, and says what to do', async () => {
  const goal = await drive([(session) => { ENDED.rights(session) }])
  expect(await goal.settled()).toEqual({ rounds: 1, code: 'rights-missing' })
  expect(goal.ctx.goals.get(goal.agent)?.blockedReason?.message).toMatch(/^Write in the chat what this goal should be/)
})

it.each(['TRY_AGAIN', 'NO_PROVIDER', 'forge-goal-author-unknown'])('goes on after an error with the code %s, whatever its text says', async (code) => {
  const goal = await drive([(session) => { ENDED.rights(session, code) }])
  expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
})

it('goes on when no tool refused, although nobody is known to have set the goal', async () => {
  const goal = await drive([])
  expect(await goal.ctx.goals.attribution(goal.agent, goalRef(goal))).toMatchObject({ setBy: [] })
  expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
})

it.each(['before', 'after'] as const)('gives a goal edited %s the refusal one more round, and stops again when the refusal comes back', async (order) => {
  const goal = await drive([
    (session, agent) => {
      if (order === 'after') ENDED.rights(session)
      goal.ctx.goals.edit(agent, goalRef(goal), { objective: 'finish it locally', maxGoalRounds: 3 })
      if (order === 'before') ENDED.rights(session)
    },
    (session) => { ENDED.rights(session) },
  ])
  expect(await goal.settled()).toEqual({ rounds: 2, code: 'rights-missing' })
})

it.each(['before', 'after'] as const)('does not stop a goal set %s the refusal in a round of the old goal', async (order) => {
  const goal = await drive([(session, agent) => {
    if (order === 'after') ENDED.rights(session)
    goal.ctx.goals.clear(agent, goalRef(goal))
    goal.ctx.goals.create(agent, { objective: 'finish something else', maxGoalRounds: 2 })
    if (order === 'before') ENDED.rights(session)
  }])
  expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
  expect(goal.ctx.goals.get(goal.agent)?.objective).toBe('finish something else')
})

it('does not take a shortened copy of an old refusal for a new one', async () => {
  let refusal: ReturnType<typeof ENDED.rightsResult>
  const goal = await drive([
    (session, agent) => {
      refusal = ENDED.rightsResult(session)
      goal.ctx.goals.clear(agent, goalRef(goal))
      goal.ctx.goals.create(agent, { objective: 'finish something else', maxGoalRounds: 2 })
    },
    (session) => { ENDED.rightsResult(session, refusal) },
  ])
  expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
})

it('does not count a refusal in a turn that is no round of the goal', async () => {
  const goal = await drive([
    (_session, agent) => { agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Publish it.' }], source: { kind: 'user' } })) },
    (session) => { ENDED.rights(session) },
  ])
  expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
})

it('leaves a goal alone that was cleared in the round of the refusal', async () => {
  const goal = await drive([(session, agent) => {
    goal.ctx.goals.clear(agent, goalRef(goal))
    ENDED.rights(session)
  }])
  await vi.waitFor(() => { expect(goal.ctx.goals.get(goal.agent)).toBeUndefined() })
  await goal.agent.whenIdle()
  expect(goal.ctx.goals.get(goal.agent)).toBeUndefined()
})
