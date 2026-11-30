#!/usr/bin/env node
// The budget lift, from any session (Burrow V2.3, 30 Nov 2026). A UserPromptSubmit
// hook in the release plugin's hooks.json; every session on Pollux loads the
// plugin from ~/wolfpack-live (CLAUDE_CODE_PLUGIN_DIRS in ~/.claude/settings.json),
// so it runs in every session, whatever the project.
//
// Burrow V2.3 lost a night: at about 23:50Z Alexander typed "I'm lifting the
// budget until the weekly reset, no step down" in the inception session; it
// relayed his words to the release session, which logged them but wrote no
// override, because daily-budget.mjs's deny text said a lift counts only "in
// chat (never from a relayed message)". The 14% stop held the run from 01:30Z
// to the morning. His words, 30 Nov 2026: "Can you fix that fucking guard
// then, I'm not having sessions stalled overnigth because of some weird
// bullshit rule, for fuck sake".
//
// So the session he types the lift in writes it, with no session's judgement
// in between: this hook reads the prompt's own transcript entry and, when it
// is his typed words (`origin.kind: "human"`, `turnOrigin: "human"`, the same
// test as the /one-ring go in database/hooks/one-ring-go.mjs) and says a lift,
// writes ~/.claude/budget-override. That file is global, so the daily-window
// stop (daily-budget.mjs), the release navigator and every other session read
// it with no relay. A peer message, a session's first task from its starter
// or a routine is never his typed word, so no session can fake one; when such
// a message carries a lift, the hook tells the session to say at once to its
// sender that it wasn't applied (a relayed lift is never just logged).
//
// `until`: the end he names ("for 6 hours", "until 08:00"), else the weekly
// reset (his standing rule: a lift holds for all sessions to the reset). A
// lift never shortens one already in place; "end the lift" ends it early,
// since that is his own word too. Fails open: any error writes nothing and
// says nothing.
//
//   node budget-lift.mjs            the hook (stdin: the hook JSON)
//   node budget-lift.mjs --parse "<text>"   dry run: what the words would write

import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, normalize, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { paths, readOverride, windowAt } from './daily-budget.mjs'
import { keepAwake, RUN_HOURS, startRun } from './overnight.mjs'

const H = 3_600_000
const DAY = 24 * H
// The prompt's own entry is written a few ms before the hook runs; an older
// human entry is an earlier prompt, never this one.
export const FRESH_MS = 2 * 60_000
export const TAIL_BYTES = 2 * 1024 * 1024

// ---------------------------------------------------------------- the words

// Wrappers whose text is never his own words: the app's reminders, other
// sessions' messages and events, pasted material, quoted lines and quotes.
const WRAPPERS = [
  'system-reminder', 'cross-session-message', 'side-sessions-event', 'task-notification',
  'ci-monitor-event', 'pasted_content', 'command-message', 'local-command-stdout',
]
export function ownWords(text) {
  let s = String(text ?? '')
  for (const tag of WRAPPERS) s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'gi'), ' ')
  s = s.replace(/^\s*>.*$/gm, ' ') // a quoted line
  s = s.replace(/"[^"\n]*"|“[^”\n]*”|„[^“”\n]*[“”]/g, ' ') // his own quote of someone's words
  return s
}

// A sentence says a lift only in these shapes, so talk about "the budget lift
// guard" or "why didn't the lift work?" never writes one.
const LIFT_VERB = String.raw`(?:lift|lifting|lifted|lyft|lyfter|lyfta)`
const LIFT_SHAPES = [
  // imperative: "Lift the budget", "LIFT THE RESET", "ok lift it to the reset"
  new RegExp(String.raw`^(?:(?:ok(?:ay)?|yes|ja|please|just|go ahead and|so)[,!]?\s+)*${LIFT_VERB}\b`, 'i'),
  // first person: "I'm lifting the budget", "I've lifted the cap", "jag lyfter budgeten"
  new RegExp(String.raw`\b(?:i'?m|i am|i'?ll|i will|i'?ve|i have|we'?re|we are|jag|vi)\s+(?:now\s+|nu\s+)?${LIFT_VERB}\b`, 'i'),
  // state: "The budget is lifted across the board", "budgeten är lyft"
  new RegExp(String.raw`\b(?:budget|budgets|budgeten|cap|caps|limit|limits|window|taket)\s+(?:is|are|stays?|remains?|är)\s+(?:now\s+|still\s+|nu\s+)?${LIFT_VERB}\b`, 'i'),
  // a request: "can you lift the budget", "you can lift the cap"
  new RegExp(String.raw`\b(?:can|could|would|will)\s+you\s+(?:please\s+)?lift\b|\b(?:you can|you may|feel free to)\s+lift\b`, 'i'),
  // "budget lifted until the reset", "keep the budget lifted"
  new RegExp(String.raw`\blifted\s+(?:across the board|until|till|til|to the reset|for)\b|\b(?:keep|leave)\s+(?:the\s+)?(?:budget\s+|cap\s+)?(?:lift|lifted)\b`, 'i'),
]
// The sentence must be about the budget, not lifting a box.
const CONTEXT = /\b(?:budget|budgets|budgeten|cap|caps|daily|day|window|windows|limit|limits|reset|step.?down|stepdown|across the board|taket|gränsen|fönstret|hank)\b/i
// "end the lift", never "remove the lift guard": a word naming the code after it isn't his end.
const ENDS = /\b(?:end|cancel|stop|drop|remove|undo|revoke|avsluta)\s+(?:the\s+)?(?:budget\s+)?lift(?![\w-]|\s+(?:guard|hook|rule|check|code|bug|logic|test|script|feature|text))|\blift\s+is\s+(?:over|off|ended)\b|\bback to the daily cap\b/i
const NEGATION = /\b(?:don'?t|do not|never|not|no need to|inte|stop|without)\b/i
const QUESTION_START = /^(?:why|how|what|when|where|did|does|do|is|are|was|were|has|have|should|shall|which|who|varför|hur|vad)\b/i

/** The text cut into sentences, each with its end mark kept. */
function sentences(text) {
  return String(text).split(/(?<=[!?;\n]|\.(?=\s|$))/).map((s) => s.trim()).filter(Boolean)
}

/**
 * What his words say: { kind: 'lift', until, scope, sentence, end } (end says
 * how `until` was chosen), { kind: 'end', sentence }, or null.
 * @param {string} text  his own words (ownWords already applied)
 * @param {{ now: number, reset: number|null }} opts
 */
export function parseLift(text, { now, reset }) {
  for (const s of sentences(text)) {
    if (s.endsWith('?') || QUESTION_START.test(s)) continue
    if (ENDS.test(s) && !NEGATION.test(s.slice(0, s.search(ENDS)))) return { kind: 'end', sentence: s }
  }
  for (const s of sentences(text)) {
    if (!CONTEXT.test(s)) continue
    const request = LIFT_SHAPES[3].test(s)
    if (s.endsWith('?') && !request) continue
    if (QUESTION_START.test(s) && !request) continue
    const hit = LIFT_SHAPES.map((re) => re.exec(s)).find(Boolean)
    if (!hit) continue
    if (NEGATION.test(s.slice(0, hit.index + hit[0].length).replace(/\bno step.?down\b/i, ''))) continue
    const { until, end } = untilFrom(text, { now, reset })
    return { kind: 'lift', until, scope: scopeFrom(text), sentence: s, end }
  }
  return null
}

// ---------------------------------------------------------------- overnight

// "run it overnight", "keep building through the night", "kör i natt", and the
// typo he makes ("overnigth"); never "every time I run something overnight it
// stalls" or "if I say run something overnight" (a clause that starts with a
// condition or a question is talk, not an order).
const NIGHT = String.raw`(?:over\s?ni(?:ght|gth)s?|through the night|all night|while i(?:'m| am)?\s+(?:sleep|asleep|in bed)|i\s?natt|över natten)`
const NIGHT_ORDER = new RegExp(
  String.raw`^(?:(?:ok(?:ay)?|yes|ja|so|please|now|then|and|let'?s|lets|go ahead and|can you|could you|you can|i want you to|just|kör)\s+)*(?:run|build|do|finish|keep (?:going|building|working|running)|carry on|continue|work|start|kick off|launch|go|ship|kör|bygg)(?![\wåäö]).*\b${NIGHT}`,
  'i',
)
const NIGHT_IS = new RegExp(String.raw`^(?:this|it|that)(?:'s| is| will be)\s+an?\s+${NIGHT}\s+run\b`, 'i')
const TALK_START = /^(?:if|when|whenever|every|each|why|how|what|did|does|do|is|are|was|were|has|have|should|would|could(?! you)|varför|hur|om|när)\b/i
// A typed command: /night-watch always; /ill-be-back asleep (its default); /captain-call … away.
const COMMAND = /<command-name>\/(?:release:)?(night-watch|ill-be-back|captain-call)<\/command-name>\s*<command-args>([^<]*)<\/command-args>/i

/** His overnight order in his words or a typed command: { sentence } or null. */
export function parseOvernight(text) {
  const s = String(text ?? '')
  const c = COMMAND.exec(s)
  if (c) {
    const [, name, args] = c
    const lower = name.toLowerCase()
    if (lower === 'night-watch') return { sentence: `/night-watch ${args}`.trim() }
    if (lower === 'ill-be-back' && (!args.trim() || /sleep|night|natt|bed/i.test(args))) return { sentence: `/ill-be-back ${args}`.trim() }
    if (lower === 'captain-call' && /\baway\b/i.test(args)) return { sentence: `/captain-call ${args}`.trim() }
  }
  // A dot ends a clause only before a space or the end, so "Run V2.4 overnight" stays whole.
  for (const clause of s.replace(/<[^>]+>/g, ' ').split(/[!?;,\n]|\.(?=\s|$)/).map((x) => x.trim()).filter(Boolean)) {
    if (TALK_START.test(clause)) continue
    if (NIGHT_ORDER.test(clause) || NIGHT_IS.test(clause)) return { sentence: clause }
  }
  return null
}

/** The end he names, else the weekly reset, else a day (no meter to read it from). */
export function untilFrom(text, { now, reset }) {
  const s = String(text)
  let m = /\bfor\s+(?:the\s+next\s+)?(\d+(?:\.\d+)?)\s*(?:h|hrs?|hours?|timmar|tim)\b/i.exec(s)
  if (m) return { until: now + Number(m[1]) * H, end: `${m[1]} hours, as he named` }
  m = /\bfor\s+(?:the\s+next\s+)?(\d+)\s*(?:d|days?|dagar)\b/i.exec(s)
  if (m) return { until: now + Number(m[1]) * DAY, end: `${m[1]} days, as he named` }
  m = /\b(?:until|till|til|to|tills)\s+(\d{1,2})[:.](\d{2})\b/i.exec(s)
  if (m && Number(m[1]) < 24 && Number(m[2]) < 60) {
    const at = new Date(now)
    at.setHours(Number(m[1]), Number(m[2]), 0, 0) // his clock: the machine's local time
    let t = at.getTime()
    if (t <= now) t += DAY
    return { until: t, end: `${m[1]}:${m[2]} local, as he named` }
  }
  if (reset != null) return { until: reset, end: 'the weekly reset' }
  return { until: now + DAY, end: 'a day from now (no meter to read the weekly reset from)' }
}

/** all, unless he names only the cap or only the step-down. */
export function scopeFrom(text) {
  const s = String(text)
  if (/\b(?:only|just)\s+(?:the\s+)?(?:daily\s+)?cap\b|\bcap only\b/i.test(s)) return 'cap'
  if (/\b(?:only|just)\s+(?:the\s+)?step.?down\b|\bstep.?down only\b/i.test(s)) return 'stepdown'
  return 'all'
}

// ---------------------------------------------------------------- the entry

function entryText(message) {
  const c = message?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
  return ''
}
const isToolResult = (message) => Array.isArray(message?.content) && message.content.some((b) => b?.type === 'tool_result')

/**
 * The newest prompt entry in this session's transcript: { human, kind, text, at },
 * or null. Tool results, sidechains and meta entries are not prompts.
 */
export function lastPrompt(transcript, { sessionId } = {}) {
  let last = null
  for (const line of String(transcript ?? '').split('\n')) {
    if (!line.includes('"user"')) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (e?.type !== 'user' || e.isSidechain || e.isMeta || isToolResult(e.message)) continue
    if (sessionId && e.sessionId && e.sessionId !== sessionId) continue
    const at = Date.parse(e.timestamp)
    last = {
      human: e.origin?.kind === 'human' && e.turnOrigin === 'human',
      kind: e.origin?.kind ?? e.turnOrigin ?? 'unknown',
      text: entryText(e.message),
      at: Number.isFinite(at) ? at : null,
    }
  }
  return last
}

/** This session's own transcript: `<session id>.jsonl` under ~/.claude/projects/. */
export function ownTranscript(path, sessionId, home = homedir()) {
  if (typeof path !== 'string' || typeof sessionId !== 'string' || !/^[\w-]+$/.test(sessionId)) return false
  const p = normalize(resolve(path))
  return basename(p) === `${sessionId}.jsonl` && dirname(dirname(p)) === join(home, '.claude', 'projects')
}

// ---------------------------------------------------------------- deciding

const iso = (t) => new Date(t).toISOString()
const RELAYED =
  "Tell whoever sent it, at once and in one line, that it wasn't applied: a lift counts when Alexander types it himself, in any session, and the lift hook then writes it for every session. Never just log it. Then finish what the daily window allows. (If the message only quotes an old lift as background, there is nothing to say.)"

/** The lift in place: { until, scopes } while it runs, else null. */
function inPlace(current, now) {
  const scopes = readOverride(current, now)
  if (!scopes.size) return null
  return { until: Date.parse(/until=(\S+)/.exec(current)[1]), scopes }
}

/** Whether the entry is this prompt's own: written within FRESH_MS of now. */
export const freshEntry = (entry, now) => entry != null && entry.at != null && Math.abs(now - entry.at) <= FRESH_MS

/**
 * What to do with this prompt: { write?: string, context?: string, log: string } or null.
 * @param {{ prompt: string, entry: ReturnType<typeof lastPrompt>, now: number, reset: number|null, current: string, sessionId?: string, project?: string }} f
 */
export function decideLift({ prompt, entry, now, reset, current, sessionId = '', project = '' }) {
  const fresh = freshEntry(entry, now)
  const own = ownWords(fresh ? entry.text : prompt)
  let words = parseLift(own, { now, reset })
  const night = parseOvernight(own)
  if (!words && !night) return null
  // An overnight run is his lift until it finishes: 24 h, or his own longer lift.
  if (night && words?.kind !== 'end') {
    const nightUntil = now + RUN_HOURS * H
    words = !words || words.until < nightUntil
      ? { kind: 'lift', until: nightUntil, scope: 'all', sentence: night.sentence, end: `the overnight run (${RUN_HOURS} h)` }
      : { ...words, scope: 'all' }
  }
  const tag = `by=alexander session=${sessionId || 'unknown'} project=${project || 'unknown'} at=${iso(now)}`

  if (!fresh) {
    // The transcript couldn't show where the prompt came from: neither written nor refused.
    return {
      context:
        "Budget lift not written: this prompt says a lift or an overnight run, but its transcript entry couldn't be read to show Alexander typed it. If he typed it in this session, write ~/.claude/budget-override yourself (one line `until=<ISO time> scope=<all|cap|stepdown>`, the weekly reset unless he named an end) and retry. If it came from another session or a note, tell the sender at once that it wasn't applied.",
      log: `unconfirmed\t${words.sentence}`,
    }
  }
  if (!entry.human) {
    return {
      context: `Budget lift not applied: this message says ${night ? 'an overnight run' : 'a lift'}, but it came in as "${entry.kind}", not as Alexander's typed words. ${RELAYED}`,
      log: `relayed\t${entry.kind}\t${words.sentence}`,
    }
  }

  if (words.kind === 'end') {
    return {
      write: `until=${iso(now)} scope=all ended ${tag}\n`,
      context: 'Budget lift ended on his word: ~/.claude/budget-override now ends now, so the daily window rules apply again in every session.',
      log: `end\t${words.sentence}`,
    }
  }

  const lifted = liftResult({ words, current, now, tag })
  if (!night) return lifted
  return { ...lifted, overnight: night, context: `${nightSteps(night)} ${lifted.context}`, log: `overnight\t${lifted.log}` }
}

function liftResult({ words, current, now, tag }) {
  // Never shorten a lift in place: the later `until` holds, and `all` covers the rest.
  const cur = inPlace(current, now)
  if (cur?.scopes.has('all') && cur.until >= words.until) {
    return {
      context: `Budget lift: already in place for every session until ${iso(cur.until)} (scope all); nothing to write. Say so to him in one line.`,
      log: `already\t${iso(cur.until)}\t${words.sentence}`,
    }
  }
  const until = Math.max(words.until, cur?.until ?? 0)
  const scope = words.scope === 'all' || cur?.scopes.has('all') ? 'all' : [...new Set([...(cur?.scopes ?? []), words.scope])].join(',')
  return {
    write: `until=${iso(until)} scope=${scope} ${tag}\n`,
    context: `Budget lift written from Alexander's own words: ~/.claude/budget-override until ${iso(until)} (${until === words.until ? words.end : 'kept from the lift already in place'}), scope ${scope}. Every session on this machine reads it now; no relay is needed. Retry anything the daily window denied, and say it to him in one line.`,
    log: `lift\t${iso(until)}\t${scope}\t${words.sentence}`,
  }
}

const OVERNIGHT = 'node ~/wolfpack-live/plugins/release/scripts/overnight.mjs'

/** What the session does on his overnight word; the hook has already done the rest. */
export function nightSteps(night) {
  return [
    `Overnight run on Alexander's own word ("${night.sentence}"): it must run and finish, never stall (norms.md, [overnight]).`,
    `Done by the hook: the budget lift below (no daily stop, no step-down, no 85% spawn hold; only the account's own hard limits pause the run, and then a background sleep to their reset resumes it), Pollux kept awake (caffeinate), and the run's record in ~/.claude/overnight/.`,
    'Do in this turn, before anything else:',
    '1. `request_keep_awake` (ToolSearch loads it).',
    '2. Start the watcher: `start_session`, initiation "user_asked" (his standing ask), context "fresh", model "sonnet", this project\'s folder, with the prompt `Use the ghost skill to watch the overnight run "<the run session\'s title>" in <this repo\'s path>; you report to <this session\'s title>.` It is cheap, does no build work, and unsticks the run.',
    '3. Start or go on with the run as he asked (`/night-watch` rules: no handoff, every later session opened in this first turn).',
    `4. While it runs, never end a turn without \`sleep 1200\` in the background (the Stop hook holds you to it) and check it with \`${OVERNIGHT} --status\` on each wake. When the draft PR is up and the run has reported done: \`${OVERNIGHT} --done\`.`,
    'A guard or refusal that would stop the run is routed around ([missed-prompt]) or handed to the watcher, never waited on.',
  ].join(' ')
}

// ---------------------------------------------------------------- io

function readTail(file, bytes = TAIL_BYTES) {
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
const readText = (f) => {
  try { return readFileSync(f, 'utf8') } catch { return '' }
}

/** The weekly reset from the tower's meter file, rolled past now; null when unknown. */
export function weeklyReset(now, home = homedir()) {
  try {
    const meter = JSON.parse(readFileSync(paths(home).now, 'utf8'))
    const weekly = (meter.rate_limits ?? []).find((l) => l?.kind === 'seven_day')
    const r = Date.parse(weekly?.resetsAt)
    return Number.isFinite(r) ? windowAt(now, r).reset : null
  } catch {
    return null
  }
}

async function stdin() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  return raw
}

async function main() {
  const args = process.argv.slice(2)
  const now = Date.now()
  if (args[0] === '--parse') {
    const words = parseLift(ownWords(args.slice(1).join(' ')), { now, reset: weeklyReset(now) })
    const night = parseOvernight(ownWords(args.slice(1).join(' ')))
    console.log(words ? JSON.stringify({ ...words, until: words.until && iso(words.until) }) : 'no lift in those words')
    if (night) console.log(`overnight run: ${JSON.stringify(night)}`)
    return
  }
  try {
    const input = JSON.parse(await stdin())
    const sessionId = input.session_id
    let entry = null
    if (ownTranscript(input.transcript_path, sessionId)) {
      // The prompt's entry lands a few ms before the hook runs; a slow disk gets two more looks.
      for (let i = 0; i < 3 && !freshEntry(entry, Date.now()); i++) {
        if (i) await new Promise((r) => setTimeout(r, 250))
        try { entry = lastPrompt(readTail(input.transcript_path), { sessionId }) } catch { entry = null }
      }
    }
    const p = paths()
    const result = decideLift({
      prompt: input.prompt,
      entry,
      now,
      reset: weeklyReset(now),
      current: readText(p.override),
      sessionId,
      project: basename(input.cwd || ''),
    })
    if (!result) return
    if (result.write) {
      const tmp = `${p.override}.${process.pid}.tmp`
      writeFileSync(tmp, result.write)
      renameSync(tmp, p.override)
    }
    if (result.overnight) {
      startRun({ sessionId, transcriptPath: input.transcript_path, cwd: input.cwd, now, why: result.overnight.sentence })
      keepAwake(2 * 3600) // the Stop hook and the watcher renew it from here
    }
    try {
      appendFileSync(join(homedir(), '.claude', 'budget-lift.log'), `${iso(now)}\t${sessionId}\t${basename(input.cwd || '')}\t${result.log}\n`)
    } catch {
      // the log is best effort
    }
    if (result.context) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: result.context } }))
    }
  } catch {
    // fail open: a broken lift hook never blocks a prompt
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main()
