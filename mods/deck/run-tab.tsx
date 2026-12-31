// The Run tab: the focused run's header, its wave rail, the stage table, the workers in flight, what needs the
// person, the newest events and the last finished wave's receipt. Each stage row's id and title are one Button that
// opens the stage in the detail pane, and `o` opens the stage that needs the person. The wide layout adds each
// reviewer's verdict, checks and cost per stage and a findings panel beside the workers; the mini draws the run line,
// the active stages with each stage's id as a Button where the row leaves room, the claims and the first attention
// row. Pure: lines in the deck's line model.
import type {
  DownbeatProgressClaim as Claim,
  DownbeatProgressDispatch as Dispatch,
  DownbeatProgressFinding as Finding,
  DownbeatProgressRun as Run,
  DownbeatProgressRunDetail as RunDetail,
  DownbeatProgressStage as Stage,
  DownbeatProgressVerdicts as Verdicts,
  DownbeatProgressWave as Wave,
} from '../progress/types.ts'
import type { FocusedContext, TabDrawing, TabOpening } from './view.tsx'
import {
  cell, displayWidth, fixedSection, isGlance, line, lineWidth, moreLine, pad, padStart, panel, rowButton, sideBySide, text,
  type ButtonSpan, type Line, type Section, type Span, type TextStyle,
} from './layout.ts'
import type { DetailTarget } from './state.ts'
import { colorOf, type ColorRole } from './theme.ts'
import { clock, currentWave, dollars, duration, runLine, since, stageNote, tokenCount } from '../progress/summary.ts'
import { servedBelowPlan } from '../workers/rows.ts'
import { choiceText, STATE_MARKS } from './worker-cells.ts'

export const runTab: TabDrawing = { header: runHeader, body: runBody, mini: runMini, opening: runOpening }

const STAGE_GLYPHS: Readonly<Record<Stage['status'], string>> = { merged: '✓', passed: '◆', running: '▸', blocked: '✗', pending: '◦', 'not-started': '○' }

export type Phase = 'merged' | 'passed' | 'blocked' | 'checks' | 'repair' | 'review' | 'implement' | 'running' | 'pending' | 'waiting'

export const PHASE_ROLES: Readonly<Partial<Record<Phase, ColorRole>>> = {
  merged: 'merged', passed: 'pass', blocked: 'blocked', checks: 'running', repair: 'repair', review: 'review', implement: 'running', running: 'running',
}

const LIVENESS_MARKS: Readonly<Record<Run['liveness'], { glyph: string; word: string; role?: ColorRole }>> = {
  live: { glyph: '◉', word: 'live', role: 'running' },
  waiting: { glyph: '◐', word: 'waiting' },
  blocked: { glyph: '✗', word: 'blocked', role: 'blocked' },
  'awaiting-merge': { glyph: '◆', word: 'awaiting merge', role: 'merged' },
  dormant: { glyph: '○', word: 'dormant' },
}

const SEVERITY_ORDER: Readonly<Record<Finding['severity'], number>> = { blocker: 0, major: 1, minor: 2 }
const SEVERITY_LETTERS: Readonly<Record<Finding['severity'], { letter: string; style: TextStyle }>> = {
  blocker: { letter: 'B', style: { color: colorOf('blocker') } },
  major: { letter: 'M', style: { color: colorOf('attention') } },
  minor: { letter: 'm', style: { isDim: true } },
}
const EVENTS_SHOWN = 8
const WARNING_STYLE: TextStyle = { color: colorOf('attention') }
const ERROR_STYLE: TextStyle = { color: colorOf('blocked') }
const DIM: TextStyle = { isDim: true }
/** What `o` says when no stage needs the person: how else to open one, naming only what the layout draws. */
const NO_STAGE_NEEDING_PERSON: Readonly<Record<'full' | 'mini', string>> = {
  full: 'No stage is blocked, in repair or running: Tab to a stage\'s id and press Enter to open it.',
  mini: 'No stage needs you: a taller pane lists the stages.',
}
const MINI_STAGES_LEAD = 'stages '
const MINI_STAGE_GAP = ' '
const MINI_GROUP_GAP = '   '
const CONTROLLER_GLYPH = '▪'

/** The liveness glyph and word, both in its colour where it has one, else a dim glyph beside the word. */
export function livenessSpans(run: Run): Span[] {
  const mark = LIVENESS_MARKS[run.liveness]
  if (mark.role) return [text(`${mark.glyph} ${mark.word}`, { color: colorOf(mark.role) })]
  return [text(mark.glyph, DIM), text(` ${mark.word}`)]
}

export function livenessWords(run: Run): string {
  const mark = LIVENESS_MARKS[run.liveness]
  return `${mark.glyph} ${mark.word}`
}

/** `W2/3`: the wave the run is in and how many it has, `W1?/3` while the plan's order is not known. */
export function waveText(run: Run): string {
  if (run.waves.length === 0) return ''
  return `W${Math.min(currentWave(run), run.waves.length)}${run.isWaveOrderKnown ? '' : '?'}/${run.waves.length}`
}

/** `✓2 ▸2 ◦1 ✗1`: stages merged, under way, still to start and blocked, the empty counts left out. */
export function stageCounts(run: Run): string {
  const merged = run.stages.filter(stage => stage.status === 'merged').length
  const active = run.stages.filter(stage => stage.status === 'running' || stage.status === 'passed').length
  const waiting = run.stages.filter(stage => stage.status === 'pending' || stage.status === 'not-started').length
  const blocked = run.stages.filter(stage => stage.status === 'blocked').length
  return [['✓', merged], ['▸', active], ['◦', waiting], ['✗', blocked]].filter(([, count]) => Number(count) > 0).map(([glyph, count]) => `${glyph}${count}`).join(' ')
}

/** `~$18.79`, the run's estimated list-price cost, when report.md states one. */
export function costText(detail: RunDetail | undefined, isLong = false): string {
  const cost = detail?.cost
  if (!cost || cost.isUnavailable || cost.estimatedUsd === undefined) return ''
  const priced = isLong && cost.priced !== undefined && cost.dispatches !== undefined ? ` est (${cost.priced}/${cost.dispatches} priced)` : ''
  return `~${dollars(cost.estimatedUsd)}${priced}`
}

export function elapsedText(run: Run, now: number): string {
  return run.startedMs === undefined ? '' : duration(now - run.startedMs)
}

function runHeader(context: FocusedContext): Line {
  const { focused: run, detail, now } = context.data
  const isWide = context.layout === 'wide'
  const separator = context.isRoomy ? '  ' : ' '
  const hash = run.id.slice(-12, -4)
  const parts = [
    waveText(run),
    isWide ? stageCounts(run) : '',
    elapsedText(run, now),
    costText(detail, isWide),
  ].filter(part => part !== '')
  return [
    text('DOWNBEAT', { isBold: true }),
    text(separator),
    text(run.plan, { isBold: true }),
    ...(isWide ? [text(` · ${hash}`, DIM)] : []),
    text(separator),
    ...livenessSpans(run),
    ...(isWide && run.isBound ? [text(' · this session')] : []),
    text(parts.map(part => `${separator}${part}`).join('')),
  ]
}

/** The run's status, liveness, latest checkpoint mode, dispatch count and last activity. */
function metaLine(run: Run, now: number): Line {
  const checkpoint = run.checkpoint ? ` · checkpoint ${run.checkpoint.mode}` : ''
  const dispatches = `${run.dispatches} dispatch${run.dispatches === 1 ? '' : 'es'}`
  return line(`${run.isBound ? 'this session · ' : ''}${run.status} · ${run.liveness}${checkpoint} · ${dispatches} · active ${since(now, run.lastActivityMs)}`, DIM)
}

function runBody(context: FocusedContext): Section[] {
  const { focused: run, detail, now } = context.data
  const sections: Section[] = [fixedSection([metaLine(run, now)])]
  if (run.waves.length > 0) sections.push(fixedSection([waveRail(run, context.width, context.isRoomy)]))
  sections.push(stagesSection(context))
  sections.push(context.layout === 'wide' ? workersAndFindingsSection(context) : workersSection(context))
  sections.push(listSection(attentionLines(run, detail, context.data.snapshot.problems.length, now), 1, 1))
  sections.push(listSection(eventLines(run), 5, 0, 'more events'))
  const receipt = receiptLine(run, detail)
  if (receipt) sections.push({ priority: 4, count: 1, minShown: 0, lines: shown => shown > 0 ? [receipt] : [] })
  return sections
}

/** A block of plain rows that hides rows from its end behind a `↓N more` row. */
function listSection(rows: readonly Line[], priority: number, minShown: number, what = 'more'): Section {
  return {
    priority,
    count: rows.length,
    minShown: Math.min(minShown, rows.length),
    lines: shown => shown >= rows.length ? [...rows] : shown === 0 ? [] : [...rows.slice(0, shown), moreLine(rows.length - shown, what)],
  }
}

/**
 * `W1 ✓────┬─ W2 ▸▸───┬─ W3 ◦ ─ ─   2/5 merged`: one segment per wave, a glyph per stage of a wave under way and
 * one for a merged wave, drawn across the width; a compact row when the segments do not fit.
 */
function waveRail(run: Run, width: number, isRoomy: boolean): Line {
  const suffix = isRoomy ? `   ${run.merged}/${run.total} merged` : `  ${run.merged}/${run.total} ✓`
  const segments = run.waves.map((wave, index) => ({ wave, head: `W${index + 1}${run.isWaveOrderKnown ? '' : '?'} ${waveGlyphs(run, wave)}` }))
  const joiner = '┬─ '
  const least = segments.reduce((total, segment) => total + displayWidth(segment.head), 0) + joiner.length * (segments.length - 1)
  const room = width - displayWidth(suffix) - least
  if (room < segments.length) {
    return [...segments.flatMap((segment, index) => [...(index > 0 ? [text(' · ', DIM)] : []), text(segment.head, waveStyle(segment.wave))]), text(suffix, DIM)]
  }
  const spans: Span[] = []
  segments.forEach((segment, index) => {
    const fill = Math.floor(room / segments.length) + (index < room % segments.length ? 1 : 0)
    if (index > 0) spans.push(text(joiner, DIM))
    spans.push(text(segment.head, waveStyle(segment.wave)), text(waveFill(segment.wave, fill), DIM))
  })
  spans.push(text(suffix, DIM))
  return spans
}

function waveGlyphs(run: Run, wave: Wave): string {
  if (wave.status === 'merged') return STAGE_GLYPHS.merged
  return wave.stages.map(id => STAGE_GLYPHS[run.stages.find(stage => stage.id === id)?.status ?? 'not-started']).join('')
}

function waveFill(wave: Wave, columns: number): string {
  if (wave.status !== 'pending') return '─'.repeat(columns)
  return Array.from({ length: columns }, (_, index) => index % 2 === 0 ? ' ' : '─').join('')
}

function waveStyle(wave: Wave): TextStyle {
  if (wave.status === 'merged') return { color: colorOf('merged') }
  if (wave.status === 'blocked') return ERROR_STYLE
  if (wave.status === 'running') return { color: colorOf('running') }
  return DIM
}

/**
 * What a stage is doing: its status, and for a running stage its checks (by `checksRunning`, the stages whose checks
 * run), the worker it has out, else what its review says.
 */
export function phaseOf(stage: Stage, run: Run, checksRunning: readonly string[]): Phase {
  switch (stage.status) {
    case 'merged': return 'merged'
    case 'passed': return 'passed'
    case 'blocked': return 'blocked'
    case 'pending': return 'pending'
    case 'not-started': return 'waiting'
    case 'running': return runningPhase(stage, run, checksRunning)
  }
}

/** A running stage's phase: its checks, the worker it has out, else what its review says. */
function runningPhase(stage: Stage, run: Run, checksRunning: readonly string[]): Phase {
  if (checksRunning.includes(stage.id)) return 'checks'
  const claim = run.claims.find(candidate => candidate.stage === stage.id && candidate.kind === 'dispatch' && candidate.state !== 'cancelled')
  if (claim?.role === 'implementer') return stage.review === 'repair' ? 'repair' : 'implement'
  if (stage.review === 'repair') return 'repair'
  if (stage.review === 'blocked') return 'blocked'
  if (claim || stage.verdicts.pending > 0) return 'review'
  if (stage.review === 'passed') return 'passed'
  return 'running'
}

function verdictText(verdicts: Verdicts): string {
  const parts: Array<[string, number]> = [['✓', verdicts.pass], ['✗', verdicts.changes], ['?', verdicts.incomplete], ['⋯', verdicts.pending]]
  return parts.filter(([, count]) => count > 0).map(([glyph, count]) => `${glyph}${count}`).join(' ') || '-'
}

function openText(open: Stage['open']): string {
  const parts: Array<[string, number]> = [['B', open.blocker], ['M', open.major]]
  return parts.filter(([, count]) => count > 0).map(([letter, count]) => `${letter}${count}`).join(' ') || '-'
}

/** From the stage's first dispatch start to its last end, or to now while it is under way; `-` before any start. */
export function stageTime(stage: Stage, run: Run, detail: RunDetail | undefined, now: number): string {
  const rows = (detail?.dispatches ?? []).filter(row => row.stage === stage.id)
  const claims = run.claims.filter(claim => claim.stage === stage.id)
  const starts = [...rows.flatMap(row => row.startedMs !== undefined ? [row.startedMs] : []), ...claims.flatMap(claim => claim.sinceMs !== undefined ? [claim.sinceMs] : [])]
  if (starts.length === 0) return '-'
  const ends = rows.flatMap(row => row.startedMs !== undefined && row.durationMs !== undefined ? [row.startedMs + row.durationMs] : [])
  const isUnderWay = stage.status === 'running' || claims.some(claim => claim.state === 'running')
  const end = isUnderWay ? now : ends.length > 0 ? Math.max(...ends) : undefined
  return end === undefined ? '-' : duration(end - Math.min(...starts))
}

function reviewerVerdicts(stage: Stage, detail: RunDetail | undefined): string {
  if (stage.panel.length === 0) return '-'
  return stage.panel.map(role => {
    const rows = (detail?.dispatches ?? []).filter(row => row.stage === stage.id && row.role === role && row.round === stage.round && row.verdict !== undefined)
    const verdict = rows.at(-1)?.verdict
    const glyph = verdict === 'pass' ? '✓' : verdict === 'changes' ? '✗' : verdict === 'incomplete' ? '?' : '⋯'
    return `${glyph} ${role.slice(0, 4).replace(/-$/, '')}`
  }).join('  ')
}

function checksText(stage: Stage, detail: RunDetail | undefined): string {
  if (!detail) return '-'
  const logs = detail.checkLogs.filter(log => log.stage === stage.id)
  if (logs.length === 0) return detail.checksRunning?.includes(stage.id) ? '◐ running' : '-'
  const generation = Math.max(...logs.map(log => log.generation))
  const round = Math.max(...logs.filter(log => log.generation === generation).map(log => log.round))
  const current = logs.filter(log => log.generation === generation && log.round === round)
  const planned = detail.plan?.stages.find(planStage => planStage.id === stage.id)?.checks.length ?? 0
  const total = Math.max(planned, current.length)
  const passed = current.filter(log => log.status === 'pass').length
  const glyph = current.some(log => log.status === 'fail') ? '✗' : passed === total ? '✓' : '⋯'
  return `${passed}/${total} ${glyph}`
}

function stageCost(stage: Stage, detail: RunDetail | undefined): string {
  const sum = detail?.cost?.byStage[stage.id]
  return sum ? `${dollars(sum.usd)}${sum.isPartial ? '+' : ''}` : '-'
}

type StageRow = { stage: Stage; phase: Phase }
type StageColumn = { header: string; width: number; value: (row: StageRow) => string }

const NAME_LEAST = 14

function stageColumns(context: FocusedContext, contentWidth: number): StageColumn[] {
  const { focused: run, detail, now } = context.data
  const phase: StageColumn = { header: 'PHASE', width: 10, value: row => row.phase }
  const round: StageColumn = { header: 'ROUND', width: 6, value: row => `r${row.stage.round}` }
  const verdicts: StageColumn = { header: 'VERDICTS', width: 12, value: row => verdictText(row.stage.verdicts) }
  const open: StageColumn = { header: 'OPEN', width: 7, value: row => openText(row.stage.open) }
  const verdictsAndOpen: StageColumn = {
    header: 'VERDICTS', width: 13, value: row => [verdictText(row.stage.verdicts), openText(row.stage.open)].filter(part => part !== '-').join(' ') || '-',
  }
  const time: StageColumn = { header: 'TIME', width: 7, value: row => stageTime(row.stage, run, detail, now) }
  if (context.layout === 'wide') {
    const review: StageColumn = { header: 'REVIEW', width: 26, value: row => reviewerVerdicts(row.stage, detail) }
    const checks: StageColumn = { header: 'CHECKS', width: 10, value: row => checksText(row.stage, detail) }
    const cost: StageColumn = { header: 'COST', width: 9, value: row => stageCost(row.stage, detail) }
    return fittedColumns([phase, round, review, open, checks, time, cost], contentWidth, [cost, review, checks])
  }
  if (context.isRoomy) return fittedColumns([phase, round, verdicts, open, time], contentWidth, [time, open])
  return fittedColumns([phase, round, verdictsAndOpen, time], contentWidth, [time, verdictsAndOpen])
}

/** The columns with `droppable` taken out, in order, until the stage's name keeps NAME_LEAST columns. */
function fittedColumns(columns: StageColumn[], contentWidth: number, droppable: readonly StageColumn[]): StageColumn[] {
  let kept = columns
  for (const column of droppable) {
    if (nameWidth(kept, contentWidth) >= NAME_LEAST) break
    kept = kept.filter(candidate => candidate !== column)
  }
  return kept
}

const GLYPH_COLUMNS = 2

function nameWidth(columns: readonly StageColumn[], contentWidth: number): number {
  return contentWidth - GLYPH_COLUMNS - columns.reduce((total, column) => total + column.width, 0)
}

function nameCell(stage: Stage, width: number): string {
  const name = width - 1 >= stage.id.length + 4 ? `${stage.id} ${stage.title}` : stage.id
  return cell(name, width)
}

function stageRowStyle(phase: Phase): TextStyle {
  if (phase === 'merged') return DIM
  if (phase === 'blocked') return ERROR_STYLE
  if (phase === 'repair') return WARNING_STYLE
  return {}
}

/** The Button id of a stage row's name cell. */
const stageButtonId = (stageId: string): string => `open-stage-${stageId}`
/** The Button id of a stage's id in the mini. */
const miniStageButtonId = (stageId: string): string => `mini-stage-${stageId}`

function stageTarget(run: Run, stageId: string): DetailTarget {
  return { kind: 'stage', runId: run.id, stageId, tab: 'brief' }
}

function stageButton(context: FocusedContext, stage: Stage, id: string, label: string): ButtonSpan {
  const button = rowButton(id, label, () => context.actions.open(stageTarget(context.data.focused, stage.id)))
  return stage.status === 'merged' ? { ...button, isDim: true } : button
}

/**
 * The stage's name cell as one Button over its id and title as drawn, dim on a merged row and otherwise in the
 * Button's own colour, then the padding it leaves in the row's style.
 */
function nameSpans(context: FocusedContext, stage: Stage, width: number, style: TextStyle): Span[] {
  const drawn = nameCell(stage, width)
  const label = drawn.trimEnd()
  if (label === '') return [text(drawn, style)]
  return [stageButton(context, stage, stageButtonId(stage.id), label), text(drawn.slice(label.length), style)]
}

function stageLines(context: FocusedContext, contentWidth: number): { header: Line; rows: Line[] } {
  const { focused: run, detail } = context.data
  const columns = stageColumns(context, contentWidth)
  const nameColumns = nameWidth(columns, contentWidth)
  const header = line(`${' '.repeat(GLYPH_COLUMNS)}${cell('STAGE', nameColumns)}${columns.map(column => cell(column.header, column.width)).join('')}`, DIM)
  const rows = run.stages.map(stage => {
    const row: StageRow = { stage, phase: phaseOf(stage, run, detail?.checksRunning ?? []) }
    const role = PHASE_ROLES[row.phase]
    const style = stageRowStyle(row.phase)
    const values = columns.map(column => cell(column.value(row), column.width)).join('')
    return [text(`${STAGE_GLYPHS[stage.status]} `, role ? { color: colorOf(role) } : DIM), ...nameSpans(context, stage, nameColumns, style), text(values, style)]
  })
  return { header, rows }
}

/**
 * The stage the Run tab's open key goes to: the first blocked stage, else the first in repair, else the first
 * running; none when no stage needs the person.
 */
function stageNeedingPerson(run: Run, checksRunning: readonly string[]): Stage | undefined {
  const phases = run.stages.map(stage => ({ stage, phase: phaseOf(stage, run, checksRunning) }))
  const first = (isWanted: (entry: StageRow) => boolean) => phases.find(isWanted)?.stage
  return first(entry => entry.phase === 'blocked') ?? first(entry => entry.phase === 'repair') ?? first(entry => entry.stage.status === 'running')
}

/** What `o` opens on the Run tab, and on any tab with no rule of its own: the stage that needs the person. */
export function runOpening(context: FocusedContext): TabOpening {
  const { focused: run, detail } = context.data
  const stage = stageNeedingPerson(run, detail?.checksRunning ?? [])
  if (stage) return { target: stageTarget(run, stage.id) }
  return { none: NO_STAGE_NEEDING_PERSON[context.layout === 'mini' ? 'mini' : 'full'] }
}

function stagesSection(context: FocusedContext): Section {
  const { focused: run } = context.data
  const { header, rows } = stageLines(context, context.width - 4)
  const hidingOrder = stageHidingOrder(run.stages)
  return {
    priority: 2,
    count: rows.length,
    minShown: Math.min(1, rows.length),
    lines: shown => {
      if (rows.length === 0) return panel('STAGES', context.width, [line('No stages read yet.', DIM)])
      if (shown >= rows.length) return panel('STAGES', context.width, [header, ...rows])
      const hidden = new Set(hidingOrder.slice(0, rows.length - shown))
      const kept = rows.filter((_, index) => !hidden.has(index))
      const note = hiddenStagesNote(run.stages.filter((_, index) => hidden.has(index)))
      return panel('STAGES', context.width, [header, ...kept, note])
    },
  }
}

const STAGE_GROUP_NAMES = ['merged', 'waiting', 'active', 'blocked'] as const

type StageGroup = typeof STAGE_GROUP_NAMES[number]

const STAGE_GROUPS: Readonly<Record<Stage['status'], StageGroup>> = {
  merged: 'merged', pending: 'waiting', 'not-started': 'waiting', running: 'active', passed: 'active', blocked: 'blocked',
}

const HIDING_RANKS: Readonly<Record<StageGroup, number>> = { merged: 0, waiting: 1, active: 2, blocked: 2 }

/**
 * The stages' indexes in the order a short stage table hides them: merged stages from the top, then stages still
 * waiting from the end of the plan, then those under way or blocked from the end, so the first open stages stay.
 */
function stageHidingOrder(stages: readonly Stage[]): number[] {
  return stages
    .map((stage, index) => ({ rank: HIDING_RANKS[STAGE_GROUPS[stage.status]], index }))
    .sort((a, b) => a.rank - b.rank || (a.rank === HIDING_RANKS.merged ? a.index - b.index : b.index - a.index))
    .map(entry => entry.index)
}

/** `✓ 3 merged stages not shown`, or `4 stages not shown: 3 merged, 1 waiting`: hidden rows may lie above and below. */
function hiddenStagesNote(hidden: readonly Stage[]): Line {
  const plural = hidden.length === 1 ? '' : 's'
  if (hidden.every(stage => stage.status === 'merged')) return line(`✓ ${hidden.length} merged stage${plural} not shown`, DIM)
  const counts = STAGE_GROUP_NAMES.flatMap(group => {
    const count = hidden.filter(stage => STAGE_GROUPS[stage.status] === group).length
    return count > 0 ? [`${count} ${group}`] : []
  })
  return line(`${hidden.length} stage${plural} not shown: ${counts.join(', ')}`, DIM)
}

function claimGlyph(claim: Claim): string {
  if (claim.kind === 'controller') return CONTROLLER_GLYPH
  return STATE_MARKS[claim.state ?? 'queued'].glyph
}

function claimStatus(claim: Claim, now: number, checksRunning: readonly string[]): string {
  if (claim.kind === 'controller') return `pid ${claim.pid ?? '?'}${checksRunning.includes(claim.stage) ? ' · checks running' : ''}`
  if (claim.state === 'running') return `wrote ${since(now, claim.lastTouchMs)}`
  if (claim.state === 'completed') return 'done, awaiting controller'
  if (claim.state === 'stopped') return 'stopped: reconcile'
  if (claim.state === 'cancelled') return 'cancelled'
  return 'queued, not started'
}

/** The worker table's column widths at `contentWidth`: the planned model and effort go first when it is narrow. */
function workerColumns(contentWidth: number): { who: number; planned: number; elapsed: number; status: number } {
  const elapsed = 6
  const who = contentWidth >= 60 ? 20 : contentWidth >= 48 ? 17 : 14
  const planned = contentWidth >= 60 ? 14 : contentWidth >= 48 ? 12 : 0
  return { who, planned, elapsed, status: Math.max(0, contentWidth - GLYPH_COLUMNS - who - planned - elapsed) }
}

function workerRows(run: Run, detail: RunDetail | undefined, now: number, contentWidth: number): Line[] {
  const widths = workerColumns(contentWidth)
  return run.claims.map(claim => {
    const who = `${claim.stage} ${claim.kind === 'controller' ? 'controller' : claim.role ?? 'worker'}`
    const elapsed = claim.sinceMs === undefined ? '-' : duration(now - claim.sinceMs)
    const planned = widths.planned > 0 ? cell(choiceText(claim.model, claim.effort), widths.planned) : ''
    const body = `${cell(who, widths.who)}${planned}${pad(claimStatus(claim, now, detail?.checksRunning ?? []), widths.status)}${padStart(elapsed, widths.elapsed)}`
    const style = claim.state === 'stopped' ? WARNING_STYLE : {}
    return [text(`${claimGlyph(claim)} `, style), text(body, style)]
  })
}

function workersTitle(run: Run, detail: RunDetail | undefined): string {
  const live = run.claims.filter(claim => claim.kind === 'dispatch' && claim.state === 'running').length
  return `WORKERS · ${live} live${doneText(detail)}`
}

/** ` · 17 done`: the finished dispatches, once the journal that records them was read. */
function doneText(detail: RunDetail | undefined): string {
  return detail?.dispatches ? ` · ${detail.dispatches.length} done` : ''
}

function doneTokens(detail: RunDetail | undefined): string {
  const rows = (detail?.dispatches ?? []).filter((row): row is Dispatch & { tokens: NonNullable<Dispatch['tokens']> } => row.tokens !== undefined)
  if (rows.length === 0) return ''
  return `${tokenCount(rows.reduce((total, row) => total + row.tokens.input + row.tokens.cacheRead + row.tokens.cacheWrite, 0))} tok in, done`
}

function workersSection(context: FocusedContext): Section {
  const { focused: run, detail, now } = context.data
  const { width } = context
  const rows = workerRows(run, detail, now, width - 4)
  const title = workersTitle(run, detail)
  const trailing = context.isRoomy ? doneTokens(detail) : ''
  if (rows.length === 0) return fixedSection([line(`No worker in flight${doneText(detail)}.`, DIM)])
  return {
    priority: 3,
    count: rows.length,
    minShown: 0,
    lines: shown => {
      if (shown === 0) return [line(`◐ ${title.replace(/^WORKERS · /, '')}: ↓${rows.length} more workers`, DIM)]
      const kept = shown >= rows.length ? rows : [...rows.slice(0, shown), moreLine(rows.length - shown, 'more workers')]
      return panel(title, width, kept, trailing)
    },
  }
}

function findingRows(detail: RunDetail | undefined): { title: string; rows: Line[] } {
  const findings = detail?.findings
  if (!findings) return { title: 'FINDINGS', rows: [line('-', DIM)] }
  const counted = findings.filter(finding => finding.state !== 'resolved')
  const bySeverity = (severity: Finding['severity']) => counted.filter(finding => finding.severity === severity).length
  const open = findings
    .filter(finding => finding.state === 'open' || finding.state === 'pending')
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.stage.localeCompare(b.stage))
  const strip = line(`blocker ${bySeverity('blocker')} · major ${bySeverity('major')} · minor ${bySeverity('minor')}`, DIM)
  const rows = open.map(finding => {
    const mark = SEVERITY_LETTERS[finding.severity]
    return [text(mark.letter, mark.style), text(` ${finding.stage} ${finding.file.replace(/^.*\//, '')}  ${finding.description}`)]
  })
  return { title: `FINDINGS · open ${open.length}`, rows: [strip, ...(rows.length > 0 ? rows : [line('No open findings.', DIM)])] }
}

/** The wide layout's two panels side by side: the workers in flight, and the findings still open. */
function workersAndFindingsSection(context: FocusedContext): Section {
  const { focused: run, detail, now } = context.data
  const leftWidth = Math.floor((context.width - 1) / 2)
  const rightWidth = context.width - 1 - leftWidth
  const workers = workerRows(run, detail, now, leftWidth - 4)
  const leftRows = workers.length > 0 ? workers : [line('No worker in flight.', DIM)]
  const findings = findingRows(detail)
  const count = Math.max(leftRows.length, findings.rows.length)
  return {
    priority: 3,
    count,
    minShown: 1,
    lines: shown => {
      const cut = (rows: readonly Line[], what: string) => rows.length <= shown ? [...rows] : [...rows.slice(0, Math.max(0, shown - 1)), moreLine(rows.length - Math.max(0, shown - 1), what)]
      const left = cut(leftRows, 'more workers')
      const right = cut(findings.rows, 'more findings')
      const height = Math.max(left.length, right.length)
      const filled = (rows: Line[]) => [...rows, ...Array.from({ length: height - rows.length }, () => [] as Line)]
      return sideBySide(panel(workersTitle(run, detail), leftWidth, filled(left)), panel(findings.title, rightWidth, filled(right)), leftWidth, 1)
    },
  }
}

/**
 * What needs the person, most urgent first: the run's error, blocked stages with their error, stopped workers to
 * reconcile, stages in repair with their open findings, scan problems, and finished workers served below their
 * planned effort.
 */
/** With `now`, also each held stage's check wait or retry; the mini leaves it out, since its run line already names it. */
function attentionLines(run: Run, detail: RunDetail | undefined, problems: number, now?: number): Line[] {
  const rows: Line[] = []
  if (run.error) rows.push(line(`✗ run error: ${run.error}`, ERROR_STYLE))
  for (const stage of run.stages) {
    if (stage.status === 'blocked') rows.push(line(`✗ ${stage.id} blocked${stage.error ? `: ${stage.error}` : ''}`, ERROR_STYLE))
  }
  for (const claim of run.claims) {
    if (claim.state === 'stopped') rows.push(line(`! ${claim.stage} ${claim.role ?? 'worker'} stopped without result: reconcile`, WARNING_STYLE))
  }
  for (const stage of run.stages) {
    if (stage.review !== 'repair' || stage.status === 'merged') continue
    const open = [stage.open.blocker > 0 ? `${stage.open.blocker} blocker` : '', stage.open.major > 0 ? `${stage.open.major} major` : ''].filter(part => part !== '')
    rows.push(line(`! ${stage.id} r${stage.round} repair${open.length > 0 ? `: ${open.join(', ')} open` : ''}`, stage.open.blocker > 0 ? ERROR_STYLE : WARNING_STYLE))
  }
  if (problems > 0) rows.push(line(`! ${problems} scan problem${problems === 1 ? '' : 's'}: 6 Runs lists them`, WARNING_STYLE))
  for (const row of detail?.dispatches ?? []) {
    const below = servedBelowPlan(row.planned.effort, row.served.efforts)
    if (below) rows.push(line(`! ${row.stage} ${row.role} r${row.round}: served effort ${below} < planned ${row.planned.effort}`, WARNING_STYLE))
  }
  if (now !== undefined) {
    for (const stage of run.stages) {
      const note = stageNote(stage, now)
      if (note) rows.push(line(`… ${stage.id} ${note}`, DIM))
    }
  }
  return rows
}

function eventLines(run: Run): Line[] {
  return run.events.slice(0, EVENTS_SHOWN).map(event => line(`${clock(event.at)} ${event.stage ? `${event.stage} ` : ''}${event.text}`, DIM))
}

/** `✓ W1 receipt: 6 workers in 33m · 2.4x parallel · 3.1M tok in · ~$7.40` for the last merged wave that has one. */
function receiptLine(run: Run, detail: RunDetail | undefined): Line | undefined {
  if (!detail) return undefined
  for (let index = run.waves.length - 1; index >= 0; index--) {
    const receipt = detail.waveReceipts[index]
    if (run.waves[index]?.status !== 'merged' || !receipt) continue
    const parts = [
      `${receipt.workers} worker${receipt.workers === 1 ? '' : 's'}${receipt.wallMs !== undefined ? ` in ${duration(receipt.wallMs)}` : ''}`,
      receipt.wallMs && receipt.busyMs ? `${(receipt.busyMs / receipt.wallMs).toFixed(1)}x parallel` : '',
      receipt.tokensIn !== undefined ? `${tokenCount(receipt.tokensIn)} tok in` : '',
      receipt.usd !== undefined ? `~${dollars(receipt.usd)}${receipt.isPartial ? ' (partial)' : ''}` : '',
    ].filter(part => part !== '')
    return [text('✓', { color: colorOf('merged') }), text(` W${index + 1} receipt: ${parts.join(' · ')}`, DIM)]
  }
  return undefined
}

/** `▸ 3 repair r2 ✓1 ✗1 M2`: each stage under way, blocked or passed, for the mini. */
function activeStagesLine(run: Run, detail: RunDetail | undefined): Line | undefined {
  const active = run.stages.filter(stage => stage.status === 'running' || stage.status === 'blocked' || stage.status === 'passed')
  if (active.length === 0) return undefined
  return active.flatMap((stage, index) => {
    const phase = phaseOf(stage, run, detail?.checksRunning ?? [])
    const role = PHASE_ROLES[phase]
    const counts = [verdictText(stage.verdicts), openText(stage.open)].filter(part => part !== '-').join(' ')
    return [
      ...(index > 0 ? [text('   ')] : []),
      text(STAGE_GLYPHS[stage.status], role ? { color: colorOf(role) } : DIM),
      text(` ${stage.id} ${phase} r${stage.round}${counts ? ` ${counts}` : ''}`, stageRowStyle(phase)),
    ]
  })
}

/** The claims in a row: every stopped worker by name first, in the warning colour, then how many run, queue or wait for the controller. */
function claimsLine(run: Run): Line {
  const dispatches = run.claims.filter(claim => claim.kind === 'dispatch')
  if (dispatches.length === 0) return line('No worker in flight.', DIM)
  const count = (state: Claim['state']) => dispatches.filter(claim => claim.state === state).length
  const summary = [`◐ ${count('running')} running`, count('queued') > 0 ? `${count('queued')} queued` : '', count('completed') > 0 ? `${count('completed')} done, awaiting controller` : '']
    .filter(part => part !== '')
    .join(' · ')
  const stopped = dispatches.filter(claim => claim.state === 'stopped')
  return [...stopped.map(claim => text(`✗ ${claim.stage} ${claim.role ?? 'worker'} stopped: reconcile · `, WARNING_STYLE)), text(summary)]
}

/** The active stages, then `stages 1 2 3 _integration` where the row leaves room for the stage ids. */
function activeStagesAndIdsLine(context: FocusedContext): Line | undefined {
  const { focused: run, detail } = context.data
  const active = activeStagesLine(run, detail) ?? []
  const lead = text(`${active.length > 0 ? MINI_GROUP_GAP : ''}${MINI_STAGES_LEAD}`, DIM)
  const ids = stageIdSpans(context, context.width - lineWidth([...active, lead]))
  if (ids.length > 0) return [...active, lead, ...ids]
  return active.length > 0 ? active : undefined
}

/**
 * Each stage's id as a Button with no hotkey, in plan order, as many as `room` columns hold with `+N` after them
 * counting the rest; none when not even `+N` fits.
 */
function stageIdSpans(context: FocusedContext, room: number): Span[] {
  const { stages } = context.data.focused
  const spans: Span[] = []
  for (const [index, stage] of stages.entries()) {
    const next = [...(spans.length > 0 ? [text(MINI_STAGE_GAP)] : []), stageButton(context, stage, miniStageButtonId(stage.id), stage.id)]
    const later = stages.length - index - 1
    const laterColumns = later > 0 ? displayWidth(`${MINI_STAGE_GAP}+${later}`) : 0
    if (lineWidth([...spans, ...next]) + laterColumns > room) return withLeftOut(spans, stages.length - index, room)
    spans.push(...next)
  }
  return spans
}

/** `spans` and then `+N` for the stage ids left out; none when the mark does not fit `room`. */
function withLeftOut(spans: readonly Span[], leftOut: number, room: number): Span[] {
  const mark = text(`${spans.length > 0 ? MINI_STAGE_GAP : ''}+${leftOut}`, DIM)
  return lineWidth([...spans, mark]) > room ? [] : [...spans, mark]
}

/** The mini's rows; a widget counts the scan problems without the key of the tab that lists them. */
function runMini(context: FocusedContext): Line[] {
  const { focused: run, detail, now, snapshot } = context.data
  const problems = snapshot.problems.length
  const rows: Line[] = [line(runLine(run, now), DIM)]
  const stages = activeStagesAndIdsLine(context)
  if (stages) rows.push(stages)
  rows.push(claimsLine(run))
  if (problems > 0) rows.push(line(`! ${problems} scan problem${problems === 1 ? '' : 's'}${isGlance(context.pane) ? '' : ': 6 Runs lists them'}`, WARNING_STYLE))
  rows.push(...attentionLines(run, detail, 0).slice(0, 1))
  return rows
}

