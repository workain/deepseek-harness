/**
 * Browser half: a task-outcome control in every session header ("Mark solved" / "Solved" / "Not solved"), backed by
 * harness-control's outcome API through the dsh door's relay (harness-control#2270 M5). Mounted only by the
 * organization roles overlay; on a page the door did not serve it renders nothing.
 *
 * @module @deepseek-ai/dsh-workain-session-outcome/src/client
 */

import type { Context } from '@deepseek-ai/cordis'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the 'conversation.session.header.utilities' SlotMap row.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: ctx.slots on the client root context.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: the standard Session props the slot component receives.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import z from '@deepseek-ai/schemastery'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'
import { OutcomeAction, type OutcomeActionInjected } from './OutcomeAction.tsx'
import { createOutcomeApi, relayBase, renderedOrganization } from './outcome-api.ts'

export type { OutcomeKey } from './locales.ts'
export { OutcomeAction, RETRY_HIDDEN_MS, type OutcomeActionInjected, type OutcomeActionProps } from './OutcomeAction.tsx'
export {
  createOutcomeApi,
  EXPECTED_ORGANIZATION_HEADER,
  OutcomeApiError,
  relayBase,
  renderedOrganization,
  type OutcomeApi,
  type OutcomeState,
  type OutcomeView,
} from './outcome-api.ts'

/** Deployment configuration. */
export interface Config {
  /** Path of the door's harness-control relay, resolved against the page's base URI. */
  readonly hcApiBase: string
}

export const Config: z<Config> = z.object({
  hcApiBase: z.string().pattern(/^\/[A-Za-z0-9_./-]*$/u).default('/_frontdoor/hc'),
})

/** The header slot this plugin contributes to. */
export const SLOT = 'conversation.session.header.utilities'

/** Slots and dictionaries. */
export const inject = ['slots', 'locale']

/**
 * Register the dictionaries and the header control.
 * @param ctx - the browser plugin context.
 * @param config - validated configuration.
 */
export function apply(ctx: Context, config: Partial<Config> = {}): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, de, es, fr, pt, ru }), 'workain-session-outcome: dictionaries')
  const base = relayBase(document.baseURI, config.hcApiBase ?? '/_frontdoor/hc')
  const face: OutcomeActionInjected = {
    api: createOutcomeApi(base, (input, init) => fetch(input, init), () => renderedOrganization(document)),
  }
  ctx.slots.inject(SLOT, () => ctx.slots.register({
    name: SLOT,
    id: 'workain-session-outcome',
    order: -4,
    locale: NS,
    inject: (): OutcomeActionInjected => face,
  }, OutcomeAction))
}
