/**
 * Organization › Connections: the org admin screen over harness-control's admin API (contract §3; secrets design §9).
 *
 * Tabs: Organization, Projects, and Assigned to users. The Assigned tab only says that assigning a connection to a
 * person is not available yet (roadmap 2.1; the API refuses it with `assigned_not_supported`). Every call is decided
 * by harness-control: a list that comes back with `can_manage: false` is shown without write actions, and a
 * refused write shows harness-control's refusal.
 *
 * @module @deepseek-ai/dsh-workain-org-admin/src/client/OrgConnectionsPage
 */

import { useState, type ReactNode } from 'react'
import { Button, Checkbox, Input, RiskConfirmation, SegmentedTabs, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AdminCreateRequest, AdminListScope, Catalog, ConnectionMeta, HcAdminApi, KindMeta, ProjectId, ProjectMeta, SecretFields, WriteOutcome } from './hc-api.ts'
import { CreateForm, RotateForm, type CreateDraft } from './ConnectionForm.tsx'
import type { OrgAdminT } from './locales.ts'
import { DataTable, errorText, LoadedView, matchSummary, useLoaded, useWriteFlow, type Column } from './parts.tsx'
import { UsageTable } from './UsageTable.tsx'
import css from './OrgAdmin.module.css'

/** The three tabs of the screen. */
export type OrgTab = 'org' | 'projects' | 'assigned'

type Mode =
  | { readonly kind: 'list' }
  | { readonly kind: 'create' }
  | { readonly kind: 'rotate'; readonly connection: ConnectionMeta; readonly secretKind: KindMeta }
  | { readonly kind: 'visibility' | 'usage' | 'delete'; readonly connection: ConnectionMeta }

/**
 * Short date-time for a stored ISO-8601 UTC stamp.
 * @param stamp - the stamp, or null.
 * @returns `YYYY-MM-DD HH:MM`, or an em dash.
 */
export function shortTime(stamp: string | null): string {
  return stamp === null ? '—' : stamp.slice(0, 16).replace('T', ' ')
}

/**
 * @param catalog - the type catalog.
 * @param kindId - a connection's kind.
 * @returns that kind when it stores a secret, and so can be rotated; otherwise undefined.
 */
export function secretKind(catalog: Catalog, kindId: string): KindMeta | undefined {
  const kind = catalog.kinds.find(candidate => candidate.id === kindId)
  return kind !== undefined && kind.secret_fields.length + kind.optional_secret_fields.length > 0 ? kind : undefined
}

/**
 * Columns both screens show for a connection.
 * @param t - translate.
 * @returns label, type, match, state, secret, last test and last use columns.
 */
export function connectionColumns(t: OrgAdminT): Column<ConnectionMeta>[] {
  return [
    { key: 'label', title: t('column.label'), cell: row => row.label },
    { key: 'type', title: t('column.type'), cell: row => `${row.service_type} · ${row.kind}` },
    { key: 'match', title: t('column.match'), cell: row => matchSummary(row) },
    { key: 'state', title: t('column.state'), cell: row => <Tag tone={row.state === 'active' ? 'outline' : 'solid'}>{t(`state.${row.state}`)}</Tag> },
    { key: 'secret', title: t('column.secret'), cell: row => t(row.has_secret ? 'secret.stored' : 'secret.none') },
    { key: 'lastTest', title: t('column.lastTest'), cell: row => row.last_test_ok === null ? t('test.none') : `${t(row.last_test_ok ? 'test.ok' : 'test.failed')} ${shortTime(row.last_test_at)}` },
    { key: 'lastUsed', title: t('column.lastUsed'), cell: row => shortTime(row.last_used_at) },
  ]
}

/**
 * The projects to offer: by name when harness-control lists them, and by id for any selected project it did not name.
 * @param projects - `GET /api/projects`, or undefined when the relay does not carry it.
 * @param ids - selected project ids.
 * @param t - translate.
 * @returns choices in order.
 */
export function projectChoices(
  projects: readonly ProjectMeta[] | undefined,
  ids: readonly ProjectId[],
  t: OrgAdminT,
): readonly ProjectMeta[] {
  const named = projects ?? []
  const extra = ids.filter(id => !named.some(project => project.id === id)).map(id => ({ id, name: t('project.fallbackName', { id }) }))
  return [...named, ...extra]
}

/**
 * Parse a typed project id.
 * @param text - typed text.
 * @returns the id, or undefined unless it is a positive decimal integer.
 */
export function parseProjectId(text: string): ProjectId | undefined {
  const trimmed = text.trim()
  // Branding a validated wire integer; harness-control decides whether the project exists.
  return /^[1-9]\d{0,15}$/u.test(trimmed) ? Number(trimmed) as ProjectId : undefined
}

/**
 * Edit which projects may use an org connection whose visibility is `selected`.
 * @param props.connection - the org connection.
 * @param props.projects - the organization's projects, or undefined when they cannot be listed.
 * @param props.t - translate.
 * @param props.onSave - send the selection; a throw is shown here.
 * @param props.onCancel - close without saving.
 * @returns the editor.
 */
function VisibilityEditor({ connection, projects, t, onSave, onCancel }: {
  connection: ConnectionMeta
  projects: readonly ProjectMeta[] | undefined
  t: OrgAdminT
  onSave: (projectIds: readonly ProjectId[]) => Promise<void>
  onCancel: () => void
}): ReactNode {
  const [selection, setSelection] = useState<ReadonlySet<ProjectId>>(new Set(connection.project_ids ?? []))
  const [typedId, setTypedId] = useState('')
  const [problem, setProblem] = useState<string | undefined>()
  const typed = parseProjectId(typedId)
  const toggle = (id: ProjectId, checked: boolean): void => {
    const next = new Set(selection)
    if (checked) next.add(id)
    else next.delete(id)
    setSelection(next)
  }
  const save = async (): Promise<void> => {
    try {
      await onSave([...selection])
    } catch (error) {
      setProblem(errorText(error, t))
    }
  }
  return (
    <section className={css.form} aria-label={t('visibility.title', { label: connection.label })}>
      <h3>{t('visibility.title', { label: connection.label })}</h3>
      {projectChoices(projects, [...selection], t).map(project => (
        <Checkbox
          key={project.id}
          className={css.check}
          label={project.name}
          checked={selection.has(project.id)}
          onChange={checked => toggle(project.id, checked)}
        />
      ))}
      {projects === undefined && (
        <div className={css.field}>
          <label className={css.field}>
            <span>{t('project.id')}</span>
            <Input inputMode="numeric" value={typedId} onChange={event => setTypedId(event.target.value)} />
          </label>
          <small className={css.hint}>{t('project.unavailable')}</small>
          {typed !== undefined && (
            <div className={css.actions}>
              <Button
                size="sm"
                onClick={() => {
                  toggle(typed, true)
                  setTypedId('')
                }}
              >
                {t('action.addProject')}
              </Button>
            </div>
          )}
        </div>
      )}
      {problem !== undefined && <p role="alert" className={css.warning}>{problem}</p>}
      <div className={css.actions}>
        <Button variant="primary" onClick={() => { void save() }}>{t('action.save')}</Button>
        <Button onClick={onCancel}>{t('action.cancel')}</Button>
      </div>
    </section>
  )
}

/**
 * Turn the form's draft into the admin create request.
 * @param draft - what the form collected.
 * @param owner - where the connection goes.
 * @returns the request body.
 */
export function adminRequest(draft: CreateDraft, owner: AdminListScope): AdminCreateRequest {
  return {
    scope: owner.scope,
    ...(owner.scope === 'project' ? { project_id: owner.projectId } : { visibility: draft.visibility }),
    service_type: draft.service_type,
    kind: draft.kind,
    label: draft.label,
    match: draft.match,
    config: draft.config,
    policy: { read_only: draft.readOnly, enforced: draft.enforced },
    ...(draft.secret === undefined ? {} : { secret: draft.secret }),
  }
}

/**
 * The connection list of one owner, with its row actions and the open form.
 * @param props.api - admin API.
 * @param props.catalog - the type catalog.
 * @param props.projects - the organization's projects, or undefined when they cannot be listed.
 * @param props.filter - which connections; a new connection goes to the same owner.
 * @param props.t - translate.
 * @returns the list.
 */
function ConnectionList({ api, catalog, projects, filter, t }: {
  api: HcAdminApi
  catalog: Catalog
  projects: readonly ProjectMeta[] | undefined
  filter: AdminListScope
  t: OrgAdminT
}): ReactNode {
  const [list, reload] = useLoaded(() => api.list(filter), JSON.stringify(filter))
  const [mode, setMode] = useState<Mode>({ kind: 'list' })
  const [deleteAcknowledged, setDeleteAcknowledged] = useState(false)
  const writes = useWriteFlow(api.intent, t, reload)
  const close = (): void => {
    setMode({ kind: 'list' })
    setDeleteAcknowledged(false)
  }
  // A form's write: a refusal stays on the form (submit throws); once sent, the form closes.
  const fromForm = async (write: () => Promise<WriteOutcome>): Promise<void> => {
    await writes.submit(write)
    close()
  }
  const fromRow = (write: () => Promise<WriteOutcome>): void => {
    close()
    void writes.run(write)
  }
  const test = async (connection: ConnectionMeta): Promise<void> => {
    try {
      const result = await api.test(connection.id)
      writes.setNotice({ kind: 'info', text: t('test.result', { label: connection.label, status: result.status, detail: result.detail }) })
      reload()
    } catch (error) {
      writes.setNotice({ kind: 'error', text: errorText(error, t) })
    }
  }

  const actions: Column<ConnectionMeta> = {
    key: 'actions',
    title: t('column.actions'),
    cell: (row) => {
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
          {row.scope === 'org' && row.visibility === 'selected' && (
            <Button size="sm" onClick={() => setMode({ kind: 'visibility', connection: row })}>{t('action.visibility')}</Button>
          )}
          <Button size="sm" onClick={() => setMode({ kind: 'usage', connection: row })}>{t('action.usage')}</Button>
          <Button size="sm" onClick={() => setMode({ kind: 'delete', connection: row })}>{t('action.delete')}</Button>
        </div>
      )
    },
  }

  const form = (rows: readonly ConnectionMeta[]): ReactNode => {
    switch (mode.kind) {
      case 'list': return null
      case 'create':
        return (
          <CreateForm
            types={catalog.service_types}
            owner={filter.scope}
            existingLabels={rows.filter(row => row.scope === filter.scope).map(row => row.label)}
            t={t}
            onSubmit={draft => fromForm(() => api.create(adminRequest(draft, filter)))}
            onCancel={close}
          />
        )
      case 'rotate': {
        const { id, label } = mode.connection
        return (
          <RotateForm
            label={label}
            kind={mode.secretKind}
            t={t}
            onSubmit={(secret: SecretFields) => fromForm(() => api.rotateSecret(id, secret))}
            onCancel={close}
          />
        )
      }
      case 'visibility': {
        const { id } = mode.connection
        return (
          <VisibilityEditor
            connection={mode.connection}
            projects={projects}
            t={t}
            onSave={projectIds => fromForm(() => api.setVisibility(id, projectIds))}
            onCancel={close}
          />
        )
      }
      case 'usage': {
        const { id } = mode.connection
        return <UsageTable load={() => api.usage(id)} loadKey={`usage:${id}`} t={t} onClose={close} />
      }
      case 'delete': {
        const { id, label } = mode.connection
        return (
          <RiskConfirmation
            open
            title={t('delete.title', { label })}
            description={t('delete.body')}
            acknowledgeLabel={t('delete.ack')}
            cancelLabel={t('action.cancel')}
            closeLabel={t('action.close')}
            confirmLabel={t('action.delete')}
            acknowledged={deleteAcknowledged}
            onAcknowledgedChange={setDeleteAcknowledged}
            onCancel={close}
            onConfirm={() => fromRow(() => api.remove(id))}
          />
        )
      }
    }
  }

  return (
    <LoadedView state={list} t={t} onRetry={reload}>
      {({ connections, can_manage: manage }) => (
        <>
          {writes.view}
          {manage
            ? <div className={css.actions}><Button variant="primary" onClick={() => setMode({ kind: 'create' })}>{t('action.add')}</Button></div>
            : <p className={css.muted}>{t('error.forbidden')}</p>}
          {manage && form(connections)}
          <DataTable columns={manage ? [...connectionColumns(t), actions] : connectionColumns(t)} rows={connections} rowKey={row => String(row.id)} empty={t('empty.list')} />
        </>
      )}
    </LoadedView>
  )
}

/**
 * The Projects tab: pick a project, then its own connections. Without a project list, the project is entered by id.
 * @param props.api - admin API.
 * @param props.catalog - the type catalog.
 * @param props.projects - the organization's projects, or undefined when they cannot be listed.
 * @param props.t - translate.
 * @returns the tab.
 */
function ProjectTab({ api, catalog, projects, t }: {
  api: HcAdminApi
  catalog: Catalog
  projects: readonly ProjectMeta[] | undefined
  t: OrgAdminT
}): ReactNode {
  const [picked, setPicked] = useState<ProjectId | undefined>(projects?.[0]?.id)
  const [typedId, setTypedId] = useState('')
  const projectId = projects === undefined ? parseProjectId(typedId) : picked
  const picker = projects === undefined
    ? (
      <div className={css.field}>
        <label className={css.field}>
          <span>{t('project.id')}</span>
          <Input inputMode="numeric" value={typedId} onChange={event => setTypedId(event.target.value)} />
        </label>
        <small className={css.hint}>{t('project.unavailable')}</small>
      </div>
    )
    : projects.length === 0
      ? <p className={css.muted}>{t('project.none')}</p>
      : (
        <label className={css.field}>
          <span>{t('project.pick')}</span>
          <select
            value={String(picked)}
            onChange={event => setPicked(projects.find(candidate => String(candidate.id) === event.target.value)?.id)}
          >
            {projects.map(candidate => <option key={candidate.id} value={String(candidate.id)}>{candidate.name}</option>)}
          </select>
        </label>
      )
  return (
    <>
      {picker}
      {projectId !== undefined && <ConnectionList key={projectId} api={api} catalog={catalog} projects={projects} filter={{ scope: 'project', projectId }} t={t} />}
    </>
  )
}

/**
 * The screen.
 * @param props.api - admin API through the door.
 * @param props.t - translate.
 * @returns the page.
 */
export function OrgConnections({ api, t }: { api: HcAdminApi; t: OrgAdminT }): ReactNode {
  const [tab, setTab] = useState<OrgTab>('org')
  const [setup, retry] = useLoaded(async () => {
    const projects = api.projects().then(listed => listed, (unlisted: unknown) => {
      // Not on the relay's allow-list (`not_relayed`) or refused: projects are then entered by id.
      void unlisted
      return undefined
    })
    return { catalog: await api.catalog(), projects: await projects }
  }, 'setup')
  return (
    <div className={css.page}>
      <h2>{t('org.title')}</h2>
      <SegmentedTabs
        label={t('org.title')}
        value={tab}
        onChange={setTab}
        items={[
          { value: 'org', label: t('tab.org'), id: 'org-admin-tab-org', panelId: 'org-admin-panel' },
          { value: 'projects', label: t('tab.projects'), id: 'org-admin-tab-projects', panelId: 'org-admin-panel' },
          { value: 'assigned', label: t('tab.assigned'), id: 'org-admin-tab-assigned', panelId: 'org-admin-panel' },
        ]}
      />
      <div id="org-admin-panel" role="tabpanel">
        <LoadedView state={setup} t={t} onRetry={retry}>
          {({ catalog, projects }) => {
            switch (tab) {
              case 'org': return <ConnectionList key="org" api={api} catalog={catalog} projects={projects} filter={{ scope: 'org' }} t={t} />
              case 'projects': return <ProjectTab api={api} catalog={catalog} projects={projects} t={t} />
              case 'assigned': return <p className={css.muted}>{t('assigned.note')}</p>
            }
          }}
        </LoadedView>
      </div>
    </div>
  )
}
