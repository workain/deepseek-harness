/**
 * Credential seam for code-host calls. `resolveCredential` selects a connection and returns no secret; `callWithCredential`
 * is the only code that attaches a token. Tokens live in this Host process's memory only: never in a file, the
 * environment, tool arguments or tool output. See README "Безопасность и ограничения" for the same-user limit.
 */
import { ConnectionError, normalizeHost, type Connection, type ConnectionManager, type Provider, type TokenHolder } from './connections.ts'
import { requestJson, type JsonRequest, type TransportOptions } from './transport.ts'

/** What a credential is used for; writes are approved by the caller before `callWithCredential`. */
export type Purpose = 'read' | 'write'
/** Where a credential would be sent. `host` is omitted when the session binding alone selects the code host. */
export interface CredentialTarget { protocol: 'https'; host?: string; path: string }
/** `serviceType` names the code-host type; it never names a stored connection or a token. */
export interface CredentialRequest { serviceType?: Provider; target: CredentialTarget; purpose: Purpose }
/** Selection context supplied by the Host for the calling session, never by tool arguments. */
export interface CredentialContext { workspaceId?: string; folder: string; connectionId?: string }
/** A value-free selection result. `secretVersion` changes whenever the held token changes or is removed. */
export interface CredentialResolution {
  connectionId: string
  label: string
  serviceType: Provider
  host: string
  identityMode: 'service'
  secretVersion: number
}

interface HeldSecret { provider: Provider; host: string; token: string; version: number }

/** In-memory token holder. A token is bound to the provider and origin it was entered for and is never returned by a public method. */
export class SecretHolder implements TokenHolder {
  readonly #secrets = new Map<string, HeldSecret>()
  #version = 0
  /** Store or replace a token for one connection. */
  set(connection: Pick<Connection, 'id' | 'provider' | 'host'>, token: string): void {
    this.#secrets.set(connection.id, {provider: connection.provider, host: normalizeHost(connection.host), token, version: ++this.#version})
  }
  /** Store a token only when none is held, so an older persisted copy never replaces a newer entered one. */
  adopt(connection: Pick<Connection, 'id' | 'provider' | 'host'>, token: string): void {
    if (!this.#secrets.has(connection.id)) this.set(connection, token)
  }
  delete(id: string): void { this.#secrets.delete(id) }
  /** @returns the version of the held token, or 0 when no token is held for `id`. */
  version(id: string): number { return this.#secrets.get(id)?.version ?? 0 }
  /**
   * Run `use` with the token of `resolution` when the held token is still the resolved version and is bound to the
   * resolved provider and origin.
   * @param resolution value-free selection from {@link resolveCredential}
   * @param use receives the token; its result must not contain it
   * @returns the result of `use`
   */
  async withSecret<T>(resolution: CredentialResolution, use: (token: string) => Promise<T>): Promise<T> {
    const secret = this.#secrets.get(resolution.connectionId)
    if (!secret) throw new ConnectionError('locked', notLoaded(resolution.label))
    if (secret.provider !== resolution.serviceType || secret.host !== resolution.host) throw new ConnectionError('mismatch', 'The held key is bound to another code host.')
    return this.withHeld(resolution.connectionId, resolution.secretVersion, use)
  }
  /**
   * Run `use` with the held token of `id` when it is still `version`; used by owner settings to re-verify a held token.
   * @param id connection identifier
   * @param version token version observed by the caller
   * @param use receives the token; its result must not contain it
   * @returns the result of `use`
   */
  async withHeld<T>(id: string, version: number, use: (token: string) => Promise<T>): Promise<T> {
    const secret = this.#secrets.get(id)
    if (!secret || secret.version !== version) throw new ConnectionError('mismatch', 'Connection changed; review a new request.')
    return use(secret.token)
  }
}

/** One credential client per plugin instance: lookup and use are the only two operations, and neither returns a token. */
export interface CredentialClient {
  /**
   * Select the connection for a request from Host-supplied context.
   * @param request service type, target and purpose of the intended call
   * @param context calling session's folder and workspace, or the owner's explicit connection
   * @returns value-free resolution; fails when no connection, an ambiguous binding or no loaded key applies
   */
  resolveCredential(request: CredentialRequest, context: CredentialContext): Promise<CredentialResolution>
  /**
   * Perform one HTTPS API call with the resolved credential attached and that token redacted from the result.
   * @param resolution value from `resolveCredential` in this plugin instance
   * @param request API-relative request
   * @param options transport limits
   * @returns parsed JSON with tokens replaced by `[REDACTED]`
   */
  callWithCredential(resolution: CredentialResolution, request: JsonRequest, options: TransportOptions): Promise<unknown>
}

/**
 * Local implementation of the credential client over the plugin's connection settings and an in-memory holder.
 * @param manager connection metadata and bindings
 * @param holder in-memory tokens
 * @returns the credential client used by tools and owner settings
 */
export function localCredentialClient(manager: ConnectionManager, holder: SecretHolder): CredentialClient {
  return {
    async resolveCredential(request, context) {
      if (request.target.protocol !== 'https') throw new ConnectionError('invalid', 'Code-host credentials are only sent over HTTPS.')
      const selected = await manager.resolve({...context, provider: request.serviceType, host: request.target.host})
      const secretVersion = holder.version(selected.id)
      if (secretVersion === 0) throw new ConnectionError('locked', notLoaded(selected.name))
      return {connectionId: selected.id, label: selected.name, serviceType: selected.provider, host: selected.host, identityMode: 'service', secretVersion}
    },
    async callWithCredential(resolution, request, options) {
      return holder.withSecret(resolution, async token => {
        const result = await requestJson({provider: resolution.serviceType, host: resolution.host, token}, request, options)
        return JSON.parse(redact(result, token)) as unknown
      })
    },
  }
}

const notLoaded = (label: string): string => `The key for "${label}" is not loaded in this Host. Keys are kept in memory only; the owner must enter it again in integration settings.`
/** Replace a token and its JSON-escaped form in a serialized value. */
function redact(value: unknown, token: string): string {
  return JSON.stringify(value ?? null).split(JSON.stringify(token).slice(1, -1)).join('[REDACTED]').split(token).join('[REDACTED]')
}
