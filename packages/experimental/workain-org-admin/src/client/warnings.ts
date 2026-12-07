/**
 * Checks the connection forms run before a write, from the secrets after-list (harness-control#2264 comment
 * 7467099781 and 1.2-N4). harness-control validates every write and returns its own `broad_wildcard` warning; these
 * checks only warn before the write or keep a choice off a form a person cannot use.
 *
 * @module @deepseek-ai/dsh-workain-org-admin/src/client/warnings
 */

import { getPublicSuffix } from 'tldts'
import type { Catalog, ServiceTypeMeta } from './hc-api.ts'

/**
 * Whether a kind is an organization or bot identity that a person may not own.
 * @param type - catalog service type.
 * @param kindId - one of its kinds.
 * @returns whether only an organization may hold a connection of this kind, such as `github_app_installation`.
 */
export function isOrgOnlyKind(type: ServiceTypeMeta, kindId: string): boolean {
  return type.org_only_kinds.includes(kindId)
}

/**
 * The service types and kinds a person may add as their own connection.
 * @param catalog - the type catalog.
 * @returns user-provisionable types, each limited to its `user_kinds`; a type left with no kind is dropped.
 */
export function personalTypes(catalog: Catalog): readonly ServiceTypeMeta[] {
  return catalog.service_types.flatMap((type) => {
    if (!type.user_provisionable) return []
    const kinds = type.allowed_kinds.filter(kind => type.user_kinds.includes(kind.id))
    return kinds.length === 0 ? [] : [{ ...type, allowed_kinds: kinds }]
  })
}

/** harness-control's label rule: 1-128 characters after trimming, no control characters. */
const LABEL_MAX = 128
const CONTROL = /[\u0000-\u001f\u007f]/u

/** Result of {@link checkLabel}. */
export type LabelCheck =
  | { readonly kind: 'ok'; readonly label: string }
  | { readonly kind: 'empty' | 'invalid' }
  | { readonly kind: 'duplicate'; readonly label: string }

/**
 * Trim a typed label and check it against harness-control's rule and the labels already in the list. Uniqueness is
 * per owner and ignores case, as harness-control checks it.
 * @param typed - the text the person entered.
 * @param existing - labels of the connections shown with it, which share its owner.
 * @returns the trimmed label, or why it cannot be used.
 */
export function checkLabel(typed: string, existing: readonly string[]): LabelCheck {
  const label = typed.trim()
  if (label === '') return { kind: 'empty' }
  if ([...label].length > LABEL_MAX || CONTROL.test(label)) return { kind: 'invalid' }
  const folded = label.toLowerCase()
  if (existing.some(other => other.trim().toLowerCase() === folded)) return { kind: 'duplicate', label }
  return { kind: 'ok', label }
}

/**
 * Whether a `*.` match host covers a whole public suffix (`*.co.uk`, `*.github.io`), and so every site registered
 * under it. harness-control accepts such a wildcard at org scope with a warning, so the form warns before sending.
 * @param host - the match host as typed.
 * @returns true for a wildcard whose remainder is itself a public suffix.
 */
export function isPublicSuffixWildcard(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/:\d+$/u, '')
  if (!name.startsWith('*.')) return false
  const rest = name.slice(2)
  return getPublicSuffix(rest, { allowPrivateDomains: true }) === rest
}
