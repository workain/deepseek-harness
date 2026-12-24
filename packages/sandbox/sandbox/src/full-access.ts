/**
 * The one rule on where `danger-full-access` exists (harness-control#2908). A Host launched for an
 * organization shares its operating-system user with other organizations' Hosts, so no session there
 * runs without the file sandbox, whatever its log, its settings or its preset say.
 *
 * @module dsh-sandbox/full-access
 */

import { launchRequiresTenantAdmission } from '@deepseek-ai/dsh-launch-environment'
import type { SandboxMode } from './index.ts'

/**
 * Whether sessions of this Host may run in `danger-full-access`. Fixed for the life of the process.
 * @returns `false` on a Host launched for an organization, `true` on every other one.
 */
export function fullAccessAvailable(): boolean {
  return !launchRequiresTenantAdmission()
}

/**
 * Reduce a requested or stored mode to one this Host allows.
 * @param mode - the mode a session log, a configuration or a caller names.
 * @returns `workspace-write` for `danger-full-access` where full access is not available, otherwise the mode unchanged.
 */
export function admittedSandboxMode(mode: SandboxMode): SandboxMode {
  return mode === 'danger-full-access' && !fullAccessAvailable() ? 'workspace-write' : mode
}
