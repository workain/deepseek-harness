// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HcApiError, type ConnectionId, type HcAdminApi, type ProjectId } from '../src/client/hc-api.ts'
import { adminRequest, OrgConnections, projectChoices, parseProjectId } from '../src/client/OrgConnectionsPage.tsx'
import { clients, t } from './fixtures.client.ts'
import { StubHc } from './stub-hc.client.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const WAIT = { timeout: 5000 }

function renderOrg(stub: StubHc): void {
  render(<OrgConnections api={clients(stub).admin} t={t} />)
}

/** Fill the create form for an org connection and submit it. */
async function create(label: string, host: string, token: string): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: 'Add connection' }))
  const form = screen.getByRole('form', { name: 'Add connection' })
  fireEvent.change(within(form).getByLabelText('Label'), { target: { value: label } })
  fireEvent.change(within(form).getByLabelText('Host'), { target: { value: host } })
  fireEvent.change(within(form).getByLabelText('token'), { target: { value: token } })
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
}

describe('Organization connections', () => {
  it('lists org connections with metadata only', async () => {
    const stub = new StubHc()
    stub.seed({ label: 'GitHub (org)', match: { host: 'github.com', path_prefix: '/acme/' } }, { token: 'ghp_never_rendered' })
    renderOrg(stub)
    expect(await screen.findByText('GitHub (org)')).toBeTruthy()
    expect(screen.getByText('github.com/acme/')).toBeTruthy()
    expect(screen.getByText('Stored')).toBeTruthy()
    expect(document.body.innerHTML).not.toContain('ghp_never_rendered')
  })

  it('creates through a confirmation: nothing changes until harness-control confirms, and the typed secret never renders', async () => {
    const stub = new StubHc()
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    renderOrg(stub)
    await create('Acme GitHub', 'github.com', 'ghp_typed_canary')
    const panel = await screen.findByRole('status', { name: 'Confirm in harness-control' })
    expect(within(panel).getByText("Create a github connection named 'Acme GitHub'.")).toBeTruthy()
    expect(stub.rows).toHaveLength(0)
    fireEvent.click(within(panel).getByRole('button', { name: 'Open confirmation' }))
    expect(open).toHaveBeenCalledWith(`https://app.example.test/api/connection-intents/${stub.lastIntent}/confirm`, '_blank', 'noopener,noreferrer')
    act(() => { stub.confirm(stub.lastIntent) })
    expect(await screen.findByText('Acme GitHub', {}, WAIT)).toBeTruthy()
    expect(screen.getByText('Saved.')).toBeTruthy()
    expect(stub.secrets.get(stub.rows[0]!.id)).toEqual({ token: 'ghp_typed_canary' })
    expect(document.body.innerHTML).not.toContain('ghp_typed_canary')
    const post = stub.requests.find(request => request.method === 'POST')!
    expect(post.headers['content-type']).toBe('application/json')
    expect(post.headers['x-workain-expected-workspace']).toBe('7')
    expect(JSON.parse(post.body)).toMatchObject({ scope: 'org', visibility: 'selected', label: 'Acme GitHub', policy: { read_only: false, enforced: false } })
  })

  it('warns about a public-suffix wildcard before sending, and shows harness-control\'s warning after', async () => {
    const stub = new StubHc()
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Add connection' }))
    const form = screen.getByRole('form', { name: 'Add connection' })
    fireEvent.change(within(form).getByLabelText('Host'), { target: { value: '*.co.uk' } })
    expect(within(form).getByRole('alert').textContent).toBe('*.co.uk covers every site under a public suffix. Use a narrower host.')
    fireEvent.change(within(form).getByLabelText('Label'), { target: { value: 'wide' } })
    fireEvent.change(within(form).getByLabelText('token'), { target: { value: 'x' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    act(() => { stub.confirm(stub.lastIntent) })
    expect(await screen.findByText('*.co.uk may cover a public suffix.', {}, WAIT)).toBeTruthy()
  })

  it('refuses a duplicate label locally, ignoring case, and offers the org-only kind with a note', async () => {
    const stub = new StubHc()
    stub.seed({ label: 'GitHub (org)' })
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Add connection' }))
    const form = screen.getByRole('form', { name: 'Add connection' })
    fireEvent.change(within(form).getByLabelText('Credential kind'), { target: { value: 'github_app_installation' } })
    expect(within(form).getByText('Organization only: a person cannot own a connection of this kind.')).toBeTruthy()
    fireEvent.change(within(form).getByLabelText('Label'), { target: { value: '  github (ORG) ' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    expect(within(form).getByRole('alert').textContent).toBe('A connection labelled github (ORG) already exists here.')
    expect(stub.intents.size).toBe(0)
  })

  it('refuses a held write whose confirm_url is not on the harness-control origin, and never opens it (F1)', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const stub = new StubHc()
    stub.confirmUrl = id => `https://evil.example/api/connection-intents/${id}/confirm`
    renderOrg(stub)
    await create('GitHub (org)', 'github.com', 'ghp_typed')
    const panel = await screen.findByRole('status', { name: 'Confirm in harness-control' })
    expect(within(panel).getByRole('alert').textContent).toBe('harness-control asked for a confirmation at an address this page will not open.')
    expect(within(panel).queryByRole('button', { name: 'Open confirmation' })).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })

  it('offers Retry after an expired confirmation, which sends the write again', async () => {
    const stub = new StubHc()
    renderOrg(stub)
    await create('Retry me', 'github.com', 'tok')
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    const first = stub.lastIntent
    act(() => { stub.end(first, 'expired') })
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }, WAIT))
    await waitFor(() => expect(stub.lastIntent).not.toBe(first))
    act(() => { stub.confirm(stub.lastIntent) })
    expect(await screen.findByText('Retry me', {}, WAIT)).toBeTruthy()
  })

  it('disables directly, and tests directly with the result shown', async () => {
    const stub = new StubHc()
    stub.seed({ label: 'GitHub (org)' })
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Disable' }))
    expect(await screen.findByText('Disabled')).toBeTruthy()
    expect(stub.intents.size).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    expect(await screen.findByText('Test of GitHub (org): ok. the service accepted the credential')).toBeTruthy()
  })

  it('deletes only after the risk acknowledgement and the harness-control confirmation', async () => {
    const stub = new StubHc()
    stub.seed({ label: 'Old token' })
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'I understand' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    expect(stub.rows).toHaveLength(1)
    act(() => { stub.confirm(stub.lastIntent) })
    expect(await screen.findByText('No connections yet.', {}, WAIT)).toBeTruthy()
  })

  it('edits visibility by id while the project list is not relayed', async () => {
    const stub = new StubHc()
    stub.projectsRelayed = false
    stub.seed({ label: 'Shared', project_ids: [3] })
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Projects' }))
    expect(screen.getByRole('checkbox', { name: 'Project 3' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Project id'), { target: { value: '11' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    act(() => { stub.confirm(stub.lastIntent) })
    await waitFor(() => expect(stub.rows[0]!.project_ids).toEqual([3, 11]), WAIT)
  })

  it('lists a project\'s connections on the Projects tab and creates there with the project scope', async () => {
    const stub = new StubHc()
    stub.seed({ scope: 'project', project_id: 3, label: 'Backend token', visibility: undefined, project_ids: undefined })
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('tab', { name: 'Projects' }))
    expect(await screen.findByText('Backend token')).toBeTruthy()
    await create('Second', 'github.com', 'tok')
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    const post = stub.requests.filter(request => request.method === 'POST').at(-1)!
    expect(JSON.parse(post.body)).toMatchObject({ scope: 'project', project_id: 3 })
    expect(JSON.parse(post.body)).not.toHaveProperty('visibility')
  })

  it('shows the Assigned tab as not available, without calling harness-control', async () => {
    const stub = new StubHc()
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('tab', { name: 'Assigned to users' }))
    expect(screen.getByText('Assigning a connection to a person is not available yet.')).toBeTruthy()
    expect(stub.requests.some(request => request.url.includes('assigned'))).toBe(false)
  })

  it('shows a member read-only rows, and harness-control refuses a member\'s write with admin_required', async () => {
    const stub = new StubHc()
    stub.role = 'member'
    stub.seed({ label: 'GitHub (org)' })
    renderOrg(stub)
    expect(await screen.findByText('GitHub (org)')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add connection' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
    expect(screen.getByText('Only organization admins can manage organization connections.')).toBeTruthy()
    await expect(clients(stub).admin.remove(stub.rows[0]!.id as ConnectionId)).rejects.toMatchObject({ status: 403, code: 'admin_required' })
  })

  it('reports a page rendered for another organization instead of acting there', async () => {
    const stub = new StubHc()
    render(<OrgConnections api={clients(stub, '8').admin} t={t} />)
    expect((await screen.findByRole('alert')).textContent).toContain('This page belongs to a different organization')
  })

  it('rotates an org secret, shows usage, and re-enables through a confirmation', async () => {
    const stub = new StubHc()
    const row = stub.seed({ label: 'Org token', state: 'disabled' })
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate' }))
    const rotate = screen.getByRole('form', { name: 'Rotate Org token' })
    fireEvent.change(within(rotate).getByLabelText('token'), { target: { value: 'next' } })
    fireEvent.click(within(rotate).getByRole('button', { name: 'Save' }))
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    act(() => { stub.confirm(stub.lastIntent) })
    expect(await screen.findByText('Saved.', {}, WAIT)).toBeTruthy()
    expect(stub.secrets.get(row.id)).toEqual({ token: 'next' })
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }))
    expect(await screen.findByText('github.com/acme/repo.git')).toBeTruthy()
    fireEvent.click(within(screen.getByRole('region', { name: 'Usage' })).getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    act(() => { stub.confirm(stub.lastIntent) })
    expect(await screen.findByText('Active', {}, WAIT)).toBeTruthy()
  })

  it('shows each row by what it is: test result, missing secret, unusable state, project scope', async () => {
    const stub = new StubHc()
    stub.seed({ label: 'failed test', last_test_ok: false })
    stub.seed({ label: 'no secret', kind: 'github_app_installation' }, {})
    stub.seed({ label: 'leaked', state: 'compromised', visibility: 'all' })
    renderOrg(stub)
    const rows = (await screen.findAllByRole('row')).slice(1)
    expect(within(rows[0]!).getByText('Failed 2026-12-07 10:05')).toBeTruthy()
    expect(within(rows[1]!).getByText('None')).toBeTruthy()
    expect(within(rows[1]!).queryByRole('button', { name: 'Rotate' })).toBeNull()
    expect(within(rows[2]!).getByText('Compromised')).toBeTruthy()
    expect(within(rows[2]!).queryByRole('button', { name: 'Disable' })).toBeNull()
    expect(within(rows[2]!).queryByRole('button', { name: 'Projects' })).toBeNull()
  })

  it('shows a failed test and a refused visibility change', async () => {
    const stub = new StubHc()
    stub.seed({ label: 'Shared', project_ids: [3] })
    const real = clients(stub).admin
    const api: HcAdminApi = {
      ...real,
      test: async () => { throw new HcApiError(502, 'control_unavailable', 'x') },
      setVisibility: async () => { throw new HcApiError(403, 'admin_required', 'x') },
    }
    render(<OrgConnections api={api} t={t} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }))
    expect((await screen.findByRole('alert')).textContent).toContain('temporarily unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    const editor = screen.getByRole('region', { name: 'Projects that can use Shared' })
    fireEvent.click(within(editor).getByRole('checkbox', { name: 'Backend' }))
    fireEvent.click(within(editor).getByRole('checkbox', { name: 'Research' }))
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }))
    expect((await within(editor).findByRole('alert')).textContent).toContain('Only organization admins')
    fireEvent.click(within(editor).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('region', { name: 'Projects that can use Shared' })).toBeNull()
  })

  it('picks a project by name, says when there is none, and takes an id when names are not relayed', async () => {
    const stub = new StubHc()
    stub.seed({ scope: 'project', project_id: 9, label: 'Research token', visibility: undefined, project_ids: undefined })
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('tab', { name: 'Projects' }))
    fireEvent.change(await screen.findByLabelText('Project'), { target: { value: '9' } })
    expect(await screen.findByText('Research token')).toBeTruthy()
    cleanup()
    stub.projects = []
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('tab', { name: 'Projects' }))
    expect(await screen.findByText('This organization has no projects.')).toBeTruthy()
    cleanup()
    stub.projectsRelayed = false
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('tab', { name: 'Projects' }))
    fireEvent.change(await screen.findByLabelText('Project id'), { target: { value: '9' } })
    expect(await screen.findByText('Research token')).toBeTruthy()
  })

  it('reports a write that failed at confirmation, and closes a pending confirmation on request', async () => {
    const stub = new StubHc()
    renderOrg(stub)
    await create('First', 'github.com', 'tok')
    const panel = await screen.findByRole('status', { name: 'Confirm in harness-control' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('status', { name: 'Confirm in harness-control' })).toBeNull()
    await create('Second', 'github.com', 'tok')
    await screen.findByRole('status', { name: 'Confirm in harness-control' })
    act(() => { stub.fail(stub.lastIntent) })
    const alert = await screen.findByRole('alert', {}, WAIT)
    expect(alert.textContent).toContain('harness-control could not apply the change: that label was taken meanwhile')
    fireEvent.click(within(alert).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('edits visibility of a selected connection that names no project yet', async () => {
    const stub = new StubHc()
    stub.seed({ label: 'Fresh', project_ids: undefined })
    renderOrg(stub)
    fireEvent.click(await screen.findByRole('button', { name: 'Projects' }))
    expect(screen.getByRole('checkbox', { name: 'Backend' })).toHaveProperty('checked', false)
  })

  it('builds a request without a secret for a kind that has none', () => {
    const draft = { service_type: 'github', kind: 'github_app_installation', label: 'App', match: {}, config: { installation_id: 5 }, readOnly: false, enforced: true, visibility: 'all' as const }
    expect(adminRequest(draft, { scope: 'org' })).toEqual({ scope: 'org', visibility: 'all', service_type: 'github', kind: 'github_app_installation', label: 'App', match: {}, config: { installation_id: 5 }, policy: { read_only: false, enforced: true } })
  })

  it('offers project choices by name and by id, and parses only positive ids', () => {
    expect(projectChoices([{ id: 3 as ProjectId, name: 'Backend' }], [3 as ProjectId, 5 as ProjectId], t)).toEqual([{ id: 3, name: 'Backend' }, { id: 5, name: 'Project 5' }])
    expect(projectChoices(undefined, [], t)).toEqual([])
    expect(parseProjectId(' 12 ')).toBe(12)
    expect(parseProjectId('0')).toBeUndefined()
    expect(parseProjectId('1e3')).toBeUndefined()
  })
})
