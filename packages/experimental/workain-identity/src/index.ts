/**
 * Host admission for a dsh Host that harness-control launches for one organization.
 *
 * Registers the Host's principal resolver. Every HTTP request and WebSocket upgrade must carry
 * `X-Workain-Assertion`, minted per request by the harness-control gateway and forwarded by the
 * front door. The resolver verifies it against this launch's key and admits the caller as a
 * `tenant` principal whose role comes from the assertion, or as a `tenant-view` principal when an admin
 * looks at a person's work (`views.ts`); anything else is refused 401. No human is
 * ever admitted as the Host owner: the owner principal stays reserved for in-process Host code.
 *
 * ## Failure direction
 *
 * A registered resolver has no fall-through (`client/connection/src/rpc-host.ts` `admit()`), so a
 * resolver that refuses everything closes the Host. When the key file is missing or invalid, this
 * plugin therefore still registers a resolver, one that refuses every request, and logs the cause.
 * It does not throw: a failed plugin would leave no resolver at all, which admits every request as
 * the owner.
 *
 * ## What the signature does and does not buy
 *
 * The key file is readable by every process running under the Host's uid, agents included, so a
 * local process can mint an assertion for this Host. The signature stops a caller that can reach the
 * loopback port but cannot read the file, and it stops replay across organizations and launches.
 * It is not a boundary against code running as the Host's uid; that needs separate OS users
 * (harness-control#2268 design §5 A4).
 *
 * @module @deepseek-ai/dsh-workain-identity
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionTrustRequest, PeerPrincipalResolver } from '@deepseek-ai/dsh-client-connection'
import { tenantIdentityKey, type TenantPrincipal, type TenantRole } from '@deepseek-ai/dsh-experimental-tenancy/types'
import z from '@deepseek-ai/schemastery'
import { Access } from './access.ts'
import { parseHostKey, verifyAssertion, type HostKey, type VerifiedAssertion } from './assertion.ts'
import { fullAccessAuthority } from './full-access.ts'
import { LAST_SEEN_FILE, lastSeenFile } from './last-seen-file.ts'
import { membersReader } from './members.ts'
import { personSinceReader } from './person-since.ts'
import { People, type CurrentRole, type PersonRef } from './people.ts'
import { POLICY_FILE } from './policy-file.ts'
import { viewCheck } from './view-check.ts'
import { viewKeyOf, type ViewPrincipal } from './view-principal.ts'
import { VIEW_TICK_MS, Views, type WorkainViews } from './views.ts'
import { observeWrittenMessages } from './written-messages.ts'

export {
  ASSERTION_VERSION,
  CLOCK_SKEW_SECONDS,
  MAX_LIFETIME_SECONDS,
  MIN_KEY_BYTES,
  parseHostKey,
  verifyAssertion,
  type AssertionRefusal,
  type AssertionResult,
  type HostKey,
  type VerifiedAssertion,
} from './assertion.ts'
export { viewKeyOf, viewOf, type ViewPrincipal } from './view-principal.ts'
export type { ViewObject } from './view-check.ts'
export type { WorkainViews } from './views.ts'
export { MAX_REMEMBERED_PEOPLE, type CurrentRole, type PersonRef } from './people.ts'

/** The header the front door sets from the gateway's answer; the proxy strips any client copy. */
export const ASSERTION_HEADER = 'x-workain-assertion'

/**
 * The header in which the web client reports how long ago its page was used: `USER_INPUT_AGE_HEADER` in
 * `client/connection/src/client/user-input.ts`. Repeated here, so that a core without it cannot stop this plugin
 * from loading. The page sets it, so it is what the person's own browser says, and it only ever moves their own time.
 */
export const USER_INPUT_AGE_HEADER = 'x-dsh-user-input-age-ms'

/** What this Host knows about the organization it serves. */
export interface WorkainIdentity {
  /**
   * The organization id from the key file, as a decimal string; the `tenantId` of every admitted
   * principal. `undefined` when the key file could not be read, in which case every request is refused.
   */
  readonly organizationId: string | undefined
  /**
   * This person's role as last verified since the plugin started. Of two assertions the later issued one decides,
   * except that an older or equally old one can still lower the role until a strictly newer one arrives.
   *
   * `undefined` means the role is not known: no request of theirs was verified since the plugin started, or they
   * were forgotten at the bound ({@link MAX_REMEMBERED_PEOPLE}). It is never a permission. A caller must refuse
   * admin-only actions on it, whatever {@link lastSeenAtMs} says and whatever role a message recorded.
   * @param person - the tenant and subject to look up; a `TenantPrincipal` can be passed as it is.
   * @returns the role as last verified, or `undefined` when it is not known.
   */
  currentRole(person: PersonRef): CurrentRole | undefined
  /**
   * When this person last used an open page or wrote a message, in Unix milliseconds on the Host clock. An open page
   * that nobody touches does not count, whatever requests it makes. Survives a restart, up to an hour behind.
   * Someone never seen counts from the start of the record, and nobody counts from before harness-control added or
   * linked them. So a time does not mean the person was ever here, that they were seen since the Host started, or
   * that they have a role.
   *
   * `undefined` for a person of another organization, and for everyone when the key file is unusable.
   * @param person - the tenant and subject to look up; a `TenantPrincipal` can be passed as it is.
   * @returns the last-seen time in Unix milliseconds, never ahead of the Host clock, or `undefined`.
   */
  lastSeenAtMs(person: PersonRef): number | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The organization this Host admits callers for; see {@link WorkainIdentity}. */
    workainIdentity: WorkainIdentity
    /** What harness-control said yes to in each open view. Absent when this Host cannot ask; it then admits no view. */
    workainViews: WorkainViews
  }
}

/** Deployment configuration. */
export interface Config {
  /** Absolute path of the key file the gateway writes before launch: `DSH_HOME/.workain/identity.key`. */
  readonly keyFile: string
  /** How often open connections are compared with the members list, in milliseconds. Default: 1000. */
  readonly accessCheckMs?: number
  /**
   * How long a members list written within this time after an assertion must stand before it counts against that
   * assertion, in milliseconds. It covers a list put together just before the person was added. Default: 5000.
   */
  readonly membersSettleMs?: number
  /** How long a connection lasts without a new assertion for its person, in milliseconds. Default: 15 minutes. */
  readonly maxUnconfirmedMs?: number
  /** harness-control base URL, asked about every view. Without it no view is admitted. */
  readonly hcUrl?: string
}

/** The configuration after the schema supplied every default. */
type ResolvedConfig = Required<Omit<Config, 'hcUrl'>> & Pick<Config, 'hcUrl'>

/** Longest time one question about a view may take. Two fit into the life of a yes. */
const VIEW_CHECK_TIMEOUT_MS = 4000

/** Longest delay Node's timers take. */
const MAX_TIMER_MS = 2_147_483_647

export const Config: z<Config> = z.object({
  keyFile: z.string().required(),
  accessCheckMs: z.natural().min(1).max(MAX_TIMER_MS).default(1000),
  membersSettleMs: z.natural().default(5000),
  maxUnconfirmedMs: z.natural().min(1).default(15 * 60 * 1000),
  hcUrl: z.string(),
})

/**
 * Map a harness-control membership role onto the tenancy role it grants inside this Host.
 * @param role - the membership role in the assertion.
 * @returns the tenancy roles the principal holds.
 */
export function tenantRolesOf(role: VerifiedAssertion['role']): readonly TenantRole[] {
  switch (role) {
    case 'admin':
      return ['tenant-admin']
    case 'member':
      return ['tenant-member']
    /* v8 ignore next 2 -- closed union. */
    default:
      throw new Error(`workain-identity: unknown role ${JSON.stringify(role satisfies never)}`)
  }
}

/** Read one header from either representation `ConnectionTrustRequest` allows; ambiguous reads as absent. */
function header(headers: ConnectionTrustRequest['headers'], name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined
  const value = (headers as Readonly<Record<string, string | readonly string[] | undefined>>)[name]
  if (Array.isArray(value)) return value.length === 1 ? value[0] : undefined
  return typeof value === 'string' ? value : undefined
}

/**
 * Build the resolver for one launch.
 * @param hostKey - this launch's key, or `undefined` to refuse every request.
 * @param nowSeconds - clock, in Unix seconds.
 * @param onRefusal - observer of each refusal's cause, for logging.
 * @param onVerified - observer of each admitted assertion, with the role it was admitted with and how long ago the
 *   request says its page was used, in milliseconds.
 * @param decide - the role to admit a verified assertion with, or `undefined` to refuse it.
 * @param requested - told of each request in a view; without it every view is refused. None of the other observers
 *   hears of a view, so it moves nobody's role or last-seen time.
 * @returns the resolver to register.
 */
export function createResolver(
  hostKey: HostKey | undefined,
  nowSeconds: () => number,
  onRefusal: (cause: string) => void = () => {},
  onVerified: (assertion: VerifiedAssertion, inputAgeMs: number | undefined) => void = () => {},
  decide: (assertion: VerifiedAssertion) => VerifiedAssertion['role'] | undefined = assertion => assertion.role,
  requested?: (view: ViewPrincipal) => void,
): PeerPrincipalResolver {
  return (request) => {
    if (hostKey === undefined) {
      onRefusal('no-key')
      return { rejection: 401 }
    }
    const result = verifyAssertion(header(request.headers, ASSERTION_HEADER), hostKey, nowSeconds())
    if (!result.ok) {
      onRefusal(result.refusal)
      return { rejection: 401 }
    }
    if ('view' in result) {
      if (requested === undefined) {
        onRefusal('views-unavailable')
        return { rejection: 401 }
      }
      requested(result.view)
      return { principal: result.view, peerKey: viewKeyOf(result.view) }
    }
    const role = decide(result.assertion)
    if (role === undefined) {
      onRefusal('no-longer-a-member')
      return { rejection: 401 }
    }
    const assertion = { ...result.assertion, role }
    const principal: TenantPrincipal = {
      kind: 'tenant',
      tenantId: assertion.organizationId,
      subjectId: String(assertion.userId),
      roles: tenantRolesOf(assertion.role),
      displayName: assertion.username,
    }
    onVerified(assertion, inputAgeOf(request))
    // The role is part of the Peer key, so a role change admits the next request as a new Peer
    // instead of reusing one whose access snapshot was computed for the old role.
    return { principal, peerKey: peerKeyOf(principal, role) }
  }
}

/** The reported age of the last input; anything but a plain number of milliseconds reads as no report. */
function inputAgeOf(request: ConnectionTrustRequest): number | undefined {
  const value = header(request.headers, USER_INPUT_AGE_HEADER)
  return value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : undefined
}

/** The Peer key of one person in one role. */
function peerKeyOf(person: PersonRef, role: VerifiedAssertion['role']): string {
  return `${tenantIdentityKey(person)}:${role}`
}

/** Read the key file; `undefined` with a logged cause when it is missing or invalid. */
function readHostKey(ctx: Context, path: string): HostKey | undefined {
  try {
    return parseHostKey(readFileSync(path, 'utf8'))
  } catch (error) {
    ctx.logger.error(`workain-identity: cannot use the key file ${JSON.stringify(path)}; every request is refused until the Host restarts with a valid one`)
    ctx.logger.error(error)
    return undefined
  }
}

/**
 * Mount organization admission.
 * @param ctx - owning Host plugin Context; must provide `connection`.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const hostKey = readHostKey(ctx, config.keyFile)
  const directory = dirname(config.keyFile)
  const people = hostKey === undefined
    ? undefined
    : new People(hostKey.organizationId, lastSeenFile(join(directory, LAST_SEEN_FILE), hostKey.organizationId), ctx.logger,
      personSinceReader(join(directory, POLICY_FILE), (cause) => {
        ctx.logger.warn(`workain-identity: the agent policy file is ${cause}; the last good personSince stays in use`)
      }), () => Date.now())
  // Before `workainIdentity`: what waits for that one reads this one when it starts.
  const views = hostKey === undefined ? undefined : provideViews(ctx, config as ResolvedConfig, hostKey)
  if (hostKey !== undefined) provideFullAccessAuthority(ctx, config, hostKey)
  // Frozen, so no other plugin replaces an answer by accident. In-process code is trusted; this is no boundary.
  ctx.provide('workainIdentity', Object.freeze({
    organizationId: hostKey?.organizationId,
    currentRole: person => people?.currentRole(person),
    lastSeenAtMs: person => people?.lastSeenAtMs(person),
  } satisfies WorkainIdentity))
  if (people !== undefined) observeWrittenMessages(ctx, (author, timeMs) => { people.wrote(author, timeMs) })
  ctx.inject(['connection'], (scope) => {
    const access = hostKey === undefined ? undefined : watchAccess(scope, config as ResolvedConfig, hostKey.organizationId)
    const resolver = createResolver(hostKey, () => Math.floor(Date.now() / 1000), (cause) => {
      scope.logger.debug(`workain-identity: refused a request (${cause})`)
    }, (assertion, inputAgeMs) => { people?.verified(assertion, inputAgeMs) }, access && (assertion => access.admit(assertion)),
    views && ((view) => { views.requested(view) }))
    scope.effect(() => scope.connection.registerPrincipalResolver(resolver), 'workain-identity: principal resolver')
  })
}

/** Provide `fullAccessAuthority`, for as long as `ctx` lives; nothing without a harness-control URL. */
function provideFullAccessAuthority(ctx: Context, { hcUrl }: Config, hostKey: HostKey): void {
  if (hcUrl === undefined || hcUrl === '') return
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() }, 'workain-identity: full access')
  ctx.provide('fullAccessAuthority', Object.freeze(fullAccessAuthority({
    baseUrl: hcUrl,
    hostKey,
    timeoutMs: VIEW_CHECK_TIMEOUT_MS,
    signal: lifetime.signal,
    onRefusal: (cause) => { ctx.logger.warn(`workain-identity: no yes for full access (${cause})`) },
  })))
}

/** Provide `workainViews`, for as long as `ctx` lives; nothing without a harness-control URL. */
function provideViews(ctx: Context, config: ResolvedConfig, hostKey: HostKey): Views | undefined {
  if (config.hcUrl === undefined || config.hcUrl === '') return undefined
  const lifetime = new AbortController()
  const views = new Views({
    check: viewCheck({
      baseUrl: config.hcUrl,
      hostKey,
      timeoutMs: VIEW_CHECK_TIMEOUT_MS,
      signal: lifetime.signal,
      onRefusal: (cause) => { ctx.logger.debug(`workain-identity: no yes for a view (${cause})`) },
    }),
    end: (key) => { ctx.connection.endPeers(({ peerKey }) => peerKey === key, { transfers: 'end' }) },
    elapsed: () => performance.now(),
    every: (run) => {
      const timer = setInterval(run, VIEW_TICK_MS)
      timer.unref()
      return () => { clearInterval(timer) }
    },
    maxIdleMs: config.maxUnconfirmedMs,
  })
  ctx.effect(() => () => {
    lifetime.abort()
    views.dispose()
  }, 'workain-identity: views')
  ctx.provide('workainViews', views)
  return views
}

/** End the connections of people who lost access or got another role, for as long as `scope` lives. */
function watchAccess(scope: Context, config: ResolvedConfig, organizationId: string): Access {
  const access = new Access(
    membersReader(join(dirname(config.keyFile), POLICY_FILE), (cause) => {
      scope.logger.warn(`workain-identity: the agent policy file is ${cause}; the last good members list stays in use`)
    }),
    (subjectId, role) => peerKeyOf({ tenantId: organizationId, subjectId }, role),
    (peerKeys, cause) => {
      const ended = scope.connection.endPeers(({ peerKey }) => peerKeys.has(peerKey), { transfers: cause === 'changed' ? 'end' : 'finish' })
      if (ended > 0) scope.logger.info(`workain-identity: ended the connections of ${ended} admitted caller(s) (${cause})`)
    },
    { settleMs: config.membersSettleMs, maxUnconfirmedMs: config.maxUnconfirmedMs },
    { now: () => Date.now(), elapsed: () => performance.now() },
  )
  scope.effect(() => {
    const timer = setInterval(() => { access.check() }, config.accessCheckMs)
    timer.unref()
    return () => { clearInterval(timer) }
  }, 'workain-identity: access check')
  return access
}

export const name = 'workain-identity'
export const inject = ['connection']
