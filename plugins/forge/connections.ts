/** Named code-host connections and explicit workspace/folder selection. The credential record holds metadata and bindings only; tokens are held in memory by a {@link TokenHolder}. */
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { credentialKey, type CredentialProvider, type CredentialRecord } from '@deepseek-ai/dsh-credentials'

export type Provider = 'github' | 'gitlab'
export interface Verification { state: 'verified' | 'failed' | 'unverified'; checkedAt?: string; login?: string }
/** `rotateToken` marks a connection whose token was found persisted in plain text by an earlier version and should be rotated at the code host. */
export interface Connection { id: string; name: string; provider: Provider; host: string; verification?: Verification; rotateToken?: true }
export type ConnectionInput = Omit<Connection, 'verification' | 'rotateToken'>
/** A connection together with its token; exists only transiently inside the credential seam and transport. */
export interface ResolvedConnection extends Pick<Connection, 'provider' | 'host'> { token: string }
/** `loaded` when this Host holds the connection's token in memory. */
export interface PublicConnection extends Connection { tokenState: 'loaded' | 'missing' }
export interface Configuration {
  connections: PublicConnection[]
  workspaceBindings: Record<string, string>
  folderBindings: Record<string, string>
}
interface Document extends Omit<Configuration, 'connections'> { version: 1; connections: Connection[] }
interface Parsed { document: Document; legacyTokens: Map<string, string> }
export type CredentialStore = Pick<CredentialProvider, 'readRecord' | 'modifyRecord'>
/** Token storage used by {@link ConnectionManager}; implemented by the in-memory `SecretHolder`. */
export interface TokenHolder {
  set(connection: Pick<Connection, 'id' | 'provider' | 'host'>, token: string): void
  adopt(connection: Pick<Connection, 'id' | 'provider' | 'host'>, token: string): void
  delete(id: string): void
  version(id: string): number
  withHeld<T>(id: string, version: number, use: (token: string) => Promise<T>): Promise<T>
}
export type ConnectionFailureCode = 'invalid' | 'missing' | 'ambiguous' | 'unbound' | 'mismatch' | 'locked'
/** Safe diagnostic: never includes credential values or malformed stored input. */
export class ConnectionError extends Error {
  constructor(readonly code: ConnectionFailureCode, message: string) { super(message); this.name = 'ConnectionError' }
}
const KEY = credentialKey('workain-forge', 'configuration')
const ID = /^[a-z][a-z0-9-]{0,63}$/
const fail = (message: string): never => { throw new ConnectionError('invalid', message) }
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Normalize a TLS-only API origin. Paths, userinfo, query strings, and fragments are forbidden. */
export function normalizeHost(host: string): string {
  let url: URL
  try { url = new URL(host.includes('://') ? host : `https://${host}`) }
  catch { return fail('Enter a valid HTTPS code-host origin.') }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    return fail('Code-host connections require an HTTPS origin without a path or credentials.')
  }
  return url.origin
}
function verification(value: unknown): Verification {
  if (value === undefined) return { state: 'unverified' }
  if (!object(value) || !['verified', 'failed', 'unverified'].includes(String(value.state))) return fail('Stored verification is invalid.')
  if (value.state === 'unverified') return {state:'unverified'}
  if (typeof value.checkedAt !== 'string' || !Number.isFinite(Date.parse(value.checkedAt))) return fail('Stored verification time is invalid.')
  if (value.state === 'failed') return {state:'failed',checkedAt:value.checkedAt}
  if (typeof value.login !== 'string' || !/^[A-Za-z0-9_.@-]{1,255}$/.test(value.login)) return fail('Stored verification account is invalid.')
  return {state:'verified',checkedAt:value.checkedAt,login:value.login}
}
function validToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/[\r\n]/.test(value)
}
function connection(value: unknown): Connection {
  if (!object(value) || typeof value.id !== 'string' || !ID.test(value.id)
    || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120
    || (value.provider !== 'github' && value.provider !== 'gitlab')
    || typeof value.host !== 'string' || (value.token !== undefined && !validToken(value.token))
    || (value.rotateToken !== undefined && value.rotateToken !== true)) return fail('Stored connection is invalid; repair it in integration settings.')
  return { id: value.id, name: value.name.trim(), provider: value.provider, host: normalizeHost(value.host), verification: verification(value.verification),
    ...(value.rotateToken ? {rotateToken: true as const} : {}) }
}
function bindings(value: unknown): Record<string, string> {
  if (!object(value) || Object.entries(value).some(([key, id]) => !key || typeof id !== 'string' || !ID.test(id))) {
    return fail('Stored connection bindings are invalid.')
  }
  return Object.fromEntries(Object.entries(value)) as Record<string, string>
}
/** Earlier versions persisted `token` inside each connection; those values are returned separately so they can be moved into memory. */
function parse(record: CredentialRecord | undefined): Parsed {
  if (record === undefined) return { document: { version: 1, connections: [], workspaceBindings: {}, folderBindings: {} }, legacyTokens: new Map() }
  if (record.kind !== 'grant' || !object(record.payload) || record.payload.version !== 1 || !Array.isArray(record.payload.connections)) {
    return fail('Integration credential configuration is invalid or unsupported.')
  }
  const stored: unknown[] = record.payload.connections
  const connections = stored.map(connection)
  if (new Set(connections.map(item => item.id)).size !== connections.length) return fail('Duplicate connection identifiers in credential configuration.')
  const legacyTokens = new Map<string, string>()
  stored.forEach((value, index) => { if (object(value) && validToken(value.token)) legacyTokens.set(connections[index]!.id, value.token) })
  return { document: { version: 1, connections, workspaceBindings: bindings(record.payload.workspaceBindings), folderBindings: bindings(record.payload.folderBindings) }, legacyTokens }
}
function requireConnection(document: Document, id: string): Connection {
  const result = document.connections.find(item => item.id === id)
  if (!result) throw new ConnectionError('missing', 'The selected connection is missing. Update the binding in integration settings.')
  return result
}
function contains(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
}
/**
 * All metadata and binding mutations use one credential grant record so they commit atomically across processes. Tokens never enter
 * that record: a token found there from an earlier version is moved into the holder, removed from the record and flagged for rotation.
 */
export class ConnectionManager {
  constructor(private readonly store: CredentialStore, private readonly holder: TokenHolder, private readonly canonicalize: (path: string) => Promise<string> = realpath) {}
  private async document(): Promise<Document> {
    const parsed = parse(await this.store.readRecord(KEY))
    if (parsed.legacyTokens.size === 0) return parsed.document
    await this.mutate(() => undefined)
    return parse(await this.store.readRecord(KEY)).document
  }
  private async mutate(action: (document: Document) => void): Promise<void> {
    await this.store.modifyRecord(KEY, async current => {
      const {document, legacyTokens} = parse(current)
      for (const item of document.connections) {
        const token = legacyTokens.get(item.id)
        if (token === undefined) continue
        this.holder.adopt(item, token)
        item.rotateToken = true
      }
      action(document)
      return { kind: 'grant', payload: document }
    })
  }
  /** Move tokens persisted by an earlier version into the holder and erase them from the record. */
  async migrateLegacyTokens(): Promise<void> { await this.document() }
  async list(): Promise<Configuration> {
    const document = await this.document()
    return { connections: document.connections.map(item => ({...item, tokenState: this.holder.version(item.id) ? 'loaded' as const : 'missing' as const})),
      workspaceBindings: { ...document.workspaceBindings }, folderBindings: { ...document.folderBindings } }
  }
  /**
   * Verify outside the credential lock, then commit metadata and hold the token if neither the stored connection nor its held token changed.
   * Without a new token, an existing held token is re-verified; a connection whose token is not loaded keeps its earlier verification.
   */
  async saveConnection(input: ConnectionInput, token?: string, verify?: (candidate: ResolvedConnection) => Promise<Verification>): Promise<Verification> {
    const document = await this.document()
    const existing = document.connections.find(item => item.id === input.id)
    if (token !== undefined && !validToken(token)) fail('Enter a single-line access token.')
    if (token === undefined && !existing) fail('A new connection requires an access token.')
    const next = connection({ ...input, verification: token === undefined ? existing?.verification : {state:'unverified'},
      rotateToken: token === undefined ? existing?.rotateToken : undefined })
    if (existing && (existing.provider !== next.provider || existing.host !== next.host)) {
      fail('Create a new connection identifier when changing provider or host.')
    }
    const heldVersion = this.holder.version(next.id)
    const check = async (candidate: string): Promise<Verification> => {
      const result = verification(verify ? await verify({provider: next.provider, host: next.host, token: candidate}) : {state:'unverified'})
      // Authentication responses must not be able to reflect the candidate secret through an account field.
      if (result.login?.includes(candidate)) return fail('Verification account is invalid.')
      return result
    }
    const result = token !== undefined ? await check(token)
      : verify && heldVersion ? await this.holder.withHeld(next.id, heldVersion, check)
      : verification(next.verification)
    next.verification = result
    await this.mutate(current => {
      const live = current.connections.find(item => item.id === input.id)
      if (JSON.stringify(live) !== JSON.stringify(existing) || this.holder.version(next.id) !== heldVersion) {
        fail('The connection changed during verification. Reload settings before saving again.')
      }
      current.connections = [...current.connections.filter(item => item.id !== next.id), next]
      if (token !== undefined) this.holder.set(next, token)
    })
    return {...result}
  }
  async removeConnection(id: string): Promise<void> {
    await this.mutate(document => {
      requireConnection(document, id)
      this.holder.delete(id)
      document.connections = document.connections.filter(item => item.id !== id)
      document.workspaceBindings = Object.fromEntries(Object.entries(document.workspaceBindings).filter(([, selected]) => selected !== id))
      document.folderBindings = Object.fromEntries(Object.entries(document.folderBindings).filter(([, selected]) => selected !== id))
    })
  }
  async bindWorkspace(workspaceId: string, connectionId: string): Promise<void> {
    if (!workspaceId.trim()) fail('A workspace identifier is required.')
    await this.mutate(document => { requireConnection(document, connectionId); document.workspaceBindings = { ...document.workspaceBindings, [workspaceId]: connectionId } })
  }
  async bindFolder(folder: string, connectionId: string): Promise<void> {
    const canonical = await this.canonicalize(folder)
    if (!isAbsolute(canonical)) fail('Folder binding must be an absolute canonical path.')
    await this.mutate(document => { requireConnection(document, connectionId); document.folderBindings = { ...document.folderBindings, [canonical]: connectionId } })
  }
  async unbindWorkspace(workspaceId: string): Promise<void> {
    await this.mutate(document => { delete document.workspaceBindings[workspaceId] })
  }
  async unbindFolder(folder: string): Promise<void> {
    const canonical = await this.canonicalize(folder)
    await this.mutate(document => { delete document.folderBindings[canonical] })
  }
  /** Explicit override wins, then the longest canonical folder binding, then the workspace binding; there is no ambient default. */
  async resolve(input: { workspaceId?: string; folder: string; connectionId?: string; provider?: Provider; host?: string }): Promise<Connection> {
    const document = await this.document()
    let id = input.connectionId
    if (!id) {
      const folder = await this.canonicalize(input.folder)
      const matching = Object.entries(document.folderBindings).filter(([parent]) => contains(parent, folder)).sort(([a], [b]) => b.length - a.length)
      const first = matching[0]
      if (first && matching[1] && first[0].length === matching[1][0].length && first[1] !== matching[1][1]) {
        throw new ConnectionError('ambiguous', 'Several folder bindings match. Select a connection explicitly.')
      }
      id = first?.[1] ?? (input.workspaceId ? document.workspaceBindings[input.workspaceId] : undefined)
    }
    if (!id) throw new ConnectionError('unbound', 'No connection is selected. Bind this workspace or folder in integration settings.')
    const selected = requireConnection(document, id)
    if ((input.provider && input.provider !== selected.provider) || (input.host && normalizeHost(input.host) !== selected.host)) {
      throw new ConnectionError('mismatch', 'The selected connection does not match the repository provider or host.')
    }
    return { ...selected }
  }
}
