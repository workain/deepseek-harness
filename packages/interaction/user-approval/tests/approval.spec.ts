import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { carrierKeyOf, createScope } from '@deepseek-ai/dsh-scope'
import type { Scope } from '@deepseek-ai/dsh-scope'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ApprovalService, { ApprovalOutcome, ApprovalRequest, MEMBER_ANSWER_LIMIT_MS, MEMBER_ANSWERED_TOOL, setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'

// Keep the Agent structural while exercising committed events on a real managed Session.
function fakeAgent(ctx: Context, seed: Array<{ type: 'turn/start' | 'turn/end' | 'user/message' }> = [{ type: 'turn/start' }, { type: 'user/message' }]): { agent: Agent; appended: Array<{ type: string; data: Record<string, unknown> }> } {
  const appended: Array<{ type: string; data: Record<string, unknown> }> = []
  const session = ctx.sessions.create()
  for (const event of seed) {
    switch (event.type) {
      case 'turn/start': session.append('turn/start', { turn: 1 }); break
      case 'turn/end': session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }); break
      case 'user/message': session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'seed' }] }), { surfaceOp: 'append' }); break
    }
  }
  ctx.on('session/event', (subject, event) => {
    if (subject === session && (event.type === 'approval/asked' || event.type === 'approval/decided')) {
      appended.push({ type: event.type, data: { ...event.data } })
    }
  })
  return { agent: { session } as Agent, appended }
}

async function context(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  return ctx
}

async function mounted(): Promise<Context> {
  const ctx = await context()
  await ctx.plugin(ApprovalService)
  return ctx
}

function requestOf(agent: Agent, overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return { agent, toolName: 'echo', ...overrides }
}

describe('ApprovalService.request', () => {
  it('throws before appending anything when no turn has ever opened (idle ask)', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx, [])

    await expect(ctx.approval.request(requestOf(agent))).rejects.toThrow(/outside an open turn/)
    expect(appended).toHaveLength(0)
  })

  it('throws between turns — a closed turn does not satisfy the enclosure precondition', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx, [{ type: 'turn/start' }, { type: 'turn/end' }])

    await expect(ctx.approval.request(requestOf(agent))).rejects.toThrow(/outside an open turn/)
    expect(appended).toHaveLength(0)
  })

  it('fails closed to unavailable when nobody listens, auditing the asked/decided pair', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx)

    const outcome = await ctx.approval.request(requestOf(agent, { callId: ToolCallId('call-1'), reason: 'hook says ask' }))

    expect(outcome).toBe('unavailable')
    expect(appended.map(e => e.type)).toEqual(['approval/asked', 'approval/decided'])
    const [asked, decided] = appended
    expect(asked?.data).toMatchObject({ toolName: 'echo', callId: 'call-1', reason: 'hook says ask' })
    expect(decided?.data).toMatchObject({ outcome: 'unavailable' })
    expect(decided?.data['id']).toBe(asked?.data['id'])
  })

  it('omits absent optional fields from the asked audit event', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx)

    await ctx.approval.request(requestOf(agent))

    expect(Object.keys(appended[0]?.data ?? {}).sort()).toEqual(['id', 'toolName'])
  })

  it('preserves readonly request fields with an owned signal for scoped dispatch and audit', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx)
    let scope!: Scope
    const scopeFiber = await ctx.plugin(Object.assign((inner: Context) => {
      scope = createScope(inner, agent)
    }, { inject: ['approval'] }))
    let received: ApprovalRequest | undefined
    let carrier: unknown
    scope.ctx.on('approval/request', function (req) {
      received = req
      carrier = carrierKeyOf(this)
      return Promise.resolve<ApprovalOutcome>('allowed-once')
    })
    const request = requestOf(agent, {
      toolName: 'scoped-tool',
      callId: ToolCallId('scoped-call'),
      reason: 'scoped reason',
    })

    await expect(ctx.approval.request(request)).resolves.toBe('allowed-once')
    expect(carrier).toBe(agent)
    expect(received).toMatchObject(request)
    expect(received?.signal).toBeInstanceOf(AbortSignal)
    expect(request.signal).toBeUndefined()
    expect(appended).toHaveLength(2)
    expect(appended[0]?.data).toMatchObject({
      toolName: 'scoped-tool',
      callId: 'scoped-call',
      reason: 'scoped reason',
    })
    expect(appended[1]?.data).toMatchObject({ outcome: 'allowed-once' })
    expect(appended[1]?.data['id']).toBe(appended[0]?.data['id'])
    await scopeFiber.dispose()
  })

  it('contains an approval/asked observer throw after append and still completes the pair', async () => {
    const ctx = await context()
    await ctx.plugin(ApprovalService)
    const session = ctx.sessions.create(SessionId('asked-observer-throw'))
    session.append('turn/start', { turn: 1 })
    const agent = { session } as unknown as Agent
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    ctx.on('session/event', (_session, event) => {
      if (event.type === 'approval/asked') throw new Error('observer failed after asked append')
    })
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))

    await expect(ctx.approval.request(requestOf(agent))).resolves.toBe('allowed-once')

    const audit = session.snapshotEvents().filter(event => event.type.startsWith('approval/'))
    const asked = session.snapshotEvents().find((event): event is SessionEvent<'approval/asked'> => event.type === 'approval/asked')
    const decided = session.snapshotEvents().find((event): event is SessionEvent<'approval/decided'> => event.type === 'approval/decided')
    expect(audit.map(event => event.type)).toEqual(['approval/asked', 'approval/decided'])
    expect(decided?.data.id).toBe(asked?.data.id)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('session/event listener threw: Error: observer failed after asked append'))
  })

  it('contains an approval/decided observer throw after append and still resolves', async () => {
    const ctx = await context()
    await ctx.plugin(ApprovalService)
    const session = ctx.sessions.create(SessionId('decided-observer-throw'))
    session.append('turn/start', { turn: 1 })
    const agent = { session } as unknown as Agent
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    ctx.on('session/event', (_session, event) => {
      if (event.type === 'approval/decided') throw new Error('observer failed after decided append')
    })
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('rejected'))

    await expect(ctx.approval.request(requestOf(agent))).resolves.toBe('rejected')

    const audit = session.snapshotEvents().filter(event => event.type.startsWith('approval/'))
    const asked = session.snapshotEvents().find((event): event is SessionEvent<'approval/asked'> => event.type === 'approval/asked')
    const decided = session.snapshotEvents().find((event): event is SessionEvent<'approval/decided'> => event.type === 'approval/decided')
    expect(audit.map(event => event.type)).toEqual(['approval/asked', 'approval/decided'])
    expect(decided?.data).toMatchObject({ id: asked?.data.id, outcome: 'rejected' })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('session/event listener threw: Error: observer failed after decided append'))
  })

  it('propagates an append failure that prevented audit log growth', async () => {
    const ctx = await mounted()
    const failure = new Error('append failed before log growth')
    const { agent } = fakeAgent(ctx)
    vi.spyOn(agent.session, 'append').mockImplementation(() => { throw failure })

    await expect(ctx.approval.request(requestOf(agent))).rejects.toBe(failure)
  })

  it('returns the first answering listener outcome (single decision slot)', async () => {
    const ctx = await mounted()
    const { agent } = fakeAgent(ctx)
    let secondRan = false
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    ctx.on('approval/request', () => {
      secondRan = true
      return Promise.resolve<ApprovalOutcome>('rejected')
    })

    await expect(ctx.approval.request(requestOf(agent))).resolves.toBe('allowed-once')
    expect(secondRan).toBe(false)
  })

  it('lets a non-owning listener delegate via next() down to the fail-closed default', async () => {
    const ctx = await mounted()
    const { agent } = fakeAgent(ctx)
    ctx.on('approval/request', (_req, next) => next())

    await expect(ctx.approval.request(requestOf(agent))).resolves.toBe('unavailable')
  })

  it('dispatches to global and matching agent-scoped listeners, never a foreign scope', async () => {
    const ctx = await mounted()
    const { agent: agentA } = fakeAgent(ctx)
    const { agent: agentB } = fakeAgent(ctx)
    let scopeA!: Scope
    let scopeB!: Scope
    const scopesFiber = await ctx.plugin(Object.assign((inner: Context) => {
      scopeA = createScope(inner, agentA)
      scopeB = createScope(inner, agentB)
    }, { inject: ['approval'] }))
    const heard: string[] = []
    ctx.on('approval/request', (req, next) => {
      heard.push(req.agent === agentA ? 'global:A' : 'global:B')
      return next()
    })
    scopeA.ctx.on('approval/request', (_req, next) => {
      heard.push('scoped:A')
      return next()
    })
    scopeB.ctx.on('approval/request', (_req, next) => {
      heard.push('scoped:B')
      return next()
    })

    await expect(ctx.approval.request(requestOf(agentA))).resolves.toBe('unavailable')
    await expect(ctx.approval.request(requestOf(agentB))).resolves.toBe('unavailable')

    expect(heard).toEqual(['global:A', 'scoped:A', 'global:B', 'scoped:B'])
    await scopesFiber.dispose()
  })

  it('keys the scoped dispatch carrier to the exact request agent', async () => {
    const ctx = await mounted()
    const { agent } = fakeAgent(ctx)
    let scope!: Scope
    const scopeFiber = await ctx.plugin(Object.assign((inner: Context) => {
      scope = createScope(inner, agent)
    }, { inject: ['approval'] }))
    let seenKey: object | undefined
    scope.ctx.on('approval/request', function (req, next) {
      seenKey = carrierKeyOf(this)
      expect(req.agent).toBe(agent)
      return next()
    })

    await expect(ctx.approval.request(requestOf(agent))).resolves.toBe('unavailable')

    expect(seenKey).toBe(agent)
    await scopeFiber.dispose()
  })

  it('contains a throwing answerer as unavailable', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx)
    ctx.on('approval/request', () => Promise.reject(new Error('transport died')))

    await expect(ctx.approval.request(requestOf(agent))).resolves.toBe('unavailable')
    expect(appended[1]?.data).toMatchObject({ outcome: 'unavailable' })
  })

  it('normalizes a rogue non-vocabulary answer to unavailable', async () => {
    const ctx = await mounted()
    const { agent } = fakeAgent(ctx)
    // A JS answerer can return anything; the seam must not leak it into
    // callers' closed-union switches.
    ctx.on('approval/request', () => Promise.resolve('yolo' as ApprovalOutcome))

    await expect(ctx.approval.request(requestOf(agent))).resolves.toBe('unavailable')
  })

  it('settles cancelled immediately on an already-aborted signal without asking anyone', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx)
    let asked = false
    ctx.on('approval/request', () => {
      asked = true
      return Promise.resolve<ApprovalOutcome>('allowed-once')
    })

    const outcome = await ctx.approval.request(requestOf(agent, { signal: AbortSignal.abort() }))

    expect(outcome).toBe('cancelled')
    expect(asked).toBe(false)
    expect(appended.map(e => e.type)).toEqual(['approval/asked', 'approval/decided'])
    expect(appended[1]?.data).toMatchObject({ outcome: 'cancelled' })
  })

  it('resolves cancelled when the signal aborts mid-question and discards the late answer', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx)
    let settleLate: ((outcome: ApprovalOutcome) => void) | undefined
    ctx.on('approval/request', () => new Promise<ApprovalOutcome>((resolve) => { settleLate = resolve }))
    const controller = new AbortController()

    const pending = ctx.approval.request(requestOf(agent, { signal: controller.signal }))
    controller.abort()
    await expect(pending).resolves.toBe('cancelled')

    // The answerer settles after the fact: no second decided event appears.
    settleLate?.('allowed-once')
    await Promise.resolve()
    expect(appended.filter(e => e.type === 'approval/decided')).toHaveLength(1)
    expect(appended[1]?.data).toMatchObject({ outcome: 'cancelled' })
  })

  it('names nobody when the request was withdrawn just after somebody answered', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx)
    const withdrawn = new AbortController()
    ctx.on('approval/request', (req) => {
      req.answeredBy?.({ kind: 'owner' })
      withdrawn.abort()
      return Promise.resolve('allowed-once')
    })
    await expect(ctx.approval.request(requestOf(agent, {
      toolName: MEMBER_ANSWERED_TOOL, membersMayAnswer: true, signal: withdrawn.signal,
    }))).resolves.toBe('cancelled')
    expect(appended[1]?.data).toEqual({ id: appended[0]?.data.id, outcome: 'cancelled' })
  })

  it('names nobody when the policy changed to never just after somebody said yes', async () => {
    const ctx = await mounted()
    const { agent: base, appended } = fakeAgent(ctx)
    const agent = { ...base, inject: vi.fn<Agent['inject']>() } as Agent
    ctx.on('approval/request', (req) => {
      req.answeredBy?.({ kind: 'owner' })
      ctx.approval.setPolicy(agent, 'never')
      return Promise.resolve('allowed-once')
    })
    await expect(ctx.approval.request(requestOf(agent, { toolName: MEMBER_ANSWERED_TOOL, membersMayAnswer: true }))).resolves.toBe('rejected')
    expect(appended[1]?.data).toEqual({ id: appended[0]?.data.id, outcome: 'rejected' })
  })

  it('is unavailable, not cancelled, when the time of the caller runs out', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx)
    ctx.on('approval/request', () => new Promise<never>(() => {}))
    const signal = AbortSignal.any([new AbortController().signal, AbortSignal.timeout(5)])
    await expect(ctx.approval.request(requestOf(agent, { signal }))).resolves.toBe('unavailable')
    await expect(ctx.approval.request(requestOf(agent, { signal }))).resolves.toBe('unavailable')
    expect(appended.filter(event => event.type === 'approval/decided').map(event => event.data.outcome)).toEqual(['unavailable', 'unavailable'])
  })

  describe('the time limit of a request that members may answer', () => {
    const waiting = async (request: Partial<ApprovalRequest>) => {
      const ctx = await mounted()
      const { agent } = fakeAgent(ctx)
      let signal: AbortSignal | undefined
      let answer: ((outcome: ApprovalOutcome) => void) | undefined
      ctx.on('approval/request', (req) => {
        signal = req.signal
        return new Promise((resolve) => { answer = resolve })
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      onTestFinished(() => { vi.useRealTimers() })
      const outcome = vi.fn()
      void ctx.approval.request(requestOf(agent, request)).then(outcome)
      await vi.advanceTimersByTimeAsync(MEMBER_ANSWER_LIMIT_MS - 1)
      expect(outcome).not.toHaveBeenCalled()
      return { outcome, signal: () => signal, answer: (value: ApprovalOutcome) => { answer?.(value) } }
    }

    it.each([
      ['without a limit of its caller', () => undefined],
      ['whose caller would wait longer', () => new AbortController().signal],
    ])('ends one %s after 30 minutes', async (_name, signal) => {
      const own = signal()
      const request = await waiting({ toolName: MEMBER_ANSWERED_TOOL, membersMayAnswer: true, ...own === undefined ? {} : { signal: own } })
      await vi.advanceTimersByTimeAsync(1)
      expect(request.outcome).toHaveBeenCalledWith('unavailable')
      expect(request.signal()?.aborted).toBe(true)
    })

    it('leaves nothing running after an answer', async () => {
      const request = await waiting({ toolName: MEMBER_ANSWERED_TOOL, membersMayAnswer: true })
      expect(vi.getTimerCount()).toBe(1)
      request.answer('allowed-once')
      await vi.advanceTimersByTimeAsync(0)
      expect(request.outcome).toHaveBeenCalledWith('allowed-once')
      expect(vi.getTimerCount()).toBe(0)
    })

    it.each([
      ['another tool', { toolName: 'bash', membersMayAnswer: true } as const],
      ['a request without the marker', { toolName: MEMBER_ANSWERED_TOOL }],
    ])('does not apply to %s', async (_name, request) => {
      const { outcome, answer } = await waiting(request)
      await vi.advanceTimersByTimeAsync(MEMBER_ANSWER_LIMIT_MS)
      expect(outcome).not.toHaveBeenCalled()
      answer('rejected')
      await vi.advanceTimersByTimeAsync(0)
      expect(outcome).toHaveBeenCalledWith('rejected')
    })
  })

  it('discards a late REJECTION after abort without an unhandled rejection', async () => {
    const ctx = await mounted()
    const { agent } = fakeAgent(ctx)
    let rejectLate: ((error: Error) => void) | undefined
    ctx.on('approval/request', () => new Promise<ApprovalOutcome>((_resolve, reject) => { rejectLate = reject }))
    const controller = new AbortController()

    const pending = ctx.approval.request(requestOf(agent, { signal: controller.signal }))
    controller.abort()
    await expect(pending).resolves.toBe('cancelled')

    rejectLate?.(new Error('answered too late'))
    // Drain microtasks: the contained rejection must not escape the seam.
    await new Promise((resolve) => { setTimeout(resolve, 0) })
  })

  it('resolves the answer when the signal never aborts', async () => {
    const ctx = await mounted()
    const { agent } = fakeAgent(ctx)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('rejected'))
    const controller = new AbortController()

    await expect(ctx.approval.request(requestOf(agent, { signal: controller.signal }))).resolves.toBe('rejected')
  })

  it('issues a fresh id per request', async () => {
    const ctx = await mounted()
    const { agent, appended } = fakeAgent(ctx)

    await ctx.approval.request(requestOf(agent))
    await ctx.approval.request(requestOf(agent))

    const ids = appended.filter(e => e.type === 'approval/asked').map(e => e.data['id'])
    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
  })

  it('drops a disposed plugin listener from the chain (HMR safety)', async () => {
    const ctx = await mounted()
    const { agent } = fakeAgent(ctx)
    const fiber = await ctx.plugin((inner: Context) => {
      inner.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    })
    await expect(ctx.approval.request(requestOf(agent))).resolves.toBe('allowed-once')

    await fiber.dispose()
    await expect(ctx.approval.request(requestOf(agent))).resolves.toBe('unavailable')
  })
})

describe('pending approval settlement', () => {
  it('rejects concurrent session requests, cancels answerers, and ignores late grants without affecting another session', async () => {
    const ctx = await mounted()
    const first = fakeAgent(ctx)
    const second = fakeAgent(ctx)
    const agent = { ...first.agent, inject: vi.fn<Agent['inject']>() } as Agent
    const other = { ...second.agent, inject: vi.fn<Agent['inject']>() } as Agent
    const entered = Promise.withResolvers<undefined>()
    const replies: Array<ReturnType<typeof Promise.withResolvers<ApprovalOutcome>>> = []
    const signals: AbortSignal[] = []
    ctx.on('approval/request', (req) => {
      expect(req.signal).toBeDefined()
      signals.push(req.signal!)
      const reply = Promise.withResolvers<ApprovalOutcome>()
      replies.push(reply)
      if (replies.length === 3) entered.resolve(undefined)
      return reply.promise
    })
    const caller = new AbortController()
    const remove = vi.spyOn(caller.signal, 'removeEventListener')
    const requests = [
      ctx.approval.request(requestOf(agent, { signal: caller.signal })),
      ctx.approval.request(requestOf(agent)),
    ]
    const foreign = ctx.approval.request(requestOf(other))
    await entered.promise
    const before = first.agent.session.snapshotEvents().length
    ctx.approval.setPolicy(agent, 'ask')
    expect(first.agent.session.snapshotEvents()).toHaveLength(before)
    expect(signals.every(signal => !signal.aborted)).toBe(true)
    ctx.approval.setPolicy(agent, 'never')
    expect(signals.map(signal => signal.aborted)).toEqual([true, true, false])
    expect(caller.signal.aborted).toBe(false)
    await expect(Promise.all(requests)).resolves.toEqual(['rejected', 'rejected'])
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    ctx.approval.setPolicy(agent, 'ask')
    replies[0]!.resolve('allowed-once')
    replies[1]!.reject(new Error('late answerer failure'))
    replies[2]!.resolve('allowed-once')
    await expect(foreign).resolves.toBe('allowed-once')
    const asked = first.appended.filter(event => event.type === 'approval/asked')
    const decided = first.appended.filter(event => event.type === 'approval/decided')
    expect(decided.map(event => event.data)).toEqual(asked.map(event => ({ id: event.data['id'], outcome: 'rejected' })))
    expect(second.appended.at(-1)?.data).toMatchObject({ outcome: 'allowed-once' })
  })

  it('rejects before deferred dispatch when policy switches immediately after request', async () => {
    const ctx = await mounted()
    const { agent: base, appended } = fakeAgent(ctx)
    const agent = { ...base, inject: vi.fn<Agent['inject']>() } as Agent
    const answerer = vi.fn(() => Promise.resolve<ApprovalOutcome>('allowed-once'))
    ctx.on('approval/request', answerer)
    const pending = ctx.approval.request(requestOf(agent))
    ctx.approval.setPolicy(agent, 'never')
    await expect(pending).resolves.toBe('rejected')
    expect(answerer).not.toHaveBeenCalled()
    expect(appended.map(event => event.type)).toEqual(['approval/asked', 'approval/decided'])
  })

  it('keeps caller abort reason and cancellation when abort precedes a policy switch', async () => {
    const ctx = await mounted()
    const { agent: base, appended } = fakeAgent(ctx)
    const agent = { ...base, inject: vi.fn<Agent['inject']>() } as Agent
    const entered = Promise.withResolvers<AbortSignal>()
    const reply = Promise.withResolvers<ApprovalOutcome>()
    ctx.on('approval/request', (req) => { entered.resolve(req.signal!); return reply.promise })
    const caller = new AbortController()
    const pending = ctx.approval.request(requestOf(agent, { signal: caller.signal }))
    const signal = await entered.promise
    const reason = new Error('caller cancellation')
    caller.abort(reason)
    ctx.approval.setPolicy(agent, 'never')
    reply.resolve('allowed-once')
    await expect(pending).resolves.toBe('cancelled')
    expect(signal.reason).toBe(reason)
    expect(appended.at(-1)?.data).toMatchObject({ outcome: 'cancelled' })
  })

  it.each(['answer', 'policy'] as const)('rejects instead of returning an unlogged %s decision when audit append fails', async (settlement) => {
    const ctx = await mounted()
    const { agent: base } = fakeAgent(ctx)
    const agent = { ...base, inject: vi.fn<Agent['inject']>() } as Agent
    const entered = Promise.withResolvers<undefined>()
    const reply = Promise.withResolvers<ApprovalOutcome>()
    ctx.on('approval/request', () => { entered.resolve(undefined); return reply.promise })
    const pending = ctx.approval.request(requestOf(agent))
    const failure = new Error('decided append failed')
    const rejected = expect(pending).rejects.toBe(failure)
    await entered.promise
    const append = agent.session.append.bind(agent.session)
    vi.spyOn(agent.session, 'append').mockImplementation((...args: Parameters<Session['append']>) => {
      if (args[0] === 'approval/policy') return append('approval/policy', { policy: 'never' })
      throw failure
    })
    if (settlement === 'policy') ctx.approval.setPolicy(agent, 'never')
    reply.resolve('allowed-once')
    await rejected
    expect(agent.session.snapshotEvents().filter(event => event.type === 'approval/decided')).toHaveLength(0)
  })

  it('settles pending audit pairs and withdraws answerers on service teardown', async () => {
    const ctx = await context()
    const fiber = await ctx.plugin(ApprovalService)
    const { agent, appended } = fakeAgent(ctx)
    const entered = Promise.withResolvers<AbortSignal>()
    const reply = Promise.withResolvers<ApprovalOutcome>()
    ctx.on('approval/request', (req) => { entered.resolve(req.signal!); return reply.promise })
    const pending = ctx.approval.request(requestOf(agent))
    const signal = await entered.promise
    await fiber.dispose()
    expect(signal.aborted).toBe(true)
    expect(appended.map(event => event.type)).toEqual(['approval/asked', 'approval/decided'])
    await expect(pending).resolves.toBe('cancelled')
    reply.resolve('allowed-once')
    await reply.promise
    expect(appended).toHaveLength(2)
  })
})

describe('approval policy (the approval/policy fold)', () => {
  const NEVER_SENTENCE = 'Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set `sandbox_permissions`).'
  const ASK_SENTENCE = 'Approval prompts are enabled in this session: operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.'

  /**
   * An agent stand-in over a REAL Session — gate and context fold real events;
   * the opened turn satisfies request()'s enclosure precondition.
   */
  function sessionAgent(ctx: Context, id: string): { agent: Agent; session: Session } {
    const session = ctx.sessions.create(SessionId(id))
    session.append('turn/start', { turn: 1 })
    const agent = { id, session } as unknown as Agent
    return { agent, session }
  }

  it('folds to the last event, or undefined without one', async () => {
    const ctx = await mounted()
    const service = ctx.approval
    const { session } = sessionAgent(ctx, 'sess-fold')
    expect(service.overrideOf(session)).toBeUndefined()
    setApprovalPolicy(session, 'never')
    setApprovalPolicy(session, 'ask')
    expect(service.overrideOf(session)).toBe('ask')
    expect(session.snapshotEvents().at(-1)).toMatchObject({ type: 'approval/policy', data: { policy: 'ask' } })
  })

  it('rejects a policy outside the closed vocabulary before appending', () => {
    const append = vi.fn()
    const session = { append } as unknown as Session

    expect(() => { setApprovalPolicy(session, 'sometimes' as Parameters<typeof setApprovalPolicy>[1]) })
      .toThrow('approval policy must be one of "ask" or "never"')
    expect(append).not.toHaveBeenCalled()
  })

  it('defaults an omitted policy to ask', async () => {
    const ctx = await mounted()
    const service = ctx.approval
    service.config = {}
    const { agent } = sessionAgent(ctx, 'sess-bare-config')
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    await expect(service.request({ agent, toolName: 'echo' })).resolves.toBe('allowed-once')
  })

  it('contains an answerer that throws SYNCHRONOUSLY as unavailable', async () => {
    const ctx = await context()
    await ctx.plugin(ApprovalService)
    const { agent } = sessionAgent(ctx, 'sess-syncthrow')
    ctx.on('approval/request', () => { throw new Error('sync bug') })
    await expect(ctx.approval.request({ agent, toolName: 'echo' })).resolves.toBe('unavailable')
  })

  it('a never config rejects deterministically without consulting any answerer', async () => {
    const ctx = await context()
    await ctx.plugin(ApprovalService, { policy: 'never' })
    const consulted = vi.fn()
    ctx.on('approval/request', (_req, next) => { consulted(); return next() })
    const { agent, session } = sessionAgent(ctx, 'sess-gate-1')
    await expect(ctx.approval.request({ agent, toolName: 'bash' })).resolves.toBe('rejected')
    expect(consulted).not.toHaveBeenCalled()
    // The audit pair still lands on the session log.
    expect(session.snapshotEvents().filter(e => e.type === 'approval/asked')).toHaveLength(1)
    expect(session.snapshotEvents().filter(e => e.type === 'approval/decided')).toHaveLength(1)
  })

  it('the gate decides FIRST even against an answerer registered before the service (prepend)', async () => {
    const ctx = await context()
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    await ctx.plugin(ApprovalService, { policy: 'never' })
    const { agent } = sessionAgent(ctx, 'sess-gate-2')
    await expect(ctx.approval.request({ agent, toolName: 'bash' })).resolves.toBe('rejected')
  })

  it('never is unbypassable even by an answerer PREPENDED after the service mounts', async () => {
    // Cordis prepend unshifts ahead of every existing listener, including any gate LISTENER the
    // service could register — which is exactly why the 'never' decision lives inside request()
    // instead. This eager grant would bypass a listener-based gate and therefore must never run.
    const ctx = await context()
    await ctx.plugin(ApprovalService, { policy: 'never' })
    const consulted = vi.fn()
    ctx.on('approval/request', () => { consulted(); return Promise.resolve<ApprovalOutcome>('allowed-once') }, { prepend: true })
    const { agent, appended } = fakeAgent(ctx)
    await expect(ctx.approval.request(requestOf(agent))).resolves.toBe('rejected')
    expect(consulted).not.toHaveBeenCalled()
    expect(appended.map(e => e.type)).toEqual(['approval/asked', 'approval/decided'])
  })

  it('a session override outranks the configured default, in both directions', async () => {
    const ctx = await context()
    await ctx.plugin(ApprovalService, { policy: 'never' })
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    const { agent, session } = sessionAgent(ctx, 'sess-gate-3')
    expect(ctx.approval.overrideOf(session)).toBeUndefined()
    setApprovalPolicy(session, 'ask')
    expect(ctx.approval.overrideOf(session)).toBe('ask')
    await expect(ctx.approval.request({ agent, toolName: 'bash' })).resolves.toBe('allowed-once')
    setApprovalPolicy(session, 'never')
    await expect(ctx.approval.request({ agent, toolName: 'bash' })).resolves.toBe('rejected')
  })

  it('queues a live policy switch for the next model step', async () => {
    const ctx = await context()
    await ctx.plugin(ApprovalService)
    const { agent, session } = sessionAgent(ctx, 'sess-policy-notice')
    const inject = vi.fn<Agent['inject']>()
    const liveAgent = { ...agent, inject } as Agent

    ctx.approval.setPolicy(liveAgent, 'never')
    ctx.approval.setPolicy(liveAgent, 'never')

    expect(ctx.approval.overrideOf(session)).toBe('never')
    expect(inject).toHaveBeenCalledOnce()
    expect(inject.mock.calls[0]?.[0]).toMatchObject({
      content: [{
        type: 'text',
        text: 'The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".',
      }],
      source: { kind: 'user-approval' },
    })

    ctx.approval.setPolicy(liveAgent, 'ask')

    expect(inject.mock.calls[1]?.[0]).toMatchObject({
      content: [{
        type: 'text',
        text: 'The user changed the approval policy from "never ask the user for approval" to "ask the user for approval".',
      }],
    })
  })

  it('contributes the complete current ask or never policy as cache-safe context', async () => {
    const ctx = await context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ApprovalService)
    const askAgent = sessionAgent(ctx, 'sess-sect-ask').agent
    const { agent: neverAgent, session } = sessionAgent(ctx, 'sess-sect-never')
    setApprovalPolicy(session, 'never')
    const contextFor = async (context: object) =>
      (await ctx.systemPrompt.assemble(context)).contexts.find(entry => entry.name === 'approval:policy')?.text
    expect(await contextFor({ agent: askAgent })).toBe(ASK_SENTENCE)
    expect(await contextFor({ agent: neverAgent })).toBe(NEVER_SENTENCE)
    // A bare assemble (no agent) has no session to state.
    expect(await contextFor({})).toBe('')
  })

  it('reflects the latest durable switch in cache-safe context and stays byte-stable while unchanged', async () => {
    const ctx = await context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ApprovalService)
    const { agent, session } = sessionAgent(ctx, 'sess-context-switch')
    const contextFor = async () =>
      (await ctx.systemPrompt.assemble({ agent })).contexts.find(entry => entry.name === 'approval:policy')?.text
    expect(await contextFor()).toBe(ASK_SENTENCE)
    expect(await contextFor()).toBe(ASK_SENTENCE)
    setApprovalPolicy(session, 'never')
    setApprovalPolicy(session, 'ask')
    setApprovalPolicy(session, 'never')
    expect(await contextFor()).toBe(NEVER_SENTENCE)
    expect(await contextFor()).toBe(NEVER_SENTENCE)
  })

  it('disposes the runtime-context contribution with the service', async () => {
    const ctx = await context()
    await ctx.plugin(SystemPrompt)
    const fiber = await ctx.plugin(ApprovalService)
    const { agent } = sessionAgent(ctx, 'sess-hmr-service-live')
    const contextFor = async () =>
      (await ctx.systemPrompt.assemble({ agent })).contexts.find(context => context.name === 'approval:policy')
    expect(await contextFor()).toBeDefined()
    await fiber.dispose()
    expect(await contextFor()).toBeUndefined()
  })
})
