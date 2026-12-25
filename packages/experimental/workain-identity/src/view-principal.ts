/**
 * An admin who looks at a person's work ("view as user", harness-control#2938).
 *
 * It has a principal kind of its own, so nothing that asks about a person or a `tenant` role finds one here: a view
 * is not the admin with fewer rights, and never the person who is viewed.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/view-principal
 */

import type { Principal } from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** One open view, as harness-control asserted it. */
    'tenant-view': ViewPrincipal
  }
}

/** One view: an admin, the person whose work they look at, and the view's id in harness-control. */
export interface ViewPrincipal {
  readonly kind: 'tenant-view'
  readonly tenantId: string
  readonly viewId: string
  /** The admin who looks. */
  readonly adminId: string
  /** The person whose work is shown. They are not the caller. */
  readonly personId: string
}

/**
 * @param principal - any caller.
 * @returns the view the caller speaks for, when it is one.
 */
export function viewOf(principal: Principal): ViewPrincipal | undefined {
  return principal.kind === 'tenant-view' ? principal : undefined
}

/**
 * Identity of one view. All three ids are in it, so an assertion that names a known view with another admin or
 * person is another view, for which harness-control gives no yes.
 * @param view - the view.
 * @returns its Peer key; no person's Peer key starts the same way.
 */
export function viewKeyOf(view: ViewPrincipal): string {
  return `view:${JSON.stringify([view.tenantId, view.viewId, view.adminId, view.personId])}`
}
