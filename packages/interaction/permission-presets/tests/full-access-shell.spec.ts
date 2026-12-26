/**
 * Persistent shells and full access on a Host with a list of people who may turn it on (harness-control#3191): real
 * shells behind the persistent `bash` tool. `CONFINED` stands for the sandbox: only a confined shell has it.
 */
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const LIST = vi.hoisted(() => {
  const path = `/tmp/dsh-full-access-shell-${process.pid}.json`
  process.env.WORKAIN_TENANT_ADMISSION = '1'
  process.env.WORKAIN_FULL_ACCESS_LIST = path
  return path
})

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import Commands from '@deepseek-ai/dsh-commands'
import SandboxProvider from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import TerminalSessionService from '../../../terminal/terminal/src/index.ts'
import * as TerminalBash from '../../../terminal/terminal-bash/src/index.ts'
import LocalSubprocessRuntime from '../../../subprocess/subprocess-local/src/index.ts'
import * as ToolBashPersistent from '../../../shell/tool-bash-persistent/src/index.ts'
import { executeToolFixture } from '../../../test-support/tool-testkit/src/index.ts'

const FULL = 'danger-full-access'
const LISTED = { kind: 'tenant', tenantId: '9', subjectId: '1', roles: ['tenant-admin'], displayName: 'person 1' }

function writeList(...people: string[]): void {
  writeFileSync(`${LIST}.tmp`, JSON.stringify({ version: 1, members: {}, fullAccess: { people, warning: { en: 'Careful.' } } }))
  renameSync(`${LIST}.tmp`, LIST)
}
// Real shells start and stop here, and the check of lost grants runs once a second.
vi.setConfig({ testTimeout: 60_000 })
beforeEach(() => { writeList('1') })
afterAll(() => { rmSync(LIST, { force: true }) })

/** Marks what it confines. */
class MarkingSandbox extends SandboxProvider {
  async confine(argv: readonly string[]): Promise<ConfinedArgv> {
    return { argv: ['/usr/bin/env', 'CONFINED=yes', ...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
  }
}

async function host() {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-full-access-shell-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    rmSync(cwd, { recursive: true, force: true })
  })
  provideWorkingDirectoryFixture(ctx, cwd)
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(Commands)
  await ctx.plugin(MarkingSandbox)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write' })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  const refuse = () => { throw new Error('these tests use the persistent shell') }
  ctx.provide('shell', { sandboxMode: ctx.sandboxPolicy.defaultMode, resolve: refuse, run: refuse, start: refuse } as never)
  ctx.provide('fullAccessAuthority', { request: () => Promise.resolve(true) })
  await ctx.plugin(PermissionPresetService, { presets: {
    'read-only': { sandbox: 'read-only', approval: 'ask' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    [FULL]: { sandbox: FULL, approval: 'never' },
  } })
  if (ctx.get('terminals') === undefined) await ctx.plugin(TerminalSessionService)
  if (ctx.get('subprocess') === undefined) await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(TerminalBash, { pollIntervalMs: 10, exactProbeAfterMs: 20, disposeGraceMs: 300, timeoutMs: 20_000 })
  await ctx.plugin(ToolBashPersistent, { timeoutMs: 20_000 })
  // A plugin that waits for a service would leave these tests without a shell.
  expect(ctx.tools.schemas().map(tool => tool.name)).toContain('bash')

  const create = async (id: string, more: object = {}) =>
    (await ctx.agents.create({ sessionId: SessionId(id), ...more, meta: { cwd, ...(more as { meta?: object }).meta } })).agent
  let calls = 0
  return {
    ctx, create, cwd,
    async child(parent: Agent, id: string) {
      return create(id, {
        meta: { origin: 'subagent', parentSession: parent.session.id },
        setup: (_ctx: Context, agent: Agent) => {
          const grant = ctx.sandboxPolicy.grantOf(parent.session)!
          agent.session.append('sandbox/mode', { mode: FULL, source: 'delegation', grant: { ...grant, sessionId: agent.session.id } })
          agent.session.append('approval/policy', { policy: 'never', source: 'delegation' })
        },
      })
    },
    async permission(agent: Agent, name: string) {
      const caller = ctx.extend({ invocation: { peer: { principal: LISTED } } } as never)
      expect((await caller.commands.execute(agent, `/permission ${name}`, [], new AbortController().signal))!.result)
        .toEqual({ kind: 'success', text: `preset ${name}` })
    },
    async bash(agent: Agent, command: string): Promise<string> {
      const result = await executeToolFixture(ctx, {
        signal: new AbortController().signal, callId: `shell-${++calls}` as never, name: 'bash', arguments: { command }, agent,
      })
      return result.content.map(block => block.type === 'text' ? block.text : '').join('')
    },
  }
}

type Host = Awaited<ReturnType<typeof host>>
const ASK = 'echo "confined=${CONFINED:-no}"'

/** The next command never runs in the old shell; the one after it runs in a new, confined one. */
async function expectConfinedFromNowOn({ bash }: Host, agent: Agent): Promise<void> {
  const next = await bash(agent, ASK)
  expect(next).not.toContain('confined=no')
  expect(next).toContain('shell closed')
  expect(await bash(agent, ASK)).toContain('confined=yes')
}

describe('a persistent shell started with full access', () => {
  it.each(['workspace-write', 'read-only'])('closes when the person switches to %s', async (preset) => {
    const fixture = await host()
    const agent = await fixture.create('back')
    await fixture.permission(agent, FULL)
    expect(await fixture.bash(agent, ASK)).toContain('confined=no')
    await fixture.permission(agent, preset)
    expect(fixture.ctx.sandboxPolicy.resolve({ session: agent.session }).mode).toBe(preset)
    await expectConfinedFromNowOn(fixture, agent)
    expect(fixture.ctx.terminals.list(agent)).toHaveLength(1)
  })

  it('takes no command from the moment the person leaves the list, and closes with the recorded switch', async () => {
    const fixture = await host()
    const agent = await fixture.create('lost')
    await fixture.permission(agent, FULL)
    expect(await fixture.bash(agent, ASK)).toContain('confined=no')
    writeList('2')
    // At once: the check of lost grants has not run yet.
    await expectConfinedFromNowOn(fixture, agent)
  })

  it('closes by itself when the person leaves the list, also in the middle of a command', async () => {
    const fixture = await host()
    const agent = await fixture.create('running')
    await fixture.permission(agent, FULL)
    await fixture.bash(agent, ASK)
    const beat = join(fixture.cwd, 'beat')
    const running = fixture.bash(agent, `for i in $(seq 200); do date +%s%N > '${beat}'; sleep 0.1; done`)
    await vi.waitFor(() => { expect(existsSync(beat)).toBe(true) }, 8000)
    writeList('2')
    await vi.waitFor(() => { expect(fixture.ctx.terminals.list(agent)).toEqual([]) }, 8000)
    expect(await running).toMatch(/\[shell (closed|killed)/)
    // Closed means gone: nothing of the command runs any more.
    const last = readFileSync(beat, 'utf8')
    await new Promise(done => setTimeout(done, 1000))
    expect(readFileSync(beat, 'utf8')).toBe(last)
    expect(await fixture.bash(agent, ASK)).toContain('confined=yes')
  })

  it('leaves no later command of the same line behind', async () => {
    const fixture = await host()
    const agent = await fixture.create('line')
    await fixture.permission(agent, FULL)
    await fixture.bash(agent, ASK)
    const [first, beat] = ['first', 'beat'].map(name => join(fixture.cwd, name)) as [string, string]
    const beating = `nohup bash -c 'while true; do date +%s%N > "${beat}"; sleep 0.1; done'`
    const running = fixture.bash(agent, `touch '${first}'; sleep 15; ${beating}`)
    await vi.waitFor(() => { expect(existsSync(first)).toBe(true) }, 8000)
    await fixture.permission(agent, 'workspace-write')
    await vi.waitFor(() => { expect(fixture.ctx.terminals.list(agent)).toEqual([]) }, 8000)
    await running
    const last = existsSync(beat) ? readFileSync(beat, 'utf8') : undefined
    await new Promise(done => setTimeout(done, 1000))
    expect(existsSync(beat) ? readFileSync(beat, 'utf8') : undefined).toBe(last)
  })

  it('ends a job that the shell put into the background', async () => {
    const fixture = await host()
    const agent = await fixture.create('job')
    await fixture.permission(agent, FULL)
    const beat = join(fixture.cwd, 'beat')
    await fixture.bash(agent, `nohup bash -c 'while true; do date +%s%N > "${beat}"; sleep 0.1; done' >/dev/null 2>&1 &`)
    await vi.waitFor(() => { expect(existsSync(beat)).toBe(true) }, 8000)
    await fixture.permission(agent, 'workspace-write')
    await vi.waitFor(() => { expect(fixture.ctx.terminals.list(agent)).toEqual([]) }, 8000)
    const last = readFileSync(beat, 'utf8')
    await new Promise(done => setTimeout(done, 1000))
    expect(readFileSync(beat, 'utf8')).toBe(last)
  })

  it.each(['the person switches the parent back', 'the person leaves the list'])('closes in a child agent when %s', async (end) => {
    const fixture = await host()
    const parent = await fixture.create('parent')
    await fixture.permission(parent, FULL)
    const child = await fixture.child(parent, 'child')
    expect(await fixture.bash(child, ASK)).toContain('confined=no')
    if (end === 'the person leaves the list') writeList('2')
    else await fixture.permission(parent, 'workspace-write')
    await expectConfinedFromNowOn(fixture, child)
  })

  it('is not handed out when full access ends while it starts', async () => {
    const fixture = await host()
    const { ctx } = fixture
    const agent = await fixture.create('starting')
    await fixture.permission(agent, FULL)
    const start = ctx.subprocess.spawnTerminal.bind(ctx.subprocess)
    const { promise, resolve } = Promise.withResolvers<undefined>()
    const spawn = vi.spyOn(ctx.subprocess, 'spawnTerminal').mockImplementationOnce(async (spec) => {
      const terminal = await start(spec)
      await promise
      return terminal
    })
    const first = fixture.bash(agent, ASK)
    await vi.waitFor(() => { expect(spawn).toHaveBeenCalled() })
    await fixture.permission(agent, 'workspace-write')
    resolve(undefined)
    expect(await first).not.toContain('confined=')
    expect(ctx.terminals.list(agent)).toEqual([])
    expect(await fixture.bash(agent, ASK)).toContain('confined=yes')
  })
})

it('a confined shell closes when full access is turned on, and does not stop the person', async () => {
  const fixture = await host()
  const agent = await fixture.create('on')
  expect(await fixture.bash(agent, ASK)).toContain('confined=yes')
  await fixture.permission(agent, FULL)
  await fixture.bash(agent, ASK)
  expect(await fixture.bash(agent, ASK)).toContain('confined=no')
})

it('any other change of mode is still refused while a shell is open', async () => {
  const fixture = await host()
  const agent = await fixture.create('other')
  await fixture.bash(agent, ASK)
  expect(() => { fixture.ctx.permissionPresets.set(agent.session, 'read-only') }).toThrow('persistent terminal sessions are open')
  expect(fixture.ctx.terminals.list(agent)).toHaveLength(1)
})
