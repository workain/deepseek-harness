/** What the Host launch overlay (`workain/host-package/roles.patch.yml`) switches off (harness-control#3138). */
import { fileURLToPath } from 'node:url'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'

/** Read a patch list of this repository.
 * @param path - relative to the repository root.
 * @returns its patches, in order.
 */
export const repositoryPatches = (path: string): PatchOptions[] =>
  loadOverlayPatches('test', fileURLToPath(new URL(`../../../../${path}`, import.meta.url)))

/** The rows that stay off, with the package each one mounts. */
export const HOST_OFF = {
  'session-log-deepseek': '@deepseek-ai/dsh-session-log-deepseek',
  'ui-settings-session-log': '@deepseek-ai/dsh-client-ui-settings-session-log',
  'plugin-package-inventory-deepseek': '@deepseek-ai/dsh-plugin-package-inventory-deepseek',
  'product-analytics': '@deepseek-ai/dsh-client-product-analytics',
  'desktop-product-telemetry': '@deepseek-ai/dsh-host-product-telemetry-otel',
  'deepseek-account': '@deepseek-ai/dsh-deepseek-account',
  'llm-deepseek-account': '@deepseek-ai/dsh-llm-deepseek-account',
  'ui-settings-account': '@deepseek-ai/dsh-client-ui-settings-account',
  'ui-account-notifications': '@deepseek-ai/dsh-client-ui-account-notifications',
} as const

/** Their ids. */
export const HOST_OFF_ROWS = Object.keys(HOST_OFF)

/** @returns the overlay's own entries for these rows. */
export const hostOffOverrides = (): PatchOptions[] =>
  repositoryPatches('workain/host-package/roles.patch.yml').filter(patch => patch.id !== undefined && HOST_OFF_ROWS.includes(patch.id))
