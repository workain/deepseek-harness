/**
 * Token prices for the dry-run.
 *
 * dsh has no exact tokenizer on the Host; its own context meter (`@deepseek-ai/dsh-token-meter`,
 * `estimate.ts`) prices text at a fixed four characters per token, and tool schemas as their JSON
 * at the same density plus a four-token frame. The dry-run uses the same heuristic, so its numbers
 * agree with the context meter dsh shows in the session (pinned by `tests/tokens.spec.ts`). The
 * response names it in `tokenizer` so a reader knows the numbers are estimates.
 *
 * @module @deepseek-ai/dsh-workain-prompt-dryrun/src/tokens
 */

/** The heuristic's name, reported in every response. */
export const TOKENIZER = 'estimate:chars/4'

const CHARS_PER_TOKEN = 4
const BLOCK_OVERHEAD = 4

/**
 * @param text - a section or context as the model receives it.
 * @returns estimated tokens; 0 for empty text.
 */
export function textTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

/**
 * @param json - `JSON.stringify` of the tool schemas.
 * @returns estimated tokens, as dsh's context meter prices the request's tool field.
 */
export function toolsTokens(json: string): number {
  return Math.ceil(json.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
}
