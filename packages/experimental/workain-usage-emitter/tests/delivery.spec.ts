import { createHash, createHmac } from 'node:crypto'
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseHostKey } from '@deepseek-ai/dsh-workain-identity'
import { BACKOFF_MAX_MS, BACKOFF_MIN_MS, UsageSender } from '../src/sender.ts'
import { HOST_AUTH_HEADER, signUsageRequest } from '../src/signer.ts'
import { Spool } from '../src/spool.ts'

/** The workain-identity gateway vector key (bytes 0..31), org 3, generation 2. */
const KEY_FILE = '{"v":1,"ws":3,"hgen":2,"key":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"}'
const KEY = parseHostKey(KEY_FILE)

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'usage-spool-'))
  dirs.push(dir)
  return dir
}

const LIMITS = { maxRecords: 1000, maxAgeMs: 7 * 86_400_000, segmentRecords: 500 }

function rec(id: string): { turn_id: string } {
  return { turn_id: id }
}

describe('signUsageRequest', () => {
  it('signs the contract message with the launch key', () => {
    const body = '{"v":"usage-turns/1","records":[]}'
    const header = signUsageRequest(KEY, body, 1765000000.9)
    const digest = createHash('sha256').update(body).digest('hex')
    const mac = createHmac('sha256', Buffer.from(Array.from({ length: 32 }, (_, i) => i)))
      .update(`workain-usage-ingest/v1\n3\n2\n1765000000\n${digest}`, 'ascii')
      .digest('base64url')
    expect(header).toBe(`v1.3.2.1765000000.${mac}`)
    expect(header).not.toContain('=')
  })

  it('matches the hc gateway test vector (harness-control#2374 usage_api.sign)', () => {
    const key = parseHostKey(`{"v":1,"ws":7,"hgen":3,"key":"${Buffer.alloc(32, 1).toString('base64url')}"}`)
    expect(signUsageRequest(key, '{"v":"usage-turns/1","records":[]}', 1765274400))
      .toBe('v1.7.3.1765274400.joNqNNbbxs9O-ENKDe6-vsBbRiYsUi0LJrBzUz9Ig8s')
  })

  it('writes the organization as a canonical integer even when the key file pads it', () => {
    const padded = parseHostKey(KEY_FILE.replace('"ws":3', '"ws":"003"'))
    expect(signUsageRequest(padded, '{}', 1)).toBe(signUsageRequest(KEY, '{}', 1))
  })

  it('changes with any byte of the body', () => {
    expect(signUsageRequest(KEY, '{"a":1}', 1)).not.toBe(signUsageRequest(KEY, '{"a":2}', 1))
  })
})

describe('Spool', () => {
  it('segments, survives a reopen in order, and splits', () => {
    const dir = tempDir()
    const spool = new Spool(dir, { ...LIMITS, segmentRecords: 2 })
    spool.append([rec('a'), rec('b'), rec('c')], 1000)
    expect(spool.size).toBe(3)
    const reopened = new Spool(dir, { ...LIMITS, segmentRecords: 2 })
    expect(reopened.size).toBe(3)
    const first = reopened.oldest()
    expect(first && reopened.lines(first).map(l => JSON.parse(l).turn_id)).toEqual(['a', 'b'])
    reopened.split(first!)
    expect(reopened.lines(reopened.oldest()!).map(l => JSON.parse(l).turn_id)).toEqual(['a'])
    expect(reopened.size).toBe(3)
  })

  it('merges small head segments up to a batch, but never the halves of a split', () => {
    const spool = new Spool(tempDir(), { ...LIMITS, segmentRecords: 3 })
    spool.append([rec('a')], 1000)
    spool.append([rec('b')], 2000)
    spool.append([rec('c')], 3000)
    spool.append([rec('d')], 4000)
    spool.compactHead()
    // oxlint-disable-next-line typescript/no-non-null-assertion -- non-empty
    expect(spool.lines(spool.oldest()!).map(l => JSON.parse(l).turn_id)).toEqual(['a', 'b', 'c'])
    expect(spool.size).toBe(4)
    // oxlint-disable-next-line typescript/no-non-null-assertion -- non-empty
    spool.split(spool.oldest()!)
    spool.compactHead()
    // oxlint-disable-next-line typescript/no-non-null-assertion -- non-empty
    expect(spool.lines(spool.oldest()!).map(l => JSON.parse(l).turn_id)).toEqual(['a', 'b'])
  })

  it('adopts segments in numeric order across a restart', () => {
    const dir = tempDir()
    writeFileSync(join(dir, '000000000001000-10.jsonl'), '{"turn_id":"second"}\n')
    writeFileSync(join(dir, '000000000001000-9.jsonl'), '{"turn_id":"first"}\n')
    const spool = new Spool(dir, LIMITS)
    // oxlint-disable-next-line typescript/no-non-null-assertion -- non-empty
    expect(spool.lines(spool.oldest()!).map(l => JSON.parse(l).turn_id)).toEqual(['first'])
  })

  it('tightens an existing spool directory to the owner', () => {
    const dir = tempDir()
    chmodSync(dir, 0o755)
    new Spool(dir, LIMITS)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('drops the oldest records past the count and age bounds', () => {
    const spool = new Spool(tempDir(), { maxRecords: 3, maxAgeMs: 10_000, segmentRecords: 2 })
    spool.append([rec('a'), rec('b')], 1000)
    spool.append([rec('c'), rec('d')], 2000)
    expect(spool.enforce(2000)).toBe(2)
    expect(spool.size).toBe(2)
    expect(spool.enforce(2000 + 10_001)).toBe(2)
    expect(spool.size).toBe(0)
  })

  it('ignores a temp file left by an interrupted write', () => {
    const dir = tempDir()
    writeFileSync(join(dir, '000000000001000-1.jsonl.99.tmp'), '{"turn_id":"x"}\n')
    expect(new Spool(dir, LIMITS).size).toBe(0)
    expect(readdirSync(dir)).toEqual([])
  })
})

interface Call { url: string; headers: Record<string, string>; body: string }

function harness(answers: ((call: Call) => Response | Promise<Response>)[], opts: { readKey?: () => typeof KEY } = {}) {
  const spool = new Spool(tempDir(), LIMITS)
  const calls: Call[] = []
  const warnings: string[] = []
  let now = 1_765_000_000_000
  const sender = new UsageSender({
    baseUrl: 'http://127.0.0.1:8000/',
    spool,
    readKey: opts.readKey ?? (() => KEY),
    fetch: async (input, init) => {
      const call = { url: String(input), headers: init?.headers as Record<string, string>, body: String(init?.body) }
      calls.push(call)
      const answer = answers.shift()
      if (answer === undefined) throw new Error('unexpected request')
      return answer(call)
    },
    now: () => now,
    random: () => 1,
    requestTimeoutMs: 1000,
    logger: { info: () => {}, warn: m => warnings.push(m) },
  })
  return { spool, sender, calls, warnings, advance: (ms: number) => { now += ms }, nowMs: () => now }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const signal = new AbortController().signal

describe('UsageSender', () => {
  it('posts a signed batch and clears what hc settled', async () => {
    const h = harness([() => json(200, { accepted: ['a'], duplicates: ['b'], rejected: [{ turn_id: 'c', code: 'invalid', message: 'x' }] })])
    h.spool.append([rec('a'), rec('b'), rec('c')], h.nowMs())
    await h.sender.pump(signal)
    expect(h.calls).toHaveLength(1)
    const [call] = h.calls
    expect(call?.url).toBe('http://127.0.0.1:8000/api/internal/usage/turns')
    expect(JSON.parse(call?.body ?? '')).toEqual({ v: 'usage-turns/1', records: [rec('a'), rec('b'), rec('c')] })
    expect(call?.headers[HOST_AUTH_HEADER]).toBe(signUsageRequest(KEY, call?.body ?? '', h.nowMs() / 1000))
    expect(h.spool.size).toBe(0)
    expect(h.warnings.join()).toContain('rejected 1')
  })

  it('keeps a path prefix of the hc base URL', async () => {
    const spool = new Spool(tempDir(), LIMITS)
    const urls: string[] = []
    const sender = new UsageSender({
      baseUrl: 'http://127.0.0.1:8500/hc/',
      spool,
      readKey: () => KEY,
      fetch: async (input) => { urls.push(String(input)); return json(200, { accepted: ['a'] }) },
      now: () => 1_765_000_000_000,
      random: () => 1,
      requestTimeoutMs: 1000,
      logger: { info: () => {}, warn: () => {} },
    })
    spool.append([rec('a')], 1_765_000_000_000)
    await sender.pump(signal)
    expect(urls).toEqual(['http://127.0.0.1:8500/hc/api/internal/usage/turns'])
  })

  it('drains a backlog of small segments in one request', async () => {
    const h = harness([() => json(200, { accepted: ['a', 'b', 'c'] })])
    h.spool.append([rec('a')], h.nowMs())
    h.spool.append([rec('b')], h.nowMs() + 1)
    h.spool.append([rec('c')], h.nowMs() + 2)
    await h.sender.pump(signal)
    expect(h.calls).toHaveLength(1)
    expect(h.spool.size).toBe(0)
  })

  it('keeps records hc did not name', async () => {
    const h = harness([() => json(200, { accepted: ['a'], duplicates: [], rejected: [] })])
    h.spool.append([rec('a'), rec('b')], h.nowMs())
    await h.sender.pump(signal)
    expect(h.spool.size).toBe(1)
  })

  it('backs off on 5xx and network errors, doubling to the cap, and keeps the spool', async () => {
    const answers = Array.from({ length: 12 }, () => () => json(503, {}))
    answers[1] = () => { throw new TypeError('fetch failed') }
    const h = harness(answers)
    h.spool.append([rec('a')], h.nowMs())
    const delays: number[] = []
    for (let i = 0; i < 12; i += 1) {
      await h.sender.pump(signal)
      delays.push(h.sender.nextAttemptAt - h.nowMs())
      // Before the backoff elapses nothing is sent.
      await h.sender.pump(signal)
      h.advance(delays.at(-1) ?? 0)
    }
    expect(h.calls).toHaveLength(12)
    expect(delays[0]).toBe(BACKOFF_MIN_MS)
    expect(delays[1]).toBe(2 * BACKOFF_MIN_MS)
    expect(delays.at(-1)).toBe(BACKOFF_MAX_MS)
    expect(h.spool.size).toBe(1)
  })

  it('re-reads the key and re-signs once on stale_generation', async () => {
    let reads = 0
    const fresh = { ...KEY, generation: 3 }
    const h = harness([
      () => json(401, { detail: { code: 'stale_generation', message: 'old' } }),
      () => json(200, { accepted: ['a'] }),
    ], { readKey: () => (reads++ === 0 ? KEY : fresh) })
    h.spool.append([rec('a')], h.nowMs())
    await h.sender.pump(signal)
    expect(h.calls.map(c => c.headers[HOST_AUTH_HEADER]?.split('.')[2])).toEqual(['2', '3'])
    expect(h.spool.size).toBe(0)
  })

  it('backs off on other 401s without dropping', async () => {
    const h = harness([() => json(401, { detail: { code: 'bad_signature', message: 'no' } })])
    h.spool.append([rec('a')], h.nowMs())
    await h.sender.pump(signal)
    expect(h.spool.size).toBe(1)
    expect(h.sender.nextAttemptAt).toBeGreaterThan(h.nowMs())
  })

  it('drops a malformed batch', async () => {
    const h = harness([() => json(400, { detail: { code: 'malformed', message: 'x' } })])
    h.spool.append([rec('a'), rec('b')], h.nowMs())
    await h.sender.pump(signal)
    expect(h.calls).toHaveLength(1)
    expect(h.spool.size).toBe(0)
  })

  it('splits a too-large batch and does not merge the halves back', async () => {
    const h = harness([
      () => json(413, { detail: { code: 'too_large', message: 'x' } }),
      () => json(200, { accepted: ['a'] }),
      () => json(200, { accepted: ['b'] }),
    ])
    h.spool.append([rec('a'), rec('b')], h.nowMs())
    await h.sender.pump(signal)
    expect(h.calls.map(c => JSON.parse(c.body).records.map((r: { turn_id: string }) => r.turn_id))).toEqual([['a', 'b'], ['a'], ['b']])
    expect(h.spool.size).toBe(0)
  })

  it('drops a single record hc finds too large', async () => {
    const h = harness([() => json(413, { detail: { code: 'too_large', message: 'x' } })])
    h.spool.append([rec('a')], h.nowMs())
    await h.sender.pump(signal)
    expect(h.spool.size).toBe(0)
    expect(h.warnings.join()).toContain('larger than hc accepts')
  })

  it('backs off without a usable key file and sends nothing', async () => {
    const h = harness([], { readKey: () => { throw new Error('ENOENT') } })
    h.spool.append([rec('a')], h.nowMs())
    await h.sender.pump(signal)
    expect(h.calls).toHaveLength(0)
    expect(h.spool.size).toBe(1)
    expect(h.warnings.join()).toContain('no usable key file')
  })
})
