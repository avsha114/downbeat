// The Workers tab's rows: one per request of the focused run, grouped by stage in plan order, each with the attempts
// the worker overlay joined to it, its phase, when it was last active, what its stop record says it was served and
// the flags that need the person, an attempt spawned outside the planned model's family among them; the agents of the
// run the overlay could not place; and the time lane every row shares. Only shapes rows: which agent is which attempt
// of a request, which the run could not place, and which went stale with no end seen, is the overlay's join read at the
// deck's time. Pure: the deck hands in the run's requests, the overlay's join of the run and the time.
import type { DownbeatProgressRequest as RequestRecord } from '../progress/types.ts'
import { firstSeenAt, QUIET_FROM_MS, type WorkerAgent, type WorkerAttempt, type WorkerAttemptsSource } from './overlay.ts'

export type { WorkerAttemptsSource } from './overlay.ts'

/** The efforts a worker can be planned or served with, lowest first. */
export const EFFORT_RANKS: Readonly<Record<string, number>> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 }

/** What the deck says of a stale agent in place of running: no end of it seen, and no activity within QUIET_FROM_MS. */
export const NO_END_SEEN = 'no end seen'

/** What a request's worker does: implement (round 0), repair (a later implementer round), the gate's gap hunt, or review. */
export type PhaseKind = 'implement' | 'repair' | 'gap-hunt' | 'review'

export type WorkerFlagKey = 'ended' | 'quiet' | 'no-end-seen' | 'model-off-plan' | 'served-below-plan' | 'retry' | 'no-live-events'

/** A flag in words: `text` reads on its own, and `isWarning` asks for the warning colour beside it. */
export type WorkerFlag = { key: WorkerFlagKey; text: string; isWarning: boolean }

/** What a stop record says a worker was served; absent when the request has none. */
export type ServedChoice = { models: string[]; efforts: string[] }

export type WorkerRow = {
  request: RequestRecord
  /** The overlay's attempts at the request, first seen first; empty when this process saw none. */
  attempts: WorkerAttempt[]
  phase: PhaseKind
  lastActiveMs: number
  served?: ServedChoice
  /** Most urgent first. */
  flags: WorkerFlag[]
}

/**
 * Where a request's worker stands: the request file's state, or `no-end-seen` while the files call it running but the
 * overlay marked its newest attempt stale.
 */
export type RequestStatus = RequestRecord['state'] | 'no-end-seen'

/** Where an agent stands: running, stale with no end seen, or ended as the overlay saw it end. */
export type AgentStatus = 'running' | 'no-end-seen' | 'ended'

/** An agent the overlay holds for the run without a request the run's rows show; `preview` says what it did last. */
export type UnattributedRow = { agent: WorkerAgent; firstSeenMs: number; status: AgentStatus; preview?: string }

/** The first column and the last a row fills in a lane, both within it. */
export type LaneFill = { first: number; last: number }

/** When a lane begins and how long it lasts; `spanMs` is at least one. */
export type LaneSpan = { startMs: number; spanMs: number }

const IMPLEMENTER = 'implementer'
const GAP_HUNT = 'gap-hunt'
const STOPPED_REASONS: ReadonlySet<string> = new Set(['error', 'aborted'])
/** The context window suffix of a model alias or id, as in `sonnet[1m]`. */
const CONTEXT_WINDOW_SUFFIX = /\[\d+m\]$/
/** A cloud provider's prefix of a model id: an optional region, then `anthropic.`, as in `us.anthropic.claude-…`. */
const PROVIDER_PREFIX = /^(?:[a-z0-9-]+\.)?anthropic\./
/** A model alias: one word, which names its family unless it is one of NO_FAMILY_ALIASES. */
const MODEL_ALIAS = /^[a-z]+$/
const NO_FAMILY_ALIASES: ReadonlySet<string> = new Set(['default', 'inherit'])
/** A Claude model id: its family is the first word after `claude-` and any version numbers, as in `claude-3-5-sonnet-…`. */
const CLAUDE_MODEL_FAMILY = /^claude-(?:[0-9]+-)*([a-z]+)(?=$|[-@])/
/** What the model-off-plan flag says of a spawn model whose family it cannot read. */
const UNKNOWN_FAMILY = 'unknown'

export function phaseOf(request: Pick<RequestRecord, 'role' | 'round'>): PhaseKind {
  if (request.role === IMPLEMENTER) return request.round > 0 ? 'repair' : 'implement'
  return request.role === GAP_HUNT ? 'gap-hunt' : 'review'
}

/**
 * The family of a model alias or id, lowercase, as `opus` or `sonnet`: an alias's own word, or the word a Claude id
 * names after its version numbers, with any context window suffix and cloud provider prefix left out. Undefined for
 * `default`, `inherit`, an empty text and anything else it cannot read.
 */
export function modelFamily(model: string): string | undefined {
  const name = model.toLowerCase().replace(CONTEXT_WINDOW_SUFFIX, '').replace(PROVIDER_PREFIX, '')
  if (MODEL_ALIAS.test(name)) return NO_FAMILY_ALIASES.has(name) ? undefined : name
  return CLAUDE_MODEL_FAMILY.exec(name)?.[1]
}

/**
 * The flag, as `spawned sonnet ≠ opus`, of the newest attempt spawned on a model outside the planned model's family, or
 * whose family it cannot read; none while the planned family is unknown, and an attempt with no spawn model never counts.
 */
function modelOffPlanFlag(plannedModel: string | undefined, attempts: readonly WorkerAttempt[]): WorkerFlag | undefined {
  const planned = plannedModel === undefined ? undefined : modelFamily(plannedModel)
  if (planned === undefined) return undefined
  const spawnFamilies = attempts.flatMap(attempt => attempt.spawnModel === undefined ? [] : [{ family: modelFamily(attempt.spawnModel) }])
  const offPlan = spawnFamilies.filter(spawned => spawned.family !== planned).at(-1)
  if (!offPlan) return undefined
  return { key: 'model-off-plan', text: `spawned ${offPlan.family ?? UNKNOWN_FAMILY} ≠ ${planned}`, isWarning: true }
}

/** The lowest effort a worker was served, when it ranks below the effort it was planned with. */
export function servedBelowPlan(plannedEffort: string | undefined, servedEfforts: readonly string[]): string | undefined {
  const planned = plannedEffort === undefined ? undefined : EFFORT_RANKS[plannedEffort]
  if (planned === undefined) return undefined
  let lowest: string | undefined
  for (const effort of servedEfforts) {
    const rank = EFFORT_RANKS[effort]
    if (rank !== undefined && rank < planned && (lowest === undefined || rank < (EFFORT_RANKS[lowest] ?? rank))) lowest = effort
  }
  return lowest
}

function servedOf(request: RequestRecord): ServedChoice | undefined {
  const stop = request.stop
  if (!stop || (stop.models.length === 0 && stop.efforts.length === 0)) return undefined
  return { models: [...stop.models], efforts: [...stop.efforts] }
}

function lastActiveOf(request: RequestRecord, attempts: readonly WorkerAttempt[]): number {
  return attempts.reduce((latest, attempt) => Math.max(latest, attempt.lastActiveAt), request.lastTouchMs)
}

/** Where the request's worker stands, from its request file's state and the overlay's mark on its newest attempt. */
export function requestStatus(request: Pick<RequestRecord, 'state'>, attempts: readonly WorkerAgent[]): RequestStatus {
  return request.state === 'running' && attempts.at(-1)?.isStale === true ? 'no-end-seen' : request.state
}

/** Where the agent stands: ended once the overlay saw its end, no end seen once the overlay marked it stale, else running. */
export function agentStatus(agent: WorkerAgent): AgentStatus {
  if (agent.ended) return 'ended'
  return agent.isStale === true ? 'no-end-seen' : 'running'
}

/**
 * When the request's worker stopped counting time: now while it runs; the latest activity of its attempts once no end
 * of it was seen; its request's end once known; undefined without one.
 */
export function requestEndMs(request: Pick<RequestRecord, 'state' | 'endedMs'>, attempts: readonly WorkerAgent[], now: number): number | undefined {
  const status = requestStatus(request, attempts)
  if (status === 'running') return now
  if (status === 'no-end-seen') return Math.max(...attempts.map(attempt => attempt.lastActiveAt))
  return request.endedMs
}

/** When the agent stopped counting time: its end once seen, its last activity once stale, else now. */
export function agentEndMs(agent: WorkerAgent, now: number): number {
  const status = agentStatus(agent)
  if (status === 'ended') return agent.ended?.at ?? agent.lastActiveAt
  return status === 'no-end-seen' ? agent.lastActiveAt : now
}

function flagsOf(request: RequestRecord, attempts: readonly WorkerAttempt[], lastActiveMs: number, now: number): WorkerFlag[] {
  const isRunning = request.state === 'running'
  const flags: WorkerFlag[] = []
  const newest = attempts.at(-1)
  const endReason = newest?.ended?.reason
  if (isRunning && endReason !== undefined && STOPPED_REASONS.has(endReason)) flags.push({ key: 'ended', text: `ended ${endReason}`, isWarning: true })
  const quietMs = now - lastActiveMs
  if (requestStatus(request, attempts) === 'no-end-seen') flags.push({ key: 'no-end-seen', text: NO_END_SEEN, isWarning: false })
  else if (isRunning && quietMs >= QUIET_FROM_MS) flags.push({ key: 'quiet', text: `quiet ${Math.floor(quietMs / 60_000)}m`, isWarning: true })
  const offPlan = modelOffPlanFlag(request.planned.model, attempts)
  if (offPlan) flags.push(offPlan)
  const below = servedBelowPlan(request.planned.effort, request.stop?.efforts ?? [])
  if (below !== undefined) flags.push({ key: 'served-below-plan', text: `served ${below} < ${request.planned.effort}`, isWarning: true })
  if (attempts.length > 1) flags.push({ key: 'retry', text: `retry ${attempts.length - 1}`, isWarning: false })
  if (isRunning && attempts.length === 0) flags.push({ key: 'no-live-events', text: 'no live events', isWarning: false })
  return flags
}

function workerRow(request: RequestRecord, overlay: WorkerAttemptsSource, now: number): WorkerRow {
  const attempts = overlay.attempts(request.id)
  const lastActiveMs = lastActiveOf(request, attempts)
  const served = servedOf(request)
  return { request, attempts, phase: phaseOf(request), lastActiveMs, ...(served ? { served } : {}), flags: flagsOf(request, attempts, lastActiveMs, now) }
}

const startOf = (request: RequestRecord): number => request.startedMs ?? request.lastTouchMs

/**
 * One row per request, grouped by stage in `stageOrder` (stages it does not name after them, in the order their first
 * request comes), within a stage oldest start first (a request with no start at its last touch).
 */
export function workerRows(requests: readonly RequestRecord[], overlay: WorkerAttemptsSource, now: number, stageOrder: readonly string[] = []): WorkerRow[] {
  const byStage = new Map<string, WorkerRow[]>(stageOrder.map(stage => [stage, []]))
  for (const request of requests) {
    const rows = byStage.get(request.stage) ?? []
    rows.push(workerRow(request, overlay, now))
    byStage.set(request.stage, rows)
  }
  return [...byStage.values()].flatMap(rows => rows.sort((first, second) => startOf(first.request) - startOf(second.request)))
}

/** The run's agents no row shows, in the join's order: running until the overlay saw its run end or it went stale. */
export function unattributedRows(workers: Pick<WorkerAttemptsSource, 'unattributed'>): UnattributedRow[] {
  return workers.unattributed().map(agent => {
    const preview = agent.previews[0]
    return { agent, firstSeenMs: firstSeenAt(agent), status: agentStatus(agent), ...(preview === undefined ? {} : { preview }) }
  })
}

const rowEnd = (row: WorkerRow, startMs: number, now: number): number => Math.max(startMs, requestEndMs(row.request, row.attempts, now) ?? startMs)

/** From the earliest start to the latest end, or to now while any row runs; undefined when no row started. */
export function laneSpan(rows: readonly WorkerRow[], now: number): LaneSpan | undefined {
  let startMs = Number.POSITIVE_INFINITY
  let endMs = Number.NEGATIVE_INFINITY
  for (const row of rows) {
    const started = row.request.startedMs
    if (started === undefined) continue
    startMs = Math.min(startMs, started)
    endMs = Math.max(endMs, rowEnd(row, started, now))
  }
  if (!Number.isFinite(startMs)) return undefined
  return { startMs, spanMs: Math.max(1, endMs - startMs) }
}

const clampedColumn = (column: number, width: number): number => Math.min(width - 1, Math.max(0, column))

/** The columns a row fills in a lane `width` columns wide over `span`; undefined for a row with no start. */
export function laneFill(row: WorkerRow, span: LaneSpan, width: number, now: number): LaneFill | undefined {
  const started = row.request.startedMs
  if (started === undefined || width <= 0) return undefined
  const first = clampedColumn(Math.floor((started - span.startMs) * width / span.spanMs), width)
  const lastReached = Math.ceil((rowEnd(row, started, now) - span.startMs) * width / span.spanMs) - 1
  return { first, last: clampedColumn(Math.max(first, lastReached), width) }
}
