/**
 * On a Host launched for an organization a person who may use the Session answers the approval of a Forge write, and
 * nothing else (harness-control#2917). The chain is real from the approval service to the Gateway; the marker is set
 * before any import below is evaluated.
 */
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => { process.env.WORKAIN_TENANT_ADMISSION = '1' })

import type { RemoteAccessRole } from '@deepseek-ai/dsh-api-remote-access'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MEMBER_ANSWER_ACTION } from '@deepseek-ai/dsh-user-approval'
import { unansweredFixture, type UnansweredFixture } from './unanswered-fixture.ts'

const ANNA = { kind: 'test-member', name: 'anna' } as const
const BORIS = { kind: 'test-member', name: 'boris' } as const
const role: RemoteAccessRole<'session'> = { name: 'test:answer', resource: 'session', actions: [MEMBER_ANSWER_ACTION] }
const readerRole: RemoteAccessRole<'session'> = { name: 'test:read', resource: 'session', actions: ['event:session/event'] }

/**
 * A Host where the people in the returned set may use the asking Session. `reader` may only read it, and `neighbour` may
 * answer in another one.
 */
async function host(session = 'unanswered'): Promise<UnansweredFixture & { readonly admitted: Set<string> }> {
  const fixture = await unansweredFixture()
  const admitted = new Set(['anna', 'boris'])
  fixture.ctx.remoteAccess.registerPolicy('test-member', {
    bindings: (principal) => {
      if (principal.name === 'reader') return [{ role: readerRole, resource: { kind: 'session', id: SessionId(session) } }]
      if (principal.name === 'neighbour') return [{ role, resource: { kind: 'session', id: SessionId('neighbour-session') } }]
      return admitted.has(principal.name ?? '') ? [{ role, resource: { kind: 'session', id: SessionId(session) } }] : []
    },
  })
  return { ...fixture, admitted }
}
const shown = (page: { readonly frames: readonly { readonly type: string }[] }) => page.frames.filter(frame => frame.type === 'waterfall').length
const decisions = (fixture: UnansweredFixture) =>
  fixture.agent.session.snapshotEvents().filter(event => event.type === 'approval/decided').map(event => event.data)

describe('a Forge approval on a Host launched for an organization', () => {
  it('takes the answer of a member and records who gave it', async () => {
    const fixture = await host()
    const page = await fixture.page(ANNA)
    const outcome = fixture.ask()
    await vi.waitFor(() => { expect(shown(page)).toBe(1) })
    // The page learns the question, not how the Host records the answer.
    expect(Object.keys(page.frames[0]?.request ?? {}).sort()).toEqual(['callId', 'reason', 'toolName'])
    expect(await page.answer()).toMatchObject({ ok: true })
    expect(await outcome).toBe('allowed-once')
    expect(decisions(fixture)).toEqual([{ id: expect.any(String), outcome: 'allowed-once', decidedBy: ANNA }])
  })

  it('waits while no page is open, and shows the request to whoever comes', async () => {
    const fixture = await host()
    const outcome = fixture.ask()
    await vi.waitFor(() => { expect(fixture.waiting()).toEqual(['approval/request']) })
    const first = await fixture.page(ANNA)
    await vi.waitFor(() => { expect(shown(first)).toBe(1) })
    await first.close()
    expect(fixture.waiting()).toEqual(['approval/request'])
    const second = await fixture.page(BORIS)
    await vi.waitFor(() => { expect(shown(second)).toBe(1) })
    await second.answer({ kind: 'result', value: 'rejected' })
    expect(await outcome).toBe('rejected')
    expect(decisions(fixture)).toMatchObject([{ outcome: 'rejected', decidedBy: BORIS }])
  })

  it.each([
    ['a value that is no answer', { yes: true }, 'unavailable'],
    ['cancel', 'cancelled', 'cancelled'],
  ])('records who ended it with %s', async (_name, value, outcome) => {
    const fixture = await host()
    const page = await fixture.page(ANNA)
    const asked = fixture.ask()
    await vi.waitFor(() => { expect(shown(page)).toBe(1) })
    await page.answer({ kind: 'result', value })
    expect(await asked).toBe(outcome)
    expect(decisions(fixture)).toEqual([{ id: expect.any(String), outcome, decidedBy: ANNA }])
  })

  it('is shown on an open page once its person gets access, and only once', async () => {
    const fixture = await host()
    fixture.admitted.delete('anna')
    const [anna, boris, stranger] = [await fixture.page(ANNA), await fixture.page(BORIS), await fixture.page({ kind: 'test-member', name: 'stranger' })]
    const outcome = fixture.ask()
    await vi.waitFor(() => { expect(shown(boris)).toBe(1) })
    expect(shown(anna)).toBe(0)
    // The change is announced before it is complete, as a policy may do.
    fixture.ctx.remoteAccess.invalidate()
    fixture.admitted.add('anna')
    await vi.waitFor(() => { expect(shown(anna)).toBe(1) })
    fixture.ctx.remoteAccess.invalidate()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    await anna.answer()
    expect(await outcome).toBe('allowed-once')
    await vi.waitFor(() => { expect(boris.frames.at(-1)?.type).toBe('cancel') })
    expect([shown(anna), shown(boris), stranger.frames]).toEqual([1, 1, []])
    expect(decisions(fixture)).toMatchObject([{ decidedBy: ANNA }])
  })

  it.each([
    ['a member', ANNA],
    ['the owner', { kind: 'owner' } as const],
  ])('does not come back after a change of access to the page of %s that passed it on', async (_name, principal) => {
    const fixture = await host()
    const [anna, boris] = [await fixture.page(principal), await fixture.page(BORIS)]
    const outcome = fixture.ask()
    await vi.waitFor(() => { expect([shown(anna), shown(boris)]).toEqual([1, 1]) })
    await anna.answer({ kind: 'next' })
    fixture.ctx.remoteAccess.invalidate()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    await boris.answer()
    expect(await outcome).toBe('allowed-once')
    expect(shown(anna)).toBe(1)
  })

  it('ends with its own time limit, and a later yes changes nothing', async () => {
    const fixture = await host()
    const page = await fixture.page(ANNA)
    const limit = new AbortController()
    const outcome = fixture.ask({ signal: limit.signal })
    await vi.waitFor(() => { expect(shown(page)).toBe(1) })
    limit.abort()
    expect(await outcome).toBe('cancelled')
    await page.answer()
    expect(fixture.waiting()).toEqual([])
    expect(decisions(fixture)).toEqual([{ id: expect.any(String), outcome: 'cancelled' }])
  })

  it('takes one answer only', async () => {
    const fixture = await host()
    const [anna, boris] = [await fixture.page(ANNA), await fixture.page(BORIS)]
    const outcome = fixture.ask()
    await vi.waitFor(() => { expect([shown(anna), shown(boris)]).toEqual([1, 1]) })
    await anna.answer({ kind: 'result', value: 'rejected' })
    await boris.answer()
    expect(await outcome).toBe('rejected')
    expect(decisions(fixture)).toHaveLength(1)
    await vi.waitFor(() => { expect(boris.frames.at(-1)?.type).toBe('cancel') })
  })

  it('is neither shown to nor answered by somebody who may not use the Session', async () => {
    for (const [session, name] of [['unanswered', 'stranger'], ['another-session', 'anna']] as const) {
      const fixture = await host(session)
      const page = await fixture.page({ kind: 'test-member', name })
      const limit = new AbortController()
      const outcome = fixture.ask({ signal: limit.signal })
      await vi.waitFor(() => { expect(fixture.waiting()).toHaveLength(1) })
      expect(shown(page)).toBe(0)
      expect(await page.answer()).toMatchObject({ ok: true })
      expect(fixture.waiting()).toHaveLength(1)
      limit.abort()
      expect(await outcome).toBe('cancelled')
    }
  })

  it.each([
    ['has no access at all', 'stranger'],
    ['may only read the Session', 'reader'],
    ['may answer in another Session only', 'neighbour'],
  ])('is not shown to a page that connects later when its person %s', async (_name, name) => {
    const fixture = await host()
    const outcome = fixture.ask()
    await vi.waitFor(() => { expect(fixture.waiting()).toEqual(['approval/request']) })
    const refused = await fixture.page({ kind: 'test-member', name })
    const allowed = await fixture.page(ANNA)
    await vi.waitFor(() => { expect(shown(allowed)).toBe(1) })
    await allowed.answer()
    expect(await outcome).toBe('allowed-once')
    // Read after the end of the request, so a card on its way to the refused page has arrived by now.
    expect(refused.frames).toEqual([])
    expect(decisions(fixture)).toMatchObject([{ decidedBy: ANNA }])
  })

  it('asks access control again each time the same person connects', async () => {
    const fixture = await host()
    const outcome = fixture.ask()
    await vi.waitFor(() => { expect(fixture.waiting()).toEqual(['approval/request']) })
    const before = await fixture.page(ANNA)
    await vi.waitFor(() => { expect(shown(before)).toBe(1) })
    await before.close()
    fixture.admitted.delete('anna')
    const without = await fixture.page(ANNA)
    fixture.admitted.add('anna')
    const again = await fixture.page(ANNA)
    await vi.waitFor(() => { expect(shown(again)).toBe(1) })
    await again.answer()
    expect(await outcome).toBe('allowed-once')
    expect(without.frames).toEqual([])
  })

  it('refuses the answer of somebody who lost the Session after the request was shown', async () => {
    const fixture = await host()
    const [anna, boris] = [await fixture.page(ANNA), await fixture.page(BORIS)]
    const outcome = fixture.ask()
    await vi.waitFor(() => { expect([shown(anna), shown(boris)]).toEqual([1, 1]) })
    fixture.admitted.delete('anna')
    expect(await anna.answer()).toMatchObject({ ok: false, error: { code: 'gateway/invocation-unavailable' } })
    expect(fixture.waiting()).toHaveLength(1)
    await boris.answer()
    expect(await outcome).toBe('allowed-once')
    expect(decisions(fixture)).toMatchObject([{ decidedBy: BORIS }])
  })

  it('refuses an answer sent for the page of another person', async () => {
    const fixture = await host()
    const [anna, stranger] = [await fixture.page(ANNA), await fixture.page({ kind: 'test-member', name: 'stranger' })]
    const outcome = fixture.ask()
    await vi.waitFor(() => { expect(shown(anna)).toBe(1) })
    const eventId = anna.frames[0]?.eventId
    expect(await stranger.answer(undefined, eventId)).toMatchObject({ ok: false })
    expect(await stranger.answer(undefined, eventId, anna.clientId)).toMatchObject({ ok: false })
    expect(fixture.waiting()).toHaveLength(1)
    await anna.answer()
    expect(await outcome).toBe('allowed-once')
  })

  it.each([
    ['passes the request on', { kind: 'next' }],
    ['fails', { kind: 'rejected', error: { name: 'Error', message: 'broken page' } }],
  ])('stays open for the others when one page %s', async (_name, reply) => {
    const fixture = await host()
    const [anna, boris] = [await fixture.page(ANNA), await fixture.page(BORIS)]
    const outcome = fixture.ask()
    await vi.waitFor(() => { expect([shown(anna), shown(boris)]).toEqual([1, 1]) })
    await anna.answer(reply)
    await boris.answer(reply)
    expect(fixture.waiting()).toHaveLength(1)
    const again = await fixture.page(ANNA)
    await vi.waitFor(() => { expect(shown(again)).toBe(1) })
    await again.answer()
    expect(await outcome).toBe('allowed-once')
  })
})

describe('every other approval on that Host', () => {
  it.each([
    ['another tool that asks for the same right', { toolName: 'bash' }],
    ['a Forge call that a permission hook stops, not the plugin', { membersMayAnswer: undefined }],
    ['a request that brings the action itself', { toolName: 'bash', membersMayAnswer: undefined, answerAction: MEMBER_ANSWER_ACTION }],
  ])('ends unanswered: %s', async (_name, request) => {
    const fixture = await host()
    const page = await fixture.page(ANNA)
    expect(await fixture.ask(request as never)).toBe('unavailable')
    expect(shown(page)).toBe(0)
    expect(fixture.waiting()).toEqual([])
    expect(decisions(fixture)).toEqual([{ id: expect.any(String), outcome: 'unavailable' }])
  })

  it('is not shown after a change of access either', async () => {
    const fixture = await host()
    const owner = await fixture.page({ kind: 'owner' })
    const page = await fixture.page(ANNA)
    const outcome = fixture.ask({ toolName: 'bash' })
    await vi.waitFor(() => { expect(shown(owner)).toBe(1) })
    fixture.ctx.remoteAccess.invalidate()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    await owner.answer()
    expect(await outcome).toBe('allowed-once')
    expect(page.frames).toEqual([])
  })

  it('ends a tool call that needs an approval, and a question, with a member connected', async () => {
    const fixture = await host()
    const page = await fixture.page(ANNA)
    expect((await fixture.approvalCall()).isError).toBe(true)
    expect((await fixture.questionCall()).isError).toBe(true)
    expect(fixture.body).not.toHaveBeenCalled()
    expect(shown(page)).toBe(0)
  })
})
