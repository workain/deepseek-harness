/**
 * Slot components: the two main pages and their sidebar icons. They bind the injected API to the screens.
 *
 * @module @deepseek-ai/dsh-workain-org-admin/src/client/panels
 */

import type { ReactNode } from 'react'
import { IconLinkOutlineRegular, IconUsersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { HcAdminApi, HcUserApi } from './hc-api.ts'
import { MyConnections } from './MyConnectionsPage.tsx'
import { OrgConnections } from './OrgConnectionsPage.tsx'

/** What the Organization page receives. */
export interface OrgConnectionsInjected {
  /** The §8.1 client through the door. */
  readonly api: HcAdminApi
}

/** What the My connections page receives. */
export interface MyConnectionsInjected {
  /** The §8.2 client through the door. */
  readonly api: HcUserApi
}

/**
 * @param props - runtime share, the injected admin API and `t`.
 * @returns Organization › Connections.
 */
export function OrgConnectionsPanel(props: PropsRuntime<'main'> & InjectFace<OrgConnectionsInjected> & PropsLocale<'orgAdmin'>): ReactNode {
  return <OrgConnections api={props.api} t={props.t} />
}

/**
 * @param props - runtime share, the injected user API and `t`.
 * @returns Profile › My connections.
 */
export function MyConnectionsPanel(props: PropsRuntime<'main'> & InjectFace<MyConnectionsInjected> & PropsLocale<'orgAdmin'>): ReactNode {
  return <MyConnections api={props.api} t={props.t} />
}

/**
 * @param props - the sidebar's icon share.
 * @returns the Organization entry icon.
 */
export function OrgPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconUsersOutlineRegular size={size} />
}

/**
 * @param props - the sidebar's icon share.
 * @returns the My connections entry icon.
 */
export function MePanelIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconLinkOutlineRegular size={size} />
}
