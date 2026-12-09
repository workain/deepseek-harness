/**
 * The instance, organization and workspace instruction layers of an organization Host.
 *
 * harness-control stores these layers (edited by the admin of each level, harness-control#2270 M4,
 * D14) and its sync writes them into `DSH_HOME/.workain/instructions.json` (see `file.ts`). This
 * plugin registers one system-prompt section per layer, in the R8.2 order: after the harness
 * identity and the deployment persona prefix (orders -1000 and 0), before every plugin section
 * (first-party plugin sections start at 500).
 *
 * | Section | Order | Text |
 * |---|---|---|
 * | `workain:instance` | 100 | the instance layer |
 * | `workain:organization` | 110 | the organization layer |
 * | `workain:workspace` | 120 | the layer of the session's dsh workspace |
 *
 * Text is inserted literally (`interpolate: false`): an admin's `{{` cannot break assembly. The file
 * is re-read when it changes, so an edit reaches the next assembly without a restart. An unusable
 * file contributes no layers and is logged with its cause, never its contents.
 *
 * @module @deepseek-ai/dsh-workain-instructions
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'
import { InstructionsFile, type InstructionLayers, type LayersRead } from './file.ts'

export {
  INSTRUCTIONS_FILE_VERSION,
  InstructionsFile,
  MAX_FILE_BYTES,
  NO_LAYERS,
  parseInstructions,
  type FileAccess,
  type InstructionLayers,
  type LayersRead,
} from './file.ts'

/** The package name, reported as the owner of the three sections. */
export const PACKAGE_NAME = '@deepseek-ai/dsh-workain-instructions'

/** The three layers, outermost first. */
export type LayerName = 'instance' | 'organization' | 'workspace'

/** Section name and order of each layer. */
export const LAYER_SECTIONS: Readonly<Record<LayerName, { readonly name: string; readonly order: number }>> = {
  instance: { name: 'workain:instance', order: 100 },
  organization: { name: 'workain:organization', order: 110 },
  workspace: { name: 'workain:workspace', order: 120 },
}

declare module '@deepseek-ai/dsh-system-prompt' {
  interface AssembleContext {
    /**
     * The dsh workspace whose layer `workain:workspace` shows, for an assembly with no agent (the
     * admin dry-run). `null` means no workspace. When the key is absent, the workspace of
     * `context.agent` is used.
     */
    workainWorkspaceId?: string | null
  }
}

/** What other plugins (the admin dry-run) can ask about the layers. */
export interface WorkainInstructions {
  /** Absolute path of the file. */
  readonly file: string
  /** @returns the current layers, or why the file is unusable. */
  read(): LayersRead
  /**
   * @param context - one assembly's context.
   * @returns the dsh workspace whose layer that assembly gets, or `undefined` for none.
   */
  workspaceIdFor(context: AssembleContext): string | undefined
  /**
   * @param layer - which layer.
   * @param context - one assembly's context.
   * @returns the layer's text for that assembly; `''` when it is unset or the file is unusable.
   */
  textFor(layer: LayerName, context: AssembleContext): string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The instruction layers; see {@link WorkainInstructions}. */
    workainInstructions: WorkainInstructions
  }
}

/** Deployment configuration. */
export interface Config {
  /** Absolute path of `DSH_HOME/.workain/instructions.json`. */
  readonly file: string
}

export const Config: z<Config> = z.object({
  file: z.string().required(),
})

/** A workspace as this plugin needs it. */
interface WorkspaceView {
  readonly id: string
  readonly path: string
  readonly sessionIds: readonly string[]
}

/**
 * The workspace a session works in: the one that lists it, else the deepest one whose directory
 * contains the session's working directory (a subagent's child session is not listed).
 * @param workspaces - every workspace on the Host.
 * @param sessionId - the session.
 * @param cwd - the session's working directory, when known.
 * @returns the workspace id, or `undefined`.
 */
export function workspaceOfSession(workspaces: readonly WorkspaceView[], sessionId: string, cwd: string | undefined): string | undefined {
  const listed = workspaces.find(workspace => workspace.sessionIds.includes(sessionId))
  if (listed !== undefined) return listed.id
  if (cwd === undefined) return undefined
  let best: WorkspaceView | undefined
  for (const workspace of workspaces) {
    const root = workspace.path.endsWith('/') ? workspace.path : `${workspace.path}/`
    const contains = cwd === workspace.path || cwd.startsWith(root)
    if (contains && (best === undefined || workspace.path.length > best.path.length)) best = workspace
  }
  return best?.id
}

/**
 * Pick one layer's text.
 * @param layers - the file's layers.
 * @param layer - which layer.
 * @param workspaceId - the assembly's workspace.
 * @returns the text, `''` when unset.
 */
export function layerText(layers: InstructionLayers, layer: LayerName, workspaceId: string | undefined): string {
  switch (layer) {
    case 'instance': return layers.instance
    case 'organization': return layers.organization
    case 'workspace': return workspaceId === undefined || !Object.hasOwn(layers.workspaces, workspaceId) ? '' : layers.workspaces[workspaceId] ?? ''
  }
}

/**
 * Register the three layer sections.
 * @param ctx - owning Host plugin Context.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: Config): void {
  let lastLogged: string | undefined
  const file = new InstructionsFile(config.file, (result) => {
    // Log each distinct outcome once, not once per assembly.
    const summary = result.ok ? (result.present ? 'ok' : 'absent') : result.reason
    if (summary === lastLogged) return
    lastLogged = summary
    if (!result.ok) ctx.logger.warn(`workain-instructions: ${JSON.stringify(config.file)} is unusable (${result.reason}); no instruction layers until it is fixed`)
    else if (result.present) ctx.logger.info('workain-instructions: instruction layers loaded')
  })

  const service: WorkainInstructions = {
    file: config.file,
    read: () => file.read(),
    workspaceIdFor(context) {
      if (Object.hasOwn(context, 'workainWorkspaceId')) return context.workainWorkspaceId ?? undefined
      const agent = context.agent
      if (agent === undefined) return undefined
      const registry = ctx.get('workspaceRegistry')
      if (registry === undefined) return undefined
      const workspaces = registry.list().map(workspace => ({
        id: String(workspace.id),
        path: workspace.path,
        sessionIds: workspace.sessionIds.map(String),
      }))
      return workspaceOfSession(workspaces, String(agent.id), agent.session.header.cwd)
    },
    textFor(layer, context) {
      const result = file.read()
      if (!result.ok) return ''
      return layerText(result.layers, layer, layer === 'workspace' ? service.workspaceIdFor(context) : undefined)
    },
  }
  ctx.provide('workainInstructions', service)

  for (const layer of ['instance', 'organization', 'workspace'] as const) {
    ctx.systemPrompt.section({
      name: LAYER_SECTIONS[layer].name,
      order: LAYER_SECTIONS[layer].order,
      interpolate: false,
      text: context => service.textFor(layer, context),
    })
  }
}

export const name = 'workain-instructions'
export const inject = ['systemPrompt']
