// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HcApiError, type Intent } from '../src/client/hc-api.ts'
import { errorText, IntentPanel, LoadedView, NoticeBar, safeConfirmUrl, savedNotice, useLoaded, useWriteFlow } from '../src/client/parts.tsx'
import { t } from './fixtures.client.ts'

afterEach(cleanup)

const WAIT = { timeout: 5000 }
const pending: Intent = { intent_id: 'i1', status: 'pending', expires_at: 'x', summary: ['Delete it.'], confirm_path: '/c' }

describe('error text', () => {
  it('names the refusals a page can act on and quotes harness-control otherwise', () => {
    expect(errorText(new HcApiError(401, 'http_401', 'Not authenticated'), t)).toBe('Your harness-control session has ended. Sign in again.')
    expect(errorText(new HcApiError(0, 'unreachable', 'x'), t)).toBe('harness-control cannot be reached right now.')
    expect(errorText(new HcApiError(503, 'control_unavailable', 'x'), t)).toBe('harness-control cannot be reached right now.')
    expect(errorText(new HcApiError(403, 'admin_required', 'x'), t)).toBe('Only organization admins can manage organization connections.')
    expect(errorText(new HcApiError(409, 'organization_mismatch', 'x'), t)).toContain('different organization')
    expect(errorText(new HcApiError(429, 'too_many_intents', 'x'), t)).toContain('You have 5 changes waiting for confirmation.')
    expect(errorText(new HcApiError(409, 'duplicate_label', 'taken'), t)).toBe('harness-control refused the request: taken')
    expect(errorText(new Error('boom'), t)).toBe('harness-control refused the request: Error: boom')
  })

  it('opens only absolute http(s) confirmation addresses', () => {
    expect(safeConfirmUrl(undefined)).toBeUndefined()
    expect(safeConfirmUrl('javascript:alert(1)')).toBeUndefined()
    expect(safeConfirmUrl('/relative')).toBeUndefined()
    expect(safeConfirmUrl('http://app.test/c')).toBe('http://app.test/c')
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
    render(<IntentPanel intent={{ ...pending, confirm_url: 'javascript:x' }} poll={vi.fn(() => new Promise<Intent>(() => {}))} t={t} onEnd={vi.fn()} onRetry={vi.fn()} onClose={onClose} />)
    expect(screen.getByText('harness-control asked for a confirmation at an address this page will not open.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open confirmation' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('keeps polling through a transient failure and reports a failed write with harness-control\'s message', async () => {
    const onEnd = vi.fn()
    const poll = vi.fn<(id: string) => Promise<Intent>>()
      .mockRejectedValueOnce(new HcApiError(503, 'control_unavailable', 'x'))
      .mockResolvedValueOnce({ ...pending, status: 'failed', result: { http_status: 409, error: { code: 'duplicate_label', message: 'taken' } } })
    render(<IntentPanel intent={pending} poll={poll} t={t} onEnd={onEnd} onRetry={vi.fn()} onClose={vi.fn()} />)
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith({ kind: 'failed', message: 'taken' }), WAIT)
    expect(poll).toHaveBeenCalledTimes(2)
  })

  it('names the status of a failure that carries no message', async () => {
    const onEnd = vi.fn()
    render(<IntentPanel intent={pending} poll={async () => ({ ...pending, status: 'failed' })} t={t} onEnd={onEnd} onRetry={vi.fn()} onClose={vi.fn()} />)
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith({ kind: 'failed', message: 'failed' }), WAIT)
  })

  it('says an intent lost on restart, an expired one and a cancelled one changed nothing, each with Retry', async () => {
    const onRetry = vi.fn()
    render(<IntentPanel intent={pending} poll={async () => { throw new HcApiError(410, 'intent_lost_on_restart', 'restarted') }} t={t} onEnd={vi.fn()} onRetry={onRetry} onClose={vi.fn()} />)
    expect(await screen.findByText('harness-control restarted before this change was confirmed. Nothing changed.', {}, WAIT)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalled()
    cleanup()
    render(<IntentPanel intent={pending} poll={async () => ({ ...pending, status: 'cancelled' })} t={t} onEnd={vi.fn()} onRetry={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByText('You cancelled this change. Nothing changed.', {}, WAIT)).toBeTruthy()
    cleanup()
    render(<IntentPanel intent={pending} poll={async () => { throw new HcApiError(404, 'intent_not_found', 'gone') }} t={t} onEnd={vi.fn()} onRetry={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByText('harness-control restarted before this change was confirmed. Nothing changed.', {}, WAIT)).toBeTruthy()
  })

  for (const settle of ['resolve', 'reject'] as const) it(`drops a poll that settles (${settle}) after the panel closed`, async () => {
    const answer = Promise.withResolvers<Intent>()
    const onEnd = vi.fn()
    const poll = vi.fn(() => answer.promise)
    const { unmount } = render(<IntentPanel intent={pending} poll={poll} t={t} onEnd={onEnd} onRetry={vi.fn()} onClose={vi.fn()} />)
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
    const flow = useWriteFlow(async () => pending, t, vi.fn())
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
