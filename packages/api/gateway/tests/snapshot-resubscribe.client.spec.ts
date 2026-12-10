import { describe, expect, it, vi } from 'vitest'
import { RemoteSnapshotStream, resubscribeBackoff, type RemoteStream } from '../src/client/index.ts'

type Frame = { readonly type: 'baseline'; readonly n: number } | { readonly type: 'delta'; readonly n: number }

/** One logical stream: frames pushed by the test, or a terminal failure. */
class FakeStream {
  private readonly frames: Frame[] = []
  private wake: (() => void) | undefined
  private done = false
  private failure: Error | undefined
  disposed = 0

  push(frame: Frame): void {
    this.frames.push(frame)
    this.wake?.()
  }

  fail(error: Error): void {
    this.failure = error
    this.wake?.()
  }

  restart(): void {}

  async dispose(): Promise<void> {
    this.disposed++
    this.done = true
    this.wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<{ generation: number; value: Frame; signal: AbortSignal; accept: () => void }> {
    while (!this.done) {
      if (this.failure !== undefined) throw this.failure
      const value = this.frames.shift()
      if (value !== undefined) {
        yield { generation: 1, value, signal: new AbortController().signal, accept: () => {} }
        continue
      }
      await new Promise<void>((resolve) => { this.wake = resolve })
    }
  }
}

function harness(delayMs?: (error: unknown, attempt: number) => number | undefined, healthyMs?: number) {
  const streams: FakeStream[] = [new FakeStream()]
  const events: string[] = []
  const reopen = vi.fn(() => {
    const next = new FakeStream()
    streams.push(next)
    return next as unknown as RemoteStream<Frame>
  })
  const control = new RemoteSnapshotStream<Frame, Frame>(streams[0] as unknown as RemoteStream<Frame>, {
    name: 'test stream',
    isSnapshot: (frame): frame is Frame => frame.type === 'baseline',
    replace: (frame) => { events.push(`baseline ${frame.n}`) },
    update: (frame) => { events.push(`delta ${frame.n}`) },
    failed: (error) => { events.push(`failed ${(error as Error).message}`) },
    ...(delayMs === undefined ? {} : { resubscribe: { reopen, delayMs, ...(healthyMs === undefined ? {} : { healthyMs }) } }),
  })
  control.start()
  return { control, streams, events, reopen, last: () => streams[streams.length - 1] as FakeStream }
}

describe('RemoteSnapshotStream resubscribe', () => {
  it('without resubscribe, a terminal failure still ends the stream for good', async () => {
    const h = harness()
    h.last().push({ type: 'baseline', n: 1 })
    await vi.waitFor(() => { expect(h.events).toEqual(['baseline 1']) })
    h.last().fail(new Error('refused'))
    await vi.waitFor(() => { expect(h.events).toEqual(['baseline 1', 'failed refused']) })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(h.reopen).not.toHaveBeenCalled()
    await h.control.dispose()
  })

  it('publishes the failure, waits, opens a fresh stream, and recovers from its opening snapshot only', async () => {
    const delays: number[] = []
    const h = harness((_error, attempt) => { delays.push(attempt); return 1 })
    h.last().push({ type: 'baseline', n: 1 })
    await vi.waitFor(() => { expect(h.events).toEqual(['baseline 1']) })
    h.last().fail(new Error('host restarted'))
    await vi.waitFor(() => { expect(h.reopen).toHaveBeenCalledOnce() })
    expect(h.events).toEqual(['baseline 1', 'failed host restarted'])
    h.last().push({ type: 'baseline', n: 2 })
    h.last().push({ type: 'delta', n: 3 })
    await vi.waitFor(() => { expect(h.events).toEqual(['baseline 1', 'failed host restarted', 'baseline 2', 'delta 3']) })
    expect(delays).toEqual([1])
    await h.control.dispose()
  })

  it('a Host that sends a baseline and fails at once keeps the backoff growing instead of resetting it', async () => {
    const backoff = resubscribeBackoff({ baseMs: 2, maxMs: 1_000_000, random: () => 0.5 })
    const attempts: number[] = []
    const delays: number[] = []
    // Default healthyMs (10 s): none of these generations lives that long.
    const h = harness((_error, attempt) => {
      attempts.push(attempt)
      const delay = backoff(attempt)
      delays.push(delay)
      return delay
    })
    for (let n = 1; n <= 5; n++) {
      h.last().push({ type: 'baseline', n })
      await vi.waitFor(() => { expect(h.events.at(-1)).toBe(`baseline ${n}`) })
      h.last().fail(new Error(`refused after baseline ${n}`))
      await vi.waitFor(() => { expect(h.reopen).toHaveBeenCalledTimes(n) })
    }
    expect(attempts).toEqual([1, 2, 3, 4, 5])
    expect(delays).toEqual([2, 4, 8, 16, 32])
    await h.control.dispose()
  })

  it('counts a generation as recovered only after it stayed up for healthyMs past its baseline', async () => {
    const attempts: number[] = []
    const h = harness((_error, attempt) => { attempts.push(attempt); return 1 }, 300)
    h.last().fail(new Error('a'))
    await vi.waitFor(() => { expect(h.reopen).toHaveBeenCalledTimes(1) })
    h.last().fail(new Error('b'))
    await vi.waitFor(() => { expect(h.reopen).toHaveBeenCalledTimes(2) })
    // A baseline, then a failure well inside healthyMs: still the same outage.
    h.last().push({ type: 'baseline', n: 1 })
    await vi.waitFor(() => { expect(h.events.at(-1)).toBe('baseline 1') })
    h.last().fail(new Error('c'))
    await vi.waitFor(() => { expect(h.reopen).toHaveBeenCalledTimes(3) })
    // A baseline, then healthy past healthyMs: the next failure starts a new outage at attempt 1.
    h.last().push({ type: 'baseline', n: 2 })
    await vi.waitFor(() => { expect(h.events.at(-1)).toBe('baseline 2') })
    await new Promise(resolve => setTimeout(resolve, 450))
    h.last().fail(new Error('d'))
    await vi.waitFor(() => { expect(h.reopen).toHaveBeenCalledTimes(4) })
    expect(attempts).toEqual([1, 2, 3, 1])
    await h.control.dispose()
  })

  it('forgets an earlier healthy generation: a Host that then refuses before any baseline keeps the backoff growing', async () => {
    const attempts: number[] = []
    const h = harness((_error, attempt) => { attempts.push(attempt); return 1 }, 300)
    // One healthy generation (baseline, then up past healthyMs) ends in a failure: attempt 1.
    h.last().push({ type: 'baseline', n: 1 })
    await vi.waitFor(() => { expect(h.events.at(-1)).toBe('baseline 1') })
    await new Promise(resolve => setTimeout(resolve, 450))
    h.last().fail(new Error('host restarted'))
    await vi.waitFor(() => { expect(h.reopen).toHaveBeenCalledTimes(1) })
    // Every reopened generation is refused before its opening snapshot. That earlier baseline is
    // not evidence of recovery for these generations, so the count must keep growing; reusing its
    // timestamp would reset it to 1 each time and re-follow the Host at the base delay forever.
    for (let n = 2; n <= 5; n++) {
      h.last().fail(new Error(`refused ${n}`))
      await vi.waitFor(() => { expect(h.reopen).toHaveBeenCalledTimes(n) })
    }
    expect(attempts).toEqual([1, 2, 3, 4, 5])
    await h.control.dispose()
  })

  it('stays failed when delayMs declines', async () => {
    const h = harness(() => undefined)
    h.last().fail(new Error('owner'))
    await vi.waitFor(() => { expect(h.events).toEqual(['failed owner']) })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(h.reopen).not.toHaveBeenCalled()
    await h.control.dispose()
  })

  it('a disposal during the backoff wait cancels the reopen and resolves promptly', async () => {
    const h = harness(() => 60_000)
    h.last().fail(new Error('down'))
    await vi.waitFor(() => { expect(h.events).toEqual(['failed down']) })
    const started = Date.now()
    await h.control.dispose()
    expect(Date.now() - started).toBeLessThan(1000)
    expect(h.reopen).not.toHaveBeenCalled()
  })
})

describe('resubscribeBackoff', () => {
  it('doubles from the base, never exceeds the cap, and jitters within ±20%', () => {
    const mid = resubscribeBackoff({ baseMs: 1000, maxMs: 30_000, random: () => 0.5 })
    expect([1, 2, 3, 4, 5, 6, 7, 50].map(mid)).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000])
    const low = resubscribeBackoff({ random: () => 0 })
    const high = resubscribeBackoff({ random: () => 0.999_999 })
    expect(low(1)).toBe(800)
    expect(high(1)).toBe(1200)
    for (let attempt = 1; attempt < 64; attempt++) expect(high(attempt)).toBeLessThanOrEqual(30_000)
    // Never a tight loop: the first delay is already the base, even for a nonsense attempt number.
    expect(low(0)).toBe(800)
  })
})
