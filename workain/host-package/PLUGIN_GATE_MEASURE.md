# Per-workspace plugin gate: measurement result (hc#2270 M2, stream C)

Question (roadmap §M2, item C): can the dsh plugin loader (Cordis) turn a plugin **off for one dsh workspace while it
stays on for another workspace in the same Host process**?

## Answer

**No, not as a loader capability.** The Cordis Loader has no workspace (or Session, or Agent) dimension: a plugin row
is mounted once per Host process and its only switch, `disabled`, is process-wide. A plugin's **agent-facing** surface
(model tools, prompt sections, Agent-scoped events) *can* be varied per Session, and therefore per workspace, but its
**Host-facing** surface (Web UI pages and client modules, RPC/HTTP routes, Host services, background pollers and
schedulers) cannot. Most of the bundled catalog is Host-facing, so per the roadmap's own rule:
**v1 ships org-level enable (one Host = one organization, so a Loader row's on/off is exactly the org level);
workspace-level enable moves to §6.**

## Evidence

Experiment: `packages/preset/agent-preset-registry/tests/workspace-plugin-gate.measure.spec.ts`, fixture
`tests/fixtures/plugins/host-board.js` (a plugin with a tool + a prompt section = agent-facing part, and a
process-wide `agent/created` observer = Host-facing stand-in). One Cordis `Context` = one Host process; Agent `ws-a` is
a Session in workspace A, `ws-b` a Session in workspace B.

```
$ node_modules/.bin/vitest run packages/preset/agent-preset-registry/tests/workspace-plugin-gate.measure.spec.ts
 ✓ M1 — a Host Loader row is process-wide: its on/off switch has no workspace dimension
 ✓ M2 — per-Agent masking hides a Host row's TOOLS from workspace B only; its prompt sections and Host-level effects still reach B
 ✓ M3 — a plugin mounted as an agent-preset child is ON for workspace A and absent for workspace B (tools, sections, scoped events), in one process
 Tests  3 passed (3)
```
(Node 24.22.1; base commit 1b0c29ee.)

| # | Mechanism | Per workspace? | What the test shows |
|---|---|---|---|
| M1 | Host Loader row (`plugins.json` packages, `roles.patch.yml` inserts) | **No** | Row on → tool visible to A and B. `loader.update(id, {disabled: true})` → gone for both. A `!!js` `disabled` condition is evaluated against the Loader's own context (`vendor/loader/src/config/entry.ts:76-98`, `vendor/loader/src/config/utils.ts:5`), once per reconcile; no Agent/Session/workspace is in scope, so the row stays on for both. |
| M2 | `agent.ctx.tools.restrict({ deny })` in workspace B's Agent scope (`packages/core/tools/src/index.ts:162`) | **Tools only** | A keeps the tool, B loses it (also `tools.get(name, b)` → undefined). But the same plugin's prompt section is still in B's assembled prompt (system-prompt has no per-scope section mask; only `suppressRuntimeContext`), and its process-wide observer saw both `ws-a` and `ws-b`. |
| M3 | Mount the plugin as an **agent-preset child** (`@deepseek-ai/dsh-agent-preset`), bind A to `standard+board` and B to `standard` | **Agent-facing parts: yes** | A has the tool and section, B has neither; the global view has none; the child's Agent-scoped `agent/created` listener fired only for `ws-a`. Limits: a preset is chosen per Session and fixed after the first turn (`registry.spec.ts:105`); a preset child that publishes a process-global service is reported as a leak and refused (`registry.spec.ts:406`, `src/mount.ts`), so a plugin with Host-facing parts cannot be moved into a preset. |

Existing building block: `@workain/dsh-better-workspace` already sets a **per-workspace default agent preset**
(`/api/better-workspace/presets/set`, admin-only, `packages/experimental/workain-org-scope/src/routes.ts:56`). Combined with
M3, that is the only per-workspace switch that exists today, and it covers only plugins whose whole contribution is
agent-facing.

### What the bundled plugins contribute (rough census, not exhaustive)

| Plugin | Agent-facing (tools/sections) | Host-facing (UI, RPC, services, timers) |
|---|---|---|
| `@workain/dsh-forge` | yes (tools) | yes (client pages, timer) |
| `@workain/dsh-better-workspace` | no | yes (client, remotes, timers) |
| `dsh-telegram-bot` | — not inspected locally | a bot poller is Host-level by nature |
| `dsh-board` | — not inspected locally | client UI |
| `@local/dsh-extended-schedules`, `@local/dsh-session-messenger` | — not inspected | schedulers / cross-session messaging are Host-level |
| `@deepseek-ai/dsh-workain-org-admin`, `@workain/ui-kit` | no | yes (pages, client module table) |

No bundled plugin is purely agent-facing, so even the M3 path would not let an admin switch any of them off for one
workspace as users perceive it (the page, the bot and the schedules would keep running there).

## What org-level enable needs (v1)

The Host is per organization, so the org-level switch is the Loader row: hc's sync writes the resolved
`enabled: false` for a plugin as that row's `disabled: true` (or omits its `insert`) in the profile patch the Host boots
with. That is supported today (M1) and needs no gate code in dsh.

## What workspace-level enable would need (proposal, not built)

1. **Agent-facing gate (smallest useful piece).** A Host plugin that, on `agent/created`, maps the Session's cwd to its
   dsh workspace (`ctx.workspaceRegistry`; today hc folder = dsh workspace, roadmap decision 5.2), reads the resolved
   per-workspace plugin state the sync writes into the Host profile, and masks the disabled plugins' contributions in
   that Agent's scope. Needs two core changes:
   - `ToolsService.register` records the owning Loader entry (`ctx.fiber.entry.options.name`) so "plugin X" can be
     turned into tool names without a hand-kept list;
   - a per-scope section mask in `system-prompt` analogous to `tools.restrict` (and the same for skills).
   Effect: the model in workspace B cannot see or call plugin X. The plugin's UI, routes and background work are
   unchanged.
2. **Host-facing gate (per plugin, cooperative).** A `ctx.workspacePluginGate.isEnabled(pkg, workspaceId)` service
   that each plugin checks in its RPC handlers, background loops and client pages (the client module loader is
   page-global, so the client would hide workspace-bound pages itself). Every plugin must adopt it; nothing in Cordis
   can enforce it from outside.
3. **Process isolation alternative.** One Host per workspace, so the Loader row becomes the workspace switch. Conflicts
   with the one-Host-per-organization model and multiplies Host cost; not recommended.
