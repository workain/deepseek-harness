/** When a person was last seen (workain/dsh-workain-plugins#27), through the mounted plugin and the core's own queue. */
import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { USER_INPUT_AGE_HEADER as CLIENT_HEADER } from '@deepseek-ai/dsh-client-connection/src/client/user-input.ts'
import { USER_INPUT_AGE_HEADER } from '../src/index.ts'
import { MAX_POLICY_BYTES } from '../src/policy-file.ts'
import { ANNA, at, BORIS, clock, DAY, home, host, HOUR, T0 } from './host.ts'

const MS = 1000
const tenant = (subjectId: string, tenantId = '3') =>
  ({ kind: 'tenant', tenantId, subjectId, roles: ['tenant-admin'], displayName: 'anna-secret-name' })

function message(source: object = { kind: 'user', rpcId: 'r', principal: tenant('7') }, text = 'secret text'): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: source as never })
}

const stored = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as { since: number; seen: Record<string, number> }

/** Replace a file the way harness-control does. */
function replace(path: string, text: string) {
  writeFileSync(`${path}.new`, text)
  renameSync(`${path}.new`, path)
}

describe('a message moves last seen', () => {
  it('keeps a person who writes over one long connection present, and not one who only leaves it open', async () => {
    const { identity, request, session } = await host(home().dir)
    // Both open their WebSocket at T0. Nothing passes the resolver after that.
    request(at('member', T0))
    request(at('member', T0, { uid: 8 }))
    const { session: log, inbox } = session('s')
    clock(T0 + 8 * DAY)
    inbox.append('next-turn', message())
    // Whatever else the open connection and the agent cause is no sighting of anyone.
    log.append('turn/start', { turn: 1 })
    log.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 8 * DAY) * MS)
    expect(identity.lastSeenAtMs(BORIS)).toBe(T0 * MS)
  })

  it('counts a retry', async () => {
    const { identity, session } = await host(home().dir)
    clock(T0 + DAY)
    session('s').inbox.append('next-turn', createUserMessage({ content: [], source: { kind: 'retry', rpcId: 'r', principal: tenant('7') } as never }))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + DAY) * MS)
  })

  it('never sets, raises or refreshes a role', async () => {
    const { identity, request, session } = await host(home().dir)
    const { inbox } = session('s')
    inbox.append('next-turn', message())
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    expect(identity.currentRole(ANNA)).toBeUndefined()
    request(at('member', T0 + 1))
    // The message records an admin; the verified role is member, and its order in time is untouched as well.
    inbox.append('next-turn', message())
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
    request(at('admin', T0 + 1))
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
    request(at('admin', T0 + 2))
    inbox.append('next-turn', message())
    expect(identity.currentRole(ANNA)).toBe('tenant-admin')
  })

  it.each([
    ['another organization', { kind: 'user', principal: tenant('7', '4') }],
    ['no principal, as /plan, /goal, ACP and unknown Telegram senders have', { kind: 'user' }],
    ['a Telegram principal', { kind: 'user', principal: { ...tenant('7'), kind: 'telegram-user' } }],
    ['an agent', { kind: 'agent-message', principal: tenant('7') }],
    ['a schedule', { kind: 'schedule', principal: tenant('7') }],
    ['a goal round', { kind: 'goal', principal: tenant('7') }],
    ['a webhook', { kind: 'webhook', principal: tenant('7') }],
    ['an id harness-control never issues', { kind: 'user', principal: tenant('__proto__') }],
    ['a null principal', { kind: 'user', principal: null }],
  ])('does not count a message from %s', async (_case, source) => {
    const files = home()
    const { identity, session, logged } = await host(files.dir)
    logged.length = 0
    clock(T0 + DAY)
    session('s').inbox.append('next-turn', message(source))
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    expect(stored(files.seenFile).seen).toEqual({})
    expect(logged).toEqual([])
  })

  it('does not count a message queued for the person by something else, whatever its `via` says', async () => {
    const { identity, session } = await host(home().dir)
    const { inbox } = session('s')
    clock(T0 + DAY)
    const source = { kind: 'user', rpcId: 'r', principal: tenant('7') }
    for (const via of ['agent', 'something-new', '', null, false]) {
      inbox.append('next-turn', message({ ...source, via }))
      expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    }
    inbox.append('next-turn', message(source))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + DAY) * MS)
  })

  it('does not count a queued message again when it is taken, days later, because someone else resumed the session', async () => {
    const files = home()
    const first = await host(files.dir)
    const before = first.session('s')
    before.inbox.append('next-turn', message())

    clock(T0 + 8 * DAY)
    const { identity, session } = await host(files.dir)
    const { session: log, inbox } = session('s', before.session)
    inbox.append('next-turn', message({ kind: 'user', principal: tenant('8') }))
    const [taken] = inbox.claim('next-turn', 1)
    log.append('turn/start', { turn: 1 })
    log.append('step/start', { turn: 1, step: 1 })
    log.append('user/message', taken!, { surfaceOp: 'append' })
    expect((taken!.source as unknown as { principal: unknown }).principal).toMatchObject({ subjectId: '7' })
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    expect(identity.lastSeenAtMs(BORIS)).toBe((T0 + 8 * DAY) * MS)
  })

  it('does not count editing or steering a queued message, which any member can do', async () => {
    const { identity, session } = await host(home().dir)
    const { inbox } = session('s')
    const queued = message()
    inbox.append('next-turn', queued)
    clock(T0 + DAY)
    const edited = { ...queued, content: [{ type: 'text' as const, text: 'edited' }] }
    inbox.replace(queued.id, edited)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    inbox.remove(queued.id)
    inbox.append('next-step', edited)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    // A new message right after a removal is new.
    inbox.remove(queued.id)
    inbox.append('next-turn', message())
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + DAY) * MS)
  })

  it('does not count steering a message that was queued before a restart, also in a fork that inherited it', async () => {
    const files = home()
    const first = await host(files.dir)
    const before = first.session('s')
    const queued = message()
    before.inbox.append('next-turn', queued)
    clock(T0 + 8 * DAY)
    const { ctx, identity, session, inboxOf } = await host(files.dir)
    const { session: log, inbox } = session('s', before.session)
    for (const queue of [inboxOf(ctx.sessions.fork(log)), inbox]) {
      expect(queue.remove(queued.id)).toBe(true)
      queue.append('next-step', queued)
      expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    }
    inbox.append('next-turn', message())
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 8 * DAY) * MS)
  })

  it('does not count queueing a message the agent has already taken, when the log never had it in the queue', async () => {
    const { identity, session } = await host(home().dir)
    const { session: log, inbox } = session('s')
    const taken = message()
    log.append('turn/start', { turn: 1 })
    log.append('step/start', { turn: 1, step: 1 })
    log.append('user/message', taken, { surfaceOp: 'append' })
    clock(T0 + DAY)
    inbox.append('next-turn', taken)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    inbox.append('next-turn', message())
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + DAY) * MS)
  })

  it('does not count copies in a fork or messages loaded from storage', async () => {
    const { ctx, identity, session, inboxOf } = await host(home().dir)
    const { session: log, inbox } = session('s')
    inbox.append('next-turn', message())
    clock(T0 + DAY)
    const fork = ctx.sessions.fork(log)
    session('loaded', log)
    expect(JSON.stringify(fork.snapshotEvents())).toContain('secret text')
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    // The fork inherits the queue; taking the copy there is no sighting either.
    expect(inboxOf(fork).claim('next-turn', 1)).toHaveLength(1)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
  })
})

describe('a request moves last seen only when somebody used the page', () => {
  it('leaves an open page that nobody touches where it was, however often it reconnects, and still refreshes the role', async () => {
    const files = home()
    const { identity, request, ended } = await host(files.dir)
    request(at('admin', T0))
    const before = readFileSync(files.seenFile, 'utf8')
    for (let time = T0 + 900; time <= T0 + 8 * DAY; time += 6 * HOUR) {
      clock(time)
      // The WebSocket and what the page reloads after it.
      for (let i = 0; i < 3; i += 1) expect(request(at('member', time), null)).toHaveProperty('peerKey', '3:7:member')
    }
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
    expect(ended).toEqual([{ peerKey: '3:7:admin', transfers: 'end' }])
    expect(readFileSync(files.seenFile, 'utf8')).toBe(before)
  })

  it('knows the role of someone whose page was never used, who still counts from the start of the record', async () => {
    const files = home()
    const { identity, request } = await host(files.dir)
    clock(T0 + DAY)
    request(at('member', T0 + DAY), null)
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    expect(stored(files.seenFile).seen).toEqual({})
    // Their first input is stored at once.
    request(at('member', T0 + DAY), 0)
    expect(stored(files.seenFile).seen).toEqual({ 7: (T0 + DAY) * MS })
  })

  it('takes the time of the input, not of the request, and never goes back', async () => {
    const { identity, request, session } = await host(home().dir)
    clock(T0 + DAY)
    request(at('member', T0 + DAY), 600 * MS)
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + DAY - 600) * MS)
    // Another tab reports an older input, and one from before the record.
    for (const age of [HOUR * MS, 99 * DAY * MS]) {
      request(at('member', T0 + DAY), age)
      expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + DAY - 600) * MS)
    }
    session('s').inbox.append('next-turn', message())
    request(at('member', T0 + DAY), 5 * MS)
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + DAY) * MS)
    request(at('member', T0 + DAY, { uid: 8 }), 99 * DAY * MS)
    expect(identity.lastSeenAtMs(BORIS)).toBe(T0 * MS)
  })

  it.each(['', '-1', '1.5', '1e3', 'NaN', '0, 0', '9'.repeat(16)])('ignores the report %j, and admits the request', async (report) => {
    const { identity, request } = await host(home().dir)
    clock(T0 + DAY)
    expect(request(at('member', T0 + DAY), report)).toHaveProperty('peerKey', '3:7:member')
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
  })

  it('reads the header the web client sends', () => {
    expect(USER_INPUT_AGE_HEADER).toBe(CLIENT_HEADER)
  })
})

describe('last-seen.json', () => {
  it('carries last seen over a restart, and never the role', async () => {
    const files = home()
    const first = await host(files.dir)
    first.request(at('admin', T0))
    clock(T0 + 2 * HOUR)
    first.session('s').inbox.append('next-turn', message())

    clock(T0 + 3 * DAY)
    const { identity, request } = await host(files.dir)
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 2 * HOUR) * MS)
    expect(identity.currentRole(ANNA)).toBeUndefined()
    // Someone it has never seen counts from the start of the file, not from this start.
    expect(identity.lastSeenAtMs(BORIS)).toBe(T0 * MS)
    request(at('member', T0 + 3 * DAY))
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
  })

  it('holds ids and times only, for the owner only', async () => {
    const files = home()
    const { request, session } = await host(files.dir)
    request(at('admin', T0))
    session('s').inbox.append('next-turn', message({ kind: 'user', principal: tenant('8') }))
    expect(JSON.parse(readFileSync(files.seenFile, 'utf8'))).toEqual({ v: 1, ws: '3', since: T0 * MS, seen: { 7: T0 * MS, 8: T0 * MS } })
    expect(statSync(files.seenFile).mode & 0o777).toBe(0o600)
  })

  it('is written at most once an hour per person, so a restart loses an hour at most', async () => {
    const files = home()
    const { request } = await host(files.dir)
    const inode = () => statSync(files.seenFile).ino
    const seenAt = (seconds: number, uid = 7) => { clock(seconds); request(at('member', seconds, { uid })) }
    seenAt(T0)
    // Hold the current file open, so its inode number is not reused.
    const held = openSync(files.seenFile, 'r')
    const first = inode()
    seenAt(T0 + 1)
    seenAt(T0 + HOUR - 1)
    expect(inode()).toBe(first)
    expect(stored(files.seenFile).seen).toEqual({ 7: T0 * MS })
    seenAt(T0 + HOUR)
    expect(inode()).not.toBe(first)
    closeSync(held)
    expect(stored(files.seenFile).seen).toEqual({ 7: (T0 + HOUR) * MS })
    // The interval holds across a restart too.
    const again = await host(files.dir)
    clock(T0 + HOUR + 60)
    again.request(at('member', T0 + HOUR + 60))
    expect(stored(files.seenFile).seen).toEqual({ 7: (T0 + HOUR) * MS })
  })

  it('trails a person by less than an hour, also when someone else caused the last write', async () => {
    const files = home()
    const { request } = await host(files.dir)
    const seenAt = (seconds: number, uid: number) => { clock(seconds); request(at('member', seconds, { uid })) }
    seenAt(T0, 7)
    seenAt(T0, 8)
    // Boris causes a write, which stores Anna's time of an hour ago.
    seenAt(T0 + HOUR, 8)
    expect(stored(files.seenFile).seen).toEqual({ 7: T0 * MS, 8: (T0 + HOUR) * MS })
    seenAt(T0 + 1.9 * HOUR, 7)
    expect(stored(files.seenFile).seen).toEqual({ 7: (T0 + 1.9 * HOUR) * MS, 8: (T0 + HOUR) * MS })
  })

  it.each([
    ['missing', undefined, 'missing'],
    ['torn', '{"v":1,"ws":"3","since":17', 'not JSON'],
    ['of another shape', '{"v":1,"ws":"3","since":1,"seen":{"7":"yesterday"}}', 'not a last-seen record'],
    ['of another organization', '{"v":1,"ws":"4","since":1,"seen":{"7":1}}', 'of another organization'],
    ['started far in the future', `{"v":1,"ws":"3","since":${(T0 + 9 * DAY) * MS},"seen":{}}`, 'ahead of the clock'],
  ])('that is %s is logged and started anew, so nobody counts as absent, also after another restart', async (_case, text, cause) => {
    const files = home()
    if (text !== undefined) writeFileSync(files.seenFile, text)
    const { identity, logged } = await host(files.dir)
    expect(logged).toEqual([`workain-identity: the last-seen file is ${cause}; it is started anew and everyone counts as seen now`])
    for (const person of [ANNA, BORIS]) {
      expect(identity.lastSeenAtMs(person)).toBe(T0 * MS)
      expect(identity.currentRole(person)).toBeUndefined()
    }
    // It was stored at once: restarting does not extend the time again.
    clock(T0 + 5 * DAY)
    expect((await host(files.dir)).identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
  })

  it('is replaced in one step: a reader and an interrupted write find the previous file whole', async () => {
    const files = home()
    const first = await host(files.dir)
    first.request(at('member', T0))
    const reader = openSync(files.seenFile, 'r')
    clock(T0 + HOUR)
    first.request(at('member', T0 + HOUR))
    expect(JSON.parse(readFileSync(reader, 'utf8'))).toMatchObject({ seen: { 7: T0 * MS } })
    closeSync(reader)

    // The Host stopped halfway through the next write.
    writeFileSync(`${files.seenFile}.tmp`, '{"v":1,"ws":"3","si')
    clock(T0 + 3 * HOUR)
    const { identity, request, logged } = await host(files.dir)
    expect(logged).toEqual([])
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + HOUR) * MS)
    request(at('member', T0 + 3 * HOUR))
    expect(stored(files.seenFile).seen).toEqual({ 7: (T0 + 3 * HOUR) * MS })
    expect(readdirSync(files.dir).sort()).toEqual(['identity.key', 'last-seen.json'])
  })

  it('that cannot be written changes no admission, is logged once, and is written when it can be again', async () => {
    const files = home()
    // A directory in the way fails for every user, root included.
    mkdirSync(files.seenFile)
    const { identity, request, logged } = await host(files.dir)
    expect(logged).toEqual([
      'workain-identity: the last-seen file is unreadable (EISDIR); it is started anew and everyone counts as seen now',
      'workain-identity: cannot write the last-seen file (EISDIR); times are kept in memory only until a write succeeds',
    ])
    for (const minute of [1, 2, 3]) {
      clock(T0 + 60 * minute)
      expect(request(at('member', T0 + 60 * minute))).toMatchObject({ principal: { subjectId: '7' }, peerKey: '3:7:member' })
    }
    expect(logged).toHaveLength(2)
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 180) * MS)
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
    rmSync(files.seenFile, { recursive: true })
    request(at('member', T0 + 180))
    expect(existsSync(files.seenFile)).toBe(false) // within a minute of the last attempt
    clock(T0 + 240)
    request(at('member', T0 + 240))
    expect(stored(files.seenFile).seen).toEqual({ 7: (T0 + 240) * MS })
  })
})

describe('a write that failed', () => {
  it.each(['request', 'message'])('is tried again at the next %s after a minute, and not again once it succeeded', async (sighting) => {
    const files = home()
    const { request, session } = await host(files.dir)
    const { inbox } = session('s')
    // Anna's own time is stored and stays recent, so none of her sightings below causes a write by itself.
    request(at('member', T0))
    const annaAt = (seconds: number) => {
      clock(seconds)
      if (sighting === 'request') request(at('member', seconds))
      else inbox.append('next-turn', message())
    }
    rmSync(files.seenFile)
    mkdirSync(files.seenFile)
    clock(T0 + 10)
    request(at('member', T0 + 10, { uid: 8 }))
    rmSync(files.seenFile, { recursive: true })
    annaAt(T0 + 69)
    expect(existsSync(files.seenFile)).toBe(false)
    annaAt(T0 + 70)
    expect(stored(files.seenFile).seen).toEqual({ 7: (T0 + 70) * MS, 8: (T0 + 10) * MS })
    rmSync(files.seenFile)
    annaAt(T0 + 200)
    expect(existsSync(files.seenFile)).toBe(false)
  })
})

describe('a clock that steps', () => {
  const replaced = (count: number, restarted = '') =>
    `workain-identity: the Host clock is more than an hour behind the last-seen record; ${restarted}times replaced by the start of the record: ${count}`

  it('back a lot, only briefly, loses the times ahead of it, which is logged once without saying whose', async () => {
    const files = home()
    const { identity, request, logged } = await host(files.dir)
    clock(T0 + 97 * DAY)
    request(at('member', T0 + 97 * DAY, { uid: 8 }))
    clock(T0 + 100 * DAY)
    request(at('member', T0 + 100 * DAY))
    logged.length = 0
    clock(T0 + 100 * DAY - 2 * HOUR)
    for (let i = 0; i < 3; i += 1) identity.lastSeenAtMs(BORIS)
    clock(T0 + 100 * DAY)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    expect(identity.lastSeenAtMs(BORIS)).toBe((T0 + 97 * DAY) * MS)
    expect(logged).toEqual([replaced(1)])
    request(at('member', T0 + 100 * DAY))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 100 * DAY) * MS)
  })

  it('back a little reads as now, back a lot is not believed, and never as a time ahead', async () => {
    const { identity, request } = await host(home().dir)
    clock(T0 + 10 * DAY)
    request(at('member', T0 + 10 * DAY))
    clock(T0 + 10 * DAY - 60)
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 10 * DAY - 60) * MS)
    clock(T0 + 8 * DAY)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    // The next sighting follows the corrected clock.
    request(at('member', T0 + 8 * DAY))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 8 * DAY) * MS)
  })

  it('back a lot still stores new sightings', async () => {
    const files = home()
    const { request } = await host(files.dir)
    clock(T0 + 10 * DAY)
    request(at('member', T0 + 10 * DAY))
    clock(T0 + 8 * DAY)
    request(at('member', T0 + 8 * DAY))
    expect(stored(files.seenFile).seen).toEqual({ 7: (T0 + 8 * DAY) * MS })
  })

  it('back to before the record was started starts it again, so nobody stays present until the clock catches up', async () => {
    const files = home()
    clock(T0 + 90 * DAY)
    const { identity, logged } = await host(files.dir)
    logged.length = 0
    expect(stored(files.seenFile).since).toBe((T0 + 90 * DAY) * MS)
    // An hour is still a small correction: read as now, and the record is left alone.
    clock(T0 + 90 * DAY - HOUR)
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 90 * DAY - HOUR) * MS)
    expect(stored(files.seenFile).since).toBe((T0 + 90 * DAY) * MS)

    expect(logged).toEqual([])
    clock(T0 + 10 * DAY)
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 10 * DAY) * MS)
    expect(logged).toEqual([replaced(0, 'the record starts again now, and ')])
    expect(stored(files.seenFile).since).toBe((T0 + 10 * DAY) * MS)
    clock(T0 + 30 * DAY)
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 10 * DAY) * MS)
    const again = await host(files.dir)
    expect(again.logged).toEqual([])
    expect(again.identity.lastSeenAtMs(ANNA)).toBe((T0 + 10 * DAY) * MS)
  })

  it.each(['request', 'message'])('back to before the record was started is noticed at the next %s, before anyone asks', async (sighting) => {
    const files = home()
    clock(T0 + 90 * DAY)
    const { identity, request, session } = await host(files.dir)
    clock(T0)
    if (sighting === 'request') request(at('member', T0))
    else session('s').inbox.append('next-turn', message())
    expect(stored(files.seenFile)).toMatchObject({ since: T0 * MS, seen: { 7: T0 * MS } })
    clock(T0 + 30 * DAY)
    expect(identity.lastSeenAtMs(BORIS)).toBe(T0 * MS)
  })

  it.each([false, true])('back a lot replaces a time recorded ahead, so nobody is present again when the clock gets there (restart: %s)', async (restart) => {
    const files = home()
    const { identity, request } = await host(files.dir)
    clock(T0 + 90 * DAY)
    request(at('admin', T0 + 90 * DAY))
    for (const day of [10, 89]) {
      clock(T0 + day * DAY)
      expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
      expect(stored(files.seenFile)).toMatchObject({ since: T0 * MS, seen: { 7: T0 * MS } })
    }
    // The role does not come from this clock.
    expect(identity.currentRole(ANNA)).toBe('tenant-admin')
    clock(T0 + 91 * DAY)
    const after = restart ? (await host(files.dir)).identity : identity
    expect(after.lastSeenAtMs(ANNA)).toBe(T0 * MS)
  })

  it('back a lot is noticed for everyone at once, whoever is seen or asked about first', async () => {
    const files = home()
    const { identity, request } = await host(files.dir)
    clock(T0 + 5 * DAY)
    request(at('member', T0 + 5 * DAY, { uid: 9 }))
    clock(T0 + 90 * DAY)
    request(at('member', T0 + 90 * DAY))
    clock(T0 + 10 * DAY)
    request(at('member', T0 + 10 * DAY, { uid: 8 }))
    // Someone whose time is not ahead keeps it.
    expect(stored(files.seenFile).seen).toEqual({ 7: T0 * MS, 8: (T0 + 10 * DAY) * MS, 9: (T0 + 5 * DAY) * MS })
    clock(T0 + 91 * DAY)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
  })

  it('back a lot is stored by itself when the first try fails, with a minute between tries', async () => {
    const files = home()
    clock(T0 + 90 * DAY)
    const { identity, logged } = await host(files.dir)
    logged.length = 0
    rmSync(files.seenFile)
    mkdirSync(files.seenFile)
    clock(T0)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    rmSync(files.seenFile, { recursive: true })
    clock(T0 + 59)
    identity.lastSeenAtMs(ANNA)
    expect(existsSync(files.seenFile)).toBe(false)
    clock(T0 + 60)
    identity.lastSeenAtMs(ANNA)
    expect(stored(files.seenFile).since).toBe(T0 * MS)
    expect(logged).toEqual([replaced(0, 'the record starts again now, and '), expect.stringContaining('cannot write the last-seen file')])
  })

  it('does not let stored times ahead of the clock keep anyone present, however often the Host restarts', async () => {
    const files = home()
    const near = (T0 + 60) * MS
    writeFileSync(files.seenFile, JSON.stringify({ v: 1, ws: '3', since: 1000, seen: { 7: (T0 + 99 * DAY) * MS, 8: near } }))
    const { identity, logged } = await host(files.dir)
    expect(logged).toEqual([replaced(1)])
    expect(identity.lastSeenAtMs(ANNA)).toBe(1000)
    expect(identity.lastSeenAtMs(BORIS)).toBe(T0 * MS)
    expect(stored(files.seenFile)).toMatchObject({ since: 1000, seen: { 8: T0 * MS } })
    clock(T0 + 8 * DAY)
    expect((await host(files.dir)).identity.lastSeenAtMs(BORIS)).toBe(T0 * MS)
  })
})

describe('personSince from the agent policy file', () => {
  const policy = (personSince: unknown, more = {}) => JSON.stringify({ version: 1, absentDays: 7, members: { 7: 'admin' }, personSince, ...more })

  it('is where someone never seen counts from, when it is later than the start of the file', async () => {
    const files = home()
    const { identity, request } = await host(files.dir)
    clock(T0 + 30 * DAY)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    replace(files.policyFile, policy({ 7: (T0 + 29 * DAY) * MS, 8: 5 }))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 29 * DAY) * MS)
    expect(identity.lastSeenAtMs(BORIS)).toBe(T0 * MS)
    expect(identity.lastSeenAtMs({ tenantId: '4', subjectId: '7' })).toBeUndefined()
    // It says nothing about a role, and a real sighting replaces it.
    expect(identity.currentRole(ANNA)).toBeUndefined()
    request(at('member', T0 + 30 * DAY))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 30 * DAY) * MS)
  })

  it('also moves the time of someone seen before, so a new link or webhook entry starts their time again', async () => {
    const files = home()
    const { identity, request } = await host(files.dir)
    request(at('member', T0))
    clock(T0 + 30 * DAY)
    replace(files.policyFile, policy({ 7: (T0 - DAY) * MS }))
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    replace(files.policyFile, policy({ 7: (T0 + 29 * DAY) * MS }))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 29 * DAY) * MS)
    // A sighting later than the link wins again, and the file keeps sightings only.
    expect(stored(files.seenFile).seen).toEqual({ 7: T0 * MS })
    request(at('member', T0 + 30 * DAY))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 30 * DAY) * MS)
  })

  it('is ignored while it is in the future', async () => {
    const files = home()
    replace(files.policyFile, policy({ 7: (T0 + 1) * MS }))
    const { identity } = await host(files.dir)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    clock(T0 - 5)
    expect(identity.lastSeenAtMs(BORIS)).toBe((T0 - 5) * MS)
  })

  const refused = (cause: string) => `workain-identity: the agent policy file is ${cause}; the last good personSince stays in use`

  it('is read up to 4 MiB; a larger file is refused and logged', async () => {
    const files = home()
    const { identity, logged } = await host(files.dir)
    clock(T0 + DAY)
    logged.length = 0
    replace(files.policyFile, policy({ 7: (T0 + 60) * MS }).padEnd(MAX_POLICY_BYTES))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 60) * MS)
    expect(logged).toEqual([])
    replace(files.policyFile, policy({ 7: (T0 + 120) * MS }).padEnd(MAX_POLICY_BYTES + 1))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 60) * MS)
    expect(logged).toEqual([refused('over 4194304 bytes')])
  })

  it('is logged once for each broken file, not on every lookup', async () => {
    const files = home()
    const { identity, logged } = await host(files.dir)
    logged.length = 0
    const look = () => { for (let i = 0; i < 100; i += 1) identity.lastSeenAtMs(ANNA) }
    // A directory can be found but not read, for every user, root included.
    mkdirSync(files.policyFile)
    look()
    expect(logged).toEqual([refused('unreadable (EISDIR)')])
    rmSync(files.policyFile, { recursive: true })
    replace(files.policyFile, 'nope')
    look()
    replace(files.policyFile, 'still nope')
    look()
    // Another broken file is news, though its cause is the same.
    expect(logged).toEqual([refused('unreadable (EISDIR)'), refused('not JSON'), refused('not JSON')])
    // So is one after a file that could be used, or after none.
    replace(files.policyFile, policy({}))
    look()
    replace(files.policyFile, 'nope')
    look()
    rmSync(files.policyFile)
    look()
    replace(files.policyFile, 'nope')
    look()
    expect(logged.slice(3)).toEqual([refused('not JSON'), refused('not JSON')])
  })

  it.skipIf(process.getuid?.() === 0)('is tried again on every lookup while it cannot be read, though nothing else about it changes', async () => {
    const files = home()
    const { identity, logged } = await host(files.dir)
    clock(T0 + DAY)
    logged.length = 0
    replace(files.policyFile, policy({ 7: (T0 + 60) * MS }))
    chmodSync(files.policyFile, 0)
    for (let i = 0; i < 100; i += 1) expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    expect(logged).toEqual([refused('unreadable (EACCES)')])
    chmodSync(files.policyFile, 0o600)
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 60) * MS)
  })

  it.each([
    ['not JSON', '{"version":1,"personSi', 'not JSON'],
    ['another version', policy({ 7: 5 }, { version: 2 }), 'not a version 1 policy with a valid personSince'],
    ['a time that is not milliseconds', policy({ 7: '2026-12-23' }), 'not a version 1 policy with a valid personSince'],
    ['a key that is no user id', policy({ anna: 5 }), 'not a version 1 policy with a valid personSince'],
  ])('keeps the last good map while the policy file is broken (%s), logged once', async (_case, text, cause) => {
    const files = home()
    const { identity, logged } = await host(files.dir)
    clock(T0 + DAY)
    replace(files.policyFile, policy({ 7: (T0 + 60) * MS }))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 60) * MS)
    logged.length = 0
    replace(files.policyFile, text)
    for (let i = 0; i < 3; i += 1) expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 60) * MS)
    expect(logged).toEqual([`workain-identity: the agent policy file is ${cause}; the last good personSince stays in use`])
    replace(files.policyFile, policy({ 7: (T0 + 120) * MS }))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 120) * MS)
    // Without the map, and without the file, the start of the file counts.
    replace(files.policyFile, policy(undefined))
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
    replace(files.policyFile, policy({ 7: (T0 + 180) * MS }))
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 180) * MS)
    rmSync(files.policyFile)
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * MS)
  })
})
