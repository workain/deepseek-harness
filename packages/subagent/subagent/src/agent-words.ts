/**
 * Marks for text that another agent wrote. Such text can repeat any sentence
 * of the Host, so each of its lines carries a prefix that Host lines never have.
 *
 * @module @deepseek-ai/dsh-subagent/agent-words
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** Prefix of every line that another agent wrote. */
const MARK = '> '

/** Every character sequence that a reader may take for the start of a new line. */
const LINE_END = /\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u

/** Host sentence that explains the prefix. */
export const MARK_EXPLANATION = `Lines that start with "${MARK}" are that agent's own words, and the Host has checked nothing in them.`

/**
 * Mark every line of text written by another agent.
 * @param text - text whose author is not the Host.
 * @returns the text with `> ` before each line and `\n` as its only line ending.
 */
export function markAgentWords(text: string): string {
  return text.split(LINE_END).map(line => MARK + line).join('\n')
}

/**
 * Put text written by another agent on one line, for a row of a Host list.
 * @param text - text whose author is not the Host.
 * @returns the text with a space in place of each line ending.
 */
export function agentWordsOnOneLine(text: string): string {
  return text.split(LINE_END).join(' ')
}

/**
 * Escape the line endings that JSON itself leaves as they are: U+0085, U+2028,
 * and U+2029. Outside its strings JSON never contains them.
 * @param json - serialized JSON whose strings another agent may have written.
 * @returns JSON that parses to the same value.
 */
export function escapeJsonLineEnds(json: string): string {
  return json.replace(/[\u0085\u2028\u2029]/gu, end =>
    `\\u${end.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * Mark a JSON value written by another agent, on one line.
 * @param value - JSON-compatible value whose author is not the Host.
 * @returns `> ` followed by JSON that parses to the same value.
 */
export function markAgentJson(value: unknown): string {
  return MARK + escapeJsonLineEnds(JSON.stringify(value))
}

/**
 * Place marked agent content below Host lines. Neighboring text shares one
 * block, and each text block ends with a line break, because some model
 * adapters join text blocks, also those of later context, without a separator.
 * @param hostLines - unmarked lines written by the Host.
 * @param content - blocks written by the other agent; nontext blocks stay unchanged.
 * @returns the Host lines followed by the marked content.
 */
export function frameAgentContent(hostLines: string, content: readonly ContentBlock[]): ContentBlock[] {
  const framed: ContentBlock[] = []
  let text = `${hostLines}\n`
  const closeText = (): void => {
    if (text !== '') framed.push({ type: 'text', text })
    text = ''
  }
  for (const block of content) {
    if (block.type === 'text') {
      text += `${markAgentWords(block.text)}\n`
      continue
    }
    closeText()
    framed.push(block)
  }
  closeText()
  return framed
}
