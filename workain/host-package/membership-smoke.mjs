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
//   check <json>   as an organization MEMBER, open workspace/follow and require that the baseline names the
//                  Workspace with the Session in its sessionIds; and, when GROUP is set, that the composed
//                  better-workspace config (`--dump-config`) still files the Workspace under that group path.
//
// Every request carries an X-Workain-Assertion minted from the launch key, exactly as harness-control's door does.
// Env: PORT, KEYFILE (DSH_HOME/.workain/identity.key). check also: DUMP_CONFIG_FILE, GROUP (JSON array path).
import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const port = process.env.PORT
const key = process.env.KEYFILE ? JSON.parse(readFileSync(process.env.KEYFILE, 'utf8')) : undefined

function assertion(role) {
  const now = Math.floor(Date.now() / 1000)
  const seg = Buffer.from(JSON.stringify({ exp: now + 60, hgen: key.hgen, iat: now, role, uid: role === 'admin' ? 1 : 2, username: `smoke-${role}`, ws: key.ws })).toString('base64url')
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
  const rpcId = randomUUID()
  const auth = role === 'owner' ? { cookie: await ownerCookie() } : { 'x-workain-assertion': assertion(role) }
  const response = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: { request } } }),
  })
  const text = await response.text()
  if (!response.ok) fail(`${endpoint} as ${role} -> HTTP ${response.status}: ${text.slice(0, 300)}`)
  const body = JSON.parse(text)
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

const [command, argument] = process.argv.slice(2)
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
} else {
  fail(`usage: membership-smoke.mjs workspace <dir> | session <workspaceId> | check <json>`)
}
