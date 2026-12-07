/**
 * Profile › My connections: a person's own view over harness-control's user API (contract §4; secrets design §9).
 *
 * It lists the person's own connections, the ones an admin assigned to them, and the project and org connections
 * visible to them, each with a source badge, grouped by type. The person may add a connection only for a
 * user-provisionable type and one of its `user_kinds`, and may change only rows the API marks `editable`. The
 * effective preview asks harness-control which connection would win for a target, and why.
 *
 * @module @deepseek-ai/dsh-workain-org-admin/src/client/MyConnectionsPage
 */

import { useState, type FormEvent, type ReactNode } from 'react'
import { Button, Input, RiskConfirmation, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { EffectiveResult, HcUserApi, KindMeta, MyConnectionMeta, SecretFields, UserCreateRequest, WriteOutcome } from './hc-api.ts'
import { CreateForm, RotateForm, type CreateDraft } from './ConnectionForm.tsx'
import type { OrgAdminT } from './locales.ts'
import { connectionColumns, secretKind } from './OrgConnectionsPage.tsx'
import { DataTable, errorText, LoadedView, useLoaded, useWriteFlow, type Column } from './parts.tsx'
import { UsageTable } from './UsageTable.tsx'
import { personalTypes } from './warnings.ts'
import css from './OrgAdmin.module.css'

type Mode =
  | { readonly kind: 'list' }
  | { readonly kind: 'create' }
  | { readonly kind: 'rotate'; readonly connection: MyConnectionMeta; readonly secretKind: KindMeta }
  | { readonly kind: 'delete'; readonly connection: MyConnectionMeta }

/**
 * Group rows by service type, keeping each group's first-seen order.
 * @param rows - the person's visible connections.
 * @returns one entry per service type.
 */
export function groupByType(rows: readonly MyConnectionMeta[]): readonly [string, readonly MyConnectionMeta[]][] {
  const groups = new Map<string, MyConnectionMeta[]>()
  for (const row of rows) {
    const group = groups.get(row.service_type)
    if (group === undefined) groups.set(row.service_type, [row])
    else group.push(row)
  }
  return [...groups]
}

/**
 * Turn the form's draft into the personal create request: no scope, and only `read_only` policy.
 * @param draft - what the form collected.
 * @returns the request body.
 */
export function userRequest(draft: CreateDraft): UserCreateRequest {
  return {
    service_type: draft.service_type,
    kind: draft.kind,
    label: draft.label,
    match: draft.match,
    config: draft.config,
    policy: { read_only: draft.readOnly },
    ...(draft.secret === undefined ? {} : { secret: draft.secret }),
  }
}

/** The badge key of a resolver source (`user` is the person's own). */
const SOURCE_OF = { user: 'source.mine', assigned: 'source.assigned', project: 'source.project', org: 'source.org' } as const

/**
 * The headline of an effective-preview answer.
 * @param result - harness-control's answer.
 * @param t - translate.
 * @returns one line.
 */
export function effectiveText(result: EffectiveResult, t: OrgAdminT): string {
  switch (result.outcome) {
    case 'ok': return t('effective.ok', { label: result.winner.label, source: t(SOURCE_OF[result.winner.resolved_from]) })
    case 'NONE': return t('effective.none', { reason: result.message })
    case 'AMBIGUOUS': return t('effective.ambiguous', { reason: result.message })
    case 'DENIED': return t('effective.denied', { reason: result.message })
  }
}

/**
 * "Which connection applies": a type and a target, answered by harness-control.
 * @param props.api - user API.
 * @param props.types - service type ids and titles.
 * @param props.t - translate.
 * @returns the preview form.
 */
function EffectivePreview({ api, types, t }: { api: HcUserApi; types: readonly { id: string; title: string }[]; t: OrgAdminT }): ReactNode {
  const [type, setType] = useState(types[0]?.id ?? '')
  const [target, setTarget] = useState('')
  const [answer, setAnswer] = useState<{ headline: string; result?: EffectiveResult } | undefined>()
  const check = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    try {
      const result = await api.effective(type, target.trim())
      setAnswer({ headline: effectiveText(result, t), result })
    } catch (error) {
      setAnswer({ headline: errorText(error, t) })
    }
  }
  return (
    <form className={css.form} aria-label={t('effective.title')} onSubmit={(event) => { void check(event) }}>
      <h3>{t('effective.title')}</h3>
      <label className={css.field}>
        <span>{t('form.type')}</span>
        <select value={type} onChange={event => setType(event.target.value)}>
          {types.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.title}</option>)}
        </select>
      </label>
      <label className={css.field}>
        <span>{t('effective.target')}</span>
        <Input value={target} onChange={event => setTarget(event.target.value)} />
      </label>
      <div className={css.actions}><Button type="submit">{t('action.check')}</Button></div>
      {answer !== undefined && (
        <div role="status">
          <p>{answer.headline}</p>
          {answer.result !== undefined && answer.result.candidates.length > 0 && (
            <ul>
              {answer.result.candidates.map(candidate => (
                <li key={candidate.connection_id}>
                  {t(`candidate.${candidate.status}`, { label: candidate.label })}
                  {candidate.reason === null ? '' : ` (${candidate.reason})`}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </form>
  )
}

/**
 * The screen.
 * @param props.api - user API through the door.
 * @param props.t - translate.
 * @returns the page.
 */
export function MyConnections({ api, t }: { api: HcUserApi; t: OrgAdminT }): ReactNode {
  const [state, reload] = useLoaded(async () => {
    const [catalog, rows] = await Promise.all([api.catalog(), api.list()])
    return { catalog, rows }
  }, 'mine')
  const [mode, setMode] = useState<Mode>({ kind: 'list' })
  const [deleteAcknowledged, setDeleteAcknowledged] = useState(false)
  const writes = useWriteFlow(api.intent, t, reload)
  const close = (): void => {
    setMode({ kind: 'list' })
    setDeleteAcknowledged(false)
  }
  const fromForm = async (write: () => Promise<WriteOutcome>): Promise<void> => {
    await writes.submit(write)
    close()
  }
  const fromRow = (write: () => Promise<WriteOutcome>): void => {
    close()
    void writes.run(write)
  }
  const test = async (connection: MyConnectionMeta): Promise<void> => {
    try {
      const result = await api.test(connection.id)
      writes.setNotice({ kind: 'info', text: t('test.result', { label: connection.label, status: result.status, detail: result.detail }) })
      reload()
    } catch (error) {
      writes.setNotice({ kind: 'error', text: errorText(error, t) })
    }
  }

  return (
    <div className={css.page}>
      <h2>{t('me.title')}</h2>
      <LoadedView state={state} t={t} onRetry={reload}>
        {({ catalog, rows }) => {
          const addable = personalTypes(catalog)
          const columns: Column<MyConnectionMeta>[] = [
            ...connectionColumns(t),
            { key: 'source', title: t('column.source'), cell: row => <Tag tone="neutral">{t(`source.${row.source}`)}</Tag> },
            {
              key: 'actions',
              title: t('column.actions'),
              cell: (row) => {
                if (!row.editable) return null
                const rotatable = secretKind(catalog, row.kind)
                return (
                  <div className={css.rowActions}>
                    <Button size="sm" onClick={() => { void test(row) }}>{t('action.test')}</Button>
                    {rotatable !== undefined && <Button size="sm" onClick={() => setMode({ kind: 'rotate', connection: row, secretKind: rotatable })}>{t('action.rotate')}</Button>}
                    {(row.state === 'active' || row.state === 'disabled') && (
                      <Button size="sm" onClick={() => fromRow(() => api.update(row.id, { state: row.state === 'active' ? 'disabled' : 'active' }))}>
                        {t(row.state === 'active' ? 'action.disable' : 'action.enable')}
                      </Button>
                    )}
                    <Button size="sm" onClick={() => setMode({ kind: 'delete', connection: row })}>{t('action.delete')}</Button>
                  </div>
                )
              },
            },
          ]
          return (
            <>
              {writes.view}
              {addable.length > 0 && <div className={css.actions}><Button variant="primary" onClick={() => setMode({ kind: 'create' })}>{t('action.add')}</Button></div>}
              {mode.kind === 'create' && (
                <CreateForm
                  types={addable}
                  owner="user"
                  existingLabels={rows.filter(row => row.source === 'mine').map(row => row.label)}
                  t={t}
                  onSubmit={draft => fromForm(() => api.create(userRequest(draft)))}
                  onCancel={close}
                />
              )}
              {mode.kind === 'rotate' && (
                <RotateForm
                  label={mode.connection.label}
                  kind={mode.secretKind}
                  t={t}
                  onSubmit={(secret: SecretFields) => {
                    const { id } = mode.connection
                    return fromForm(() => api.rotateSecret(id, secret))
                  }}
                  onCancel={close}
                />
              )}
              {mode.kind === 'delete' && (
                <RiskConfirmation
                  open
                  title={t('delete.title', { label: mode.connection.label })}
                  description={t('delete.body')}
                  acknowledgeLabel={t('delete.ack')}
                  cancelLabel={t('action.cancel')}
                  closeLabel={t('action.close')}
                  confirmLabel={t('action.delete')}
                  acknowledged={deleteAcknowledged}
                  onAcknowledgedChange={setDeleteAcknowledged}
                  onCancel={close}
                  onConfirm={() => {
                    const { id } = mode.connection
                    fromRow(() => api.remove(id))
                  }}
                />
              )}
              {rows.length === 0 && <p className={css.muted}>{t('empty.list')}</p>}
              {groupByType(rows).map(([serviceType, group]) => (
                <section key={serviceType} aria-label={serviceType}>
                  <h3>{catalog.service_types.find(type => type.id === serviceType)?.title ?? serviceType}</h3>
                  <DataTable columns={columns} rows={group} rowKey={row => String(row.id)} empty={t('empty.list')} />
                </section>
              ))}
              <EffectivePreview api={api} types={catalog.service_types} t={t} />
              <UsageTable load={() => api.usage()} loadKey="my-usage" t={t} />
            </>
          )
        }}
      </LoadedView>
    </div>
  )
}
