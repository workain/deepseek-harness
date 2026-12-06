# Organization roles on harness-control Hosts (harness-control#2268 R1)

A Host that harness-control launches for one organization admits each request by a gateway-signed assertion and applies the person's organization role. This page records how that is mounted, what each role may do, and the decision for every route that the roles do not reach. Design: harness-control `Tasks/20261205_dsh_roles/design.md`.

## Mount

| Piece | Package | Mounted by |
|---|---|---|
| Admission: verify `X-Workain-Assertion`, admit a `tenant` principal, never the owner | `@deepseek-ai/dsh-workain-identity` | `workain-roles.patch.yml` |
| Role policy (member / admin over sessions and workspaces) | `@deepseek-ai/dsh-experimental-tenancy` | `workain-roles.patch.yml` |
| Scope feeder and the `workain:org-admin-host` role | `@deepseek-ai/dsh-workain-org-scope` | `workain-roles.patch.yml` |

`assemble.mjs` copies `roles.patch.yml` to `<tree>/workain-roles.patch.yml`. harness-control launches the Host with `--profile web --patch <tree>/workain-roles.patch.yml` after writing `DSH_HOME/.workain/identity.key`. No shipped profile mounts these packages (`check-shipped-profiles.mjs`), so `dsh web` without the overlay, on a dev rig or a laptop, keeps the upstream single-owner behaviour: the launch-token cookie admits the owner, and the page renders with the owner's browser Peer.

**Failure direction.** Without the overlay a Host admits by cookie, as before. harness-control should therefore confirm after launch that `GET /` without an assertion answers 401; `smoke.sh` step 5 does that for the build. With the overlay but an unusable key file, every request is refused and the cause is logged; the plugin never throws, because a failed resolver plugin would leave no resolver and admit everyone as the owner.

### Key file and assertion

`DSH_HOME/.workain/identity.key`, mode 0600, one JSON object: `{"v":1,"ws":<org id>,"hgen":<launch generation>,"key":"<base64url of 32 bytes>"}`. The assertion is `"v1." + b64url(payload) + "." + b64url(HMAC-SHA256(key, ASCII of the b64url payload segment))`, with payload `{uid, username, ws, role: "admin"|"member", iat, exp, hgen}` and `exp = iat + 60`. The Host refuses 401 on a missing, malformed, wrongly signed, expired, future (`iat` more than 5 s ahead), other-organization or other-generation assertion. The gateway's test vector is pinned in `workain-identity/tests/assertion.spec.ts`.

## Roles

| Surface | member (`tenant-member`) | org admin (`tenant-admin`) |
|---|---|---|
| list, read, prompt, cancel and rename sessions | yes | yes |
| create a session in a workspace | yes | yes |
| archive and unarchive sessions; delete and rename workspaces | no | yes |
| plugins: inventory, install, enable, update, remove, market indexes | no | yes (`workain:org-admin-host`) |
| Host settings: describe, update, replace, mutate | no | yes |
| Host credentials: describe, set, unset | no | yes |
| agent-written plugins (`dynamicCordisRunner/*`), including activation approval | no | yes, until R3 decides member use |
| `settings/openSettingsDocument` | no | no: opens an editor on the Host machine |
| `account/*` (the Host owner's DeepSeek web account) | no | no: organization connections come from harness-control |

The `workain:org-admin-host` action list is the census in `workain-org-scope/src/roles.ts`. `workain-org-scope/tests/census.spec.ts` scans the owning sources and fails when one of those namespaces gains an action that is neither granted nor refused there.

**Why tenancy changed.** `remoteAccess.registerPolicy()` accepts one policy per principal kind, and tenancy owns `tenant`. A role tenancy does not define can therefore only reach `tenant` principals through tenancy. tenancy gained `ctx.tenantBindings`, a registry of extra-binding contributors that the policy appends while the scope projection is fresh. With no contributor the policy's bindings are identical to before (`tenancy/tests/contributions.spec.ts`). The change is generic and does not name workain.

## Owner-only routes (F3, AC1.4)

A registered resolver makes nobody the owner. Two route classes stay owner-only by upstream design, so they are refused (403) for every human, members and admins alike, until each is opted in with its own authorization:

- exact Fetch routes (`connection.fetch.register`), which bypass the Gateway's access decision;
- raw routes gated by `connection.requestRejection()` without `nonOwner: 'allow'`.

| Site | Class | Decision |
|---|---|---|
| `client/file-upload` (chat attachment upload) | Fetch | Refused in R1. R2: opt in with a per-session check. |
| `session-controller` `/api/file` (workspace files and images by path) | Fetch | Refused in R1. Needs a per-session path check before any human may read it. |
| `session-log-export` (2 routes) | Fetch | Refused in R1. R2: opt in per session. |
| `ui-deliverables` present/open (3 routes) | Fetch | Refused: opens files with Host desktop applications. |
| `plugin-manager`, `plugin-market` detail files | Fetch | Refused in R1. R2: tenant-admin with the plugin pages. |
| `host/open-in-app` (2 routes) | requestRejection | Refused: starts applications on the Host machine. |
| `deepseek-chat-import`, `liveshare` (4 routes), `inspector` (Fetch + upgrade) | both | Not installed on harness-control Hosts. |
| `frontend-static` index, `browserPeer` fallback | reader | **Fixed:** the index is admitted through `connection.admitIndex()` and rendered for the resolved Peer. Before, a resolver-admitted person received a page rendered with the owner's access snapshot. `authorizeIndex()` stays owner-only. |
| `webworker-runtime` worker host, `browserPeer` | reader | Not on harness-control Hosts: a Host tree inside the page's own Worker, single user by construction. |
| `apps/desktop-host`, `browserPeer` | reader | Not in the web build. |

`workain-identity/tests/owner-paths.spec.ts` pins this inventory against the sources. `workain-org-scope/tests/http.host.spec.ts` shows both classes refused over HTTP for a member and an admin.

## Bundled plugins' HTTP routes (F5, AC1.5)

Census of the plugins in `plugins.json` at their pinned SHAs.

| Plugin | Route or namespace | Kind | R1 outcome | Decision |
|---|---|---|---|---|
| `@workain/dsh-forge` | `/api/workain-forge`, `.mutate`, `.trees` | Fetch | refused for everyone | Owned by `workain/dsh-forge`: move to Remote methods with session/workspace resources, or an admin-only opt-in. |
| `dsh-board` | `/api/dsh-board`, `.mutate`, `/api/dsh-board.tracker`, `.tracker.mutate` | Fetch | refused for everyone | Same: the board needs Remote methods decided by role. |
| `@workain/dsh-better-workspace` | `/api/better-workspace/presets/{list,set}` | Fetch (raw `webServer` fallback when there is no Connection) | refused for everyone | Same. The raw fallback is not taken on a web Host, where Connection exists. |
| `@workain/dsh-better-workspace` | `betterWorkspaceTitles/read` (session resource) | Remote | refused: in no role | Candidate member read (per-session, filtered); decide in the UI-alive run (AC1.3). |
| `@local/dsh-extended-schedules` | `extendedSchedules/invoke`; `schedule/*` (clock replacement) | Remote | refused: in no role | Decide with upstream `schedule/*` in the UI-alive run; schedule creation is a session-write act. |
| `@local/dsh-session-messenger` | none (agent tools only) | — | unaffected | Nothing to decide for HTTP. |
| `dsh-telegram-bot` | none (outbound polling only) | — | unaffected | Nothing to decide for HTTP. |

**Consequence:** with R1 mounted, the Forge, Board and better-workspace preset panels and the extended-schedule views do not work for anyone, admins included, until their owners move them onto role-decided Remote methods or this table grants their reads. This follows from deny-by-default and is intended: an unreviewed plugin route is refused rather than reachable by every member and by any local process.

## Not covered by R1

- A process running under the Host's uid can read the key file and mint an assertion for this Host (design §5 A4). Admission stops callers that can reach the loopback port but cannot read `DSH_HOME`.
- An open WebSocket keeps its Peer, and its role, until it closes. Revocation push is R3.
- Agent tools run in-process as the Host. They are not subject to these roles (R3).
