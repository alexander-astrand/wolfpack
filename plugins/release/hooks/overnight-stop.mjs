#!/usr/bin/env node
// The overnight watchdog, held by a hook (norms.md `[overnight]`, Burrow V2.3,
// 30 Nov 2026). The kit's `[watchdog]` was words in night-watch, ill-be-back and
// norms.md: "never end a turn without a background sleep while anything runs".
// Overnight runs still stalled with no timer set (Burrow V0.9, V1.12, V1.16).
// This Stop hook makes it binding while an overnight run is active (a record in
// ~/.claude/overnight/, written by budget-lift.mjs on his word):
//   - the session he gave the word in (the starter),
//   - a run session in the same repo (night-watch or captain-call),
//   - the watcher (the ghost skill),
// each ends a turn only with a live timer: a background `sleep N` or a
// ScheduleWakeup that hasn't fired. Otherwise the stop is sent back once with
// the steps. It also renews Pollux's keep-awake on every stop while a run is
// active. Never loops (`stop_hook_active` passes), and a session that ends on
// `Next: nothing, done.` or after `overnight.mjs --done` passes. Fails open.

import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { activeRuns, keepAwake, liveTimer, parseEntries, readRuns, readTail, repoRoot } from '../scripts/overnight.mjs'

const STATUS = 'node ~/wolfpack-live/plugins/release/scripts/overnight.mjs'

/** This session's part in a run: 'starter', 'watcher', 'run', or null. */
export function roleIn(run, input, entries) {
  if (run.sessionId && run.sessionId === input.session_id) return 'starter'
  if (repoRoot(input.cwd) !== run.repo) return null
  let role = null
  for (const e of entries) {
    const text = JSON.stringify(e?.message?.content ?? '')
    if (/"name":"Skill"[^}]*"skill":"(?:release:)?ghost"|ghost skill/.test(text)) return 'watcher'
    if (/"name":"Skill"[^}]*"skill":"(?:release:)?(?:night-watch|captain-call)"|<command-name>\/(?:release:)?(?:night-watch|captain-call)</.test(text)) role = 'run'
  }
  return role
}

/** True when the session has said it is finished: the kit's last line, or the run's record ended. */
function finished(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e?.type !== 'assistant') continue
    const text = JSON.stringify(e.message?.content ?? '')
    if (/overnight\.mjs --done/.test(text) || /Next: nothing, done\./.test(text)) return true
    if (/"type":"text"/.test(text)) return false // the newest text reply decides
  }
  return false
}

/**
 * @param {object} input  the Stop hook's stdin JSON
 * @param {{ runs?: object[], entries?: object[], now?: number }} [env]
 * @returns {{ decision: 'block', reason: string } | null}
 */
export function decide(input, env = {}) {
  if (!input || input.stop_hook_active) return null
  const now = env.now ?? Date.now()
  const runs = activeRuns(env.runs ?? readRuns(), now)
  if (!runs.length) return null
  if (!env.noKeepAwake) keepAwake(40 * 60) // renewed on every stop while a run is active
  let entries = env.entries
  if (!entries) {
    try { entries = parseEntries(readTail(input.transcript_path)) } catch { return null }
  }
  for (const run of runs) {
    const role = roleIn(run, input, entries)
    if (!role) continue
    if (liveTimer(entries, now) || finished(entries)) return null
    const who = { starter: 'You started it on his word', run: 'You are the run', watcher: 'You are its watcher' }[role]
    return {
      decision: 'block',
      reason: `An overnight run is going (since ${run.startedAt}, ${run.repo}). ${who}, and an overnight run never stalls (norms.md, [overnight]): don't end this turn without a watchdog. Start \`sleep 1200\` with run_in_background: true now. Before that, check the run's real progress with \`${STATUS} --status --repo ${run.repo}\` and unstick anything silent or parked (message it his standing words, a fresh agent of the same role, or the step yourself by a route with no prompt). Only when the draft PR is up and the run has reported done: \`${STATUS} --done --repo ${run.repo}\`, then end on \`Next: nothing, done.\` or the run's next step.`,
    }
  }
  return null
}

async function main() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let result = null
  try {
    result = decide(JSON.parse(raw))
  } catch {
    return // fail open
  }
  if (result) process.stdout.write(JSON.stringify(result))
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main()
