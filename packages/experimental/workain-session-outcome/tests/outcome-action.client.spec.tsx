// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { en } from '../src/client/locales.ts'
import { OutcomeAction, RETRY_HIDDEN_MS, type OutcomeActionProps } from '../src/client/OutcomeAction.tsx'
import { OutcomeApiError, type OutcomeApi, type OutcomeView } from '../src/client/outcome-api.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const t = makeTranslate(en)
const S1 = SessionId('session-1')

function view(state: OutcomeView['state'], source: OutcomeView['source'] = state === 'open' ? null : 'user', decided_by: OutcomeView['decided_by'] = source === 'user' ? 'member' : null): OutcomeView {
  return { session_id: 'session-1', state, source, decided_by }
}

function fakeApi(initial: OutcomeView | OutcomeApiError, available = true) {
  const calls: string[] = []
  let current = initial
  const api: OutcomeApi = {
    available: () => available,
    get: vi.fn(async () => {
      calls.push('get')
      if (current instanceof OutcomeApiError) throw current
      return current
    }),
    mark: vi.fn(async (_id: string, solved: boolean) => {
      calls.push(`mark:${solved}`)
      current = view(solved ? 'solved' : 'not_solved')
      return current
    }),
    clear: vi.fn(async () => {
      calls.push('clear')
      current = view('open')
      return current
    }),
  }
  return { api, calls, set: (next: OutcomeView | OutcomeApiError) => { current = next } }
}

function mount(api: OutcomeApi) {
  const props = { sessionId: S1, api, t } as unknown as OutcomeActionProps
  return render(<OutcomeAction {...props} />)
}

describe('OutcomeAction', () => {
  it('marks an open session solved with one click', async () => {
    const { api, calls } = fakeApi(view('open'))
    mount(api)
    const button = await screen.findByRole('button', { name: /Mark solved/u })
    fireEvent.click(button)
    await screen.findByRole('button', { name: /Solved/u })
    expect(calls).toEqual(['get', 'mark:true'])
  })

  it('offers not solved and clear on a person\'s mark, and clears', async () => {
    const { api, calls } = fakeApi(view('solved'))
    mount(api)
    fireEvent.click(await screen.findByRole('button', { name: /Task outcome: Solved/u }))
    const items = screen.getAllByRole('menuitem').map(item => item.textContent)
    expect(items).toEqual(['Not solved', 'Clear mark'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear mark' }))
    await screen.findByRole('button', { name: /Mark solved/u })
    expect(calls).toEqual(['get', 'clear'])
  })

  it('does not offer clear for an idle-rule outcome and says where it came from', async () => {
    const { api } = fakeApi(view('solved', 'idle_rule', null))
    mount(api)
    const button = await screen.findByRole('button', { name: /Solved/u })
    expect(button.getAttribute('title')).toBe(en['source.idle_rule'])
    fireEvent.click(button)
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Not solved'])
  })

  it('explains a refusal over an admin\'s mark', async () => {
    const { api } = fakeApi(view('not_solved', 'user', 'admin'))
    vi.mocked(api.mark).mockRejectedValueOnce(new OutcomeApiError(409, 'admin_marked', 'x'))
    mount(api)
    const button = await screen.findByRole('button', { name: /Not solved/u })
    expect(button.getAttribute('title')).toBe(en['source.admin'])
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Solved' }))
    await waitFor(() => { expect(button.getAttribute('title')).toBe(en['error.admin_marked']) })
    expect(button.textContent).toBe('Not solved')
  })

  // Dev 2026-12-10: the door answered 502 control_unavailable to a mark and a clear, and the person saw nothing,
  // because the failure only changed the trigger's tooltip and color.
  it.each([
    ['mark', 'Not solved'],
    ['clear', 'Clear mark'],
  ] as const)('shows a failed %s as visible text, and clears it on the next try', async (method, item) => {
    const { api } = fakeApi(view('solved'))
    const message = 'the Workain control plane is not answering; try again'
    vi.mocked(api[method]).mockRejectedValueOnce(new OutcomeApiError(502, 'control_unavailable', message))
    mount(api)
    const button = await screen.findByRole('button', { name: /Task outcome: Solved/u })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('menuitem', { name: item }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(en['error.failed'].replace('{message}', message))
    expect(button.textContent).toBe('Solved')
    fireEvent.click(button)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows a refusal over an admin\'s mark as visible text too', async () => {
    const { api } = fakeApi(view('not_solved', 'user', 'admin'))
    vi.mocked(api.mark).mockRejectedValueOnce(new OutcomeApiError(409, 'admin_marked', 'x'))
    mount(api)
    fireEvent.click(await screen.findByRole('button', { name: /Not solved/u }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Solved' }))
    expect((await screen.findByRole('alert')).textContent).toBe(en['error.admin_marked'])
  })

  it.each([401, 403, 404, 0])('renders nothing when harness-control answers %i', async (status) => {
    const { api } = fakeApi(new OutcomeApiError(status, 'x', 'x'))
    const { container } = mount(api)
    await waitFor(() => { expect(api.get).toHaveBeenCalled() })
    expect(container.innerHTML).toBe('')
  })

  it('renders nothing and calls nothing off the door', async () => {
    const { api, calls } = fakeApi(view('open'), false)
    const { container } = mount(api)
    await act(async () => {})
    expect(container.innerHTML).toBe('')
    expect(calls).toEqual([])
  })

  it('appears once the member\'s first turn has reached harness-control', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const control = fakeApi(new OutcomeApiError(404, 'not_found', 'x'))
    mount(control.api)
    await act(async () => {})
    expect(screen.queryByRole('button')).toBeNull()
    control.set(view('open'))
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_HIDDEN_MS) })
    expect(await screen.findByRole('button', { name: /Mark solved/u })).toBeTruthy()
  })
})
