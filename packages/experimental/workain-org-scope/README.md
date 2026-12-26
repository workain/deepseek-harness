# @deepseek-ai/dsh-workain-org-scope

Organization scope and Host administration for a Host that serves one organization.

- Feeds `ctx.tenantScope` with every session and workspace this Host holds: at boot, when a session is created, when the workspace domain commits a change (taken from the `domain/changed` snapshot, because `workspaceRegistry.list()` is updated only after that event), and every `refreshMs`. No control-plane call is made. A failed rebuild keeps the previous projection, which expires on tenancy's clock and then refuses. The first projection waits until the workspaces were read once, which happens as soon as the workspace registry has loaded; until then every call is refused and an open page tries again (harness-control#3002).
- Contributes the organization roles through `ctx.tenantBindings`: daily-use plugin actions (`schedule/*` except `deleteInactive`, `extendedSchedules/invoke`, `betterWorkspaceTitles/read`) for members and admins; `workain:org-admin-host` (plugins, settings, credentials, dynamic plugins) and `schedule/deleteInactive` for admins. `tests/census.spec.ts` fails when one of the Host-admin namespaces gains an action that is neither granted nor refused in `src/roles.ts`.
- Registers the exact-route admission (`connection.fetch.registerAdmission`): core Fetch routes from `src/routes.ts`, and each mounted plugin's routes from its own `package.json` `dsh.workainRoutes` (or, for packages that cannot carry it, the vetted overlay in `src/vetted-routes.ts`; harness-control#2443 S7), open to members or admins; every other exact route stays owner-only, which means refused for every person. `/api/file` (files and images in chat) additionally needs a `path` inside one of the organization's workspaces, checked by `pathAdmitted` in `src/files.ts`; no Host's home is ever served (harness-control#2905). Format and validation: `workain/host-package/ROLES.md`, "Route grants declared by plugins".
- Limits the folders of new sessions (harness-control#2906). A person, member or admin, who creates or edits a scheduled task that opens new sessions names exactly a workspace of the organization (`src/schedule-calls.ts`). Before any session is created, `src/session-folders.ts` answers the session controller's `api-session/admit-directory` event: a workspace of the organization or the Host's own default folder. After a refusal it pauses the scheduled tasks that name the folder.
- Keeps empty sessions apart (harness-control#2977, #3011; `src/empty-sessions.ts`). It records in a new session's log who started it, taken from the verified caller, and answers the session controller through `ctx.blankSessionPolicy`: a person reuses only an empty session they started themselves. A session without the record, a fork and a session that a scheduled task opened are nobody's and are not reused. To find a person's own empty session it reads the session headers and the stored projection states in memory, and offers at most three candidates; only a candidate that is tried has its log opened. An empty session whose stored state is missing or of another version has its log read too, at most 40 per search, the newest first; the Host logs one line when it leaves some out. When the record cannot be written, the session still opens, and the Host logs one line. A mode that the request marks as the default of the place, such as the folder's (`agentPresetIsDefault`, harness-control#3084), is no wish of the person: while prepared sessions are not listed, their empty session stays as it is if they chose its mode or title, and moves to that default if nobody did. The move is recorded too, so the next default moves the session again.
- Registers the access policy of `tenant-view` callers, an admin who looks at a person's work (harness-control#2938): a closed list of reads in `src/views.ts`, each shown only while harness-control says yes (`ctx.workainViews`). Files that hold secrets by their name (`src/secret-paths.ts`) show their name only. An exact route is open to views when its grant has `view: true`, and no cache may keep its answer.

## Peer board reads

Before each read, Host code calls `ctx.workainPeerBoardAccess.allows(principal, workspaceId, sessionId, source)` with the verified peer's effective role. `board` requires the mounted `dsh-board` package's GET grant for `/api/dsh-board`; `tracker` requires its GET grant for `/api/dsh-board.tracker`. A grant for one source or a mutation does not authorize the other read.

The Host must still recognize the person in this organization. A member can use only member grants, even if the Host now recognizes an admin. An admin must still be an admin. Views, owners and unknown roles cannot use this service. Both IDs must be in the fresh tenant scope, and the live workspace must contain the session. Missing or unreadable facts and disposal deny the read. This check grants no Fetch or Remote access.

Mounted only by `workain/host-package/roles.patch.yml`; see [ROLES.md](../../../workain/host-package/ROLES.md).

## Configuration

| Key | Meaning |
|---|---|
| `listPreparedSessions` | Whether the session list shows everyone an empty session with a title from a person, or one started in another mode than the default. Off by default. The answer reaches the page as the session's `listedWhileEmpty` projection, and both session trees follow it. While it is off, the maker gets back into such a session through "New session", in the mode it has. While it is on, "New session" leaves it alone. |
| `refreshMs` | Full rebuild interval; must be shorter than tenancy's `scopeMaxAgeMs`, or the plugin fails to load (and every tenant call is refused). Default 10000. |

## Model Experience

None: nothing reaches a model request.

## Known Limitations and Deferred Work

- A view does not show goals, slash commands, skills, `@` completion or schedules. The first four can load a sleeping session or write to its log, and the schedule reads answer with everybody's tasks.
- In a view the queue and running state of a session (`session/control`) come from the moment it changes after the session was opened, because the stream sends its first state once, when the page connects.
- Until a session is opened, its row in a view's list shows only the projections in `ROW_PROJECTIONS`. Background jobs without an owner are never shown to a view.
- A view does not say that a terminal is open. `terminal/*` is refused to everybody on this Host.
- `session/attachment` checks the session but not that the image belongs to it, for a view as for everybody. Someone who knows the id of another session's image can read it.
- Board and Forge carry every write in one `.mutate` route, granted whole to members; Forge's grant is interim for its owner (`workain/forge`).
- A folder inside a workspace, a link and a forge working tree are not workspaces, so no new session opens there by path. Sessions that already exist keep their folder.
- `extendedSchedules/invoke` is granted, but the plugin itself refuses non-owner callers until `workain/dsh-automation-plugins` changes.
- `/api/file` serves nothing outside the organization's workspaces, so an image an agent saved elsewhere, for example in a temporary folder, does not show in chat. A path with a `..` segment is refused even when it leads back into a workspace.
- Dynamic-plugin actions are admin-only until harness-control#2268 R3 (F9).
