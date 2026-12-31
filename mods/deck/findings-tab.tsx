// The Findings tab: the run's findings ledger, open first, then pending, notes and resolved, each row the severity
// letter in its colour, the stage, the file and the description, and what fixes an open or pending finding where the
// pane is wide enough. A row's stage is a Button that opens the finding in the detail pane, and `o` opens the first
// open finding of the highest severity. A strip counts what is not resolved by severity, and b, m and n list one
// severity. Its mini form is the strip and the first open findings. Pure: lines in the deck's line model.
import type { DownbeatProgressFinding as Finding, DownbeatProgressRunDetail as RunDetail } from '../progress/types.ts'
import type { FocusedContext, TabDrawing, TabOpening } from './view.tsx'
import type { FindingTarget, FindingsFilter } from './state.ts'
import { keyEntry } from './keys.ts'
import {
  cell, clip, displayWidth, fixedSection, isGlance, keyButton, line, packLines, panel, rowButton, text,
  type ButtonSpan, type Line, type Section, type Span, type TextStyle,
} from './layout.ts'
import { colorOf } from './theme.ts'
import { runTab } from './run-tab.tsx'

export const findingsTab: TabDrawing = { header: runTab.header, body: findingsBody, mini: findingsMini, flow: 'scrolled', opening: findingsOpening }

type Severity = Finding['severity']
type FilterKeyId = 'filter-blockers' | 'filter-majors' | 'filter-minors'

const SEVERITIES: readonly Severity[] = ['blocker', 'major', 'minor']

const SEVERITY_MARKS: Readonly<Record<Severity, { letter: string; glyph: string; style: TextStyle; keyId: FilterKeyId; plural: string }>> = {
  blocker: { letter: 'B', glyph: '▪', style: { color: colorOf('blocker') }, keyId: 'filter-blockers', plural: 'blockers' },
  major: { letter: 'M', glyph: '▪', style: { color: colorOf('attention') }, keyId: 'filter-majors', plural: 'majors' },
  minor: { letter: 'm', glyph: '▫', style: { isDim: true }, keyId: 'filter-minors', plural: 'minors' },
}

const GROUPS: ReadonlyArray<{ state: Finding['state']; title: string; note: string }> = [
  { state: 'open', title: 'OPEN', note: '' },
  { state: 'pending', title: 'PENDING', note: 'in reports not filed yet' },
  { state: 'note', title: 'NOTES', note: 'minor, not blocking' },
  { state: 'resolved', title: 'RESOLVED', note: '' },
]

/** The most findings the tab lists; the rest are counted below them. */
const MOST_FINDINGS = 200
const STRIP_MOST_GLYPHS = 12
/** From this many body columns open and pending findings add the line that says what fixes them. */
const FIXED_WHEN_FROM_COLUMNS = 71
const LETTER_COLUMNS = 2
const STAGE_MOST_COLUMNS = 8
const FILE_LEAST_COLUMNS = 10
const FILE_MOST_COLUMNS = 24
/** The columns a panel's border and padding take from its width. */
const PANEL_INSET = 4
const GAP = 2
const DIM: TextStyle = { isDim: true }
const WARNING: TextStyle = { color: colorOf('attention') }
const READING = 'Reading the run\'s findings…'
const NO_OPEN_FINDING = 'No finding is open.'

/**
 * What the tab says while no journal of the run has read whole, so its findings are not known, with the key of the tab
 * that says why where one is drawn.
 */
function unreadText(context: FocusedContext): string {
  const log = keyEntry('tab-log')
  return `Findings not known: run.json could not be read${isGlance(context.pane) ? '' : ` (${log.hotkey} ${log.label} says why)`}.`
}

function findingsBody(context: FocusedContext): Section[] {
  const { detail } = context.data
  if (!detail) return [fixedSection([line(READING, DIM)])]
  const { findings } = detail
  if (!findings) return [fixedSection([line(unreadText(context), WARNING)])]
  const filter = context.state.findingsFilter
  const listed = findings.filter(finding => filter === undefined || finding.severity === filter)
  return [fixedSection([stripLine(findings), ...filterLines(context)]), ...groupSections(context, listed, findings.length)]
}

/** A panel per state that has findings, at most MOST_FINDINGS findings in all, then how many were left out. */
function groupSections(context: FocusedContext, listed: readonly Finding[], total: number): Section[] {
  if (listed.length === 0) return [fixedSection([line(emptyText(context.state.findingsFilter, total), DIM)])]
  const columns = findingColumns(listed, context.width - PANEL_INSET)
  const handles = findingHandles(context)
  const sections: Section[] = []
  let room = MOST_FINDINGS
  for (const group of GROUPS) {
    const members = bySeverity(listed.filter(finding => finding.state === group.state))
    if (members.length === 0 || room === 0) continue
    const drawn = members.slice(0, room)
    room -= drawn.length
    const isFixShown = context.width >= FIXED_WHEN_FROM_COLUMNS && (group.state === 'open' || group.state === 'pending')
    const rows = drawn.flatMap(finding => isFixShown ? [findingRow(finding, columns, handles), ...fixedWhenRows(finding, columns)] : [findingRow(finding, columns, handles)])
    sections.push(fixedSection(panel(`${group.title} · ${members.length}`, context.width, rows, group.note)))
  }
  const hidden = listed.length - Math.min(listed.length, MOST_FINDINGS)
  if (hidden > 0) sections.push(fixedSection([line(`${hidden} more findings not shown: b, m or n lists one severity`, DIM)]))
  return sections
}

function emptyText(filter: FindingsFilter | undefined, total: number): string {
  if (filter === undefined) return 'No findings recorded for this run yet.'
  return `No ${filter} findings; ${keyEntry(SEVERITY_MARKS[filter].keyId).hotkey} again shows all ${total}.`
}

const bySeverity = (findings: readonly Finding[]): Finding[] => [...findings].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity))

/** `▪▪▫▫▫▫▫ blocker 0 · major 2 · minor 5`: a glyph per finding not resolved, then the counts by severity. */
function stripLine(findings: readonly Finding[]): Line {
  const counted = findings.filter(finding => finding.state !== 'resolved')
  const severities = SEVERITIES.flatMap(severity => counted.filter(finding => finding.severity === severity).map(() => severity))
  const glyphs = severities.slice(0, STRIP_MOST_GLYPHS).map(severity => text(SEVERITY_MARKS[severity].glyph, SEVERITY_MARKS[severity].style))
  const more = severities.length > STRIP_MOST_GLYPHS ? [text('…', DIM)] : []
  const counts = SEVERITIES.map(severity => `${severity} ${counted.filter(finding => finding.severity === severity).length}`).join(' · ')
  return [...glyphs, ...more, text(`${glyphs.length > 0 ? ' ' : ''}${counts}`)]
}

/** The b, m and n Buttons, the one listed bracketed and the others dim, and what the list shows. */
function filterLines(context: FocusedContext): Line[] {
  const active = context.state.findingsFilter
  const buttons: Line[] = SEVERITIES.map(severity => [filterButton(context, severity)])
  const shown = active === undefined ? '· all shown' : `· ${SEVERITY_MARKS[active].plural} only; ${keyEntry(SEVERITY_MARKS[active].keyId).hotkey} again shows all`
  return packLines([...buttons, line(shown, DIM)], context.width, GAP)
}

function filterButton(context: FocusedContext, severity: Severity): ButtonSpan {
  const { keyId } = SEVERITY_MARKS[severity]
  const active = context.state.findingsFilter
  const isActive = active === severity
  const { label } = keyEntry(keyId)
  return keyButton(keyId, () => context.actions.update({ findingsFilter: isActive ? undefined : severity }), {
    label: isActive ? `[${label}]` : label,
    isDim: active !== undefined && !isActive,
  })
}

type FindingColumns = { stage: number; file: number; description: number }

function findingColumns(findings: readonly Finding[], contentWidth: number): FindingColumns {
  const stage = Math.min(STAGE_MOST_COLUMNS, Math.max(1, ...findings.map(finding => displayWidth(finding.stage)))) + 1
  const file = Math.max(FILE_LEAST_COLUMNS, Math.min(FILE_MOST_COLUMNS, Math.floor(contentWidth / 4)))
  return { stage, file, description: Math.max(0, contentWidth - LETTER_COLUMNS - stage - file) }
}

const basename = (file: string): string => file.replace(/^.*\//, '') || '-'

/** What a finding row's Button needs: an id of its own for each row, and what a press opens. */
type FindingHandles = { idOf: (finding: Finding) => string; open: (finding: Finding) => void }

/** Ids that stay a finding's own as the list changes, a finding the ledger holds twice numbered; a press opens it. */
function findingHandles(context: FocusedContext): FindingHandles {
  const runId = context.data.focused.id
  const counts = new Map<string, number>()
  return {
    idOf: finding => {
      const base = `open-finding-${finding.state}-${finding.stage}-${finding.reviewer}-${finding.id}`
      const count = (counts.get(base) ?? 0) + 1
      counts.set(base, count)
      return count === 1 ? base : `${base}-${count}`
    },
    open: finding => context.actions.open(findingTarget(runId, finding)),
  }
}

function findingTarget(runId: string, finding: Finding): FindingTarget {
  return { kind: 'finding', runId, stage: finding.stage, findingId: finding.id, reviewer: finding.reviewer }
}

function findingsOpening(context: FocusedContext): TabOpening {
  const [first] = bySeverity((context.data.detail?.findings ?? []).filter(finding => finding.state === 'open'))
  return first ? { target: findingTarget(context.data.focused.id, first) } : { none: NO_OPEN_FINDING }
}

/** The stage cell as a Button over the stage, dim on a resolved row, then the padding it leaves in the row's style. */
function stageSpans(stageCell: string, button: ButtonSpan, style: TextStyle): Span[] {
  if (button.label === '') return [text(stageCell, style)]
  return [style.isDim ? { ...button, isDim: true } : button, text(stageCell.slice(button.label.length), style)]
}

/** `M 3 runner.ts  served effort read before…`: resolved findings dim, the others with the letter in its colour. */
function findingRow(finding: Finding, columns: FindingColumns, handles: FindingHandles): Line {
  const mark = SEVERITY_MARKS[finding.severity]
  const isResolved = finding.state === 'resolved'
  const style = isResolved ? DIM : {}
  const stageCell = cell(finding.stage, columns.stage)
  const button = rowButton(handles.idOf(finding), stageCell.trimEnd(), () => handles.open(finding))
  return [
    text(`${mark.letter} `, isResolved ? DIM : mark.style),
    ...stageSpans(stageCell, button, style),
    text(`${cell(basename(finding.file), columns.file)}${clip(finding.description, columns.description)}`, style),
  ]
}

function fixedWhenRows(finding: Finding, columns: FindingColumns): Line[] {
  if (finding.fixedWhen === '') return []
  const indent = LETTER_COLUMNS + columns.stage
  return [[text(' '.repeat(indent)), text(clip(`fixed when: ${finding.fixedWhen}`, columns.file + columns.description), DIM)]]
}

function findingsMini(context: FocusedContext): Line[] {
  const { detail } = context.data
  if (!detail) return [line(READING, DIM)]
  const { findings } = detail
  if (!findings) return [line(unreadText(context), WARNING)]
  const current = bySeverity(findings.filter(finding => finding.state === 'open' || finding.state === 'pending'))
  const columns = findingColumns(current, context.width)
  const handles = findingHandles(context)
  const rows = current.length > 0 ? current.map(finding => findingRow(finding, columns, handles)) : [line(noneOpenText(findings), DIM)]
  return [stripLine(findings), ...rows]
}

function noneOpenText(findings: readonly Finding[]): string {
  const notes = findings.filter(finding => finding.state === 'note').length
  const resolved = findings.filter(finding => finding.state === 'resolved').length
  return `No open findings · ${notes} note${notes === 1 ? '' : 's'} · ${resolved} resolved`
}

/** `B1`, else `M2`: the open or pending findings of the most severe kind above minor, for the Findings tab's label. */
export function findingsBadge(detail: RunDetail | undefined): string {
  const current = (detail?.findings ?? []).filter(finding => finding.state === 'open' || finding.state === 'pending')
  for (const severity of SEVERITIES.filter(candidate => candidate !== 'minor')) {
    const count = current.filter(finding => finding.severity === severity).length
    if (count > 0) return `${SEVERITY_MARKS[severity].letter}${count}`
  }
  return ''
}
