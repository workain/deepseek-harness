/**
 * A Host launched for an organization has no session with full access (harness-control#2908). This process is launched
 * with the marker: it is set before any import below is evaluated, which is when it is latched. The other specs of this
 * package run without it and pin the single-owner Host.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

vi.hoisted(() => { process.env.WORKAIN_TENANT_ADMISSION = '1' })

import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import Commands from '@deepseek-ai/dsh-commands'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import PermissionPresetService, { AUTO_PRESET, CUSTOM_PRESET, type Config } from '@deepseek-ai/dsh-permission-presets'

/** The table of the shipped bundle. */
const SHIPPED = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
} satisfies Config['presets']

/** The Host as the shipped bundle composes it for one launch mode. */
async function host(options: {
  launchMode?: SandboxMode
  presets?: Config['presets']
  defaultPreset?: string
  /** Folder of stored sessions; without it nothing is stored. */
  root?: string
} = {}): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const mode = options.launchMode ?? 'workspace-write'
  await mountAgentLoopTestDependencies(ctx)
  if (options.root !== undefined) await ctx.plugin(JsonlSessionPersistence, { root: options.root })
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(Commands)
  await ctx.plugin(SandboxPolicyService, { mode })
  await ctx.plugin(ApprovalService, { policy: mode === 'danger-full-access' ? 'never' : 'ask' })
  const refuse = () => { throw new Error('these tests do not run commands') }
  ctx.provide('shell', { sandboxMode: ctx.sandboxPolicy.defaultMode, resolve: refuse, run: refuse, start: refuse } as never)
  await ctx.plugin(PermissionPresetService, {
    presets: options.presets ?? SHIPPED,
    ...options.defaultPreset === undefined ? {} : { defaultPreset: options.defaultPreset },
  })
  return ctx
}

/** The log of a session as an earlier build left it. */
function stored(preset: string | undefined, sandbox: SandboxMode | undefined, approval: ApprovalPolicy | undefined): SessionEvent[] {
  const session = Session.create(SessionId('stored-source'))
  if (preset !== undefined) session.append('permission/preset', { preset })
  if (sandbox !== undefined) session.append('sandbox/mode', { mode: sandbox })
  if (approval !== undefined) session.append('approval/policy', { policy: approval })
  return session.snapshotEvents() as SessionEvent[]
}

const modeOf = (ctx: Context, session: Session) => ctx.sandboxPolicy.resolve({ session }).mode

/** What a session wrote after its stored part. */
const written = (session: Session, seed: readonly unknown[]) => session.snapshotEvents().slice(seed.length)
  .filter(event => event.type !== 'session/end-seed')
  .map(event => [event.type, event.data])

describe('a Host launched for an organization', () => {
  it('offers no preset with full access, whatever its name', async () => {
    const ctx = await host({ presets: { ...SHIPPED, everything: { sandbox: 'danger-full-access', approval: 'ask' } } })
    expect(ctx.permissionPresets.names).toEqual(['read-only', 'workspace-write'])
    const { options, defaultOptions, defaultPreset } = ctx.permissionPresets.catalog()
    expect(options.map(option => option.value)).toEqual(['read-only', 'workspace-write'])
    expect(defaultOptions.map(option => option.value)).toEqual(['read-only', 'workspace-write'])
    expect(defaultPreset).toBe('workspace-write')
    expect(() => ctx.permissionPresets.resolve('everything')).toThrow(/unknown preset/)
  })

  it.each(['danger-full-access', 'everything', AUTO_PRESET])('refuses %s by command and by call, and records nothing', async (name) => {
    const ctx = await host({ presets: { ...SHIPPED, everything: { sandbox: 'danger-full-access', approval: 'ask' } } })
    ctx.permissionPresets.registerAuto(() => {})
    const { agent } = await ctx.agents.create({ sessionId: SessionId('refused') })
    const permissions = () => agent.session.snapshotEvents().filter(event => /^(permission|sandbox|approval)\//.test(event.type)).length
    const before = permissions()
    const execution = await ctx.commands.execute(agent, `/permission ${name}`, [], new AbortController().signal)
    expect(execution?.result).toMatchObject({ kind: 'error', text: expect.stringContaining('not available on a Host that belongs to an organization') as string })
    expect(() => { ctx.permissionPresets.set(agent.session, name) }).toThrow(/unknown preset/)
    expect(permissions()).toBe(before)
    expect(modeOf(ctx, agent.session)).toBe('workspace-write')
  })

  it('still switches between the presets it has', async () => {
    const ctx = await host()
    const { agent } = await ctx.agents.create({ sessionId: SessionId('switched') })
    const execution = await ctx.commands.execute(agent, '/permission read-only', [], new AbortController().signal)
    expect(execution?.result.kind).toBe('success')
    expect(modeOf(ctx, agent.session)).toBe('read-only')
  })

  it.each(['danger-full-access', AUTO_PRESET])('replaces the saved default %s for new sessions instead of failing', async (defaultPreset) => {
    const ctx = await host({ defaultPreset })
    expect(ctx.permissionPresets.defaultPreset).toBe('workspace-write')
    const { agent } = await ctx.agents.create({ sessionId: SessionId('new-session') })
    expect(written(agent.session, [])).toEqual([
      ['permission/preset', { preset: 'workspace-write' }],
      ['sandbox/mode', { mode: 'workspace-write' }],
      ['approval/policy', { policy: 'ask' }],
    ])
  })

  it('keeps a narrower saved default, and still refuses to load with an unknown one', async () => {
    expect((await host({ defaultPreset: 'read-only' })).permissionPresets.defaultPreset).toBe('read-only')
    await expect(host({ defaultPreset: 'missing' })).rejects.toThrow(/unknown preset/)
  })

  it('starts new sessions in the workspace when it was launched with full access', async () => {
    const ctx = await host({ launchMode: 'danger-full-access' })
    expect(ctx.permissionPresets.defaultPreset).toBe('workspace-write')
    const { agent } = await ctx.agents.create({ sessionId: SessionId('launched-wide') })
    expect(modeOf(ctx, agent.session)).toBe('workspace-write')
    expect(ctx.permissionPresets.current(agent.session)).toBe('workspace-write')
  })

  it('opens an Auto session without its plugin, and publishes no Auto when the plugin is there', async () => {
    const ctx = await host()
    const seed = stored(AUTO_PRESET, 'danger-full-access', 'ask')
    const { agent } = await ctx.agents.create({ sessionId: SessionId('auto-without-plugin'), seed })
    expect(ctx.permissionPresets.current(agent.session)).toBe('workspace-write')

    const admit = vi.fn()
    const changed = vi.fn()
    ctx.on('permission-presets/catalog-changed', changed)
    const dispose = ctx.permissionPresets.registerAuto(admit)
    expect(ctx.permissionPresets.names).not.toContain(AUTO_PRESET)
    expect((await ctx.agents.create({ sessionId: SessionId('auto-with-plugin'), seed })).agent.session.snapshotEvents().length).toBeGreaterThan(seed.length)
    await dispose()
    expect(admit).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
  })

  it.each([
    ['full access', 'danger-full-access', 'never'],
    ['Auto', AUTO_PRESET, 'ask'],
    ['a mode without a preset', undefined, 'never'],
  ] as const)('narrows a session stored with %s when it opens, once', async (_name, preset, approval) => {
    const ctx = await host()
    const seed = stored(preset, 'danger-full-access', approval)
    const opened = (await ctx.agents.create({ sessionId: SessionId('opened'), seed })).agent.session
    expect(written(opened, seed)).toEqual([
      ['permission/preset', { preset: 'workspace-write' }],
      ['sandbox/mode', { mode: 'workspace-write' }],
      ...approval === 'ask' ? [] : [['approval/policy', { policy: 'ask' }]],
    ])
    expect(ctx.permissionPresets.current(opened)).toBe('workspace-write')

    // A copy of it, or its next start, finds nothing left to change.
    const again = opened.snapshotEvents() as SessionEvent[]
    const reopened = (await ctx.agents.create({ sessionId: SessionId('reopened'), seed: again })).agent.session
    expect(written(reopened, again)).toEqual([])
  })

  it('narrows a child agent and keeps it from asking', async () => {
    const ctx = await host()
    const seed = stored('danger-full-access', 'danger-full-access', 'never')
    const child = (await ctx.agents.create({ sessionId: SessionId('child'), seed, meta: { origin: 'subagent' } })).agent.session
    expect(modeOf(ctx, child)).toBe('workspace-write')
    expect(ctx.approval.overrideOf(child)).toBe('never')
  })

  it.each(['danger-full-access', AUTO_PRESET])('opens, and does not widen, a session that was narrowed below its preset %s', async (preset) => {
    const ctx = await host()
    const seed = stored(preset, 'read-only', 'never')
    const session = (await ctx.agents.create({ sessionId: SessionId('narrower'), seed })).agent.session
    expect(modeOf(ctx, session)).toBe('read-only')
    expect(written(session, seed)).toEqual([])
    expect(ctx.permissionPresets.current(session)).toBe(CUSTOM_PRESET)
  })

  it('shows and applies no full access that a plugin writes straight into the log', async () => {
    const ctx = await host()
    const { agent } = await ctx.agents.create({ sessionId: SessionId('written-directly') })
    agent.session.append('permission/preset', { preset: 'danger-full-access' })
    agent.session.append('sandbox/mode', { mode: 'danger-full-access' })
    expect(modeOf(ctx, agent.session)).toBe('workspace-write')
    expect(ctx.permissionPresets.current(agent.session)).toBe('workspace-write')
  })

  it('never asks in a narrowed session when no preset with the workspace mode exists', async () => {
    const ctx = await host({
      launchMode: 'read-only',
      presets: { 'read-only': SHIPPED['read-only'], 'danger-full-access': SHIPPED['danger-full-access'] },
    })
    const seed = stored('danger-full-access', 'danger-full-access', 'ask')
    const session = (await ctx.agents.create({ sessionId: SessionId('no-workspace-preset'), seed })).agent.session
    expect(modeOf(ctx, session)).toBe('workspace-write')
    expect(ctx.approval.overrideOf(session)).toBe('never')
  })
})

describe('sessions an earlier build stored with full access, opened again on an organization Host', () => {
  const PARENT = SessionId('stored-parent')
  const CHILD = SessionId('stored-child')
  const FORKED_CHILD = SessionId('stored-forked-child')
  const COPY = SessionId('stored-copy')

  async function store(ctx: Context, id: SessionId, events: readonly SessionEvent[], options: { origin?: 'subagent'; inherited?: number } = {}): Promise<void> {
    const { origin, inherited } = options
    const meta = origin === undefined ? {} : { origin }
    const { header } = ctx.sessions.prepare(id, inherited === undefined
      ? { meta }
      : { seed: events, inheritedEventCount: SessionLogOffset(inherited), meta: { ...meta, isSeeded: true } })
    const handle = await ctx.sessionPersistence.create(header,
      inherited === undefined ? undefined : { inheritedEventCount: SessionLogOffset(inherited) })
    await handle.append(events)
    await handle.close()
  }

  /** What `applyActivationOverrides` appended for a child of a parent with full access. */
  function delegated(session: Session): readonly SessionEvent[] {
    session.append('sandbox/mode', { mode: 'danger-full-access', source: 'delegation' })
    session.append('approval/policy', { policy: 'never', source: 'delegation' })
    session.append('permission/preset', { preset: 'danger-full-access' })
    return session.snapshotEvents()
  }

  async function storedFamily(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'dsh-organization-host-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const ctx = await host({ root })
    const parent = stored('danger-full-access', 'danger-full-access', 'never')
    const copied = buildForkSeed(parent, parent.at(-1)!.seq)
    await store(ctx, PARENT, parent)
    await store(ctx, CHILD, delegated(Session.create(CHILD)), { origin: 'subagent' })
    const forked = Session.create(FORKED_CHILD, copied)
    await store(ctx, FORKED_CHILD, delegated(forked), { origin: 'subagent', inherited: parent.length })
    await store(ctx, COPY, copied, { inherited: parent.length })
    await ctx.fiber.dispose()
    return root
  }

  async function read(ctx: Context, id: SessionId): Promise<readonly SessionEvent[]> {
    const handle = await ctx.sessionPersistence.open(id, 'read')
    try { return (await handle.read()).events } finally { await handle.close() }
  }

  const permissions = (events: readonly SessionEvent[]) => events
    .filter(event => /^(permission|sandbox|approval)\//.test(event.type)).map(event => [event.type, event.data])

  it.each([
    ['the parent', PARENT, 'ask', 'workspace-write'],
    ['a copy that took the mode over', COPY, 'ask', 'workspace-write'],
    ['a child agent', CHILD, 'never', CUSTOM_PRESET],
    ['a child agent started with a copied history', FORKED_CHILD, 'never', CUSTOM_PRESET],
  ] as const)('narrows %s once and stores it', async (_name, id, approval, shown) => {
    const root = await storedFamily()
    const first = await host({ root })
    const before = permissions(await read(first, id))
    expect(before).toContainEqual(['sandbox/mode', expect.objectContaining({ mode: 'danger-full-access' })])
    const { agent } = await first.agents.resume({ resumeSessionId: id })
    expect(modeOf(first, agent.session)).toBe('workspace-write')
    expect(first.approval.overrideOf(agent.session)).toBe(approval)
    expect(first.permissionPresets.current(agent.session)).toBe(shown)
    await first.fiber.dispose()

    const second = await host({ root })
    const narrowed = permissions(await read(second, id))
    expect(narrowed).toEqual([
      ...before,
      ['permission/preset', { preset: 'workspace-write' }],
      ['sandbox/mode', { mode: 'workspace-write' }],
      ...approval === 'ask' ? [['approval/policy', { policy: 'ask' }]] : [],
    ])
    await second.agents.resume({ resumeSessionId: id })
    await second.fiber.dispose()
    const third = await host({ root })
    expect(permissions(await read(third, id))).toEqual(narrowed)
  })

  it('narrows the parent and its children when all of them are open together', async () => {
    const ctx = await host({ root: await storedFamily() })
    for (const id of [PARENT, CHILD, FORKED_CHILD]) await ctx.agents.resume({ resumeSessionId: id })
    expect([PARENT, CHILD, FORKED_CHILD].map(id => modeOf(ctx, ctx.sessions.get(id)!)))
      .toEqual(['workspace-write', 'workspace-write', 'workspace-write'])
  })

  it('narrows a copy made of a parent that was not opened yet', async () => {
    const ctx = await host({ root: await storedFamily() })
    const source = await read(ctx, PARENT)
    const { agent } = await ctx.agents.create({
      sessionId: SessionId('new-copy'),
      seed: buildForkSeed(source, source.at(-1)!.seq),
      inheritedEventCount: SessionLogOffset(source.length),
      meta: { isSeeded: true },
    })
    expect(modeOf(ctx, agent.session)).toBe('workspace-write')
    expect(ctx.approval.overrideOf(agent.session)).toBe('ask')
    expect(ctx.permissionPresets.current(agent.session)).toBe('workspace-write')
  })

  it.each([PARENT, COPY, CHILD])('shows the workspace mode for %s while it is only read, and writes nothing', async (id) => {
    const ctx = await host({ root: await storedFamily() })
    const events = await read(ctx, id)
    const header = ctx.sessions.prepare(id).header
    const { snapshot } = ctx.sessionProjections.restore({}, events, SessionLogOffset(0), header, SessionLogOffset(0))
    expect(snapshot.values.permissions).toEqual({ currentValue: 'workspace-write' })
    expect(await read(ctx, id)).toEqual(events)
  })
})
