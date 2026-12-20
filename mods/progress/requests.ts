// A run's requests folder read as records: the parsers of each request file and
// marker Downbeat writes there (scripts/workflow.ts, runner.ts,
// worker-owner.ts), the request state rule, and the record built from a request's
// markers and the files read whole so far. Nothing here reads a file: a value a
// file has not told yet is absent, never guessed.
import type {
  DownbeatProgressClaim as Claim,
  DownbeatProgressRequest as RequestRecord,
  DownbeatProgressStopRecord as StopRecord,
} from './types.ts'
import { reviewVerdict } from './ledger.ts'

/** The modification time of each marker a request has, and the latest of all its files. */
export type Markers = { started?: number; complete?: number; ended?: number; workerStopped?: number; cancelled?: number; advance?: number; lastTouch: number }

/** Who a request dispatched, from its request file (planned model and effort included) or its receipt. */
export type RequestMeta = { stage: string; role: string; round: number; generation: number; model?: string; effort?: string }

export type RequestState = NonNullable<Claim['state']>

/** What a `.started` marker says once written whole: the start time, or reconcile's `cancelled-before-start`. */
export type StartedMark = { startedMs?: number; isCancelledBeforeStart: boolean }

/** What a `.complete` marker says: how long the worker ran, and the reviewer verdict its result carries. */
export type Completion = { durationMs?: number; verdict: 'pass' | 'changes' | 'incomplete' | null }

/** What a `.cancelled` marker says: why and when the request was cancelled. */
export type Cancellation = { reason?: string; atMs?: number }

/**
 * The files of one request read whole so far; a field is absent until its file read whole. `meta` is null for a
 * request file that names no worker, `stop` null for a stop record that names no kind.
 */
export type RequestReadings = {
  meta?: RequestMeta | null
  started?: StartedMark
  completion?: Completion
  cancellation?: Cancellation
  stop?: StopRecord | null
}

/**
 * The stop records that prove a worker stopped: its SubagentStop hook's, a terminal Workflow record, the transcript of
 * a Workflow its parent session abandoned, and an infrastructure stop. The last two may stand with no `.ended`.
 */
const STOP_KINDS = new Set(['SubagentStop', 'Workflow', 'AbandonedWorkflow', 'InfraStop'])

const CANCELLED_BEFORE_START = 'cancelled-before-start'

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const filledText = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined

const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

function timeMs(value: unknown): number | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(at) ? at : undefined
}

/** Parsed JSON, or undefined for text that is not (yet) whole JSON. */
function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** A `.started` marker's start time or reconcile's `cancelled-before-start`; undefined for any other text, such as a file not yet written. */
export function parsedStartedMark(text: string): StartedMark | undefined {
  const marker = text.trim()
  if (marker === CANCELLED_BEFORE_START) return { isCancelledBeforeStart: true }
  return /^\d{1,16}$/.test(marker) ? { startedMs: Number(marker), isCancelledBeforeStart: false } : undefined
}

/** The worker a request file names, null when it names none; undefined for text that is not (yet) whole JSON. */
export function parsedRequestMeta(text: string): RequestMeta | null | undefined {
  const request = parsedJson(text)
  if (request === undefined) return undefined
  const dispatch = isRecord(request) && isRecord(request.dispatch) ? request.dispatch : undefined
  if (typeof dispatch?.role !== 'string') return null
  const controller = isRecord(dispatch.controller) ? dispatch.controller : {}
  const model = filledText(dispatch.model)
  const effort = filledText(dispatch.effort)
  return {
    stage: typeof controller.stage === 'string' ? controller.stage : '?',
    role: dispatch.role,
    round: typeof controller.round === 'number' ? controller.round : 0,
    generation: typeof controller.generation === 'number' ? controller.generation : 0,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  }
}

/** A `.complete` marker's duration and verdict; undefined for text that is not (yet) whole JSON. */
export function parsedCompletion(text: string): Completion | undefined {
  const completion = parsedJson(text)
  if (completion === undefined) return undefined
  const durationMs = isRecord(completion) ? completion.durationMs : undefined
  return {
    ...(isDuration(durationMs) ? { durationMs } : {}),
    verdict: isRecord(completion) && 'result' in completion ? reviewVerdict(completion.result) : null,
  }
}

/** A `.cancelled` marker's reason and time; undefined for text that is not (yet) whole JSON. */
export function parsedCancellation(text: string): Cancellation | undefined {
  const cancellation = parsedJson(text)
  if (cancellation === undefined) return undefined
  if (!isRecord(cancellation)) return {}
  const reason = filledText(cancellation.reason)
  const atMs = timeMs(cancellation.at)
  return { ...(reason !== undefined ? { reason } : {}), ...(atMs !== undefined ? { atMs } : {}) }
}

/**
 * A `.worker-stopped` record's kind, agent, served models and efforts, time and transcript; null when it names no
 * kind, undefined for text that is not (yet) whole JSON. Its handle is never kept.
 */
export function parsedStopRecord(text: string): StopRecord | null | undefined {
  const record = parsedJson(text)
  if (record === undefined) return undefined
  const kind = isRecord(record) ? filledText(record.kind) : undefined
  if (!isRecord(record) || kind === undefined) return null
  const agentId = filledText(record.agentId)
  const at = timeMs(record.at)
  const transcript = filledText(record.transcript)
  return {
    kind,
    ...(agentId !== undefined ? { agentId } : {}),
    models: texts(record.models),
    efforts: texts(record.efforts),
    ...(at !== undefined ? { at } : {}),
    ...(transcript !== undefined ? { transcript } : {}),
  }
}

function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Whether a stop record read whole is one Downbeat takes as proof the worker stopped. */
export function isStopRecord(stop: StopRecord | null | undefined): stop is StopRecord {
  return stop !== undefined && stop !== null && STOP_KINDS.has(stop.kind)
}

/**
 * A request's state from its markers and, once read, its `.started` text and stop record. Downbeat counts `.started`
 * without `.complete` or `.cancelled` as in flight (workflow.ts); among those, an `.ended` ({pid} or {pid, completed})
 * or a stop record of a kind that proves a stop means the worker stopped without a result, and reconcile's
 * `cancelled-before-start` that it never began.
 */
export function requestState(marker: Markers | undefined, started: StartedMark | undefined, stop: StopRecord | null | undefined): RequestState {
  if (!marker || marker.started === undefined) return 'queued'
  if (marker.cancelled !== undefined) return 'cancelled'
  if (marker.complete !== undefined) return 'completed'
  if (started?.isCancelledBeforeStart) return 'cancelled'
  if (marker.ended !== undefined) return 'stopped'
  if (marker.workerStopped !== undefined && isStopRecord(stop)) return 'stopped'
  return 'running'
}

/** One request as a record; undefined while its request file has not read whole as a dispatch. */
export function requestRecord(id: string, marker: Markers, readings: RequestReadings): RequestRecord | undefined {
  const { meta, started, stop, cancellation } = readings
  if (!meta) return undefined
  const reason = cancellation?.reason
  return {
    id,
    stage: meta.stage,
    role: meta.role,
    round: meta.round,
    generation: meta.generation,
    planned: { ...(meta.model !== undefined ? { model: meta.model } : {}), ...(meta.effort !== undefined ? { effort: meta.effort } : {}) },
    state: requestState(marker, started, stop),
    ...(started?.startedMs !== undefined ? { startedMs: started.startedMs } : {}),
    ...requestEnd(marker, readings),
    lastTouchMs: marker.lastTouch,
    ...(stop ? { stop } : {}),
    ...(reason !== undefined ? { cancelReason: reason } : {}),
  }
}

/**
 * How and when a request ended: the first of `.complete`, `.cancelled`, a stop record and `.ended` it has. The time
 * stays absent until the files that tell it read whole, and so does the end while an unread stop record may take
 * precedence over `.ended`.
 */
function requestEnd(marker: Markers, readings: RequestReadings): Pick<RequestRecord, 'end' | 'endedMs'> {
  const { completion, cancellation, stop } = readings
  if (marker.complete !== undefined) {
    const endedMs = completedAt(marker.complete, marker.started === undefined ? null : readings.started, completion)
    return { end: 'complete', ...(endedMs !== undefined ? { endedMs } : {}) }
  }
  if (marker.cancelled !== undefined) return { end: 'cancelled', ...(cancellation ? { endedMs: cancellation.atMs ?? marker.cancelled } : {}) }
  if (marker.workerStopped !== undefined) {
    if (stop === undefined) return {}
    if (isStopRecord(stop)) return { end: 'stopped', endedMs: stop.at ?? marker.workerStopped }
  }
  return marker.ended !== undefined ? { end: 'ended', endedMs: marker.ended } : {}
}

/**
 * When a completed request ended: its start plus its duration when both are known numbers, else the `.complete`
 * marker's modification time. `started` is null for a request with no `.started` marker, undefined while it is unread.
 */
function completedAt(completeMs: number, started: StartedMark | null | undefined, completion: Completion | undefined): number | undefined {
  if (!completion || started === undefined) return undefined
  const startedMs = started?.startedMs
  return startedMs !== undefined && completion.durationMs !== undefined ? startedMs + completion.durationMs : completeMs
}

/**
 * Every request of a listing with its request file read whole as a dispatch, oldest start first (one with no start
 * time at its last touch), and how many requests are left out because theirs has not.
 */
export function requestRecords(markers: ReadonlyMap<string, Markers>, readingsOf: (id: string) => RequestReadings): { requests: RequestRecord[]; unread: number } {
  const requests: RequestRecord[] = []
  let unread = 0
  for (const [id, marker] of markers) {
    const record = requestRecord(id, marker, readingsOf(id))
    if (record) requests.push(record)
    else unread += 1
  }
  return { requests: requests.sort(byStart), unread }
}

function byStart(left: RequestRecord, right: RequestRecord): number {
  return (left.startedMs ?? left.lastTouchMs) - (right.startedMs ?? right.lastTouchMs) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}
