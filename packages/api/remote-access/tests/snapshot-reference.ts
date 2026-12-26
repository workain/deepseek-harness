/**
 * The access snapshot computed the plain way: every binding is compared with every other. The service groups them by
 * resource first (harness-control#3105); the specs compare its answers with these.
 */
import type { RemoteAccessBinding, RemoteAccessFrame, RemoteAccessGrant, RemoteAccessResource } from '../src/index.ts'

interface PlainBinding {
  readonly role: { readonly actions: readonly string[] }
  readonly resource: RemoteAccessResource
  condition?(request: { readonly action: string; readonly resource: RemoteAccessResource }): { readonly kind: string }
}

const same = (left: { readonly kind: string; readonly id?: unknown }, right: { readonly kind: string; readonly id?: unknown }): boolean =>
  left.kind === right.kind && left.id === right.id

function allowed(bindings: readonly PlainBinding[], action: string, resource: RemoteAccessResource): boolean {
  for (const binding of bindings) {
    if (!same(binding.resource, resource) || !binding.role.actions.includes(action)) continue
    if (binding.condition === undefined) return true
    try {
      if (binding.condition({ action, resource }).kind === 'allow') return true
    } catch {
      return false
    }
  }
  return false
}

/**
 * @param held - the bindings of one principal.
 * @returns its grants, in the order in which the resources are first bound.
 */
export function plainGrants(held: readonly RemoteAccessBinding[]): RemoteAccessGrant[] {
  const bindings = held as readonly PlainBinding[]
  const grants: RemoteAccessGrant[] = []
  const seen: RemoteAccessResource[] = []
  for (const { resource } of bindings) {
    if (seen.some(other => same(other, resource))) continue
    seen.push(resource)
    const candidates = new Set(bindings.filter(binding => same(binding.resource, resource))
      .flatMap(binding => binding.role.actions.filter(action => !action.startsWith('event:'))))
    const actions = [...candidates].filter(action => allowed(bindings, action, resource)).sort()
    if (actions.length > 0) grants.push({ resource, actions })
  }
  return grants
}

/**
 * @param previous - the grants a page holds.
 * @param next - the grants after a change.
 * @returns the frames the page gets, in order.
 */
export function plainFrames(previous: readonly RemoteAccessGrant[], next: readonly RemoteAccessGrant[]): RemoteAccessFrame[] {
  return [
    ...next.filter((grant) => {
      const before = previous.find(other => same(other.resource, grant.resource))
      return before === undefined || JSON.stringify(before.actions) !== JSON.stringify(grant.actions)
    }).map(grant => ({ type: 'upsert', grant } as const)),
    ...previous.filter(grant => !next.some(other => same(other.resource, grant.resource)))
      .map(({ resource }) => ({ type: 'remove', resource } as const)),
  ]
}

/**
 * Made-up but repeatable choices.
 * @param seed - names one sequence.
 * @returns a function that picks a whole number from 0 up to, not including, its argument.
 */
export function choices(seed: number): (below: number) => number {
  let state = seed * 2_654_435_761 >>> 0 || 1
  return (below) => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state % below
  }
}
