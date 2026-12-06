# Branches, trees and safe writing in sessions — solution design

- **Issue:** workain/harness-control#2263 (dsh W1), step **W1-D**, for operator confirmation.
- **Date:** 2026-12-05. **Status:** proposal; the operator decisions listed in §0.2 are binding and are not
  re-opened here. Russian version: [`branches-in-sessions.ru.md`](branches-in-sessions.ru.md).
- **Scope (widened by the operator, 2026-12-05):** the whole solution — where an agent writes, how a change is undone,
  how it leaves the machine, what children do, how trees live and die (one lifecycle for hc and dsh), what the user
  sees, which component does what, and the build order. The `@workain/dsh-forge` "branches in sessions" setting is
  one part of it.
- **Inputs** (agent-lab-manager unless said): alm#1081 `Tasks/20261205_dsh_branch_worktree_ux/review.md` (**[REV]**)
  and `track-C.md` (**[C]**); alm#1086 `Tasks/20261205_git_in_agents_review/article.md` §4 (**[ART]**), `R5.md`,
  `R5-fork-defects.md` and `knowledge/raw/20261205_git_in_agents/R5-dsh-deep.md` (**[R5]**); secrets design alm#1099
  (`Tasks/20261205_secrets_architecture/`, epic **harness-control#2264**) (**[SEC]**); this fork's code at
  `02609335c3` (**[SRC]**). My own design judgement is marked **[D]**.
- **Not redesigned here:** credential storage, resolution, the git broker and the git HTTPS proxy. They belong to
  hc#2264; this design states what it needs from them (§3.6) and keeps credentials out of trees.

---

## 0. Summary

### 0.1 The design in ten lines

1. **Four independent axes** decide how an agent works ([ART] §4): *where it writes* (in place, scratch folder, draft
   copy, branch, own tree, sandbox), *how a change is undone* (checkpoint, commits, named archive, append-only),
   *how a change leaves* (diff/PR, suggestion, outbox, lock, credential ceiling) and *what children do*. The
   operator's L0–L4 ladder is the **strictness** of the first axis; it applies to git and non-git workspaces alike
   (§2).
2. **One settings model**, organization → workspace → session, where a lower layer may only **tighten** (§3).
3. A writing session in a shared git repository gets **its own tree outside the shared checkout**, branched from a
   **freshly fetched `origin/<default>`**, named by a **template** (§4).
4. The tree type is a setting, `tree.kind`. The default and, for now, only value is a **per-session clone that reads
   the objects of a Host-only pool mirror through alternates** and writes only its own. No object file is hardlinked.
   A linked `git worktree` (of the checkout or of the mirror) is reserved and refused at load until the Host can
   create it without running Git against session-written config (§4.1). **C1 decided (§0.4).**
5. The session's **write sandbox moves from the shared checkout to its tree** (a small `sandbox-policy` patch in the
   fork). Today it is pinned to the session's original directory, which for an imported workspace *is* the shared
   checkout (§4.5).
6. Trees are **flat siblings in the pool, never nested**, so removing a parent never removes a child (R5 U3).
7. **Smart archiving instead of deletion by age** (§5): before any tree is reclaimed, its *whole* state — commits,
   staged and unstaged changes, untracked files and chosen ignored files — is frozen into a named, restorable ref
   `refs/dsh/archive/<session>/<UTC stamp>`. The ref is verified and only then is the tree removed. On wake or resume
   the tree is restored transparently. This is also the disk lever (operator decision 12).
8. **Order rule:** a repository that other trees depend on is reclaimed only after its dependants (§5.6). It comes
   from today's incident: a commit was lost when a host repository was deleted before its linked tree.
9. **The same lifecycle in hc** (§5.9): hc adopts the archive-before-reclaim rule, the order rule, and re-provisions
   or restores a missing tree on wake. Today a woken hc session whose tree is gone does not get it back.
10. **Build order** (§8): W1.0 (this PR: own tree, fresh base, pool outside, write guard, child survival, re-point
    plan) → W1.2 (settings UI, levels, enforcement) ∥ W1.3 (smart archiving, hc + dsh) → W1.4 children → W2 non-git
    modes → W3 outbox and checkpoints.

### 0.2 Binding operator decisions (alm#1081 comments, 2026-12-05)

| # | Decision | Where it lands |
|---|---|---|
| 1 | L0–L4 = where the agent writes in git workspaces; rollback, external actions and children are separate settings | §2, §3 |
| 2 | L1 on a shared checkout behaves as L2; L2 has `ask` and `auto` (tree on first write); L4 = L3 + child policy | §2.5 |
| 3 | Default level from **organization** settings, overridable per **workspace** | §3.1 |
| 4, 5 | Writing children in code: own tree stacked on the parent's branch; sharing only by explicit choice; the **parent agent** chooses the child mode within policy | §2.4 |
| 6, 7 | No "delete clean trees after N days"; **smart archiving** of trees incl. unsaved work to a named restorable ref, restore on wake, governed by settings | §5 |
| 8 | Branch naming is a **template** setting | §3.4 |
| 9 | **One** tree lifecycle for hc and dsh | §5.9 |
| 10 | W1.0 = our own per-session tree in `@workain/dsh-forge`; upstream forge worktree stays off | §4, §8 |
| 11 | Non-git modes (scratch, draft copy, outbox) in the **same** settings model | §2, §3 |
| 12 | Disk regrowth solved through **archiving** idle trees | §5.8 |

### 0.3 What the operator is asked to confirm

| # | Question | Recommendation |
|---|---|---|
| C1 | Session tree = per-session clone reading a Host-only mirror through alternates (strong isolation, own stash/hooks/config) instead of a linked `git worktree` (shared `.git`, cannot be write-protected) | **Decided: setting `tree.kind`, default clone; `worktree` reserved** (§4.1, §0.4) |
| C2 | The fork patch that moves the write sandbox root to the tree (`sandbox-policy`), shipped with the next Host build | **Yes** (§4.5) |
| C3 | Archive refs: pushed to the code host under `refs/dsh/archive/…` when allowed, tracked content only; ignored files (`.env`) stay local only | **Yes** (§5.4) |
| C4 | Default reclaim triggers: session archived, disk pressure, per-workspace cap, and an *idle* policy (sleeping ≥ 7 days). Idle reclaim **archives**, it never deletes | **Yes** (§5.2) |
| C5 | Archive retention: a setting; default last 3 archives of a live session, last 1 after deletion, optional age limit | **Decided: setting** (§5.7, §0.4) |
| C6 | Default level for shared code repositories: L3 once W1.2 and W1.3 are in; L2-auto until then | **Yes** (§3.5) |
| C7 | Re-pointing imported repo workspaces: keep the workspace on the canonical path (protected by the guard) rather than moving it to an anchor clone | **Keep path + guard** (§7.4) |
| C8 | Verb limits (no tag push, no branch delete, no push to the default branch, no force push) on by default for every agent session | **Yes** (§3.6) |

### 0.4 Operator answers (2026-12-05, recorded on harness-control#2263)

| # | Answer | Effect on this design |
|---|---|---|
| C1 | **Decided:** the tree type is a **setting** `tree.kind: clone \| worktree`, default `clone` on a shared server (the operator first asked why not `git worktree`, the industry standard; §4.1 answers it) | §4.1; W1.0 builds `clone` behind the abstraction; `worktree` is refused at load until it is safe (ROAST R1 B3) |
| C2 | Yes | §4.5 |
| C3 | Whose archives are pushed, and where, is a **setting** (the user or workspace decides for user projects) | §5.4, `archive.push` / `archive.push_remote` at every layer |
| C4 | Yes; backlog: admin **disk monitoring** (by org / workspace / user / session: trees, archives) and **disk quotas** per org / workspace / user | §5.2; phases W1.7, W1.8 in §8 |
| C5 | **Decided:** retention is a setting, default last **3** archives for a live session, last **1** after deletion, plus an optional age limit for archives | §5.7 |
| C6 | All values are organization / workspace settings; the proposed values are only defaults | §3.5 |
| C7, C8 | Yes | §7.4, §3.6 |
| Q2 | Yes: hc keeps linked worktrees + archive + order rule; revisit after W1.3 | §5.9 |
| Q3 | Yes: 7 days as an unmeasured start | §5.2 |

---

## 1. The problem

**Symptom** ([C] F9, P9; hc#2263): imported dsh repository workspaces point at the shared canonical checkouts. A dsh
session edits and switches branches there for every other session; two dsh sessions were found running in the
`agent-lab-manager` canonical, and 5 of 6 canonicals were off-main and dirty.

**What the upstream forge worktree does wrong** ([R5] `R5-fork-defects.md`, both builds unless said):

| # | Defect | Answered by |
|---|---|---|
| U1 | A worktree session can write the source checkout (file tool, `cp`, `git -C`); upstream alpha blocks files, the source `.git` stays writable | own clone outside the checkout (§4.1) + sandbox root moved to the tree (§4.5) |
| U2 | Base is local HEAD, never fetched (rc.5) | fresh bounded fetch of `origin/<default>` (§4.3) |
| U3 | Archiving a clean parent destroys a child's nested worktree with uncommitted work | flat pool, never nested (§4.2) + order rule (§5.6) |
| U4 | Archiving removes a tree holding only ignored files (`.env`) | ignored files captured by smart archiving (§5.3) |
| U5 | Force push to the remote `main` with no prompt under Workspace Write | verb limits (§3.6), enforced by the broker/proxy of hc#2264 |
| U6 | The `GIT_CONFIG_KEY_n` scrub broke git (R2, reproduced then) | our git calls set `GIT_CONFIG_COUNT` explicitly and never rely on the scrubbed environment (§7.3) |
| U7 | Pool inside the checkout; no session delete; branches never removed | pool outside (§4.2); lifecycle (§5) |

**Disk** ([C] F4–F5): `.worktrees` at 72 G, `/` at 96% on hc-dev; 335 of 339 active hc trees belong to sleeping
sessions and are never reclaimed.

---

## 2. The model: four axes, and where L0–L4 sits

The four axes are independent ([ART] §4); a real task usually needs one choice on each. Names below are the ones the
settings and the UI use.

### 2.1 Axis 1 — where the agent writes (`placement`)

| [ART] mode | Setting value | What happens | Typical workspace |
|---|---|---|---|
| W0 in place | `in_place` | edits the workspace directory itself | single user, chat, non-shared folder |
| W1 scratch folder | `scratch` | writes only to `<workspace>/.sessions/<session>/` (or a pool folder); promotion to the real place is a visible step | research, generated assets, analysis output |
| W2 draft copy | `draft` | edits a copy of one named file; the original changes only on accept | docx / pptx / xlsx, documents someone owns |
| W3 branch | `branch` | a branch in the same directory, only for a checkout held by one session | single-writer repo |
| W4 own tree | `tree` | own checkout on its own branch, outside the shared checkout (§4) | every writing session in a shared repo |
| W5 sandbox / VM | `sandbox` | separate filesystem and network policy; result returns as branch / patch / PR | untrusted code, background work (later; hangar) |

### 2.2 Axis 2 — how a change is undone (`safety_net`)

| [ART] | Setting | Our implementation |
|---|---|---|
| S1 checkpoint | `checkpoints: on` | dsh `workspace-changes` per-turn git snapshots; must cover shell edits to be trusted (W3) |
| S2 commit history | `commits: encourage` | agent guidance + per-session branch; uncommitted work is protected only by S3 |
| S3 named version / archive | `archive` (§5) | `refs/dsh/archive/…` for git trees; for non-git placements a dated copy under the pool |
| S4 append-only | `append_only: true` | regulated records: placement `in_place`, branching off, no overwrite (later) |

### 2.3 Axis 3 — how a change leaves (`gates`)

| [ART] | Setting | Our implementation |
|---|---|---|
| diff review + PR | `delivery: pr` | agent pushes its branch and opens a PR; **never merges**; default-branch push refused (§3.6) |
| suggestion | `delivery: suggest` | proposals inside a live document (cloud docs; later, needs editor API) |
| **outbox** | `side_effects.<class>: auto \| approve \| forbid` | an external action (send mail, publish, pay, delete remote data, push a tag) is staged as a concrete object; it runs at most once per approval, by an executor the agent cannot bypass; the approval is void when the object changes |
| lock | `lock: per_file` | one writer per unmergeable file; others work on drafts |
| credential ceiling | `git_policy` (§3.6) + hc#2264 | the agent never holds a credential that can do the forbidden thing; enforced where the credential lives (broker / proxy), not in the tree |

The outbox depends on the ceiling: it gates nothing if the agent holds a second credential for the same target
([ART] §4.3).

### 2.4 Axis 4 — what children do (`children`)

| [ART] | Mode | Child works in | Branch | Use when |
|---|---|---|---|---|
| P1 | `own_files` | parent's tree, writes only `findings/<child>.*` | parent's | research, review, writing fan-out |
| P2 | `share` | parent's tree, any file | parent's | readers; writers only by explicit choice (decision 4) |
| P3 | `stacked` | **own tree** from the parent's committed HEAD | `<parent-branch>--<child>` | **writing children in code (default)** |
| P4 | `fresh` | own tree from fresh `origin/<default>` | new | independent tasks, best-of-N |
| — | `read_only` | detached read-only tree at the parent's HEAD, or no tree | none | reviews, audits |
| P5 | `stage_only` | inherits the parent's outbox, may only stage | — | any fan-out over external actions |

- **The parent agent chooses** the mode for each child, within `children.allowed` (decision 5), through a spawn
  parameter (dsh `subagent` tool and hc `spawn_child_session`), because agents bypass UI-only options ([C] P3).
- Role unknown ⇒ treated as a writer. "Same branch in the child's own tree" is impossible in git and never offered.
- `stacked` requires the parent to commit first; the plugin commits nothing for it, it refuses the spawn with
  "commit first" when the parent tree is dirty, unless the parent chose `share`.

**Built (W1.4, dsh):** the dsh `subagent` tool has no plugin extension point for a spawn parameter, so the parent
calls the plugin tool `child_tree { mode, task? }` and passes the returned `cwd` to `subagent`. `share` returns the
parent's tree; `stacked`, `fresh` and `read_only` create the child's tree at once, reserved for the parent's next
child; the first child of that parent that enters it claims it, and nobody else may. A child started without a
prepared `cwd` in its parent's tree gets `children.default` (null: `stacked` at L4, `share` below; when that mode is
not allowed, the first allowed of `stacked`, `read_only`, `fresh`, `share`). Settings `children.allowed` (organization,
workspace narrows to a subset) and `children.default` (organization, workspace). `read_only` is a detached tree at
the parent's committed tip; the child's write root is an empty Host directory beside `trees/`, so the child reads the
tree and cannot change it. `own_files` and `stage_only` are refused at load until per-file write limits and the
outbox exist. A session whose directory is in another session's tree is refused unless that session is its
ancestor (ROAST R2 N1). An unclaimed child tree counts as deleted for archiving when its parent leaves the
workspace or after a day. hc `spawn_child_session` modes ship with the hc part.

### 2.5 Where L0–L4 sits

L0–L4 is the **strictness** of axis 1: how strongly a session is kept away from the shared place. For git
workspaces it selects between `in_place`, `branch` and `tree`; for non-git workspaces the same level selects
between `in_place` and `scratch`/`draft`. That is how the non-git modes stay "harmonious" (decision 11): one ladder,
a mechanism per workspace kind.

| Level | Git workspace | Non-git folder | Binary file in either |
|---|---|---|---|
| **L0** | in place | in place | in place (checkpoints on) |
| **L1** | optional branch, **only if the session holds the checkout alone**; in a shared checkout L1 behaves as L2 (decision 2) | as L0 | as L0 |
| **L2** `ask` | tree offered at session start (one tick) | "work on a copy?" at start | — |
| **L2** `auto` | tree created silently at the **first write** or first git-mutating command | scratch/draft created at the first write | draft created at the first write to it |
| **L3** | tree mandatory: *create* (preselected, name pre-filled, renamed after the first message) or *pick* an existing branch/tree; enforced for API- and agent-started sessions too | always scratch / draft | always draft |
| **L4** | L3 + child policy (§2.4) active by default | L3 + children `own_files` | L3 + `lock` |

"Shared checkout" (for the L1 rule) means: the workspace path is a canonical checkout imported from hc, **or** more
than one live session has it as working directory, **or** the workspace setting `shared: true`. For an imported
workspace the plugin treats it as shared unconditionally **[D]**.

---

## 3. Settings model

### 3.1 Layers and precedence

| Layer | Who sets it | dsh storage | hc storage |
|---|---|---|---|
| System default | the code | plugin defaults | `SYSTEM_DEFAULT_*` |
| **Organization** | org admin | the plugin's row config in the Host profile (`cordis.patch.yml`, edited by dsh's config editor) | org settings (new) |
| **Workspace** | workspace owner / admin | `branchesInSessions.workspaces.<workspaceId>` in the same row | project → folder settings (today's `worktrees_enabled` cascade, extended) |
| **Session** | the user at session start, or the parent agent at spawn | session start options / spawn parameter, recorded in the session log | `spawn_child_session` / new-session modal parameters |

Resolution: start from system, apply organization, then workspace, then session. **Each key has a strictness order**
and a lower layer may only move it towards *stricter*: a session may raise L2 to L3 but not lower L3 to L2; may drop
`stacked` from the allowed child set but not add `share`; may turn `allow_tag_push` off but not on. A loosening value
at a lower layer is **ignored and reported** (settings card warning, and a line in the session notice), never
silently applied **[D]**. An org admin may lock keys (`locked: [level, …]` in the organization layer), which also refuses tightening by a workspace
(for keys where uniformity matters, such as `pool.root`).

Strictness orders (left = loosest): level `L0 < L1 < L2 < L3 < L4`; `l2_mode ask < auto`; placement
`in_place < branch < tree`; base `current_head < pick < fresh_remote_default`; booleans of the "allow" kind
`true < false`; `children.allowed` set inclusion (smaller is stricter); `side_effects` `auto < approve < forbid`.

### 3.2 Schema

```yaml
# @workain/dsh-forge row config → "Branches in sessions" (organization layer).
# The same keys may appear under workspaces.<workspaceId> (workspace layer) and in a session's start
# options (session layer), subject to tighten-only.
branchesInSessions:
  level: L2                     # L0 | L1 | L2 | L3 | L4     (decision 3: org default, workspace override)
  l2_mode: auto                 # ask | auto
  placement:                    # mechanism per workspace kind; "auto" infers the kind (§3.5)
    git: tree                   # tree | branch | in_place
    folder: scratch             # scratch | draft | in_place
    binary: draft               # draft | lock | in_place
  branch:
    template: "{issue?issue-{issue}-}{slug}"   # §3.4
    prefix: "dsh/"              # prepended when the template yields no issue
    rename_after_first_message: true
    allow_pick_existing: true
  base:
    ref: fresh_remote_default   # fresh_remote_default | current_head | pick
    fetch_timeout_ms: 15000
    fetch_fresh_ms: 60000       # skip the fetch if the mirror was fetched this recently
    on_fetch_failure: stale     # stale (use last fetched origin/<default>, say so) | fail
    default_branch: auto        # auto (origin/HEAD) | <name>
  tree:
    kind: clone                 # clone | worktree   (C1, §4.1; workspace may tighten worktree → clone)
  pool:
    root: auto                  # auto = <parent of the canonical>/.worktrees/dsh ; absolute path otherwise
  setup:
    command: null               # e.g. "pnpm install --frozen-lockfile"; runs in the tree, sandboxed
    copy_ignored: []            # ignored files copied into a new tree; empty by default because .env files hold credentials (G1); never pushed
  guard:
    source_write: deny          # deny (sandbox root moved to the tree) | warn
    require: true               # refuse to start a writing step when the guard is unavailable on this Host
  children:
    writer: stacked             # share | own_files | stacked | fresh | read_only
    reader: share
    review: read_only
    allowed: [share, own_files, stacked, fresh, read_only]
    parent_may_choose: true
    unknown_role_as: writer
  git_policy:                   # credential ceiling, §3.6 (SEC G1/G5/G7)
    identity: org_bot           # org_bot | person (acting user) — resolved by hc#2264
    repos: [workspace]          # allow-list: "workspace" = the workspace's own remote; or "owner/name" globs
    push_default_branch: false
    force_push: false
    allow_tag_push: false
    allow_branch_delete: false
    push_branch_pattern: "*"    # e.g. "dsh/*,issue-*"
  archive:                      # smart archiving, §5
    on: [session_archived, session_deleted, disk_pressure, cap, idle]
    idle_after_days: 7          # idle trigger: a SLEEPING session's tree is archived, never deleted
    disk_pressure_free_percent: 10
    cap: { trees_per_workspace: 20, bytes_per_workspace: 20G }
    capture_ignored: [".env", ".env.*"]
    capture_ignored_max_bytes: 50M
    push: when_allowed          # never | when_allowed   — whose archives leave the machine (C3): org / workspace / user setting
    push_remote: origin         # which remote receives refs/dsh/archive/* (e.g. a private backup remote)
    verify: true
    restore_on_wake: auto       # auto | ask | never
    retention: { live_session: 3, deleted_session: 1, max_age_days: null }   # C5, decided
  side_effects:                 # outbox classes (W3)
    email.send: approve
    calendar.write: approve
    ticket.comment: auto
    payment: forbid
    publish: approve
  checkpoints: on               # S1
```

### 3.3 Where the settings are edited

- **Organization:** the plugin's settings card (dsh Plugins page), next to the existing connection table. W1.0 reads
  the row config only (no UI yet).
- **Workspace:** a "Branches in sessions" block in the workspace's own settings, showing for every key the inherited
  value and where it comes from ("org: L3"), the same "effective value" preview the connections UI of hc#2264 uses.
- **Session:** the new-session dialog (§6.1) and the spawn parameter. Only tightening choices are shown.

### 3.4 Branch-name template

Variables: `{slug}` (from the session title; placeholder `session-<4hex>` until the first message), `{issue}` (when
the session names an issue), `{user}` (acting user's login, from hc#2264 identity), `{session}` (8 hex of the session
id), `{workspace}` (workspace slug), `{date}` (`YYYYMMDD`). `{x?…}` renders its body only when `x` is known, so the
default `"{issue?issue-{issue}-}{slug}"` gives `issue-2250-login-timeout` or `dsh/login-timeout` (with `prefix`).

Rules **[D]**: the result is normalised (lower-case, `[a-z0-9._/-]`, no `..`, no leading `-` or `/`, ≤ 100 chars), then
validated with `git check-ref-format`; on a collision a `-2`, `-3` … suffix is added. The tree directory name is the
branch name with `/` replaced by `--` plus `-<session 8hex>`, so the directory never changes when the branch is
renamed by the session. A template the org sets cannot produce the default branch name (refused at save).

**Built (W1.2):** the tree is created before the session's first step, when the first user message is already known,
so the branch is named once, at creation: `{slug}` comes from the session title when one exists, else from the first
user message (URLs and code-host references dropped, Cyrillic transliterated, first six words, ≤ 48 chars), else the
`session-<4>` placeholder; `{issue}` is the first issue the same text names (`#123`, `owner/repo#123`, `…/issues/123`,
`…/pull/123`, `issue 123`, `задача 123`); `{workspace}` is the workspace title's slug. The Host does **not** rename
the branch later: that would run Host Git in a tree the session can write (ROAST R1 rule). A session may rename its
own branch with `git branch -m`; the tree directory keeps its name.

### 3.5 Defaults per workspace kind

Every value below is a **default** of an organization or workspace setting (C6); none is hard-wired.

v1 inference: `.git` present → git; else folder. Binary = file extension list (docx/pptx/xlsx/…). Finer kinds later
([REV] §4.6).

| Workspace kind | Level | Placement | Writer / reader children | Gates |
|---|---|---|---|---|
| Git repo, shared (all imported canonicals) | **L3** after W1.2+W1.3, **L2-auto** before (C6) | tree | stacked / share; reviews read_only | PR, verb limits on |
| Git repo, single user | L2-auto | tree | stacked / share | PR |
| Docs / KB repo | L2-auto (L3 if `main` is PR-only) | tree | own_files / share | PR |
| Non-git folder (research, notes) | L0 (auto) | scratch at L2+ | own_files / share | — |
| Folder with docx/pptx/xlsx | L0 | draft at first write to a binary | lock / share | — |
| Connector-only assistant | L0 | none | stage_only | outbox: send/publish approve, payment forbid |

### 3.6 Credentials, identity, verb limits (SEC G1 / G5 / G7; store and broker in hc#2264)

- **G1 — no credential in a tree.** Nothing the plugin writes into a tree, its `.git/config`, its environment or its
  remote URLs contains a token. Remote URLs are copied from the canonical **with user-info stripped**
  (`https://x-access-token:…@github.com/o/r` → `https://github.com/o/r`). Fetch and push authenticate through a git
  credential helper that asks the gateway (hc#1965 broker now, the git HTTPS proxy with a stand-in later, both
  hc#2264). The plugin's own pool fetch runs as the Host with the Host's helper, never with a token on the command
  line. Ignored files copied into a tree (`.env`) are the user's choice and are never pushed (§5.4).
- **G5 — identity.** `git_policy.identity: org_bot | person` selects which credential the broker resolves for this
  session (the org's service identity, or the acting user's own connection, decision D1 of hc#2264: personal wins
  where the user has one). The commit author is set per tree (`user.name`/`user.email` in the tree's own config) to
  the same identity, so commits and pushes agree.
- **G7 — repo allow-list and verb limits.** `git_policy.repos`, `push_default_branch`, `force_push`,
  `allow_tag_push`, `allow_branch_delete`, `push_branch_pattern` sit next to the levels in the same settings. **They
  are enforced where the credential is used**, not in the tree: a pre-push hook inside the tree is writable by the
  agent and is advisory at best. Enforcement points, in order of arrival:
  1. hc#2264 phase 1 broker: refuses to answer `git credential fill` for a host/repo outside `repos` (repo-path
     matching, hc#2264 item 1.8);
  2. hc#2264 phase 3 git HTTPS proxy: parses the push's ref updates and refuses tag creation, deletion, non-fast-
     forward, and updates of the default branch or of refs outside `push_branch_pattern`;
  3. until then, the code host's own branch protection on the default branch (an org runbook item), and the
     plugin's advisory pre-push hook, labelled as advisory.
  The plugin hands the resolved policy to the gateway per session (§7.1); hc#2264 owns the check.

---

## 4. Session trees

### 4.1 Tree type: clone reading a Host-only mirror (C1, setting `tree.kind`)

`git worktree` is the standard on a developer's own machine, where one person owns the repository and every tree.
Here the repository is shared by many sessions on one server, which changes three things: a linked tree must write
the common `.git` to commit; deleting the host repository loses the linked trees' state (today's incident); and
stash, hooks and config are shared. The tree type is therefore the setting `tree.kind`:

- `clone` (default, and the only accepted value in W1.0): a clone made with `git clone --shared` from the pool
  mirror. It reads the mirror's objects through `objects/info/alternates` and stores only the objects the session
  creates. The session's write root is the tree; the mirror, the registry and the source checkout are outside it.
- `worktree` (reserved, refused at load): a linked worktree of the mirror. A linked worktree writes its common
  repository, so the session would need the mirror writable; the Host's next `git fetch` there would then read
  session-written config (`remote.origin.uploadpack`, `core.sshCommand`, `credential.helper` run commands on the
  Host) and the next session's "fresh" base could come from a session-written ref. It returns only with a design in
  which the Host never runs Git against a repository a session can write.

No object file anywhere in the pool is hardlinked. A hardlink shares the inode, and the session owns the inode's
mode, so a session writing a pack file in its own `.git` would write the same file in the mirror and the canonical
checkout (ROAST R1 B1). The mirror is built from the canonical with `--no-hardlinks` (one copy of the history per
workspace), and Host Git in the mirror runs with `gc.auto=0` and `maintenance.auto=false`, so no automatic gc drops
an object a tree still reads.


A linked `git worktree` keeps its objects, refs, config and hooks in the **common** `.git` of the checkout it was
created from; committing in the tree writes there. So a linked tree of the canonical can never be write-protected
from its session (R5 U1: `git -C <source> commit`, `update-ref main`, config and hook writes all succeeded). A
linked tree of *any* shared repository has the same property against its siblings.

| | Linked worktree of the canonical (upstream, hc today) | `worktree` of the pool mirror (reserved) | **`clone --shared` of the Host-only mirror (default)** |
|---|---|---|---|
| Session can write the canonical's `.git` | yes | no | **no** |
| Session can write config or refs the Host's Git reads | yes | yes (mirror) | **no** |
| Session can write sibling sessions' refs/config/hooks | yes | yes | **no** |
| Shared stash ([REV] §4.5 K4) | yes | yes | **no, own stash** |
| Disk for history | shared | shared | **one mirror copy per workspace; trees hold only their new objects** |
| Depends on another repository staying alive | yes (host) | yes (mirror) | **yes (mirror, read-only to the session)** |
| One branch checked out once across trees | enforced by git | enforced by git | enforced by the plugin's registry |

Trees depend on the mirror, so the mirror is never gc'd, pruned or removed while a tree that reads it exists; the
order rule (§5.6) covers it. Trees are found only at the Host's own pool paths: a working directory is matched
against the `trees/` directory of each workspace's pool (computed from the workspace registry and settings), the
first path segment below it names the tree, and the registry beside `trees/` must list it. A registry or `ws-*`
directory created inside a tree is never read (ROAST R1 B2). The source of a tree is the workspace's own checkout,
probed at the workspace path, never at a directory the session chose.

### 4.2 Pool layout (outside the checkout, flat)

```
<pool.root>/                         default: <parent of canonical>/.worktrees/dsh  (e.g. harness-projects/1/.worktrees/dsh)
  ws-<workspaceId>/
    mirror.git/                      bare, plugin-owned; origin = canonical's remote URL without credentials
    trees/
      <branch-as-dir>-<session8>/     one per session; a full clone (own .git) — children are siblings here
    archive.json                     registry: tree ↔ session ↔ parent ↔ branch ↔ base ↔ state ↔ archive refs
```

- The pool root is refused if it is inside the canonical checkout or inside any directory whose ancestors contain a
  `package.json` with a `workspaces` field (the npm launch hazard, §7.3).
- Children's trees are **siblings**, never under the parent's tree, so a parent's removal cannot take them along
  (U3). The registry records the parent link for the order rule (§5.6).
- hc's reaper and `du` already watch `harness-projects/1/.worktrees`, so dsh trees are visible to them ([C] P1).

### 4.3 Base: fresh `origin/<default>`, bounded

1. Ensure `mirror.git` (first time: `git clone --bare --local --no-hardlinks` from the canonical — no network; then set
   `origin` to the canonical's remote URL with credentials stripped).
2. `git fetch origin +refs/heads/<default>:refs/remotes/origin/<default>` in the mirror, killed after
   `fetch_timeout_ms`; skipped when the last successful fetch is younger than `fetch_fresh_ms`.
3. On failure: `stale` uses the mirror's last `origin/<default>` and says so in the notice ("base `abc1234` from
   2026-12-04 10:12, fetch failed"); `fail` refuses the step with the reason. **Never the canonical's local HEAD**
   (U2), unless the setting `base.ref: current_head` was chosen explicitly.
4. Default branch: `origin/HEAD` of the mirror, else of the canonical, else `base.default_branch`.

All plugin git calls disable hooks (`core.hooksPath=/dev/null`), the fs monitor and configured filters, as upstream
does ([SRC] `worktree/src/index.ts`).

### 4.4 When the tree is created

| Level | Moment |
|---|---|
| L0 / L1 (exclusive) | never |
| L1 on a shared checkout, L2-ask after "yes", L3, L4 | before the session's first step (the first turn is held by `agent/pre-step` until the tree is ready) |
| L2-auto | at the first write or git-mutating command (W1.6). **W1.0 approximation:** at the first step, as L3 |

Sessions that start *inside* an existing pool tree (a dsh subagent inherits its parent's current directory) are not
given a new tree only when the child mode says so (§2.4, W1.4); a session in a tree that is not its own or an ancestor's is refused.

### 4.5 Write guard: the sandbox root follows the tree (C2)

In this fork the `workspace-write` boundary is the session's **immutable header cwd** ([SRC]
`sandbox-policy/src/index.ts`, `sessionWorkspaceRoot`). For a session in an imported workspace that is the canonical
checkout, whatever directory it later moves to. Hence the guard:

- **Fork patch (small):** `sandboxPolicy.confineWorkspaceRoot(session, directory)`, a runtime registration like the
  existing `registerWritableRoot`: while registered, the session's `workspace-write` root is `directory` instead of
  its header cwd. Disposal restores the default. Registered again on resume (§5.5).
- The plugin registers the tree as the root and moves the session's working directory into it
  (`workingDirectory.set`). The canonical checkout, **including its `.git`**, is outside every writable root of the
  session; the tree's own `.git` is inside it.
- `guard.require: true` (default): if the Host lacks the patch, the plugin refuses the writing step with a clear
  message instead of pretending to protect.
- **Not covered, stated plainly:** `danger-full-access` mode (the user explicitly lifts the sandbox); a Host whose
  sandbox backend is off (R5 saw Landlock "partial enforcement"; the live org Host's mode is unverified, [REV] K10);
  reads (the canonical stays readable, which is intended).

---

## 5. Lifecycle and smart archiving (one contract for hc and dsh)

### 5.1 States

```
          create                      reclaim trigger (§5.2)
  none ──────────► active ◄──────► sleeping ─────────────► archived ──► (restore on wake / resume) ──► active
                     │  ▲                                     │
                     │  └──────────── resume (tree present) ──┘ (tree absent ⇒ restore)
                     └── session deleted ──► archived (final) ──► retention (§5.7)
```

A tree is **never removed without a verified archive** of its full state. "Clean and pushed" trees are archived
too: the archive is then a single ref to the pushed commit, cheap, and keeps restore uniform.

### 5.2 When (triggers) — `archive.on`

| Trigger | Fires when | Notes |
|---|---|---|
| `session_archived` | the user archives the session | dsh `workspace/session-archived`; hc folder/session archive |
| `session_deleted` | the session is deleted | dsh has no delete event (U7); the plugin's sweep detects a session id that left its workspace's session list. A subagent is never in that list, so its tree counts as deleted only when the nearest ancestor that is in the list (followed through recorded parents) has left it |
| `idle` | the session has been **sleeping** ≥ `idle_after_days` | replaces "delete after N days" (decision 6): archive, never delete; a live session is never touched |
| `disk_pressure` | free space on the pool's filesystem < `disk_pressure_free_percent` | longest-sleeping trees first; never a live session |
| `cap` | a workspace exceeds `trees_per_workspace` (`bytes_per_workspace` comes with the quotas, W1.8) | same order as disk pressure |
| manual | "Archive this tree" in the UI / an admin script | |

### 5.3 What is captured

**Built (W1.3, dsh):** capture runs in a Host-owned scratch repository beside the pool, never in the tree's own
repository: the tree's `HEAD`, refs and `packed-refs` are read as text (a `.git` that is not a real directory is
refused), its index is copied and read through `GIT_INDEX_FILE`, its object directory and the mirror are
alternates of the scratch repository, and the files are read with `--work-tree` and literal pathspecs, so a file name such as
`:(glob)*.env` names only itself. No config, hook, filter or
fsmonitor from the tree runs on the Host. The archive commit is built there and fetched into the mirror.

One **archive commit** per reclaim, built without touching the tree's index or files:

```
A  (refs/dsh/archive/<session>/<YYYYMMDDTHHMMSSZ>)
├─ parent 1: H   — the branch tip (all commits, pushed or not)
├─ parent 2: I   — a commit of the staged index (tree = `git write-tree` of the real index)
└─ tree:     W   — the working state: tracked changes + untracked files (`git add -A` into a temporary index)
                   + ignored files matching capture_ignored, under capture_ignored_max_bytes
message: "dsh archive" + trailers: Dsh-Session, Dsh-Workspace, Dsh-Branch, Dsh-Base, Dsh-Parent-Session,
         Dsh-Ignored-Captured (list), Dsh-Ignored-Skipped (list with sizes), Dsh-Reason, Dsh-Host
```

It is `git stash create` extended with untracked and chosen ignored files, and it never changes the tree. Files that
are ignored and **not** in the capture list (`node_modules/`, build output) are not archived; the archive lists the
skipped top-level paths and their sizes so nothing disappears silently (U4) **[D]**. Submodules: their recorded
commit is captured, their working changes are not (listed as skipped).

### 5.4 Where it is stored, and pushing (C3)

**Built (W1.3, dsh):** `archive.push` defaults to `never` until `git_policy` (§3.6) exists; `when_allowed` pushes the
tracked variant, stored in the mirror as `refs/dsh/archive-tracked/<session>/<stamp>`.

- **Always** in the pool mirror (`mirror.git`), outside the tree: `git -C mirror.git fetch <tree> A:refs/dsh/archive/…`
  plus the branch as `refs/dsh/branches/<session>/<branch>`. The mirror survives the tree.
- **Pushed** to `archive.push_remote` when `archive.push` allows (a setting at organization, workspace and, for a
  user's own projects, user level, C3) and `git_policy` permits pushing that repo: only a *tracked*
  variant `A'` (same as A but with ignored files removed from W) goes to `refs/dsh/archive/<session>/<stamp>`;
  ignored files (`.env`) **never leave the machine**. Custom refs outside `refs/heads` do not appear as branches and
  do not trigger CI on GitHub.
- hc trees store into their canonical's `.git` under the same ref namespace today (hc has no mirror), and push the
  same way.

### 5.5 Verify, reclaim, restore

**Built (W1.3, dsh):** verify checks the stored A, H and I against the capture and that every object is in the
mirror, then captures again; a change starts one more attempt, a second change fails the archive and the tree
stays. Restore runs before the session's next step. `restore_on_wake: ask` is refused at load until the restore
card exists; there is no restore notice to the model yet (the registry and `session_tree` show `restoredFrom`).
The registry row records failures as `archiveError`. The mirror itself is never reclaimed.

1. **Verify** (`archive.verify`): re-read the ref from the mirror, check `A^{tree}` equals the captured W and that
   `H` is an ancestor of the stored branch ref; then recompute W from the tree once more — if anything changed since
   capture (a late write), capture again. Only after a successful verify is the tree removed.
2. **Reclaim:** remove the tree directory (`rm` of a self-contained clone; for hc, `git worktree remove --force` after
   verify), mark the registry row `archived` with the ref.
3. **Restore** on wake/resume (`restore_on_wake: auto`), on the plugin's `agent/created` (source `resume`) or, in hc,
   on wake: clone from the mirror into the **same path**, check out `refs/dsh/branches/<session>/<branch>` as the
   branch, then `git read-tree` I into the index and check out W into the files (untracked and ignored files come
   back as files), re-register the guard. The session gets one notice: "Tree restored from archive `<ref>`; branch
   `<b>` at `<H>`; 3 uncommitted files and `.env` restored." `ask` shows a card instead; `never` leaves the
   session in a read-only state with a "Restore" action.
4. **Failure** at any step leaves the tree in place and the row `archive_failed` with the reason; the next trigger
   retries. Disk pressure never escalates to deleting an unverified tree.

### 5.6 Order rule: dependants before hosts

A repository is reclaimed only when nothing still depends on it. Dependants are found from the repository itself, not
from memory: `git worktree list --porcelain` (linked trees), `objects/info/alternates` of other repos in the pool
(`--shared`/`--reference` clones), and the registry's parent links. Procedure: archive and reclaim every dependant
first, then re-check, then the host. If a dependant cannot be archived, the host is **not** reclaimed. This is what
would have prevented today's lost commit (host repo deleted before its linked tree) and R5 U3 (a parent removed with
its nested child). Every dsh tree reads the mirror through alternates, so the mirror is a host with dependants: it
is reclaimed only after all its trees. The rule is also required for hc's linked worktrees.

### 5.7 Retention (C5, decided)

Archives are small next to trees (shared objects, one commit). A session gets several archives only when it is
reclaimed, restored and reclaimed again; each one is the state at that reclaim. Retention is a setting
(`retention.live_session: <count> | all`, `retention.deleted_session: <count> | all | none`,
`retention.max_age_days: <days> | null`). Defaults: the last **3** archives of a live session, the last **1**
after the session is deleted, no age limit. An age limit applies to archives only; trees are never deleted by age
(decision 6), and the newest archive of a live session is never removed by age. A pushed archive follows
the same rule on the remote; deletion of remote archive refs is a branch-delete-class verb and goes through the
same policy as any other ref deletion.

### 5.8 Disk lever

Archiving an idle tree removes its checkout and its ignored dependencies (`node_modules`, build output) and leaves a
ref. With [C] F4's numbers (335 sleeping trees among 339 active) the idle trigger is the reclaim; it is safe because
the archive keeps unsaved work and restore is automatic. hc#2259 (slimming ignored dependencies of idle trees) stays
as the lighter first step: slim at 7 days, archive at `idle_after_days`.

### 5.9 What changes in hc (decision 9)

| Today in hc ([C] §2.1; hc#2259) | Under the one contract |
|---|---|
| Sleeping trees are never reclaimed; GC treats hibernated as alive | `idle` trigger archives them (archive, not delete) |
| On delete: clean → remove; ahead → `pending_push_check`; dirty → `orphaned_dirty` (kept) | every reclaim = verified archive, then remove; no `orphaned_dirty` limbo |
| Wake does **not** re-provision a missing tree (the session starts in a directory that no longer exists, or in the folder) | wake restores from the archive ref, or re-provisions from the branch, before the session's first turn |
| hc#2259 slims ignored deps only; wake waits up to k hourly passes for rehydrate | keep slimming; restore-on-wake also reinstalls via the folder's `setup.command` at once |
| Per-folder cap counts removable rows only, no byte cap | count + byte cap per folder; reclaim = archive |
| No order rule in delete/reap | dependants before hosts, in the reaper and in folder delete |
| Children: MCP spawn always a fresh tree; CAO handoff shares | `spawn_child_session(isolation=…)` with the §2.4 modes, chosen by the parent within folder policy |
| Policy session > folder > project > system, loosen allowed | org → project/folder → session, tighten-only, same keys as dsh |

hc keeps linked worktrees for its own trees for now (moving to clones is possible but not required by this design);
the order rule and archive-before-reclaim are what make linked trees safe to reclaim.

### 5.10 Comparison

| | Trigger | Captures | Where | Restore | Ignored files |
|---|---|---|---|---|---|
| Hermes ([ART] §1.4) | sweep removing a worktree | dirty or unpushed work, committed to a hidden archive ref | `refs/hermes/archive/…` in the repo | from the ref, by hand | **not** archived |
| Codex app ([ART] §1.4) | keeps the 15 newest managed worktrees | snapshot before deleting | app-managed | from the snapshot | — |
| dsh upstream ([R5] A5) | archive | nothing; clean tree removed, dirty kept silently | — | "Restore worktree" only if the page saw the removal; uncommitted lost | destroyed (U4) |
| hc today | delete only | nothing | — | none on wake | — |
| **This design** | archived / deleted / idle / disk / cap | commits + index + working state + untracked + chosen ignored | mirror, and remote (tracked only) | automatic on wake/resume, same path | chosen ones captured (local only); the rest listed |

---

## 6. UX

### 6.1 What the user sees and is asked

| Moment | Shown when | What the user sees / is asked | Default |
|---|---|---|---|
| Session start | L3 / L4, git | **[Create `dsh/<slug>` from fresh `main` ✓]** · [Pick existing ▾]; one line: "Works in its own copy; the shared folder stays untouched." | Create; Enter proceeds |
| Session start | L2-ask, git | tick "Work in my own copy (branch)" | off |
| Session start | L2-ask, non-git | "Write into a session folder, or directly?" | session folder |
| Session start | L0, L1 exclusive, L2-auto | nothing | — |
| Session start | API / agent-started | nothing; L3 auto-creates | — |
| First write | L2-auto | nothing; status chip "Own copy `dsh/<slug>` created from `main` (3 min old)" | — |
| First write to a binary | `binary: draft` | "Edit the original or a copy?" | Copy |
| Pick existing | branch used by a live session | "Branch is in use by session X. Start a child branch on it?" | Yes (stacked) |
| Child spawn | parent at L2+ | user-started: mode preselected by role, "Share my copy" with the warning "a branch switch by the child moves yours"; agent-started: no question, mode is the parent's choice within policy | policy |
| Resume after sleep | tree present | status: branch · base age · unpushed count | — |
| Resume after archive | tree archived | notice "Restored from archive (3 uncommitted files, `.env`)"; `ask` mode shows Restore / Read-only | auto |
| Session end / archive | dirty or unpushed | "Archived with your unsaved work (restorable)"; actions: Open PR · Restore · Discard archive | — |
| External action | `side_effects: approve` | outbox card: what exactly (recipient, amount, ref list) · Approve / Edit / Reject | — |
| Guard unavailable | Host lacks the patch, `guard.require` | "This Host cannot protect the shared folder; writing is blocked. Ask the admin to update the Host." | — |
| Loosening ignored | lower layer tried to loosen | settings: "Workspace sets L2, org requires L3 — L3 applies" | — |

Words: "copy" and "own folder" for non-developers; "branch" and "worktree" only in git workspaces ([REV] §4.8). Few
questions by design: hc's base picker was used 0 times in 527 sessions ([C] F6).

### 6.2 Five flows

**F1 — code session in a shared repository (`harness-control`, L3).** Open session → create preselected → Enter. The
plugin fetches `origin/main` (≤ 15 s), clones the session tree in the pool, moves the session and its write sandbox
there, runs setup, releases the first turn. The agent renames the branch after the first message
(`issue-2250-login-timeout`), commits, pushes (credential via the gateway; no tag, no default-branch push), opens a
PR, never merges. Archive at the end: clean and pushed → a one-ref archive, tree removed; dirty → full archive,
restorable. The canonical checkout is never written.

**F2 — research session (non-git folder, L0 → scratch at L2).** No dialog. Output goes to the session folder;
checkpoints on. Three children in `own_files` write `findings/<child>.md`; the lead writes `report.md`. Publishing
into the KB repo is a separate step that applies that repo's level (own tree, PR).

**F3 — deck.** (a) Marp/Slidev in a repo: git, L2-auto, children own `slides/NN-*.md`. (b) `deck.pptx` in a folder:
"Edit the original or a copy?" → copy; with several agents → `lock`, never two writers on one binary; the original
is replaced only on accept, with the previous version archived (S3).

**F4 — parent with children (code, L4).** Parent on `issue-2250-auth` commits WIP. Writer child A → `stacked`: own
tree on `issue-2250-auth--tokens` from the parent's HEAD (sibling directory in the pool). Reviewer child B →
`read_only`. Two best-of-N variants → `fresh`. A finishes; the parent merges `--tokens` locally (fetching from A's
tree) and tests. Archiving the parent archives the parent's tree only; A's tree remains (U3), and if A is reclaimed
later it is archived first.

**F5 — assistant with an outbox.** The agent drafts three emails → three outbox cards → approve / edit / reject;
sending is idempotent; children may only stage. A `payment` action is refused by policy (`forbid`).

---

## 7. Architecture

### 7.1 Components

| Component | Role |
|---|---|
| `@workain/dsh-forge` (this plugin) | settings resolution (org → workspace → session); pool, mirror, fetch; tree create / restore / archive; registry; guard registration; notices; spawn-parameter handling for children (W1.4); hands the session's `git_policy` to the gateway |
| dsh core hooks | `agent/pre-step` (hold the first step until the tree exists; refuse when the guard is required and missing), `agent/created` (resume: re-register guard, restore if archived), `workspace/session-archived` (archive trigger), `working-directory/access` (L2-auto first write, W1.6), `workingDirectory.set` |
| dsh `sandbox-policy` (fork patch) | `confineWorkspaceRoot(session, dir)`: the write root follows the tree |
| hc gateway | settings for hc folders; worktree lifecycle (`worktrees.py`) adopting archive-before-reclaim, order rule, restore on wake; the credential broker / git proxy and verb policy (hc#2264) |
| hc hangar (native rail) | launches into the restored tree's cwd; wake path calls restore before the first turn |
| git | all storage: mirror, trees, archive refs; no plugin database |

### 7.2 Data stored

| Data | Where | Format |
|---|---|---|
| Org settings | Host profile `cordis.patch.yml`, plugin row config | YAML (§3.2) |
| Workspace overrides | same row, `workspaces.<id>` | YAML |
| Session choices | session log (plugin record) | JSON record `workain-forge/tree` |
| Tree registry | `<pool>/ws-<id>/archive.json` (atomic write) + the session log record | JSON |
| Archive | `refs/dsh/archive/<session>/<stamp>` in `mirror.git` (and remote, tracked only) | git commit (§5.3) |
| Branch backup | `refs/dsh/branches/<session>/<branch>` in `mirror.git` | git ref |
| Credentials | **none** in any of the above (G1) | — |

### 7.3 Failure modes and guards

| Failure | Guard |
|---|---|
| U1 session writes the canonical or its `.git` | clone outside the checkout + sandbox root moved to the tree; `guard.require` |
| U2 stale / dirty base | fresh bounded fetch; stale fallback is announced, never the local HEAD |
| U3 parent removal destroys child | flat pool; order rule |
| U4 ignored-only tree removed | archive captures chosen ignored files and lists the rest; no removal without verified archive |
| U5 force push to `main` | verb limits enforced by broker/proxy (hc#2264); branch protection meanwhile |
| U6 git broken by environment scrub | plugin git calls build their own environment (`GIT_CONFIG_COUNT` set explicitly, `GIT_TERMINAL_PROMPT=0`), never inherit the scrubbed one |
| U7 pool inside checkout, no delete, branches kept | pool outside; delete trigger; branch backup + archive, local branch removed with the tree |
| **npm-workspaces launch hazard:** `npm exec` (and `npx`) fails anywhere inside a repo whose `package.json` `workspaces` glob matches a non-package file (deepseek-harness: `vendor/*` matches `vendor/CLAUDE.md`) | the plugin never runs npm inside a tree; pool root refused under an npm workspace root; `setup.command` documented to use `pnpm` / `npm --workspaces=false`; a session tree of such a repo gets a notice line |
| Shared stash across linked worktrees | per-session clones have their own stash; hc linked trees: agent guidance "never bare `git stash`" |
| Host repo deleted before its linked tree | order rule (§5.6), in dsh and in hc's reaper/delete |
| Two sessions pick the same branch | registry lock + the mirror refuses an existing `refs/dsh/branches/*/<b>` owned by a live session; offer stacked child |
| Concurrent create / archive on one tree | per-path serialisation (as upstream's `exclusiveCheckout`) |
| Fetch hangs or needs a prompt | timeout kill; `GIT_TERMINAL_PROMPT=0`; announced stale base |
| Disk full during archive | archive fails, tree kept, reason recorded; never delete on failure |
| Host without the sandbox patch | `guard.require: true` blocks writing steps with a clear message |
| `danger-full-access` | not guarded, by the user's explicit choice; the notice says so |
| Canonical remote URL holds a token | stripped before copying; the stripped URL is what trees see |

### 7.4 Re-pointing imported repo workspaces (C7)

hc's `scripts/dsh_import_workspaces.py` made each canonical checkout a dsh workspace path. Two options:

| | A. Keep the path, guard the sessions (**recommended**) | B. Move the workspace to an anchor clone |
|---|---|---|
| What changes | workspace overrides set `level ≥ L2` for every imported repo workspace; with the guard, no session writes the canonical | `workspace.json` `path` → `<pool>/ws-<id>/anchor` (a plugin-owned clone on `origin/<default>`) |
| Existing sessions | unaffected | their header cwd stays the canonical; their membership must be carried by `sessionIds`; risk of orphaning |
| Needs Host stop | no (row config edit) | yes (store edit) |
| L0 sessions in that workspace | not offered (L0 refused on shared) | would write the anchor, not the canonical |

The W1.0 script implements both as a **plan generator** with dry-run by default; `--apply` needs an explicit
`--dsh-home`, refuses while the Host holds the store, and backs up what it changes. It is **not run against the live
Host** in this work.

---

## 8. Phased build plan

Sizes: S ≤ 1 day, M ≤ 3 days, L > 3 days.

| Phase | Delivers | Size | Operator can then |
|---|---|---|---|
| **W1.0** (this PR) | own per-session tree in `@workain/dsh-forge`: settings read org → workspace (level, tree kind, template, base, pool); plugin-owned mirror with fresh bounded fetch; tree = `clone --shared` of a Host-only mirror outside the canonical (no hardlinks; `worktree` refused); first step held until ready; write guard (`confineWorkspaceRoot` patch); children's trees flat (survive a parent's archive; W1.0 removes nothing); re-point plan script (dry-run); tests with mutations | M–L | enable the plugin's tree mode on a workspace: a new dsh session in `harness-control` works in its own tree from fresh `main`, the canonical is untouched |
| W1.1 | settings: organization → workspace → session (session tightens only; a subagent inherits its parent's), `locked` keys, per-key sources, auto-L0 for non-git workspaces, effective values per workspace in the plugin card (read-only), plugin typecheck | S–M | see per workspace which level applies and why |
| W1.2 | **built:** branch named at creation from the title or the first user message (`{slug}`, `{issue}`, `{workspace}`), tree mandatory for agent- and API-started sessions at L2+ (both L2 modes, no dialog), confinement kept when the working directory moves. **Later:** L2-ask tick in the new-session UI (the L3 create-or-pick dialog is W1.5), editable settings UI, `git_policy` handed to the gateway (§3.6 deferred, DEC-009) | M + M | branches carry readable names; agent sessions cannot skip the tree |
| W1.3 | smart archiving lifecycle, dsh **and** hc: triggers, capture, verify, push, restore on wake/resume, order rule, retention, cap; hc wake re-provision. **Built (dsh):** triggers `session_archived`, `session_deleted`, `idle`, `cap`, `disk_pressure` on a sweep; capture in a Host-owned scratch repository; verify, reclaim, restore before the next step; retention; tracked-only push (off by default). The hc part ships after the wave-1 hc batch | M (dsh) + M (hc) | reclaim disk safely; sleeping trees stop accumulating; L3 can become the default (C6) |
| W1.4 | child modes in dsh `subagent` and hc `spawn_child_session`, parent chooses within policy; L4 preset. **Built (dsh):** `child_tree` tool (`share`, `stacked`, `fresh`, `read_only`), `children.allowed` / `children.default`, L4 default `stacked`, foreign-tree refusal (R2 N1) | M | stacked children for code |
| W1.5 | L3 "create or pick" start dialog: pick an existing branch/tree or create one. **Built (dsh):** new-session option at L3/L4 (create preselected; pick lists session-tree branches and `origin` branches); a picked `origin` branch is checked out under its own name, a branch held by a session tree gets `<branch>--<session>` on its committed tip; the default branch, `HEAD`, `refs/…` and names with a part starting with `-` or `.` are refused with the reason | M | attach to an existing branch/tree |
| W1.6 | L2-auto first-write trigger | S–M | quiet default for single-user repos |
| W2 | non-git placements: scratch (via sandbox root), draft copy, lock; workspace-kind inference beyond `.git` | L | research and documents get the same ladder |
| W3 | outbox / `side_effects`; checkpoints covering shell edits | L | external actions gated |
| W1.7 | admin disk monitoring: disk used by trees and archives per organization / workspace / user / session, trend, top consumers (hc admin console; dsh admin page) | M | see where disk goes before it runs out |
| W1.8 | disk quotas per organization / workspace / user; at the quota the `cap` trigger archives (never deletes) the longest-sleeping trees, and new trees are refused with a clear message | M | bound each tenant's disk |
| hc#2264 | broker → resolver → git proxy; verb policy enforcement | (epic) | G5/G7 enforced, not advisory |

Critical path to "L3 default in fleet repos": W1.0 → W1.2 ∥ W1.3 → switch the org default.

---

## 9. Open questions

1. None of C1–C8 is open any more (§0.4).
2. hc trees: stay linked worktrees (with archive + order rule) or move to the same clone model? Recommendation: stay,
   revisit after W1.3.
3. Idle threshold: 7 days is a proposal with no measurement behind it; the wake frequency of sleepers was not
   measured by any track.
4. Push of archive refs to GitHub for repositories with strict ref policies (rulesets on `refs/*`): fall back to
   local-only with a notice.
5. The live org Host's sandbox mode (`DSH_PERMISSION_MODE`) must be verified before relying on the guard ([REV] K10).
6. Who may edit organization-level settings in dsh (today: the Host owner) — aligns with hc#2264 D2 (admins only).

## 10. Closing summary

- **Main result:** one model (four axes, one ladder, one settings cascade, one lifecycle) where a writing session in a
  shared repository gets its own self-contained tree from fresh `main`, the shared checkout is outside its write
  sandbox, and no tree is ever removed without a verified, restorable archive of everything in it.
- **Main risk:** the guard is only as strong as the Host's sandbox; under full access or with the sandbox off nothing
  is guarded, and verb limits are advisory until hc#2264's broker/proxy enforce them.
- **Main decision after review:** C1 — the tree type is a setting, default clone. The clone is what makes U1 closable,
  and it differs from what hc does today.
