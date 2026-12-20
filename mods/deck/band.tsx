// The band above the prompt and the prompt hint's tail: one row naming the run the status line speaks for, its wave,
// what each running stage is doing, live workers, open findings and what needs the person, with a Button that opens
// the deck; and the exact command for the run's next action, added dim to the prompt hint. No relative time and no
// cost, so an idle run never changes either. Pure: the hooks module hands in the runs, the element table and what a
// press does. Every string run data carries passes through plainRunText before it is drawn.
import type { ElementTable, RenderElement } from 'claude-code'
import type { DownbeatProgressRun as Run, DownbeatProgressSnapshot as Snapshot } from '../progress/types.ts'
import { fillOffer } from './actions.ts'
import { bandButton, clipMiddle, displayWidth, lineWidth, text, type ButtonSpan, type Line, type Span, type TextSpan } from './layout.ts'
import { phaseOf, waveText } from './run-tab.tsx'
import { colorOf } from './theme.ts'
import { drawLine, plainRunText } from './view.tsx'
import { shownRuns } from '../progress/summary.ts'

/** Below this many body columns the row cannot name the run and what needs the person beside the Button: it yields. */
export const BAND_LEAST_COLUMNS = 41
/** The plan name is clipped in the middle down to this many columns, never further. */
const NAME_LEAST_COLUMNS = 5
/** An attention marker's columns at most, its stage id clipped in the middle to fit. */
const MARKER_MOST_COLUMNS = 16
/** The plan name in the hint's tail, clipped in the middle so the command after it stays in view. */
const TAIL_PLAN_MOST_COLUMNS = 32
const TIGHT_GAP = ' '
/** Between the row's parts: two blanks while everything kept fits so, else one. */
const GAPS = ['  ', TIGHT_GAP] as const
const ACTIVITY_SEPARATOR = ' · '
const DIM = { isDim: true }

type BandParts = {
  name: string
  wave: string
  phases: string[]
  live: string
  findings: Span[]
  attention: TextSpan | undefined
  more: string
}

/**
 * How much of the row is kept, from everything to the least: the other runs' count goes first, then the findings,
 * the live count, every stage phase after the first, the wave, and last the first stage phase.
 */
const KEEP_LEVELS: ReadonlyArray<(parts: BandParts) => BandParts> = [
  parts => parts,
  parts => ({ ...parts, more: '' }),
  parts => ({ ...parts, more: '', findings: [] }),
  parts => ({ ...parts, more: '', findings: [], live: '' }),
  parts => ({ ...parts, more: '', findings: [], live: '', phases: parts.phases.slice(0, 1) }),
  parts => ({ ...parts, more: '', findings: [], live: '', phases: parts.phases.slice(0, 1), wave: '' }),
  leastParts,
]

/** What always stays: the wordmark, the plan name and the attention marker. */
function leastParts(parts: BandParts): BandParts {
  return { ...parts, more: '', findings: [], live: '', phases: [], wave: '' }
}

/**
 * The band's row for `runs` (shownRuns' order, the first leading) at `bodyColumns`, the Button calling `openDeck`;
 * undefined when no run is shown or the row would not fit, so the band yields.
 */
export function bandLine(runs: readonly Run[], bodyColumns: number, openDeck: () => void): Line | undefined {
  const [lead] = runs
  if (!lead || bodyColumns < BAND_LEAST_COLUMNS) return undefined
  const parts = bandParts(lead, runs.length - 1)
  const button = bandButton('open-deck', () => openDeck())
  for (const keep of KEEP_LEVELS) {
    for (const gap of GAPS) {
      const row = finishedRow(rowSpans(keep(parts), gap), gap, button, bodyColumns)
      if (row) return row
    }
  }
  return clippedNameRow(parts, button, bodyColumns)
}

/** The least row, its plan name clipped in the middle to the room left, or undefined below the name's floor. */
function clippedNameRow(parts: BandParts, button: ButtonSpan, bodyColumns: number): Line | undefined {
  const least = leastParts(parts)
  const withoutName = lineWidth(rowSpans({ ...least, name: '' }, TIGHT_GAP)) + TIGHT_GAP.length + lineWidth([button])
  const room = bodyColumns - withoutName
  if (room < NAME_LEAST_COLUMNS) return undefined
  return finishedRow(rowSpans({ ...least, name: clipMiddle(least.name, room) }, TIGHT_GAP), TIGHT_GAP, button, bodyColumns)
}

/** The row's parts before the Button, `gap` between each. */
function rowSpans(parts: BandParts, gap: string): Span[] {
  const groups: Span[][] = [
    [text('▪', { color: colorOf('running') }), text(' downbeat', { isBold: true })],
    [text(parts.name)],
    parts.wave ? [text(parts.wave, DIM)] : [],
    activitySpans(parts),
    parts.attention ? [parts.attention] : [],
    parts.more ? [text(parts.more, DIM)] : [],
  ].filter(group => group.length > 0)
  return groups.flatMap((group, index) => index === 0 ? group : [text(gap), ...group])
}

/** `s2 implement · s3 review r1 · 2 live · B1 M2`: the stage phases, the live count and the findings. */
function activitySpans(parts: BandParts): Span[] {
  const items: Span[][] = [...parts.phases.map(phase => [text(phase)]), ...(parts.live ? [[text(parts.live)]] : []), ...(parts.findings.length > 0 ? [parts.findings] : [])]
  return items.flatMap((item, index) => index === 0 ? item : [text(ACTIVITY_SEPARATOR, DIM), ...item])
}

/** The spans with the Button at the row's right end, at least `gap` apart, or undefined when they do not fit. */
function finishedRow(spans: Span[], gap: string, button: ButtonSpan, bodyColumns: number): Line | undefined {
  const filler = bodyColumns - lineWidth(spans) - lineWidth([button])
  if (filler < gap.length) return undefined
  return [...spans, text(' '.repeat(filler)), button]
}

function bandParts(lead: Run, otherRuns: number): BandParts {
  const running = lead.stages.filter(stage => stage.status === 'running')
  const liveWorkers = lead.claims.filter(claim => claim.kind === 'dispatch' && claim.state === 'running').length
  return {
    name: plainRunText(lead.plan),
    wave: waveText(lead),
    phases: running.map(stage => {
      const round = stage.round > 0 ? ` r${stage.round}` : ''
      return `${plainRunText(stage.id)} ${phaseOf(stage, lead, [])}${round}`
    }),
    live: liveWorkers > 0 ? `${liveWorkers} live` : '',
    findings: findingSpans(lead),
    attention: attentionMarker(lead),
    more: otherRuns > 0 ? `+${otherRuns}` : '',
  }
}

/** `B1 M2`: the blockers and majors open over every stage, each left out at zero. */
function findingSpans(run: Run): Span[] {
  const blockers = run.stages.reduce((sum, stage) => sum + stage.open.blocker, 0)
  const majors = run.stages.reduce((sum, stage) => sum + stage.open.major, 0)
  const counts = [
    ...(blockers > 0 ? [text(`B${blockers}`, { color: colorOf('blocker') })] : []),
    ...(majors > 0 ? [text(`M${majors}`, { color: colorOf('attention') })] : []),
  ]
  return counts.flatMap((count, index) => index === 0 ? [count] : [text(' '), count])
}

/**
 * What needs the person on the lead, glyph and word together: the first blocked stage, a run blocked with none, the
 * first worker stopped without a result, or every stage passed and awaiting merge.
 */
function attentionMarker(run: Run): TextSpan | undefined {
  const blockedStage = run.stages.find(stage => stage.status === 'blocked')
  if (blockedStage) return markerSpan('✗ blocked', blockedStage.id, colorOf('blocked'))
  if (run.status === 'blocked') return text('✗ blocked', { color: colorOf('blocked') })
  const stopped = run.claims.find(claim => claim.kind === 'dispatch' && claim.state === 'stopped')
  if (stopped) return markerSpan('! reconcile', stopped.stage, colorOf('stopped'))
  if (run.status === 'awaiting-merge') return text('◆ awaiting merge', { color: colorOf('merged') })
  return undefined
}

function markerSpan(words: string, stageId: string, color: TextSpan['color']): TextSpan {
  const room = MARKER_MOST_COLUMNS - displayWidth(words) - 1
  return text(`${words} ${clipMiddle(plainRunText(stageId), room)}`, color ? { color } : {})
}

/** The band's drawing: its row above whatever the hooks beneath drew, which stays as it came. */
export function drawBand(elements: ElementTable, row: Line, beneath: RenderElement): RenderElement {
  const { Box } = elements
  return (
    <Box flexDirection="column">
      {drawLine(elements, row, 'downbeat-band')}
      {beneath}
    </Box>
  )
}

export type TailContext = { sessionRoot: string; pluginName: string }

/**
 * The command for the run's next action, for the prompt hint's tail: /finalize-plan for the lead shown run awaiting
 * merge; else /orchestrate --resume for the run bound to this session when it is blocked, or quiet, with no worker
 * running; else undefined, as when the command offers no fill.
 */
export function nextActionTail(snapshot: Snapshot, now: number, context: TailContext): string | undefined {
  const lead = shownRuns(snapshot, now)[0]
  if (lead?.status === 'awaiting-merge') {
    const offer = fillOffer('finalize', lead, context)
    if (offer.isOffered) return tailText(lead, 'awaits merge', offer.text)
  }
  const bound = snapshot.runs.find(run => run.isBound && run.liveness !== 'dormant')
  const held = bound ? heldWord(bound) : undefined
  if (!bound || !held) return undefined
  const offer = fillOffer('resume', bound, context)
  return offer.isOffered ? tailText(bound, held, offer.text) : undefined
}

/** `blocked` or `paused` for a run that waits for a resume with no worker running; undefined for any other. */
function heldWord(run: Run): 'blocked' | 'paused' | undefined {
  const hasRunningWorker = run.claims.some(claim => claim.kind === 'dispatch' && claim.state === 'running')
  if (hasRunningWorker) return undefined
  if (run.status === 'blocked') return 'blocked'
  return run.liveness === 'waiting' ? 'paused' : undefined
}

function tailText(run: Run, state: string, command: string): string {
  return `downbeat: ${clipMiddle(plainRunText(run.plan), TAIL_PLAN_MOST_COLUMNS)} ${state} · ${plainRunText(command)}`
}
