#!/usr/bin/env node
// Writes a real-run fixture the deck's reader tests can load: one TypeScript module per Downbeat v2 run directory,
// exporting `{ id, storage, newestMs, files }` where `files` maps each kept path, relative to the run directory, to
// its text and its age before the run's newest file. Every kept text is scrubbed: checkout, temp and home paths, any
// account's home in its slash form or the form Claude Code encodes a project folder with, become neutral ones and
// secret-shaped values become «redacted». Shapes are matched on the text with its HTML entities
// decoded (report.md writes `_` as `&#95;`), and what matched is replaced in the text as written. The run's journal
// and requests are compacted to what the reader needs. It prints each scrubbed or kept candidate, each file it
// dropped and each value it clipped, and exits non-zero when a kept text, entities decoded, still holds a path or
// secret shape, or the module as written still holds a path or a shape the stage check greps for.
//   node mods/tests/fixtures/make-fixtures.mjs <run-dir> <out.ts>              # report.md, notes and check logs kept
//   node mods/tests/fixtures/make-fixtures.mjs <run-dir> <out.ts> --core-only  # journal, plan and requests alone
// The two fixtures beside this file were recorded once, from runs this repository does not hold, and are kept by hand
// since; cc-alignment-run.ts is a whole run and resilience-run.ts a --core-only one, to stay under SIZE_LIMIT.
// The folder name of the run's checkout becomes `project` wherever it stands as a word, as in Claude Code's encoded
// project folders. Names to keep out of a fixture go in MAKE_FIXTURES_PRIVATE_NAMES, comma-separated; each becomes
// `private-name`.
// Node 22 or later, standard library only. The hooks module never imports this file.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

/** What a fixture keeps beside its journal, plan and requests: report.md, decisions.md and questions.md, and check logs. */
const WHOLE_RUN = { keepsReport: true, keepsNotes: true, keepsCheckLogs: true }
/** A fixture of its journal, plan and requests alone, for a run whose whole text would not stay under SIZE_LIMIT. */
const CORE_ONLY = { keepsReport: false, keepsNotes: false, keepsCheckLogs: false }
const CORE_ONLY_FLAG = '--core-only'
const CLIP = 120
const REDACTED = '«redacted»'
const SIZE_LIMIT = 450 * 1024

/**
 * Files kept for every request: its request file, the start time that joins a receipt to its dispatch, and the
 * markers that tell how and when it ended.
 */
const EVERY_REQUEST_FILES = new Set(['json', 'started', 'complete', 'ended', 'cancelled', 'worker-stopped'])
const REQUEST_FILE = /^([0-9a-f]{32})\.json(?:\.(.+))?$/
const CHECK_LOG = /^(.+)-g(\d+)-r(\d+)-check-(\d+)\.log$/
const DROPPED_MARKERS = [/^supervisor/, /^mcp-/, /^lease$/, /^instructions\.md$/]
const DROPPED_RECEIPT_RESULT_FIELDS = ['journeys', 'suggestions']
const DROPPED_FIELDS = ['recoveryNote', 'modelReason', 'treeHash']

/** Secret shapes, each replaced in place; `keep` is the part of the match left standing. */
const SECRET_SHAPES = [
  { name: 'PEM block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi },
  { name: 'PEM marker', pattern: /(?:-----)?BEGIN [A-Z ]*PRIVATE KEY(?:-----)?/gi },
  { name: 'authorization value', pattern: /((?:[Aa]uthorization|AUTHORIZATION)["'\\]*\s*[:=]\s*["'\\]*[A-Z][A-Za-z0-9-]*\s+)([^\s"'\\,;`&)]+)/g, keep: 1, isLearned: true },
  { name: 'bearer token', pattern: /(Bearer\s+)(ey[A-Za-z0-9._~+/=-]*|[A-Za-z0-9._~+/=-]{16,})/gi, keep: 1, isLearned: true },
  { name: 'API key scheme', pattern: /(ApiKey\s+)([A-Za-z0-9][^\s"'`,;)]*)/gi, keep: 1, isLearned: true },
  { name: 'URL userinfo', pattern: /([a-z][a-z0-9+.-]*:\/\/)[^/\s:@"'`]+:[^@\s/"'`]+@/gi, keep: 1, suffix: '@' },
  {
    name: 'credential assignment',
    pattern: /([A-Za-z0-9_-]*?(?:passw(?:or)?d|pwd|secret|token|api[_-]?key)["'\\]*\s*[=:]\s*)(\\?"[^"\\]*\\?"|'[^']*'|[^\s,;'"`)\]}<>]+)/gi,
    keep: 1,
    isLearned: true,
  },
  { name: 'Anthropic key', pattern: /sk-ant-[A-Za-z0-9_-]*/gi },
  { name: 'live key', pattern: /(?:tsk|sk|rk)_live_[A-Za-z0-9_]*/gi },
  { name: 'Google key', pattern: /AIza[0-9A-Za-z_-]{35}/gi },
  { name: 'GitHub token', pattern: /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]*/gi },
  { name: 'Slack token', pattern: /xox[abpr]-[A-Za-z0-9-]*/gi },
  { name: 'AWS key id', pattern: /AKIA[0-9A-Z]{16}/gi },
  { name: 'JWT', pattern: /eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*){0,2}/g },
  { name: 'probe value', pattern: /s3cretpass|s3cret|hunter2026|hunter2|swordfish/gi },
]
const BASE64URL_RUN = /[A-Za-z0-9_-]{32,}/g
/**
 * Another account's home in Linux form, and any account's home in the form Claude Code encodes a project folder with
 * (`-Users-<account>-…`, `-home-<account>-…`), each skipping the `dev` and `user` the scrubber writes in their place.
 */
const OTHER_LINUX_HOME = /(?<![\w.-])\/home\/(?!(?:dev|user)(?![^/\s"'`]))[^/\s"'`]+/g
const OTHER_ENCODED_HOME = /(?<![\w.-])-(?:Users|home)-(?!(?:dev|user)(?![^-/\s"'`]))[^-/\s"'`]+/gi
/** Pure hex (request ids, hashes, session ids) and CONSTANT_CASE identifiers: the reader joins on the hex ones. */
const EXEMPT_RUNS = [
  { reason: 'pure hex', pattern: /^[0-9a-fA-F-]+$/ },
  { reason: 'CONSTANT_CASE', pattern: /^[A-Z0-9]+(?:_[A-Z0-9]+)+$/ },
]
/** A separator-free stretch this long with a digit reads as a random token in any case: base32 and single-case keys. */
const RANDOM_SEGMENT = 24
/** What the stage check greps the written fixtures for. */
const CHECK_PATTERNS = /\/Users\/|\/private\/|\/var\/folders\/|s3cretpass|hunter2026|hunter2([^0-9]|$)|swordfish|tsk_live_|Bearer ey|sk-ant-|BEGIN [A-Z ]*PRIVATE KEY|HEROKU_API_KEY=[0-9a-f]|AIza[0-9A-Za-z_-]{35}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abpr]-|AKIA[0-9A-Z]{16}|ApiKey [A-Za-z0-9]|:\/\/[^/ :@]+:[^@ ]+@/gim
/**
 * A value a credential assignment, an Authorization header or a bearer token held is scrubbed wherever else it stands
 * when it is at least LEARNED_LENGTH long and came from a value no longer than LEARNED_VALUE_LIMIT.
 */
const LEARNED_LENGTH = 8
const LEARNED_VALUE_LIMIT = 64

function main(argv) {
  const isCoreOnly = argv.at(-1) === CORE_ONLY_FLAG
  const paths = isCoreOnly ? argv.slice(0, -1) : argv
  if (paths.length !== 2) {
    console.error(`usage: make-fixtures.mjs <run-dir> <out.ts> [${CORE_ONLY_FLAG}]`)
    return 2
  }
  return writeFixture(resolve(paths[0]), resolve(paths[1]), isCoreOnly ? CORE_ONLY : WHOLE_RUN)
}

function writeFixture(runDir, out, keeps) {
  console.log(`\n== ${runDir} -> ${out}`)
  const journal = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
  const scrubber = makeScrubber(journal, runDir)
  const listed = listFiles(runDir)
  const newestMs = Math.max(...listed.map(file => file.mtimeMs))
  const requestIds = new Set(listed.flatMap(file => REQUEST_FILE.exec(file.name)?.[1] ?? []))
  const representative = representativeRequests(journal, runDir, requestIds)
  const fullLogs = keeps.keepsCheckLogs ? fullTextLogs(listed.filter(file => file.directory === '' && CHECK_LOG.test(file.name))) : new Set()
  const run = { journal, listed, newestMs, representative, fullLogs, keeps, scrubber }
  // The first pass learns every secret value an assignment or header held, so the second also scrubs it where it
  // stands alone.
  keptFiles(run)
  scrubber.finishLearning()
  const { files, report } = keptFiles(run)

  const module = fixtureModule(out, journal, newestMs, files)
  const leaks = [
    ...writtenLeaks(module, scrubber).map(leak => `${basename(out)}: ${leak}`),
    ...[...files].flatMap(([path, file]) => remainingLeaks(decodedView(file.text).decoded, scrubber).map(leak => `${path}, entities decoded: ${leak}`)),
  ]
  scrubber.printCandidates()
  console.log(`dropped ${report.dropped.length} files:`)
  for (const path of report.dropped) console.log(`  dropped ${path}`)
  console.log(`clipped ${report.clipped} journal and request strings to ${CLIP} characters`)
  console.log(`kept ${files.size} files; full check logs: ${[...fullLogs].join(', ') || 'none'}; representative requests: ${[...representative].map(id => id.slice(0, 8)).join(', ')}`)
  const bytes = Buffer.byteLength(module)
  console.log(`${basename(out)}: ${bytes} bytes`)
  if (leaks.length > 0) {
    for (const leak of leaks) console.error(`LEAK ${leak}`)
    console.error(`${basename(out)} not written: a kept text still holds a path or secret shape`)
    return 1
  }
  if (bytes >= SIZE_LIMIT) {
    console.error(`${basename(out)} not written: ${bytes} bytes is 450 KB or more`)
    return 1
  }
  writeFileSync(out, module)
  return 0
}

/** The files a fixture keeps, scrubbed, by path relative to the run directory, and what was dropped or clipped. */
function keptFiles({ journal, listed, newestMs, representative, fullLogs, keeps, scrubber }) {
  const report = { dropped: [], clipped: 0 }
  const files = new Map()
  const planFile = journal.planRevision ?? 'plan.yaml'
  const notes = keeps.keepsNotes ? ['decisions.md', 'questions.md'] : []
  const keep = (path, text, mtimeMs, isScrubbed = false) => files.set(path, { text: isScrubbed ? text : scrubber.scrub(text), ageMs: Math.round(newestMs - mtimeMs) })
  for (const file of listed) {
    const path = file.directory ? `${file.directory}/${file.name}` : file.name
    if (file.directory === 'requests') {
      const match = REQUEST_FILE.exec(file.name)
      const marker = match?.[2] ?? 'json'
      if (!match || DROPPED_MARKERS.some(pattern => pattern.test(marker))) report.dropped.push(path)
      else if (representative.has(match[1])) keep(path, compactRequestFile(marker, file.text(), scrubber, report, true), file.mtimeMs, true)
      else if (marker === 'started') keep(path, file.text(), file.mtimeMs)
      else if (EVERY_REQUEST_FILES.has(marker)) keep(path, compactRequestFile(marker, file.text(), scrubber, report, false), file.mtimeMs, true)
      else report.dropped.push(path)
      continue
    }
    if (file.directory !== '') report.dropped.push(path)
    else if (file.name === 'run.json') keep(path, JSON.stringify(compactJournal(journal, scrubber, report)), file.mtimeMs, true)
    else if (file.name === planFile || notes.includes(file.name) || (keeps.keepsReport && file.name === 'report.md')) keep(path, file.text(), file.mtimeMs)
    else if (keeps.keepsCheckLogs && CHECK_LOG.test(file.name)) keep(path, fullLogs.has(file.name) ? file.text() : stubLog(file.text()), file.mtimeMs)
    else report.dropped.push(path)
  }
  return { files, report }
}

/** Every file of the run directory and its requests folder, with its text read on demand; any other folder as one entry. */
function listFiles(runDir) {
  const files = []
  for (const directory of ['', 'requests']) {
    const path = join(runDir, directory)
    let names = []
    try { names = readdirSync(path) } catch { continue }
    for (const name of names.sort()) {
      const full = join(path, name)
      const stat = statSync(full)
      if (stat.isFile()) files.push({ directory, name, mtimeMs: stat.mtimeMs, text: () => readFileSync(full, 'utf8') })
      else if (directory === '' && name !== 'requests') files.push({ directory: name, name: '', mtimeMs: stat.mtimeMs, text: () => '' })
    }
  }
  return files
}

/** One completed request per role, the last its receipts name, and every request reconcile cancelled before it started. */
function representativeRequests(journal, runDir, requestIds) {
  const chosen = new Set()
  const byRole = new Map()
  for (const receipt of journal.receipts ?? []) {
    const id = /^(?:workflow|serial)-request:([0-9a-f]{32})$/.exec(receipt.session ?? '')?.[1]
    if (id && requestIds.has(id)) byRole.set(receipt.role, id)
  }
  for (const id of byRole.values()) chosen.add(id)
  for (const id of requestIds) {
    try {
      if (readFileSync(join(runDir, 'requests', `${id}.json.started`), 'utf8').trim() === 'cancelled-before-start') chosen.add(id)
    } catch {
      // A request without a .started marker never began.
    }
  }
  return chosen
}

/** The failing logs and the smallest passing one keep their full text. */
function fullTextLogs(logs) {
  const outcome = log => log.text().trimEnd().split('\n').at(-1) ?? ''
  const failing = logs.filter(log => outcome(log).startsWith('error: ') && outcome(log) !== 'error: none')
  const passing = logs.filter(log => outcome(log) === 'error: none').sort((a, b) => a.text().length - b.text().length)
  return new Set([...failing, ...passing.slice(0, 1)].map(log => log.name))
}

/** A log with its command, working directory and result line, its output left out. */
function stubLog(text) {
  const head = /^command: [\s\S]*?\ncwd: [^\n]*\n/.exec(text)?.[0] ?? ''
  const last = text.trimEnd().split('\n').at(-1) ?? ''
  return `${head}\n[output left out of this fixture]\n${last.startsWith('error: ') ? `${last}\n` : ''}`
}

function compactJournal(journal, scrubber, report) {
  const copy = structuredClone(journal)
  for (const receipt of copy.receipts ?? []) {
    for (const field of DROPPED_RECEIPT_RESULT_FIELDS) if (receipt.result && typeof receipt.result === 'object') delete receipt.result[field]
  }
  return compactValue(dropFields(copy), scrubber, report)
}

function dropFields(value) {
  if (Array.isArray(value)) return value.map(dropFields)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => !DROPPED_FIELDS.includes(key)).map(([key, item]) => [key, dropFields(item)]))
}

/** Scrubs then clips every string inside a parsed JSON value. */
function compactValue(value, scrubber, report) {
  if (typeof value === 'string') {
    const text = scrubber.scrub(value)
    if (text.length <= CLIP) return text
    report.clipped += 1
    const cut = text.slice(0, CLIP - 1)
    // A cut inside a redaction would leave its start standing without its end.
    const opened = cut.lastIndexOf('«')
    return `${opened > cut.lastIndexOf('»') ? cut.slice(0, opened) : cut}…`
  }
  if (Array.isArray(value)) return value.map(item => compactValue(item, scrubber, report))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compactValue(item, scrubber, report)]))
}

/**
 * A request-folder file compacted: every request keeps who it dispatched and how and when it ended, and a
 * representative one also its prompt, its whole controller and its result's findings.
 */
function compactRequestFile(marker, text, scrubber, report, isRepresentative) {
  let parsed
  try { parsed = JSON.parse(text) } catch { return scrubber.scrub(text) }
  if (marker === 'json') {
    const { role, model, effort, controller, prompt } = parsed.dispatch ?? {}
    const dispatch = isRepresentative
      ? { role, model, effort, controller, prompt }
      : { role, model, effort, controller: { stage: controller?.stage, round: controller?.round, generation: controller?.generation } }
    return JSON.stringify(compactValue({ id: parsed.id, agentType: parsed.agentType, engine: parsed.engine, dispatch }, scrubber, report))
  }
  if (marker === 'complete') {
    const compacted = isRepresentative ? { result: compactResult(parsed.result ?? {}), durationMs: parsed.durationMs } : { durationMs: parsed.durationMs }
    return JSON.stringify(compactValue(compacted, scrubber, report))
  }
  if (marker === 'cancelled') return JSON.stringify(compactValue({ reason: parsed.reason, at: parsed.at }, scrubber, report))
  if (marker === 'worker-stopped') {
    const { kind, agentId, models, versions, efforts, at, transcript } = parsed
    // A transcript path is scrubbed but never clipped: its end names the agent's transcript file.
    const kept = typeof transcript === 'string' ? { transcript: scrubber.scrub(transcript) } : {}
    return JSON.stringify({ ...compactValue({ kind, agentId, models, versions, efforts, at }, scrubber, report), ...kept })
  }
  return JSON.stringify(compactValue(parsed, scrubber, report))
}

/** A reviewer or implementer result cut to whether it completed and the ids and severities of its findings. */
function compactResult(result) {
  const findings = Array.isArray(result.findings) ? result.findings.map(({ id, severity }) => ({ id, severity })) : undefined
  return { complete: result.complete, ...(findings ? { findings } : {}), ...(Array.isArray(result.resolved) ? { resolved: result.resolved } : {}) }
}

/** The folder names of the run's repository and main checkout, which encoded project folders and prose carry. */
function checkoutNames(journal, mainCheckout) {
  return [journal.repository, mainCheckout].filter(path => typeof path === 'string' && path.startsWith('/')).map(path => basename(path))
}

/** The names MAKE_FIXTURES_PRIVATE_NAMES lists, comma-separated. */
function privateNames() {
  return (process.env.MAKE_FIXTURES_PRIVATE_NAMES ?? '').split(',').map(name => name.trim())
}

/** One whole-word pattern per distinct name of at least two characters, the longest first. */
function wordPatterns(names, name, replacement) {
  return [...new Set(names.filter(value => value.length >= 2))]
    .sort((a, b) => b.length - a.length)
    .map(value => ({ name, pattern: new RegExp(`\\b${escapeRegExp(value)}\\b`, 'g'), replacement }))
}

function makeScrubber(journal, runDir) {
  const home = homedir()
  const user = basename(home)
  let mainCheckout
  try {
    mainCheckout = dirname(execFileSync('git', ['-C', runDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim())
  } catch {
    mainCheckout = undefined
  }
  const checkouts = [...new Set([journal.repository, journal.worktreeHome, mainCheckout].filter(path => typeof path === 'string' && path.startsWith('/') && path !== home))]
    .sort((a, b) => b.length - a.length)
  const paths = [
    ...checkouts.map(path => ({ name: 'checkout path', pattern: new RegExp(escapeRegExp(path), 'g'), replacement: '/repo' })),
    { name: 'home path', pattern: new RegExp(escapeRegExp(home), 'g'), replacement: '/home/dev' },
    { name: 'encoded home path', pattern: new RegExp(escapeRegExp(home.replaceAll('/', '-')), 'g'), replacement: '-home-dev' },
    { name: 'temp path', pattern: /\/private\/var\/folders\/[^/\s]+\/[^/\s]+\/[A-Z]\b|\/var\/folders\/[^/\s]+\/[^/\s]+\/[A-Z]\b|\/private\/tmp\b/gi, replacement: '/tmp' },
    { name: 'temp path', pattern: /\/private\/var\/folders\/[^\s"'`]*|\/var\/folders\/[^\s"'`]*/gi, replacement: '/tmp' },
    { name: 'other private path', pattern: /\/private\//gi, replacement: '/' },
    { name: 'other home path', pattern: /\/Users\/[^/\s"'`]+/gi, replacement: '/home/user' },
    { name: 'other home path', pattern: OTHER_LINUX_HOME, replacement: '/home/user' },
    { name: 'other encoded home path', pattern: OTHER_ENCODED_HOME, replacement: '-home-user' },
    { name: 'account name', pattern: new RegExp(`\\b${escapeRegExp(user)}\\b`, 'g'), replacement: 'dev' },
    ...wordPatterns(checkoutNames(journal, mainCheckout), 'checkout name', 'project'),
    ...wordPatterns(privateNames(), 'private name', 'private-name'),
  ]
  let candidates = new Map()
  const note = (decision, name, value) => {
    const key = `${decision} | ${name} | ${value}`
    candidates.set(key, (candidates.get(key) ?? 0) + 1)
  }
  const learned = new Set()
  let learnedValues = { name: 'learned secret value', pattern: /(?!)/g }
  return {
    paths,
    get learnedValues() {
      return learnedValues
    },
    scrub(text) {
      let result = text
      for (const { name, pattern, replacement } of paths) {
        result = replaceDecoded(result, pattern, ([match]) => {
          note('scrubbed', name, match.slice(0, 60))
          return { keptLength: 0, replacement }
        })
      }
      for (const { name, pattern, keep, suffix, isLearned } of SECRET_SHAPES) {
        result = replaceDecoded(result, pattern, ([match, ...groups]) => {
          note('scrubbed', name, match.slice(0, 60))
          const kept = keep ? groups[keep - 1] ?? '' : ''
          if (isLearned) for (const value of secretValues(match.slice(kept.length))) learned.add(value)
          return { keptLength: kept.length, replacement: `${REDACTED}${suffix ?? ''}` }
        })
      }
      result = replaceDecoded(result, learnedValues.pattern, ([match]) => {
        note('scrubbed', learnedValues.name, match.slice(0, 60))
        return { keptLength: 0, replacement: REDACTED }
      })
      return replaceDecoded(result, BASE64URL_RUN, ([run]) => {
        const decision = runDecision(run)
        if (decision) note(decision.isScrubbed ? 'scrubbed' : 'kept', decision.reason, run)
        return decision?.isScrubbed ? { keptLength: 0, replacement: REDACTED } : undefined
      })
    },
    finishLearning() {
      const values = [...learned].sort((a, b) => b.length - a.length)
      if (values.length > 0) learnedValues = { name: 'learned secret value', pattern: new RegExp(values.map(escapeRegExp).join('|'), 'g') }
      candidates = new Map()
      console.log(`learned ${values.length} secret values to scrub wherever they stand`)
    },
    printCandidates() {
      console.log(`candidates (${candidates.size} distinct):`)
      for (const [key, count] of [...candidates].sort()) console.log(`  ${key} (x${count})`)
    },
  }
}

/** Whether a long base64url run is a token to scrub or an exempt identifier; undefined when it is neither. */
function runDecision(run) {
  if (!/[0-9]/.test(run) || !/[A-Za-z]/.test(run)) return undefined
  const exempt = EXEMPT_RUNS.find(rule => rule.pattern.test(run))
  if (exempt) return { isScrubbed: false, reason: exempt.reason }
  if (/[A-Z]/.test(run) && /[a-z]/.test(run)) return { isScrubbed: true, reason: 'high-entropy token' }
  const isRandom = run.split(/[-_]/).some(segment => segment.length >= RANDOM_SEGMENT && /[0-9]/.test(segment) && /[A-Za-z]/.test(segment) && !/^[0-9a-fA-F]+$/.test(segment))
  return isRandom ? { isScrubbed: true, reason: 'single-case random token' } : { isScrubbed: false, reason: 'single-case identifier' }
}

/**
 * The values worth scrubbing wherever else they stand: from a short value, each token at least LEARNED_LENGTH long
 * that holds a digit or both cases, or stood in quotes. A long quoted span is prose, not a value.
 */
function secretValues(value) {
  const inner = value.trim()
  if (inner.length > LEARNED_VALUE_LIMIT) return []
  const isQuoted = /["']/.test(inner)
  return inner.split(/[\s"'`\\,;()+]+/).filter(token =>
    token.length >= LEARNED_LENGTH && !/[.…]$/.test(token) && (isQuoted || /[0-9]/.test(token) || (/[A-Z]/.test(token) && /[a-z]/.test(token))))
}

/** The shapes nothing kept may hold: paths, learned values and the stage check's own patterns. */
function forbiddenShapes(scrubber) {
  return [
    ...scrubber.paths.map(path => ({ name: path.name, pattern: path.pattern, isAllowed: () => false })),
    { name: scrubber.learnedValues.name, pattern: scrubber.learnedValues.pattern, isAllowed: () => false },
    { name: 'stage check pattern', pattern: CHECK_PATTERNS, isAllowed: () => false },
  ]
}

/**
 * Every forbidden shape still present in the module as written, which the stage check greps. Secret shapes are left to
 * remainingLeaks: in written text an entity such as `&#96;` would read as a value.
 */
function writtenLeaks(module, scrubber) {
  return shapeLeaks(module, forbiddenShapes(scrubber))
}

/** Every path and secret shape still present in a kept text, read with its entities decoded. */
function remainingLeaks(text, scrubber) {
  // A kept part (the key or scheme) is allowed when what follows it was redacted or clipped away.
  const isValueGone = (match, kept) => /^[\s"'\\…]*(?:«redacted»[\s\S]*)?$/.test(match.slice(kept.length))
  const secretShapes = SECRET_SHAPES.map(shape => ({
    name: shape.name,
    pattern: shape.pattern,
    isAllowed: (match, groups) => shape.keep !== undefined && isValueGone(match, groups[shape.keep - 1] ?? ''),
  }))
  const leaks = shapeLeaks(text, [...secretShapes, ...forbiddenShapes(scrubber)])
  for (const match of text.matchAll(BASE64URL_RUN)) {
    if (runDecision(match[0])?.isScrubbed) leaks.push(`high-entropy token: ${match[0]}`)
  }
  return leaks
}

function shapeLeaks(text, shapes) {
  const leaks = []
  for (const { name, pattern, isAllowed } of shapes) {
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
      const value = match[0]
      if (!isAllowed(value, match.slice(1)) && !value.includes(REDACTED)) leaks.push(`${name}: ${value.slice(0, 80)}`)
    }
  }
  return leaks
}

function fixtureModule(out, journal, newestMs, files) {
  const name = basename(out, '.ts').replace(/-([a-z0-9])/g, (_, letter) => letter.toUpperCase())
  const entries = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, file]) => `    ${JSON.stringify(path)}: { text: ${JSON.stringify(file.text)}, ageMs: ${file.ageMs} },`)
  return [
    `// Generated by make-fixtures.mjs from the Downbeat run ${journal.id}, scrubbed and compacted. Regenerate it; do not edit it.`,
    `export const ${name}: { id: string; storage: 'runs'; newestMs: number; files: Record<string, { text: string; ageMs: number }> } = {`,
    `  id: ${JSON.stringify(journal.id)},`,
    '  storage: "runs",',
    `  newestMs: ${Math.round(newestMs)},`,
    '  files: {',
    ...entries,
    '  },',
    '}',
    '',
  ].join('\n')
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9A-Fa-f]{1,6})|([a-z]+));/g

/** The character an HTML entity stands for, as report-file.ts decodeEntities reads it; undefined when it reads none. */
function entityCharacter([, decimal, hex, name]) {
  if (name !== undefined) return NAMED_ENTITIES[name]
  const code = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex, 16)
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : undefined
}

/**
 * `raw` with its HTML entities decoded, and for each index of the decoded text (and its end) the index of `raw` it
 * came from.
 */
function decodedView(raw) {
  let decoded = ''
  const rawIndexAt = []
  const copyRaw = (from, to) => {
    for (let index = from; index < to; index += 1) rawIndexAt.push(index)
    decoded += raw.slice(from, to)
  }
  let at = 0
  for (const entity of raw.matchAll(ENTITY)) {
    const character = entityCharacter(entity)
    if (character === undefined) continue
    copyRaw(at, entity.index)
    for (let unit = 0; unit < character.length; unit += 1) rawIndexAt.push(entity.index)
    decoded += character
    at = entity.index + entity[0].length
  }
  copyRaw(at, raw.length)
  rawIndexAt.push(raw.length)
  return { decoded, rawIndexAt }
}

/**
 * `raw` with every match of `pattern` in its entity-decoded text replaced where it stands in `raw`. `replace` takes the
 * match and answers how many decoded characters at its start to keep (in their written form) and what replaces the
 * rest, or undefined to leave the match alone.
 */
function replaceDecoded(raw, pattern, replace) {
  const { decoded, rawIndexAt } = decodedView(raw)
  let result = ''
  let copiedTo = 0
  for (const match of decoded.matchAll(new RegExp(pattern.source, pattern.flags))) {
    const answer = replace(match)
    if (answer === undefined) continue
    const keptEnd = rawIndexAt[match.index + answer.keptLength]
    result += raw.slice(copiedTo, keptEnd) + answer.replacement
    copiedTo = rawIndexAt[match.index + match[0].length]
  }
  return result + raw.slice(copiedTo)
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

process.exitCode = main(process.argv.slice(2))
