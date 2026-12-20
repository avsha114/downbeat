// The Log tab: what could not be read of the run, its check logs by stage with the current generation and round first,
// each check's name a Button that opens the log in the detail pane, and every event its journal and request markers
// record, newest first; `o` opens the newest failed check's log. Its mini form is the newest events. Pure: lines in
// the deck's line model.
import type {
  DownbeatProgressCheckLog as CheckLog,
  DownbeatProgressEvent as Event,
  DownbeatProgressRunDetail as RunDetail,
} from '../progress/types.ts'
import type { FocusedContext, TabDrawing, TabOpening } from './view.tsx'
import type { CheckLogTarget } from './state.ts'
import { cell, clip, displayWidth, fixedSection, line, panel, rowButton, text, wrapText, type Line, type Section, type Span, type TextStyle } from './layout.ts'
import { colorOf } from './theme.ts'
import { clock } from '../progress/summary.ts'
import { runTab } from './run-tab.tsx'

export const logTab: TabDrawing = { header: runTab.header, body: logBody, mini: logMini, flow: 'scrolled', opening: logOpening }

const DIM: TextStyle = { isDim: true }
const WARNING: TextStyle = { color: colorOf('attention') }
const READING = 'Reading the run\'s log…'
const NO_EVENTS = 'No events recorded yet.'
const NO_FAILED_CHECK = 'No check has failed.'
/** The most check rows the tab draws; the rest are counted below them. */
const MOST_CHECK_ROWS = 200
const STAGE_MOST_COLUMNS = 8
const GLYPH_COLUMNS = 2
const ROUND_COLUMNS = 7
const TIME_COLUMNS = 5
/** The columns a panel's border and padding take from its width. */
const PANEL_INSET = 4
const PROBLEM_MOST_ROWS = 2
const MESSAGE_MOST_ROWS = 2

const STATUS_MARKS: Readonly<Record<CheckLog['status'], { glyph: string; style: TextStyle }>> = {
  pass: { glyph: '✓', style: { color: colorOf('pass') } },
  fail: { glyph: '✗', style: { color: colorOf('blocked') } },
  unread: { glyph: '⋯', style: DIM },
}

function logBody(context: FocusedContext): Section[] {
  const { detail } = context.data
  if (!detail) return [fixedSection([line(READING, DIM)])]
  const contentWidth = context.width - PANEL_INSET
  const problems = detail.problems.flatMap(problem => wrapText(`! ${problem}`, context.width, PROBLEM_MOST_ROWS).map(row => line(row, WARNING)))
  return [
    ...(problems.length > 0 ? [fixedSection(problems)] : []),
    fixedSection(panel('CHECKS', context.width, checkRows(detail, contentWidth, checkLogOpener(context)), 'current round first')),
    fixedSection(panel('EVENTS', context.width, detail.events.length > 0 ? detail.events.map(event => eventRow(event, contentWidth)) : [line(NO_EVENTS, DIM)], 'newest first')),
  ]
}

function checkLogOpener(context: FocusedContext): (log: CheckLog) => void {
  const runId = context.data.focused.id
  return log => context.actions.open(checkLogTarget(runId, log))
}

const checkLogTarget = (runId: string, log: CheckLog): CheckLogTarget => ({ kind: 'checkLog', runId, path: log.path })

function newestFailedCheck(logs: readonly CheckLog[]): CheckLog | undefined {
  return logs.reduce<CheckLog | undefined>((newest, log) => log.status === 'fail' && (!newest || log.mtimeMs > newest.mtimeMs) ? log : newest, undefined)
}

function logOpening(context: FocusedContext): TabOpening {
  const failed = newestFailedCheck(context.data.detail?.checkLogs ?? [])
  return failed ? { target: checkLogTarget(context.data.focused.id, failed) } : { none: NO_FAILED_CHECK }
}

/** Every stage's check rows, each stage named on its first row, at most MOST_CHECK_ROWS of them. */
function checkRows(detail: RunDetail, contentWidth: number, open: (log: CheckLog) => void): Line[] {
  const checksRunning = detail.checksRunning ?? []
  const stages = [...new Set([...detail.checkLogs.map(log => log.stage), ...checksRunning])]
  if (stages.length === 0) return [line('No check has run yet.', DIM)]
  const stageWidth = Math.min(STAGE_MOST_COLUMNS, Math.max(...stages.map(stage => displayWidth(stage)))) + 1
  const nameWidth = Math.max(0, contentWidth - stageWidth - GLYPH_COLUMNS - ROUND_COLUMNS - TIME_COLUMNS)
  const rows = stages.flatMap(stage => {
    const running = checksRunning.includes(stage) ? [line('◐ checks running', { color: colorOf('running') })] : []
    const logs = currentFirst(detail.checkLogs.filter(log => log.stage === stage)).flatMap(({ log, isCurrent }) => checkLogRows(log, isCurrent, nameWidth, open))
    return [...running, ...logs].map((row, index): Line => [text(index === 0 ? cell(stage, stageWidth) : ' '.repeat(stageWidth)), ...row])
  })
  if (rows.length <= MOST_CHECK_ROWS) return rows
  return [...rows.slice(0, MOST_CHECK_ROWS), line(`${rows.length - MOST_CHECK_ROWS} more check rows not shown`, DIM)]
}

/** A stage's logs of its newest generation and round first, by check, then the older ones, newest first. */
function currentFirst(logs: readonly CheckLog[]): Array<{ log: CheckLog; isCurrent: boolean }> {
  const generation = Math.max(...logs.map(log => log.generation))
  const round = Math.max(...logs.filter(log => log.generation === generation).map(log => log.round))
  const isCurrent = (log: CheckLog): boolean => log.generation === generation && log.round === round
  const older = logs.filter(log => !isCurrent(log)).sort((a, b) => b.generation - a.generation || b.round - a.round || a.index - b.index)
  return [...logs.filter(isCurrent).map(log => ({ log, isCurrent: true })), ...older.map(log => ({ log, isCurrent: false }))]
}

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** The name cell as a Button over the name, dim on an older round, then the padding it leaves in the row's style. */
function nameSpans(log: CheckLog, name: string, open: (log: CheckLog) => void, style: TextStyle): Span[] {
  const label = name.trimEnd()
  if (label === '') return [text(name, style)]
  const button = rowButton(`open-check-log-${baseName(log.path)}`, label, () => open(log))
  return [style.isDim ? { ...button, isDim: true } : button, text(name.slice(label.length), style)]
}

/** `✓ Type check  r1  09:12`, a failed check's message below it, older rounds dim. */
function checkLogRows(log: CheckLog, isCurrent: boolean, nameWidth: number, open: (log: CheckLog) => void): Line[] {
  const mark = STATUS_MARKS[log.status]
  const name = log.name ?? `check ${log.index + 1}`
  const round = `${log.generation > 0 ? `g${log.generation} ` : ''}r${log.round}`
  const style = isCurrent ? {} : DIM
  const row: Line = [
    text(`${mark.glyph} `, isCurrent ? mark.style : DIM),
    ...nameSpans(log, cell(log.status === 'unread' ? `unread: ${name}` : name, nameWidth), open, style),
    text(`${cell(round, ROUND_COLUMNS)}${clock(log.mtimeMs)}`, style),
  ]
  if (log.status !== 'fail' || !log.message) return [row]
  const messageStyle = isCurrent ? mark.style : DIM
  return [row, ...wrapText(log.message, nameWidth + ROUND_COLUMNS + TIME_COLUMNS, MESSAGE_MOST_ROWS).map((message): Line => [text(' '.repeat(GLYPH_COLUMNS)), text(message, messageStyle)])]
}

/** `09:12 4 implementer r0 started`. */
function eventRow(event: Event, width: number): Line {
  const time = `${clock(event.at)} `
  return [text(time, DIM), text(clip(`${event.stage ? `${event.stage} ` : ''}${event.text}`, width - time.length))]
}

function logMini(context: FocusedContext): Line[] {
  const { detail } = context.data
  if (!detail) return [line(READING, DIM)]
  if (detail.events.length === 0) return [line(NO_EVENTS, DIM)]
  return detail.events.map(event => eventRow(event, context.width))
}
