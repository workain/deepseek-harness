/**
 * Summarizes the files each top-level turn changed from git working-tree
 * snapshots taken at turn start and turn end, plus whole-file captures taken
 * around each file-tool edit for paths git does not cover, and serves each
 * listed file's before-and-after comparison on demand. Each summary is
 * announced by a `workspace/changes` Session event that carries only the turn
 * number; summaries and comparisons are served through the `workspaceChanges`
 * service until the Session is disposed. Git runs under the Session's file
 * policy. Outside a git repository, or without git, the summary lists
 * file-tool edits only.
 */
import { rm, rmdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import { dshCachePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-tools'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import { GitRunner, type Confine } from './git.ts'
import { TurnRecorder } from './recorder.ts'
import { StorageBudget, leftovers } from './store.ts'
import type { WorkspaceChanges } from './types.ts'

export type {
  WorkspaceChangedFile, WorkspaceChanges, WorkspaceChangesSummary, WorkspaceDiffHunk, WorkspaceFileDiff,
} from './types.ts'

/** Stable Loader identity. */
export const name = 'workspace-changes'

/**
 * Services used to run git under the Session's file policy, resolve mutation
 * targets, and observe turns. A composition without a file policy does not
 * load this plugin; one that wants git unconfined says so with full access.
 */
export const inject = ['subprocess', 'fs', 'sandbox', 'sandboxPolicy']

/** Longest time an unload waits for the removal of stored data; what is left is removed by a later process. */
const UNLOAD_WAIT_MS = 5_000

/** Snapshot, capture, and comparison bounds. Invalid values fail plugin load. */
export interface Config {
  /** Milliseconds one git command may run; a Session whose snapshot takes longer gets no further snapshots. */
  timeoutMs: number
  /** Bytes of git output retained per command; a larger diff listing abandons the record. */
  outputMaxBytes: number
  /** Maximum files carried by one summary; `total` still reports the complete count. */
  maxFiles: number
  /**
   * Bytes a file may hold to be captured around a file-tool edit or read from a snapshot for its comparison.
   * A larger file gets no comparison; one captured around a file-tool edit is also listed without counts.
   */
  maxFileBytes: number
  /** Milliseconds a line comparison may run before it degrades to whole-file replacement. */
  diffTimeoutMs: number
  /** Bytes all Sessions of this Host may store together; a snapshot that does not fit is dropped. */
  maxStoredBytes: number
}

/** Schemastery validation for {@link Config}. */
export const Config: z<Config> = z.object({
  timeoutMs: z.number().default(30_000),
  outputMaxBytes: z.number().default(8 * 1024 * 1024),
  maxFiles: z.number().default(500),
  maxFileBytes: z.number().default(2 * 1024 * 1024),
  diffTimeoutMs: z.number().default(100),
  maxStoredBytes: z.number().default(512 * 1024 * 1024),
})

function eligible(session: Session): string | undefined {
  const { cwd, origin, delegationDepth } = session.header
  return origin === 'subagent' || (delegationDepth ?? 0) > 0 ? undefined : cwd
}

/**
 * Resolve the git executable once. On macOS the Xcode stub at `/usr/bin/git`
 * opens an installer dialog instead of running, so it counts as absent until
 * developer tools are selected.
 * @param ctx - subprocess capability.
 * @param signal - plugin lifetime.
 * @returns the executable path, or null when git is unavailable.
 */
async function resolveGit(ctx: Context, signal: AbortSignal): Promise<string | null> {
  let executable: string
  try {
    executable = await ctx.subprocess.resolveExecutable('git', undefined, signal)
  } catch {
    return null
  }
  if (process.platform !== 'darwin' || executable !== '/usr/bin/git') return executable
  const probe = ctx.subprocess.spawn({
    argv: ['/usr/bin/xcode-select', '-p'], cwd: homedir(),
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } }, graceMs: 1_000, signal,
  })
  const outcome = await probe.done.catch(() => ({ exitCode: null }))
  return outcome.exitCode === 0 ? executable : null
}

/**
 * Apply one Session's current file policy to git. A command that writes may
 * write only the directory it names, never the workspace. Full access runs git
 * as it is; a policy that cannot be read runs nothing.
 * @param ctx - host context with `sandbox` and `sandboxPolicy`.
 * @param session - the recorded Session.
 * @returns the per-command policy.
 */
function confineFor(ctx: Context, session: Session): Confine {
  return async (argv, writable, signal) => {
    const policy = ctx.sandboxPolicy.resolve({ session })
    if (policy.mode === 'danger-full-access') return { argv, confined: false }
    const confined = await ctx.sandbox.confine(argv, writable === undefined
      ? { mode: 'read-only', workspaceRoot: policy.workspaceRoot }
      : { mode: 'workspace-write', workspaceRoot: writable }, signal)
    return { argv: confined.argv, confined: true }
  }
}

/**
 * Remove a directory a confined command was allowed to write to. The removal
 * is confined to that directory, whatever its contents have become; the Host
 * itself removes only the emptied directory. Without a usable sandbox the
 * directory stays.
 * @param ctx - host context with `sandbox` and `subprocess`.
 * @param path - directory to remove; a missing one is no error.
 * @param signal - deadline of the removal.
 * @throws when the directory is still there afterwards.
 */
async function removeConfined(ctx: Context, path: string, signal: AbortSignal): Promise<void> {
  // Windows has no `rm`.
  if (process.platform === 'win32') {
    await rm(path, { recursive: true, force: true })
    return
  }
  const executable = await ctx.subprocess.resolveExecutable('rm', undefined, signal)
  const { argv } = await ctx.sandbox.confine([executable, '-rf', '--', path], { mode: 'workspace-write', workspaceRoot: path }, signal)
  const child = ctx.subprocess.spawn({
    argv, cwd: homedir(), graceMs: 1_000, signal,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
  })
  // `rm` reports the directory itself, which it may empty but not remove; `rmdir` decides the outcome.
  await child.done
  await rmdir(path).catch((error: unknown) => {
    if ((error as { code?: unknown }).code !== 'ENOENT') throw error
  })
}

/**
 * Observe top-level turns of every Session with a working directory, capture
 * file-tool edits, announce change summaries, and serve them with their
 * comparisons as `workspaceChanges`.
 * @param ctx - host context with the services of {@link inject}.
 * @param config - validated bounds.
 */
export function apply(ctx: Context, config: Config): void {
  for (const [field, value] of [
    ['timeoutMs', config.timeoutMs], ['outputMaxBytes', config.outputMaxBytes], ['maxFiles', config.maxFiles],
    ['maxFileBytes', config.maxFileBytes], ['diffTimeoutMs', config.diffTimeoutMs],
    ['maxStoredBytes', config.maxStoredBytes],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`workspace-changes requires a positive integer ${field}`)
  }
  const lifetime = new AbortController()
  const recorders = new Map<Session, TurnRecorder>()
  const mutations = new WeakMap<object, TurnRecorder>()
  const byId = new Map<SessionId, TurnRecorder>()
  /** Removals under way. An unload waits for them, because they need the sandbox. */
  const removals = new Set<Promise<void>>()
  /** Ends the removals an unload no longer waits for. */
  const expired = new AbortController()
  const track = (removal: Promise<void>): void => {
    removals.add(removal)
    void removal.finally(() => { removals.delete(removal) })
  }
  const forget = (session: Session): void => {
    const recorder = recorders.get(session)
    if (recorder === undefined) return
    recorders.delete(session)
    byId.delete(session.id)
    track(recorder.dispose())
  }
  ctx.effect(() => async () => {
    lifetime.abort()
    for (const session of [...recorders.keys()]) forget(session)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.all(removals),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, UNLOAD_WAIT_MS) }),
    ])
    clearTimeout(timer)
    expired.abort()
  })
  const service: WorkspaceChanges = {
    summary: (sessionId, seq) => byId.get(sessionId)?.summary(seq),
    diff: (sessionId, seq, index, signal) => byId.get(sessionId)?.diff(seq, index, signal) ?? Promise.resolve(undefined),
  }
  ctx.provide('workspaceChanges', service)
  let executable: Promise<string | null> | undefined
  const gitRunner = async (session: Session): Promise<GitRunner | null> => {
    executable ??= resolveGit(ctx, lifetime.signal).then((path) => {
      if (path === null) ctx.logger.info('workspace-changes: git is unavailable; only file-tool edits are summarized')
      return path
    })
    const path = await executable
    if (path === null) return null
    const limits = { timeoutMs: config.timeoutMs, outputMaxBytes: config.outputMaxBytes }
    return new GitRunner(ctx.subprocess, path, limits, confineFor(ctx, session))
  }
  const storageRoot = dshCachePath('workspace-changes')
  const budget = new StorageBudget(config.maxStoredBytes)
  const remove = (path: string): Promise<void> =>
    removeConfined(ctx, path, AbortSignal.any([expired.signal, AbortSignal.timeout(config.timeoutMs)]))
  const removeLeftovers = async (): Promise<void> => {
    for (const path of await leftovers(storageRoot)) {
      if (lifetime.signal.aborted) return
      try {
        await remove(path)
      } catch (error: unknown) {
        ctx.logger.warn(`workspace-changes: ${path} was not removed: ${String(error)}`)
      }
    }
  }
  /** Removal of what ended processes left behind; starts with the first recorded Session, once every service is mounted. */
  let cleaned = false
  const recorderFor = (session: Session, cwd: string): TurnRecorder => {
    let recorder = recorders.get(session)
    if (recorder === undefined) {
      if (!cleaned) track(removeLeftovers())
      cleaned = true
      recorder = new TurnRecorder(session, cwd, {
        git: gitRunner(session), storageRoot, budget, removeConfined: remove, maxFiles: config.maxFiles,
        maxFileBytes: config.maxFileBytes, diffTimeoutMs: config.diffTimeoutMs,
        warn: (message) => { ctx.logger.warn(message) },
      })
      recorders.set(session, recorder)
      byId.set(session.id, recorder)
    }
    return recorder
  }
  ctx.on('session/event', (session, event) => {
    if (lifetime.signal.aborted) return
    if (event.type === 'turn/start') {
      const cwd = eligible(session)
      if (cwd !== undefined) recorderFor(session, cwd).start(event.data.turn)
      return
    }
    if (event.type === 'tool/result') recorders.get(session)?.observe(event)
    else if (event.type === 'turn/end') recorders.get(session)?.end(event.data.turn)
  })
  ctx.on('session/disposed', (session) => { forget(session) })
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    await recorders.get(agent.session)?.stopping(turn)
  })
  const capture = async (target: FsTarget, actor: object | undefined): Promise<void> => {
    const recorder = actor === undefined ? undefined : mutations.get(actor)
    if (recorder === undefined) return
    recorder.capture(ctx.fs.processPath(target))
    await recorder.settled()
  }
  ctx.on('fs/write-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('fs/edit-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('fs/delete-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session
    const recorder = session === undefined ? undefined : recorders.get(session)
    if (recorder !== undefined) {
      mutations.set(exec, recorder)
      await recorder.settled()
    }
    return next()
  })
}
