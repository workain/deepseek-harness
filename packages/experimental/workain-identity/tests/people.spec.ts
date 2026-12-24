/** Current roles (workain/dsh-workain-plugins#27), through the mounted plugin. */
import { createHmac } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import type { VerifiedAssertion } from '../src/assertion.ts'
import type { LastSeenRecord } from '../src/last-seen-file.ts'
import { MAX_REMEMBERED_PEOPLE, People } from '../src/people.ts'
import { ANNA, at, clock, home, host, mint, T0 } from './host.ts'

/** Pinned in harness-control as well: `test_ephemeral_vector` in gateway/tests/test_hc2268_r1_host_identity.py. */
const EPHEMERAL_VECTOR = {
  keyFile: '{"v":1,"ws":3,"hgen":2,"key":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"}',
  key: Buffer.from(Array.from({ length: 32 }, (_, index) => index)),
  payload: '{"ephemeral":true,"exp":1765000060,"hgen":2,"iat":1765000000,"role":"admin","uid":7,"username":"anna","ws":3}',
  assertion: 'v1.eyJlcGhlbWVyYWwiOnRydWUsImV4cCI6MTc2NTAwMDA2MCwiaGdlbiI6MiwiaWF0IjoxNzY1MDAwMDAwLCJyb2xlIjoiYWRtaW4iLCJ1aWQiOjcsInVzZXJuYW1lIjoiYW5uYSIsIndzIjozfQ.uWZDP-0cyljWYDTp9gdlKnCYekQCIne022Gqm8ejbCc',
  validAt: 1765000030,
}

describe('workainIdentity.currentRole', () => {
  it('returns the lower role after an admin is demoted and makes one request', async () => {
    const { identity, request } = await host(home().dir)
    request(at('admin', T0))
    expect(identity.currentRole(ANNA)).toBe('tenant-admin')
    clock(T0 + 100)
    request(at('member', T0 + 100))
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
  })

  it('returns the higher role after a promotion', async () => {
    const { identity, request } = await host(home().dir)
    request(at('member', T0))
    request(at('admin', T0 + 1))
    expect(identity.currentRole(ANNA)).toBe('tenant-admin')
  })

  it('does not let an admin assertion issued before the demotion, or in the same second, undo it', async () => {
    const { identity, request } = await host(home().dir)
    clock(T0 + 10)
    request(at('member', T0 + 10))
    clock(T0 + 20)
    // The older assertion is still valid, but admits a member only (harness-control#2947); its page was just used, which counts.
    expect(request(at('admin', T0))).toHaveProperty('principal.roles', ['tenant-member'])
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 20) * 1000)
    request(at('admin', T0 + 10))
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
    // The late arrival did not move the ordering back either.
    request(at('admin', T0 + 5))
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
    request(at('admin', T0 + 11))
    expect(identity.currentRole(ANNA)).toBe('tenant-admin')
  })

  it('lowers the role even when the member assertion is not the newest', async () => {
    const { identity, request } = await host(home().dir)
    request(at('admin', T0 + 3))
    request(at('member', T0))
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
  })

  it.each([
    ['missing', undefined],
    ['malformed', 'v1.nope'],
    ['signed with another key', mint({}, Buffer.alloc(32, 9))],
    ['expired', at('admin', T0 - 60)],
    ['not yet valid', at('admin', T0 + 6)],
    ['another organization', mint({ ws: 4 })],
    ['another launch', mint({ hgen: 1 })],
    ['unknown role', mint({ role: 'owner' })],
  ])('remembers nothing from a refused assertion: %s', async (_case, assertion) => {
    const { identity, request } = await host(home().dir)
    expect(request(assertion)).toEqual({ rejection: 401 })
    for (const tenantId of ['3', '4']) expect(identity.currentRole({ tenantId, subjectId: '7' })).toBeUndefined()
    // Nor does it change what is already remembered, neither role nor time.
    request(at('member', T0))
    clock(T0 + 1)
    const forged = assertion === undefined ? undefined : `${assertion}x`
    expect(request(forged)).toEqual({ rejection: 401 })
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * 1000)
  })

  it('answers unknown for anyone not seen, and never confuses people of different tenants', async () => {
    const { identity, request } = await host(home().dir)
    expect(identity.currentRole(ANNA)).toBeUndefined()
    request(at('admin', T0))
    expect(identity.currentRole({ tenantId: '3', subjectId: '8' })).toBeUndefined()
    expect(identity.currentRole({ tenantId: '4', subjectId: '7' })).toBeUndefined()
    expect(identity.currentRole({ tenantId: '7', subjectId: '3' })).toBeUndefined()
  })

  it('cannot be replaced by another plugin by accident', async () => {
    const { identity } = await host(home().dir)
    expect(() => { Object.assign(identity, { currentRole: () => 'tenant-admin' }) }).toThrow(TypeError)
    expect(identity.currentRole(ANNA)).toBeUndefined()
  })

  it('answers through ctx.get without an inject, the form the README gives, and unknown where the plugin is missing', async () => {
    const { ctx, request } = await host(home().dir)
    request(at('member', T0))
    const answers: unknown[] = []
    const reader = (inner: Context) => { answers.push(inner.get('workainIdentity')?.currentRole?.(ANNA)) }
    await ctx.plugin(reader)
    const bare = new Context()
    await bare.plugin(reader)
    await bare.fiber.dispose()
    expect(answers).toEqual(['tenant-member', undefined])
  })

  it('knows nobody when the key file is unusable', async () => {
    const files = home('nope')
    const { identity, request } = await host(files.dir)
    expect(request(at('admin', T0))).toEqual({ rejection: 401 })
    expect(identity.currentRole(ANNA)).toBeUndefined()
    expect(identity.lastSeenAtMs(ANNA)).toBeUndefined()
    expect(existsSync(files.seenFile)).toBe(false)
  })

  it('admits with the role of the newest assertion', async () => {
    const { request } = await host(home().dir)
    const admitted = (role: string) => ({
      principal: { kind: 'tenant', tenantId: '3', subjectId: '7', roles: [`tenant-${role}`], displayName: 'anna-secret-name' },
      peerKey: `3:7:${role}`,
    })
    expect(request(at('admin', T0))).toEqual(admitted('admin'))
    expect(request(at('member', T0 + 1))).toEqual(admitted('member'))
    // Issued before the member one, so it no longer admits an admin (harness-control#2947).
    expect(request(at('admin', T0))).toEqual(admitted('member'))
    expect(request()).toEqual({ rejection: 401 })
  })

  it('logs no name, id or assertion when it remembers, answers or refuses', async () => {
    const { identity, request, logged } = await host(home().dir)
    logged.length = 0 // the start reported that there is no last-seen file yet
    request(at('admin', T0))
    request(at('member', T0 + 1))
    identity.currentRole(ANNA)
    identity.currentRole({ tenantId: '3', subjectId: '8' })
    // The demotion ended the admin's connections, which is reported without saying whose.
    expect(logged).toEqual(['workain-identity: ended the connections of 1 admitted caller(s) (changed)'])
    logged.length = 0
    request(mint({ hgen: 1 }))
    expect(logged).toEqual(['workain-identity: refused a request (stale-generation)'])
  })
})

describe('an ephemeral assertion', () => {
  it('as harness-control signs it is admitted, and neither role nor last seen is recorded', async () => {
    const files = home(EPHEMERAL_VECTOR.keyFile)
    const { identity, request } = await host(files.dir)
    clock(EPHEMERAL_VECTOR.validAt)
    expect(request(EPHEMERAL_VECTOR.assertion)).toEqual({
      principal: { kind: 'tenant', tenantId: '3', subjectId: '7', roles: ['tenant-admin'], displayName: 'anna' },
      peerKey: '3:7:admin',
    })
    expect(identity.currentRole(ANNA)).toBeUndefined()
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * 1000)
    expect(JSON.parse(readFileSync(files.seenFile, 'utf8'))).toMatchObject({ seen: {} })
    // The bytes are what this payload and key give.
    const segment = Buffer.from(EPHEMERAL_VECTOR.payload).toString('base64url')
    expect(`v1.${segment}.${createHmac('sha256', EPHEMERAL_VECTOR.key).update(segment, 'ascii').digest('base64url')}`).toBe(EPHEMERAL_VECTOR.assertion)
  })

  it.each(['Ephemeral', 'ephemral', 'EPHEMERAL', 'is_ephemeral'])('is an ordinary one when the field is spelt %s, so a rename on either side is noticed', async (field) => {
    const { identity, request } = await host(home().dir)
    clock(T0 + 30)
    expect(request(at('admin', T0, { [field]: true }))).toHaveProperty('peerKey', '3:7:admin')
    expect(identity.currentRole(ANNA)).toBe('tenant-admin')
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 30) * 1000)
  })

  it('is admitted exactly like an ordinary one', async () => {
    const { request } = await host(home().dir)
    const ordinary = request(at('admin', T0))
    expect(ordinary).toHaveProperty('peerKey', '3:7:admin')
    expect(request(at('admin', T0, { ephemeral: true }))).toEqual(ordinary)
    expect(request(at('admin', T0, { ephemeral: false }))).toEqual(ordinary)
  })

  it('leaves someone unknown unknown', async () => {
    const files = home()
    const { identity, request } = await host(files.dir)
    clock(T0 + 100)
    request(at('admin', T0 + 100, { ephemeral: true }))
    expect(identity.currentRole(ANNA)).toBeUndefined()
    // No entry: still the start of the record, and nothing in the file.
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * 1000)
    expect(JSON.parse(readFileSync(files.seenFile, 'utf8'))).toMatchObject({ seen: {} })
  })

  it('changes neither role nor time of someone known, and the next ordinary one is recorded as usual', async () => {
    const { identity, request } = await host(home().dir)
    request(at('member', T0))
    clock(T0 + 100)
    request(at('admin', T0 + 100, { ephemeral: true }))
    expect(identity.currentRole(ANNA)).toBe('tenant-member')
    expect(identity.lastSeenAtMs(ANNA)).toBe(T0 * 1000)
    // Issued before the ephemeral one, so that one did not move the order either.
    request(at('admin', T0 + 90))
    expect(identity.currentRole(ANNA)).toBe('tenant-admin')
    expect(identity.lastSeenAtMs(ANNA)).toBe((T0 + 100) * 1000)
    // Nor does an ephemeral member assertion lower a role.
    request(at('member', T0 + 100, { ephemeral: true }))
    expect(identity.currentRole(ANNA)).toBe('tenant-admin')
  })

  it('counts as ordinary when the field is false', async () => {
    const { identity, request } = await host(home().dir)
    request(at('admin', T0, { ephemeral: false }))
    expect(identity.currentRole(ANNA)).toBe('tenant-admin')
  })

  it.each(['true', 1, 0, null, {}])('is refused as malformed when the field is %j', async (ephemeral) => {
    const { identity, request, logged } = await host(home().dir)
    logged.length = 0
    expect(request(at('admin', T0, { ephemeral }))).toEqual({ rejection: 401 })
    expect(identity.currentRole(ANNA)).toBeUndefined()
    expect(logged).toEqual(['workain-identity: refused a request (malformed)'])
  })
})

describe('the bound', () => {
  const seen = (userId: number): VerifiedAssertion =>
    ({ userId, username: 'x', organizationId: '3', role: 'admin', issuedAt: T0, expiresAt: T0 + 60 })

  function people(limit?: number) {
    let written: LastSeenRecord | undefined
    const file = { read: () => ({ unusable: 'missing' }), write: (record: LastSeenRecord) => { written = record } }
    const memory = new People('3', file, { info() {}, warn() {} }, () => undefined, () => T0 * 1000, limit)
    const known = (ids: number[]) => ids.filter(id => memory.currentRole({ tenantId: '3', subjectId: String(id) }) !== undefined)
    return { memory, known, stored: () => [...written!.seen.keys()].map(Number).sort((a, b) => a - b) }
  }

  it('forgets the person seen longest ago, in memory and in the file, and then their role is unknown', () => {
    const { memory, known, stored } = people(3)
    for (const id of [1, 2, 3]) memory.verified(seen(id), 0)
    // Seeing someone already remembered costs nobody their place, not even for a moment.
    memory.verified(seen(2), 0)
    expect(known([1, 2, 3])).toEqual([1, 2, 3])
    memory.verified(seen(1), 0)
    expect(known([1, 2, 3])).toEqual([1, 2, 3])
    memory.verified(seen(4), 0)
    expect(known([1, 2, 3, 4])).toEqual([1, 2, 4])
    expect(stored()).toEqual([1, 2, 4])
  })

  it('holds for messages too', () => {
    const { memory, stored } = people(2)
    for (const id of [1, 2, 3]) memory.wrote({ tenantId: '3', subjectId: String(id) }, T0 * 1000)
    expect(stored()).toEqual([2, 3])
  })

  it('forgets the person seen longest ago after a restart as well, whatever the order in the file', () => {
    // JSON keeps ids in ascending order, not in order of sighting.
    const seenAt = new Map([['1', 3000], ['2', 1000], ['3', 2000]])
    const file = { read: () => ({ since: 0, seen: seenAt }), write() {} }
    const load = (limit: number) => new People('3', file, { info() {}, warn() {} }, () => undefined, () => T0 * 1000, limit)
    const times = (memory: People) => [1, 2, 3].map(id => memory.lastSeenAtMs({ tenantId: '3', subjectId: String(id) }))
    expect(times(load(2))).toEqual([3000, 0, 2000])
    const full = load(3)
    full.verified(seen(4), 0)
    expect(times(full)).toEqual([3000, 0, 2000])
    // By time, not by order of arrival: an input can be reported long after it was made.
    const late = load(3)
    late.verified(seen(4), T0 * 1000 - 1500)
    late.verified(seen(5), 0)
    expect(times(late)).toEqual([3000, 0, 2000])
    expect(late.currentRole({ tenantId: '3', subjectId: '4' })).toBeUndefined()
  })

  it('forgets first the person whose time was ahead of the clock and is replaced', () => {
    let now = T0 * 1000
    const file = { read: () => ({ unusable: 'missing' }), write() {} }
    const memory = new People('3', file, { info() {}, warn() {} }, () => undefined, () => now, 2)
    now += 5000
    memory.verified(seen(1), 0)
    now += 9 * 24 * 3600 * 1000
    memory.verified(seen(2), 0)
    now = T0 * 1000 + 6000
    memory.verified(seen(3), 0)
    const known = [1, 2, 3].filter(id => memory.currentRole({ tenantId: '3', subjectId: String(id) }) !== undefined)
    expect(known).toEqual([1, 3])
  })

  it('is ten thousand people by default', () => {
    // Filled from the file, which costs one write instead of one per person.
    const seenAt = new Map(Array.from({ length: MAX_REMEMBERED_PEOPLE + 1 }, (_, id) =>
      [String(id), T0 * 1000 - 10 * (MAX_REMEMBERED_PEOPLE - id)]))
    const file = { read: () => ({ since: 0, seen: seenAt }), write() {} }
    const memory = new People('3', file, { info() {}, warn() {} }, () => undefined, () => T0 * 1000)
    expect(memory.lastSeenAtMs({ tenantId: '3', subjectId: '0' })).toBe(0)
    expect(memory.lastSeenAtMs({ tenantId: '3', subjectId: '1' })).toBeGreaterThan(0)
  })
})
