/**
 * Admin dry-run of the system-prompt assembly on an organization Host (harness-control#2270 M4).
 *
 * Registers one exact Fetch route, `POST /api/workain/system-prompt/dry-run`, which harness-control's
 * admin console calls through its proxy with the acting admin's `X-Workain-Assertion`. The route is
 * opened to organization admins only by `workain-org-scope` (`FETCH_ROUTE_GRANTS`); a member gets
 * 403 and a request without a valid assertion 401, both from the connection layer before this
 * handler runs.
 *
 * Body, exactly one of:
 * - `{ workspaceId, cwd, model }` (each nullable): the prompt a new session there would get.
 *   `workspaceId: null` is the organization-level preview (no workspace layer, no folder chain).
 * - `{ sessionId }`: the assembly a loaded session's next step gets; a session that is not loaded
 *   is previewed in its workspace with the Host's default model (`source: "preview"`).
 *
 * The response lists each section, the folder instruction chain, each runtime context and the tool
 * schemas, with owner, text and an estimated token count (see `dryrun.ts`). No model is called and
 * the prompt is not added to a session; a live dry-run can make the same working-directory recovery
 * the session's next step would (README, Known Limitations).
 *
 * @module @deepseek-ai/dsh-workain-prompt-dryrun
 */

import { realpath } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { loadBaselineInstructions } from '@deepseek-ai/dsh-agent-instructions'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-workain-instructions'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'
import { DryRunError, dryRun, parseRequest, type DryRunHost } from './dryrun.ts'

export {
  BASELINE_ENTRY,
  DRY_RUN_VERSION,
  DryRunError,
  TOOLS_ENTRY,
  dryRun,
  parseModel,
  parseRequest,
  type DryRunEntry,
  type DryRunHost,
  type DryRunRequest,
  type DryRunResult,
  type EntryKind,
  type HostWorkspace,
} from './dryrun.ts'
export { EXACT_OWNERS, PREFIX_OWNERS, UNKNOWN_OWNER, ownerOf } from './owners.ts'
export { TOKENIZER, textTokens, toolsTokens } from './tokens.ts'

/** The route's path. */
export const DRY_RUN_PATH = '/api/workain/system-prompt/dry-run'

/** Deployment configuration, as written in a profile. */
export interface Config {
  /**
   * Byte budget for the folder instruction chain, as `@deepseek-ai/dsh-agent-instructions`'
   * `maxBytes` on this Host (dsh-base: 65536). 0 leaves the chain out of the dry-run.
   * @default 65536
   */
  readonly agentInstructionsMaxBytes?: number
}

/** Configuration after schema defaults apply. */
export interface ResolvedConfig extends Config {
  readonly agentInstructionsMaxBytes: number
}

export const Config: z<Config, ResolvedConfig> = z.object({
  agentInstructionsMaxBytes: z.natural().default(65_536),
})

/** The largest request body accepted; a valid one is a few hundred bytes. */
const MAX_BODY_BYTES = 16 * 1024

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
}

/**
 * Build the Host seam from the services mounted on `ctx`.
 * @param ctx - owning plugin Context.
 * @param config - deployment configuration.
 * @returns the seam.
 */
export function hostOf(ctx: Context, config: ResolvedConfig): DryRunHost {
  return {
    assemble: context => ctx.systemPrompt.assemble(context),
    workspaces: () => (ctx.get('workspaceRegistry')?.list() ?? []).map(workspace => ({
      id: String(workspace.id),
      path: workspace.path,
      sessionIds: workspace.sessionIds.map(String),
    })),
    liveAgent: sessionId => ctx.get('agents')?.get(sessionId as SessionId),
    agentSelection: agent => agent.model.current(),
    agentCwd: (agent: Agent) => ctx.get('workingDirectory')?.get(agent.session) ?? agent.session.header.cwd,
    defaultModel: () => ctx.get('agentDefaultModel')?.currentSelection(),
    async modelWindow(selection, signal) {
      const llm = ctx.get('llm')
      if (llm === undefined) return undefined
      const info = await llm.resolveModelInfo(selection.provider, selection.model, signal)
      return info.context?.contextWindow
    },
    resolveTools(agent, selection, signal) {
      const tools = ctx.get('tools')
      if (tools === undefined) throw new Error('the tools service is not mounted')
      return tools.resolve({ agent, modelSelection: selection, signal })
    },
    realpath: path => realpath(path),
    async baselineInstructions(cwd, signal) {
      if (config.agentInstructionsMaxBytes <= 0) return undefined
      const rendered = await loadBaselineInstructions({ cwd, maxBytes: config.agentInstructionsMaxBytes, signal }, ctx.get('fs'))
      return rendered?.text
    },
    get instructions() {
      return ctx.get('workainInstructions')
    },
  }
}

/**
 * Answer one HTTP request.
 * @param host - the Host seam.
 * @param request - the Fetch request.
 * @param log - error observer.
 * @returns the response.
 */
export async function handle(host: DryRunHost, request: Request, log: (error: unknown) => void = () => {}): Promise<Response> {
  if (request.method !== 'POST') return json(405, { code: 'request/method', message: 'use POST' })
  const raw = await request.text()
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(400, { code: 'request/invalid', message: 'the body is too large' })
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return json(400, { code: 'request/invalid', message: 'the body is not valid JSON' })
  }
  try {
    return json(200, await dryRun(host, parseRequest(body), request.signal))
  } catch (error) {
    if (error instanceof DryRunError) {
      if (error.status === 500) log(error)
      return json(error.status, { code: error.code, message: error.message })
    }
    log(error)
    return json(500, { code: 'dry-run/failed', message: 'the dry-run failed; see the Host log' })
  }
}

/**
 * Register the dry-run route.
 * @param ctx - owning Host plugin Context.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: ResolvedConfig): void {
  const host = hostOf(ctx, config)
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => scope.connection.fetch.register({
      path: DRY_RUN_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => handle(host, request, (error) => { scope.logger.warn('workain-prompt-dryrun: dry-run failed', error) }),
    }), 'workain-prompt-dryrun: route')
  })
}

export const name = 'workain-prompt-dryrun'
export const inject = ['systemPrompt']
