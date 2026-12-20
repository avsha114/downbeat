// Builds the pane's snapshot from Downbeat v2 run directories, one run's detail
// for the deck, and lists the plan files prompt completion offers, through three
// file calls (list, read, stat), so the same code runs over `$.fs` in a session
// and over a fixture in a test. Read-only: it never writes, locks or runs anything.
// Journal shapes are downbeat's (scripts/runner.ts Run/StageRun,
// journal.ts schema, workflow.ts request markers, checkpoint.ts session files).
import type {
  DownbeatProgressCheckpoint as Checkpoint,
  DownbeatProgressCheckWait as CheckWait,
  DownbeatProgressClaim as Claim,
  DownbeatProgressEvent as Event,
  DownbeatProgressInfraCause as InfraCause,
  DownbeatProgressInfraRetry as InfraRetry,
  DownbeatProgressLiveness as Liveness,
  DownbeatProgressPlan as Plan,
  DownbeatProgressPlanDetail as PlanDetail,
  DownbeatProgressQuestions as Questions,
  DownbeatProgressRequest as RequestRecord,
  DownbeatProgressRun as RunView,
  DownbeatProgressRunDetail as RunDetail,
  DownbeatProgressSnapshot as Snapshot,
  DownbeatProgressStage as StageView,
  DownbeatProgressStopRecord as StopRecord,
  DownbeatProgressVerdicts as Verdicts,
  DownbeatProgressWave as Wave,
} from './types.ts'
import { planDetails, planName, planStages, type PlanStage } from './plan-index.ts'
import { CheckLogIndex } from './check-logs.ts'
import { journalEvents, newestEvents, receiptMetas, requestEvents, runDetail } from './detail.ts'
import { requestIdOf } from './dispatches.ts'
import { reviewVerdict } from './ledger.ts'
import {
  parsedCancellation, parsedCompletion, parsedRequestMeta, parsedStartedMark, parsedStopRecord, requestRecords, requestState,
  type Cancellation, type Completion, type Markers, type RequestMeta, type RequestReadings, type StartedMark,
} from './requests.ts'
import { readReport, type ReportReading } from './report-file.ts'
import { isWholeRead, readQuestions } from './questions-file.ts'
import { buildPhases } from '../../scripts/lib/topology.ts'
import { cutBetweenWords, REQUEST_FILE, RUN_ID } from '../lib/text.ts'

export { reviewVerdict }

export type Entry = { name: string; kind: 'file' | 'dir' | 'other'; size: number; mtimeMs: number }
export type Files = {
  list: (path: string) => Promise<readonly Entry[]>
  read: (path: string) => Promise<string>
  stat: (path: string) => Promise<{ kind: 'file' | 'dir' | 'other' }>
}

export const LIMITS = {
  /** A worker that touched none of its request files for this long no longer counts as live. */
  workerQuietMs: 45 * 60_000,
  /** A journal written this recently is live even with nothing in flight (controller between dispatches). */
  journalFreshMs: 10 * 60_000,
  /** Non-terminal runs quiet for longer than this are dormant. */
  waitingMs: 6 * 3_600_000,
  /** Blocked and awaiting-merge runs stay listed this long. */
  attentionMs: 3 * 86_400_000,
  readBytes: 4 * 1024 * 1024,
  eventsPerRun: 10,
  requestReadsPerScan: 24,
  /** Plan files read for prompt completion, the newest file names first. */
  planFiles: 200,
  planBytes: 1024 * 1024,
}

/** run.json as JSON.parse left it: only the shape of a Downbeat v2 journal is checked, none of its values. */
type ParsedJournal = {
  version: 2
  id: string
  status: string
  stages: Record<string, unknown>
  receipts: unknown[]
  active: Record<string, unknown>
  planRevision?: unknown
  planHash?: unknown
  error?: unknown
  events?: unknown
}

/** A receipt's fields as they may stand in any journal. */
type JournalReceipt = {
  stage?: unknown; role?: unknown; round?: unknown; generation?: unknown; result?: unknown
  session?: unknown; model?: unknown; effort?: unknown; durationMs?: unknown; usage?: unknown; served?: unknown; filed?: unknown
}

type JournalStage = {
  status: Exclude<StageView['status'], 'not-started'>
  ordinal?: number
  generation?: number
  requestId?: string
  claim?: { pid?: number; checkPid?: number }
  implementationDone: boolean
  checksPassed: boolean
  checkWait?: unknown
  error?: string
  worktree?: string
  branch?: string
  base?: string
  head?: string
  review: { rounds: number; status: NonNullable<StageView['review']>; reviewers: string[]; open: unknown[]; notes: unknown[]; reason?: string }
}

/**
 * The journal the scanner draws from, every value it reads checked against what Downbeat writes
 * (scripts/journal.ts): a run status Downbeat does not write reads as 'unknown', and a stage entry or
 * a field that does not read is left out.
 */
type Journal = {
  id: string
  status: RunView['status']
  planRevision?: string
  planHash: string
  error?: string
  active: Record<string, string>
  events: unknown[]
  receipts: JournalReceipt[]
  stages: Record<string, JournalStage>
}

/** A journal and what of run.json it left out or read as unknown. */
type TrustedJournal = { journal: Journal; problems: string[] }

type Target = { checkout: string; runDir: string; id: string }
type Stamp = { size: number; mtimeMs: number }
/**
 * A run's requests folder as one listing found it: the markers by request id and every file's stamp by name, and why
 * the folder could not be listed when it could not.
 */
type RequestListing = { markers: Map<string, Markers>; files: ReadonlyMap<string, Stamp>; problem?: string }
type Listing = RequestListing & { entries: readonly Entry[]; listedAt: number }
/** What reading one run's request files needs: where they are, the stamps listed, and the pass's read budget. */
type RequestReads = { runDir: string; files: ReadonlyMap<string, Stamp>; mayRead: () => boolean }
/**
 * questions.md as one read found it: what it holds, with the modification time listed and whether the read took the
 * whole file the listing saw, or why it could not be read.
 */
type QuestionsRead = { reading: Questions; modifiedMs: number; isWhole: boolean } | { problem: string }

const REQUEST_ID = /^[0-9a-f]{32}$/
const QUESTIONS_FILE = 'questions.md'
const TORN_QUESTIONS_PROBLEM = `${QUESTIONS_FILE} changed while it was read; it is read again at the next scan`
const PLAN_REVISION = /^plan-revision-[0-9a-f]+\.yaml$/
const RUN_STATUSES = ['ready', 'running', 'blocked', 'awaiting-merge', 'merged', 'abandoned'] as const satisfies ReadonlyArray<RunView['status']>
const STAGE_STATUSES = ['pending', 'running', 'passed', 'merged', 'blocked'] as const satisfies ReadonlyArray<JournalStage['status']>
const REVIEW_STATUSES = ['review', 'repair', 'passed', 'blocked'] as const satisfies ReadonlyArray<JournalStage['review']['status']>
const MARKERS = new Map<string, Exclude<keyof Markers, 'lastTouch'>>([
  ['started', 'started'], ['complete', 'complete'], ['ended', 'ended'], ['worker-stopped', 'workerStopped'], ['cancelled', 'cancelled'], ['advance', 'advance'],
])

// The controller's caps (scripts/journal.ts INFRA_RETRY_CAPS), which the hooks module cannot import; null: no cap.
const INFRA_RETRY_CAPS: Readonly<Record<InfraCause, number | null>> = { 'infra-network': 30, 'infra-auth': 30, 'parent-exit': 2, 'provider-limit': null }

const join = (...parts: string[]): string => parts.join('/').replace(/\/{2,}/g, '/')
const parent = (path: string): string => path.replace(/\/[^/]+\/?$/, '') || '/'
const base = (path: string): string => path.replace(/\/+$/, '').replace(/^.*\//, '')
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)
const stampOf = (entry: Entry): Stamp => ({ size: entry.size, mtimeMs: entry.mtimeMs })
/** The stamp of a file no listing showed. */
const UNLISTED: Stamp = { size: -1, mtimeMs: -1 }
const isSameStamp = <Known extends Stamp>(known: Known | undefined, current: Stamp): known is Known =>
  known !== undefined && known.size === current.size && known.mtimeMs === current.mtimeMs

/** `path` taken from `from` when relative, `.` and `..` folded: git writes relative worktree pointers under `--relative-paths`. */
export function resolvePath(from: string, path: string): string {
  const segments: string[] = []
  for (const part of (path.startsWith('/') ? path : `${from}/${path}`).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') segments.pop()
    else segments.push(part)
  }
  return `/${segments.join('/')}`
}

/** The run directory a session binding (`<profile>/downbeat/sessions/<sid>.run.json`) names, when it names one. */
export function boundRunDir(text: string): string | undefined {
  let binding: unknown
  try {
    binding = JSON.parse(text)
  } catch {
    return undefined
  }
  const runDir = binding && typeof binding === 'object' ? (binding as { runDir?: unknown }).runDir : undefined
  if (typeof runDir !== 'string' || !runDir.startsWith('/')) return undefined
  const path = resolvePath('/', runDir)
  return RUN_ID.test(base(path)) ? path : undefined
}

export class Scanner {
  /** Each run's journal as last read whole: a later read that fails leaves it in place. */
  private journals = new Map<string, Stamp & TrustedJournal>()
  private plans = new Map<string, PlanStage[] | null>()
  /** Each plan file's name as last read, null when the file is no v2 plan or was not readable. */
  private planNames = new Map<string, { size: number; mtimeMs: number; name: string | null }>()
  /** Each plan's stage details by plan hash, null when its file holds no readable stages. */
  private planDetailsByHash = new Map<string, PlanDetail | null>()
  // A request file and its markers other than `.worker-stopped` never change once written whole, so each is read whole once.
  private requests = new Map<string, RequestMeta | null>()
  private startedMarks = new Map<string, StartedMark>()
  private completions = new Map<string, Completion>()
  private cancellations = new Map<string, Cancellation>()
  /**
   * Each request's `.worker-stopped` record as last read whole, with the stamp its file had then: Downbeat rewrites
   * that file in place, so it is read again whenever a listing shows another stamp.
   */
  private stopRecords = new Map<string, { stamp: Stamp; record: StopRecord | null }>()
  /** Request-folder files that did not read whole, by name, with the stamp they had then and why. */
  private unreadableRequestFiles = new Map<string, { stamp: Stamp; problem: string }>()
  private known = new Map<string, RunView>()
  /**
   * The run directories a pass listed but could not read as a run and no view stands in for, kept until a pass reads
   * the run or a discovery no longer lists it.
   */
  private unreadRuns = new Map<string, Target>()
  /** What of its journal each known run's view left out or read as unknown, each problem naming the run. */
  private runProblems = new Map<string, string[]>()
  /** The stamp of the journal each known run's view was built from. */
  private viewJournals = new Map<string, Stamp>()
  /** Each run directory's entries and request markers as the scan at `listedAt` listed them. */
  private listings = new Map<string, Listing>()
  private reports = new Map<string, { size: number; mtimeMs: number; reading: ReportReading }>()
  /** Each run's questions.md as last read whole, with the stamp it had then; the snapshot and the detail share it. */
  private questionReadings = new Map<string, Stamp & { reading: Questions }>()
  private readonly checkLogs: CheckLogIndex
  private roots: { start: string; root: string; checkouts: string[]; main?: string } | undefined
  private readonly files: Files
  constructor(files: Files) {
    this.files = files
    this.checkLogs = new CheckLogIndex(path => files.read(path), LIMITS.readBytes)
  }

  /**
   * The checkout holding `start`, the main checkout, and every registered worktree that is not downbeat's own; `main`
   * is absent when `start` lies in no Git checkout.
   */
  async checkouts(start: string): Promise<{ root: string; checkouts: string[]; main?: string }> {
    let dir = start
    let kind: 'file' | 'dir' | 'other' | undefined
    for (;;) {
      kind = await this.files.stat(join(dir, '.git')).then(stat => stat.kind, () => undefined)
      if (kind) break
      const up = parent(dir)
      if (up === dir) return { root: start, checkouts: [start] }
      dir = up
    }
    let main = dir
    if (kind === 'file') {
      const pointer = await this.files.read(join(dir, '.git')).catch(() => '')
      const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)?.[1]
      const resolved = gitdir ? resolvePath(dir, gitdir) : ''
      const at = resolved.indexOf('/.git/worktrees/')
      if (at > 0) main = resolved.slice(0, at)
    }
    const found = new Set([dir, main])
    for (const entry of await this.files.list(join(main, '.git', 'worktrees')).catch(() => [])) {
      if (entry.kind !== 'dir') continue
      const holder = join(main, '.git', 'worktrees', entry.name)
      const pointer = (await this.files.read(join(holder, 'gitdir')).catch(() => '')).trim()
      const path = pointer ? resolvePath(holder, pointer).replace(/\/\.git$/, '') : ''
      if (path && !path.includes('/.worktrees/downbeat/')) found.add(path)
    }
    return { root: dir, checkouts: [...found], main }
  }

  /**
   * One pass: discovery over every checkout when `discover`, else only the runs already known not to be dormant.
   * `bound` is the session's bound run directory, scanned wherever it lives and listed first.
   */
  async scan(start: string, now: number, discover: boolean, includeDormant = false, bound?: string): Promise<Snapshot> {
    const problems: string[] = []
    if (discover || this.roots?.start !== start) this.roots = { start, ...(await this.checkouts(start)) }
    const { root, checkouts, main } = this.roots
    const boundId = bound ? base(bound) : undefined
    const targets: Target[] = []
    if (discover) {
      for (const checkout of checkouts) {
        const directory = join(checkout, '.downbeat', 'runs')
        for (const entry of await this.files.list(directory).catch(() => [])) {
          if (entry.kind === 'dir' && RUN_ID.test(entry.name)) targets.push({ checkout, runDir: join(directory, entry.name), id: entry.name })
        }
      }
      // Run ids are unique, so a bound run found under another spelling of its path is the same run.
      if (bound && boundId && !targets.some(target => target.id === boundId)) targets.push({ checkout: parent(parent(parent(bound))), runDir: bound, id: boundId })
    } else {
      for (const run of this.known.values()) if (run.liveness !== 'dormant') targets.push({ checkout: run.checkout, runDir: run.runDir, id: run.id })
    }
    // A discovery pass lists every run there is, so a run it did not find is gone, or was found under another path.
    if (discover) for (const runDir of [...this.known.keys(), ...this.unreadRuns.keys()]) if (!targets.some(target => target.runDir === runDir)) this.forget(runDir)
    let budget = LIMITS.requestReadsPerScan
    for (const target of targets) {
      try {
        const view = await this.readRun(target.checkout, target.runDir, now, () => budget-- > 0, includeDormant)
        if (view) this.known.set(target.runDir, view)
        else this.forget(target.runDir)
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        // A run directory removed since the last pass is no problem: the run is no longer listed.
        if (/ENOENT|ENOTDIR/.test(text)) {
          this.forget(target.runDir)
          continue
        }
        problems.push(`${target.id}: ${cutBetweenWords(text, 160)}`)
      }
      if (this.known.has(target.runDir)) this.unreadRuns.delete(target.runDir)
      else this.unreadRuns.set(target.runDir, target)
    }
    const isShown = (target: Target): boolean => checkouts.includes(target.checkout) || target.id === boundId
    const runs = [...this.known.values()]
      .filter(isShown)
      .map(run => ({ ...run, isBound: run.id === boundId }))
      .sort((a, b) => Number(b.isBound) - Number(a.isBound) || rank(a.liveness) - rank(b.liveness) || b.lastActivityMs - a.lastActivityMs)
    for (const run of runs) problems.push(...this.runProblems.get(run.runDir) ?? [])
    const unreadRunIds = [...this.unreadRuns.values()].filter(isShown).map(target => target.id)
    return {
      scannedAt: now, root, checkouts, runs, ...(unreadRunIds.length > 0 ? { unreadRunIds } : {}), problems, ...(main !== undefined ? { mainCheckout: main } : {}),
    }
  }

  /**
   * Everything the deck shows for one run beyond the snapshot, from the journal and plan this scanner caches and the
   * run directory as the scan at `now` listed it (listed again when that scan did not read the run). Reads at most a
   * fixed number of request markers, request files and check logs per call; what is left unread is read on later
   * calls, the newest requests first. Never throws: an unreadable or half-written file adds a line to `problems` and
   * leaves what it holds absent.
   */
  async detail(run: RunView, now: number): Promise<RunDetail> {
    const problems: string[] = []
    const noJournal = {
      runDir: run.runDir, waves: run.waves, requestEvents: [], startedAt: () => undefined, requested: () => undefined, requests: [], unreadRequests: 0, checkLogs: [], problems,
    }
    try {
      const listed = this.listings.get(run.runDir)
      const { entries, markers, files, problem: listingProblem } = listed?.listedAt === now ? listed : await this.listRun(run.runDir, now)
      const entryOf = (name: string) => entries.find(entry => entry.name === name && entry.kind === 'file')
      let budget = LIMITS.requestReadsPerScan
      const reads: RequestReads = { runDir: run.runDir, files, mayRead: () => budget-- > 0 }
      const journal = await this.detailJournal(run.runDir, entryOf('run.json'), problems)
      const plan = journal ? await this.detailPlan(run.runDir, journal, entries, problems) : undefined
      const report = await this.detailReport(run.runDir, entryOf('report.md'), problems)
      const questions = await this.questionsOf(run.runDir, entryOf(QUESTIONS_FILE))
      const questionsProblem = questionsReadProblem(questions)
      if (questionsProblem !== undefined) problems.push(questionsProblem)
      const checkLogs = await this.checkLogs.logs(run.runDir, entries.filter(entry => entry.kind === 'file'), plan)
      problems.push(...checkLogs.problems)
      const receipts = journal?.receipts ?? []
      for (const receipt of [...receipts].reverse()) {
        const id = requestIdOf(receipt?.session)
        if (!id) continue
        if (markers.get(id)?.started !== undefined) await this.startedMark(reads, id)
        if (typeof receipt.model !== 'string' || typeof receipt.effort !== 'string') await this.requestMetaOf(reads, id)
      }
      const recorded = receiptMetas(receipts)
      const rows: Event[] = []
      const newestFirst = [...markers].sort((a, b) => b[1].lastTouch - a[1].lastTouch)
      for (const [id, marker] of newestFirst) {
        const meta = this.requests.get(id) ?? recorded.get(id) ?? await this.requestMetaOf(reads, id)
        const isNeverStarted = marker.started !== undefined && marker.complete === undefined && await this.isCancelledBeforeStart(reads, id)
        rows.push(...requestEvents(id, marker, meta ?? undefined, isNeverStarted))
      }
      const records = await this.requestRecordsOf(reads, newestFirst)
      if (listingProblem !== undefined) problems.push(listingProblem)
      problems.push(...this.requestFileProblems(files), ...this.requestProblems(markers, files))
      return runDetail({
        ...noJournal,
        ...(journal ? { journal } : {}),
        ...(plan ? { plan } : {}),
        ...(report ? { report } : {}),
        ...(questions && 'reading' in questions ? { questions: questions.reading } : {}),
        requestEvents: rows,
        requests: records.requests,
        unreadRequests: records.unread,
        startedAt: id => this.startedMarks.get(id)?.startedMs,
        requested: id => {
          const meta = this.requests.get(id)
          return meta ? { ...(meta.model !== undefined ? { model: meta.model } : {}), ...(meta.effort !== undefined ? { effort: meta.effort } : {}) } : undefined
        },
        checkLogs: checkLogs.logs,
      })
    } catch (error) {
      problems.push(`${run.id}: ${cutBetweenWords(errorText(error), 160)}`)
      return runDetail(noJournal)
    }
  }

  /**
   * The run's request records as far as the budget lets their files read, newest requests first: every request file
   * before any marker, so each request is listed as soon as its file reads.
   */
  private async requestRecordsOf(reads: RequestReads, newestFirst: ReadonlyArray<readonly [string, Markers]>): Promise<{ requests: RequestRecord[]; unread: number }> {
    for (const [id] of newestFirst) await this.requestMetaOf(reads, id)
    for (const [id, marker] of newestFirst) await this.readEndMarkers(reads, id, marker)
    return requestRecords(new Map(newestFirst), id => this.readingsOf(id))
  }

  /** Reads, as the budget allows, each marker of a request its record's times and end need that has not read whole yet. */
  private async readEndMarkers(reads: RequestReads, id: string, marker: Markers): Promise<void> {
    if (marker.started !== undefined) await this.startedMark(reads, id)
    if (marker.complete !== undefined) await this.completion(reads, id)
    if (marker.cancelled !== undefined) await this.cancellation(reads, id)
    if (marker.workerStopped !== undefined) await this.stopRecord(reads, id)
  }

  /** The files of a request read whole so far. */
  private readingsOf(id: string): RequestReadings {
    return {
      meta: this.requests.get(id),
      started: this.startedMarks.get(id),
      completion: this.completions.get(id),
      cancellation: this.cancellations.get(id),
      stop: this.stopRecords.get(id)?.record,
    }
  }

  private async listRun(runDir: string, now: number): Promise<Listing> {
    const entries = await this.files.list(runDir)
    return { entries, ...await this.requestListing(runDir, entries), listedAt: now }
  }

  /** Why each request-folder file that did not read whole at the stamp the listing still shows is unreadable. */
  private requestFileProblems(files: ReadonlyMap<string, Stamp>): string[] {
    return [...files].flatMap(([name, stamp]) => {
      const unreadable = this.unreadableRequestFiles.get(name)
      return unreadable && isSameStamp(unreadable.stamp, stamp) ? [unreadable.problem] : []
    })
  }

  /**
   * What makes a listed request no record: markers with no request file, or a request file that read whole naming no
   * worker. A request file not read yet is no problem.
   */
  private requestProblems(markers: ReadonlyMap<string, Markers>, files: ReadonlyMap<string, Stamp>): string[] {
    return [...markers.keys()].flatMap(id => {
      if (!files.has(`${id}.json`)) return [`markers for ${id} have no request file`]
      return this.requests.get(id) === null ? [`requests/${id}.json names no worker`] : []
    })
  }

  /**
   * The journal the scan cached when the file is unchanged, else read again. When it no longer reads, a problem says
   * why and the journal last read whole stands in, as it does for the run's snapshot; undefined when none ever read.
   */
  private async detailJournal(runDir: string, entry: Entry | undefined, problems: string[]): Promise<Journal | undefined> {
    if (!entry) {
      problems.push('run.json is missing')
      return undefined
    }
    const cached = this.journals.get(runDir)
    const journalOf = (trusted: TrustedJournal | undefined): Journal | undefined => {
      problems.push(...trusted?.problems ?? [])
      return trusted?.journal
    }
    if (isSameStamp(cached, entry)) return journalOf(cached)
    let read: TrustedJournal | undefined
    try {
      read = await this.parseJournal(runDir, entry)
    } catch (error) {
      problems.push(`run.json: ${cutBetweenWords(errorText(error), 160)}`)
      return journalOf(cached)
    }
    if (read) return journalOf(read)
    problems.push('run.json is not a Downbeat v2 journal')
    return journalOf(cached)
  }

  /** The run's plan details, read once per plan hash; a file with no readable stages is remembered as such. */
  private async detailPlan(runDir: string, journal: Journal, entries: readonly Entry[], problems: string[]): Promise<PlanDetail | undefined> {
    const planFile = journal.planRevision ?? 'plan.yaml'
    let detail = this.planDetailsByHash.get(journal.planHash)
    if (detail === undefined) {
      const entry = entries.find(candidate => candidate.name === planFile && candidate.kind === 'file')
      if (!entry) {
        problems.push(`${planFile} is missing`)
        return undefined
      }
      if (entry.size > LIMITS.planBytes) {
        problems.push(`${planFile} is ${entry.size} bytes, over the plan read limit`)
        return undefined
      }
      try {
        detail = planDetails(await this.files.read(join(runDir, planFile))) ?? null
      } catch (error) {
        problems.push(`${planFile}: ${cutBetweenWords(errorText(error), 160)}`)
        return undefined
      }
      this.planDetailsByHash.set(journal.planHash, detail)
    }
    if (detail === null) problems.push(`${planFile} has no readable stages`)
    return detail ?? undefined
  }

  /** report.md's cost and text, read again only when its size or modification time changed. */
  private async detailReport(runDir: string, entry: Entry | undefined, problems: string[]): Promise<ReportReading | undefined> {
    if (!entry) return undefined
    const cached = this.reports.get(runDir)
    if (cached && cached.size === entry.size && cached.mtimeMs === entry.mtimeMs) return cached.reading
    if (entry.size > LIMITS.readBytes) {
      problems.push(`report.md is ${entry.size} bytes, over the 4 MiB read limit`)
      return undefined
    }
    try {
      const reading = readReport(await this.files.read(join(runDir, 'report.md')), entry.size)
      this.reports.set(runDir, { size: entry.size, mtimeMs: entry.mtimeMs, reading })
      return reading
    } catch (error) {
      problems.push(`report.md: ${cutBetweenWords(errorText(error), 160)}`)
      return undefined
    }
  }

  /**
   * questions.md, read again only when its size or modification time changed, and on every call while no read took
   * the whole file listed: undefined when the run has none, else what it holds or why it could not be read.
   */
  private async questionsOf(runDir: string, entry: Entry | undefined): Promise<QuestionsRead | undefined> {
    if (!entry) return undefined
    const cached = this.questionReadings.get(runDir)
    if (isSameStamp(cached, entry)) return { reading: cached.reading, modifiedMs: entry.mtimeMs, isWhole: true }
    if (entry.size > LIMITS.readBytes) return { problem: `${QUESTIONS_FILE} is ${entry.size} bytes, over the 4 MiB read limit` }
    let text: string
    try {
      text = await this.files.read(join(runDir, QUESTIONS_FILE))
    } catch (error) {
      return { problem: `${QUESTIONS_FILE} could not be read: ${cutBetweenWords(errorText(error), 160)}` }
    }
    const reading = readQuestions(text, entry.size)
    const isWhole = isWholeRead(text, entry.size)
    if (isWhole) this.questionReadings.set(runDir, { ...stampOf(entry), reading })
    return { reading, modifiedMs: entry.mtimeMs, isWhole }
  }

  /**
   * The Downbeat v2 plans in `<root>/docs/dev/<feature>/plans/*.yaml`, newest file name first. A file is read again
   * only when its size or modification time changed.
   */
  async planFiles(root: string): Promise<Plan[]> {
    const featuresDirectory = join(root, 'docs', 'dev')
    const listed: Array<{ path: string; entry: Entry }> = []
    for (const feature of await this.files.list(featuresDirectory).catch(() => [])) {
      if (feature.kind !== 'dir') continue
      const directory = join(featuresDirectory, feature.name, 'plans')
      for (const entry of await this.files.list(directory).catch(() => [])) {
        if (entry.kind === 'file' && entry.name.endsWith('.yaml')) listed.push({ path: join(directory, entry.name), entry })
      }
    }
    const kept = listed.sort((a, b) => descending(a.entry.name, b.entry.name) || descending(a.path, b.path)).slice(0, LIMITS.planFiles)
    const keptPaths = new Set(kept.map(file => file.path))
    for (const path of this.planNames.keys()) if (!keptPaths.has(path)) this.planNames.delete(path)
    const plans: Plan[] = []
    for (const { path, entry } of kept) {
      const name = await this.planNameOf(path, entry)
      if (name !== null) plans.push({ path, name })
    }
    return plans
  }

  private async planNameOf(path: string, entry: Entry): Promise<string | null> {
    const cached = this.planNames.get(path)
    if (cached && cached.size === entry.size && cached.mtimeMs === entry.mtimeMs) return cached.name
    const name = entry.size > LIMITS.planBytes ? null : await this.files.read(path).then(source => planName(source) ?? null, () => null)
    this.planNames.set(path, { size: entry.size, mtimeMs: entry.mtimeMs, name })
    return name
  }

  private forget(runDir: string): void {
    this.known.delete(runDir)
    this.runProblems.delete(runDir)
    this.viewJournals.delete(runDir)
    this.journals.delete(runDir)
    this.listings.delete(runDir)
    this.reports.delete(runDir)
    this.questionReadings.delete(runDir)
    this.unreadRuns.delete(runDir)
    this.checkLogs.forget(runDir)
  }

  private async readRun(checkout: string, runDir: string, now: number, mayRead: () => boolean, includeDormant: boolean): Promise<RunView | undefined> {
    const entries = await this.files.list(runDir)
    const journalEntry = entries.find(entry => entry.name === 'run.json' && entry.kind === 'file')
    if (!journalEntry) return undefined
    const prior = this.known.get(runDir)
    const cached = this.journals.get(runDir)
    const newest = Math.max(...entries.map(entry => entry.mtimeMs))
    // A run untouched for longer than the attention window is dormant whatever its journal says: list it
    // without reading a journal that may be megabytes, until the person asks to see dormant runs.
    if (!cached && !includeDormant && now - newest > LIMITS.attentionMs) {
      this.runProblems.delete(runDir)
      return stub(checkout, runDir, newest)
    }
    // The journal cache is shared with detail(), so a cached journal may be newer than the one the prior view was built from.
    if (prior?.liveness === 'dormant' && isSameStamp(this.viewJournals.get(runDir), journalEntry)) return prior
    const trusted = isSameStamp(cached, journalEntry) ? cached : await this.parseJournal(runDir, journalEntry)
    if (!trusted) return undefined
    const { journal } = trusted
    const id = base(runDir)
    // The run is its directory: a journal that names another run is read, but no action may take its status.
    const isOwnJournal = journal.id === id
    const status = isOwnJournal ? journal.status : 'unknown'
    const problems = isOwnJournal ? trusted.problems : [...trusted.problems, 'run.json names a different run; its status reads as unknown']
    const runProblems = problems.map(problem => `${id}: ${problem}`)
    this.runProblems.set(runDir, runProblems)
    const planFile = journal.planRevision ?? 'plan.yaml'
    let plan = this.plans.get(journal.planHash)
    if (plan === undefined) {
      plan = (await this.files.read(join(runDir, planFile)).then(planStages, () => undefined)) ?? null
      this.plans.set(journal.planHash, plan)
    }
    const questions = await this.questionsOf(runDir, entries.find(entry => entry.name === QUESTIONS_FILE && entry.kind === 'file'))
    const requests = await this.requestListing(runDir, entries)
    const { markers } = requests
    if (requests.problem !== undefined) runProblems.push(`${id}: ${requests.problem}`)
    this.listings.set(runDir, { entries, ...requests, listedAt: now })
    const reads: RequestReads = { runDir, files: requests.files, mayRead }
    let lastActivityMs = Math.max(journalEntry.mtimeMs, ...entries.map(entry => entry.mtimeMs))
    for (const marker of markers.values()) lastActivityMs = Math.max(lastActivityMs, marker.lastTouch)
    const startedMs = this.earliestStart(markers)

    const stages = stageViews(journal, plan)
    for (const stage of stages) {
      const entry = journal.stages[stage.id]
      if (!entry || stage.review !== 'review') continue
      const current = entry.requestId
      if (current && journal.active[stage.id] && journal.active[stage.id] !== 'implementer') {
        const mark = markers.get(current)
        const verdict = mark?.complete !== undefined ? (await this.completion(reads, current))?.verdict : undefined
        if (verdict) {
          stage.verdicts[verdict] += 1
          stage.verdicts.pending = Math.max(0, stage.verdicts.pending - 1)
        }
      }
    }
    const claims = await this.claimViews(reads, journal, markers)
    const events = await this.events(reads, journal, markers, now)
    // A journal still saying 'running' is no evidence of work: only a started request with no end marker is.
    const isInFlight = claims.some(claim => claim.state === 'running' && now - (claim.lastTouchMs ?? 0) < LIMITS.workerQuietMs)
    const age = now - lastActivityMs
    // A fresh journal is no sign of work in a held run: its last write is the one that held it. A blocked run
    // stays live while a worker runs, because the other stages of its wave finish after one blocks.
    const liveness: Liveness =
      status === 'abandoned' ? 'dormant'
      : status === 'merged' ? (age < LIMITS.journalFreshMs ? 'awaiting-merge' : 'dormant')
      : status === 'awaiting-merge' ? (age < LIMITS.attentionMs ? 'awaiting-merge' : 'dormant')
      : isInFlight ? 'live'
      : status === 'blocked' ? (age < LIMITS.attentionMs ? 'blocked' : 'dormant')
      : now - journalEntry.mtimeMs < LIMITS.journalFreshMs ? 'live'
      : age < LIMITS.waitingMs ? 'waiting' : 'dormant'
    const waves = waveViews(plan, stages)
    const checkpoint = lastCheckpoint(journal)
    // A view built without its requests is not kept as a dormant run's final view: the next discovery reads it again.
    if (requests.problem === undefined) this.viewJournals.set(runDir, stampOf(journalEntry))
    else this.viewJournals.delete(runDir)
    return {
      id,
      plan: id.replace(/-[0-9a-f]{12}$/, ''),
      // Where the run was found, never run.json's repository: runs outlive the worktree they started in.
      checkout,
      runDir,
      status,
      liveness,
      isBound: false,
      lastActivityMs,
      waves,
      isWaveOrderKnown: plan !== null,
      stages,
      claims,
      events,
      ...(checkpoint ? { checkpoint } : {}),
      // The controller records a receipt when it takes a worker's result, so a dispatch still out has none yet.
      dispatches: journal.receipts.length + claims.filter(claim => claim.kind === 'dispatch' && claim.state !== 'cancelled').length,
      merged: stages.filter(stage => stage.status === 'merged').length,
      total: stages.length,
      ...(journal.error ? { error: cutBetweenWords(journal.error, 300) } : {}),
      ...(startedMs !== undefined ? { startedMs } : {}),
      ...questionsView(questions),
    }
  }

  /** Reads and caches the journal; undefined when the file is no Downbeat v2 journal. Throws when it cannot be read. */
  private async parseJournal(runDir: string, entry: Entry): Promise<TrustedJournal | undefined> {
    if (entry.size > LIMITS.readBytes) throw new Error(`run.json is ${entry.size} bytes, over the 4 MiB read limit`)
    const parsed: unknown = JSON.parse(await this.files.read(join(runDir, 'run.json')))
    if (!isJournal(parsed)) return undefined
    const trusted = trustedJournal(parsed)
    this.journals.set(runDir, { size: entry.size, mtimeMs: entry.mtimeMs, ...trusted })
    return trusted
  }

  /** The earliest `.started` marker among requests not known to have been cancelled before they started. */
  private earliestStart(markers: Map<string, Markers>): number | undefined {
    let earliest: number | undefined
    for (const [id, marker] of markers) {
      if (marker.started === undefined || this.startedMarks.get(id)?.isCancelledBeforeStart) continue
      earliest = earliest === undefined ? marker.started : Math.min(earliest, marker.started)
    }
    return earliest
  }

  /**
   * The run's requests folder as listed now; empty when the run directory's `entries` hold no such folder. When the
   * folder they show could not be listed, the last good listing's markers and files stand in with a problem, and none
   * before any listing.
   */
  private async requestListing(runDir: string, entries: readonly Entry[]): Promise<RequestListing> {
    const markers = new Map<string, Markers>()
    const files = new Map<string, Stamp>()
    if (!entries.some(entry => entry.name === 'requests' && entry.kind === 'dir')) return { markers, files }
    let listed: readonly Entry[]
    try {
      listed = await this.files.list(join(runDir, 'requests'))
    } catch (error) {
      const lastListing = this.listings.get(runDir)
      return {
        markers: lastListing?.markers ?? markers,
        files: lastListing?.files ?? files,
        problem: `requests/ could not be listed: ${cutBetweenWords(errorText(error), 160)}`,
      }
    }
    for (const entry of listed) {
      const match = REQUEST_FILE.exec(entry.name)
      if (!match) continue
      files.set(entry.name, stampOf(entry))
      const id = match[1] ?? ''
      const marker = markers.get(id) ?? { lastTouch: 0 }
      marker.lastTouch = Math.max(marker.lastTouch, entry.mtimeMs)
      const key = MARKERS.get(match[2] ?? '')
      if (key) marker[key] = entry.mtimeMs
      markers.set(id, marker)
    }
    return { markers, files }
  }

  /** A request's state by requests.ts `requestState`, from its markers and its `.started` text and stop record once read. */
  private async requestState(reads: RequestReads, id: string, marker: Markers | undefined): Promise<NonNullable<Claim['state']>> {
    const started = marker?.started !== undefined ? await this.startedMark(reads, id) : undefined
    const stop = marker?.workerStopped !== undefined ? await this.stopRecord(reads, id) : undefined
    return requestState(marker, started, stop)
  }

  /** Reconcile writes `.started` as `cancelled-before-start` for a request no worker ever began. */
  private async isCancelledBeforeStart(reads: RequestReads, id: string): Promise<boolean> {
    return (await this.startedMark(reads, id))?.isCancelledBeforeStart ?? false
  }

  /** What a request's `.started` marker says once written whole; undefined until then. */
  private async startedMark(reads: RequestReads, id: string): Promise<StartedMark | undefined> {
    const known = this.startedMarks.get(id)
    if (known !== undefined) return known
    const mark = await this.readRequestFile(reads, `${id}.json.started`, parsedStartedMark, 'holds no start time')
    if (mark !== undefined) this.startedMarks.set(id, mark)
    return mark
  }

  /**
   * A request's `.worker-stopped` record once read whole: null when it names no kind, undefined until then. While a
   * rewritten record has not read whole, the record last read whole stands in.
   */
  private async stopRecord(reads: RequestReads, id: string): Promise<StopRecord | null | undefined> {
    const name = `${id}.json.worker-stopped`
    const stamp = reads.files.get(name) ?? UNLISTED
    const known = this.stopRecords.get(id)
    if (known && isSameStamp(known.stamp, stamp)) return known.record
    const record = await this.readRequestFile(reads, name, parsedStopRecord, 'is not whole JSON')
    if (record === undefined) return known?.record
    this.stopRecords.set(id, { stamp, record })
    return record
  }

  /** What a request's `.complete` marker says once written whole; undefined until then. */
  private async completion(reads: RequestReads, id: string): Promise<Completion | undefined> {
    const known = this.completions.get(id)
    if (known !== undefined) return known
    const completion = await this.readRequestFile(reads, `${id}.json.complete`, parsedCompletion, 'is not whole JSON')
    if (completion !== undefined) this.completions.set(id, completion)
    return completion
  }

  /** What a request's `.cancelled` marker says once written whole; undefined until then. */
  private async cancellation(reads: RequestReads, id: string): Promise<Cancellation | undefined> {
    const known = this.cancellations.get(id)
    if (known !== undefined) return known
    const cancellation = await this.readRequestFile(reads, `${id}.json.cancelled`, parsedCancellation, 'is not whole JSON')
    if (cancellation !== undefined) this.cancellations.set(id, cancellation)
    return cancellation
  }

  private async claimViews(reads: RequestReads, journal: Journal, markers: Map<string, Markers>): Promise<Claim[]> {
    const claims: Claim[] = []
    for (const [id, entry] of Object.entries(journal.stages)) {
      if (entry.claim) claims.push({ stage: id, kind: 'controller', ...(entry.claim.pid !== undefined ? { pid: entry.claim.pid } : {}) })
      const role = journal.active[id]
      if (!role) continue
      const marker = entry.requestId ? markers.get(entry.requestId) : undefined
      const state = await this.requestState(reads, entry.requestId ?? '', marker)
      const planned = entry.requestId ? await this.requestMetaOf(reads, entry.requestId) : undefined
      claims.push({
        stage: id, kind: 'dispatch', role, state,
        ...(marker?.started !== undefined && state !== 'cancelled' ? { sinceMs: marker.started } : {}),
        ...(marker ? { lastTouchMs: marker.lastTouch } : {}),
        ...(planned?.model !== undefined ? { model: planned.model } : {}),
        ...(planned?.effort !== undefined ? { effort: planned.effort } : {}),
      })
    }
    return claims
  }

  /** A request file's dispatch once the file reads whole: null when it names no worker, undefined until then. */
  private async requestMetaOf(reads: RequestReads, id: string): Promise<RequestMeta | null | undefined> {
    const known = this.requests.get(id)
    if (known !== undefined) return known
    const meta = await this.readRequestFile(reads, `${id}.json`, parsedRequestMeta, 'is not whole JSON')
    if (meta !== undefined) this.requests.set(id, meta)
    return meta
  }

  /**
   * A requests-folder file read through `parse` when the read budget allows. A file that cannot be read, is over the
   * read limit or does not parse yet is noted with its stamp and why, and read again only once its size or modification
   * time changed; one the listing does not show is tried once, then again once a listing shows it.
   */
  private async readRequestFile<Reading>(reads: RequestReads, name: string, parse: (text: string) => Reading | undefined, unparsed: string): Promise<Reading | undefined> {
    const stamp = reads.files.get(name) ?? UNLISTED
    if (isSameStamp(this.unreadableRequestFiles.get(name)?.stamp, stamp) || !reads.mayRead()) return undefined
    const noteUnreadable = (why: string): undefined => {
      this.unreadableRequestFiles.set(name, { stamp, problem: `requests/${name} ${why}` })
      return undefined
    }
    if (stamp.size > LIMITS.readBytes) return noteUnreadable(`is ${stamp.size} bytes, over the 4 MiB read limit`)
    let text: string
    try {
      text = await this.files.read(join(reads.runDir, 'requests', name))
    } catch (error) {
      return noteUnreadable(`could not be read: ${cutBetweenWords(errorText(error), 160)}`)
    }
    const reading = parse(text)
    if (reading === undefined) return noteUnreadable(unparsed)
    this.unreadableRequestFiles.delete(name)
    return reading
  }

  private async events(reads: RequestReads, journal: Journal, markers: Map<string, Markers>, now: number): Promise<Event[]> {
    const events: Event[] = journalEvents(journal.events)
    const current = new Map<string, RequestMeta>()
    for (const [id, entry] of Object.entries(journal.stages)) {
      if (entry.requestId) current.set(entry.requestId, { stage: id, role: journal.active[id] ?? 'worker', round: entry.review.rounds, generation: entry.generation ?? 0 })
    }
    const recent = [...markers.entries()].filter(([, marker]) => now - marker.lastTouch < LIMITS.waitingMs).sort((a, b) => b[1].lastTouch - a[1].lastTouch)
    for (const [id, marker] of recent.slice(0, LIMITS.eventsPerRun)) {
      const meta = this.requests.get(id) ?? current.get(id) ?? await this.requestMetaOf(reads, id)
      const isNeverStarted = marker.started !== undefined && marker.complete === undefined && await this.isCancelledBeforeStart(reads, id)
      events.push(...requestEvents(id, marker, meta ?? undefined, isNeverStarted))
    }
    return newestEvents(events, LIMITS.eventsPerRun)
  }
}

function stub(checkout: string, runDir: string, lastActivityMs: number): RunView {
  const id = base(runDir)
  return { id, plan: id.replace(/-[0-9a-f]{12}$/, ''), checkout, runDir, status: 'unknown', liveness: 'dormant', isBound: false, lastActivityMs, waves: [], isWaveOrderKnown: false, stages: [], claims: [], events: [], dispatches: 0, merged: 0, total: 0 }
}

/**
 * The run's queued question ids with questions.md's modification time, absent while the file is missing or holds no
 * question and no text; a questions.md that was not read whole is flagged instead.
 */
function questionsView(read: QuestionsRead | undefined): Pick<RunView, 'questions' | 'isQuestionsFileUnread'> {
  if (!read) return {}
  if ('problem' in read || !read.isWhole) return { isQuestionsFileUnread: true }
  const { reading, modifiedMs } = read
  if (reading.items.length === 0 && reading.text.trim() === '') return {}
  return { questions: { ids: reading.items.map(item => item.id), modifiedMs } }
}

/** Why a questions.md read holds less than the file: it could not be read whole, or it changed while it was read. */
function questionsReadProblem(read: QuestionsRead | undefined): string | undefined {
  if (!read) return undefined
  if ('problem' in read) return read.problem
  return read.isWhole ? undefined : TORN_QUESTIONS_PROBLEM
}

function descending(left: string, right: string): number {
  return left < right ? 1 : left > right ? -1 : 0
}

function rank(liveness: Liveness): number {
  return ['live', 'blocked', 'awaiting-merge', 'waiting', 'dormant'].indexOf(liveness)
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

function isOneOf<Value extends string>(value: unknown, values: readonly Value[]): value is Value {
  return typeof value === 'string' && values.some(candidate => candidate === value)
}

function isJournal(value: unknown): value is ParsedJournal {
  if (!isRecord(value)) return false
  return value.version === 2 && typeof value.id === 'string' && typeof value.status === 'string' && isRecord(value.stages) && Array.isArray(value.receipts) && isRecord(value.active)
}

/** The journal with each value the scanner reads checked; what does not read as Downbeat writes it is named in `problems`. */
function trustedJournal(parsed: ParsedJournal): TrustedJournal {
  const problems: string[] = []
  const stages: Record<string, JournalStage> = {}
  for (const [id, value] of Object.entries(parsed.stages)) {
    const stage = trustedStage(value, `run.json stage ${cutBetweenWords(id, 40)}`, problems)
    if (stage) stages[id] = stage
  }
  const { status, planRevision } = parsed
  if (!isOneOf(status, RUN_STATUSES)) problems.push('run.json holds a run status Downbeat does not write; it reads as unknown')
  const isPlanRevision = typeof planRevision === 'string' && PLAN_REVISION.test(planRevision)
  if (planRevision !== undefined && !isPlanRevision) problems.push('run.json names a plan revision Downbeat does not write; plan.yaml is read instead')
  const active: Record<string, string> = {}
  for (const [stage, role] of Object.entries(parsed.active)) if (typeof role === 'string') active[stage] = role
  const journal: Journal = {
    id: parsed.id,
    status: isOneOf(status, RUN_STATUSES) ? status : 'unknown',
    ...(isPlanRevision ? { planRevision } : {}),
    planHash: typeof parsed.planHash === 'string' ? parsed.planHash : '',
    ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
    active,
    events: Array.isArray(parsed.events) ? parsed.events : [],
    receipts: parsed.receipts.filter(isRecord),
    stages,
  }
  return { journal, problems }
}

/** A stage entry as Downbeat writes it; undefined, with a problem, when its status or review does not read. */
function trustedStage(value: unknown, name: string, problems: string[]): JournalStage | undefined {
  const status = isRecord(value) ? value.status : undefined
  const review = isRecord(value) ? trustedReview(value.review) : undefined
  if (!isRecord(value) || !isOneOf(status, STAGE_STATUSES) || !review) {
    problems.push(`${name} has a status or review Downbeat does not write; it is left out`)
    return undefined
  }
  const { claim, requestId } = value
  if (claim !== undefined && !(isRecord(claim) && isCount(claim.pid))) problems.push(`${name} claim names no process id`)
  return {
    status,
    review,
    implementationDone: value.implementationDone === true,
    checksPassed: value.checksPassed === true,
    ...(isCount(value.ordinal) ? { ordinal: value.ordinal } : {}),
    ...(isCount(value.generation) ? { generation: value.generation } : {}),
    ...(typeof requestId === 'string' && REQUEST_ID.test(requestId) ? { requestId } : {}),
    ...(isRecord(claim) ? { claim: { ...(isCount(claim.pid) ? { pid: claim.pid } : {}), ...(isCount(claim.checkPid) ? { checkPid: claim.checkPid } : {}) } } : {}),
    ...(value.checkWait !== undefined ? { checkWait: value.checkWait } : {}),
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
    ...filledTexts(value, ['worktree', 'branch', 'base', 'head']),
  }
}

/** The fields of `record` named in `keys` that hold text, others left out. */
function filledTexts<Key extends string>(record: Record<string, unknown>, keys: readonly Key[]): Partial<Record<Key, string>> {
  const texts: Partial<Record<Key, string>> = {}
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') texts[key] = value
  }
  return texts
}

function trustedReview(value: unknown): JournalStage['review'] | undefined {
  if (!isRecord(value)) return undefined
  const { status, rounds, reviewers, open, notes, reason } = value
  if (!isOneOf(status, REVIEW_STATUSES) || !isCount(rounds) || !isTextList(reviewers) || !Array.isArray(open) || !Array.isArray(notes)) return undefined
  return { status, rounds, reviewers, open, notes, ...(typeof reason === 'string' && reason !== '' ? { reason } : {}) }
}

function lastCheckpoint(journal: Journal): Checkpoint | undefined {
  const event = journal.events.findLast(entry => isRecord(entry) && entry.kind === 'checkpoint' && typeof entry.mode === 'string')
  if (!isRecord(event) || typeof event.mode !== 'string' || event.mode === '') return undefined
  return { mode: event.mode, at: (typeof event.at === 'string' ? Date.parse(event.at) : NaN) || 0 }
}

/** How many of a stage's recorded findings have `severity`; an entry that is no finding counts for none. */
function severityCount(findings: readonly unknown[], severity: string): number {
  return findings.filter(finding => isRecord(finding) && finding.severity === severity).length
}

function stageViews(journal: Journal, plan: PlanStage[] | null): StageView[] {
  const ids = plan ? plan.map(stage => stage.id) : Object.keys(journal.stages).filter(id => id !== '_integration').sort((a, b) => (journal.stages[a]?.ordinal ?? 0) - (journal.stages[b]?.ordinal ?? 0))
  if (plan ? plan.length > 1 : journal.stages._integration !== undefined) ids.push('_integration')
  return ids.map(id => {
    const entry = journal.stages[id]
    const title = id === '_integration' ? 'Verify integrated behavior' : plan?.find(stage => stage.id === id)?.title ?? id
    if (!entry) return { id, title, status: 'not-started', round: 0, open: { blocker: 0, major: 0 }, notes: 0, panel: [], verdicts: { pass: 0, changes: 0, incomplete: 0, pending: 0 } }
    const generation = entry.generation ?? 0
    const verdicts: Verdicts = { pass: 0, changes: 0, incomplete: 0, pending: 0 }
    const seen = new Set<string>()
    for (const receipt of journal.receipts) {
      const { role } = receipt
      if (receipt.stage !== id || typeof role !== 'string' || role === 'implementer' || receipt.round !== entry.review.rounds || (receipt.generation ?? 0) !== generation) continue
      const verdict = reviewVerdict(receipt.result)
      if (verdict) verdicts[verdict] += 1
      seen.add(role)
    }
    // Reviewers are dispatched only after the implementation and its checks pass (runner.ts executeStage).
    const isReviewing = entry.review.status === 'review' && entry.status !== 'blocked' && entry.implementationDone && entry.checksPassed
    verdicts.pending = isReviewing ? entry.review.reviewers.filter(role => !seen.has(role)).length : 0
    return {
      id,
      title,
      status: entry.status,
      review: entry.review.status,
      round: entry.review.rounds,
      open: { blocker: severityCount(entry.review.open, 'blocker'), major: severityCount(entry.review.open, 'major') },
      notes: entry.review.notes.length,
      panel: entry.review.reviewers,
      verdicts,
      ...(entry.error ? { error: cutBetweenWords(entry.error, 200) } : {}),
      ...stageHolds(journal, id),
    }
  })
}

/** A running stage's check wait, and the latest infrastructure retry of a stage not yet through; only fields the journal has. */
function stageHolds(journal: Journal, id: string): Pick<StageView, 'checkWait' | 'infraRetry'> {
  const entry = journal.stages[id]
  if (!entry || entry.status === 'passed' || entry.status === 'merged') return {}
  const checkWait = entry.status === 'running' ? checkWaitView(entry.checkWait) : undefined
  const infraRetry = infraRetryView(journal.events, id)
  return { ...(checkWait ? { checkWait } : {}), ...(infraRetry ? { infraRetry } : {}) }
}

function checkWaitView(value: unknown): CheckWait | undefined {
  if (!value || typeof value !== 'object') return undefined
  const wait = value as { reason?: unknown; since?: unknown; holder?: unknown; foreign?: unknown; attempts?: unknown; limit?: unknown; retryAt?: unknown }
  const sinceMs = timeMs(wait.since)
  if (!isCheckWaitReason(wait.reason) || sinceMs === undefined) return undefined
  const holder = holderName(wait.holder)
  const foreign = Array.isArray(wait.foreign) ? wait.foreign.filter((pid): pid is number => typeof pid === 'number') : []
  const attempts = finiteNumber(wait.attempts)
  const limit = finiteNumber(wait.limit)
  const retryAtMs = timeMs(wait.retryAt)
  return {
    reason: wait.reason,
    sinceMs,
    ...(holder ? { holder } : {}),
    ...(foreign.length ? { foreign } : {}),
    ...(attempts !== undefined ? { attempts } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(retryAtMs !== undefined ? { retryAtMs } : {}),
  }
}

function holderName(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const holder = value as { runId?: unknown; stage?: unknown }
  return typeof holder.runId === 'string' && typeof holder.stage === 'string' ? `${holder.runId}/${holder.stage}` : undefined
}

function infraRetryView(events: readonly unknown[], id: string): InfraRetry | undefined {
  const latest = events.findLast((event): event is Record<string, unknown> => isRecord(event) && event.kind === 'reconcile' && event.stage === id && isInfraCause(event.cause))
  const attempt = finiteNumber(latest?.attempt)
  if (!latest || !isInfraCause(latest.cause) || attempt === undefined) return undefined
  const retryAtMs = timeMs(latest.retryAt)
  return { cause: latest.cause, attempt, cap: INFRA_RETRY_CAPS[latest.cause], ...(retryAtMs !== undefined ? { retryAtMs } : {}) }
}

function isCheckWaitReason(value: unknown): value is CheckWait['reason'] {
  return value === 'lock' || value === 'foreign' || value === 'exit-75'
}

function isInfraCause(cause: unknown): cause is InfraCause {
  return typeof cause === 'string' && Object.hasOwn(INFRA_RETRY_CAPS, cause)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function timeMs(value: unknown): number | undefined {
  return typeof value === 'string' ? finiteNumber(Date.parse(value)) : undefined
}

function waveViews(plan: PlanStage[] | null, stages: StageView[]): Wave[] {
  const phases = plan ? buildPhases(plan).phases : [stages.filter(stage => stage.id !== '_integration').map(stage => stage.id)]
  if (stages.some(stage => stage.id === '_integration')) phases.push(['_integration'])
  return phases.map(ids => {
    const members = stages.filter(stage => ids.includes(stage.id))
    const status: Wave['status'] = members.every(stage => stage.status === 'merged') ? 'merged'
      : members.some(stage => stage.status === 'blocked') ? 'blocked'
      : members.some(stage => stage.status !== 'not-started') ? 'running' : 'pending'
    return { stages: ids, status }
  })
}
