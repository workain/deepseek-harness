/**
 * Extra bindings other packages add to the `tenant` policy.
 *
 * `remoteAccess.registerPolicy()` accepts one policy per principal kind, and this package owns the
 * `tenant` one. A deployment that needs a role tenancy does not define (for example a Host-admin
 * role bound only for `tenant-admin`) registers a contributor here instead of replacing the policy.
 *
 * Contributions are evaluated only while the tenant's scope projection is fresh: a stale
 * projection still yields no bindings at all, contributed or not.
 *
 * @module @deepseek-ai/dsh-experimental-tenancy/src/contributions
 */

import type { RemoteAccessBinding } from '@deepseek-ai/dsh-api-remote-access/types'
import type { TenantPrincipal } from './principal.ts'

/** Returns the extra bindings one tenant principal holds; called once per access decision. */
export type TenantBindingContributor = (principal: TenantPrincipal) => readonly RemoteAccessBinding[]

/** Registry of {@link TenantBindingContributor}s, exposed as `ctx.tenantBindings`. */
export class TenantBindingRegistry {
  private readonly contributors = new Set<TenantBindingContributor>()
  private readonly listeners = new Set<() => void>()

  /**
   * Add one contributor. Call it inside `ctx.effect()` so fiber disposal removes it.
   * @param contributor - extra bindings for a principal.
   * @returns disposer removing `contributor`.
   */
  register(contributor: TenantBindingContributor): () => void {
    this.contributors.add(contributor)
    this.notify()
    return () => {
      if (this.contributors.delete(contributor)) this.notify()
    }
  }

  /**
   * Every contributed binding for one principal, in registration order.
   * @param principal - the tenant caller being decided.
   * @returns the concatenated contributions.
   */
  bindings(principal: TenantPrincipal): readonly RemoteAccessBinding[] {
    return [...this.contributors].flatMap(contributor => contributor(principal))
  }

  /**
   * Observe registration changes; the plugin wires `remoteAccess.invalidate()` to this.
   * @param listener - called after each effective register or removal.
   * @returns disposer removing `listener`.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }
}
