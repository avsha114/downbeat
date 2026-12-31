// The Report tab: the run's estimated list-price cost, the worker-usage estimate per stage, whether report.md is whole,
// cut short, empty, missing or unreadable, and report.md itself, drawn as plain rows below the deck's controls from the
// lines the view cleaned. Where report.md holds anything its name is a Button that opens it in the detail pane. Its
// mini form is the cost line, report.md's state and the per-stage costs. Pure: lines in the deck's line model.
import type { DownbeatProgressCost as Cost, DownbeatProgressRunDetail as RunDetail } from '../progress/types.ts'
import type { FocusedContext, TabDrawing } from './view.tsx'
import {
  cell, displayWidth, fixedSection, isGlance, line, padStart, panel, rowButton, text, wrapText, type ButtonSpan, type Line, type Section, type TextStyle,
} from './layout.ts'
import { colorOf } from './theme.ts'
import { dollars } from '../progress/summary.ts'
import { REPORT_CHARS } from '../progress/report-file.ts'
import { runTab } from './run-tab.tsx'

export const reportTab: TabDrawing = { header: runTab.header, body: reportBody, mini: reportMini, flow: 'scrolled', document: reportDocument }

const DIM: TextStyle = { isDim: true }
const WARNING: TextStyle = { color: colorOf('attention') }
const READING = 'Reading the run\'s report…'
const COST_COLUMNS = 10
const STAGE_MOST_COLUMNS = 8
/** The columns a panel's border and padding take from its width. */
const PANEL_INSET = 4
const COST_MOST_ROWS = 2
const PROBLEM_MOST_ROWS = 3
const DIVIDER_HEAD = '── '
const REPORT_NAME = 'report.md'

function reportBody(context: FocusedContext): Section[] {
  const { detail } = context.data
  if (!detail) return [fixedSection([line(READING, DIM)])]
  const stageCosts = stageCostRows(context, context.width - PANEL_INSET)
  return [
    fixedSection(wrapText(costSummary(detail.cost), context.width, COST_MOST_ROWS).map(row => line(row))),
    ...(stageCosts.length > 0 ? [fixedSection(panel('COST BY STAGE', context.width, stageCosts, 'worker usage'))] : []),
    fixedSection(reportStateLines(detail, context.width, reportButton(context))),
  ]
}

/** `report.md` as a Button that opens report.md in the detail pane, dim as the text beside it. */
function reportButton(context: FocusedContext): ButtonSpan {
  const runId = context.data.focused.id
  return { ...rowButton('open-report', REPORT_NAME, () => context.actions.open({ kind: 'report', runId })), isDim: true }
}

/** report.md's lines as the view cleaned them, when the run has a report that holds anything. */
function reportDocument(context: FocusedContext): readonly string[] | undefined {
  const report = context.data.detail?.report
  return report && report.text.trim() !== '' ? report.lines : undefined
}

/** `~$25.90 est. for 17 of 17 dispatches · list prices 2026-10-02 · not an invoice`, or `cost unavailable`. */
function costSummary(cost: Cost | undefined): string {
  if (!cost || cost.isUnavailable || cost.estimatedUsd === undefined) return 'cost unavailable'
  const share = cost.priced !== undefined && cost.dispatches !== undefined ? ` for ${cost.priced} of ${cost.dispatches} dispatches` : ''
  const prices = cost.retrieved ? ` · list prices ${cost.retrieved}` : ''
  return `~${dollars(cost.estimatedUsd)} est.${share}${prices} · not an invoice`
}

/** Each stage report.md prices, in the run's stage order: its id, its title and its summed estimate. */
function stageCostRows(context: FocusedContext, contentWidth: number): Line[] {
  const { focused: run, detail } = context.data
  const byStage = detail?.cost?.byStage ?? {}
  const ids = [...new Set([...run.stages.map(stage => stage.id), ...Object.keys(byStage)])]
  const priced = ids.flatMap(id => {
    const sum = byStage[id]
    return sum ? [{ id, sum }] : []
  })
  if (priced.length === 0) return []
  const idWidth = Math.min(STAGE_MOST_COLUMNS, Math.max(...priced.map(({ id }) => displayWidth(id)))) + 1
  const titleWidth = Math.max(0, contentWidth - idWidth - COST_COLUMNS)
  const rows = priced.map(({ id, sum }) => {
    const title = run.stages.find(stage => stage.id === id)?.title ?? ''
    return line(`${cell(id, idWidth)}${cell(title, titleWidth)}${padStart(`${dollars(sum.usd)}${sum.isPartial ? '+' : ''}`, COST_COLUMNS)}`)
  })
  return priced.some(({ sum }) => sum.isPartial) ? [...rows, line('+ some of the stage\'s worker usage is unpriced', DIM)] : rows
}

/** Whether report.md is cut short, empty, missing or unreadable, and the rule above it, `report.md` its Button, when it is drawn. */
function reportStateLines(detail: RunDetail, width: number, open: ButtonSpan): Line[] {
  const { report } = detail
  if (!report) return missingReportLines(detail.problems, width)
  if (report.text.trim() === '') return [line('report.md is empty.', DIM)]
  const truncation = report.isTruncated ? [line(`report.md is ${kilobytes(report.bytes)} KB; the first ${kilobytes(REPORT_CHARS)} KB are shown`)] : []
  const rule = '─'.repeat(Math.max(0, width - displayWidth(DIVIDER_HEAD) - displayWidth(REPORT_NAME) - 1))
  return [...truncation, [text(DIVIDER_HEAD, DIM), open, text(` ${rule}`, DIM)]]
}

/** `report.md could not be read: <problem>` when the scan says why, else `no report.md yet`. */
function missingReportLines(problems: readonly string[], width: number): Line[] {
  const problem = problems.find(candidate => /^report\.md\b/.test(candidate))
  if (problem === undefined) return [line('no report.md yet', DIM)]
  return wrapText(`report.md could not be read: ${problem.replace(/^report\.md: /, '')}`, width, PROBLEM_MOST_ROWS).map(row => line(row, WARNING))
}

const kilobytes = (bytes: number): number => Math.round(bytes / 1_000)

function reportMini(context: FocusedContext): Line[] {
  const { detail } = context.data
  if (!detail) return [line(READING, DIM)]
  return [line(costSummary(detail.cost)), ...miniReportLines(context, detail), ...stageCostRows(context, context.width)]
}

/** In the mini, report.md's size and how to read it, `report.md` its Button, or why there is none to read. */
function miniReportLines(context: FocusedContext, detail: RunDetail): Line[] {
  const { report } = detail
  if (!report) return missingReportLines(detail.problems, context.width).slice(0, 1)
  if (report.text.trim() === '') return [line('report.md is empty.', DIM)]
  const kept = report.isTruncated ? `, the first ${kilobytes(REPORT_CHARS)} KB kept` : ''
  const way = isGlance(context.pane) ? 'expand the pane' : 'resize the pane taller'
  return [[reportButton(context), text(` is ${kilobytes(report.bytes)} KB${kept}: ${way} to read it`, DIM)]]
}
