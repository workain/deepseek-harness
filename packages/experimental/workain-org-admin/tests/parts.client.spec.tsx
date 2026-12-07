// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HcApiError, type Intent } from '../src/client/hc-api.ts'
import { confirmTarget, errorText, IntentPanel, LoadedView, NoticeBar, savedNotice, useLoaded, useWriteFlow } from '../src/client/parts.tsx'
import { HC_ORIGIN, t } from './fixtures.client.ts'

afterEach(cleanup)

const WAIT = { timeout: 5000 }
const pending: Intent = { intent_id: 'i1', status: 'pending', expires_at: 'x', summary: ['Delete it.'], confirm_path: '/api/connection-intents/i1/confirm' }
const CONFIRM = `${HC_ORIGIN}/api/connection-intents/i1/confirm`

describe('error text', () => {
  it('names the refusals a page can act on and quotes harness-control otherwise', () => {
    expect(errorText(new HcApiError(401, 'http_401', 'Not authenticated'), t)).toBe('Your harness-control session has ended. Sign in again.')
    expect(errorText(new HcApiError(0, 'unreachable', 'x'), t)).toBe('harness-control is temporarily unavailable. Try again in a moment.')
    expect(errorText(new HcApiError(403, 'admin_required', 'x'), t)).toBe('Only organization admins can manage organization connections.')
    expect(errorText(new HcApiError(409, 'organization_mismatch', 'x'), t)).toContain('different organization')
    expect(errorText(new HcApiError(429, 'too_many_intents', 'x'), t)).toContain('You have 5 changes waiting for confirmation.')
    expect(errorText(new HcApiError(409, 'duplicate_label', 'taken'), t)).toBe('harness-control refused the request: taken')
    expect(errorText(new Error('boom'), t)).toBe('harness-control refused the request: Error: boom')
  })

  it('shows a relay outage as temporary, never as a refusal (hc#2327: control_unavailable is 502 now)', () => {
    const outage = 'harness-control is temporarily unavailable. Try again in a moment.'
    expect(errorText(new HcApiError(502, 'control_unavailable', 'harness-control is not answering; try again'), t)).toBe(outage)
    expect(errorText(new HcApiError(502, 'bad_upstream', 'harness-control sent an unreadable answer'), t)).toBe(outage)
    expect(errorText(new HcApiError(503, 'master_key_unavailable', 'later'), t)).toBe(outage)
    expect(errorText(new HcApiError(504, 'http_504', 'harness-control answered 504'), t)).toBe(outage)
    expect(errorText(new HcApiError(400, 'invalid', 'label is required'), t)).toBe('harness-control refused the request: label is required')
  })

  it('opens only the intent\'s own confirmation page on the trusted harness-control origin', () => {
    expect(confirmTarget({ ...pending, confirm_url: CONFIRM }, HC_ORIGIN)).toBe(CONFIRM)
    // The contract's fallback: no confirm_url, so the page is built from confirm_path on the trusted origin.
    expect(confirmTarget(pending, HC_ORIGIN)).toBe(CONFIRM)
    expect(confirmTarget({ ...pending, confirm_url: 'https://APP.example.test:443/api/connection-intents/i1/confirm' }, HC_ORIGIN)).toBe(CONFIRM)
    for (const url of ['https://evil.example/api/connection-intents/i1/confirm', 'http://app.example.test/api/connection-intents/i1/confirm',
      'https://app.example.test.evil.example/api/connection-intents/i1/confirm', 'https://app.example.test/logout',
      'https://app.example.test/api/connection-intents/i2/confirm', `${CONFIRM}?next=https://evil.example`, 'javascript:alert(1)', '/relative']) {
      expect(confirmTarget({ ...pending, confirm_url: url }, HC_ORIGIN)).toBeUndefined()
    }
    expect(confirmTarget({ ...pending, confirm_path: '/logout' }, HC_ORIGIN)).toBeUndefined()
    expect(confirmTarget({ ...pending, intent_id: '../x', confirm_path: '/api/connection-intents/../x/confirm' }, HC_ORIGIN)).toBeUndefined()
    // A page that does not know the origin follows nothing, not even a well-formed address.
    expect(confirmTarget({ ...pending, confirm_url: CONFIRM }, undefined)).toBeUndefined()
  })

  it('reports a write\'s warnings, or that it was saved', () => {
    expect(savedNotice(undefined, t)).toEqual({ kind: 'info', text: 'Saved.' })
    expect(savedNotice([{ code: 'broad_wildcard', message: 'a' }, { code: 'other', message: 'b' }], t)).toEqual({ kind: 'info', text: 'a b' })
  })

  it('renders nothing for no notice, and dismisses a notice', () => {
    const onDismiss = vi.fn()
    const { container, rerender } = render(<NoticeBar notice={{ kind: 'none' }} t={t} onDismiss={onDismiss} />)
    expect(container.innerHTML).toBe('')
    rerender(<NoticeBar notice={{ kind: 'error', text: 'bad' }} t={t} onDismiss={onDismiss} />)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onDismiss).toHaveBeenCalled()
  })
})

describe('IntentPanel', () => {
  it('says the confirmation cannot be opened when harness-control gave no usable address, and closes', () => {
    const onClose = vi.fn()
    render(<IntentPanel origin={HC_ORIGIN} intent={{ ...pending, confirm_url: 'javascript:x' }} poll={vi.fn(() => new Promise<Intent>(() => {}))} t={t} onEnd={vi.fn()} onRetry={vi.fn()} onClose={onClose} />)
    expect(screen.getByRole('alert').textContent).toBe('harness-control asked for a confirmation at an address this page will not open.')
    expect(screen.queryByRole('button', { name: 'Open confirmation' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('refuses a confirm_url on another origin with a visible error, and never opens it (F1)', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    render(<IntentPanel origin={HC_ORIGIN} intent={{ ...pending, confirm_url: 'https://evil.example/api/connection-intents/i1/confirm' }} poll={vi.fn(() => new Promise<Intent>(() => {}))} t={t} onEnd={vi.fn()} onRetry={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByRole('alert').textContent).toBe('harness-control asked for a confirmation at an address this page will not open.')
    expect(screen.queryByRole('button', { name: 'Open confirmation' })).toBeNull()
    expect(document.body.innerHTML).not.toContain('evil.example')
    expect(open).not.toHaveBeenCalled()
    open.mockRestore()
  })

  it('opens no confirmation when the page does not know the harness-control origin, and says so', () => {
    render(
      <IntentPanel origin={undefined} intent={{ ...pending, confirm_url: CONFIRM }} poll={vi.fn(() => new Promise<Intent>(() => {}))} t={t}
        onEnd={vi.fn()} onRetry={vi.fn()} onClose={vi.fn()} />,
    )
    expect(screen.getByRole('alert').textContent).toContain('does not know the harness-control address')
    expect(screen.queryByRole('button', { name: 'Open confirmation' })).toBeNull()
  })

  it('opens the trusted confirmation page in a new window', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    render(
      <IntentPanel origin={HC_ORIGIN} intent={pending} poll={vi.fn(() => new Promise<Intent>(() => {}))} t={t}
        onEnd={vi.fn()} onRetry={vi.fn()} onClose={vi.fn()} />,
    )
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open confirmation' }))
    expect(open).toHaveBeenCalledWith(CONFIRM, '_blank', 'noopener,noreferrer')
    open.mockRestore()
  })

  it('keeps polling through a transient failure and reports a failed write with harness-control\'s message', async () => {
    const onEnd = vi.fn()
    const poll = vi.fn<(id: string) => Promise<Intent>>()
      .mockRejectedValueOnce(new HcApiError(503, 'control_unavailable', 'x'))
      .mockResolvedValueOnce({ ...pending, status: 'failed', result: { http_status: 409, error: { code: 'duplicate_label', message: 'taken' } } })
    render(<IntentPanel origin={HC_ORIGIN} intent={pending} poll={poll} t={t} onEnd={onEnd} onRetry={vi.fn()} onClose={vi.fn()} />)
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith({ kind: 'failed', message: 'taken' }), WAIT)
    expect(poll).toHaveBeenCalledTimes(2)
  })

  it('names the status of a failure that carries no message', async () => {
    const onEnd = vi.fn()
    render(<IntentPanel origin={HC_ORIGIN} intent={pending} poll={async () => ({ ...pending, status: 'failed' })} t={t} onEnd={onEnd} onRetry={vi.fn()} onClose={vi.fn()} />)
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith({ kind: 'failed', message: 'failed' }), WAIT)
  })

  it('says an intent lost on restart, an expired one and a cancelled one changed nothing, each with Retry', async () => {
    const onRetry = vi.fn()
    render(<IntentPanel origin={HC_ORIGIN} intent={pending} poll={async () => { throw new HcApiError(410, 'intent_lost_on_restart', 'restarted') }} t={t} onEnd={vi.fn()} onRetry={onRetry} onClose={vi.fn()} />)
    expect(await screen.findByText('harness-control restarted before this change was confirmed. Nothing changed.', {}, WAIT)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalled()
    cleanup()
    render(<IntentPanel origin={HC_ORIGIN} intent={pending} poll={async () => ({ ...pending, status: 'cancelled' })} t={t} onEnd={vi.fn()} onRetry={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByText('You cancelled this change. Nothing changed.', {}, WAIT)).toBeTruthy()
    cleanup()
    render(<IntentPanel origin={HC_ORIGIN} intent={pending} poll={async () => { throw new HcApiError(404, 'intent_not_found', 'gone') }} t={t} onEnd={vi.fn()} onRetry={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByText('harness-control restarted before this change was confirmed. Nothing changed.', {}, WAIT)).toBeTruthy()
  })

  for (const settle of ['resolve', 'reject'] as const) it(`drops a poll that settles (${settle}) after the panel closed`, async () => {
    const answer = Promise.withResolvers<Intent>()
    const onEnd = vi.fn()
    const poll = vi.fn(() => answer.promise)
    const { unmount } = render(
      <IntentPanel origin={HC_ORIGIN} intent={pending} poll={poll} t={t} onEnd={onEnd} onRetry={vi.fn()} onClose={vi.fn()} />,
    )
    await vi.waitFor(() => expect(poll).toHaveBeenCalled(), WAIT)
    unmount()
    if (settle === 'resolve') answer.resolve({ ...pending, status: 'confirmed' })
    else answer.reject(new HcApiError(404, 'intent_not_found', 'gone'))
    await act(async () => { await Promise.resolve() })
    expect(onEnd).not.toHaveBeenCalled()
  })
})

describe('useWriteFlow', () => {
  function Harness({ write }: { write: () => Promise<never> }): React.ReactNode {
    const flow = useWriteFlow({ intent: async () => pending, confirmOrigin: () => HC_ORIGIN }, t, vi.fn())
    return <>{flow.view}<button type="button" onClick={() => { void flow.run(write) }}>go</button></>
  }

  it('shows a refused write as an error notice', async () => {
    render(<Harness write={async () => { throw new HcApiError(403, 'admin_required', 'x') }} />)
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Only organization admins')
  })
})

describe('loading', () => {
  function Loader({ load }: { load: () => Promise<string> }): React.ReactNode {
    const [state, reload] = useLoaded(load, 'k')
    return <LoadedView state={state} t={t} onRetry={reload}>{value => <p>{value}</p>}</LoadedView>
  }

  it('retries a failed load', async () => {
    const load = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new HcApiError(0, 'unreachable', 'x')).mockResolvedValueOnce('loaded')
    render(<Loader load={load} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('loaded')).toBeTruthy()
  })

  it('drops a result that arrives after unmount', async () => {
    const value = Promise.withResolvers<string>()
    const error = Promise.withResolvers<string>()
    render(<Loader load={() => value.promise} />).unmount()
    render(<Loader load={() => error.promise} />).unmount()
    value.resolve('late')
    error.reject(new Error('late'))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText('late')).toBeNull()
  })
})
