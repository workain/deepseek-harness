/**
 * On a Host launched for an organization a goal starts no round after a request nobody could answer
 * (harness-control#2908). The marker is set before any import below is evaluated.
 */
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => { process.env.WORKAIN_TENANT_ADMISSION = '1' })

import { goalRef, drive, ENDED, host, openCard } from './unanswered-fixture.ts'

describe('a goal on a Host launched for an organization', () => {
  it.each(['question', 'approval'] as const)('is blocked after an unanswered %s', async (kind) => {
    const goal = await drive([session => ENDED[kind](session)])
    expect(await goal.settled()).toEqual({ rounds: 1, code: 'unanswered-request' })
  })

  it.each([
    ['a request somebody refused', (session: Parameters<typeof ENDED.approval>[0]) => ENDED.approval(session, 'rejected')],
    ['a question somebody dismissed', (session: Parameters<typeof ENDED.approval>[0]) => ENDED.question(session, 'ASK_CANCELLED')],
    ['a refusal no answer could lift', ENDED.refusal],
  ])('goes on after %s', async (_name, step) => {
    const goal = await drive([(session) => { step(session) }])
    expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
  })

  it('goes on when the user writes before the turn ends', async () => {
    const goal = await drive([(session, agent) => {
      ENDED.question(session)
      ENDED.answered(session, agent)
    }])
    expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
  })

  it.each(['automatic', 'automaticNext'] as const)('stays blocked when only an automatic message comes in (%s)', async (kind) => {
    const goal = await drive([(session, agent) => {
      ENDED.question(session)
      ENDED[kind](session, agent)
    }])
    expect(await goal.settled()).toEqual({ rounds: 1, code: 'unanswered-request' })
  })

  it('goes on when the user writes after an automatic message', async () => {
    const goal = await drive([
      (session, agent) => {
        ENDED.question(session)
        ENDED.automaticNext(session, agent)
      },
      (session, agent) => { ENDED.answered(session, agent) },
    ])
    expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
  })

  it('does not stop the goal of another Session', async () => {
    const ctx = await host()
    const otherRuns = Promise.withResolvers<undefined>()
    const asked = Promise.withResolvers<undefined>()
    const [goal, other] = await Promise.all([
      drive([async (session) => {
        await otherRuns.promise
        ENDED.question(session)
        asked.resolve(undefined)
      }], ctx, 'asks'),
      drive([async () => {
        otherRuns.resolve(undefined)
        await asked.promise
      }], ctx, 'works'),
    ])
    expect(await other.settled()).toEqual({ rounds: 2, code: 'round-limit' })
    expect(await goal.settled()).toEqual({ rounds: 1, code: 'unanswered-request' })
  })

  it('goes on after somebody resumes it, and stops again at the next unanswered request', async () => {
    const goal = await drive([session => ENDED.question(session), session => ENDED.question(session)])
    expect(await goal.settled()).toEqual({ rounds: 1, code: 'unanswered-request' })
    goal.ctx.goals.resume(goal.agent, goalRef(goal))
    expect(await goal.settled()).toEqual({ rounds: 2, code: 'unanswered-request' })
  })

  it('does not stop again for a request of an earlier round', async () => {
    const goal = await drive([session => ENDED.question(session)])
    await goal.settled()
    goal.ctx.goals.resume(goal.agent, goalRef(goal))
    expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
  })

  it('goes on after a turn the user started in the meantime', async () => {
    const goal = await drive([(session, agent) => {
      ENDED.question(session)
      ENDED.answeredNext(session, agent)
    }])
    expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
  })

  it('goes on when somebody pauses it before it is blocked and resumes it later', async () => {
    const goal = await drive([session => ENDED.question(session)])
    const stop = goal.ctx.on('agent/status', ({ status }) => {
      if (status !== 'idle') return
      stop()
      goal.ctx.goals.pause(goal.agent, goalRef(goal))
    })
    await vi.waitFor(() => { expect(goal.ctx.goals.get(goal.agent)?.phase).toBe('paused') })
    await goal.agent.whenIdle()
    goal.ctx.goals.resume(goal.agent, goalRef(goal))
    expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
  })
})

describe('a goal round that waits for the card of a Forge write (harness-control#2930)', () => {
  it('makes the goal wait for the user when the time limit of the card runs out', async () => {
    const ctx = await host()
    // As the Forge plugin does it: its own limit, beside the signal of the tool call.
    const card = await openCard(ctx, () => {
      const limit = new AbortController()
      setTimeout(() => { limit.abort(Object.assign(new Error('nobody answered within 30 minutes'), { name: 'TimeoutError' })) }, 5)
      return AbortSignal.any([new AbortController().signal, limit.signal])
    })
    const goal = await drive([card.step, card.step], ctx)
    expect(await goal.settled()).toEqual({ rounds: 1, code: 'unanswered-request' })
    expect(card.outcomes).toEqual(['unavailable'])
  })

  it('goes on when the caller withdraws the card for another reason', async () => {
    const ctx = await host()
    const card = await openCard(ctx, () => {
      const caller = new AbortController()
      setTimeout(() => { caller.abort(new Error('the plugin was reloaded')) }, 5)
      return caller.signal
    })
    const goal = await drive([card.step], ctx)
    expect(await goal.settled()).toEqual({ rounds: 2, code: 'round-limit' })
    expect(card.outcomes).toEqual(['cancelled'])
  })
})
