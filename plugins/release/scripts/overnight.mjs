#!/usr/bin/env node
// An overnight run never stalls (norms.md, `[overnight]`; Burrow V2.3, 30 Nov
// 2026). Alexander, as typed: "Every second time I run something overnigth it
// stall for different reasons, don't stall overnight run NEVER. If I say run
// something overnight, it should run and finish EVERY TIME" and "An overnigth
// run always has a watching session too, put that in, and add whatever else is
// needed to make sure a session doesn't stall".
//
// The run's record, its progress and Pollux's keep-awake, shared by three users:
//   - budget-lift.mjs (UserPromptSubmit) writes the record on his overnight word,
//     with the lift and a first keep-awake;
//   - hooks/overnight-stop.mjs (Stop) holds the starter, the run and the watcher
//     to a live watchdog timer and renews the keep-awake on every stop;
//   - the watcher session (skills/ghost) reads `--status` every ~20 minutes.
//
// Progress is read from the files, never from what a session says: the newest
// transcript among the repo's sessions whose title matches (so a "(cont.)"
// session a hand-off made is followed), its subagents' writes, its last commit,
// its last refusal, and whether a timer will wake it.
//
//   node overnight.mjs --status [--repo <root>] [--title <words>]   verdicts (JSON lines), renews the keep-awake
//   node overnight.mjs --done [--repo <root>]                     the run is finished: its record ends

import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const MIN = 60_000
const H = 60 * MIN
export const RUN_HOURS = 24 // an overnight run's record and lift: to the next evening at most
export const SILENT_MS = 20 * MIN // [watchdog]: a run silent this long is stalled
export const PARKED_MS = 5 * MIN // no timer and no write this long: nothing will wake it
export const TAIL_BYTES = 2 * 1024 * 1024

// ---------------------------------------------------------------- records

export const runsDir = (home = homedir()) => join(home, '.claude', 'overnight')
const recordFile = (home, sessionId) => join(runsDir(home), `${String(sessionId).replace(/[^\w-]/g, '_')}.json`)

/** The repo a folder belongs to: a worktree under `.claude/worktrees/` belongs to its checkout. */
export function repoRoot(cwd) {
  const s = String(cwd || '')
  const i = s.indexOf('/.claude/worktrees/')
  return i >= 0 ? s.slice(0, i) : s.replace(/\/+$/, '')
}

/** Claude Code's folder name under ~/.claude/projects for a path. */
export const projectDirName = (path) => String(path).replace(/[^A-Za-z0-9]/g, '-')

/** A new run on his word: the record the Stop hook and the watcher read. */
export function startRun({ home = homedir(), sessionId, transcriptPath, cwd, now = Date.now(), why = '' }) {
  const rec = { sessionId, transcriptPath, cwd, repo: repoRoot(cwd), startedAt: new Date(now).toISOString(), until: new Date(now + RUN_HOURS * H).toISOString(), why, done: null }
  mkdirSync(runsDir(home), { recursive: true })
  writeFileSync(recordFile(home, sessionId), `${JSON.stringify(rec, null, 2)}\n`)
  return rec
}

export function readRuns(home = homedir()) {
  let names = []
  try { names = readdirSync(runsDir(home)).filter((n) => n.endsWith('.json')) } catch { return [] }
  const out = []
  for (const n of names) {
    try { out.push(JSON.parse(readFileSync(join(runsDir(home), n), 'utf8'))) } catch { /* a half-written record */ }
  }
  return out
}

/** Runs not done and not past their `until`. */
export const activeRuns = (runs, now = Date.now()) => runs.filter((r) => !r.done && Date.parse(r.until) > now)

/** Ends the matching active runs (all of them when no repo is named); returns how many. */
export function markDone({ home = homedir(), repo, now = Date.now() } = {}) {
  let n = 0
  for (const r of activeRuns(readRuns(home), now)) {
    if (repo && r.repo !== repoRoot(repo)) continue
    r.done = new Date(now).toISOString()
    writeFileSync(recordFile(home, r.sessionId), `${JSON.stringify(r, null, 2)}\n`)
    n++
  }
  return n
}

/** Keeps Pollux from idle sleep for `seconds` (caffeinate -i -m), detached; macOS only, best effort. */
export function keepAwake(seconds, { run = spawn, os = platform() } = {}) {
  if (os !== 'darwin' || process.env.WOLFPACK_NO_CAFFEINATE) return false // tests set it
  try {
    run('caffeinate', ['-i', '-m', '-t', String(Math.round(seconds))], { detached: true, stdio: 'ignore' }).unref()
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- transcripts

export function readTail(file, bytes = TAIL_BYTES) {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const len = Math.min(size, bytes)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    return buf.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

export function parseEntries(text) {
  const out = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line) continue
    try { out.push(JSON.parse(line)) } catch { /* a cut or half-written line */ }
  }
  return out
}

const blocks = (e) => (Array.isArray(e?.message?.content) ? e.message.content : [])

/**
 * The time a timer this session started will wake it, or null: a background
 * `sleep N` (the [watchdog]) or a ScheduleWakeup, still running at `now`.
 */
export function liveTimer(entries, now) {
  let until = null
  for (const e of entries) {
    if (e?.type !== 'assistant') continue
    const at = Date.parse(e.timestamp)
    if (!Number.isFinite(at)) continue
    for (const b of blocks(e)) {
      if (b?.type !== 'tool_use') continue
      let secs = null
      if (b.name === 'Bash' && b.input?.run_in_background) {
        const m = /(?:^|[;&|\s])sleep\s+(\d+)\b/.exec(String(b.input.command ?? ''))
        if (m) secs = Number(m[1])
      } else if (b.name === 'ScheduleWakeup' && Number.isFinite(Number(b.input?.delaySeconds))) {
        secs = Number(b.input.delaySeconds)
      }
      if (secs != null && at + secs * 1000 > now) until = Math.max(until ?? 0, at + secs * 1000)
    }
  }
  return until
}

// What a stalled run sits on: a refused call, a guard, the daily window.
const REFUSAL = /User rejected tool use|Daily budget reached|Daily budget stepped down|need a human to approve|hook error|permission (?:was )?denied|can't prompt|requires approval/i

/** The newest refusal in the entries: { at, text } or null. */
export function lastRefusal(entries) {
  let hit = null
  for (const e of entries) {
    const at = Date.parse(e?.timestamp)
    const texts = []
    for (const b of blocks(e)) {
      if (b?.type === 'tool_result') texts.push(typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? ''))
    }
    if (e?.type === 'attachment' && e.attachment) texts.push(JSON.stringify(e.attachment))
    for (const t of texts) {
      const m = REFUSAL.exec(t)
      if (m && Number.isFinite(at)) hit = { at, text: t.slice(Math.max(0, m.index - 40), m.index + 160).replace(/\s+/g, ' ') }
    }
  }
  return hit
}

/** The newest `customTitle` in the entries, or ''. */
export function titleOf(entries) {
  let t = ''
  for (const e of entries) if (e?.type === 'custom-title' && typeof e.customTitle === 'string') t = e.customTitle
  return t
}

/** The session's newest write: its transcript or any of its subagents'. */
function lastWriteOf(file) {
  let t = statSync(file).mtimeMs
  const subs = join(file.replace(/\.jsonl$/, ''), 'subagents')
  try {
    for (const n of readdirSync(subs)) t = Math.max(t, statSync(join(subs, n)).mtimeMs)
  } catch { /* no agents */ }
  return t
}

/**
 * The repo's sessions written since `since`, newest first: { file, sessionId, lastWrite }.
 * A worktree's sessions live in folders named after the checkout plus `--claude-worktrees-…`.
 */
export function repoSessions({ home = homedir(), repo, since = 0 }) {
  const base = projectDirName(repoRoot(repo))
  const root = join(home, '.claude', 'projects')
  let dirs = []
  try { dirs = readdirSync(root).filter((d) => d === base || d.startsWith(`${base}--claude-worktrees-`)) } catch { return [] }
  const out = []
  for (const d of dirs) {
    let names = []
    try { names = readdirSync(join(root, d)).filter((n) => n.endsWith('.jsonl')) } catch { continue }
    for (const n of names) {
      const file = join(root, d, n)
      try {
        const lastWrite = lastWriteOf(file)
        if (lastWrite >= since) out.push({ file, sessionId: n.slice(0, -6), lastWrite })
      } catch { /* gone */ }
    }
  }
  return out.sort((a, b) => b.lastWrite - a.lastWrite)
}

function lastCommitAt(cwd, run = spawnSync) {
  if (!cwd || !existsSync(cwd)) return null
  try {
    const r = run('git', ['-C', cwd, 'log', '-1', '--format=%ct'], { encoding: 'utf8', timeout: 5000 })
    const s = Number(String(r.stdout).trim())
    return Number.isFinite(s) && s > 0 ? s * 1000 : null
  } catch {
    return null
  }
}

/**
 * Where the run stands, from facts. `sessions`: [{ file, sessionId, lastWrite,
 * entries }] newest first; `title`: words its title holds ("release · 2.3"), so
 * a "(cont.)" session counts and the watcher's own doesn't.
 * Verdicts: ok, parked (no timer will wake it), silent (nothing written for
 * SILENT_MS), done, none (no session found).
 */
export function verdict({ run, sessions, title = '', now, commitAt = null }) {
  if (run?.done) return { verdict: 'done', why: `marked done ${run.done}` }
  const want = title.toLowerCase()
  const match = sessions.find((s) => {
    const t = titleOf(s.entries).toLowerCase()
    if (/\bghost\b|· watch\b/.test(t)) return false // the watcher itself
    return want ? t.includes(want) : true
  })
  if (!match) return { verdict: 'none', why: want ? `no session titled "${title}" written since the run began` : 'no session written since the run began' }
  const t = titleOf(match.entries)
  const timer = liveTimer(match.entries, now)
  const refusal = lastRefusal(match.entries)
  const quiet = now - match.lastWrite
  const facts = {
    session: t || match.sessionId,
    sessionId: match.sessionId,
    transcript: match.file,
    lastWrite: new Date(match.lastWrite).toISOString(),
    minutesQuiet: Math.round(quiet / MIN),
    lastCommit: commitAt ? new Date(commitAt).toISOString() : null,
    timerUntil: timer ? new Date(timer).toISOString() : null,
    lastRefusal: refusal && { at: new Date(refusal.at).toISOString(), text: refusal.text },
    followed: /\(cont\.?\)/i.test(t),
  }
  if (quiet >= SILENT_MS) return { verdict: 'silent', why: `nothing written for ${facts.minutesQuiet} minutes${refusal && refusal.at >= match.lastWrite - MIN ? ', last on a refusal' : ''}`, ...facts }
  if (!timer && quiet >= PARKED_MS) return { verdict: 'parked', why: `turn ended ${facts.minutesQuiet} minutes ago with no timer to wake it`, ...facts }
  return { verdict: 'ok', why: 'writing', ...facts }
}

// ---------------------------------------------------------------- cli

function arg(args, name) {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

function main() {
  const args = process.argv.slice(2)
  const now = Date.now()
  const repo = arg(args, '--repo')
  if (args[0] === '--done') {
    const n = markDone({ repo, now })
    console.log(n ? `overnight: ${n} run(s) marked done` : 'overnight: no active run to end')
    return
  }
  if (args[0] === '--status') {
    const runs = activeRuns(readRuns(), now).filter((r) => !repo || r.repo === repoRoot(repo))
    const targets = runs.length ? runs : repo ? [{ repo: repoRoot(repo), startedAt: new Date(now - RUN_HOURS * H).toISOString() }] : []
    if (!targets.length) {
      console.log('overnight: no active run')
      return
    }
    if (runs.length) keepAwake(30 * 60) // renewed on every watch
    for (const run of targets) {
      const sessions = repoSessions({ repo: run.repo, since: Date.parse(run.startedAt) }).slice(0, 12)
      for (const s of sessions) {
        try { s.entries = parseEntries(readTail(s.file)) } catch { s.entries = [] }
      }
      const cwdOf = (s) => s?.entries.findLast?.((e) => typeof e?.cwd === 'string')?.cwd
      const v = verdict({ run, sessions, title: arg(args, '--title') ?? '', now })
      const match = sessions.find((s) => s.sessionId === v.sessionId)
      if (v.sessionId) v.lastCommit = (() => { const c = lastCommitAt(cwdOf(match)); return c ? new Date(c).toISOString() : null })()
      console.log(JSON.stringify({ repo: run.repo, startedAt: run.startedAt, ...v }))
    }
    return
  }
  console.log('usage: overnight.mjs --status [--repo <root>] [--title <words>] | --done [--repo <root>]')
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main()
