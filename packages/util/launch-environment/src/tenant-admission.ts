/**
 * The tenant-admission launch marker (harness-control#2443 N1).
 *
 * harness-control sets {@link TENANT_ADMISSION_ENV} on every Host it launches for an organization.
 * While a launch carries it, no request is admitted as the Host owner: admission needs a registered
 * principal resolver (the identity plugin), and without one every request is refused 401.
 *
 * The same marker keeps full access away from every session of such a Host (harness-control#2908).
 *
 * The marker is LATCHED when this module is first evaluated, which is at Host boot. Nothing that
 * runs later can take it back: deleting the variable (for example through an environment-editing
 * plugin) and reloading a plugin keeps the latched value, because the module is evaluated once per
 * process. A configuration cannot turn it off.
 *
 * @module
 */

/** Name of the launch marker. Any value, including an empty or whitespace-only one, marks the launch. */
export const TENANT_ADMISSION_ENV = 'WORKAIN_TENANT_ADMISSION'

/**
 * Does this environment mark a multi-tenant launch? Fails closed: the variable being present at all,
 * whatever its value, marks the launch, so an odd value never reopens owner admission.
 * @param env - environment to read; defaults to this process's.
 */
export function tenantAdmissionRequired(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return Object.hasOwn(env, TENANT_ADMISSION_ENV) && env[TENANT_ADMISSION_ENV] !== undefined
}

const LATCHED: boolean = tenantAdmissionRequired()

/** The marker as this process was launched with it; see the module comment for why it is latched. */
export function launchRequiresTenantAdmission(): boolean {
  return LATCHED
}

/**
 * What the model reads after an approval request or a question that nobody on a Host launched for an
 * organization can answer: only the Host owner answers those, and such a Host admits no owner
 * (harness-control#2908).
 * @param request - `approval` when a call waited for permission, `question` when the user was asked something.
 * @returns the sentences to append to the error, or an empty string on every other Host.
 */
export function unansweredRequestGuidance(request: 'approval' | 'question'): string {
  if (!LATCHED) return ''
  const next = '. Nobody can answer such requests on this Host. Ask in your chat text instead, end your turn and wait for the next user message. '
    + 'This is not a yes: do nothing that needs the answer before it is there.'
  return request === 'question' ? next : `${next} A yes in the chat does not approve this call, so do not repeat it; say what you could not do.`
}
