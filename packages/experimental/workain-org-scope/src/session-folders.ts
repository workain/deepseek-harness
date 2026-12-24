/**
 * The folders in which this Host may create sessions (harness-control#2906).
 *
 * Asked by the session controller before it creates the folder, for every caller: people, both schedule services and
 * other plugins. A session may use a workspace of the organization, or the Host's own default folder, which sessions
 * without a workspace use. After a refusal the scheduled tasks that name the folder are paused, so they do not fail
 * again at every occurrence.
 *
 * Until the workspace registry is there, no answer is given: the session controller then refuses on an organization's
 * Host, and nothing is paused.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/session-folders
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import { isRealSpelling, workspaceFolder } from './files.ts'

/** The part of the schedule service this uses; dsh's own service and the plugin that replaces it both have it. */
interface ScheduleLike {
  catalog(): Promise<readonly {
    readonly id: string
    readonly status: string
    readonly updatedAt?: string
    readonly target: { readonly kind: string; readonly create?: { readonly cwd?: string } }
  }[]>
  edit(request: {
    readonly id: string
    readonly action: 'update'
    readonly patch: { readonly active: false }
    readonly expectedUpdatedAt: string | null
  }): Promise<unknown>
}

/** Pause the active tasks that open sessions in a refused folder; a task edited meanwhile keeps running. */
async function pauseTasksIn(ctx: Context, schedule: ScheduleLike, cwd: string): Promise<void> {
  for (const task of await schedule.catalog()) {
    if (task.status !== 'active' || task.target.kind === 'session' || task.target.create?.cwd !== cwd) continue
    try {
      const result = await schedule.edit({
        id: task.id, action: 'update', patch: { active: false }, expectedUpdatedAt: task.updatedAt ?? null,
      })
      const paused = typeof result === 'object' && result !== null && !('code' in result)
      if (paused) ctx.logger.warn(`workain-org-scope: paused scheduled task "${task.id}": its folder is not a workspace of the organization`)
    } catch (error) {
      ctx.logger.warn(`workain-org-scope: scheduled task "${task.id}" could not be paused: ${String(error)}`)
    }
  }
}

/**
 * Answer the session controller's question about a new session's folder.
 * @param ctx - owning Host plugin Context.
 * @param workspaces - folders of the organization's workspaces, or `undefined` while they are not known.
 * @param forbidden - directories no workspace may contain or be contained in.
 */
export function guardSessionFolders(
  ctx: Context, workspaces: () => readonly string[] | undefined, forbidden: readonly string[],
): void {
  // An overdue task can be refused while the schedule service still starts, so a refused folder waits for the service.
  const refused = new Set<string>()
  let pause: (() => void) | undefined
  ctx.inject(['schedule'], (scope) => {
    scope.effect(() => {
      const schedule = scope.get('schedule') as ScheduleLike
      pause = () => {
        for (const cwd of refused) {
          refused.delete(cwd)
          void pauseTasksIn(ctx, schedule, cwd).catch((error: unknown) => {
            ctx.logger.warn(`workain-org-scope: scheduled tasks could not be read for pausing: ${String(error)}`)
          })
        }
      }
      pause()
      return () => { pause = undefined }
    }, 'workain-org-scope: pausing of refused scheduled tasks')
  })
  ctx.on('api-session/admit-directory', ({ cwd, defaultCwd }, next) => {
    if (cwd === defaultCwd && isRealSpelling(cwd)) return Promise.resolve('admit')
    const known = workspaces()
    if (known === undefined) return next()
    if (workspaceFolder(cwd, known, forbidden)) return Promise.resolve('admit')
    ctx.logger.warn('workain-org-scope: refused a new session: its folder is not a workspace of the organization')
    // Never awaited: a delivery asks this inside the schedule's queue, and pausing waits for that same queue.
    refused.add(cwd)
    pause?.()
    return Promise.resolve('refuse')
  })
}
