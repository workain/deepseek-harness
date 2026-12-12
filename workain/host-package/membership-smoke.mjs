#!/usr/bin/env node
// Membership smoke for an assembled dsh Host under the organization-roles overlay (harness-control#2270).
//
// Operator report (dev, 2026-12-10): sessions "fell out of their workspaces and groups". Measured cause: the
// member's view, not the data -- workspace/follow sent every Workspace to a tenant with `sessionIds: []`
// (fork #42). This script checks the property from the member's side, the way the web client reads it, so a
// Host that keeps the data but stops SHOWING it to members fails the build:
//
//   workspace <dir>  as the Host OWNER (a Host booted without the overlay, OWNER_TOKEN = its launch token),
//                    register Workspace <dir>; print its id. On a harness-control Host, Workspaces arrive the
//                    same way: imported by the owner side, never created by a tenant.
//   session <wid>    as an organization MEMBER (the overlay is on), create a Session in Workspace <wid> over the
//                    Host's own RPC, the new-chat path; then, as a member and as an admin, create again naming
//                    that blank Session (the client's blank-reuse path) and require the same id back; print
//                    {"workspaceId","sessionId"} as JSON.
//   core <json>    as an organization MEMBER (and ADMIN for the refusals), the Files panel's calls inside the
//                  workspace WS_DIR, the escapes that must be refused (identity.key, .credentials.yaml, /etc,
//                  ../, a symlink out), and the other daily session actions (harness-control#2270).
//   check <json>   as an organization MEMBER, open workspace/follow and require that the baseline names the
//                  Workspace with the Session in its sessionIds; and, when GROUP is set, that the composed
//                  better-workspace config (`--dump-config`) still files the Workspace under that group path.
//
// Every request carries an X-Workain-Assertion minted from the launch key, exactly as harness-control's door does.
// Env: PORT, KEYFILE (DSH_HOME/.workain/identity.key). check also: DUMP_CONFIG_FILE, GROUP (JSON array path).
import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'

const port = process.env.PORT
const key = process.env.KEYFILE ? JSON.parse(readFileSync(process.env.KEYFILE, 'utf8')) : undefined

/**
 * The harness-control user id an assertion names for `role`: SMOKE_ADMIN_UID / SMOKE_MEMBER_UID, required.
 * No default: on a live Host a guessed id is a real person's (uid 1 is the installation admin on dev).
 */
function uidOf(role) {
  const name = role === 'admin' ? 'SMOKE_ADMIN_UID' : 'SMOKE_MEMBER_UID'
  const raw = process.env[name]
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) fail(`${name} must be set to the harness-control user id of the smoke ${role} (got ${JSON.stringify(raw)})`)
  return Number(raw)
}

function assertion(role) {
  const now = Math.floor(Date.now() / 1000)
  const seg = Buffer.from(JSON.stringify({ exp: now + 60, hgen: key.hgen, iat: now, role, uid: uidOf(role), username: `smoke-${role}`, ws: key.ws })).toString('base64url')
  return `v1.${seg}.${createHmac('sha256', Buffer.from(key.key, 'base64url')).update(seg, 'ascii').digest('base64url')}`
}

function fail(message) {
  console.error(`FAIL: ${message}`)
  process.exit(1)
}

async function ownerCookie() {
  const response = await fetch(`http://127.0.0.1:${port}/?token=${encodeURIComponent(process.env.OWNER_TOKEN)}`, { redirect: 'manual' })
  const cookies = response.headers.getSetCookie().map(c => c.split(';', 1)[0])
  if (cookies.length === 0) fail(`the owner handshake set no cookie (HTTP ${response.status})`)
  return cookies.join('; ')
}

async function call(role, endpoint, request) {
  return callArgs(role, endpoint, { request })
}

/**
 * Decode one RPC response the way the web client does (`client/connection/src/client/rpc.ts`): a JSON
 * envelope, or -- when the result carries bytes (`workspaceFiles/readBytes` and the like) -- a
 * `multipart/form-data` body whose `metadata` part is the JSON envelope and whose other parts are the
 * bytes (`rpc-host.ts` `fullResponse`). Returns the envelope text and the byte parts (Blobs).
 * Build 32's smoke failed exactly here: it parsed a multipart body as JSON (hc#2270).
 */
async function decodeResponse(response) {
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'multipart/form-data') return { text: await response.text(), byteParts: 0, bytes: [] }
  const form = await response.formData()
  const metadata = form.get('metadata')
  if (typeof metadata !== 'string') fail(`multipart RPC response without a metadata part (content-type ${mediaType})`)
  const bytes = [...form.entries()].filter(([name]) => name !== 'metadata').map(([, part]) => part)
  return { text: metadata, byteParts: bytes.length, bytes }
}

/** One RPC with its raw named arguments; returns the decoded `{ ok, value | error }` without failing. */
async function rawCall(role, endpoint, args) {
  const rpcId = randomUUID()
  const auth = role === 'owner' ? { cookie: await ownerCookie() } : { 'x-workain-assertion': assertion(role) }
  const response = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
  })
  const { text, byteParts, bytes } = await decodeResponse(response)
  let result
  try { result = JSON.parse(text) } catch { result = undefined }
  result = result?.result ?? result
  return { status: response.status, text, result, byteParts, bytes }
}

/** Require one call to be refused by remote access with `reason`. */
async function expectDenied(role, endpoint, args, reason) {
  const { text, byteParts } = await rawCall(role, endpoint, args)
  if (byteParts > 0 || !text.includes('remote-access/denied') || !text.includes(reason)) {
    fail(`${endpoint} as ${role} with ${JSON.stringify(args).slice(0, 200)} was not refused ${reason}: ${text.slice(0, 300)}`)
  }
}

/** Require one call to pass remote access: it may still fail inside the method, but never `remote-access/denied`. */
async function expectAdmitted(role, endpoint, args) {
  const { text, result } = await rawCall(role, endpoint, args)
  if (text.includes('remote-access/denied')) fail(`${endpoint} as ${role} was refused by remote access: ${text.slice(0, 300)}`)
  return result
}

/** Open one stream over remote.mux and resolve on its first item, reject on an error frame. */
function firstItem(role, endpoint, args) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/remote.mux`, { headers: { 'x-workain-assertion': assertion(role), origin: `http://127.0.0.1:${port}` } })
    const streamId = randomUUID()
    const timer = setTimeout(() => { socket.close(); reject(new Error(`no ${endpoint} item within 20s`)) }, 20_000)
    socket.onopen = () => socket.send(JSON.stringify({ type: 'open', streamId, endpoint, payload: { args } }))
    socket.onerror = () => { clearTimeout(timer); reject(new Error('remote.mux refused the connection')) }
    socket.onmessage = (event) => {
      const frame = JSON.parse(String(event.data))
      if (frame.streamId !== streamId) return
      if (frame.type === 'error') { clearTimeout(timer); socket.close(); reject(new Error(`${endpoint}: ${JSON.stringify(frame.error)}`)); return }
      if (frame.type === 'item') { clearTimeout(timer); socket.close(); resolve(frame.value) }
    }
  })
}

async function callArgs(role, endpoint, args) {
  const rpcId = randomUUID()
  const auth = role === 'owner' ? { cookie: await ownerCookie() } : { 'x-workain-assertion': assertion(role) }
  const response = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
  })
  const { text } = await decodeResponse(response)
  if (!response.ok) fail(`${endpoint} as ${role} -> HTTP ${response.status}: ${text.slice(0, 300)}`)
  let body
  try { body = JSON.parse(text) } catch { fail(`${endpoint} as ${role} -> not a JSON envelope: ${text.slice(0, 120)}`) }
  const result = body.result ?? body
  if (result.ok === false || result.error !== undefined) fail(`${endpoint} as ${role} -> ${text.slice(0, 300)}`)
  return result.value ?? result
}

function followBaseline(role) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/remote.mux`, { headers: { 'x-workain-assertion': assertion(role), origin: `http://127.0.0.1:${port}` } })
    const streamId = randomUUID()
    const timer = setTimeout(() => { socket.close(); reject(new Error('no workspace/follow baseline within 20s')) }, 20_000)
    socket.onopen = () => socket.send(JSON.stringify({ type: 'open', streamId, endpoint: 'workspace/follow', payload: { args: {} } }))
    socket.onerror = () => { clearTimeout(timer); reject(new Error('remote.mux refused the connection')) }
    socket.onmessage = (event) => {
      const frame = JSON.parse(String(event.data))
      if (frame.streamId !== streamId) return
      if (frame.type === 'error') { clearTimeout(timer); socket.close(); reject(new Error(`workspace/follow: ${JSON.stringify(frame.error)}`)); return }
      if (frame.type === 'item' && frame.value?.type === 'baseline') { clearTimeout(timer); socket.close(); resolve(frame.value.value) }
    }
  })
}

/**
 * harness-control#2270: a member may choose the model of its own session (session-only), and the
 * organization admin has full rights on its own Host, up to the organization's boundary. Assertions only:
 * no owner token. Safe on a live organization Host: without ADMIN_WRITES=1 the admin writes nothing
 * (its selectModel is an absent-model admission probe; pin/unpin, folder and workspace creation are
 * reported SKIPPED). The member re-selects the full current default selection on the smoke session only.
 */
async function adminChecks(workspaceId, sessionId, root, home) {
  const writes = process.env.ADMIN_WRITES === '1'
  const catalog = await callArgs('admin', 'session/modelCatalog', {})
  const groups = (catalog.groups ?? []).filter(candidate => candidate.models.length > 0)
  // The FULL current selection, reasoningEffort included: a re-select with less would reset it.
  const current = catalog.default === undefined ? undefined : { ...catalog.default }
  const routable = current !== undefined && groups.some(group => group.id === current.provider && group.models.some(model => model.id === current.model))
  for (const role of ['member', 'admin']) {
    // An admin's successful pick is saved as the Host default -- a write even with the same value. On a
    // live Host (no ADMIN_WRITES=1) the admin only proves admission with an absent model, which the Host
    // refuses before selecting or saving anything. A member's pick changes this session alone.
    if (!routable || (role === 'admin' && !writes)) {
      const picked = await expectAdmitted(role, 'session/selectModel', { request: { sessionId, provider: 'smoke-none', model: 'smoke-none' } })
      if (picked?.error?.code !== 'session/model-unavailable') fail(`session/selectModel as ${role} with an absent model: ${JSON.stringify(picked).slice(0, 300)}`)
      const why = !routable ? 'the Host default is not routable' : 'no admin writes without ADMIN_WRITES=1'
      console.log(`   ${role}: session/selectModel ADMITTED, checked with an absent model (refused model-unavailable; ${why})`)
    } else {
      await call(role, 'session/selectModel', { sessionId, ...current })
      console.log(`   ${role}: session/selectModel SELECTED the current default ${JSON.stringify(current)}`)
    }
  }
  await expectDenied('member', 'workspace/pinSession', { request: { sessionId } }, 'tenant-action-not-granted')
  // Folders and workspaces inside the organization's own workspace roots: admin only.
  await callArgs('admin', 'directoryPicker/list', { path: root })
  await expectDenied('member', 'directoryPicker/createDirectory', { path: root, name: 'smoke-sub-2' }, 'tenant-action-not-granted')
  if (process.env.ADMIN_WRITES === '1') {
    await call('admin', 'workspace/pinSession', { sessionId })
    await call('admin', 'workspace/unpinSession', { sessionId })
    const sub = await callArgs('admin', 'directoryPicker/createDirectory', { path: root, name: 'smoke-sub' })
    await call('admin', 'workspace/create', { path: typeof sub === 'string' ? sub : `${root}/smoke-sub` })
    console.log('   admin: pin/unpin; listed, created a folder in, and registered a workspace under the workspace root')
  } else {
    console.log('   admin: listed the workspace root; pin/unpin and folder + workspace creation SKIPPED (set ADMIN_WRITES=1)')
  }
  // The line full rights stop at: anything that reaches past the organization (shared OS user and HOME).
  await expectDenied('admin', 'workspace/create', { request: { path: '/tmp' } }, 'tenant-path-outside-workspace')
  await expectDenied('admin', 'directoryPicker/list', { path: '/' }, 'tenant-path-outside-workspace')
  await expectDenied('admin', 'directoryPicker/list', { path: home }, 'tenant-path-outside-workspace')
  await expectDenied('admin', 'terminal/list', { sessionId }, 'tenant-action-not-granted')
  console.log('   admin: /tmp, /, DSH_HOME and terminal/list stay refused')
  void workspaceId
}

const [command, argument] = process.argv.slice(2)
// Every subcommand that signs assertions needs both ids; fail before the first call, not midway.
if (command !== 'workspace') for (const role of ['admin', 'member']) uidOf(role)
if (command === 'workspace') {
  const created = await call('owner', 'workspace/create', { path: argument })
  const workspaceId = created.workspace?.workspaceId
  if (typeof workspaceId !== 'string') fail(`workspace/create returned no workspaceId: ${JSON.stringify(created).slice(0, 300)}`)
  process.stdout.write(workspaceId)
} else if (command === 'session') {
  const session = await call('member', 'session/create', { workspaceId: argument })
  if (typeof session.sessionId !== 'string') fail(`session/create returned no sessionId: ${JSON.stringify(session).slice(0, 300)}`)
  // harness-control#2270: the web client's new-chat path REUSES the workspace's blank Session, sending
  // { workspaceId, sessionId }. That resolves a session resource too, and was refused
  // tenant-action-not-granted for every tenant once #42 let them see the workspace's sessionIds.
  for (const role of ['member', 'admin']) {
    const reused = await call(role, 'session/create', { workspaceId: argument, sessionId: session.sessionId })
    if (reused.sessionId !== session.sessionId) fail(`session/create reusing blank ${session.sessionId} as ${role} returned ${JSON.stringify(reused).slice(0, 300)}`)
  }
  console.error(`   member and admin reused blank ${session.sessionId} through session/create { workspaceId, sessionId }`)
  process.stdout.write(JSON.stringify({ workspaceId: argument, sessionId: session.sessionId }))
} else if (command === 'check') {
  const { workspaceId, sessionId } = JSON.parse(argument)
  let baseline
  try { baseline = await followBaseline('member') } catch (error) { fail(error.message) }
  const workspace = baseline.items.find(item => item.workspaceId === workspaceId)
  if (workspace === undefined) fail(`a member's workspace/follow baseline does not list workspace ${workspaceId}`)
  if (!workspace.sessionIds.includes(sessionId)) {
    fail(`a member sees workspace ${workspaceId} with sessionIds ${JSON.stringify(workspace.sessionIds)}: session ${sessionId} fell out of it`)
  }
  console.log(`   member sees ${sessionId} in workspace ${workspaceId}`)
  if (process.env.GROUP) {
    const config = readFileSync(process.env.DUMP_CONFIG_FILE, 'utf8')
    const want = JSON.parse(process.env.GROUP)
    // Format-agnostic: after `workspaceGroups`, the Workspace id is followed by its group path, part by part.
    const groups = config.indexOf('workspaceGroups')
    const at = groups < 0 ? -1 : config.indexOf(workspaceId, groups)
    let window = at < 0 ? '' : config.slice(at + workspaceId.length, at + workspaceId.length + 200)
    const ok = at >= 0 && want.every((part) => {
      const k = window.indexOf(part)
      if (k < 0) return false
      window = window.slice(k + part.length)
      return true
    })
    if (!ok) fail(`the composed better-workspace config no longer files ${workspaceId} under ${JSON.stringify(want)}`)
    console.log(`   composed config files ${workspaceId} under ${JSON.stringify(want)}`)
  }
} else if (command === 'core') {
  // harness-control#2270 class sweep: as a MEMBER, the Files panel's calls on the session's own
  // workspace (absolute cwd, as the panel sends it), the escapes that must stay refused, and the other
  // daily session actions. WS_DIR is the workspace directory; KEYFILE sits in DSH_HOME/.workain.
  const { workspaceId, sessionId } = JSON.parse(argument)
  const root = process.env.WS_DIR
  const scope = { workspaceFileScopeId: sessionId }
  const listing = await callArgs('member', 'workspaceFiles/list', { ...scope, path: root })
  if (!JSON.stringify(listing).includes('smoke.txt')) fail(`workspaceFiles/list of ${root} does not show smoke.txt: ${JSON.stringify(listing).slice(0, 300)}`)
  await callArgs('member', 'workspaceFiles/stat', { ...scope, path: `${root}/smoke.txt` })
  const page = await callArgs('member', 'workspaceFiles/read', { ...scope, path: 'smoke.txt', range: {} })
  if (!String(page.text).includes('hc2270')) fail(`workspaceFiles/read returned ${JSON.stringify(page).slice(0, 200)}`)
  const bytes = await rawCall('member', 'workspaceFiles/readBytes', { ...scope, path: 'smoke.txt', options: {} })
  if (bytes.result?.ok !== true || bytes.byteParts !== 1) fail(`workspaceFiles/readBytes did not return one bytes part: ${bytes.text.slice(0, 300)}`)
  const content = await bytes.bytes[0].text()
  if (!content.includes('hc2270')) fail(`workspaceFiles/readBytes bytes part is not smoke.txt: ${JSON.stringify(content.slice(0, 120))}`)
  // WorkspaceFileSearchRequest has four required fields; the Host's strict codec refuses a request without
  // `respectGitignore` (gateway/input-invalid, build 33). Values are the Files panel's defaults (search-rules.ts).
  const found = await callArgs('member', 'workspaceFiles/search', { ...scope, request: { query: 'smoke', excludedPaths: [], includeHidden: false, respectGitignore: true } })
  if (!JSON.stringify(found.matches ?? []).includes('smoke.txt')) fail(`workspaceFiles/search for "smoke" did not find smoke.txt: ${JSON.stringify(found).slice(0, 300)}`)
  try { await firstItem('member', 'workspaceFiles/changes', { ...scope, path: root }) } catch (error) { fail(error.message) }
  console.log('   member: workspaceFiles list/stat/read/readBytes/search/changes inside the workspace')
  const home = dirname(dirname(process.env.KEYFILE))
  // ROAST R1 canaries: `~` (the Host expands it), `link/../` (physical parent through a symlink), and
  // readBytes through an in-root symlink to an ancestor (the Host joins onto the real base).
  // The `~` canary names a file that does not exist: the old check ALLOWED it (it read `~/x` as
  // `<root>/~/x`), and a regression must not be able to print a real ~/.dsh key in this output.
  for (const path of [process.env.KEYFILE, `${home}/.credentials.yaml`, '/etc/passwd', '../escape.txt', 'key-link', '~/.hc2270-smoke-canary', 'out-link/../identity.key']) {
    await expectDenied('member', 'workspaceFiles/read', { ...scope, path, range: {} }, 'tenant-path-outside-workspace')
    await expectDenied('admin', 'workspaceFiles/readBytes', { ...scope, path, options: {} }, 'tenant-path-outside-workspace')
  }
  await expectDenied('member', 'workspaceFiles/list', { ...scope, path: home }, 'tenant-path-outside-workspace')
  // `a/up -> ..` points INSIDE the root, so the base is in-root; the Host joins `../home/...` onto the REAL base's directory.
  await expectDenied('member', 'workspaceFiles/readBytes', { ...scope, path: '../home/.workain/identity.key', options: { baseFile: 'a/up/smoke.txt' } }, 'tenant-path-outside-workspace')
  console.log('   member and admin: identity.key, .credentials.yaml, /etc, ../ and a symlink escape are refused')
  await call('member', 'workspace/insertSessionBefore', { workspaceId, sessionId })
  await call('member', 'messageFeedback/list', { sessionId })
  await call('member', 'session/projections', { sessionId })
  console.log('   member: insertSessionBefore, messageFeedback/list, projections')
  await adminChecks(workspaceId, sessionId, root, home)
} else if (command === 'admin') {
  // harness-control#2270: only the admin/member rights checks, assertions only, for a live organization
  // Host. <json> is {"workspaceId","sessionId"} of a session in that workspace; WS_DIR is the workspace's
  // directory; KEYFILE is DSH_HOME/.workain/identity.key.
  const { workspaceId, sessionId } = JSON.parse(argument)
  await adminChecks(workspaceId, sessionId, process.env.WS_DIR, dirname(dirname(process.env.KEYFILE)))
} else {
  fail(`usage: membership-smoke.mjs workspace <dir> | session <workspaceId> | check <json> | core <json> | admin <json>`)
}
