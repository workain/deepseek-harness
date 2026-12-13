/**
 * harness-control#2268 F3 / AC1.4: every owner-only admission path and every direct `browserPeer`
 * reader in the fork's product sources has a written decision. With workain-identity registered,
 * nobody is the owner: an exact Fetch route is reachable by a person only when workain-org-scope's
 * admission grants it, and a `requestRejection` route is refused (403) for every person.
 *
 * The scan fails when a call site appears, moves to another file, or disappears, until the table
 * below is updated with a decision. Behaviour over HTTP is in
 * `workain-org-scope/tests/http.host.spec.ts`; the decisions are explained in
 * `workain/host-package/ROLES.md`.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

type Decision =
  /**
   * Opened by `workain-org-scope`'s exact-route admission (`CORE_ROUTE_GRANTS`, or a plugin's own
   * `dsh.workainRoutes`) for the named audience.
   */
  | 'granted'
  /** Some routes in the file granted, the rest refused. */
  | 'partly-granted'
  /** Stays owner-only: refused 403 for every human. */
  | 'refused'
  /** Not reachable on a harness-control Host. */
  | 'not-on-hc-host'

/** One decided call-site file: how many sites of each kind it holds, and the decision. */
interface Site {
  readonly fetchRoutes?: number
  readonly requestRejection?: number
  readonly browserPeer?: number
  readonly decision: Decision
  readonly why: string
}

/** The decided inventory, by repository-relative file. */
const DECIDED: Readonly<Record<string, Site>> = {
  'packages/client/file-upload/src/index.ts': { fetchRoutes: 1, decision: 'granted', why: 'chat attachment upload: member, session must be in scope' },
  'packages/api/session-controller/src/media-references.ts': { fetchRoutes: 1, decision: 'granted', why: '/api/file shows files and images in chat: member; reads stay under the fs access policy' },
  'packages/session-query/session-log-export/src/index.ts': { fetchRoutes: 2, decision: 'granted', why: 'session export (log and markdown): member, session must be in scope' },
  'packages/client/ui-deliverables/src/present-open.ts': { fetchRoutes: 3, decision: 'partly-granted', why: 'present.host, changes.summary and changes.diff: member; present.open and changes.open start Host desktop applications: refused' },
  'packages/boot/plugin-manager/src/index.ts': { fetchRoutes: 1, decision: 'granted', why: 'plugin detail files: admin, with the plugin manager' },
  'packages/boot/plugin-market/src/index.ts': { fetchRoutes: 1, decision: 'granted', why: 'market detail files: admin, with the plugin manager' },
  // The system-prompt dry-run route (harness-control#2270 M4, admin only, granted in workain-org-scope routes.ts) moved
  // out of this tree with its package in harness-control#2443 S6: workain/dsh-workain-plugins packages/prompt-dryrun.
  'packages/experimental/deepseek-chat-import/src/index.ts': { fetchRoutes: 1, decision: 'not-on-hc-host', why: 'optional bundle, not installed on harness-control Hosts' },
  'packages/experimental/liveshare/src/host/owner-http-routes.ts': { fetchRoutes: 3, decision: 'not-on-hc-host', why: 'optional bundle; owner credential relay' },
  'packages/experimental/inspector/src/host/plugin.ts': { fetchRoutes: 1, requestRejection: 1, decision: 'not-on-hc-host', why: 'optional inspector profile; its index uses authorizeIndex, which stays owner-only' },
  'packages/host/open-in-app/src/index.ts': { requestRejection: 2, decision: 'refused', why: 'starts applications on the Host machine; never meaningful for a remote person' },
  'packages/experimental/webworker-runtime/src/worker-host.ts': { browserPeer: 1, decision: 'not-on-hc-host', why: 'Host tree running inside the page\'s own Web Worker; single user by construction, no resolver' },
  'apps/desktop-host/src/index.ts': { browserPeer: 1, decision: 'not-on-hc-host', why: 'desktop app index injections; not in the web build' },
}

const PATTERNS = {
  fetchRoutes: /\bconnection(?:Of\(ctx\))?\.fetch\.register\(/g,
  requestRejection: /\brequestRejection\(/g,
  browserPeer: /\.browserPeer\b/g,
} as const

/** Product sources: `src` trees under packages/ and apps/, excluding the connection service itself. */
function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'lib' || entry === 'tests' || entry === 'dist') continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) yield* sources(path)
    else if (/\.tsx?$/.test(entry) && /\/src\//.test(path) && !/\.(spec|e2e)\.tsx?$/.test(entry)) yield path
  }
}

function census(): Record<string, Partial<Record<keyof typeof PATTERNS, number>>> {
  const found: Record<string, Partial<Record<keyof typeof PATTERNS, number>>> = {}
  for (const top of ['packages', 'apps']) {
    for (const path of sources(join(ROOT, top))) {
      const file = relative(ROOT, path)
      // The service that defines these handles, its in-repo API catalog, and comments naming them.
      if (file.startsWith('packages/client/connection/src/') || file === 'packages/extensions/tool-cordis/src/api-catalog.ts') continue
      if (file.startsWith('packages/experimental/frontdoor-identity/') || file.startsWith('packages/experimental/workain-identity/')) continue
      const text = readFileSync(path, 'utf8')
      for (const [kind, pattern] of Object.entries(PATTERNS) as [keyof typeof PATTERNS, RegExp][]) {
        const count = text.match(pattern)?.length ?? 0
        if (count > 0) (found[file] ??= {})[kind] = count
      }
    }
  }
  return found
}

describe('owner-only admission paths (F3)', () => {
  it('has a decision for exactly the call sites the sources contain', () => {
    const expected = Object.fromEntries(Object.entries(DECIDED).map(([file, site]) => [file, {
      ...site.fetchRoutes === undefined ? {} : { fetchRoutes: site.fetchRoutes },
      ...site.requestRejection === undefined ? {} : { requestRejection: site.requestRejection },
      ...site.browserPeer === undefined ? {} : { browserPeer: site.browserPeer },
    }]))
    expect(census()).toEqual(expected)
  })

  it('removed the frontend index fallback to the owner browser Peer', () => {
    const text = readFileSync(join(ROOT, 'packages/host/frontend-static/src/index.ts'), 'utf8')
    expect(text).not.toMatch(PATTERNS.browserPeer)
    expect(text).toMatch(/admitIndex\(/)
  })

  it('gives every decision a reason', () => {
    for (const [file, site] of Object.entries(DECIDED)) expect(site.why.length, file).toBeGreaterThan(10)
  })
})
