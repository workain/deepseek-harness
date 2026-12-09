# Inventory: every DeepSeek mark a dsh user sees (harness-control#2368)

Fork `workain/deepseek-harness` @ `fc6d9ecf54`. The detailed tables (88 rows, file:line, class,
render site, and every grep command with its count) are in `raw/inventory-fork.md`. Our own surfaces
and the logo search are in `raw/our-surfaces-and-logo.md`. Render sites were found by reading the code, **not
by opening the live UI**. Every row not traced to a render site is marked `[unverified]` there.

## By class
| Class | Rows | Action |
|---|---|---|
| BRAND (logos, titles, favicons, manifest, "DeepSeek Harness"/"DSH"/"HARNESS" in copy, slogan, blue palette) | 46 | replace (design §3.1–3.2) |
| DEEPSEEK SERVICE (DeepSeek account sign-in/balance/top-up, Feishu feedback form, session-log upload to `deepseeksvc.com`, chat import) | 19 | switch off (design §3.3) |
| MODEL PROVIDER (DeepSeek models, search/fetch APIs, default model) | 7 | keep |
| TECHNICAL ID (`@deepseek-ai/*`, `DSH_*`, `dsh` CLI, User-Agent) | 9 | keep (User-Agent: later) |
| UNSURE | 5 | resolve during implementation |

## By mechanism (lines, all languages)
| Mechanism | Size |
|---|---|
| Slots: sidebar mark/name, hero mark (no occupant, so the whale always shows), hero frame (whale animation, always on) | 4 slots |
| Inline `locales.ts` UI copy | 835 lines / 23 files (~100 English) |
| Package `locale/*.json` (Plugin manager titles and descriptions) | 319 lines / 31 packages (30 English) |
| Central locale `brand.localBuild` | 8 lines |
| Hardcoded: boot wordmark `HARNESS`, `index.html` title, build title constant | ~5 anchors |
| Static assets: favicons, PWA icons, manifest, whale PNG/WebP, 10 onboarding images | 19 files |
| CSS: `--dsw-static-deepseek-*` palette and the brand-primary alias | ~70 lines / ~11 files |

## Outside the fork
- Front door (`harness-control/deploy/dsh-door/frontdoor.py` @ main `ab94d052`): no "DeepSeek",
  but "dsh"/"harness-control" on the login page, the start interstitials and about 10 error pages.
- Our plugins: telegram bot, forge, plus package descriptions of better-workspace, session-messenger,
  org-admin and ui-kit.

## Logo
**No "W" logo was found.** Checked:
- `workain/gtm` main `e21505ed` and all 23 of its branches.
- The live `https://workain.ai`: its mark is a green dot `#5fbf7a` + "Workain"; the favicon is an amber dot `#e8a94a` on `#0a0e13`.
- `https://app.workain.ai`: it serves the stock Vite favicon and the title "frontend".

The source asset has to be decided by the operator.
