// The pure builders behind Scanner.detail: one run's event feed, findings ledger,
// dispatch rows, wave receipts, request records, stage entries and check logs,
// assembled from what the scanner read. Nothing here reads a file; every input
// may come from a broken or half-written run directory, so a value its source
// lacks stays absent.
import type {
  DownbeatProgressCheckLog as CheckLog,
  DownbeatProgressEvent as Event,
  DownbeatProgressPlanDetail as PlanDetail,
  DownbeatProgressQuestions as Questions,
  DownbeatProgressRequest as RequestRecord,
  DownbeatProgressRunDetail as RunDetail,
  DownbeatProgressStageMeta as StageMeta,
  DownbeatProgressWave as Wave,
} from './types.ts'
import { dispatchRows, requestIdOf, waveReceipts, type DispatchReceipt, type PlannedChoice } from './dispatches.ts'
import { findingsLedger, type LedgerReceipt, type LedgerStage } from './ledger.ts'
import type { ReportReading } from './report-file.ts'
import type { Markers, RequestMeta } from './requests.ts'
import { cutBetweenWords } from '../lib/text.ts'

/** The most rows the detail's event feed keeps. */
export const DETAIL_EVENTS = 200
/** An event's text is kept to this many characters, more than any row draws: the deck clips each row it draws. */
const EVENT_TEXT_MOST_CHARACTERS = 1_000

/**
 * Journal events as the pane shows them, in journal order, each text with its lines, which the deck redacts and then
 * draws on one row; an entry that is no event is skipped.
 */
export function journalEvents(events: unknown): Event[] {
  if (!Array.isArray(events)) return []
  return events.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const event = item as { kind?: unknown; stage?: unknown; reason?: unknown; at?: unknown; cause?: unknown; mode?: unknown }
    const kind = String(event.kind ?? '')
    const mode = typeof event.mode === 'string' && event.mode ? ` ${event.mode}` : ''
    const cause = typeof event.cause === 'string' && event.cause ? ` (${event.cause})` : ''
    return [{
      at: (typeof event.at === 'string' ? Date.parse(event.at) : NaN) || 0,
      ...(typeof event.stage === 'string' && event.stage ? { stage: event.stage } : {}),
      text: cutBetweenWords(`${kind}${mode}${cause}: ${String(event.reason ?? '')}`, EVENT_TEXT_MOST_CHARACTERS),
    }]
  })
}

/**
 * A request's rows from its markers: started (unless reconcile marked it never started), completed, stopped without
 * result, cancelled before start or superseded, and advanced. `meta` names the worker; without it the row names the
 * request.
 */
export function requestEvents(id: string, marker: Markers, meta: RequestMeta | undefined, isNeverStarted: boolean): Event[] {
  const who = meta ? `${meta.role} r${meta.round}` : `request ${id.slice(0, 8)}`
  const stage = meta?.stage
  const rows: Event[] = []
  const push = (at: number | undefined, what: string): void => {
    if (at !== undefined) rows.push({ at, ...(stage ? { stage } : {}), text: `${who} ${what}` })
  }
  if (!isNeverStarted) push(marker.started, 'started')
  push(marker.complete, 'completed')
  if (marker.complete === undefined) push(marker.ended ?? marker.workerStopped, 'stopped without result')
  push(marker.cancelled, isNeverStarted ? 'cancelled before start' : 'superseded')
  push(marker.advance, 'advanced')
  return rows
}

/** The newest `limit` timed events, newest first. */
export function newestEvents(events: readonly Event[], limit: number): Event[] {
  return events.filter(event => event.at > 0).sort((a, b) => b.at - a.at).slice(0, limit)
}

/** The worker a receipt recorded, by the request its session names. */
export function receiptMetas(receipts: readonly DispatchReceipt[]): Map<string, RequestMeta> {
  const metas = new Map<string, RequestMeta>()
  for (const receipt of receipts) {
    const id = requestIdOf(receipt?.session)
    if (!id || typeof receipt.stage !== 'string' || typeof receipt.role !== 'string') continue
    metas.set(id, {
      stage: receipt.stage,
      role: receipt.role,
      round: typeof receipt.round === 'number' ? receipt.round : 0,
      generation: typeof receipt.generation === 'number' ? receipt.generation : 0,
    })
  }
  return metas
}

/** A journal stage entry as the detail reads it: its review and claim, and the worktree, branch and commits it names. */
export type DetailStage = LedgerStage & {
  claim?: { checkPid?: unknown }
  worktree?: string
  branch?: string
  base?: string
  head?: string
  review?: { rounds?: number; reviewers?: readonly string[]; status?: string; reason?: string }
}

/** The journal as the detail reads it: only its shape is trusted, never its entries. */
export type DetailJournal = {
  stages: Readonly<Record<string, DetailStage>>
  receipts: ReadonlyArray<LedgerReceipt & DispatchReceipt>
  events?: unknown
}

export type DetailSources = {
  runDir: string
  waves: readonly Pick<Wave, 'stages'>[]
  journal?: DetailJournal
  plan?: PlanDetail
  /** Rows for the run's request markers. */
  requestEvents: readonly Event[]
  startedAt: (requestId: string) => number | undefined
  requested: (requestId: string) => PlannedChoice | undefined
  /** The run's requests read whole, oldest start first, and how many were left out. */
  requests: readonly RequestRecord[]
  unreadRequests: number
  checkLogs: readonly CheckLog[]
  report?: ReportReading
  questions?: Questions
  problems: readonly string[]
}

export function runDetail(sources: DetailSources): RunDetail {
  const problems = [...sources.problems]
  const { journal } = sources
  const cost = sources.report?.cost
  return {
    runDir: sources.runDir,
    events: newestEvents([...journalEvents(journal?.events), ...sources.requestEvents], DETAIL_EVENTS),
    ...(journal ? journalDetail(journal, sources, problems) : { waveReceipts: sources.waves.map(() => undefined) }),
    requests: [...sources.requests],
    unreadRequests: sources.unreadRequests,
    checkLogs: [...sources.checkLogs],
    ...(cost ? { cost } : {}),
    ...(sources.report ? { report: sources.report.report } : {}),
    ...(sources.questions ? { questions: sources.questions } : {}),
    ...(sources.plan ? { plan: sources.plan } : {}),
    problems,
  }
}

/** What only the journal tells: the findings ledger, the dispatch rows and wave receipts, the checks running and the stage entries. */
function journalDetail(journal: DetailJournal, sources: DetailSources, problems: string[]): Pick<RunDetail, 'findings' | 'dispatches' | 'checksRunning' | 'waveReceipts' | 'stages'> {
  const ledger = findingsLedger(journal.stages, journal.receipts)
  if (ledger.unreadable > 0) problems.push(`${ledger.unreadable} recorded findings are unreadable`)
  const dispatches = dispatchRows(journal.receipts, sources.startedAt, sources.requested)
  return {
    findings: ledger.findings,
    dispatches,
    checksRunning: Object.entries(journal.stages).flatMap(([id, entry]) => typeof entry?.claim?.checkPid === 'number' ? [id] : []),
    waveReceipts: waveReceipts(sources.waves, dispatches, sources.report?.cost),
    stages: Object.fromEntries(Object.entries(journal.stages).map(([id, entry]) => [id, stageMeta(entry)])),
  }
}

function stageMeta(entry: DetailStage): StageMeta {
  const { worktree, branch, base, head, review } = entry
  return {
    ...(worktree !== undefined ? { worktree } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(base !== undefined ? { base } : {}),
    ...(head !== undefined ? { head } : {}),
    ...(review?.rounds !== undefined ? { rounds: review.rounds } : {}),
    reviewers: [...review?.reviewers ?? []],
    ...(review?.status !== undefined ? { reviewStatus: review.status } : {}),
    ...(review?.reason ? { reason: review.reason } : {}),
  }
}
