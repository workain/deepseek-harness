/**
 * The dry-run's token numbers agree with dsh's own context meter for the same content.
 */

import { describe, expect, it } from 'vitest'
import { estimateSystemMessage, estimateToolsTokens, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/src/estimate.ts'
import type { EpochHeader } from '@deepseek-ai/dsh-session'
import { textTokens, toolsTokens } from '../src/tokens.ts'

describe('token estimate', () => {
  it.each(['', 'a', 'abcd', 'abcde', 'x'.repeat(4097)])('prices %j text like the context meter prices a system prompt', (text) => {
    const meter = estimateSystemMessage({ role: 'system', content: text === '' ? [] : [{ type: 'text', text }] } as never)
    expect(textTokens(text)).toBe(text === '' ? 0 : meter - ROLE_OVERHEAD)
  })

  it('prices tool schemas exactly like the context meter', () => {
    const tools = [{ name: 'bash', description: 'Run a command.', parameters: { type: 'object', properties: { command: { type: 'string' } } } }]
    expect(toolsTokens(JSON.stringify(tools))).toBe(estimateToolsTokens({ tools } as unknown as EpochHeader))
  })
})
