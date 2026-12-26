/**
 * The list of people who may turn full access on (harness-control#3191), read from the file that the launch names. The
 * variables are set before any import below is evaluated; `organization-host.spec.ts` runs without the list.
 */
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

const file = vi.hoisted(() => {
  process.env.WORKAIN_TENANT_ADMISSION = '1'
  return process.env.WORKAIN_FULL_ACCESS_LIST = `${process.env.TMPDIR ?? '/tmp'}/dsh-full-access-list-${process.pid}.json`
})

import {
  admittedSandboxMode, confirmFullAccess, endFullAccess, escalationHintMarker, fullAccessWarning, mayGrantFullAccess,
} from '@deepseek-ai/dsh-sandbox'

const folder = mkdtempSync(join(tmpdir(), 'dsh-full-access-'))
const grant = { subjectId: '7', sessionId: 'one' }
const listed = { version: 1, fullAccess: { people: ['7'], warning: { en: 'careful' } } }

function write(content: string): void {
  const next = join(folder, 'next')
  writeFileSync(next, content)
  renameSync(next, file)
}

afterEach(() => {
  endFullAccess('one')
  rmSync(file, { force: true })
})
afterAll(() => { rmSync(folder, { recursive: true, force: true }) })

describe('the list of people who may turn full access on', () => {
  it('names the people and the warning, and follows the file', () => {
    expect(mayGrantFullAccess('7')).toBe(false)
    write(JSON.stringify(listed))
    expect(mayGrantFullAccess('7')).toBe(true)
    expect(mayGrantFullAccess('8')).toBe(false)
    expect(fullAccessWarning()).toEqual({ en: 'careful' })
    write(JSON.stringify({ version: 1 }))
    expect(mayGrantFullAccess('7')).toBe(false)
    expect(fullAccessWarning()).toBeUndefined()
  })

  it.each([
    ['no JSON', '{'],
    ['another version', JSON.stringify({ ...listed, version: 2 })],
    ['no list', JSON.stringify({ version: 1, fullAccess: { people: '7' } })],
    ['a person that is no id', JSON.stringify({ version: 1, fullAccess: { people: ['7', '*'] } })],
    ['a number for a person', JSON.stringify({ version: 1, fullAccess: { people: [7] } })],
    ['a warning without English', JSON.stringify({ version: 1, fullAccess: { people: ['7'], warning: { ru: 'x' } } })],
  ])('lists nobody with %s', (_name, content) => {
    write(content)
    expect(mayGrantFullAccess('7')).toBe(false)
  })

  it('admits the mode only for a confirmed, listed person in the session of the grant', () => {
    write(JSON.stringify(listed))
    expect(admittedSandboxMode('danger-full-access', grant, 'one')).toBe('workspace-write')
    confirmFullAccess(grant)
    expect(admittedSandboxMode('danger-full-access', grant, 'one')).toBe('danger-full-access')
    expect(admittedSandboxMode('danger-full-access', grant, 'two')).toBe('workspace-write')
    expect(admittedSandboxMode('danger-full-access', { ...grant, subjectId: '8' }, 'one')).toBe('workspace-write')
    expect(admittedSandboxMode('danger-full-access')).toBe('workspace-write')
    write(JSON.stringify({ version: 1, fullAccess: { people: ['8'] } }))
    expect(admittedSandboxMode('danger-full-access', grant, 'one')).toBe('workspace-write')
  })

  it('tells the model of the person only while somebody is listed', () => {
    expect(escalationHintMarker('command', 'workspace-write')).not.toContain('full access')
    write(JSON.stringify(listed))
    expect(escalationHintMarker('command', 'workspace-write')).toContain('can turn full access on for this session')
  })
})
