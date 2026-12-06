# @deepseek-ai/dsh-workain-org-scope

Organization scope and Host administration for a Host that serves one organization.

- Feeds `ctx.tenantScope` with every session and workspace this Host holds: at boot, when a session is created, when the workspace domain changes, and every `refreshMs`. No control-plane call is made. A failed rebuild keeps the previous projection, which expires on tenancy's clock and then refuses.
- Contributes `workain:org-admin-host` through `ctx.tenantBindings` for `tenant-admin` callers. The role lists plugin, settings, credentials and dynamic-plugin actions explicitly. `tests/census.spec.ts` fails when one of those namespaces gains an action that is neither granted nor refused in `src/roles.ts`.

Mounted only by `workain/host-package/roles.patch.yml`; see [ROLES.md](../../../workain/host-package/ROLES.md).

## Configuration

| Key | Meaning |
|---|---|
| `refreshMs` | Full rebuild interval; must be shorter than tenancy's `scopeMaxAgeMs`, or the plugin fails to load (and every tenant call is refused). Default 10000. |

## Model Experience

None: nothing reaches a model request.

## Known Limitations and Deferred Work

- Members receive no plugin reads; the member read set is decided in the UI-alive run (harness-control#2268 AC1.3).
- Dynamic-plugin actions are admin-only until harness-control#2268 R3 (F9).
