// The Runs tab: every run the scan lists, the session's bound run first, each a Button that focuses it and shows it
// on the Run tab; the dormant runs the list hides; the focused run's claims as /downbeat-deck text words them; and
// every scan problem. Its mini form is the run rows alone. Pure: lines in the deck's line model.
import type { DownbeatProgressRun as Run } from '../progress/types.ts'
import type { DeckContext, FocusedContext, TabDrawing } from './view.tsx'
import { cell, isGlance, line, moreLine, padStart, panel, text, type ButtonSpan, type Line, type Section, type TextStyle } from './layout.ts'
import { colorOf } from './theme.ts'
import { ago, claimText } from '../progress/summary.ts'
import { livenessWords, stageCounts, waveText } from './run-tab.tsx'

export const runsTab: TabDrawing = { header: runsHeader, body: runsBody, mini: runsMini }

const WARNING_STYLE: TextStyle = { color: colorOf('attention') }
const DIM: TextStyle = { isDim: true }
const PLAN_LEAST = 12

/** The header of the Runs tab and of an empty deck: where the deck looked. */
export function runsHeader(context: DeckContext): Line {
  const { snapshot } = context.data
  const separator = context.isRoomy ? '  ' : ' '
  const checkouts = snapshot.checkouts.length
  const place = snapshot.root.replace(/\/+$/, '').replace(/^.*\//, '') || 'this checkout'
  return [text('DOWNBEAT', { isBold: true }), text(`${separator}runs · ${place} · ${checkouts} checkout${checkouts === 1 ? '' : 's'}`, DIM)]
}

/** Where a run lives, as the Runs tab names it: the bound run, the main checkout, or the checkout's folder name. */
function runLocation(run: Run, mainCheckout: string | undefined): string {
  if (run.isBound) return 'this session'
  if (mainCheckout !== undefined && run.checkout === mainCheckout) return 'main'
  return run.checkout.replace(/\/+$/, '').replace(/^.*\//, '')
}

type RunColumn = { width: number; value: (run: Run) => string; isRightAligned?: boolean }

function runColumns(context: DeckContext, rowWidth: number): RunColumn[] {
  const { snapshot, now } = context.data
  const location: RunColumn = { width: 14, value: run => runLocation(run, snapshot.mainCheckout) }
  const liveness: RunColumn = { width: 17, value: livenessWords }
  const waves: RunColumn = { width: 7, value: waveText }
  const counts: RunColumn = { width: 13, value: stageCounts }
  const age: RunColumn = { width: 5, value: run => ago(now, run.lastActivityMs), isRightAligned: true }
  let columns = [location, liveness, waves, counts, age]
  for (const dropped of [counts, waves, location]) {
    if (planWidth(columns, rowWidth) >= PLAN_LEAST) break
    columns = columns.filter(column => column !== dropped)
  }
  return columns
}

const MARKER_COLUMNS = 2

function planWidth(columns: readonly RunColumn[], rowWidth: number): number {
  return rowWidth - MARKER_COLUMNS - columns.reduce((total, column) => total + column.width, 0)
}

/** One run as a Button the width of the row: pressing it focuses the run and shows it on the Run tab. */
function runButton(context: DeckContext, run: Run, rowWidth: number): ButtonSpan {
  const columns = runColumns(context, rowWidth)
  const marker = run.id === context.data.focused?.id ? '▸ ' : '  '
  const values = columns.map(column => column.isRightAligned ? padStart(column.value(run), column.width) : cell(column.value(run), column.width)).join('')
  return {
    kind: 'button',
    id: `run-${run.id}`,
    label: `${marker}${cell(run.plan, planWidth(columns, rowWidth))}${values}`,
    ...(run.liveness === 'dormant' ? { isDim: true } : {}),
    onPress: () => context.actions.update({ focusRun: run.id, tab: 'run', isKeyHelpShown: false }),
  }
}

/** How many dormant runs the list holds or hides, with the key that changes it where one is drawn. */
function dormantLine(context: DeckContext): Line | undefined {
  const dormant = context.data.snapshot.runs.filter(run => run.liveness === 'dormant').length
  if (dormant === 0) return undefined
  const [state, key] = context.state.showDormant ? ['listed', ': d hides them'] : ['hidden', ': d lists them']
  return line(`  ${dormant} dormant run${dormant === 1 ? '' : 's'} ${state}${isGlance(context.pane) ? '' : key}`, DIM)
}

function runRows(context: DeckContext, rowWidth: number): Line[] {
  const rows: Line[] = context.data.runs.map(run => [runButton(context, run, rowWidth)])
  const dormant = dormantLine(context)
  return dormant ? [...rows, dormant] : rows
}

function claimLines(run: Run, now: number): Line[] {
  if (run.claims.length === 0) return [line('No claims: no worker or controller holds a stage.', DIM)]
  return run.claims.map(claim => line(claimText(claim, now), claim.state === 'stopped' ? WARNING_STYLE : {}))
}

function runsBody(context: FocusedContext): Section[] {
  const { focused, now, snapshot } = context.data
  const rows = runRows(context, context.width - 4)
  const claims = claimLines(focused, now)
  const problems = snapshot.problems.map(problem => line(`! ${problem}`, WARNING_STYLE))
  const trailing = context.isRoomy ? 'Enter shows' : ''
  return [
    {
      priority: 2,
      count: rows.length,
      minShown: Math.min(1, rows.length),
      lines: shown => panel('RUNS · bound, then live, then dormant', context.width, shown >= rows.length ? rows : [...rows.slice(0, shown), moreLine(rows.length - shown, 'more runs')], trailing),
    },
    {
      priority: 3,
      count: claims.length,
      minShown: 0,
      lines: shown => shown === 0 ? [] : panel(`CLAIMS · ${focused.plan}`, context.width, shown >= claims.length ? claims : [...claims.slice(0, shown), moreLine(claims.length - shown, 'more claims')]),
    },
    {
      priority: 1,
      count: problems.length,
      minShown: Math.min(1, problems.length),
      lines: shown => shown >= problems.length ? problems : shown === 0 ? [] : [...problems.slice(0, shown), moreLine(problems.length - shown, 'more scan problems')],
    },
  ]
}

function runsMini(context: FocusedContext): Line[] {
  return runRows(context, context.width)
}
