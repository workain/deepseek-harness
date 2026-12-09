# Brand inventory of the fork's web UI (DeepSeek / DeepSeek Harness / DSH / whale)

- Repo: `workain/deepseek-harness` fork, worktree `dsh-2368-whitelabel`, HEAD `fc6d9ecf54`.
- Scope: the web client served by the Host (`apps/web`, `packages/client/*`, `packages/*/*/src/client`,
  plus the `locale/*.json` display metadata of every package, because the Plugin manager and the
  Settings -> Plugin list render it). Desktop and CLI are in the last section.
- Method: `git grep` (commands with counts at the end) plus a small string-literal scanner
  (`/tmp/brandinv/scan.py`, not committed) to split technical identifiers from prose and to
  attribute lines to a language. Nothing was built or run in a browser: "rendered where" comes
  from reading the code, not from screenshots. Anything not traced to a render site is marked
  `[unverified]`.
- Research only: no source file was changed.

Classes: **BRAND** = BRAND-VISIBLE (rename/replace) · **SERVICE** = DEEPSEEK-SERVICE-UI (tied to
DeepSeek's own cloud/account; disable, do not rename) · **MODEL** = MODEL-PROVIDER (keep) ·
**TECH** = TECHNICAL-ID (invisible, keep) · **UNSURE**.

## 1. Summary

### 1.1 By class (rows of the detailed table, section 2)

| Class | Rows | Notes |
|---|---|---|
| BRAND | 46 | logos, titles, manifest, favicons, "DSH"/"DeepSeek Harness"/"Harness" in copy, DeepSeek slogan on home, blue palette |
| SERVICE | 19 | DeepSeek account sign-in/top-up/balance/onboarding, account notifications, Feishu feedback form, session-log upload + DeepSeek OTel endpoint, DeepSeek chat import |
| MODEL | 7 | DeepSeek models/providers, DeepSeek search/fetch APIs, default model `deepseek-flash` (row 57 is counted as SERVICE but its provider card is MODEL) |
| TECH | 9 | `@deepseek-ai/*`, `DSH_*`, `dsh` CLI, `dsh-resource://`, repo URLs, User-Agent |
| UNSURE | 5 | plugin preview SVG, profile descriptions "over dsh-base", Montserrat font, 401 text, Codex clientInfo |
| other | 2 | row 87 (checked, no brand), row 88 (pointer to section 3) |
| **total** | **88** | tallied from the section 2 class column |

### 1.2 By mechanism (line counts; how a rename would have to be done)

| Mechanism | What | Lines (all langs) | en lines | Files/packages |
|---|---|---|---|---|
| Slot occupants | `sidebar.brand.mark`, `sidebar.brand.name` (official only), `conversation.hero.frame` (always), `conversation.hero.brand.mark` (declared, **no occupant**, fallback whale always shown) | n/a | n/a | 4 slots, 3 packages |
| Slot fallbacks / hardcoded JSX | `FishLogo`/`FISH_LOGO_PATH` users: SidebarRoot (2 sites), EmptyHero HeroFish, liveshare viewer; RunningWhaleTail | 16 refs | n/a | 6 files (`FishLogo|FISH_LOGO_PATH`) |
| Central locale TS | `packages/client/locale/src/locales/<lang>.ts` key `brand.localBuild` | 8 | 1 | 8 files |
| Inline `locales.ts` (and `locale.ts`, `guide-locales.ts`, `locales/onboarding.ts`) | brand words in UI copy | 835 raw (787 string literals) | ~100 | 23 files in 21 packages |
| Package `locale/<lang>.json` | plugin title/description shown in Plugin manager / Plugin list | 319 | 30 | 31 packages |
| Hardcoded TS strings (no locale) | boot wordmark `HARNESS`, turn-error fallbacks, vite default title, 401 body, DevTools target title | 68 string literals in client scope (most are technical) | en-only | see rows |
| Static assets | favicon x2, PWA icons x4, manifest, `running-whale@2x.png`, `breach-atlas.webp`, 10 onboarding images, 2 plugin `icon.svg` | n/a | n/a | 19 files |
| HTML / build env | `index.html` title + apple title, `DSH_CLIENT_TITLE`, `DSH_CLIENT_BUILD_PROFILE` | 3 + 2 | n/a | 3 files |
| CSS | `--dsw-static-deepseek-*` palette (46 lines, 2 files), DeepSeek-blue alias `--dsw-alias-brand-primary-new-colorprimary-new-color` (23 lines, 8 files), Montserrat brand font | ~70 | n/a | ~11 files |

Term split (lines, all langs): locale JSON — DeepSeek 164, DSH 101, bare "Harness" 61. Inline
locale TS — DeepSeek 339, DSH 461, bare "Harness" (without "DeepSeek") 35, whale 10 (all in the
`dsh-plugin-whale-pet` example).

### 1.3 Top findings

1. **The home screen always shows the DeepSeek whale, on every build profile.** `ui-conversation`
   declares slot `conversation.hero.brand.mark` but nothing registers it, so the fallback
   `HeroFish` (the DeepSeek whale path, animated on hover) renders next to the headline
   (`EmptyHero.tsx:149-151`). Gating `ui-brand-official` does not remove it.
2. **The home headline is DeepSeek's own slogan**: `hero.headline` = "探索未至之境" / "Into the
   Unknown" (`ui-conversation/src/client/locales.ts:79,478`, 8 langs) with a "Preview" badge.
3. `PixelWhale` (`conversation.hero.frame`) is registered **unconditionally**
   (`ui-brand-official/src/client/index.ts:16-20`); only the sidebar seats are profile-gated.
   Its atlas `breach-atlas.webp` comes from a DeepSeek-internal video (README cites
   `yinghuo-hg.deepseek.com`).
4. `FishLogo` = the DeepSeek whale, and it is the **fallback** in both sidebar seats, so a
   non-official build still shows the whale (collapsed rail + expanded row) plus
   "DSH Local Build" + version.
5. **Loading screen** hardcodes `HARNESS` (`packages/client/web/src/boot-page.ts:37`), with no
   locale and no slot.
6. **The DeepSeek-account surface is enabled on web by default**: host `deepseek-account` is in
   `packages/bundle/base/cordis.patch.yml:120`; `ui-settings-account` and
   `ui-account-notifications` are in the web-app roster. Once `account/watch` is granted they add
   the Settings -> Account section, the launcher menu, the quota/top-up notice and sign-in. This
   should be disabled, not renamed.
7. **Data flows to DeepSeek**: the session-log OTel exporter defaults to
   `https://dsh-otel-collector.deepseeksvc.com/v1/logs` (`bundle/base/cordis.patch.yml:225`, mode
   `FEEDBACK_ONLY`), with UI copy "Help improve DeepSeek models and products". The account-menu
   Feedback entry opens a DeepSeek **Feishu** form with the uid and harness_version
   (`ui-settings-account/src/contact-config.ts:13`).
8. **The web "Preview Notice"** (`ui-settings-models` WelcomeNotice, registered only when not
   desktop, `index.ts:147`) is a full paragraph about "DeepSeek Harness 0.2", in 8 langs.
9. **"DSH" is the product name in most UI copy**: Plugin manager (185 lines), Plugin market (32),
   Agent preset (44), Entry customization (24), plus the voice/cua/liveshare/recommendation
   plugins. Many of these also embed the CLI verb (`dsh web`, `dsh plugin add`), so the rename
   has to tell the product name apart from the binary name.
10. **External identity**: User-Agent `deepseek-harness/<v> (+https://github.com/deepseek-ai/...)`
    (`llm/llm/src/attribution.ts:60-63`, `web/web-fetch-http/src/index.ts:23`). No user sees it,
    but every LLM and fetch target does.

## 2. Detailed table

Locales column: number of the 8 UI languages affected (en zh ja es fr de ru pt); "—" = not localized.
"Vis" = user-visible in the default web build (y / n / opt = only when an optional/experimental
plugin is enabled; none of `packages/experimental/*` is in the default `web-app` roster,
`packages/bundle/web-app/cordis.patch.yml`).

### 2.1 Document, PWA, static assets

| # | Item | File:line | Rendered how | Vis | Class | Locales |
|---|---|---|---|---|---|---|
| 1 | `<title>DSH Local Build</title>` | apps/web/index.html:12 | rewritten at build by `clientDocumentTitle()` to `DSH_CLIENT_TITLE` (apps/web/vite.config.ts:15,23-28) | y | BRAND | — |
| 2 | `DSH_CLIENT_TITLE: 'DeepSeek Harness'`, `DSH_CLIENT_BUILD_PROFILE: 'official'` | scripts/client-build-environment.ts:20-23 | build-time env for the official profile | y (official) | BRAND | — |
| 3 | runtime `document.title` = `<session> — <productTitle>`; productTitle = `DSH_CLIENT_TITLE ?? t('brand.localBuild')` | packages/client/ui-layout/src/client/AppFrame.tsx:261; DocumentTitle.tsx:25-26 | browser tab | y | BRAND | 8 (fallback) |
| 4 | `apple-mobile-web-app-title` "DSH" | apps/web/index.html:9 | iOS home-screen label | y | BRAND | — |
| 5 | manifest `name` "DeepSeek Harness", `short_name` "DSH" | apps/web/public/manifest.webmanifest:2-3 | PWA install / app name | y | BRAND | — |
| 6 | favicon.svg / favicon-dark.svg (DeepSeek whale path, 50x50) | apps/web/public/favicon*.svg; linked index.html:10-11 | tab icon | y | BRAND | — |
| 7 | apple-touch-icon.png, icon-192.png, icon-512.png, icon-maskable-512.png | apps/web/public/; generated by apps/web/scripts/render-app-icons.ts (whale tile) | PWA / iOS icons | y | BRAND | — |
| 8 | Boot/loading card wordmark `'HARNESS'` | packages/client/web/src/boot-page.ts:37 (`--dsh-boot-brand` in boot-page.module.css:8) | shown before plugins load | y | BRAND | — (hardcoded en) |
| 9 | `running-whale@2x.png` mask + inline 16x16 whale-tail SVG fallback | packages/client/ui-chat/src/client/assets/running-whale@2x.png; chat/RunningWhaleTail.tsx:10-14; ChatView.module.css:292-313 | RunningStatus row while the agent runs (ChatFlow.tsx:96) | y | BRAND | — |
| 10 | `breach-atlas.webp` (whale animation atlas) | packages/client/ui-brand-official/src/client/assets/breach-atlas.webp | PixelWhale canvas (row 15) | y | BRAND | — |
| 11 | Onboarding raster art `onboarding-welcome*.webp`, `onboarding-recharge*.webp` (+5 svg) | packages/client/ui-settings-account/src/client/assets/ | desktop onboarding overlay (`desktop` gate, index.ts:48,180,278) | n on web | SERVICE (content `[unverified]` — not opened) | zh/en variants |
| 12 | Plugin icons: "DSH" badge on `#4D6BFE` | packages/experimental/skill-badge/icon.svg; badge-skill-bundle/icon.svg | Plugin manager tile (icon read by boot/app-boot/src/package-meta.ts:159-179) | opt | BRAND | — |
| 13 | Plugin preview images containing DSH | packages/experimental/badge-skill-bundle/docs/preview{,.zh}.svg | where it is shown is `[unverified]` (bundle detail doc?) | opt | UNSURE | 2 |

### 2.2 Logo components and slots

| # | Item | File:line | Rendered how | Vis | Class | Locales |
|---|---|---|---|---|---|---|
| 14 | `FishLogo` / `FISH_LOGO_PATH` / `FISH_LOGO_VIEWBOX` (= DeepSeek whale) | packages/client/ui-primitives/src/FishLogo.tsx:3-15; exported index.ts:54 | primitive used by rows 16-20 | y | BRAND | — |
| 15 | `BrandWordmark` (DeepSeek wordmark SVG paths, optional whale) | packages/client/ui-primitives/src/BrandWordmark.tsx:16-50 | only via OfficialBrandName (row 17) | y (official) | BRAND | — |
| 16 | `PixelWhale`, slot `conversation.hero.frame` id `pixel-whale`, **always registered** | packages/client/ui-brand-official/src/client/index.ts:16-20; home-whale/PixelWhale.tsx:38-49 | canvas behind empty home, plays on blank click | y | BRAND | — |
| 17 | `OfficialBrandMark` (FishLogo) / `OfficialBrandName` (BrandWordmark, no mark), slots `sidebar.brand.mark` / `sidebar.brand.name` | ui-brand-official/src/client/Brand.tsx:1-18; index.ts:21-26 (gated `DSH_CLIENT_BUILD_PROFILE === 'official'`) | expanded sidebar brand row; collapsed rail | y (official) | BRAND | — |
| 18 | Collapsed rail mark: `renderSlot('sidebar.brand.mark', …, { fallback: <FishLogo/> })` | packages/client/ui-sidebar/src/client/SidebarRoot.tsx:297 | sidebar toggle rests as the whale | y | BRAND | — |
| 19 | Expanded brand row fallbacks: FishLogo + `t('brand.localBuild')` + build version (click copies the version) | SidebarRoot.tsx:338-355 | non-official builds | y | BRAND | 8 |
| 20 | **`conversation.hero.brand.mark` slot, no occupant → fallback `HeroFish`** (whale + swim morph paths) | packages/client/ui-conversation/src/client/skeleton/EmptyHero.tsx:74-127,149-151; slot declared apply.ts:354 | empty-home headline, every profile | y | BRAND | — |
| 21 | LiveShare viewer brand: `ViewerBrandMark` (FishLogo) + name seat with owner's DSH version | packages/experimental/liveshare/src/client/viewer-brand.tsx:15,59-95 | shared-session viewer page, registered at priority -10 over official | opt | BRAND | 8 (name copy) |
| 22 | Web-app roster comment / row for `ui-brand-official` | packages/bundle/web-app/cordis.patch.yml:361-363 | enables row 16/17 | y | BRAND (removal point) | — |

### 2.3 UI copy — central and inline locales

| # | Item | File:line | Rendered how | Vis | Class | Locales |
|---|---|---|---|---|---|---|
| 23 | `brand.localBuild` "DSH Local Build" / "DSH 本地构建" … | packages/client/locale/src/locales/{en:36,zh:34,ja,es,fr,de,ru,pt:37}.ts | sidebar name fallback, document-title fallback | y | BRAND | 8 |
| 24 | `hero.headline` "Into the Unknown" / "探索未至之境" (DeepSeek slogan) + `hero.preview` "Preview" | packages/client/ui-conversation/src/client/locales.ts:79-80,478-479 (+6 langs) | empty-home headline | y | BRAND | 8 |
| 25 | Session-in-use error "…another running DSH instance (such as dsh web or the desktop app)…" | ui-conversation/src/client/locales.ts:786 (+7); ui-model-selection/src/client/locales.ts:58 (+7) | error toast/banner | y | BRAND (keep `dsh web` CLI token) | 8+8 |
| 26 | Plugin manager copy: "Restart DSH…", "This plugin ships with DSH", "Version for this DSH", "can damage DeepSeek Harness", placeholder `dsh-plugin-whale-pet`, `dsh plugin add` | packages/client/ui-plugin-manager/src/client/locales.ts (185 raw lines; en block ~l.300-600, e.g. 326-331,378-435,482,559,586-593) | Plugins page, install dialog | y | BRAND (mixed with TECH CLI verbs) | 8 |
| 27 | Plugin market: "Provided by DSH", compat messages "requires DSH {range}" | packages/client/ui-plugin-market/src/client/locales.ts:154-157 (+7) | market cards | y | BRAND | 8 |
| 28 | Agent preset: "Creator mode to add capabilities to DSH", "make your own DSH plugin"; guide "dsh-doc skill", "A plugin adds capabilities to DSH" | packages/client/ui-agent-preset/src/client/locales.ts:41,61,75 (+7); guide-locales.ts:14,58,60,66 (+7) | mode picker, Creator guide | y | BRAND | 8 |
| 29 | Entry customization: "Create a DSH plugin with a left sidebar entry" ×3 | packages/client/ui-entry-customization/src/client/locales.ts:7-9 (+7) | entry customization menu | y | BRAND | 8 |
| 30 | Chat failure "The DSH process exited before this turn finished…" | packages/client/ui-chat/src/client/locale.ts:400 (+7); hardcoded fallback conversation-nodes/turn-error.ts:46 | failed-turn row | y | BRAND | 8 (+1 hardcoded en) |
| 31 | Shortcuts: "Upgrade Harness and try again", "restart Harness", "localStorage entry dsh.keybindings.v1" | packages/client/ui-shortcuts/src/client/locales.ts:59-61 (+7) | shortcut config error | y | BRAND (+TECH key) | 8 |
| 32 | Browser sidebar: "The embedded browser cannot open the DSH application itself." | packages/client/ui-sidebar-browser/src/client/locales.ts:58 (+7) | browser panel error | y | BRAND | 8 |
| 33 | Office preview: "Enable the document preview service on the computer running DeepSeek Harness." | packages/client/ui-sidebar-documentpreview/src/client/office/locales.ts:33 (+7) | document preview error | y | BRAND | 8 |
| 34 | **Web "Preview Notice"**: welcomeTitle / welcomeBody "DeepSeek Harness 0.2 is still in preview… bring their ideas to life with DeepSeek Harness…" | packages/client/ui-settings-models/src/client/locales.ts:168-170 (+7); registered as `settings.onboarding` id `welcome-notice` only when not desktop (index.ts:147-152) | first-run modal on web | y | BRAND (remove/replace whole text) | 8 |
| 35 | Voice input: "machine running DSH" ×8 | packages/experimental/client-ui-voice-input/src/client/locales.ts:121,159-166,201 (+7) | voice setup | opt | BRAND | 8 |
| 36 | Computer use: "DSH asks before accessing each application", "Run DSH in a signed-in desktop session" | packages/experimental/cua/src/client/locales.ts:11-12 (+7) | CUA permission panel | opt | BRAND | 8 |
| 37 | LiveShare: "This Harness did not report…", "Cannot reach the DSH Liveshare share service" | packages/experimental/liveshare/src/client/locales.ts:256,263,336,380 (+7) | share dialog | opt | BRAND | 8 |
| 38 | Creation / plugin recommendations: "Restart DSH to apply", "incompatible with this DSH version", `.dsh-created-plugins/` | packages/experimental/client-ui-creation-recommendations/src/client/locales.ts:20,26; client-ui-plugin-recommendations/…/locales.ts:38,48 (+7 each) | recommendation cards | opt | BRAND (+TECH folder) | 8 |

### 2.4 Package `locale/*.json` (Plugin manager / Settings -> Plugin list titles and descriptions)

Read by `packages/boot/app-boot/src/package-meta.ts:159-179`, consumed by
`ui-plugin-manager/src/client/PluginManagerPage.tsx` and
`ui-settings-plugin-inventory/src/client/PluginInventorySettingsTab.tsx`. The 8 language files
for one package count as 8 locales.

| # | Package (en title) | Lines all/en | Vis | Class |
|---|---|---|---|---|
| 39 | client/ui-brand-official ("ui-brand-official"; zh "DeepSeek 品牌展示" etc.) | 7/0 | y (Plugin list) | BRAND |
| 40 | context/harness-dev-context ("Harness development context") | 10/2 | y | BRAND |
| 41 | mcp/mcp-client, storage/storage-sqlite, experimental/webhook, hooks-claude-code, hooks-codex, claude-code-mods (description "…in Harness") | 8+8+8+7+7+5 / 1 each | y / opt | BRAND |
| 42 | subagent/subagent-dsh-sdk ("DSH SDK subagent backend", "Run Harness in a subprocess…") | 16/2 | y `[unverified that it is in the web roster]` | BRAND |
| 43 | experimental/skill-badge ("DSH", "official powered-by-DSH badge skill"), badge-skill-bundle ("DSH badge skill", "powered by dsh" badge on documents/PRs) | 16/2 + 16/2 | opt | BRAND (the skill also stamps the brand into agent OUTPUT) |
| 44 | experimental/inspector-profile, personalized-recommendations, computer-use-cua-driver-native ("…DSH…") | 8/1 each | opt | BRAND |
| 45 | credentials/deepseek-account ("DeepSeek account") | 15/1 | y | SERVICE |
| 46 | client/ui-settings-account (non-en "manage DeepSeek … billing page"), client/ui-settings-session-log (non-en "DeepSeek official model API … session logs") | 7/0 + 7/0 | y | SERVICE |
| 47 | session/session-log-deepseek | 15/1 | y | SERVICE |
| 48 | llm/llm-deepseek-account | 15/1 | y | SERVICE (account route) |
| 49 | llm/llm-deepseek-api-key, llm/deepseek-llm-api-extensions, llm/plugin-package-inventory-deepseek, llm/llm-pi-ai, web/web-deepseek-api, web/web-search-deepseek, client/ui-settings-web-search | 15+15+8+7+15+15+7 / ≤1 each | y | MODEL (en titles are raw package ids — consider humanizing, not rebranding) |
| 50 | bundle/acp-app, headless, sdk-app ("…over dsh-base") | 7+8+8 / 1 each | y (profile descriptions) | UNSURE (technical layer name in prose) |
| 51 | shell/shell-env (non-en only) | 7/0 | y | TECH `[unverified — assumed $DSH_HOME mention]` |

### 2.5 DeepSeek service UI (disable, do not rename)

| # | Item | File:line | Rendered how | Vis | Class | Locales |
|---|---|---|---|---|---|---|
| 52 | Account plugin: sign-in, "Signed in to DeepSeek", "Back to DeepSeek Harness", top-up prompt "DeepSeek Harness cannot start a new task … top up?", balance | packages/client/ui-settings-account/src/client/locales.ts:10-34 (+7; 56 lines); slots `settings.models.sign-in`, `shell.quota-notice`, `shell.overlay` (platform page), `settings.launcher`, `settings.section` id `account` (index.ts:278-324), all behind `remoteAccess.whenAccess('account/watch')` | Settings -> Account, sidebar launcher, quota notice | y | SERVICE | 8 |
| 53 | Desktop onboarding: "DeepSeek Harness works in a local folder…", "charges credits…" | ui-settings-account/src/client/locales/onboarding.ts:48-79 (40 lines); `shell.overlay` id `desktop-onboarding` only if `dshDesktop` | desktop only | n on web | SERVICE (BRAND for desktop) | 8 |
| 54 | Account notifications (DeepSeek platform notices) | packages/client/ui-account-notifications/src/client/index.ts:64 (`settings.launcher.notifications`) | launcher notification cards | y (when signed in) | SERVICE | 8 (no brand words in copy) |
| 55 | Feedback entry -> DeepSeek Feishu form with uid, harness_version, device_info/userAgent | packages/client/ui-settings-account/src/contact-config.ts:13; client/index.ts:203 | account menu "Feedback" | y | SERVICE | — |
| 56 | Model selection provider label "DeepSeek Account" | packages/client/ui-model-selection/src/client/locales.ts:43 (+7) | model picker group | y | SERVICE | 8 |
| 57 | Models settings: `deepSeekAccount` "DeepSeek Account", DeepSeek onboarding dialog "Configure the official DeepSeek provider to start building." (`settings.onboarding` id `deepseek-official`, index.ts:153-159) | ui-settings-models/src/client/locales.ts:6,172-173 (+7); DeepSeekOnboardingDialog.tsx | first-run API-key dialog | y | SERVICE (dialog) / MODEL (provider card) | 8 |
| 58 | Chat failures "Stopped because you signed out of DeepSeek.", "Sign in to DeepSeek…" | ui-chat/src/client/locale.ts:399,401 (+7); turn-error.ts:43 hardcoded | failed-turn row | y (account route only) | SERVICE | 8 |
| 59 | Session-log upload: "Upload Session Log when using the official model API" / "Help improve DeepSeek models and products." | packages/client/ui-settings-session-log/src/client/locales.ts:2-6 (+7) | Settings toggle | y | SERVICE | 8 |
| 60 | OTel exporter default `https://dsh-otel-collector.deepseeksvc.com/v1/logs`, mode `FEEDBACK_ONLY`, anonymous user id | packages/bundle/base/cordis.patch.yml:205-235; packages/host/product-telemetry-otel/src/index.ts | invisible; triggered by message feedback (ui-message-feedback "Your submission will include the current conversation log", locales.ts:46) `[unverified end-to-end]` | n | SERVICE | — |
| 61 | Host `deepseek-account` plugin (origins platform/harness/api.deepseek.com) | packages/bundle/base/cordis.patch.yml:120-123; packages/credentials/deepseek-account/src/index.ts:74-78,163 (provider label 'DeepSeek'), 800-808 (OAuth failure page, no brand) | source of `account/watch` access for rows 52-58 | n | SERVICE | — |
| 62 | Web-search account route copy: "Signed-in DeepSeek account", "Requires signing in to DeepSeek." | ui-settings-web-search/src/client/locales.ts:60-62 (+7) | Settings -> Web search | y | SERVICE | 8 |
| 63 | DeepSeek chat import (upload a chat ZIP exported from the DeepSeek website) | packages/experimental/deepseek-chat-import/src/client/locales.ts:46-68 (49 lines) + locale json 16 | button next to New session | opt | SERVICE | 8 |
| 64 | Telemetry plugin `desktop-product-telemetry` (desktop-only) | packages/bundle/web-app/cordis.patch.yml:36-40 | none on web | n | SERVICE | — |
| 65 | Billing/usage links `platform.deepseek.com/top_up`, `/usage` | only in packages/test-support/client-runtime/src/assembly/remote-default-responses.ts (test fixture); real links come from the host account API | top-up/usage buttons | y (signed in) | SERVICE `[unverified]` | — |

### 2.6 Model provider (keep)

| # | Item | File:line | Vis | Class |
|---|---|---|---|---|
| 66 | Web search/fetch providers "DeepSeek Search API", "DeepSeek server-side search", "DeepSeek Fetch API", "DeepSeek API key", docs link `https://api-docs.deepseek.com/guides/search` (zh: `/zh-cn/guides/search`) | ui-settings-web-search/src/client/locales.ts:26-36,45,63,93 (+7); WebSearchCard.tsx:33-36 | y | MODEL |
| 67 | Models settings base-URL hint `https://api.deepseek.com/anthropic (Default to use DEEPSEEK_BASE_URL)`; env sources mention `$DSH_HOME/.env` | ui-settings-models/src/client/locales.ts:53,61 (+7) | y | MODEL (+TECH env) |
| 68 | Provider display names 'DeepSeek', 'DeepSeek Account'; models 'DeepSeek-V4.1-Flash', 'DeepSeek-V4-Pro' | packages/llm/llm-deepseek-api-key/src/index.ts:78; llm-deepseek-account/src/index.ts:73; llm-deepseek/src/models.ts:11,19 | y (model picker) | MODEL |
| 69 | Default agent model `provider: deepseek-official`, `model: deepseek-flash` | packages/bundle/base/cordis.patch.yml:89-94 | y (default selection) | MODEL |
| 70 | CoT translation providers "DeepSeek Flash — account (paid)" / "— official API (paid)" | packages/experimental/client-ui-cot-translation/src/client/locales.ts:10-13 (+7) | opt | MODEL |
| 71 | System prompt persona "You are a coding agent powered by the {{model}} model." | packages/bundle/web-app/cordis.patch.yml:17-20 | in agent context, no brand | MODEL (no change) |

### 2.7 CSS, colour, font

| # | Item | File:line | Vis | Class |
|---|---|---|---|---|
| 72 | DeepSeek blue palette `--dsw-static-deepseek-50…900` (500 = rgb(65,118,230)) | packages/client/ui-theme/src/styles/design-platform.css:22-33,108-119 (46 lines incl. refs) | y | BRAND |
| 73 | Accent alias `--dsw-alias-brand-primary-new-colorprimary-new-color` = rgb(65,118,230) light / deepseek-450 dark | design-platform.css:202,354; used in 8 files / 23 lines (e.g. ui-dockkit dockkit.module.css:352,713-714, ui-account-notifications .module.css:12) | y | BRAND |
| 74 | `#4D6BFE` (DeepSeek logo blue) | plugin icons (row 12), plugin preview SVGs | opt | BRAND |
| 75 | Brand font Montserrat: `--dsw-font-family-brand` | packages/client/ui-theme/src/styles/base.css:10, brand-font.css; apps/web/src/main.ts:2; vite emits Montserrat-OFL.txt (vite.config.ts:33-44); used by DesktopOnboarding.module.css:43,51,56,328 | y (onboarding) | UNSURE (OFL font, keep unless Workain has its own typeface) |
| 76 | `--dsw-*` / `--dsh-*` token prefixes (4706 `--dsw-` lines in 265 files) | everywhere | n | TECH |

### 2.8 Technical identifiers and external identity

| # | Item | File:line | Vis | Class |
|---|---|---|---|---|
| 77 | npm scope `@deepseek-ai/*`, `dsh-*` package names, `declare module '@deepseek-ai/…'` | all packages | n | TECH |
| 78 | Env `DSH_CLIENT_*`, `DSH_HOME`, `DSH_TELEMETRY_*`, `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`; globals `__DSH_BOOT__`, `__DSH_TRANSPORT__`, `dshDesktop`; attributes `data-dsh-*` | apps/web/src/main.ts:6-26; scripts/client-build-environment.ts | n | TECH |
| 79 | Protocol `dsh-resource://file/…` (error text) | packages/api/workspace-files/src/client/provider.ts:138,151 | rare (error) | TECH |
| 80 | CLI binary `dsh` (`dsh web`, `dsh plugin`) referenced in copy (rows 25, 26) | various | y (as command text) | TECH |
| 81 | `repository.url` `https://github.com/deepseek-ai/deepseek-harness.git` in every package.json | packages/*/*/package.json:10 | n | TECH |
| 82 | User-Agent `deepseek-harness/<version> (+https://github.com/deepseek-ai/deepseek-harness)`; fetch UA `deepseek-harness/0.0.1 (+https://github.com/deepseek-ai)` | packages/llm/llm/src/attribution.ts:60-63; packages/web/web-fetch-http/src/index.ts:23 | n (seen by remote servers) | TECH (change recommended: external identity) |
| 83 | DevTools target title 'DeepSeek Harness Host' | packages/experimental/inspector/src/worker/bridge/endpoint.ts:156,239 | opt (Chrome DevTools) | BRAND |
| 84 | Host 401 body "dsh web authentication required; reopen the URL printed by dsh web." | packages/client/connection/src/browser-auth.ts:392 | y (opening the URL without the token) | UNSURE (CLI name) |
| 85 | Codex app-server clientInfo title 'DeepSeek Harness' | packages/subagent/subagent-codex/src/wire.ts:272 | n | UNSURE |
| 86 | Console-only whale errors ("Home whale animation is unavailable…") | ui-brand-official/src/client/home-whale/renderer.ts:68,154-185 | n (console) | TECH |
| 87 | Open-in-app `PRODUCT_NAMES` (Cursor, VS Code, …) | packages/client/ui-open-in-app/src/client/locales.ts:7-24 | y | not a brand hit — verified clean |
| 88 | Desktop `apps/desktop` (see section 3) | — | n on web | — |

## 3. Desktop and CLI (secondary)

- **Desktop** (`apps/desktop`): 205 files / 1059 lines match `deepseek|harness|dsh`
  (excluding md, i18n.yaml, tests). Main items: `productName: 'DeepSeek Harness'`
  (scripts/electron-builder-config.mjs:119); app id `com.deepseek.dsh.*`; menus and dialogs in
  `src/locale.ts` ("About / Hide / Quit / Open DeepSeek Harness", "DeepSeek Harness Update",
  welcome brand; lines 34-155); icons `resources/icon{,-macos,-windows}.{svg,png}`,
  `tray-windows.ico` (whale, scripts/render-tray-icon.ts); welcome page `renderer/welcome.{html,css}`
  using Montserrat; auto-update feed `https://download.deepseek.com` (scripts/desktop-publish-config.ts,
  desktop-auto-update-environment.mjs); the desktop-only DeepSeek onboarding (row 53) and product
  telemetry (row 64). All BRAND or SERVICE; not part of the web surface.
- **CLI** (`apps/cli`): 14 files / 237 lines. The binary is `dsh` (`dsh web`, `dsh tui`,
  `dsh headless`, `dsh plugin`, args.ts:10-97). TECH: renaming the binary is a separate
  decision. No DeepSeek logo; help text uses "dsh".

## 4. Exact commands and counts

All commands were run from the repo root at HEAD `fc6d9ecf54`.
`R='deepseek|(^|[^A-Za-z])dsh([^a-z]|$)|whale|harness'` (case-insensitive unless noted).

| # | Command | Output |
|---|---|---|
| C1 | `git ls-files '*locale/en.json' \| wc -l` | 298 |
| C2 | `git grep -h -i -E "$R" -- '*/locale/??.json' \| wc -l` | 319 |
| C3 | `git grep -h -i -E "$R" -- '*/locale/en.json' \| wc -l` | 30 |
| C4 | `git grep -l -i -E "$R" -- '*/locale/??.json' \| sed 's#/locale/.*##' \| sort -u \| wc -l` | 31 |
| C5 | `git grep -h -i -E deepseek -- '*/locale/??.json' \| wc -l` | 164 |
| C6 | `git grep -h -E '(^\|[^A-Za-z])(dsh\|DSH)([^a-z]\|$)' -- '*/locale/??.json' \| wc -l` | 101 |
| C7 | `git grep -h -i -E harness -- '*/locale/??.json' \| grep -v -i deepseek \| wc -l` | 61 |
| C8 | `git grep -n -i -E "$R" -- 'packages/*/src/client/*locale*.ts' 'packages/*/src/client/locales/*.ts' 'packages/client/locale/src/locales/??.ts' ':!**/tests/**' \| grep -v -E "@deepseek-ai/\|^[^:]+:[0-9]+:\s*(//\|\*\|/\*)" \| wc -l` | 835 (in 31 files: 8 central + 23 inline) |
| C9 | same as C8, `grep -c -i deepseek` / DSH word / `harness` without deepseek / `whale` | 339 / 461 / 35 / 10 |
| C10 | `git grep -n localBuild` (central locale TS) | 8 (one per language) |
| C11 | `python3 -I /tmp/brandinv/scan.py` + `filt.py` (string literals in client scope, technical ids removed) | 1265 candidate lines; excluding package.json/tsdown/vite/manifest/index.html: locales.ts 787 (en ~100), locale-json 300 (en 22), central 8 (en 1), code 68 |
| C12 | `git grep -c -E 'FishLogo\|FISH_LOGO_PATH' -- packages apps ':!**/tests/**' ':!*.md'` | 6 files, 17 refs (FishLogo.tsx 4, SidebarRoot 4, EmptyHero 4, Brand.tsx 2, liveshare 2, index.ts 1) |
| C13 | `git grep -n -E 'FishLogo\|BrandWordmark\|PixelWhale\|[Ww]hale\|[Ff]ish[A-Z]\|fish-' -- packages apps ':!*.md' ':!*.i18n.yaml' ':!**/tests/**' ':!*.test.*' ':!*.spec.*'` | ~95 lines; render sites listed in 2.2 |
| C14 | `git grep -n -E 'conversation\.hero\.brand\.mark' -- packages ':!**/tests/**' ':!*.md'` | declared (apply.ts:354, contract/slots.ts:296,376), rendered (EmptyHero.tsx:149), catalogued (slot-catalog.ts:1104); **no `register`** |
| C15 | `git grep -c -i -E '#4d6bfe\|#4176e6\|rgb\(65, ?118, ?230\)\|rgb\(77, ?107, ?254\)' -- packages apps ':!*.md'` | 19 files (design-platform.css 3; rest plugin icons/preview SVGs, 2 e2e tests) |
| C16 | `git grep -c -- 'static-deepseek-' -- packages apps ':!**/tests/**' ':!*.md'` | 2 files, 46 lines |
| C17 | `git grep -c -- 'brand-primary-new-colorprimary-new-color' -- packages apps ':!**/tests/**' ':!*.md'` | 8 files, 23 lines |
| C18 | `git grep -c -- '--dsw-' -- packages apps ':!**/tests/**' ':!*.md'` | 265 files, 4706 lines |
| C19 | `git grep -n -o -E 'https?://[A-Za-z0-9.-]*(deepseek\|deepseeksvc)[^ "'"'"'\`)<>]*\|https?://github\.com/deepseek-ai[^ …]*' -- packages apps ':!*package.json' ':!*.md' ':!*.i18n.yaml' ':!**/tests/**' ':!**/docs/**'` | 19 distinct non-locale sites (desktop download x6, OTel x2, deepseek-account x4, llm x3, web x3, test fixture x2) + 8 api.deepseek.com/anthropic (models locales) + 8 api-docs.deepseek.com (web-search locales) + 1 per package.json repository URL |
| C20 | `git grep -c -i -E 'deepseek\|harness\|(^\|[^A-Za-z])dsh([^a-z]\|$)' -- apps/desktop ':!**/tests/**' ':!*.md' ':!*.i18n.yaml'` | 205 files, 1059 lines |
| C21 | same for `apps/cli` | 14 files, 237 lines |
| C22 | `git ls-files 'packages/client/*' 'packages/experimental/*/src/client/*' 'apps/web/*' \| grep -E '\.(png\|webp\|svg\|jpg\|ico\|gif)$' \| grep -v -E '/(tests\|docs)/' \| grep -v ui-primitives/src/icons` | 22 files (6 apps/web/public, breach-atlas.webp, running-whale@2x.png, 14 onboarding assets) |
| C23 | `grep -E "name: '@deepseek-ai" packages/bundle/web-app/cordis.patch.yml` | web roster: includes ui-brand-official, ui-settings-account, ui-account-notifications; includes **no** `packages/experimental/*` client plugin |

### Caveats

- Language attribution of inline locale lines is heuristic (it tracks the nearest
  `export const <lang>` block or a `<lang>:` key). Treat "en ~100" as ±5.
- C8 counts a line once even if it holds several brand words. It also counts lines where only a
  key name matches (e.g. `deepSeekAccount: 'DeepSeek Account'` matches on both, but
  `providerDeepSeek: '…'` with a neutral value matches on the key alone), so 835 is an upper bound.
- "Vis = y" means reachable in the default web roster according to the code. No running UI was
  inspected.
