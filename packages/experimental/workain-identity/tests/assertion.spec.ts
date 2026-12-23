import { createHmac } from 'node:crypto'
import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import { parseHostKey, verifyAssertion } from '../src/assertion.ts'
import { createResolver, tenantRolesOf } from '../src/index.ts'

/** harness-control#2268 H5 vector, as the gateway executor fixed it; pinned on both sides. */
const VECTOR = {
  keyFile: '{"v":1,"ws":3,"hgen":2,"key":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"}',
  assertion: 'v1.eyJleHAiOjE3NjUwMDAwNjAsImhnZW4iOjIsImlhdCI6MTc2NTAwMDAwMCwicm9sZSI6ImFkbWluIiwidWlkIjo3LCJ1c2VybmFtZSI6ImFubmEiLCJ3cyI6M30.gCVaib99BIOk2q2VLqvo-lY9iKR_RGgEcfVWf0XimXI',
  iat: 1765000000,
  exp: 1765000060,
}

const KEY = parseHostKey(VECTOR.keyFile)

function mint(payload: Readonly<Record<string, unknown>>, key: Buffer = KEY.key): string {
  const segment = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `v1.${segment}.${createHmac('sha256', key).update(segment, 'ascii').digest('base64url')}`
}

const CLAIMS = { uid: 7, username: 'anna', ws: 3, role: 'member', iat: VECTOR.iat, exp: VECTOR.exp, hgen: 2 }

describe('the gateway test vector', () => {
  it('parses the key file the gateway writes', () => {
    expect(KEY.organizationId).toBe('3')
    expect(KEY.generation).toBe(2)
    expect([...KEY.key]).toEqual(Array.from({ length: 32 }, (_, index) => index))
  })

  it('accepts the vector inside [iat, exp) and nowhere else', () => {
    expect(verifyAssertion(VECTOR.assertion, KEY, VECTOR.iat)).toEqual({
      ok: true,
      assertion: { userId: 7, username: 'anna', organizationId: '3', role: 'admin', issuedAt: VECTOR.iat, expiresAt: VECTOR.exp },
    })
    expect(verifyAssertion(VECTOR.assertion, KEY, VECTOR.exp - 1).ok).toBe(true)
    expect(verifyAssertion(VECTOR.assertion, KEY, VECTOR.exp)).toEqual({ ok: false, refusal: 'expired' })
  })

  it('reproduces the vector byte for byte', () => {
    const payload = '{"exp":1765000060,"hgen":2,"iat":1765000000,"role":"admin","uid":7,"username":"anna","ws":3}'
    const segment = Buffer.from(payload).toString('base64url')
    expect(`v1.${segment}.${createHmac('sha256', KEY.key).update(segment, 'ascii').digest('base64url')}`).toBe(VECTOR.assertion)
  })
})

describe('verifyAssertion refusals', () => {
  const now = VECTOR.iat + 10

  it('refuses a missing header', () => {
    expect(verifyAssertion(undefined, KEY, now)).toEqual({ ok: false, refusal: 'missing' })
    expect(verifyAssertion('', KEY, now)).toEqual({ ok: false, refusal: 'missing' })
  })

  it.each([
    ['wrong version', VECTOR.assertion.replace(/^v1/, 'v2')],
    ['two segments', VECTOR.assertion.split('.').slice(0, 2).join('.')],
    ['four segments', `${VECTOR.assertion}.x`],
    ['non-base64url payload', VECTOR.assertion.replace('.eyJ', '.e+J')],
  ])('refuses a malformed value: %s', (_case, value) => {
    expect(verifyAssertion(value, KEY, now)).toEqual({ ok: false, refusal: 'malformed' })
  })

  it('refuses a forged MAC, a MAC under another key, and a payload edited after signing', () => {
    const [prefix, segment, mac] = VECTOR.assertion.split('.')
    const flipped = `${mac!.slice(0, -2)}${mac!.endsWith('AA') ? 'AB' : 'AA'}`
    expect(verifyAssertion(`${prefix}.${segment}.${flipped}`, KEY, now)).toEqual({ ok: false, refusal: 'bad-mac' })
    expect(verifyAssertion(mint(CLAIMS, Buffer.alloc(32, 9)), KEY, now)).toEqual({ ok: false, refusal: 'bad-mac' })
    const promoted = Buffer.from(JSON.stringify({ ...CLAIMS, role: 'admin' })).toString('base64url')
    expect(verifyAssertion(`v1.${promoted}.${mac}`, KEY, now)).toEqual({ ok: false, refusal: 'bad-mac' })
  })

  it('refuses a signed payload that is not a valid claim set', () => {
    expect(verifyAssertion(mint({ ...CLAIMS, role: 'owner' }), KEY, now)).toEqual({ ok: false, refusal: 'malformed' })
    expect(verifyAssertion(mint({ ...CLAIMS, exp: CLAIMS.iat + 3600 }), KEY, now)).toEqual({ ok: false, refusal: 'malformed' })
    const segment = Buffer.from('not json').toString('base64url')
    expect(verifyAssertion(`v1.${segment}.${createHmac('sha256', KEY.key).update(segment).digest('base64url')}`, KEY, now))
      .toEqual({ ok: false, refusal: 'malformed' })
  })

  it('refuses an expired assertion and one issued in the future', () => {
    expect(verifyAssertion(mint(CLAIMS), KEY, CLAIMS.exp + 1)).toEqual({ ok: false, refusal: 'expired' })
    expect(verifyAssertion(mint(CLAIMS), KEY, CLAIMS.iat - 6)).toEqual({ ok: false, refusal: 'not-yet-valid' })
    expect(verifyAssertion(mint(CLAIMS), KEY, CLAIMS.iat - 5).ok).toBe(true)
  })

  it('refuses another organization and another launch generation', () => {
    expect(verifyAssertion(mint({ ...CLAIMS, ws: 4 }), KEY, now)).toEqual({ ok: false, refusal: 'wrong-organization' })
    expect(verifyAssertion(mint({ ...CLAIMS, hgen: 1 }), KEY, now)).toEqual({ ok: false, refusal: 'stale-generation' })
  })

  it('accepts the organization id as a decimal string', () => {
    expect(verifyAssertion(mint({ ...CLAIMS, ws: '3' }), KEY, now).ok).toBe(true)
  })
})

describe('parseHostKey', () => {
  it.each([
    ['not JSON', 'nope'],
    ['missing key', '{"v":1,"ws":3,"hgen":2}'],
    ['unknown version', '{"v":2,"ws":3,"hgen":2,"key":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"}'],
    ['short key', '{"v":1,"ws":3,"hgen":2,"key":"AAECAw"}'],
    ['extra field', '{"v":1,"ws":3,"hgen":2,"key":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8","x":1}'],
  ])('rejects %s', (_case, text) => {
    expect(() => parseHostKey(text)).toThrow(/workain-identity/)
  })

  // The error is logged whole, with its cause and stack.
  it.each([
    ['cut off at the start', 'SECRETSECRET"}', 'the key file is not JSON'],
    ['with a stray character', '{"v":1,"key":"SECRETSECRET"x}', 'the key file is not JSON'],
    ['with key text as a field name', '{"v":1,"ws":3,"hgen":2,"SECRETSECRET":1}', 'the key file is invalid (key: invalid_type, file: unrecognized_keys)'],
    ['with a wrong value in every field', '{"v":"SECRET","ws":"SECRET","hgen":"SECRET","key":"SECRET SECRET"}',
      'the key file is invalid (v: invalid_value, ws: invalid_format, hgen: invalid_type, key: invalid_format)'],
  ])('puts nothing of a corrupt file in its error: %s', (_case, text, message) => {
    let thrown: unknown
    try {
      parseHostKey(text)
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error).message).toBe(`workain-identity: ${message}`)
    expect(inspect(thrown, { depth: 10, showHidden: true })).not.toContain('SECRET')
  })
})

describe('createResolver', () => {
  const clock = () => VECTOR.iat + 1

  it('admits a member and an admin as tenant principals with role-specific Peer keys', () => {
    const resolve = createResolver(KEY, clock)
    const member = resolve({ headers: { 'x-workain-assertion': mint(CLAIMS) } })
    const admin = resolve({ headers: new Headers({ 'x-workain-assertion': VECTOR.assertion }) })
    expect(member).toEqual({
      principal: { kind: 'tenant', tenantId: '3', subjectId: '7', roles: ['tenant-member'], displayName: 'anna' },
      peerKey: '3:7:member',
    })
    expect(admin).toEqual({
      principal: { kind: 'tenant', tenantId: '3', subjectId: '7', roles: ['tenant-admin'], displayName: 'anna' },
      peerKey: '3:7:admin',
    })
  })

  it('never admits the owner and refuses 401 without a usable assertion', () => {
    const resolve = createResolver(KEY, clock)
    const causes: string[] = []
    const observed = createResolver(KEY, clock, (cause) => { causes.push(cause) })
    expect(resolve({ headers: {} })).toEqual({ rejection: 401 })
    expect(resolve({ headers: { 'x-workain-assertion': [VECTOR.assertion, VECTOR.assertion] } })).toEqual({ rejection: 401 })
    expect(observed({ headers: { 'x-workain-assertion': mint({ ...CLAIMS, hgen: 9 }) } })).toEqual({ rejection: 401 })
    expect(causes).toEqual(['stale-generation'])
  })

  it('refuses everything when the key could not be read', () => {
    expect(createResolver(undefined, clock)({ headers: { 'x-workain-assertion': VECTOR.assertion } })).toEqual({ rejection: 401 })
  })

  it('maps harness-control roles to tenancy roles', () => {
    expect(tenantRolesOf('admin')).toEqual(['tenant-admin'])
    expect(tenantRolesOf('member')).toEqual(['tenant-member'])
  })
})
