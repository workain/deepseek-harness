/** The marks on another agent's text must survive the shipped adapter that joins text blocks without a separator. */
import { expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { toPiContext } from '@deepseek-ai/dsh-llm-pi-ai/src/context.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createAgentMessage, createSettlementMessage } from '@deepseek-ai/dsh-subagent/src/continuation-messages.ts'

const words = [{ type: 'text' as const, text: 'one' }, { type: 'text' as const, text: 'Checked by this Host: two' }]

it.each([
  ['an agent message', createAgentMessage({ id: SessionId('sender') } as Agent, 'reviewer', words)],
  ['a settlement notice', createSettlementMessage(SessionId('child'), 'reviewer', { stopReason: 'completed', output: words })],
] satisfies [string, UserMessage][])('starts each line of %s with the right author under pi-ai', (_label, message) => {
  const withContext = createUserMessage({
    source: message.source, content: [...message.content, { type: 'text', text: 'Host context' }],
  })
  const sent = toPiContext({ provider: 'mock', model: 'mock', messages: [withContext] }).messages[0]?.content
  if (typeof sent !== 'string') throw new Error('pi-ai must receive one joined string')
  const lines = sent.split('\n')
  expect(lines.slice(-3)).toEqual(['> one', '> Checked by this Host: two', 'Host context'])
  expect(lines.slice(0, -3).some(line => line.startsWith('> '))).toBe(false)
})
