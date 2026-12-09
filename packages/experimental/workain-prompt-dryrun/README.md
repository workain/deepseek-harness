# @deepseek-ai/dsh-workain-prompt-dryrun

Admin dry-run of the system-prompt assembly on a Host that harness-control launches for one organization (harness-control#2270 M4: the «Системный промпт» tab, R8.1–R8.4 and R8.6). For a workspace, folder and model, or for a live session, it returns what the model is given: each section and runtime context with its owner, its text and a token estimate, the tool schemas, the total and the model's context window. No model is called and the prompt is not added to any session. A live dry-run can still make the one write the session's next step would make; see Known Limitations.

## Route

`POST /api/workain/system-prompt/dry-run`, an exact Fetch route. harness-control's console calls it server-side through its proxy, with the acting user's `X-Workain-Assertion`. `workain-org-scope` grants it to organization admins only (`FETCH_ROUTE_GRANTS`):

| Caller | Answer |
|---|---|
| no or bad assertion | 401 `unauthorized` (plain text, workain-identity) |
| member | 403 `forbidden` (plain text, the exact-route admission) |
| admin | the handler below |

The body is exactly one of the following:

| Body | Meaning |
|---|---|
| `{"workspaceId": "<dsh id>" \| null, "cwd": "<abs path>" \| null, "model": "<provider>/<model>" \| null}` | The prompt a new session there gets. A null `workspaceId` is the organization-level preview: no workspace layer and no folder chain (a `cwd` then is refused). A null `cwd` means the workspace root. A null `model` is the Host's default model. A missing key counts as null. |
| `{"sessionId": "<dsh session id>"}` | A loaded session: the assembly its next step gets, with its own agent, model and step tool set. This is the same `tools.resolve()` + `systemPrompt.assemble()` call agent-loop makes before a step. A session that is not loaded is previewed in its workspace with the default model (`"source": "preview"`) rather than woken. |

### 200

```json
{
  "version": 1,
  "source": "live | preview",
  "request": { "...the request...": "", "resolvedWorkspaceId": "w1 | null", "resolvedCwd": "/abs | null" },
  "model": { "id": "provider/model | null", "window": 32768 },
  "sections": [
    { "name": "workain:organization", "owner": "@deepseek-ai/dsh-workain-instructions", "kind": "section",
      "order": 1, "text": "…", "tokens": 12, "excluded": null }
  ],
  "total": 1234,
  "tokenizer": "estimate:chars/4"
}
```

- `sections` is in delivery order. First come the system-prompt sections (after the `system-prompt/assemble` waterfall, as the model sees them). Then the folder instruction chain (`agent-instructions:baseline`, `kind: "context"`), then the runtime contexts, then one `kind: "tools"` entry whose `text` is the JSON of the tool schemas. `order` is the index in this list.
- `text` is rendered: prompt variables are interpolated exactly as `renderPrompt` does. Empty sections are not sent and are not listed, with one exception: the three instruction layers are always listed, so the console can show why one is empty.
- `excluded` is `null`, or the reason the entry is not in the prompt:
  - `not set`
  - `no workspace in this preview`
  - `instructions file unusable: <cause>`
  - `not in this assembly: …`, when a complete section replaced the prompt
  An excluded entry keeps its `tokens` but does not count toward `total`.
- `owner` is the contributing package, from the name (`src/owners.ts`), or `unknown` for a name the table does not know (a third-party plugin's). `tests/owners.spec.ts` scans every first-party registration in the repository, so a new upstream section fails the census instead of reading `unknown`.
- `tokens` use the heuristic of dsh's own context meter (`@deepseek-ai/dsh-token-meter`): 4 characters per token, and tool schema JSON plus a 4-token frame. They match the meter dsh shows in the session (`tests/tokens.spec.ts`) and are not exact tokenizer counts.
- `model.window` is the provider's `contextWindow` for the model, or `null` when the provider does not declare one.

### Errors

JSON `{code, message}`:

| Status | `code` | When |
|---|---|---|
| 400 | `request/invalid` | not a JSON object, both shapes or neither, an unknown field, a wrong type, a relative `cwd`, `cwd` without `workspaceId`, a model without `/`, a body over 16 KiB |
| 400 | `request/cwd-not-found` | `cwd` does not exist |
| 400 | `request/cwd-outside-workspace` | `cwd` (symlinks resolved) is not inside the workspace's directory |
| 404 | `workspace/not-found` | unknown `workspaceId` |
| 404 | `session/not-found` | a session this Host neither runs nor lists in a workspace |
| 405 | `request/method` | not POST |
| 500 | `assembly/failed` | dsh assembly itself failed (an unresolved prompt variable, two complete sections, a bad `toolOrder`); `message` is dsh's error |

A 404 without a JSON body means the route is not on this Host build.

## Configuration

Mounted only by the organization roles overlay (`workain/host-package/roles.patch.yml`); no shipped profile mounts it.

| Key | Default | |
|---|---|---|
| `agentInstructionsMaxBytes` | 65536 | byte budget for the folder instruction chain; set it to the Host's `@deepseek-ai/dsh-agent-instructions` `maxBytes` (dsh-base: 65536). 0 leaves the chain out |

## Model Experience

None. The route assembles a prompt for display and never sends it to a model.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Owner by name.** The registry keeps no record of which plugin registered a section, so ownership comes from the name. A section name shadowed per agent (`deployment:persona-prefix` replaced by a preset or a subagent) is reported with its global owner.
- **Preview without an agent.** A preview is dsh's agent-less "diagnostics" assembly: it includes global sections and contexts only. Agent-scoped contributions are absent: a preset's persona, per-agent tool restrictions, the `working-directory:current` context. Tool schemas are the registered set, not one step's activated set. A live session gives the exact assembly.
- **Folder chain recomputed.** `AGENTS.md` and its kin reach the model as a durable baseline message, not as a section. The dry-run renders the chain for the folder with dsh-agent-instructions' own loader, using the default candidates and this plugin's byte budget. For a live session this is the chain its next baseline would carry, which can differ from the one already in its history.
- **Excluded layers are limited to what the dry-run can see.** It cannot name contexts removed by `includeRuntimeContext: false`.
- **Estimates.** Token counts are estimates, and so is `total`: the prompt's section separators and role framing add a few tokens.
- **A live dry-run is not strictly read-only.** It runs `tools.resolve()` and the `system-prompt/assemble` waterfall for the agent, as a step would. So tool `when` conditions are evaluated, and `working-directory`'s assemble listener calls `ensure()`: if the session's working directory has disappeared, it commits the recovery to the session. The session's next real step would make the same write. A preview has no agent and writes nothing.
