#!/usr/bin/env bash
# Smoke an assembled dsh Host tree the way harness-control launches it:
#   1. `dsh --version` equals the expected version;
#   2. every bundled plugin installs into a fresh `web` profile from its tarball
#      (`dsh plugin --profile web add <tgz>...`, the command the gateway runs), and
#      dsh reports no incompatible plugin;
#   3. the Host boots on loopback (`--profile web --no-open --host 127.0.0.1 --port P`),
#      answers HTTP, the composed config names every bundled plugin, and the log
#      has no plugin load failure;
#   4. the Host is stopped by its own pid (never by command-line matching);
#   5. the packages the organization-roles overlay (workain-roles.patch.yml, hc#2268 R1) mounts are
#      linked into the `web` profile from this tree (`dsh plugin --profile web add link:<tree pkg>...`,
#      which installs without mounting: none of them declares a bundle), plus their client externals from
#      @deepseek-ai/ or @workain/ (the UI kit, which its own bundle mounts; hc#2270); booted again with the overlay
#      and a generated identity key, the Host refuses GET / without X-Workain-Assertion (401), serves it
#      with a valid one (200), and logs no plugin import failure; the page's boot graph names the
#      organization-admin plugin and /plugins serves the tree's own lib/client.js for it (hc#2270).
# Needs node and pnpm on PATH. Everything lives under a scratch DSH_HOME removed on exit.
#
#   workain/host-package/smoke.sh <tree> <expected version> [port]
set -euo pipefail
TREE="$(cd "$1" && pwd)"
EXPECTED="$2"
PORT="${3:-18761}"
BIN="$TREE/node_modules/@deepseek-ai/dsh/lib/bin.js"
SCRATCH="$(mktemp -d)"
HOST_PID=""
cleanup() {
  if [ -n "$HOST_PID" ] && kill -0 "$HOST_PID" 2>/dev/null; then
    kill -TERM -- "-$HOST_PID" 2>/dev/null || kill -TERM "$HOST_PID" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$HOST_PID" 2>/dev/null || break; sleep 0.5; done
    kill -KILL -- "-$HOST_PID" 2>/dev/null || true
  fi
  rm -rf "$SCRATCH"
}
trap cleanup EXIT
export DSH_HOME="$SCRATCH/home" DSH_AGENTS_HOME="$SCRATCH/agents" DSH_TELEMETRY_DISABLED=1
mkdir -p "$DSH_HOME" "$SCRATCH/project"

echo "== 1. version"
GOT="$(node "$BIN" --version)"
echo "   dsh --version -> $GOT (expected $EXPECTED)"
[ "$GOT" = "$EXPECTED" ] || { echo "FAIL: version mismatch" >&2; exit 1; }

echo "== 2. bundled plugins install into a fresh web profile"
mapfile -t TGZ < <(node -e 'const i=require(process.argv[1]);for(const p of i.plugins)console.log(require("path").join(require("path").dirname(process.argv[1]),p.file))' "$TREE/bundled-plugins/index.json")
[ "${#TGZ[@]}" -gt 0 ] || { echo "FAIL: bundled-plugins/index.json lists nothing" >&2; exit 1; }
( cd "$SCRATCH/project" && node "$BIN" plugin --profile web add "${TGZ[@]}" ) >"$SCRATCH/plugin-add.log" 2>&1 || {
  cat "$SCRATCH/plugin-add.log" >&2; echo "FAIL: plugin add exited non-zero" >&2; exit 1; }
tail -5 "$SCRATCH/plugin-add.log"
if grep -qiE 'incompatible|allow-version' "$SCRATCH/plugin-add.log"; then
  cat "$SCRATCH/plugin-add.log" >&2; echo "FAIL: dsh reported an incompatible plugin" >&2; exit 1
fi
PROFILE_PKG="$DSH_HOME/profiles/web/package.json"
node -e '
const deps = require(process.argv[1]).dependencies ?? {}
const want = require(process.argv[2]).plugins.map(p => p.name)
const missing = want.filter(n => !(n in deps))
console.log("   profile dependencies:", JSON.stringify(deps))
if (missing.length) { console.error("FAIL: not in the profile:", missing.join(", ")); process.exit(1) }
' "$PROFILE_PKG" "$TREE/bundled-plugins/index.json"

echo "== 3. boot the web profile on 127.0.0.1:$PORT"
( cd "$SCRATCH/project" && exec setsid node "$BIN" --profile web --no-open --host 127.0.0.1 --port "$PORT" ) \
  >"$SCRATCH/host.log" 2>&1 &
HOST_PID=$!
CODE=000
for _ in $(seq 1 180); do
  kill -0 "$HOST_PID" 2>/dev/null || { cat "$SCRATCH/host.log" >&2; echo "FAIL: Host exited during boot" >&2; exit 1; }
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)"
  case "$CODE" in 2??|3??|401|403) break ;; esac
  sleep 1
done
echo "   GET / -> $CODE after boot (pid $HOST_PID)"
case "$CODE" in 2??|3??|401|403) ;; *) tail -40 "$SCRATCH/host.log" >&2; echo "FAIL: Host did not answer HTTP" >&2; exit 1 ;; esac
sleep 5
if grep -iE 'failed to load|plugin.*(error|fail)|incompatible with dsh' "$SCRATCH/host.log"; then
  echo "FAIL: the Host log reports a plugin failure (above)" >&2; exit 1
fi
CONFIG="$(cd "$SCRATCH/project" && node "$BIN" --profile web --dump-config)"
node -e '
const cfg = process.argv[1]
const want = require(process.argv[2]).plugins.map(p => p.name)
const absent = want.filter(n => !cfg.includes(n))
if (absent.length) { console.error("FAIL: composed web config does not mount:", absent.join(", ")); process.exit(1) }
console.log("   composed web config mounts:", want.join(", "))
' "$CONFIG" "$TREE/bundled-plugins/index.json"

echo "== 4. stop the Host by its pid"
stop_host() {
  kill -TERM -- "-$HOST_PID" 2>/dev/null || kill -TERM "$HOST_PID" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$HOST_PID" 2>/dev/null || break; sleep 0.5; done
  kill -KILL -- "-$HOST_PID" 2>/dev/null || true
  HOST_PID=""
}
stop_host

echo "== 5. organization roles overlay"
ROLES="$TREE/workain-roles.patch.yml"
[ -f "$ROLES" ] || { echo "FAIL: $ROLES is missing from the tree" >&2; exit 1; }
mkdir -p "$DSH_HOME/.workain"
KEY="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))')"
( umask 077 && printf '{"v":1,"ws":1,"hgen":1,"key":"%s"}' "$KEY" > "$DSH_HOME/.workain/identity.key" )
# Plugin names in a profile resolve from the profile directory, and no manifest on that path declares
# the overlay's packages (dsh-web-app may not: they are experimental, and verify-packed-install keeps
# experimental packages out of the default product). Link each one in from this tree's installed copy.
# Not the tarball: it depends on this build's dsh-* versions, which no registry serves; the tree's copy
# already resolves them. `plugin add` only activates packages that declare `dsh.bundle`, so these are
# installed without being mounted, and the overlay's `insert` stays their one mount.
mapfile -t ROLE_PKGS < <(sed -n "s/^ *name: '\(@deepseek-ai\/[^']*\)'.*/\1/p" "$ROLES")
[ "${#ROLE_PKGS[@]}" -gt 0 ] || { echo "FAIL: $ROLES names no package" >&2; exit 1; }
for PKG in "${ROLE_PKGS[@]}"; do
  [ -f "$TREE/node_modules/$PKG/package.json" ] || { echo "FAIL: $PKG is not installed in the tree" >&2; exit 1; }
done
# hc#2270: a client external of one of those packages (`dsh.client.external`, e.g. the org-admin plugin's
# @workain/ui-kit) is required from the Host's shared module table, so it is linked too, ahead of the others --
# the same derivation harness-control's launch makes (scopes @deepseek-ai/ and @workain/ only; anything else,
# such as react or zod, is the Host's own). Its own dsh.bundle patch mounts it.
mapfile -t EXTERNAL_PKGS < <(node -e '
const seen = new Set()
for (const name of process.argv.slice(2)) {
  const m = require(`${process.argv[1]}/node_modules/${name}/package.json`)
  for (const e of m.dsh?.client?.external ?? []) if (/^@(deepseek-ai|workain)\/[a-z0-9][a-z0-9._-]*$/.test(e) && !seen.has(e)) { seen.add(e); console.log(e) }
}' "$TREE" "${ROLE_PKGS[@]}")
ROLE_SPECS=()
for PKG in "${EXTERNAL_PKGS[@]}"; do
  [ -f "$TREE/node_modules/$PKG/package.json" ] || { echo "FAIL: $PKG (a client external of the overlay's packages) is not installed in the tree" >&2; exit 1; }
  ROLE_SPECS+=("link:$TREE/node_modules/$PKG")
done
for PKG in "${ROLE_PKGS[@]}"; do ROLE_SPECS+=("link:$TREE/node_modules/$PKG"); done
[ "${#EXTERNAL_PKGS[@]}" -eq 0 ] || echo "   client externals linked too: ${EXTERNAL_PKGS[*]}"
BUNDLES_BEFORE="$(node -p 'JSON.stringify(require(process.argv[1]).dsh?.profile?.bundles ?? [])' "$PROFILE_PKG")"
( cd "$SCRATCH/project" && node "$BIN" plugin --profile web add "${ROLE_SPECS[@]}" ) >"$SCRATCH/roles-add.log" 2>&1 || {
  cat "$SCRATCH/roles-add.log" >&2; echo "FAIL: linking the overlay's packages exited non-zero" >&2; exit 1; }
tail -5 "$SCRATCH/roles-add.log"
EXTERNALS_JSON="$(node -p 'JSON.stringify(process.argv.slice(1))' "${EXTERNAL_PKGS[@]}")"
node -e '
const [profilePkg, before, externals, tree, ...linked] = process.argv.slice(1)
const manifest = require(profilePkg)
const deps = manifest.dependencies ?? {}
const missing = linked.filter(n => !(n in deps))
if (missing.length) { console.error("FAIL: not in the profile:", missing.join(", ")); process.exit(1) }
// Linking activates exactly the client externals that declare dsh.bundle (the UI kit); the overlay`s own
// packages declare none and stay unmounted until the overlay inserts them.
const expected = [...JSON.parse(before), ...JSON.parse(externals).filter(n => require(`${tree}/node_modules/${n}/package.json`).dsh?.bundle)]
const after = manifest.dsh?.profile?.bundles ?? []
if (JSON.stringify([...after].sort()) !== JSON.stringify([...expected].sort())) { console.error("FAIL: linking activated other bundles than expected:", JSON.stringify(expected), "->", JSON.stringify(after)); process.exit(1) }
console.log("   linked:", linked.join(", "), "-- new bundles:", JSON.stringify(after.filter(n => !JSON.parse(before).includes(n))))
' "$PROFILE_PKG" "$BUNDLES_BEFORE" "$EXTERNALS_JSON" "$TREE" "${ROLE_PKGS[@]}" "${EXTERNAL_PKGS[@]}"
( cd "$SCRATCH/project" && exec setsid node "$BIN" --profile web --patch "$ROLES" --no-open --host 127.0.0.1 --port "$PORT" ) \
  >"$SCRATCH/host-roles.log" 2>&1 &
HOST_PID=$!
CODE=000
for _ in $(seq 1 180); do
  kill -0 "$HOST_PID" 2>/dev/null || { cat "$SCRATCH/host-roles.log" >&2; echo "FAIL: Host exited during roles boot" >&2; exit 1; }
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)"
  # 404 is a Host still mounting its plugins (seen under load): keep polling for the overlay's answer.
  case "$CODE" in 000|404) ;; *) break ;; esac
  sleep 1
done
echo "   GET / without an assertion -> $CODE"
[ "$CODE" = 401 ] || { tail -40 "$SCRATCH/host-roles.log" >&2; echo "FAIL: expected 401 without an assertion" >&2; exit 1; }
ASSERTION="$(KEY="$KEY" node -e '
const c = require("crypto"), now = Math.floor(Date.now() / 1000)
const seg = Buffer.from(JSON.stringify({ exp: now + 60, hgen: 1, iat: now, role: "member", uid: 1, username: "smoke", ws: 1 })).toString("base64url")
process.stdout.write(`v1.${seg}.${c.createHmac("sha256", Buffer.from(process.env.KEY, "base64url")).update(seg, "ascii").digest("base64url")}`)')"
CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "X-Workain-Assertion: $ASSERTION" "http://127.0.0.1:$PORT/" || true)"
echo "   GET / with a member assertion -> $CODE"
[ "$CODE" = 200 ] || { tail -40 "$SCRATCH/host-roles.log" >&2; echo "FAIL: expected 200 with a valid assertion" >&2; exit 1; }
# The organization-admin plugin (vendored from workain/org_admin, hc#2270) is in the page's boot graph,
# and /plugins serves its bundle: the tree's own lib/client.js, byte for byte, minus its debug trailers.
ORG_ADMIN='@deepseek-ai/dsh-workain-org-admin'
curl -s -H "X-Workain-Assertion: $ASSERTION" "http://127.0.0.1:$PORT/" >"$SCRATCH/roles-index.html"
ORG_ADMIN_URL="$(node -e '
const html = require("fs").readFileSync(process.argv[1], "utf8")
const m = /globalThis\["__DSH_BOOT__"\] = (\{.*?\})<\/script>/s.exec(html)
if (!m) { console.error("FAIL: the page carries no __DSH_BOOT__ graph"); process.exit(1) }
const entry = JSON.parse(m[1]).entries.find(e => e.id === process.argv[2])
if (!entry) { console.error("FAIL: the boot graph does not name", process.argv[2]); process.exit(1) }
process.stdout.write(entry.url)' "$SCRATCH/roles-index.html" "$ORG_ADMIN")" || exit 1
echo "   boot graph names $ORG_ADMIN -> /$ORG_ADMIN_URL"
# hc#2270: every client external the org-admin client requires is in the boot graph, ahead of it.
node -e '
const html = require("fs").readFileSync(process.argv[1], "utf8")
const ids = JSON.parse(/globalThis\["__DSH_BOOT__"\] = (\{.*?\})<\/script>/s.exec(html)[1]).entries.map(e => e.id)
const at = ids.indexOf(process.argv[2])
for (const ext of JSON.parse(process.argv[3])) {
  const i = ids.indexOf(ext)
  if (i < 0 || i > at) { console.error(`FAIL: the boot graph has ${ext} at ${i}, org-admin at ${at}`); process.exit(1) }
  console.log(`   boot graph has ${ext} (#${i}) before ${process.argv[2]} (#${at})`)
}' "$SCRATCH/roles-index.html" "$ORG_ADMIN" "$EXTERNALS_JSON"
CODE="$(curl -s -o "$SCRATCH/org-admin.js" -w '%{http_code}' -H "X-Workain-Assertion: $ASSERTION" "http://127.0.0.1:$PORT/$ORG_ADMIN_URL" || true)"
echo "   GET /$ORG_ADMIN_URL with a member assertion -> $CODE"
[ "$CODE" = 200 ] || { echo "FAIL: expected 200 for the org-admin bundle" >&2; exit 1; }
node -e '
const fs = require("fs")
const built = fs.readFileSync(process.argv[1], "utf8")
  .replace(/(?:\r?\n)?\/\/# sourceURL=[^\r\n]+(?:\r?\n)?$/, "").replace(/(?:\r?\n)?\/\/# sourceMappingURL=[^\r\n]*(?:\r?\n)?$/, "")
const served = fs.readFileSync(process.argv[2], "utf8")
if (!served.includes(built)) { console.error("FAIL: the served bundle does not contain", process.argv[1]); process.exit(1) }
console.log(`   served bundle contains the tree copy of lib/client.js (${built.length} chars)`)
' "$TREE/node_modules/$ORG_ADMIN/lib/client.js" "$SCRATCH/org-admin.js"
if grep -iE 'failed to (load|import)|workain-identity: cannot use' "$SCRATCH/host-roles.log"; then
  echo "FAIL: the roles boot logged a plugin failure (above)" >&2; exit 1
fi

echo "== 6. a new session keeps its workspace and group, as a member sees them, across a restart and a repoint"
# hc#2270: on dev, members saw every session "fall out" of its workspace and group (fork #42: workspace/follow
# sent tenants sessionIds: []). Checked from the member's side, the way the client reads it, across the two
# events a Host lives through: a relaunch (new key and generation, as harness-control writes before every
# launch) and a repoint (the launch-time installs replayed over the existing profile, as after DSH_HOST_LAUNCHER
# moves to a new build). Group membership is the better-workspace entry harness-control's import writes into
# the profile's own patch layer.
MEMBERSHIP="$(dirname "$0")/membership-smoke.mjs"
# The build Host has no harness-control users; these ids only label the assertions (live Hosts must pass real ones).
export SMOKE_ADMIN_UID=1 SMOKE_MEMBER_UID=2
mkdir -p "$SCRATCH/member-ws"
# The Workspace comes from the owner side (as harness-control's import does); a tenant cannot create one.
stop_host
( cd "$SCRATCH/project" && exec setsid node "$BIN" --profile web --no-open --host 127.0.0.1 --port "$PORT" ) \
  >"$SCRATCH/host-owner.log" 2>&1 &
HOST_PID=$!
OWNER_TOKEN=""
for _ in $(seq 1 180); do
  kill -0 "$HOST_PID" 2>/dev/null || { cat "$SCRATCH/host-owner.log" >&2; echo "FAIL: owner Host exited during boot" >&2; exit 1; }
  OWNER_TOKEN="$(sed -n 's/.*[?&]token=\([^ &]*\).*/\1/p' "$SCRATCH/host-owner.log" | tail -1)"
  [ -n "$OWNER_TOKEN" ] && [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)" != 000 ] && break
  sleep 1
done
[ -n "$OWNER_TOKEN" ] || { echo "FAIL: the owner Host printed no launch token" >&2; exit 1; }
WS_ID="$(PORT="$PORT" OWNER_TOKEN="$OWNER_TOKEN" node "$MEMBERSHIP" workspace "$SCRATCH/member-ws")" || exit 1
unset OWNER_TOKEN
stop_host
GROUP='["Smoke","Members"]'
# A fresh profile's patch layer is the empty flow list `[]`; entries are appended as a block list instead.
sed -i '/^\[\]$/d' "$DSH_HOME/profiles/web/cordis.patch.yml"
cat >>"$DSH_HOME/profiles/web/cordis.patch.yml" <<YAML
- id: better-workspace
  name: '@workain/dsh-better-workspace'
  config:
    groups:
      - { path: [Smoke], hcGroupId: 'hc:1' }
      - { path: [Smoke, Members], hcGroupId: 'hc:1/2' }
    workspaceGroups:
      '$WS_ID': [Smoke, Members]
    workspaceOrder: ['$WS_ID']
YAML
STORE="$DSH_HOME/storages/workspace.json"
membership_check() {
  ( cd "$SCRATCH/project" && node "$BIN" --profile web --patch "$ROLES" --dump-config ) >"$SCRATCH/config-roles.txt"
  PORT="$PORT" KEYFILE="$DSH_HOME/.workain/identity.key" DUMP_CONFIG_FILE="$SCRATCH/config-roles.txt" GROUP="$GROUP" \
    node "$MEMBERSHIP" check "$IDS" || { tail -30 "$SCRATCH/host-roles.log" >&2; exit 1; }
}
boot_roles() {
  # A new key and a higher generation, as harness-control writes before every launch.
  local hgen="$1"
  KEY="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))')"
  ( umask 077 && printf '{"v":1,"ws":1,"hgen":%s,"key":"%s"}' "$hgen" "$KEY" > "$DSH_HOME/.workain/identity.key" )
  ( cd "$SCRATCH/project" && exec setsid node "$BIN" --profile web --patch "$ROLES" --no-open --host 127.0.0.1 --port "$PORT" ) \
    >>"$SCRATCH/host-roles.log" 2>&1 &
  HOST_PID=$!
  CODE=000
  for _ in $(seq 1 180); do
    kill -0 "$HOST_PID" 2>/dev/null || { tail -40 "$SCRATCH/host-roles.log" >&2; echo "FAIL: Host exited during boot" >&2; exit 1; }
    CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)"
    [ "$CODE" = 401 ] && break
    sleep 1
  done
  [ "$CODE" = 401 ] || { echo "FAIL: the relaunched Host did not answer" >&2; exit 1; }
  sleep 3
}
echo "   (a) a member creates a session in it (the new-chat path, plain and blank-reuse) and sees it there"
boot_roles 1
IDS="$(PORT="$PORT" KEYFILE="$DSH_HOME/.workain/identity.key" node "$MEMBERSHIP" session "$WS_ID")" || { tail -30 "$SCRATCH/host-roles.log" >&2; exit 1; }
echo "   created $IDS"
membership_check
echo "   (a2) a member uses the Files panel and the daily session actions; escapes are refused"
printf 'hc2270 smoke\n' > "$SCRATCH/member-ws/smoke.txt"
printf 'outside\n' > "$SCRATCH/escape.txt"
ln -sfn "$DSH_HOME/.workain/identity.key" "$SCRATCH/member-ws/key-link"
mkdir -p "$DSH_HOME/.workain/sub" && ln -sfn "$DSH_HOME/.workain/sub" "$SCRATCH/member-ws/out-link"
mkdir -p "$SCRATCH/member-ws/a" && ln -sfn .. "$SCRATCH/member-ws/a/up"
ADMIN_WRITES=1 PORT="$PORT" KEYFILE="$DSH_HOME/.workain/identity.key" WS_DIR="$SCRATCH/member-ws" node "$MEMBERSHIP" core "$IDS" \
  || { tail -30 "$SCRATCH/host-roles.log" >&2; exit 1; }
STORE_BEFORE="$(sha256sum "$STORE" | cut -d' ' -f1)"
echo "   (b) after a relaunch"
stop_host; boot_roles 2; membership_check
echo "   (c) after a repoint: bundled plugins and the overlay's links re-installed over this profile"
stop_host
( cd "$SCRATCH/project" && node "$BIN" plugin --profile web add "${TGZ[@]}" ) >"$SCRATCH/repoint-add.log" 2>&1 || {
  cat "$SCRATCH/repoint-add.log" >&2; echo "FAIL: re-installing the bundled plugins exited non-zero" >&2; exit 1; }
( cd "$SCRATCH/project" && node "$BIN" plugin --profile web add "${ROLE_SPECS[@]}" ) >>"$SCRATCH/repoint-add.log" 2>&1 || {
  cat "$SCRATCH/repoint-add.log" >&2; echo "FAIL: re-linking the overlay's packages exited non-zero" >&2; exit 1; }
grep -q "'$WS_ID': \[Smoke, Members\]" "$DSH_HOME/profiles/web/cordis.patch.yml" \
  || { echo "FAIL: the repoint rewrote the profile patch and dropped the workspace's group" >&2; exit 1; }
boot_roles 3; membership_check
[ "$(sha256sum "$STORE" | cut -d' ' -f1)" = "$STORE_BEFORE" ] || echo "   note: storages/workspace.json changed across the relaunches (membership still checked above)"
stop_host

echo "PASS: smoke $EXPECTED"
