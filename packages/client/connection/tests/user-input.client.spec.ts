/** What a served page reports about its last use, and that a page nobody touches reports nothing. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installConnection, type ConnectionHandle, type ConnectionInstallOptions } from '../src/client/index.ts'
import { USER_INPUT_AGE_HEADER, watchUserInput, type UserInputListenerOptions, type UserInputTarget } from '../src/client/user-input.ts'

afterEach(() => { vi.unstubAllGlobals() })

/** A window whose events can be trusted, which scripts cannot dispatch. */
class Page implements UserInputTarget {
  private readonly listeners = new Map<string, Set<(event: { readonly isTrusted: boolean }) => void>>()

  addEventListener(type: string, listener: (event: { readonly isTrusted: boolean }) => void, { signal }: UserInputListenerOptions): void {
    const listeners = this.listeners.get(type) ?? new Set()
    this.listeners.set(type, listeners.add(listener))
    signal.addEventListener('abort', () => { listeners.delete(listener) })
  }

  fire(type: string, isTrusted = true): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ isTrusted })
  }
}

describe('watchUserInput', () => {
  function watch() {
    const page = new Page()
    const time = { now: 1000, elapsed: 0 }
    const input = watchUserInput(page, new AbortController().signal, { now: () => time.now, elapsed: () => time.elapsed })
    return { page, time, input }
  }

  it.each(['pointerdown', 'keydown', 'wheel', 'touchstart'])('takes %s for use of the page, unless a script dispatched it', (type) => {
    const { page, input } = watch()
    expect(input()).toBeUndefined()
    page.fire(type, false)
    expect(input()).toBeUndefined()
    page.fire(type)
    expect(input()?.ageMs).toBe(0)
  })

  it('does not take a moving pointer or a page becoming visible for it', () => {
    const { page, input } = watch()
    for (const type of ['pointermove', 'visibilitychange', 'focus', 'scroll']) page.fire(type)
    expect(input()).toBeUndefined()
  })

  it('measures the age with the clock that moved further, so sleep or a corrected clock never makes it recent', () => {
    const { page, time, input } = watch()
    page.fire('keydown')
    Object.assign(time, { now: 9000, elapsed: 10 })
    expect(input()?.ageMs).toBe(8000)
    Object.assign(time, { now: 500, elapsed: 20.4 })
    expect(input()?.ageMs).toBe(20)
  })

  it('has nothing left once an input was reported, but keeps one made meanwhile', () => {
    const { page, input } = watch()
    page.fire('keydown')
    const first = input()!
    page.fire('keydown')
    first.reported()
    const second = input()!
    second.reported()
    expect(input()).toBeUndefined()
  })
})

describe('ctx.connection.rpc in a served page', () => {
  async function mount(options: ConnectionInstallOptions = {}, window?: object) {
    const page = new Page()
    vi.stubGlobal('window', window ?? page)
    const reports: (string | null)[] = []
    let status = 200
    const answer = (_path: string | URL, init: RequestInit): Promise<Response> => {
      reports.push(new Headers(init.headers).get(USER_INPUT_AGE_HEADER))
      const { rpcId } = JSON.parse(init.body as string) as { rpcId: string }
      return Promise.resolve(Response.json({ type: 'server-response', rpcId, result: { ok: true, value: null } }, { status }))
    }
    vi.stubGlobal('fetch', answer)
    const ctx = new Context()
    await ctx.plugin({ inject: [], apply: (inner: Context) => { installConnection(inner, options) } })
    const handle = ctx.get('connection') as ConnectionHandle | undefined
    if (handle === undefined) throw new Error('ctx.connection not provided')
    const { rpc } = handle
    return { ctx, page, reports, call: () => rpc.call('/api', 'session/list', {}), answerWith: (value: number) => { status = value } }
  }

  it('reports each input until one call succeeds, and never again', async () => {
    const { ctx, page, reports, call, answerWith } = await mount()
    await call()
    page.fire('pointerdown')
    answerWith(401)
    await expect(call()).rejects.toThrow('HTTP 401')
    answerWith(200)
    for (let i = 0; i < 3; i += 1) await call()
    expect(reports).toEqual([null, expect.stringMatching(/^\d+$/), expect.stringMatching(/^\d+$/), null, null])
    await ctx.fiber.dispose()
    page.fire('pointerdown')
    await call()
    expect(reports.at(-1)).toBeNull()
  })

  it('installs where window has no events, and reports nothing', async () => {
    const { reports, call } = await mount({}, { __ModuleLoader__: {} })
    await call()
    expect(reports).toEqual([null])
  })

  it('adds nothing to a transport the page brings itself, which may call another origin', async () => {
    const reports: (string | null)[] = []
    const { page, call } = await mount({ transport: { fetch: (_path, init) => {
      reports.push(new Headers(init.headers).get(USER_INPUT_AGE_HEADER))
      return Promise.reject(new Error('not sent'))
    } } })
    page.fire('keydown')
    await expect(call()).rejects.toThrow('not sent')
    expect(reports).toEqual([null])
  })
})
