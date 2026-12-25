/** Generic unary RPC contracts shared by the Host and Client Connection halves. */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol'

/** Correlation id minted by a caller and echoed by the Connection response. */
export type RpcId = Branded<'rpc-id'>

/**
 * Brand one validated string as a Connection correlation id.
 * @param id - validated wire identity.
 * @returns the same string with the correlation-id brand.
 */
export function RpcId(id: string): RpcId {
  return id as RpcId
}

/** Carrier-neutral failure returned by one logical RPC endpoint. */
export interface ConnectionRpcFailure {
  readonly code: string
  readonly message: string
  readonly details: object
}

/** Carrier-neutral result returned by one logical RPC endpoint. */
export type ConnectionRpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ConnectionRpcFailure }

/** One binary value separated from a successful RPC result before transport framing. */
export interface ConnectionRpcAttachment {
  /** Result-relative path occupied by the attachment's `null` placeholder. */
  readonly path: readonly (string | number)[]
  /** Byte view carried outside the JSON response metadata. */
  readonly bytes: Uint8Array
}

/** Successful or failed handler result ready for Connection transport framing. */
export type ConnectionRpcHandlerResult =
  | {
    readonly ok: true
    readonly value: unknown
    /** Binary fields already projected by the handler that owns the result protocol. */
    readonly attachments?: readonly ConnectionRpcAttachment[]
  }
  | { readonly ok: false; readonly error: ConnectionRpcFailure }

/** Historical short name for a generic Connection result. */
export type RpcResult<T> = ConnectionRpcResult<T>

/**
 * Convert a rejected transport operation into a generic failure result.
 * @param error - rejected transport value.
 * @returns an `internal` failure preserving the available message.
 */
export function transportError<T>(error: unknown): RpcResult<T> {
  return {
    ok: false,
    error: {
      code: 'gateway/internal',
      message: error instanceof Error ? error.message : String(error),
      details: {},
    },
  }
}

/** Narrow request form used by direct fixture adapters. */
export interface RpcRequest<P> {
  readonly rpcId: RpcId
  readonly payload: P
}

/** Narrow response form used by direct fixture adapters. */
export interface RpcResponse<T> {
  readonly rpcId: RpcId
  readonly result: RpcResult<T>
}

/** Full request envelope carried by Connection RPC transports. */
export interface ClientRequest {
  readonly type: 'client-request'
  readonly rpcId: RpcId
  readonly method: string
  readonly payload: unknown
}

/** Full response envelope carried by Connection RPC transports. */
export interface ServerResponse {
  readonly type: 'server-response'
  readonly rpcId: RpcId
  readonly result: ConnectionRpcResult<unknown>
}

/** Complete Connection RPC envelope union. */
export type RpcMessage = ClientRequest | ServerResponse

/** HTTP request facts consumed by browser trust and authentication. */
export interface ConnectionTrustRequest {
  /** Request headers supplied by either the Fetch or node:http representation. */
  readonly headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>
}

/** HTTP status returned before dispatch, or undefined when the request may proceed. */
export type ConnectionRequestRejection = 401 | 403 | undefined

/** Root/index request facts used by the browser-token exchange. */
export interface ConnectionIndexRequest extends ConnectionTrustRequest {
  readonly method?: string | undefined
  readonly url?: string | undefined
}

/** Root/index response operations owned by the browser-token exchange. */
export interface ConnectionIndexResponse {
  writeHead(status: number, headers?: Readonly<Record<string, string>>): unknown
  end(body?: string): unknown
}

/** Outcome of admitting one request: the Peer it speaks for, or the status refusing it. */
export type PeerAdmission =
  | { readonly peer: PeerScope }
  | { readonly rejection: 401 | 403 }

/**
 * Resolves the caller identity of one admitted request on a multi-tenant deployment.
 *
 * Registering one puts this Host in multi-tenant mode and the resolver becomes the ONLY source of
 * caller identity **on the admission path**: `admit()` consults it before every owner path and has
 * no fall-through, so a request the resolver cannot identify is rejected rather than silently
 * admitted as the local owner. That fallback is safe on a single-user Host and is exactly the wrong
 * default on a shared one.
 *
 * A launch that carries the tenant-admission marker (`WORKAIN_TENANT_ADMISSION`, any value, latched
 * once at boot; harness-control#2443 N1) is multi-tenant before any resolver registers: while none is
 * registered, every admission path refuses 401, so an identity plugin that is installed but not
 * running closes the Host instead of opening it to the owner cookie. On such a launch `/connect`
 * refuses 401 whether or not a resolver is registered, so no owner API Peer is ever minted.
 *
 * Scoped deliberately: on an unmarked launch this closes ADMISSION, not Peer *creation*.
 * `authorizeConnect()` on `/connect` still mints an owner Peer there, which is unreachable through
 * `admit()` while a resolver is registered but is not removed by registering one.
 *
 * @param request - the request, after the Host/Origin trust fence has already accepted it.
 * @returns the caller's principal with a stable key identifying its Peer, or the status to reject
 *   with. Never `undefined`: "I do not know" must be spelled as a rejection.
 */
export type PeerPrincipalResolver = (request: ConnectionTrustRequest) =>
  | { readonly principal: Principal; readonly peerKey: string }
  | { readonly rejection: 401 | 403 }

/** One Peer admitted through a {@link PeerPrincipalResolver}, as {@link HostConnectionHandle.endPeers} offers it. */
export interface AdmittedPeer {
  readonly principal: Principal
  /** The key the resolver gave it. */
  readonly peerKey: string
}

/** What {@link HostConnectionHandle.endPeers} does with HTTP requests in progress. */
export interface EndPeersOptions {
  /**
   * A request in progress is cut off, as if its browser had gone away. `finish` spares one that is still sending
   * its body or already receiving its answer; one that only waits for an answer is cut off either way.
   */
  readonly transfers: 'end' | 'finish'
}

/** Socket admission claims API ownership until its carrier calls release, including failed upgrades. */
export type ConnectionAdmission =
  | {
    readonly peer: PeerScope
    /** Remove and dispose an API Peer; browser releases leave the shared browser Peer intact. */
    readonly release: () => Promise<void>
  }
  | { readonly rejection: 401 | 403 | 409 }

/**
 * Handler invoked after Connection has decoded the transport envelope.
 * `peer` is the Peer the carrier admitted or the in-process caller supplied.
 */
export type ConnectionRpcHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  peer: PeerScope,
) => Promise<ConnectionRpcHandlerResult>

/** Synchronous ownership test for one endpoint on a shared RPC channel. */
export type ConnectionRpcEndpointMatcher = (endpoint: string) => boolean

/** HTTP methods supported by exact Fetch routes on the shared API channel. */
export type ConnectionFetchMethod = 'GET' | 'HEAD' | 'POST'

/** How the node:http bridge presents one request body to its Fetch route. */
export type ConnectionRequestBodyMode = 'buffered' | 'streaming'

/** One exact, transport-independent Fetch route owned by a Host feature. */
export interface ConnectionFetchRoute {
  /** Absolute path below `/api`; query parameters remain available on the request URL. */
  readonly path: string
  /** Methods this route owns. Other methods continue through normal shared-channel dispatch. */
  readonly methods: readonly ConnectionFetchMethod[]
  /** Buffered requests obey the configured JSON cap; streaming requests arrive with backpressure and no aggregate cap. */
  readonly requestBody: ConnectionRequestBodyMode
  /**
   * Handle one request after the physical carrier has applied its trust and
   * authentication policy. Owner Peers always reach an exact route; any other
   * principal reaches it only when the registered {@link ConnectionFetchAdmission}
   * admits that request, and the shared handler answers 403 otherwise.
   */
  readonly fetch: (request: Request) => Promise<Response>
}

/** One non-owner request for an exact Fetch route, as a {@link ConnectionFetchAdmission} sees it. */
export interface ConnectionFetchAdmissionRequest {
  /** The registered route path. */
  readonly path: string
  readonly method: string
  /** Complete request URL; query parameters such as `sessionId` are read from it. */
  readonly url: URL
  /** The non-owner Peer the request speaks for. */
  readonly peer: PeerScope
}

/**
 * Deployment decision whether a non-owner Peer may reach one exact Fetch route.
 *
 * Exact routes bypass the Gateway's `remoteAccess` decision, so by default only the owner reaches
 * them. A multi-tenant deployment that registers a principal resolver registers this alongside it
 * to open specific routes to specific principals. It is called before the route's handler, which waits for a
 * promised answer; `false`, a throw or a rejection answers 403. `'no-store'` admits the request and forbids every
 * cache, the browser's included, to keep the response, whatever the handler says about it.
 */
export type ConnectionFetchAdmission = (
  request: ConnectionFetchAdmissionRequest,
) => ConnectionFetchAdmissionAnswer | Promise<ConnectionFetchAdmissionAnswer>

/** See {@link ConnectionFetchAdmission}. */
export type ConnectionFetchAdmissionAnswer = boolean | 'no-store'

/** Host registry for exact Fetch routes that cannot use JSON Remote invocation. */
export interface HostConnectionFetch {
  /**
   * Register one exact route on the shared API channel.
   * @param route - path, methods, and Fetch-shaped implementation.
   * @returns asynchronous disposer removing this exact contribution.
   */
  register(route: ConnectionFetchRoute): () => Promise<void>

  /**
   * Register the deployment's non-owner admission for exact routes; at most one per Host.
   * Without one, every non-owner request for an exact route is refused.
   * @param admission - the decision for each non-owner request.
   * @returns disposer removing the admission.
   * @throws Error when an admission is already registered.
   */
  registerAdmission(admission: ConnectionFetchAdmission): () => void
}

/** Host registry for logical RPC channels carried by the current transport. */
export interface HostConnectionRpc {
  /**
   * Register one authenticated absolute channel prefix.
   * @param channel - absolute logical channel such as `/rpc`.
   * @param handler - decoded endpoint handler returning the existing RPC result shape.
   * @returns asynchronous disposer removing the channel and its physical route.
   */
  handle(
    channel: string,
    handler: ConnectionRpcHandler,
  ): () => Promise<void>

  /**
   * Intercept owned endpoints on the shared `/api` channel before its fallback.
   * @param channel - reserved shared channel; currently `/api`.
   * @param matches - synchronous endpoint ownership test.
   * @param handler - decoded endpoint handler returning the existing RPC result shape.
   * @returns asynchronous disposer removing the interceptor.
   */
  intercept(
    channel: '/api',
    matches: ConnectionRpcEndpointMatcher,
    handler: ConnectionRpcHandler,
  ): () => Promise<void>
}

/** Host `ctx.connection` members consumed by transport-independent adapters. */
export interface HostConnectionHandle {
  /** Generic RPC channel registry. */
  readonly rpc: HostConnectionRpc
  /** Exact Fetch routes for streaming or browser-native responses. */
  readonly fetch: HostConnectionFetch
  /** The owner Peer every authenticated browser connection shares. */
  readonly browserPeer: PeerScope

  /**
   * Whether this deployment accepts authorities beyond loopback: true only
   * when a validated `trustedHosts` entry names a non-loopback hostname.
   */
  readonly allowsRemoteAuthorities: boolean

  /**
   * Compose exact Fetch routes and the shared-channel RPC interceptor.
   * @param channel - shared channel mounted by Connection.
   * @returns Fetch handler for trusted, authenticated requests.
   */
  createSharedFetchHandler(channel: '/api'): ConnectionFetchHandler

  /**
   * Apply Connection's Host/Origin checks and browser authentication to
   * another Web route.
   *
   * **Refuses a non-owner Peer with 403 unless the route opts in.** This primitive answers only
   * "is this an admitted Peer" and discards the principal, so a route built on it cannot see who
   * called and performs no per-caller authorization of its own. On a single-owner Host that was
   * sufficient, because every admitted Peer *was* the owner. Multi-tenant admission breaks that
   * implicit equivalence, which would silently widen every existing consumer from owner-only to
   * any-tenant — so the refusal is the default and a route that can genuinely handle a non-owner
   * must say so. This is the same rule the shared `/api` Fetch handler already applies to exact
   * routes, which "do not pass through the Gateway" and are refused to every non-owner "until each
   * route declares its own access rule".
   * @param request - request headers from the HTTP or upgrade request.
   * @param options - `nonOwner: 'allow'` for a route that authorizes callers itself.
   * @returns rejection status, or undefined when the route may accept the request.
   */
  requestRejection(request: ConnectionTrustRequest, options?: { readonly nonOwner?: 'allow' | 'refuse' }): ConnectionRequestRejection

  /**
   * Admit an HTTP request against its signed browser or API credential and live Peer.
   * @param request - request headers from the HTTP or upgrade request.
   * @returns the credential's Peer, or the rejection status.
   */
  admit(request: ConnectionTrustRequest): PeerAdmission

  /**
   * Put this Host in multi-tenant mode: resolve every admitted request's caller identity through
   * `resolver` instead of admitting it as the local owner.
   *
   * Only one resolver may be registered; a second throws, so two plugins cannot each believe they
   * own identity. The registration belongs to the calling fiber and removing it returns the Host to
   * single-owner behaviour.
   * @param resolver - the deployment's caller-identity resolver.
   * @returns disposer removing it.
   */
  registerPrincipalResolver(resolver: PeerPrincipalResolver): () => void

  /**
   * End Peers that were admitted through the principal resolver: their streams stop, their WebSockets close in
   * every tab, and their HTTP requests in progress are cut off. Work they started, such as an agent turn, goes on.
   *
   * It does not refuse anybody. The next request is resolved again and gets a new Peer when the resolver admits it,
   * so a caller who still has access reconnects, and the resolver must refuse one who has not.
   * The owner's and in-process Peers are never offered.
   * @param matches - whether to end one Peer.
   * @param options - what happens to HTTP requests in progress.
   * @returns how many Peers were ended; their cleanup may still be running.
   */
  endPeers(matches: (peer: AdmittedPeer) => boolean, options: EndPeersOptions): number

  /**
   * Create an independent in-process Peer, disposed with the Context that read `ctx.connection`.
   * @param options - fixed principal and optional interaction participation (default `answer`).
   * @returns a new Peer distinct from every other Peer.
   */
  createPeer(options: { readonly principal: Principal; readonly interactions?: 'answer' | 'none' }): PeerScope

  /**
   * Claim a physical socket for an API Peer; browser sockets share their owner Peer.
   * @param request - authenticated upgrade request headers.
   * @returns the Peer and idempotent release, or 409 for duplicate API ownership.
   * The carrier releases on socket termination or failed upgrade; release removes
   * API admission synchronously without cancelling independent HTTP calls.
   */
  admitConnection(request: ConnectionTrustRequest): ConnectionAdmission

  /**
   * Authenticate one frontend index request, owning a token redirect or 401.
   * The cookie this mints is `Secure` when the mounted Web carrier serves TLS,
   * which only that listener's protocol decides.
   * @param request - root or configured-index HTTP request.
   * @param response - response owned when the result is false.
   * @returns true only when the frontend may serve index.html.
   */
  authorizeIndex(request: ConnectionIndexRequest, response: ConnectionIndexResponse): boolean

  /**
   * Admit one frontend index request and name the Peer the page speaks for.
   * Without a principal resolver this is {@link authorizeIndex} answering with the owner's browser
   * Peer. With one, the resolver alone decides, as on every other admission path, and the page is
   * rendered for the Peer it admitted; a refusal writes 401 or 403. An admitted request that carries
   * the launch-token query then runs the token exchange (303 with the cookie, or 401), so a front
   * door can still mint the cookie it routes on; that cookie admits nobody while the resolver is
   * registered. {@link authorizeIndex} stays
   * owner-only, so an owner tool that serves its own index page is never widened by a resolver.
   * @param request - root or configured-index HTTP request.
   * @param response - response owned when the result is undefined.
   * @returns the admitted Peer, or undefined after the refusal was written.
   */
  admitIndex(request: ConnectionIndexRequest, response: ConnectionIndexResponse): PeerScope | undefined

  /**
   * Add the fresh process token to an ordinary Web application URL.
   * @param baseUrl - clean application URL whose authority and mount are preserved.
   * @returns tokenized URL for initial login; a mount proxy strips its prefix before {@link authorizeIndex}.
   */
  authenticatedUrl(baseUrl: string): string
}

/** Transport-independent Fetch handler used by HTTP and worker carriers. */
export interface ConnectionFetchHandler {
  /**
   * Resolve body handling before the bridge reads any request bytes.
   * @param request - request method and URL available from node:http headers.
   * @returns the registered route's body handling mode.
   */
  requestBodyMode(request: { readonly method: string; readonly url: URL }): ConnectionRequestBodyMode

  /**
   * Dispatch one already-authenticated request.
   * @param request - Fetch request below the shared channel.
   * @param peer - Peer to dispatch as; required, never defaulted.
   * @returns the registered response, a 403 response for an exact route and a non-owner Peer, or a 404 response.
   */
  fetch(request: Request, peer: PeerScope): Promise<Response>
}

/** Client caller for logical RPC channels carried by the current transport. */
export interface ClientConnectionRpc {
  /**
   * Call one endpoint through an already registered logical channel.
   * @param channel - absolute logical channel such as `/api`.
   * @param endpoint - channel-relative endpoint such as `goals/create`.
   * @param payload - channel-owned request payload.
   * @param signal - optional caller cancellation.
   * @returns the endpoint-owned success/error result; correlation stays inside Connection.
   */
  call(
    channel: string,
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<ConnectionRpcResult<unknown>>

  /**
   * Open an in-process logical stream when the selected carrier supplies one.
   * Browser transports omit this method; API Gateway owns their WebSocket mux.
   * @param channel - absolute logical channel such as `/api`.
   * @param endpoint - channel-relative endpoint such as `session/follow`.
   * @param payload - channel-owned request payload.
   * @param signal - caller cancellation for this logical stream.
   * @param uplink - Client uplink items the Host method reads through `invocation.uplink()`.
   * @returns decoded stream values from the in-process carrier.
   */
  readonly open?: (
    channel: string,
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    uplink?: AsyncIterable<unknown>,
  ) => AsyncIterable<unknown>
}
