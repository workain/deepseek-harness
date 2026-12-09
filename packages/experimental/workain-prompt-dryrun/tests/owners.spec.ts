/**
 * Census: every first-party prompt section or runtime context registered with a literal name (or a
 * same-file string constant) must be attributed to the package that registers it. A new upstream
 * registration fails here instead of showing as `unknown` in the admin console.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EXACT_OWNERS, ownerOf, UNKNOWN_OWNER } from '../src/owners.ts'

const ROOT = join(import.meta.dirname, '../../../..')

/** Registrations that intentionally shadow a name another package owns globally (see owners.ts). */
const SHADOWS = new Set(['packages/subagent/subagent:deployment:persona-prefix'])

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'tests' || entry.name === 'test-support') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* sources(path)
    else if (/\.tsx?$/.test(entry.name) && !/\.(spec|test)\.tsx?$/.test(entry.name)) yield path
  }
}

function packageOf(file: string): { name: string; dir: string } {
  for (let dir = dirname(file); dir !== ROOT; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) return { name: (JSON.parse(readFileSync(manifest, 'utf8')) as { name: string }).name, dir: relative(ROOT, dir) }
  }
  throw new Error(`no package for ${file}`)
}

interface Registration { readonly name: string; readonly owner: string; readonly where: string }

function registrations(): Registration[] {
  const found: Registration[] = []
  const call = /systemPrompt\.(?:section|context)\(\s*\{[\s\S]{0,300}?name:\s*([^,\n]+)/g
  for (const file of sources(join(ROOT, 'packages'))) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('systemPrompt.')) continue
    const constants = new Map([...text.matchAll(/const ([A-Z_]+) = '([^']+)'/g)].map(match => [match[1], match[2]] as const))
    for (const match of text.matchAll(call)) {
      const expression = match[1]!.trim()
      const literal = /^'([^']+)'$/.exec(expression)?.[1] ?? /^`([^`$]+)`$/.exec(expression)?.[1] ?? constants.get(expression)
      if (literal === undefined) continue
      const pkg = packageOf(file)
      found.push({ name: literal, owner: pkg.name, where: `${pkg.dir}:${literal}` })
    }
  }
  return found
}

describe('owner census', () => {
  const found = registrations()

  it('finds the registrations it is meant to check', () => {
    // Guards the scan itself: a regex that silently matches nothing would make the census pass.
    expect(found.length).toBeGreaterThan(30)
    expect(found.map(entry => entry.name)).toEqual(expect.arrayContaining(['tool:bash', 'working-directory:current', 'harness:source']))
  })

  it('attributes every literal first-party name to the package that registers it', () => {
    const wrong = found
      .filter(entry => !SHADOWS.has(entry.where))
      .filter(entry => ownerOf(entry.name) !== entry.owner)
      .map(entry => `${entry.where} -> ${ownerOf(entry.name)} (expected ${entry.owner})`)
    expect(wrong).toEqual([])
  })

  it('maps only to real packages', () => {
    const names = new Set(found.map(entry => entry.owner))
    for (const owner of new Set(Object.values(EXACT_OWNERS))) {
      if (names.has(owner)) continue
      // Owners of names built at runtime (configurable tool names, dry-run entries) are checked by name.
      expect(owner).toMatch(/^@deepseek-ai\/dsh-[a-z0-9-]+$/)
    }
  })

  it('reports names it does not know as unknown, and resolves runtime-named MCP sections', () => {
    expect(ownerOf('acme:custom')).toBe(UNKNOWN_OWNER)
    expect(ownerOf('toString')).toBe(UNKNOWN_OWNER)
    expect(ownerOf('mcp:github')).toBe('@deepseek-ai/dsh-mcp-client')
  })
})
