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

it('gives an edited goal one more round, and stops again when the refusal comes back', async () => {
  const goal = await drive([
    (session, agent) => {
      ENDED.rights(session)
      goal.ctx.goals.edit(agent, goalRef(goal), { objective: 'finish it locally', maxGoalRounds: 3 })
    },
    (session) => { ENDED.rights(session) },
  ])
  expect(await goal.settled()).toEqual({ rounds: 2, code: 'rights-missing' })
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
