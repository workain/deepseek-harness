/**
 * Hash routes of the two pages. Hash routes work behind the door and on a bare Host alike, because the fragment never
 * leaves the browser (UI kit design note 03 §3). Only fragments starting with `#/` are routes.
 *
 * @module @deepseek-ai/dsh-workain-org-admin/src/client/routes
 */

import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'

/** Main panel id of Organization › Connections. */
export const ORG_PANEL = 'workain-org-connections' as MainPanelId
/** Main panel id of Profile › My connections. */
export const ME_PANEL = 'workain-my-connections' as MainPanelId

const ROUTES: readonly (readonly [string, MainPanelId])[] = [
  ['#/org/connections', ORG_PANEL],
  ['#/me/connections', ME_PANEL],
]

/**
 * The page a fragment routes to. A route may carry a trailing `/<rest>` for the page to read.
 * @param hash - `location.hash`.
 * @returns the page a route names, or undefined for any other fragment.
 */
export function panelForHash(hash: string): MainPanelId | undefined {
  return ROUTES.find(([route]) => hash === route || hash.startsWith(`${route}/`))?.[1]
}

/**
 * The fragment to show after the selected page changed.
 * @param panel - the selected main panel, or null for the Conversation.
 * @param hash - the current `location.hash`.
 * @returns this plugin's route when one of its pages is selected; an empty fragment (`#`-less URL) when another
 *   page was selected while this plugin's route was showing; undefined when the fragment is not this plugin's to change.
 */
export function hashForPanel(panel: MainPanelId | null, hash: string): string | undefined {
  const route = ROUTES.find(([, id]) => id === panel)?.[0]
  if (route !== undefined) return panelForHash(hash) === panel ? undefined : route
  return panelForHash(hash) === undefined ? undefined : `${window.location.pathname}${window.location.search}`
}
