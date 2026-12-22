#!/usr/bin/env node
// Fail a Host log in which any plugin entry did not activate (harness-control#2588 WS-D/D3).
//
// dsh does not exit when an optional plugin fails to load: it prints, per boot,
//   dsh: warning: N entries did not activate
//   <id> (<package>): <error, stack, or "pending (waiting for service: ...)">
// and serves anyway (packages/boot/app-boot/src/index.ts `activationDiagnostic`). smoke.sh only grepped
// `failed to load|plugin.*(error|fail)`, which matches neither line, so workain.47 and .48 shipped with
// extended-schedule-clock refusing its pinned dsh-llm artifact and every schedule dead.
//
// This gate reads the log and fails on any such warning, printing every inactive entry. A required plugin
// that does not activate stops the Host (`startup failed: ... did not activate`); that is caught too.
//
//   node activation-gate.mjs <host.log>...    exit 1 and list the inactive entries if any log has one
//   node activation-gate.mjs --self-test
import { readFileSync } from 'node:fs'

const WARNING = /^\S+: warning: (\d+) (?:entry|entries) did not activate\s*$/
const STARTUP = /^\S+: startup failed: .* did not activate\s*$/
// `<id> (<package>): <detail>`; the id is a cordis entry id, the package a module specifier.
const ENTRY = /^([^\s()]+) \(([^\s()]+)\): (.*)$/

/** Every inactive entry a Host log reports, in order, and whether a startup failure was logged. */
export function inactiveEntries(text) {
  const lines = text.split(/\r?\n/)
  const entries = []
  let warnings = 0
  let startup = false
  for (let i = 0; i < lines.length; i++) {
    if (STARTUP.test(lines[i])) { startup = true; continue }
    const m = WARNING.exec(lines[i])
    if (!m) continue
    warnings++
    let want = Number(m[1])
    for (let j = i + 1; j < lines.length && want > 0; j++) {
      const e = ENTRY.exec(lines[j])
      if (e) { entries.push({ id: e[1], name: e[2], detail: e[3] }); want-- }
    }
    // A count the entry lines do not account for is still a failure: never let a format drift read as clean.
    for (; want > 0; want--) entries.push({ id: '?', name: '?', detail: 'unparsed entry (warning count larger than the entries found)' })
  }
  return { entries, warnings, startup }
}

function selfTest() {
  const assert = (cond, msg) => { if (!cond) { console.error('self-test FAIL: ' + msg); process.exit(1) } }
  // The workspace-1 Host log of 2026-12-21 (workain.48), verbatim apart from the home path.
  const live = [
    'dsh: warning: 2 entries did not activate',
    'extended-schedule-clock (@local/dsh-extended-schedules/clock-v030): Error: Unsupported installed dependency artifact: @deepseek-ai/dsh-llm',
    '    at clockModuleSource (file:///HOME/profiles/web/node_modules/@local/dsh-extended-schedules/runtime-v030/clock-loader.js:76:56)',
    '    at file:///HOME/profiles/web/#extended-schedule-clock',
    'extended-schedules (@local/dsh-extended-schedules): pending (waiting for service: schedule)',
    'Host listening on http://127.0.0.1:8900',
  ].join('\n')
  const r = inactiveEntries(live)
  assert(r.warnings === 1 && r.entries.length === 2, 'live log: two entries')
  assert(r.entries[0].id === 'extended-schedule-clock' && /Unsupported installed dependency artifact/.test(r.entries[0].detail), 'live log: clock failure')
  assert(r.entries[1].id === 'extended-schedules' && /^pending/.test(r.entries[1].detail), 'live log: pending dependant')
  assert(inactiveEntries('dsh: warning: 1 entry did not activate\nboard (dsh-board): Error: boom\n').entries.length === 1, 'singular form')
  assert(inactiveEntries('dsh: warning: 2 entries did not activate\nboard (dsh-board): Error: boom\n').entries.length === 2, 'short count still fails')
  assert(inactiveEntries('dsh: startup failed: 1 required plugin did not activate\n').startup, 'startup failure')
  const clean = inactiveEntries('Host listening on http://127.0.0.1:8900\n[W] plugin did activate late\n')
  assert(clean.entries.length === 0 && clean.warnings === 0 && !clean.startup, 'clean log')
  console.log('self-test PASS: inactive entries, a pending dependant, a short count and a startup failure are caught; a clean log passes')
}

const args = process.argv.slice(2)
if (args[0] === '--self-test') selfTest()
else if (args.length === 0) { console.error('usage: activation-gate.mjs <host.log>... | --self-test'); process.exit(2) }
else {
  let failed = false
  for (const file of args) {
    const { entries, startup } = inactiveEntries(readFileSync(file, 'utf8'))
    if (entries.length === 0 && !startup) { console.log(`   activation: every entry activated (${file})`); continue }
    failed = true
    console.error(`FAIL: ${file}: ${startup ? 'a required plugin did not activate; ' : ''}${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} did not activate`)
    for (const e of entries) console.error(`   ${e.id} (${e.name}): ${e.detail}`)
  }
  process.exit(failed ? 1 : 0)
}
