/**
 * Host route of the new-session start dialog (harness-control#2263 W1.5): `POST /api/workain-forge.trees`
 * with `{ action: 'options', sessionId }` returns {@link StartOptions}; `{ action: 'choose', sessionId, choice }`
 * records the session's start choice before its first step.
 */

import type { StartChoice, TreeWiring } from './wiring.ts'

const LIMIT = 4096

function reply(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } })
}

/**
 * Parse a start choice from request JSON.
 * @param value - the `choice` field.
 * @returns the choice, or undefined when it is malformed.
 */
export function parseStartChoice(value: unknown): StartChoice | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { kind, branch } = value as { kind?: unknown; branch?: unknown }
  if (kind === 'create') return { kind }
  if (kind === 'pick' && typeof branch === 'string') return { kind, branch }
  return undefined
}

/**
 * Build the route handler.
 * @param trees - the tree wiring.
 * @param lifetime - aborts when the plugin unloads.
 * @returns a fetch handler for the Host connection registry.
 */
export function startRoute(trees: TreeWiring, lifetime: AbortSignal): (request: Request) => Promise<Response> {
  return async request => {
    try {
      if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) return reply({ error: 'JSON required' }, 415)
      const text = await request.text()
      if (Buffer.byteLength(text) > LIMIT) return reply({ error: 'Request too large' }, 413)
      const input = JSON.parse(text) as { action?: unknown; sessionId?: unknown; choice?: unknown }
      if (typeof input.sessionId !== 'string' || input.sessionId === '' || input.sessionId.length > 200) return reply({ error: 'sessionId required' }, 400)
      const signal = AbortSignal.any([request.signal, lifetime])
      if (input.action === 'options') return reply({ options: await trees.startOptions(input.sessionId, signal) ?? null })
      if (input.action === 'choose') {
        const choice = parseStartChoice(input.choice)
        if (choice === undefined) return reply({ error: 'choice must be {kind:"create"} or {kind:"pick",branch}' }, 400)
        trees.setStartChoice(input.sessionId, choice)
        return reply({ choice })
      }
      return reply({ error: 'Unknown operation' }, 400)
    } catch (error) {
      return reply({ error: error instanceof Error ? error.message : 'Start option failed.' }, 400)
    }
  }
}
