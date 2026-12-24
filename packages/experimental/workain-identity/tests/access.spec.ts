/** Whose connections end when the members list changes (harness-control#2947), through the mounted plugin. */
import { mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { at, clock, home, host, T0 } from './host.ts'

type Files = ReturnType<typeof home>
type TestHost = Awaited<ReturnType<typeof host>>

/** Replace the policy file the way harness-control does, as written at `writtenAt` in Unix seconds. */
function replace(files: Files, text: string, writtenAt: number) {
  writeFileSync(`${files.policyFile}.new`, text)
  utimesSync(`${files.policyFile}.new`, writtenAt, writtenAt)
  renameSync(`${files.policyFile}.new`, files.policyFile)
}
const publish = (files: Files, members: Readonly<Record<string, string>>, writtenAt: number) => {
  replace(files, JSON.stringify({ version: 1, members }), writtenAt)
}

/** Let a few checks pass. Only `Date` is faked, so the timer is real. */
const checks = () => new Promise<void>((resolve) => { setTimeout(resolve, 60) })
const CHECK = { accessCheckMs: 5 }
/** An admission as the role it grants, or the refusal. */
const admit = (test: TestHost, assertion: string) => {
  const answer = test.request(assertion)
  return 'peerKey' in answer ? answer.peerKey : answer.rejection
}
const boris = { uid: 8, username: 'boris' }

afterEach(() => { vi.restoreAllMocks() })

describe('a list written after the assertion', () => {
  it('ends the Peer of a removed person, refuses their old assertion, and leaves others alone', async () => {
    const files = home()
    publish(files, { 7: 'admin', 8: 'member' }, T0 - 100)
    const test = await host(files.dir, CHECK)
    admit(test, at('admin', T0))
    admit(test, at('member', T0, boris))
    await checks()
    expect(test.ended).toEqual([])
    clock(T0 + 30)
    publish(files, { 8: 'member' }, T0 + 30)
    await vi.waitFor(() => { expect(test.ended).toEqual([{ peerKey: '3:7:admin', transfers: 'end' }]) })
    // The front door may still hold the assertion it got before.
    expect(admit(test, at('admin', T0))).toBe(401)
    expect(test.logged).toContain('workain-identity: refused a request (no-longer-a-member)')
    expect(admit(test, at('member', T0, boris))).toBe('3:8:member')
    await checks()
    expect(test.ended).toHaveLength(1)
    // Added again: harness-control signs for them once more, whatever the Host's list still says.
    clock(T0 + 40)
    expect(admit(test, at('member', T0 + 40))).toBe('3:7:member')
    await checks()
    expect(test.ended).toHaveLength(1)
  })

  it('ends an admin who became a member, and admits their old assertion as a member', async () => {
    const files = home()
    const test = await host(files.dir, CHECK)
    admit(test, at('admin', T0))
    clock(T0 + 30)
    publish(files, { 7: 'member' }, T0 + 30)
    await vi.waitFor(() => { expect(test.ended).toEqual([{ peerKey: '3:7:admin', transfers: 'end' }]) })
    expect(admit(test, at('admin', T0))).toBe('3:7:member')
    expect(test.identity.currentRole({ tenantId: '3', subjectId: '7' })).toBe('tenant-member')
    await checks()
    expect(test.ended).toHaveLength(1)
  })

  it('never raises a role: a new admin stays a member until an assertion says otherwise', async () => {
    const files = home()
    const test = await host(files.dir, CHECK)
    admit(test, at('member', T0))
    clock(T0 + 30)
    publish(files, { 7: 'admin' }, T0 + 30)
    await checks()
    expect(test.ended).toEqual([])
    expect(admit(test, at('member', T0))).toBe('3:7:member')
    expect(admit(test, at('admin', T0 + 30))).toBe('3:7:admin')
    expect(test.ended).toEqual([{ peerKey: '3:7:member', transfers: 'end' }])
  })

  it('treats a role this build does not know as no access, and still reads the rest of the list', async () => {
    const files = home()
    const test = await host(files.dir, CHECK)
    admit(test, at('member', T0))
    admit(test, at('member', T0, boris))
    clock(T0 + 30)
    publish(files, { 7: 'auditor', 8: 'member' }, T0 + 30)
    await vi.waitFor(() => { expect(test.ended).toEqual([{ peerKey: '3:7:member', transfers: 'end' }]) })
  })
})

describe('somebody added a moment ago', () => {
  it('is not refused or ended by a list written before their assertion', async () => {
    const files = home()
    publish(files, { 8: 'member' }, T0 - 1)
    const test = await host(files.dir, CHECK)
    expect(admit(test, at('member', T0))).toBe('3:7:member')
    clock(T0 + 3600)
    await checks()
    expect(test.ended).toEqual([])
  })

  it('is not ended by a list put together before they were added and written just after, once the next one names them', async () => {
    const files = home()
    const test = await host(files.dir, CHECK)
    admit(test, at('member', T0))
    clock(T0 + 1)
    publish(files, { 8: 'member' }, T0 + 1)
    await checks()
    expect(test.ended).toEqual([])
    expect(admit(test, at('member', T0))).toBe('3:7:member')
    clock(T0 + 4)
    publish(files, { 7: 'member', 8: 'member' }, T0 + 4)
    clock(T0 + 60)
    await checks()
    expect(test.ended).toEqual([])
  })

  it('is ended when such a list stands for 5 seconds', async () => {
    const files = home()
    const test = await host(files.dir, CHECK)
    admit(test, at('member', T0))
    publish(files, { 8: 'member' }, T0 + 1)
    clock(T0 + 5.9)
    await checks()
    expect(test.ended).toEqual([])
    clock(T0 + 6)
    await vi.waitFor(() => { expect(test.ended).toHaveLength(1) })
  })

  it('is ended by then also when the Host clock was set back meanwhile', async () => {
    const files = home()
    const test = await host(files.dir, { ...CHECK, membersSettleMs: 100 })
    admit(test, at('member', T0))
    publish(files, { 8: 'member' }, T0 + 0.05)
    clock(T0 - 3600)
    await vi.waitFor(() => { expect(test.ended).toHaveLength(1) })
  })
})

it('does not take an assertion for newer than the list because the clock of harness-control is ahead', async () => {
  const files = home()
  const test = await host(files.dir, CHECK)
  admit(test, at('member', T0 + 5))
  clock(T0 + 10)
  publish(files, {}, T0 + 3)
  await vi.waitFor(() => { expect(test.ended).toHaveLength(1) })
})

describe('a list that cannot be used', () => {
  const unusable = 'the last good members list stays in use'

  it.each([
    ['missing', (files: Files) => { rmSync(files.policyFile) }, 0],
    ['not JSON', (files: Files) => { replace(files, 'secret', T0 + 30) }, 2],
    ['without members', (files: Files) => { replace(files, '{"version":1,"unresolved":true}', T0 + 30) }, 1],
    ['of another version', (files: Files) => { replace(files, '{"version":2,"members":{}}', T0 + 30) }, 1],
    ['a directory', (files: Files) => { rmSync(files.policyFile); mkdirSync(files.policyFile) }, 1],
  ])('ends nobody while it is %s, and the one before still refuses a removed person', async (_case, spoil, lines) => {
    const files = home()
    publish(files, { 7: 'admin' }, T0 - 50)
    const test = await host(files.dir, CHECK)
    admit(test, at('admin', T0))
    clock(T0 + 30)
    spoil(files)
    clock(T0 + 600)
    await checks()
    expect(test.ended).toEqual([])
    expect(admit(test, at('admin', T0 + 590))).toBe('3:7:admin')
    expect(admit(test, at('member', T0 + 590, boris))).toBe('3:8:member')
    expect(test.logged.filter(line => line.includes(unusable))).toHaveLength(lines === 0 ? 0 : 1)
    expect(test.logged.join()).not.toContain('secret')
  })

  it('ends nobody when there never was one', async () => {
    const test = await host(home().dir, CHECK)
    admit(test, at('admin', T0))
    clock(T0 + 600)
    await checks()
    expect(test.ended).toEqual([])
  })
})

describe('a newer assertion with another role', () => {
  it('ends the Peer of the role before, without any list', async () => {
    const test = await host(home().dir)
    admit(test, at('admin', T0))
    expect(admit(test, at('member', T0 + 1))).toBe('3:7:member')
    expect(test.ended).toEqual([{ peerKey: '3:7:admin', transfers: 'end' }])
    // An older one that arrives late neither brings the role back nor ends the new Peer.
    expect(admit(test, at('admin', T0))).toBe('3:7:member')
    expect(test.ended).toHaveLength(1)
  })
})

describe('the maximum without a new assertion', () => {
  it('ends an unconfirmed Peer, lets transfers finish, and admits the person again', async () => {
    const test = await host(home().dir, { ...CHECK, maxUnconfirmedMs: 150 })
    admit(test, at('member', T0))
    await new Promise((resolve) => { setTimeout(resolve, 80) })
    admit(test, at('member', T0, boris))
    await vi.waitFor(() => { expect(test.ended[0]).toEqual({ peerKey: '3:7:member', transfers: 'finish' }) })
    expect(admit(test, at('member', T0))).toBe('3:7:member')
    await vi.waitFor(() => { expect(test.ended.map(peer => peer.peerKey)).toEqual(['3:7:member', '3:8:member', '3:7:member']) })
  })

  it('is 15 minutes, counted from the last assertion', async () => {
    const elapsed = vi.spyOn(performance, 'now').mockReturnValue(0)
    const test = await host(home().dir, CHECK)
    const minute = 60_000
    admit(test, at('member', T0))
    elapsed.mockReturnValue(10 * minute)
    admit(test, at('member', T0))
    elapsed.mockReturnValue(25 * minute - 1)
    await checks()
    expect(test.ended).toEqual([])
    elapsed.mockReturnValue(25 * minute)
    await vi.waitFor(() => { expect(test.ended).toHaveLength(1) })
  })
})

describe('an ephemeral assertion', () => {
  it('is admitted whatever the list says, and only the maximum ends its Peer', async () => {
    const elapsed = vi.spyOn(performance, 'now').mockReturnValue(0)
    const files = home()
    publish(files, {}, T0 + 1)
    clock(T0 + 30)
    const test = await host(files.dir, CHECK)
    expect(admit(test, at('admin', T0, { ephemeral: true }))).toBe('3:7:admin')
    expect(admit(test, at('admin', T0, { ephemeral: true }))).toBe('3:7:admin')
    await checks()
    expect(test.ended).toEqual([])
    elapsed.mockReturnValue(15 * 60_000)
    await vi.waitFor(() => { expect(test.ended).toEqual([{ peerKey: '3:7:admin', transfers: 'finish' }]) })
  })

  it('does not keep the Peer of a person who is known', async () => {
    const files = home()
    const elapsed = vi.spyOn(performance, 'now').mockReturnValue(0)
    const test = await host(files.dir, CHECK)
    admit(test, at('admin', T0, { ephemeral: true }))
    admit(test, at('admin', T0))
    elapsed.mockReturnValue(14 * 60_000)
    clock(T0 + 30)
    admit(test, at('admin', T0 + 30, { ephemeral: true }))
    publish(files, {}, T0 + 20)
    await vi.waitFor(() => { expect(test.ended).toEqual([{ peerKey: '3:7:admin', transfers: 'end' }]) })
  })
})
