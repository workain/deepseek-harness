/** Bounded Git subprocesses for the Host-side tree pool: hooks, fs monitor and prompts off, inherited GIT_* variables dropped. */

import { spawn } from 'node:child_process'

/** Result of one Git command. */
export interface GitResult { code: number; stdout: string; stderr: string }

/** Options of one Git command. */
export interface GitOptions {
  cwd: string
  timeoutMs: number
  /** Exit codes that do not throw; default `[0]`. */
  allow?: number[]
  /** Extra `-c key=value` settings for this command only. */
  config?: Record<string, string>
  /** Variables added after the inherited `GIT_*` scrub, such as a Host-owned `GIT_INDEX_FILE`. */
  env?: Record<string, string>
  /** Bytes written to stdin. */
  input?: string
  signal?: AbortSignal
}

/** A Git command failed, timed out, or was cancelled. */
export class GitError extends Error {
  constructor(message: string, readonly result?: GitResult) { super(message) }
}

const MAX_OUTPUT = 1_048_576

/**
 * Build the environment for a Host-side Git command. Inherited `GIT_*` variables are dropped so a
 * session-level scrub or an injected `GIT_DIR`/`GIT_CONFIG_*` cannot redirect it (R5 U6); prompts are
 * disabled so a missing credential fails instead of hanging.
 * @param base - the Host process environment.
 * @returns the environment for `git`.
 */
export function gitEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) if (!key.startsWith('GIT_')) env[key] = value
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_CONFIG_COUNT = '0'
  env.LC_ALL = 'C'
  return env
}

/**
 * Run `git` with hooks and the fs monitor disabled, killed after `timeoutMs`.
 * @param args - Git arguments.
 * @param options - directory, deadline, accepted exit codes, per-command settings and cancellation.
 * @returns exit code and bounded output.
 * @throws {@link GitError} on a refused exit code, timeout, cancellation or spawn failure.
 */
export function git(args: string[], options: GitOptions): Promise<GitResult> {
  const settings = { 'core.hooksPath': '/dev/null', 'core.fsmonitor': 'false', ...options.config }
  const argv = [...Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${value}`]), ...args]
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted()
    const child = spawn('git', argv, { cwd: options.cwd, env: { ...gitEnvironment(), ...options.env }, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    if (options.input !== undefined) child.stdin?.end(options.input)
    let stdout = ''; let stderr = ''; let settled = false
    const finish = (error: GitError | undefined, result?: GitResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve(result!)
    }
    const kill = (reason: string) => { child.kill('SIGKILL'); finish(new GitError(`git ${args[0]} ${reason}`)) }
    const timer = setTimeout(() => kill(`timed out after ${options.timeoutMs} ms`), options.timeoutMs)
    const abort = () => kill('was cancelled')
    options.signal?.addEventListener('abort', abort, { once: true })
    child.stdout?.on('data', (chunk: Buffer) => { if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < MAX_OUTPUT) stderr += chunk.toString('utf8') })
    child.on('error', error => finish(new GitError(`git ${args[0]} could not start: ${error.message}`)))
    child.on('close', code => {
      const result = { code: code ?? -1, stdout, stderr }
      if ((options.allow ?? [0]).includes(result.code)) finish(undefined, result)
      else finish(new GitError(`git ${args[0]} failed (${result.code}): ${stderr.trim().split('\n').slice(-3).join(' ')}`, result))
    })
  })
}

/**
 * Remove credentials from a remote URL: user-info of an http(s) URL and any query or fragment.
 * scp-style and ssh URLs keep their user name, which is not a secret.
 * @param url - remote URL as configured in the source checkout.
 * @returns the URL a session tree may see.
 * @throws when the URL contains whitespace or control characters.
 */
export function sanitizeRemoteUrl(url: string): string {
  if (/[\s\0-\x1f]/.test(url)) throw new Error('workain-forge: the source remote URL contains whitespace or control characters.')
  if (!/^https?:\/\//i.test(url)) return url
  const parsed = new URL(url)
  parsed.username = ''; parsed.password = ''; parsed.search = ''; parsed.hash = ''
  return parsed.toString()
}
