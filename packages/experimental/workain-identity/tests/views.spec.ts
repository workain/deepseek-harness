import { describe, expect, it } from 'vitest'
import type { ViewAnswer, ViewObject } from '../src/view-check.ts'
import { viewKeyOf, viewOf, type ViewPrincipal } from '../src/view-principal.ts'
import { MAX_OPEN_SESSIONS, VIEW_MARGIN_MS, VIEW_TICK_MS, VIEW_YES_MS, Views } from '../src/views.ts'
import { at, home, host, T0 } from './host.ts'

const VIEW: ViewPrincipal = { kind: 'tenant-view', tenantId: '3', viewId: 'v_1', adminId: '7', personId: '8' }
const OTHER: ViewPrincipal = { ...VIEW, viewId: 'v_2' }
const session = (id: string): ViewObject => ({ kind: 'session', id })
const flush = () => new Promise<void>((resolve) => { setImmediate(resolve) })

/** Views with a clock and a harness-control that the test moves by hand. */
function rig(maxIdleMs = 1_000_000) {
  const state = {
    now: 0,
    ticking: 0,
    names: ['a', 'b'] as readonly string[],
    confirmBy: 3600,
    /** The answer to everything; `yes` answers as harness-control does for an open view. */
    answer: 'yes' as 'yes' | 'no' | undefined | ((object: ViewObject) => Promise<ViewAnswer>),
    asked: [] as string[],
    ended: [] as string[],
    changed: [] as string[],
  }
  let run = (): void => {}
  const views = new Views({
    check: (view, object) => {
      state.asked.push(`${view.viewId} ${object.kind} ${String(object.id)}`)
      if (typeof state.answer === 'function') return state.answer(object)
      return Promise.resolve(state.answer === 'yes' ? { seconds: 10, confirmBy: state.confirmBy, sessions: object.kind === 'session' ? [] : state.names } : state.answer)
    },
    end: (key) => { state.ended.push(key) },
    elapsed: () => state.now,
    every: (tick) => { run = tick; state.ticking += 1; return () => { state.ticking -= 1 } },
    maxIdleMs,
  })
  const off = views.onChange((view) => { state.changed.push(view.viewId) })
  /** Let time pass as on a Host: tick by tick, with the answers that arrive in between. */
  const pass = async (ms: number) => {
    for (const end = state.now + ms; state.now < end;) {
      state.now += VIEW_TICK_MS
      if (state.ticking > 0) run()
      await flush()
    }
  }
  return { state, views, pass, off }
}

describe('a yes', () => {
  it('opens what was asked for, and nothing else', async () => {
    const { state, views } = rig()
    expect(views.sessions(VIEW)).toBeUndefined()
    await views.confirm(VIEW, session('a'))
    expect(state.asked).toEqual(['v_1 list null', 'v_1 session a'])
    expect([...views.sessions(VIEW)!]).toEqual(['a', 'b'])
    expect([...views.opened(VIEW)]).toEqual(['a'])
    expect(views.searched(VIEW, 'text')).toBe(false)
    // Neither another view, nor the same view named with another admin or person.
    for (const other of [OTHER, { ...VIEW, adminId: '9' }, { ...VIEW, personId: '9' }]) {
      expect(views.sessions(other)).toBeUndefined()
      expect(views.opened(other).size).toBe(0)
      expect(views.searched(other, 'text')).toBe(false)
    }
  })

  it('is not asked for again while it is valid, nor twice at once', async () => {
    const { state, views } = rig()
    await Promise.all([views.confirm(VIEW, session('a')), views.confirm(VIEW, session('a'))])
    await views.confirm(VIEW, session('a'))
    await views.confirm(VIEW)
    expect(state.asked).toEqual(['v_1 list null', 'v_1 session a'])
  })

  it('covers one searched text, for its own time', async () => {
    const { state, views, pass } = rig()
    await views.confirm(VIEW, { kind: 'search', id: 'text' })
    expect(views.searched(VIEW, 'text')).toBe(true)
    expect(views.searched(VIEW, 'other')).toBe(false)
    await pass(VIEW_YES_MS)
    expect(views.searched(VIEW, 'text')).toBe(false)
    expect(views.sessions(VIEW)).toBeDefined()
    expect(state.asked.filter(question => question.includes('search'))).toHaveLength(1)
  })

  it('counts from when it was asked for, and ends early when harness-control says so', async () => {
    const { state, views } = rig()
    let release = (): void => {}
    state.answer = () => new Promise((resolve) => { release = () => { resolve({ seconds: 2, confirmBy: 1, sessions: [] }) } })
    const confirmed = views.confirm(VIEW)
    state.now = 1900
    release()
    await confirmed
    expect(views.sessions(VIEW)).toBeDefined()
    state.now = 2000
    expect(views.sessions(VIEW)).toBeUndefined()
  })
})

describe('an open view', () => {
  it('stays open for hours while harness-control says yes', async () => {
    const { state, views, pass } = rig()
    await views.confirm(VIEW, session('a'))
    await pass(60_000)
    expect(state.ended).toEqual([])
    expect([...views.opened(VIEW)]).toEqual(['a'])
    // Two questions about every three seconds.
    expect(state.asked.length).toBeLessThanOrEqual(2 + 2 * 20)
    expect(state.changed).toEqual(['v_1', 'v_1'])
  })

  it('tells when the list of its sessions changes', async () => {
    const { state, views, pass, off } = rig()
    await views.confirm(VIEW)
    state.names = ['a', 'c']
    await pass(4000)
    expect([...views.sessions(VIEW)!]).toEqual(['a', 'c'])
    expect(state.changed).toEqual(['v_1', 'v_1'])
    off()
    state.names = []
    await pass(4000)
    expect(state.changed).toHaveLength(2)
  })

  it('knows until when the admin must confirm, and tells when that moves', async () => {
    const { state, views, pass } = rig()
    expect(views.confirmBy(VIEW)).toBeUndefined()
    await views.confirm(VIEW)
    expect(views.confirmBy(VIEW)).toBe(3600)
    state.confirmBy = 7200
    await pass(4000)
    expect(views.confirmBy(VIEW)).toBe(7200)
    expect(state.changed).toEqual(['v_1', 'v_1'])
  })

  it('ends within 10 seconds when harness-control does not answer', async () => {
    const { state, views, pass } = rig()
    await views.confirm(VIEW, session('a'))
    state.answer = undefined
    await pass(VIEW_YES_MS - VIEW_MARGIN_MS - VIEW_TICK_MS)
    expect(state.ended).toEqual([])
    await pass(VIEW_TICK_MS)
    expect(state.ended).toEqual([viewKeyOf(VIEW)])
    expect(views.sessions(VIEW)).toBeUndefined()
    expect(views.opened(VIEW).size).toBe(0)
    expect(state.ticking).toBe(0)
    // And it opens again by itself when harness-control is back.
    state.answer = 'yes'
    await views.confirm(VIEW)
    expect(views.sessions(VIEW)).toBeDefined()
  })

  it.each([['the view', 'list'], ['an opened session', 'session']])('ends at the next question when harness-control refuses %s', async (_name, kind) => {
    const { state, views, pass } = rig()
    await views.confirm(VIEW, session('a'))
    await views.confirm(OTHER)
    state.answer = object => Promise.resolve(object.kind === kind && state.asked.at(-1)!.startsWith('v_1') ? 'no' : { seconds: 10, confirmBy: 1, sessions: ['a'] })
    await pass(3000)
    expect(state.ended).toEqual([viewKeyOf(VIEW)])
    expect(views.sessions(OTHER)).toBeDefined()
  })

  it('goes on when a session is refused that was not open', async () => {
    const { state, views } = rig()
    await views.confirm(VIEW, session('a'))
    state.answer = 'no'
    await views.confirm(VIEW, session('z'))
    await views.confirm(VIEW, { kind: 'search', id: 'z' })
    await views.confirm(OTHER)
    expect([...views.opened(VIEW)]).toEqual(['a'])
    expect(state.ended).toEqual([])
  })

  it('ends without any yes after 10 seconds, and without a request after the maximum', async () => {
    const never = rig()
    never.state.answer = undefined
    never.views.requested(VIEW)
    await never.pass(VIEW_YES_MS)
    expect(never.state.ended).toEqual([viewKeyOf(VIEW)])
    const idle = rig(20_000)
    idle.views.requested(VIEW)
    await idle.views.confirm(VIEW)
    await idle.pass(15_000)
    idle.views.requested(VIEW)
    await idle.pass(15_000)
    expect(idle.state.ended).toEqual([])
    await idle.pass(6000)
    expect(idle.state.ended).toEqual([viewKeyOf(VIEW)])
  })

  it('keeps a bounded number of sessions open', async () => {
    const { state, views } = rig()
    for (let index = 0; index < MAX_OPEN_SESSIONS; index += 1) await views.confirm(VIEW, session(`s${index}`))
    expect(state.ended).toEqual([])
    await views.confirm(VIEW, session('one more'))
    expect(state.ended).toEqual([viewKeyOf(VIEW)])
    expect(views.opened(VIEW).size).toBe(0)
  })

  it('renews many sessions in time, a few questions at once', async () => {
    const { state, views, pass } = rig()
    for (let index = 0; index < MAX_OPEN_SESSIONS; index += 1) await views.confirm(VIEW, session(`s${index}`))
    let most = 0
    for (let tick = 0; tick < 120; tick += 1) {
      const before = state.asked.length
      await pass(VIEW_TICK_MS)
      most = Math.max(most, state.asked.length - before)
    }
    expect(most).toBe(4)
    expect(state.ended).toEqual([])
    expect(views.opened(VIEW).size).toBe(MAX_OPEN_SESSIONS)
  })

  it('takes no answer that arrives after it ended or after the Host stopped', async () => {
    const { state, views } = rig()
    let release = (): void => {}
    state.answer = () => new Promise((resolve) => { release = () => { resolve({ seconds: 10, confirmBy: 1, sessions: ['a'] }) } })
    const confirmed = views.confirm(VIEW)
    views.dispose()
    release()
    await confirmed
    expect(views.sessions(VIEW)).toBeUndefined()
    expect(state.ticking).toBe(0)
    views.dispose()
  })
})

describe('the plugin', () => {
  const view = { id: 'v_1', person: 8, expires: T0 + 3600 }
  const hcUrl = 'http://127.0.0.1:1'

  it('admits a view as a caller of its own, and notes nothing about either person', async () => {
    const { dir } = home()
    const { request, identity, ended } = await host(dir, { hcUrl })
    const admin = request(at('admin', T0))
    const before = identity.lastSeenAtMs({ tenantId: '3', subjectId: '7' })
    const answer = request(at('view-as', T0 + 3, { view }))
    expect(answer).toEqual({ principal: VIEW, peerKey: viewKeyOf(VIEW) })
    expect('peerKey' in admin && 'peerKey' in answer && admin.peerKey !== answer.peerKey).toBe(true)
    expect(identity.currentRole({ tenantId: '3', subjectId: '7' })).toBe('tenant-admin')
    expect(identity.currentRole({ tenantId: '3', subjectId: '8' })).toBeUndefined()
    expect(identity.lastSeenAtMs({ tenantId: '3', subjectId: '7' })).toBe(before)
    expect(viewOf(VIEW)).toBe(VIEW)
    expect(viewOf({ kind: 'owner' })).toBeUndefined()
    expect(ended).toEqual([])
  })

  it('admits none when it cannot ask harness-control', async () => {
    const { dir } = home()
    for (const config of [{}, { hcUrl: '' }]) {
      const { request, ctx } = await host(dir, config)
      expect(request(at('view-as', T0, { view }))).toEqual({ rejection: 401 })
      expect(ctx.get('workainViews')).toBeUndefined()
    }
  })

  it.each([
    ['the role without a view', { view: undefined }],
    ['a view with another role', { role: 'admin' }],
    ['a request of the gateway itself', { ephemeral: true }],
    ['an id that is not one', { view: { ...view, id: 'a b' } }],
    ['no person', { view: { id: 'v_1', expires: 1 } }],
    ['an unknown field', { view: { ...view, more: 1 } }],
  ])('refuses %s', async (_name, change) => {
    const { dir } = home()
    const { request } = await host(dir, { hcUrl })
    expect(request(at('view-as', T0, { view, ...change }))).toEqual({ rejection: 401 })
  })

  it('ends only the connections of that view when harness-control cannot be reached', async () => {
    const { dir } = home()
    const { request, ended, ctx, logged } = await host(dir, { hcUrl })
    request(at('admin', T0))
    request(at('view-as', T0, { view }))
    await ctx.workainViews.confirm(VIEW)
    expect(ctx.workainViews.sessions(VIEW)).toBeUndefined()
    expect(logged.some(line => line.includes('no yes for a view'))).toBe(true)
    await expect.poll(() => ended, { timeout: 12_000 }).toEqual([{ peerKey: viewKeyOf(VIEW), transfers: 'end' }])
  })
})
