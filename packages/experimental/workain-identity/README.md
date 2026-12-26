# @deepseek-ai/dsh-workain-identity

Admits each request to a Host that harness-control launches for one organization. It registers the Host's principal resolver, verifies the gateway-signed `X-Workain-Assertion` against this launch's key file, and admits the caller as a `tenant` principal: `tenantId` is the organization, `subjectId` the harness-control user id, and the role is `tenant-admin` for an organization admin and `tenant-member` for a member. Nobody is admitted as the Host owner. A missing, malformed, wrongly signed, expired, other-organization or other-generation assertion is refused with 401.

The key file is read once at load. harness-control writes a new key and a higher generation before every launch, so the Host verifies against the launch it was started for, and an assertion minted for an earlier launch is refused as stale.

The front door's credential handshake (`GET /?token=`) still mints the launch-token cookie, but only for a request whose assertion was admitted first; the cookie admits nobody while this resolver is registered.

Mounted only by `workain/host-package/roles.patch.yml`; see [ROLES.md](../../../workain/host-package/ROLES.md).

## Configuration

| Key | Meaning |
|---|---|
| `keyFile` | Absolute path of `DSH_HOME/.workain/identity.key`, written by the gateway before each launch. |
| `accessCheckMs` | How often open connections are compared with the members list. Default 1000. |
| `membersSettleMs` | How long a members list must stand before it counts against an assertion issued shortly before it. Default 5000. |
| `maxUnconfirmedMs` | How long a connection lasts without a new assertion for its person. Default 15 minutes. |
| `hcUrl` | harness-control base URL, asked about every view. Without it no view is admitted. |

An unreadable or invalid key file is logged, without any of its content, and every request is refused. The plugin never throws at load, because a Host with no resolver admits everyone as the owner.

## Open connections

An assertion is checked when a request arrives, and a WebSocket outlives it. So the plugin also ends the connections of a person whose access changed (harness-control#2947). It compares each admitted caller with `members` in `agent-policy.json` and with newer assertions:

- **The newer of the list and the assertion decides.** harness-control signs only for a current member. An assertion issued after the list was written wins, so somebody just added is not refused because of an older list. A list written after the assertion wins, also for new requests: the front door reuses an assertion for up to 60 seconds. A removed person is refused with 401, and a former admin is admitted as a member.
- **A list written within 5 seconds after the assertion waits** until it has stood for 5 seconds. It may have been put together just before the person was added; a newer list replaces it by then.
- **A list never raises a role.** A new admin gets the role with their next assertion, which also ends their connections as a member.
- **A missing or broken file ends nobody.** The last good list stays in use, and a broken file is logged once. A role this version does not know counts as no access.
- **Without a new assertion for 15 minutes a connection ends, whatever the file says.** Every HTTP request of any tab brings one, so this meets only people who read without doing anything; their page connects again by itself, with the first attempt after at most half a second. Uploads and downloads in progress finish, except a JSON request whose body takes longer than that to arrive; a call that only waits for its answer is cut off.

An ephemeral assertion is not checked against the list, and its connections end at the maximum. Ending is `ctx.connection.endPeers`; anything else that must end somebody's connections can call it too.

## Views

An organization admin can look at a person's work, read only (harness-control#2938). The assertion then has the role `view-as` and `view: { id, person, expires }`, with the admin's own `uid`. It is admitted as a principal of its own kind, `tenant-view`, never as a `tenant`: so whatever asks about a person or a role does not find one. The Peer is keyed by the view. A view moves nobody's role or last-seen time, and neither the view nor the admin's own tabs end the other.

Being admitted opens nothing. `ctx.workainViews` asks harness-control about one object at a time, by its contract `docs/view-as-user-api.md`:

- **A yes lasts at most 10 seconds**, from when it was asked for. While a view has one, the Host asks again every 3 seconds for the view and each open session. `expires` in the assertion is not used; the view may have been confirmed since.
- **Without a new yes the view's connections end**, and each call is refused until there is one again. A refusal of something that was open ends them at once. No refusal is remembered.
- **A yes is checked** against the key of this launch, the random value of the question, the view, the admin, the person, the object, the organization and the launch.
- `ctx.workainViews.confirmBy(view)` is when the view closes unless the admin confirms it, from the last yes, for a banner in the page.
- At most 20 sessions stay open in a view. One more ends its connections; its page connects again and asks for what it still shows.

`workain-org-scope` decides what a view may read. The service is absent when `hcUrl` or the key file is missing.

## Full access

`ctx.fullAccessAuthority` asks harness-control before a session starts with full access, by its contract `docs/full-access-api.md`: a person turned the mode on, or a child agent of such a session starts. A session that is opened again never has it, so this Host does not ask with the contract's `reopened`. harness-control records the start and then says yes. The question and the yes are signed like those about a view, under prefixes of their own; the yes must repeat the question with its random value and name this organization and launch. Anything else, no answer included, means no. Like `ctx.workainViews`, the service is absent when `hcUrl` or the key file is missing, and then nobody can turn the mode on. Who may do it is not decided here; [dsh-sandbox](../../sandbox/sandbox/README.md) reads that list.

## Service

`ctx.workainIdentity.organizationId` is the organization id from the key file, or `undefined` when the key file is unusable.

Two methods report what this Host knows about a person (since 0.3.1). They only report: taking the lower of a recorded and the current role, and deciding how long an absence is acceptable, belong to the caller. A `TenantPrincipal` can be passed as it is.

```ts
currentRole(person: { tenantId: string; subjectId: string }): 'tenant-admin' | 'tenant-member' | undefined
lastSeenAtMs(person: { tenantId: string; subjectId: string }): number | undefined
```

Read them through `ctx.get`, on **every** check:

```ts
const role = ctx.get('workainIdentity')?.currentRole?.(person)
```

This form needs no `inject` and answers `undefined` on a Host without this plugin or with 0.3.0; `ctx.workainIdentity` throws in a plugin that does not inject it. A reference kept across a reload of this plugin goes on answering from the old record.

### `currentRole`

The role as last verified since the plugin started. Only a verified assertion sets it, and it is never stored.

- **`undefined` means the role is not known**: no request of theirs was verified since the plugin started, or they were forgotten at the bound. It is never a permission. Refuse admin-only actions on it, whatever `lastSeenAtMs` says and whatever role a message recorded. A known role means that a page of theirs made a request since the Host started, not that they were at it.
- Assertions are ordered by when they were **issued**. The front door reuses one for up to 60 seconds, so an older one can arrive after a role change. Only a strictly newer assertion can raise the role. An older or equally old member assertion still lowers it, until a strictly newer one arrives.
- **A demoted or removed admin stays `tenant-admin` here until their next request**, although their connections have ended.
- The order follows the issue times. After the gateway's clock is set back, a promotion can stay invisible: an admin assertion counts only once it is issued later than the newest one seen before. It errs towards the lower role, and ends when the clock catches up or the plugin restarts.
- The order is forgotten when the plugin reloads and when a person is forgotten at the bound. An admin assertion issued before a demotion and still inside its 60 seconds can then be recorded, and stays until the next request.

### Ephemeral assertions

An assertion may carry `ephemeral: true`. It admits its request exactly as without the field, but leaves the person's role and last-seen time as they are. Absent or `false` means an ordinary assertion; anything but a boolean is refused as malformed.

It is meant for requests that harness-control makes itself with a role the person may not hold, such as the prompt preview, which always asks as an admin (workain/harness-control#2859). harness-control will send it for prompt previews, but does not yet. Until then such a request is recorded like any other. A field name spelt any other way is ignored like every unknown field, so the assertion is recorded; a signed test vector shared with harness-control (`tests/people.spec.ts`) pins the spelling on both sides.

### `lastSeenAtMs`

When the person was last seen, in Unix milliseconds on the Host clock, never ahead of it. Only what the person does counts, not that a page of theirs is open. Two things count as seen, and the later one is reported:

- **using an open page**: a click, a key, the mouse wheel or a touch. The page's next API call reports how long ago that was, in the header `x-dsh-user-input-age-ms`, and each input is reported once. The time is that of the input, not of the call. The call must carry a verified assertion that is not ephemeral;
- a message or retry they write, at the moment it is put in a session's queue with their tenant principal. It moves the time only, never the role.

These do not count:

- an open page that nobody touches: its connection, each reconnect (about every 15 minutes, see [open connections](#open-connections)) and the requests it makes by itself. They still refresh the role and those 15 minutes;
- opening or reloading a page, until the person does something in it, and moving the mouse without a click;
- a request without the header: from a script, or from a page loaded before the Host had this version;
- a message whose `source` has a `via`, whatever its value: something else queued it under the person's principal, for example an agent (`via: "agent"`);
- messages from agents, schedules, goals and webhooks, messages with no principal or a `telegram-user` one, and messages of another organization;
- the agent taking a queued message, and steering or editing one, before or after a restart, because the log does not say who did it;
- copies in a fork, and messages loaded from storage;
- **answering a tool prompt.** The log records the outcome (`approval/decided`), and who gave it only for a Forge write. The click or key that gives the answer counts like any other.

Someone never seen counts from the start of `last-seen.json`. For everyone, `personSince` from the agent policy file is used instead when it is later: the time they became a member, or their Telegram link or webhook entry was made. So a time does not mean the person was ever here, and linking an absent person lets their agents act for another absence period.

**`undefined` means there is nothing to report**: the person is of another organization, or the key file is unusable. Treat it as absent.

### Files

Both are in the key file's directory, `DSH_HOME/.workain`.

- **`last-seen.json`** is written by this plugin: `{ v: 1, ws, since, seen: { "<user id>": <unix ms> } }`, mode 0600. It holds ids and times, no name, role or message. It is replaced in one step (temporary file, then rename). A person causes a write at most once an hour, so a restart loses an hour at most. When it is missing or unusable, that is logged and it is started anew: everyone counts as seen at that moment. That includes a file left empty by a power loss: it is not flushed to disk before the rename.
- **`agent-policy.json`** is written by harness-control. Only `version` (1), `members: { "<user id>": "admin" | "member" }` ([open connections](#open-connections)) and the optional `personSince: { "<user id>": <unix ms> }` are read, again whenever the file changes. While one of the two is broken its last good version stays in use, and that is logged once for each broken file; a `personSince` in the future is ignored.

A failure to read or write either file never affects admission. A failed write is logged once and tried again at the next lookup, request or message after a minute. Requests of a page that nobody touches cause no other write.

At most 10,000 people are remembered, in memory and in the file. At the bound the person seen longest ago is forgotten: their role is unknown until their next request, and their time is that of someone without an entry. A time up to an hour ahead of the clock reads as now. One further ahead is not believed: at the next start, lookup, request or message it is replaced for good, the start of the record by now, a person's own time by the start of the record (since 0.3.3). The person's role stays. The plugin cannot tell whether the recorded time or the clock is wrong; see the limits below. One line is logged with the number of times replaced, and no name or id (since 0.3.4).

To tell a new message from an edited or steered one, the plugin registers a Host-only session projection, `workainIdentityMessages`. The core keeps it in each session's checkpoint: the id of every message and the number of the event it first appeared in, no text and no author. No client gets it.

## Model Experience

None: nothing reaches a model request.

## Known Limitations and Deferred Work

- Any process running under the Host's uid can read the key file and mint an assertion (harness-control#2268 design §5 A4). Separate OS users close this.
- `currentRole` learns of a demotion only from the person's next request.
- A process under the Host's uid can change `agent-policy.json`, and with it whose connections end.
- An input is known to the Host only with the page's next API call. Someone who only scrolls through a page is recorded when it calls the Host again, at the latest when it reconnects, and then with the time of the input. If the page is closed before that, the input is lost.
- A clock that is briefly wrong and more than an hour behind loses correct times for good, even if only one lookup happens meanwhile. Everyone whose own time is more than an hour ahead of it then counts from the start of the record. If that start is more than an hour ahead too, it moves back to the wrong time, for people without an entry as well. They can count as absent at once, until they next use a page or write a message, or while `personSince` is later. It never makes anyone present for longer.
- The report comes from the person's own browser. It cannot tell who sits at it, software that drives the browser looks like a person, and someone can send the header themselves. It only ever moves their own time.
- Someone who opens a page and reads it without a click, key, wheel or touch is not seen, nor is input inside an embedded frame.
- A plugin that queues a message under a person's own principal without `via` looks exactly like that person writing. `@workain/dsh-regulation-request` 0.1.1 does this with whoever last prompted the source session, so its request counts as them being seen until it sets `via` (workain/dsh-workain-plugins#29).
- `last-seen.json` and the core's session checkpoints are as open to the Host's uid as the key file. A local process can change or delete them: deleting `last-seen.json` makes everyone present again, and removing a message id from a checkpoint makes that message count as new when someone edits or steers it.
