/** Without the organization launch marker a goal starts its next round after an unanswered request, as before harness-control#2908. */
import { expect, it } from 'vitest'
import { drive, ENDED } from './unanswered-fixture.ts'

it.each(['question', 'approval'] as const)('goes on after an unanswered %s on a single-owner Host', async (kind) => {
  const goal = await drive([session => ENDED[kind](session)])
  expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
})
