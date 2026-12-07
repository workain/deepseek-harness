/** Shared spec helpers: an English `t`, and the real clients bound to a {@link StubHc}. */

import { createHcAdminApi, createHcUserApi, type HcAdminApi, type HcUserApi } from '../src/client/hc-api.ts'
import { en, type OrgAdminT } from '../src/client/locales.ts'
import { ORG_ID, StubHc, stubFetch } from './stub-hc.client.ts'

/** The English dictionary with `{name}` interpolation, as the locale runtime renders it. */
export const t: OrgAdminT = (key, params) => en[key].replace(/\{(\w+)\}/gu, (_, name: string) => String(params?.[name]))

/** The harness-control origin the stub's `confirm_url` points at, and the one the clients trust. */
export const HC_ORIGIN = 'https://app.example.test'

/** Relay base the clients are built with. */
export const BASE = 'https://dsh.example.test/_frontdoor/hc'

/**
 * @param stub - the stand-in harness-control.
 * @param organization - the organization the page was rendered for, or undefined for no badge.
 * @param origin - the trusted harness-control origin, or undefined when the page knows none.
 * @returns both real clients, talking to the stub.
 */
export function clients(
  stub: StubHc,
  organization: string | undefined = ORG_ID,
  origin: string | undefined = HC_ORIGIN,
): { admin: HcAdminApi; user: HcUserApi } {
  const fetchImpl = stubFetch(stub)
  return {
    admin: createHcAdminApi(BASE, fetchImpl, () => organization, () => origin),
    user: createHcUserApi(BASE, fetchImpl, () => organization, () => origin),
  }
}
