/**
 * The dry-run itself: parse a request, assemble the prompt the way the agent loop does, and split
 * the result into attributed, priced entries.
 *
 * Kept free of HTTP and of Cordis service lookup ({@link DryRunHost} is the seam), so the behaviour
 * is tested directly against a real `SystemPrompt` registry.
 *
 * @module @deepseek-ai/dsh-workain-prompt-dryrun/src/dryrun
 */

import { isAbsolute, sep } from 'node:path'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { renderContextSections, renderPrompt, type AssembleContext, type PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import type { LayerName, WorkainInstructions } from '@deepseek-ai/dsh-workain-instructions'
import { LAYER_SECTIONS } from '@deepseek-ai/dsh-workain-instructions'
import { ownerOf } from './owners.ts'
import { TOKENIZER, textTokens, toolsTokens } from './tokens.ts'

/** Response format version. */
export const DRY_RUN_VERSION = 1

/** Name of the entry holding the folder instruction chain (`AGENTS.md` and its kin). */
export const BASELINE_ENTRY = 'agent-instructions:baseline'

/** Name of the single entry holding every tool schema. */
export const TOOLS_ENTRY = 'tools'

/** A validated request. */
export type DryRunRequest =
  | { readonly kind: 'preview'; readonly workspaceId: string | null; readonly cwd: string | null; readonly model: string | null }
  | { readonly kind: 'session'; readonly sessionId: string }

/** What a section, context or the tool block is. */
export type EntryKind = 'section' | 'context' | 'tools'

/** One attributed, priced part of the prompt. */
export interface DryRunEntry {
  readonly name: string
  /** Contributing package, or `unknown`. */
  readonly owner: string
  readonly kind: EntryKind
  /** Delivery position in this response's list, from 0. */
  readonly order: number
  /** The text as the model receives it (variables interpolated); for `tools`, the schema JSON. */
  readonly text: string
  readonly tokens: number
  /** Why this entry is not in the prompt, or `null` when it is. Excluded entries are not in `total`. */
  readonly excluded: string | null
}

/** The response body of a successful dry-run. */
export interface DryRunResult {
  readonly version: typeof DRY_RUN_VERSION
  /** `live`: the session's own assembly. `preview`: assembled for a scope with no running agent. */
  readonly source: 'live' | 'preview'
  readonly request: DryRunRequest & { readonly resolvedWorkspaceId: string | null; readonly resolvedCwd: string | null }
  readonly model: { readonly id: string | null; readonly window: number | null }
  readonly sections: readonly DryRunEntry[]
  /** Tokens of every entry that is not excluded. */
  readonly total: number
  readonly tokenizer: typeof TOKENIZER
}

/** A refusal with an HTTP status and a stable code. */
export class DryRunError extends Error {
  constructor(readonly status: 400 | 404 | 500, readonly code: string, message: string) {
    super(message)
    this.name = 'DryRunError'
  }
}

/** A dsh workspace as the dry-run needs it. */
export interface HostWorkspace {
  readonly id: string
  readonly path: string
  readonly sessionIds: readonly string[]
}

/** Everything the dry-run reads from the Host. */
export interface DryRunHost {
  assemble(context: AssembleContext): Promise<PromptAssembly>
  workspaces(): readonly HostWorkspace[]
  /** The running agent of a session, when the session is loaded. */
  liveAgent(sessionId: string): Agent | undefined
  /** The model the agent's next step uses. */
  agentSelection(agent: Agent): ModelSelection | undefined
  /** The agent's current working directory. */
  agentCwd(agent: Agent): string | undefined
  defaultModel(): ModelSelection | undefined
  /** The model's context window in tokens, or `undefined` when the provider does not say. */
  modelWindow(selection: ModelSelection, signal: AbortSignal): Promise<number | undefined>
  /** The tool set the agent's next step admits; the caller disposes it. */
  resolveTools(agent: Agent, selection: ModelSelection, signal: AbortSignal): Promise<ResolvedToolSet>
  /** Canonical path; rejects when it does not exist. */
  realpath(path: string): Promise<string>
  /** The rendered folder instruction chain for a working directory, or `undefined` when there is none. */
  baselineInstructions(cwd: string, signal: AbortSignal): Promise<string | undefined>
  /** The instruction-layer service, when `workain-instructions` is mounted. */
  readonly instructions: WorkainInstructions | undefined
}

const PREVIEW_KEYS = new Set(['workspaceId', 'cwd', 'model'])

/**
 * Validate a request body.
 * @param body - the parsed JSON body.
 * @returns the request.
 * @throws {DryRunError} 400 `request/invalid` for any other shape.
 */
export function parseRequest(body: unknown): DryRunRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new DryRunError(400, 'request/invalid', 'the body must be a JSON object')
  }
  const record = body as Record<string, unknown>
  const keys = Object.keys(record)
  if (Object.hasOwn(record, 'sessionId')) {
    if (keys.length !== 1) throw new DryRunError(400, 'request/invalid', 'sessionId cannot be combined with other fields')
    if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
      throw new DryRunError(400, 'request/invalid', 'sessionId must be a non-empty string')
    }
    return { kind: 'session', sessionId: record.sessionId }
  }
  const unknown = keys.filter(key => !PREVIEW_KEYS.has(key))
  if (unknown.length > 0) throw new DryRunError(400, 'request/invalid', `unknown field ${JSON.stringify(unknown[0])}`)
  const field = (key: string): string | null => {
    const value = record[key] ?? null
    if (value !== null && (typeof value !== 'string' || value.length === 0)) {
      throw new DryRunError(400, 'request/invalid', `${key} must be a non-empty string or null`)
    }
    return value
  }
  const workspaceId = field('workspaceId')
  const cwd = field('cwd')
  const model = field('model')
  if (cwd !== null && workspaceId === null) {
    throw new DryRunError(400, 'request/invalid', 'cwd needs a workspaceId: an organization-level preview has no folder')
  }
  if (cwd !== null && !isAbsolute(cwd)) throw new DryRunError(400, 'request/invalid', 'cwd must be an absolute path')
  if (model !== null) parseModel(model)
  return { kind: 'preview', workspaceId, cwd, model }
}

/**
 * @param model - `<provider>/<model>`; the model id may itself contain `/`.
 * @returns the selection.
 * @throws {DryRunError} 400 when either part is empty.
 */
export function parseModel(model: string): ModelSelection {
  const slash = model.indexOf('/')
  if (slash <= 0 || slash === model.length - 1) {
    throw new DryRunError(400, 'request/invalid', 'model must be "<provider>/<model>"')
  }
  return { provider: model.slice(0, slash), model: model.slice(slash + 1) }
}

function modelId(selection: ModelSelection | undefined): string | null {
  return selection === undefined ? null : `${selection.provider}/${selection.model}`
}

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
}

/** The inputs of one assembly, after the request is resolved against the Host. */
interface Plan {
  readonly source: 'live' | 'preview'
  readonly agent: Agent | undefined
  readonly selection: ModelSelection | undefined
  readonly workspaceId: string | undefined
  readonly cwd: string | undefined
}

async function planFor(host: DryRunHost, request: DryRunRequest): Promise<Plan> {
  const workspaces = host.workspaces()
  if (request.kind === 'session') {
    const agent = host.liveAgent(request.sessionId)
    if (agent !== undefined) {
      return {
        source: 'live',
        agent,
        selection: host.agentSelection(agent) ?? host.defaultModel(),
        workspaceId: host.instructions?.workspaceIdFor({ agent, scope: agent }),
        cwd: host.agentCwd(agent),
      }
    }
    // Not loaded: preview its workspace with the Host's default model rather than waking it.
    const workspace = workspaces.find(candidate => candidate.sessionIds.includes(request.sessionId))
    if (workspace === undefined) throw new DryRunError(404, 'session/not-found', 'no session with this id on this Host')
    return { source: 'preview', agent: undefined, selection: host.defaultModel(), workspaceId: workspace.id, cwd: workspace.path }
  }
  const selection = request.model === null ? host.defaultModel() : parseModel(request.model)
  if (request.workspaceId === null) return { source: 'preview', agent: undefined, selection, workspaceId: undefined, cwd: undefined }
  const workspace = workspaces.find(candidate => candidate.id === request.workspaceId)
  if (workspace === undefined) throw new DryRunError(404, 'workspace/not-found', 'no workspace with this id on this Host')
  if (request.cwd === null) return { source: 'preview', agent: undefined, selection, workspaceId: workspace.id, cwd: workspace.path }
  // Only folders inside the workspace: the request must not read instruction files elsewhere.
  let cwd: string
  let root: string
  try {
    cwd = await host.realpath(request.cwd)
  } catch {
    throw new DryRunError(400, 'request/cwd-not-found', 'cwd does not exist on this Host')
  }
  try {
    root = await host.realpath(workspace.path)
  } catch {
    throw new DryRunError(400, 'request/cwd-outside-workspace', 'the workspace directory no longer exists')
  }
  if (!within(root, cwd)) throw new DryRunError(400, 'request/cwd-outside-workspace', 'cwd is not inside the workspace')
  return { source: 'preview', agent: undefined, selection, workspaceId: workspace.id, cwd }
}

async function assemble(host: DryRunHost, plan: Plan, signal: AbortSignal): Promise<PromptAssembly> {
  const base: AssembleContext = {
    signal,
    ...plan.selection === undefined ? {} : { modelSelection: plan.selection },
  }
  if (plan.agent === undefined) {
    // No agent: dsh's "diagnostics" assembly (global providers only), plus the workspace layer.
    return host.assemble({ ...base, workainWorkspaceId: plan.workspaceId ?? null })
  }
  // The same call the agent loop makes before a step (agent-loop `preStep`).
  if (plan.selection === undefined) return host.assemble({ ...base, agent: plan.agent, scope: plan.agent })
  const toolSet = await host.resolveTools(plan.agent, plan.selection, signal)
  try {
    return await host.assemble({ ...base, agent: plan.agent, scope: plan.agent, toolSet })
  } finally {
    toolSet.dispose()
  }
}

function layerOf(name: string): LayerName | undefined {
  for (const layer of ['instance', 'organization', 'workspace'] as const) if (LAYER_SECTIONS[layer].name === name) return layer
  return undefined
}

/** Why an instruction layer contributes nothing. */
function layerExclusion(host: DryRunHost, layer: LayerName, workspaceId: string | undefined): string {
  const read = host.instructions?.read()
  if (read !== undefined && !read.ok) return `instructions file unusable: ${read.reason}`
  if (layer === 'workspace' && workspaceId === undefined) return 'no workspace in this preview'
  return 'not set'
}

/**
 * Run one dry-run.
 * @param host - the Host seam.
 * @param request - a validated request.
 * @param signal - the HTTP request's cancellation.
 * @returns the attributed, priced prompt.
 * @throws {DryRunError} 404 for an unknown session or workspace, 400 for a bad cwd, 500 when dsh assembly fails.
 */
export async function dryRun(host: DryRunHost, request: DryRunRequest, signal: AbortSignal): Promise<DryRunResult> {
  const plan = await planFor(host, request)
  let assembly: PromptAssembly
  const entries: Omit<DryRunEntry, 'order'>[] = []
  try {
    assembly = await assemble(host, plan, signal)
    const seenLayers = new Set<LayerName>()
    for (const section of assembly.sections) {
      const text = renderPrompt({ sections: [section], contexts: [], variables: assembly.variables, tools: [] })
      const layer = layerOf(section.name)
      if (layer !== undefined) seenLayers.add(layer)
      if (text.length === 0) {
        // An empty section is not sent. Instruction layers stay listed so the UI can say why.
        if (layer !== undefined) entries.push({ name: section.name, owner: ownerOf(section.name), kind: 'section', text: '', tokens: 0, excluded: layerExclusion(host, layer, plan.workspaceId) })
        continue
      }
      entries.push({ name: section.name, owner: ownerOf(section.name), kind: 'section', text, tokens: textTokens(text), excluded: null })
    }
    if (host.instructions !== undefined) {
      for (const layer of ['instance', 'organization', 'workspace'] as const) {
        if (seenLayers.has(layer)) continue
        // Present in the registry but not in this prompt: a complete section or a listener replaced it.
        const name = LAYER_SECTIONS[layer].name
        const text = host.instructions.textFor(layer, { workainWorkspaceId: plan.workspaceId ?? null })
        entries.push({ name, owner: ownerOf(name), kind: 'section', text, tokens: textTokens(text), excluded: 'not in this assembly: the prompt is replaced by a complete section or a listener removed it' })
      }
    }
    if (plan.cwd !== undefined) {
      const baseline = await host.baselineInstructions(plan.cwd, signal)
      if (baseline !== undefined && baseline.length > 0) {
        entries.push({ name: BASELINE_ENTRY, owner: ownerOf(BASELINE_ENTRY), kind: 'context', text: baseline, tokens: textTokens(baseline), excluded: null })
      }
    }
    for (const context of renderContextSections(assembly)) {
      entries.push({ name: context.name, owner: ownerOf(context.name), kind: 'context', text: context.text, tokens: textTokens(context.text), excluded: null })
    }
    if (assembly.tools.length > 0) {
      const text = JSON.stringify(assembly.tools)
      entries.push({ name: TOOLS_ENTRY, owner: ownerOf(TOOLS_ENTRY), kind: 'tools', text, tokens: toolsTokens(text), excluded: null })
    }
  } catch (error) {
    if (error instanceof DryRunError) throw error
    signal.throwIfAborted()
    const message = error instanceof Error ? error.message : String(error)
    throw new DryRunError(500, 'assembly/failed', message.slice(0, 1000))
  }
  const window = plan.selection === undefined ? undefined : await host.modelWindow(plan.selection, signal).catch(() => undefined)
  const sections = entries.map((entry, order) => ({ ...entry, order }))
  return {
    version: DRY_RUN_VERSION,
    source: plan.source,
    request: { ...request, resolvedWorkspaceId: plan.workspaceId ?? null, resolvedCwd: plan.cwd ?? null },
    model: { id: modelId(plan.selection), window: window ?? null },
    sections,
    total: sections.reduce((sum, entry) => sum + (entry.excluded === null ? entry.tokens : 0), 0),
    tokenizer: TOKENIZER,
  }
}
