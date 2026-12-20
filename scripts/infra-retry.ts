import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { acquireRunLock, infraRetryCap, infraRetryCount, parseJournal, type InfraCause } from './journal.js'
import { blockInfraStop, endedCheckGroup, handInCheckRun, holdsIncompleteResult, isRunLockBusy, reconcileIncompleteStop, reconcileInfraStop, stageInfraEnding, type IncompleteResultStop, type InfraEnding, type InfraStop, type Run, type StageRun, type WorkerEndingReader } from './runner.js'
import { completeWorker, fingerprint, readRequest, type Request } from './workflow.js'
import { hasWorkerStopEvidence, readSupervisor, stopSupervisedWorker, supervisorRpc, type Supervisor } from './worker-owner.js'
import { checkGroupJudgment, isHandInRequest, readHandInRecord, takeHandInLockNow, type HandInCheckRun, type HandInRecord, type HandInState } from './hand-in.js'
import { claimLiveness, pidLiveness } from './lib/process.js'
import { liveSession } from './worker-lifecycle.js'
import { readDecidedEnding, readTranscriptBinds, recordedAgentLocator, recordlessWorkflowLocator, stopHookTranscript, type BoundAgent, type DecidedEnding, type RecordlessWorkflowAgent, type WorkerEndingContext, type WorkerTranscript } from './transcript-evidence.js'

const NETWORK_RETRY_BASE_MS = 30_000
const NETWORK_RETRY_LIMIT_MS = 600_000

/** The wait before the `attempt`-th redispatch after a network or authentication failure: 30 s, doubling to at most 600 s. */
export function infraRetryDelayMs(attempt: number): number {
  return Math.min(NETWORK_RETRY_LIMIT_MS, NETWORK_RETRY_BASE_MS * 2 ** (attempt - 1))
}

/**
 * What a controller pass did about a stage whose every started worker an infrastructure failure ended: retried it
 * uncharged, charged it as `partial-result` because its generation holds an incomplete result (`ending` names what ended
 * the later workers), or blocked it at a cap or a spent reconciliation budget.
 */
export type InfraRetirement =
  | { stage: string; outcome: 'retried'; cause: InfraCause; attempt: number; cap: number | null; retryAt: string }
  | { stage: string; outcome: 'charged'; cause: 'partial-result'; ending: InfraCause; retryAt?: string }
  | { stage: string; outcome: 'blocked'; cause: InfraCause | 'partial-result'; error: string }
  | { stage: string; outcome: 'failed'; error: string }

/**
 * Retires the workers an infrastructure failure ended and records each such stage's retry, uncharged: after a network
 * or authentication failure 30 s later, doubling to 600 s, at most 30 times together; after an account limit at its
 * reset; after a parent session's exit at once, at most twice. A stage whose cause spent its cap blocks instead. A stage
 * whose generation holds an incomplete result has its ended workers stopped the same way, but is recorded as the charged
 * `partial-result`, as `reconcile` records it, held to a limit's reset, and blocks once two charged reconciliations are
 * spent. A worker is stopped only once it is proven to have ended: the Workflow record names every agent that bound its
 * request as ended, or no live session can still run its record-less Workflow. The run lock is taken only to record,
 * never while supervisors stop. A stage whose retirement fails is reported as `failed` and tried again by the next pass.
 * A stage whose implementer's hand-in record the finishing step would save is left to that step, which a busy lock may
 * have kept from it in this pass or another, so a result whose checks already ran is saved, not retried as a new
 * generation. The stages in `unfinished`, whose finishing step failed in this pass for another reason, are retired as
 * before, so a record no step can save never holds its stage.
 */
export async function retireInfraStops(runDir: string, profileDir: string, now: number, unfinished: ReadonlySet<string> = new Set()): Promise<InfraRetirement[]> {
  const run = parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
  if (['awaiting-merge', 'merged'].includes(run.status)) return []
  const readEnding = decidedEndingReader(runDir, profileDir)
  const retirements: InfraRetirement[] = []
  for (const started of startedStages(runDir, run)) {
    try {
      const retirement = await retireStage(runDir, run, started, readEnding, now, unfinished.has(started.stage))
      if (retirement) retirements.push(retirement)
    } catch (error) {
      retirements.push({ stage: started.stage, outcome: 'failed', error: error instanceof Error ? error.message : String(error) })
    }
  }
  return retirements
}

/** How a request's worker ended, as `reconcile` reads it: from the same evidence the automatic retry uses. */
export function workerEndingReader(runDir: string, profileDir: string): WorkerEndingReader {
  const readEnding = decidedEndingReader(runDir, profileDir)
  return requestPath => readEnding(requestPath)?.ending
}

interface StartedStage { stage: string; requests: string[] }
type EndingReader = (requestPath: string) => DecidedEnding | undefined

// Only a stage whose every started request without a completion has a supervisor to stop can be retired.
function startedStages(runDir: string, run: Run): StartedStage[] {
  const directory = join(runDir, 'requests')
  const byStage = new Map<string, string[]>()
  for (const name of existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith('.json')) : []) {
    const path = join(directory, name)
    if (!existsSync(`${path}.started`) || existsSync(`${path}.complete`) || existsSync(`${path}.cancelled`)) continue
    const { dispatch } = readRequest(path)
    const stage = dispatch.controller?.stage
    if (stage === undefined || !Object.hasOwn(run.stages, stage)) continue
    const entry = run.stages[stage]
    if (entry.worktree !== dispatch.worktree || ['passed', 'merged'].includes(entry.status)) continue
    byStage.set(stage, [...byStage.get(stage) ?? [], path])
  }
  return [...byStage].filter(([, requests]) => requests.every(path => existsSync(`${path}.supervisor`))).map(([stage, requests]) => ({ stage, requests }))
}

async function retireStage(runDir: string, run: Run, started: StartedStage, readEnding: EndingReader, now: number, isUnfinishable: boolean): Promise<InfraRetirement | undefined> {
  if (!isUnfinishable && started.requests.some(path => isFinishPending(runDir, run, started.stage, path))) return undefined
  const workers = started.requests.map(path => ({ path, decided: readEnding(path) }))
  const ended = workers.filter((worker): worker is { path: string; decided: DecidedEnding } => worker.decided !== undefined)
  if (ended.length !== workers.length) return undefined
  const infra = stageInfraEnding(ended.map(worker => worker.decided.ending))
  if (!infra || !isRetriedAutomatically(infra)) return undefined
  for (const worker of ended) await stopEndedWorker(worker.path, worker.decided, now)
  const stop = { stage: started.stage, requests: started.requests, cause: infra.cause, message: infra.message }
  if (holdsIncompleteResult(run, started.stage)) return chargeIncompleteResult(runDir, stop, infra, now)
  return retryInfraStop(runDir, { ...stop, attempt: infraRetryCount(run.events, started.stage, infra.cause) + 1 }, infra, now)
}

function retryInfraStop(runDir: string, stop: InfraStop, infra: InfraEnding, now: number): InfraRetirement | undefined {
  const cap = infraRetryCap(stop.cause)
  if (cap !== null && stop.attempt > cap) {
    const error = blockInfraStop(runDir, { ...stop, cap })?.stages[stop.stage].error
    return error ? { stage: stop.stage, outcome: 'blocked', cause: stop.cause, error } : undefined
  }
  const retryAt = retryTime(infra, stop.attempt, now)
  const reconciled = reconcileInfraStop(runDir, { ...stop, retryAt, ...(infra.resetsAt ? { resetsAt: infra.resetsAt } : {}) }, now)
  return reconciled ? { stage: stop.stage, outcome: 'retried', cause: stop.cause, attempt: stop.attempt, cap, retryAt } : undefined
}

// The incomplete result is the worker's own failure, so its stage is charged, but a redispatch before a limit's reset
// would die on the limit again.
function chargeIncompleteResult(runDir: string, stop: IncompleteResultStop, infra: InfraEnding, now: number): InfraRetirement | undefined {
  const hold = infra.resetsAt ? { retryAt: infra.resetsAt } : {}
  const charged = reconcileIncompleteStop(runDir, { ...stop, ...hold }, now)
  if (!charged) return undefined
  if (charged.outcome === 'blocked') return { stage: stop.stage, outcome: 'blocked', cause: 'partial-result', error: charged.error }
  return { stage: stop.stage, outcome: 'charged', cause: 'partial-result', ending: stop.cause, ...hold }
}

// A limit that names no reset is not lifted by waiting, so its stop stays charged and is left to `reconcile`.
function isRetriedAutomatically(infra: InfraEnding): boolean {
  return infra.cause !== 'provider-limit' || infra.resetsAt !== undefined
}

function retryTime(infra: InfraEnding, attempt: number, now: number): string {
  if (infra.cause === 'provider-limit' && infra.resetsAt) return infra.resetsAt
  if (infra.cause === 'parent-exit') return new Date(now).toISOString()
  return new Date(now + infraRetryDelayMs(attempt)).toISOString()
}

// A stop already recorded for this owner, by its hook or another controller, is left as it is.
async function stopEndedWorker(requestPath: string, decided: DecidedEnding, now: number): Promise<void> {
  const owner = readableSupervisorRecord(requestPath)
  if (!owner) throw new Error(`Request ${basename(requestPath)} has no readable supervisor record`)
  const role = readRequest(requestPath).dispatch.role === 'implementer' ? 'implementer' : 'reviewer'
  const record = readSupervisor(owner.profileDir, role, owner.handle)
  if (hasWorkerStopEvidence(record)) return
  await stopSupervisedWorker(record, { kind: 'InfraStop', class: decided.ending.class, ...(decided.transcript ? { transcript: decided.transcript } : {}), at: new Date(now).toISOString() })
}

interface SupervisorRecord { handle: string; profileDir: string }

function readableSupervisorRecord(requestPath: string): SupervisorRecord | undefined {
  let record: unknown
  try { record = JSON.parse(readFileSync(`${requestPath}.supervisor`, 'utf8')) } catch { return undefined }
  if (typeof record !== 'object' || record === null || !('handle' in record) || !('profileDir' in record)) return undefined
  const { handle, profileDir } = record
  return typeof handle === 'string' && typeof profileDir === 'string' ? { handle, profileDir } : undefined
}

interface ProfileLocators { recorded: (requestId: string) => readonly BoundAgent[]; recordless: (requestId: string) => RecordlessWorkflowAgent[] }

// A worker's transcripts are found through the profile whose Claude Code ran it, which its supervisor record names; a
// session that may still run its Workflow is looked for in that profile and in this one.
function decidedEndingReader(runDir: string, profileDir: string): EndingReader {
  const locators = new Map<string, ProfileLocators>()
  const locatorsOf = (profile: string): ProfileLocators => {
    const known = locators.get(profile)
    if (known) return known
    const created = { recorded: recordedAgentLocator(runDir, profile), recordless: recordlessWorkflowLocator(runDir, profile) }
    locators.set(profile, created)
    return created
  }
  return requestPath => {
    const owner = readableSupervisorRecord(requestPath)
    if (!owner) return undefined
    const transcripts = endedWorkerTranscripts(requestPath, owner, locatorsOf(owner.profileDir), profileDir)
    if (!transcripts?.length) return undefined
    const decided = decidedEnding(transcripts)
    return isBoundSince(requestPath, decided) ? undefined : decided
  }
}

// An agent a Workflow record or a stop record names ended where its parent session's exit cannot be what ended it.
const RECORDED_ENDING: WorkerEndingContext = { hasWorkflowRecord: true, journalEntryTypes: [], isSessionLive: false }

// Undefined while an agent that bound the request may still run: its Workflow's record shows it running, or a live
// session may still be running its record-less Workflow. An agent counts only when its transcript binds the request's
// owner, whatever prompt its Workflow gave it.
function endedWorkerTranscripts(requestPath: string, owner: SupervisorRecord, locators: ProfileLocators, profileDir: string): WorkerTranscript[] | undefined {
  const requestId = basename(requestPath, '.json')
  const recorded = locators.recorded(requestId)
  if (recorded.some(agent => !agent.terminal)) return undefined
  const recordless = locators.recordless(requestId).map(agent => ({ transcript: agent.transcript, handles: agent.handles, context: { hasWorkflowRecord: false, journalEntryTypes: agent.journalEntryTypes, isSessionLive: liveSession(profileDir, agent) } }))
  if (recordless.some(agent => agent.context.isSessionLive)) return undefined
  const request = realPath(requestPath)
  const stopped = stopHookTranscript(requestPath)
  const transcripts = [
    ...recorded.filter(agent => request !== undefined && readTranscriptBinds(agent.transcript).get(owner.handle) === request).map(agent => ({ transcript: agent.transcript, context: RECORDED_ENDING })),
    ...recordless.filter(agent => agent.handles.includes(owner.handle)).map(({ transcript, context }) => ({ transcript, context })),
    ...(stopped ? [{ transcript: stopped, context: RECORDED_ENDING }] : []),
  ]
  return transcripts.filter((candidate, index) => transcripts.findIndex(other => other.transcript === candidate.transcript) === index)
}

// Every agent that bound the request must have ended on an infrastructure failure; the one whose last turn came last
// then names it.
function decidedEnding(transcripts: readonly WorkerTranscript[]): DecidedEnding {
  const workerCaused = transcripts.map(transcript => readDecidedEnding([transcript])).find(decided => decided.ending.class === 'other')
  return workerCaused ?? readDecidedEnding(transcripts)
}

// Every bind writes the request's instructions file, so one written after the ending means an agent no evidence here
// names took the request over; an ending without a time cannot be placed before it.
function isBoundSince(requestPath: string, decided: DecidedEnding): boolean {
  const boundAt = modifiedAt(`${requestPath}.instructions.md`)
  return boundAt !== undefined && !(decided.endedAt !== undefined && decided.endedAt >= boundAt)
}

function modifiedAt(path: string): number | undefined {
  try { return statSync(path).mtimeMs } catch { return undefined }
}

function realPath(path: string): string | undefined {
  try { return realpathSync(path) } catch { return undefined }
}

/**
 * What finishing a stage's hand-in from its record did: saved the recorded result, could not judge the record because the
 * run lock stayed busy (`deferred`, tried again by the next pass), or was refused the save.
 */
export type HandInFinish =
  | { stage: string; request: string; outcome: 'finished'; state: HandInState }
  | { stage: string; request: string; outcome: 'deferred' | 'failed'; error: string }

const RUN_LOCK_WAIT_MS = 5000

// The record may still be finished once what kept this pass from judging it, or from ending its check, has passed.
class FinishDeferred extends Error {}
class RunLockStayedBusy extends FinishDeferred {}

/**
 * Saves the recorded result of each hand-in whose run, or whose session, can no longer save it: for every running stage
 * whose implementer request is an open hand-in, once this process holds the request's hand-in lock, taken without
 * waiting, and the run lock shows a record whose owner is dead (or a 'returned' record whose session ended) on the
 * worktree as it is now. A check process group the dead owner's claim names is killed first while the process table
 * shows that it still runs that owner's check; one that runs anything else is left running. The result is saved
 * through the request's supervisor when it answers, otherwise in this process, and only while the worktree is still the
 * tree the record names. Anything else is left exactly as it is, unreported; the next pass releases the dead claim and
 * handles the saved result as any implementer's completion.
 */
export async function finishOrphanedHandIns(runDir: string): Promise<HandInFinish[]> {
  const run = parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
  if (run.status === 'abandoned') return []
  const finishes: HandInFinish[] = []
  for (const [stage, entry] of Object.entries(run.stages)) {
    if (!isImplementerRunning(run, stage, entry) || !entry.requestId) continue
    const handIn = { runDir, stage, requestId: entry.requestId, requestPath: join(runDir, 'requests', `${entry.requestId}.json`), worktree: entry.worktree }
    try {
      const finish = await finishHandIn(handIn)
      if (finish) finishes.push(finish)
    } catch (error) {
      const outcome = error instanceof FinishDeferred ? 'deferred' : 'failed'
      finishes.push({ stage, request: entry.requestId, outcome, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return finishes
}

interface StageHandIn { runDir: string; stage: string; requestId: string; requestPath: string; worktree: string }

function isImplementerRunning(run: Run, stage: string, entry: StageRun): boolean {
  return entry.status === 'running' && run.active[stage] === 'implementer'
}

async function finishHandIn(handIn: StageHandIn): Promise<HandInFinish | undefined> {
  if (!isOpenHandIn(handIn.requestPath)) return undefined
  const lock = takeHandInLockNow(handIn.requestPath)
  if (!lock) return undefined
  try {
    const record = await orphanedRecord(handIn)
    return record ? await savedFromRecord(handIn, record) : undefined
  } finally { lock.release() }
}

// Judged as the finishing step judges it, without its locks: a record it would save, or whose dead owner's check group
// it would end first.
function isFinishPending(runDir: string, run: Run, stage: string, requestPath: string): boolean {
  const entry = run.stages[stage]
  if (!entry.requestId || join(runDir, 'requests', `${entry.requestId}.json`) !== requestPath) return false
  return orphanJudgment({ runDir, stage, requestId: entry.requestId, requestPath, worktree: entry.worktree }).kind !== 'not orphaned'
}

function isOpenHandIn(requestPath: string): boolean {
  const request = readableRequest(requestPath)
  if (!request || !isHandInRequest(request)) return false
  return !existsSync(`${requestPath}.complete`) && !existsSync(`${requestPath}.cancelled`)
}

// A request that does not parse is no hand-in this step may finish.
function readableRequest(requestPath: string): Request | undefined {
  try { return readRequest(requestPath) } catch { return undefined }
}

type OrphanJudgment = { kind: 'orphaned'; record: HandInRecord } | { kind: 'not orphaned' } | { kind: 'check group runs'; group: number; checkRun: HandInCheckRun } | { kind: 'undecided'; reason: string }

const NOT_ORPHANED: OrphanJudgment = { kind: 'not orphaned' }

// The judgment is made under the run lock; a check group the dead owner left running is killed outside it, and the
// judgment is made again on what the journal says once that group ended.
async function orphanedRecord(handIn: StageHandIn): Promise<HandInRecord | undefined> {
  for (;;) {
    const release = judgingRunLock(handIn.runDir)
    let judgment: OrphanJudgment
    try { judgment = orphanJudgment(handIn) }
    finally { release() }
    if (judgment.kind === 'orphaned') return judgment.record
    if (judgment.kind === 'not orphaned') return undefined
    if (judgment.kind === 'undecided') throw new FinishDeferred(judgment.reason)
    const ended = await endedCheckGroup(judgment.group, judgment.checkRun)
    if (ended !== true) throw new FinishDeferred(`the check the dead run left may still run: ${ended}`)
  }
}

function judgingRunLock(runDir: string): () => void {
  try { return acquireRunLock(runDir, RUN_LOCK_WAIT_MS) }
  catch (error) {
    if (isRunLockBusy(runDir, error)) throw new RunLockStayedBusy(error instanceof Error ? error.message : String(error))
    throw error
  }
}

function orphanJudgment(handIn: StageHandIn): OrphanJudgment {
  const { runDir, stage, requestId, requestPath } = handIn
  const run = parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
  const entry = Object.hasOwn(run.stages, stage) ? run.stages[stage] : undefined
  if (run.status === 'abandoned' || !entry || !isImplementerRunning(run, stage, entry) || entry.requestId !== requestId || !isOpenHandIn(requestPath)) return NOT_ORPHANED
  const record = readHandInRecord(requestPath)
  if (!record) return NOT_ORPHANED
  const owner = ownerJudgment(handIn, record, entry)
  if (owner.kind !== 'orphaned') return owner
  return fingerprint(entry.worktree) === record.tree ? owner : NOT_ORPHANED
}

// A live controller's claim on the stage, whatever its token, means a pass may be dispatching or saving there. A claim
// whose controller died counts while its check group runs; when the claim is the record's own, only while that group
// still runs the run's check, and that group is then killed; while ps cannot show what it runs, the judgment waits. A
// returned run holds no claim, and its session may call complete again until its supervisor has ended.
function ownerJudgment({ runDir, stage, requestPath }: StageHandIn, record: HandInRecord, { claim, worktree }: StageRun): OrphanJudgment {
  if (claim) {
    if (pidLiveness(claim.pid, claim.pidStart, 'Controller process').alive) return NOT_ORPHANED
    if (claim.checkPid !== undefined && claimLiveness(claim).alive) {
      if (claim.token !== record.owner.token) return NOT_ORPHANED
      const checkRun = handInCheckRun(runDir, stage, worktree, requestPath)
      const judgment = checkGroupJudgment(claim.checkPid, checkRun)
      if (judgment === 'unknown') return { kind: 'undecided', reason: `ps could not list the processes that would show whether process group ${claim.checkPid} runs the dead run's check` }
      if (judgment === 'check') return { kind: 'check group runs', group: claim.checkPid, checkRun }
    }
  }
  if (record.state === 'returned') return existsSync(`${requestPath}.ended`) ? { kind: 'orphaned', record } : NOT_ORPHANED
  if (claim?.token === record.owner.token) return { kind: 'orphaned', record }
  return pidLiveness(record.owner.pid, record.owner.pidStart, 'Hand-in owner').alive ? NOT_ORPHANED : { kind: 'orphaned', record }
}

// A save another process made first, which the exclusive write refuses, finishes nothing here. The judgment compared the
// tree under the run lock and the session may still be editing, so the tree is compared again before each save: here,
// and by the supervisor right before it saves, after the requests queued ahead of this one.
async function savedFromRecord({ stage, requestId, requestPath, worktree }: StageHandIn, record: HandInRecord): Promise<HandInFinish | undefined> {
  if (fingerprint(worktree) !== record.tree) return undefined
  if (await isSavedBySupervisor(requestPath, record)) return { stage, request: requestId, outcome: 'finished', state: record.state }
  if (fingerprint(worktree) !== record.tree) return undefined
  try { completeWorker(requestPath, JSON.stringify(record.result)) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return undefined
    return { stage, request: requestId, outcome: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
  return { stage, request: requestId, outcome: 'finished', state: record.state }
}

// A supervisor that refuses the result or cannot be reached leaves the save to this process; one whose answer was lost
// after it saved has written `.complete`.
async function isSavedBySupervisor(requestPath: string, { result, tree }: HandInRecord): Promise<boolean> {
  const supervisor = runningSupervisor(requestPath)
  if (!supervisor) return false
  try {
    await supervisorRpc(supervisor, 'complete', { result, tree })
    return true
  } catch {
    return existsSync(`${requestPath}.complete`)
  }
}

function runningSupervisor(requestPath: string): Supervisor | undefined {
  const owner = readableSupervisorRecord(requestPath)
  if (!owner || existsSync(`${requestPath}.ended`)) return undefined
  let supervisor: Supervisor
  try { supervisor = readSupervisor(owner.profileDir, 'implementer', owner.handle) } catch { return undefined }
  return pidLiveness(supervisor.pid, undefined, 'Worker supervisor').alive ? supervisor : undefined
}
