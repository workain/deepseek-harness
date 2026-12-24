/**
 * What a person may ask of a scheduled task that opens new sessions (harness-control#2906).
 *
 * The session such a task opens works in the folder the task names, and its agent can write there. So a person, member
 * or admin, names exactly a workspace of the organization, as `session/create` requires too. The rule reads the call's
 * arguments, so it holds for the schedule service of dsh and for a plugin that replaces it. Tasks that agents make do
 * not pass here; `session-folders.ts` checks every session when it is created.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/schedule-calls
 */

/** Refusal reason the schedule page recognises. */
export const SCHEDULE_WORKSPACE_REQUIRED = 'tenant-schedule-workspace-required'

/** One property of an object argument, `undefined` for anything else. */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
}

/**
 * Decide one `schedule/create` or `schedule/edit` call.
 * @param action - the Remote action.
 * @param args - wire arguments; absent for the access snapshot, which asks about the action alone.
 * @param folder - whether new sessions may use a folder.
 * @returns true to allow.
 */
export function scheduleCallAllowed(
  action: string,
  args: Readonly<Record<string, unknown>> | undefined,
  folder: (path: unknown) => boolean,
): boolean {
  if (args === undefined) return true
  let target: unknown
  if (action === 'schedule/create') {
    // Without a target the service opens a new session.
    target = field(args.request, 'target')
  } else {
    // A deletion, or an update that keeps its destination, names no folder.
    target = field(field(args.request, 'patch'), 'target')
    if (target === undefined) return true
  }
  return field(target, 'kind') === 'session' || folder(field(field(target, 'create'), 'cwd'))
}
