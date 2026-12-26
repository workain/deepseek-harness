/**
 * Persistent shell PTY backend over the subprocess terminal primitive, shared
 * sandbox policy, bounded output, and provider-owned session cleanup.
 * @module @deepseek-ai/dsh-terminal-bash
 */

import type {} from '@deepseek-ai/dsh-working-directory'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { TerminalBackendCleanupError, TerminalError } from '@deepseek-ai/dsh-terminal'
import type { TerminalBackend, TerminalBackendSpawnSpec, TerminalSendOperation, TerminalSessionId } from '@deepseek-ai/dsh-terminal'
import { SubprocessError } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { admittedSandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { ENCODING_PREAMBLE } from '@deepseek-ai/dsh-pwsh-local'
import { type Config, type ResolvedConfig, resolveConfig, type ShellDialect, validateConfig } from './config.ts'
import { LocalPtySession } from './session.ts'
import { CONTROLLED_PROMPT } from './sanitize.ts'

export { Config } from './config.ts'
export type { Config as TerminalLocalConfig } from './config.ts'

/** Cordis plugin name. */
export const name = 'terminal-bash'
/** Required services: terminal registry, shared confinement policy, process substrate, and working directory. */
export const inject = ['terminals', 'sandboxPolicy', 'subprocess', 'workingDirectory']

/** One shell of an owner, from before its process starts until it is gone. */
interface Shell {
  /** The mode of the policy its process was started with. It never changes. */
  readonly mode: SandboxMode
  /** Set once it was handed out; a shell still starting is closed by its `spawn`. */
  session?: LocalPtySession
  /** Its session changed to another mode: it takes no more input and closes. */
  ended: boolean
}

interface SandboxModeFenceState {
  pty: Context['terminals']
  sandboxPolicy: Context['sandboxPolicy']
  readonly shells: Map<TerminalSessionId, Shell>
}

const sandboxModeFences = new WeakMap<Agent, SandboxModeFenceState>()

const isListed = (state: SandboxModeFenceState, owner: Agent, id: TerminalSessionId): boolean =>
  state.pty.list(owner).some(snapshot => snapshot.sessionId === id)

/** Whether full access ended in the owner's session after this shell was started with it. */
function lostFullAccess(state: SandboxModeFenceState, owner: Agent, shell: Shell): boolean {
  return shell.mode === 'danger-full-access' && state.sandboxPolicy.resolve({ session: owner.session }).mode !== shell.mode
}

/** Close a shell and take it out of the terminal registry, whatever runs in it. */
async function closeShell(state: SandboxModeFenceState, owner: Agent, id: TerminalSessionId, session: LocalPtySession): Promise<void> {
  const reason = 'sandbox mode changed'
  if (isListed(state, owner, id)) await state.pty.kill(owner, id, reason)
  else await session.close(reason)
  state.shells.delete(id)
}

/**
 * Keep every shell of one owner within the mode of its session. A change of mode is refused while terminals are open.
 * Full access is the exception on a Host where a listed person turns it on for one session: there the change
 * is never refused, because full access may have ended already, and the shells started with another mode close instead.
 */
function ensureSandboxModeFence(ctx: Context, owner: Agent): SandboxModeFenceState {
  const existing = sandboxModeFences.get(owner)
  if (existing !== undefined) {
    existing.pty = ctx.terminals
    existing.sandboxPolicy = ctx.sandboxPolicy
    for (const [id, { session }] of existing.shells) {
      if (session?.status().kind === 'exited' && !isListed(existing, owner, id)) existing.shells.delete(id)
    }
    return existing
  }
  const state: SandboxModeFenceState = {
    pty: ctx.terminals,
    sandboxPolicy: ctx.sandboxPolicy,
    shells: new Map(),
  }
  sandboxModeFences.set(owner, state)
  owner.ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    if (session !== owner.session || event.type !== 'sandbox/mode') return
    const folded = state.sandboxPolicy.overrideOf(session) ?? null
    const currentMode = folded ?? state.sandboxPolicy.defaultMode
    if (event.data.mode === currentMode || !state.pty.hasOwnerActivity(owner)) return
    if (event.data.grant !== undefined || [...state.shells.values()].some(shell => lostFullAccess(state, owner, shell))) return
    throw new Error(
      `cannot change sandbox mode from "${currentMode}" to "${event.data.mode}" while persistent terminal sessions are open or being created; wait for creation to settle and close them first`,
    )
  }, { global: true })
  // After the event is committed, so a refused change closes nothing.
  owner.ctx.on('session/event', (session, event) => {
    if (session !== owner.session || event.type !== 'sandbox/mode') return
    const mode = admittedSandboxMode(event.data.mode, event.data.grant, session.id)
    for (const [id, shell] of state.shells) {
      if (shell.mode === mode && !shell.ended) continue
      shell.ended = true
      if (shell.session === undefined) continue
      void closeShell(state, owner, id, shell.session).catch((error: unknown) => { owner.ctx.logger.warn(error) })
    }
  }, { global: true })
  return state
}

function childEnvironment(spec: TerminalBackendSpawnSpec, dialect: ShellDialect): Record<string, string> {
  // The subprocess provider supplies its own scrubbed ambient base; these are
  // deliberate terminal-specific overrides layered after it.
  const common = {
    TERM: 'dumb',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
    DSH_SHELL: '1',
    DSH_SESSION_ID: spec.owner.id,
    DSH_PTY_SESSION_ID: spec.sessionId,
  }
  if (dialect === 'pwsh') {
    // pwsh ignores PS1/PROMPT_COMMAND; its prompt is installed by the startup
    // bootstrap instead, and NO_COLOR keeps the renderer quiet.
    return { ...common, NO_COLOR: '1' }
  }
  return {
    ...common,
    PS1: CONTROLLED_PROMPT,
    // Re-asserting PS1 after the marker keeps prompt readiness working when a
    // command overwrote the shell variable: bash runs PROMPT_COMMAND before
    // rendering each prompt, so an override never survives to the next prompt.
    PROMPT_COMMAND: `printf "\\033]133;D;%s\\007" "$?"; PS1='${CONTROLLED_PROMPT}'`,
    BASH_SILENCE_DEPRECATION_WARNING: '1',
  }
}

/**
 * The pwsh prompt function that emits the shared OSC `133;D;` + BEL marker
 * before every prompt, mirroring bash's PROMPT_COMMAND. `[char]27`/`[char]7`
 * build the control bytes at runtime because raw ESC characters in submitted
 * input are unreliable under PSReadLine.
 */
export const PWSH_PROMPT_SETUP =
  "function prompt { [Console]::Write([char]27 + ']133;D;' + [int]$LASTEXITCODE + [char]7); '" + CONTROLLED_PROMPT + "' }"

/** The startup deadline failure shared by both dialects. */
function startupTimeout(): TerminalError {
  return new TerminalError('PTY shell did not reach readiness before startup timeout', 'STARTUP_TIMEOUT')
}

async function spawnArgv(ctx: Context, config: ResolvedConfig, policy: SandboxExecutionPolicy, signal?: AbortSignal): Promise<string[]> {
  const argv = [config.shellPath, ...config.shellArgs]
  if (policy.mode === 'danger-full-access') return argv
  const sandbox = ctx.get('sandbox')
  if (sandbox === undefined) {
    throw new TerminalError(`terminal-bash: sandbox mode "${policy.mode}" requires a ctx.sandbox provider in the execution world`, 'NO_SANDBOX')
  }
  // Re-state the discriminant because object spread does not preserve its narrowed type.
  return (await sandbox.confine(argv, { ...policy, mode: policy.mode }, signal)).argv
}

// TODO(pty-initialize-race-home): Fold this outer abort race into
// LocalPtySession.initialize when the send-state consolidation lands; the
// session already owns the send lifecycle the race protects.
async function startupSession(
  session: LocalPtySession,
  dialect: ShellDialect,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  let startupOperation: TerminalSendOperation | undefined
  const start = async (): Promise<void> => {
    if (dialect === 'bash') {
      await session.initialize(signal)
      return
    }
    // pwsh cannot install its prompt from the environment. Write the prompt
    // function through the session, pin UTF-8 output before user input, and
    // accept only backend stdin_read evidence; echoed setup source containing
    // the printable prompt is not readiness. Follow-up sends bridge silence
    // settlements during startup, while one absolute deadline bounds them.
    let viewport = ''
    for (;;) {
      const first = viewport.length === 0
      startupOperation = session.startSend({
        text: first ? ENCODING_PREAMBLE + PWSH_PROMPT_SETUP : '',
        submit: first,
        ...signal !== undefined ? { signal } : {},
      })
      const result = await startupOperation.done
      if (result.waitReason === 'session_exit') throw new TerminalError('PTY shell exited during startup', 'STARTUP_EXITED')
      if (result.waitReason === 'timeout') throw startupTimeout()
      viewport = result.viewport
      if (result.waitReason === 'stdin_read') break
    }
    session.motd = viewport
  }
  const races: Promise<void>[] = []
  let onAbort: (() => void) | undefined
  if (signal !== undefined) {
    const aborted = Promise.withResolvers<never>()
    onAbort = () => { aborted.reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    races.push(aborted.promise)
  }
  let deadlineTimer: NodeJS.Timeout | undefined
  if (dialect === 'pwsh') {
    const deadline = Promise.withResolvers<never>()
    deadlineTimer = setTimeout(() => {
      startupOperation?.cancel()
      deadline.reject(startupTimeout())
    }, timeoutMs)
    races.push(deadline.promise)
  }
  try {
    signal?.throwIfAborted()
    await Promise.race([start(), ...races])
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/** Reject a failed startup only after its unpublished resources reach quiescence. */
async function rejectAfterStartupCleanup(error: unknown, cleanup: () => Promise<void>): Promise<never> {
  try {
    await cleanup()
  } catch (cleanupError: unknown) {
    throw new TerminalBackendCleanupError(error, cleanupError)
  }
  throw error
}

/** Local shell backend registered under the configured type. */
export class BashTerminalBackend implements TerminalBackend {
  readonly type: string

  constructor(
    private readonly ctx: Context,
    private readonly config: ResolvedConfig,
    private readonly spawnTerminal: (
      spec: SubprocessTerminalSpawnSpec,
    ) => Promise<SubprocessTerminalHandle> = spec => ctx.subprocess.spawnTerminal(spec),
    private readonly createSession: (
      terminal: SubprocessTerminalHandle,
      config: ResolvedConfig,
      admitInput: () => void,
    ) => LocalPtySession = (terminal, config, admitInput) => new LocalPtySession(terminal, config, admitInput),
  ) {
    this.type = config.backendType
  }

  async spawn(spec: TerminalBackendSpawnSpec): Promise<LocalPtySession> {
    spec.signal?.throwIfAborted()
    const state = ensureSandboxModeFence(this.ctx, spec.owner)
    const policy = this.ctx.sandboxPolicy.resolve({ session: spec.owner.session })
    const shell: Shell = { mode: policy.mode, ended: false }
    state.shells.set(spec.sessionId, shell)
    try {
      shell.session = await this.start(spec, policy, () => {
        if (!shell.ended && !lostFullAccess(state, spec.owner, shell)) return
        throw new TerminalError('the shell is closing because the sandbox mode of its session changed', 'SESSION_CLOSING')
      })
      return shell.session
    } catch (error) {
      state.shells.delete(spec.sessionId)
      throw error
    }
  }

  private async start(spec: TerminalBackendSpawnSpec, policy: SandboxExecutionPolicy, admitInput: () => void): Promise<LocalPtySession> {
    const argv = await spawnArgv(this.ctx, this.config, policy, spec.signal)
    spec.signal?.throwIfAborted()
    if (argv[0] === undefined) throw new SubprocessError('terminal-bash: sandbox returned empty argv', 'SUBPROCESS_INVALID_ARGV')
    const terminal = await this.spawnTerminal({
      argv,
      cwd: spec.cwd ?? await this.ctx.workingDirectory.ensure(spec.owner, spec.signal),
      env: childEnvironment(spec, this.config.shellDialect),
      rows: this.config.rows,
      cols: this.config.cols,
      terminalType: 'dumb',
      graceMs: this.config.disposeGraceMs,
      signal: spec.signal,
    })
    let session: LocalPtySession
    try {
      session = this.createSession(terminal, this.config, admitInput)
    } catch (error) {
      return rejectAfterStartupCleanup(error, () => terminal.terminate())
    }
    try {
      await startupSession(session, this.config.shellDialect, this.config.timeoutMs, spec.signal)
      // The mode may have changed while the shell was starting.
      admitInput()
      return session
    } catch (error) {
      return rejectAfterStartupCleanup(error, () => session.close('PTY startup failed'))
    }
  }
}

/** Register the local PTY backend. */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveConfig(config)
  validateConfig(resolved)
  ctx.terminals.registerBackend(new BashTerminalBackend(ctx, resolved))
}
