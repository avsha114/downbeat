// The detail pane's bodies for one item of a run: a finding (severity, state, stage, file, reviewer, round, then its
// description, evidence and what fixes it), the worker card of a request (who, the model and effort planned and
// served, when it ran and how it ended, what it did last, its request, transcript and how it was joined, then each
// attempt), the card of an agent no request of the run holds, a check log (its index entry, then the tail of the file,
// each line's indentation kept and its wrapped rows marked), and report.md and questions.md as plain rows drawn the
// same way, each after a block that says whether the file is whole, cut short, empty, missing or unreadable. Each body
// is a list of titled blocks of rows, as a stage's are, every value its source lacks draws `-`, and worker cells are
// drawn as worker-cells.ts draws them. Pure: lines in the deck's line model, from run data the frame already cleaned
// (./view.tsx), and a check log's tail as the hooks module read and redacted it.
import type {
  DownbeatProgressCheckLog as CheckLog,
  DownbeatProgressFinding as Finding,
  DownbeatProgressRequest as RequestRecord,
  DownbeatProgressRun as Run,
  DownbeatProgressRunDetail as RunDetail,
} from '../progress/types.ts'
import type { WorkerAgent, WorkerAttempt, WorkerEnd } from '../workers/overlay.ts'
import type { Offer } from './actions.ts'
import type { DetailBlock } from './detail-stage.tsx'
import type { AgentTarget, CheckLogTarget, FindingTarget, ItemTarget, WorkerTarget } from './state.ts'
import { cell, clip, clipMiddle, line, safeText, text, wrapText, type Line, type TextStyle } from './layout.ts'
import { colorOf } from './theme.ts'
import { REDACTED, redactSecrets } from './redact.ts'
import { expandedTabs, indentedLineRows, redactedRunText, type DrawnRunDetail } from './view.tsx'
import { inertText } from './links.ts'
import { cutText, holdsQuestions, noQuestionsLines, QUESTIONS_NAME } from './questions-tab.tsx'
import { clock, duration } from '../progress/summary.ts'
import { REPORT_CHARS } from '../progress/report-file.ts'
import { firstSeenAt } from '../workers/overlay.ts'
import { NO_END_SEEN, phaseOf, type WorkerAttemptsSource } from '../workers/rows.ts'
import {
  agentMark, agentTimeText, choiceText, joinedText, MISSING, PHASE_MARKS, shownWorker, whoText, workerTimeText, type ShownWorker, type WorkerMark,
} from './worker-cells.ts'

/**
 * What an item's body draws from, every string already cleaned by the deck's cleaners; the check log's tail, redacted
 * whole when it was read, only for the log shown.
 */
export type ItemView = { run: Run; detail?: DrawnRunDetail; workers?: WorkerAttemptsSource; now: number; checkLogTail?: CheckLogTail }

/** A check log's lines, kept for the log the pane shows: read, too large to read, or unreadable. */
export type CheckLogTail =
  | { kind: 'read'; path: string; size: number; mtimeMs: number; lines: string[]; lineCount: number }
  | { kind: 'too-large'; path: string; size: number; mtimeMs: number }
  | { kind: 'unreadable'; path: string; reason: string; size?: number; mtimeMs?: number }

/** What `$.fs.stat` says of a file, as far as a tail needs it. */
export type LogFile = { size: number; mtimeMs: number }

/** The lines of a check log the pane keeps: the last ones. */
const CHECK_LOG_TAIL_LINES = 400
/** `$.fs.read` refuses a file larger than this. */
const CHECK_LOG_READ_MOST_BYTES = 4 * 1024 * 1024

/** A kept line longer than this is cut: a drawn log line shows at most LOG_LINE_MOST_ROWS rows of the widest pane. */
const TAIL_LINE_MOST_CHARACTERS = 1_000
const LINE_BREAKS = /\r\n?|\n/
const LINE_BREAK = '\n'
/** The line break that ends a log's last line, which starts no line of its own. */
const FINAL_LINE_BREAK = /(?:\r\n?|\n)$/
const DIM: TextStyle = { isDim: true }
const WARNING: TextStyle = { color: colorOf('attention') }
const READING = 'Reading the run…'
const LABEL_COLUMNS = 11
const PARAGRAPH_MOST_ROWS = 200
const COMMAND_MOST_ROWS = 3
const MESSAGE_MOST_ROWS = 2
const PREVIEW_MOST_ROWS = 2
const LOG_LINE_MOST_ROWS = 3
const SPACE_RUNS = / {2,}/g
const ATTEMPT_NUMBER_COLUMNS = 4
const AGENT_ID_COLUMNS = 10
const CLOCK_COLUMNS = 6
const DURATION_COLUMNS = 6
const AGENT_ID_KEPT = 4
const MEBIBYTE = 1024 * 1024
const KILOBYTE = 1_000

const SEVERITY_MARKS: Readonly<Record<Finding['severity'], { letter: string; style: TextStyle }>> = {
  blocker: { letter: 'B', style: { color: colorOf('blocker') } },
  major: { letter: 'M', style: { color: colorOf('attention') } },
  minor: { letter: 'm', style: DIM },
}
const STATE_ORDER: Readonly<Record<Finding['state'], number>> = { open: 0, pending: 1, note: 2, resolved: 3 }
const STATE_WORDS: Readonly<Record<Finding['state'], string>> = {
  open: 'open',
  pending: 'pending: raised in a report not filed yet',
  note: 'note: minor, not blocking',
  resolved: 'resolved',
}


const CHECK_MARKS: Readonly<Record<CheckLog['status'], WorkerMark>> = {
  pass: { glyph: '✓', word: 'pass', style: { color: colorOf('pass') } },
  fail: { glyph: '✗', word: 'fail', style: { color: colorOf('blocked') } },
  unread: { glyph: '⋯', word: 'unread: no result line read yet', style: DIM },
}

/** Why `y` copies nothing for an item whose source names no path. */
const NO_PATH: Readonly<Record<ItemTarget['kind'], string>> = {
  finding: 'No copy: the finding names no file.',
  worker: 'No copy: that request is no longer listed.',
  checkLog: 'No copy: that check log is no longer listed.',
  report: 'No copy: the run has no report.md yet.',
  agent: 'No copy: an agent no request holds names no file.',
  questions: 'No copy: the run has no questions.md.',
}

/** Whether a value read from run data is the one `drawn` shows: the same text once cleaned for drawing. */
export type DrawnMatch = (value: string, drawn: string) => boolean

const isSameText: DrawnMatch = (value, drawn) => value === drawn

const readingBlock = (title: string): DetailBlock => ({ title, rows: () => [line(READING, DIM)] })

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** `label      value`, the value `-` when absent and clipped in the middle so both ends of a path stay readable. */
function fieldLine(label: string, value: string | undefined, width: number, style: TextStyle = {}): Line {
  const prefix = `${label.padEnd(LABEL_COLUMNS - 1)} `
  return [text(prefix, DIM), text(clipMiddle(value || MISSING, Math.max(1, width - prefix.length)), value ? style : DIM)]
}

function markLine(label: string, mark: WorkerMark, width: number): Line {
  return [text(`${label.padEnd(LABEL_COLUMNS - 1)} `, DIM), text(`${mark.glyph} `, mark.style), text(clip(mark.word, Math.max(1, width - LABEL_COLUMNS - 2)))]
}

/** `label      value` with a long value wrapped under itself, at most `mostRows` rows. */
function wrappedField(label: string, value: string | undefined, width: number, mostRows: number, style: TextStyle = {}): Line[] {
  if (!value) return [fieldLine(label, undefined, width)]
  const rows = wrapText(value, Math.max(1, width - LABEL_COLUMNS), mostRows)
  return rows.map((row, index) => [text(index === 0 ? `${label.padEnd(LABEL_COLUMNS - 1)} ` : ' '.repeat(LABEL_COLUMNS), DIM), text(row, style)])
}

/** Plain text wrapped at `width`, each run of spaces drawn as one; `-` when empty. */
function paragraphLines(value: string, width: number): Line[] {
  const words = value.replace(SPACE_RUNS, ' ').trim()
  if (words === '') return [line(MISSING, DIM)]
  return wrapText(words, Math.max(1, width), PARAGRAPH_MOST_ROWS).map(row => line(row))
}

/** The blocks of the item `target` names, from `view`. */
export function itemBlocks(target: ItemTarget, view: ItemView): DetailBlock[] {
  if (target.kind === 'finding') return findingBlocks(target, view)
  if (target.kind === 'worker') return workerBlocks(target, view)
  if (target.kind === 'checkLog') return checkLogBlocks(target, view)
  if (target.kind === 'agent') return agentBlocks(target, view)
  if (target.kind === 'questions') return questionsBlocks(view)
  return reportBlocks(view)
}

/** What the title row names after the way back: the item, and its state where the run says it. */
export function itemHeading(target: ItemTarget, view: ItemView): string {
  if (target.kind === 'finding') {
    const finding = findingOf(target, view.detail?.findings, isSameText)
    return finding ? `Finding ${finding.id} · ${finding.severity} · ${finding.state}` : `Finding ${target.findingId}`
  }
  if (target.kind === 'worker') {
    const request = view.detail?.requests.find(candidate => candidate.id === target.requestId)
    return request ? `Worker ${request.stage} ${whoText(request)} · ${shownWorker(request, overlayAttempts(request, view.workers)).mark.word}` : `Worker ${target.requestId}`
  }
  if (target.kind === 'checkLog') return `Check log ${baseName(target.path)}`
  if (target.kind === 'agent') {
    const shown = shownAgent(target, view)
    return shown ? `Agent ${agentName(shown.agent)} · ${agentMark(shown.agent).word}` : `Agent ${clippedAgentId(target.agentId)}`
  }
  if (target.kind === 'questions') return `${QUESTIONS_NAME} · ${view.run.plan}`
  return `report.md · ${view.run.plan}`
}

/** The pane's tab title for an item, before the frame cleans it. */
export function itemPaneTitle(target: ItemTarget): string {
  if (target.kind === 'finding') return `finding ${target.findingId}`
  if (target.kind === 'worker') return 'worker'
  if (target.kind === 'checkLog') return baseName(target.path)
  if (target.kind === 'agent') return 'agent'
  if (target.kind === 'questions') return QUESTIONS_NAME
  return 'report.md'
}

/** report.md's or questions.md's lines as the view cleaned them, when the item is that file and it holds anything. */
export function itemDocument(target: ItemTarget, view: ItemView): readonly string[] | undefined {
  if (target.kind === 'questions') {
    const questions = view.detail?.questions
    return questions && holdsQuestions(questions) ? questions.lines : undefined
  }
  const report = target.kind === 'report' ? view.detail?.report : undefined
  return report && report.text.trim() !== '' ? report.lines : undefined
}

/**
 * The path `y` copies for `target`, read from `run` and `detail` as they are, raw or cleaned, `isDrawnAs` telling which
 * value the target's drawn ids name: the finding's file, the worker's transcript or else its request file, the check
 * log, report.md, questions.md. Undefined when the source names none.
 */
export function itemPath(target: ItemTarget, run: Run, detail: RunDetail | undefined, isDrawnAs: DrawnMatch): string | undefined {
  if (target.kind === 'finding') return findingOf(target, detail?.findings, isDrawnAs)?.file || undefined
  if (target.kind === 'worker') {
    const request = detail?.requests.find(candidate => isDrawnAs(candidate.id, target.requestId))
    return request && (request.stop?.transcript ?? `${run.runDir}/requests/${request.id}.json`)
  }
  if (target.kind === 'checkLog') return detail?.checkLogs.find(log => isDrawnAs(log.path, target.path))?.path
  if (target.kind === 'agent') return undefined
  if (target.kind === 'questions') return hasQuestionsFile(detail) ? `${run.runDir}/${QUESTIONS_NAME}` : undefined
  return detail?.report ? `${run.runDir}/report.md` : undefined
}

/**
 * Whether the run has a questions.md: the scan read it, or names it in a problem as over the read limit or
 * unreadable.
 */
function hasQuestionsFile(detail: RunDetail | undefined): boolean {
  return detail?.questions !== undefined || (detail?.problems ?? []).some(problem => problem.startsWith(`${QUESTIONS_NAME} `))
}

/** Whether the shown item names a path for `y` to copy. */
export function hasItemPath(target: ItemTarget, view: ItemView): boolean {
  return itemPath(target, view.run, view.detail, isSameText) !== undefined
}

/** The path a copy press puts on the clipboard, or why it copies nothing. */
export function itemCopyOffer(target: ItemTarget, path: string | undefined): Offer {
  if (path === undefined) return { isOffered: false, notice: { text: NO_PATH[target.kind], tone: 'warning' } }
  if (safeText(path) !== path) return { isOffered: false, notice: { text: 'No copy: the path holds a control character.', tone: 'warning' } }
  if (path.includes(REDACTED) || redactSecrets(path) !== path) return { isOffered: false, notice: { text: 'No copy: the path holds what looks like a secret.', tone: 'warning' } }
  return { isOffered: true, text: path }
}

/** The finding `target` names, open before pending, notes and resolved when the ledger holds it twice. */
function findingOf(target: FindingTarget, findings: readonly Finding[] | undefined, isDrawnAs: DrawnMatch): Finding | undefined {
  return findings
    ?.filter(finding => isDrawnAs(finding.stage, target.stage) && isDrawnAs(finding.id, target.findingId) && isDrawnAs(finding.reviewer, target.reviewer))
    .sort((first, second) => STATE_ORDER[first.state] - STATE_ORDER[second.state])[0]
}

function findingBlocks(target: FindingTarget, view: ItemView): DetailBlock[] {
  if (!view.detail) return [readingBlock('FINDING')]
  if (!view.detail.findings) return [{ title: 'FINDING', rows: () => [line('No journal read: the finding is not known.', DIM)] }]
  const finding = findingOf(target, view.detail.findings, isSameText)
  if (!finding) return [{ title: 'FINDING', rows: () => [line(`Finding ${target.findingId} is no longer in the run's ledger.`, WARNING)] }]
  const mark = SEVERITY_MARKS[finding.severity]
  const stage = view.run.stages.find(candidate => candidate.id === finding.stage)
  const stageText = stage && stage.title !== '' && stage.title !== stage.id ? `${finding.stage} ${stage.title}` : finding.stage
  return [
    {
      title: 'FINDING',
      rows: width => [
        [text(`${'severity'.padEnd(LABEL_COLUMNS - 1)} `, DIM), text(mark.letter, mark.style), text(` ${finding.severity}`)],
        fieldLine('state', STATE_WORDS[finding.state], width),
        fieldLine('stage', stageText, width),
        fieldLine('file', finding.file, width),
        fieldLine('reviewer', finding.reviewer, width),
        fieldLine('round', finding.round === undefined ? undefined : `r${finding.round}`, width),
      ],
    },
    { title: 'DESCRIPTION', rows: width => paragraphLines(finding.description, width) },
    { title: 'EVIDENCE', rows: width => paragraphLines(finding.evidence, width) },
    { title: 'FIXED WHEN', rows: width => paragraphLines(finding.fixedWhen, width) },
  ]
}

const knownText = (value: string): string | undefined => value === MISSING ? undefined : value

/** One attempt as the card lists it: the overlay's, or the stop record's agent no event of this process showed. */
type CardAttempt = {
  agentId: string
  via: 'bind' | 'spawn' | 'files'
  label?: string
  firstSeenMs?: number
  ended?: WorkerEnd
  previews: readonly string[]
  /** Set only when the overlay, read at the deck's time, marked the attempt stale: its last activity, no end seen since. */
  quietSinceMs?: number
}

function cardAttemptOf(attempt: WorkerAttempt): CardAttempt {
  return {
    agentId: attempt.agentId,
    via: attempt.boundAt !== undefined ? 'bind' : 'spawn',
    ...(attempt.label !== undefined ? { label: attempt.label } : {}),
    firstSeenMs: firstSeenAt(attempt),
    ...(attempt.ended ? { ended: attempt.ended } : {}),
    ...(attempt.isStale === true ? { quietSinceMs: attempt.lastActiveAt } : {}),
    previews: attempt.previews,
  }
}

const overlayAttempts = (request: RequestRecord, workers: WorkerAttemptsSource | undefined): WorkerAttempt[] => workers?.attempts(request.id) ?? []

/** The overlay's attempts at the request, then the stop record's agent when the overlay never saw it. */
function cardAttempts(request: RequestRecord, workers: WorkerAttemptsSource | undefined): CardAttempt[] {
  const seen = overlayAttempts(request, workers).map(cardAttemptOf)
  const stopAgent = request.stop?.agentId
  if (stopAgent === undefined || seen.some(attempt => attempt.agentId === stopAgent)) return seen
  return [...seen, { agentId: stopAgent, via: 'files', previews: [] }]
}

/** How the card's worker was joined to its request: a bind of any attempt, else a spawn, else the request files alone. */
function joinedVia(attempts: readonly CardAttempt[]): CardAttempt['via'] {
  if (attempts.some(attempt => attempt.via === 'bind')) return 'bind'
  return attempts.some(attempt => attempt.via === 'spawn') ? 'spawn' : 'files'
}

/** `a111…2222`: an agent id's first and last characters, the middle left out. */
function clippedAgentId(agentId: string): string {
  if (agentId.length <= 2 * AGENT_ID_KEPT + 1) return agentId
  return `${agentId.slice(0, AGENT_ID_KEPT)}…${agentId.slice(-AGENT_ID_KEPT)}`
}

/** `cancelled: <reason>`, `complete` or another end; `running` while it runs, NO_END_SEEN once no end of it was seen. */
function endText(request: RequestRecord, shown: ShownWorker): string | undefined {
  if (shown.status === 'running' || shown.status === 'no-end-seen') return shown.mark.word
  if (request.end === 'cancelled') return `cancelled${request.cancelReason ? `: ${request.cancelReason}` : ''}`
  return request.end
}

/** `19:20 · ran 12m`. */
function startText(request: RequestRecord, attempts: readonly WorkerAttempt[], now: number): string | undefined {
  if (request.startedMs === undefined) return undefined
  return `${clock(request.startedMs)} · ran ${workerTimeText(request, attempts, now)}`
}

/** What the newest attempt did last, newest first. */
function previewText(attempts: readonly CardAttempt[]): string | undefined {
  const previews = [...attempts].reverse().find(attempt => attempt.previews.length > 0)?.previews ?? []
  return previews.length > 0 ? previews.join(' · ') : undefined
}

function workerBlocks(target: WorkerTarget, view: ItemView): DetailBlock[] {
  if (!view.detail) return [readingBlock('WORKER')]
  const request = view.detail.requests.find(candidate => candidate.id === target.requestId)
  if (!request) return [{ title: 'WORKER', rows: () => [line(`Request ${target.requestId} is no longer in the run's requests.`, WARNING)] }]
  const attempts = cardAttempts(request, view.workers)
  const seenAttempts = overlayAttempts(request, view.workers)
  const shown = shownWorker(request, seenAttempts)
  const stop = request.stop
  const served = stop ? knownText(choiceText(joinedText(stop.models), joinedText(stop.efforts))) : undefined
  return [
    {
      title: `${request.stage} ${request.role} · ${PHASE_MARKS[phaseOf(request)].word} r${request.round}${request.generation > 0 ? ` g${request.generation}` : ''}`,
      rows: width => [
        markLine('state', shown.mark, width),
        fieldLine('planned', knownText(choiceText(request.planned.model, request.planned.effort)), width),
        fieldLine('served', served, width),
        [text(`${'ctx'.padEnd(LABEL_COLUMNS - 1)} `, DIM), text(MISSING, DIM), text('  output ', DIM), text(MISSING, DIM)],
        fieldLine('started', startText(request, seenAttempts, view.now), width),
        ...wrappedField('ended', endText(request, shown), width, MESSAGE_MOST_ROWS),
        ...wrappedField('last', previewText(attempts), width, PREVIEW_MOST_ROWS),
        fieldLine('request', request.id, width),
        fieldLine('transcript', stop?.transcript, width),
        fieldLine('joined via', joinedVia(attempts), width),
      ],
    },
    {
      title: `ATTEMPTS · ${attempts.length}`,
      rows: width => attempts.length > 0
        ? attempts.flatMap((attempt, index) => attemptLines(attempt, index, attempts.length, { request, target, now: view.now, width }))
        : [line('No attempt seen: this process saw no event of this worker.', DIM)],
    },
  ]
}

type AttemptContext = { request: RequestRecord; target: WorkerTarget; now: number; width: number }

/**
 * How long an attempt ran: its run's own duration once ended; while the request runs, the newest's to now, or to its
 * last activity once the overlay marked it stale.
 */
function attemptDuration(attempt: CardAttempt, isNewest: boolean, context: AttemptContext): string {
  if (attempt.ended) return duration(attempt.ended.durationMs)
  if (!isNewest || context.request.state !== 'running' || attempt.firstSeenMs === undefined) return MISSING
  return duration((attempt.quietSinceMs ?? context.now) - attempt.firstSeenMs)
}

/**
 * How an attempt ended: its run's end as the overlay saw it; while the request runs, `running` for the newest, or
 * NO_END_SEEN once the overlay marked it stale; `retried` for an earlier one Workflow replaced; `stop record only` for
 * the agent no event of this process showed.
 */
function attemptEnd(attempt: CardAttempt, isNewest: boolean, request: RequestRecord): string {
  if (attempt.ended) return `ended ${attempt.ended.reason}`
  if (attempt.via === 'files') return 'stop record only'
  if (!isNewest) return 'retried'
  if (request.state !== 'running') return MISSING
  return attempt.quietSinceMs === undefined ? 'running' : NO_END_SEEN
}

/** `▸ #2  a111…2222 19:05 12m   ended answer`, then the attempt's label and whether the stop record names it. */
function attemptLines(attempt: CardAttempt, index: number, count: number, context: AttemptContext): Line[] {
  const isNewest = index === count - 1
  const isMarked = attempt.agentId === context.target.agentId
  const isStopAgent = attempt.agentId === context.request.stop?.agentId && attempt.via !== 'files'
  const cells = [
    cell(`#${index + 1}`, ATTEMPT_NUMBER_COLUMNS),
    cell(clippedAgentId(attempt.agentId), AGENT_ID_COLUMNS),
    cell(attempt.firstSeenMs === undefined ? MISSING : clock(attempt.firstSeenMs), CLOCK_COLUMNS),
    cell(attemptDuration(attempt, isNewest, context), DURATION_COLUMNS),
  ].join('')
  const room = Math.max(1, context.width - 2)
  const endStyle = attempt.ended && attempt.ended.reason !== 'answer' ? WARNING : {}
  const about = `${attempt.label ?? MISSING}${isStopAgent ? ' · stop record' : ''}`
  return [
    [text(isMarked ? '▸ ' : '  ', DIM), text(clip(cells, room)), text(clip(attemptEnd(attempt, isNewest, context.request), Math.max(0, room - cells.length)), endStyle)],
    line(`${' '.repeat(2 + ATTEMPT_NUMBER_COLUMNS)}${clip(about, Math.max(1, context.width - 2 - ATTEMPT_NUMBER_COLUMNS))}`, DIM),
  ]
}

type ShownAgent = { agent: WorkerAgent; request?: RequestRecord }

function shownAgent(target: AgentTarget, view: ItemView): ShownAgent | undefined {
  const unattributed = view.workers?.unattributed().find(agent => agent.agentId === target.agentId)
  if (unattributed) return { agent: unattributed }
  for (const request of view.detail?.requests ?? []) {
    const attempt = view.workers?.attempts(request.id).find(agent => agent.agentId === target.agentId)
    if (attempt) return { agent: attempt, request }
  }
  return undefined
}

const agentName = (agent: WorkerAgent): string => agent.label ?? clippedAgentId(agent.agentId)

/** How long the agent ran: its run's own duration once ended, else from when it was first seen as worker-cells.ts times it. */
function agentDuration(agent: WorkerAgent, now: number): string {
  return agent.ended ? duration(agent.ended.durationMs) : agentTimeText(agent, now)
}

function agentJoinText(shown: ShownAgent): string {
  const via = shown.agent.boundAt !== undefined ? 'bind' : 'spawn'
  return shown.request ? `${via}, now held by request ${shown.request.id}` : `${via}, no request of the run holds it`
}

function agentBlocks(target: AgentTarget, view: ItemView): DetailBlock[] {
  if (!view.detail) return [readingBlock('AGENT')]
  const shown = shownAgent(target, view)
  if (!shown) return [{ title: 'AGENT', rows: () => [line(`Agent ${clippedAgentId(target.agentId)} is no longer among the run's agents.`, WARNING)] }]
  const { agent } = shown
  return [{
    title: `AGENT · ${agentName(agent)}`,
    rows: width => [
      markLine('state', agentMark(agent), width),
      fieldLine('label', agent.label, width),
      fieldLine('agent', agent.agentId, width),
      fieldLine('started', `${clock(firstSeenAt(agent))} · ran ${agentDuration(agent, view.now)}`, width),
      ...wrappedField('last', agent.previews.length > 0 ? agent.previews.join(' · ') : undefined, width, PREVIEW_MOST_ROWS),
      fieldLine('request', agent.requestId, width),
      ...wrappedField('joined via', agentJoinText(shown), width, MESSAGE_MOST_ROWS),
    ],
  }]
}

function checkLogBlocks(target: CheckLogTarget, view: ItemView): DetailBlock[] {
  if (!view.detail) return [readingBlock('CHECK LOG')]
  const log = view.detail.checkLogs.find(candidate => candidate.path === target.path)
  if (!log) return [{ title: 'CHECK LOG', rows: () => [line(`${baseName(target.path)} is no longer in the run directory.`, WARNING)] }]
  return [
    {
      title: `CHECK · ${log.stage} g${log.generation} r${log.round} #${log.index}`,
      rows: width => [
        markLine('status', CHECK_MARKS[log.status], width),
        fieldLine('check', log.name, width),
        ...wrappedField('command', log.command, width, COMMAND_MOST_ROWS),
        ...wrappedField('message', log.message, width, MESSAGE_MOST_ROWS, log.status === 'fail' ? WARNING : {}),
        fieldLine('written', clock(log.mtimeMs), width),
        fieldLine('file', baseName(log.path), width),
      ],
    },
    tailBlock(view.checkLogTail),
  ]
}

function tailTitle(tail: CheckLogTail | undefined): string {
  if (tail?.kind !== 'read') return 'LOG'
  if (tail.lineCount > tail.lines.length) return `LOG · last ${tail.lines.length} of ${tail.lineCount} lines`
  return `LOG · ${tail.lineCount} line${tail.lineCount === 1 ? '' : 's'}`
}

/** The tail's lines, already plain and redacted, each defanged and wrapped; or one row that says why there are none. */
function tailBlock(tail: CheckLogTail | undefined): DetailBlock {
  return {
    title: tailTitle(tail),
    rows: width => {
      if (!tail) return [line('Reading the log…', DIM)]
      if (tail.kind === 'too-large') return [line(clip(`Not read: ${mebibytes(tail.size)} MiB is over the ${CHECK_LOG_READ_MOST_BYTES / MEBIBYTE} MiB read limit.`, width), WARNING)]
      if (tail.kind === 'unreadable') return wrapText(`Could not read the log: ${redactedRunText(tail.reason)}`, width, MESSAGE_MOST_ROWS).map(row => line(row, WARNING))
      if (tail.lines.length === 0) return [line('The log is empty.', DIM)]
      return tail.lines.flatMap(logLine => indentedLineRows(inertText(logLine), width, LOG_LINE_MOST_ROWS))
    },
  }
}

const mebibytes = (bytes: number): string => (bytes / MEBIBYTE).toFixed(1)

/** Whether a log of `size` bytes may be read whole. */
export function isReadableLogSize(size: number): boolean {
  return size <= CHECK_LOG_READ_MOST_BYTES
}

/** Whether `tail` was taken from the file as `file` describes it now, so reading it again would change nothing. */
export function isTailOf(tail: CheckLogTail, file: LogFile): boolean {
  return tail.size === file.size && tail.mtimeMs === file.mtimeMs
}

/**
 * The tail the pane keeps of a check log read whole: each line with its tabs expanded made safe to draw as safeText
 * makes it, so the redaction reads the very characters each row draws, then every secret of the whole text redacted,
 * so a block that spans lines is caught before the text is cut, then its last CHECK_LOG_TAIL_LINES lines, each cut to
 * a bounded length. No character reference is decoded.
 */
export function checkLogTailOf(path: string, file: LogFile, text: string): CheckLogTail {
  const lines = text === '' ? [] : plainRedactedLines(text)
  const kept = lines.slice(-CHECK_LOG_TAIL_LINES).map(logLine => logLine.length > TAIL_LINE_MOST_CHARACTERS ? `${logLine.slice(0, TAIL_LINE_MOST_CHARACTERS)}…` : logLine)
  return { kind: 'read', path, size: file.size, mtimeMs: file.mtimeMs, lines: kept, lineCount: lines.length }
}

function plainRedactedLines(text: string): string[] {
  const plainText = text.replace(FINAL_LINE_BREAK, '').split(LINE_BREAKS).map(logLine => safeText(expandedTabs(logLine))).join(LINE_BREAK)
  return redactSecrets(plainText).split(LINE_BREAK)
}

function questionsBlocks(view: ItemView): DetailBlock[] {
  const { detail } = view
  if (!detail) return [readingBlock('QUESTIONS.MD')]
  return [{ title: 'QUESTIONS.MD', rows: width => questionsStateLines(detail, width) }]
}

/** questions.md's size or that it is cut short, and the questions it names; else why it lists none. */
function questionsStateLines(detail: RunDetail, width: number): Line[] {
  const { questions } = detail
  if (!questions || !holdsQuestions(questions)) return noQuestionsLines(detail, width)
  const size = questions.isTruncated ? line(clip(cutText(questions), width)) : line(clip(`${QUESTIONS_NAME} · ${sizeText(questions.bytes)}`, width), DIM)
  const ids = questions.items.map(item => item.id)
  const named = ids.length > 0 ? `${ids.length} queued: ${ids.join(' ')}` : 'No ## Q<n> heading: the file is shown whole below.'
  return [size, ...wrapText(named, width, PARAGRAPH_MOST_ROWS).map(row => line(row))]
}

function reportBlocks(view: ItemView): DetailBlock[] {
  const { detail } = view
  if (!detail) return [readingBlock('REPORT.MD')]
  return [{ title: 'REPORT.MD', rows: width => reportStateLines(detail, width) }]
}

const kilobytes = (bytes: number): number => Math.round(bytes / KILOBYTE)

/** `640 bytes` below a kilobyte, else `2 KB`. */
const sizeText = (bytes: number): string => bytes < KILOBYTE ? `${bytes} bytes` : `${kilobytes(bytes)} KB`

/** report.md's size and whether it is cut short, empty, missing or unreadable. */
function reportStateLines(detail: RunDetail, width: number): Line[] {
  const { report } = detail
  if (!report) {
    const problem = detail.problems.find(candidate => /^report\.md\b/.test(candidate))
    if (problem === undefined) return [line('no report.md yet', DIM)]
    return wrapText(`report.md could not be read: ${problem.replace(/^report\.md: /, '')}`, width, MESSAGE_MOST_ROWS).map(row => line(row, WARNING))
  }
  if (report.text.trim() === '') return [line('report.md is empty.', DIM)]
  if (report.isTruncated) return [line(clip(`report.md is ${kilobytes(report.bytes)} KB; the first ${kilobytes(REPORT_CHARS)} KB are shown`, width))]
  return [line(clip(`report.md · ${kilobytes(report.bytes)} KB`, width), DIM)]
}
