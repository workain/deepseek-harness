# @deepseek-ai/dsh-workain-identity

Admits each request to a Host that harness-control launches for one organization. It registers the Host's principal resolver, verifies the gateway-signed `X-Workain-Assertion` against this launch's key file, and admits the caller as a `tenant` principal: `tenantId` is the organization, `subjectId` the harness-control user id, and the role is `tenant-admin` for an organization admin and `tenant-member` for a member. Nobody is admitted as the Host owner. A missing, malformed, wrongly signed, expired, other-organization or other-generation assertion is refused with 401.

The key file is read once at load. harness-control writes a new key and a higher generation before every launch, so the Host verifies against the launch it was started for, and an assertion minted for an earlier launch is refused as stale.

The front door's credential handshake (`GET /?token=`) still mints the launch-token cookie, but only for a request whose assertion was admitted first; the cookie admits nobody while this resolver is registered.

Mounted only by `workain/host-package/roles.patch.yml`; see [ROLES.md](../../../workain/host-package/ROLES.md).

## Configuration

| Key | Meaning |
|---|---|
| `keyFile` | Absolute path of `DSH_HOME/.workain/identity.key`, written by the gateway before each launch. |

An unreadable or invalid key file is logged, and every request is refused. The plugin never throws at load, because a Host with no resolver admits everyone as the owner.

## Service

`ctx.workainIdentity.organizationId` is the organization id from the key file, or `undefined` when the key file is unusable.

## Model Experience

None: nothing reaches a model request.

## Known Limitations and Deferred Work

- Any process running under the Host's uid can read the key file and mint an assertion (harness-control#2268 design §5 A4). Separate OS users close this.
- An open WebSocket keeps the role it was admitted with until it closes; revocation push is harness-control#2268 R3.
