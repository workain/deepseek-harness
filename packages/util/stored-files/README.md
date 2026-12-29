---
description: "Size limit for a folder of stored files: counts every write, deletes the oldest files that may go, and refuses new ones when that is not enough."
kind: "package-library"
---

# @deepseek-ai/dsh-stored-files

English | [中文](README.zh.md)

## Summary

Use `dsh-stored-files` in a store that keeps files on disk and must not grow without end. `StoredFiles` knows the size of all files in the store, because the store asks for room before each write. When the limit is reached, it deletes the oldest finished files that are at least one day old. When that would not make enough room, it deletes nothing and refuses the write. `runDaily` runs a cleanup pass at startup and then once a day. This is a library: it registers no service and never creates a file.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Create one `StoredFiles` per folder. Report each file from its first byte to its end:

```text
const files = new StoredFiles({ maxBytes: DEFAULT_MAX_BYTES, isPrivate, warn })

if (!files.reserve(path, bytes)) return   // full: do not write, and tell the user so
// … write the bytes; reserve again before each further write …
files.finish(path)                        // complete, may be deleted when old enough
files.drop(path)                          // instead of finish: the file is gone
```

`reload(find)` counts what is really in the folder. Call it at startup, so that files from before a restart count too, and again from time to time, because other processes may have changed the folder. Changes reported during a reload are kept.

```text
const stop = runDaily(() => files.reload(findFiles))
await stop()           // at disposal
```

| Option | Meaning |
|---|---|
| `maxBytes` | Most bytes in the folder; `0` means no limit. `DEFAULT_MAX_BYTES` is 2 GiB |
| `isPrivate(folder)` | Whether only the owner can change this folder; a file in any other folder is not deleted |
| `warn(message)` | Receives a deletion that failed |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation details — click to expand</summary>

| File | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | `StoredFiles`, `runDaily`, and the two constants |

The files are held in memory, ordered by age, so a write never reads the folder. Before a file is deleted, it is looked at again: a symbolic link, a folder, or a file changed within the last day stays. A file that this process still writes is never deleted. Deleting a file that is already gone counts as success; any other failure is reported and the file keeps counting.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [`dsh-subprocess-local`](../../subprocess/subprocess-local/README.md) — limits the complete output of commands.
- [`dsh-spill-local`](../../spill/spill-local/README.md) — limits oversized tool results.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the stores that use it, which say when output was not kept.

#### KV Cache effect

No direct invalidation; the consuming store owns any request-prefix change.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Several processes on one folder count separately** — each sees what the others wrote only at its next reload, so together they can exceed the limit until then.
- **It limits one folder, not the disk** — anything else on the same disk can still fill it.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
