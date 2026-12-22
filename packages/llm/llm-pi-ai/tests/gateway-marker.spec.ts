import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { CONTEXT_WINDOW_EXCEEDED_CODE, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai'
import { mapStopReason, parseWorkainMarker } from '../src/stream.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer } from './mock-server.ts'

/**
 * harness-control#2588 WS-D/D1: the Workain gateway appends
 * `[workain ref=<16 hex> retry=yes|no after=<n>s]` to every refusal and SSE error
 * message. Its ref becomes `failure.requestId`, `after` becomes
 * `providerRetryAfterMs`, and `retry=yes` makes an otherwise non-retryable failure
 * a retryable SERVER one (operator decision 5: DSH retries those, at most its
 * policy's 5 times).
 */

const REF = '0123456789abcdef'

function usage(): Usage {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost }
}

function failed(errorMessage: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-responses',
    provider: 'workain-g4',
    model: 'gpt-6.2-sol@c4',
    usage: usage(),
    stopReason: 'error',
    errorMessage,
    timestamp: 0,
  }
}

describe('parseWorkainMarker (contract v1 from WS-B)', () => {
  it.each([
    [`x [workain ref=${REF} retry=yes after=5s]`, { requestId: REF, retry: true, afterSeconds: 5 }],
    [`busy [workain ref=${REF} retry=no]`, { requestId: REF, retry: false }],
    [`limit [workain ref=${REF} retry=no after=86400s]`, { requestId: REF, retry: false, afterSeconds: 86400 }],
    // The whole message, when the text would otherwise be empty.
    [`[workain ref=${REF} retry=yes]`, { requestId: REF, retry: true }],
    [`502 {"error":{"message":"[workain ref=${REF} retry=no]","code":"upstream_error"}}`, { requestId: REF, retry: false }],
    // pi-ai's rendering of an HTTP refusal: the marker ends the JSON `message` value.
    [`503 {"error":{"message":"down [workain ref=${REF} retry=yes after=5s]","type":"workain_worker_unavailable"}}`,
      { requestId: REF, retry: true, afterSeconds: 5 }],
    // openai-responses' rendering of the same refusal (the live diag-A shape).
    [`workain-g4 API error (503): {"message":"down [workain ref=${REF} retry=yes after=5s]","type":"workain_worker_unavailable"}`,
      { requestId: REF, retry: true, afterSeconds: 5 }],
  ] as const)('parses %s', (message, expected) => {
    expect(parseWorkainMarker(message)).toEqual(expected)
  })

  it.each([
    ['no marker', 'upstream 502'],
    ['uppercase ref', 'x [workain ref=0123456789ABCDEF retry=yes]'],
    ['short ref', 'x [workain ref=0123456789abcde retry=yes]'],
    ['long ref', 'x [workain ref=0123456789abcdef0 retry=yes]'],
    ['unknown retry word', `x [workain ref=${REF} retry=maybe]`],
    ['fields reordered', `x [workain retry=yes ref=${REF}]`],
    ['after without unit', `x [workain ref=${REF} retry=yes after=5]`],
    ['after=0s', `x [workain ref=${REF} retry=yes after=0s]`],
    ['leading zero', `x [workain ref=${REF} retry=yes after=05s]`],
    ['after above one day', `x [workain ref=${REF} retry=yes after=86401s]`],
    ['no preceding space', `x[workain ref=${REF} retry=yes]`],
    ['two spaces before', `x  [workain ref=${REF} retry=yes]`.replace('  ', '\t')],
    ['not at the end', `x [workain ref=${REF} retry=yes] and more`],
    ['two markers', `x [workain ref=${REF} retry=no] [workain ref=fedcba9876543210 retry=yes]`],
    // ROAST B2 on 87c2a4e8: a marker merely followed by a quote, echoed inside a longer message.
    ['echoed before a quote in plain text', `400 bad request: "x [workain ref=${REF} retry=yes]" in field y`],
    ['echoed inside a JSON message', `400 {"error":{"message":"bad \\"x [workain ref=${REF} retry=yes]\\" rejected"}}`],
    ['JSON message not ending with it', `400 {"error":{"message":"x [workain ref=${REF} retry=yes] tail"}}`],
  ])('ignores %s', (_label, message) => {
    expect(parseWorkainMarker(message)).toBeUndefined()
  })
})

describe('mapStopReason applies the gateway marker', () => {
  it('a mid-stream upstream_invalid_event marked retry=yes becomes a retryable SERVER failure with its ref', () => {
    const message = `The provider returned an invalid response event. [workain ref=${REF} retry=yes]`
    // Control: without the marker the same text is the non-retried PI_AI_ERROR the live turns died on.
    expect(mapStopReason(failed('The provider returned an invalid response event.'))).toEqual({
      kind: 'error', failure: { message: 'The provider returned an invalid response event.', code: 'PI_AI_ERROR' },
    })
    expect(mapStopReason(failed(message))).toEqual({
      kind: 'error', failure: { message, code: 'SERVER', requestId: REF },
    })
  })

  it('after= becomes providerRetryAfterMs; without after= none is set', () => {
    expect(mapStopReason(failed(`503 worker down [workain ref=${REF} retry=yes after=5s]`))).toMatchObject({
      kind: 'error', failure: { code: 'SERVER', requestId: REF, providerRetryAfterMs: 5000 },
    })
    const none = mapStopReason(failed(`stream incomplete [workain ref=${REF} retry=yes]`))
    expect(none).toMatchObject({ kind: 'error', failure: { code: 'SERVER', requestId: REF } })
    expect(none.kind === 'error' && 'providerRetryAfterMs' in none.failure).toBe(false)
  })

  it('retry=no keeps a non-retryable classification and still records the ref', () => {
    const message = `The provider returned an incomplete response. [workain ref=${REF} retry=no]`
    expect(mapStopReason(failed(message))).toEqual({ kind: 'error', failure: { message, code: 'PI_AI_ERROR', requestId: REF } })
  })

  // ROAST B1 on 87c2a4e8: the gateway's retry=no must win over a retryable text classification.
  it.each([
    ['RATE_LIMIT', QUOTA_EXCEEDED_CODE, `429 {"code":"inference_rate_limit_unknown","message":"rate limited [workain ref=${REF} retry=no after=5s]"}`],
    ['SERVER', 'PI_AI_ERROR', `502 {"code":"upstream_error","message":"upstream failed [workain ref=${REF} retry=no]"}`],
    ['TRANSPORT', 'PI_AI_ERROR', `terminated [workain ref=${REF} retry=no]`],
    ['TIMEOUT', 'PI_AI_ERROR', `request timed out [workain ref=${REF} retry=no]`],
  ])('retry=no turns a retryable %s into the non-retryable %s', (_from, code, message) => {
    expect(mapStopReason(failed(message))).toMatchObject({ kind: 'error', failure: { code, requestId: REF } })
  })

  it('a provider that is not the Workain gateway is never marked', () => {
    const message = `The provider returned an invalid response event. [workain ref=${REF} retry=yes]`
    for (const provider of ['openai', 'gateway', 'workain-x', 'myworkain', 'workain-g']) {
      expect(mapStopReason({ ...failed(message), provider })).toEqual({ kind: 'error', failure: { message, code: 'PI_AI_ERROR' } })
    }
    expect(mapStopReason({ ...failed(message), provider: 'workain' })).toMatchObject({ kind: 'error', failure: { code: 'SERVER' } })
  })

  it('an exhausted quota marked retry=no after=3600s stays QUOTA, carrying the hour for fail-fast', () => {
    const message = `429 {"detail":{"code":"subscription_rate_limited","message":"This subscription reached its usage limit. [workain ref=${REF} retry=no after=3600s]"}}`
    expect(mapStopReason(failed(message))).toEqual({
      kind: 'error', failure: { message, code: QUOTA_EXCEEDED_CODE, requestId: REF, providerRetryAfterMs: 3_600_000 },
    })
  })

  it.each([
    ['AUTH', `401 {"message":"unauthorized [workain ref=${REF} retry=yes]"}`],
    [QUOTA_EXCEEDED_CODE, `429 {"code":"subscription_rate_limited","message":"limit [workain ref=${REF} retry=yes]"}`],
    [CONTEXT_WINDOW_EXCEEDED_CODE, `413 {"code":"request_too_large","message":"too large [workain ref=${REF} retry=yes]"}`],
  ])('retry=yes never lifts %s', (code, message) => {
    expect(mapStopReason(failed(message))).toMatchObject({ kind: 'error', failure: { code, requestId: REF } })
  })

  it('an already-retryable code keeps its class (a busy 429 stays RATE_LIMIT)', () => {
    expect(mapStopReason(failed(`429 {"code":"subscription_busy","message":"busy [workain ref=${REF} retry=yes after=2s]"}`)))
      .toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT', requestId: REF, providerRetryAfterMs: 2000 } })
  })

  it('an invalid marker changes nothing', () => {
    const message = `The provider returned an invalid response event. [workain ref=${REF.toUpperCase()} retry=yes]`
    expect(mapStopReason(failed(message))).toEqual({ kind: 'error', failure: { message, code: 'PI_AI_ERROR' } })
  })

  it('a successful finish is untouched even if its text mentions a marker', () => {
    const { errorMessage: _errorMessage, ...finished } = failed('')
    expect(mapStopReason({ ...finished, stopReason: 'stop', content: [{ type: 'text', text: `[workain ref=${REF} retry=yes]` }] }))
      .toEqual({ kind: 'stop' })
  })
})

describe('the marker through a real HTTP refusal', () => {
  afterEach(async () => {
    vi.unstubAllEnvs()
    await closeMockServers()
  })

  async function refuse(provider: string) {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    // Contract v1 HTTP body shape.
    const body = JSON.stringify({ error: {
      message: `The inference worker is unavailable. [workain ref=${REF} retry=yes after=5s]`,
      type: 'workain_worker_unavailable', code: 'workain_worker_unavailable', inference_id: REF, retryable: true, retry_after: 5,
    } })
    const server = await mockServer([{ status: 503, body }])
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        [provider]: { apiKeyEnv: 'PI_TEST_KEY', api: 'anthropic-messages', baseURL: server.url, models: [{ id: 'gateway-model' }] },
      },
    })
    const result = await assemble(ctx, { provider, model: 'gateway-model', messages: [] })
    return { body, result }
  }

  it('a gateway 503 worker_unavailable carries requestId and providerRetryAfterMs to the finish', async () => {
    // Also proves the DSH provider id reaches pi-ai's message.provider, which gates the marker.
    const { body, result } = await refuse('workain-g4')
    expect(result.finish).toEqual({
      kind: 'error',
      failure: { message: `503 ${body}`, code: 'SERVER', requestId: REF, providerRetryAfterMs: 5000 },
    })
  })

  it('the same body from a provider that is not the gateway is left as classified', async () => {
    const { body, result } = await refuse('gateway')
    expect(result.finish).toEqual({ kind: 'error', failure: { message: `503 ${body}`, code: 'SERVER' } })
  })
})
