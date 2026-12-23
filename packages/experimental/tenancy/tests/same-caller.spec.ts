import { Context } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { afterEach, expect, it } from 'vitest'
import * as Tenancy from '../src/index.ts'
import type { TenantPrincipal } from '../src/principal.ts'

const ANNA: TenantPrincipal = { kind: 'tenant', tenantId: '1', subjectId: '7', roles: ['tenant-member'] }
const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

/** The comparison that host code asks, through the registered tenant policy. */
async function comparison(): Promise<(left: object, right: object) => boolean> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(Tenancy)
  return (left, right) => ctx.remoteAccess.sameCaller({ ...ANNA, ...left }, { ...ANNA, ...right })
}

it('compares tenant and subject, not role or name', async () => {
  const same = await comparison()
  expect(same({}, { roles: ['tenant-admin'], displayName: 'New name' })).toBe(true)
  expect(same({}, { subjectId: '8' })).toBe(false)
  expect(same({}, { tenantId: '2' })).toBe(false)
})

it.each(['tenantId', 'subjectId'])('never equates a missing, empty, or non-text %s, on either side or on both', async (field) => {
  const same = await comparison()
  for (const value of [undefined, null, '', 7, ['7']]) {
    expect(same({ [field]: value }, { [field]: value })).toBe(false)
    expect(same({}, { [field]: value })).toBe(false)
    expect(same({ [field]: value }, {})).toBe(false)
    expect(same({ [field]: value }, { [field]: String(value) })).toBe(false)
  }
})
