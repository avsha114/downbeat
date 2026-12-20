// The stage drill-down's bodies, one per sub-tab: Brief (why the stage needs the person when it does, then the plan's
// brief line by line as written, its acceptance and files, and the stage's worktree, branch and commits), Review (the
// rounds done and each role's verdicts by round, planned and served choices), Findings (the stage's ledger, open
// first), Checks (its check logs, the current generation and round first), Workers (one row per request of the stage)
// and Timeline (those rows as lanes over the stage's own span). A finding, check log or worker row opens that item's
// drill-down from a Button over its id and title. Each body is a list of titled blocks of rows; the frame draws a block
// as a panel, or its rows bare in the mini. Every value its source lacks draws `-`, and worker cells are drawn as
// worker-cells.ts draws them. Pure: lines in the deck's line model, from run data the frame already cleaned.
import type {
  DownbeatProgressCheckLog as CheckLog,
  DownbeatProgressDispatch as Dispatch,
  DownbeatProgressFinding as Finding,
  DownbeatProgressRequest as RequestRecord,
  DownbeatProgressRun as Run,
  DownbeatProgressRunDetail as RunDetail,
  DownbeatProgressStage as Stage,
} from '../progress/types.ts'
import type { DetailTab } from './keys.ts'
import type { ItemTarget, WorkerTarget } from './state.ts'
import { cell, clip, clipMiddle, displayWidth, line, rowButton, text, wrapText, type Line, type Span, type TextStyle } from './layout.ts'
import { colorOf } from './theme.ts'
import { phaseOf as stagePhaseOf } from './run-tab.tsx'
import { checksByStage } from '../progress/check-logs.ts'
import { clock, duration } from '../progress/summary.ts'
import { laneSpan, workerRows, type LaneSpan, type WorkerAttemptsSource, type WorkerRow } from '../workers/rows.ts'
import {
  choiceText, flagSpans, joinedText, laneSpans, LANE_BACKGROUND, MISSING, PHASE_MARKS, plannedText, servedEffortsText, shownWorker, STATE_MARKS, whoCell,
  whoText, workerTimeText, type ShownWorker,
} from './worker-cells.ts'

/**
 * What a stage's bodies draw from, every string already cleaned: `brief` holds the plan's brief for the stage line by
 * line as written, absent while the plan gives none.
 */
export type StageView = { run: Run; stage: Stage; detail?: RunDetail; workers?: WorkerAttemptsSource; brief?: readonly string[]; now: number }

/** What a press on a row of a stage's sub-tab does: opens the item the row names. */
export type OpenItem = (target: ItemTarget) => void

/** A titled group of rows: drawn as a panel `width + 4` columns wide in the dock and wide layouts, bare in the mini. */
export type DetailBlock = { title: string; rows: (width: number) => Line[] }

const DIM: TextStyle = { isDim: true }
const WARNING: TextStyle = { color: colorOf('attention') }
const READING = 'Reading the run…'
/** A brief's line or an acceptance item is wrapped to at most this many rows; the body scrolls. */
const WRAP_MOST_ROWS = 200
/** A brief's list item: its indentation, its marker and the item's text. */
const LIST_ITEM = /^( *)([-*•]|\d+[.)]) +(.*)$/
const LEADING_SPACES = /^ */
const DESCRIPTION_MOST_ROWS = 3
const ROLE_COLUMNS = 18
const STATUS_COLUMNS = 12
const ROLE_TIME_COLUMNS = 7
const GLYPH_COLUMNS = 2
const SHORT_COMMIT = 12
const SPACE_RUNS = / {2,}/g
const INTEGRATION_STAGE = '_integration'

const BODIES: Readonly<Record<DetailTab, (view: StageView, open: OpenItem) => DetailBlock[]>> = {
  brief: briefBlocks,
  review: reviewBlocks,
  findings: findingsBlocks,
  checks: checksBlocks,
  workers: workersBlocks,
  timeline: timelineBlocks,
}

/** The blocks of the stage's sub-tab `tab`; a press on a finding, check log or worker row calls `open` with its item. */
export function stageBlocks(tab: DetailTab, view: StageView, open: OpenItem): DetailBlock[] {
  return BODIES[tab](view, open)
}

/** What a sub-tab's label counts: the stage's open and pending findings, and its live workers. */
export function detailTabBadge(tab: DetailTab, view: StageView): string {
  if (tab === 'findings') {
    const open = stageFindings(view)?.filter(finding => finding.state === 'open' || finding.state === 'pending').length ?? 0
    return open > 0 ? String(open) : ''
  }
  if (tab === 'workers') {
    const live = stageRequests(view).filter(request => shownRequest(view.workers, request).isLive).length
    return live > 0 ? String(live) : ''
  }
  return ''
}

const readingBlock = (title: string): DetailBlock => ({ title, rows: () => [line(READING, DIM)] })

const stageRequests = (view: StageView): RequestRecord[] => (view.detail?.requests ?? []).filter(request => request.stage === view.stage.id)

const attemptsAt = (workers: WorkerAttemptsSource | undefined, request: RequestRecord) => workers?.attempts(request.id) ?? []

const shownRequest = (workers: WorkerAttemptsSource | undefined, request: RequestRecord): ShownWorker => shownWorker(request, attemptsAt(workers, request))

/** `label  value`, the value `-` when absent and clipped in the middle so both ends of a path stay readable. */
function fieldLine(label: string, value: string | undefined, width: number): Line {
  const prefix = `${label.padEnd(9)} `
  return [text(prefix, DIM), text(clipMiddle(value ?? MISSING, Math.max(1, width - prefix.length)))]
}

/** Plan text, its line breaks already made spaces, wrapped at `width` with each run of spaces drawn as one. */
function wrappedLines(value: string, width: number): Line[] {
  return wrapText(collapsedSpaces(value), Math.max(1, width), WRAP_MOST_ROWS).map(row => line(row))
}

const collapsedSpaces = (value: string): string => value.replace(SPACE_RUNS, ' ').trim()

/** `◦ text` wrapped under its bullet. */
function bulletLines(value: string, width: number): Line[] {
  return wrappedLines(value, width - 2).map((row, index) => [text(index === 0 ? '◦ ' : '  ', DIM), ...row])
}

/** What the plan asks of a stage beyond its brief; the integration gate's contract holds no acceptance. */
type PlannedContract = { acceptance?: string[]; files?: string[] }

/** The plan's contract for the stage: its own entry, or the plan's integration contract for the integration gate. */
function plannedContract(view: StageView): PlannedContract | undefined {
  const plan = view.detail?.plan
  if (view.stage.id !== INTEGRATION_STAGE) return plan?.stages.find(candidate => candidate.id === view.stage.id)
  const files = plan?.integration?.files
  return plan?.integration ? { ...(files !== undefined ? { files } : {}) } : undefined
}

const countText = (values: readonly string[] | undefined): string => values === undefined ? MISSING : String(values.length)

function keptBriefLines(lines: readonly string[]): string[] {
  const kept = lines.filter((value, index) => value.trim() !== '' || (index > 0 && lines[index - 1]?.trim() !== ''))
  while (kept.length > 0 && kept[0]?.trim() === '') kept.shift()
  while (kept.length > 0 && kept.at(-1)?.trim() === '') kept.pop()
  return kept
}

function hangingRows(value: string, first: string, rest: string, width: number): Line[] {
  const room = Math.max(1, width - displayWidth(first))
  return wrapText(collapsedSpaces(value), room, WRAP_MOST_ROWS).map((row, index) => [text(index === 0 ? first : rest), text(row)])
}

function briefLineRows(value: string, width: number): Line[] {
  if (value.trim() === '') return [line('')]
  const most = Math.floor(width / 2)
  const item = LIST_ITEM.exec(value)
  if (item) {
    const head = `${' '.repeat(Math.min(most, item[1]?.length ?? 0))}${item[2] ?? ''} `
    return hangingRows(item[3] ?? '', head, ' '.repeat(Math.min(most, displayWidth(head))), width)
  }
  const indent = ' '.repeat(Math.min(most, LEADING_SPACES.exec(value)?.[0].length ?? 0))
  return hangingRows(value, indent, indent, width)
}

function briefRows(lines: readonly string[] | undefined, width: number): Line[] {
  const kept = keptBriefLines(lines ?? [])
  if (kept.length === 0) return [line(MISSING, DIM)]
  return kept.flatMap(value => briefLineRows(value, width))
}

function needsPersonBlocks(view: StageView): DetailBlock[] {
  const phase = stagePhaseOf(view.stage, view.run, view.detail?.checksRunning ?? [])
  if (phase !== 'blocked' && phase !== 'repair') return []
  const reasons = [...new Set([view.detail?.stages?.[view.stage.id]?.reason, view.stage.error])].filter((reason): reason is string => reason !== undefined && reason.trim() !== '')
  if (reasons.length === 0) return []
  return [{
    title: `NEEDS YOU · ${phase}`,
    rows: width => reasons.flatMap(reason => wrapText(collapsedSpaces(reason), Math.max(1, width), DESCRIPTION_MOST_ROWS).map(row => line(row, WARNING))),
  }]
}

function briefBlocks(view: StageView): DetailBlock[] {
  const { detail, stage } = view
  if (!detail) return [readingBlock('BRIEF')]
  const planned = plannedContract(view)
  const acceptance = planned?.acceptance ?? []
  const files = planned?.files ?? []
  const meta = detail.stages?.[stage.id]
  return [
    ...needsPersonBlocks(view),
    { title: 'BRIEF', rows: width => briefRows(view.brief, width) },
    {
      title: `ACCEPTANCE · ${countText(planned?.acceptance)}`,
      rows: width => acceptance.length > 0 ? acceptance.flatMap(item => bulletLines(item, width)) : [line(MISSING, DIM)],
    },
    {
      title: `FILES · ${countText(planned?.files)}`,
      rows: width => files.length > 0 ? files.map(file => line(clipMiddle(file, width))) : [line(MISSING, DIM)],
    },
    {
      title: 'STAGE',
      rows: width => [
        fieldLine('worktree', meta?.worktree, width),
        fieldLine('branch', meta?.branch, width),
        fieldLine('base', meta?.base?.slice(0, SHORT_COMMIT), width),
        fieldLine('head', meta?.head?.slice(0, SHORT_COMMIT), width),
      ],
    },
  ]
}

type Verdict = NonNullable<Dispatch['verdict']>

const VERDICT_MARKS: Readonly<Record<Verdict, { glyph: string; style: TextStyle }>> = {
  pass: { glyph: '✓', style: { color: colorOf('pass') } },
  changes: { glyph: '✗', style: { color: colorOf('attention') } },
  incomplete: { glyph: '?', style: { color: colorOf('attention') } },
}

const IMPLEMENTER = 'implementer'

/** What one role did on the stage: its finished dispatches and its requests, oldest first. */
type RoleRecord = { role: string; dispatches: Dispatch[]; requests: RequestRecord[] }

/** The implementer, then the panel's reviewers, then any other role the stage dispatched, each once. */
function stageRoles(view: StageView, dispatches: readonly Dispatch[], requests: readonly RequestRecord[]): RoleRecord[] {
  const meta = view.detail?.stages?.[view.stage.id]
  const roles = [...new Set([IMPLEMENTER, ...(meta?.reviewers ?? []), ...view.stage.panel, ...dispatches.map(row => row.role), ...requests.map(request => request.role)])]
  return roles.map(role => ({ role, dispatches: dispatches.filter(row => row.role === role), requests: requests.filter(request => request.role === role) }))
}

/** The latest verdict of each round the role gave one in, by round. */
function verdictsByRound(record: RoleRecord): Array<{ round: number; verdict: Verdict }> {
  const latest = new Map<number, Verdict>()
  for (const row of record.dispatches) if (row.verdict !== undefined) latest.set(row.round, row.verdict)
  return [...latest].sort(([first], [second]) => first - second).map(([round, verdict]) => ({ round, verdict }))
}

type RoleStatus = { glyph: string; word: string; style: TextStyle }

/**
 * The role's state now: a running request first, or one with no end seen, else its latest verdict or finished dispatch,
 * else its latest request.
 */
function roleStatus(record: RoleRecord, workers: WorkerAttemptsSource | undefined): RoleStatus {
  const request = record.requests.at(-1)
  const dispatch = record.dispatches.at(-1)
  const shown = request && shownRequest(workers, request)
  if (shown?.status === 'no-end-seen') return shown.mark
  if (request && shown?.isLive) return { ...shown.mark, word: `${shown.mark.word} r${request.round}` }
  if (dispatch?.verdict !== undefined) return { ...VERDICT_MARKS[dispatch.verdict], word: `${dispatch.verdict} r${dispatch.round}` }
  if (dispatch) return { ...STATE_MARKS.completed, word: `done r${dispatch.round}` }
  if (request && shown) return { ...shown.mark, word: `${shown.mark.word} r${request.round}` }
  return { glyph: '◦', word: 'not yet', style: DIM }
}

/** `claude-opus-4-1·high` from the receipt's served models and efforts, else the stop record's; `-` when neither says. */
function roleServedText(record: RoleRecord): string {
  const dispatch = [...record.dispatches].reverse().find(row => row.served.models.length > 0 || row.served.efforts.length > 0)
  if (dispatch) return choiceText(joinedText(dispatch.served.models), joinedText(dispatch.served.efforts))
  const stop = [...record.requests].reverse().find(request => request.stop && (request.stop.models.length > 0 || request.stop.efforts.length > 0))?.stop
  return stop ? choiceText(joinedText(stop.models), joinedText(stop.efforts)) : MISSING
}

function rolePlannedText(record: RoleRecord): string {
  const planned = record.requests.at(-1)?.planned ?? record.dispatches.at(-1)?.planned
  return planned ? choiceText(planned.model, planned.effort) : MISSING
}

/**
 * How long the role's latest worker ran: to now while it runs, to its last activity once no end of it was seen; `-`
 * when no time is recorded.
 */
function roleTime(record: RoleRecord, workers: WorkerAttemptsSource | undefined, now: number): string {
  const request = record.requests.at(-1)
  if (request?.state === 'running' && request.startedMs !== undefined) return workerTimeText(request, attemptsAt(workers, request), now)
  const dispatch = record.dispatches.at(-1)
  if (dispatch?.durationMs !== undefined) return duration(dispatch.durationMs)
  if (request?.startedMs !== undefined && request.endedMs !== undefined) return duration(request.endedMs - request.startedMs)
  return MISSING
}

/** `r0 ✗ r1 ✓`: the latest verdict of each round, its glyph in the verdict's colour. */
function verdictSpans(record: RoleRecord): Span[] {
  return verdictsByRound(record).flatMap(({ round, verdict }, index) => [
    text(`${index > 0 ? ' ' : ''}r${round} `, DIM),
    text(VERDICT_MARKS[verdict].glyph, VERDICT_MARKS[verdict].style),
  ])
}

/**
 * Two rows per role: its state, how long its latest worker ran and its verdict per round, then the model and effort
 * it was planned and served.
 */
function roleLines(record: RoleRecord, view: StageView, width: number): Line[] {
  const status = roleStatus(record, view.workers)
  const roleWidth = Math.min(ROLE_COLUMNS, Math.max(1, width - GLYPH_COLUMNS))
  const choices = `planned ${rolePlannedText(record)} · served ${roleServedText(record)}`
  return [
    [
      text(`${status.glyph} `, status.style),
      text(cell(record.role, roleWidth)),
      text(cell(status.word, STATUS_COLUMNS), status.style),
      text(cell(roleTime(record, view.workers, view.now), ROLE_TIME_COLUMNS)),
      ...verdictSpans(record),
    ],
    line(`${' '.repeat(GLYPH_COLUMNS)}${clip(choices, Math.max(1, width - GLYPH_COLUMNS))}`, DIM),
  ]
}

function reviewBlocks(view: StageView): DetailBlock[] {
  const { detail, stage } = view
  if (!detail) return [readingBlock('REVIEW')]
  const meta = detail.stages?.[stage.id]
  const dispatches = (detail.dispatches ?? []).filter(row => row.stage === stage.id)
  const records = stageRoles(view, dispatches, stageRequests(view))
  const rounds = meta?.rounds === undefined ? MISSING : String(meta.rounds)
  const summary = `rounds done ${rounds} · now r${stage.round} · review ${meta?.reviewStatus ?? stage.review ?? MISSING}`
  return [{
    title: 'REVIEW',
    rows: width => [
      line(clip(summary, width), DIM),
      ...(meta?.reason ? wrapText(meta.reason, width, DESCRIPTION_MOST_ROWS).map(row => line(row, WARNING)) : []),
      ...(detail.dispatches ? [] : [line('No journal read: verdicts -', DIM)]),
      ...records.flatMap(record => roleLines(record, view, width)),
    ],
  }]
}

const SEVERITY_MARKS: Readonly<Record<Finding['severity'], { letter: string; style: TextStyle }>> = {
  blocker: { letter: 'B', style: { color: colorOf('blocker') } },
  major: { letter: 'M', style: { color: colorOf('attention') } },
  minor: { letter: 'm', style: DIM },
}
const STATE_ORDER: Readonly<Record<Finding['state'], number>> = { open: 0, pending: 1, note: 2, resolved: 3 }
const SEVERITY_ORDER: Readonly<Record<Finding['severity'], number>> = { blocker: 0, major: 1, minor: 2 }

/** The stage's findings, open first, then pending, notes and resolved, each group blockers first; absent with no journal. */
function stageFindings(view: StageView): Finding[] | undefined {
  return view.detail?.findings
    ?.filter(finding => finding.stage === view.stage.id)
    .sort((first, second) => STATE_ORDER[first.state] - STATE_ORDER[second.state] || SEVERITY_ORDER[first.severity] - SEVERITY_ORDER[second.severity])
}

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

function rowWithButton(prefix: Span[], id: string, label: string, suffix: string, width: number, onPress: () => void): Line {
  const used = prefix.reduce((columns, span) => columns + (span.kind === 'text' ? displayWidth(span.text) : 0), 0)
  const drawnLabel = clip(label, Math.max(1, width - used))
  const drawnSuffix = clip(suffix, Math.max(0, width - used - displayWidth(drawnLabel)))
  return [...prefix, rowButton(id, drawnLabel, onPress), ...(drawnSuffix === '' ? [] : [text(drawnSuffix)])]
}

function uniqueIds(): (base: string) => string {
  const counts = new Map<string, number>()
  return base => {
    const count = (counts.get(base) ?? 0) + 1
    counts.set(base, count)
    return count === 1 ? base : `${base}-${count}`
  }
}

function findingLines(finding: Finding, width: number, press: { id: string; open: () => void }): Line[] {
  const mark = SEVERITY_MARKS[finding.severity]
  const round = finding.round === undefined ? '' : ` · r${finding.round}`
  const head = rowWithButton(
    [text(mark.letter, mark.style), text(` ${finding.state}  `)], press.id, `${finding.id} · ${finding.reviewer || MISSING}`,
    `${round} · ${baseName(finding.file) || MISSING}`, width, press.open,
  )
  const description = wrapText(finding.description || MISSING, Math.max(1, width - 2), DESCRIPTION_MOST_ROWS).map(row => line(`  ${row}`))
  const fixedWhen = finding.state === 'resolved' ? [] : [line(`  ${clip(`fixed when: ${finding.fixedWhen || MISSING}`, Math.max(1, width - 2))}`, DIM)]
  return [head, ...description, ...fixedWhen]
}

function findingsBlocks(view: StageView, open: OpenItem): DetailBlock[] {
  if (!view.detail) return [readingBlock('FINDINGS')]
  const findings = stageFindings(view)
  if (!findings) return [{ title: 'FINDINGS', rows: () => [line('No journal read: findings -', DIM)] }]
  const openCount = findings.filter(finding => finding.state === 'open' || finding.state === 'pending').length
  return [{
    title: `FINDINGS · ${openCount} open · ${findings.length} in all`,
    rows: width => {
      if (findings.length === 0) return [line('No finding raised on this stage.', DIM)]
      const idOf = uniqueIds()
      return findings.flatMap(finding => findingLines(finding, width, {
        id: idOf(`open-finding-${finding.state}-${finding.stage}-${finding.reviewer}-${finding.id}`),
        open: () => open({ kind: 'finding', runId: view.run.id, stage: finding.stage, findingId: finding.id, reviewer: finding.reviewer }),
      }))
    },
  }]
}

const CHECK_MARKS: Readonly<Record<CheckLog['status'], { glyph: string; word: string; style: TextStyle }>> = {
  pass: { glyph: '✓', word: 'pass', style: { color: colorOf('pass') } },
  fail: { glyph: '✗', word: 'fail', style: { color: colorOf('blocked') } },
  unread: { glyph: '⋯', word: 'unread', style: DIM },
}

/** The stage's check logs: the current generation and round first, then older rounds newest first, each by index. */
function orderedLogs(logs: readonly CheckLog[]): CheckLog[] {
  return [...logs].sort((first, second) => second.generation - first.generation || second.round - first.round || first.index - second.index)
}

function checkLine(log: CheckLog, width: number, open: OpenItem, runId: string): Line[] {
  const mark = CHECK_MARKS[log.status]
  const name = log.name ?? log.command ?? MISSING
  const head = rowWithButton(
    [text(mark.glyph, mark.style), text(` ${mark.word.padEnd(6)} `)], `open-check-log-${baseName(log.path)}`, `g${log.generation} r${log.round} #${log.index}  ${name}`,
    '', width, () => open({ kind: 'checkLog', runId, path: log.path }),
  )
  const message = log.message ? [line(`  ${clip(log.message, Math.max(1, width - 2))}`, log.status === 'fail' ? WARNING : DIM)] : []
  return [head, ...message]
}

/** The plan's checks the current round has no log of yet, as rows that say so. */
function missingCheckLines(view: StageView, current: readonly CheckLog[], width: number): Line[] {
  const planned = checksByStage(view.detail?.plan).get(view.stage.id) ?? []
  const logged = new Set(current.map(log => log.index))
  return planned.flatMap((check, index) => logged.has(index) ? [] : [line(clip(`◦ no log #${index}  ${check.name}`, width), DIM)])
}

function checksBlocks(view: StageView, open: OpenItem): DetailBlock[] {
  const { detail, stage } = view
  if (!detail) return [readingBlock('CHECKS')]
  const logs = orderedLogs(detail.checkLogs.filter(log => log.stage === stage.id))
  const first = logs[0]
  const current = first ? logs.filter(log => log.generation === first.generation && log.round === first.round) : []
  const older = logs.slice(current.length)
  const passed = current.filter(log => log.status === 'pass').length
  const isRunning = detail.checksRunning?.includes(stage.id) ?? false
  const title = first ? `CHECKS · g${first.generation} r${first.round} · ${passed}/${current.length} pass` : 'CHECKS'
  const drawLog = (width: number) => (log: CheckLog) => checkLine(log, width, open, view.run.id)
  return [{
    title,
    rows: width => [
      ...(isRunning ? [line('◐ checks running', { color: colorOf('running') })] : []),
      ...(logs.length === 0 && !isRunning ? [line('No check log yet.', DIM)] : []),
      ...current.flatMap(drawLog(width)),
      ...missingCheckLines(view, current, width),
      ...(older.length > 0 ? [line(`earlier rounds · ${older.length}`, DIM), ...older.flatMap(drawLog(width))] : []),
    ],
  }]
}

const NO_WORKERS: WorkerAttemptsSource = { attempts: () => [], unattributed: () => [] }

const LEGEND = [...Object.values(PHASE_MARKS).map(mark => `${mark.glyph} ${mark.word}`), '▪ check'].join('  ')
const CHECK_MARK = '▪'

const WHO_MOST_COLUMNS = 25
const WHO_LEAST_COLUMNS = 16
const PLANNED_COLUMNS = 14
const SERVED_COLUMNS = 8
const TIME_COLUMNS = 7
const FLAGS_LEAST_COLUMNS = 8
/** From this many content columns a running row adds what its worker did last. */
const PREVIEW_FROM_COLUMNS = 67

function stageWorkerRows(view: StageView): WorkerRow[] {
  return workerRows(stageRequests(view), view.workers ?? NO_WORKERS, view.now, [view.stage.id])
}

/** The room the longest name wants, a blank column after it included, between the least and the most. */
function whoColumns(rows: readonly WorkerRow[]): number {
  return Math.min(WHO_MOST_COLUMNS, Math.max(WHO_LEAST_COLUMNS, ...rows.map(row => displayWidth(whoText(row.request)) + 1)))
}

type WorkerColumns = { who: number; planned: number; served: number; time: number }

/** The served effort goes first as the pane narrows, then the plan, so the flags keep their least room. */
function workerColumns(width: number, rows: readonly WorkerRow[]): WorkerColumns {
  const columns = { who: Math.min(whoColumns(rows), Math.max(1, width - GLYPH_COLUMNS)), planned: PLANNED_COLUMNS, served: SERVED_COLUMNS, time: TIME_COLUMNS }
  const flagsRoom = () => width - GLYPH_COLUMNS - columns.who - columns.planned - columns.served - columns.time
  if (flagsRoom() < FLAGS_LEAST_COLUMNS) columns.served = 0
  if (flagsRoom() < FLAGS_LEAST_COLUMNS) columns.planned = 0
  if (flagsRoom() < 0) columns.time = 0
  return columns
}

function workerTarget(runId: string, row: WorkerRow): WorkerTarget {
  const agentId = row.attempts.at(-1)?.agentId
  return { kind: 'worker', runId, requestId: row.request.id, ...(agentId !== undefined ? { agentId } : {}) }
}

function workerNameSpans(row: WorkerRow, width: number, open: () => void): Span[] {
  const name = whoCell(row.request, width)
  const label = name.trimEnd()
  if (label === '') return [text(name)]
  return [rowButton(`open-worker-${row.request.id}`, label, open), text(name.slice(label.length))]
}

const isLiveRow = (row: WorkerRow): boolean => shownWorker(row.request, row.attempts).isLive

function workerLines(row: WorkerRow, columns: WorkerColumns, width: number, now: number, open: () => void): Line[] {
  const { mark, isLive } = shownWorker(row.request, row.attempts)
  const time = workerTimeText(row.request, row.attempts, now)
  const cells = `${cell(plannedText(row.request), columns.planned)}${cell(servedEffortsText(row.served), columns.served)}${cell(time, columns.time)}`
  const preview = row.attempts.at(-1)?.previews[0]
  const previewLine: Line[] = isLive && preview !== undefined && width >= PREVIEW_FROM_COLUMNS
    ? [[text(' '.repeat(GLYPH_COLUMNS)), text(clip(`↳ ${preview}`, width - GLYPH_COLUMNS), DIM)]]
    : []
  return [[text(`${mark.glyph} `, mark.style), ...workerNameSpans(row, columns.who, open), text(cells), ...flagSpans(row.flags)], ...previewLine]
}

function workersBlocks(view: StageView, open: OpenItem): DetailBlock[] {
  if (!view.detail) return [readingBlock('WORKERS')]
  const rows = stageWorkerRows(view)
  const live = rows.filter(isLiveRow).length
  return [{
    title: `WORKERS · ${live} live · ${rows.length} in all`,
    rows: width => {
      if (rows.length === 0) return [line('No worker dispatched for this stage yet.', DIM)]
      const columns = workerColumns(width, rows)
      const header = `${' '.repeat(GLYPH_COLUMNS)}${cell('WORKER', columns.who)}${cell('PLANNED', columns.planned)}${cell('SERVED', columns.served)}${cell('TIME', columns.time)}FLAGS`
      return [line(clip(header, width), DIM), ...rows.flatMap(row => workerLines(row, columns, width, view.now, () => open(workerTarget(view.run.id, row))))]
    },
  }]
}

/** `13:20 to now` while a worker runs, else `13:20 to 13:58`. */
function spanText(rows: readonly WorkerRow[], span: LaneSpan): string {
  return `${clock(span.startMs)} to ${rows.some(isLiveRow) ? 'now' : clock(span.startMs + span.spanMs)}`
}

/** `checks  ──▪──────▪──`: each check log of the stage at the column its write falls in, when any falls in the span. */
function checkLane(view: StageView, span: LaneSpan, labelWidth: number, laneWidth: number): Line[] {
  const columns = new Set((view.detail?.checkLogs ?? [])
    .filter(log => log.stage === view.stage.id && log.mtimeMs >= span.startMs && log.mtimeMs <= span.startMs + span.spanMs)
    .map(log => Math.min(laneWidth - 1, Math.floor((log.mtimeMs - span.startMs) * laneWidth / span.spanMs))))
  if (columns.size === 0) return []
  const lane = Array.from({ length: laneWidth }, (_, column) => columns.has(column) ? CHECK_MARK : LANE_BACKGROUND).join('')
  return [[text(cell('checks', labelWidth)), text(lane, DIM)]]
}

function timelineBlocks(view: StageView): DetailBlock[] {
  if (!view.detail) return [readingBlock('TIMELINE')]
  const rows = stageWorkerRows(view)
  const span = laneSpan(rows, view.now)
  if (!span) return [{ title: 'TIMELINE', rows: () => [line('No worker of this stage has started.', DIM)] }]
  return [{
    title: `TIMELINE · ${spanText(rows, span)} · ${duration(span.spanMs)}`,
    rows: width => {
      const labelWidth = Math.min(whoColumns(rows), Math.floor(width / 3))
      const laneWidth = Math.max(1, width - labelWidth)
      return [
        ...rows.map(row => [text(whoCell(row.request, labelWidth)), ...laneSpans(row, span, laneWidth, view.now)]),
        ...checkLane(view, span, labelWidth, laneWidth),
        line(clip(LEGEND, width), DIM),
      ]
    },
  }]
}
