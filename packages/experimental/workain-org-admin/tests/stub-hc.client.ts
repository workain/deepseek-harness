/**
 * An in-memory stand-in for the harness-control connection APIs as the door relay serves them
 * (harness-control `docs/connections-api.md`): role checks, `can_manage`, 202 intents that change nothing until
 * confirmed, direct tests and disable-only PATCHes, `{"detail": {"code", "message"}}` errors, and the
 * `X-Workain-Expected-Workspace` check. Stored secrets are kept apart from metadata, so a spec can assert that no
 * response ever carries one.
 */

export type Role = 'admin' | 'member'

interface Row {
  id: number
  scope: 'org' | 'project' | 'user'
  project_id: number | null
  owner_user_id: number | null
  service_type: string
  kind: string
  label: string
  match: Record<string, string>
  config: Record<string, unknown>
  policy: Record<string, boolean>
  visibility?: 'all' | 'selected' | undefined
  project_ids?: number[] | undefined
  state: string
  last_test_ok: boolean | null
}

interface PendingIntent {
  status: 'pending' | 'confirmed' | 'cancelled' | 'expired' | 'failed'
  summary: string[]
  apply: () => { http_status: number; warnings?: { code: string; message: string }[]; error?: { code: string; message: string } }
  result?: object
}

/** A request as the stub sees it. */
export interface StubRequest {
  readonly method: string
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

const kind = (id: string, secret: string[]): object => ({
  id, title: id, secret_fields: secret, optional_secret_fields: [], config_fields: {},
})

/** The catalog the stub serves: github (one org-only kind), http_api, and an admin-only s3. */
export const CATALOG = {
  kinds: [kind('bearer_token', ['token']), kind('github_app_installation', []), kind('cloud_keypair', ['secret_access_key'])],
  service_types: [
    {
      id: 'github', title: 'GitHub', allowed_kinds: [kind('bearer_token', ['token']), kind('github_app_installation', [])],
      config_schema: {}, match_attributes: ['host', 'path_prefix', 'resource'], default_host: 'github.com',
      user_provisionable: true, test_implemented: true, org_only_kinds: ['github_app_installation'], user_kinds: ['bearer_token'],
    },
    {
      id: 'http_api', title: 'HTTP API', allowed_kinds: [kind('bearer_token', ['token'])],
      config_schema: { base_url: { type: 'str', required: true, description: 'base URL (https)' } },
      match_attributes: ['host', 'path_prefix'], default_host: null,
      user_provisionable: true, test_implemented: true, org_only_kinds: [], user_kinds: ['bearer_token'],
    },
    {
      id: 's3', title: 'S3-compatible storage', allowed_kinds: [kind('cloud_keypair', ['secret_access_key'])],
      config_schema: {}, match_attributes: ['host', 'resource'], default_host: null,
      user_provisionable: false, test_implemented: false, org_only_kinds: [], user_kinds: [],
    },
  ],
}

/** The stub's organization id, as the door's badge would carry it. */
export const ORG_ID = '7'
/** The calling person's user id. */
export const ME = 4

/** Stand-in harness-control. */
export class StubHc {
  role: Role = 'admin'
  /** `GET /api/projects` answers 404 `not_relayed` when false, as the relay does before the row is added. */
  projectsRelayed = true
  /** What `GET /api/projects` lists when relayed. */
  projects = [{ id: 3, name: 'Backend' }, { id: 9, name: 'Research' }]
  /** The catalog `GET /api/connection-types` serves. */
  catalog: object = CATALOG
  readonly rows: Row[] = []
  readonly secrets = new Map<number, Record<string, string>>()
  readonly intents = new Map<string, PendingIntent>()
  readonly requests: StubRequest[] = []
  private nextId = 1
  /** The `confirm_url` the door adds to a held write; a misrouted relay could answer with any other. */
  confirmUrl: (id: string) => string | undefined = id => `https://app.example.test/api/connection-intents/${id}/confirm`
  private nextIntent = 1

  /**
   * Add a stored connection.
   * @param row - fields that differ from an active org GitHub token.
   * @param secret - its stored secret.
   * @returns the row.
   */
  seed(row: Partial<Row>, secret: Record<string, string> = { token: 'seeded-secret' }): Row {
    const full: Row = {
      id: this.nextId++, scope: 'org', project_id: null, owner_user_id: null, service_type: 'github', kind: 'bearer_token',
      label: 'GitHub (org)', match: {}, config: {}, policy: {}, visibility: 'selected', project_ids: [], state: 'active', last_test_ok: null,
      ...row,
    }
    this.rows.push(full)
    this.secrets.set(full.id, secret)
    return full
  }

  /** Confirm a pending intent, as the person would on the harness-control origin. */
  confirm(intentId: string): void {
    const intent = this.intents.get(intentId)
    if (intent?.status !== 'pending') throw new Error(`intent ${intentId} is not pending`)
    const result = intent.apply()
    intent.status = result.error === undefined ? 'confirmed' : 'failed'
    intent.result = result
  }

  /** Fail a pending intent at confirmation, as when its label was taken in the meantime. */
  fail(intentId: string): void {
    const intent = this.intents.get(intentId)
    if (intent === undefined) throw new Error(`no intent ${intentId}`)
    intent.status = 'failed'
    intent.result = { http_status: 409, error: { code: 'duplicate_label', message: 'that label was taken meanwhile' } }
  }

  /** Drop every pending intent, as a gateway restart does; polling one then answers 410. */
  restart(): void {
    for (const id of this.intents.keys()) this.lost.add(id)
    this.intents.clear()
  }

  private readonly lost = new Set<string>()

  /** End a pending intent without applying it. */
  end(intentId: string, status: 'cancelled' | 'expired'): void {
    const intent = this.intents.get(intentId)
    if (intent === undefined) throw new Error(`no intent ${intentId}`)
    intent.status = status
  }

  /** The newest intent id. */
  get lastIntent(): string {
    return String(this.nextIntent - 1)
  }

  /**
   * Answer one relayed request. `url` is the harness-control path with its query.
   * @param request - the request.
   * @returns status and JSON body text ('' for 204).
   */
  handle(request: StubRequest): { status: number; body: string } {
    this.requests.push(request)
    const expected = request.headers['x-workain-expected-workspace']
    if (expected !== undefined && expected !== ORG_ID) return error(409, 'organization_mismatch', 'this page was rendered for another organization')
    if (request.method !== 'GET' && request.headers['content-type'] !== 'application/json') return error(415, 'json_required', 'send JSON')
    const url = new URL(request.url, 'https://stub.invalid')
    const body = request.body === '' ? {} : JSON.parse(request.body) as Record<string, unknown>
    const path = url.pathname
    const admin = this.role === 'admin'
    let match: RegExpMatchArray | null

    if (request.method === 'GET' && path === '/api/connection-types') return ok(this.catalog)
    if (request.method === 'GET' && path === '/api/projects') {
      return this.projectsRelayed ? ok(this.projects) : error(404, 'not_relayed', 'not on the relay allow-list')
    }
    if ((match = /^\/api\/connection-intents\/([^/]+)$/u.exec(path)) !== null && request.method === 'GET') {
      const id = decodeURIComponent(match[1]!)
      if (this.lost.has(id)) return error(410, 'intent_lost_on_restart', 'harness-control restarted before this action was confirmed; nothing was changed')
      const intent = this.intents.get(id)
      if (intent === undefined) return error(404, 'intent_not_found', 'no such intent')
      return ok({ intent: { intent_id: match[1], status: intent.status, expires_at: '2026-12-07T10:02:00Z', summary: intent.summary, confirm_path: '/c', ...(intent.result === undefined ? {} : { result: intent.result }) } })
    }

    // Admin routes.
    if (path === '/api/connections' && request.method === 'GET') {
      const scope = url.searchParams.get('scope')
      const projectId = Number(url.searchParams.get('project_id'))
      const rows = this.rows.filter(row => scope === 'project' ? row.scope === 'project' && row.project_id === projectId : row.scope === 'org')
      return ok({ connections: rows.map(row => this.meta(row)), can_manage: admin })
    }
    if (path === '/api/connections/usage' && request.method === 'GET') {
      if (!admin) return error(403, 'admin_required', 'shared connections are managed by organization admins')
      return ok({ usage: [{ id: 1, at: '2026-12-07T10:00:00Z', connection_id: Number(url.searchParams.get('connection_id')), target: 'github.com/acme/repo.git', purpose: 'read', outcome: 'ok', resolved_from: 'org' }], count: 1 })
    }
    if (path === '/api/connections' && request.method === 'POST') {
      if (!admin) return error(403, 'admin_required', 'shared connections are managed by organization admins')
      return this.create(body, body.scope === 'project' ? 'project' : 'org')
    }
    if ((match = /^\/api\/(me\/)?connections\/(\d+)(\/secret|\/visibility|\/test)?$/u.exec(path)) !== null) {
      const mine = match[1] !== undefined
      const row = this.rows.find(candidate => candidate.id === Number(match![2]))
      if (row === undefined) return error(404, 'not_found', 'no such connection')
      if (mine && row.owner_user_id !== ME) return error(403, 'assigned_read_only', 'not yours to change')
      if (!mine && !admin) return error(403, 'admin_required', 'shared connections are managed by organization admins')
      const sub = match[3]
      if (sub === '/test' && request.method === 'POST') {
        row.last_test_ok = true
        return ok({ result: { ok: true, status: 'ok', detail: 'the service accepted the credential', http_status: 200 }, connection: this.meta(row) })
      }
      if (sub === undefined && request.method === 'PATCH' && Object.keys(body).length === 1 && body.state === 'disabled') {
        row.state = 'disabled'
        return ok({ connection: this.meta(row), warnings: [] })
      }
      if (sub === undefined && request.method === 'PATCH') return this.hold([`Change ${row.label}.`], () => { Object.assign(row, body); return { http_status: 200, warnings: [] } })
      if (sub === '/secret' && request.method === 'PUT') return this.hold([`Replace the secret of ${row.label}.`], () => { this.secrets.set(row.id, body.secret as Record<string, string>); return { http_status: 200 } })
      if (sub === '/visibility' && request.method === 'PUT') return this.hold([`Change who sees ${row.label}.`], () => { row.project_ids = body.project_ids as number[]; return { http_status: 200 } })
      if (sub === undefined && request.method === 'DELETE') {
        return this.hold([`Delete ${row.label}.`], () => {
          this.rows.splice(this.rows.indexOf(row), 1)
          this.secrets.delete(row.id)
          return { http_status: 204 }
        })
      }
    }

    // My connections.
    if (path === '/api/me/connections' && request.method === 'GET') {
      const mine = this.rows.filter(row => row.scope === 'user' && row.owner_user_id === ME).map(row => ({ ...this.meta(row), source: 'mine', editable: true }))
      const shared = this.rows.filter(row => row.scope === 'org').map(row => ({ ...this.meta(row), source: 'org', editable: false }))
      return ok({ connections: [...mine, ...shared] })
    }
    if (path === '/api/me/connections' && request.method === 'POST') {
      const type = CATALOG.service_types.find(candidate => candidate.id === body.service_type)
      if (type?.user_provisionable !== true) return error(403, 'not_user_provisionable', 'this type is provided by admins')
      return this.create(body, 'user')
    }
    if (path === '/api/me/connections/effective' && request.method === 'GET') {
      const ofType = this.rows.filter(row => row.service_type === url.searchParams.get('type'))
      const usable = ofType.filter(row => row.state === 'active')
      const mine = usable.find(row => row.scope === 'user')
      const org = usable.find(row => row.scope === 'org')
      const winner = mine ?? org
      if (winner === undefined) return ok({ outcome: 'NONE', message: 'no connection for this target', winner: null, candidates: [] })
      const candidates = ofType.map(row => ({
        connection_id: row.id, label: row.label, scope: row.scope,
        status: row === winner ? 'winner' : row.state === 'active' ? 'eligible' : 'skipped',
        reason: row.state === 'active' ? null : `state ${row.state}`,
      }))
      return ok({ outcome: 'ok', winner: { connection_id: winner.id, label: winner.label, scope: winner.scope, resolved_from: winner.scope === 'user' ? 'user' : 'org' }, candidates })
    }
    if (path === '/api/me/connections/usage' && request.method === 'GET') return ok({ usage: [], count: 0 })
    return error(404, 'not_relayed', 'not on the relay allow-list')
  }

  private meta(row: Row): object {
    return {
      ...row, assignee_user_id: null, identity_mode: row.scope === 'user' ? 'user' : 'service',
      has_secret: Object.keys(this.secrets.get(row.id) ?? {}).length > 0, created_at: '2026-12-07T10:00:00Z', updated_at: '2026-12-07T10:00:00Z',
      expires_at: null, rotate_by: null, last_used_at: null, last_test_at: row.last_test_ok === null ? null : '2026-12-07T10:05:00Z',
    }
  }

  private create(body: Record<string, unknown>, scope: Row['scope']): { status: number; body: string } {
    const label = String(body.label).trim()
    const owner = (row: Row): boolean => row.scope === scope && (scope !== 'user' || row.owner_user_id === ME)
    if (this.rows.some(row => owner(row) && row.label.toLowerCase() === label.toLowerCase())) return error(409, 'duplicate_label', 'that label is taken')
    const match = (body.match ?? {}) as Record<string, string>
    return this.hold([`Create a ${String(body.service_type)} connection named '${label}'.`, 'A new secret value will be stored. It is not shown here or anywhere else.'], () => {
      this.seed({
        scope, label, service_type: String(body.service_type), kind: String(body.kind), match,
        project_id: scope === 'project' ? Number(body.project_id) : null,
        owner_user_id: scope === 'user' ? ME : null,
        ...(scope === 'org' ? { visibility: body.visibility === 'all' ? 'all' : 'selected', project_ids: [] } : { visibility: undefined, project_ids: undefined }),
      }, (body.secret ?? {}) as Record<string, string>)
      const broad = (match.host ?? '').startsWith('*.') ? [{ code: 'broad_wildcard', message: `${match.host} may cover a public suffix.` }] : []
      return { http_status: 201, warnings: broad }
    })
  }

  private hold(summary: string[], apply: PendingIntent['apply']): { status: number; body: string } {
    if ([...this.intents.values()].filter(intent => intent.status === 'pending').length >= 5) {
      return error(429, 'too_many_intents', '5 unconfirmed actions are pending for this person')
    }
    const id = String(this.nextIntent++)
    this.intents.set(id, { status: 'pending', summary, apply })
    return { status: 202, body: JSON.stringify({ intent: { intent_id: id, status: 'pending', expires_at: '2026-12-07T10:02:00Z', summary, confirm_path: `/api/connection-intents/${id}/confirm`, confirm_url: this.confirmUrl(id) } }) }
  }
}

function ok(json: unknown): { status: number; body: string } {
  return { status: 200, body: JSON.stringify(json) }
}

function error(status: number, code: string, message: string): { status: number; body: string } {
  return { status, body: JSON.stringify({ detail: { code, message } }) }
}

/**
 * A `fetch` that answers from the stub, for a client whose relay base is `https://dsh.example.test/_frontdoor/hc`.
 * @param stub - the stub.
 * @returns the fetch function.
 */
export function stubFetch(stub: StubHc): (input: string, init: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const url = new URL(input)
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(init.headers ?? {})) headers[key.toLowerCase()] = String(value)
    const answer = stub.handle({
      method: init.method ?? 'GET',
      url: `${url.pathname.replace(/^\/_frontdoor\/hc/u, '')}${url.search}`,
      headers,
      body: typeof init.body === 'string' ? init.body : '',
    })
    return new Response(answer.status === 204 ? null : answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } })
  }
}
