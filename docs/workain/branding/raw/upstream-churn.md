# Upstream churn vs. carrying a rebrand patch (dsh-2368 white-label)

Measured 2026-12-09 in `/home/harness/harness-projects/1/dsh-2368-whitelabel` (fork `workain/deepseek-harness`).
Measurement only: no source edits, no commits on any real branch. Scratch worktree `/tmp/churn-2368` was created and removed.

## 0. Refs

```
git fetch upstream --tags
git tag -l 'dsh-v0.2*' --sort=creatordate | tail
```
Newest upstream tag: **`dsh-v0.2.3-alpha.4`** (da0d984253, 2026-12-05). `dsh-v0.2.2-rc.5` = 9c2670d3bc (2026-11-18); rc.5 is an ancestor of alpha.4.

**Correction to the brief:** `origin/base/dsh-v0.2.2-rc.5` (269cf4018d) is NOT pure upstream rc.5. It is tag rc.5 + 26 fork commits
(`git log --oneline --no-merges dsh-v0.2.2-rc.5..origin/base/dsh-v0.2.2-rc.5 | wc -l` = 26; `git diff --shortstat dsh-v0.2.2-rc.5 origin/base/dsh-v0.2.2-rc.5` = 57 files, +4456 -25).
So the true fork delta is `dsh-v0.2.2-rc.5..origin/master`, not `base..master`. Both are reported in section 3.

## 1. Upstream brand-related churn

Script (`/tmp/churn2368/measure.sh`, reproduced in full in the appendix) runs for each set S and consecutive tags A,B:
```
git log --oneline A..B -- <S> | wc -l
git diff --shortstat A B -- <S>
```
Sets:
| set | pathspec |
|---|---|
| web-public | `apps/web/public` (manifest.webmanifest, favicon*.svg, icon-*.png, apple-touch-icon.png) |
| web-index-html | `apps/web/index.html` (title `DSH Local Build`, apple-mobile-web-app-title `DSH`) |
| ui-brand-official | `packages/client/ui-brand-official` |
| FishLogo+BrandWordmark | `packages/client/ui-primitives/src/client/{FishLogo,BrandWordmark}.tsx` (at rc.5 they lived at `src/FishLogo.tsx`, `src/BrandWordmark.tsx`; moved in 92bec1f0bf "move platform library sources under src/client" — so the +87 below is a RENAME, not new code) |
| SidebarRoot | `packages/client/ui-sidebar/src/client/SidebarRoot.tsx` |
| locale-json | `:(glob)**/locale/*.json :(exclude)packages/client/locale/*.json` (the exclude drops the `locale` PACKAGE's own package.json/tsconfig*.json, which the bare glob matched — first run was inflated by them) |
| locales-ts | `:(glob)**/src/client/locales.ts` (73 files at alpha.4; these hold the actual UI strings) |
| client-build-env | `scripts/client-build-environment.ts` |
| desktop-installer | `apps/desktop/installer` (added: 14 files mention DSH/DeepSeek Harness) |
| ALL-REPO | `.` (for scale) |

Note: the `locale/*.json` files (2,843 at alpha.4) are package-manifest descriptions (`LocalizedText`), not UI chrome strings. UI strings are in `src/client/locales.ts`.
Most 1-line rows in ui-brand-official are `release(dsh)` version bumps in package.json.

### Summary (two spans)

| set | rc.1→rc.5 commits | rc.1→rc.5 shortstat | rc.5→alpha.4 commits | rc.5→alpha.4 shortstat |
|---|---|---|---|---|
| web-public | 0 | 0 files | 1 | 2 files changed, 0 insertions(+), 0 deletions(-) |
| web-index-html | 0 | 0 files | 0 | 0 files |
| ui-brand-official | 15 | 16 files changed, 943 insertions(+), 43 deletions(-) | 7 | 12 files changed, 69 insertions(+), 44 deletions(-) |
| FishLogo+BrandWordmark | 0 | 0 files | 1 | 2 files changed, 87 insertions(+) |
| SidebarRoot | 11 | 1 file changed, 130 insertions(+), 89 deletions(-) | 9 | 1 file changed, 36 insertions(+), 63 deletions(-) |
| locale-json | 37 | 168 files changed, 413 insertions(+), 357 deletions(-) | 267 | 670 files changed, 3156 insertions(+), 311 deletions(-) |
| locales-ts | 174 | 25 files changed, 3503 insertions(+), 623 deletions(-) | 290 | 52 files changed, 9586 insertions(+), 1517 deletions(-) |
| client-build-env | 0 | 0 files | 0 | 0 files |
| desktop-installer | 9 | 12 files changed, 370 insertions(+), 13 deletions(-) | 18 | 15 files changed, 823 insertions(+), 185 deletions(-) |
| ALL-REPO | 1542 | 4736 files changed, 171983 insertions(+), 58746 deletions(-) | 4114 | 12029 files changed, 709760 insertions(+), 162734 deletions(-) |

### Per consecutive tag (raw)

| set | interval | commits | files | +ins | -del |
|---|---|---|---|---|---|
| web-public | 0.2.2-rc.1→0.2.2-rc.2 | 0 | 0 | 0 | 0 |
| web-public | 0.2.2-rc.2→0.2.2-rc.3 | 0 | 0 | 0 | 0 |
| web-public | 0.2.2-rc.3→0.2.2-rc.4 | 0 | 0 | 0 | 0 |
| web-public | 0.2.2-rc.4→0.2.2-rc.5 | 0 | 0 | 0 | 0 |
| web-public | 0.2.2-rc.5→0.2.3-alpha.1 | 1 | 2 | 0 | 0 |
| web-public | 0.2.3-alpha.1→0.2.3-alpha.2 | 0 | 0 | 0 | 0 |
| web-public | 0.2.3-alpha.2→0.2.3-alpha.3 | 0 | 0 | 0 | 0 |
| web-public | 0.2.3-alpha.3→0.2.3-alpha.4 | 0 | 0 | 0 | 0 |
| web-index-html | 0.2.2-rc.1→0.2.2-rc.2 | 0 | 0 | 0 | 0 |
| web-index-html | 0.2.2-rc.2→0.2.2-rc.3 | 0 | 0 | 0 | 0 |
| web-index-html | 0.2.2-rc.3→0.2.2-rc.4 | 0 | 0 | 0 | 0 |
| web-index-html | 0.2.2-rc.4→0.2.2-rc.5 | 0 | 0 | 0 | 0 |
| web-index-html | 0.2.2-rc.5→0.2.3-alpha.1 | 0 | 0 | 0 | 0 |
| web-index-html | 0.2.3-alpha.1→0.2.3-alpha.2 | 0 | 0 | 0 | 0 |
| web-index-html | 0.2.3-alpha.2→0.2.3-alpha.3 | 0 | 0 | 0 | 0 |
| web-index-html | 0.2.3-alpha.3→0.2.3-alpha.4 | 0 | 0 | 0 | 0 |
| ui-brand-official | 0.2.2-rc.1→0.2.2-rc.2 | 12 | 16 | 943 | 43 |
| ui-brand-official | 0.2.2-rc.2→0.2.2-rc.3 | 1 | 1 | 1 | 1 |
| ui-brand-official | 0.2.2-rc.3→0.2.2-rc.4 | 1 | 1 | 1 | 1 |
| ui-brand-official | 0.2.2-rc.4→0.2.2-rc.5 | 1 | 1 | 1 | 1 |
| ui-brand-official | 0.2.2-rc.5→0.2.3-alpha.1 | 1 | 1 | 1 | 1 |
| ui-brand-official | 0.2.3-alpha.1→0.2.3-alpha.2 | 1 | 1 | 1 | 1 |
| ui-brand-official | 0.2.3-alpha.2→0.2.3-alpha.3 | 4 | 12 | 69 | 44 |
| ui-brand-official | 0.2.3-alpha.3→0.2.3-alpha.4 | 1 | 1 | 1 | 1 |
| FishLogo+BrandWordmark | 0.2.2-rc.1→0.2.2-rc.2 | 0 | 0 | 0 | 0 |
| FishLogo+BrandWordmark | 0.2.2-rc.2→0.2.2-rc.3 | 0 | 0 | 0 | 0 |
| FishLogo+BrandWordmark | 0.2.2-rc.3→0.2.2-rc.4 | 0 | 0 | 0 | 0 |
| FishLogo+BrandWordmark | 0.2.2-rc.4→0.2.2-rc.5 | 0 | 0 | 0 | 0 |
| FishLogo+BrandWordmark | 0.2.2-rc.5→0.2.3-alpha.1 | 0 | 0 | 0 | 0 |
| FishLogo+BrandWordmark | 0.2.3-alpha.1→0.2.3-alpha.2 | 0 | 0 | 0 | 0 |
| FishLogo+BrandWordmark | 0.2.3-alpha.2→0.2.3-alpha.3 | 1 | 2 | 87 | 0 |
| FishLogo+BrandWordmark | 0.2.3-alpha.3→0.2.3-alpha.4 | 0 | 0 | 0 | 0 |
| SidebarRoot | 0.2.2-rc.1→0.2.2-rc.2 | 10 | 1 | 105 | 70 |
| SidebarRoot | 0.2.2-rc.2→0.2.2-rc.3 | 1 | 1 | 25 | 19 |
| SidebarRoot | 0.2.2-rc.3→0.2.2-rc.4 | 0 | 0 | 0 | 0 |
| SidebarRoot | 0.2.2-rc.4→0.2.2-rc.5 | 0 | 0 | 0 | 0 |
| SidebarRoot | 0.2.2-rc.5→0.2.3-alpha.1 | 6 | 1 | 22 | 53 |
| SidebarRoot | 0.2.3-alpha.1→0.2.3-alpha.2 | 0 | 0 | 0 | 0 |
| SidebarRoot | 0.2.3-alpha.2→0.2.3-alpha.3 | 2 | 1 | 4 | 2 |
| SidebarRoot | 0.2.3-alpha.3→0.2.3-alpha.4 | 1 | 1 | 11 | 9 |
| locale-json | 0.2.2-rc.1→0.2.2-rc.2 | 36 | 160 | 357 | 357 |
| locale-json | 0.2.2-rc.2→0.2.2-rc.3 | 1 | 8 | 56 | 0 |
| locale-json | 0.2.2-rc.3→0.2.2-rc.4 | 0 | 0 | 0 | 0 |
| locale-json | 0.2.2-rc.4→0.2.2-rc.5 | 0 | 0 | 0 | 0 |
| locale-json | 0.2.2-rc.5→0.2.3-alpha.1 | 202 | 342 | 1383 | 302 |
| locale-json | 0.2.3-alpha.1→0.2.3-alpha.2 | 0 | 0 | 0 | 0 |
| locale-json | 0.2.3-alpha.2→0.2.3-alpha.3 | 46 | 285 | 1239 | 74 |
| locale-json | 0.2.3-alpha.3→0.2.3-alpha.4 | 19 | 104 | 599 | 0 |
| locales-ts | 0.2.2-rc.1→0.2.2-rc.2 | 172 | 24 | 3208 | 623 |
| locales-ts | 0.2.2-rc.2→0.2.2-rc.3 | 1 | 1 | 287 | 0 |
| locales-ts | 0.2.2-rc.3→0.2.2-rc.4 | 0 | 0 | 0 | 0 |
| locales-ts | 0.2.2-rc.4→0.2.2-rc.5 | 1 | 1 | 17 | 9 |
| locales-ts | 0.2.2-rc.5→0.2.3-alpha.1 | 125 | 23 | 4432 | 984 |
| locales-ts | 0.2.3-alpha.1→0.2.3-alpha.2 | 0 | 0 | 0 | 0 |
| locales-ts | 0.2.3-alpha.2→0.2.3-alpha.3 | 123 | 35 | 3259 | 584 |
| locales-ts | 0.2.3-alpha.3→0.2.3-alpha.4 | 42 | 17 | 2082 | 136 |
| client-build-env | 0.2.2-rc.1→0.2.2-rc.2 | 0 | 0 | 0 | 0 |
| client-build-env | 0.2.2-rc.2→0.2.2-rc.3 | 0 | 0 | 0 | 0 |
| client-build-env | 0.2.2-rc.3→0.2.2-rc.4 | 0 | 0 | 0 | 0 |
| client-build-env | 0.2.2-rc.4→0.2.2-rc.5 | 0 | 0 | 0 | 0 |
| client-build-env | 0.2.2-rc.5→0.2.3-alpha.1 | 0 | 0 | 0 | 0 |
| client-build-env | 0.2.3-alpha.1→0.2.3-alpha.2 | 0 | 0 | 0 | 0 |
| client-build-env | 0.2.3-alpha.2→0.2.3-alpha.3 | 0 | 0 | 0 | 0 |
| client-build-env | 0.2.3-alpha.3→0.2.3-alpha.4 | 0 | 0 | 0 | 0 |
| desktop-installer | 0.2.2-rc.1→0.2.2-rc.2 | 8 | 12 | 367 | 13 |
| desktop-installer | 0.2.2-rc.2→0.2.2-rc.3 | 1 | 1 | 4 | 1 |
| desktop-installer | 0.2.2-rc.3→0.2.2-rc.4 | 0 | 0 | 0 | 0 |
| desktop-installer | 0.2.2-rc.4→0.2.2-rc.5 | 0 | 0 | 0 | 0 |
| desktop-installer | 0.2.2-rc.5→0.2.3-alpha.1 | 18 | 15 | 823 | 185 |
| desktop-installer | 0.2.3-alpha.1→0.2.3-alpha.2 | 0 | 0 | 0 | 0 |
| desktop-installer | 0.2.3-alpha.2→0.2.3-alpha.3 | 0 | 0 | 0 | 0 |
| desktop-installer | 0.2.3-alpha.3→0.2.3-alpha.4 | 0 | 0 | 0 | 0 |
| ALL-REPO | 0.2.2-rc.1→0.2.2-rc.2 | 1530 | 4645 | 160844 | 58399 |
| ALL-REPO | 0.2.2-rc.2→0.2.2-rc.3 | 4 | 515 | 10988 | 669 |
| ALL-REPO | 0.2.2-rc.3→0.2.2-rc.4 | 6 | 395 | 579 | 429 |
| ALL-REPO | 0.2.2-rc.4→0.2.2-rc.5 | 2 | 433 | 917 | 594 |
| ALL-REPO | 0.2.2-rc.5→0.2.3-alpha.1 | 2284 | 7260 | 302202 | 83093 |
| ALL-REPO | 0.2.3-alpha.1→0.2.3-alpha.2 | 3 | 488 | 806 | 707 |
| ALL-REPO | 0.2.3-alpha.2→0.2.3-alpha.3 | 1117 | 6033 | 249458 | 32204 |
| ALL-REPO | 0.2.3-alpha.3→0.2.3-alpha.4 | 710 | 4005 | 141102 | 30538 |
warning: exhaustive rename detection was skipped due to too many files.
warning: you may want to set your diff.renameLimit variable to at least 4621 and retry the command.

## 2. Locale churn rc.5 → alpha.4, and how much of it is brand text

```
A=dsh-v0.2.2-rc.5 B=dsh-v0.2.3-alpha.4
git diff --name-only $A $B -- ':(glob)**/locale/*.json' ':(exclude)packages/client/locale/*.json' | wc -l
git diff -U0 $A $B -- <set> | grep -E '^[+-]' | grep -vE '^(\+\+\+|---)'      # changed lines
  ... | grep -cE 'DeepSeek|DSH'            # brand-bearing changed lines
  ... | grep -c 'DeepSeek Harness'
  ... | grep -E '^-' | grep -cE 'DeepSeek|DSH'   # removed/rewritten brand lines = would conflict with an in-place edit
```

| set | files changed | changed lines (+/-) | lines with DeepSeek or DSH | lines with "DeepSeek Harness" | of which removed/rewritten (`-`) brand lines | files whose brand lines changed |
|---|---|---|---|---|---|---|
| locale/*.json | 670 | 3,467 | 71 (2.0%) | 0 | 8 | (41, measured before the exclude fix; exclude only removes non-brand package.json) |
| src/client/locales.ts | 52 | 11,103 | 231 (2.1%) | 39 (all `+`, new strings) | 24 (0 for "DeepSeek Harness") | 8 |

At alpha.4: "DeepSeek Harness" appears in 7 locale json lines (7 files) and in 14 locales.ts / manifest files; `DeepSeek|DSH` in 267 locale-json lines.
Most `DeepSeek` hits in locale json are the model/provider name ("DeepSeek cloud recognition", "DeepSeek account") — not the product brand, so a blanket `DeepSeek` replace is wrong anyway.

Reading: ~98% of locale churn does not touch brand text, so line-level conflicts are rare; the real cost of the text-replace-in-place design is (a) the conflicts where upstream rewrote a neighbouring line (section 4) and (b) **new brand strings upstream adds that a committed patch silently misses** (39 new "DeepSeek Harness" lines in rc.5→alpha.4; 2 whole new files). A sed-at-build transform catches (b) automatically and has zero conflicts by construction.

## 3. Our own carry cost today

```
git log --oneline origin/base/dsh-v0.2.2-rc.5..origin/master | wc -l     # 28
git log --oneline --no-merges dsh-v0.2.2-rc.5..origin/base/dsh-v0.2.2-rc.5 | wc -l   # 26 more, inside "base"
git diff --numstat <R> origin/master  -> path classified UPSTREAM-OWNED if `git cat-file -e dsh-v0.2.2-rc.5:<path>` succeeds, else FORK-ADDED
```

| range | UPSTREAM-OWNED files (+/-) | FORK-ADDED files (+/-) |
|---|---|---|
| origin/base/dsh-v0.2.2-rc.5..origin/master | 22 (+597 -32) | 52 (+3377 -2454; the deletions are fork-added plugins/forge moved out) |
| dsh-v0.2.2-rc.5..origin/master (true fork delta) | **36 (+1535 -54)** | 43 (+4438 -0) |

Fork-added dirs (true delta): `packages/experimental` 28, `workain/host-package` 12, `packages/client` 2, `.github/workflows` 1.
Upstream-owned files we touch: docs/* (10, mostly generated catalogs), `packages/api/gateway`, `packages/client/connection` (rpc, rpc-host), `packages/client/ui-settings-plugin-inventory` (6), `tool-cordis/api-catalog.ts`, `host/frontend-static`, `sandbox-policy`, `pnpm-lock.yaml`, `scripts/*` (4), `tsconfig.{base,host}.json`.

**How the last rebase went:** the base branch carries "fix: make upstream's full build pass on the rebased line" (3e12ff813a), "fix: clear the fork's mechanical failures in upstream's ci-static gates" (9d8bf83719), "fix(tenancy): make the fork's services pass upstream's Cordis catalog gate" (46ab270103), "fix(forge): target DSH 0.2.2-rc.5 so the rebased Host can install it" (5858c3895a) — i.e. the rc.5 rebase needed >=4 fix-up commits.

**Exposure to the next update:** of our 36 upstream-owned files, **34 changed upstream in rc.5→alpha.4** (26 modified, 8 deleted/moved).
Dry merge of today's fork onto the newest tag, no worktree needed:
```
git merge-tree --write-tree --name-only --no-messages dsh-v0.2.3-alpha.4 origin/master   # rc=1
```
**23 conflicted files** (17 content, 6 modify/delete) — with zero brand edits in the fork yet. This is the baseline cost the rebrand adds to.

<details><summary>23 conflicted files</summary>

```
docs/config-catalog.md
docs/config-catalog.zh.md
docs/subsystems/sandbox.md
docs/subsystems/sandbox.zh.md
docs/subsystems/web-server.md
docs/subsystems/web-server.zh.md
packages/bundle/web-app/tests/browser-open.spec.ts
packages/bundle/web-app/tests/web-app.spec.ts
packages/client/connection/src/rpc-host.ts
packages/client/connection/src/rpc.ts
packages/client/ui-action-cards/package.json
packages/client/ui-settings-plugin-inventory/src/client/PluginInventorySettingsTab.tsx
packages/client/ui-settings-plugin-inventory/src/client/index.ts
packages/client/ui-settings-plugin-inventory/src/client/locales.ts
packages/client/ui-settings-plugin-inventory/tests/browser-plugin.client.spec.tsx
packages/client/ui-settings-plugin-inventory/tests/components.client.spec.tsx
packages/extensions/cordis-host-runner/src/api-catalog.ts
packages/host/frontend-static/src/index.ts
packages/sandbox/sandbox-policy/src/index.ts
pnpm-lock.yaml
scripts/experimental-package-policy.ts
scripts/gen-cordis-catalog.ts
tsconfig.base.json
```
</details>

<details><summary>Classification raw (dsh-v0.2.2-rc.5..origin/master): CLASS +ins -del path</summary>

```
FORK-ADDED 261 0 .github/workflows/workain-host-package.yml
UPSTREAM-OWNED 72 1 docs/config-catalog.md
UPSTREAM-OWNED 72 1 docs/config-catalog.zh.md
UPSTREAM-OWNED 4 0 docs/module-graph.md
UPSTREAM-OWNED 4 0 docs/module-graph.zh.md
UPSTREAM-OWNED 16 1 docs/subsystems/sandbox.md
UPSTREAM-OWNED 16 1 docs/subsystems/sandbox.zh.md
UPSTREAM-OWNED 79 0 docs/subsystems/typert.md
UPSTREAM-OWNED 79 0 docs/subsystems/typert.zh.md
UPSTREAM-OWNED 39 1 docs/subsystems/web-server.md
UPSTREAM-OWNED 39 1 docs/subsystems/web-server.zh.md
UPSTREAM-OWNED 75 4 packages/api/gateway/src/client/index.ts
UPSTREAM-OWNED 149 1 packages/api/gateway/tests/gateway.client.spec.ts
UPSTREAM-OWNED 2 0 packages/bundle/web-app/tests/browser-open.spec.ts
UPSTREAM-OWNED 1 0 packages/bundle/web-app/tests/web-app.spec.ts
UPSTREAM-OWNED 3 0 packages/client/connection/src/index.ts
UPSTREAM-OWNED 141 7 packages/client/connection/src/rpc-host.ts
UPSTREAM-OWNED 93 3 packages/client/connection/src/rpc.ts
UPSTREAM-OWNED 109 0 packages/client/connection/tests/node-half.host.spec.ts
UPSTREAM-OWNED 3 1 packages/client/ui-settings-plugin-inventory/package.json
UPSTREAM-OWNED 21 2 packages/client/ui-settings-plugin-inventory/src/client/PluginInventorySettingsTab.tsx
FORK-ADDED 95 0 packages/client/ui-settings-plugin-inventory/src/client/failure.ts
UPSTREAM-OWNED 22 4 packages/client/ui-settings-plugin-inventory/src/client/index.ts
UPSTREAM-OWNED 24 0 packages/client/ui-settings-plugin-inventory/src/client/locales.ts
UPSTREAM-OWNED 41 1 packages/client/ui-settings-plugin-inventory/tests/browser-plugin.client.spec.tsx
UPSTREAM-OWNED 57 0 packages/client/ui-settings-plugin-inventory/tests/components.client.spec.tsx
FORK-ADDED 122 0 packages/client/ui-settings-plugin-inventory/tests/failure.client.spec.ts
FORK-ADDED 16 0 packages/experimental/frontdoor-identity/package.json
FORK-ADDED 145 0 packages/experimental/frontdoor-identity/src/index.ts
FORK-ADDED 16 0 packages/experimental/frontdoor-identity/tsconfig.json
FORK-ADDED 52 0 packages/experimental/tenancy/package.json
FORK-ADDED 164 0 packages/experimental/tenancy/src/access-policy.ts
FORK-ADDED 60 0 packages/experimental/tenancy/src/contributions.ts
FORK-ADDED 93 0 packages/experimental/tenancy/src/index.ts
FORK-ADDED 67 0 packages/experimental/tenancy/src/principal.ts
FORK-ADDED 174 0 packages/experimental/tenancy/src/roles.ts
FORK-ADDED 145 0 packages/experimental/tenancy/src/scope.ts
FORK-ADDED 84 0 packages/experimental/tenancy/tests/contributions.spec.ts
FORK-ADDED 27 0 packages/experimental/tenancy/tsconfig.json
FORK-ADDED 30 0 packages/experimental/workain-identity/README.md
FORK-ADDED 45 0 packages/experimental/workain-identity/package.json
FORK-ADDED 160 0 packages/experimental/workain-identity/src/assertion.ts
FORK-ADDED 167 0 packages/experimental/workain-identity/src/index.ts
FORK-ADDED 143 0 packages/experimental/workain-identity/tests/assertion.spec.ts
FORK-ADDED 107 0 packages/experimental/workain-identity/tests/owner-paths.spec.ts
FORK-ADDED 16 0 packages/experimental/workain-identity/tsconfig.json
FORK-ADDED 25 0 packages/experimental/workain-org-scope/README.md
FORK-ADDED 57 0 packages/experimental/workain-org-scope/package.json
FORK-ADDED 174 0 packages/experimental/workain-org-scope/src/index.ts
FORK-ADDED 152 0 packages/experimental/workain-org-scope/src/roles.ts
FORK-ADDED 79 0 packages/experimental/workain-org-scope/src/routes.ts
FORK-ADDED 93 0 packages/experimental/workain-org-scope/tests/census.spec.ts
FORK-ADDED 429 0 packages/experimental/workain-org-scope/tests/http.host.spec.ts
FORK-ADDED 79 0 packages/experimental/workain-org-scope/tests/routes.spec.ts
FORK-ADDED 22 0 packages/experimental/workain-org-scope/tsconfig.json
UPSTREAM-OWNED 118 5 packages/extensions/tool-cordis/src/api-catalog.ts
UPSTREAM-OWNED 35 18 packages/host/frontend-static/src/index.ts
UPSTREAM-OWNED 2 0 packages/preset/agent-preset/skills/dsh-doc/references/packages.md
UPSTREAM-OWNED 39 2 packages/sandbox/sandbox-policy/src/index.ts
UPSTREAM-OWNED 53 0 packages/sandbox/sandbox-policy/tests/policy.spec.ts
UPSTREAM-OWNED 93 0 pnpm-lock.yaml
UPSTREAM-OWNED 2 0 scripts/experimental-package-policy.ts
UPSTREAM-OWNED 9 0 scripts/gen-cordis-catalog.ts
UPSTREAM-OWNED 7 0 scripts/gen-doc-graphs.ts
UPSTREAM-OWNED 3 0 scripts/release/families.spec.ts
UPSTREAM-OWNED 9 0 tsconfig.base.json
UPSTREAM-OWNED 4 0 tsconfig.host.json
FORK-ADDED 107 0 workain/host-package/ROLES.md
FORK-ADDED 164 0 workain/host-package/assemble.mjs
FORK-ADDED 124 0 workain/host-package/check-shipped-profiles.mjs
FORK-ADDED 222 0 workain/host-package/pack-plugins.mjs
FORK-ADDED 56 0 workain/host-package/pack-tree-package.mjs
FORK-ADDED 97 0 workain/host-package/plugins.json
FORK-ADDED 24 0 workain/host-package/roles.patch.yml
FORK-ADDED 205 0 workain/host-package/smoke.sh
FORK-ADDED 140 0 workain/host-package/tree-packages.mjs
FORK-ADDED - - workain/host-package/vendor/deepseek-ai-dsh-workain-org-admin-0.5.0.tgz
FORK-ADDED - - workain/host-package/vendor/workain-dsh-forge-0.1.14.tgz
FORK-ADDED - - workain/host-package/vendor/workain-ui-kit-0.1.0.tgz
```
</details>

<details><summary>Classification raw (origin/base/dsh-v0.2.2-rc.5..origin/master)</summary>

```
FORK-ADDED 261 0 .github/workflows/workain-host-package.yml
UPSTREAM-OWNED 16 1 docs/subsystems/sandbox.md
UPSTREAM-OWNED 16 1 docs/subsystems/sandbox.zh.md
UPSTREAM-OWNED 39 0 docs/subsystems/typert.md
UPSTREAM-OWNED 39 0 docs/subsystems/typert.zh.md
UPSTREAM-OWNED 15 0 docs/subsystems/web-server.md
UPSTREAM-OWNED 15 0 docs/subsystems/web-server.zh.md
UPSTREAM-OWNED 2 0 packages/bundle/web-app/tests/browser-open.spec.ts
UPSTREAM-OWNED 1 0 packages/bundle/web-app/tests/web-app.spec.ts
UPSTREAM-OWNED 2 0 packages/client/connection/src/index.ts
UPSTREAM-OWNED 67 3 packages/client/connection/src/rpc-host.ts
UPSTREAM-OWNED 48 2 packages/client/connection/src/rpc.ts
UPSTREAM-OWNED 65 0 packages/client/connection/tests/node-half.host.spec.ts
FORK-ADDED 43 7 packages/experimental/tenancy/package.json
FORK-ADDED 4 0 packages/experimental/tenancy/src/access-policy.ts
FORK-ADDED 60 0 packages/experimental/tenancy/src/contributions.ts
FORK-ADDED 8 1 packages/experimental/tenancy/src/index.ts
FORK-ADDED 84 0 packages/experimental/tenancy/tests/contributions.spec.ts
FORK-ADDED 30 0 packages/experimental/workain-identity/README.md
FORK-ADDED 45 0 packages/experimental/workain-identity/package.json
FORK-ADDED 160 0 packages/experimental/workain-identity/src/assertion.ts
FORK-ADDED 167 0 packages/experimental/workain-identity/src/index.ts
FORK-ADDED 143 0 packages/experimental/workain-identity/tests/assertion.spec.ts
FORK-ADDED 107 0 packages/experimental/workain-identity/tests/owner-paths.spec.ts
FORK-ADDED 16 0 packages/experimental/workain-identity/tsconfig.json
FORK-ADDED 25 0 packages/experimental/workain-org-scope/README.md
FORK-ADDED 57 0 packages/experimental/workain-org-scope/package.json
FORK-ADDED 174 0 packages/experimental/workain-org-scope/src/index.ts
FORK-ADDED 152 0 packages/experimental/workain-org-scope/src/roles.ts
FORK-ADDED 79 0 packages/experimental/workain-org-scope/src/routes.ts
FORK-ADDED 93 0 packages/experimental/workain-org-scope/tests/census.spec.ts
FORK-ADDED 429 0 packages/experimental/workain-org-scope/tests/http.host.spec.ts
FORK-ADDED 79 0 packages/experimental/workain-org-scope/tests/routes.spec.ts
FORK-ADDED 22 0 packages/experimental/workain-org-scope/tsconfig.json
UPSTREAM-OWNED 68 2 packages/extensions/tool-cordis/src/api-catalog.ts
UPSTREAM-OWNED 35 18 packages/host/frontend-static/src/index.ts
UPSTREAM-OWNED 39 2 packages/sandbox/sandbox-policy/src/index.ts
UPSTREAM-OWNED 53 0 packages/sandbox/sandbox-policy/tests/policy.spec.ts
FORK-ADDED 0 4 plugins/forge/.gitignore
FORK-ADDED 0 54 plugins/forge/README.md
FORK-ADDED 0 54 plugins/forge/REVIEW.md
FORK-ADDED 0 2 plugins/forge/build.mjs
FORK-ADDED 0 161 plugins/forge/client.js
FORK-ADDED 0 159 plugins/forge/connections.ts
FORK-ADDED 0 3 plugins/forge/cordis.patch.yml
FORK-ADDED 0 156 plugins/forge/index.js
FORK-ADDED 0 1105 plugins/forge/package-lock.json
FORK-ADDED 0 51 plugins/forge/package.json
FORK-ADDED 0 30 plugins/forge/tests/client.test.ts
FORK-ADDED 0 84 plugins/forge/tests/core.test.ts
FORK-ADDED 0 60 plugins/forge/tests/loader.test.ts
FORK-ADDED 0 103 plugins/forge/tests/review.test.ts
FORK-ADDED 0 140 plugins/forge/tests/table-browser.test.ts
FORK-ADDED 0 89 plugins/forge/tests/verification.test.ts
FORK-ADDED 0 101 plugins/forge/tests/wiring.test.ts
FORK-ADDED 0 90 plugins/forge/transport.ts
UPSTREAM-OWNED 63 3 pnpm-lock.yaml
UPSTREAM-OWNED 2 0 scripts/experimental-package-policy.ts
UPSTREAM-OWNED 5 0 scripts/gen-cordis-catalog.ts
UPSTREAM-OWNED 3 0 scripts/release/families.spec.ts
UPSTREAM-OWNED 2 0 tsconfig.base.json
UPSTREAM-OWNED 2 0 tsconfig.host.json
FORK-ADDED 107 0 workain/host-package/ROLES.md
FORK-ADDED 164 0 workain/host-package/assemble.mjs
FORK-ADDED 124 0 workain/host-package/check-shipped-profiles.mjs
FORK-ADDED 222 0 workain/host-package/pack-plugins.mjs
FORK-ADDED 56 0 workain/host-package/pack-tree-package.mjs
FORK-ADDED 97 0 workain/host-package/plugins.json
FORK-ADDED 24 0 workain/host-package/roles.patch.yml
FORK-ADDED 205 0 workain/host-package/smoke.sh
FORK-ADDED 140 0 workain/host-package/tree-packages.mjs
FORK-ADDED - - workain/host-package/vendor/deepseek-ai-dsh-workain-org-admin-0.5.0.tgz
FORK-ADDED - - workain/host-package/vendor/workain-dsh-forge-0.1.14.tgz
FORK-ADDED - - workain/host-package/vendor/workain-ui-kit-0.1.0.tgz
```
</details>

## 4. Simulation: in-place text edit carried from rc.5 to alpha.4

```
git worktree add /tmp/churn-2368 dsh-v0.2.2-rc.5 --detach
cd /tmp/churn-2368; export LEFTHOOK=0
# v1: only the full product name
FILES=$(git grep -l 'DeepSeek Harness' -- ':(glob)**/locale/*.json' ':(glob)**/src/client/locales.ts' apps/web/public/manifest.webmanifest | sort -u)
echo "$FILES" | xargs sed -i 's/DeepSeek Harness/Workain/g'; git commit --no-verify -am "sim v1"
git rebase --no-verify dsh-v0.2.3-alpha.4; git diff --name-only --diff-filter=U; git rebase --abort
# v2: also the short brand \bDSH\b (+ apps/web/index.html)
git checkout --detach dsh-v0.2.2-rc.5
FILES=$(git grep -lE 'DeepSeek Harness|\bDSH\b' -- <same sets> apps/web/index.html | sort -u)
echo "$FILES" | xargs sed -i -E 's/DeepSeek Harness/Workain/g; s/\bDSH\b/Workain/g'; git commit --no-verify -am "sim v2"
git rebase --no-verify dsh-v0.2.3-alpha.4; git diff --name-only --diff-filter=U; git rebase --abort
git worktree remove --force /tmp/churn-2368
```

| variant | files patched at rc.5 | lines | conflicted files on rebase to alpha.4 | conflict hunks | brand-bearing files at alpha.4 the patch does NOT cover |
|---|---|---|---|---|---|
| v1 "DeepSeek Harness" | 12 | 64/64 | **1** (`packages/experimental/cua/src/client/locales.ts`, 8 hunks) | 8 | 2 files (`client/remote-connection/.../locales.ts` 8 lines, `experimental/liveshare/.../locales.ts` 8 lines) + 39 new lines inside patched files |
| v2 + `\bDSH\b` | 70 | 468/468 | **11** (3 content: ui-plugin-manager, ui-plugin-recommendations, cua locales.ts — 7+8+8 hunks; 8 modify/delete: `experimental/personalized-recommendations/locale/*.json`, deleted upstream) | 23 + 8 m/d | 65 files carry brand at alpha.4 vs 70 patched at rc.5 — set drifted |

Contrast: overlay / slot / build-time transform = 0 conflicted files by construction (it edits no upstream-owned file; a build-time sed re-scans the NEW tree each release, so it also catches strings added upstream).

Side note: the first sim commit (before `LEFTHOOK=0`) ran upstream's lefthook pre-commit, which printed "sync hooks: (pre-push, pre-merge-commit, pre-commit)". `/home/harness/dsh-stack/deepseek-harness/.git/dsh-hooks/*` (the `core.hooksPath` of this worktree's config.worktree) shows mtime 2026-12-09 12:18:34Z, around that time; whether my commit or another session rewrote it is not determined.

## 5. Upstream extension points for branding (at dsh-v0.2.3-alpha.4)

**Slots (component replacement, priority-shadowable).**
- `sidebar.brand.mark`, `sidebar.brand.name` — declared `packages/client/ui-sidebar/src/client/contract/slots.ts:43,48`; rendered with FishLogo/BrandWordmark fallback in `SidebarRoot.tsx:276,319,326`.
- `conversation.hero.brand.mark` (`ui-conversation/src/client/contract/slots.ts:300`, rendered `skeleton/EmptyHero.tsx:151`), `conversation.hero.frame` (hoc, :298), `.workspace`, `.agentPreset`, `.options`.
- `ui-brand-official/src/client/index.ts:17-26` fills hero.frame (PixelWhale) always and sidebar.brand.* only when `DSH_CLIENT_BUILD_PROFILE === 'official'`.
- Occupancy: `packages/client/ui-slots/src/client/index.ts:1279-1283` — a `single` slot throws on a second registration at the SAME priority, message says "register at a different priority to shadow it (lowest renders)". So a Workain plugin can shadow the brand slots by registering at a lower priority — no upstream file edit.
- `brand.localBuild` is a sidebar locale key (the "Local Build" label), not a slot.

**Theme / CSS variables.** `packages/client/ui-theme/src/client/index.ts`: `register(ThemeDefinition)` :371 (new theme id; tokens + `icons` replacing ui-primitives ICON_SYMBOLS by id, :101-113), and `overrideTokens(source, tokens)` :405 — a layered token override over the active theme, later layers win per token. Usable by a plugin for colours/icons.

**i18n: can a plugin override another package's strings? Not directly; only via a derived locale.**
- `packages/client/locale/src/client/index.ts:404-424` `register(ns, ...)`: dictionaries are keyed (namespace, locale); a second registration for an existing (ns, locale) **throws** (`:420-421`, "locale namespace X already has locale Y"; doc :383 "single occupant; a namespace's texts have one owner"). No merge/override, no priority.
- `translate()` :470-478 → `lookup()` :480-487 walks the active locale's **fallback chain per key** (`fallbackChain` :357-375), then the `common` ns, then the key itself.
- Loophole that works: `addLanguage({id, label, fallback})` :276 lets a plugin add a new locale id (pattern `^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$`, `locale-settings.ts:12`, e.g. `en-workain`), then `register(ns, 'en-workain', {onlyChangedKeys})` (untyped single-locale form :403) for ANY other package's namespace. Since (ns,'en-workain') is unoccupied it does not throw, and lookup hits it first and falls back per key to `en`. Cost: one derived locale per real language (`ru-workain`→fallback... note built-in ja/es/fr/de/ru/pt are added with `fallback: 'en'` at :583-584, so a `ru-workain` with fallback `ru` works), extra entries in the Language picker, and it must be made ACTIVE: browser detection (:539-555) picks the first catalog entry matching the primary subtag, i.e. built-in `en`/`ru`, not the derived one — so the Host locale preference (`LOCALE_PREFERENCE_FIELD='preference'`, `locale-settings.ts:9`) must default to it.
- Package-manifest texts (`locale/*.json`, `LocalizedText`) go through `resolveText` :215-221, which "does not consult registered dictionaries" — not overridable this way at all.

## Appendix: measure.sh
```bash
#!/usr/bin/env bash
cd /home/harness/harness-projects/1/dsh-2368-whitelabel
TAGS=(dsh-v0.2.2-rc.1 dsh-v0.2.2-rc.2 dsh-v0.2.2-rc.3 dsh-v0.2.2-rc.4 dsh-v0.2.2-rc.5 dsh-v0.2.3-alpha.1 dsh-v0.2.3-alpha.2 dsh-v0.2.3-alpha.3 dsh-v0.2.3-alpha.4)
declare -A SETS=(
 [web-public]="apps/web/public"
 [web-index-html]="apps/web/index.html"
 [ui-brand-official]="packages/client/ui-brand-official"
 [FishLogo+BrandWordmark]="packages/client/ui-primitives/src/client/FishLogo.tsx packages/client/ui-primitives/src/client/BrandWordmark.tsx"
 [SidebarRoot]="packages/client/ui-sidebar/src/client/SidebarRoot.tsx"
 [locale-json]=":(glob)**/locale/*.json :(exclude)packages/client/locale/*.json"
 [locales-ts]=":(glob)**/src/client/locales.ts"
 [client-build-env]="scripts/client-build-environment.ts"
 [desktop-installer]="apps/desktop/installer"
 [ALL-REPO]="."
)
ORDER=(web-public web-index-html ui-brand-official FishLogo+BrandWordmark SidebarRoot locale-json locales-ts client-build-env desktop-installer ALL-REPO)
printf "| set | interval | commits | files | +ins | -del |\n|---|---|---|---|---|---|\n"
for s in "${ORDER[@]}"; do
  for ((i=0;i<${#TAGS[@]}-1;i++)); do
    A=${TAGS[i]}; B=${TAGS[i+1]}
    c=$(git log --oneline $A..$B -- ${SETS[$s]} | wc -l)
    st=$(git diff --shortstat $A $B -- ${SETS[$s]})
    f=$(sed -E 's/^ *([0-9]+) file.*/\1/;t;s/.*/0/' <<<"$st"); [ -z "$st" ] && f=0
    ins=$(grep -oE '[0-9]+ insertion' <<<"$st" | cut -d' ' -f1); del=$(grep -oE '[0-9]+ deletion' <<<"$st" | cut -d' ' -f1)
    echo "| $s | ${A#dsh-v}→${B#dsh-v} | $c | $f | ${ins:-0} | ${del:-0} |"
  done
  for P in "dsh-v0.2.2-rc.1 dsh-v0.2.2-rc.5" "dsh-v0.2.2-rc.5 dsh-v0.2.3-alpha.4"; do set -- $P
    c=$(git log --oneline $1..$2 -- ${SETS[$s]} | wc -l); st=$(git diff --shortstat $1 $2 -- ${SETS[$s]})
    echo "| **$s** | **${1#dsh-v}→${2#dsh-v}** | **$c** | ${st:-0 files} | | |"
  done
done
```
