// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { HcApiError, type HcUserApi } from '../src/client/hc-api.ts'
import { effectiveText, MyConnections, userRequest } from '../src/client/MyConnectionsPage.tsx'
import { clients, t } from './fixtures.client.ts'
import { ME, StubHc } from './stub-hc.client.ts'

afterEach(cleanup)

const WAIT = { timeout: 5000 }

function renderMine(stub: StubHc): void {
  render(<MyConnections api={clients(stub).user} t={t} />)
}

describe('My connections', () => {
  it('groups rows by type with a source badge, and offers changes only on the person\'s own rows', async () => {
    const stub = new StubHc()
    stub.seed({ scope: 'user', owner_user_id: ME, label: 'my GitHub', visibility: undefined, project_ids: undefined }, { token: 'mine_never_rendered' })
    stub.seed({ label: 'GitHub (org)' })
    renderMine(stub)
    const github = await screen.findByRole('region', { name: 'github' })
    const rows = within(github).getAllByRole('row').slice(1)
    expect(within(rows[0]!).getByText('Mine')).toBeTruthy()
    expect(within(rows[0]!).getByRole('button', { name: 'Delete' })).toBeTruthy()
    expect(within(rows[1]!).getByText('Organization')).toBeTruthy()
    expect(within(rows[1]!).queryByRole('button')).toBeNull()
    expect(document.body.innerHTML).not.toContain('mine_never_rendered')
  })

  it('offers only user-provisionable types and user kinds, and creates a personal connection through a confirmation', async () => {
    const stub = new StubHc()
    stub.seed({ scope: 'user', owner_user_id: ME, label: 'older token', visibility: undefined, project_ids: undefined })
    renderMine(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Add connection' }))
    const form = screen.getByRole('form', { name: 'Add connection' })
    const types = within(within(form).getByLabelText('Service')).getAllByRole('option').map(option => option.textContent)
    expect(types).toEqual(['GitHub', 'HTTP API'])
    const kinds = within(within(form).getByLabelText('Credential kind')).getAllByRole('option').map(option => option.textContent)
    expect(kinds).toEqual(['bearer_token'])
    expect(within(form).queryByRole('checkbox', { name: 'Enforced: no override below this level' })).toBeNull()
    fireEvent.change(within(form).getByLabelText('Label'), { target: { value: 'my GitHub' } })
    fireEvent.change(within(form).getByLabelText('token'), { target: { value: 'ghp_personal_canary' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    const post = stub.requests.find(request => request.method === 'POST')!
    expect(post.url).toBe('/api/me/connections')
    expect(JSON.parse(post.body)).toEqual({ service_type: 'github', kind: 'bearer_token', label: 'my GitHub', match: {}, config: {}, policy: { read_only: false }, secret: { token: 'ghp_personal_canary' } })
    act(() => { stub.confirm(stub.lastIntent) })
    expect(await screen.findByText('my GitHub', {}, WAIT)).toBeTruthy()
    expect(document.body.innerHTML).not.toContain('ghp_personal_canary')
  })

  it('requires the type\'s required config before sending', async () => {
    const stub = new StubHc()
    renderMine(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Add connection' }))
    const form = screen.getByRole('form', { name: 'Add connection' })
    fireEvent.change(within(form).getByLabelText('Service'), { target: { value: 'http_api' } })
    fireEvent.change(within(form).getByLabelText('Label'), { target: { value: 'api' } })
    fireEvent.change(within(form).getByLabelText('Host'), { target: { value: 'api.example.com' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    expect(within(form).getByRole('alert').textContent).toBe('Fill in base URL (https).')
    expect(stub.intents.size).toBe(0)
  })

  it('rotates an own secret through a confirmation', async () => {
    const stub = new StubHc()
    const row = stub.seed({ scope: 'user', owner_user_id: ME, label: 'my GitHub', visibility: undefined, project_ids: undefined })
    renderMine(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate' }))
    const form = screen.getByRole('form', { name: 'Rotate my GitHub' })
    expect((within(form).getByLabelText('token') as HTMLInputElement).value).toBe('')
    fireEvent.change(within(form).getByLabelText('token'), { target: { value: 'rotated' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    act(() => { stub.confirm(stub.lastIntent) })
    expect(await screen.findByText('Saved.', {}, WAIT)).toBeTruthy()
    expect(stub.secrets.get(row.id)).toEqual({ token: 'rotated' })
  })

  it('previews which connection applies, with the other candidates', async () => {
    const stub = new StubHc()
    stub.seed({ scope: 'user', owner_user_id: ME, label: 'my GitHub', visibility: undefined, project_ids: undefined })
    stub.seed({ label: 'GitHub (org)' })
    renderMine(stub)
    const preview = await screen.findByRole('form', { name: 'Which connection applies' })
    fireEvent.change(within(preview).getByLabelText('Address, for example github.com/acme/repo'), { target: { value: ' github.com/acme/repo ' } })
    fireEvent.click(within(preview).getByRole('button', { name: 'Check' }))
    expect(await within(preview).findByText('my GitHub (Mine) applies.')).toBeTruthy()
    expect(within(preview).getByText('GitHub (org): also matches')).toBeTruthy()
    expect(stub.requests.at(-1)!.url).toBe('/api/me/connections/effective?type=github&target=github.com%2Facme%2Frepo')
  })

  it('says when no connection applies', async () => {
    const stub = new StubHc()
    renderMine(stub)
    const preview = await screen.findByRole('form', { name: 'Which connection applies' })
    fireEvent.click(within(preview).getByRole('button', { name: 'Check' }))
    expect(await within(preview).findByText('No connection applies. no connection for this target')).toBeTruthy()
  })

  it('tests, disables and deletes an own connection', async () => {
    const stub = new StubHc()
    stub.seed({ scope: 'user', owner_user_id: ME, label: 'my GitHub', visibility: undefined, project_ids: undefined })
    renderMine(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }))
    expect(await screen.findByText('Test of my GitHub: ok. the service accepted the credential')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))
    expect(await screen.findByText('Disabled')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'I understand' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    act(() => { stub.confirm(stub.lastIntent) })
    expect(await screen.findByText('No connections yet.', {}, WAIT)).toBeTruthy()
  })

  it('shows a refused test, cancels a delete, and closes a rotate form unsent', async () => {
    const stub = new StubHc()
    stub.seed({ scope: 'user', owner_user_id: ME, label: 'my GitHub', visibility: undefined, project_ids: undefined })
    const api: HcUserApi = { ...clients(stub).user, test: async () => { throw new HcApiError(403, 'user_login_required', 'sign in as a person') } }
    render(<MyConnections api={api} t={t} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }))
    expect(await screen.findByText('harness-control refused the request: sign in as a person')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }))
    fireEvent.click(within(screen.getByRole('form', { name: 'Rotate my GitHub' })).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('form', { name: 'Rotate my GitHub' })).toBeNull()
    expect(stub.intents.size).toBe(0)
  })

  it('offers nothing to add with an empty catalog, and titles an unknown type by its id', async () => {
    const stub = new StubHc()
    stub.catalog = { kinds: [], service_types: [] }
    stub.seed({ label: 'legacy', service_type: 'svn' })
    renderMine(stub)
    expect(await screen.findByRole('heading', { name: 'svn' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add connection' })).toBeNull()
  })

  it('lists a skipped candidate with its reason, and shows a refused preview', async () => {
    const stub = new StubHc()
    stub.seed({ label: 'GitHub (org)' })
    stub.seed({ label: 'old', state: 'disabled' })
    const real = clients(stub).user
    let refuse = false
    const api: HcUserApi = { ...real, effective: async (type, target) => { if (refuse) throw new HcApiError(400, 'invalid_query', 'bad target'); return real.effective(type, target) } }
    render(<MyConnections api={api} t={t} />)
    const preview = await screen.findByRole('form', { name: 'Which connection applies' })
    fireEvent.change(within(preview).getByLabelText('Service'), { target: { value: 'github' } })
    fireEvent.click(within(preview).getByRole('button', { name: 'Check' }))
    expect(await within(preview).findByText('old: skipped (state disabled)')).toBeTruthy()
    refuse = true
    fireEvent.click(within(preview).getByRole('button', { name: 'Check' }))
    expect(await within(preview).findByText('harness-control refused the request: bad target')).toBeTruthy()
  })

  it('re-enables an own disabled connection through a confirmation', async () => {
    const stub = new StubHc()
    stub.seed({ scope: 'user', owner_user_id: ME, label: 'paused', state: 'disabled', visibility: undefined, project_ids: undefined })
    renderMine(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Enable' }))
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    act(() => { stub.confirm(stub.lastIntent) })
    expect(await screen.findByText('Active', {}, WAIT)).toBeTruthy()
  })

  it('builds a personal request with read_only policy only, and no secret for a kind without one', () => {
    expect(userRequest({ service_type: 'github', kind: 'x', label: 'l', match: {}, config: {}, readOnly: true, enforced: true, visibility: 'all' }))
      .toEqual({ service_type: 'github', kind: 'x', label: 'l', match: {}, config: {}, policy: { read_only: true } })
  })

  it('words each preview outcome', () => {
    const none = { winner: null, candidates: [] }
    expect(effectiveText({ outcome: 'AMBIGUOUS', message: 'two tie', ...none }, t)).toBe('Several connections tie. two tie')
    expect(effectiveText({ outcome: 'DENIED', message: 'read only', ...none }, t)).toBe('Refused by policy. read only')
  })
})
