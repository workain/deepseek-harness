/**
 * Full access on a Host launched for an organization with a list of people who may turn it on (harness-control#3191).
 * Both launch variables are set before any import below is evaluated, which is when they are latched.
 * `organization-host.spec.ts` runs without the list and pins that nobody has the mode there.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const LIST = vi.hoisted(() => {
  const path = `/tmp/dsh-full-access-list-${process.pid}.json`
  process.env.WORKAIN_TENANT_ADMISSION = '1'
  process.env.WORKAIN_FULL_ACCESS_LIST = path
  return path
})

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import Commands from '@deepseek-ai/dsh-commands'
import type { FullAccessGrant, FullAccessStart } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import PermissionPresetService, { AUTO_PRESET, type Config } from '@deepseek-ai/dsh-permission-presets'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'

const FULL = 'danger-full-access'
const SHIPPED = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  [FULL]: { sandbox: FULL, approval: 'never' },
} satisfies Config['presets']
const WARNING = { en: 'Careful.', ru: 'Осторожно.' }

/** Replace the list in one step, as the control plane does. */
function writeList(content: unknown): void {
  writeFileSync(`${LIST}.tmp`, typeof content === 'string' ? content : JSON.stringify(content))
  renameSync(`${LIST}.tmp`, LIST)
}
const listed = (...people: string[]) => ({ version: 1, members: {}, fullAccess: { people, warning: WARNING } })

beforeEach(() => { writeList(listed('1')) })
afterAll(() => { rmSync(LIST, { force: true }) })

const tenant = (subjectId: string, roles = ['tenant-admin']) => ({ kind: 'tenant', tenantId: '9', subjectId, roles, displayName: `person ${subjectId}` })
const LISTED = tenant('1')

type Asked = { grant: FullAccessGrant; start: FullAccessStart }

interface Fixture {
  ctx: Context
  asked: Asked[]
  /** What the control plane answers next. */
  answer: { value: boolean | Promise<boolean> }
  run(agent: Agent, name: string, principal?: object): Promise<{ kind: string; text?: string }>
}

async function host(options: { root?: string; authority?: boolean; defaultPreset?: string; savedDefault?: string } = {}): Promise<Fixture> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  if (options.root !== undefined) await ctx.plugin(JsonlSessionPersistence, { root: options.root })
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(Commands)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write' })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  const refuse = () => { throw new Error('these tests do not run commands') }
  ctx.provide('shell', { sandboxMode: ctx.sandboxPolicy.defaultMode, resolve: refuse, run: refuse, start: refuse } as never)
  const asked: Asked[] = []
  const answer: Fixture['answer'] = { value: true }
  if (options.authority !== false) {
    ctx.provide('fullAccessAuthority', {
      request: (grant, start) => {
        asked.push({ grant, start })
        return Promise.resolve(answer.value)
      },
    })
  }
  const config = { presets: SHIPPED, ...options.defaultPreset === undefined ? {} : { defaultPreset: options.defaultPreset } }
  if (options.savedDefault === undefined) {
    await ctx.plugin(PermissionPresetService, config)
  } else {
    // The owner changes the setting while the Host runs.
    await (await liveConfig(ctx, PermissionPresetService, config)).update({ ...config, defaultPreset: options.savedDefault })
  }
  return {
    ctx, asked, answer,
    async run(agent, name, principal) {
      const caller = principal === undefined ? ctx : ctx.extend({ invocation: { peer: { principal } } } as never)
      const execution = await caller.commands.execute(agent, `/permission ${name}`, [], new AbortController().signal)
      return execution!.result
    },
  }
}

const modeOf = (ctx: Context, session: Session) => ctx.sandboxPolicy.resolve({ session }).mode
const facts = (session: Session) => session.snapshotEvents().filter(event => /^(permission|sandbox|approval)\//.test(event.type))
const created = async ({ ctx }: Fixture, id: string, more: object = {}) =>
  (await ctx.agents.create({ sessionId: SessionId(id), ...more })).agent
const optionsFor = (ctx: Context, principal?: object) =>
  (principal === undefined ? ctx : ctx.extend({ invocation: { peer: { principal } } } as never)).permissionPresets.catalog()
const catalogNames = (ctx: Context, principal?: object) => optionsFor(ctx, principal).options.map(option => option.value)

describe('a listed person', () => {
  it('is offered the mode with the warning of the control plane, never as a default', async () => {
    const { ctx } = await host()
    const catalog = optionsFor(ctx, LISTED)
    expect(catalog.options.map(option => option.value)).toEqual(['read-only', 'workspace-write', FULL])
    expect(catalog.options.at(-1)).toMatchObject({ value: FULL, warning: WARNING })
    expect(catalog.defaultOptions.map(option => option.value)).toEqual(['read-only', 'workspace-write'])
  })

  it('turns it on for one session, after the control plane recorded it, and the log names person and session', async () => {
    const fixture = await host()
    const { ctx, asked } = fixture
    const agent = await created(fixture, 'on')
    const other = await created(fixture, 'other')
    expect(await fixture.run(agent, FULL, LISTED)).toEqual({ kind: 'success', text: `preset ${FULL}` })
    const grant = { subjectId: '1', displayName: 'person 1', sessionId: 'on' }
    expect(asked).toEqual([{ grant, start: { kind: 'turned-on' } }])
    expect(modeOf(ctx, agent.session)).toBe(FULL)
    expect(ctx.sandboxPolicy.resolve({ session: agent.session, mode: FULL }).mode).toBe(FULL)
    expect(ctx.permissionPresets.current(agent.session)).toBe(FULL)
    expect(facts(agent.session).slice(-3).map(event => event.data)).toEqual([
      { preset: FULL }, { mode: FULL, grant }, expect.objectContaining({ policy: 'never' }),
    ])
    expect(modeOf(ctx, other.session)).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: other.session, mode: FULL }).mode).toBe('workspace-write')
  })

  it('asks for a new record each time it is turned on, and turning it off ends it', async () => {
    const fixture = await host()
    const agent = await created(fixture, 'twice')
    await fixture.run(agent, FULL, LISTED)
    await fixture.run(agent, 'workspace-write', LISTED)
    expect(modeOf(fixture.ctx, agent.session)).toBe('workspace-write')
    // What a plugin copies back into the log grants nothing.
    agent.session.append('sandbox/mode', { mode: FULL, grant: fixture.asked[0]!.grant })
    expect(modeOf(fixture.ctx, agent.session)).toBe('workspace-write')
    await fixture.run(agent, FULL, LISTED)
    expect(modeOf(fixture.ctx, agent.session)).toBe(FULL)
    expect(fixture.asked).toHaveLength(2)
  })
})

describe('without a record there is no full access', () => {
  it.each(['a no', 'no authority'])('refuses on %s and changes nothing', async (reason) => {
    const fixture = await host({ authority: reason !== 'no authority' })
    fixture.answer.value = false
    const agent = await created(fixture, 'unrecorded')
    const before = facts(agent.session).length
    expect(await fixture.run(agent, FULL, LISTED)).toMatchObject({ kind: 'error', text: expect.stringContaining('did not confirm') as string })
    expect(facts(agent.session)).toHaveLength(before)
    expect(modeOf(fixture.ctx, agent.session)).toBe('workspace-write')
  })

  it('refuses when the person leaves the list while the question is open', async () => {
    const fixture = await host()
    const agent = await created(fixture, 'left')
    const { promise, resolve } = Promise.withResolvers<boolean>()
    fixture.answer.value = promise
    const result = fixture.run(agent, FULL, LISTED)
    await vi.waitFor(() => { expect(fixture.asked).toHaveLength(1) })
    expect(modeOf(fixture.ctx, agent.session)).toBe('workspace-write')
    writeList(listed())
    resolve(true)
    expect((await result).kind).toBe('error')
    expect(modeOf(fixture.ctx, agent.session)).toBe('workspace-write')
  })
})

describe('everybody else', () => {
  it.each([
    ['an organization admin', tenant('2')],
    ['a member', tenant('3', ['tenant-member'])],
    ['an admin who looks at the listed person\'s work', { kind: 'tenant-view', tenantId: '9', viewId: 'v', adminId: '1', personId: '1', subjectId: '1' }],
    ['the owner', { kind: 'owner' }],
    ['code without a caller', undefined],
  ])('%s does not see the mode and is refused, without a question', async (_name, principal) => {
    const fixture = await host()
    const agent = await created(fixture, 'refused')
    expect(catalogNames(fixture.ctx, principal)).toEqual(['read-only', 'workspace-write'])
    const before = facts(agent.session).length
    for (const name of [FULL, AUTO_PRESET]) {
      expect(await fixture.run(agent, name, principal)).toMatchObject({ kind: 'error', text: expect.stringContaining('not available') as string })
    }
    expect(() => { fixture.ctx.permissionPresets.set(agent.session, FULL) }).toThrow(/unknown preset/)
    expect(() => { setSandboxMode(agent.session, FULL) }).toThrow(/not available/)
    expect(facts(agent.session)).toHaveLength(before)
    expect(fixture.asked).toEqual([])
    expect(modeOf(fixture.ctx, agent.session)).toBe('workspace-write')
  })

  it.each([
    ['no file', undefined], ['no JSON', '{'], ['no field', { version: 1 }], ['another version', { ...listed('1'), version: 2 }],
    ['people that are no list', { version: 1, fullAccess: { people: '1' } }],
    ['one malformed id', { version: 1, fullAccess: { people: ['1', 1] } }],
    ['a malformed warning', { version: 1, fullAccess: { people: ['1'], warning: { ru: 'x' } } }],
    ['an empty list', listed()],
  ])('is everybody when the list has %s', async (_name, content) => {
    const fixture = await host()
    const agent = await created(fixture, 'nobody')
    if (content === undefined) rmSync(LIST)
    else writeList(content)
    expect(catalogNames(fixture.ctx, LISTED)).toEqual(['read-only', 'workspace-write'])
    expect((await fixture.run(agent, FULL, LISTED)).kind).toBe('error')
    expect(fixture.asked).toEqual([])
  })
})

describe('no session gets it by itself', () => {
  it('not by a saved default', async () => {
    const fixture = await host({ defaultPreset: FULL })
    expect(fixture.ctx.permissionPresets.defaultPreset).toBe('workspace-write')
    expect(modeOf(fixture.ctx, (await created(fixture, 'default')).session)).toBe('workspace-write')
  })

  it.each(['config of the Host', 'settings of the owner'])('not when a plugin creates a blank session and the default comes from the %s, at no moment', async (source) => {
    const { ctx, asked } = await host(source === 'config of the Host' ? { defaultPreset: FULL } : { savedDefault: FULL })
    const seen: string[] = []
    ctx.on('session/created', (session) => { seen.push(modeOf(ctx, session)) })
    ctx.on('session/event', (session) => { seen.push(modeOf(ctx, session)) })
    ctx.on('agent/created', ({ agent }) => { seen.push(modeOf(ctx, agent.session)) })
    const { agent } = await ctx.agents.create({ sessionId: SessionId('blank') })
    expect(seen.length).toBeGreaterThan(1)
    expect(new Set(seen)).toEqual(new Set(['workspace-write']))
    expect(facts(agent.session).map(event => event.data)).toEqual([
      { preset: 'workspace-write' }, { mode: 'workspace-write' }, { policy: 'ask' },
    ])
    expect(asked).toEqual([])
  })

  it('not by a copy', async () => {
    const fixture = await host()
    const agent = await created(fixture, 'source')
    await fixture.run(agent, FULL, LISTED)
    const events = agent.session.snapshotEvents() as SessionEvent[]
    const copy = await created(fixture, 'copy', {
      seed: buildForkSeed(events, events.at(-1)!.seq), inheritedEventCount: SessionLogOffset(events.length), meta: { isSeeded: true },
    })
    expect(modeOf(fixture.ctx, copy.session)).toBe('workspace-write')
    expect(fixture.ctx.permissionPresets.current(copy.session)).toBe('workspace-write')
    expect(fixture.asked).toHaveLength(1)
    expect(modeOf(fixture.ctx, agent.session)).toBe(FULL)
  })

  it('not by a log that names the mode without a person', async () => {
    const fixture = await host()
    const agent = await created(fixture, 'plain')
    agent.session.append('permission/preset', { preset: FULL })
    agent.session.append('sandbox/mode', { mode: FULL })
    expect(modeOf(fixture.ctx, agent.session)).toBe('workspace-write')
    await fixture.run(agent, FULL, LISTED)
    expect(modeOf(fixture.ctx, agent.session)).toBe(FULL)
  })
})

describe('when the person leaves the list', () => {
  it('the mode stops at once, and the open session is switched and says why', async () => {
    const fixture = await host()
    const { ctx } = fixture
    const agent = await created(fixture, 'removed')
    await fixture.run(agent, FULL, LISTED)
    writeList(listed('2'))
    expect(modeOf(ctx, agent.session)).toBe('workspace-write')
    // Before the switch is recorded: the log still says full access with approval `never`, which matches no preset.
    expect(ctx.permissionPresets.current(agent.session)).toBe('workspace-write')
    await vi.waitFor(() => {
      expect(facts(agent.session).map(event => event.data)).toContainEqual({ mode: 'workspace-write', fullAccessEnded: true })
    }, 5000)
    // Being listed again does not bring it back.
    writeList(listed('1'))
    expect(modeOf(ctx, agent.session)).toBe('workspace-write')
    await fixture.run(agent, 'read-only', LISTED)
    expect(facts(agent.session).filter(event => event.type === 'sandbox/mode').at(-1)!.data).toEqual({ mode: 'read-only' })
  })

  it('a session that cannot be switched does not keep the others from it', async () => {
    const fixture = await host()
    const { ctx } = fixture
    const stuck = await created(fixture, 'stuck')
    const agent = await created(fixture, 'after')
    await fixture.run(stuck, FULL, LISTED)
    await fixture.run(agent, FULL, LISTED)
    ctx.on('internal/dispatch', (_mode, name, args) => {
      if (name === 'session/event' && args[0] === stuck.session) throw new Error('refused')
    }, { global: true })
    writeList(listed('2'))
    await vi.waitFor(() => {
      expect(facts(agent.session).map(event => event.data)).toContainEqual({ mode: 'workspace-write', fullAccessEnded: true })
    }, 5000)
    expect(modeOf(ctx, stuck.session)).toBe('workspace-write')
  })
})

describe('after a restart', () => {
  async function storedWithFullAccess(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'dsh-full-access-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const fixture = await host({ root })
    const agent = await created(fixture, 'stored')
    await fixture.run(agent, FULL, LISTED)
    await fixture.ctx.fiber.dispose()
    return root
  }

  const pageOf = (ctx: Context, session: Session) =>
    ctx.sessionProjections.snapshot(session).values.permissions

  it.each([
    ['the person who turned it on', LISTED], ['somebody else', tenant('2')], ['code without a caller', undefined],
  ])('is over when %s opens the session, without a question, and the page says so', async (_name, principal) => {
    const fixture = await host({ root: await storedWithFullAccess() })
    const { ctx } = fixture
    const opener = principal === undefined ? ctx : ctx.extend({ invocation: { peer: { principal } } } as never)
    const { agent } = await opener.agents.resume({ resumeSessionId: SessionId('stored') })
    expect(modeOf(ctx, agent.session)).toBe('workspace-write')
    expect(facts(agent.session).slice(-3).map(event => event.data)).toEqual([
      { preset: 'workspace-write' }, { mode: 'workspace-write', fullAccessEnded: true }, expect.objectContaining({ policy: 'ask' }),
    ])
    expect(pageOf(ctx, agent.session)).toEqual({ currentValue: 'workspace-write', fullAccessEnded: true })
    expect(fixture.asked).toEqual([])
    // The listed person turns it on again, with a record of its own.
    await fixture.run(agent, FULL, LISTED)
    expect(modeOf(ctx, agent.session)).toBe(FULL)
    expect(pageOf(ctx, agent.session)).toEqual({ currentValue: FULL })
    expect(fixture.asked.map(({ start }) => start.kind)).toEqual(['turned-on'])
  })

  it('is over in the same process too, when the session was closed and is opened again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-full-access-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const fixture = await host({ root })
    const { ctx } = fixture
    const handle = await ctx.agents.create({ sessionId: SessionId('slept') })
    await fixture.run(handle.agent, FULL, LISTED)
    await handle.dispose()
    // While nobody has it open it shows what it will open with.
    expect(modeOf(ctx, handle.agent.session)).toBe('workspace-write')
    const { agent } = await ctx.agents.resume({ resumeSessionId: SessionId('slept') })
    expect(modeOf(ctx, agent.session)).toBe('workspace-write')
    expect(pageOf(ctx, agent.session)).toEqual({ currentValue: 'workspace-write', fullAccessEnded: true })
    expect(fixture.asked).toHaveLength(1)
  })
})

describe('a child agent', () => {
  /** What a delegation writes into the child's log before its Agent exists. */
  const delegated = (fixture: Fixture, parent: Session, id: string) => {
    const grant = fixture.ctx.sandboxPolicy.grantOf(parent)
    return fixture.ctx.agents.create({
      sessionId: SessionId(id),
      meta: { origin: 'subagent', parentSession: parent.id },
      setup: (_ctx: Context, agent: Agent) => {
        const mode = fixture.ctx.sandboxPolicy.overrideOf(parent)!
        agent.session.append('sandbox/mode', {
          mode, source: 'delegation', ...grant === undefined ? {} : { grant: { ...grant, sessionId: agent.session.id } },
        })
        agent.session.append('approval/policy', { policy: 'never', source: 'delegation' })
      },
    })
  }
  const child = async (fixture: Fixture, parent: Session, id: string) => (await delegated(fixture, parent, id)).agent

  it('gets it from its open parent with a record of its own, and loses it with the parent', async () => {
    const fixture = await host()
    const { ctx } = fixture
    const parent = await created(fixture, 'parent')
    await fixture.run(parent, FULL, LISTED)
    const one = await child(fixture, parent.session, 'child')
    expect(fixture.asked.at(-1)).toEqual({
      grant: { subjectId: '1', displayName: 'person 1', sessionId: 'child' }, start: { kind: 'child', parentSessionId: 'parent' },
    })
    expect(modeOf(ctx, one.session)).toBe(FULL)
    const grandchild = await child(fixture, one.session, 'grandchild')
    expect(modeOf(ctx, grandchild.session)).toBe(FULL)

    await fixture.run(parent, 'workspace-write', tenant('2'))
    expect([parent, one, grandchild].map(({ session }) => modeOf(ctx, session))).toEqual(['workspace-write', 'workspace-write', 'workspace-write'])
    expect(ctx.approval.overrideOf(one.session)).toBe('never')
  })

  it('that is opened again does not have it, also under a parent that has it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-full-access-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const fixture = await host({ root })
    const { ctx } = fixture
    const parent = await created(fixture, 'parent')
    await fixture.run(parent, FULL, LISTED)
    const handle = await delegated(fixture, parent.session, 'child')
    expect(modeOf(ctx, handle.agent.session)).toBe(FULL)
    await handle.dispose()
    const { agent } = await ctx.agents.resume({ resumeSessionId: SessionId('child') })
    expect(modeOf(ctx, parent.session)).toBe(FULL)
    expect(modeOf(ctx, agent.session)).toBe('workspace-write')
    expect(ctx.approval.overrideOf(agent.session)).toBe('never')
    expect(fixture.asked.map(({ start }) => start.kind)).toEqual(['turned-on', 'child'])
  })

  it('keeps it when the yes takes longer than the check of lost grants', async () => {
    const fixture = await host()
    const { ctx } = fixture
    const parent = await created(fixture, 'parent')
    const other = await created(fixture, 'other')
    await fixture.run(parent, FULL, LISTED)
    const { promise, resolve } = Promise.withResolvers<boolean>()
    fixture.answer.value = promise
    const starting = child(fixture, parent.session, 'child')
    await vi.waitFor(() => { expect(fixture.asked).toHaveLength(2) })
    // Both ways the check runs: with a switch in another session, and once a second.
    await fixture.run(other, 'read-only', LISTED)
    await new Promise(done => setTimeout(done, 1500))
    const open = ctx.agents.get(SessionId('child'))!
    expect(modeOf(ctx, open.session)).toBe('workspace-write')
    resolve(true)
    const one = await starting
    expect(modeOf(ctx, one.session)).toBe(FULL)
    expect(facts(one.session).some(event => 'fullAccessEnded' in (event.data as object))).toBe(false)
  })

  it('starts in the workspace when its record is refused', async () => {
    const fixture = await host()
    const parent = await created(fixture, 'parent')
    await fixture.run(parent, FULL, LISTED)
    fixture.answer.value = false
    expect(modeOf(fixture.ctx, (await child(fixture, parent.session, 'child')).session)).toBe('workspace-write')
    expect(modeOf(fixture.ctx, parent.session)).toBe(FULL)
  })

  it('of a parent without it has none and cannot be given more by the listed person', async () => {
    const fixture = await host()
    const parent = await created(fixture, 'parent')
    const one = await child(fixture, parent.session, 'child')
    expect(modeOf(fixture.ctx, one.session)).toBe('workspace-write')
    expect(await fixture.run(one, FULL, LISTED)).toMatchObject({ kind: 'error', text: expect.stringContaining('than its parent') as string })
    expect(fixture.asked).toEqual([])
  })
})
