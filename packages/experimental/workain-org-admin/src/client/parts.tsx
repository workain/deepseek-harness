/**
 * Small UI parts the two screens share. They stand in for UI kit K3/K4 (harness-control#2269) until the kit ships,
 * and are replaced by it then.
 *
 * @module @deepseek-ai/dsh-workain-org-admin/src/client/parts
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import { HcApiError, type ConnectionMeta, type HcCommonApi, type Intent, type IntentStatus, type WriteOutcome, type WriteWarning } from './hc-api.ts'
import type { OrgAdminT } from './locales.ts'
import css from './OrgAdmin.module.css'

/**
 * A write-only secret field. It starts empty, never receives a stored value, and asks the browser not to save it.
 * @param props.label - visible field name.
 * @param props.value - the value typed so far; owned by the form until it submits.
 * @param props.onChange - typed text.
 * @returns the labelled password input.
 */
export function SecretInput({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }): ReactNode {
  return (
    <label className={css.field}>
      <span>{label}</span>
      <Input type="password" autoComplete="new-password" spellCheck={false} value={value} onChange={event => onChange(event.target.value)} />
    </label>
  )
}

/** One column of {@link DataTable}. */
export interface Column<Row> {
  readonly key: string
  readonly title: string
  readonly cell: (row: Row) => ReactNode
}

/**
 * A plain table, with a message row when there are no rows.
 * @param props.columns - columns in order.
 * @param props.rows - rows in order.
 * @param props.rowKey - key of a row; the row's position is appended, so equal keys do not collide.
 * @param props.empty - text shown when `rows` is empty.
 * @returns the table.
 */
export function DataTable<Row>({ columns, rows, rowKey, empty }: {
  columns: readonly Column<Row>[]
  rows: readonly Row[]
  rowKey: (row: Row) => string
  empty: string
}): ReactNode {
  return (
    <table className={css.table}>
      <thead><tr>{columns.map(column => <th key={column.key} scope="col">{column.title}</th>)}</tr></thead>
      <tbody>
        {rows.length === 0
          ? <tr><td colSpan={columns.length} className={css.empty}>{empty}</td></tr>
          : rows.map((row, index) => <tr key={`${rowKey(row)}#${index}`}>{columns.map(column => <td key={column.key}>{column.cell(row)}</td>)}</tr>)}
      </tbody>
    </table>
  )
}

/**
 * Statuses that mean harness-control is not answering now, not that it refused: no response (0); the door's relay
 * outage, 502 `control_unavailable` or `bad_upstream` (contract errors table; it was 503 before harness-control#2327);
 * 503 `master_key_unavailable`; and a 504 from a proxy on the way. Each is shown as an outage to retry, never as a
 * refusal.
 */
const UNAVAILABLE: ReadonlySet<number> = new Set([0, 502, 503, 504])

/**
 * The text a page shows for a failed call.
 * @param error - what the call threw.
 * @param t - translate.
 * @returns localized text; harness-control's own `message` is quoted for refusals it explains.
 */
export function errorText(error: unknown, t: OrgAdminT): string {
  if (!(error instanceof HcApiError)) return t('error.failed', { detail: String(error) })
  if (error.status === 401) return t('error.unauthenticated')
  if (UNAVAILABLE.has(error.status)) return t('error.unavailable')
  if (error.code === 'admin_required') return t('error.forbidden')
  if (error.code === 'organization_mismatch') return t('error.orgMismatch')
  if (error.code === 'too_many_intents') return t('error.tooManyIntents')
  return t('error.failed', { detail: error.message })
}

/** An intent id as harness-control issues it; anything else names no confirmation page. */
const INTENT_ID = /^[A-Za-z0-9_-]+$/u

/**
 * The confirmation address to open for a held write, or undefined to refuse it. It must be the intent's own
 * confirmation page (`/api/connection-intents/{intent_id}/confirm`) on the trusted harness-control origin
 * (`HcCommonApi.confirmOrigin`): a `confirm_url` on any other origin or path, a `confirm_path` naming another page, or
 * an unknown origin is refused, never followed. Without `confirm_url` the page is built from `confirm_path` on that
 * origin, as contract §5 asks.
 * @param intent - the 202 answer.
 * @param origin - the trusted harness-control origin, or undefined when the page does not know it.
 * @returns the absolute URL to open, or undefined.
 */
export function confirmTarget(intent: Pick<Intent, 'intent_id' | 'confirm_path' | 'confirm_url'>, origin: string | undefined): string | undefined {
  if (origin === undefined || !INTENT_ID.test(intent.intent_id)) return undefined
  const path = `/api/connection-intents/${intent.intent_id}/confirm`
  if (intent.confirm_path !== path) return undefined
  const expected = `${origin}${path}`
  if (intent.confirm_url === undefined) return expected
  try {
    return new URL(intent.confirm_url).href === expected ? expected : undefined
  } catch (parseError) {
    // A relative or malformed address is not a confirmation page this page may open.
    void parseError
    return undefined
  }
}

/** A message a page shows after an action. */
export type Notice =
  | { readonly kind: 'none' }
  | { readonly kind: 'error' | 'info'; readonly text: string }

/**
 * Render a {@link Notice}.
 * @param props.notice - the notice.
 * @param props.t - translate.
 * @param props.onDismiss - clear it.
 * @returns the message, or nothing.
 */
export function NoticeBar({ notice, t, onDismiss }: { notice: Notice; t: OrgAdminT; onDismiss: () => void }): ReactNode {
  if (notice.kind === 'none') return null
  return (
    <div role={notice.kind === 'error' ? 'alert' : 'status'} className={css.notice} data-tone={notice.kind}>
      <span>{notice.text}</span>
      <Button size="sm" onClick={onDismiss}>{t('action.close')}</Button>
    </div>
  )
}

/**
 * The notice for a write that took effect: its warnings (such as `broad_wildcard`), or "saved".
 * @param warnings - the write's warnings.
 * @param t - translate.
 * @returns an info notice.
 */
export function savedNotice(warnings: readonly WriteWarning[] | undefined, t: OrgAdminT): Notice {
  return { kind: 'info', text: warnings === undefined || warnings.length === 0 ? t('done.saved') : warnings.map(warning => warning.message).join(' ') }
}

/** What an intent that ended without a change says. */
const OVER_TEXT = { cancelled: 'confirm.cancelled', expired: 'confirm.expired', lost: 'confirm.lost' } as const

/** How often a held write is polled; the contract asks for every 1-2 s. */
const INTENT_POLL_MS = 1500

/** A terminal intent state the panel reports. */
export type IntentEnd =
  | { readonly kind: 'confirmed'; readonly warnings: readonly WriteWarning[] | undefined }
  | { readonly kind: 'failed'; readonly message: string }

/**
 * A write held for confirmation: what will happen, a button that opens the confirmation on the harness-control
 * origin, and polling until the person confirms or cancels or the intent expires. Cancelled and expired end here
 * with a retry; confirmed and failed are handed to `onEnd`.
 * @param props.intent - the 202 answer.
 * @param props.origin - the trusted harness-control origin; see {@link confirmTarget}.
 * @param props.poll - read the intent again.
 * @param props.t - translate.
 * @param props.onEnd - the intent was confirmed or failed.
 * @param props.onRetry - send the same write again.
 * @param props.onClose - give up without retrying.
 * @returns the panel.
 */
export function IntentPanel({ intent, origin, poll, t, onEnd, onRetry, onClose }: {
  intent: Intent
  origin: string | undefined
  poll: (intentId: string) => Promise<Intent>
  t: OrgAdminT
  onEnd: (end: IntentEnd) => void
  onRetry: () => void
  onClose: () => void
}): ReactNode {
  // `lost`: harness-control restarted before confirmation (410 `intent_lost_on_restart`), or no longer knows the id.
  const [status, setStatus] = useState<IntentStatus | 'lost'>(intent.status)
  const [tick, setTick] = useState(0)
  const ended = useRef(onEnd)
  ended.current = onEnd
  useEffect(() => {
    if (status !== 'pending') return undefined
    let alive = true
    const timer = setTimeout(() => {
      poll(intent.intent_id).then((next) => {
        if (!alive) return
        if (next.status === 'confirmed') ended.current({ kind: 'confirmed', warnings: next.result?.warnings })
        else if (next.status === 'failed') ended.current({ kind: 'failed', message: next.result?.error?.message ?? next.status })
        setStatus(next.status)
        setTick(value => value + 1)
      }, (error: unknown) => {
        if (!alive) return
        // A gateway restart drops pending intents (410 intent_lost_on_restart; 404 for an id it never issued):
        // nothing was changed, and the person retries. Any other failure is transient; the next poll tries again.
        if (error instanceof HcApiError && (error.status === 410 || error.status === 404)) setStatus('lost')
        setTick(value => value + 1)
      })
    }, INTENT_POLL_MS)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [status, tick, intent.intent_id, poll])
  const url = confirmTarget(intent, origin)
  const over = status === 'cancelled' || status === 'expired' || status === 'lost'
  return (
    <section role="status" className={css.form} aria-label={t('confirm.summary')}>
      <h3>{t('confirm.summary')}</h3>
      <ul>{intent.summary.map(line => <li key={line}>{line}</li>)}</ul>
      {over
        ? (
          <>
            <p>{t(OVER_TEXT[status])}</p>
            <div className={css.actions}>
              <Button variant="primary" onClick={onRetry}>{t('action.retry')}</Button>
              <Button onClick={onClose}>{t('action.close')}</Button>
            </div>
          </>
        )
        : (
          <>
            {url === undefined
              ? <p role="alert" className={css.notice} data-tone="error">{t(origin === undefined ? 'confirm.noOrigin' : 'confirm.invalid')}</p>
              : <p>{t('confirm.pending')}</p>}
            <div className={css.actions}>
              {url !== undefined && <Button variant="primary" onClick={() => { window.open(url, '_blank', 'noopener,noreferrer') }}>{t('confirm.open')}</Button>}
              <Button onClick={onClose}>{t('action.close')}</Button>
            </div>
          </>
        )}
    </section>
  )
}

/** A write the page is waiting on, with the call that sends it again. */
interface Pending {
  readonly intent: Intent
  readonly again: () => Promise<WriteOutcome>
}

/**
 * The write flow both screens share. `submit` sends a write and throws its refusal to the caller (a form shows
 * it); `run` shows a refusal as a notice. A done write shows its warnings and reloads; a held write shows
 * {@link IntentPanel} until it ends. The retry closure, which may hold a typed secret, is dropped when the panel
 * closes or the write ends.
 * @param api - reads an intent, and names the origin its confirmation may be opened on.
 * @param t - translate.
 * @param reload - reload the list after a change.
 * @returns the actions and the view to render above the list.
 */
export function useWriteFlow(api: Pick<HcCommonApi, 'intent' | 'confirmOrigin'>, t: OrgAdminT, reload: () => void): {
  submit: (write: () => Promise<WriteOutcome>) => Promise<void>
  run: (write: () => Promise<WriteOutcome>) => Promise<void>
  setNotice: (notice: Notice) => void
  view: ReactNode
} {
  const [notice, setNotice] = useState<Notice>({ kind: 'none' })
  const [pending, setPending] = useState<Pending | undefined>()
  const submit = async (write: () => Promise<WriteOutcome>): Promise<void> => {
    const outcome = await write()
    if (outcome.kind === 'intent') {
      setNotice({ kind: 'none' })
      setPending({ intent: outcome.intent, again: write })
      return
    }
    setNotice(savedNotice(outcome.warnings, t))
    reload()
  }
  const run = async (write: () => Promise<WriteOutcome>): Promise<void> => {
    try {
      await submit(write)
    } catch (error) {
      setPending(undefined)
      setNotice({ kind: 'error', text: errorText(error, t) })
    }
  }
  const view = (
    <>
      <NoticeBar notice={notice} t={t} onDismiss={() => setNotice({ kind: 'none' })} />
      {pending !== undefined && (
        <IntentPanel
          key={pending.intent.intent_id}
          intent={pending.intent}
          origin={api.confirmOrigin()}
          poll={api.intent}
          t={t}
          onEnd={(end) => {
            setPending(undefined)
            if (end.kind === 'confirmed') {
              setNotice(savedNotice(end.warnings, t))
              reload()
            } else {
              setNotice({ kind: 'error', text: t('confirm.failed', { detail: end.message }) })
            }
          }}
          onRetry={() => { void run(pending.again) }}
          onClose={() => setPending(undefined)}
        />
      )}
    </>
  )
  return { submit, run, setNotice, view }
}

/** State of one loaded resource. */
export type Loaded<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly value: T }
  | { readonly kind: 'failed'; readonly error: unknown }

/**
 * Load a value on mount and whenever `key` changes; `reload` loads it again. A result that arrives after a newer
 * load started, or after unmount, is dropped.
 * @param load - the call.
 * @param key - reload when this changes.
 * @returns the state and a reload function.
 */
export function useLoaded<T>(load: () => Promise<T>, key: string): [Loaded<T>, () => void] {
  const [state, setState] = useState<Loaded<T>>({ kind: 'loading' })
  const [generation, setGeneration] = useState(0)
  const reload = useCallback(() => { setGeneration(value => value + 1) }, [])
  // The latest closure is read when a load starts; `key` and `generation` decide when one starts.
  const latest = useRef(load)
  latest.current = load
  useEffect(() => {
    let current = true
    setState({ kind: 'loading' })
    latest.current().then(
      (value) => { if (current) setState({ kind: 'ready', value }) },
      (error: unknown) => { if (current) setState({ kind: 'failed', error }) },
    )
    return () => { current = false }
  }, [key, generation])
  return [state, reload]
}

/**
 * Render a {@link Loaded} state: a loading line, a failure with Retry, or the ready content.
 * @param props.state - the state.
 * @param props.t - translate.
 * @param props.onRetry - load again.
 * @param props.children - renders the ready value.
 * @returns the content.
 */
export function LoadedView<T>({ state, t, onRetry, children }: {
  state: Loaded<T>
  t: OrgAdminT
  onRetry: () => void
  children: (value: T) => ReactNode
}): ReactNode {
  switch (state.kind) {
    case 'loading': return <p className={css.muted}>{t('loading')}</p>
    case 'failed':
      return (
        <div role="alert" className={css.notice} data-tone="error">
          <span>{errorText(state.error, t)}</span>
          <Button size="sm" onClick={onRetry}>{t('action.retry')}</Button>
        </div>
      )
    case 'ready': return children(state.value)
  }
}

/**
 * The match attributes of a connection in one line, `host/path · resource`.
 * @param connection - the connection.
 * @returns the summary, or an empty string for the type's default host.
 */
export function matchSummary(connection: Pick<ConnectionMeta, 'match'>): string {
  const { host, path_prefix: path, resource } = connection.match
  const target = `${host ?? ''}${path ?? ''}`
  return [target, resource ?? ''].filter(part => part !== '').join(' · ')
}
