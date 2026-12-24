/** The decision about a new Session's directory: who is asked, when, and what each answer does. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { admitSessionDirectory } from '../src/directory-admission.ts'
import type { SessionDirectoryDecision } from '../src/types.ts'

const TARGET = { cwd: '/work/new', defaultCwd: '/work/default' }
let base: string
const contexts: Context[] = []
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'dsh-directory-admission-')) })
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.useRealTimers()
  rmSync(base, { recursive: true, force: true })
})

function context(): Context {
  const ctx = new Context()
  contexts.push(ctx)
  return ctx
}

/** The production command and Agent controllers; `agents.create` ends each creation after the directory was made. */
function commands(ctx: Context) {
  const created = vi.fn(async ({ sessionId }: { readonly sessionId: SessionId }) =>
    ({ agent: { id: sessionId, session: { id: sessionId } } as unknown as Agent }))
  ctx.provide('agents', { create: created, get: () => undefined } as never)
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'fixture', model: 'fixture' }) } as never)
  ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [], archivedSessionIds: [] } as never)
  const agents = new ApiSessionAgentController(ctx)
  vi.spyOn(agents, 'composeAgent').mockResolvedValue({ setup: () => {} })
  vi.spyOn(agents, 'presetForSession').mockReturnValue(undefined)
  return { created, controller: new SessionCommandController(ctx, agents, join(base, 'default')) }
}

describe('session.create', () => {
  it('creates the directory and the Session when no policy is mounted', async () => {
    const { controller, created } = commands(context())
    await controller.create({ cwd: join(base, 'new/deep') })
    expect(created).toHaveBeenCalledOnce()
    expect(existsSync(join(base, 'new/deep'))).toBe(true)
  })

  it('names the resolved directory and the default one to the policy', async () => {
    const ctx = context()
    const asked = vi.fn(async (): Promise<SessionDirectoryDecision> => 'admit')
    ctx.on('api-session/admit-directory', target => asked(...[target] as unknown as []))
    const { controller } = commands(ctx)
    await controller.create({})
    await controller.create({ cwd: join(base, 'new') })
    expect(asked.mock.calls).toEqual([
      [{ cwd: join(base, 'default'), defaultCwd: join(base, 'default') }],
      [{ cwd: join(base, 'new'), defaultCwd: join(base, 'default') }],
    ])
  })

  it.each([
    ['refuses', () => Promise.resolve('refuse' as const), 'session/directory-refused'],
    ['throws', () => { throw new Error('broken') }, 'gateway/internal'],
    ['rejects', () => Promise.reject(new Error('broken')), 'gateway/internal'],
  ] as const)('makes neither the directory nor the Session when the policy %s', async (_name, answer, code) => {
    const ctx = context()
    ctx.on('api-session/admit-directory', answer)
    const { controller, created } = commands(ctx)
    await expect(controller.create({ cwd: join(base, 'new/deep') })).rejects.toMatchObject({ code })
    expect(created).not.toHaveBeenCalled()
    expect(existsSync(join(base, 'new'))).toBe(false)
  })
})

describe('a Host launched for tenants', () => {
  it('refuses without an answer, and tells it from a refusal', async () => {
    const ctx = context()
    await expect(admitSessionDirectory(ctx, TARGET, { tenantHost: true })).rejects.toMatchObject({
      code: 'session/directory-refused', details: { reason: 'undecided' },
    })
    ctx.on('api-session/admit-directory', (_target, next) => next())
    await expect(admitSessionDirectory(ctx, TARGET, { tenantHost: true })).rejects.toMatchObject({ details: { reason: 'undecided' } })
    await expect(admitSessionDirectory(ctx, TARGET, { tenantHost: false })).resolves.toBeUndefined()
  })

  it('asks again once the plugins have started', async () => {
    const ctx = context()
    const started = Promise.withResolvers<undefined>()
    ctx.provide('loader', { await: () => started.promise } as never)
    const admitted = admitSessionDirectory(ctx, TARGET, { tenantHost: true })
    ctx.on('api-session/admit-directory', () => Promise.resolve('admit'))
    started.resolve(undefined)
    await expect(admitted).resolves.toBeUndefined()
  })

  it('stops waiting at the limit', async () => {
    const ctx = context()
    ctx.provide('loader', { await: () => new Promise<void>(() => {}) } as never)
    await expect(admitSessionDirectory(ctx, TARGET, { tenantHost: true, waitMs: 10 })).rejects.toMatchObject({ details: { reason: 'undecided' } })
  })
})
