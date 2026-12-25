import { existsSync, lutimesSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runDaily, StoredFiles, type FoundFile, type StoredFilesOptions } from '@deepseek-ai/dsh-stored-files'

const DAY_MS = 24 * 60 * 60 * 1000
let folder: string
let warn: ReturnType<typeof vi.fn<(message: string) => void>>

beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'dsh-stored-files-')); warn = vi.fn() })
afterEach(() => { vi.useRealTimers(); rmSync(folder, { recursive: true, force: true }) })

const at = (name: string): string => join(folder, name)

/** A file of 10 bytes that is `days` old, as a reload finds it. */
function old(name: string, days: number): FoundFile {
  writeFileSync(at(name), 'x'.repeat(10))
  const modifiedMs = Date.now() - days * DAY_MS
  lutimesSync(at(name), new Date(modifiedMs), new Date(modifiedMs))
  return { path: at(name), size: 10, modifiedMs }
}

async function store(found: FoundFile[], options: Partial<StoredFilesOptions> = {}): Promise<StoredFiles> {
  const files = new StoredFiles({ maxBytes: 30, isPrivate: () => true, warn, ...options })
  await files.reload(() => Promise.resolve(found))
  return files
}

describe('the limit', () => {
  it('counts what is written, and takes back what is dropped', async () => {
    const files = await store([])
    expect(files.reserve(at('a'), 10)).toBe(true)
    expect(files.reserve(at('a'), 10)).toBe(true)
    expect(files.reserve(at('b'), 10)).toBe(true)
    expect(files.usedBytes).toBe(30)
    expect(files.reserve(at('c'), 1)).toBe(false)
    files.drop(at('a'))
    files.drop(at('never'))
    files.finish(at('never'))
    expect(files.usedBytes).toBe(10)
    expect(files.reserve(at('c'), 20)).toBe(true)
  })

  it('deletes only as many old files as it takes, the oldest first', async () => {
    const files = await store([old('two', 2), old('four', 4), old('three', 3)])
    expect(files.reserve(at('new'), 15)).toBe(true)
    expect([existsSync(at('four')), existsSync(at('three')), existsSync(at('two'))]).toEqual([false, false, true])
    expect(files.usedBytes).toBe(25)
  })

  it('deletes nothing younger than a day, and nothing at all when that would not be enough', async () => {
    const files = await store([old('young', 0.9), old('older', 1.1)])
    expect(files.reserve(at('new'), 25)).toBe(false)
    expect(existsSync(at('young'))).toBe(true)
    expect(existsSync(at('older'))).toBe(true)
    expect(files.usedBytes).toBe(20)
    expect(files.reserve(at('new'), 20)).toBe(true)
    expect([existsSync(at('young')), existsSync(at('older'))]).toEqual([true, false])
  })

  it('never deletes a file that is still being written, however old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const files = await store([])
    files.reserve(at('open'), 20)
    writeFileSync(at('open'), 'x')
    vi.setSystemTime(Date.now() + 40 * DAY_MS)
    expect(files.isOpen(at('open'))).toBe(true)
    expect(files.reserve(at('new'), 20)).toBe(false)
    expect(existsSync(at('open'))).toBe(true)
    files.finish(at('open'))
    expect(files.isOpen(at('open'))).toBe(false)
    expect(files.reserve(at('new'), 20)).toBe(false) // finished just now
    vi.setSystemTime(Date.now() + 2 * DAY_MS)
    expect(files.reserve(at('new'), 20)).toBe(true)
    expect(existsSync(at('open'))).toBe(false)
  })

  it('has no limit at 0', async () => {
    const files = await store([old('a', 40)], { maxBytes: 0 })
    expect(files.reserve(at('new'), 1_000_000)).toBe(true)
    expect(existsSync(at('a'))).toBe(true)
  })
})

describe('deleting', () => {
  it.skipIf(process.platform === 'win32')('looks at the file again: a link, a folder or a changed file stays', async () => {
    const target = old('target', 40)
    const link = { ...old('link', 4), path: at('link') }
    const made = old('folder', 4)
    const changed = old('changed', 4)
    rmSync(at('link')); symlinkSync(target.path, at('link'))
    lutimesSync(at('link'), new Date(link.modifiedMs), new Date(link.modifiedMs))
    rmSync(at('folder')); mkdirSync(at('folder'))
    writeFileSync(at('changed'), 'new')
    const files = await store([link, made, changed])
    expect(files.reserve(at('new'), 5)).toBe(false)
    for (const name of ['target', 'link', 'folder', 'changed']) expect(existsSync(at(name)), name).toBe(true)
  })

  it('leaves a folder alone that others can change, and reports what it cannot look at', async () => {
    const shared = await store([old('a', 4)], { isPrivate: () => false })
    expect(shared.reserve(at('new'), 25)).toBe(false)
    const unreadable = await store([old('a', 4)], { isPrivate: () => { throw new Error('no access') } })
    expect(unreadable.reserve(at('new'), 25)).toBe(false)
    expect(existsSync(at('a'))).toBe(true)
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('no access'))
  })

  it('forgets a file or a folder that something else removed', async () => {
    const files = await store([old('a', 4), { path: join(folder, 'gone', 'b'), size: 10, modifiedMs: 0 }])
    rmSync(at('a'))
    expect(files.reserve(at('new'), 30)).toBe(true)
    expect(files.usedBytes).toBe(30)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('reload', () => {
  it('applies the limit to files from before this process', async () => {
    const files = await store([old('a', 4), old('b', 3), old('c', 2), old('d', 0.1)])
    expect(files.usedBytes).toBe(30)
    expect(existsSync(at('a'))).toBe(false)
    expect(existsSync(at('b'))).toBe(true)
  })

  it('keeps what was written or dropped while the folder was read', async () => {
    const files = await store([])
    files.reserve(at('open'), 1)
    files.reserve(at('dropped'), 2); files.finish(at('dropped'))
    files.reserve(at('gone'), 3); files.finish(at('gone'))
    await files.reload(() => {
      files.reserve(at('open'), 4)
      files.reserve(at('written'), 5); files.finish(at('written'))
      files.drop(at('dropped'))
      const now = { modifiedMs: Date.now() }
      return Promise.resolve([
        { path: at('open'), size: 1, ...now }, { path: at('dropped'), size: 2, ...now }, { path: at('other'), size: 7, ...now },
      ])
    })
    expect(files.usedBytes).toBe(5 + 5 + 7)
  })

  it('keeps the list when the folder cannot be read', async () => {
    const files = await store([])
    files.reserve(at('a'), 10); files.finish(at('a'))
    await expect(files.reload(() => Promise.reject(new Error('unreadable')))).rejects.toThrow('unreadable')
    expect(files.usedBytes).toBe(10)
  })
})

describe('runDaily', () => {
  it('runs at once and then every day, never two at a time, and waits for the running one at the end', async () => {
    vi.useFakeTimers()
    const passes: PromiseWithResolvers<void>[] = []
    const stop = runDaily(() => { passes.push(Promise.withResolvers()); return passes.at(-1)!.promise })
    expect(passes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(DAY_MS)
    expect(passes).toHaveLength(1)
    passes[0]!.resolve()
    await vi.advanceTimersByTimeAsync(DAY_MS)
    expect(passes).toHaveLength(2)
    let stopped = false
    const end = stop().then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(3 * DAY_MS)
    expect(stopped).toBe(false)
    passes[1]!.resolve()
    await end
    expect(passes).toHaveLength(2)
  })
})
