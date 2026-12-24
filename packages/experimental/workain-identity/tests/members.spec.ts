/** Reading the members list of `agent-policy.json` while the file, or the way to it, cannot be read. */
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { membersReader } from '../src/members.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

it('keeps the last good list while the way to the file or the file itself cannot be read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workain-members-'))
  dirs.push(dir)
  const home = join(dir, 'home')
  const path = join(home, 'agent-policy.json')
  await mkdir(home)
  await writeFile(path, JSON.stringify({ version: 1, members: { 7: 'admin' } }))
  const causes: string[] = []
  const members = membersReader(path, (cause) => { causes.push(cause) })
  const good = members()
  expect(good?.roleOf('7')).toBe('admin')

  // The directory is a file for a while: stat fails with something other than "no such file".
  await rename(home, `${home}.aside`)
  await writeFile(home, '')
  expect(members()).toBe(good)
  expect(members()).toBe(good)
  expect(causes).toEqual(['unreadable (ENOTDIR)'])

  // The file is a directory for a while: stat succeeds and the read fails.
  await rm(home)
  await rename(`${home}.aside`, home)
  await rm(path)
  await mkdir(path)
  expect(members()).toBe(good)
  expect(causes).toEqual(['unreadable (ENOTDIR)', 'unreadable (EISDIR)'])

  await rm(path, { recursive: true })
  await writeFile(path, JSON.stringify({ version: 1, members: { 7: 'member' } }))
  expect(members()?.roleOf('7')).toBe('member')
})
