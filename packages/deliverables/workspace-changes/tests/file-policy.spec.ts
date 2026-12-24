/** What the recorders store stays bounded and private. */
import { spawnSync } from 'node:child_process'
import { access, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as WorkspaceChanges from '../src/index.ts'
import { SnapshotStore, StorageBudget, StorageLimitError } from '../src/store.ts'
import { STORAGE_ROOT, changes, endTurn, git, mountFilePolicy, mutate, scratchDir, settle, startTurn, toolCall } from './support.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
  vi.restoreAllMocks()
})

type Mode = 'read-only' | 'workspace-write' | 'danger-full-access'

async function boot(mode: Mode, config: Partial<WorkspaceChanges.Config> = {}) {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalFileSystem)
  const policy = await mountFilePolicy(ctx, mode)
  const fiber = await ctx.plugin(WorkspaceChanges, config as WorkspaceChanges.Config)
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
  const warnings = (): string[] => warn.mock.calls.map(call => String(call[0])).filter(text => text.startsWith('workspace-changes:'))
  return { ctx, fiber, policy, warnings }
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)

async function recordTurn(ctx: Context, session: Session, turn: number, work: () => Promise<void>): Promise<void> {
  startTurn(session, turn)
  await settle(ctx, session)
  await work()
  toolCall(session, turn, 'bash', { command: 'x' })
  endTurn(session, turn)
  await settle(ctx, session)
}

describe('a Session whose snapshot is not possible', () => {
  /** One file-tool edit and one shell edit. */
  async function edits(ctx: Context, session: Session, cwd: string, turn = 1): Promise<void> {
    startTurn(session, turn)
    await settle(ctx, session)
    await mutate(ctx, session, turn, 'write', { file_path: 'tool.txt', content: 'x' }, 'tool.txt', () => writeFile(join(cwd, 'tool.txt'), `tool ${turn}\n`))
    await writeFile(join(cwd, 'shell.txt'), `shell ${turn}\n`)
    toolCall(session, turn, 'bash', { command: 'x' })
    endTurn(session, turn)
    await settle(ctx, session)
  }

  it.each(['one very large file', 'very many files'])('stops at the storage limit for %s and keeps nothing of it', async (kind) => {
    const cwd = await scratchDir('dsh-card-policy-large-', cleanups)
    git(cwd, 'init', '-q', '-b', 'main')
    const limit = 2 * 1024 * 1024
    if (kind === 'one very large file') await writeFile(join(cwd, 'large.bin'), randomBytes(8 * 1024 * 1024))
    // Each object is a few bytes long but occupies a block.
    else for (let index = 0; index < 1_000; index += 1) await writeFile(join(cwd, `f${index}`), String(index))
    const { ctx, warnings } = await boot('danger-full-access', { maxStoredBytes: limit })
    const session = ctx.sessions.create(SessionId('large'), { meta: { cwd } })
    await edits(ctx, session, cwd)
    expect(changes(ctx, session)).toMatchObject([{ partial: true, files: [{ display: 'tool.txt' }] }])
    expect(warnings()).toEqual([expect.stringContaining(`would exceed ${limit} bytes`)])
    const [own] = await readdir(STORAGE_ROOT)
    expect(await readdir(join(STORAGE_ROOT, own!, 'snapshots'))).toEqual([])
    // Later turns of this Session do not write it again.
    const spawn = vi.spyOn(ctx.subprocess, 'spawn')
    await edits(ctx, session, cwd, 2)
    expect(spawn.mock.calls.filter(([spec]) => spec.argv.includes('add'))).toEqual([])
    expect(changes(ctx, session)[1]).toMatchObject({ turn: 2, partial: true })
  }, 30_000)

  it.skipIf(process.platform === 'win32')('takes no further snapshot after git ran out of time', async () => {
    const cwd = await scratchDir('dsh-card-policy-slow-', cleanups)
    git(cwd, 'init', '-q', '-b', 'main')
    await writeFile(join(cwd, '.gitattributes'), '*.slow filter=slow\n')
    await writeFile(join(cwd, 'a.slow'), 'content\n')
    git(cwd, 'config', 'filter.slow.clean', 'sleep 60')
    const { ctx, warnings } = await boot('danger-full-access', { timeoutMs: 2_000 })
    const session = ctx.sessions.create(SessionId('slow'), { meta: { cwd } })
    const spawn = vi.spyOn(ctx.subprocess, 'spawn')
    for (const turn of [1, 2]) await edits(ctx, session, cwd, turn)
    expect(changes(ctx, session)).toMatchObject([1, 2].map(turn => ({ turn, partial: true, files: [{ display: 'tool.txt' }] })))
    expect(spawn.mock.calls.filter(([spec]) => spec.argv.includes('add'))).toHaveLength(1)
    expect(warnings()).toEqual([expect.stringContaining('timed out after 2000ms')])
    const [own] = await readdir(STORAGE_ROOT)
    expect(await readdir(join(STORAGE_ROOT, own!, 'snapshots'))).toEqual([])
  }, 30_000)

  it('lists a file without comparison when its copy no longer fits', async () => {
    const cwd = await scratchDir('dsh-card-policy-copies-', cleanups)
    const { ctx } = await boot('danger-full-access', { maxStoredBytes: 10 })
    const session = ctx.sessions.create(SessionId('copies'), { meta: { cwd } })
    startTurn(session, 1)
    await settle(ctx, session)
    for (const name of ['a.txt', 'b.txt']) await mutate(ctx, session, 1, 'write', { file_path: name, content: 'x' }, name, () => writeFile(join(cwd, name), `${name} x\n`))
    endTurn(session, 1)
    await settle(ctx, session)
    expect(changes(ctx, session)[0]!.files).toMatchObject([{ display: 'a.txt', added: 1 }, { display: 'b.txt', added: 0, oversized: true }])
  })
})

describe('recorder storage', () => {
  it('stores up to 512 MiB unless configured otherwise', () => {
    expect(WorkspaceChanges.Config({} as WorkspaceChanges.Config).maxStoredBytes).toBe(512 * 1024 * 1024)
  })

  it('takes snapshots again once another Session gave its space back', async () => {
    const large = await scratchDir('dsh-card-policy-first-', cleanups)
    git(large, 'init', '-q', '-b', 'main')
    await writeFile(join(large, 'large.bin'), randomBytes(1536 * 1024))
    const small = await scratchDir('dsh-card-policy-second-', cleanups)
    git(small, 'init', '-q', '-b', 'main')
    await writeFile(join(small, 'other.bin'), randomBytes(1024 * 1024))
    const { ctx } = await boot('danger-full-access', { maxStoredBytes: 2 * 1024 * 1024 })
    const first = ctx.sessions.create(SessionId('first'), { meta: { cwd: large } })
    startTurn(first, 1)
    await settle(ctx, first)
    const second = ctx.sessions.create(SessionId('second'), { meta: { cwd: small } })
    await recordTurn(ctx, second, 1, () => writeFile(join(small, 'a.txt'), '1\n'))
    ctx.emit('session/disposed', first)
    await vi.waitFor(async () => { expect(await readdir(STORAGE_ROOT)).toHaveLength(1) })
    await recordTurn(ctx, second, 2, () => writeFile(join(small, 'a.txt'), '2\n'))
    expect(changes(ctx, second)).toMatchObject([{ turn: 2, files: [{ display: 'a.txt', added: 1, deleted: 1 }] }])
    expect(changes(ctx, second)[0]).not.toHaveProperty('partial')
  })

  it('stops a running writer at the limit and gives the bytes back', async () => {
    const root = await scratchDir('dsh-card-store-', cleanups)
    const budget = new StorageBudget(64 * 1024)
    const store = new SnapshotStore(root, budget, path => rm(path, { recursive: true, force: true }))
    const directory = await store.open()
    await expect(store.within(directory, new AbortController().signal, async (signal) => {
      await writeFile(join(directory.objects, 'big'), Buffer.alloc(1024 * 1024, 1))
      await new Promise<void>((_, reject) => { signal.addEventListener('abort', () => { reject(new Error('stopped')) }) })
    })).rejects.toBeInstanceOf(StorageLimitError)
    await store.discard(directory)
    expect(await readdir(root)).toEqual([])
    expect(budget.lease().resize(64 * 1024)).toBe(true)
  })

  it('refuses a finished snapshot that does not fit', async () => {
    const root = await scratchDir('dsh-card-store-', cleanups)
    const store = new SnapshotStore(root, new StorageBudget(64 * 1024), path => rm(path, { recursive: true, force: true }))
    const directory = await store.open()
    await expect(store.within(directory, new AbortController().signal, () =>
      writeFile(join(directory.objects, 'big'), Buffer.alloc(1024 * 1024, 1)))).rejects.toBeInstanceOf(StorageLimitError)
  })

  it('stores an unchanged work tree once and shares objects between snapshots', async () => {
    const cwd = await scratchDir('dsh-card-policy-shared-', cleanups)
    git(cwd, 'init', '-q', '-b', 'main')
    await writeFile(join(cwd, 'untracked.bin'), Buffer.alloc(256 * 1024, 'random-ish content 1'))
    const { ctx } = await boot('danger-full-access')
    const session = ctx.sessions.create(SessionId('shared'), { meta: { cwd } })
    for (const turn of [1, 2, 3]) await recordTurn(ctx, session, turn, () => writeFile(join(cwd, 'small.txt'), `${turn}\n`))
    const [own] = await readdir(STORAGE_ROOT)
    const snapshots = join(STORAGE_ROOT, own!, 'snapshots')
    // The start of turns 2 and 3 equals the end of the turn before.
    expect(await readdir(snapshots)).toHaveLength(4)
    const oid = git(cwd, 'hash-object', 'untracked.bin').trim()
    const holding = await Promise.all((await readdir(snapshots)).map(name => exists(join(snapshots, name, 'objects', oid.slice(0, 2), oid.slice(2)))))
    expect(holding.filter(Boolean)).toHaveLength(1)
    expect(changes(ctx, session).map(summary => summary.files.map(file => file.display))).toEqual([['small.txt'], ['small.txt'], ['small.txt']])
  })

  it('removes what an ended process left and nothing of a running one or another machine', async () => {
    const ended = spawnSync(process.execPath, ['-e', '']).pid
    const names = {
      ended: `${ended}@${hostname()}.aaaaaa`, reused: `${process.pid}@${hostname()}.bbbbbb`,
      running: `${process.ppid}@${hostname()}.cccccc`, elsewhere: `${ended}@another-machine.dddddd`,
    }
    for (const name of Object.values(names)) await mkdir(join(STORAGE_ROOT, name, 'captures'), { recursive: true })
    cleanups.push(async () => {
      for (const name of Object.values(names)) await rm(join(STORAGE_ROOT, name), { recursive: true, force: true })
    })
    const cwd = await scratchDir('dsh-card-policy-cleanup-', cleanups)
    const { ctx, fiber } = await boot('workspace-write')
    // Without a real sandbox, so this also runs where none is usable.
    vi.spyOn(ctx.sandbox, 'confine').mockImplementation(argv => Promise.resolve({ argv: [...argv] } as Awaited<ReturnType<typeof ctx.sandbox.confine>>))
    const session = ctx.sessions.create(SessionId('cleanup'), { meta: { cwd } })
    await recordTurn(ctx, session, 1, () => Promise.resolve())
    await vi.waitFor(async () => { expect((await readdir(STORAGE_ROOT)).sort()).toEqual([names.running, names.elsewhere].sort()) })
    await fiber.dispose()
    expect((await readdir(STORAGE_ROOT)).sort()).toEqual([names.running, names.elsewhere].sort())
  })
})
