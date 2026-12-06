/** Types of the read-only re-point plan script (repoint-workspaces.mjs). */
export interface RepointOptions { dshHome: string; level: string; poolRoot: string | null; json: boolean }
export interface RepointPlan {
  overrides: Record<string, { level: string }>
  anchors: Array<{ id: string; title: string; from: string; to: string }>
  skipped: Array<{ id: string; path: string; reason: string }>
}
/** Parse argv after the script path. */
export function parseArgs(argv: string[]): RepointOptions
/** Build the plan from a workspace store; never writes. */
export function plan(options: Omit<RepointOptions, 'json'>): Promise<RepointPlan>
/** Render the overrides as YAML for the forge row config. */
export function overridesYaml(overrides: RepointPlan['overrides']): string
