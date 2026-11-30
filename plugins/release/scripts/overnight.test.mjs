// An overnight run never stalls (norms.md [overnight], 30 Nov 2026): the run's
// record, Pollux's keep-awake and the progress the watcher reads.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import {
  activeRuns, keepAwake, lastRefusal, liveTimer, markDone, parseEntries, projectDirName, readRuns, repoRoot, repoSessions, RUN_HOURS, startRun, titleOf, verdict,
} from './overnight.mjs'

const MIN = 60_000
const NOW = Date.parse('2026-11-30T03:00:00Z')
const iso = (t) => new Date(t).toISOString()
const home = () => mkdtempSync(join(tmpdir(), 'night-'))

const sleepCall = (at, secs) => ({ type: 'assistant', timestamp: iso(at), message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `sleep ${secs}`, run_in_background: true } }] } })
const refusal = (at, text) => ({ type: 'user', timestamp: iso(at), message: { content: [{ type: 'tool_result', content: text }] } })
const title = (t) => ({ type: 'custom-title', customTitle: t })

test('a worktree belongs to its checkout, and Claude Code names its folder', () => {
  assert.equal(repoRoot('/Users/a/Desktop/Burrow/.claude/worktrees/v2-3-3f1956'), '/Users/a/Desktop/Burrow')
  assert.equal(repoRoot('/Users/a/Desktop/Burrow/'), '/Users/a/Desktop/Burrow')
  assert.equal(projectDirName('/Users/a/Desktop/Burrow/.claude/worktrees/v2-3'), '-Users-a-Desktop-Burrow--claude-worktrees-v2-3')
})

test('a run is recorded on his word, active for a day, and ends at --done', () => {
  const h = home()
  startRun({ home: h, sessionId: 'inception', transcriptPath: '/t.jsonl', cwd: '/r/Burrow', now: NOW, why: 'run it overnight' })
  startRun({ home: h, sessionId: 'other', cwd: '/r/Pelion', now: NOW })
  assert.equal(activeRuns(readRuns(h), NOW + MIN).length, 2)
  assert.equal(activeRuns(readRuns(h), NOW + RUN_HOURS * 60 * MIN + 1).length, 0) // a day at most
  assert.equal(markDone({ home: h, repo: '/r/Burrow/.claude/worktrees/x', now: NOW + MIN }), 1)
  const left = activeRuns(readRuns(h), NOW + 2 * MIN)
  assert.deepEqual(left.map((r) => r.repo), ['/r/Pelion'])
})

test('Pollux is kept awake with caffeinate, on macOS only', () => {
  const calls = []
  const run = (cmd, args) => (calls.push([cmd, ...args]), { unref() {} })
  const saved = process.env.WOLFPACK_NO_CAFFEINATE
  delete process.env.WOLFPACK_NO_CAFFEINATE
  try {
    assert.equal(keepAwake(1800, { run, os: 'darwin' }), true)
    assert.equal(keepAwake(1800, { run, os: 'linux' }), false)
  } finally {
    if (saved !== undefined) process.env.WOLFPACK_NO_CAFFEINATE = saved
  }
  assert.deepEqual(calls, [['caffeinate', '-i', '-m', '-t', '1800']])
})

test('a live timer is a background sleep or a wakeup that has not fired', () => {
  assert.equal(liveTimer([sleepCall(NOW - 5 * MIN, 1200)], NOW), NOW + 15 * MIN)
  assert.equal(liveTimer([sleepCall(NOW - 25 * MIN, 1200)], NOW), null)
  const fg = { ...sleepCall(NOW, 1200) }
  fg.message = { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'sleep 1200' } }] }
  assert.equal(liveTimer([fg], NOW), null) // a foreground sleep wakes nobody
  const wake = { type: 'assistant', timestamp: iso(NOW), message: { content: [{ type: 'tool_use', name: 'ScheduleWakeup', input: { delaySeconds: 600 } }] } }
  assert.equal(liveTimer([wake], NOW + MIN), NOW + 10 * MIN)
})

test('the newest refusal is found: the daily window, a guard, a rejected call', () => {
  const r = lastRefusal([refusal(NOW - 30 * MIN, 'User rejected tool use'), refusal(NOW - 10 * MIN, "Daily budget reached: window 2/7 ... Finish what's running")])
  assert.equal(r.at, NOW - 10 * MIN)
  assert.match(r.text, /Daily budget reached/)
  assert.equal(lastRefusal([refusal(NOW, 'ok, 3 files')]), null)
})

test('the verdict reads facts: ok, parked, silent, done, none', () => {
  const run = { startedAt: iso(NOW - 3 * 60 * MIN) }
  const s = (t, lastWrite, entries = []) => ({ file: `/p/${t}.jsonl`, sessionId: t, lastWrite, entries: [title(t), ...entries] })
  const release = 'burrow · release · 2.3'
  assert.equal(verdict({ run, sessions: [s(release, NOW - MIN, [sleepCall(NOW - MIN, 1200)])], title: 'release · 2.3', now: NOW }).verdict, 'ok')
  assert.equal(verdict({ run, sessions: [s(release, NOW - 8 * MIN)], title: 'release · 2.3', now: NOW }).verdict, 'parked')
  const silent = verdict({ run, sessions: [s(release, NOW - 25 * MIN, [refusal(NOW - 25 * MIN, 'Daily budget reached'), sleepCall(NOW - 2 * MIN, 1200)])], title: 'release · 2.3', now: NOW })
  assert.equal(silent.verdict, 'silent')
  assert.match(silent.why, /last on a refusal/)
  assert.equal(verdict({ run: { ...run, done: iso(NOW) }, sessions: [], now: NOW }).verdict, 'done')
  assert.equal(verdict({ run, sessions: [s('burrow · fix · other', NOW)], title: 'release · 2.3', now: NOW }).verdict, 'none')
})

test('a hand-off to a (cont.) session is followed, and the watcher never reads itself', () => {
  const run = { startedAt: iso(NOW - 3 * 60 * MIN) }
  const sessions = [
    { file: '/p/g.jsonl', sessionId: 'g', lastWrite: NOW, entries: [title('burrow · watch · release · 2.3')] },
    { file: '/p/c.jsonl', sessionId: 'c', lastWrite: NOW - MIN, entries: [title('burrow · release · 2.3 (cont.)'), sleepCall(NOW - MIN, 1200)] },
    { file: '/p/r.jsonl', sessionId: 'r', lastWrite: NOW - 90 * MIN, entries: [title('burrow · release · 2.3')] },
  ]
  const v = verdict({ run, sessions, title: 'release · 2.3', now: NOW })
  assert.equal(v.sessionId, 'c')
  assert.equal(v.followed, true)
  assert.equal(v.verdict, 'ok')
})

test("the repo's sessions span its checkout and its worktrees, agents' writes count", () => {
  const h = home()
  const root = join(h, '.claude', 'projects')
  const main = join(root, projectDirName('/r/Burrow'))
  const wt = join(root, `${projectDirName('/r/Burrow')}--claude-worktrees-v2-3`)
  const other = join(root, projectDirName('/r/BurrowX'))
  for (const d of [main, wt, other, join(wt, 'b', 'subagents')]) mkdirSync(d, { recursive: true })
  const at = (f, t) => (writeFileSync(f, `${JSON.stringify(title(f))}\n`), utimesSync(f, t / 1000, t / 1000))
  at(join(main, 'a.jsonl'), NOW - 60 * MIN)
  at(join(wt, 'b.jsonl'), NOW - 50 * MIN)
  at(join(wt, 'b', 'subagents', 'agent-1.jsonl'), NOW - 2 * MIN) // the builder is writing
  at(join(other, 'x.jsonl'), NOW)
  const found = repoSessions({ home: h, repo: '/r/Burrow/.claude/worktrees/v2-3', since: NOW - 120 * MIN })
  assert.deepEqual(found.map((s) => s.sessionId), ['b', 'a'])
  assert.equal(Math.round(found[0].lastWrite / 1000), Math.round((NOW - 2 * MIN) / 1000))
  assert.equal(titleOf(parseEntries(`${JSON.stringify(title('t1'))}\n${JSON.stringify(title('t2'))}`)), 't2')
})
