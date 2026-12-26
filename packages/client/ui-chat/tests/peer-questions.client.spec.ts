import { expect, it } from 'vitest'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import type { ChatNode } from '../src/client/contract/chat-nodes.ts'
import { PeerQuestions } from '../src/client/conversation-nodes/peer-questions.ts'

const sent = JSON.stringify({ status: 'accepted', targetSessionId: 'target', messageId: 'id' })
function call(id: string, text = sent, name = 'send_session_message'): ChatNode<'tool-call'> {
  return {
    id, key: `call:${id}`, kind: 'tool-call', anchorSeq: 1, target: 'chat', location: { kind: 'session' },
    visibility: 'visible', data: { root: {
      kind: 'tool-result', call: { name, argsRaw: '{}' }, name, callId: id, callTime: 0,
      seq: 2, time: 1, args: PartialArguments.EMPTY, subCalls: [], isError: false,
      content: [{ type: 'text', text }],
    } },
  }
}

it('matches only unique, currently loaded outgoing receipts with the right recipient', () => {
  const index = new PeerQuestions()
  const original = call('a')
  index.replace([original, call('b', JSON.stringify({ task: 'sent', sessionId: 'target', taskMessageId: 'task' }), 'create_workspace_session')])
  expect(index.find('target', 'id')).toBe('a')
  expect(index.find('target', 'task')).toBe('b')
  expect(index.find('other', 'id')).toBeUndefined()
  index.update([call('c')])
  expect(index.find('target', 'id')).toBeUndefined()
  index.update([{ ...original, visibility: 'hidden' }])
  expect(index.find('target', 'id')).toBe('c')
  index.replace([])
  expect(index.find('target', 'id')).toBeUndefined()
})

it('ignores arbitrary tool output and malformed or unsuccessful receipts', () => {
  const index = new PeerQuestions()
  index.replace([call('a', sent, 'bash'), call('b', `prefix ${sent}`), call('c', 'null'),
    call('d', '{}'), call('e', JSON.stringify({ status: 'accepted', messageId: 'id' })),
    call('f', JSON.stringify({ status: 'unknown', targetSessionId: 'target', messageId: 'id' }))])
  expect(index.find('target', 'id')).toBeUndefined()
})
