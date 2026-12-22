import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CONTEXT_WINDOW_EXCEEDED_CODE, createMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { compactCheckpointSource, CompactionId } from '@deepseek-ai/dsh-compaction'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { modelFreeSummary } from '../src/region.ts'
import { frameSummary } from '../src/summarizer.ts'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'

/**
 * harness-control#2588 WS-D/D2: a context-overflow (gateway 413) recovery whose
 * own summarization request is also too large. Before this fix the recovery
 * re-sent the same oversized span, failed, and the session stayed wedged turn
 * after turn. Now the summarizer bisects to the older half at most three times
 * and then lands a model-free checkpoint: at most four summarization requests,
 * and the retried conversation request fits.
 */

// The live gateway refusal, exactly as DSH recorded it on workspace-1 (diag A #3).
const GATEWAY_413 = 'workain-g4 API error (413): {"message":"Subscription inference request is too large.","type":"request_too_large","code":"request_too_large"}'
const COMPACTION_MARK = 'acting as a compaction engine'
const TURNS = 6

function requestChars(options: GenerateOptions): number {
  return JSON.stringify(options.messages).length
}

function isSummaryRequest(options: GenerateOptions): boolean {
  const trailing = options.messages.at(-1)?.content
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('') ?? ''
  return trailing.includes(COMPACTION_MARK)
}

/** Refuses any request above its byte budget with the gateway's 413, in-band, like pi-ai delivers it. */
class ByteCapAdapter extends LlmAdapter {
  readonly conversation: GenerateOptions[] = []
  readonly summaries: GenerateOptions[] = []
  constructor(
    private readonly conversationLimit: number,
    private readonly summaryLimit: number,
    private readonly summaryFailure: 'overflow' | 'server' | 'image-offload' = 'overflow',
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    // A large window: pressure compaction never fires, only the provider's refusal drives recovery.
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 1_000_000 } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const summary = isSummaryRequest(options)
    ;(summary ? this.summaries : this.conversation).push(options)
    const limit = summary ? this.summaryLimit : this.conversationLimit
    if (requestChars(options) > limit) {
      const server = summary && this.summaryFailure !== 'overflow'
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: server
            ? { message: 'not an overflow', code: this.summaryFailure === 'server' ? 'SERVER' : 'IMAGE_OFFLOAD_REQUIRED' }
            : { message: GATEWAY_413, code: CONTEXT_WINDOW_EXCEEDED_CODE },
        },
      }
      return
    }
    const text = summary ? `SUMMARY OF ${options.messages.length - 2} MESSAGES` : 'answered'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Six completed turns; each user and assistant message carries a sentinel and ~2.4 KB of text. */
function bigHistory(): readonly SessionEvent[] {
  const session = Session.create(SessionId('bisect-seed'))
  for (let turn = 1; turn <= TURNS; turn += 1) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `USER-SENTINEL-${turn} please do task ${turn}. ${'context '.repeat(300)}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    session.append('assistant/message', {
      stream: [],
      turn,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: `ASSISTANT-SENTINEL-${turn} ${'detail '.repeat(300)}` }],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return session.snapshotEvents()
}

async function run(adapter: ByteCapAdapter, turns = 1, setup?: (ctx: Context) => void) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TokenMeter)
  ctx.llm.registerAdapter(['mock'], adapter)
  setup?.(ctx)
  await ctx.plugin(BasicCompactionEngine, {
    headroomTokens: 0,
    thresholdRatio: 1,
    retainTokens: 100,
    maxTokens: 64,
    compactionRetries: 0,
    maxOverflowRetries: 1,
  })
  const { agent } = await ctx.agentLoop.createAgent(ctx, {
    sessionId: SessionId('bisect'),
    seed: bigHistory(),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  for (let turn = 0; turn < turns; turn += 1) {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: `continue ${turn}` }], source: { kind: 'user' } }))
    await agent.whenIdle()
  }
  return { ctx, agent, events: agent.session.snapshotEvents() }
}

const lastTurnEnd = (events: readonly SessionEvent[]) => events.findLast(event => event.type === 'turn/end')

describe('compaction-basic: an oversized summarization request is bisected, then pruned without a model', () => {
  it('summarizes the older half when only that fits, then the rest, with at most four refused requests, and the turn completes', async () => {
    // The whole history (~30 KB) overflows both kinds of request; a summary of about half of it fits.
    const full = JSON.stringify(bigHistory()).length
    const adapter = new ByteCapAdapter(full / 2, full / 2)
    const { ctx, events } = await run(adapter)
    try {
      const sizes = adapter.summaries.map(requestChars)
      expect(sizes.filter(size => size > full / 2).length).toBeLessThanOrEqual(4)
      // Refused requests shrink strictly (each is the older half of the last) until one fits.
      const accepted = sizes.findIndex(size => size <= full / 2)
      expect(accepted).toBeGreaterThanOrEqual(1)
      for (let i = 1; i <= accepted; i += 1) expect(sizes[i]).toBeLessThan(sizes[i - 1]!)
      expect(JSON.stringify(adapter.summaries[accepted]!.messages)).toContain('USER-SENTINEL-1')
      expect(JSON.stringify(adapter.summaries[accepted]!.messages)).not.toContain(`USER-SENTINEL-${TURNS}`)
      // The accepted older-half summary lands; later passes cover the rest behind it (by model,
      // or model-free once the recovery's four refusals are spent).
      const summary = events.filter(event => event.type === 'compaction/summary')
      expect(summary.length).toBeGreaterThanOrEqual(2)
      expect(summary.length).toBeLessThanOrEqual(4)
      expect(summary[0]).toMatchObject({ data: { llmStreamCall: true } })
      expect(JSON.stringify(adapter.summaries.at(-1)!.messages)).toContain('SUMMARY OF')
      expect(requestChars(adapter.conversation.at(-1)!)).toBeLessThanOrEqual(full / 2)
      const retried = JSON.stringify(adapter.conversation.at(-1)!.messages)
      // The bulk is gone (a model-free pass may keep truncated user-request excerpts, never the rest).
      for (let turn = 1; turn <= TURNS; turn += 1) expect(retried).not.toContain(`ASSISTANT-SENTINEL-${turn}`)
      expect(adapter.conversation).toHaveLength(2)
      expect(lastTurnEnd(events)).toMatchObject({ data: { reason: { kind: 'completed' } } })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('ends a 413 loop in at most four summarization requests and lands a model-free checkpoint', async () => {
    const full = JSON.stringify(bigHistory()).length
    // No summarization request can ever fit; the conversation fits once the history is gone.
    const adapter = new ByteCapAdapter(full / 2, 0)
    const { ctx, events } = await run(adapter)
    try {
      expect(adapter.summaries).toHaveLength(4)
      const sizes = adapter.summaries.map(requestChars)
      for (let i = 1; i < sizes.length; i += 1) expect(sizes[i]).toBeLessThan(sizes[i - 1]!)
      const summary = events.filter(event => event.type === 'compaction/summary')
      expect(summary).toHaveLength(1)
      // No model call is claimed for the fallback.
      expect(summary[0]!.data).not.toHaveProperty('llmStreamCall')
      expect(summary[0]!.data).not.toHaveProperty('rawOutput')
      const retried = JSON.stringify(adapter.conversation.at(-1)!.messages)
      expect(retried).toContain('Model-free checkpoint')
      expect(retried).toContain('request_too_large')
      // The user's requests survive as truncated excerpts; the bulk does not.
      expect(retried).toContain('USER-SENTINEL-1 please do task 1.')
      expect(retried).not.toContain('ASSISTANT-SENTINEL-1')
      expect(requestChars(adapter.conversation.at(-1)!)).toBeLessThan(full / 2)
      expect(adapter.conversation).toHaveLength(2)
      expect(lastTurnEnd(events)).toMatchObject({ data: { reason: { kind: 'completed' } } })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not wedge: the next turn sends no further summarization request', async () => {
    const full = JSON.stringify(bigHistory()).length
    const adapter = new ByteCapAdapter(full / 2, 0)
    const { ctx, events } = await run(adapter, 2)
    try {
      expect(adapter.summaries).toHaveLength(4)
      expect(adapter.conversation).toHaveLength(3)
      const ends = events.filter(event => event.type === 'turn/end').slice(-2)
      expect(ends.map(event => event.type === 'turn/end' && event.data.reason.kind)).toEqual(['completed', 'completed'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not bisect a summarization failure that is not a context overflow', async () => {
    const full = JSON.stringify(bigHistory()).length
    const adapter = new ByteCapAdapter(full / 2, 0, 'server')
    const { ctx, events } = await run(adapter)
    try {
      expect(adapter.summaries).toHaveLength(1)
      expect(events.filter(event => event.type === 'compaction/summary')).toHaveLength(0)
      const end = events.filter(event => event.type === 'compaction/end').at(-1)
      expect(end?.type === 'compaction/end' && end.data.error !== undefined).toBe(true)
      expect(lastTurnEnd(events)).toMatchObject({ data: { reason: { kind: 'error' } } })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  // ROAST finding F1 on head 95a3b252: recover-hook rounds spent the overflow budget, so a
  // non-overflow recoverable failure ended in a model-free prune after four rounds.
  it('recover-hook rounds for a non-overflow failure spend no budget: the model summary still lands', async () => {
    const full = JSON.stringify(bigHistory()).length
    // Summaries fail (not as an overflow) until the hook has recovered five times; then they fit.
    let rounds = 0
    const adapter = new class extends ByteCapAdapter {
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (isSummaryRequest(options) && rounds >= 5) {
          this.summaries.push(options)
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'RECOVERED SUMMARY' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield * super.stream(options)
      }
    }(full / 2, 0, 'image-offload')
    const { ctx, events } = await run(adapter, 1, (c) => {
      c.on('compaction/summary-error', (_payload, next) => {
        if (rounds >= 5) return next()
        rounds += 1
        return true
      })
    })
    try {
      expect(rounds).toBe(5)
      expect(adapter.summaries).toHaveLength(6)
      const summary = events.filter(event => event.type === 'compaction/summary')
      expect(summary).toHaveLength(1)
      expect(summary[0]).toMatchObject({ data: { llmStreamCall: true } })
      expect(JSON.stringify(adapter.conversation.at(-1)!.messages)).toContain('RECOVERED SUMMARY')
      expect(JSON.stringify(adapter.conversation.at(-1)!.messages)).not.toContain('Model-free checkpoint')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

// ROAST finding F2 on head 95a3b252: a model-free pass truncated an earlier LLM checkpoint to 600 characters.
describe('modelFreeSummary', () => {
  const agent = { session: { requestHeader: () => undefined } } as unknown as Agent
  it('carries earlier checkpoints forward whole and truncates only ordinary user requests', () => {
    const prior = `PRIOR-START ${'fact '.repeat(800)}PRIOR-END`
    const checkpoint = createUserMessage({
      content: frameSummary([{ type: 'text', text: prior }]),
      source: compactCheckpointSource(CompactionId('00000000-0000-4000-8000-000000000001')),
    })
    const user = createUserMessage({ content: [{ type: 'text', text: `REQUEST ${'word '.repeat(400)}TAIL` }], source: { kind: 'user' } })
    const result = modelFreeSummary({ messages: [checkpoint, user] }, agent, new Error('413 request_too_large'))
    const text = result.summary.map(block => (block.type === 'text' ? block.text : '')).join('')
    expect(text).toContain(prior)
    expect(text).not.toContain('automatically generated checkpoint')
    expect(text).toContain('REQUEST word')
    expect(text).not.toContain('TAIL')
    expect(result).not.toHaveProperty('llmStreamCall')
  })
})
