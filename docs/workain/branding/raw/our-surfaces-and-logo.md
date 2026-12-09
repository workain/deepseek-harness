# hc#2368 raw: our own surfaces around dsh + the Workain brand source

Research only, read-only against every repo. Collected 2026-12-09.
"Visible" below = visible to an end user in a browser/Telegram without devtools. Unless a row says
"live-verified", visibility is inferred from the code path, NOT checked on https://dsh.dev.app.workain.ai.

## Pinned sources read

| Repo | Ref / SHA | Local checkout used |
|---|---|---|
| workain/harness-control | origin/main `ab94d05204aebf01eafe90903643fb5a595341c8` | `/home/harness/harness-projects/1/harness-control-2d5d1c00` (git show only) |
| workain/deepseek-harness (fork) | HEAD `fc6d9ecf54bb28335975f253287e6522ca81b89a`, base `origin/base/dsh-v0.2.2-rc.5` = `269cf4018d` | `/home/harness/harness-projects/1/dsh-2368-whitelabel` |
| workain/forge | `8c1e6e3007a4` (pin in plugins.json) | `forge-repo-move/forge` |
| workain/dsh-telegram-bot | `eb4329059df1` (pin) | `b5-dsh-telegram-bot` |
| workain/dsh-better-workspace | `f68b875ae992` (pin) | `b5-dsh-better-workspace` |
| workain/dsh-board | `06b4fb19e494` (pin) | `b5c-dsh-ours/board` |
| workain/dsh-automation-plugins | `71fc71b26bd1` (pin) | `b5c-dsh-ours/automation` |
| workain/org_admin | `c0221b318a15` (pin) | `dsh-org-admin/repo` + vendored tgz |
| workain/ui_kit | `2113b9493bea` (pin) | `dsh-ui-kit/repo` + vendored tgz |
| workain/gtm | origin/main `e21505ed4b59346cae6f6c3d9f160fed644d9413` | `/home/harness/harness-projects/1/gtm-c8ba57de` |

`dsh-codex-subscription@3.2.37` is third-party from npm (plugins.json `external`), not ours: not grepped.

---

# PART 1 — DeepSeek / DSH / dsh wording in OUR code

## 1a. The front door — harness-control `deploy/dsh-door/` @ ab94d052

Files: `Caddyfile.template`, `README.md`, `frontdoor.py`, `tenant_route.py`. Only `frontdoor.py`
renders HTML. No "DeepSeek" anywhere in the door; the brand words are **"dsh"** and
**"harness-control"**.

| path:line | visible text | visible? | surface |
|---|---|---|---|
| frontdoor.py:805 | `<h1>Sign in to dsh</h1>` | yes | login page heading |
| frontdoor.py:806 | `Use your harness-control account.` | yes | login page sub-line (old product name) |
| frontdoor.py:819 | `<title>Sign in to dsh` | yes (tab title) | login page |
| frontdoor.py:853 | `Choose an organization` (title+h1) | yes, no brand | org picker — clean |
| frontdoor.py:785 | `<link rel="icon" href="data:,">` | yes: NO favicon on door pages | all `_page()` pages (login, picker). Deliberate (hc#2093: stops the implicit `/favicon.ico` request that rotated the CSRF cookie). A brand favicon here must be inline `data:` or a public path, never a challenged one |
| frontdoor.py:1009-1046 | `refusal_page()` — `<title>` = heading; inline CSS `system-ui`, `#222` | yes | all interstitial/error pages; no icon link at all → browser asks `/favicon.ico` |
| frontdoor.py:2018 | `The dsh front door could not complete a check` | yes | error page heading |
| frontdoor.py:2062 | `harness-control's own membership check refused this request: …` | yes | 403 page body |
| frontdoor.py:2114 | `Your dsh workspace is still starting` | yes | interstitial (title/h1) |
| frontdoor.py:2120-2122 | `Your dsh workspace is starting` / `…your dsh workspace itself is still coming up.` | yes | cold-start interstitial (auto-refresh) |
| frontdoor.py:2197 | `harness-control is answering slowly` | yes | slow-control page heading |
| frontdoor.py:2226 | `Your dsh workspace is taking longer than it should` | yes | the "taking longer" interstitial heading |
| frontdoor.py:2228-2232 | `…Your dsh workspace was started…` + `What the front door sees: {detail}` | yes | body; `{detail}` carries tenant_route strings below |
| frontdoor.py:2240 | `The front door cannot reach harness-control` | yes | error heading |
| frontdoor.py:2249, 2284 | `The front door cannot reach your dsh workspace` | yes | error heading |
| frontdoor.py:3014, 3017 | `The front door could not load your dsh workspace's page` / `…your dsh workspace's own page…` | yes | error |
| frontdoor.py:3051-3053 | `The front door was refused by your dsh workspace` / `…your dsh workspace then refused the credential…` | yes | error |
| frontdoor.py:2658-2661 | `This door can point you at harness-control's own administration panel…` | yes (misconfig only) | admin signpost error |
| frontdoor.py:3184 | `not available through the dsh door` | JSON only (relay) | low |
| frontdoor.py:3223, 3233, 3239 | `harness-control is not answering; try again` / `…sent an unreadable answer` | JSON error, may be shown by org-admin UI | medium |
| tenant_route.py:1150, 1183, 1199-1208 | `dsh host is still starting`, `dsh host {upstream} is not answering: …`, `…refused the brokered credential…`, `dsh host token log is unreadable…` | yes, via `What the front door sees: {detail}` (frontdoor.py:2232) and `X-Frontdoor-Detail` header | interstitial detail line |
| tenant_route.py:1068 | `no valid harness-control session` | header only | no |
| frontdoor.py:1560-1567 `render_identity_badge` | `signed in as … in … switch ▾ Sign out` | yes, injected INTO the dsh page | **clean — no brand word** |
| frontdoor.py:1704 | `server_version = "dsh-frontdoor"` (HTTP `Server:` header) | devtools only | no |
| frontdoor.py:530, 1324 | cookie names `dsh_login_csrf`, `dsh_logout_csrf` | devtools only | technical, keep |
| Caddyfile.template | headers `X-Dsh-*`, `X-Workain-*`; `respond @dsh_foreign_origin 403` (no body) | no | technical, keep |

Adjacent (not inside the dsh UI, operator-only): harness-control `frontend/src/AdminPage.tsx:2285`
`<h3>dsh Hosts</h3>`, :2293 `Per-organization dsh Hosts are disabled…`, :2296 `No dsh Hosts claimed.`,
:2269 `Failed to load dsh Hosts` (installation admin panel on the app host). harness-control's own
`frontend/index.html:7` has `<title>frontend</title>` and the stock Vite `favicon.svg` (purple
lightning bolt) — not a dsh surface, but it is the other half of the "W"/favicon question.
`scripts/dsh_import_workspaces.py` (workspace importer) is an operator CLI; writes no user-visible brand text.
The org switcher (hc#2231) lives in the door badge above — clean.

## 1b. Our additions in the fork — `git diff origin/base/dsh-v0.2.2-rc.5 fc6d9ecf54` (74 files)

Groups: `.github/workflows/workain-host-package.yml` (A), `workain/host-package/*` (A, incl. 3
vendored tgz), `packages/experimental/workain-identity/*` (A), `packages/experimental/workain-org-scope/*`
(A), `packages/experimental/tenancy/src/contributions.ts` (A), edits in client/connection,
frontend-static, sandbox-policy, tool-cordis, docs/subsystems; `plugins/forge/*` **deleted** (moved to
workain/forge, hc#2272).

User-visible DeepSeek/dsh text in these additions: **none found**. Hits are all technical:
- package scopes `@deepseek-ai/dsh-workain-identity`, `@deepseek-ai/dsh-workain-org-scope`, and
  `repository.url git+https://github.com/deepseek-ai/deepseek-harness.git` in both new package.json — not visible; keep (or fix the url to workain/deepseek-harness, cosmetic).
- `workain-org-scope/src/roles.ts:99-108` reason strings `DeepSeek web account of the Host owner` —
  census documentation for refused actions (`ORG_ADMIN_HOST_REFUSED`), not rendered. no.
- workflow: release names `dsh-host-v<ver>`, `dsh Host <ver>` (GitHub release title, operator-only). no.

### Vendored / bundled plugin packages (what actually ships into the dsh UI)

| plugin @ pin | path:line | text | visible? |
|---|---|---|---|
| `@workain/dsh-forge` 0.1.14 (vendored tgz; source workain/forge 8c1e6e30) | client.js:26 (en) | `Key not loaded: … Enter it again after a Harness restart.` | yes (forge settings) |
| same | client.js:45 (ru) | `…после перезапуска Harness.` | yes |
| same | index.js:123 (src) / lib/index.js:2104 | tool description `…Configure bindings in Harness settings.` | agent/tool list; semi |
| same | package.json:4 | `…bindings for DSH` | plugin manager list (likely) |
| same | trees/settings.ts:126 | default `branch.prefix` = `dsh/` | yes, in branch names pushed to GitHub/GitLab |
| same | trees/archive.ts:23,229-232 | commit author `dsh <dsh@localhost>`, msg `dsh archive…`, refs `refs/dsh/*` | git history only; technical |
| same | LICENSE:3 | `Copyright (c) 2026 DeepSeek` | no — legal, keep |
| `dsh-telegram-bot` @ eb432905 (git pin) | package.json:4 | `…approvals for DeepSeek Harness.` | plugin manager (likely) |
| same | locale/en.json:4 | meta.description `Chat with deepseek on Telegram` | plugin manager/settings (likely) |
| same | locale/ru.json:4 | `…для этого профиля Harness.` | likely |
| same | client.js:56,65 (= src/client.js) | `…Check Telegram or the DSH log.` / `…not loaded in this DSH process yet. Restart dsh web once…` | yes (settings page) |
| same | client.js:113,122 (ru) | `…лог DSH.` / `…процесс DSH. Перезапусти dsh web…` | yes |
| same | src/app.js:4052 | `<b>DeepSeek Harness Telegram bot</b>` | yes, in Telegram (/start or help) |
| same | src/app.js:3494, 3166, 3842, 3905 | `DSH sessions`, `DSH session`, `New DSH session…`/`Новая DSH-сессия`, `…stays in DSH` | yes, in Telegram |
| same | src/app.js:5385 | tool description `…of the DSH Telegram bot…` | agent tool list |
| same | src/constants.js:21-22 | model labels `DeepSeek-V4.1-Flash`, `DeepSeek-V4-Pro` | yes, but legitimate model names — keep |
| `@workain/dsh-better-workspace` @ f68b875a | package.json:4 / dsh.plugin.json:5 | Chinese+English description `…Workspace tree for the DSH sidebar…` | plugin manager (likely) |
| `dsh-board` @ 06b4fb19 | plugin/client.js | only ids/CSS classes `dsh-board*` | no |
| `@local/dsh-extended-schedules`, `@local/dsh-session-messenger` @ 71fc71b2 | session-messenger package.json:5 | `…message independent DSH sessions…` | plugin manager (likely); extended-schedules locale title `Extended schedules` clean; LICENSE.upstream `(c) DeepSeek` keep |
| `@deepseek-ai/dsh-workain-org-admin` 0.5.0 (vendored; org_admin c0221b31) | package.json:3 | `…through the dsh door` | plugin manager (likely); package NAME is `@deepseek-ai/…` scope (shown in plugin manager?) |
| `@workain/ui-kit` 0.1.0 (vendored; ui_kit 2113b949) | package.json:4 | `UI kit for dsh plugin screens…` | plugin manager (likely); code: none |

Note: plugin npm names (`dsh-telegram-bot`, `@workain/dsh-*`, `@deepseek-ai/dsh-workain-org-admin`)
may be displayed by dsh's plugin manager — whether it shows name, `meta.title`, or `description` is an
upstream-UI question for the Phase-1 live check.

## 1c. Build / deploy path and where a brand step can go

Fork `.github/workflows/workain-host-package.yml` @ fc6d9ecf step order (line numbers):
80 Resolve version → 123 Pack bundled plugins → 131 Verify vendored tree packages → 137 Install
(immutable) → 142 Stamp version → **161 Build (official)** `pnpm run build:official` → 164 Pack
tarballs → 174 Verify packed install → **184 Assemble the installed tree** (`assemble.mjs`) → 197
check-shipped-profiles → **203 Smoke-boot** (`smoke.sh`) → 213 Archive → 241 Publish prerelease.

Insertion points:
1. **Pre-build overlay (between 142 and 161)**: copy `workain/brand/*` over `apps/web/public/`
   (upstream ships `favicon.svg`, `favicon-dark.svg`, `apple-touch-icon.png` 180², `icon-192.png`,
   `icon-512.png`, `icon-maskable-512.png`, `manifest.webmanifest` = `"name": "DeepSeek Harness",
   "short_name": "DSH"`; `apps/web/index.html:12` `<title>DSH Local Build</title>`) and patch strings.
   Overlay lives in `workain/` (our dir, zero upstream conflict) but must run before the build so
   hashed bundles include it.
2. **Post-assemble overlay (between 184 and 197)**: replace files inside the assembled `$TREE`
   (web dist inside node_modules — exact path not yet located). Then add a brand grep/screenshot
   assertion to `smoke.sh` (203) as the mechanical check.
3. **Install time** (harness-control `deploy/install-dsh-host-build.sh:145` `tar -xzf` into `$WORK`,
   before the atomic rename): possible but couples brand to deploy; driven by
   `.github/workflows/enable-dsh-host.yml` step 370 "Install the dsh build into its versioned directory".
4. **Run time, in the door**: `frontdoor.py:1601 inject_identity_badge` already rewrites the dsh
   index document before `</body>` — the same seam could rewrite `<title>`/`<link rel=icon>`; icon and
   manifest URLs would need door-served paths routed in `Caddyfile.template` (pattern: the
   `@doorlogin` matcher at line 101). Brand for the door's own pages = `_page()` (frontdoor.py:770) and
   `refusal_page()` (:1009) — two functions, all copy in one file.
   `.github/workflows/install-dsh-door.yml` deploys the door (no brand step needed beyond code).
workain/infra: no dsh build/brand step (only TLS/incident workflows mention dsh).

---

# PART 2 — Workain brand from the public site (workain/gtm @ e21505ed)

**There is no "W" logo.** Not in gtm main, not in any of its 23 remote branches (no `*.svg`,
`*logo*`, `*favicon*`, `*.ico`, `manifest` file anywhere), not on the live https://workain.ai
(fetched 2026-12-09: HTML byte-identical to `landing/index.html` at e21505ed), not in harness-control
(its `frontend/public/favicon.svg` is the stock Vite bolt). GitHub search `org:workain logo` /
`favicon` finds no logo issue. The brand mark actually in use is:

- **Nav/footer wordmark**: `landing/index.html:598` `<div class="brand"><span class="dot"></span> Workain</div>`
  (footer :1154). CSS :102-111 — `.brand { font-family: var(--mono); font-weight: 600; font-size: 1rem;
  letter-spacing: -0.01em; gap: 10px }`, `.brand .dot { 9px circle, background: var(--working) [#5fbf7a];
  box-shadow: 0 0 0 3px <working 25%> }` — i.e. **green status dot + "Workain" in monospace**.
- **Favicon**: inline data-URI on every page (`landing/index.html:18`, same on blog/cases/news):
  32×32 viewBox, dark rounded tile `#0a0e13` rx 7 + **amber** circle `#e8a94a` r 7. 164 bytes
  decoded. Note it is amber while the nav dot is green — an existing inconsistency.
- **OG card** `landing/screenshots/og-card.png` 1200×630: green dot + "Workain" mono wordmark (raster only).

Spelling: **"Workain"** in all visible copy (89 occurrences in landing/); lowercase `workain` only
in the domain/org (`workain.ai`, `github.com/workain`, `<meta name="workain-build">`). "WorkAIn" /
"WorkAin": 0. Decision recorded in gtm `CLAUDE.md` ("public, customer-facing name is **Workain**, at
**workain.ai**") and `Tasks/20260718_gtm_contact_and_blog/rebrand.md`. Brand guideline: none
(`docs/style_guide.md` is a voice/copy guide only). gtm `e2e/tests/test_brand_sweep.py` is a
precedent for a mechanical brand check (zero `harness-control` on served pages, one allowlisted).

Colours (`landing/index.html:22-65`, CSS custom properties; dark default, light via
`[data-theme=light]` and `prefers-color-scheme: light`):

| token | dark | light |
|---|---|---|
| --bg | #0a0e13 | #f4f2ee |
| --surface | #121821 | #ffffff |
| --line | #232c3a | #ddd6c8 |
| --ink | #e7edf3 | #1c1a16 |
| --muted | #8a95a6 | #6b6355 |
| --accent | #e8a94a | #96601f |
| --accent-ink | #1a1206 | #fff7ea |
| --working (brand dot) | #5fbf7a | #27743f |
| --problem | #e2604f | #a1301f |

Fonts: system stacks, no webfonts. `--mono: ui-monospace, "SF Mono", "Cascadia Code", "Cascadia Mono",
Consolas, "Roboto Mono", monospace` (wordmark, headings); `--sans: -apple-system, BlinkMacSystemFont,
"Segoe UI", system-ui, "Helvetica Neue", Arial, sans-serif` (body). No tailwind config.

## Formats: exist vs must be generated

| target (matches upstream dsh `apps/web/public`) | exists? |
|---|---|
| favicon.svg (light) | only the 32×32 dot data-URI (amber); no "W" |
| favicon-dark.svg | no — generate |
| apple-touch-icon.png 180 | no — generate |
| icon-192.png, icon-512.png | no — generate |
| icon-maskable-512.png (safe zone) | no — generate |
| favicon.ico 16/32 | no (upstream ships none either) |
| manifest name/short_name | text: "Workain" / "Workain" |
| wordmark SVG | no — today it is live text in CSS mono, not an asset |

**Open question for the operator:** the issue asks for "our 'W' logo from the public site", which
does not exist. Options: (a) use the existing dot mark (+ "Workain" mono wordmark), reconciling amber
favicon vs green nav dot; (b) commission a "W" mark first (then gtm should adopt it too).

## Assets copied (unmodified content) into `assets/`

| file | source | sha256 |
|---|---|---|
| `workain-site-favicon-dot.svg` | workain/gtm @ e21505ed4b59346cae6f6c3d9f160fed644d9413, `landing/index.html:18`, the `<link rel="icon">` data-URI, URL-decoded to a file (no other change) | 5ca617e2ef169d58a5ddd8657b58954256c58891b16e057e76eaa60e9652da23 |
| `workain-site-og-card-1200x630.png` | same commit, `landing/screenshots/og-card.png` (raster reference for wordmark lockup) | ecbe69faf4065988104ec0c3543e2bc1eca4c39282e132666ce5b5436cb04990 |

Markup of the SVG (164 bytes):
`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='7' fill='#0a0e13'/><circle cx='16' cy='16' r='7' fill='#e8a94a'/></svg>`
