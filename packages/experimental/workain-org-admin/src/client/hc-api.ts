/**
 * Typed browser client for the harness-control connection APIs, as specified by harness-control
 * `docs/connections-api.md` (harness-control#2264 items 1.6 and 1.7; secrets design §8.1, §8.2).
 *
 * Every request goes from the browser to the dsh door's relay (`hcApiBase`, `/_frontdoor/hc` by default) with the
 * person's own `harness_session` cookie. The door adds the organization it routed this browser to, and
 * harness-control checks membership and role there on every request. The Host is not on this path and holds no
 * harness-control credential.
 *
 * Through the relay, every write except a test and a disable-only PATCH answers `202` with an intent. Nothing
 * changes until the person confirms it on the harness-control origin; the page then polls the intent.
 *
 * Secret values are write-only: they travel only in create and rotate request bodies, and no response type here has
 * a field that could carry one. An {@link HcApiError} carries the HTTP status and harness-control's `code` and
 * `message`, never a request body.
 *
 * @module @deepseek-ai/dsh-workain-org-admin/src/client/hc-api
 */

import type { BrandedNumber } from '@deepseek-ai/dsh-brand'

/** harness-control `connections.id`. */
export type ConnectionId = BrandedNumber<'hcConnectionId'>
/** harness-control `projects.id`. */
export type ProjectId = BrandedNumber<'hcProjectId'>
/** harness-control `users.id`. */
export type HcUserId = BrandedNumber<'hcUserId'>

/** Who manages a connection. */
export type ConnectionScope = 'org' | 'project' | 'user'
/** Lifecycle state. */
export type ConnectionState = 'active' | 'disabled' | 'compromised' | 'revoked'
/** Where a person's visible connection comes from. */
export type ConnectionSource = 'mine' | 'assigned' | 'project' | 'org'

/** Non-secret target attributes. */
export interface MatchAttributes {
  readonly host?: string
  readonly path_prefix?: string
  readonly resource?: string
}

/** Non-secret config value; the catalog types each field as `str`, `int` or `bool`. */
export type ConfigValue = string | number | boolean

/** Connection policy. A personal connection carries `read_only` only. */
export interface ConnectionPolicy {
  readonly read_only?: boolean
  readonly enforced?: boolean
}

/** Connection metadata. There is no secret field; `has_secret` says only whether one is stored. */
export interface ConnectionMeta {
  readonly id: ConnectionId
  readonly scope: ConnectionScope
  readonly project_id: ProjectId | null
  readonly owner_user_id: HcUserId | null
  readonly assignee_user_id: HcUserId | null
  readonly service_type: string
  readonly kind: string
  readonly label: string
  readonly match: MatchAttributes
  readonly config: Readonly<Record<string, ConfigValue>>
  readonly policy: ConnectionPolicy
  readonly identity_mode: 'service' | 'user'
  /** Org connections only. */
  readonly visibility?: 'all' | 'selected'
  /** Org connections only: the projects a `selected` connection is visible to. */
  readonly project_ids?: readonly ProjectId[]
  readonly has_secret: boolean
  readonly state: ConnectionState
  readonly created_at: string
  readonly updated_at: string
  readonly expires_at: string | null
  readonly rotate_by: string | null
  readonly last_used_at: string | null
  readonly last_test_at: string | null
  readonly last_test_ok: boolean | null
}

/** A row of `GET /api/me/connections`. */
export interface MyConnectionMeta extends ConnectionMeta {
  readonly source: ConnectionSource
  readonly editable: boolean
}

/** One non-secret config field of the catalog. */
export interface ConfigFieldMeta {
  readonly type: 'str' | 'int' | 'bool'
  readonly required: boolean
  readonly description: string
  readonly choices?: readonly string[]
}

/** One credential kind of the catalog; field NAMES only. */
export interface KindMeta {
  readonly id: string
  readonly title: string
  readonly secret_fields: readonly string[]
  readonly optional_secret_fields: readonly string[]
  readonly config_fields: Readonly<Record<string, ConfigFieldMeta>>
}

/** One service type of the catalog. */
export interface ServiceTypeMeta {
  readonly id: string
  readonly title: string
  readonly allowed_kinds: readonly KindMeta[]
  readonly config_schema: Readonly<Record<string, ConfigFieldMeta>>
  readonly match_attributes: readonly ('host' | 'path_prefix' | 'resource')[]
  readonly default_host: string | null
  readonly user_provisionable: boolean
  readonly test_implemented: boolean
  /** Kinds only an organization may hold, such as `github_app_installation`. */
  readonly org_only_kinds: readonly string[]
  /** Kinds a person may create for themselves. */
  readonly user_kinds: readonly string[]
}

/** `GET /api/connection-types`. */
export interface Catalog {
  readonly kinds: readonly KindMeta[]
  readonly service_types: readonly ServiceTypeMeta[]
}

/** A connection test; `ok` null means not tested. */
export interface TestResult {
  readonly ok: boolean | null
  readonly status: string
  readonly detail: string
  readonly http_status: number | null
}

/** One `connection_use_log` row; never a value. */
export interface UsageRow {
  readonly id: number
  readonly at: string
  readonly connection_id: ConnectionId | null
  readonly target: string
  readonly purpose: string
  readonly outcome: 'ok' | 'denied' | 'ambiguous' | 'none' | 'error'
  readonly resolved_from: string | null
}

/** Which layer a resolved connection came from (`user` is the person's own). */
export type ResolvedFrom = 'user' | 'assigned' | 'project' | 'org'

/** One candidate of the effective preview. */
export interface EffectiveCandidate {
  readonly connection_id: ConnectionId
  readonly label: string
  readonly scope: ConnectionScope
  readonly status: 'winner' | 'eligible' | 'skipped'
  readonly reason: string | null
}

/** The connection that wins a preview, and the layer it came from. */
export interface EffectiveWinner {
  readonly connection_id: ConnectionId
  readonly label: string
  readonly scope: ConnectionScope
  readonly resolved_from: ResolvedFrom
}

/** `GET /api/me/connections/effective`: which connection wins for a target and why. */
export type EffectiveResult =
  | {
    readonly outcome: 'ok'
    readonly winner: EffectiveWinner
    readonly candidates: readonly EffectiveCandidate[]
  }
  | {
    readonly outcome: 'NONE' | 'AMBIGUOUS' | 'DENIED'
    readonly message: string
    readonly winner: null
    readonly candidates: readonly EffectiveCandidate[]
  }

/** A project of the organization. */
export interface ProjectMeta {
  readonly id: ProjectId
  readonly name: string
}

/** A non-blocking write warning, such as `broad_wildcard`. */
export interface WriteWarning {
  readonly code: string
  readonly message: string
}

/** Lifecycle of a held write. */
export type IntentStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired' | 'failed'

/** A write held for confirmation on the harness-control origin. */
export interface Intent {
  readonly intent_id: string
  readonly status: IntentStatus
  readonly expires_at: string
  /** The action in words, as the confirm page shows it; never a secret value. */
  readonly summary: readonly string[]
  readonly confirm_path: string
  /** Present when the door knows the harness-control origin. */
  readonly confirm_url?: string
  /** After `confirmed` or `failed`: what the direct call returned. */
  readonly result?: {
    readonly http_status: number
    readonly warnings?: readonly WriteWarning[]
    readonly error?: { readonly code: string; readonly message: string }
  }
}

/** Secret fields by name. Held only until the request that carries them is sent. */
export type SecretFields = Readonly<Record<string, string>>

/** Fields every create sends. */
interface CreateFields {
  readonly service_type: string
  readonly kind: string
  readonly label: string
  readonly match: MatchAttributes
  readonly config: Readonly<Record<string, ConfigValue>>
  readonly secret?: SecretFields
}

/** Body of `POST /api/connections`. */
export interface AdminCreateRequest extends CreateFields {
  readonly scope: 'org' | 'project'
  readonly project_id?: ProjectId
  readonly policy: ConnectionPolicy
  readonly visibility?: 'all' | 'selected'
}

/** Body of `POST /api/me/connections`. */
export interface UserCreateRequest extends CreateFields {
  readonly policy: { readonly read_only: boolean }
}

/** Fields a PATCH may change from these screens. */
export interface PatchRequest {
  readonly state?: ConnectionState
}

/** What a write produced: done (with its warnings), or held as an intent. */
export type WriteOutcome =
  | { readonly kind: 'done'; readonly warnings: readonly WriteWarning[] }
  | { readonly kind: 'intent'; readonly intent: Intent }

/** Admin list filter. */
export type AdminListScope =
  | { readonly scope: 'org' }
  | { readonly scope: 'project'; readonly projectId: ProjectId }

/** `GET /api/connections`: rows and whether the caller may change them. */
export interface AdminList {
  readonly connections: readonly ConnectionMeta[]
  readonly can_manage: boolean
}

/** Calls both screens make. */
export interface HcCommonApi {
  /** @returns the type catalog. */
  catalog(): Promise<Catalog>
  /** @param id - connection. @param changes - fields to change. @returns the outcome. */
  update(id: ConnectionId, changes: PatchRequest): Promise<WriteOutcome>
  /** @param id - connection. @param secret - the new value. @returns the outcome. */
  rotateSecret(id: ConnectionId, secret: SecretFields): Promise<WriteOutcome>
  /** @param id - connection. @returns the outcome. */
  remove(id: ConnectionId): Promise<WriteOutcome>
  /** @param id - connection. @returns the test result; a test runs directly. */
  test(id: ConnectionId): Promise<TestResult>
  /** @param intentId - a held write. @returns its current state. */
  intent(intentId: string): Promise<Intent>
  /**
   * The harness-control origin a confirmation page may be opened on, read when asked (see {@link trustedHcOrigin}).
   * @returns the origin, such as `https://app.example`, or undefined when the page does not know it.
   */
  confirmOrigin(): string | undefined
}

/** The admin calls (contract §3). harness-control answers a member's write with 403 `admin_required`. */
export interface HcAdminApi extends HcCommonApi {
  /** @returns the organization's projects. */
  projects(): Promise<readonly ProjectMeta[]>
  /** @param filter - which connections. @returns rows and `can_manage`. */
  list(filter: AdminListScope): Promise<AdminList>
  /** @param request - the new connection, with its secret. @returns the outcome. */
  create(request: AdminCreateRequest): Promise<WriteOutcome>
  /** @param id - org connection. @param projectIds - the selected projects. @returns the outcome. */
  setVisibility(id: ConnectionId, projectIds: readonly ProjectId[]): Promise<WriteOutcome>
  /** @param connectionId - filter. @returns usage rows, newest first. */
  usage(connectionId: ConnectionId): Promise<readonly UsageRow[]>
}

/** The calls of My connections (contract §4). */
export interface HcUserApi extends HcCommonApi {
  /** @returns the caller's own, assigned and visible connections. */
  list(): Promise<readonly MyConnectionMeta[]>
  /** @param request - a personal connection. @returns the outcome. */
  create(request: UserCreateRequest): Promise<WriteOutcome>
  /** @param serviceType - type. @param target - URL or `host/path`; empty for the default host. @returns the winner and why. */
  effective(serviceType: string, target: string): Promise<EffectiveResult>
  /** @returns rows where a session acted for the caller, newest first. */
  usage(): Promise<readonly UsageRow[]>
}

/** A refused or failed harness-control call. `message` is harness-control's own; it never holds a secret. */
export class HcApiError extends Error {
  /**
   * @param status - HTTP status, or 0 when no response arrived.
   * @param code - harness-control's `detail.code`, or a fixed code when there is none.
   * @param message - harness-control's `detail.message`, or a fixed description.
   */
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'HcApiError'
  }
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/** Request header naming the organization the page was rendered for; the door answers a mismatch with 409. */
export const EXPECTED_ORGANIZATION_HEADER = 'X-Workain-Expected-Workspace'

/**
 * The organization id the door rendered this page for: `data-hc-ws` on the door's identity badge
 * (`#__hc_door_id`, harness-control `deploy/dsh-door/frontdoor.py`). Read on every request, so a badge the door
 * re-renders is followed.
 * @param doc - the page document.
 * @returns the id as decimal text, or undefined on a page without the badge (a bare Host) or with a malformed value.
 */
export function renderedOrganization(doc: Document): string | undefined {
  const value = doc.getElementById('__hc_door_id')?.getAttribute('data-hc-ws')
  return value !== null && value !== undefined && /^-?\d+$/u.test(value) ? value : undefined
}

/**
 * An absolute http(s) origin, exactly: no path, query, fragment or credentials (a trailing `/` is allowed).
 * @param value - candidate text.
 * @returns the normalized origin, or undefined for anything else.
 */
export function exactOrigin(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined || value === '') return undefined
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
    // `href` keeps any path, query, fragment or credentials, so it equals `origin/` only for a bare origin.
    return parsed.href === `${parsed.origin}/` ? parsed.origin : undefined
  } catch (parseError) {
    // Not a URL, so not an origin a confirmation may be opened on.
    void parseError
    return undefined
  }
}

/**
 * The harness-control origin this page may open a confirmation on (contract §5: `confirm_url` "is on the hc
 * origin"). The door's badge decides when it names one (`data-hc-origin` on `#__hc_door_id`); a badge attribute that
 * is present but not an origin trusts nothing, rather than falling back. Without the attribute, the deployment's
 * `hcOrigin` setting is used. Read on every confirmation, so a badge the door re-renders is followed.
 * @param doc - the page document.
 * @param configured - `Config.hcOrigin`; empty when unset.
 * @returns the origin, or undefined when neither names one, and then no confirmation is opened.
 */
export function trustedHcOrigin(doc: Document, configured: string): string | undefined {
  const fromDoor = doc.getElementById('__hc_door_id')?.getAttribute('data-hc-origin')
  if (fromDoor !== null && fromDoor !== undefined) return exactOrigin(fromDoor)
  return exactOrigin(configured)
}

/** Read a JSON body; an empty or unreadable body is `undefined`. */
async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch (parseError) {
    // A non-JSON body (an HTML error page from a proxy) has no fields to read; the status still classifies it.
    void parseError
    return undefined
  }
}

/**
 * The error a non-2xx response stands for. The contract's `{"detail": {"code", "message"}}` is read; FastAPI's
 * plain-string `detail` (an unauthenticated request) keeps its text under the code `http_<status>`.
 * @param status - the response status.
 * @param body - the parsed body.
 * @returns the error.
 */
export function errorOf(status: number, body: unknown): HcApiError {
  const fallback = `http_${status}`
  if (typeof body === 'object' && body !== null && 'detail' in body) {
    const detail = body.detail
    if (typeof detail === 'string') return new HcApiError(status, fallback, detail)
    if (typeof detail === 'object' && detail !== null && 'code' in detail && 'message' in detail
      && typeof detail.code === 'string' && typeof detail.message === 'string') {
      return new HcApiError(status, detail.code, detail.message)
    }
  }
  return new HcApiError(status, fallback, `harness-control answered ${status}`)
}

/** Typed JSON transport over the door relay. Response bodies are trusted as the harness-control contract. */
class Transport {
  constructor(
    private readonly base: string,
    private readonly fetchImpl: FetchLike,
    private readonly expectedOrganization: () => string | undefined,
  ) {}

  /** Send one request; a non-2xx answer throws {@link HcApiError}. A write always carries a JSON object body. */
  async send(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: object): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = { accept: 'application/json' }
    const organization = this.expectedOrganization()
    if (organization !== undefined) headers[EXPECTED_ORGANIZATION_HEADER] = organization
    const init: RequestInit = { method, credentials: 'same-origin', headers }
    if (method !== 'GET') {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body ?? {})
    }
    let response: Response
    try {
      response = await this.fetchImpl(`${this.base}${path}`, init)
    } catch (networkError) {
      void networkError
      throw new HcApiError(0, 'unreachable', 'harness-control could not be reached')
    }
    const json = await readJson(response)
    if (!response.ok) throw errorOf(response.status, json)
    return { status: response.status, json }
  }

  // The `as T` casts below trust harness-control's documented response fields, as the module contract states.
  async read<T>(path: string): Promise<T> {
    return (await this.send('GET', path)).json as T
  }

  async readPost<T>(path: string): Promise<T> {
    return (await this.send('POST', path)).json as T
  }

  async write(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: object): Promise<WriteOutcome> {
    const { status, json } = await this.send(method, path, body)
    const answer = (json ?? {}) as { intent?: Intent; warnings?: readonly WriteWarning[] }
    if (status === 202) {
      if (answer.intent === undefined) throw new HcApiError(status, 'intent_missing', 'a held write named no intent')
      return { kind: 'intent', intent: answer.intent }
    }
    return { kind: 'done', warnings: answer.warnings ?? [] }
  }
}

/**
 * Build the absolute relay base from the page's base URI, so the app works under a mount path.
 * @param baseUri - `document.baseURI`.
 * @param hcApiBase - configured relay path, such as `/_frontdoor/hc`.
 * @returns the relay base without a trailing slash.
 */
export function relayBase(baseUri: string, hcApiBase: string): string {
  return new URL(hcApiBase, baseUri).href.replace(/\/+$/u, '')
}

const seg = (value: number | string): string => encodeURIComponent(String(value))

/** Calls shared by both clients, under the admin (`/api/connections`) or user (`/api/me/connections`) prefix. */
function common(http: Transport, prefix: string, confirmOrigin: () => string | undefined): HcCommonApi {
  return {
    confirmOrigin,
    catalog: () => http.read('/api/connection-types'),
    update: (id, changes) => http.write('PATCH', `${prefix}/${seg(id)}`, changes),
    rotateSecret: (id, secret) => http.write('PUT', `${prefix}/${seg(id)}/secret`, { secret }),
    remove: id => http.write('DELETE', `${prefix}/${seg(id)}`),
    test: async id => (await http.readPost<{ result: TestResult }>(`${prefix}/${seg(id)}/test`)).result,
    intent: async intentId => (await http.read<{ intent: Intent }>(`/api/connection-intents/${seg(intentId)}`)).intent,
  }
}

/**
 * Create the admin client.
 * @param base - relay base from {@link relayBase}.
 * @param fetchImpl - the browser `fetch`.
 * @param expectedOrganization - {@link renderedOrganization} bound to the page; its value is sent as
 *   {@link EXPECTED_ORGANIZATION_HEADER} when present.
 * @param confirmOrigin - {@link trustedHcOrigin} bound to the page and configuration.
 * @returns the contract §3 client.
 */
export function createHcAdminApi(
  base: string,
  fetchImpl: FetchLike,
  expectedOrganization: () => string | undefined,
  confirmOrigin: () => string | undefined,
): HcAdminApi {
  const http = new Transport(base, fetchImpl, expectedOrganization)
  const prefix = '/api/connections'
  return {
    ...common(http, prefix, confirmOrigin),
    projects: () => http.read('/api/projects'),
    list: filter => http.read(filter.scope === 'org' ? `${prefix}?scope=org` : `${prefix}?scope=project&project_id=${seg(filter.projectId)}`),
    create: request => http.write('POST', prefix, request),
    setVisibility: (id, projectIds) => http.write('PUT', `${prefix}/${seg(id)}/visibility`, { project_ids: projectIds }),
    usage: async connectionId => (await http.read<{ usage: readonly UsageRow[] }>(`${prefix}/usage?connection_id=${seg(connectionId)}`)).usage,
  }
}

/**
 * Create the user client.
 * @param base - relay base from {@link relayBase}.
 * @param fetchImpl - the browser `fetch`.
 * @param expectedOrganization - {@link renderedOrganization} bound to the page; its value is sent as
 *   {@link EXPECTED_ORGANIZATION_HEADER} when present.
 * @param confirmOrigin - {@link trustedHcOrigin} bound to the page and configuration.
 * @returns the contract §4 client.
 */
export function createHcUserApi(
  base: string,
  fetchImpl: FetchLike,
  expectedOrganization: () => string | undefined,
  confirmOrigin: () => string | undefined,
): HcUserApi {
  const http = new Transport(base, fetchImpl, expectedOrganization)
  const prefix = '/api/me/connections'
  return {
    ...common(http, prefix, confirmOrigin),
    list: async () => (await http.read<{ connections: readonly MyConnectionMeta[] }>(prefix)).connections,
    create: request => http.write('POST', prefix, request),
    effective: (serviceType, target) => http.read(`${prefix}/effective?${new URLSearchParams({ type: serviceType, target }).toString()}`),
    usage: async () => (await http.read<{ usage: readonly UsageRow[] }>(`${prefix}/usage`)).usage,
  }
}
