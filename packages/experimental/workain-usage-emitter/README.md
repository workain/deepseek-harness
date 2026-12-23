# @deepseek-ai/dsh-workain-usage-emitter

Sends one usage record per turn from a Host that harness-control launches for one organization to harness-control's ingest endpoint (`POST {WORKAIN_HC_URL}/api/internal/usage/turns`, contract `usage-turns/1`, harness-control#2270 M5). The contract itself is owned by harness-control (`docs/usage-ingest-api.md` there).

A record covers one dsh **turn**, from `turn/start` to `turn/end`, summed over every step (model call) and retried attempt in it:

| Field | Source |
|---|---|
| `tokens` (uncached input, output, cache read, cache write) | token-meter's `deriveTurnTokenUsage`, exact provider usage; `null` when any attempt's accounting is missing |
| `provider`, `model` | the route of the last assistant message; `routes` lists every route when the turn used more than one |
| `ttft_ms` | first token of the turn's first step minus that step's start (Host clock); `null` when that step produced no token |
| `duration_ms`, `started_at`, `ended_at` | `turn/start` and `turn/end` times |
| `steps`, `llm_ms`, `tool_ms` | closed steps; step start → assembled message; `tool/call` → `tool/result` |
| `tool_calls` | name → count. A tool call counts under its tool name, except a call of the `skill` tool, which counts as `skill:<name>` (its `name` argument; plain `skill` when the arguments name none or cannot be read). A skill the user invokes with `/<name>` (dsh-tool-skill's `skill-invocation` message) counts as both `cmd:<name>` and `skill:<name>`, and the first `skill` call for that skill later in the same turn is not counted again. Registered slash commands (dsh-commands' `command/run`) are not counted |
| `user` | the `tenant` principal session-controller stamped onto the turn's first user message: `hc_user_id` is the harness-control user id from `X-Workain-Assertion`. A turn nobody prompted (owner, schedules, bots, subagents) has `null` |
| `workspace_id` | the workspace that lists the session, or `null` |
| `session_title` | the session's title when the turn ended: the latest `session/title` event, or, for a session whose title this plugin has not seen change, the `sessionTitle` service (dsh-session-title) read once; `null` when the session has none or the service is not mounted. Cut to 200 characters |
| `agent_preset` | the agent preset id the session runs: the `agentPresets` registry's projection (dsh-agent-preset-registry), which follows a preset chosen after creation; without the registry, the session header's creation-time preset; `null` when neither names one. Cut to 200 characters |
| `status`, `error_code` | `turn/end` reason: completed → ok; max-tokens → ok + `max-tokens`; aborted → aborted; error → error + failure code; anything else → error + reason kind |

`turn_id` is `<sessionId>:<turn>`, the idempotency key; a session id outside the contract's charset is hashed. A turn that took no step sends nothing, and so does a turn whose `turn/start` this plugin did not see (one that started before the Host restarted). `null` always means "not measured": nothing is sent as zero unless it was zero.

## Configuration

Mounted only by the organization roles overlay (`workain/host-package/roles.patch.yml`); no shipped profile mounts it.

| Key | Default | |
|---|---|---|
| `hcUrl` | — | harness-control base URL; the overlay reads `WORKAIN_HC_URL`. Unset or empty: the plugin logs once and collects nothing |
| `keyFile` | required | `DSH_HOME/.workain/identity.key`, the launch key workain-identity uses |
| `spoolDir` | required | `DSH_HOME/.workain/usage-spool` |
| `flushMs` | 5000 | how often finished turns are spooled and the spool is sent |
| `maxSpoolRecords` / `maxSpoolAgeMs` | 100000 / 7 days | spool bound; the oldest records are dropped beyond it, and the count is logged |
| `batchRecords` | 500 | records per request (the contract's maximum) |
| `requestTimeoutMs` | 10000 | one request |

## Delivery

Each request is signed with the Host's existing launch key; no other secret exists. `X-Workain-Host-Auth: v1.<ws>.<hgen>.<ts>.<mac>`, where `mac` is the base64url HMAC-SHA256 of `"workain-usage-ingest/v1\n" + ws + "\n" + hgen + "\n" + ts + "\n" + hex(sha256(body))`. The prefix contains newlines, which no assertion segment can, so a usage signature can never be used as an identity assertion. The key file is re-read for every request, so a re-keyed launch is followed without a restart.

Finished turns are buffered in memory and written to the spool every `flushMs`, as segment files written atomically. The oldest segment is sent first. Records leave the spool only when hc names them `accepted`, `duplicates` or `rejected` (rejected ones are logged). On `401 stale_generation` the key is re-read and the request re-signed once. A `413` splits the segment. A `400 malformed` drops the batch. Anything else (other 401s, 5xx, timeouts, refused connections, a missing key file) backs off from 1 s, doubling to a 5 min cap, with jitter, while the spool keeps the records.

## Model Experience

None. The plugin reads session events and sends nothing to the model.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

- Turns that ended in the last `flushMs` before a crash are lost. A clean shutdown spools them.
- `plugin_calls` is not sent: a `tool/call` event names the tool, not the plugin that registered it. Skills are named in `tool_calls` instead (`skill:<name>`, plus `cmd:<name>` when the user invoked the skill).
- Registered slash commands, such as `/regulation-request`, are not counted. A command runs outside any turn and may start none in its own session, while a record exists only per turn. hc recognises the sessions `/regulation-request` creates by their `session_title` instead.
- `session_title` and `agent_preset` are additive fields of `usage-turns/1`; an hc that does not know them ignores them.
- The record carries the Host clock. hc buckets by `started_at`, and its ±300 s signature window bounds skew for delivery, not for the recorded times.
- Like the identity assertion, any process running under the Host's uid can read the key file and sign records for this organization (ROLES.md "Not covered by R1").
