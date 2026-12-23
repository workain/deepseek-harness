/**
 * The mounted plugin against a real session store and a local stand-in for hc's ingest endpoint
 * that verifies the contract signature: turns become signed batches, hc being down only grows the
 * spool, and a Host without an hc URL collects nothing.
 */

import { createHash, createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import * as emitter from '../src/index.ts'

const KEY_FILE = '{"v":1,"ws":3,"hgen":2,"key":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"}'
const KEY_BYTES = Buffer.from(Array.from({ length: 32 }, (_, i) => i))

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Received { readonly verified: boolean; readonly body: { v: string; records: Record<string, unknown>[] } }

/** A stand-in for hc that checks the signature exactly as the contract states it. */
async function fakeHc(status: () => number): Promise<{ url: string; received: Received[] }> {
  const received: Received[] = []
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const raw = Buffer.concat(chunks)
      const [v, ws, hgen, ts, mac] = String(request.headers['x-workain-host-auth']).split('.')
      const digest = createHash('sha256').update(raw).digest('hex')
      const expected = createHmac('sha256', KEY_BYTES).update(`workain-usage-ingest/v1\n${ws}\n${hgen}\n${ts}\n${digest}`, 'ascii').digest('base64url')
      const verified = v === 'v1' && ws === '3' && hgen === '2' && mac === expected
        && Math.abs(Date.now() / 1000 - Number(ts)) <= 300
      const body = JSON.parse(raw.toString('utf8')) as Received['body']
      received.push({ verified, body })
      const code = status()
      response.writeHead(code, { 'content-type': 'application/json' })
      response.end(JSON.stringify(code === 200 ? { accepted: body.records.map(r => r.turn_id), duplicates: [], rejected: [] } : { detail: { code: 'down', message: 'x' } }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()) }))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received }
}

function home(): { keyFile: string; spoolDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'usage-home-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const keyFile = join(dir, 'identity.key')
  writeFileSync(keyFile, KEY_FILE, { mode: 0o600 })
  return { keyFile, spoolDir: join(dir, 'usage-spool') }
}

async function mount(paths: { keyFile: string; spoolDir: string; hcUrl: string }, before?: (ctx: Context) => void) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  before?.(ctx)
  const config: emitter.Config = {
    ...paths,
    flushMs: 100,
    maxSpoolRecords: 100_000,
    maxSpoolAgeMs: 86_400_000,
    batchRecords: 500,
    requestTimeoutMs: 2000,
  }
  const fiber = await ctx.plugin(emitter, config)
  cleanups.push(() => fiber.dispose())
  return ctx
}

function runTurn(ctx: Context, id: string, turn: number, principal?: object, during?: (session: Session) => void): void {
  const session = ctx.sessions.get(SessionId(id)) ?? ctx.sessions.create(SessionId(id))
  session.append('turn/start', { turn })
  during?.(session)
  session.append('step/start', { turn, step: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'hi' }],
    source: { kind: 'user', ...(principal === undefined ? {} : { principal }) } as never,
  }), { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/** Append a log-only event whose type another package declares (dsh-commands, dsh-session-title). */
function appendLogOnly(session: Session, type: string, data: unknown): void {
  (session.append as unknown as (type: string, data: unknown) => unknown).call(session, type, data)
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('workain-usage-emitter plugin', () => {
  it('posts one signed record per turn, with the prompting person', async () => {
    const hc = await fakeHc(() => 200)
    const ctx = await mount({ ...home(), hcUrl: hc.url })
    runTurn(ctx, 'w1', 1, { kind: 'tenant', tenantId: '3', subjectId: '7', roles: ['tenant-member'], displayName: 'anna' })
    runTurn(ctx, 'w1', 2)
    await until(() => hc.received.flatMap(r => r.body.records).length === 2)
    expect(hc.received.every(r => r.verified && r.body.v === 'usage-turns/1')).toBe(true)
    const records = hc.received.flatMap(r => r.body.records)
    expect(records.map(r => [r.turn_id, r.user])).toEqual([
      ['w1:1', { hc_user_id: 7, dsh_user_id: '7' }],
      ['w1:2', { hc_user_id: null, dsh_user_id: null }],
    ])
    expect(records[0]).toMatchObject({ session_id: 'w1', workspace_id: null, steps: 1, tokens: null, status: 'ok' })
  })

  it('keeps records in the spool while hc is down and delivers them after', async () => {
    let status = 503
    const hc = await fakeHc(() => status)
    const paths = home()
    const ctx = await mount({ ...paths, hcUrl: hc.url })
    runTurn(ctx, 'w2', 1)
    await until(() => hc.received.length >= 1)
    expect(existsSync(paths.spoolDir)).toBe(true)
    status = 200
    // The first backoff is 0.5-1 s.
    await until(() => hc.received.some(r => r.body.records.length > 0) && hc.received.length >= 2, 4000)
    expect(hc.received.at(-1)?.body.records.map(r => r.turn_id)).toEqual(['w2:1'])
  })

  it('never throws into the session when folding fails', async () => {
    const hc = await fakeHc(() => 200)
    let lookups = 0
    // The workspace lookup runs inside the fold at turn/end; make it throw.
    const ctx = await mount({ ...home(), hcUrl: hc.url }, (root) => {
      root.provide('workspaceRegistry', { list: () => { lookups += 1; throw new Error('registry broken') } } as never)
    })
    let after = 0
    ctx.on('session/event', () => { after += 1 })
    expect(() => { runTurn(ctx, 'w4', 1) }).not.toThrow()
    // Listeners registered after the emitter still saw every event (cordis emit is stop-on-throw).
    expect(after).toBe(5)
    expect(lookups).toBe(1)
  })

  it('names skills, leaves registered commands out, and sends the session title and creation preset', async () => {
    const hc = await fakeHc(() => 200)
    const ctx = await mount({ ...home(), hcUrl: hc.url })
    const session = ctx.sessions.create(SessionId('w6'), { meta: { agentPreset: 'accountant' } })
    // A registered command runs outside any turn and is not counted.
    appendLogOnly(session, 'command/run', { commandId: 'cmd-1', name: 'regulation-request', args: ' x', source: { kind: 'user' } })
    runTurn(ctx, 'w6', 1, undefined, (live) => {
      live.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'reserves body' }],
        source: { kind: 'skill-invocation', name: 'reserves', form: 'instructions' } as never,
      }), { surfaceOp: 'append' })
      live.append('tool/call', { turn: 1, step: 1, callId: 'c1' as never, name: 'skill', arguments: '{"name":"regulation-check"}' })
      appendLogOnly(live, 'session/title', { title: 'Нормативка: резервы', messageSeqs: [], source: { kind: 'user' } })
    })
    appendLogOnly(session, 'session/title', { messageSeqs: [], source: { kind: 'user' } })
    runTurn(ctx, 'w6', 2)
    await until(() => hc.received.flatMap(r => r.body.records).length === 2)
    const [first, second] = hc.received.flatMap(r => r.body.records)
    expect(first).toMatchObject({
      tool_calls: { 'cmd:reserves': 1, 'skill:reserves': 1, 'skill:regulation-check': 1 },
      session_title: 'Нормативка: резервы',
      agent_preset: 'accountant',
    })
    // A title event without a title clears it.
    expect(second).toMatchObject({ tool_calls: {}, session_title: null, agent_preset: 'accountant' })
  })

  it('reads the title once from the title service and the preset from the preset registry', async () => {
    const hc = await fakeHc(() => 200)
    let reads = 0
    const ctx = await mount({ ...home(), hcUrl: hc.url }, (root) => {
      root.provide('sessionTitle', { get: () => { reads += 1; return { title: 'Нормативка: пени' } } } as never)
      root.provide('agentPresets', { presetForSession: () => 'methodologist' } as never)
    })
    runTurn(ctx, 'w7', 1)
    runTurn(ctx, 'w7', 2)
    await until(() => hc.received.flatMap(r => r.body.records).length === 2)
    for (const record of hc.received.flatMap(r => r.body.records)) {
      expect(record).toMatchObject({ session_title: 'Нормативка: пени', agent_preset: 'methodologist' })
    }
    expect(reads).toBe(1)
    // The disposal edge drops the cached title: a session seen again is read afresh.
    ctx.emit('session/disposed' as never, ctx.sessions.get(SessionId('w7')) as never)
    runTurn(ctx, 'w7', 3)
    await until(() => hc.received.flatMap(r => r.body.records).length === 3)
    expect(reads).toBe(2)
  })

  it('sends null when the title service or preset registry fails or has another shape', async () => {
    const hc = await fakeHc(() => 200)
    const ctx = await mount({ ...home(), hcUrl: hc.url }, (root) => {
      root.provide('sessionTitle', { get: () => { throw new Error('title broken') } } as never)
      root.provide('agentPresets', { presetForSession: () => { throw new Error('preset broken') } } as never)
    })
    runTurn(ctx, 'w8', 1)
    await until(() => hc.received.flatMap(r => r.body.records).length === 1)
    expect(hc.received.flatMap(r => r.body.records)[0]).toMatchObject({ session_title: null, agent_preset: null })

    const odd = await mount({ ...home(), hcUrl: hc.url }, (root) => {
      root.provide('sessionTitle', 'not a service' as never)
      root.provide('agentPresets', { presetForSession: 'not a function' } as never)
    })
    odd.sessions.create(SessionId('w9'), { meta: { agentPreset: 'accountant' } })
    runTurn(odd, 'w9', 1)
    runTurn(odd, 'w10', 1)
    await until(() => hc.received.flatMap(r => r.body.records).length === 3)
    expect(hc.received.flatMap(r => r.body.records).slice(1).map(r => [r.session_id, r.session_title, r.agent_preset])).toEqual([
      ['w9', null, 'accountant'],
      ['w10', null, null],
    ])
  })

  it('keeps the record, with null title and preset, when the session lookup or its header fails', async () => {
    const hc = await fakeHc(() => 200)
    const ctx = await mount({ ...home(), hcUrl: hc.url })
    const session = ctx.sessions.create(SessionId('w11'))
    const header = Object.create(session.header, { agentPreset: { get: () => { throw new Error('preset broken') } } }) as Session['header']
    Object.defineProperty(session, 'header', { value: header })
    runTurn(ctx, 'w11', 1)
    vi.spyOn(ctx.sessions, 'list').mockImplementation(() => { throw new Error('store broken') })
    cleanups.push(() => { vi.restoreAllMocks() })
    const ghost = { id: 'w12' }
    const emit = (type: string, data: unknown): void => {
      ctx.emit('session/event' as never, ghost as never, { seq: 1, time: Date.now(), type, data } as never)
    }
    emit('turn/start', { turn: 1 })
    emit('step/start', { turn: 1, step: 1 })
    emit('step/end', { turn: 1, step: 1 })
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await until(() => hc.received.flatMap(r => r.body.records).length === 2)
    expect(hc.received.flatMap(r => r.body.records).map(r => [r.session_id, r.session_title, r.agent_preset])).toEqual([
      ['w11', null, null],
      ['w12', null, null],
    ])
  })

  it('sends null title and preset for a session the store no longer lists', async () => {
    const hc = await fakeHc(() => 200)
    const ctx = await mount({ ...home(), hcUrl: hc.url })
    const ghost = { id: 'ghost' }
    const emit = (type: string, data: unknown, time: number): void => {
      ctx.emit('session/event' as never, ghost as never, { seq: time, time: Date.now(), type, data } as never)
    }
    emit('turn/start', { turn: 1 }, 1)
    emit('step/start', { turn: 1, step: 1 }, 2)
    emit('step/end', { turn: 1, step: 1 }, 3)
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 4)
    await until(() => hc.received.flatMap(r => r.body.records).length === 1)
    expect(hc.received.flatMap(r => r.body.records)[0]).toMatchObject({ session_id: 'ghost', session_title: null, agent_preset: null })
  })

  it.each(['http://127.0.0.1:8500/?x=1', 'http://127.0.0.1:8500/#f', 'http://127.0.0.1:8500/?', 'http://127.0.0.1:8500/#', 'http://u:p@127.0.0.1:8500', 'file:///tmp'])(
    'collects nothing with an unusable hc URL (%s)', async (hcUrl) => {
      const paths = home()
      const ctx = await mount({ ...paths, hcUrl })
      runTurn(ctx, 'w5', 1)
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(existsSync(paths.spoolDir)).toBe(false)
    })

  it('collects nothing and writes nothing without an hc URL', async () => {
    const paths = home()
    const ctx = await mount({ ...paths, hcUrl: '' })
    runTurn(ctx, 'w3', 1)
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(existsSync(paths.spoolDir)).toBe(false)
  })
})
