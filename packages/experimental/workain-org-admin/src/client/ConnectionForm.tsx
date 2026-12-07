/**
 * Create and rotate forms. Secret fields are write-only: they start empty, are sent once in the request body, and
 * the form is closed by its owner after a successful write, which drops the typed values.
 *
 * @module @deepseek-ai/dsh-workain-org-admin/src/client/ConnectionForm
 */

import { useState, type FormEvent, type ReactNode } from 'react'
import { Button, Checkbox, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConfigFieldMeta, ConfigValue, KindMeta, MatchAttributes, SecretFields, ServiceTypeMeta } from './hc-api.ts'
import type { OrgAdminT } from './locales.ts'
import { errorText, SecretInput } from './parts.tsx'
import { checkLabel, isOrgOnlyKind, isPublicSuffixWildcard } from './warnings.ts'
import css from './OrgAdmin.module.css'

/** Which owner the form is for; it decides which policy and visibility fields it shows. */
export type FormOwner = 'org' | 'project' | 'user'

/** What the form collected. The page turns it into the request its API takes. */
export interface CreateDraft {
  readonly service_type: string
  readonly kind: string
  readonly label: string
  readonly match: MatchAttributes
  readonly config: Readonly<Record<string, ConfigValue>>
  /** Present when the kind has secret fields. */
  readonly secret?: SecretFields
  readonly readOnly: boolean
  /** Admin owners only. */
  readonly enforced: boolean
  /** Org owner only. */
  readonly visibility: 'all' | 'selected'
}

const MATCH_KEYS = { host: 'form.host', path_prefix: 'form.pathPrefix', resource: 'form.resource' } as const

/**
 * Convert the typed config text to the catalog's types; empty optional fields are left out.
 * @param schema - the merged type and kind config fields.
 * @param typed - typed text by field, or a checkbox answer.
 * @returns the config to send, or the shown name (description, else key) of the first required field that is empty.
 */
export function configOf(
  schema: Readonly<Record<string, ConfigFieldMeta>>,
  typed: Readonly<Record<string, string | boolean>>,
): { config: Record<string, ConfigValue> } | { missing: string } {
  const config: Record<string, ConfigValue> = {}
  for (const [name, field] of Object.entries(schema)) {
    const value = typed[name]
    if (field.type === 'bool') {
      if (typeof value === 'boolean') config[name] = value
      continue
    }
    const text = typeof value === 'string' ? value.trim() : ''
    if (text === '') {
      if (field.required) return { missing: field.description || name }
      continue
    }
    config[name] = field.type === 'int' ? Number(text) : text
  }
  return { config }
}

/**
 * The create form.
 * @param props.types - service types offered; for a person, already limited to what they may add.
 * @param props.owner - which owner the connection is for.
 * @param props.existingLabels - labels already used by the same owner.
 * @param props.t - translate.
 * @param props.onSubmit - send the draft; a throw is shown on the form.
 * @param props.onCancel - close without writing.
 * @returns the form.
 */
export function CreateForm({ types, owner, existingLabels, t, onSubmit, onCancel }: {
  types: readonly ServiceTypeMeta[]
  owner: FormOwner
  existingLabels: readonly string[]
  t: OrgAdminT
  onSubmit: (draft: CreateDraft) => Promise<void>
  onCancel: () => void
}): ReactNode {
  const [typeId, setTypeId] = useState(types[0]?.id ?? '')
  const type = types.find(candidate => candidate.id === typeId)
  const [kindId, setKindId] = useState(type?.allowed_kinds[0]?.id ?? '')
  const kind = type?.allowed_kinds.find(candidate => candidate.id === kindId) ?? type?.allowed_kinds[0]
  const [label, setLabel] = useState('')
  const [match, setMatch] = useState<Record<string, string>>({})
  const [config, setConfig] = useState<Record<string, string | boolean>>({})
  const [secret, setSecret] = useState<Record<string, string>>({})
  const [visibility, setVisibility] = useState<'all' | 'selected'>('selected')
  const [readOnly, setReadOnly] = useState(false)
  const [enforced, setEnforced] = useState(false)
  const [problem, setProblem] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)

  if (type === undefined || kind === undefined) return <p className={css.muted}>{t('empty.types')}</p>

  const schema = { ...type.config_schema, ...kind.config_fields }
  const host = match.host ?? ''
  const wildcardWarning = owner === 'org' && isPublicSuffixWildcard(host)

  const chooseType = (next: string): void => {
    setTypeId(next)
    // An id no kind has selects the new type's first kind.
    setKindId('')
    setConfig({})
    setSecret({})
  }

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const checked = checkLabel(label, existingLabels)
    if (checked.kind !== 'ok') {
      setProblem(checked.kind === 'duplicate' ? t('warn.label.duplicate', { label: checked.label }) : t(checked.kind === 'empty' ? 'warn.label.empty' : 'warn.label.invalid'))
      return
    }
    if (type.default_host === null && type.match_attributes.includes('host') && host.trim() === '') {
      setProblem(t('warn.required', { field: t('form.host') }))
      return
    }
    const built = configOf(schema, config)
    if ('missing' in built) {
      setProblem(t('warn.required', { field: built.missing }))
      return
    }
    const missingSecret = kind.secret_fields.find(name => (secret[name] ?? '') === '')
    if (missingSecret !== undefined) {
      setProblem(t('warn.required', { field: missingSecret }))
      return
    }
    const matchSent: MatchAttributes = Object.fromEntries(Object.entries(match).map(([key, value]) => [key, value.trim()]).filter(([, value]) => value !== ''))
    const secretSent: SecretFields = Object.fromEntries(Object.entries(secret).filter(([, value]) => value !== ''))
    const draft: CreateDraft = {
      service_type: type.id,
      kind: kind.id,
      label: checked.label,
      match: matchSent,
      config: built.config,
      ...(kind.secret_fields.length + kind.optional_secret_fields.length > 0 ? { secret: secretSent } : {}),
      readOnly,
      enforced,
      visibility,
    }
    setProblem(undefined)
    setBusy(true)
    try {
      await onSubmit(draft)
    } catch (error) {
      setProblem(errorText(error, t))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className={css.form} aria-label={t('form.add.title')} onSubmit={(event) => { void submit(event) }}>
      <h3>{t('form.add.title')}</h3>
      <label className={css.field}>
        <span>{t('form.type')}</span>
        <select value={type.id} onChange={event => chooseType(event.target.value)}>
          {types.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.title}</option>)}
        </select>
      </label>
      <label className={css.field}>
        <span>{t('form.kind')}</span>
        <select value={kind.id} onChange={(event) => { setKindId(event.target.value); setSecret({}) }}>
          {type.allowed_kinds.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.title}</option>)}
        </select>
      </label>
      {isOrgOnlyKind(type, kind.id) && <p className={css.hint}>{t('warn.orgOnly')}</p>}
      <label className={css.field}>
        <span>{t('form.label')}</span>
        <Input value={label} onChange={event => setLabel(event.target.value)} />
      </label>
      <small className={css.hint}>{t('form.labelHint')}</small>
      {type.match_attributes.map(attribute => (
        <div key={attribute} className={css.field}>
          <label className={css.field}>
            <span>{t(MATCH_KEYS[attribute])}</span>
            <Input value={match[attribute] ?? ''} onChange={event => setMatch({ ...match, [attribute]: event.target.value })} />
          </label>
          {attribute === 'host' && type.default_host !== null && <small className={css.hint}>{t('form.defaultHost', { host: type.default_host })}</small>}
        </div>
      ))}
      {wildcardWarning && <p role="alert" className={css.warning}>{t('warn.wildcard', { host: host.trim() })}</p>}
      {Object.entries(schema).map(([name, field]) => field.type === 'bool'
        ? (
          <Checkbox
            key={name}
            className={css.check}
            label={field.description || name}
            checked={config[name] === true}
            onChange={checked => setConfig({ ...config, [name]: checked })}
          />
        )
        : (
          <label key={name} className={css.field}>
            <span>{field.description || name}</span>
            {field.choices === undefined
              ? <Input inputMode={field.type === 'int' ? 'numeric' : undefined} value={String(config[name] ?? '')} onChange={event => setConfig({ ...config, [name]: event.target.value })} />
              : (
                <select value={String(config[name] ?? '')} onChange={event => setConfig({ ...config, [name]: event.target.value })}>
                  <option value="" />
                  {field.choices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
                </select>
              )}
          </label>
        ))}
      {[...kind.secret_fields, ...kind.optional_secret_fields].map(name => (
        <SecretInput key={name} label={name} value={secret[name] ?? ''} onChange={value => setSecret({ ...secret, [name]: value })} />
      ))}
      {kind.secret_fields.length > 0 && <small className={css.hint}>{t('form.secretHint')}</small>}
      {owner === 'org' && (
        <label className={css.field}>
          <span>{t('form.visibility')}</span>
          <select value={visibility} onChange={event => setVisibility(event.target.value === 'all' ? 'all' : 'selected')}>
            <option value="selected">{t('form.visibility.selected')}</option>
            <option value="all">{t('form.visibility.all')}</option>
          </select>
        </label>
      )}
      <Checkbox className={css.check} label={t('form.readOnly')} checked={readOnly} onChange={setReadOnly} />
      {owner !== 'user' && <Checkbox className={css.check} label={t('form.enforced')} checked={enforced} onChange={setEnforced} />}
      {problem !== undefined && <p role="alert" className={css.warning}>{problem}</p>}
      <div className={css.actions}>
        <Button type="submit" variant="primary" disabled={busy}>{t('action.save')}</Button>
        <Button onClick={onCancel}>{t('action.cancel')}</Button>
      </div>
    </form>
  )
}

/**
 * The rotate form: new values for the kind's secret fields.
 * @param props.label - the connection's label.
 * @param props.kind - its kind.
 * @param props.t - translate.
 * @param props.onSubmit - send the new secret; a throw is shown on the form.
 * @param props.onCancel - close without writing.
 * @returns the form.
 */
export function RotateForm({ label, kind, t, onSubmit, onCancel }: {
  label: string
  kind: KindMeta
  t: OrgAdminT
  onSubmit: (secret: SecretFields) => Promise<void>
  onCancel: () => void
}): ReactNode {
  const [secret, setSecret] = useState<Record<string, string>>({})
  const [problem, setProblem] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const missing = kind.secret_fields.find(name => (secret[name] ?? '') === '')
    if (missing !== undefined) {
      setProblem(t('warn.required', { field: missing }))
      return
    }
    setBusy(true)
    try {
      await onSubmit(Object.fromEntries(Object.entries(secret).filter(([, value]) => value !== '')))
    } catch (error) {
      setProblem(errorText(error, t))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className={css.form} aria-label={t('form.rotate.title', { label })} onSubmit={(event) => { void submit(event) }}>
      <h3>{t('form.rotate.title', { label })}</h3>
      {[...kind.secret_fields, ...kind.optional_secret_fields].map(name => (
        <SecretInput key={name} label={name} value={secret[name] ?? ''} onChange={value => setSecret({ ...secret, [name]: value })} />
      ))}
      <small className={css.hint}>{t('form.secretRotateHint')}</small>
      {problem !== undefined && <p role="alert" className={css.warning}>{problem}</p>}
      <div className={css.actions}>
        <Button type="submit" variant="primary" disabled={busy}>{t('action.save')}</Button>
        <Button onClick={onCancel}>{t('action.cancel')}</Button>
      </div>
    </form>
  )
}
