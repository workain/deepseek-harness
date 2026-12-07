/**
 * Organization admin, browser half: **Organization connections** for org admins and **My connections** for every
 * person (harness-control#2264 items 1.6 and 1.7, DEC-019).
 *
 * Both pages call harness-control's connection APIs from the browser through the dsh door's relay
 * (`Config.hcApiBase`) with the person's own harness-control session, naming the organization the door
 * rendered the page for (`X-Workain-Expected-Workspace`) so a tab left on another organization is refused
 * instead of acting there. The Host is not on that path: this plugin has no Host half, and no Host code holds a
 * harness-control credential or a connection value.
 *
 * **Role gate.** The Organization entry and page are installed only while the Peer holds `credentials/describe`,
 * which `workain-org-scope` grants to `tenant-admin` alone (`workain:org-admin-host`), and which the owner of a bare
 * Host always holds. Hiding is not enforcement: harness-control answers a member's admin call with 403, and the page
 * shows that refusal.
 *
 * **Routes.** `#/org/connections` and `#/me/connections` select the pages and survive a reload on a bare Host as well
 * as behind the door. A fragment that does not start with `#/` is left alone, so other plugins' fragment handoffs keep
 * working. A route to a page this person does not have selects nothing.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
// Type-only: merges the Remote namespaces, so `credentials/describe` is a known endpoint.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import z from '@deepseek-ai/schemastery'
import { createHcAdminApi, createHcUserApi, relayBase, renderedOrganization, trustedHcOrigin } from './hc-api.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh, type OrgAdminKey } from './locales.ts'
import { MyConnectionsPanel, OrgConnectionsPanel, OrgPanelIcon, MePanelIcon, type MyConnectionsInjected, type OrgConnectionsInjected } from './panels.tsx'
import { panelForHash, hashForPanel, ME_PANEL, ORG_PANEL } from './routes.ts'

export type { OrgAdminKey } from './locales.ts'
export type { HcAdminApi, HcUserApi } from './hc-api.ts'
export { ME_PANEL, ORG_PANEL } from './routes.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Connections screens copy. */
    'orgAdmin': OrgAdminKey
  }
}

/** Deployment configuration. */
export interface Config {
  /** Path of the door's harness-control relay, resolved against the page's base URI. */
  readonly hcApiBase: string
  /**
   * The harness-control app origin (`https://app.example`) confirmation pages open on, used when the door's badge
   * names none (`data-hc-origin`). Empty: only the badge decides, and without it no confirmation is opened.
   */
  readonly hcOrigin: string
}

export const Config: z<Config> = z.object({
  hcApiBase: z.string().pattern(/^\/[A-Za-z0-9_./-]*$/u).default('/_frontdoor/hc'),
  hcOrigin: z.string().pattern(/^(https?:\/\/[^/?#\s]+\/?)?$/u).default(''),
})

/** The Remote action whose access marks an organization admin; see the module documentation. */
export const ADMIN_SIGNAL = 'credentials/describe'

/** Slots, dictionaries, panel selection and the access snapshot. */
export const inject = ['slots', 'locale', 'layout', 'remoteAccess']

/**
 * Register both pages, their sidebar entries and their hash routes.
 * @param ctx - the browser plugin context.
 * @param config - validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh, ja, es, fr, de, ru, pt }), 'workain-org-admin: dictionaries')
  const t = ctx.locale.bind(NS)
  const base = relayBase(document.baseURI, config.hcApiBase)
  const fetchImpl = (input: string, init: RequestInit): Promise<Response> => fetch(input, init)
  const organization = (): string | undefined => renderedOrganization(document)
  const confirmOrigin = (): string | undefined => trustedHcOrigin(document, config.hcOrigin)
  const userFace: MyConnectionsInjected = { api: createHcUserApi(base, fetchImpl, organization, confirmOrigin) }
  const adminFace: OrgConnectionsInjected = { api: createHcAdminApi(base, fetchImpl, organization, confirmOrigin) }

  const followHash = (): void => {
    const panel = panelForHash(window.location.hash)
    if (panel === undefined) return
    try {
      ctx.layout.selectPanel(panel)
    } catch (absent) {
      // The route names a page this person does not have (a member opening #/org/connections); stay where they are.
      void absent
    }
  }

  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: ME_PANEL, locale: NS, inject: () => userFace }, MyConnectionsPanel))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: ME_PANEL, order: 60, label: () => t('panel.me'), locale: NS,
  }, MePanelIcon))
  ctx.remoteAccess.whenAccess(ADMIN_SIGNAL, function* () {
    yield ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: ORG_PANEL, locale: NS, inject: () => adminFace }, OrgConnectionsPanel))
    yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist', id: ORG_PANEL, order: 59, label: () => t('panel.org'), locale: NS,
    }, OrgPanelIcon))
    // The admin page now exists, so a route that named it before the access snapshot arrived can select it.
    followHash()
  })

  ctx.effect(() => {
    window.addEventListener('hashchange', followHash)
    followHash()
    return () => { window.removeEventListener('hashchange', followHash) }
  }, 'workain-org-admin: hash routes')
  ctx.effect(() => ctx.layout.panelInfo.subscribe(() => {
    const next = hashForPanel(ctx.layout.panelInfo.getSnapshot().activePanelId, window.location.hash)
    if (next !== undefined) window.history.replaceState(window.history.state, '', next)
  }), 'workain-org-admin: route follows the selected page')
}
