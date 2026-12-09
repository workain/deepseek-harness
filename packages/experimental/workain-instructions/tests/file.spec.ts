/**
 * The instructions file: what is accepted, what is refused (without quoting contents), and when it
 * is read again.
 */

import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InstructionsFile, MAX_FILE_BYTES, parseInstructions, type FileAccess, type LayersRead } from '../src/file.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'workain-instructions-'))
  dirs.push(dir)
  return dir
}

/** Write the way harness-control does: a temporary file renamed over the target. */
function writeAtomically(path: string, content: string): void {
  writeFileSync(`${path}.tmp`, content, { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

describe('parseInstructions', () => {
  it('accepts every layer and defaults absent ones to empty', () => {
    expect(parseInstructions('{"version":1,"instance":"I","organization":"O","workspaces":{"w1":"W"}}'))
      .toEqual({ ok: true, present: true, layers: { instance: 'I', organization: 'O', workspaces: { w1: 'W' } } })
    expect(parseInstructions('{"version":1}')).toEqual({ ok: true, present: true, layers: { instance: '', organization: '', workspaces: {} } })
  })

  it.each([
    ['not json', 'not valid JSON'],
    ['[]', 'not a JSON object'],
    ['{"instance":"x"}', 'unsupported version undefined (expected 1)'],
    ['{"version":2,"instance":"x"}', 'unsupported version 2 (expected 1)'],
    ['{"version":1,"instance":5}', '"instance" is not a string'],
    ['{"version":1,"organization":[]}', '"organization" is not a string'],
    ['{"version":1,"workspaces":"w"}', '"workspaces" is not an object'],
    ['{"version":1,"workspaces":{"w1":1}}', '"workspaces" entry "w1" is not a string'],
  ])('refuses %s with a reason that does not quote the text', (text, reason) => {
    const result = parseInstructions(text)
    expect(result).toEqual({ ok: false, reason })
  })

  it('does not resolve workspace ids through Object.prototype', () => {
    const result = parseInstructions('{"version":1,"workspaces":{"__proto__":"P"}}')
    expect(result.ok).toBe(true)
    if (result.ok) expect(Object.getPrototypeOf(result.layers.workspaces)).toBeNull()
  })
})

describe('InstructionsFile', () => {
  it('reports an absent file as no layers, not as an error', () => {
    const file = new InstructionsFile(join(tmp(), 'instructions.json'))
    expect(file.read()).toEqual({ ok: true, present: false, layers: { instance: '', organization: '', workspaces: {} } })
  })

  it('sees a file harness-control replaces while the Host runs', () => {
    const path = join(tmp(), 'instructions.json')
    const seen: LayersRead[] = []
    const file = new InstructionsFile(path, result => seen.push(result))
    expect(file.read()).toMatchObject({ present: false })
    writeAtomically(path, '{"version":1,"organization":"first"}')
    expect(file.read()).toMatchObject({ ok: true, layers: { organization: 'first' } })
    writeAtomically(path, '{"version":1,"organization":"second"}')
    expect(file.read()).toMatchObject({ ok: true, layers: { organization: 'second' } })
    writeAtomically(path, '{"version":1,"organization":')
    expect(file.read()).toEqual({ ok: false, reason: 'not valid JSON' })
    rmSync(path)
    expect(file.read()).toMatchObject({ ok: true, present: false })
    expect(seen.map(result => result.ok ? (result.present ? 'ok' : 'absent') : 'bad')).toEqual(['absent', 'ok', 'ok', 'bad', 'absent'])
  })

  it('parses once per file identity', () => {
    let reads = 0
    let mtimeMs = 1
    const files: FileAccess = {
      stat: () => ({ mtimeMs, size: 20, ino: 9 }),
      read: () => {
        reads += 1
        return '{"version":1,"instance":"x"}'
      },
    }
    const file = new InstructionsFile('/x', undefined, files)
    for (let i = 0; i < 5; i += 1) file.read()
    expect(reads).toBe(1)
    mtimeMs = 2
    file.read()
    expect(reads).toBe(2)
  })

  it('refuses a file over the size limit without reading it', () => {
    let reads = 0
    const file = new InstructionsFile('/x', undefined, {
      stat: () => ({ mtimeMs: 1, size: MAX_FILE_BYTES + 1, ino: 1 }),
      read: () => {
        reads += 1
        return ''
      },
    })
    expect(file.read()).toEqual({ ok: false, reason: `the file is ${MAX_FILE_BYTES + 1} bytes, over the ${MAX_FILE_BYTES}-byte limit` })
    expect(reads).toBe(0)
  })

  it('caps the file at 256 KiB, well under a model window', () => {
    const at = (size: number) => new InstructionsFile('/x', undefined, {
      stat: () => ({ mtimeMs: 1, size, ino: 1 }),
      read: () => JSON.stringify({ version: 1 }),
    }).read().ok
    expect(at(256 * 1024)).toBe(true)
    expect(at(256 * 1024 + 1)).toBe(false)
  })

  it('reports stat and read failures by code and retries a failed read', () => {
    const statFails = new InstructionsFile('/x', undefined, {
      stat: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) },
      read: () => '',
    })
    expect(statFails.read()).toEqual({ ok: false, reason: 'cannot stat the file (EACCES)' })
    let fail = true
    const readRaces = new InstructionsFile('/x', undefined, {
      stat: () => ({ mtimeMs: 1, size: 30, ino: 1 }),
      read: () => {
        if (fail) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        return '{"version":1,"instance":"later"}'
      },
    })
    expect(readRaces.read()).toEqual({ ok: false, reason: 'cannot read the file (ENOENT)' })
    fail = false
    expect(readRaces.read()).toMatchObject({ ok: true, layers: { instance: 'later' } })
  })
})
