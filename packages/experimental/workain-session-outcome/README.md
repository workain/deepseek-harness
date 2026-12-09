# @deepseek-ai/dsh-workain-session-outcome

Adds a task-outcome control to every session header on a Host that harness-control launches for one organization (harness-control#2270 M5, design D12). The control shows whether the session's task is **solved**, explicitly **not solved**, or **open**, and lets a person set it. harness-control stores the outcome; analytics uses it for solve rate and tokens per solved task.

| State | Control | Click |
|---|---|---|
| open | `Mark solved` | marks solved |
| solved / not solved | `Solved` / `Not solved` | opens a menu: the other state, and `Clear mark` when a person made the mark (not the idle rule) |

The tooltip says when the outcome came from harness-control's idle rule ("solved after a period without activity") or from an organization admin.

## How it reaches harness-control

The browser calls `GET | PUT | DELETE /api/org/usage/sessions/{session id}/outcome` (harness-control `docs/usage-read-api.md`) through the dsh door's relay (`/_frontdoor/hc`). It sends the person's own `harness_session` cookie and the organization the page was rendered for (`X-Workain-Expected-Workspace`, read from the door's badge). The Host is not on this path and holds no harness-control credential. harness-control decides who may mark what:

- an organization admin may mark any session;
- a member may mark only sessions they drove, and never over an admin's mark (`409 admin_marked`, shown in the tooltip).

The control renders nothing:

- on a page the door did not serve (no badge);
- while harness-control answers 401, 403 or 404 — for example, a member whose first turn has not reached harness-control yet — or cannot be reached.

A hidden control asks again once a minute, so it appears soon after the member's first turn is recorded.

## Configuration

Mounted only by the organization roles overlay (`workain/host-package/roles.patch.yml`); no shipped profile mounts it.

| Key | Default | |
|---|---|---|
| `hcApiBase` | `/_frontdoor/hc` | path of the door's harness-control relay, resolved against the page's base URI |

## Model Experience

None. The control changes nothing the model sees.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

- The door's relay is an allow-list. The outcome route must be on it (harness-control `deploy/dsh-door/frontdoor.py`, `HC_RELAY_ROUTES`), or every call is refused there and the control stays hidden.
- No "partly solved" state: harness-control's contract has solved, not solved and open.
