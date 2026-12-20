// How the deck draws a worker wherever it shows one: a request's or an agent's state mark and word, and how long it
// ran, both from where the overlay says it stands; a phase's lane glyph and word, a lane's background and the columns
// a row fills in it, the worker's name and its cell, the planned and served choices, and its flags with their style.
// The Workers tab and the detail pane draw from here alone, so one worker reads alike on every surface. Pure: spans in
// the deck's line model.
import type { DownbeatProgressRequest as RequestRecord } from '../progress/types.ts'
import { cell, clip, displayWidth, text, type Span, type TextStyle } from './layout.ts'
import { colorOf } from './theme.ts'
import { duration } from '../progress/summary.ts'
import { firstSeenAt, type WorkerAgent } from '../workers/overlay.ts'
import {
  agentEndMs, agentStatus, laneFill, NO_END_SEEN, phaseOf, requestEndMs, requestStatus, type LaneSpan, type PhaseKind, type RequestStatus, type ServedChoice,
  type WorkerFlag, type WorkerRow,
} from '../workers/rows.ts'

/** What the deck draws for a value it does not know. */
export const MISSING = '-'

/** The background a lane draws where its row did not run. */
export const LANE_BACKGROUND = '─'

/** The text between two flags. */
export const FLAG_GAP = ' · '

const DIM: TextStyle = { isDim: true }
const WARNING: TextStyle = { color: colorOf('attention') }

export type WorkerMark = { glyph: string; word: string; style: TextStyle }

/** A request's state as a glyph in its colour and the word that names it. */
export const STATE_MARKS: Readonly<Record<RequestRecord['state'], WorkerMark>> = {
  running: { glyph: '◐', word: 'running', style: { color: colorOf('running') } },
  queued: { glyph: '◦', word: 'queued', style: DIM },
  completed: { glyph: '✓', word: 'done', style: { color: colorOf('pass') } },
  stopped: { glyph: '✗', word: 'stopped', style: { color: colorOf('stopped') } },
  cancelled: { glyph: '○', word: 'cancelled', style: DIM },
}

/** A worker whose end was never seen and that went quiet: neither running nor stopped. */
export const NO_END_SEEN_MARK: WorkerMark = { glyph: '◌', word: NO_END_SEEN, style: DIM }

/** A request's worker as every surface draws it: where it stands, the mark that shows it, and whether it counts live. */
export type ShownWorker = { status: RequestStatus; mark: WorkerMark; isLive: boolean }

/** How the request's worker draws, from its request file's state and the overlay's attempts at it, newest last. */
export function shownWorker(request: Pick<RequestRecord, 'state'>, attempts: readonly WorkerAgent[]): ShownWorker {
  const status = requestStatus(request, attempts)
  return { status, mark: status === 'no-end-seen' ? NO_END_SEEN_MARK : STATE_MARKS[status], isLive: status === 'running' }
}

/** An agent's mark: ✓ or ✗ with `ended <reason>` once its end was seen, NO_END_SEEN_MARK once stale, else running. */
export function agentMark(agent: WorkerAgent): WorkerMark {
  if (agent.ended) return { ...(agent.ended.reason === 'answer' ? STATE_MARKS.completed : STATE_MARKS.stopped), word: `ended ${agent.ended.reason}` }
  return agentStatus(agent) === 'no-end-seen' ? NO_END_SEEN_MARK : STATE_MARKS.running
}

/** A phase as the glyph its lane fills in, in its colour, and the word the legend gives it. */
export const PHASE_MARKS: Readonly<Record<PhaseKind, WorkerMark>> = {
  implement: { glyph: '▰', word: 'implement', style: { color: colorOf('running') } },
  repair: { glyph: '▮', word: 'repair', style: { color: colorOf('repair') } },
  review: { glyph: '░', word: 'review', style: { color: colorOf('review') } },
  'gap-hunt': { glyph: '∙', word: 'gap hunt', style: { color: colorOf('review') } },
}

type WorkerName = Pick<RequestRecord, 'role' | 'round' | 'generation'>

/** ` r2 g1`: the round, and the generation once past the first. */
function roundText(request: WorkerName): string {
  return ` r${request.round}${request.generation > 0 ? ` g${request.generation}` : ''}`
}

/** `implementer repair r2 g1`: the role, `repair` for an implementer after round 0, the round, and a later generation. */
export function whoText(request: WorkerName): string {
  return `${request.role}${phaseOf(request) === 'repair' ? ' repair' : ''}${roundText(request)}`
}

/** The worker's name in a cell `width` columns wide: its round and generation kept whole, the role clipped before them. */
export function whoCell(request: WorkerName, width: number): string {
  const whole = whoText(request)
  if (displayWidth(whole) < width) return cell(whole, width)
  const suffix = roundText(request)
  const headWidth = width - 1 - displayWidth(suffix)
  return headWidth < 2 ? cell(whole, width) : cell(`${clip(whole.slice(0, whole.length - suffix.length), headWidth)}${suffix}`, width)
}

/** The distinct values joined by `/`; undefined when there is none. */
export function joinedText(values: readonly string[]): string | undefined {
  return values.length > 0 ? [...new Set(values)].join('/') : undefined
}

/** `opus·high`, a part left out drawn `-`; `-` when both are. */
export function choiceText(model: string | undefined, effort: string | undefined): string {
  if (model === undefined && effort === undefined) return MISSING
  return `${model ?? MISSING}·${effort ?? MISSING}`
}

/** The model and effort the request file planned. */
export function plannedText(request: Pick<RequestRecord, 'planned'>): string {
  return choiceText(request.planned.model, request.planned.effort)
}

/** `claude-opus-4-1·high`: the models and efforts a worker was served; `-` while nothing says. */
export function servedText(served: ServedChoice | undefined): string {
  return served ? choiceText(joinedText(served.models), joinedText(served.efforts)) : MISSING
}

/** `high/medium`: the efforts a worker was served; `-` while nothing says. */
export function servedEffortsText(served: ServedChoice | undefined): string {
  return joinedText(served?.efforts ?? []) ?? MISSING
}

/**
 * How long the worker ran: to now while it runs, to its attempts' last activity once no end of it was seen, to its end
 * once known; `-` without a start or a known end.
 */
export function workerTimeText(request: Pick<RequestRecord, 'state' | 'startedMs' | 'endedMs'>, attempts: readonly WorkerAgent[], now: number): string {
  if (request.startedMs === undefined) return MISSING
  const endMs = requestEndMs(request, attempts, now)
  return endMs === undefined ? MISSING : duration(endMs - request.startedMs)
}

/** How long an agent ran from when it was first seen: to its end once seen, to its last activity once stale, else to now. */
export function agentTimeText(agent: WorkerAgent, now: number): string {
  return duration(agentEndMs(agent, now) - firstSeenAt(agent))
}

/** A warning flag in the warning colour, `no live events` dim, any other flag plain. */
export function flagStyle(flag: WorkerFlag): TextStyle {
  if (flag.isWarning) return WARNING
  return flag.key === 'no-live-events' ? DIM : {}
}

/** `retry 1 · quiet 6m`: each flag in its style, dim gaps between them. */
export function flagSpans(flags: readonly WorkerFlag[]): Span[] {
  return flags.flatMap((flag, index) => [...(index > 0 ? [text(FLAG_GAP, DIM)] : []), text(flag.text, flagStyle(flag))])
}

/** `──▰▰▰▰───`: a lane `width` columns wide over `span`, the columns the row ran in filled in its phase's glyph. */
export function laneSpans(row: WorkerRow, span: LaneSpan, width: number, now: number): Span[] {
  const fill = laneFill(row, span, width, now)
  if (!fill) return [text(LANE_BACKGROUND.repeat(Math.max(0, width)), DIM)]
  const mark = PHASE_MARKS[row.phase]
  return [
    text(LANE_BACKGROUND.repeat(fill.first), DIM),
    text(mark.glyph.repeat(fill.last - fill.first + 1), mark.style),
    text(LANE_BACKGROUND.repeat(width - 1 - fill.last), DIM),
  ]
}
