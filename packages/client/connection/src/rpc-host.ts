/** Host registry and HTTP adapter for generic Connection RPC channels. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context, Service } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { PeerId, PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionInteractions } from './connect-protocol.ts'
import {
  RpcId,
  type ClientRequest,
  type RpcId as RpcIdType,
} from './rpc.ts'
import { clientRequestSchema } from './rpc-schema.ts'
import { bridge } from './http-bridge.ts'
import { isRemoteAuthority, isTrustedApiRequest } from './api-request-trust.ts'
import { API_PATH } from './api-path.ts'
import type { BrowserAuth } from './browser-auth.ts'
import { Peer } from './peer.ts'
import type {
  AdmittedPeer,
  EndPeersOptions,
  PeerAdmission,
  ConnectionAdmission,
  ConnectionIndexRequest,
  ConnectionIndexResponse,
  ConnectionFetchAdmission,
  ConnectionFetchAdmissionAnswer,
  ConnectionFetchAdmissionRequest,
  ConnectionFetchRoute,
  ConnectionFetchHandler,
  HostConnectionFetch,
  ConnectionRpcEndpointMatcher,
  ConnectionRpcFailure,
  ConnectionRpcHandler,
  ConnectionRpcResult,
  ConnectionRequestRejection,
  ConnectionTrustRequest,
  HostConnectionHandle,
  HostConnectionRpc,
  PeerPrincipalResolver,
} from './rpc.ts'

const INVALID_REQUEST_RPC_ID = RpcId('invalid-request')
const CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/

interface PeerRecord {
  readonly peer: Peer
  ownsSocket: boolean
}

/** One HTTP request a Peer is being served; see {@link HostConnectionService.whileInProgress}. */
interface RequestInProgress {
  readonly request: Pick<IncomingMessage, 'complete'>
  readonly response: Pick<ServerResponse, 'headersSent' | 'destroy'>
}

interface ConnectionRpcInterceptor {
  readonly matches: ConnectionRpcEndpointMatcher
  readonly fetchHandler: ConnectionFetchHandler
}

interface RegisteredFetchRoute {
  readonly methods: ReadonlySet<string>
  readonly requestBody: ConnectionFetchRoute['requestBody']
  readonly fetch: ConnectionFetchRoute['fetch']
}

interface ConnectionServerResponse {
  readonly type: 'server-response'
  readonly rpcId: RpcIdType
  readonly result: ConnectionRpcResult<unknown>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Connection transport and RPC registrations. */
    connection: HostConnectionHandle
  }
}

/** Host Connection service whose channel registrations belong to the caller fiber. */
export class HostConnectionService extends Service implements HostConnectionHandle {
  /** The Peer every authenticated browser connection shares. */
  readonly browserPeer: PeerScope
  private readonly peers = new Map<PeerId, PeerRecord>()
  private readonly owner: Context
  private disposed = false
  private readonly interceptors = new Map<string, ConnectionRpcInterceptor>()
  private readonly fetchRoutes = new Map<string, RegisteredFetchRoute>()
  /** Non-owner admission for exact Fetch routes; absent means owner-only. */
  private fetchAdmission: ConnectionFetchAdmission | undefined
  /** Multi-tenant caller-identity resolver; absent on a single-owner Host. */
  private principalResolver: PeerPrincipalResolver | undefined
  /** One Peer per resolved caller key, so a caller's streams and interactions stay one Peer. */
  private readonly tenantPeers = new Map<string, Peer>()
  /** HTTP requests being served, by Peer; an entry leaves the set when its request settles. */
  private readonly inProgress = new Map<PeerScope, Set<RequestInProgress>>()
  /**
   * This launch is a multi-tenant Host (harness-control#2443 N1): a principal resolver is required,
   * and no request is ever admitted as the owner. Without one registered -- the identity plugin is
   * installed but crashed, failed to activate, or has not mounted yet -- every admission path
   * refuses 401 instead of falling back to the owner cookie. Set from the launch marker
   * latched at boot (`tenant-admission.ts`).
   */
  private readonly requirePrincipalResolver: boolean

  readonly allowsRemoteAuthorities: boolean

  /**
   * Provide the Host half over the active HTTP server.
   * @param ctx - owning Connection plugin context.
   * @param trustedHosts - deployment authorities accepted by the Host/Origin fence.
   * @param browserAuth - process token and persistent browser-session owner.
   */
  constructor(
    ctx: Context,
    private readonly trustedHosts: readonly string[],
    private readonly browserAuth: BrowserAuth,
    options: { readonly requirePrincipalResolver?: boolean } = {},
  ) {
    super(ctx, 'connection')
    this.owner = ctx
    this.requirePrincipalResolver = options.requirePrincipalResolver === true
    this.browserPeer = new Peer(ctx, { principal: { kind: 'owner' } })
    ctx.effect(() => async () => {
      this.disposed = true
      const peers = [
        this.browserPeer,
        ...Array.from(this.peers.values(), record => record.peer),
        ...Array.from(this.tenantPeers.values()),
      ]
      this.peers.clear()
      this.tenantPeers.clear()
      await Promise.all(peers.map(peer => peer.dispose()))
    }, 'client-connection: Peer scopes')
    this.allowsRemoteAuthorities = trustedHosts.some(isRemoteAuthority)
  }

  /** Generic channel registry scoped to the Context reading this service. */
  get rpc(): HostConnectionRpc {
    const owner = this.ctx
    return {
      handle: (channel, handler) => this.register(owner, channel, handler),
      intercept: (channel, matches, handler) =>
        this.registerInterceptor(owner, channel, matches, handler),
    }
  }

  /** Exact Fetch-route registry scoped to the Context reading this service. */
  get fetch(): HostConnectionFetch {
    const owner = this.ctx
    return {
      register: route => this.registerFetchRoute(owner, route),
      registerAdmission: admission => this.registerFetchAdmission(owner, admission),
    }
  }

  /**
   * Apply the Host/Origin fence, require an authenticated live Peer, and refuse a non-owner
   * unless the route opts in. See the handle's own contract for why the refusal is the default.
   */
  requestRejection(
    request: ConnectionTrustRequest,
    options: { readonly nonOwner?: 'allow' | 'refuse' } = {},
  ): ConnectionRequestRejection {
    const admission = this.admit(request)
    if ('rejection' in admission) return admission.rejection
    // Routes reached through this primitive ask nothing of `remoteAccess` and never see the
    // principal, so before multi-tenant admission existed "admitted" was equivalent to "the
    // owner" and that was a safe check. Making admission able to return a non-owner silently
    // re-meant every such route -- so every one of them keeps its pre-existing owner-only
    // semantics by default, and widening one is an explicit, reviewable act at its call site.
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- other packages merge non-owner kinds into PrincipalMap.
    if (options.nonOwner !== 'allow' && admission.peer.principal.kind !== 'owner') return 403
    return undefined
  }

  /** Browser requests share an owner Peer; API HTTP does not depend on an attached socket. */
  admit(request: ConnectionTrustRequest): PeerAdmission {
    if (!this.isTrusted(request)) return { rejection: 403 }
    if (this.disposed) return { rejection: 401 }
    const secure = this.owner.get('webServer')?.protocol === 'https:'
    // Multi-tenant mode: the resolver is the ONLY source of caller identity. Deliberately placed
    // before every owner path and deliberately without a fall-through -- a request this resolver
    // cannot identify must be rejected, never admitted as the Host's owner, which would hand it
    // every object on the Host because `decide()` does not check the owner at all.
    const resolver = this.principalResolver
    if (resolver !== undefined) return this.admitResolved(resolver, request)
    // harness-control#2443 N1: a multi-tenant launch whose resolver is absent is closed, not
    // single-owner. The owner cookie a front door brokers must never admit anyone here.
    if (this.requirePrincipalResolver) return { rejection: 401 }
    if (this.browserAuth.isAuthenticated(request, secure)) return { peer: this.browserPeer }
    const id = this.browserAuth.authenticateApi(request, secure)
    const record = id === undefined ? undefined : this.peers.get(id)
    return record === undefined ? { rejection: 401 } : { peer: record.peer }
  }

  /**
   * Admit one request through the multi-tenant resolver.
   *
   * A resolver that throws is treated as a refusal, not as an absent resolver: an identity layer
   * that fails must close the door rather than open it.
   */
  private admitResolved(resolver: PeerPrincipalResolver, request: ConnectionTrustRequest): PeerAdmission {
    let resolved: ReturnType<PeerPrincipalResolver>
    try {
      resolved = resolver(request)
    } catch (error) {
      this.owner.logger.warn('client-connection: the principal resolver threw; rejecting the request')
      this.owner.logger.warn(error)
      return { rejection: 401 }
    }
    if ('rejection' in resolved) return resolved
    const existing = this.tenantPeers.get(resolved.peerKey)
    if (existing !== undefined) return { peer: existing }
    const peer = new Peer(this.owner, { principal: resolved.principal })
    this.tenantPeers.set(resolved.peerKey, peer)
    return { peer }
  }

  /** Register the deployment's caller-identity resolver; see the handle's own contract. */
  registerPrincipalResolver(resolver: PeerPrincipalResolver): () => void {
    const dispose = this.ctx.effect(() => {
      if (this.principalResolver !== undefined) {
        throw new Error('connection: a principal resolver is already registered')
      }
      this.principalResolver = resolver
      return async () => {
        this.principalResolver = undefined
        const peers = Array.from(this.tenantPeers.values())
        this.tenantPeers.clear()
        await Promise.all(peers.map(peer => peer.dispose()))
      }
    }, 'client-connection: principal resolver')
    return () => { void dispose() }
  }

  endPeers(matches: (peer: AdmittedPeer) => boolean, options: EndPeersOptions): number {
    const ended = [...this.tenantPeers].filter(([peerKey, peer]) => matches({ principal: peer.principal, peerKey }))
    for (const [peerKey, peer] of ended) {
      // Removed first: admission returns whatever is in the map, and a disposed Peer there would lock its caller out.
      this.tenantPeers.delete(peerKey)
      for (const { request, response } of this.inProgress.get(peer) ?? []) {
        const transferring = !request.complete || response.headersSent
        if (options.transfers === 'end' || !transferring) response.destroy()
      }
      peer.dispose().catch((error: unknown) => {
        this.owner.logger.warn('client-connection: cleaning up an ended Peer failed')
        this.owner.logger.warn(error)
      })
    }
    return ended.length
  }

  /**
   * Serve one admitted HTTP request, so that {@link endPeers} can cut it off.
   * @param peer - the Peer the request was admitted as.
   * @param request - the request.
   * @param response - its response; destroyed when the Peer is ended.
   * @param serve - answers the request.
   */
  async whileInProgress(
    peer: PeerScope, request: RequestInProgress['request'], response: RequestInProgress['response'], serve: () => Promise<void>,
  ): Promise<void> {
    const entry: RequestInProgress = { request, response }
    const entries = this.inProgress.get(peer) ?? new Set()
    this.inProgress.set(peer, entries.add(entry))
    try {
      await serve()
    } finally {
      entries.delete(entry)
      if (entries.size === 0) this.inProgress.delete(peer)
    }
  }

  /** Create one in-process Peer owned by the Context that read this service. */
  createPeer(options: { readonly principal: Principal; readonly interactions?: ConnectionInteractions }): PeerScope {
    return new Peer(this.ctx, options)
  }

  /** Claim API socket ownership synchronously; callers release on termination or failed upgrade. */
  admitConnection(request: ConnectionTrustRequest): ConnectionAdmission {
    const admission = this.admit(request)
    if ('rejection' in admission) return admission
    const record = this.peers.get(admission.peer.id)
    if (record === undefined) return { ...admission, release: () => Promise.resolve() }
    if (record.ownsSocket) return { rejection: 409 }
    record.ownsSocket = true
    let released: Promise<void> | undefined
    return {
      peer: record.peer,
      release: () => {
        if (released !== undefined) return released
        this.peers.delete(record.peer.id)
        released = record.peer.dispose()
        return released
      },
    }
  }

  private isTrusted(request: ConnectionTrustRequest): boolean {
    const carrier = this.owner.get('webServer')
    return isTrustedApiRequest(request, this.trustedHosts, carrier?.host, carrier?.protocol ?? 'http:')
  }

  private publishPeer(interactions: ConnectionInteractions): PeerId {
    const peer = new Peer(this.owner, { principal: { kind: 'owner' }, interactions })
    this.peers.set(peer.id, { peer, ownsSocket: false })
    return peer.id
  }

  /**
   * Authenticate and publish a credential before sending the connect redirect.
   * @param request - launch-token request on /connect.
   * @param response - response owned to completion.
   */
  authorizeConnect(request: ConnectionIndexRequest, response: ConnectionIndexResponse): void {
    if (!this.isTrusted(request) || this.disposed) {
      response.writeHead(this.disposed ? 401 : 403)
      response.end(this.disposed ? 'unauthorized' : 'forbidden')
      return
    }
    // harness-control#2443 N1: no owner API Peer is ever minted on a multi-tenant launch.
    if (this.requirePrincipalResolver) {
      response.writeHead(401, { 'cache-control': 'no-store' })
      response.end('unauthorized')
      return
    }
    this.browserAuth.authorizeConnect(request, response,
      this.owner.get('webServer')?.protocol === 'https:', interactions => this.publishPeer(interactions))
  }

  /**
   * Authenticate an index request; native TLS listeners mint Secure cookies.
   */
  authorizeIndex(request: ConnectionIndexRequest, response: ConnectionIndexResponse): boolean {
    const peer = this.admitIndex(request, response)
    if (peer === undefined) return false
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- other packages merge non-owner kinds into PrincipalMap.
    if (peer.principal.kind === 'owner') return true
    writeIndexRefusal(response, 403)
    return false
  }

  admitIndex(request: ConnectionIndexRequest, response: ConnectionIndexResponse): PeerScope | undefined {
    if (this.principalResolver === undefined && this.requirePrincipalResolver) {
      // harness-control#2443 N1: neither the owner cookie nor the launch-token exchange that mints
      // it is honoured while a multi-tenant launch has no resolver. `admit()` refuses 401 (or 403
      // for an untrusted authority) on exactly this state.
      const admission = this.admit(request)
      writeIndexRefusal(response, 'rejection' in admission ? admission.rejection : 401)
      return undefined
    }
    if (this.principalResolver === undefined) {
      return this.browserAuth.authorizeIndex(request, response, this.ctx.get('webServer')?.protocol === 'https:')
        ? this.browserPeer
        : undefined
    }
    const admission = this.admit(request)
    if (!('peer' in admission)) {
      writeIndexRefusal(response, admission.rejection)
      return undefined
    }
    // A front door bootstraps its per-Host credential with the launch-token exchange
    // (`GET /?token=`) and routes on the cookie it mints. The resolver has already admitted this
    // request, so the exchange runs only for an admitted caller; it writes the 303 with the cookie,
    // or 401 for a wrong token. The cookie admits nobody here: with a resolver, admit() ignores it.
    /* v8 ignore next -- node:http always supplies url on server requests. */
    if (new URL(request.url ?? '/', 'http://dsh.invalid').searchParams.has('token')) {
      this.browserAuth.authorizeIndex(request, response, this.ctx.get('webServer')?.protocol === 'https:')
      return undefined
    }
    return admission.peer
  }

  /** Add this process's launch token to the clean application URL. */
  authenticatedUrl(baseUrl: string): string {
    return this.browserAuth.authenticatedUrl(baseUrl)
  }

  /**
   * Compose one shared-channel Fetch handler from exact routes and its interceptor.
   * @param channel - shared channel mounted by Connection.
   * @returns Fetch handler that selects one owner or returns 404.
   */
  createSharedFetchHandler(
    channel: '/api',
  ): ConnectionFetchHandler {
    return {
      requestBodyMode: ({ method, url }) => {
        const route = this.fetchRoutes.get(url.pathname)
        return route?.methods.has(method) === true ? route.requestBody : 'buffered'
      },
      fetch: (request, peer) => {
        const pathname = new URL(request.url).pathname
        const route = this.fetchRoutes.get(pathname)
        if (route?.methods.has(request.method) === true) {
          // Exact routes bypass Gateway access checks, so a non-owner reaches one only when the
          // deployment's admission admits that request.
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- other packages merge non-owner kinds into PrincipalMap.
          if (peer.principal.kind !== 'owner') {
            const answer = (admitted: ConnectionFetchAdmissionAnswer): Promise<Response> => {
              if (admitted === 'no-store') return route.fetch(request).then(notStored)
              return admitted ? route.fetch(request) : Promise.resolve(new Response('forbidden', { status: 403 }))
            }
            const admitted = this.admitsFetch({ path: pathname, method: request.method, url: new URL(request.url), peer })
            // The connection may have ended while the answer was on its way.
            return admitted instanceof Promise ? admitted.then(late => answer(peer.signal.aborted ? false : late)) : answer(admitted)
          }
          return route.fetch(request)
        }
        const endpoint = endpointFromPath(channel, pathname)
        const interceptor = this.interceptors.get(channel)
        if (endpoint === undefined || interceptor === undefined || !interceptor.matches(endpoint)) {
          return Promise.resolve(new Response('not found', { status: 404 }))
        }
        return interceptor.fetchHandler.fetch(request, peer)
      },
    }
  }

  /** The registered admission's answer; absent, false, throwing or rejecting all refuse. */
  private admitsFetch(request: ConnectionFetchAdmissionRequest): ConnectionFetchAdmissionAnswer | Promise<ConnectionFetchAdmissionAnswer> {
    const admission = this.fetchAdmission
    if (admission === undefined) return false
    const failed = (error: unknown): false => {
      this.owner.logger.warn(`client-connection: the Fetch admission threw for ${request.path}; refusing the request`)
      this.owner.logger.warn(error)
      return false
    }
    try {
      const admitted = admission(request)
      return admitted instanceof Promise ? admitted.catch(failed) : admitted
    } catch (error) {
      return failed(error)
    }
  }

  private registerFetchAdmission(owner: Context, admission: ConnectionFetchAdmission): () => void {
    const dispose = owner.effect(() => {
      if (this.fetchAdmission !== undefined) throw new Error('connection: a Fetch admission is already registered')
      this.fetchAdmission = admission
      return () => { this.fetchAdmission = undefined }
    }, 'client-connection: Fetch admission')
    return () => { void dispose() }
  }

  private registerFetchRoute(
    owner: Context,
    route: ConnectionFetchRoute,
  ): () => Promise<void> {
    assertFetchRoute(route)
    const registered: RegisteredFetchRoute = {
      methods: new Set(route.methods),
      requestBody: route.requestBody,
      fetch: route.fetch,
    }
    return owner.effect(() => {
      if (this.fetchRoutes.has(route.path)) {
        throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
      }
      this.fetchRoutes.set(route.path, registered)
      return () => { this.fetchRoutes.delete(route.path) }
    }, `client-connection: ${route.path} Fetch route`)
  }

  private register(
    owner: Context,
    channel: string,
    handler: ConnectionRpcHandler,
  ): () => Promise<void> {
    assertChannel(channel)
    const fetchHandler = rpcFetchHandler(channel, handler)
    const route: WebRoute = {
      kind: 'prefix',
      path: channel,
      handler: async (req, res) => {
        const admission = this.admit(req)
        if ('rejection' in admission) {
          res.writeHead(admission.rejection)
          res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
        await this.whileInProgress(admission.peer, req, res, () => bridge(req, res, fetchHandler, admission.peer))
      },
    }
    return owner.effect(
      () => owner.webServer.register(route),
      `client-connection: ${channel} rpc channel`,
    )
  }

  private registerInterceptor(
    owner: Context,
    channel: string,
    matches: ConnectionRpcEndpointMatcher,
    handler: ConnectionRpcHandler,
  ): () => Promise<void> {
    if (channel !== API_PATH) {
      throw new Error(`connection: invalid shared RPC channel ${JSON.stringify(channel)}`)
    }
    const interceptor: ConnectionRpcInterceptor = {
      matches,
      fetchHandler: rpcFetchHandler(channel, handler),
    }
    return owner.effect(() => {
      if (this.interceptors.has(channel)) {
        throw new Error(`connection: shared RPC channel ${JSON.stringify(channel)} already has an interceptor`)
      }
      this.interceptors.set(channel, interceptor)
      return () => {
        this.interceptors.delete(channel)
      }
    }, `client-connection: ${channel} rpc interceptor`)
  }
}

/** The same response, which no cache may keep. */
function notStored(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('cache-control', 'no-store')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function rpcFetchHandler(
  channel: string,
  handler: ConnectionRpcHandler,
): ConnectionFetchHandler {
  return {
    requestBodyMode: () => 'buffered',
    async fetch(request: Request, peer: PeerScope): Promise<Response> {
      const endpoint = endpointFromPath(channel, new URL(request.url).pathname)
      if (request.method !== 'POST' || endpoint === undefined) {
        return new Response('not found', { status: 404 })
      }

      const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (mediaType !== 'application/json') {
        return new Response('content type must be application/json', { status: 415 })
      }

      let body: unknown
      try {
        body = await request.json()
      } catch {
        return new Response('body is not JSON', { status: 400 })
      }

      const envelope = clientRequestSchema.safeParse(body)
      if (!envelope.success) {
        return invalidEnvelopeResponse(body, envelope.error.issues)
      }
      const message: ClientRequest = envelope.data
      if (message.method !== endpoint) {
        return errorResponse(message.rpcId, {
          code: 'gateway/bad-request',
          message: `method ${JSON.stringify(message.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
          details: { issues: [] },
        })
      }

      try {
        const result = await handler(endpoint, message.payload, request.signal, peer)
        return fullResponse(message.rpcId, result)
      } catch (error) {
        return new Response(`handler failure: ${String(error)}`, { status: 500 })
      }
    },
  }
}

function invalidEnvelopeResponse(body: unknown, issues: readonly object[]): Response {
  const rawId = (body as { rpcId?: unknown } | null)?.rpcId
  const rpcId = typeof rawId === 'string' ? RpcId(rawId) : INVALID_REQUEST_RPC_ID
  return errorResponse(rpcId, {
    code: 'gateway/bad-request',
    message: 'invalid client-request message',
    details: { issues },
  })
}

function endpointFromPath(channel: string, pathname: string): string | undefined {
  if (!pathname.startsWith(`${channel}/`)) return undefined
  const endpoint = pathname.slice(channel.length + 1)
  const segments = endpoint.split('/')
  if (segments.some(segment =>
    segment === '' || segment === '.' || segment === '..' || !ENDPOINT_SEGMENT_PATTERN.test(segment))) {
    return undefined
  }
  return endpoint
}

function errorResponse(rpcId: RpcIdType, error: ConnectionRpcFailure): Response {
  return fullResponse(rpcId, { ok: false, error })
}

function fullResponse(rpcId: RpcIdType, result: Awaited<ReturnType<ConnectionRpcHandler>>): Response {
  if (!result.ok) {
    const body: ConnectionServerResponse = { type: 'server-response', rpcId, result }
    return Response.json(body)
  }
  const { attachments, ...success } = result
  const body: ConnectionServerResponse = { type: 'server-response', rpcId, result: success }
  if (attachments === undefined || attachments.length === 0) return Response.json(body)
  const parts = new FormData()
  const attachmentMetadata = attachments.map((attachment, index) => {
    const part = `bytes-${index}`
    // FileSystem bytes may have SharedArrayBuffer backing, which BlobPart excludes.
    parts.set(part, new Blob([new Uint8Array(attachment.bytes)]))
    return { path: [...attachment.path], codec: 'bytes' as const, part }
  })
  parts.set('metadata', JSON.stringify({ ...body, attachments: attachmentMetadata }))
  return new Response(parts)
}

function assertChannel(channel: string): void {
  if (!CHANNEL_PATTERN.test(channel) || channel === '/api') {
    throw new Error(`connection: invalid or reserved RPC channel ${JSON.stringify(channel)}`)
  }
}

function assertFetchRoute(route: ConnectionFetchRoute): void {
  if (endpointFromPath(API_PATH, route.path) === undefined) {
    throw new Error(`connection: invalid exact Fetch route ${JSON.stringify(route.path)}`)
  }
  if (route.methods.length === 0) {
    throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} declares no methods`)
  }
  const methods = new Set(route.methods)
  if (methods.size !== route.methods.length) {
    throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} repeats a method`)
  }
}

/** Write a plain refusal for an index request the resolver did not admit. */
function writeIndexRefusal(response: ConnectionIndexResponse, status: 401 | 403): void {
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
  response.end(status === 401 ? 'unauthorized' : 'forbidden')
}
