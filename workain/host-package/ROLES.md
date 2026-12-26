# Organization roles on harness-control Hosts (harness-control#2268 R1)

A Host that harness-control launches for one organization admits each request by a gateway-signed assertion and applies the person's organization role. This page records how that is mounted, what each role may do, and the decision for every route that the roles do not reach. Design: harness-control `Tasks/20261205_dsh_roles/design.md`.

## Mount

| Piece | Package | Mounted by |
|---|---|---|
| Admission: verify `X-Workain-Assertion`, admit a `tenant` principal, never the owner | `@deepseek-ai/dsh-workain-identity` | `workain-roles.patch.yml` |
| Role policy (member / admin over sessions and workspaces) | `@deepseek-ai/dsh-experimental-tenancy` | `workain-roles.patch.yml` |
| Scope feeder and the `workain:org-admin-host` role | `@deepseek-ai/dsh-workain-org-scope` | `workain-roles.patch.yml` |
| Per-turn usage records to harness-control (`POST /api/internal/usage/turns`, signed with the same launch key; inert without `WORKAIN_HC_URL`) (harness-control#2270 M5) | `@deepseek-ai/dsh-workain-usage-emitter` | `workain-roles.patch.yml` |
| "Mark solved" task-outcome control in each session header, calling harness-control's outcome API through the door relay (harness-control#2270 M5) | `@deepseek-ai/dsh-workain-session-outcome`, released from `workain/dsh-workain-plugins` (harness-control#2443 S6) | its own `dsh.bundle` patch (row `workain-session-outcome`), once installed as a release |
| Instance, organization and workspace instruction layers as system-prompt sections `workain:instance` / `workain:organization` / `workain:workspace`, read from `DSH_HOME/.workain/instructions.json`, which harness-control's sync writes (harness-control#2270 M4) | `@deepseek-ai/dsh-workain-instructions`, released from `workain/dsh-workain-plugins` | its own `dsh.bundle` patch (row `workain-instructions`), once installed as a release |
| Admin dry-run of the system-prompt assembly, `POST /api/workain/system-prompt/dry-run`, for harness-control's admin console (harness-control#2270 M4) | `@deepseek-ai/dsh-workain-prompt-dryrun`, released from `workain/dsh-workain-plugins` | its own `dsh.bundle` patch (row `workain-prompt-dryrun`), once installed as a release |
| The «AI-аналитик» agent preset (below) | `@workain/dsh-ai-analyst-preset`, released from `workain/dsh-workain-plugins` | its own `dsh.bundle` patch (row `preset-workain-ai-analyst`), once installed as a release |
| Organization connections, My connections and Organization access pages | `@deepseek-ai/dsh-workain-org-admin`, released from the private repository `workain/org_admin` (harness-control#2443 S6b) | its own `dsh.bundle` patch (row `workain-org-admin`), once installed as a release |

| UI kit the org-admin client requires from the Host's shared module table (`dsh.client.external`) | `@workain/ui-kit`, released from the private repository `workain/ui_kit` (harness-control#2443 S6b) | its own `dsh.bundle` patch (row `ui-kit`), once installed as a release |

`assemble.mjs` copies `roles.patch.yml` to `<tree>/workain-roles.patch.yml`.

**The overlay also decides what a Host switches off (harness-control#3138).** The session log and the plugin list for the official DeepSeek API, usage events and DeepSeek's own account are off by rows of this overlay, whichever plugins are on. The overlay is applied after every bundle and after the profile's own patch.

**Plugins released on their own (harness-control#2443 S6).** session-outcome, instructions, prompt-dryrun and the analyst preset left this tree for `workain/dsh-workain-plugins`. They are not in the build: harness-control installs each as a plugin release into the profile (`deploy/dsh-plugin-delivery.md` §8), and each one's own bundle patch mounts its row, under the id this overlay used. A change to one of them is a release of that package, not a build. Their route grant stays here (`workain-org-scope` `routes.ts`, owner `@deepseek-ai/dsh-workain-prompt-dryrun`).

**org-admin and the UI kit are releases too (harness-control#2443 S6b).** Both left this tree (`plugins.json` `tree` is empty) and this overlay. Each mounts itself with its own bundle patch (rows `workain-org-admin` and `ui-kit`). The org-admin client requires `@workain/ui-kit` from the Host's shared module table (`dsh.client.external`), which holds only what the profile loads, so **pin the two together**. Their order in the profile does not matter: both are bundle layers, composed at boot. Measured on a workain.41 copy without the tree copies: org-admin's release without the kit's leaves Organization access unrendered and logs no error; with both, the page renders and the kit module loads from the Host. A tree copy must not come back: dsh resolves a bundle from its installation before the profile, so it would shadow the release (harness-control refuses a release the launched tree holds). Until S6b the launcher linked the kit from the tree ahead of org-admin; it still links an overlay package's client externals from `@deepseek-ai/` or `@workain/`, but no overlay package declares one now.

**Order on a box: pin before repoint.** A build from this tree carries none of the released plugins (S6: session-outcome, instructions, prompt-dryrun, the analyst preset; S6b: org-admin, the UI kit), and a Host launched on it without their releases pinned runs without them: no Organization connections or access pages, no instruction layers, no outcome control, no dry-run route, no «AI-аналитик» preset. So, on every box, strictly in this order:

1. harness-control with #2460's release/overlay split is deployed (without it, a pin on an older build mounts a released row twice).
2. Every release is installed with `deploy/install-dsh-plugin-release.sh --check-launcher <live build>` and pinned in `DSH_HOST_PLUGIN_RELEASES`, org-admin **together with** the UI kit (and prompt-dryrun with instructions). On a build that still carries a plugin (in its tree or this overlay), harness-control refuses that release, logs why, and the build's copy keeps running.
3. Only then repoint to a build cut from this tree. Each Host switches to the releases at its next natural launch; check one with `scripts/dsh_host_plugins.py --expect <name>@<version>` (`"source": "release"`).

A repoint back to an older build reverses it by itself: harness-control takes a refused release out of the profile and links the build's copy again.

**The overlay's packages must be in the profile.** Plugin names resolve from `DSH_HOME/profiles/web/`, and nothing on that path declares these four packages. `dsh-web-app` may not, because `verify-packed-install` keeps experimental packages out of the default product. So before each launch with the overlay, the launcher links them in from the tree it launches:

```sh
dsh plugin --profile web add link:<tree>/node_modules/@deepseek-ai/dsh-experimental-tenancy \
  link:<tree>/node_modules/@deepseek-ai/dsh-workain-identity link:<tree>/node_modules/@deepseek-ai/dsh-workain-org-scope \
  link:<tree>/node_modules/@deepseek-ai/dsh-workain-usage-emitter
```

Plus, ahead of them, each client external those packages declare in `@deepseek-ai/` or `@workain/` (none since S6b). Use `link:` to the tree's installed copy, not the tarballs: those depend on this build's `dsh-*` versions, which no registry serves. None of the four declares `dsh.bundle`, so `plugin add` installs them without mounting them, and the overlay's `insert` stays their only mount. The link names one tree, so it has to be re-run whenever the Host is pointed at another build. Without it, every one of the four fails to import, no resolver is mounted, and every request is refused (401). `smoke.sh` step 5 does exactly this. harness-control launches the Host with `--profile web --patch <tree>/workain-roles.patch.yml` after writing `DSH_HOME/.workain/identity.key`. No shipped profile mounts these packages (`check-shipped-profiles.mjs`), so `dsh web` without the overlay, on a dev rig or a laptop, keeps the upstream single-owner behaviour: the launch-token cookie admits the owner, and the page renders with the owner's browser Peer.

**Failure direction.** Without the overlay a Host admits by cookie, as before. harness-control should therefore confirm after launch that `GET /` without an assertion answers 401; `smoke.sh` step 5 does that for the build. With the overlay but an unusable key file, every request is refused and the cause is logged; the plugin never throws, because a failed resolver plugin would leave no resolver and admit everyone as the owner.

### Key file and assertion

`DSH_HOME/.workain/identity.key`, mode 0600, one JSON object: `{"v":1,"ws":<org id>,"hgen":<launch generation>,"key":"<base64url of 32 bytes>"}`. The assertion is `"v1." + b64url(payload) + "." + b64url(HMAC-SHA256(key, ASCII of the b64url payload segment))`, with payload `{uid, username, ws, role: "admin"|"member", iat, exp, hgen}` and `exp = iat + 60`. An optional `ephemeral: true` admits the request the same way, but the person's remembered role and last-seen time stay as they are. The Host refuses 401 on a missing, malformed, wrongly signed, expired, future (`iat` more than 5 s ahead), other-organization or other-generation assertion. The gateway's test vectors are pinned in `workain-identity/tests/assertion.spec.ts` and, for `ephemeral`, `tests/people.spec.ts`.

In the same directory workain-identity writes `last-seen.json` (mode 0600; user ids and times) and reads harness-control's optional `agent-policy.json`. Its `members` end the connections of people who were removed or lowered, see "When access ends"; see also the [package README](../../packages/experimental/workain-identity/README.md#files).

## AI-analyst agent preset (harness-control#2270 M7)

The agent preset `workain-ai-analyst` («AI-аналитик», row `preset-workain-ai-analyst`) was declared by this overlay until harness-control#2443 S6. It now ships as the release `@workain/dsh-ai-analyst-preset` (`workain/dsh-workain-plugins` `packages/ai-analyst-preset`), whose bundle patch carries the same row unchanged, so the persona is changed by a release, not a build. The fork's tests below run against a byte-identical copy of that patch, `workain/host-package/fixtures/ai-analyst-preset.cordis.patch.yml`. harness-control opens the analyst's sessions with `session/create {workspaceId, agentPreset: "workain-ai-analyst"}` under a `member` assertion.

- **Composition.** One `@deepseek-ai/dsh-persona` row (`complete: true`, `includeRuntimeContext: false`) carrying the analyst persona, one `@deepseek-ai/dsh-tool-executor-native` row, no tool rows. `complete` makes the persona the whole system prompt, so no other section reaches it: not MCP server instructions, runtime context or guidance, and not the `workain-instructions` instance/organization/workspace layers (tested with a control session that does get them). The executor row pins this preset to the native executor: if an admin switched the Host's root executor to PTC, the analyst would otherwise be offered `run_code`, i.e. code execution, with an empty tool list (tested both ways). All three packages are part of the web profile, so nothing extra is linked.
- **No Host tools.** Without more, every Agent inherits the Host's global tools: the MCP fleet (`mcp-manager` mounts each server's client on the Host context) and any plugin that registers tools there. The row sets `excludeGlobalTools: true`, which calls `tools.isolate()` on the preset's scope: its sessions see only tools registered inside that scope (none), including globals registered later. Tested both ways: `agent-preset-registry/tests/analyst-preset.spec.ts` (the released row, a real stdio MCP server, a control preset that does see them, and the row without the switch, which leaks) and `workain-org-scope/tests/http.host.spec.ts` (over HTTP, member assertion, tool list empty).
- **Who may create it.** `session/create` with `workspaceId` of a workspace in the organization's scope: member and admin (`tenancy:workspace-spawn`). With `cwd` instead: refused for every tenant role, on purpose (hc#1955).
- **Model.** `session/selectModel`: a member may choose the model of a session in scope, for that session only; an admin's choice also becomes the Host's default model, as the owner's does (session-controller saves the default only for a caller holding the action on `global`). harness-control#2270.
- **Limit.** A preset is fixed for its session after the first turn, and the isolation covers tools only: Host-facing parts of plugins (pages, routes, background work) are unaffected, as for every preset (`PLUGIN_GATE_MEASURE.md` on `dsh2270-m2-plugin-gate`).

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
| chat attachments, files in chat, export, change summaries; Board, Forge (interim), presets list, schedules, session titles | yes | yes (see F5) |
| workspace presets `set`, `schedule/deleteInactive`, plugin detail files | no | yes |
| `account/*` (the DeepSeek web account signed in on this Host; stored in its own `DSH_HOME`) | no | yes |
| choose a session's model (`session/selectModel`) | own session only | yes, and it sets the Host default |
| everything else on this Host that does not reach past the organization (`ORG_ADMIN_FULL_ACTIONS`: default model, slash commands, presets, pins, providers, MCP servers, jobs, ...) | no | yes |
| `@` path completion (`fileReferences/list`; lists only below the session's cwd) | yes | yes |
| browse, create folders, register workspaces (`directoryPicker/list`, `createDirectory`, `workspace/create`) inside the organization's workspace roots, never in or around `DSH_HOME` | no | yes |
| shell, the native folder chooser, Host paths outside the organization, desktop apps (`ORG_ADMIN_OUTSIDE_TENANT_REFUSED`, `ORG_TENANT_UI_REFUSED`) | no | no: see below |
| full access and Auto review as a session's permission mode, chosen, approved for one call or stored (harness-control#2908) | no | full access only: chosen for one session, where harness-control lists the person and records each start (harness-control#3191); otherwise no |

The `workain:org-admin-host` action list is the census in `workain-org-scope/src/roles.ts`. `workain-org-scope/tests/census.spec.ts` scans the owning sources and fails when one of those namespaces gains an action that is neither granted nor refused there.

**Why tenancy changed.** `remoteAccess.registerPolicy()` accepts one policy per principal kind, and tenancy owns `tenant`. A role tenancy does not define can therefore only reach `tenant` principals through tenancy. tenancy gained `ctx.tenantBindings`, a registry of extra-binding contributors that the policy appends while the scope projection is fresh. With no contributor the policy's bindings are identical to before (`tenancy/tests/contributions.spec.ts`). The change is generic and does not name workain.

## Admin full rights, and where they stop (harness-control#2270)

Operator decision, 2026-12-12: the organization admin has full rights on its own Host; the other roles come later. Every organization Host has its own `DSH_HOME` (settings, credentials, the DeepSeek account, the default model, sessions) and serves that organization alone, so everything held there is the organization's and the admin holds it (`ORG_ADMIN_FULL_ACTIONS`, bound on `global`, every session and every workspace in scope; `tests/admin-full.spec.ts`).

They stop where an action reaches past the organization. All organization Hosts on a machine run as the same OS user with the same `HOME`; only `DSH_HOME` differs. A shell, a directory browser, a caller-chosen workspace path or the `HOME`-derived default workspace could therefore read another organization's `DSH_HOME`, its key file included. Those stay refused for every person: `terminal/*`, `directoryPicker/pick`, `workspace/initializeDefault` (its directory comes from the shared `HOME`), `session/create` with a `cwd`, the Host-desktop launchers, and the Codex `remote/*` pairing (a paired device drives the Host as its owner). Browsing, creating folders and registering workspaces are the admin's only under a path condition (`pathAdmitted`): the path resolves physically inside one of the organization's workspace roots (its workspaces' directories, plus `workain-org-scope`'s `workspaceRoots` config, e.g. the organization's project directory) and is neither inside nor above this Host's `DSH_HOME`, and is not inside any Host's home, recognised by its `.workain/identity.key` (on a harness-control box every organization's `DSH_HOME` sits in the shared `dsh-homes` directory; their parent is refused as being above this Host's own home, while a non-home sibling such as a Host's `workspace-<id>-project` cwd stays usable). The admin's browser opens at its first admitted root (`directoryPickerStart`) instead of the Host account's home, and the access snapshot lists these three actions for the admin so the UI offers them; each real call is still decided on its path. A workspace the admin creates enters the organization's scope at once: the scope feeder reads the Host's own workspace domain (`domain/changed`), with no harness-control round trip. **Honest limit:** this is defense in depth on the direct routes, not an OS boundary. Agent tools and Host plugins already run as that shared OS user (see "Not covered by R1"), and an admin who can install plugins or configure MCP servers can run code as it. A per-organization OS user or sandbox is what would make the line hard.

## Route decisions: one rule

A member keeps every feature they use day to day. Admin-only applies to configuration and to actions that change other people's work. Anything not listed below is refused for every person.

## Owner-only routes (F3, AC1.4)

A registered resolver makes nobody the owner. Two route classes bypass the Gateway's access decision and are owner-only by upstream design:

- exact Fetch routes (`connection.fetch.register`): a person reaches one only when `workain-org-scope`'s exact-route admission grants it: core routes from `CORE_ROUTE_GRANTS` in `src/routes.ts`, plugin routes from the plugin's own declaration (see "Route grants declared by plugins" below). The admission requires a fresh organization scope, the granted method and role, and, when the request names a `sessionId`, a session in scope. `connection.fetch.registerAdmission()` is the generic hook this uses; without an admission, exact routes stay owner-only, as upstream;
- raw routes gated by `connection.requestRejection()` without `nonOwner: 'allow'`: refused (403) for every person.

| Site | Class | Decision |
|---|---|---|
| `client/file-upload` `/api/session/uploadFileBinary` (chat attachments) | Fetch | **member** (session in scope) |
| `session-controller` `/api/file` (files and images shown in chat) | Fetch | **member**; only a `path` that resolves inside one of the organization's workspaces, never inside a Host's home (`pathAdmitted`, harness-control#2905); the same for admins |
| `session-log-export` `/api/session.export`, `/api/session.markdown` | Fetch | **member** (session in scope) |
| `ui-deliverables` `/api/present.host`, `/api/changes.summary`, `/api/changes.diff` | Fetch | **member** |
| `ui-deliverables` `/api/present.open`, `/api/changes.open` | Fetch | refused: they start desktop applications on the Host machine |
| `plugin-manager`, `plugin-market` detail files | Fetch | **admin** (plugin pages) |
| `host/open-in-app` (2 routes) | requestRejection | refused: starts applications on the Host machine |
| `deepseek-chat-import`, `liveshare` (4 routes), `inspector` (Fetch + upgrade) | both | not installed on harness-control Hosts; refused if they were |
| `frontend-static` index, `browserPeer` fallback | reader | **Fixed:** admitted through `connection.admitIndex()` and rendered for the resolved Peer. Before, a resolver-admitted person received a page rendered with the owner's access snapshot. `authorizeIndex()` stays owner-only. |
| `webworker-runtime` worker host, `browserPeer` | reader | Not on harness-control Hosts: a Host tree inside the page's own Worker, single user by construction. |
| `apps/desktop-host`, `browserPeer` | reader | Not in the web build. |

`workain-identity/tests/owner-paths.spec.ts` pins this inventory against the sources. `workain-org-scope/tests/http.host.spec.ts` shows the refusals and the grants over HTTP.

## Route grants declared by plugins (harness-control#2443 S7)

A plugin's exact Fetch routes are granted by the plugin that owns them, not by an org-scope table. Adding or changing a plugin route is then a release of that plugin; it no longer needs an org-scope change and a core build (design `Tasks/20261212_dsh_plugin_store/design.md` §1.2 cause 4, §3.4 step 4).

**Format.** The plugin's own `package.json`:

```json
"dsh": {
  "workainRoutes": {
    "version": 1,
    "namespace": "better-workspace",
    "routes": [
      { "path": "/api/better-workspace/presets/list", "methods": ["POST"], "audience": "member" },
      { "path": "/api/better-workspace/presets/set", "methods": ["POST"], "audience": "admin" }
    ]
  }
}
```

`audience: member` admits members and admins; `admin` admits admins only. There is nothing wider: no "everyone", no owner.

`"view": true` also opens a route to an admin who views a person's work ([below](#view-as-user-harness-control2938)). It is for reads: only a route with nothing but `GET` and `HEAD` may carry it, and the answer must not contain other people's work. No list of this Host's plugins meets that today, so none is open. A Host from before harness-control#2938 does not know the field and refuses the whole declaration, so a plugin that uses it needs this Host version.

**Why in `package.json` and not a separate grants file.** It is the manifest the Host already reads for every mounted package (the boot `pluginPackages` service, the same file the Loader resolved the package from), it travels inside the release tarball the plugin store hashes, and it needs no second file lookup with its own path-containment rules. `dsh` is the manifest's author namespace; `workainRoutes` is ignored by everything except org-scope.

**What org-scope does with it** (`workain-org-scope/src/route-grants.ts`, `mounted.ts`):

- It reads every **mounted** package: a Loader entry that is not a group, not disabled and active (the rule `plugin-package-inventory-deepseek` already uses). A package that is not mounted grants nothing. The set is re-read per request and recollected when it changes, so enabling or disabling a plugin takes effect without a restart.
- **Default deny stays.** A route nobody grants is refused for every person, including a route a plugin registers but does not declare.
- **Own namespace only.** A declaration names one namespace (lowercase segments, e.g. `dsh-board`, `workain/system-prompt`). Every path must be `/api/<namespace>` or continue it with `/` or `.` (`/api/dsh-board.mutate` is under `dsh-board`; `/api/dsh-boardx` is not). Exact paths only: no wildcard, query, `%`, `..`, `//`, trailing `/` or `.`, and no segment starting with `.`. Methods are among `GET`, `HEAD`, `POST` (what an exact route can own).
- **Namespaces cannot overlap.** Not a core namespace (`RESERVED_NAMESPACES`: `session`, `file`, `present`, `changes`, `plugin-manager`, `plugin-market`, `liveshare`, `deepseek-chat-import`, `experimental-inspector`; a census test scans every core package that registers an exact route), and not another mounted package's. When two packages overlap, both are refused: org-scope cannot tell which one owns the routes.
- **A declaration that fails any check is refused whole and grants nothing**, logged as an error naming the package and the reason (once per distinct refusal). A package whose `package.json` cannot be read grants nothing either, and a `dsh` field that is not an object is malformed (it does not fall back to an interim overlay entry).
- **Core grants are fixed.** `CORE_ROUTE_GRANTS` ships with the build; a plugin grant is consulted only for a path the core does not grant, so even a declaration that slipped past validation cannot change a core route's audience.

**Packages that cannot declare their own routes: the vetted overlay** (`workain-org-scope/src/vetted-routes.ts`). Same format, same validation, applied only while that package is mounted.

| Package | Mode | Why |
|---|---|---|
| `dsh-codex-subscription` | `authoritative` | Third-party npm package (hc#1945); we cannot edit its `package.json`, and we do not take its word: a declaration it ships is ignored, the overlay decides. Changing what members may reach there stays an org-scope change, reviewed here. |
| `dsh-board`, `@workain/dsh-forge`, `@workain/dsh-better-workspace`, `@deepseek-ai/dsh-workain-prompt-dryrun` | `interim` | Ours, in their own repositories (prompt-dryrun in `workain/dsh-workain-plugins` since S6; `prompt-dryrun@0.3.1` declares nothing). Used only while the mounted package declares nothing. Once a release carries `dsh.workainRoutes`, that declaration wins (a malformed one grants nothing; it does not fall back), and the overlay entry is dead: delete it with the next org-scope change. |

`workain-org-scope/tests/route-grants.spec.ts` proves the map computed from these sources, with the manifests Hosts actually mount (the released `prompt-dryrun@0.3.1` manifest is frozen in `tests/fixtures/`), equals the `FETCH_ROUTE_GRANTS` table it replaced (frozen in `tests/fixtures/legacy-route-grants.ts`), entry by entry.

**To add a route to a plugin:** declare it in the plugin's `package.json` under its namespace, decide `member` or `admin` by the rule above, record the decision in the F5 table below, and release the plugin. Nothing in org-scope changes.

**Honest limit.** The namespace check stops a plugin from granting routes it does not own by mistake or by overreach into core or another plugin's routes. It is not a boundary against a hostile plugin: a mounted plugin already runs in-process as the Host and could register any route itself. What decides whether a plugin may be installed at all is the plugin store's review and the admin's plugin rights. Two consequences, both fail-closed (ROAST R1 N1, N2): a namespace is claimed, not proven, so a plugin may claim a free namespace whose routes another package registers without declaring them (every route granted today has a declaring owner, so none is free); and a plugin claiming a namespace that overlaps another's refuses both, removing the other's grants until one of them is unmounted.

## Bundled plugins' HTTP routes and Remote methods (F5, AC1.5)

Census of the plugins in `plugins.json` at their pinned SHAs, plus upstream `schedule`, which extended-schedules replaces.

| Plugin | Route or action | Kind | member | admin | Note |
|---|---|---|---|---|---|
| `dsh-board` | `GET /api/dsh-board`, `GET /api/dsh-board.tracker` | Fetch | yes | yes | read |
| `dsh-board` | `POST /api/dsh-board.mutate`, `POST /api/dsh-board.tracker.mutate` | Fetch | yes | yes | One route carries every board write, so it cannot be split by action here; granted whole. Splitting needs Remote methods in `workain/dsh-board`. |
| `@workain/dsh-forge` | `GET /api/workain-forge`, `POST .mutate`, `POST .trees` | Fetch | yes | yes | **Interim**, today's behaviour, for the forge owner (`workain/forge`, hc#2272) to split: connection settings belong with admins. |
| `@workain/dsh-better-workspace` | `POST /api/better-workspace/presets/list` | Fetch | yes | yes | read |
| `@workain/dsh-better-workspace` | `POST /api/better-workspace/presets/set` | Fetch | no | yes | Sets a workspace's default agent preset for everyone in that workspace: configuration. |
| `@workain/dsh-better-workspace` | `betterWorkspaceTitles/read` | Remote (session resource) | yes | yes | Only sessions in the organization's scope. |
| `@deepseek-ai/dsh-workain-prompt-dryrun` | `POST /api/workain/system-prompt/dry-run` | Fetch | no | yes | The admin console's system-prompt view (harness-control#2270 M4): the whole assembled prompt of any workspace or session, folder instruction files included. |
| upstream `schedule` / extended-schedules clock | `schedule/{deliveryLimits,list,catalog,view,history,create,edit,run}` | Remote | yes | yes | Normal use. Tasks carry no owner the policy can read, so `edit` and `run` are not limited to the caller's own tasks. A task that opens new sessions names a workspace of the organization, for admins too (harness-control#2906). |
| same | `schedule/deleteInactive` | Remote | no | yes | Deletes every inactive task, other people's included. |
| `@local/dsh-extended-schedules` | `extendedSchedules/invoke` | Remote | yes | yes | Granted whole: one method carries every operation. **The plugin itself still refuses any non-owner caller** (`extended-schedules/owner-required`), so the extended-schedules UI stays unavailable to people until `workain/dsh-automation-plugins` accepts tenant principals. |
| `dsh-codex-subscription` (installed by harness-control's `DSH_HOST_PLUGINS`, hc#1945, not `plugins.json`; granted by the vetted overlay) | `POST /api/codex-subscription/{status, usage, usage/history, preferences/status, preferences/models, default-model/status, predictions/*, runtime/status, storage/status, reset-credit/inspect, voice/{start,stop,status,playback,preview,catalog}, image/original/chunk, sketch/*}` | Fetch | yes | yes | Using the organization's Codex subscription: the Settings → Codex panel, the model list, quota, chat images and sketches. Session-bound endpoints name the session in the JSON body, which the admission cannot check; every session on the Host is the organization's. |
| same | `POST /api/codex-subscription/{login/*, logout, account/{select,remove}, usage/{accounts,profile}, diagnostics, preferences/update, default-model/{select,reset}, runtime/{install,remove,cancel}, storage/clear-forecast, reset-credit/{prepare,consume}}` | Fetch | no | yes | One sign-in serves the whole organization: signing in or out, account choice and emails, Host-wide defaults, component installs and spending reset credits are configuration. |
| same | `POST /api/codex-subscription/{voice/native/*, remote/*}` | Fetch | no | no | `voice/native/*` needs the Host machine's desktop (the plugin refuses a remote origin itself); `remote/*` pairs a phone that then drives the Host outside these roles. |
| `@local/dsh-session-messenger` | none (agent tools only) | — | — | — | Nothing to decide for HTTP. |
| `dsh-telegram-bot` | none (outbound polling only) | — | — | — | Nothing to decide for HTTP. |

**UI-alive run (AC1.3)** must include, as a member: a prompt round-trip, an attachment upload round-trip, and opening the Board.

## View as user (harness-control#2938)

An organization admin or session debugger can look at one person's work, with a reason and on record. harness-control decides who may do it, for whom and until when, and writes the record; the Host asks it and enforces the answer. The [workain-identity README](../../packages/experimental/workain-identity/README.md#views) has the rules of the yes.

A view is not a role of a person. It is a caller of its own, with a closed list of reads (`workain-org-scope/src/views.ts`). Everything else is refused, also what a plugin adds later.

| | In a view |
|---|---|
| sessions | those in which the person drove a turn; a subagent's session belongs to the session that started it |
| names, titles, states of these sessions, and the workspaces that hold them | yes |
| content: messages, also queued ones, open questions, goals, tool results, jobs of the session and their output, feedback, changes, presented results | yes, after harness-control has the session on record |
| search | yes, after harness-control has the text on record |
| files in the folder of an opened session | yes; of files that hold secrets by their name (`.env`, keys, tokens, `.git`, `.ssh`, ..., and copies such as `.env.bak`) only the name, also after a rename in the same turn. The browser keeps no copy |
| agent presets, permission presets, models | yes |
| Board and Forge | no: their lists hold everybody's work, and reading them is not on record |
| goals, slash commands, skills, `@` completion | no: reading them can wake a session or write to its log |
| schedules, `extendedSchedules/invoke` | no: they answer with everybody's tasks, or write through the same action |
| settings, credentials, accounts, terminals (not even that one is open), plugins, session export | no |
| every write, answers to the agent included | no |

- **A view wakes nothing.** `session/follow` ignores `activate`, and the log of a viewed session stays byte for byte the same.
- **Without a yes from harness-control** for 10 seconds, everything is refused and the view's connections end. That covers the end of the view, a lost right and an outage. The page comes back by itself when there is a yes again.
- **To switch it off,** switch it off in harness-control. Without `WORKAIN_HC_URL` the Host admits no view.

Not covered: a secret that is in the session itself, in a job's output, or in a file with an ordinary name; and a process under the Host's uid, which can read the key file and ask harness-control about an open view.

## When access ends

When somebody is removed from the organization or gets another role, workain-identity ends what they have open (harness-control#2947): every WebSocket in every tab with all its streams, and every HTTP request in progress. Other people's connections and running agent turns go on. Somebody who still has access reconnects by themselves with their current role. The [package README](../../packages/experimental/workain-identity/README.md#open-connections) has the rules.

- **Normally:** about a second after harness-control wrote the new `agent-policy.json`, and at most 6 seconds when the person made a request just before.
- **When the Host is told nothing:** 15 minutes after the last request that harness-control signed for the person, plus the up to 60 seconds that the front door reuses a signature.

Not covered:

- a file already downloaded or shown, and a download running at the 15 minute maximum, which finishes;
- what a request had already started, such as an agent turn or a schedule: it goes on under the person's name;
- people who read through something other than this Host's web entry, for example a linked Telegram chat or a liveshare link; each has its own access rules;
- a WebSocket that a plugin accepts by itself, without the core's `/api/remote.mux`. Nobody but the owner passes `requestRejection`, so none is open to people today.

## Not covered by R1

- A process running under the Host's uid can read the key file and mint an assertion for this Host (design §5 A4). Admission stops callers that can reach the loopback port but cannot read `DSH_HOME`.
- Agent tools run in-process as the Host. They are not subject to these roles (R3).
