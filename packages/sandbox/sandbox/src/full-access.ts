/**
 * The one rule on where `danger-full-access` exists. A Host launched for an organization runs its sessions inside the
 * file sandbox, whatever their logs, their settings or their presets say (harness-control#2908). The one exception is a
 * session in which a listed person turned the mode on (harness-control#3191).
 *
 * The launch names the list: {@link FULL_ACCESS_LIST_ENV} is the path of a JSON file that the control plane writes and
 * replaces in one step. Its field `fullAccess` names the people and the warning to show them. The variable is latched
 * when this module is first evaluated; the file is read again whenever it changes. Without the variable, without the
 * file or the field, and with anything malformed, nobody is listed.
 *
 * The list alone starts nothing. Each start is confirmed by the {@link FullAccessAuthority}, which records it outside
 * this Host first. Confirmations live in this process only, so a session log cannot grant anything by itself.
 *
 * @module dsh-sandbox/full-access
 */

import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type {} from '@deepseek-ai/cordis'
import { launchRequiresTenantAdmission } from '@deepseek-ai/dsh-launch-environment'
import type { SandboxMode } from './index.ts'

/** Name of the launch variable that holds the absolute path of the list. */
export const FULL_ACCESS_LIST_ENV = 'WORKAIN_FULL_ACCESS_LIST'

/** Largest list file read, in bytes. */
const MAX_LIST_BYTES = 4 * 1024 * 1024

const LIST_PATH: string | undefined = process.env[FULL_ACCESS_LIST_ENV]

/** Who turned full access on, and in which session. It counts in no other session, so a copied log grants nothing. */
export interface FullAccessGrant {
  /** The person's id, as the control plane asserted it. */
  readonly subjectId: string
  /** The person's name at that time; for readers only. */
  readonly displayName?: string
  /** The session this was recorded for. */
  readonly sessionId: string
}

/**
 * How full access starts in a session: a person turns it on, or an open session that has it starts the child agent
 * `sessionId`. It ends when the session closes, so there is no start for opening one again.
 */
export type FullAccessStart =
  | { readonly kind: 'turned-on' }
  | { readonly kind: 'child'; readonly parentSessionId: string }

/**
 * Asks the control plane for one start of full access. It says yes only after it has recorded who, where and when.
 */
export interface FullAccessAuthority {
  /**
   * @param grant - the person who turned the mode on, and the session it starts in.
   * @param start - how it starts there.
   * @returns whether there is a verified yes for exactly this start. It never rejects.
   */
  request(grant: FullAccessGrant, start: FullAccessStart): Promise<boolean>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Confirms each start of full access. Without it a Host that needs a listed person starts none. */
    fullAccessAuthority: FullAccessAuthority
  }
}

/** A text by language. */
export type FullAccessWarning = { readonly en: string; readonly [locale: string]: string }

/** The people who may turn full access on, and what to warn them of. */
interface FullAccessList {
  readonly people: ReadonlySet<string>
  readonly warning: FullAccessWarning | undefined
}

const NOBODY: FullAccessList = { people: new Set(), warning: undefined }

/** Session id to the person whose start was confirmed in this process. */
const confirmed = new Map<string, string>()

let identity: string | undefined
let list: FullAccessList = NOBODY

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The list in one parsed file; nobody when any part of it is malformed. */
function parseList(json: unknown): FullAccessList {
  const field = isRecord(json) && json.version === 1 ? json.fullAccess : undefined
  if (!isRecord(field)) return NOBODY
  const { people, warning } = field
  if (!Array.isArray(people) || !people.every(id => typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id))) return NOBODY
  if (warning !== undefined
    && !(isRecord(warning) && typeof warning.en === 'string' && Object.values(warning).every(text => typeof text === 'string'))) return NOBODY
  return { people: new Set(people as string[]), warning: warning as FullAccessWarning | undefined }
}

/** The list as the file has it now. It never throws. */
function currentList(): FullAccessList {
  if (LIST_PATH === undefined || !isAbsolute(LIST_PATH)) return NOBODY
  try {
    const stat = statSync(LIST_PATH)
    const found = `${stat.ino}:${stat.size}:${stat.mtimeMs}`
    if (found === identity) return list
    list = stat.size > MAX_LIST_BYTES ? NOBODY : parseList(JSON.parse(readFileSync(LIST_PATH, 'utf8')))
    identity = found
  } catch {
    list = NOBODY
    identity = undefined
  }
  return list
}

/**
 * Whether every session of this Host may run in `danger-full-access`. Fixed for the life of the process.
 * @returns `false` on a Host launched for an organization, `true` on every other one.
 */
export function fullAccessAvailable(): boolean {
  return !launchRequiresTenantAdmission()
}

/**
 * Whether this Host was launched with a list of people who may turn full access on, whoever is on it.
 * @returns `true` only on a Host launched for an organization that has the launch variable.
 */
export function fullAccessGrantable(): boolean {
  return !fullAccessAvailable() && LIST_PATH !== undefined && isAbsolute(LIST_PATH)
}

/**
 * Whether one person may turn full access on in a session now.
 * @param subjectId - the person's id, as the control plane asserted it.
 */
export function mayGrantFullAccess(subjectId: string): boolean {
  return fullAccessGrantable() && currentList().people.has(subjectId)
}

/** Whether anybody may turn full access on here now. */
export function fullAccessHasPeople(): boolean {
  return fullAccessGrantable() && currentList().people.size > 0
}

/** The control plane's warning to show before full access is turned on, when it sent one. */
export function fullAccessWarning(): FullAccessWarning | undefined {
  return fullAccessGrantable() ? currentList().warning : undefined
}

/**
 * Reduce a requested or stored mode to one this Host allows.
 * @param mode - the mode a session log, a configuration or a caller names.
 * @param grant - who turned full access on, as the session's log records it.
 * @param sessionId - the session the mode is for. A grant counts only in its own session, once its start was confirmed
 *   in this process, and while its person is listed.
 * @returns `workspace-write` for `danger-full-access` where full access is not available, otherwise the mode unchanged.
 */
export function admittedSandboxMode(mode: SandboxMode, grant?: FullAccessGrant | null, sessionId?: string): SandboxMode {
  if (mode !== 'danger-full-access' || fullAccessAvailable()) return mode
  return grant != null && grant.sessionId === sessionId && confirmed.get(sessionId) === grant.subjectId
    && mayGrantFullAccess(grant.subjectId) ? mode : 'workspace-write'
}

/**
 * Let one grant count in its session from now on. Call it only after the {@link FullAccessAuthority} said yes.
 * @param grant - the confirmed person and session.
 */
export function confirmFullAccess(grant: FullAccessGrant): void {
  confirmed.set(grant.sessionId, grant.subjectId)
}

/**
 * Forget the confirmation of one session: its mode was changed, or its grant ended.
 * @param sessionId - the session.
 */
export function endFullAccess(sessionId: string): void {
  confirmed.delete(sessionId)
}
