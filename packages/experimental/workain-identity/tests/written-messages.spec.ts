/** The Host-only projection behind "a message counts once"; what counts as written is tested in last-seen.spec.ts. */
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import * as identityPlugin from '../src/index.ts'
import { firstSeqsProjection } from '../src/written-messages.ts'
import { ANNA, at, clock, DAY, home, host, T0 } from './host.ts'

const KEY = 'workainIdentityMessages'
const message = () => createUserMessage({
  content: [{ type: 'text', text: 'secret text' }],
  source: { kind: 'user', rpcId: 'r', principal: { kind: 'tenant', tenantId: '3', subjectId: '7', roles: ['tenant-member'], displayName: 'anna-secret-name' } } as never,
})
const spliced = (seq: number, ...ids: string[]) =>
  ({ type: 'agent/inbox/spliced', seq, data: { target: 'next-turn', start: 0, inserted: ids.map(id => ({ id })) } }) as unknown as SessionEvent
const fold = (events: SessionEvent[], from = firstSeqsProjection.init()) => events.reduce(firstSeqsProjection.apply, from)
/** What a state holds, in log order. */
const pairs = (state: ReturnType<typeof fold>) => Object.values(state).flat().sort(([, a], [, b]) => a - b)

describe('the projection of first appearances', () => {
  it('keeps the first event of each id, for queued and taken messages, and the same state for every other event', () => {
    const taken = { type: 'user/message', seq: 3, data: { id: 'c' } } as unknown as SessionEvent
    const state = fold([spliced(0, 'a'), spliced(1), spliced(2, 'a', 'b'), taken, spliced(4, 'c', '__proto__')])
    expect(pairs(state)).toEqual([['a', 0], ['b', 2], ['c', 3], ['__proto__', 4]])
    for (const event of [spliced(5, 'a'), spliced(6), { type: 'turn/start', seq: 7, data: { turn: 1 } } as unknown as SessionEvent]) {
      expect(firstSeqsProjection.apply(state, event)).toBe(state)
    }
  })

  it('reaches the same state from a stored one, and never changes the state it was given', () => {
    const events = [spliced(0, 'a'), spliced(1, 'b'), spliced(2, 'a', 'c')]
    const half = fold(events.slice(0, 2))
    const restored = firstSeqsProjection.stateSchema.parse(JSON.parse(JSON.stringify(half)))
    expect(fold(events.slice(2), restored)).toEqual(fold(events))
    expect(pairs(half)).toEqual([['a', 0], ['b', 1]])
  })

  it('keeps ids apart that share a bucket', () => {
    const ids = Array.from({ length: 1000 }, (_, index) => `message-${index}`)
    const state = fold(ids.map((id, seq) => spliced(seq, id)))
    expect(pairs(state)).toEqual(ids.map((id, seq) => [id, seq]))
    expect(Object.keys(state).length).toBeLessThanOrEqual(256)
  })

  it('puts ids and event numbers in the checkpoint only, and nothing in what clients get', async () => {
    const { ctx, session } = await host(home().dir)
    const { session: log, inbox } = session('s')
    const queued = message()
    inbox.append('next-turn', queued)
    const row = ctx.sessionProjections.checkpoint(log)[KEY]!
    expect(row).toMatchObject({ ver: 1, seq: 0 })
    expect(Object.values(row.val as object)).toEqual([[[queued.id, 0]]])
    expect(Object.keys(ctx.sessionProjections.snapshot(log).values)).toEqual(['inbox'])
  })

  it('still knows a message after a restart that starts from the checkpoint', async () => {
    const files = home()
    const first = await host(files.dir)
    const before = first.session('s')
    const queued = message()
    before.inbox.append('next-turn', queued)
    const rows = JSON.parse(JSON.stringify(first.ctx.sessionProjections.checkpoint(before.session)))
    clock(T0 + 8 * DAY)
    const { ctx, identity, session } = await host(files.dir)
    const { session: log, inbox } = session('s', before.session)
    const events = before.session.snapshotEvents()
    ctx.sessionProjections.hydrate(log, rows, events, SessionLogOffset(0))
    inbox.remove(queued.id)
    inbox.append('next-step', queued)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * 1000)
    inbox.append('next-turn', message())
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 8 * DAY) * 1000)
  })
})

describe('without sessionProjections', () => {
  it('requests are admitted and recorded all the same', async () => {
    const files = home()
    const ctx = new Context()
    const registerPrincipalResolver = vi.fn((_resolver: (request: unknown) => unknown) => () => {})
    ctx.provide('connection', { registerPrincipalResolver } as never)
    await ctx.plugin(identityPlugin, { keyFile: join(files.dir, 'identity.key') })
    const [resolver] = registerPrincipalResolver.mock.calls[0]!
    expect(resolver({ headers: {} })).toEqual({ rejection: 401 })
    expect(resolver({ headers: { 'x-workain-assertion': at('member', T0) } })).toMatchObject({ peerKey: '3:7:member' })
    expect(ctx.get('workainIdentity')!.currentRole(ANNA)).toBe('tenant-member')
    await ctx.fiber.dispose()
  })
})
