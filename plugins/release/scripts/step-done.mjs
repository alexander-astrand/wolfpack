#!/usr/bin/env node
// The navigator's bookkeeping after a step, in one call (kit 1.8, council H4,
// Features 1 and 3). After each builder returned, `captain-call` ran Skyler's
// timeline, added a budget row to the PR, copied the cheaper line under
// "Notes for review", ticked a box: four or five calls on a 300k+ context,
// 10 to 20 % of a navigator's tokens per release. This does them as one.
//
// Usage: node step-done.mjs <agent> --step "<label>" --budget <N>M --session <transcript id>
//          [--pr <n>] [--cheaper "<line>"] [--tag order|route|rule|drop]
//          [--tick "<box id>" ...] [--plan <plan file>] [--dir <transcript dir>]
//          [--hank-log <file>] [--log] [--dry]
//
// --log (with --plan) also appends the same clock-stamped line to the build
// log beside the plan (`<plan>-build.md`), so its lines are never typed.
//
// 1. Reads the agent's used tokens and whether Hank stopped it from Skyler
//    (usage.mjs's budgetRows, imported, so the numbers are the ones Hank and
//    the PR's Usage section use). The agent is its name or an agent id
//    prefix; with several spawns of one name, the latest.
// 2. Appends one row (last, once step 3's PR edit went through) to the steps file beside the plan: `<plan>-steps.tsv`
//    (V2.3.md -> V2.3-steps.tsv). Beside the plan because the notes file
//    already lives there and c-3po and future-ted know the folder; TSV because
//    a row is one append with no parsing, and `column -t` or a spreadsheet
//    reads it. c-3po's Budget table and future-ted read this file, not twelve
//    navigator turns.
// 3. With --pr, ONE body edit: the budget table row, the cheaper line under
//    "Notes for review" with its tag, every --tick box ticked, and the cost line
//    `Spent: N of M expected (P %)` refreshed (M from the plan's
//    `Expected: ≈ NM` headline, N the session's total). Two lanes ticking
//    the same body lost a tick (council M11), so the body is re-read right
//    before the write and the edit redone once if it changed under us.
//    --tick may be given several times (Burrow V2.6 lost 28 ticks when only
//    the last one counted). Each names one box: a box whose text starts with
//    it as a word (the box id, "D2") wins over one that only holds it
//    somewhere; a tick that still hits two or more boxes ticks none of them
//    and prints them, so the next call names the right one (Burrow V2.8).
// --dry prints the steps row and the new body instead of writing either.
// 4. Past 1.3x the plan's Expected, after the writes it prints a `STOP:` line
//    and exits 1 (council F5); under away mode (`<plan>.away.md` exists) the
//    line says park instead of ask. With --dry it prints the line and exits 0.

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseExpected } from '../../core/scripts/plan-check.mjs'
import { budgetRows, budgetTableMarkdown, hankBudgets, projectDir, readEntries, resolveSession, tallyEntries, totalTokens } from './usage.mjs'

export const TAGS = ['order', 'route', 'rule', 'drop']
export const STEPS_HEADER = ['when', 'agent', 'step', 'budget', 'used', 'stopped', 'tag', 'cheaper']
const BUDGET_HEADER = '| Agent | Step | Budget | Used | Stopped by Hank |'

const fmtM = (t) => `${(t / 1e6).toFixed(1)}M`

// "15M", "15", "800k" -> tokens; null when it doesn't parse.
export function parseBudgetArg(s) {
  const m = /^\s*([\d.]+)\s*([mk])?\s*$/i.exec(String(s ?? ''))
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || n <= 0) return null
  return (m[2]?.toLowerCase() === 'k' ? 1e3 : 1e6) * n
}

// The plan's headline `Expected: ≈ 260M` -> tokens: core's plan-check parser, so
// the cost line and /inception's item 2 read the same line the same way.
export { parseExpected }

export function stepsFileFor(plan) {
  return join(dirname(plan), `${basename(plan).replace(/\.md$/, '')}-steps.tsv`)
}

// The latest spawn whose name or agent id matches.
export function pickRow(rows, agent) {
  const hits = rows.filter((r) => r.agent === agent || (agent.length >= 6 && String(r.agentId).startsWith(agent)))
  return hits.length ? hits[hits.length - 1] : null
}

// The session's whole total (navigator plus agents), counted as usage.mjs's
// main does: one seen set across files, so a forked copy counts once.
export function sessionTotal(baseDir, sessionId) {
  const { mainFile, subDir, subFiles } = resolveSession(baseDir, sessionId)
  const seen = new Set()
  let sum = 0
  for (const f of [mainFile, ...subFiles.map((s) => join(subDir, s))]) {
    for (const b of tallyEntries(readEntries(f, seen)).values()) sum += totalTokens(b)
  }
  return sum
}

const clean = (s) => String(s ?? '').replace(/[\t\r\n]+/g, ' ').trim()

export function stepsLine({ when, agent, step, budget, used, stopped, tag, cheaper }) {
  return [when, agent, step, budget ? fmtM(budget) : '', fmtM(used), stopped ? 'yes' : 'no', tag ?? '', cheaper ?? ''].map(clean).join('\t')
}

export function appendSteps(file, line) {
  const head = existsSync(file) ? '' : `${STEPS_HEADER.join('\t')}\n`
  appendFileSync(file, `${head}${line}\n`)
}

export function buildFileFor(plan) {
  return join(dirname(plan), `${basename(plan).replace(/\.md$/, '')}-build.md`)
}

// The build log's line, stamped from the clock like the steps row (never typed): `- 08:33Z agent: step, 1.0M of 12.0M. ...`.
export function buildLogLine({ now, agent, step, budget, used, stopped, tag, cheaper }) {
  const at = `${now.toISOString().slice(11, 16)}Z`
  const spend = `${fmtM(used)} of ${budget ? fmtM(budget) : 'no budget'}${stopped ? ', stopped by Hank' : ''}`
  const note = cheaper ? ` Cheaper next time (${tag}): ${clean(cheaper)}` : ''
  return `- ${at} ${clean(agent)}: ${clean(step)}, ${spend}.${note}`
}

export function costLine(spent, expected) {
  return `Spent: ${fmtM(spent)} of ${fmtM(expected)} expected (${Math.round((spent / expected) * 100)} %)`
}

// Council F5: a release past 1.3x its expected spend must stop spawning. The
// away marker is the file /night-watch writes beside the plan: `<plan>.away.md`.
export const STOP_RATIO = 1.3

export function awayFileFor(plan) {
  return join(dirname(plan), `${basename(plan).replace(/\.md$/, '')}.away.md`)
}

// The stop line, or null while the spend is at or under 1.3x the expected.
export function stopLine(spent, expected, away = false) {
  if (!expected || spent <= expected * STOP_RATIO) return null
  const head = `STOP: ${fmtM(spent)} is past ${STOP_RATIO}x the ${Math.round(expected / 1e6)}M expected (${Math.round((spent / expected) * 100)} %)`
  return away ? `${head}: finish this step, no new spawn, park what is left under "Waiting on Alexander".` : `${head}: finish this step, no new spawn, ask Alexander.`
}

// Where a new section goes: before the Claude Code footer when there is one.
function insertSection(lines, section) {
  const foot = lines.findIndex((l) => /^🤖 Generated with/.test(l))
  const at = foot === -1 ? lines.length : foot
  const block = ['', ...section, '']
  lines.splice(at, 0, ...block)
}

// The end of the section a heading starts: the next heading of any level, or the end.
function sectionEnd(lines, from) {
  let i = from + 1
  while (i < lines.length && !/^#{1,6}\s/.test(lines[i]) && !/^🤖 Generated with/.test(lines[i])) i++
  // back over trailing blank lines, so the insert sits right after the content
  while (i - 1 > from && lines[i - 1].trim() === '') i--
  return i
}

// The PR's checkboxes one --tick names, as [line, index] pairs. A box whose
// text starts with the tick as a whole word (`- [ ] D2 (T22): ...`, bold or
// code marks allowed) wins; only when none does, any box holding the text.
export function findBoxes(lines, tick) {
  const boxes = lines.map((l, i) => [l, i]).filter(([l]) => /^\s*- \[[ xX]\] /.test(l))
  const esc = tick.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const lead = new RegExp(`^\\s*- \\[[ xX]\\] [*\`_]*${esc}(?![\\w.-])`)
  const exact = boxes.filter(([l]) => lead.test(l))
  return exact.length ? exact : boxes.filter(([l]) => l.includes(tick))
}

/**
 * The new PR body. Pure: every change is a no-op when its input is missing.
 * Returns { body, notes } where notes says what didn't land (a box not found).
 */
export function editBody(body, { budgetRow, cheaper, tick, cost }) {
  const lines = String(body ?? '').split('\n')
  const notes = []

  if (cost) {
    const at = lines.findIndex((l) => /^Spent: .* expected \(/.test(l))
    if (at !== -1) lines[at] = cost
    else lines.unshift(cost, '')
  }

  if (budgetRow) {
    const head = lines.findIndex((l) => l.trim() === BUDGET_HEADER)
    if (head === -1) insertSection(lines, ['## Budget', '', BUDGET_HEADER, '|---|---|---|---|---|', budgetRow])
    else {
      let i = head + 1
      while (i < lines.length && lines[i].trim().startsWith('|')) i++
      lines.splice(i, 0, budgetRow)
    }
  }

  if (cheaper) {
    const head = lines.findIndex((l) => /^#{1,6}\s+Notes for review\b/i.test(l))
    if (head === -1) insertSection(lines, ['## Notes for review', '', cheaper])
    else lines.splice(sectionEnd(lines, head), 0, cheaper)
  }

  // tick: one box text or a list of them (several --tick in one call).
  for (const t of [tick ?? []].flat().filter(Boolean)) {
    const hits = findBoxes(lines, t)
    if (hits.length === 0) notes.push(`no box with "${t}"`)
    else if (hits.length > 1) notes.push(`${hits.length} boxes with "${t}", none ticked; tick one of:\n${hits.map(([l]) => `    ${l.trim()}`).join('\n')}`)
    else {
      const [l, i] = hits[0]
      lines[i] = l.replace(/- \[ \] /, '- [x] ')
    }
  }
  return { body: lines.join('\n'), notes }
}

// The real gh, as a function the tests replace: (args, input) -> stdout.
export function realGh(args, input) {
  return execFileSync('gh', args, { encoding: 'utf8', input, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
}

const readBody = (gh, pr) => JSON.parse(gh(['pr', 'view', String(pr), '--json', 'body'])).body ?? ''

/**
 * One PR body edit with the M11 guard: read, edit, re-read; when the body
 * moved under us, redo the edit on the fresh body once. A second move gives up
 * rather than write over another lane's edit.
 */
export function updatePr({ gh, pr, changes, dry = false }) {
  let before = readBody(gh, pr)
  for (let attempt = 0; attempt < 2; attempt++) {
    const { body, notes } = editBody(before, changes)
    if (dry) return { body, notes, written: false, retried: attempt > 0 }
    const now = readBody(gh, pr)
    if (now === before) {
      if (body !== before) gh(['pr', 'edit', String(pr), '--body-file', '-'], body)
      return { body, notes, written: body !== before, retried: attempt > 0 }
    }
    before = now
  }
  throw new Error(`PR #${pr}'s body changed twice while editing it; nothing written. Run step-done again.`)
}

export function parseArgs(argv) {
  const o = { agent: null, step: '', budget: null, session: null, pr: null, cheaper: null, tag: null, tick: [], plan: null, dir: null, hankLog: null, dry: false, log: false }
  const val = { '--step': 'step', '--budget': 'budget', '--session': 'session', '--pr': 'pr', '--cheaper': 'cheaper', '--tag': 'tag', '--plan': 'plan', '--dir': 'dir', '--hank-log': 'hankLog' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry') o.dry = true
    else if (a === '--log') o.log = true
    else if (a === '--tick') o.tick.push(argv[++i])
    else if (val[a]) o[val[a]] = argv[++i]
    else if (a.startsWith('--')) throw new Error(`Unknown option ${a}`)
    else if (!o.agent) o.agent = a
    else throw new Error(`Unexpected argument ${a}`)
  }
  if (!o.agent || !o.session) throw new Error('Need <agent> and --session <transcript id>')
  if (o.budget != null) {
    const b = parseBudgetArg(o.budget)
    if (b == null) throw new Error(`--budget ${o.budget}: give it as 12M`)
    o.budget = b
  }
  if (o.tag && !TAGS.includes(o.tag)) throw new Error(`--tag must be one of ${TAGS.join(', ')}`)
  if (o.cheaper && !o.tag) throw new Error('--cheaper needs its --tag (order, route, rule or drop)')
  return o
}

/** The whole run, every outside thing passed in, so a test needs no real ~/.claude or gh. */
export function run(o, { budgets, gh = realGh, now = new Date(), log = console.log } = {}) {
  const baseDir = projectDir(o.dir)
  const row = pickRow(budgetRows(baseDir, [o.session], { budgets, hankLog: o.hankLog }), o.agent)
  if (!row) throw new Error(`No spawn of "${o.agent}" in session ${o.session}`)
  const budget = o.budget ?? row.budget
  const step = o.step || row.step
  const stamp = `${now.toISOString().slice(0, 16)}Z`

  const line = stepsLine({ when: stamp, agent: row.agent, step, budget, used: row.tokens, stopped: row.stopped, tag: o.tag, cheaper: o.cheaper })
  const logLine = buildLogLine({ now, agent: row.agent, step, budget, used: row.tokens, stopped: row.stopped, tag: o.tag, cheaper: o.cheaper })
  // The steps row lands last, after the PR edit succeeded: a PR edit that
  // throws (the body moved twice) used to leave the row behind, and the rerun
  // the error asks for appended it a second time.
  const writeSteps = () => {
    if (!o.plan) return log('no --plan: no steps file, no cost line and no build log')
    const file = stepsFileFor(o.plan)
    // A mistyped --plan in a folder that isn't there: say so rather than throw after the PR edit.
    if (!existsSync(dirname(file))) return log(`warning: no folder ${dirname(file)}: steps row not written, rerun with the right --plan:\n${line}`)
    if (o.dry) log(`steps file ${file} would get:\n${line}`)
    else appendSteps(file, line)
    if (o.log) {
      if (o.dry) log(`build log ${buildFileFor(o.plan)} would get:\n${logLine}`)
      else appendFileSync(buildFileFor(o.plan), `${logLine}\n`)
    }
  }

  // The stop check reads the plan whether or not a PR is edited; it prints after the normal writes.
  let cost = null
  let stop = null
  // A wrong --plan path (R1 S4) warns and goes on: the step's row still lands, only the cost line and STOP check are skipped.
  if (o.plan && !existsSync(o.plan)) log(`warning: no plan file ${o.plan}: no cost line and no STOP check this time`)
  else if (o.plan) {
    const expected = parseExpected(readFileSync(o.plan, 'utf8'))
    if (expected) {
      const spent = sessionTotal(baseDir, o.session)
      cost = costLine(spent, expected)
      stop = stopLine(spent, expected, existsSync(awayFileFor(o.plan)))
    } else if (o.pr != null) log(`no "Expected: ≈ NM" line in ${o.plan}: cost line left as it was`)
  }
  const done = (res) => {
    if (stop) log(stop)
    return { ...res, stop }
  }

  if (o.pr == null) {
    writeSteps()
    log(`${row.agent}: ${step}, ${fmtM(row.tokens)} of ${budget ? fmtM(budget) : 'no budget'}${row.stopped ? ', stopped by Hank' : ''}`)
    return done({ row, line })
  }
  const budgetRow = budgetTableMarkdown([{ ...row, step, budget, tagged: o.budget != null || row.tagged }]).split('\n')[2]
  const cheaper = o.cheaper ? `- \`${o.tag}\` ${row.agent} (${clean(step)}): ${clean(o.cheaper)}` : null
  const res = updatePr({ gh, pr: o.pr, changes: { budgetRow, cheaper, tick: o.tick, cost }, dry: o.dry })
  writeSteps()
  if (o.dry) log(`PR #${o.pr} body would be:\n${res.body}`)
  else log(`PR #${o.pr}: ${res.written ? 'updated' : 'unchanged'}${res.retried ? ' (body moved under us, redone once)' : ''}${cost ? `; ${cost}` : ''}`)
  for (const n of res.notes) log(`note: ${n}`)
  return done({ row, line, ...res })
}

// Node runs the real file, so a symlinked path compares as its real URL.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const o = parseArgs(process.argv.slice(2))
    const res = run(o, { budgets: await hankBudgets() })
    // Past 1.3x the expected spend: exit 1 after the writes, so the navigator sees it. --dry only prints.
    if (res.stop && !o.dry) process.exit(1)
  } catch (err) {
    console.error(err.message)
    console.error('Usage: node step-done.mjs <agent> --step "<label>" --budget <N>M --session <id> [--pr <n>] [--cheaper "<line>" --tag order|route|rule|drop] [--tick "<box id>" ...] [--plan <plan file>] [--dry]')
    process.exit(1)
  }
}
