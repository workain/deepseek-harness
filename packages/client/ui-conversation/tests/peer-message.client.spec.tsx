// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { makeTranslate, conversationSnapshot } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots'
import { en, zh } from '../src/client/locales.ts'
import { PeerMessage } from '../src/client/peer/PeerMessage.tsx'

afterEach(cleanup)

const sender = SessionId('session-abcdef0123')
const header = 'Host metadata \u{1F512}\n'
const source = { kind: 'agent-message', form: 'relay', ledgered: true, senderSessionId: sender,
  sentAt: 1700000000000, peerKind: 'reply', replyTo: 'question', preview: 'Answer', bodyOffset: header.length }
const content = [{ type: 'text' as const, text: `${header}> Answer\n> \n> > More` }]
const inspect = vi.fn()
const findQuestion = vi.fn(() => 'call')
function props(overrides: Partial<typeof source> = {}) {
  return {
    source: { ...source, ...overrides }, content, t: makeTranslate(en),
    useSessionAccess: () => true,
    useSessions: selector => selector({ phase: 'ready', ids: [sender],
      byId: { [sender]: { id: sender, title: 'Review', displayTitle: 'Review', running: false,
        retainedBy: {}, blank: false, updatedAt: 1 } }, projectionsBySession: {} }),
    useConversation: selector => selector(conversationSnapshot()),
    useInspectCall: selector => selector(inspect), findQuestion,
  } as FactoryComponentPropsOf<'conversation.peer.message'>
}

it('shows only the first line until expanded and follows the exact outgoing receipt', () => {
  const view = render(<PeerMessage {...props()} />)
  const button = view.getByRole('button')
  expect(button.textContent).toContain('Replyabcdef01ReviewAnswer')
  expect(view.container.textContent).not.toContain('More')
  expect(view.container.querySelector('time')?.dateTime).toBe('2023-11-14T22:13:20.000Z')
  fireEvent.click(button)
  expect(view.getByText(sender)).toBeDefined()
  expect(view.container.textContent).toContain('Answer\n\n> More')
  expect(view.container.textContent).not.toContain('Host metadata')
  expect(findQuestion).toHaveBeenCalledWith(expect.anything(), sender, 'question')
  fireEvent.click(view.getByRole('button', { name: 'View original question' }))
  expect(inspect).toHaveBeenCalledWith('call')
  view.rerender(<PeerMessage {...props()} useInspectCall={selector => selector(undefined)} />)
  expect(view.queryByText('View original question')).toBeNull()
  fireEvent.click(button)
  expect(view.container.textContent).not.toContain('More')
})

it('drops cached titles when access or catalog membership disappears and disambiguates prefixes', () => {
  const view = render(<PeerMessage {...props({ peerKind: 'task' })} t={makeTranslate(zh)} />)
  expect(view.getByText('任务')).toBeDefined()
  view.rerender(<PeerMessage {...props()} useSessionAccess={() => false} />)
  expect(view.container.textContent).not.toContain('Review')
  expect(view.getByText('abcdef01')).toBeDefined()
  const stale = props()
  view.rerender(<PeerMessage {...stale} useSessions={selector => stale.useSessions(list => selector({
    ...list, ids: [SessionId('session-abcdef0199')],
  }))} />)
  expect(view.container.textContent).not.toContain('Review')
  expect(view.getByText('abcdef012')).toBeDefined()
})

it('keeps withheld records opaque even if they contain contradictory metadata', () => {
  const view = render(<PeerMessage {...props()} source={{ ...source, withheld: true }} />)
  expect(view.getByText('Message withheld')).toBeDefined()
  expect(view.queryByRole('button')).toBeNull()
  expect(view.container.textContent).not.toMatch(/Review|Answer|Host metadata/)
})

it('does not expose malformed quotations or grant an unverified shortcut', () => {
  const view = render(<PeerMessage {...props({ bodyOffset: 0 })} />)
  expect(view.queryByRole('button')).toBeNull()
  expect(view.container.textContent).not.toContain('Host metadata')
  view.rerender(<PeerMessage {...props({ peerKind: 'message' })} />)
  fireEvent.click(view.getByRole('button'))
  expect(view.queryByText('View original question')).toBeNull()
  view.rerender(<PeerMessage {...props({ peerKind: 'reply' })} findQuestion={() => undefined} />)
  expect(view.queryByText('View original question')).toBeNull()
})

it('expands historical text without interpreting its sender or guessing a preview', () => {
  const view = render(<PeerMessage {...props()} source={{ kind: 'agent-message', form: 'relay', ledgered: true, senderSessionId: sender }} />)
  expect(view.getByRole('button').textContent).toContain('Session messageabcdef01')
  expect(view.container.textContent).not.toContain('Host metadata')
  fireEvent.click(view.getByRole('button'))
  expect(view.container.textContent).toContain(content[0]!.text)
  expect(view.queryByText('View original question')).toBeNull()
})

it('preserves the distinguishing character of long common prefixes and the complete sender on expansion', () => {
  const original = props({ senderSessionId: SessionId('session-abcdef01234567a') })
  const view = render(<PeerMessage {...original} useSessions={selector => original.useSessions(list => selector({
    ...list, ids: [SessionId('session-abcdef01234567b')],
  }))} />)
  const button = view.getByRole('button')
  expect(button.textContent).toContain('…1234567a')
  expect(button.querySelector('svg')).not.toBeNull()
  fireEvent.keyDown(button, { key: 'Enter' })
  expect(view.getByText('session-abcdef01234567a')).toBeDefined()
})
