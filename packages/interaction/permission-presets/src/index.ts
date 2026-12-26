/**
 * User-facing permission presets over the independent sandbox-mode and
 * approval-policy knobs. A switch records the selected preset, then writes
 * changed knobs through their canonical setters. Execution, prompt narration,
 * and replay keep reading their knob folds. The preset event preserves user
 * intent when two presets share a bundle. The Auto review integration may
 * publish one fixed, current-session-only preset with a synchronous admission
 * check; settings defaults remain limited to the configured table. The read
 * side exposes a process catalog plus the current-value-only `permissions`
 * Session projection; the write side ships as the `/permission` command.
 *
 * @module dsh-permission-presets
 */
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-agent'

import type { Volatile } from '@deepseek-ai/cordis'

import { Context, Service } from '@deepseek-ai/cordis'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { principalOf, Remote, TypertRemoteService, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  admittedSandboxMode, confirmFullAccess, endFullAccess, fullAccessAvailable, fullAccessGrantable, fullAccessWarning,
  mayGrantFullAccess,
  type FullAccessGrant, type FullAccessStart, type SandboxMode,
} from '@deepseek-ai/dsh-sandbox'
import { SANDBOX_MODES, setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
// Side-effect type import: declaration-merges `ctx.shell` (the capability fact
// `sandboxMode` this service reads), without a value dependency on the seam.
import type {} from '@deepseek-ai/dsh-shell'
import type { ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { APPROVAL_POLICIES, setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
// Type-only: resolves the required projection service and optional settings/command children.
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-commands'
import type { PermissionCatalog, PermissionSelection, PresetOption } from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    permissionPresets: PermissionPresetService
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Records the selected preset as durable, log-only user intent. The knob
     * events follow in the same turn and control execution; this event stays
     * out of the model transcript and lets the permission projection unit
     * preserve a selection when bundles match.
     */
    'permission/preset': { preset: string }
  }
}

/** One preset's sandbox/approval bundle and optional client presentation. */
export interface PresetSpec {
  /** The `sandbox/mode` value the preset writes through. */
  sandbox: SandboxMode
  /** The `approval/policy` value the preset writes through. */
  approval: ApprovalPolicy
  /** The display label a client shows for this preset; the raw table key when omitted. */
  name?: string
  /** One user-facing sentence on what the preset means; omitted when not configured. */
  description?: string
}

/**
 * Returned when effective knob values match no available preset. Clients may
 * show it as the current value, but it is never a switch target or event payload.
 */
export const CUSTOM_PRESET = 'custom'

/** Canonical identity of the experimental per-call review preset. */
export const AUTO_PRESET = 'auto'

/**
 * Fixed execution bundle for the live Auto integration. `ask` routes reviewer
 * denials to the user; a stored Auto identity also matches `never`, which a
 * delegated child pins so its reviewer denials stay final.
 */
const AUTO_PRESET_SPEC: PresetSpec = {
  sandbox: 'danger-full-access',
  approval: 'ask',
}

/**
 * The projection unit's knob state: the last seen value of each knob event,
 * null before an override (composition defaults apply at view time).
 */
export interface KnobState {
  /** Last `permission/preset` payload, or null. */
  preset: string | null
  /** Last `sandbox/mode` payload, or null. */
  sandbox: SandboxMode | null
  /** Last `approval/policy` payload, or null. */
  approval: ApprovalPolicy | null
  /** Who turned full access on, in the last `sandbox/mode` payload; null without one. */
  grant: FullAccessGrant | null
}

/** Projection state for permission overrides and constructor-seed status. */
interface PermissionProjectionState extends KnobState {
  /** The session the log belongs to; a grant counts in no other one. */
  sessionId: string
  /** Whether the Host ended full access with the last `sandbox/mode` event. */
  fullAccessEnded: boolean
  /** Whether the log contains a constructor-seed boundary. */
  seeded: boolean
}

const permissionStateSchema = zod.object({
  preset: zod.string().nullable(),
  sandbox: zod.union([
    zod.literal('read-only'),
    zod.literal('workspace-write'),
    zod.literal('danger-full-access'),
  ]).nullable(),
  approval: zod.union([zod.literal('ask'), zod.literal('never')]).nullable(),
  grant: zod.object({
    subjectId: zod.string(), displayName: zod.string().optional(), sessionId: zod.string(),
  }).nullable(),
  sessionId: zod.string(),
  fullAccessEnded: zod.boolean(),
  seeded: zod.boolean(),
}).strict() as zod.ZodType<PermissionProjectionState>

/** State for the empty log: every knob at its composition default. */
const EMPTY_KNOBS: KnobState = { preset: null, sandbox: null, approval: null, grant: null }

/** How often sessions with full access are compared with the list of people who may turn it on, in milliseconds. */
const GRANT_CHECK_MS = 1000

/**
 * One-event permission-state transition (the projection unit's `apply`). Unrelated
 * events return the same reference — the registry's change gate.
 * @param state - the folded knob state before `event`.
 * @param event - one committed session event.
 * @returns the next state; the same reference when the event is unrelated.
 */
function applyPermissionEvent(
  state: PermissionProjectionState,
  event: SessionEvent,
): PermissionProjectionState {
  switch (event.type) {
    case 'permission/preset':
      return { ...state, preset: event.data.preset }
    case 'sandbox/mode':
      return { ...state, sandbox: event.data.mode, grant: event.data.grant ?? null, fullAccessEnded: event.data.fullAccessEnded === true }
    case 'approval/policy':
      return { ...state, approval: event.data.policy }
    case 'session/end-seed':
      return { ...state, seeded: true }
    default:
      return state
  }
}

/** User setting resolved when a new session receives its initial permission. */
export interface PermissionSettings {
  /** Preset pinned into a newly created session. */
  defaultPreset: string
}

/** The {@link PermissionPresetService} config: preset table and composition default. */
export interface Config {
  /**
   * The preset table: name → knob bundle. Defaults to `workspace-write`
   * (workspace-write + ask) and `danger-full-access` (danger-full-access +
   * never). The names `custom` and `auto` are reserved for derived state and
   * the Auto review integration respectively.
   */
  presets: Record<string, PresetSpec>
  /**
   * Default for new sessions. When omitted, the preset matching the composed
   * sandbox and approval defaults is used.
   */
  defaultPreset: Volatile<string | undefined>
}

/** A person who may turn full access on. */
type ListedPerson = Pick<FullAccessGrant, 'subjectId' | 'displayName'>

/**
 * The caller of one Remote call, if it is a person who may turn full access on now. The Host owner, a person whose work
 * somebody else only looks at, and code that runs without a call are none.
 */
function listedPerson(remote: RemoteInvocation | undefined): ListedPerson | undefined {
  const principal = principalOf(remote) as { kind: string; subjectId?: unknown; displayName?: unknown } | undefined
  if (principal?.kind !== 'tenant' || typeof principal.subjectId !== 'string' || !mayGrantFullAccess(principal.subjectId)) return undefined
  return {
    subjectId: principal.subjectId,
    ...typeof principal.displayName === 'string' ? { displayName: principal.displayName } : {},
  }
}

/**
 * Owns the deployment's configured permission presets, the fixed Auto
 * integration hook, and their write path. Requires a confining `ctx.shell` executor and
 * `ctx.approval`; unmatched knob values are reported as
 * {@link CUSTOM_PRESET}, not an error.
 *
 * On a Host that belongs to an organization every preset with the
 * `danger-full-access` sandbox is withheld, Auto included: it is neither
 * listed nor accepted, a configured default that names one is replaced by the
 * Host's starting preset, and a stored session that has one is switched to
 * `workspace-write` when its Agent is created.
 *
 * Such a Host may be launched with a list of people who may turn full access
 * on. A listed person is offered the configured presets with that mode (never
 * Auto) and turns one on with `/permission`, for that one session. Each start
 * needs a yes of `ctx.fullAccessAuthority`, which records it first; opening a
 * stored session again is a start too, and without a yes that session is
 * switched to `workspace-write`. The mode ends when the person leaves the list.
 * A child agent has it from its open parent and not longer than its parent.
 */
export class PermissionPresetService extends TypertRemoteService {
  // Inline schema call: the config catalog walks `static Config` statically.
  static Config = z.object({
    presets: z.dict(z.object({
      sandbox: z.union(SANDBOX_MODES as SandboxMode[]).required(),
      approval: z.union(APPROVAL_POLICIES as ApprovalPolicy[]).required(),
      name: z.string(),
      description: z.string(),
    })).default({
      'workspace-write': {
        sandbox: 'workspace-write', approval: 'ask',
        name: 'workspace-write', description: 'Write inside the workspace and permitted temporary directories; wider retries require approval.',
      },
      'danger-full-access': {
        sandbox: 'danger-full-access', approval: 'never',
        name: 'danger-full-access', description: 'Full file access without approval prompts.',
      },
    }),
    defaultPreset: z.string().volatile(),
  })

  static inject = ['shell', 'approval', 'sessions', 'agents', 'sessionProjections']

  private readonly presets: Record<string, PresetSpec>
  /** Configured presets that only a listed person may turn on, session by session. */
  private readonly grantable: Record<string, PresetSpec>
  /** Known presets this Host does not allow without a listed person. */
  private readonly withheld: ReadonlySet<string>
  private autoAdmit: (() => void) | undefined
  private defaultSettings: () => PermissionSettings

  private permissionProjectionHandle: ProjectionHandle<PermissionProjectionState> | undefined
  /** Sessions whose opening is complete. Before that the question about full access may still be open. */
  private readonly opened = new WeakSet<Session>()

  constructor(ctx: Context, config: Config) {
    super(ctx, 'permissionPresets')

    ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
    if (CUSTOM_PRESET in config.presets) {
      throw new Error(`permission: "${CUSTOM_PRESET}" is reserved for the derived not-a-preset state and cannot name a table entry`)
    }
    if (AUTO_PRESET in config.presets) {
      throw new Error(`permission: "${AUTO_PRESET}" is reserved and cannot name a configured preset`)
    }
    const admitted = Object.entries(config.presets).filter(([, spec]) => admittedSandboxMode(spec.sandbox) === spec.sandbox)
    this.presets = Object.fromEntries(admitted)
    this.grantable = fullAccessGrantable()
      ? Object.fromEntries(Object.entries(config.presets).filter(([name]) => !Object.hasOwn(this.presets, name)))
      : {}
    this.withheld = new Set([
      ...Object.keys(config.presets).filter(name => !Object.hasOwn(this.presets, name)),
      ...fullAccessAvailable() ? [] : [AUTO_PRESET],
    ])
    if (ctx.shell.sandboxMode === undefined) {
      throw new Error('permission: the mounted bash executor does not confine (no sandboxMode) — presets bundle a sandbox mode, so composing this plugin over an unconfined executor is a misconfiguration')
    }
    const inferredDefault = this.startingPreset()
    // A withheld default must not keep the plugin from loading, nor a session from being created.
    const configuredDefault = (): string => {
      const name = config.defaultPreset.get()
      return name === undefined || this.withheld.has(name) ? inferredDefault : name
    }
    const defaultPreset = configuredDefault()
    if (defaultPreset === CUSTOM_PRESET) {
      throw new Error('permission: composed sandbox and approval defaults match no preset; configure defaultPreset explicitly')
    }
    this.resolve(defaultPreset)
    this.defaultSettings = () => {
      const defaultPreset = configuredDefault()
      if (!Object.hasOwn(this.presets, defaultPreset)) throw new Error(`permission: unknown default preset "${defaultPreset}"`)
      return { defaultPreset }
    }
  }

  /**
   * The preset matching the composed sandbox and approval defaults. A Host launched with
   * `danger-full-access` that does not allow it keeps the `never` approval of that launch, which matches no preset
   * beside `workspace-write`; there the first preset with the starting sandbox mode applies.
   */
  private startingPreset(): string {
    const inferred = this.derive(EMPTY_KNOBS)
    if (inferred !== CUSTOM_PRESET || fullAccessAvailable()) return inferred
    return this.presetWithSandbox(this.ctx.shell.sandboxMode) ?? CUSTOM_PRESET
  }

  /** The first configured preset with one sandbox mode. */
  private presetWithSandbox(mode: SandboxMode | undefined): string | undefined {
    return Object.entries(this.presets).find(([, spec]) => spec.sandbox === mode)?.[0]
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.on('agent/created', async ({ agent, source }) => {
      await this.openSession(agent.session, source === 'startup')
    }, { prepend: true })
    // Full access lasts as long as the session is open.
    ctx.on('agent/disposed', ({ agent }) => { endFullAccess(agent.session.id) })
    const selectionSchema = zod.object({
      currentValue: zod.string().min(1),
      fullAccessEnded: zod.literal(true).optional(),
    }) as zod.ZodType<PermissionSelection>
    this.permissionProjectionHandle = await ctx.sessionProjections.register({
      key: 'permissions',
      stateVersion: 3,
      stateSchema: permissionStateSchema,
      init: header => ({ ...EMPTY_KNOBS, sessionId: header.id, fullAccessEnded: false, seeded: false }),
      apply: applyPermissionEvent,
      wire: {
        viewSchema: selectionSchema,
        view: state => ({ currentValue: this.derive(state), ...state.fullAccessEnded ? { fullAccessEnded: true as const } : {} }),
      },
    })
    for (const agent of ctx.agents.list()) {
      await this.openSession(agent.session, false)
    }

    if (fullAccessGrantable()) {
      ctx.effect(() => {
        const timer = setInterval(() => { this.endLostGrants() }, GRANT_CHECK_MS)
        timer.unref()
        return () => { clearInterval(timer) }
      }, 'permission: full access grants')
    }

    // The /permission command: the one write path a web client uses (the
    // popup contribution submits the picked preset as this line). The child
    // activates only when a command registry is composed.
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        definitionId: CommandDefinitionId('@deepseek-ai/dsh-permission-presets'),
        name: 'permission',
        description: 'Switch the permission preset (sandbox mode + approval policy)',
        input: { hint: '<preset>' },
        // No settlement text labels its value with this command's own name: a
        // surface that renders `name · text` (the web command row) would
        // otherwise read `permission · Permission preset: workspace-write.`
        handler: async ({ agent, rawInput, remote }) => {
          const name = rawInput.trim()
          const person = listedPerson(remote)
          if (name === '') {
            return { kind: 'success', text: `current preset ${this.current(agent.session)} (available: ${this.namesFor(person).join(', ')})` }
          }
          if (person !== undefined && Object.hasOwn(this.grantable, name)) {
            if (agent.session.header.origin === 'subagent' && !this.parentHasFullAccess(agent.session)) {
              return { kind: 'error', text: `preset "${name}" is not available: a child agent has no wider access than its parent` }
            }
            if (this.current(agent.session) === name) return { kind: 'success', text: `preset ${name}` }
            const grant = { ...person, sessionId: agent.session.id }
            if (!await this.startFullAccess(grant, { kind: 'turned-on' })) {
              return { kind: 'error', text: `preset "${name}" was not turned on: the control plane did not confirm and record it. Try again later.` }
            }
            this.apply(agent.session, name, (policy) => { this.ctx.approval.setPolicy(agent, policy) }, grant)
            return { kind: 'success', text: `preset ${name}` }
          }
          if (this.withheld.has(name)) {
            return { kind: 'error', text: `preset "${name}" is not available on a Host that belongs to an organization (available: ${this.names.join(', ')})` }
          }
          if (!this.names.includes(name)) {
            return { kind: 'error', text: `unknown preset "${name}" (available: ${this.names.join(', ')})` }
          }
          this.apply(agent.session, name, (policy) => { this.ctx.approval.setPolicy(agent, policy) })
          this.endLostGrants()
          return { kind: 'success', text: `preset ${name}` }
        },
      })
    })
  }

  /**
   * The advertised preset names: configured entries in declaration order,
   * followed by Auto while its integration is live.
   * @returns every switchable preset name.
   */
  get names(): readonly string[] {
    return [...Object.keys(this.presets), ...(this.autoAdmit === undefined ? [] : [AUTO_PRESET])]
  }

  /** The preset names one caller may switch to. */
  private namesFor(person: ListedPerson | undefined): readonly string[] {
    return person === undefined ? this.names : [...this.names, ...Object.keys(this.grantable)]
  }

  /**
   * Read the complete process-level catalog exposed to current-session UI.
   * @returns every preset the caller may select now, in contribution order.
   */
  @Remote('catalog')
  catalog(): PermissionCatalog {
    return {
      options: this.namesFor(listedPerson(this.ctx.invocation)).map(name => this.optionOf(name)),
      defaultOptions: Object.keys(this.presets).map(name => this.optionOf(name)),
      defaultPreset: this.defaultSettings().defaultPreset,
    }
  }

  /**
   * Publish the fixed current-session Auto preset for the calling
   * integration's effect lifetime. Auto runs with the `danger-full-access`
   * sandbox, so on a Host without full access nothing is published.
   * @param admit - synchronous gate run before live Auto selection or restore.
   * @returns the async effect disposer that removes Auto.
   */
  registerAuto(admit: () => void): () => Promise<void> {
    return this.ctx.effect(() => {
      if (!fullAccessAvailable()) {
        this.ctx.logger.warn('permission: preset "auto" is not available on a Host that belongs to an organization')
        return () => {}
      }
      if (this.autoAdmit !== undefined) throw new Error('permission: preset "auto" is already registered')
      this.autoAdmit = admit
      this.emitCatalogChanged()
      return () => {
        this.autoAdmit = undefined
        this.emitCatalogChanged()
      }
    }, 'permissionPresets.registerAuto()')
  }

  /**
   * The preset currently selected as the default for future sessions.
   * @returns the resolved settings value, or the composition default without
   * a mounted settings provider.
   */
  get defaultPreset(): string {
    return this.defaultSettings().defaultPreset
  }

  private permissionState(session: Session): PermissionProjectionState {
    if (this.permissionProjectionHandle === undefined) {
      throw new Error('permission: presets are not ready; await plugin activation before creating or restoring a session')
    }
    return this.permissionProjectionHandle.stateOf(session)
  }

  /**
   * Resolve the preset matching the effective knob values. A still-matching
   * last selection wins shared-bundle ties, and a still-selected Auto also
   * matches the `never` approval policy; otherwise the first configured
   * match wins. Returns
   * {@link CUSTOM_PRESET} when no available preset matches.
   * @param session - the session whose knob state is read.
   * @returns the effective preset name, or `custom` when nothing matches.
   */
  current(session: Session): string {
    return this.derive(this.permissionState(session))
  }

  /** Resolve the preset for one folded knob state (the shared mathematics of `current` and the projection unit). */
  private derive(state: KnobState & { sessionId?: string }): string {
    const sandbox = this.sandboxOf(state)
    // A log that still says full access: name the preset that `narrow` records when the session's Agent is created,
    // so a session that is only being read already shows it.
    if (state.sandbox !== null && sandbox !== state.sandbox) return this.presetWithSandbox(sandbox) ?? CUSTOM_PRESET
    const approval = state.approval ?? this.ctx.approval.config.policy ?? 'ask'
    const matches = (spec: PresetSpec): boolean => spec.sandbox === sandbox && spec.approval === approval
    if (state.preset !== null) {
      const spec = this.specOf(state.preset) ?? this.grantable[state.preset]
      if (spec !== undefined && matches(spec)) return state.preset
      if (state.preset === AUTO_PRESET && spec?.sandbox === sandbox && approval === 'never') return AUTO_PRESET
    }
    for (const [name, spec] of Object.entries({ ...this.presets, ...this.grantable })) {
      if (matches(spec)) return name
    }
    return CUSTOM_PRESET
  }

  /** The sandbox mode that applies for one folded knob state. */
  private sandboxOf(state: KnobState & { sessionId?: string }): SandboxMode | undefined {
    return state.sandbox === null ? this.ctx.shell.sandboxMode : admittedSandboxMode(state.sandbox, state.grant, state.sessionId)
  }

  /**
   * Resolve an available preset's knob bundle.
   * @param name - the preset name to resolve.
   * @returns the configured bundle.
   * @throws when `name` is neither configured nor the currently live Auto preset.
   */
  resolve(name: string): PresetSpec {
    const spec = this.specOf(name)
    if (spec === undefined) {
      throw new Error(`permission: unknown preset "${name}" (known: ${this.names.join(', ')})`)
    }
    return spec
  }

  /**
   * Build the client option for an available preset or {@link CUSTOM_PRESET}.
   * A missing label falls back to the preset key.
   * @param name - a configured preset key, live `auto`, or `custom`.
   * @returns the option a client renders.
   * @throws when `name` is neither a configured preset this Host allows or may grant, live `auto`, nor `custom`.
   */
  optionOf(name: string): PresetOption {
    if (name === CUSTOM_PRESET) {
      return { value: CUSTOM_PRESET, name: 'Custom', description: 'Current sandbox and approval settings do not match a preset.' }
    }
    const granted = this.grantable[name]
    const spec = granted ?? this.resolve(name)
    const warning = granted === undefined ? undefined : fullAccessWarning()
    return {
      value: name, name: spec.name ?? name,
      ...spec.description !== undefined ? { description: spec.description } : {},
      ...warning === undefined ? {} : { warning },
    }
  }

  /**
   * Record a changed preset, then update each changed knob through its own
   * setter. Selecting the effective preset again appends nothing.
   * @param session - the session the switch belongs to.
   * @param name - the preset to switch to; unknown names throw.
   */
  set(session: Session, name: string): void {
    this.apply(session, name, (policy) => { setApprovalPolicy(session, policy) })
  }

  /** Apply one preset through its durable identity and canonical knob setters. A grantable preset needs its `grant`. */
  private apply(session: Session, name: string, setApproval: (policy: ApprovalPolicy) => void, grant?: FullAccessGrant): void {
    const spec = grant === undefined ? this.resolve(name) : this.grantable[name] ?? this.resolve(name)
    if (name === AUTO_PRESET) this.autoAdmit?.()
    const current = this.current(session)
    const knobs = this.permissionState(session)
    // Before the events, so that nothing that reacts to them still finds the mode.
    if (grant === undefined) endFullAccess(session.id)
    const updateKnobs = (): void => {
      if (spec.sandbox !== (knobs.sandbox ?? this.ctx.shell.sandboxMode) || spec.sandbox !== this.sandboxOf(knobs)) {
        setSandboxMode(session, spec.sandbox, grant === undefined ? {} : { grant })
      }
      if (spec.approval !== (knobs.approval ?? this.ctx.approval.config.policy ?? 'ask')) {
        setApproval(spec.approval)
      }
    }
    if (current !== name) session.append('permission/preset', { preset: name })
    updateKnobs()
  }

  /**
   * Fill every missing permission fact during Agent creation. A
   * genuinely fresh session uses the current user default; seeded or partially
   * initialized sessions preserve their effective knob values and only gain
   * the missing durable facts. A stored Auto identity requires its live
   * integration and passes its admission check before
   * creation completes. Creation while the permission reader is still registering
   * fails so the publishing caller can roll back. Where full access is not
   * available, a session stored with it, or with Auto, is narrowed instead.
   */
  private pinInitialPermission(session: Session): void {
    const state = this.permissionState(session)
    const { preset, sandbox, approval, seeded } = state
    const admitted = this.sandboxOf(state)
    if (sandbox !== null && admitted !== undefined && admitted !== sandbox) {
      this.narrow(session, admitted, approval)
      return
    }
    if (preset === AUTO_PRESET && fullAccessAvailable()) {
      if (this.autoAdmit === undefined) {
        throw new Error('permission: cannot restore preset "auto" without its active integration')
      }
      this.autoAdmit()
    }
    if (preset === null && sandbox === null && approval === null && !seeded) {
      const name = this.defaultPreset
      const spec = this.resolve(name)
      session.append('permission/preset', { preset: name })
      setSandboxMode(session, spec.sandbox)
      setApprovalPolicy(session, spec.approval)
      return
    }

    const effective = this.derive(state)
    if (preset === null && effective !== CUSTOM_PRESET) {
      session.append('permission/preset', { preset: effective })
    }
    if (sandbox === null) {
      setSandboxMode(session, this.ctx.shell.sandboxMode as SandboxMode)
    }
    if (approval === null) {
      setApprovalPolicy(session, this.ctx.approval.config.policy ?? 'ask')
    }
  }

  /**
   * Record the mode this Host admits for a session stored with a wider one, so its log and the page show what applies.
   * The session gets the approval policy of the matching preset; a delegated child keeps `never`, because its creator's
   * scope was fixed when it was created.
   */
  private narrow(session: Session, mode: SandboxMode, approval: ApprovalPolicy | null): void {
    endFullAccess(session.id)
    const ended = this.permissionState(session).grant !== null
    const name = this.presetWithSandbox(mode)
    const policy = session.header.origin === 'subagent' || name === undefined ? 'never' : this.resolve(name).approval
    if (name !== undefined) session.append('permission/preset', { preset: name })
    setSandboxMode(session, mode, ended ? { fullAccessEnded: true } : {})
    if (policy !== approval) setApprovalPolicy(session, policy)
  }

  /** Ask for one start of full access, and let the grant count after a yes. The one place where a start is recorded. */
  private async startFullAccess(grant: FullAccessGrant, start: FullAccessStart): Promise<boolean> {
    const authority = this.ctx.get('fullAccessAuthority')
    const yes = authority !== undefined && await authority.request(grant, start)
    // The person may have left the list while the question was open.
    const started = yes && mayGrantFullAccess(grant.subjectId)
    if (started) confirmFullAccess(grant)
    this.ctx.logger.info(`permission: full access ${started ? 'started' : 'refused'} for person ${grant.subjectId} in session ${grant.sessionId} (${start.kind})`)
    return started
  }

  /**
   * Give a session that is being opened its permissions. Full access never comes back with it: the mode that its log
   * names is narrowed, and a listed person may turn it on again. Only a child agent that starts for the first time gets
   * it here, from its open parent and with a record of its own.
   */
  private async openSession(session: Session, isNew: boolean): Promise<void> {
    endFullAccess(session.id)
    if (isNew) await this.startInChild(session)
    this.pinInitialPermission(session)
    this.opened.add(session)
  }

  /** Ask for the full access that a delegation passed to a new child agent. What is not confirmed is narrowed next. */
  private async startInChild(session: Session): Promise<void> {
    const { sandbox, grant } = this.permissionState(session)
    const { origin, parentSession } = session.header
    if (sandbox !== 'danger-full-access' || grant === null || grant.sessionId !== session.id || !mayGrantFullAccess(grant.subjectId)
      || origin !== 'subagent' || parentSession === undefined || !this.parentHasFullAccess(session)) return
    await this.startFullAccess(grant, { kind: 'child', parentSessionId: parentSession })
    if (!this.parentHasFullAccess(session)) endFullAccess(session.id)
  }

  /** Whether the parent of a child agent is open and has full access now. */
  private parentHasFullAccess(session: Session): boolean {
    const { parentSession } = session.header
    const parent = parentSession === undefined ? undefined : this.ctx.sessions.get(parentSession)
    return parent !== undefined && this.sandboxOf(this.permissionState(parent)) === 'danger-full-access'
  }

  /**
   * Switch every open session back to `workspace-write` whose full access ended: its person is no longer listed, or it is
   * a child agent whose open parent lost the mode. The mode itself stops applying at once; this records it. The event
   * ends the program runs and closes the persistent shells that were started with the mode. Not ended are background
   * commands, and processes that detached themselves from their shell: they keep the policy they were started with.
   * Sessions that are still being opened are left to {@link openSession}. Repeats until nothing changes, because a child
   * can have children.
   */
  private endLostGrants(): void {
    for (let changed = true; changed;) {
      changed = false
      for (const { session } of this.ctx.agents.list()) {
        // One session's failure must not keep the others from being switched, nor reach the timer.
        try {
          if (!this.opened.has(session) || !this.lostGrant(session)) continue
          this.narrow(session, 'workspace-write', this.permissionState(session).approval)
          this.ctx.logger.info(`permission: full access ended in session ${session.id}`)
          changed = true
        } catch (error: unknown) {
          this.ctx.logger.warn(`permission: could not record the end of full access in session ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }

  /** Whether the log of an open session names full access that no longer applies. */
  private lostGrant(session: Session): boolean {
    const state = this.permissionState(session)
    if (state.sandbox !== 'danger-full-access' || state.grant === null) return false
    if (this.sandboxOf(state) !== 'danger-full-access') return true
    const { origin, parentSession } = session.header
    const parent = origin === 'subagent' && parentSession !== undefined ? this.ctx.agents.get(parentSession)?.session : undefined
    return parent !== undefined && this.opened.has(parent) && !this.parentHasFullAccess(session)
  }

  /** Publish a non-vetoing payload-free catalog invalidation. */
  private emitCatalogChanged(): void {
    for (const listener of this.ctx.events.dispatch('emit', ['permission-presets/catalog-changed']) as Array<() => unknown>) {
      try {
        const returned = listener()
        if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(returned as PromiseLike<unknown>).catch((error: unknown) => {
            this.ctx.logger.warn(`permission: catalog-changed listener failed: ${error instanceof Error ? error.message : String(error)}`)
          })
        }
      } catch (error: unknown) {
        this.ctx.logger.warn(`permission: catalog-changed listener failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** Resolve one configured or currently live fixed preset without throwing. */
  private specOf(name: string): PresetSpec | undefined {
    return this.presets[name]
      ?? (name === AUTO_PRESET && this.autoAdmit !== undefined ? AUTO_PRESET_SPEC : undefined)
  }
}

export default PermissionPresetService
