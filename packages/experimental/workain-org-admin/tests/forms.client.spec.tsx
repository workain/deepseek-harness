// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configOf, CreateForm, RotateForm, type CreateDraft } from '../src/client/ConnectionForm.tsx'
import { HcApiError, type KindMeta, type ServiceTypeMeta } from '../src/client/hc-api.ts'
import { t } from './fixtures.client.ts'

afterEach(cleanup)

const password: KindMeta = {
  id: 'basic', title: 'Username and password', secret_fields: ['password'], optional_secret_fields: ['otp'],
  config_fields: { username: { type: 'str', required: true, description: 'login name' } },
}
const installation: KindMeta = { id: 'app', title: 'App', secret_fields: [], optional_secret_fields: [], config_fields: {} }
const webdav: ServiceTypeMeta = {
  id: 'webdav', title: 'WebDAV', allowed_kinds: [password, installation],
  config_schema: {
    port: { type: 'int', required: false, description: '' },
    verify: { type: 'bool', required: false, description: 'verify TLS' },
    strict: { type: 'bool', required: false, description: '' },
    mode: { type: 'str', required: false, description: 'mode', choices: ['fast', 'safe'] },
  },
  match_attributes: ['host', 'path_prefix'], default_host: null, user_provisionable: true, test_implemented: false,
  org_only_kinds: ['app'], user_kinds: ['basic'],
}
const github: ServiceTypeMeta = { ...webdav, id: 'github', title: 'GitHub', allowed_kinds: [installation], config_schema: {}, default_host: 'github.com', match_attributes: ['host', 'resource'] }

function form(): HTMLElement {
  return screen.getByRole('form', { name: 'Add connection' })
}

function type(label: string, value: string): void {
  fireEvent.change(within(form()).getByLabelText(label), { target: { value } })
}

function save(): void {
  fireEvent.click(within(form()).getByRole('button', { name: 'Save' }))
}

describe('configOf', () => {
  it('types values by the schema and leaves empty optional fields out', () => {
    expect(configOf(webdav.config_schema, { port: ' 8443 ', verify: false, mode: '' })).toEqual({ config: { port: 8443, verify: false } })
    expect(configOf(webdav.config_schema, { verify: 'yes' })).toEqual({ config: {} })
    expect(configOf(password.config_fields, {})).toEqual({ missing: 'login name' })
    expect(configOf({ key: { type: 'str', required: true, description: '' } }, {})).toEqual({ missing: 'key' })
  })
})

describe('CreateForm', () => {
  it('says so when there is no type to offer', () => {
    render(<CreateForm types={[]} owner="org" existingLabels={[]} t={t} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.getByText('No connection types are available here.')).toBeTruthy()
  })

  it('checks label, host, config and secret in order, then sends a typed draft', async () => {
    const onSubmit = vi.fn(async (_draft: CreateDraft) => {})
    render(<CreateForm types={[webdav, github]} owner="org" existingLabels={[]} t={t} onSubmit={onSubmit} onCancel={vi.fn()} />)
    save()
    expect(within(form()).getByRole('alert').textContent).toBe('Enter a label.')
    type('Label', 'bad\u0001label')
    save()
    expect(within(form()).getByRole('alert').textContent).toBe('Use up to 128 characters, without control characters.')
    type('Label', 'NAS')
    save()
    expect(within(form()).getByRole('alert').textContent).toBe('Fill in Host.')
    type('Host', 'dav.example.com')
    save()
    expect(within(form()).getByRole('alert').textContent).toBe('Fill in login name.')
    type('login name', 'alice')
    save()
    expect(within(form()).getByRole('alert').textContent).toBe('Fill in password.')
    type('password', 'pw')
    type('otp', '')
    type('port', '8443')
    type('mode', 'safe')
    fireEvent.click(within(form()).getByRole('checkbox', { name: 'verify TLS' }))
    fireEvent.click(within(form()).getByRole('checkbox', { name: 'strict' }))
    fireEvent.click(within(form()).getByRole('checkbox', { name: 'Read-only' }))
    fireEvent.click(within(form()).getByRole('checkbox', { name: 'Enforced: no override below this level' }))
    type('Visible to', 'all')
    save()
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]![0]).toEqual({
      service_type: 'webdav', kind: 'basic', label: 'NAS', match: { host: 'dav.example.com' },
      config: { port: 8443, verify: true, strict: true, mode: 'safe', username: 'alice' }, secret: { password: 'pw' },
      readOnly: true, enforced: true, visibility: 'all',
    })
    type('Visible to', 'selected')
    expect((within(form()).getByLabelText('Visible to') as HTMLSelectElement).value).toBe('selected')
  })

  it('switches kind and type, sends no secret for a kind without one, and shows a refusal on the form', async () => {
    const onSubmit = vi.fn(async () => { throw new HcApiError(409, 'duplicate_label', 'that label is taken') })
    render(<CreateForm types={[webdav, github]} owner="project" existingLabels={[]} t={t} onSubmit={onSubmit} onCancel={vi.fn()} />)
    expect(within(form()).queryByLabelText('Visible to')).toBeNull()
    type('Credential kind', 'app')
    expect(within(form()).getByText('Organization only: a person cannot own a connection of this kind.')).toBeTruthy()
    expect(within(form()).queryByLabelText('password')).toBeNull()
    type('Service', 'github')
    expect(within(form()).getByText('Leave empty for github.com.')).toBeTruthy()
    type('Label', 'App')
    save()
    expect(await within(form()).findByRole('alert')).toBeTruthy()
    expect(within(form()).getByRole('alert').textContent).toBe('harness-control refused the request: that label is taken')
    expect(onSubmit).toHaveBeenCalledWith(expect.not.objectContaining({ secret: expect.anything() }))
  })

  it('cancels without sending', () => {
    const onCancel = vi.fn()
    render(<CreateForm types={[webdav]} owner="user" existingLabels={[]} t={t} onSubmit={vi.fn()} onCancel={onCancel} />)
    fireEvent.click(within(form()).getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalled()
  })
})

describe('RotateForm', () => {
  it('requires the secret fields, drops empty optional ones, and shows a refusal', async () => {
    const onSubmit = vi.fn(async (_secret: Record<string, string>) => { throw new HcApiError(503, 'master_key_unavailable', 'later') })
    render(<RotateForm label="NAS" kind={password} t={t} onSubmit={onSubmit} onCancel={vi.fn()} />)
    const rotate = screen.getByRole('form', { name: 'Rotate NAS' })
    fireEvent.click(within(rotate).getByRole('button', { name: 'Save' }))
    expect(within(rotate).getByRole('alert').textContent).toBe('Fill in password.')
    fireEvent.change(within(rotate).getByLabelText('password'), { target: { value: 'new' } })
    fireEvent.click(within(rotate).getByRole('button', { name: 'Save' }))
    await vi.waitFor(() => expect(within(rotate).getByRole('alert').textContent).toBe('harness-control is temporarily unavailable. Try again in a moment.'))
    expect(onSubmit).toHaveBeenCalledWith({ password: 'new' })
  })
})
