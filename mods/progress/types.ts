export type DownbeatProgressLiveness = 'live' | 'waiting' | 'blocked' | 'awaiting-merge' | 'dormant'

export type DownbeatProgressVerdicts = { pass: number; changes: number; incomplete: number; pending: number }

export type DownbeatProgressStage = {
  id: string
  title: string
  status: 'not-started' | 'pending' | 'running' | 'passed' | 'merged' | 'blocked'
  review?: 'review' | 'repair' | 'passed' | 'blocked'
  round: number
  open: { blocker: number; major: number }
  notes: number
  panel: string[]
  verdicts: DownbeatProgressVerdicts
  error?: string
  checkWait?: DownbeatProgressCheckWait
  infraRetry?: DownbeatProgressInfraRetry
}

/** Why a running stage's check has not started: the host's vitest lock, foreign vitest runs, or a retry after exit 75. */
export type DownbeatProgressCheckWait = {
  reason: 'lock' | 'foreign' | 'exit-75'
  sinceMs: number
  /** The lock holder as `<run>/<stage>`. */
  holder?: string
  foreign?: number[]
  attempts?: number
  limit?: number
  retryAtMs?: number
}

export type DownbeatProgressInfraCause = 'infra-network' | 'infra-auth' | 'parent-exit' | 'provider-limit'

/** A stage's latest automatic redispatch after an infrastructure failure; `cap` is null when only a limit's reset bounds it. */
export type DownbeatProgressInfraRetry = { cause: DownbeatProgressInfraCause; attempt: number; cap: number | null; retryAtMs?: number }

export type DownbeatProgressWave = { stages: string[]; status: 'pending' | 'running' | 'blocked' | 'merged' }

export type DownbeatProgressClaim = {
  stage: string
  kind: 'controller' | 'dispatch'
  role?: string
  /** A controller claim's process id; absent when the journal's claim names none. */
  pid?: number
  /**
   * queued: request written, no .started; running: started with no .complete, .cancelled or stop marker;
   * completed: .complete exists, controller has not recorded it; stopped: .ended or a .worker-stopped record
   * without .complete, so the worker left no result and the run needs a reconcile; cancelled: .cancelled, or a
   * .started that reconcile wrote as cancelled-before-start.
   */
  state?: 'queued' | 'running' | 'completed' | 'stopped' | 'cancelled'
  sinceMs?: number
  lastTouchMs?: number
  /** The planned model and effort, from the dispatch's request file once read. */
  model?: string
  effort?: string
}

export type DownbeatProgressEvent = { at: number; stage?: string; text: string }

export type DownbeatProgressCheckpoint = { mode: string; at: number }

export type DownbeatProgressRun = {
  /** The run directory's name, always a Downbeat run id: the plan name, a hyphen and 12 hex digits. */
  id: string
  plan: string
  checkout: string
  runDir: string
  /**
   * 'unknown' for a dormant run whose journal was not read (older than the attention window, dormant runs hidden), and
   * for a journal whose status Downbeat does not write or that names another run, which the snapshot's problems say.
   */
  status: 'ready' | 'running' | 'blocked' | 'awaiting-merge' | 'merged' | 'abandoned' | 'unknown'
  liveness: DownbeatProgressLiveness
  /** The run this session's downbeat commands bound it to; listed first. */
  isBound: boolean
  lastActivityMs: number
  waves: DownbeatProgressWave[]
  isWaveOrderKnown: boolean
  stages: DownbeatProgressStage[]
  claims: DownbeatProgressClaim[]
  events: DownbeatProgressEvent[]
  /** The journal's latest parent checkpoint event. */
  checkpoint?: DownbeatProgressCheckpoint
  /** Recorded receipts plus the active requests not cancelled: queued, running, completed or stopped. */
  dispatches: number
  merged: number
  total: number
  error?: string
  /**
   * The earliest `.started` marker among the run's requests, less those already read as cancelled before they started;
   * absent before any request started.
   */
  startedMs?: number
  /**
   * The ids of the questions queued in the run's questions.md, in file order, and the file's modification time as the
   * run directory's listing gave it; `ids` is empty for a file that holds text but no question heading. Absent while
   * the file is missing, blank or not read whole, and on a dormant run listed without its journal.
   */
  questions?: { ids: string[]; modifiedMs: number }
  /**
   * Set when the run has a questions.md the scan did not read whole: over the read limit, failing the read, or changed
   * by a write while it was read.
   */
  isQuestionsFileUnread?: true
}

export type DownbeatProgressSnapshot = {
  scannedAt: number
  root: string
  checkouts: string[]
  runs: DownbeatProgressRun[]
  /**
   * The ids of the run directories the scan listed but could not read as a run, left out of `runs`: run.json missing,
   * not a Downbeat v2 journal, unparsable, or refused like the directory itself. Absent when there is none.
   */
  unreadRunIds?: string[]
  problems: string[]
  /** The main checkout of the repository the session root belongs to; absent outside a Git checkout. */
  mainCheckout?: string
}

/** A Downbeat v2 plan file under docs/dev/<feature>/plans, by its absolute path and its plan name. */
export type DownbeatProgressPlan = { path: string; name: string }

/**
 * A review finding by its rule: `open` is in the stage's open list, `note` in its minor notes, `pending` is raised in
 * a reviewer report the controller has not filed yet, and `resolved` was raised in a filed report and later resolved
 * by the same reviewer on the same stage.
 */
export type DownbeatProgressFinding = {
  stage: string
  id: string
  severity: 'blocker' | 'major' | 'minor'
  file: string
  description: string
  evidence: string
  fixedWhen: string
  reviewer: string
  state: 'open' | 'note' | 'pending' | 'resolved'
  /** The review round that raised it, when a receipt says: pending and resolved findings only. */
  round?: number
}

/** One finished dispatch, from its receipt joined to its request's markers. */
export type DownbeatProgressDispatch = {
  stage: string
  role: string
  round: number
  generation: number
  requestId?: string
  planned: { model?: string; effort?: string }
  served: { models: string[]; efforts: string[] }
  startedMs?: number
  durationMs?: number
  tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  verdict?: 'pass' | 'changes' | 'incomplete'
  /** False while the controller has not filed the reviewer report into the stage's review. */
  isFiled: boolean
}

/** A check log `<stage>-g<generation>-r<round>-check-<index>.log`, named through the plan's checks. */
export type DownbeatProgressCheckLog = {
  stage: string
  generation: number
  round: number
  index: number
  name?: string
  command?: string
  /** unread: not classified yet (read budget spent, or no result line written). */
  status: 'pass' | 'fail' | 'unread'
  message?: string
  mtimeMs: number
  path: string
}

/** The run's estimated list-price cost as report.md states it, and the worker-usage estimate summed per stage. */
export type DownbeatProgressCost = {
  estimatedUsd?: number
  priced?: number
  dispatches?: number
  isUnavailable: boolean
  retrieved?: string
  /** isPartial: some of the stage's rows are unpriced. */
  byStage: Record<string, { usd: number; isPartial: boolean }>
}

/**
 * A question queued in questions.md: its id (`Q` and up to four digits) and the rest of its heading line as written,
 * less the blanks around it and cut between words to the title's limit.
 */
export type DownbeatProgressQuestion = { id: string; title: string }

/**
 * questions.md as the deck shows it: its first characters up to the Questions tab's limit, its full size, whether it
 * was cut, and the question headings of the whole file in file order, up to the limit of questions one file lists.
 */
export type DownbeatProgressQuestions = { text: string; bytes: number; isTruncated: boolean; items: DownbeatProgressQuestion[] }

/** What one wave's finished dispatches took; isPartial when a stage lacks a priced sum or a row lacks times or usage. */
export type DownbeatProgressWaveReceipt = {
  workers: number
  wallMs?: number
  busyMs?: number
  tokensIn?: number
  tokensOut?: number
  usd?: number
  isPartial: boolean
}

/** A `.worker-stopped` record read whole: its kind, and the agent, served models and efforts, time and transcript it names. */
export type DownbeatProgressStopRecord = { kind: string; agentId?: string; models: string[]; efforts: string[]; at?: number; transcript?: string }

/**
 * One request of a run, from its request file and its markers. `startedMs` is the time `.started` holds: absent until
 * it reads whole, and for reconcile's `cancelled-before-start`. `end` is the first of `.complete`, `.cancelled`, a
 * SubagentStop or Workflow stop record and `.ended` the request has, and `endedMs` when: for `.complete` startedMs plus
 * its durationMs (its modification time when either is no number), for `.cancelled` and the stop record their `at`
 * (else modification time), for `.ended` its modification time. Each stays absent until the files that tell it read
 * whole.
 */
export type DownbeatProgressRequest = {
  id: string
  stage: string
  role: string
  round: number
  generation: number
  planned: { model?: string; effort?: string }
  /** The rule DownbeatProgressClaim['state'] states. */
  state: NonNullable<DownbeatProgressClaim['state']>
  startedMs?: number
  endedMs?: number
  end?: 'complete' | 'ended' | 'stopped' | 'cancelled'
  /** The latest modification among the request's files. */
  lastTouchMs: number
  stop?: DownbeatProgressStopRecord
  cancelReason?: string
}

/** What a run.json stage entry records of its worktree, branch, commits and review; a field the entry lacks is absent. */
export type DownbeatProgressStageMeta = {
  worktree?: string
  branch?: string
  base?: string
  head?: string
  rounds?: number
  reviewers: string[]
  reviewStatus?: string
  reason?: string
}

export type DownbeatProgressPlanCheck = { name: string; command: string; stageOnly: boolean }

export type DownbeatProgressPlanDetail = {
  stages: Array<{ id: string; title: string; brief?: string; acceptance: string[]; files: string[]; checks: DownbeatProgressPlanCheck[] }>
  /** `files` only when the plan names the files the integration repair may edit. */
  integration?: { brief?: string; checks: DownbeatProgressPlanCheck[]; files?: string[] }
}

/**
 * Everything the deck shows for one run beyond its snapshot. A field its source lacks is absent, never guessed: while
 * run.json does not read, the journal last read whole stands in, and with none ever read its fields are absent.
 */
export type DownbeatProgressRunDetail = {
  runDir: string
  /** Journal events and request marker rows, newest first. */
  events: DownbeatProgressEvent[]
  /** Absent while no journal was read: an empty list is a ledger with no finding. */
  findings?: DownbeatProgressFinding[]
  /** Absent while no journal was read. */
  dispatches?: DownbeatProgressDispatch[]
  checkLogs: DownbeatProgressCheckLog[]
  /** Stages whose controller claim has a check process running; absent while no journal was read. */
  checksRunning?: string[]
  cost?: DownbeatProgressCost
  report?: { text: string; bytes: number; isTruncated: boolean }
  /**
   * Absent while questions.md is missing, over the read limit or failing the read; an empty one reads as empty text,
   * and one a write changed while it was read as what that read found, read again on the next call.
   */
  questions?: DownbeatProgressQuestions
  plan?: DownbeatProgressPlanDetail
  /** One per run wave, in the same order; undefined for a wave with no finished dispatch. */
  waveReceipts: Array<DownbeatProgressWaveReceipt | undefined>
  /** The requests whose request file read whole as a dispatch, oldest start first (one with no start at its last touch). */
  requests: DownbeatProgressRequest[]
  /** The requests left out of `requests`: their request file is missing, unreadable, not whole yet or names no worker. */
  unreadRequests: number
  /** run.json's stage entries by stage id; absent while no journal was read. */
  stages?: Record<string, DownbeatProgressStageMeta>
  problems: string[]
}
