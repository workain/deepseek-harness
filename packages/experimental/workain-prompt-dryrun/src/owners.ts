/**
 * Which package contributed a prompt section or runtime context.
 *
 * dsh's prompt registry keeps no record of who registered an entry, and adding one is a core change
 * the fork avoids. Names are stable and namespaced instead, so ownership is read from the name:
 * exact names first, then prefixes. `tests/owners.spec.ts` scans every first-party registration in
 * the repository and fails when a literal name is missing here or mapped to the wrong package, so a
 * new upstream section cannot silently show as `unknown`. Names this table does not know (a
 * third-party plugin's) are reported as {@link UNKNOWN_OWNER}, never guessed.
 *
 * One limit is structural: a section name can be shadowed per agent. `deployment:persona-prefix`
 * is the deployment persona from `@deepseek-ai/dsh-system-prompt`'s config globally, but an agent
 * preset (`@deepseek-ai/dsh-persona`) or a subagent (`@deepseek-ai/dsh-subagent`) replaces it in
 * that agent's scope; the name alone cannot tell them apart, so the global owner is reported.
 *
 * @module @deepseek-ai/dsh-workain-prompt-dryrun/src/owners
 */

/** Reported when no rule matches. */
export const UNKNOWN_OWNER = 'unknown'

/** Exact section and context names. */
export const EXACT_OWNERS: Readonly<Record<string, string>> = {
  // Built into the registry.
  'harness:identity': '@deepseek-ai/dsh-system-prompt',
  'deployment:persona-prefix': '@deepseek-ai/dsh-system-prompt',
  'deployment:persona-suffix': '@deepseek-ai/dsh-system-prompt',
  // harness-control's instruction layers.
  'workain:instance': '@deepseek-ai/dsh-workain-instructions',
  'workain:organization': '@deepseek-ai/dsh-workain-instructions',
  'workain:workspace': '@deepseek-ai/dsh-workain-instructions',
  // First-party sections.
  'plan:policy': '@deepseek-ai/dsh-plan-mode',
  'team:policy': '@deepseek-ai/dsh-tool-agent-team',
  'tools:ptc-only': '@deepseek-ai/dsh-tool-executor-ptc',
  'tools:sdk': '@deepseek-ai/dsh-tool-executor-ptc',
  'context:file-reference': '@deepseek-ai/dsh-file-reference-local',
  'ui:deliverable-file-references': '@deepseek-ai/dsh-deliverable-file-references',
  'mcp-resource-servers': '@deepseek-ai/dsh-mcp-resources',
  'browser-use:stagehand-native': '@deepseek-ai/dsh-experimental-browser-use-stagehand-native',
  'computer-use:cua-driver-native': '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native',
  'tool:bash': '@deepseek-ai/dsh-tool-bash',
  'tool:pwsh': '@deepseek-ai/dsh-tool-pwsh',
  'tool:read': '@deepseek-ai/dsh-tool-fs',
  'tool:write': '@deepseek-ai/dsh-tool-fs',
  'tool:edit': '@deepseek-ai/dsh-tool-fs',
  'tool:apply_patch': '@deepseek-ai/dsh-tool-fs',
  'tool:glob': '@deepseek-ai/dsh-tool-fs-search',
  'tool:grep': '@deepseek-ai/dsh-tool-fs-search',
  'tool:jobs': '@deepseek-ai/dsh-tool-jobs',
  'tool:pty': '@deepseek-ai/dsh-tool-terminal',
  'tool:pty-panel': '@deepseek-ai/dsh-terminal-panel',
  'tool:web_search': '@deepseek-ai/dsh-tool-web',
  'tool:web_fetch': '@deepseek-ai/dsh-tool-web',
  'tool:lsp': '@deepseek-ai/dsh-tool-lsp',
  'tool:session-query': '@deepseek-ai/dsh-tool-session-query',
  'tool:goal': '@deepseek-ai/dsh-tool-goal',
  'tool:schedule': '@deepseek-ai/dsh-tool-schedule',
  'tool:ralph': '@deepseek-ai/dsh-tool-ralph',
  // Default tool names of plugins whose name is configurable (`toolName`).
  'tool:workflow': '@deepseek-ai/dsh-tool-workflow',
  'tool:subagent': '@deepseek-ai/dsh-tool-subagent',
  'tool:structured_output': '@deepseek-ai/dsh-subagent',
  'harness:source': '@deepseek-ai/dsh-harness-dev-context',
  'app:web-surface': '@deepseek-ai/dsh-harness-dev-context',
  // First-party runtime contexts.
  'working-directory:current': '@deepseek-ai/dsh-working-directory',
  'sandbox:policy': '@deepseek-ai/dsh-sandbox-policy',
  'approval:policy': '@deepseek-ai/dsh-user-approval',
  'subagent:delegation': '@deepseek-ai/dsh-subagent',
  'subagent:identity': '@deepseek-ai/dsh-tool-subagent-control',
  'tool:subagent:depth': '@deepseek-ai/dsh-tool-subagent',
  // Entries the dry-run itself adds (see dryrun.ts).
  'agent-instructions:baseline': '@deepseek-ai/dsh-agent-instructions',
  tools: '@deepseek-ai/dsh-tools',
}

/** Prefixes for names that carry a runtime part, longest first. */
export const PREFIX_OWNERS: readonly (readonly [prefix: string, owner: string])[] = [
  // `mcp:<server>`, one per configured MCP server.
  ['mcp:', '@deepseek-ai/dsh-mcp-client'],
]

/**
 * @param name - a section or context name.
 * @returns the package that contributes it, or {@link UNKNOWN_OWNER}.
 */
export function ownerOf(name: string): string {
  const exact = Object.hasOwn(EXACT_OWNERS, name) ? EXACT_OWNERS[name] : undefined
  if (exact !== undefined) return exact
  for (const [prefix, owner] of PREFIX_OWNERS) if (name.startsWith(prefix)) return owner
  return UNKNOWN_OWNER
}
