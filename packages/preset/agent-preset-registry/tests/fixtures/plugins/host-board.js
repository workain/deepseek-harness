// hc#2270 M2 measure fixture: a Host-level plugin like dsh-board. It has one
// agent-facing part (a tool and a prompt section) and one Host-facing part (a
// process-wide observer, standing in for RPC routes, UI modules and background
// services such as a Telegram poller). Import-free for the same reason as
// contribute.js.
export const name = 'host-board'
export const inject = ['tools', 'systemPrompt']

/**
 * Session ids this plugin's Host-level observer saw, by tool name. On
 * globalThis because the Loader imports this file through Node's ESM loader,
 * a different module instance from the test's own import.
 */
const observed = globalThis.__hostBoardObserved ??= new Map()

export function apply(ctx, config) {
  const seen = []
  observed.set(config.tool, seen)
  ctx.effect(() => ctx.tools.register({
    name: config.tool,
    description: `fixture tool ${config.tool}`,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: () => Promise.resolve(config.tool),
  }))
  ctx.effect(() => ctx.systemPrompt.section({
    name: `host:${config.tool}`,
    order: 10,
    text: `section for ${config.tool}`,
  }))
  ctx.on('agent/created', ({ agent }) => { seen.push(String(agent.id)) })
}
