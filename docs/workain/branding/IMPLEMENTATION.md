# Workain rebrand of the dsh web UI: implementation (harness-control#2368)

Branch `issue-2368-workain-brand` of `workain/deepseek-harness`, on `fc6d9ecf54` + the research docs.
Architecture: option D of `design.md` (brand plugin + build-time transform + config + post-build guard).
**No upstream-owned file is edited in git.** Everything is under `workain/branding/`; upstream files
change only in the CI runner's checkout, through `apply.mjs`, and only through the anchors and rules listed below.

## 1. What was built

```
workain/branding/
  brand.json              single source: name, colours, logo geometry, theme tokens
  generate.mjs            brand.json -> assets/*.svg + plugin/client.js   (--check: fail if stale)
  tools/render_png.py     brand.json geometry -> the four PNG icons (Pillow, 8x supersampled)
  tools/wordmark.py       Montserrat SemiBold outlines -> assets/workain-wordmark.svg (fontTools)
  assets/                 workain-logo.svg, workain-logo-square.svg, workain-mark.svg, workain-wordmark.svg,
                          favicon.svg, favicon-dark.svg, apple-touch-icon.png (180), icon-192.png,
                          icon-512.png, icon-maskable-512.png
  plugin/                 @workain/dsh-brand 0.1.0: package.json, lib/index.js (empty host half),
                          client.js (generated browser half), cordis.patch.yml (bundle patch)
  rules/anchors.json      6 exact-once rewrites of hardcoded text
  rules/keys.json         18 en/ru whole-message rewrites by key
  rules/phrases.json      3 phrase rules over every locale source
  apply.mjs               the build-time transform
  check.mjs               the post-build guard (+ --self-test fixture)
  check-allowlist.json    accepted hits, each with a reason
  tests/brand.test.mjs    unit tests: phrase exclusions, key rewrite, generated outputs, plugin registrations
```

Wiring (ours, not upstream): `workain/host-package/plugins.json` gains a `bundled` row for
`@workain/dsh-brand` (source `in-tree`, path `workain/branding/plugin`, build step
`node ../generate.mjs --check`); `.github/workflows/workain-host-package.yml` gains the step
**Apply the Workain brand** right before `Build (official)` (generate --check, unit tests, check
self-test, apply, runner-local commit like the version stamp) and **Workain brand check** right after it.

### 1.1 Logo (operator decision 1)
Measured from `assets/workain-logo-operator.png` (640x640) with PIL: tile `#1B1A16`, W `#E8A94A`,
bars `#B77529` (the brief's estimates were #1B1A17 / #E8AC4E / #B8782F). The W is a 13-point polygon,
symmetric about x = 320, box 146..494 x 198..442; bars 336x9 at y 116 and 516. Redrawn by hand as that
polygon plus two rounded rects; a side-by-side render against the operator PNG matched visually.
- `workain-logo.svg`: tile (radius 128/640), W, both bars. `workain-logo-square.svg`: full-bleed original framing.
- `workain-mark.svg` (small sizes, used in the UI): no bars (below one pixel at 16-34 px), W scaled 1.3.
- `favicon.svg` = the mark; `favicon-dark.svg` adds a thin bar-coloured edge so the near-black tile stays visible on a dark tab strip.
- PNGs: `apple-touch-icon.png` 180 and `icon-maskable-512.png` are full-bleed squares (maskable: W+bars scaled 0.82, inside the 80 % safe circle); `icon-192/512.png` are the rounded tile on transparency.
- Wordmark "Workain": outlines of Montserrat SemiBold (600, SIL OFL, `JulietaUla/Montserrat` `fonts/ttf/Montserrat-SemiBold.ttf`, sha256 `b4e15633…2fd0`) with GPOS kerning (W-o -55), `fill="currentColor"`. Outlines, not text, because the UI ships only Montserrat 300/400/500.
- Rasterizer: none of rsvg-convert/inkscape/cairosvg was installed; PNGs are drawn with Pillow from the same brand.json geometry (allowed by the brief). Headless Chromium (Playwright cache) was used only to look at the SVGs.

### 1.2 Brand plugin `@workain/dsh-brand` (runtime, no upstream edits)
Hand-written module-loader form, exactly like the vendored forge plugin (`window.__ModuleLoader__.load`,
`require('react')`), so it needs no build toolchain. It registers at **priority -10**, which shadows the
upstream occupants (all at the default 0; `ui-slots` renders the lowest priority, `index.ts:1268-1310`):

| Slot | Occupant |
|---|---|
| `sidebar.brand.mark` | Workain mark at the requested size (collapsed rail + expanded row) |
| `sidebar.brand.name` | Workain wordmark, 15 px, `--dsw-alias-label-primary` |
| `conversation.hero.brand.mark` | Workain mark beside the home headline (upstream has no occupant here, so the whale fallback always showed) |
| `conversation.hero.frame` id `pixel-whale` | quiet layout-neutral frame (`display: contents`), no whale canvas |
| `settings.onboarding` id `welcome-notice` | completes the step and renders nothing: the first-run "Preview Notice" never shows (operator decision 5) |

Theme: `ctx.inject(['theme'])` -> `theme.overrideTokens('@workain/dsh-brand', brand.json theme.tokens)`
(23 tokens, light and dark). Primary buttons, `brand-primary`, links and the bubble become the admin
accent `rgb(65,118,230)` instead of dsh's near-black; page/sidebar/panel surfaces follow the admin
prototype (light 245,247,250 / 241,243,245 / white; dark 15,17,21 / 21,21,23 / 27,27,28). The
`--dsw-static-deepseek-*` scale is restated from brand.json (it is already the same blue: the prototype
copied it from dsh), so the palette is ours even if upstream changes it. Montserrat: dsh already loads
it as `--dsw-font-family-brand`; nothing added.

**Why this route ships:** `pack-plugins.mjs` already supports `source.kind: "in-tree"` and runs
`npm pack` in the directory; the tarball goes into `bundled-plugins/` like forge/board, harness-control
installs every bundled plugin with `dsh plugin --profile web add <tgz>`, and `plugin add` activates a
package that declares `dsh.bundle`, appending it after `dsh-web-app` in the profile's bundle order
(`app-boot/src/profile-plugins.ts:115-120`). Verified locally: `pack-plugins.mjs --list <brand row only>`
packs `workain-dsh-brand-0.1.0.tgz` (4 files) with `engines_dsh >=0.2.2-rc.5`, which semver accepts for
`0.2.2-rc.5-workain.N` with prereleases included (the rule assemble.mjs applies).

### 1.3 DeepSeek service UI off (operator decision 5), by the launch overlay
Decided by the Host's launch overlay `workain/host-package/roles.patch.yml` (harness-control#3138), not by the brand
plugin: the overlay is applied after every bundle and after the profile's own patch. The brand plugin mounts only its
own row. The overlay disables nine rows; `packages/boot/plugin-manager/tests/host-overlay.spec.ts` checks them:

| Row | What disappears |
|---|---|
| `deepseek-account` (`@deepseek-ai/dsh-deepseek-account`) | host credential provider of the DeepSeek account. The headless bundle disables it the same way; `llm-deepseek` and `web-search-deepseek` read it with `ctx.get(...)?.`, so they keep working on the API key |
| `llm-deepseek-account` | the "DeepSeek Account" model route (unusable without the account) |
| `ui-settings-account` | Settings -> Account, sidebar account launcher, sign-in, balance, top-up/quota notice, and the account-menu Feedback entry that opens DeepSeek's Feishu form |
| `ui-account-notifications` | DeepSeek platform notices; it injects `accountUi`, which only ui-settings-account provides |
| `session-log-deepseek` | the session log that goes along with requests to the official DeepSeek API |
| `ui-settings-session-log` | the switch for it in Settings -> General |
| `plugin-package-inventory-deepseek` | the list of active plugin packages in the same requests |
| `product-analytics`, `desktop-product-telemetry` | usage events; upstream mounts them only for its desktop app |

DeepSeek **as a model provider** (`llm-deepseek`, API key, model names) is untouched (decision 6).
The design's separate `service.patch.yml` is part of this overlay: one place, applied on every launch by
harness-control with `DSH_HOST_ROLES_OVERLAY` on. A Host started without the overlay keeps upstream's defaults.

### 1.4 Languages: en and ru only (operator decision 3)
`packages/client/locale` has no config for the catalog: zh is a built-in (`LOCALE_IDS = ['zh','en']`)
and ja/es/fr/de/ru/pt are added by a hardcoded loop in `apply()`. Detection picks the first catalog
entry matching the browser's tags (`detectBrowserLocale`), so restricting the catalog is sufficient
and is done by two anchors (`locale-languages-en-ru`, `locale-no-zh`). The other dictionaries stay
registered (harmless: lookup only walks the active locale's chain); a stored `zh`/`ja` preference
resolves to the browser-derived locale. Not done through a plugin because no plugin API removes a catalog entry.

## 2. Every anchor and rule, with hit counts
From `node workain/branding/apply.mjs` in a throwaway worktree (`git worktree add /tmp/brand-apply-2368 HEAD --detach`, removed afterwards) at `0bb917aef0`:

| Step | Rule | Hits |
|---|---|---|
| generated | committed outputs match brand.json | ok |
| asset | favicon.svg, favicon-dark.svg, apple-touch-icon.png, icon-192.png, icon-512.png, icon-maskable-512.png over `apps/web/public` (target must exist) | 6 replaced |
| asset | `manifest.webmanifest` name/short_name "Workain", background `#1B1A16`, theme `#F5F7FA` | 1 |
| anchor | `boot-wordmark` packages/client/web/src/boot-page.ts `'HARNESS'` -> `'WORKAIN'` | 1 |
| anchor | `index-title` apps/web/index.html `<title>DSH Local Build</title>` | 1 |
| anchor | `index-apple-title` apps/web/index.html apple-mobile-web-app-title "DSH" | 1 |
| anchor | `official-client-title` scripts/client-build-environment.ts `DSH_CLIENT_TITLE: 'DeepSeek Harness'` | 1 |
| anchor | `locale-languages-en-ru` packages/client/locale/src/client/index.ts language loop -> ru only | 1 |
| anchor | `locale-no-zh` same file, built-in catalog loop skips zh | 1 |
| key en+ru | ui-conversation `hero.headline` -> "What are we working on?" / "Над чем работаем?" | 2 |
| key en+ru | ui-conversation `hero.preview` -> "Beta" / "Бета" | 2 |
| key en+ru | ui-conversation `error.sessionInUse` (drops `dsh web`) | 2 |
| key en+ru | ui-model-selection `error.sessionInUse` (drops `dsh web`) | 2 |
| key en+ru | ui-plugin-manager `installGuideIdHint` (drops `dsh plugin add`) | 2 |
| key en+ru | ui-plugin-manager `reasonStopProfile` (drops `dsh plugin`) | 2 |
| key en+ru | ui-plugin-manager `installSpecPlaceholder`, `installGuideIdExample` (whale-pet example -> `@author/plugin`) | 4 |
| key | locale `brand.localBuild` en.ts / ru.ts -> "Workain" | 2 |
| phrase | `product-name` "DeepSeek Harness" -> Workain (every language) | 127 |
| phrase | `dsh-word` `DSH` as a word -> Workain (every language) | 478 |
| phrase | `harness-word` capitalised `Harness` as a word -> Workain (every language) | 90 |

Phrase targets: 2,450 files (`packages/*/*/src/**/{locales,locale,guide-locales}.ts`, `src/**/locales/*.ts`,
`packages/*/*/locale/*.json`, tests excluded), 121 changed. Exclusions: comment lines, `import`/`export * from`/
`declare module` lines, backtick code spans; case-sensitive (lowercase `dsh` CLI text, package names,
`.dsh-created-plugins/`, `dsh.keybindings.v1` never match); lookarounds keep `DSH_*`, `$DSH_HOME`,
`@scope/dsh-*`, URLs and hyphenated/dotted ids out (`powered-by-DSH`, `backToHarness` stay).
Phrase rules run on **all** languages, not only en/ru: the other dictionaries still ship in the bundles,
and check.mjs denies "DeepSeek Harness" in any language.

## 3. Verified, and how
- **apply.mjs** on a throwaway worktree: every anchor 1 hit, 18/18 keys, phrase totals above, exit 0.
  All 29 rewritten `.ts` files parse with TypeScript 5 `transpileModule` (0 syntax diagnostics; the
  parser was shown to report a planted unbalanced quote); every rewritten `.json`/manifest parses.
  Changed files outside locale sources: exactly `apps/web/index.html`, the 7 `apps/web/public` files,
  `boot-page.ts`, `client-build-environment.ts` (+ the locale client index for the two language anchors).
- **apply.mjs fails loudly**, each shown once: a second run on the same tree (anchor 0 hits -> exit 1);
  a phrase rule edited to match nothing ("zero hits: product-name" -> exit 1); a key renamed
  ("hero.headlineGone [en] ... found 0" -> exit 1).
- **check.mjs --self-test** (fixture, runs in CI before the build): clean Workain build green; **planted
  upstream whale favicon** (byte-identical, renamed) red and attributed to that file; removed -> green;
  **planted "DeepSeek Harness" string** in a client bundle red; allowlisted for that file green, same
  entry for another file red; the name inside a doc comment green; index.html without the Workain title red.
  Three mutants of check.mjs (string regex broken, hash match disabled, title check disabled) each make
  the self-test fail.
- **Unit tests** `node --test workain/branding/tests/*.test.mjs`: 4/4 pass (phrase exclusions, key rewrite per
  language block, generated outputs not stale, plugin registers 5 occupants at priority < 0 and passes
  brand.json tokens to `overrideTokens`; the notice occupant calls `complete()` and renders null).
- **Packing**: `pack-plugins.mjs` packs the in-tree plugin; `engines.dsh` accepts `0.2.2-rc.5-workain.N`.
- **Source preview of the guard**: after apply, the only denylisted strings left in client sources
  (`packages/*/*/src/client/**`, `packages/client/*/src/**`, non-comment lines) are the Feishu URL in
  ui-settings-account's `contact-config.ts` and the `owner` field of ui-primitives' icon-artwork manifest;
  both are in `check-allowlist.json` with reasons.
- Workflow YAML parses.

## 4. NOT verified
- **No build was run** (`build:official` needs ~8 GiB and a full `pnpm install`; this box had load 14-17
  and 7 GiB free, pnpm not installed). So check.mjs has **never run against real built artifacts**: its
  first real run is the next host build. It may go red on strings that only appear after bundling
  (shared non-client modules inlined into `lib/client.js`). That is the intended failure direction; fix by
  a rule or a reasoned allowlist entry. Allowlist entries for `platform.deepseek.com`/`harness.deepseek.com`
  in ui-settings-account are pre-emptive and may report as unused.
- **Nothing was opened in a browser.** Slot shadowing, the token overrides and the skipped notice are
  verified against the upstream source and a fake runtime, not on a live Host. In particular unverified:
  that `plugin add` orders our bundle after `dsh-web-app` on a real profile (read from code), that the
  token overrides look right on every surface, that `immediately: true` avoids a whale flash on boot.
- `smoke.sh` was not extended; it already asserts that every bundled plugin (now including the brand
  plugin) installs and is mounted in the composed config, but it does not assert the title or the
  disabled account rows.
- No host build was tagged and nothing was deployed (left to the orchestrator).

## 5. Decisions taken here (operator may override; each is one line in a rules/brand file)
- Accent = admin blue `rgb(65,118,230)` (identical to dsh's own `deepseek-500`); what changes is that
  primary buttons/brand-primary use it instead of near-black. Logo amber is used only in the logo.
- Home headline "What are we working on?" / "Над чем работаем?"; badge "Beta" / "Бета" (`rules/keys.json`).
- Boot wordmark `WORKAIN` in capitals (the boot card's letter-spaced style).
- `DSH` and capitalised `Harness` -> "Workain" everywhere in UI copy, including plugin descriptions
  ("Workain SDK subagent backend", "Workain development context").
- DeepSeek Account model route disabled together with the account (it cannot authenticate without it).
- JSON rule files instead of the design's YAML (Node has no YAML parser without a dependency).

## 6. Open items
1. **Running indicator**: the chat "running" icon is an animated whale tail (`ui-chat` `running-whale@2x.png`
   + inline SVG path in `RunningWhaleTail.tsx`). Needs new animation art and an anchor; allowlisted with an OPEN ITEM reason.
2. Hardcoded English fallbacks outside locale files keep "DSH" (e.g. `ui-chat/.../turn-error.ts:46`
   "The DSH process exited…", used only when the locale key is missing). Not denylisted (bare `DSH` is too
   generic to deny); add anchors if wanted.
3. Model-facing identity and User-Agent are Workain since the 2026-12-09 review: anchors system-prompt-identity, ua-web-fetch, ua-deepseek-api, ua-web-search-deepseek; harness-dev-context prompts via the phrase rules. The running indicator is a pulsing W (assets/running-w@2x.png, tools/render_running.py; anchor running-still-w).
   Harness." (`core/system-prompt`), harness-dev-context prompts, User-Agent `deepseek-harness/…`. Not part of
   the web UI scope (design.md section 7); visible to the model, and the model may repeat it to the user.
4. Front door (`harness-control/deploy/dsh-door`) and our own plugins' copy (telegram bot, forge,
   org-admin, ui-kit) are outside this fork (design.md section 5).
5. Decision 8, CLI hints: the four en/ru messages with `dsh web` / `dsh plugin …` were rewritten; the
   remaining lowercase `dsh` in copy is package-name examples (`dsh-xxx`), the `.dsh-created-plugins/`
   folder and the `dsh.keybindings.v1` storage key, which name real artefacts and were left.
6. Optional: extend `smoke.sh` to fetch `/` and assert `<title>Workain</title>`, and `--dump-config` to
   assert the nine disabled rows.
