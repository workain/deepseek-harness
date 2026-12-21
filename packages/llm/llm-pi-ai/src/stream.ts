/**
 * pi-ai assistant event translation into the Harness streaming protocol.
 *
 * pi-ai tool-call arguments are parsed objects while the Harness keeps their
 * raw JSON representation. pi-ai also reports failures as terminal stream
 * events, which this module maps into Harness finish chunks.
 *
 * @module dsh-llm-pi-ai/stream
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, isContextWindowExceededError, isQuotaExceededError, LlmError, ProviderRequestId, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import type { BuiltinLlmFailureCode, FinishReason, LlmFailure, StreamChunk, TokenUsage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow'
import type { AssistantMessage, AssistantMessageEvent, Usage as PiUsage } from '@earendil-works/pi-ai'
import { toPiReplayState } from './replay.ts'

/**
 * Map pi-ai usage (reasoning folded into output by pi-ai).
 * @param usage - cumulative usage from the terminal pi-ai event.
 * @returns harness counts with pi-ai's exact total; cache fields appear only
 *   when non-zero (pi-ai reports zeros, not absence).
 */
export function mapUsage(usage: PiUsage): TokenUsage {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    totalTokens: usage.totalTokens,
    ...usage.cacheRead > 0 ? { cacheReadTokens: usage.cacheRead } : {},
    ...usage.cacheWrite > 0 ? { cacheWriteTokens: usage.cacheWrite } : {},
  }
}

// pi-ai's SDK-backed providers render an HTTP failure as `<status> <body>`
// (Anthropic and OpenAI SDK `APIError`, pi-messages `<status> <statusText>: …`).
// The body can quote another hop's status, such as a gateway 500 that embeds its
// upstream's 401, so when a message leads with a status the status rules read
// only that status; other wordings scan the whole message.
const LEADING_HTTP_STATUS = /^[45]\d\d\b/

// XXX(pi-ai upstream): pi-ai flattens the caught error to `error.message`
// (api/anthropic-messages.js: `errorMessage = error instanceof Error ?
// error.message : JSON.stringify(error)`), discarding the original Error and its
// `cause` chain before it reaches us. undici carries the actionable transport
// detail on `cause` (e.g. `SocketError: other side closed`) but hands the fetch
// wrapper a bare `terminated`, so we are left pattern-matching terse words here.
// If pi-ai ever forwards the original Error (or a fetch/dispatcher hook that lets
// us capture the cause ourselves), classify on `code`/`cause` instead of text.
function classifyPiAiError(message: string): BuiltinLlmFailureCode {
  const statusSource = LEADING_HTTP_STATUS.exec(message)?.[0] ?? message
  if (/\b(?:401|403)\b/.test(statusSource)) return 'AUTH'
  if (isQuotaExceededError(message)) return QUOTA_EXCEEDED_CODE
  if (/\b429\b/.test(statusSource) || /rate.?limit/i.test(message)) return 'RATE_LIMIT'
  // A rejected request body (gateway or provider size cap): resending the
  // same request cannot succeed, so it is invalid, not transient.
  if (/\b413\b/.test(statusSource) || /failed to buffer the request body:\s*length limit exceeded|payload too large|request body too large/i.test(message)) return 'INVALID_REQUEST'
  if (/\b400\b/.test(statusSource) || /invalid.?request/i.test(message)) return 'INVALID_REQUEST'
  if (/\b5\d\d\b/.test(statusSource)) return 'SERVER'
  if (/\btime(?:d)?\s*out\b|timeout/i.test(message)) return 'TIMEOUT'
  // A stream truncated before the provider's terminal event: each pi-ai provider
  // throws its own wording when the wire closes mid-response without a terminal
  // event (`… stream ended before message_stop`, `… before a terminal response
  // event`, `… ended without a terminal event`, `Stream ended without
  // finish_reason`). The connection dropped mid-response, so this is a transport
  // truncation, not a model-level error.
  if (/stream ended (?:before|without)\b/i.test(message)) return 'TRANSPORT'
  if (/\b(?:network|connection|socket|fetch)\b|\bECONN[A-Z]+\b/i.test(message)
    || /\b(?:other side closed|HTTP2 request did not get a response|WebSocket closed unexpectedly)\b/i.test(message)
    // undici renders a mid-stream socket drop as a bare `terminated` (its
    // `cause` — the real SocketError — was flattened away upstream); Node's
    // stream layer says `Premature close`.
    || /\bterminated\b|premature close/i.test(message)) {
    return 'TRANSPORT'
  }
  return 'PI_AI_ERROR'
}

// The Workain gateway's error marker (harness-control#2588 envelope v1; contract:
// harness-control docs/inference-error-marker-v1.md @ 282ad48065), the LAST thing in the gateway's
// error `message`, preceded by one space (or the whole message), exactly once:
//   ... [workain ref=<16 lowercase hex> retry=yes|no( after=<1..86400>s)?]
// pi-ai hands that `message` over bare (an SSE error) or inside the rendered HTTP body
// (`503 {"error":{"message":"..."}}` from the Anthropic SDK, `workain-g4 API error (503):
// {"message":...}` from openai-responses). So the marker must end either the whole text or a
// `message` string of the JSON body, parsed as JSON -- never merely be followed by a quote, which
// an echoed fragment anywhere in the text could be. Only for a Workain gateway provider; anything
// else, or a second `[workain `, is ignored, so it can never grant a retry it was not given.
const WORKAIN_MARKER_AT_END = /(?:^| )\[workain ref=([0-9a-f]{16}) retry=(yes|no)(?: after=([1-9][0-9]{0,4})s)?\]$/
const WORKAIN_MARKER_START = /\[workain /g
/** Provider ids harness-control writes for its gateway (`host_inference_provider.provider_id`). */
const WORKAIN_PROVIDER = /^workain(?:-g[0-9]{1,18})?$/
/** Longest `after=` the contract allows, in seconds. */
const WORKAIN_MAX_AFTER_SECONDS = 86_400
/** `{` positions tried when looking for the trailing JSON body of a rendered HTTP error. */
const MAX_JSON_STARTS = 8
// Codes the default retry policy retries.
const RETRYABLE: ReadonlySet<string> = new Set([EMPTY_RESPONSE_CODE, 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])
// Refusals `retry=yes` never overrides: credentials, exhausted quota, and a context overflow
// (whose recovery, compaction, beats a same-size resend).
const NEVER_LIFTED: ReadonlySet<string> = new Set(['AUTH', QUOTA_EXCEEDED_CODE, CONTEXT_WINDOW_EXCEEDED_CODE])

/** The `message` strings of the JSON body that ends `text`, if it ends with one. */
function jsonMessages(text: string): string[] {
  let from = text.indexOf('{')
  for (let tries = 0; from !== -1 && tries < MAX_JSON_STARTS; tries += 1) {
    let body: unknown
    try {
      body = JSON.parse(text.slice(from))
    } catch {
      from = text.indexOf('{', from + 1)
      continue
    }
    if (typeof body !== 'object' || body === null) return []
    const record = body as Record<string, unknown>
    const nested = (key: string): unknown => {
      const value = record[key]
      return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)['message'] : undefined
    }
    return [record['message'], nested('error'), nested('detail')].filter((value): value is string => typeof value === 'string')
  }
  return []
}

/** The parsed gateway marker of an error text, or undefined without exactly one valid one. */
export function parseWorkainMarker(text: string): { requestId: string; retry: boolean; afterSeconds?: number } | undefined {
  if ([...text.matchAll(WORKAIN_MARKER_START)].length !== 1) return undefined
  for (const candidate of [text, ...jsonMessages(text)]) {
    const match = WORKAIN_MARKER_AT_END.exec(candidate)
    if (match === null) continue
    const [, ref, retry, after] = match
    const afterSeconds = after === undefined ? undefined : Number(after)
    if (afterSeconds !== undefined && afterSeconds > WORKAIN_MAX_AFTER_SECONDS) return undefined
    return {
      // oxlint-disable-next-line typescript/no-non-null-assertion -- group 1 always participates.
      requestId: ref!,
      retry: retry === 'yes',
      ...afterSeconds === undefined ? {} : { afterSeconds },
    }
  }
  return undefined
}

/**
 * Apply the gateway marker to a mapped failure of a Workain gateway provider: its ref becomes
 * `requestId`, its `after` becomes `providerRetryAfterMs` (llm-retry, in its default `normal`
 * mode, waits that long or fails fast when it exceeds the policy's maxDelay). The gateway's retry
 * decision wins over the text classification:
 * - `retry=yes`: a non-retryable code becomes SERVER (retried), except AUTH, QUOTA and
 *   CONTEXT_WINDOW_EXCEEDED, which stay as classified;
 * - `retry=no`: a retryable code becomes non-retryable -- RATE_LIMIT becomes QUOTA (a limit not to
 *   resend into), any other (SERVER, TIMEOUT, TRANSPORT, EMPTY_RESPONSE) becomes PI_AI_ERROR.
 */
function withWorkainMarker(failure: LlmFailure, provider: string): LlmFailure {
  if (!WORKAIN_PROVIDER.test(provider)) return failure
  const marker = parseWorkainMarker(failure.message)
  if (marker === undefined) return failure
  let code = failure.code
  if (marker.retry && !RETRYABLE.has(code) && !NEVER_LIFTED.has(code)) code = 'SERVER' satisfies BuiltinLlmFailureCode
  if (!marker.retry && RETRYABLE.has(code)) {
    code = code === 'RATE_LIMIT' ? QUOTA_EXCEEDED_CODE : 'PI_AI_ERROR' satisfies BuiltinLlmFailureCode
  }
  return {
    ...failure,
    code,
    requestId: ProviderRequestId(marker.requestId),
    ...marker.afterSeconds === undefined ? {} : { providerRetryAfterMs: marker.afterSeconds * 1000 },
  }
}

/**
 * Map a terminal pi-ai event to the harness finish reason.
 * @param message - the assistant message carried by the `done` or `error` event.
 * @param contextWindow - resolved catalog capacity for usage-based overflow detection.
 * @returns the mapped harness reason. Recognized error text, `stop` usage above
 *   `contextWindow`, and zero-output `length` usage that fills the window map
 *   to `CONTEXT_WINDOW_EXCEEDED`; a `stop` with no content blocks maps to an
 *   `EMPTY_RESPONSE` error, while terminal `pending` and `deferred` states map
 *   to non-retryable `PI_AI_ERROR` failures.
 */
export function mapStopReason(message: AssistantMessage, contextWindow?: number): FinishReason {
  const reason = mapStopReasonUnmarked(message, contextWindow)
  return reason.kind === 'error' ? { ...reason, failure: withWorkainMarker(reason.failure, message.provider) } : reason
}

function mapStopReasonUnmarked(message: AssistantMessage, contextWindow?: number): FinishReason {
  const piAiOverflow = isContextOverflow(message, contextWindow)
  const harnessOverflow = message.stopReason === 'error'
    && message.errorMessage !== undefined
    && isContextWindowExceededError(message.errorMessage)
  if (piAiOverflow || harnessOverflow) {
    return {
      kind: 'error',
      failure: {
        message: message.errorMessage ?? `pi-ai detected context overflow for model "${message.model}"`,
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
      },
    }
  }

  switch (message.stopReason) {
    case 'stop':
      // A terminal stop that produced no content blocks is a degenerate
      // provider completion, not a successful (empty) assistant message.
      if (message.content.length === 0) {
        return {
          kind: 'error',
          failure: {
            message: `model "${message.model}" returned a completed response with no content`,
            code: EMPTY_RESPONSE_CODE,
          },
        }
      }
      return { kind: 'stop' }
    case 'length': return { kind: 'max-tokens' }
    case 'toolUse': return { kind: 'tool-calls' }
    case 'pending': return {
      kind: 'error',
      failure: { message: `pi-ai stream for model "${message.model}" ended pending`, code: 'PI_AI_ERROR' satisfies BuiltinLlmFailureCode },
    }
    case 'deferred': return {
      kind: 'error',
      failure: { message: `pi-ai deferred response for model "${message.model}" is not supported`, code: 'PI_AI_ERROR' satisfies BuiltinLlmFailureCode },
    }
    case 'aborted': return {
      kind: 'aborted',
      failure: { message: message.errorMessage ?? 'pi-ai stream aborted', code: 'ABORTED' satisfies BuiltinLlmFailureCode },
    }
    case 'error': {
      const text = message.errorMessage ?? 'pi-ai stream error'
      return { kind: 'error', failure: { message: text, code: classifyPiAiError(text) } }
    }
  }
}

/**
 * Translate the pi-ai event stream into StreamChunks. pi-ai never throws
 * mid-stream — failures arrive as `error` events, which become error/aborted
 * `finish` chunks (the harness protocol's other error-delivery style).
 * @param events - one assistant turn's pi-ai event stream.
 * @param contextWindow - resolved catalog capacity for usage-based overflow detection.
 * @param callerSignal - caller cancellation state; an aborted caller makes any
 *   in-band terminal error an aborted finish.
 * @param requestedModel - request model identity recorded for durable replay.
 * @param prefixDigest - request-context digest recorded for durable replay.
 * @returns the harness chunks, ending with `usage` then `finish`; throws
 *   `LlmError` (`STREAM_CLOSED`) if the source ends without a terminal event, or
 *   `MALFORMED_RESPONSE` when completed tool arguments are invalid. Length-limited
 *   output retains its terminal reason so the assembler can discard incomplete calls.
 */
export async function* toStreamChunks(
  events: AsyncIterable<AssistantMessageEvent>,
  contextWindow?: number,
  callerSignal?: AbortSignal,
  requestedModel?: string,
  prefixDigest?: string,
): AsyncGenerator<StreamChunk> {
  // pi-ai contentIndex ↔ our block index map 1:1 (both count blocks from 0
  // in stream order), but we track ids per index for tool calls.
  const toolIds = new Map<number, { id: string; name: string }>()
  let argumentsError: string | undefined

  for await (const event of events) {
    switch (event.type) {
      case 'start':
        break
      case 'text_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'text' }
        break
      case 'text_delta':
        yield { type: 'text-delta', index: event.contentIndex, text: event.delta }
        break
      case 'text_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'text', text: event.content } }
        break
      case 'thinking_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'reasoning' }
        break
      case 'thinking_delta':
        yield { type: 'reasoning-delta', index: event.contentIndex, text: event.delta }
        break
      case 'thinking_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'reasoning', text: event.content } }
        break
      case 'toolcall_start': {
        // The id/name live on the partial's content at this index.
        const partial = event.partial.content[event.contentIndex]
        const id = partial?.type === 'toolCall' ? partial.id : ''
        const name = partial?.type === 'toolCall' ? partial.name : ''
        toolIds.set(event.contentIndex, { id, name })
        yield { type: 'block-start', index: event.contentIndex, blockType: 'tool-call' }
        break
      }
      case 'toolcall_delta': {
        const known = toolIds.get(event.contentIndex)
        yield {
          type: 'tool-call-delta',
          index: event.contentIndex,
          id: brandString<ToolCallId>(known?.id ?? ''),
          ...known?.name !== undefined && known.name.length > 0 ? { name: known.name } : {},
          argumentsDelta: event.delta,
        }
        break
      }
      case 'toolcall_end':
        if (event.toolCall.argumentsError !== undefined) {
          argumentsError ??= `Tool call "${event.toolCall.name}": ${event.toolCall.argumentsError}`
          break
        }
        yield {
          type: 'block-end',
          index: event.contentIndex,
          block: {
            type: 'tool-call',
            id: brandString<ToolCallId>(event.toolCall.id),
            name: event.toolCall.name,
            // pi-ai hands back the PARSED arguments; the harness vocabulary
            // keeps the raw string.
            arguments: JSON.stringify(event.toolCall.arguments),
          },
        }
        break
      case 'done':
        yield { type: 'usage', usage: mapUsage(event.message.usage) }
        if (argumentsError !== undefined && event.message.stopReason !== 'length') {
          throw new LlmError(argumentsError, 'MALFORMED_RESPONSE')
        }
        yield {
          type: 'finish',
          reason: mapStopReason(event.message, contextWindow),
          replayState: toPiReplayState(event.message, requestedModel, prefixDigest),
        }
        return
      case 'error':
        // In-stream error delivery (pi-ai's style) → error finish chunk
        // (the harness's other sanctioned error path besides throwing).
        yield { type: 'usage', usage: mapUsage(event.error.usage) }
        yield {
          type: 'finish',
          reason: mapStopReason(
            callerSignal?.aborted ? { ...event.error, stopReason: 'aborted' } : event.error,
            contextWindow,
          ),
        }
        return
      // no default: AssistantMessageEvent is pi-ai's closed union; a new
      // event type should fail compilation here via tsc's exhaustiveness
      // when one is added (switch covers all current variants).
    }
  }
  throw new LlmError('pi-ai event stream ended without done/error', 'STREAM_CLOSED')
}
