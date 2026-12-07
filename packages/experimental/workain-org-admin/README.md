# @deepseek-ai/dsh-workain-org-admin

## Summary

Connections screens for a Host that harness-control launches for one organization (harness-control#2264 items 1.6 and 1.7). **Organization connections** lets an org admin manage organization and project connections. **My connections** shows a person their own connections and the ones that apply to them. Both pages call harness-control's connection APIs (`docs/connections-api.md` there) from the browser through the dsh door's relay, with the person's own session. The store, the resolver and every decision stay in harness-control. The plugin has no Host half, so no Host code holds a harness-control credential or a connection value.

## Pages

| Page | Route | Who sees it | API |
|---|---|---|---|
| Organization connections: tabs Organization, Projects, Assigned to users | `#/org/connections` | a Peer holding `credentials/describe`: `tenant-admin` under the roles overlay, the owner on a bare Host | contract §3 |
| My connections: own, assigned, project and org connections with a source badge; add; test, rotate, disable or enable, and delete own; which connection applies; my usage | `#/me/connections` | everyone | contract §4 |

Organization and project actions: add, test, rotate, disable or enable, delete, projects (for a `selected` org connection), and usage. The Assigned tab says that assigning a connection to a person is not available yet (roadmap 2.1; harness-control refuses it with `assigned_not_supported`). Hiding the Organization page is not enforcement: a list that comes back with `can_manage: false` is shown without write actions, and harness-control answers a member's write with `403 admin_required`. When harness-control does not list projects, projects are entered by id.

## Writes and confirmation

Through the relay, harness-control holds every write except a connection test and a disable-only change: it answers `202` with an intent, and nothing changes until the person confirms the action on the harness-control origin. The page shows the intent's summary, opens the confirmation in a new window when the person asks, and polls the intent every 1.5 s. It opens only the intent's own confirmation page, `/api/connection-intents/{intent_id}/confirm`, on the trusted harness-control origin (see below); without `confirm_url` it builds that address from `confirm_path`. A `confirm_url` on any other origin or path is refused with a visible error and never opened, and so is every confirmation while the page knows no trusted origin. A confirmed write shows its warnings (such as `broad_wildcard`) or "Saved" and reloads the list; a failed one shows harness-control's message. A cancelled or expired intent, or one lost on a harness-control restart (`410 intent_lost_on_restart`), changed nothing and offers Retry. A sixth open intent is refused (`429 too_many_intents`) with how to free one.

Every request names the organization the door rendered the page for (`X-Workain-Expected-Workspace`, read from `data-hc-ws` on the door's `#__hc_door_id` badge), so a tab left on another organization gets `409 organization_mismatch` instead of acting there. A page without the badge, such as a bare Host, sends no such header.

The trusted harness-control origin is `data-hc-origin` on the same badge when the door writes it. A badge attribute that is not a bare `http`/`https` origin trusts nothing. Without the attribute, the `hcOrigin` setting is used.

A secret field starts empty, is never filled from a stored value, asks the browser not to save it, and is sent in the create or rotate request body. While that write waits for confirmation, the page keeps the request only to retry it; closing the confirmation panel or ending the write drops it. No response type in `src/client/hc-api.ts` has a field that can carry a secret; a row shows only whether a secret is stored. `HcApiError` carries the HTTP status and harness-control's `code` and `message`, never a request body.

## Form checks

These checks come from the secrets after-list (harness-control#2264 comment 7467099781). harness-control still validates every write.

- A `*.` match host whose remainder is a public suffix, such as `*.co.uk` or `*.github.io`, is flagged at org scope before sending. The check uses `tldts` with private domains; harness-control returns its own `broad_wildcard` warning too.
- My connections offers only `user_provisionable` types and each type's `user_kinds`. The admin form marks a type's `org_only_kinds`.
- A label is trimmed, limited to 128 characters without control characters, and refused when another connection of the same owner already has it, ignoring case.

## Configuration

Mounted only by `workain/host-package/roles.patch.yml`; see [ROLES.md](../../../workain/host-package/ROLES.md). It moves to its own repository (placeholder `workain/dsh-org-admin`, DEC-016) once that repository exists.

| Key | Meaning |
|---|---|
| `hcApiBase` | Path of the door's harness-control relay, resolved against the page's base URI. Default `/_frontdoor/hc`. |
| `hcOrigin` | The harness-control app origin, such as `https://app.example`, that confirmation pages open on when the door's badge names none. Default empty: no confirmation is opened until the badge or this setting names the origin. |

## Model Experience

None, as the pages call harness-control from the browser and render the answers; the plugin registers no tool, prompt section, or model input.

#### KV Cache effect

No effect. The package never constructs a model request and never mutates a prompt.

## Known Limitations and Deferred Work

- The pages need the door relay `/_frontdoor/hc/*` (harness-control#2264 1.6/1.7 API, harness-control#2268 R4 D3). On a Host without it, every call fails and the pages show the refusal.
- The door does not write `data-hc-origin` on its badge yet (harness-control `deploy/dsh-door/frontdoor.py`, which knows the origin as `APP_ORIGIN`). Until it does, or `hcOrigin` is set, confirmations are refused.
- An intent the person abandons stays open on harness-control until it expires (120 s); the relay offers no cancel route.
- The table, form and secret field are local stand-ins for UI kit parts K3/K4 (harness-control#2269); they are replaced when the kit ships.
- The admin role is read from `credentials/describe` access until harness-control#2268 R2 adds `identity/whoami`.
- User defaults (secrets design §5.3), the OAuth Connect flow (2.2), creating assigned connections (2.1) and revoke-all (2.7) are not built.
