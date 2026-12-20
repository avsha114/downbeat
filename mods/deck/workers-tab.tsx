// The Workers tab: every request of the focused run as a worker row, a panel per stage in plan order. A row names
// who worked, the model and effort planned and the effort served, a lane over the run's time filled in the glyph of
// its phase, how long it ran and the flags that need the person; under a running row the dock adds what its worker
// did last. A row's name is a Button that opens its worker card in the detail pane, and `o` opens the card of the
// first flagged row. The agents the overlay could not place follow in their own panel, each name a Button that opens
// its agent card. The mini counts the live and finished workers and shows the first flagged row. Columns go as the
// pane narrows: the lane, the served effort, the plan, then the time. Worker cells are drawn as worker-cells.ts draws
// them. Pure: lines in the deck's line model.
import type { DownbeatProgressRunDetail as RunDetail } from '../progress/types.ts'
import type { FocusedContext, TabDrawing, TabOpening } from './view.tsx'
import type { AgentTarget, WorkerTarget } from './state.ts'
import { cell, clip, displayWidth, fixedSection, line, panel, rowButton, text, type Line, type Section, type Span, type TextStyle } from './layout.ts'
import { colorOf } from './theme.ts'
import { runTab } from './run-tab.tsx'
import { duration } from '../progress/summary.ts'
import { laneSpan, NO_END_SEEN, unattributedRows, workerRows, type LaneSpan, type UnattributedRow, type WorkerAttemptsSource, type WorkerRow } from '../workers/rows.ts'
import {
  agentMark, agentTimeText, FLAG_GAP, flagSpans, laneSpans, PHASE_MARKS, plannedText, servedEffortsText, shownWorker, STATE_MARKS, whoCell, whoText,
  workerTimeText,
} from './worker-cells.ts'

export const workersTab: TabDrawing = { header: runTab.header, body: workersBody, mini: workersMini, flow: 'scrolled', opening: workersOpening }

const DIM: TextStyle = { isDim: true }
const WARNING: TextStyle = { color: colorOf('attention') }
const READING = 'Reading the run\'s workers…'
/** The columns a panel's border and padding take from its width. */
const PANEL_INSET = 4
const GLYPH_COLUMNS = 2
const WHO_MOST_COLUMNS = 25
const WHO_LEAST_COLUMNS = 16
const PLANNED_COLUMNS = 14
const SERVED_COLUMNS = 7
const TIME_COLUMNS = 7
const FLAGS_LEAST_COLUMNS = 6
/** Flags that want more room than this are long: the time column goes before they would be clipped. */
const LONG_FLAGS_ABOVE_COLUMNS = 26
/** A lane narrower than this is not drawn. */
const LANE_LEAST_COLUMNS = 10
/** From this many body columns a running row adds the line that says what its worker did last. */
const PREVIEW_FROM_COLUMNS = 71
const NO_FLAGGED_WORKER = 'No worker is flagged.'

/** Each column's width; zero for a column dropped. The lane is followed by one blank column when drawn. */
type WorkerColumns = { who: number; planned: number; served: number; lane: number; time: number; flags: number }

function workersBody(context: FocusedContext): Section[] {
  const { detail, now } = context.data
  if (!detail) return [fixedSection([line(READING, DIM)])]
  const overlay = context.data.workers ?? NO_WORKERS
  const rows = focusedRows(context, detail)
  const unattributed = unattributedRows(overlay)
  const span = laneSpan(rows, now)
  const contentWidth = context.width - PANEL_INSET
  const columns = workerColumns(contentWidth, rows, unattributed.map(unattributedWho), span)
  const sections: Section[] = [fixedSection([summaryLine(rows, detail), ...legendLines(columns)])]
  if (rows.length === 0 && unattributed.length === 0) return [...sections, fixedSection([line('No worker dispatched yet.', DIM)])]
  const header = headerLine(columns, span)
  const open = (row: WorkerRow) => context.actions.open(workerTarget(context, row))
  for (const [stage, members] of stageGroups(rows)) {
    const lines = members.flatMap(row => [workerLine(row, columns, { span, now, open }), ...previewLines(row, context.width, contentWidth)])
    sections.push(fixedSection(panel(stageTitle(context, stage, members.length), context.width, [header, ...lines])))
  }
  if (unattributed.length === 0) return sections
  const openAgent = (row: UnattributedRow) => context.actions.open(agentTarget(context, row))
  const agentLines = unattributed.map(row => unattributedLine(row, columns, { now, open: openAgent }))
  sections.push(fixedSection(panel(unattributedTitle(unattributed.length), context.width, agentLines)))
  return sections
}

const NO_WORKERS: WorkerAttemptsSource = { attempts: () => [], unattributed: () => [] }

function focusedRows(context: FocusedContext, detail: RunDetail): WorkerRow[] {
  const { focused: run, now } = context.data
  return workerRows(detail.requests, context.data.workers ?? NO_WORKERS, now, run.stages.map(stage => stage.id))
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`

const isLive = (row: WorkerRow): boolean => shownWorker(row.request, row.attempts).isLive

const firstFlaggedRow = (rows: readonly WorkerRow[]): WorkerRow | undefined => rows.find(row => row.flags.length > 0)

function liveAndDoneText(rows: readonly WorkerRow[]): string {
  const live = rows.filter(isLive).length
  const done = rows.filter(row => row.request.state === 'completed').length
  return ` ${live} live · ${done} done`
}

function summaryLine(rows: readonly WorkerRow[], detail: RunDetail): Line {
  const unread = detail.unreadRequests > 0 ? ` · ${plural(detail.unreadRequests, 'request')} not read yet` : ''
  return [text(STATE_MARKS.running.glyph, STATE_MARKS.running.style), text(`${liveAndDoneText(rows)}${unread}`, DIM)]
}

function legendLines(columns: WorkerColumns): Line[] {
  if (columns.lane === 0) return []
  const marks = Object.values(PHASE_MARKS)
  return [marks.flatMap((mark, index) => [...(index > 0 ? [text('  ')] : []), text(mark.glyph, mark.style), text(` ${mark.word}`, DIM)])]
}

function stageGroups(rows: readonly WorkerRow[]): Map<string, WorkerRow[]> {
  const groups = new Map<string, WorkerRow[]>()
  for (const row of rows) {
    const members = groups.get(row.request.stage) ?? []
    members.push(row)
    groups.set(row.request.stage, members)
  }
  return groups
}

function stageTitle(context: FocusedContext, stageId: string, count: number): string {
  const stage = context.data.focused.stages.find(candidate => candidate.id === stageId)
  return `${stageId}${stage && stage.title !== '' ? ` ${stage.title}` : ''} · ${plural(count, 'worker')}`
}

const unattributedTitle = (count: number): string => `UNATTRIBUTED · ${plural(count, 'agent')}`

const flagsText = (row: WorkerRow): string => row.flags.map(flag => flag.text).join(FLAG_GAP)

/** The room the longest of `texts` takes with the gap after it, at least `least`. */
function longestColumns(texts: readonly string[], least: number): number {
  return Math.max(least, ...texts.map(value => displayWidth(value) + 1))
}

/** The flags' room below which the time column goes: all of the room long flags want, else the flags' least. */
const flagsRoomBeforeTime = (flagsWanted: number): number => flagsWanted > LONG_FLAGS_ABOVE_COLUMNS ? flagsWanted : FLAGS_LEAST_COLUMNS

/**
 * The widths at `contentWidth`: the worker names, the request rows' and the unattributed agents' `agentNames` alike,
 * want the room their longest row takes, between the least and the most, and the flags want all the room their longest
 * row takes. The lane takes what the others leave when that is at least LANE_LEAST_COLUMNS, else goes; then, while the
 * flags lack their room, the served effort goes, the names narrow, and the plan goes, the names then taking back what it
 * freed beyond the flags' room; the time goes last, only when the flags would have less than their least, or, when a
 * row's flags are long, less than their room.
 */
function workerColumns(contentWidth: number, rows: readonly WorkerRow[], agentNames: readonly string[], span: LaneSpan | undefined): WorkerColumns {
  const flagsWanted = longestColumns(rows.map(flagsText), FLAGS_LEAST_COLUMNS)
  const whoWanted = Math.min(WHO_MOST_COLUMNS, longestColumns([...rows.map(row => whoText(row.request)), ...agentNames], WHO_LEAST_COLUMNS))
  const columns: WorkerColumns = { who: whoWanted, planned: PLANNED_COLUMNS, served: SERVED_COLUMNS, lane: 0, time: TIME_COLUMNS, flags: 0 }
  const room = () => contentWidth - GLYPH_COLUMNS - columns.who - columns.planned - columns.served - laneColumns(columns) - columns.time
  const laneRoom = room() - flagsWanted - 1
  if (span && laneRoom >= LANE_LEAST_COLUMNS) columns.lane = laneRoom
  if (room() < flagsWanted) columns.served = 0
  if (room() < flagsWanted) columns.who = Math.max(WHO_LEAST_COLUMNS, columns.who - (flagsWanted - room()))
  if (room() < flagsWanted) {
    columns.planned = 0
    columns.who = Math.min(whoWanted, columns.who + Math.max(0, room() - flagsWanted))
  }
  if (room() < flagsRoomBeforeTime(flagsWanted)) columns.time = 0
  columns.who = Math.max(0, Math.min(columns.who, contentWidth - GLYPH_COLUMNS - columns.time))
  columns.flags = Math.max(0, room())
  return columns
}

const laneColumns = (columns: WorkerColumns): number => columns.lane > 0 ? columns.lane + 1 : 0

function headerLine(columns: WorkerColumns, span: LaneSpan | undefined): Line {
  const lane = columns.lane > 0 && span ? cell(`TIMELINE ${duration(span.spanMs)}`, laneColumns(columns)) : ''
  const cells = [
    ' '.repeat(GLYPH_COLUMNS),
    cell('WORKER', columns.who),
    cell('PLANNED', columns.planned),
    cell('SERVED', columns.served),
    lane,
    cell('TIME', columns.time),
    clip('FLAGS', columns.flags),
  ]
  return line(cells.join(''), DIM)
}

function laneCellSpans(row: WorkerRow, columns: WorkerColumns, span: LaneSpan | undefined, now: number): Span[] {
  if (columns.lane === 0 || !span) return []
  return [...laneSpans(row, span, columns.lane, now), text(' ')]
}

/** What a worker row draws beside its columns: the lane's span, the time, and what a press on its name opens. */
type WorkerLineContext = { span: LaneSpan | undefined; now: number; open: (row: WorkerRow) => void }

function workerTarget(context: FocusedContext, row: WorkerRow): WorkerTarget {
  const agentId = row.attempts.at(-1)?.agentId
  return { kind: 'worker', runId: context.data.focused.id, requestId: row.request.id, ...(agentId !== undefined ? { agentId } : {}) }
}

function nameSpans(row: WorkerRow, columns: WorkerColumns, open: (row: WorkerRow) => void): Span[] {
  const name = whoCell(row.request, columns.who)
  const label = name.trimEnd()
  if (label === '') return [text(name)]
  return [rowButton(`open-worker-${row.request.id}`, label, () => open(row)), text(name.slice(label.length))]
}

function workerLine(row: WorkerRow, columns: WorkerColumns, context: WorkerLineContext): Line {
  const { mark } = shownWorker(row.request, row.attempts)
  const { span, now } = context
  return [
    text(`${mark.glyph} `, mark.style),
    ...nameSpans(row, columns, context.open),
    text(`${cell(plannedText(row.request), columns.planned)}${cell(servedEffortsText(row.served), columns.served)}`),
    ...laneCellSpans(row, columns, span, now),
    text(cell(workerTimeText(row.request, row.attempts, now), columns.time)),
    ...flagSpans(row.flags),
  ]
}

function previewLines(row: WorkerRow, width: number, contentWidth: number): Line[] {
  const preview = row.attempts.at(-1)?.previews[0]
  if (!isLive(row) || width < PREVIEW_FROM_COLUMNS || preview === undefined) return []
  return [[text(' '.repeat(GLYPH_COLUMNS)), text(clip(`↳ ${preview}`, contentWidth - GLYPH_COLUMNS), DIM)]]
}

/** What an unattributed agent's row draws beside its columns: the time now, and what a press on its name opens. */
type UnattributedLineContext = { now: number; open: (row: UnattributedRow) => void }

function agentTarget(context: FocusedContext, row: UnattributedRow): AgentTarget {
  return { kind: 'agent', runId: context.data.focused.id, agentId: row.agent.agentId }
}

function unattributedWho(row: UnattributedRow): string {
  const { agent } = row
  return agent.label ?? (agent.requestId === undefined ? `agent ${agent.agentId}` : `request ${agent.requestId.slice(0, 8)}`)
}

function agentNameSpans(row: UnattributedRow, columns: WorkerColumns, open: (row: UnattributedRow) => void): Span[] {
  const name = cell(unattributedWho(row), columns.who)
  const label = name.trimEnd()
  if (label === '') return [text(name)]
  return [rowButton(`open-agent-${row.agent.agentId}`, label, () => open(row)), text(name.slice(label.length))]
}

/** What an unattributed agent's row says after its time: how it ended, that no end of it was seen, or what it did last. */
function unattributedStatusText(row: UnattributedRow): string {
  if (row.agent.ended) return `ended ${row.agent.ended.reason}`
  return row.status === 'no-end-seen' ? NO_END_SEEN : row.preview ?? 'no activity yet'
}

function unattributedLine(row: UnattributedRow, columns: WorkerColumns, context: UnattributedLineContext): Line {
  const { agent } = row
  const mark = agentMark(agent)
  const isWarning = agent.ended !== undefined && agent.ended.reason !== 'answer'
  return [
    text(`${mark.glyph} `, mark.style),
    ...agentNameSpans(row, columns, context.open),
    text(cell(agentTimeText(agent, context.now), TIME_COLUMNS)),
    text(unattributedStatusText(row), isWarning ? WARNING : DIM),
  ]
}

function workersMini(context: FocusedContext): Line[] {
  const { detail } = context.data
  if (!detail) return [line(READING, DIM)]
  const rows = focusedRows(context, detail)
  const summary: Line = [text(STATE_MARKS.running.glyph, STATE_MARKS.running.style), text(liveAndDoneText(rows))]
  const flagged = firstFlaggedRow(rows)
  if (!flagged) return [summary]
  const { mark } = shownWorker(flagged.request, flagged.attempts)
  return [summary, [text(`${mark.glyph} `, mark.style), text(`${flagged.request.stage} ${whoText(flagged.request)}  `), ...flagSpans(flagged.flags)]]
}

function workersOpening(context: FocusedContext): TabOpening {
  const flagged = context.data.detail ? firstFlaggedRow(focusedRows(context, context.data.detail)) : undefined
  if (flagged) return { target: workerTarget(context, flagged) }
  return { none: NO_FLAGGED_WORKER }
}

/**
 * The live workers of the run in focus, for the Workers tab's label: a request whose worker has no end seen is not
 * live. Empty when none runs.
 */
export function workersBadge(detail: RunDetail | undefined, workers: WorkerAttemptsSource = NO_WORKERS): string {
  const live = (detail?.requests ?? []).filter(request => shownWorker(request, workers.attempts(request.id)).isLive).length
  return live > 0 ? String(live) : ''
}
