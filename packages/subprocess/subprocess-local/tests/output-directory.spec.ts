/** The configured folder for complete command output: where files land, what is refused, and what the cleanup leaves alone. */
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime, { type Config } from '@deepseek-ai/dsh-subprocess-local'
import { OutputDirectory } from '../src/output-directory.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const FILE = 'dsh-subprocess-1-1-0123456789ab-stdout.log'
let base: string
let root: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-output-directory-'))
  root = join(base, 'cache', 'command-output')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

function age(path: string, days: number): void {
  const time = new Date(Date.now() - days * DAY_MS)
  lutimesSync(path, time, time) // of a link itself, not of what it names
}

/** Run a command that prints `length` characters, by default more than its limit; returns what is left in the result. */
async function run(config: Config | undefined, during?: (ctx: Context) => void, length = 4096) {
  const ctx = new Context()
  const error = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
  const fiber = await ctx.plugin(LocalSubprocessRuntime, config)
  during?.(ctx)
  const handle = ctx.subprocess.spawn({
    argv: [process.execPath, '-e', `process.stdout.write("x".repeat(${length}))`], cwd: base, graceMs: 1000,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 16, spill: { maxBytes: 1_000_000 } }, stderr: { maxBytes: 16 } },
  })
  const result = await handle.done
  const out = handle.collected.stdout!.readFrom(0)
  const stored = out.spillPath === undefined ? undefined : readFileSync(out.spillPath, 'utf8')
  const folders = config?.outputDirectory !== undefined && existsSync(config.outputDirectory) ? readdirSync(config.outputDirectory) : []
  await fiber.dispose()
  const errors = error.mock.calls.map(call => String(call[0]) + String(call[1]))
  return { exitCode: result.exitCode, text: out.text, path: out.spillPath, stored, folders, errors }
}

function expectShortened(out: Awaited<ReturnType<typeof run>>): void {
  expect(out).toMatchObject({ exitCode: 0, text: 'x'.repeat(16), path: undefined })
  expect(out.errors).toHaveLength(1)
}

describe('where complete output is kept', () => {
  it('uses a private folder of its own under the configured directory', async () => {
    const out = await run({ outputDirectory: root })
    expect(out.errors).toEqual([])
    expect(out.stored).toBe('x'.repeat(4096))
    expect(dirname(dirname(out.path!))).toBe(root)
    expect(existsSync(out.path!)).toBe(true) // still readable after the runtime stopped
    if (process.platform === 'win32') return
    expect(statSync(root).mode & 0o777).toBe(0o700)
    expect(statSync(dirname(out.path!)).mode & 0o777).toBe(0o700)
    expect(statSync(out.path!).mode & 0o777).toBe(0o600)
  })

  it('stays in the OS temp dir without the setting', async () => {
    const out = await run(undefined)
    expect(dirname(dirname(out.path!))).toBe(tmpdir())
    rmSync(out.path!)
  })

  it('removes its own folder at the end when nothing was stored', () => {
    const output = new OutputDirectory(root)
    const folder = output.current()
    expect(output.current()).toBe(folder)
    output.release()
    expect(readdirSync(root)).toEqual([])
  })

  it('removes its own folder when the runtime stops after short output only', async () => {
    const out = await run({ outputDirectory: root }, undefined, 8)
    expect(out).toMatchObject({ text: 'x'.repeat(8), path: undefined, errors: [] })
    expect(out.folders).toHaveLength(1)
    expect(readdirSync(root)).toEqual([])
  })

  it('makes a new folder when something removed the first one', () => {
    const output = new OutputDirectory(root)
    const first = output.current()
    rmSync(first, { recursive: true })
    const second = output.current()
    expect(second).not.toBe(first)
    expect(lstatSync(second).isDirectory()).toBe(true)
  })

  it('rejects an invalid age', async () => {
    await expect(new Context().plugin(LocalSubprocessRuntime, { cleanupPeriodDays: -1 })).rejects.toThrow()
  })
})

describe.skipIf(process.platform === 'win32')('a folder that is not its own', () => {
  it('writes nothing through a link in place of the directory', async () => {
    const elsewhere = join(base, 'elsewhere'); mkdirSync(elsewhere)
    mkdirSync(dirname(root), { recursive: true })
    symlinkSync(elsewhere, root, 'dir')
    expectShortened(await run({ outputDirectory: root }))
    expect(readdirSync(elsewhere)).toEqual([])
  })

  it('writes nothing through a link in place of the process folder', async () => {
    const elsewhere = join(base, 'elsewhere'); mkdirSync(elsewhere)
    const swapped = join(base, 'swapped'); symlinkSync(elsewhere, swapped, 'dir')
    expectShortened(await run(undefined, (ctx) => { (ctx.subprocess as LocalSubprocessRuntime).internals = { spillDir: swapped } }))
    expect(readdirSync(elsewhere)).toEqual([])
  })

  it('writes nothing into a directory others can change', async () => {
    mkdirSync(root, { recursive: true }); chmodSync(root, 0o777)
    expectShortened(await run({ outputDirectory: root }))
    expect(readdirSync(root)).toEqual([])
  })

  it('still runs commands when the directory cannot be made', async () => {
    writeFileSync(join(base, 'cache'), '')
    expectShortened(await run({ outputDirectory: root }))
  })
})

describe('the size limit', () => {
  const settled = () => new Promise<void>((resolve) => { setTimeout(resolve, 50) })

  it('keeps no new output when the store is full, and the command still ends normally', async () => {
    expectShortened(await run({ outputDirectory: root, maxTotalBytes: 4095 }))
    expect(readdirSync(root)).toEqual([])
    const out = await run({ outputDirectory: root, maxTotalBytes: 4096 })
    expect(out.stored).toBe('x'.repeat(4096))
  })

  it('counts files from before a restart, and deletes old ones for new output', async () => {
    const earlier = join(root, 'dsh-subprocess-aaaaaa'); mkdirSync(earlier, { recursive: true, mode: 0o700 })
    const young = join(earlier, FILE); writeFileSync(young, 'x'.repeat(1000))
    const old = join(earlier, FILE.replace('stdout', 'stderr')); writeFileSync(old, 'x'.repeat(1000)); age(old, 2)
    const ctx = new Context()
    vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
    const fiber = await ctx.plugin(LocalSubprocessRuntime, { outputDirectory: root, maxTotalBytes: 5500 })
    await settled()
    const print = async (length: number) => {
      const handle = ctx.subprocess.spawn({
        argv: [process.execPath, '-e', `process.stdout.write("x".repeat(${length}))`], cwd: base, graceMs: 1000,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 16, spill: { maxBytes: 1_000_000 } }, stderr: { maxBytes: 16 } },
      })
      await handle.done
      return handle.collected.stdout!.readFrom(0).spillPath
    }
    expect(await print(4600)).toBeUndefined() // even without the old file there is no room
    expect(existsSync(old)).toBe(true)
    expect(await print(4400)).toBeDefined()
    expect([existsSync(old), existsSync(young)]).toEqual([false, true])
    await fiber.dispose()
  })

  it('leaves a file alone that this process still writes', async () => {
    const own = join(root, 'dsh-subprocess-aaaaaa'); mkdirSync(own, { recursive: true, mode: 0o700 })
    const path = join(own, FILE); writeFileSync(path, 'x'); age(path, 40)
    const left = await new OutputDirectory(root).sweep(Date.now() - 30 * DAY_MS, vi.fn(), { isOpen: name => name === path })
    expect(existsSync(path)).toBe(true)
    expect(left).toMatchObject([{ path, size: 1 }])
  })

  it('knows the place and the name of its files, and nothing else', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(LocalSubprocessRuntime, { outputDirectory: root })
    const known = (path: string) => ctx.subprocess.isStoredOutput(path)
    expect(known(join(root, 'dsh-subprocess-aaaaaa', FILE))).toBe(true)
    for (const path of [join(root, FILE), join(root, 'other', FILE), join(base, 'dsh-subprocess-aaaaaa', FILE),
      join(root, 'dsh-subprocess-aaaaaa', 'notes.log'), `${root}/x/../dsh-subprocess-aaaaaa/${FILE}`]) expect(known(path), path).toBe(false)
    await fiber.dispose()
    const plain = new Context()
    const other = await plain.plugin(LocalSubprocessRuntime)
    expect(plain.subprocess.isStoredOutput(join(root, 'dsh-subprocess-aaaaaa', FILE))).toBe(false)
    await other.dispose()
  })
})

describe('cleanup', () => {
  function folder(name: string): string {
    const path = join(root, name)
    mkdirSync(path, { recursive: true, mode: 0o700 })
    return path
  }
  const sweep = async (warn = vi.fn()) => {
    await new OutputDirectory(root).sweep(Date.now() - 30 * DAY_MS, warn)
    return warn
  }

  it('deletes old output and old empty folders, and keeps young ones', async () => {
    const old = folder('dsh-subprocess-aaaaaa'); writeFileSync(join(old, FILE), 'x'); age(join(old, FILE), 40); age(old, 40)
    const young = folder('dsh-subprocess-bbbbbb'); writeFileSync(join(young, FILE), 'x')
    const idle = folder('dsh-subprocess-cccccc')
    expect(await sweep()).not.toHaveBeenCalled()
    expect(existsSync(old)).toBe(false)
    expect(existsSync(join(young, FILE))).toBe(true)
    expect(existsSync(idle)).toBe(true)
  })

  it('leaves alone what it did not make', async () => {
    const own = folder('dsh-subprocess-aaaaaa')
    const paths = [join(own, 'notes.log'), join(folder('dsh-subprocess-longername'), FILE), join(folder('other'), FILE), join(root, FILE)]
    for (const path of paths) { writeFileSync(path, 'x'); age(path, 40) }
    await sweep()
    for (const path of paths) expect(existsSync(path), path).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('deletes nothing behind a link, wherever the link is', async () => {
    const elsewhere = join(base, 'dsh-subprocess-aaaaaa'); mkdirSync(elsewhere)
    const kept = join(elsewhere, FILE); writeFileSync(kept, 'x'); age(kept, 40)
    const folderLink = join(folder('.'), 'dsh-subprocess-bbbbbb')
    symlinkSync(elsewhere, folderLink, 'dir'); age(folderLink, 40) // in place of a process folder
    const link = join(folder('dsh-subprocess-cccccc'), FILE); symlinkSync(kept, link); age(link, 40) // in place of a file
    await sweep()
    expect(existsSync(kept)).toBe(true)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(lstatSync(folderLink).isSymbolicLink()).toBe(true)

    rmSync(root, { recursive: true }); symlinkSync(base, root, 'dir') // in place of the directory
    expect(await sweep()).toHaveBeenCalledOnce()
    expect(existsSync(kept)).toBe(true)
  })

  it('says nothing about a directory that does not exist yet', async () => {
    expect(await sweep()).not.toHaveBeenCalled()
  })

  it('runs once at startup, and not when switched off', async () => {
    const old = folder('dsh-subprocess-aaaaaa'); writeFileSync(join(old, FILE), 'x'); age(join(old, FILE), 40)
    await run({ outputDirectory: root, cleanupPeriodDays: 0 })
    expect(existsSync(join(old, FILE))).toBe(true)
    await run({ outputDirectory: root })
    expect(existsSync(join(old, FILE))).toBe(false)
  })
})
