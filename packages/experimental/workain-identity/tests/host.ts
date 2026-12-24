/** The real plugin on a real cordis Context, session store and agent inbox; only the connection is a stand-in. */
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import type { AdmittedPeer, EndPeersOptions, PeerPrincipalResolver } from '@deepseek-ai/dsh-client-connection'
import SessionStore, { SessionId, type Session, type UserMessage } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, vi } from 'vitest'
import * as identityPlugin from '../src/index.ts'

export const KEY = Buffer.alloc(32, 5)
/** The start of every test, in Unix seconds. */
export const T0 = 1765000000
export const HOUR = 3600
export const DAY = 24 * HOUR
export const ANNA = { tenantId: '3', subjectId: '7' }
export const BORIS = { tenantId: '3', subjectId: '8' }
const CLAIMS = { uid: 7, username: 'anna-secret-name', ws: 3, role: 'admin', iat: T0, exp: T0 + 60, hgen: 2 }

export function mint(claims: Readonly<Record<string, unknown>> = {}, key = KEY): string {
  const segment = Buffer.from(JSON.stringify({ ...CLAIMS, ...claims })).toString('base64url')
  return `v1.${segment}.${createHmac('sha256', key).update(segment, 'ascii').digest('base64url')}`
}

/** An assertion minted at `iat` with the gateway's 60 second lifetime. */
export const at = (role: string, iat: number, more = {}) => mint({ role, iat, exp: iat + 60, ...more })

/** Move the Host clock; only `Date` is faked. */
export const clock = (seconds: number) => { vi.setSystemTime(seconds * 1000) }

// Real plugins are loaded per test; a busy machine can take seconds for that.
vi.setConfig({ testTimeout: 30_000 })

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A fresh `DSH_HOME/.workain` with a key file, at T0. */
export function home(keyText = JSON.stringify({ v: 1, ws: 3, hgen: 2, key: KEY.toString('base64url') })) {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 * 1000 })
  const dir = mkdtempSync(join(tmpdir(), 'identity-'))
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
  writeFileSync(join(dir, 'identity.key'), keyText)
  return { dir, seenFile: join(dir, 'last-seen.json'), policyFile: join(dir, 'agent-policy.json') }
}

interface Inbox {
  append(target: 'next-turn' | 'next-step', message: UserMessage): void
  replace(id: string, message: UserMessage): boolean
  remove(id: string): boolean
  claim(target: 'next-turn', turn: number): UserMessage[]
}

/** Start the Host on `dir`; starting a second one on the same `dir` is a restart. */
export async function host(dir: string, config: Partial<identityPlugin.Config> = {}) {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const logged: string[] = []
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    ctx.logger[level] = ((...args: unknown[]) => { logged.push(args.map(String).join(' ')) }) as never
  }
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  let resolver: PeerPrincipalResolver | undefined
  /** Keys of the Peers in the connection stand-in, and what was ended. */
  const peers = new Map<string, AdmittedPeer>()
  const ended: { readonly peerKey: string; readonly transfers: EndPeersOptions['transfers'] }[] = []
  ctx.provide('connection', {
    registerPrincipalResolver: (value: PeerPrincipalResolver) => { resolver = value; return () => {} },
    endPeers: (matches: (peer: AdmittedPeer) => boolean, { transfers }: EndPeersOptions) => {
      const found = [...peers.values()].filter(matches)
      for (const { peerKey } of found) {
        peers.delete(peerKey)
        ended.push({ peerKey, transfers })
      }
      return found.length
    },
  } as never)
  await ctx.plugin(identityPlugin, { keyFile: join(dir, 'identity.key'), ...config })

  // The core's own queue, by path because the package does not export it.
  const source = join(import.meta.dirname, '../../../core/agent-loop/src/inbox.ts')
  const loop = await import(/* @vite-ignore */ source) as {
    inboxProjectionDefinition: never
    ReactLoopInbox: new (state: () => unknown, session: Session, events: unknown) => Inbox
  }
  const projection = await ctx.sessionProjections.register(loop.inboxProjectionDefinition)
  const inboxOf = (session: Session): Inbox => new loop.ReactLoopInbox(
    () => projection.stateOf(session), session, agentEvents(ctx, { id: session.id, session, ctx } as unknown as Agent))
  return {
    ctx,
    logged,
    identity: ctx.get('workainIdentity')!,
    ended,
    /** A request from a page the person has just used; pass `null` for one the page made by itself. */
    request: (assertion?: string, inputAgeMs: number | string | null = 0) => {
      const answer = resolver!({ headers: {
        ...assertion === undefined ? {} : { 'x-workain-assertion': assertion },
        ...inputAgeMs === null ? {} : { 'x-dsh-user-input-age-ms': String(inputAgeMs) },
      } })
      if ('peerKey' in answer) peers.set(answer.peerKey, answer)
      return answer
    },
    session(id: string, seed?: Session) {
      const session = ctx.sessions.create(SessionId(id), seed === undefined ? {} : { seed: seed.snapshotEvents() })
      return { session, inbox: inboxOf(session) }
    },
    inboxOf,
  }
}
