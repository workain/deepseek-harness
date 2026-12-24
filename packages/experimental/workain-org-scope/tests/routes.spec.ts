import type { PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol'
import { TenantScopeStore, type TenantPrincipal } from '@deepseek-ai/dsh-experimental-tenancy'
import { describe, expect, it } from 'vitest'
import { orgBindings } from '../src/index.ts'
import { ORG_ADMIN_HOST_ROLE, ORG_ADMIN_PLUGIN_ROLE, ORG_MEMBER_PLUGIN_ROLE } from '../src/roles.ts'
import { collectRouteGrants } from '../src/route-grants.ts'
import { CORE_ROUTE_GRANTS, createFetchAdmission } from '../src/routes.ts'
import { CODEX_SUBSCRIPTION_ADMIN_ENDPOINTS, CODEX_SUBSCRIPTION_MEMBER_ENDPOINTS, VETTED_ROUTE_OVERLAY } from '../src/vetted-routes.ts'

const NOW = 5_000_000
const ORG = '7'
const MEMBER: TenantPrincipal = { kind: 'tenant', tenantId: ORG, subjectId: '1', roles: ['tenant-member'] }
const ADMIN: TenantPrincipal = { ...MEMBER, subjectId: '2', roles: ['tenant-admin'] }
const VIEWER: TenantPrincipal = { ...MEMBER, subjectId: '3', roles: ['tenant-viewer'] }

function facts(fetchedAtMs = NOW): TenantScopeStore {
  const store = new TenantScopeStore(30_000)
  store.put({ tenantId: ORG, sessionIds: ['s1'], workspaceIds: [], roles: {}, fetchedAtMs })
  return store
}

/** The plugins a harness-control Host mounts, as `route-grants.spec.ts` reads them. */
const PLUGIN_GRANTS = collectRouteGrants([
  ...['@deepseek-ai/dsh-workain-prompt-dryrun', 'dsh-codex-subscription', 'dsh-board', '@workain/dsh-forge', '@workain/dsh-better-workspace'].map(name => ({ name, manifest: { name } })),
], VETTED_ROUTE_OVERLAY).grants

function request(principal: Principal, path: string, method = 'GET', query = '') {
  return { path, method, url: new URL(`http://host${path}${query}`), peer: { principal } as PeerScope }
}

describe('createFetchAdmission', () => {
  const admit = createFetchAdmission(facts(), ORG, () => NOW, () => PLUGIN_GRANTS)

  it('admits members and admins to member routes', () => {
    expect(admit(request(MEMBER, '/api/dsh-board'))).toBe(true)
    expect(admit(request(ADMIN, '/api/dsh-board'))).toBe(true)
    expect(admit(request(MEMBER, '/api/session.markdown', 'HEAD'))).toBe(true)
  })

  it('admits only admins to admin routes', () => {
    expect(admit(request(MEMBER, '/api/better-workspace/presets/set', 'POST'))).toBe(false)
    expect(admit(request(ADMIN, '/api/better-workspace/presets/set', 'POST'))).toBe(true)
    expect(admit(request(MEMBER, '/api/workain/system-prompt/dry-run', 'POST'))).toBe(false)
    expect(admit(request(ADMIN, '/api/workain/system-prompt/dry-run', 'POST'))).toBe(true)
    expect(admit(request(ADMIN, '/api/workain/system-prompt/dry-run', 'GET'))).toBe(false)
  })

  it('refuses unlisted paths, unlisted methods, other roles, other organizations and the owner kind', () => {
    expect(admit(request(ADMIN, '/api/present.open'))).toBe(false)
    expect(admit(request(ADMIN, '/api/dsh-board', 'POST'))).toBe(false)
    expect(admit(request(VIEWER, '/api/dsh-board'))).toBe(false)
    expect(admit(request({ ...ADMIN, tenantId: '8' }, '/api/dsh-board'))).toBe(false)
    expect(admit(request({ kind: 'owner' }, '/api/dsh-board'))).toBe(false)
  })

  it('requires a named session to be in scope', () => {
    expect(admit(request(MEMBER, '/api/session/uploadFileBinary', 'POST', '?sessionId=s1'))).toBe(true)
    expect(admit(request(MEMBER, '/api/session/uploadFileBinary', 'POST', '?sessionId=s2'))).toBe(false)
  })

  it('refuses everything once the projection is stale', () => {
    const stale = createFetchAdmission(facts(NOW - 60_000), ORG, () => NOW, () => PLUGIN_GRANTS)
    expect(stale(request(ADMIN, '/api/dsh-board'))).toBe(false)
  })

  it('admits members to the Codex subscription status, settings reads and model list', () => {
    for (const endpoint of ['status', 'preferences/status', 'preferences/models', 'usage']) {
      expect(admit(request(MEMBER, `/api/codex-subscription/${endpoint}`, 'POST'))).toBe(true)
      expect(admit(request(ADMIN, `/api/codex-subscription/${endpoint}`, 'POST'))).toBe(true)
      expect(admit(request(MEMBER, `/api/codex-subscription/${endpoint}`, 'GET'))).toBe(false)
    }
  })

  it('admits only admins to Codex subscription sign-in, accounts and Host-wide settings', () => {
    for (const endpoint of ['login/start', 'logout', 'account/select', 'preferences/update', 'default-model/select', 'reset-credit/consume']) {
      expect(admit(request(MEMBER, `/api/codex-subscription/${endpoint}`, 'POST'))).toBe(false)
      expect(admit(request(ADMIN, `/api/codex-subscription/${endpoint}`, 'POST'))).toBe(true)
    }
  })

  it('refuses the Codex subscription desktop-voice and phone-pairing routes to everyone', () => {
    for (const endpoint of ['voice/native/start', 'remote/enable', 'remote/pair']) {
      expect(admit(request(ADMIN, `/api/codex-subscription/${endpoint}`, 'POST'))).toBe(false)
    }
  })

  it('puts no Codex subscription endpoint in both audiences', () => {
    const admin = new Set(CODEX_SUBSCRIPTION_ADMIN_ENDPOINTS)
    expect(CODEX_SUBSCRIPTION_MEMBER_ENDPOINTS.filter(endpoint => admin.has(endpoint))).toEqual([])
  })

  it('grants only GET-family methods, POST, or both, never anything else', () => {
    for (const grant of [...Object.values(CORE_ROUTE_GRANTS), ...Object.values(PLUGIN_GRANTS)]) {
      for (const method of grant.methods) expect(['GET', 'HEAD', 'POST']).toContain(method)
    }
  })
})

describe('orgBindings', () => {
  const names = (principal: TenantPrincipal) => new Set(orgBindings(principal, ['s1']).map(binding => binding.role.name))

  it('gives members the daily-use plugin roles and nothing administrative', () => {
    expect(names(MEMBER).has(ORG_MEMBER_PLUGIN_ROLE.name)).toBe(true)
    expect(names(MEMBER).has(ORG_ADMIN_HOST_ROLE.name)).toBe(false)
    expect(names(MEMBER).has(ORG_ADMIN_PLUGIN_ROLE.name)).toBe(false)
  })

  it('gives admins the member roles plus the administrative ones', () => {
    for (const role of [ORG_MEMBER_PLUGIN_ROLE, ORG_ADMIN_HOST_ROLE, ORG_ADMIN_PLUGIN_ROLE]) expect(names(ADMIN).has(role.name)).toBe(true)
  })

  it('gives any other role nothing', () => {
    expect(orgBindings(VIEWER, ['s1'])).toEqual([])
  })
})
