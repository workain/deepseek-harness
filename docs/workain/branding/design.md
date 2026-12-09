# Workain white-label of the dsh web UI: design (harness-control#2368)

Fork `workain/deepseek-harness` @ `fc6d9ecf54`. Upstream newest tag measured: `dsh-v0.2.3-alpha.4`.
Evidence: `raw/inventory-fork.md` (what/where), `raw/upstream-churn.md` (carry cost),
`raw/our-surfaces-and-logo.md` (door, our plugins, logo source). Status: **proposal, awaiting
operator approval**. Nothing here is implemented.

## 1. The constraint that decides the design

Measured in `raw/upstream-churn.md`:

- Upstream rewrites UI copy constantly: between rc.5 and 0.2.3-alpha.4, the inline `locales.ts`
  files took 290 commits (+9586/−1517 lines) and `locale/*.json` 267 commits across 670 files.
- Upstream **adds** brand strings faster than it edits them: 39 new "DeepSeek Harness" lines in that
  window. A committed find-and-replace patch would rebase almost cleanly and still be wrong: it
  silently misses every new string.
- Editing upstream files in place conflicts: replacing only "DeepSeek Harness" gives 1 conflicted
  file (8 hunks), and also replacing "DSH" gives 11 (3 content, 8 deleted upstream). That is on top of the
  **23 files that already conflict** when today's fork is merged onto alpha.4, with no brand edits
  in it yet.
- Files that matter and do *not* churn: `apps/web/index.html` and
  `scripts/client-build-environment.ts` were unchanged rc.5→alpha.4. `ui-brand-official` changed
  only on version bumps.

So the rule is: **the brand must never be a diff of upstream source in git.** It has to be applied
at build time from our own directory, and it has to fail loudly when upstream moves underneath it.

## 2. What upstream already gives us (use it, do not fight it)

| Hook | Where | What we do with it |
|---|---|---|
| UI slots `sidebar.brand.mark`, `sidebar.brand.name` | `ui-sidebar/src/client/contract/slots.ts:43,48` | occupy from our plugin |
| `conversation.hero.brand.mark` (declared, no occupant → whale fallback always shows) | `ui-conversation/.../slots.ts:298`, `EmptyHero.tsx:149` | occupy from our plugin |
| `conversation.hero.frame` (`PixelWhale`, always registered by `ui-brand-official`) | `ui-conversation/.../slots.ts:300` | override with our occupant (single-occupant slots resolve by priority, `ui-slots/src/client/index.ts:1279-1283`) |
| Theme `register` / `overrideTokens` | `ui-theme/src/client/index.ts:371,405` | replace the DeepSeek blue with Workain colours |
| Build env `DSH_CLIENT_TITLE` | `apps/web/vite.config.ts:24`, `ui-layout/.../AppFrame.tsx:261` | "Workain" |
| Host plugin config (cordis profile) | `packages/bundle/base/cordis.patch.yml`, our `workain/host-package/roles.patch.yml` | switch off DeepSeek service features |
| Bundled-plugin pipeline | `workain/host-package/plugins.json`, `pack-plugins.mjs` | ship the brand plugin like forge/board |

i18n has **no** override mechanism: registering a namespace twice throws
(`packages/client/locale/src/client/index.ts:420`), and the only workaround (a derived language
such as `en-workain`, with fallback to `en`) adds fake entries to the language picker and does not cover package
`locale/*.json` descriptions. Rejected; strings go through the build-time transform below.

## 3. Recommended design: one `workain/branding/` directory, three mechanisms

Everything lives in the fork under `workain/branding/`, next to the existing `workain/host-package/`.
That directory is ours alone, so upstream merges never touch it.

```
workain/branding/
  brand.json            name, short name, colours, logo paths: the single source
  assets/               W logo SVG (light/dark), favicons, PWA icons 180/192/512/maskable
  plugin/               @workain/dsh-brand: slot occupants + theme tokens (client plugin)
  rules/
    strings.<lang>.yaml phrase rules per language, with explicit exclusions
    anchors.yaml        exact file+string rewrites for hardcoded text (boot "HARNESS", index.html, profile title)
    service.patch.yml   host config: DeepSeek account/feedback/telemetry off
  apply.mjs             applies assets + rules to the checked-out tree, in CI, before the build
  check.mjs             post-build guard over the shipped artifacts
```

### 3.1 Brand plugin `@workain/dsh-brand` (runtime, zero upstream edits)
- Occupies `sidebar.brand.mark`, `sidebar.brand.name`, `conversation.hero.brand.mark`,
  `conversation.hero.frame` (an empty or a quiet Workain frame instead of the whale animation).
- Calls `overrideTokens` to remap the `--dsw-static-deepseek-*` palette and the brand-primary alias.
- Bundled through `plugins.json` exactly like `@workain/dsh-forge`, so it does not depend on the
  build profile at all.

### 3.2 Build-time transform `apply.mjs` (strings, hardcoded text, assets)
Runs in `workain-host-package.yml` immediately before `Build (official)` (line 161), on the CI
checkout only. Nothing it changes is ever committed.
- **Assets:** copies `assets/*` over `apps/web/public/*` (favicons, PWA icons) and the running-whale
  / onboarding images; writes `manifest.webmanifest` from `brand.json`.
- **Anchors** (`anchors.yaml`): exact `file + old string → new string` rewrites for the handful of
  places with no slot or locale: `boot-page.ts` `'HARNESS'`, `index.html` title and apple title,
  `OFFICIAL_CLIENT_BUILD_ENVIRONMENT.DSH_CLIENT_TITLE`. **Every anchor must match exactly once,
  otherwise the build fails.** This is how an upstream change shows up as a red build instead of a
  silent regression.
- **Phrase rules** (`strings.<lang>.yaml`) over `src/client/**/locales.ts`-style files and
  `locale/*.json`: `DeepSeek Harness` → `Workain` in every language, `DSH` → `Workain` only in
  prose. Exclusions are explicit: CLI commands (`dsh web`, `dsh plugin add`), code spans, package
  names, `DSH_*` env vars, URLs. Full-sentence rewrites keyed by message key cover the places
  where a word swap is not enough: the home slogan "Into the Unknown"/"探索未至之境", the "Preview
  Notice" about "DeepSeek Harness 0.2", and the account copy if it is not switched off.
- The transform prints a per-rule hit count, and a rule with **zero** hits fails the build, so rules
  cannot rot silently.

The `official` build profile is kept: upstream's own checks (`check-shipped-profiles`,
`client-build-environment` verification) keep working, and only the title value changes through
an anchor.

### 3.3 Host config `service.patch.yml` (DeepSeek-as-a-service off, not renamed)
Applied like `roles.patch.yml` today:
- `credentials/deepseek-account` (sign-in, balance, top-up, quota prompts, Settings → Account): disabled.
- Session telemetry: `DSH_TELEMETRY_MODE` off. By default (`FEEDBACK_ONLY`, `cordis.patch.yml:221-225`)
  session logs go to `dsh-otel-collector.deepseeksvc.com` when a user submits feedback.
  **[unverified on the live Host: the default is read from code; the Host's runtime env was not inspected.]**
- Feedback menu: our own target, not DeepSeek's Feishu form.
- First-run "Preview Notice": off, or rewritten by a phrase rule.
- **Kept:** DeepSeek as an LLM provider/model choice. It is a model the user picks, not our brand.

### 3.4 Guard `check.mjs` (the mechanical check, CLAUDE.md §3.5)
Runs after the build, over what actually ships: `apps/web/dist/**` and `packages/*/*/lib/client*.js`,
plus the assembled `locale/*.json`.
- Denylist: `DeepSeek Harness`, `DSH Local Build`, `HARNESS` boot wordmark, `harness.deepseek.com`,
  `platform.deepseek.com`, `deepseeksvc.com`, the Feishu form host, and the sha256 of every
  upstream brand asset (favicon, whale PNG/WebP, fish SVG path).
- Allowlist file with a reason per entry, for the legitimate cases: model/provider names,
  `api.deepseek.com` for the DeepSeek provider, `@deepseek-ai/*` module ids, CLI command text if kept.
- Fails the build on any hit. Its own fixture test feeds it one upstream asset and one "DeepSeek
  Harness" string and asserts it goes red (§3.5(iii): a silent gate must be demonstrated firing).
- Optional second layer: `smoke.sh` fetches `/` from the smoke-booted Host and asserts `<title>`
  and the manifest name.

### 3.5 Upstream update flow after this lands
1. Merge or rebase the new upstream tag as today. `workain/branding/` never conflicts.
2. CI build: anchor or zero-hit rule failures point at exactly what upstream moved. The guard
   lists new brand strings upstream added. Each is fixed by editing a rule in `workain/branding/`,
   never by editing the upstream file.
3. Expected cost per upstream bump: minutes to an hour of rule edits, versus re-resolving text
   conflicts across 8 languages.

## 4. Options considered

| Option | Upstream conflict surface | Catches new upstream strings | Verdict |
|---|---|---|---|
| A. Edit upstream files in place (sed + commit) | 1–11 files per bump on top of today's 23, every bump | **no**, silent misses | rejected |
| B. i18n override via derived languages (`en-workain`) | 0 | partly (UI keys only, not package descriptions) | rejected: fake languages in the picker, browser auto-detection breaks |
| C. Run-time rewrite in the front door (HTML/JS response rewriting) | 0 | no (minified bundles, hashed assets) | rejected: fragile, invisible in the fork |
| **D. Brand plugin + build-time transform + config + post-build guard** | **0 committed** | **yes**: the guard fails on them | **recommended** |

## 5. Outside the fork (plain edits, our own code)
- Front door `harness-control/deploy/dsh-door/frontdoor.py`: "Sign in to dsh", "Use your
  harness-control account.", "Your dsh workspace is starting / taking longer", about 10 error headings,
  `tenant_route.py` detail lines. Also add the favicon that the door currently leaves off on purpose (hc#2093).
- Our plugins: telegram bot ("DeepSeek Harness Telegram bot", "Chat with deepseek…", "DSH sessions",
  "Restart dsh web"), forge ("Harness restart/settings"; default branch prefix `dsh/` is visible in
  users' GitHub), and package descriptions of better-workspace, session-messenger, org-admin and ui-kit.

## 6. Legal guardrails (not legal advice; for the operator to confirm)
- MIT requires the copyright and permission notice in "copies or substantial portions". It stays
  in `LICENSE` and `THIRD_PARTY_NOTICES.md` inside the shipped Host package (`dsh-builds/<ver>`).
  It does not require a mention in the UI. An "Open-source licenses" page is good practice and is
  an operator choice (open question 6).
- Upstream `BRAND_GUIDELINES.md` asks derivative projects not to use the "DeepSeek Harness"
  trademark or official brand materials in a way that implies endorsement. Removing them is
  consistent with that.

## 7. Out of scope
Desktop app (1,059 lines in 205 files, auto-updates from `download.deepseek.com`) and the CLI
(binary `dsh`), technical identifiers (`@deepseek-ai/*`, `DSH_*`), and the outbound User-Agent
`deepseek-harness/…`. Users don't see it, but model APIs and fetched sites do. It is a candidate
for a later anchor.
