# @deepseek-ai/dsh-workain-instructions

Puts the instance, organization and workspace instruction layers that harness-control's admins edit (harness-control#2270 M4, R8.5, D14: each layer is edited by the admin of that level) into the system prompt of every session on a Host that harness-control launches for one organization.

## The file

harness-control stores the layers and its sync writes them to `DSH_HOME/.workain/instructions.json`. The write is atomic (temporary file, fsync, rename, mode 0600) and can happen while the Host is running:

```json
{ "version": 1, "instance": "…", "organization": "…", "workspaces": { "<dsh workspace id>": "…" } }
```

Every key except `version` is optional. `workspaces` is keyed by dsh workspace id: harness-control writes the text of its project for each root folder that project imported as a dsh workspace. A workspace whose project has no layer is absent from the map.

The plugin checks the file's inode, size and mtime at every prompt assembly and parses it again only when one of them changes. Because harness-control replaces the file by rename, an edit applies on the next turn with no restart.

| File state | Result |
|---|---|
| absent | no layers (the normal state before an admin writes one) |
| valid | the three sections below |
| invalid JSON, wrong `version`, wrong types, over 256 KiB, unreadable | no layers. One warning per distinct cause, naming the cause, never the text. `ctx.workainInstructions.read()` returns the reason; the admin dry-run shows it on each layer |

## Sections

| Section | Order | Text |
|---|---|---|
| `workain:instance` | 100 | `instance` |
| `workain:organization` | 110 | `organization` |
| `workain:workspace` | 120 | `workspaces[<the session's dsh workspace>]` |

These sit after the harness identity (−1000) and the deployment persona prefix (0), and before every first-party plugin section (500 and up). That is the R8.2 order: core → instance → organization → workspace → plugin sections.

A session's workspace is the one that lists the session. Failing that, it is the deepest workspace whose directory contains the session's working directory; a subagent's child session is placed this way. An assembly with no agent (the admin dry-run) passes `workainWorkspaceId` in its assemble context instead, and `null` there means no workspace.

Text is inserted literally (`interpolate: false`), so a `{{…}}` written by an admin can never fail the assembly. An empty layer contributes nothing.

## Configuration

Mounted only by the organization roles overlay (`workain/host-package/roles.patch.yml`); no shipped profile mounts it.

| Key | |
|---|---|
| `file` | required; the overlay passes `dshHomePath('.workain', 'instructions.json')` |

## Service

`ctx.workainInstructions`: `file`, `read()` (layers or reason), `workspaceIdFor(assembleContext)`, `textFor(layer, assembleContext)`. `@deepseek-ai/dsh-workain-prompt-dryrun` uses it to say why a layer is empty.

## Model Experience

### System prompt

#### What the model sees

The admin-authored layer texts, verbatim, as three separate system-prompt sections between the deployment persona and the first-party guidance. An unset layer adds nothing.

#### Token effect

Each layer costs its own length on every request; nothing is added when the layers are unset.

#### KV Cache effect

The layers sit early in the prompt, so editing one invalidates the prefix cache from that point on for every session, on its next turn. Sessions in different workspaces share the prefix up to the workspace layer.

## Known Limitations and Deferred Work

- Under one session, the workspace layer follows the workspace that lists the session. A session moved between workspaces gets the new layer on its next turn.
- The layers apply to every agent on the Host, including subagents. A preset that declares a complete system prompt replaces them, like every other section.
- The 256 KiB cap (about 64k tokens) only stops a file that would overflow every request. Keeping the layers short is up to the admins and harness-control.
- Versioning, audit and rollback of the layers live in harness-control; the Host only sees the current text.
