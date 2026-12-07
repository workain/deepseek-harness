import { describe, expect, it } from 'vitest'
import type { Catalog, ServiceTypeMeta } from '../src/client/hc-api.ts'
import { checkLabel, isOrgOnlyKind, isPublicSuffixWildcard, personalTypes } from '../src/client/warnings.ts'
import { CATALOG } from './stub-hc.client.ts'

// The stub's catalog literal follows the contract's response fields.
const catalog = CATALOG as Catalog

describe('connection form checks', () => {
  it('flags a wildcard that covers a public suffix, including a private one', () => {
    expect(isPublicSuffixWildcard('*.co.uk')).toBe(true)
    expect(isPublicSuffixWildcard(' *.github.io:443 ')).toBe(true)
    expect(isPublicSuffixWildcard('*.acme.co.uk')).toBe(false)
    expect(isPublicSuffixWildcard('co.uk')).toBe(false)
  })

  it('trims labels, allows any case and up to 128 characters, and finds a duplicate ignoring case', () => {
    expect(checkLabel('  GitHub (org) ', [])).toEqual({ kind: 'ok', label: 'GitHub (org)' })
    expect(checkLabel('   ', [])).toEqual({ kind: 'empty' })
    expect(checkLabel('a'.repeat(129), [])).toEqual({ kind: 'invalid' })
    expect(checkLabel('🙂'.repeat(128), [])).toEqual({ kind: 'ok', label: '🙂'.repeat(128) })
    expect(checkLabel('tab\there', [])).toEqual({ kind: 'invalid' })
    expect(checkLabel('github (ORG)', [' GitHub (org)'])).toEqual({ kind: 'duplicate', label: 'github (ORG)' })
  })

  it('offers a person only user-provisionable types and their user kinds', () => {
    const offered = personalTypes(catalog)
    expect(offered.map(type => [type.id, type.allowed_kinds.map(kind => kind.id)])).toEqual([['github', ['bearer_token']], ['http_api', ['bearer_token']]])
    const github = catalog.service_types[0] as ServiceTypeMeta
    expect(isOrgOnlyKind(github, 'github_app_installation')).toBe(true)
    expect(isOrgOnlyKind(github, 'bearer_token')).toBe(false)
    const noUserKinds: Catalog = { kinds: [], service_types: [{ ...github, user_kinds: [] }] }
    expect(personalTypes(noUserKinds)).toEqual([])
  })
})
