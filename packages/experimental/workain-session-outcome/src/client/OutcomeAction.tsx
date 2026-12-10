/**
 * Session-header control that shows and sets the session's task outcome in harness-control: solved, explicitly not
 * solved, or open (harness-control#2270 M5, design D12).
 *
 * It renders nothing on a page the harness-control door did not serve, and nothing while harness-control will not
 * let this person decide the session (`401`/`403`/`404`: a member who has not driven it yet) or cannot be reached.
 * A member's first turn reaches harness-control within seconds, so a hidden control asks again once a minute.
 *
 * @module @deepseek-ai/dsh-workain-session-outcome/src/client/OutcomeAction
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { NS } from './locales.ts'
import { OutcomeApiError, type OutcomeApi, type OutcomeView } from './outcome-api.ts'
import css from './OutcomeAction.module.css'

/** Business face: the outcome API. */
export interface OutcomeActionInjected {
  readonly api: OutcomeApi
}

/** Full props of the header control. */
export type OutcomeActionProps =
  PropsRuntime<'conversation.session.header.utilities'> & InjectFace<OutcomeActionInjected> & PropsLocale<typeof NS>

/** How long a hidden control waits before asking harness-control again, ms. */
export const RETRY_HIDDEN_MS = 60_000

type Load =
  | { readonly kind: 'loading' }
  | { readonly kind: 'hidden' }
  | { readonly kind: 'ready'; readonly view: OutcomeView }

/**
 * The control.
 * @param props - session runtime, the outcome API and localized copy.
 * @returns the control, or nothing.
 */
export function OutcomeAction({ sessionId, api, t }: OutcomeActionProps): ReactNode {
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [menu, setMenu] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const refresh = useCallback(async (isCancelled: () => boolean): Promise<void> => {
    if (!api.available()) {
      setLoad({ kind: 'hidden' })
      return
    }
    try {
      const view = await api.get(sessionId)
      if (!isCancelled()) setLoad({ kind: 'ready', view })
    } catch {
      // 401/403/404 (this person may not decide this session, or not yet) and transient failures alike: render
      // nothing, and ask again on the next tick.
      if (!isCancelled()) setLoad({ kind: 'hidden' })
    }
  }, [api, sessionId])

  useEffect(() => {
    let cancelled = false
    setLoad({ kind: 'loading' })
    setMenu(false)
    setError(undefined)
    void refresh(() => cancelled)
    return () => { cancelled = true }
  }, [refresh])

  const hidden = load.kind === 'hidden'
  useEffect(() => {
    if (!hidden || !api.available()) return
    let cancelled = false
    const timer = setInterval(() => { void refresh(() => cancelled) }, RETRY_HIDDEN_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [hidden, api, refresh])

  if (load.kind !== 'ready') return null
  const { view } = load

  const run = async (action: () => Promise<OutcomeView>): Promise<void> => {
    setMenu(false)
    setBusy(true)
    setError(undefined)
    try {
      setLoad({ kind: 'ready', view: await action() })
    } catch (failure) {
      if (failure instanceof OutcomeApiError && failure.code === 'admin_marked') setError(t('error.admin_marked'))
      else setError(t('error.failed', { message: failure instanceof Error ? failure.message : String(failure) }))
    } finally {
      setBusy(false)
    }
  }

  const title = error
    ?? (view.source === 'idle_rule' ? t('source.idle_rule') : view.decided_by === 'admin' ? t('source.admin') : t('action.label'))

  return (
    <span className={css.root}>
      <button
        type="button"
        className={css.trigger}
        data-state={view.state}
        data-error={error === undefined ? undefined : 'true'}
        aria-haspopup="menu"
        aria-expanded={menu}
        aria-label={`${t('action.label')}: ${t(`state.${view.state}`)}`}
        title={title}
        disabled={busy}
        onClick={() => {
          // Open: the first click is the common action, marking solved.
          setError(undefined)
          if (view.state === 'open') void run(() => api.mark(sessionId, true))
          else setMenu(open => !open)
        }}
      >
        {t(`state.${view.state}`)}
      </button>
      {menu && (
        <span className={css.menu} role="menu">
          {view.state !== 'solved' && (
            <button type="button" role="menuitem" onClick={() => { void run(() => api.mark(sessionId, true)) }}>{t('menu.solved')}</button>
          )}
          {view.state !== 'not_solved' && (
            <button type="button" role="menuitem" onClick={() => { void run(() => api.mark(sessionId, false)) }}>{t('menu.not_solved')}</button>
          )}
          {view.source === 'user' && (
            <button type="button" role="menuitem" onClick={() => { void run(() => api.clear(sessionId)) }}>{t('menu.clear')}</button>
          )}
        </span>
      )}
      {/* A failed write must be seen: a tooltip and a color alone read as "nothing happened" (hc#2270 M5, dev 2026-12-10). */}
      {error !== undefined && <span className={css.error} role="alert">{error}</span>}
    </span>
  )
}
