// The Downbeat detail pane: one stage, or one item, of a run drilled into, beside the deck. For a stage: a title row
// with the way back, the stage's name, phase, round and time; a bar of its sub-tabs; the notice of the last action and
// a footer to step through the run's stages and copy the stage's worktree path; then the sub-tab's body drawn whole
// below a rule, where the engine scrolls it (./detail-stage.tsx), its finding, check log and worker rows opening that
// item. For a finding, a worker, an agent, a check log, report.md or questions.md: a title row with the way back (to
// the stage it was opened from, else to the deck) and the item, the notice and a footer to copy its path, then its body
// below the rule (./detail-items.tsx), report.md or questions.md after it as plain rows. Inline the pane asks for the
// rows that draw it in full; the mini, drawn when it gets fewer, fits the body's rows between the bars and says that a
// taller pane shows the rest or the document; below forty columns the pane draws its title alone. A target whose run or
// stage is gone draws why, with the way back. As a widget, the small form of a minimized pane, which a press may not
// reach, the pane draws the mini with no way back, sub-tabs or footer, each Button left in a row as its label, and
// names the expanded pane for what it leaves out; seated full it lays out as a dock of that size does. Pure: the hooks
// module hands in the element table, the model and the actions it closes over, and the module keeps only the briefs it
// last cleaned; every string run data carries passes the deck's own cleaners (./view.tsx), its free text redacted,
// before any part draws it, a brief line by line so its lines and lists stay as written.
import type { ElementTable, RenderElement, RenderSurface } from 'claude-code'
import type {
  DownbeatProgressPlanDetail as PlanDetail,
  DownbeatProgressRun as Run,
  DownbeatProgressRunDetail as RunDetail,
  DownbeatProgressSnapshot as Snapshot,
  DownbeatProgressStage as Stage,
} from '../progress/types.ts'
import type { WorkerOverlayView } from '../workers/overlay.ts'
import type { Offer } from './actions.ts'
import type { DetailState, DetailTarget, ItemTarget, StageTarget } from './state.ts'
import { detailTabKeyId, detailTabs, type DeckKeyEntry, type DetailTab } from './keys.ts'
import {
  clip, detailKeyButton, displayWidth, fitLine, fullerPane, isGlance, line, lineWidth, MINI_BELOW_ROWS, MINI_MOST_ROWS, moreLine, packLines, panel,
  pickLayout, safeText, text, unpressable, widening, wrapText, type Line, type Span, type TextStyle,
} from './layout.ts'
import {
  cleanRun, cleanRunDetail, documentRows, drawDeck, drawingSignature, focusedWorkers, plainRunText, redactedRunText, remembered, type DeckDrawing,
  type DeckPane,
} from './view.tsx'
import { PHASE_ROLES, phaseOf, stageTime } from './run-tab.tsx'
import { detailTabBadge, stageBlocks, type DetailBlock, type StageView } from './detail-stage.tsx'
import { hasItemPath, itemBlocks, itemDocument, itemHeading, itemPaneTitle, type CheckLogTail, type ItemView } from './detail-items.tsx'
import { redactedLine, redactSecrets } from './redact.ts'
import { colorOf } from './theme.ts'

export type DetailModel = {
  snapshot: Snapshot
  /** The target run's detail as last loaded; drawn only while it belongs to the target's run. */
  detail?: RunDetail
  /** The workers this process saw; only the target run's agents are drawn. */
  workers?: WorkerOverlayView
  /** The shown check log's tail as the hooks module read and redacted it; absent for any other target. */
  checkLogTail?: CheckLogTail
  state: DetailState
  pane: DeckPane
  /** The command this install answers, for the row that names it. */
  commandName: string
}

export type DetailActions = {
  /** Shows `target`: another sub-tab of the same stage. */
  show: (target: DetailTarget) => void
  /** Shows the item a row of the shown stage's sub-tab names; `back` then returns to that stage. */
  open: (target: ItemTarget) => void
  /** Steps to the stage `step` places from the shown one in plan order, among the run's stages when pressed. */
  step: (step: 1 | -1) => void
  /** Returns to the stage an item was opened from; else closes the pane and gives the keyboard back to the deck. */
  back: () => void
  copy: (surface: RenderSurface) => void
  log: (text: string) => void
}

/** The detail as drawn, and its signature: two drawings sign alike exactly when they draw the same rows. */
export type SignedDetail = { element: RenderElement; signature: string }

type DetailLayout = 'dock' | 'wide' | 'mini'

/** A stage still listed, with what its bodies draw from. */
type StageData = { target: StageTarget; run: Run; stage: Stage; view: StageView }

/** An item of a run still listed, with what its body draws from; the body says when the item itself is gone. */
type ItemData = { target: ItemTarget; run: Run; view: ItemView }

/** What the pane shows: no target yet, a target whose run or stage is gone, the stage, or an item. */
type DetailData =
  | { kind: 'none' }
  | { kind: 'run-gone'; target: DetailTarget }
  | { kind: 'stage-gone'; target: StageTarget; run: Run }
  | ({ kind: 'stage' } & StageData)
  | ({ kind: 'item' } & ItemData)

/** What every frame draws its notice from. */
type FrameContext = { pane: DeckPane; layout: DetailLayout; width: number; state: DetailState; actions: DetailActions }

type DetailContext = FrameContext & { data: StageData }

type ItemContext = FrameContext & { data: ItemData }

const DIM: TextStyle = { isDim: true }
const WARNING: TextStyle = { color: colorOf('attention') }
const FOCUS_HINT = 'ctrl+x tab: keys'
const FOOTER_GAP = 2
const TAB_GAP_LEAST = 1
const NOTICE_MOST_ROWS = 2
/** The columns a panel's border and padding take from its width. */
const PANEL_INSET = 4
const RULE = '─'
const TITLE_PREFIX = 'Downbeat › '
const INTEGRATION_STAGE = '_integration'
const LINE_BREAKS = /\r\n?|\n/
/** The briefs kept as their cleaned lines: the shown stage's, with room for the stages stepped to last. */
const BRIEFS_KEPT = 4
const briefLines = new Map<string, readonly string[]>()

/**
 * The body rows the pane asks for when it opens inline above the prompt: the fewest that draw it in full rather than
 * as the mini, which has room for a few rows of a drill-down only. A size the person gave the block still wins.
 */
export const DETAIL_INLINE_ROWS = MINI_BELOW_ROWS

/** Actions for a drawing that is only signed, never shown: no control in it can be pressed. */
const UNPRESSABLE_ACTIONS: DetailActions = { show: () => {}, open: () => {}, step: () => {}, back: () => {}, copy: () => {}, log: () => {} }

/** The pane's tab title for a target: the stage's id, or what the item is; made safe to send to the engine. */
export function detailPaneTitle(target: DetailTarget): string {
  return `${TITLE_PREFIX}${plainRunText(target.kind === 'stage' ? target.stageId : itemPaneTitle(target))}`
}

/** The worktree path a copy press puts on the clipboard, or why it copies nothing. */
export function worktreeCopyOffer(worktree: string | undefined): Offer {
  if (worktree === undefined || worktree === '') return { isOffered: false, notice: { text: 'No copy: run.json records no worktree for this stage.', tone: 'warning' } }
  if (safeText(worktree) !== worktree) return { isOffered: false, notice: { text: 'No copy: the worktree path holds a control character.', tone: 'warning' } }
  return { isOffered: true, text: worktree }
}

/** The detail drawn with the surface's elements, signed as `detailSignature` signs the same model. */
export function renderSignedDetail(elements: ElementTable, model: DetailModel, actions: DetailActions): SignedDetail {
  const drawing = fittedDrawing(model, actions)
  return { element: drawDeck(elements, drawing), signature: drawingSignature(drawing) }
}

/** What the detail would draw for `model`, as `renderSignedDetail` signs it, without drawing any element. */
export function detailSignature(model: DetailModel): string {
  return drawingSignature(fittedDrawing(model, UNPRESSABLE_ACTIONS))
}

/** The one row a pane shows instead of a detail whose drawing threw. */
export function failedDetail(elements: ElementTable, error: unknown, commandName: string): RenderElement {
  const { Text } = elements
  const message = plainRunText(error instanceof Error ? error.message : String(error))
  const color = WARNING.color
  return (
    <Text wrap="truncate-end" {...(color ? { color } : {})}>
      {`Downbeat stage detail could not be drawn: ${message}. /${commandName} opens the deck.`}
    </Text>
  )
}

/** The detail's rows cut to the pane's width; a widget draws each Button left in them as its label. */
function fittedDrawing(model: DetailModel, actions: DetailActions): DeckDrawing {
  const drawing = detailDrawing(model, actions)
  const lines = isGlance(model.pane) ? drawing.lines.map(unpressable) : drawing.lines
  return { ...drawing, lines: lines.map(row => fitLine(row, model.pane.bodyColumns)) }
}

function detailDrawing(model: DetailModel, actions: DetailActions): DeckDrawing {
  const width = model.pane.bodyColumns
  const data = detailData(model)
  if (data.kind === 'item') return itemDrawing(data, model, actions)
  if (data.kind !== 'stage') return { lines: staleLines(data, model.pane, actions) }
  const layout = pickLayout(model.pane)
  if (layout === 'too-narrow') return { lines: tooNarrowLines(data, model.pane, actions) }
  const context: DetailContext = { data, pane: model.pane, layout, width, state: model.state, actions }
  return { lines: layout === 'mini' ? miniLines(context) : fullLines(context) }
}

/**
 * The model's target with its run, its stage or item, the run's detail and the overlay's workers of the run, every
 * string cleaned by the deck's own cleaners, so both panes draw each text alike.
 */
function detailData(model: DetailModel): DetailData {
  const { target } = model.state
  if (!target) return { kind: 'none' }
  const raw = model.snapshot.runs.find(run => run.id === target.runId)
  if (!raw) return { kind: 'run-gone', target }
  const run = cleanRun(raw)
  const rawDetail = model.detail?.runDir === raw.runDir ? model.detail : undefined
  const detail = rawDetail ? cleanRunDetail(rawDetail) : undefined
  const workers = rawDetail && model.workers ? focusedWorkers(model.workers, raw.id, rawDetail) : undefined
  const loaded = { now: model.snapshot.scannedAt, ...(detail ? { detail } : {}), ...(workers ? { workers } : {}) }
  if (target.kind !== 'stage') {
    const tail = model.checkLogTail
    return { kind: 'item', target, run, view: { run, ...loaded, ...(target.kind === 'checkLog' && tail ? { checkLogTail: tail } : {}) } }
  }
  const stage = run.stages.find(candidate => candidate.id === target.stageId)
  if (!stage) return { kind: 'stage-gone', target, run }
  const brief = rawDetail?.plan && plannedBrief(rawDetail.plan, stage.id)
  return { kind: 'stage', target, run, stage, view: { run, stage, ...loaded, ...(brief !== undefined ? { brief: cleanedLines(brief) } : {}) } }
}

function plannedBrief(plan: PlanDetail, stageId: string): string | undefined {
  if (stageId === INTEGRATION_STAGE) return plan.integration?.brief
  return plan.stages.find(candidate => plainRunText(candidate.id) === stageId)?.brief
}

/**
 * A brief's lines, cleaned, from memory for a brief cleaned before: every drawing and every signature of a stage asks
 * for its brief's. A secret only the joined lines show draws the text as one redacted paragraph instead.
 */
function cleanedLines(value: string): readonly string[] {
  return remembered(briefLines, value, BRIEFS_KEPT, () => {
    const lines = redactSecrets(value).split(LINE_BREAKS).map(redactedRunText)
    const joined = lines.join(' ')
    return redactedLine(joined) === joined ? lines : [redactedRunText(value)]
  })
}

function backButton(actions: DetailActions): Span {
  return detailKeyButton('back', () => actions.back())
}

/** `‹ b: back` and the gap before a title; nothing in a widget, which draws no control. */
function backHead(pane: DeckPane, actions: DetailActions): Line {
  return isGlance(pane) ? [] : [text('‹ ', DIM), backButton(actions), text('  ')]
}

/** `‹ b: back` on a row of its own; no row in a widget. */
function backRows(pane: DeckPane, actions: DetailActions): Line[] {
  return isGlance(pane) ? [] : [[text('‹ ', DIM), backButton(actions)]]
}

/** `‹ b: back` and what the pane shows instead of a stage: none chosen, or a run or stage no longer listed. */
function staleLines(data: Exclude<DetailData, { kind: 'stage' | 'item' }>, pane: DeckPane, actions: DetailActions): Line[] {
  const back: Line = isGlance(pane) ? [text('Downbeat detail', { isBold: true })] : [text('‹ ', DIM), backButton(actions), text('  Downbeat detail', { isBold: true })]
  if (data.kind === 'none') return [back, line('No stage chosen: open one from the deck\'s Run tab.', DIM)]
  if (data.kind === 'run-gone') return [back, line(`Run ${plainRunText(data.target.runId)} is no longer listed.`, WARNING)]
  return [back, line(`Stage ${plainRunText(data.target.stageId)} is no longer in ${data.run.plan}.`, WARNING)]
}

/** Below forty columns: the way back, the stage and its phase, and how to see more. */
function tooNarrowLines(data: StageData, pane: DeckPane, actions: DetailActions): Line[] {
  const phase = phaseOf(data.stage, data.run, data.view.detail?.checksRunning ?? [])
  return [...backRows(pane, actions), line(`${data.stage.id} ${phase} r${data.stage.round}`), line(`${widening(pane)} to read the stage.`, DIM)]
}

/** `‹ b: back  3 Stage title · repair r2 · 41m`: the name clipped first, so the phase and time stay. */
function titleLine(context: DetailContext): Line {
  const { run, stage, view } = context.data
  const phase = phaseOf(stage, run, view.detail?.checksRunning ?? [])
  const role = PHASE_ROLES[phase]
  const tail = ` · ${phase} r${stage.round} · ${stageTime(stage, run, view.detail, view.now)}`
  const head = backHead(context.pane, context.actions)
  const name = stage.title === '' || stage.title === stage.id ? stage.id : `${stage.id} ${stage.title}`
  const room = Math.max(displayWidth(stage.id), context.width - lineWidth(head) - displayWidth(tail))
  return [...head, text(clip(name, room), { isBold: true }), text(tail, role ? { color: colorOf(role) } : DIM)]
}

/** The sub-tab Buttons on one row, as the deck's tab bar fits its own: full labels, then short ones, gaps narrowing. */
function tabBarLines(context: DetailContext): Line[] {
  const full = tabButtons(context, false)
  const short = tabButtons(context, true)
  const choices: ReadonlyArray<readonly [Line[], number]> = [[full, FOOTER_GAP], [full, TAB_GAP_LEAST], [short, FOOTER_GAP], [short, TAB_GAP_LEAST]]
  for (const [buttons, gap] of choices) {
    const rows = packLines(buttons, context.width, gap)
    if (rows.length <= 1) return rows
  }
  return packLines(short, context.width, FOOTER_GAP)
}

function tabButtons(context: DetailContext, isShort: boolean): Line[] {
  return detailTabs().map(entry => [tabButton(context, entry, entry.detailTab, isShort)])
}

/** The Button of one sub-tab: the shown one bracketed, with what it counts after its label. */
function tabButton(context: DetailContext, entry: DeckKeyEntry, tab: DetailTab, isShort: boolean): Span {
  const { target, view } = context.data
  const isShown = target.tab === tab
  const badge = detailTabBadge(tab, view)
  const label = `${isShort ? entry.shortLabel ?? entry.label : entry.label}${badge ? `·${badge}` : ''}`
  return detailKeyButton(detailTabKeyId(tab), () => context.actions.show({ ...target, tab }), { label: isShown ? `[${label}]` : label, isDim: !isShown })
}

/**
 * Prev and Next while the run has more than one stage, Copy path (dim once run.json is read and names no worktree),
 * the focus hint.
 */
function footerItems(context: DetailContext): Line[] {
  const { actions } = context
  const { run, stage, view } = context.data
  const hasNoWorktree = view.detail !== undefined && view.detail.stages?.[stage.id]?.worktree === undefined
  return [
    ...(run.stages.length > 1 ? [[detailKeyButton('previous-stage', () => actions.step(-1))], [detailKeyButton('next-stage', () => actions.step(1))]] : []),
    [detailKeyButton('copy-worktree', press => actions.copy(press.surface), { isDim: hasNoWorktree })],
    ...(context.pane.isFocused ? [] : [line(FOCUS_HINT, DIM)]),
  ]
}

function noticeLines(context: FrameContext): Line[] {
  const { notice } = context.state
  if (!notice) return []
  const isWarning = notice.tone === 'warning'
  const rows = wrapText(`${isWarning ? '!' : '✓'} ${plainRunText(notice.text)}`, context.width, context.layout === 'mini' ? 1 : NOTICE_MOST_ROWS)
  return rows.map(row => line(row, isWarning ? WARNING : {}))
}

/** The shown sub-tab's blocks as panels. */
function bodyLines(context: DetailContext, drawBlock: (title: string, rows: Line[]) => Line[], contentWidth: number): Line[] {
  const { target, view } = context.data
  const part = detailTabs().find(entry => entry.detailTab === target.tab)?.label ?? target.tab
  return guardedBlocks(context, part, () => stageBlocks(target.tab, view, item => context.actions.open(item)), drawBlock, contentWidth)
}

/** The blocks `blocks` gives, each drawn by `drawBlock`; one warning row when they throw, so the frame and the way back still draw. */
function guardedBlocks(context: FrameContext, part: string, blocks: () => DetailBlock[], drawBlock: (title: string, rows: Line[]) => Line[], contentWidth: number): Line[] {
  try {
    return blocks().flatMap(block => drawBlock(block.title, block.rows(contentWidth)))
  } catch (error) {
    const message = plainRunText(error instanceof Error ? error.message : String(error))
    context.actions.log(`${part} could not be drawn: ${message}`)
    return [line(`${part} could not be drawn: ${message}`, WARNING)]
  }
}

function fullLines(context: DetailContext): Line[] {
  const body = bodyLines(context, (title, rows) => panel(title, context.width, rows), context.width - PANEL_INSET)
  return [
    titleLine(context),
    ...tabBarLines(context),
    ...noticeLines(context),
    ...packLines(footerItems(context), context.width, FOOTER_GAP),
    line(RULE.repeat(context.width), DIM),
    ...body,
  ]
}

/**
 * At most eight rows: the title, the sub-tabs, as many of the body's rows as fit with a `↓N more` row, the footer. A
 * widget draws neither the sub-tabs nor the footer.
 */
function miniLines(context: DetailContext): Line[] {
  const most = Math.max(1, Math.min(MINI_MOST_ROWS, context.pane.bodyRows))
  const tabBar = isGlance(context.pane) ? [] : tabBarLines(context)
  const notice = noticeLines(context)
  const footer = isGlance(context.pane) ? [] : packLines(footerItems(context), context.width, FOOTER_GAP)
  const content = bodyLines(context, (title, rows) => [line(title, DIM), ...rows], context.width)
  const room = most - 1 - tabBar.length - notice.length - footer.length
  return [titleLine(context), ...tabBar, ...fittedContent(content, room, context.pane), ...notice, ...footer]
}

/** As many of the body's rows as `room` holds; when some are left out, a last row that says how to show them. */
function fittedContent(content: readonly Line[], room: number, pane: DeckPane): Line[] {
  if (content.length <= room) return [...content]
  if (room <= 0) return []
  return [...content.slice(0, room - 1), moreLine(content.length - (room - 1), `more · ${fullerPane(pane)} shows all`)]
}

/**
 * A finding, a worker card, an agent card, a check log, report.md or questions.md, framed as a stage is but with no
 * sub-tabs and no stepping.
 */
function itemDrawing(data: ItemData, model: DetailModel, actions: DetailActions): DeckDrawing {
  const layout = pickLayout(model.pane)
  const heading = itemHeading(data.target, data.view)
  if (layout === 'too-narrow') return { lines: [...backRows(model.pane, actions), line(heading), line(`${widening(model.pane)} to read it.`, DIM)] }
  const context: ItemContext = { data, pane: model.pane, layout, width: model.pane.bodyColumns, state: model.state, actions }
  if (layout === 'mini') return { lines: itemMiniLines(context) }
  const document = itemDocument(data.target, data.view)
  return { lines: itemFullLines(context), ...(document !== undefined ? { document: documentRows(document, context.width) } : {}) }
}

/** `‹ b: back  Finding FR-9 · major · open`, the heading clipped to the row. */
function itemTitleLine(context: ItemContext): Line {
  const head = backHead(context.pane, context.actions)
  const heading = itemHeading(context.data.target, context.data.view)
  return [...head, text(clip(heading, Math.max(1, context.width - lineWidth(head))), { isBold: true })]
}

/** Copy path, dim once the run is read and the item names no path, and the focus hint. */
function itemFooterItems(context: ItemContext): Line[] {
  const { actions, data } = context
  const hasNoPath = data.view.detail !== undefined && !hasItemPath(data.target, data.view)
  return [
    [detailKeyButton('copy-worktree', press => actions.copy(press.surface), { isDim: hasNoPath })],
    ...(context.pane.isFocused ? [] : [line(FOCUS_HINT, DIM)]),
  ]
}

function itemBodyLines(context: ItemContext, drawBlock: (title: string, rows: Line[]) => Line[], contentWidth: number): Line[] {
  const { target, view } = context.data
  return guardedBlocks(context, itemHeading(target, view), () => itemBlocks(target, view), drawBlock, contentWidth)
}

function itemFullLines(context: ItemContext): Line[] {
  const body = itemBodyLines(context, (title, rows) => panel(title, context.width, rows), context.width - PANEL_INSET)
  return [
    itemTitleLine(context),
    ...noticeLines(context),
    ...packLines(itemFooterItems(context), context.width, FOOTER_GAP),
    line(RULE.repeat(context.width), DIM),
    ...body,
  ]
}

/**
 * At most eight rows: the title, as many of the body's rows as fit with a `↓N more` row, a row saying which
 * pane shows the document when the item has one, the notice and the footer. A widget draws no footer.
 */
function itemMiniLines(context: ItemContext): Line[] {
  const most = Math.max(1, Math.min(MINI_MOST_ROWS, context.pane.bodyRows))
  const notice = noticeLines(context)
  const footer = isGlance(context.pane) ? [] : packLines(itemFooterItems(context), context.width, FOOTER_GAP)
  const content = itemBodyLines(context, (title, rows) => [line(title, DIM), ...rows], context.width)
  const documentHint = itemDocument(context.data.target, context.data.view) === undefined ? [] : [line(`↓ ${fullerPane(context.pane)} shows the document`, DIM)]
  const room = most - 1 - documentHint.length - notice.length - footer.length
  return [itemTitleLine(context), ...fittedContent(content, room, context.pane), ...documentHint, ...notice, ...footer]
}
