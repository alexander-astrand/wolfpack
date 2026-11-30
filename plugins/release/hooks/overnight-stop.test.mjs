// The overnight watchdog is binding (norms.md [overnight], 30 Nov 2026): while
// a run is active, its starter, the run and the watcher end a turn only on a
// live timer.
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { decide, roleIn } from './overnight-stop.mjs'

process.env.WOLFPACK_NO_CAFFEINATE = '1'
const MIN = 60_000
const NOW = Date.parse('2026-11-30T03:00:00Z')
const iso = (t) => new Date(t).toISOString()
const RUN = { sessionId: 'inception', cwd: '/r/Burrow', repo: '/r/Burrow', startedAt: iso(NOW - 60 * MIN), until: iso(NOW + 20 * 60 * MIN), done: null }

const said = (text) => ({ type: 'assistant', timestamp: iso(NOW - MIN), message: { content: [{ type: 'text', text }] } })
const tool = (name, input, at = NOW - MIN) => ({ type: 'assistant', timestamp: iso(at), message: { content: [{ type: 'tool_use', name, input }] } })
const stop = (input, entries, runs = [RUN]) => decide({ transcript_path: '/x', ...input }, { runs, entries, now: NOW, noKeepAwake: true })

test('the starter cannot end a turn with no timer while the run goes', () => {
  const r = stop({ session_id: 'inception', cwd: '/r/Burrow' }, [said('Release started.')])
  assert.equal(r.decision, 'block')
  assert.match(r.reason, /sleep 1200/)
  assert.match(r.reason, /overnight\.mjs --status --repo \/r\/Burrow/)
  assert.match(r.reason, /\[overnight\]/)
})

test('a live timer, the end of the run, or a second stop lets the turn end', () => {
  assert.equal(stop({ session_id: 'inception', cwd: '/r/Burrow' }, [tool('Bash', { command: 'sleep 1200', run_in_background: true })]), null)
  assert.equal(stop({ session_id: 'inception', cwd: '/r/Burrow' }, [said('Draft PR up.\n\nNext: nothing, done.')]), null)
  assert.equal(stop({ session_id: 'inception', cwd: '/r/Burrow', stop_hook_active: true }, [said('x')]), null)
  assert.equal(stop({ session_id: 'inception', cwd: '/r/Burrow' }, [said('x')], [{ ...RUN, done: iso(NOW) }]), null)
  assert.equal(stop({ session_id: 'inception', cwd: '/r/Burrow' }, [said('x')], [{ ...RUN, until: iso(NOW - MIN) }]), null)
})

test('the run and the watcher are held too; other sessions are not', () => {
  const nightWatch = { type: 'user', message: { content: '<command-name>/night-watch</command-name>\n<command-args>2.3</command-args>' } }
  assert.equal(roleIn(RUN, { session_id: 'r', cwd: '/r/Burrow/.claude/worktrees/v2-3' }, [nightWatch]), 'run')
  assert.equal(roleIn(RUN, { session_id: 'g', cwd: '/r/Burrow' }, [tool('Skill', { skill: 'ghost' })]), 'watcher')
  assert.equal(roleIn(RUN, { session_id: 'z', cwd: '/r/Burrow' }, [said('fixing a typo')]), null)
  assert.equal(roleIn(RUN, { session_id: 'z', cwd: '/r/Pelion' }, [nightWatch]), null)
  assert.equal(stop({ session_id: 'g', cwd: '/r/Burrow' }, [tool('Skill', { skill: 'ghost' })]).decision, 'block')
  assert.equal(stop({ session_id: 'z', cwd: '/r/Burrow' }, [said('fixing a typo')]), null)
  assert.equal(stop({ session_id: 'inception', cwd: '/r/Burrow' }, [said('x')], []), null) // no run, no rule
})
