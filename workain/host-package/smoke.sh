#!/usr/bin/env bash
# Smoke an assembled dsh Host tree the way harness-control launches it:
#   1. `dsh --version` equals the expected version;
#   2. every bundled plugin installs into a fresh `web` profile from its tarball
#      (`dsh plugin --profile web add <tgz>...`, the command the gateway runs), and
#      dsh reports no incompatible plugin;
#   3. the Host boots on loopback (`--profile web --no-open --host 127.0.0.1 --port P`),
#      answers HTTP, the composed config names every bundled plugin, and the log
#      has no plugin load failure;
#   4. the Host is stopped by its own pid (never by command-line matching).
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
echo "PASS: smoke $EXPECTED"
