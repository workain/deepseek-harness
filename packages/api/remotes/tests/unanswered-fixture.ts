/** The real chain from a tool call that needs a person to the Gateway that forwards it, for the specs of both launch modes. */
import { onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as AskUserTool from '@deepseek-ai/dsh-tool-ask-user'
import { defineContentToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { apply, inject } from '../src/index.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** A person who is not the owner, like every person on a Host launched for an organization. */
    'test-member': { readonly kind: 'test-member' }
  }
}

/** One running Host with an Agent in an open turn. */
export interface UnansweredFixture {
  readonly ctx: Context
  readonly agent: Agent
  /** The body of the tool that needs an approval. */
  readonly body: ReturnType<typeof vi.fn>
  /** Open the page's event stream as this person; the returned function closes it. */
  connect(principal: Principal): Promise<() => Promise<void>>
  /** Call the tool that needs an approval. */
  approvalCall(): Promise<ToolExecutionResult>
  /** Call `ask_user_question`. */
  questionCall(): Promise<ToolExecutionResult>
  /** Names of the forwarded requests that still wait for an answer. */
  waiting(): string[]
}

/**
 * Compose the services a Host uses between a tool call and the page.
 * @returns the running fixture; the test's end disposes it.
 */
export async function unansweredFixture(): Promise<UnansweredFixture> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(AskUserTool)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGatewayService)
  await ctx.plugin({ inject: [...inject], apply })
  const body = vi.fn(async () => [{ type: 'text' as const, text: 'ran' }])
  ctx.tools.register(defineContentToolFixture({ name: 'needs-approval', description: 'fixture', parameters: {}, execute: body }))
  ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'needs-approval' ? { kind: 'ask' } : next())
  const { agent } = await ctx.agents.create({ sessionId: SessionId('unanswered') })
  agent.session.append('turn/start', { turn: 1 })
  const { signal } = new AbortController()
  const call = (name: string, args: Record<string, unknown>) =>
    executeToolFixture(ctx, { callId: ToolCallId(`call-${name}`), name, arguments: args, agent, signal })
  return {
    ctx,
    agent,
    body,
    async connect(principal) {
      const abort = new AbortController()
      const stream = await ctx.typertGateway.wireStream.open(
        '$events', { args: {} }, (async function* () {})(), new Peer(ctx.root, { principal }), abort.signal,
      )
      const frames = stream[Symbol.asyncIterator]()
      await frames.next()
      return async () => {
        abort.abort()
        await frames.return?.()
      }
    },
    approvalCall: () => call('needs-approval', {}),
    questionCall: () => call('ask_user_question', { questions: [{ id: 'send', question: 'Send it?', options: [{ label: 'Yes' }, { label: 'No' }] }] }),
    waiting: () => ctx.typertGateway.getPendingRemoteEvents().map(({ event }) => event),
  }
}
