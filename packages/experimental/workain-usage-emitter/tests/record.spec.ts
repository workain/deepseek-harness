import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  conform, invokedSkillOf, MAX_COUNT, skillNameOf, TurnFolder, turnIdOf, userOfSource, type TurnContext, type UsageTurnRecord,
} from '../src/record.ts'

const T0 = Date.UTC(2026, 11, 9, 10, 0, 0)

function event(time: number, type: string, data: unknown): SessionEvent {
  return { seq: time, time: T0 + time, type, data } as unknown as SessionEvent
}

const USAGE = { inputTokens: 100, outputTokens: 20, totalTokens: 170, cacheReadTokens: 50 }

interface MessageOptions { step?: number; usage?: object; provider?: string; model?: string; firstToken?: number }

function message(time: number, opts: MessageOptions = {}): SessionEvent {
  const { step = 1, usage = USAGE, provider = 'anthropic', model = 'claude-opus-5-5', firstToken } = opts
  return event(time, 'assistant/message', {
    turn: 1,
    step,
    stream: [
      ...(firstToken === undefined ? [] : [{ type: 'chunk', time: T0 + firstToken, chunk: { type: 'text-delta', index: 0, text: 'Hi' } }]),
      { type: 'chunk', time: T0 + time, chunk: { type: 'usage', usage } },
    ],
    message: { id: `m-${time}`, role: 'assistant', content: [{ type: 'text', text: 'Hi' }], source: { kind: 'model', provider, model } },
    usage,
  })
}

function userMessage(time: number, source: object): SessionEvent {
  return event(time, 'user/message', { id: `u-${time}`, role: 'user', content: [{ type: 'text', text: 'do it' }], source })
}

const TENANT_ANNA = { kind: 'user', rpcId: 'r1', principal: { kind: 'tenant', tenantId: '3', subjectId: '7', roles: ['tenant-member'], displayName: 'anna' } }

function context(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    workspaceOf: () => 'ws-1',
    currentRoute: () => undefined,
    sessionTitle: () => null,
    agentPreset: () => null,
    ...overrides,
  }
}

function fold(events: readonly SessionEvent[], ctx: TurnContext = context(), sessionId = 'session-abc'): UsageTurnRecord[] {
  const folder = new TurnFolder(ctx)
  const out: UsageTurnRecord[] = []
  for (const e of events) {
    const record = folder.observe(sessionId, e)
    if (record !== undefined) out.push(record)
  }
  return out
}

/** One turn: user prompt, a tool-calling step, a final step. */
function twoStepTurn(user: object = TENANT_ANNA, end: object = { kind: 'completed' }): SessionEvent[] {
  return [
    event(0, 'turn/start', { turn: 1 }),
    event(10, 'step/start', { turn: 1, step: 1 }),
    userMessage(11, user),
    message(900, { step: 1, firstToken: 830 }),
    event(901, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' }),
    event(1401, 'tool/result', { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'c1' } } }),
    event(1402, 'step/end', { turn: 1, step: 1 }),
    event(1500, 'step/start', { turn: 1, step: 2 }),
    message(2500, { step: 2, firstToken: 1700, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 25, cacheReadTokens: 10 } }),
    event(2501, 'step/end', { turn: 1, step: 2 }),
    event(2600, 'turn/end', { turn: 1, reason: end }),
  ]
}

describe('TurnFolder', () => {
  it('sums a whole dsh turn into one record', () => {
    const [record, ...rest] = fold(twoStepTurn())
    expect(rest).toEqual([])
    expect(record).toEqual({
      turn_id: 'session-abc:1',
      session_id: 'session-abc',
      workspace_id: 'ws-1',
      user: { hc_user_id: 7, dsh_user_id: '7' },
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      tokens: { input: 110, output: 25, cache_read: 60, cache_write: null },
      ttft_ms: 820,
      duration_ms: 2600,
      started_at: '2026-12-09T10:00:00.000Z',
      ended_at: '2026-12-09T10:00:02.600Z',
      steps: 2,
      llm_ms: 890 + 1000,
      tool_ms: 500,
      tool_calls: { bash: 1 },
      status: 'ok',
      error_code: null,
      session_title: null,
      agent_preset: null,
    })
  })

  it('sends user null for a turn no person prompted, never another user', () => {
    // First a person's turn, then a scheduled turn in the same session: the second must not inherit anna.
    const folder = new TurnFolder(context())
    const first = twoStepTurn().map(e => folder.observe('s', e)).find(r => r !== undefined)
    expect(first?.user).toEqual({ hc_user_id: 7, dsh_user_id: '7' })
    const second = twoStepTurn({ kind: 'schedule', taskId: 't1' })
      .map(e => ({ ...e, data: { ...(e.data as object), turn: 2 } }) as SessionEvent)
      .map(e => folder.observe('s', e))
      .find(r => r !== undefined)
    expect(second?.user).toEqual({ hc_user_id: null, dsh_user_id: null })
  })

  it('reads the owner (no principal recorded) as no user', () => {
    const [record] = fold(twoStepTurn({ kind: 'user', rpcId: 'r1' }))
    expect(record?.user).toEqual({ hc_user_id: null, dsh_user_id: null })
  })

  it('keeps the first person when two people queue into one turn', () => {
    const events = twoStepTurn()
    events.splice(9, 0, userMessage(1600, { ...TENANT_ANNA, principal: { ...TENANT_ANNA.principal, subjectId: '9' } }))
    expect(fold(events)[0]?.user.hc_user_id).toBe(7)
  })

  it('keeps a non-numeric subject as dsh_user_id only', () => {
    expect(userOfSource({ principal: { kind: 'tenant', subjectId: 'oidc|x' } })).toEqual({ hc_user_id: null, dsh_user_id: 'oidc|x' })
    expect(userOfSource({ principal: { kind: 'owner' } })).toBeUndefined()
    expect(userOfSource(undefined)).toBeUndefined()
  })

  it('sends null tokens, not zero, when the accounting cannot be proven', () => {
    const events = twoStepTurn()
    events[3] = message(900, { step: 1, firstToken: 830, usage: { outputTokens: 3 } })
    const [record] = fold(events)
    expect(record?.tokens).toBeNull()
    expect(record?.steps).toBe(2)
  })

  it('sends a cache bucket an attempt did not report as null, never 0', () => {
    const noCache = { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
    const events = twoStepTurn()
    events[3] = message(900, { step: 1, firstToken: 830, usage: noCache })
    events[8] = message(2500, { step: 2, firstToken: 1700, usage: noCache })
    expect(fold(events)[0]?.tokens).toEqual({ input: 200, output: 40, cache_read: null, cache_write: null })
  })

  it('sends null TTFT when the first step produced no token', () => {
    const events = twoStepTurn()
    events[3] = message(900, { step: 1 })
    expect(fold(events)[0]?.ttft_ms).toBeNull()
  })

  it.each([
    [{ kind: 'completed' }, 'ok', null],
    [{ kind: 'max-tokens' }, 'ok', 'max-tokens'],
    [{ kind: 'aborted', reason: { kind: 'user' } }, 'aborted', null],
    [{ kind: 'error', error: { code: 'HTTP_429', message: 'rate limited' } }, 'error', 'HTTP_429'],
    [{ kind: 'blocked' }, 'error', 'blocked'],
    [{ kind: 'interrupted' }, 'error', 'interrupted'],
  ])('maps turn end %j to %s/%s', (reason, status, code) => {
    const [record] = fold(twoStepTurn(TENANT_ANNA, reason))
    expect(record?.status).toBe(status)
    expect(record?.error_code).toBe(code)
  })

  it('sends nothing for a turn with no step', () => {
    expect(fold([
      event(0, 'turn/start', { turn: 1 }),
      event(5, 'turn/end', { turn: 1, reason: { kind: 'blocked' } }),
    ])).toEqual([])
  })

  it('skips a turn whose start it never saw', () => {
    expect(fold(twoStepTurn().slice(1))).toEqual([])
  })

  it('sends workspace null for a session in no workspace', () => {
    expect(fold(twoStepTurn(), context({ workspaceOf: () => null }))[0]?.workspace_id).toBeNull()
  })

  it('falls back to the session route when no attempt named one', () => {
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(10, 'step/start', { turn: 1, step: 1 }),
      event(20, 'step/end', { turn: 1, step: 1 }),
      event(30, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'NETWORK', message: 'x' } } }),
    ]
    const [record] = fold(events, context({ currentRoute: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }))
    expect(record).toMatchObject({ provider: 'deepseek', model: 'deepseek-chat', tokens: null, status: 'error', error_code: 'NETWORK' })
    expect(fold(events)[0]).toMatchObject({ provider: 'unknown', model: 'unknown' })
  })

  it('lists every route when a turn used more than one, and names the last', () => {
    const events = twoStepTurn()
    events[8] = message(2500, { step: 2, provider: 'deepseek', model: 'deepseek-chat' })
    const [record] = fold(events)
    expect(record).toMatchObject({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(record?.routes).toEqual([
      { provider: 'anthropic', model: 'claude-opus-5-5' },
      { provider: 'deepseek', model: 'deepseek-chat' },
    ])
  })

  it('forgets an open turn of a disposed session', () => {
    const folder = new TurnFolder(context())
    folder.observe('s', event(0, 'turn/start', { turn: 1 }))
    expect(folder.openTurns).toBe(1)
    folder.forget('s')
    expect(folder.openTurns).toBe(0)
  })
})

/** {@link twoStepTurn} with `extra` events inserted after the step's first assistant message. */
function turnWith(...extra: SessionEvent[]): SessionEvent[] {
  const events = twoStepTurn()
  events.splice(4, 0, ...extra)
  return events
}

function skillCall(time: number, args: string, callId = `s${time}`): SessionEvent {
  return event(time, 'tool/call', { turn: 1, step: 1, callId, name: 'skill', arguments: args })
}

function commandRun(time: number, name: unknown): SessionEvent {
  return event(time, 'command/run', { commandId: `cmd-${time}`, name, args: '', source: { kind: 'user' } })
}

function skillInvocation(time: number, name: string): SessionEvent {
  return userMessage(time, { kind: 'skill-invocation', name, form: 'instructions' })
}

describe('TurnFolder: skill and command names', () => {
  it('counts a skill tool call by the skill it loads', () => {
    const [record] = fold(turnWith(
      skillCall(895, '{"name":"reserves"}'),
      skillCall(896, '{"name":"regulation-check"}'),
      skillCall(897, '{"name":"reserves"}'),
    ))
    expect(record?.tool_calls).toEqual({ 'bash': 1, 'skill:reserves': 2, 'skill:regulation-check': 1 })
  })

  it.each([
    ['no name', '{}'],
    ['a blank name', '{"name":"  "}'],
    ['a non-string name', '{"name":7}'],
    ['unreadable JSON', '{"name":'],
    ['a non-object', '"reserves"'],
    ['null', 'null'],
  ])('counts a skill call with %s as plain skill', (_, args) => {
    expect(fold(turnWith(skillCall(895, args)))[0]?.tool_calls).toEqual({ bash: 1, skill: 1 })
  })

  it('reads a skill name only from string arguments', () => {
    expect(skillNameOf({ name: 'reserves' })).toBeUndefined()
    expect(skillNameOf(' {"name":" regulation "} ')).toBe('regulation')
  })

  it('counts a slash command run inside a turn', () => {
    const [record] = fold(turnWith(commandRun(895, 'regulation-request')))
    expect(record?.tool_calls).toEqual({ 'bash': 1, 'cmd:regulation-request': 1 })
  })

  it('counts a slash command run between turns in the session\'s next turn', () => {
    const folder = new TurnFolder(context())
    expect(folder.observe('s', commandRun(-20, 'regulation-request'))).toBeUndefined()
    expect(folder.observe('s', commandRun(-10, 'regulation-request'))).toBeUndefined()
    folder.observe('other', commandRun(-5, 'compact'))
    expect(folder.openTurns).toBe(0)
    const records = twoStepTurn().map(e => folder.observe('s', e)).filter(r => r !== undefined)
    expect(records[0]?.tool_calls).toEqual({ 'cmd:regulation-request': 2, 'bash': 1 })
    // Counted once: the turn after has none of them.
    const next = twoStepTurn()
      .map(e => ({ ...e, data: { ...(e.data as object), turn: 2 } }) as SessionEvent)
      .map(e => folder.observe('s', e))
      .find(r => r !== undefined)
    expect(next?.tool_calls).toEqual({ bash: 1 })
  })

  it('drops a pending command when its session is disposed', () => {
    const folder = new TurnFolder(context())
    folder.observe('s', commandRun(-10, 'regulation-request'))
    folder.forget('s')
    const record = twoStepTurn().map(e => folder.observe('s', e)).find(r => r !== undefined)
    expect(record?.tool_calls).toEqual({ bash: 1 })
  })

  it.each([['a blank', '  '], ['a missing', undefined], ['a non-string', 3]])('ignores a command with %s name', (_, name) => {
    const folder = new TurnFolder(context())
    folder.observe('s', commandRun(-10, name))
    const record = turnWith(commandRun(895, name)).map(e => folder.observe('s', e)).find(r => r !== undefined)
    expect(record?.tool_calls).toEqual({ bash: 1 })
    expect(folder.observe('s', event(1, 'command/run', undefined))).toBeUndefined()
  })

  it('counts a user-invoked skill as both its command and its skill', () => {
    const [record] = fold(turnWith(skillInvocation(12, 'reserves')))
    expect(record?.tool_calls).toEqual({ 'cmd:reserves': 1, 'skill:reserves': 1, 'bash': 1 })
  })

  it('does not count the model reloading a skill the user just invoked, but counts a later load', () => {
    const [record] = fold(turnWith(
      skillInvocation(12, 'regulation'),
      skillCall(895, '{"name":"regulation"}'),
      skillCall(896, '{"name":"regulation"}'),
      skillCall(897, '{"name":"reserves"}'),
    ))
    expect(record?.tool_calls).toEqual({ 'cmd:regulation': 1, 'skill:regulation': 2, 'skill:reserves': 1, 'bash': 1 })
  })

  it('reads a skill invocation only from a skill-invocation source with a name', () => {
    expect(invokedSkillOf({ kind: 'skill-invocation', name: ' reserves ' })).toBe('reserves')
    expect(invokedSkillOf({ kind: 'skill-invocation', name: ' ' })).toBeUndefined()
    expect(invokedSkillOf({ kind: 'skill-invocation' })).toBeUndefined()
    expect(invokedSkillOf({ kind: 'user', name: 'reserves' })).toBeUndefined()
    expect(invokedSkillOf(null)).toBeUndefined()
    expect(invokedSkillOf('skill-invocation')).toBeUndefined()
  })

  it('cuts an over-long skill name to the bound', () => {
    const [record] = fold(turnWith(skillCall(895, JSON.stringify({ name: 'x'.repeat(300) }))))
    const key = Object.keys(record?.tool_calls ?? {}).find(name => name.startsWith('skill:'))
    expect(key).toBe(`skill:${'x'.repeat(194)}`)
  })
})

describe('TurnFolder: session title and agent preset', () => {
  it('sends the session title and agent preset the Host reports when the turn ends', () => {
    const asked: string[] = []
    const [record] = fold(twoStepTurn(), context({
      sessionTitle: (id) => { asked.push(id); return 'Нормативка: резервы 2026 — от anna' },
      agentPreset: () => 'methodologist',
    }), 'svc-1')
    expect(record).toMatchObject({ session_title: 'Нормативка: резервы 2026 — от anna', agent_preset: 'methodologist' })
    expect(asked).toEqual(['svc-1'])
  })

  it('sends a blank title or preset as null and cuts long ones', () => {
    const [blank] = fold(twoStepTurn(), context({ sessionTitle: () => '  ', agentPreset: () => '' }))
    expect(blank).toMatchObject({ session_title: null, agent_preset: null })
    const [long] = fold(twoStepTurn(), context({ sessionTitle: () => `${'т'.repeat(199)}😀😀`, agentPreset: () => 'p'.repeat(300) }))
    expect(long?.session_title).toBe(`${'т'.repeat(199)}😀`)
    expect(long?.agent_preset).toHaveLength(200)
  })

  it('sends a non-string title or preset as null', () => {
    const record = conform({ ...fold(twoStepTurn())[0]!, session_title: 5 as unknown as string, agent_preset: {} as unknown as string })
    expect(record).toMatchObject({ session_title: null, agent_preset: null })
  })
})

describe('turnIdOf', () => {
  it('keeps a contract-safe session id readable and hashes anything else', () => {
    expect(turnIdOf('session-abc', 4)).toBe('session-abc:4')
    expect(turnIdOf('3f2a0c1e-7d3b-4c55-9a8e-0f1b2c3d4e5f', 12)).toBe('3f2a0c1e-7d3b-4c55-9a8e-0f1b2c3d4e5f:12')
    const hashed = turnIdOf('has space', 1)
    expect(hashed).toMatch(/^h:[0-9a-f]{40}:1$/)
    expect(turnIdOf('x'.repeat(200), 1)).toMatch(/^h:[0-9a-f]{40}:1$/)
    expect(turnIdOf('cc', 1)).toMatch(/^h:[0-9a-f]{40}:1$/)
    expect(turnIdOf('hermes:x', 1)).toMatch(/^h:[0-9a-f]{40}:1$/)
    expect(turnIdOf('ccx', 1)).toBe('ccx:1')
  })
})

describe('conform: every record within hc\'s per-field bounds', () => {
  it('is applied to every folded record (fold-level, out-of-bounds input)', () => {
    const events = twoStepTurn()
    events[3] = message(900, { step: 1, firstToken: 830, model: 'm'.repeat(300) })
    events[8] = message(2500, { step: 2, firstToken: 1700, model: 'm'.repeat(300) })
    events.splice(5, 0, event(950, 'tool/call', { turn: 1, step: 1, callId: 'c2', name: '', arguments: '{}' }))
    const [record] = fold(events, context(), 's'.repeat(300))
    expect(record?.session_id).toMatch(/^h:[0-9a-f]{40}$/u)
    expect(record?.model).toHaveLength(200)
    expect(record?.tool_calls).toEqual({ bash: 1 })
  })

  it('derives the same hashed ids every time (stable across resends)', () => {
    const long = 's'.repeat(300)
    expect(turnIdOf(long, 3)).toBe(turnIdOf(long, 3))
    expect(conform({ ...base(), session_id: long }).session_id).toBe(conform({ ...base(), session_id: long }).session_id)
  })

  it('cuts by code point, never splitting a surrogate pair', () => {
    const model = `${'m'.repeat(199)}😀tail`
    const cutModel = conform({ ...base(), model }).model
    expect(Array.from(cutModel)).toHaveLength(200)
    expect(cutModel.endsWith('😀')).toBe(true)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u.test(cutModel)).toBe(false)
  })

  // Every string field hc stores, so a split pair or a lone surrogate can never fail a whole batch (#31 R1 K3-K5).
  const lone = (record: UsageTurnRecord): boolean => /[\uD800-\uDFFF]/u.test(JSON.stringify(record))
  const roundTrips = (record: UsageTurnRecord): boolean => {
    const json = JSON.stringify(record)
    return new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(json)) === json
  }
  const withEveryString = (text: string): UsageTurnRecord => ({
    ...base(),
    session_id: `s${text}`,
    workspace_id: `w${text}`,
    user: { hc_user_id: 7, dsh_user_id: `u${text}` },
    provider: text,
    model: text,
    routes: [{ provider: text, model: text }, { provider: 'p', model: 'm' }],
    tool_calls: { [text]: 2, read: 1 },
    error_code: text,
    session_title: text,
    agent_preset: text,
  })

  it.each([
    ['a pair split by the cut', `${'x'.repeat(199)}😀`],
    ['a lone high surrogate in the input', 'bad\uD83D name'],
    ['a lone low surrogate in the input', 'bad\uDE00 name'],
    ['a lone surrogate at the cut', `${'x'.repeat(199)}\uD83D`],
  ])('leaves no lone surrogate in any string field: %s', (_, text) => {
    const record = conform(withEveryString(text))
    expect(lone(record)).toBe(false)
    expect(roundTrips(record)).toBe(true)
    expect(Object.keys(record.tool_calls).every(key => key.isWellFormed())).toBe(true)
    const strings = [
      record.session_id, record.workspace_id, record.user.dsh_user_id, record.provider, record.model, record.error_code,
      record.session_title, record.agent_preset,
    ]
    for (const value of strings) {
      expect(value === null || value.isWellFormed()).toBe(true)
    }
  })

  it('keeps well-formed astral characters intact', () => {
    const record = conform(withEveryString('model 😀'))
    expect(record.model).toBe('model 😀')
    expect(record.tool_calls['model 😀']).toBe(2)
    expect(record.routes?.[0]).toEqual({ provider: 'model 😀', model: 'model 😀' })
  })

  it('never sends ended_at before started_at when the clock steps back', () => {
    const events = twoStepTurn()
    events[10] = event(-5000, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    const [record] = fold(events)
    expect(record?.ended_at).toBe(record?.started_at)
    expect(record?.duration_ms).toBe(0)
  })

  const base = (): UsageTurnRecord => {
    const [record] = fold(twoStepTurn())
    if (record === undefined) throw new Error('no record')
    return record
  }

  it('leaves an in-bounds record unchanged', () => {
    expect(conform(base())).toEqual(base())
  })

  it('sends a user id above 10^12 as unknown, keeping the dsh id', () => {
    expect(userOfSource({ principal: { kind: 'tenant', subjectId: '1234567890123' } }))
      .toEqual({ hc_user_id: null, dsh_user_id: '1234567890123' })
    expect(conform({ ...base(), user: { hc_user_id: MAX_COUNT + 1, dsh_user_id: 'x' } }).user.hc_user_id).toBeNull()
  })

  it('hashes a blank or over-long session id and dsh user id', () => {
    expect(conform({ ...base(), session_id: ' ' }).session_id).toMatch(/^h:[0-9a-f]{40}$/u)
    expect(conform({ ...base(), session_id: 's'.repeat(201) }).session_id).toMatch(/^h:[0-9a-f]{40}$/u)
    expect(conform({ ...base(), user: { hc_user_id: null, dsh_user_id: 'u'.repeat(201) } }).user.dsh_user_id).toMatch(/^h:/u)
  })

  it('bounds the error code, provider and model', () => {
    const record = conform({ ...base(), error_code: 'e'.repeat(300), provider: '  ', model: 'm'.repeat(300) })
    expect(record.error_code).toHaveLength(200)
    expect(record.provider).toBe('unknown')
    expect(record.model).toHaveLength(200)
    expect(conform({ ...base(), error_code: 42 as unknown as string }).error_code).toBe('42')
  })

  it('drops an empty tool name, which would reject the record', () => {
    const events = twoStepTurn()
    events.splice(5, 0, event(950, 'tool/call', { turn: 1, step: 1, callId: 'c2', name: '', arguments: '{}' }))
    expect(fold(events)[0]?.tool_calls).toEqual({ bash: 1 })
  })

  it('sends an out-of-range count as not measured and clamps required ones', () => {
    const tokens = { input: MAX_COUNT + 1, output: 1, cache_read: null, cache_write: null }
    const record = conform({ ...base(), tokens, duration_ms: MAX_COUNT * 2, ttft_ms: -1 })
    expect(record.tokens).toEqual({ input: null, output: 1, cache_read: null, cache_write: null })
    expect(record.duration_ms).toBe(MAX_COUNT)
    expect(record.ttft_ms).toBeNull()
  })

  it('caps routes at the contract maximum', () => {
    const routes = Array.from({ length: 60 }, (_, i) => ({ provider: 'p', model: `m${i}` }))
    expect(conform({ ...base(), routes }).routes).toHaveLength(50)
  })

  it('sends an empty or over-long workspace id as no workspace', () => {
    expect(conform({ ...base(), workspace_id: '' }).workspace_id).toBeNull()
    expect(conform({ ...base(), workspace_id: 'w'.repeat(201) }).workspace_id).toBeNull()
  })
})
