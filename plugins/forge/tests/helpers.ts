/** Shared fixtures for the session-tree tests: throwaway repositories and a capture context. */
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyTrees } from '../trees/wiring.ts'

export const SECRET = 'ghp_SECRETSECRETSECRET'
export const REMOTE = `https://x-access-token:${SECRET}@example.invalid/acme/proj.git`

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim()
}

export async function walk(directory: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) out.push(...await walk(path)); else if (entry.isFile()) out.push(path)
  }
  return out
}

/** Origin with main one commit ahead of the canonical clone, which sits on a dirty feature branch. */
export async function repos(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'forge-trees-')))
  const previousHome = process.env.HOME
  t.after(async () => { process.env.HOME = previousHome; await rm(root, { recursive: true, force: true }) })
  const home = join(root, 'home'); await mkdir(home)
  const origin = join(root, 'origin.git')
  sh(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin)
  const seed = join(root, 'seed')
  sh(root, 'clone', '--quiet', origin, seed)
  await writeFile(join(seed, 'a.txt'), 'one\n'); sh(seed, 'add', '.'); sh(seed, 'commit', '--quiet', '-m', 'A'); sh(seed, 'push', '--quiet', 'origin', 'HEAD:main')
  const projects = join(root, 'projects'); await mkdir(projects)
  const canonical = join(projects, 'proj')
  sh(root, 'clone', '--quiet', origin, canonical)
  sh(canonical, 'checkout', '--quiet', '-b', 'feature-x')
  await writeFile(join(canonical, 'a.txt'), 'dirty\n'); await writeFile(join(canonical, 'untracked.txt'), 'u\n')
  sh(canonical, 'remote', 'set-url', 'origin', REMOTE)
  await writeFile(join(seed, 'b.txt'), 'two\n'); sh(seed, 'add', '.'); sh(seed, 'commit', '--quiet', '-m', 'B'); sh(seed, 'push', '--quiet', 'origin', 'HEAD:main')
  const fresh = sh(seed, 'rev-parse', 'HEAD')
  const stale = sh(canonical, 'rev-parse', 'origin/main')
  // The sanitized https URL reaches the bare origin through the Host user's Git config, as a credential helper would.
  await writeFile(join(home, '.gitconfig'), `[url "file://${origin}"]\n\tinsteadOf = https://example.invalid/acme/proj.git\n`)
  process.env.HOME = home
  const snapshot = () => [sh(canonical, 'status', '--porcelain=v1', '--branch'), sh(canonical, 'for-each-ref'), sh(canonical, 'stash', 'list'), sh(canonical, 'config', '--local', '--list')].join('\n')
  return { root, home, origin, seed, projects, canonical, fresh, stale, snapshot }
}

/**
 * The configuration with `archive.disk_pressure_free_percent` at 1 unless the test sets it, so a sweep does not
 * archive trees because the machine running the tests has less than the default 10 % free.
 */
function pinDiskPressure(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw
  const archive: unknown = Reflect.get(raw, 'archive')
  if (archive !== undefined && (typeof archive !== 'object' || archive === null || Array.isArray(archive))) return raw
  return { ...raw, archive: { disk_pressure_free_percent: 1, ...archive } }
}

/** A capture context: Cordis hooks, working directories and sandbox confinements as plain maps. */
export function harness(raw: unknown, options: { guard?: boolean; workspaces?: Array<{ id: string; title?: string; path?: string; sessionIds: string[] }> } = {}) {
  const listeners = new Map<string, (...args: any[]) => unknown>() // Captured Cordis listeners.
  const cwd = new Map<unknown, string>()
  const confinedTo: Array<[string, string]> = []
  const granted: Array<[string, string]> = []
  const released: string[] = []
  const tools = new Map<string, any>() // Captured tool registrations.
  const sandboxPolicy = options.guard === false ? {} : {
    confineWorkspaceRoot(session: { id: string }, directory: string) { confinedTo.push([session.id, directory]); return () => released.push(session.id) },
    registerWritableRoot(session: { id: string }, directory: string) { granted.push([session.id, directory]); return () => released.push(`grant:${session.id}`) },
  }
  const ctx = {
    on(event: string, listener: (...args: any[]) => unknown) { listeners.set(event, listener) },
    inject(_deps: string[], callback: (scope: unknown) => void) { callback({ sandboxPolicy, effect: () => undefined }) },
    effect(fn: () => () => unknown) { fn() },
    workingDirectory: {
      get: (session: { id: string; header: { cwd?: string } }) => cwd.get(session) ?? session.header.cwd!,
      set: async (agent: { session: unknown }, path: string) => { cwd.set(agent.session, path); return path },
    },
    workspaceRegistry: { list: () => options.workspaces ?? [] },
    tools: { register(tool: any) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    logger: { warn: () => undefined },
  }
  const wiring = applyTrees(ctx, pinDiskPressure(raw))
  const step = async (agent: { session: unknown }, text?: string) => {
    let entered = false
    const messages = text === undefined ? [] : [{ role: 'user', content: [{ type: 'text', text }] }]
    await listeners.get('agent/pre-step')!({ agent, messages, signal: new AbortController().signal }, async () => { entered = true; return { kind: 'enter', messages } })
    return entered
  }
  return { wiring, listeners, cwd, confinedTo, granted, released, tools, step }
}

export const agent = (id: string, cwd: string) => ({ session: { id, header: { cwd } } })
