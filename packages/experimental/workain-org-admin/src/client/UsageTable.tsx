/**
 * Usage log view over `connection_use_log` rows (secrets design §3.4). Rows carry targets and outcomes, never a value.
 *
 * @module @deepseek-ai/dsh-workain-org-admin/src/client/UsageTable
 */

import type { ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { UsageRow } from './hc-api.ts'
import type { OrgAdminT } from './locales.ts'
import { DataTable, LoadedView, useLoaded } from './parts.tsx'
import css from './OrgAdmin.module.css'

/**
 * @param props.load - fetch the rows.
 * @param props.loadKey - reload when this changes.
 * @param props.t - translate.
 * @param props.onClose - close the view, or undefined for a view that stays.
 * @returns the usage section.
 */
export function UsageTable({ load, loadKey, t, onClose }: {
  load: () => Promise<readonly UsageRow[]>
  loadKey: string
  t: OrgAdminT
  onClose?: () => void
}): ReactNode {
  const [state, retry] = useLoaded(load, loadKey)
  return (
    <section className={css.form} aria-label={t('usage.title')}>
      <h3>{t('usage.title')}</h3>
      <LoadedView state={state} t={t} onRetry={retry}>
        {rows => (
          <DataTable
            columns={[
              { key: 'at', title: t('column.at'), cell: row => row.at.slice(0, 19).replace('T', ' ') },
              { key: 'target', title: t('column.target'), cell: row => row.target },
              { key: 'purpose', title: t('column.purpose'), cell: row => row.purpose },
              { key: 'outcome', title: t('column.outcome'), cell: row => row.outcome },
            ]}
            rows={rows}
            rowKey={row => `${row.at}|${row.target}|${row.outcome}`}
            empty={t('usage.empty')}
          />
        )}
      </LoadedView>
      {onClose !== undefined && <div className={css.actions}><Button onClick={onClose}>{t('action.close')}</Button></div>}
    </section>
  )
}
