/**
 * Browser client for harness-control's task-outcome API (harness-control#2270 M5, `docs/usage-read-api.md`):
 * `GET | PUT | DELETE /api/org/usage/sessions/{dsh session id}/outcome`.
 *
 * Requests go from the browser to the dsh door's relay (`/_frontdoor/hc` by default) with the person's own
 * `harness_session` cookie. The door adds the organization it routed this browser to, and harness-control decides
 * who may mark what (an admin any session, a member only sessions they drove, never over an admin's mark). The Host
 * is not on this path and holds no harness-control credential. The page names the organization it was rendered for
 * (`X-Workain-Expected-Workspace`), so the door refuses a request after the browser was routed elsewhere.
 *
 * @module @deepseek-ai/dsh-workain-session-outcome/src/client/outcome-api
 */

/** Whether the session is solved, explicitly not solved, or not decided. */
export type OutcomeState = 'solved' | 'not_solved' | 'open'

/** One session's outcome as harness-control reports it. */
export interface OutcomeView {
  readonly session_id: string
  readonly state: OutcomeState
  /** `user`: a person marked it; `idle_rule`: no activity for longer than the configured days; `null`: open. */
  readonly source: 'user' | 'idle_rule' | null
  /** Which kind of person made the mark; an admin's mark cannot be changed by a member. */
  readonly decided_by: 'admin' | 'member' | null
}

/** A failed request: HTTP status (0 when unreachable) and harness-control's error code. */
export class OutcomeApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'OutcomeApiError'
  }
}

/** The outcome operations the session header uses. */
export interface OutcomeApi {
  /** Whether this page was served through the harness-control door; without it nothing can be called. */
  available(): boolean
  get(sessionId: string): Promise<OutcomeView>
  /** Mark solved (`true`) or explicitly not solved (`false`). */
  mark(sessionId: string, solved: boolean): Promise<OutcomeView>
  /** Remove the person's mark; harness-control's idle rule decides again. */
  clear(sessionId: string): Promise<OutcomeView>
}

/** Request header naming the organization the page was rendered for; the door answers a mismatch with 409. */
export const EXPECTED_ORGANIZATION_HEADER = 'X-Workain-Expected-Workspace'

/**
 * The organization id the door rendered this page for: `data-hc-ws` on the door's identity badge (`#__hc_door_id`).
 * @param doc - the page document.
 * @returns the id as decimal text, or undefined on a page the door did not serve.
 */
export function renderedOrganization(doc: Document): string | undefined {
  const value = doc.getElementById('__hc_door_id')?.getAttribute('data-hc-ws')
  return value !== null && value !== undefined && /^\d+$/u.test(value) ? value : undefined
}

/**
 * The absolute relay base, resolved against the page's base URI so the app works under a mount path.
 * @param baseUri - `document.baseURI`.
 * @param hcApiBase - configured relay path, such as `/_frontdoor/hc`.
 * @returns the base without a trailing slash.
 */
export function relayBase(baseUri: string, hcApiBase: string): string {
  return new URL(hcApiBase, baseUri).href.replace(/\/+$/u, '')
}

function isView(value: unknown): value is OutcomeView {
  if (typeof value !== 'object' || value === null) return false
  const { state } = value as { state?: unknown }
  return state === 'solved' || state === 'not_solved' || state === 'open'
}

async function errorOf(response: Response): Promise<OutcomeApiError> {
  let code = `http_${response.status}`
  let message = `harness-control answered ${response.status}`
  try {
    const body = await response.json() as { detail?: unknown }
    const detail = body.detail
    if (typeof detail === 'string') message = detail
    else if (typeof detail === 'object' && detail !== null) {
      const { code: c, message: m } = detail as { code?: unknown; message?: unknown }
      if (typeof c === 'string') code = c
      if (typeof m === 'string') message = m
    }
  } catch (parseError) {
    // A non-JSON body (a proxy's HTML page) has no fields; the status still classifies it.
    void parseError
  }
  return new OutcomeApiError(response.status, code, message)
}

/**
 * Build the client.
 * @param base - relay base from {@link relayBase}.
 * @param fetchImpl - `fetch`, injected for tests.
 * @param organization - reads the rendered organization on every request, so a re-rendered badge is followed.
 * @returns the API.
 */
export function createOutcomeApi(
  base: string,
  fetchImpl: (input: string, init: RequestInit) => Promise<Response>,
  organization: () => string | undefined,
): OutcomeApi {
  const send = async (method: 'GET' | 'PUT' | 'DELETE', sessionId: string, body?: object): Promise<OutcomeView> => {
    const expected = organization()
    if (expected === undefined) throw new OutcomeApiError(0, 'no_door', 'this page was not served through harness-control')
    const headers: Record<string, string> = { accept: 'application/json', [EXPECTED_ORGANIZATION_HEADER]: expected }
    const init: RequestInit = { method, credentials: 'same-origin', headers }
    // The door's relay answers 415 to any non-GET without a JSON content type, a bodiless DELETE included.
    if (method !== 'GET') headers['content-type'] = 'application/json'
    if (body !== undefined) init.body = JSON.stringify(body)
    let response: Response
    try {
      response = await fetchImpl(`${base}/api/org/usage/sessions/${encodeURIComponent(sessionId)}/outcome`, init)
    } catch (networkError) {
      void networkError
      throw new OutcomeApiError(0, 'unreachable', 'harness-control could not be reached')
    }
    if (!response.ok) throw await errorOf(response)
    const view: unknown = await response.json().catch(() => undefined)
    if (!isView(view)) throw new OutcomeApiError(response.status, 'bad_answer', 'harness-control answered without an outcome')
    return view
  }
  return {
    available: () => organization() !== undefined,
    get: sessionId => send('GET', sessionId),
    mark: (sessionId, solved) => send('PUT', sessionId, { solved }),
    clear: sessionId => send('DELETE', sessionId),
  }
}
