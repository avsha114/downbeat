import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { dependencyOrder, readyStages, type StageProgress, type WaitingStage } from './lib/topology.js'
import { claimLiveness, pidLiveness, processGroupEnded, processGroupMembers, processStartTime, type ClaimLiveness, type ControllerClaim } from './lib/process.js'
import { distinctRuns, mainCheckout, scanRunDirectories, type UnparseableRunDirectory } from './lib/checkouts.js'
import { assertCappedChecks, needsHostLock } from './check-guard.js'
import { acquireHostLock, type HostLock, type HostLockOptions, type HostLockWait } from './host-lock.js'
import { writeAtomicFile } from './atomic-file.js'
import { EnvironmentFailure, provisionDependencies } from './provision.js'
import { assertExecutablePlan, assertModelPolicy, assertPlanWideSonnetScope, CORRECTNESS_QUESTION, hasSecurityRisk, parsePlan, planFiles, SPECIALISTS, withIntegrationFiles, type Check, type Plan, type Stage } from './plan.js'
import { gateStage, integrationStage } from './integration.js'
import { grantCandidates, type GrantCandidate } from './integration-grant.js'
import { implementerSuggestions, infraRetryText, renderReport, stageWaitLine } from './report.js'
import { abandonReason, acquireRunLock, grantedIntegrationFileCount, heldInfraRetry, infraRetryCap, infraRetryCount, isInfraCause, parseJournal, runDirectory, stageInfraRetries, type HeldInfraRetry, type InfraCause } from './journal.js'
import { GAP_HUNT_RECHECK, GAP_HUNT_REPAIR_ROUNDS, MAX_REPAIR_ROUNDS, beginRepair, collectReviews, huntSections, initialReview, parseReview, validateJourneyReview, type Owner, type Review, type ReviewState } from './review.js'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { defaultConfigLayers, loadConfig, resolvedConfig, type RuntimeConfig } from './runtime-config.js'
import { DispatchPending, McpGrantRefusal, describeGrants, grantedMcpServers, planMcpGrants, requestMcpGrants, type Dispatch, type McpConfiguration, type McpGrant, type Receipt, type Transport } from './transport.js'
import { fingerprint, occupiedWorktrees, readRequest, type Request } from './workflow.js'
import { parseImplementation } from './implementation.js'
import { stagePlanHash } from './stage-contract.js'
import { servedEffortWarnings, servedFromStopEvidence, servedModelWarnings } from './served-model.js'
import { servedToolWarnings } from './served-tools.js'
import { readProviderLimit, readTranscriptEvidence, workerTranscriptLocator, type ProviderLimit, type WorkerEnding, type WorkerEndingClass } from './transcript-evidence.js'
import { estimatedRunCost } from './list-prices.js'
import { checkFailedError, checkGroupJudgment, HAND_IN_RETURNS, handInClaimLiveness, hasLiveHandInHolder, isHandInRequest, isSessionGone, notCheckedError, readHandInRecord, staleHandInClaimReason, verdictNotRecordedError, worktreeChangedError, writeHandInRecord, type HandInCheckRun, type HandInFailure, type HandInRecord, type HandInReturn, type ReturnedCheck } from './hand-in.js'

export interface StageRun {
  contractPlanHash?: string
  workerHead?: string
  environmentBlocked?: boolean
  requestId?: string
  claim?: ControllerClaim
  worktree: string
  ordinal?: number
  generation?: number
  checkpointHead?: string
  recoveryNote?: string
  branch: string
  base: string
  reviewBase?: string
  status: 'pending' | 'running' | 'passed' | 'merged' | 'blocked'
  review: ReviewState<Owner>
  implementationDone: boolean
  checksPassed: boolean
  checkedTree?: string
  checkError?: string
  failedTree?: string
  /** Set while a check waits for the host's vitest slot or for its retry after an environment exit. */
  checkWait?: CheckWait
  head?: string
  error?: string
}
/** Why a stage's check is not running yet. `limit` is the environment-exit cap in force when `attempts` was counted. */
export interface CheckWait {
  check: string
  reason: 'lock' | 'foreign' | 'exit-75'
  since: string
  /** `pgid` is the holder's running check, which keeps the slot after its controller dies until the lock record's deadline. */
  holder?: { runId: string; stage: string; check: string; pid: number; pgid?: number }
  foreign?: number[]
  ignored?: number[]
  attempts?: number
  limit?: number
  retryAt?: string
}
export interface Run {
  storage?: 'runs'
  concurrency?: number
  version: 2
  id: string
  repository: string
  planPath: string
  planHash: string
  parentBranch: string
  parentHead: string
  branch: string
  worktree: string
  status: 'ready' | 'running' | 'blocked' | 'awaiting-merge' | 'merged' | 'abandoned'
  stages: Record<string, StageRun>
  /** `filed`: whether the controller filed a review's report into review state; absent on implementer receipts. */
  receipts: Array<Receipt & { stage: string; role: Dispatch['role']; round: number; generation?: number; treeHash: string; filed?: boolean }>
  active: Record<string, string>
  numberedStages?: boolean
  planRevision?: string
  /**
   * A reconcile event's `attempt` counts the stage's retries against its cause's cap; `retryAt` holds its redispatch until
   * then. A branch-discard event names the deleted `branch`, its `head`, its `commits` no other branch held and the
   * `dirty` files its worktree held. An integration-files event names the `files` it granted, the failing `check` and the
   * `log` that named them, and the integration contract's `previousHash` and new `planHash`.
   */
  events?: Array<{ kind: string; stage?: string; reason: string; at: string; cause?: ReconcileCause; mode?: CheckpointMode; previousHash?: string; planHash?: string; window?: string; resetsAt?: string; wait?: CheckWait['reason']; attempt?: number; retryAt?: string; branch?: string; head?: string; commits?: number; dirty?: number; files?: string[]; check?: string; log?: string }>
  integratedHead?: string
  error?: string
  /** Checkout that holds `.worktrees/downbeat/<id>`; a journal that records none uses `repository`. */
  worktreeHome?: string
  /** The main checkout holding the run directory when that is not `repository`; absent when the directory is in `repository`. */
  runHome?: string
  /** Worktrees and branches released after merge; `retained` names what Git refused to remove and why. */
  released?: { removed: string[]; retained: Array<{ target: string; reason: string }> }
  /** Real path of the plugin copy that prepared the run; a journal that records none is not compared with the running copy. */
  pluginRoot?: string
  /** Each copy of that plugin the plan edits, with how many of its tracked files differ; only when prepare warned of it. */
  pluginDrift?: Array<{ copy: string; differing: number; tracked: number }>
}
export interface RunnerHost {
  transport: Transport
  provision(worktree: string, repository: string, ownedFiles?: string[], onProcess?: (pid?: number) => void): void | Promise<void>
  progress(message: string): void
  /** Claude profile whose project transcripts hold the native workers' usage, and whose configuration layers a host without gapHunt reads it from. */
  profileDir?: string
  /** The gapHunt setting the controller pass resolved with its configuration; the Workflow continuation has none. */
  gapHunt?: boolean
  /** Where the host's vitest lock lives and how its waits read the process table; defaults to the real host. */
  hostLock?: HostLockOptions
  /** The wait before re-running a check after its `attempt`-th exit 75; defaults to environmentRetryDelayMs. */
  environmentRetryDelayMs?: (attempt: number) => number
}
export const defaultProvision = provisionDependencies
/** What running a stage's checks takes from its host. */
type CheckHost = Pick<RunnerHost, 'progress' | 'hostLock' | 'environmentRetryDelayMs'>
/** The host values a hand-in's checks and a continuation's pass take in place of the production ones. */
export type CheckRunOptions = Partial<Pick<RunnerHost, 'provision' | 'hostLock' | 'environmentRetryDelayMs'>>

export type ReconcileCause = 'worker-stopped' | 'partial-result' | 'controller-killed' | 'never-started' | 'provider-limit' | 'infra-network' | 'infra-auth' | 'parent-exit'
export type CheckpointMode = 'mod' | 'below-floor' | 'fallback' | 'disabled' | 'resumed'
// The budget exists to stop us re-running work whose outcome we cannot establish. An interruption
// that provably started nothing — a controller the host killed before any worker bound, a request
// no worker ever picked up — leaves the work in no doubt at all, so charging it would let an
// unrelated host, harness or profile event exhaust the allowance that guards real uncertainty. A worker the account's
// usage, rate or credit limit stopped after it bound is not charged either: its retained work still needs inspecting,
// but the stop says nothing about that work's quality, and its own transcript proves the cause. The same holds for a
// worker a network or authentication failure or its parent session's exit ended.
const CHARGED_CAUSES: readonly ReconcileCause[] = ['worker-stopped', 'partial-result']
export const MAX_STAGE_RECONCILIATIONS = 2
const RECONCILIATION_BUDGET_EXHAUSTED = 'Reconciliation budget exhausted; investigate before creating successor work'

// A limit with a reset time is reconciled once it has reset, uncharged. One without (a per-model or credit limit) is
// not lifted by waiting, so a worker that dies on it every time would otherwise be re-run without bound: it is charged.
// An infrastructure retry past its cause's cap is charged for the same reason.
function isCharged(event: { cause?: ReconcileCause; resetsAt?: string; attempt?: number }): boolean {
  return event.cause === undefined || CHARGED_CAUSES.includes(event.cause) || (event.cause === 'provider-limit' && event.resetsAt === undefined) || isPastInfraRetryCap(event)
}

function isPastInfraRetryCap(event: { cause?: ReconcileCause; attempt?: number }): boolean {
  if (!isInfraCause(event.cause)) return false
  const cap = infraRetryCap(event.cause)
  return cap !== null && (event.attempt === undefined || event.attempt > cap)
}

export { claimLiveness, type ClaimLiveness } from './lib/process.js'

// Releasing a dead owner's claim restores dispatch and nothing else: no generation bump, no
// cancelled requests, no budget movement. Recovery that touches the work still goes through
// reconcileRun, which is what the per-stage budget is there to bound.
// Leaves run.status alone: the dispatch path releases a claim only to take its own a moment
// later, so flipping the run to 'ready' in between would publish a state that never held.
// clearClaim, which does end the run's activity, recomputes the status itself.
function releaseClaim(run: Run, stage: string, reason: string): void {
  delete run.stages[stage].claim
  delete run.stages[stage].checkWait
  run.events ??= []
  run.events.push({ kind: 'claim-released', stage, reason, at: new Date().toISOString() })
}

// Deliberately not occupiedWorktrees, which also counts a stage's own controller claim: asking
// it whether a claimed stage is busy always answers yes, which would make releasing a dead
// owner's claim unreachable. Only an unresolved worker request counts here.
function pendingWorkerRequest(runDir: string, worktree: string): boolean {
  const directory = join(runDir, 'requests')
  if (!existsSync(directory)) return false
  return readdirSync(directory).filter(name => name.endsWith('.json')).some(name => {
    const path = join(directory, name)
    return existsSync(`${path}.started`) && !existsSync(`${path}.complete`) && !existsSync(`${path}.cancelled`) && readRequest(path).dispatch.worktree === worktree
  })
}

function spentReconciliations(run: Run, stage: string): number {
  // An event that carries no cause is charged.
  return (run.events ?? []).filter(event => event.kind === 'reconcile' && event.stage === stage && isCharged(event)).length
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }).trimEnd()
}
function hash(source: string | Buffer): string { return createHash('sha256').update(source).digest('hex') }

const FINISHED_RUN_STATUSES: readonly string[] = ['merged', 'abandoned']
/** Whether a run will never execute again: merged, or abandoned in favour of other work. */
function isFinishedRun(status: unknown): boolean {
  return typeof status === 'string' && FINISHED_RUN_STATUSES.includes(status)
}

function assertNotAbandoned(run: Run): void {
  if (run.status === 'abandoned') throw new Error(`Run was abandoned: ${abandonReason(run) ?? 'no reason recorded'}`)
}

// Abandonment is final: a writer holding a copy loaded before `abandon` landed must not revive the run.
function assertKeepsAbandonment(runDir: string, run: Run): void {
  const path = join(runDir, 'run.json')
  if (run.status === 'abandoned' || !existsSync(path)) return
  assertNotAbandoned(parseJournal(readFileSync(path, 'utf8')))
}
const stageWriters = new WeakMap<Run, { stage: string; token: string }>()
function save(runDir: string, run: Run): void {
  const writer = stageWriters.get(run)
  if (writer) {
    // A stage owns only its journal slice; preserve concurrent sibling updates.
    const release = acquireRunLock(runDir, 5000)
    try {
      const current = parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
      const entry = current.stages[writer.stage]
      if (stagePlanHash(current, writer.stage) !== stagePlanHash(run, writer.stage) || entry?.claim?.token !== writer.token) throw new Error('Stage claim or plan revision changed before recording its outcome')
      current.stages[writer.stage] = structuredClone(run.stages[writer.stage])
      current.receipts = [...current.receipts.filter(receipt => receipt.stage !== writer.stage), ...run.receipts.filter(receipt => receipt.stage === writer.stage)]
      const recorded = new Set((current.events ?? []).map(event => JSON.stringify(event)))
      const added = (run.events ?? []).filter(event => event.stage === writer.stage && !recorded.has(JSON.stringify(event)))
      if (added.length) current.events = [...current.events ?? [], ...added]
      if (run.active[writer.stage]) current.active[writer.stage] = run.active[writer.stage]
      else delete current.active[writer.stage]
      if (current.status !== 'abandoned' && run.status === 'blocked' && run.stages[writer.stage].status === 'blocked' && run.error) { current.status = 'blocked'; current.error = run.error }
      save(runDir, current)
    } finally { release() }
    return
  }
  assertKeepsAbandonment(runDir, run)
  writeAtomicFile(join(runDir, 'run.json'), JSON.stringify(run, null, 2))
  writeAtomicFile(join(runDir, 'report.md'), renderReport(run))
}
function assertClean(cwd: string): void {
  if (git(cwd, 'status', '--porcelain')) throw new Error(`Worktree has uncommitted changes: ${cwd}`)
}
/**
 * Creates each missing directory of `path` under `root` and returns the real path of the last, refusing any component
 * that is not a plain directory or a result outside `root`. `root` must be a real path.
 */
function managedDirectory(root: string, path: string): string {
  const destination = resolve(root, path)
  let component = root
  for (const part of path.split('/')) {
    component = join(component, part)
    if (!existsSync(component)) mkdirSync(component)
    if (!lstatSync(component).isDirectory()) throw new Error(`Managed path is not a plain directory: ${component}`)
  }
  const real = realpathSync(destination)
  if (!real.startsWith(`${root}${sep}`)) throw new Error(`Managed directory escapes repository: ${path}`)
  return real
}

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// This file's place in its plugin: a directory holding it beside a plugin manifest is a copy of this plugin.
const CONTROLLER = relative(PLUGIN_ROOT, fileURLToPath(import.meta.url))

// Neither stops a prepare: a fresh run of a plan can be the successor its first run asked for, and which copy of the
// plugin runs is the operator's choice. Both have to be seen before any worker starts.
function prepareWarnings(repository: string, planPath: string, planHash: string, plan: Plan, root: string): { warnings: string[]; drift: NonNullable<Run['pluginDrift']> } {
  const unmerged = distinctRuns(scanRunDirectories(repository).runs).filter(({ journal: run }) => !isFinishedRun(run.status) && (run.planPath === planPath || run.planHash === planHash)).map(({ runDir, journal: run }) =>
    `unmerged run ${run.id} (${run.status}) already executes this plan: ${run.status === 'awaiting-merge' ? 'close it with /finalize-plan' : `continue it with /orchestrate --resume ${runDir}${run.status === 'blocked' ? ' or supersede it with a successor plan' : ''}`}; this prepare starts a separate run`)
  // A run executes the plugin copy loaded at prepare, so a plan that edits that plugin never runs its own fixes.
  const copies = new Set<string>()
  for (const file of planFiles(plan)) {
    for (let dir = join(repository, file); dir !== repository;) {
      dir = dirname(dir)
      if (existsSync(join(dir, '.claude-plugin', 'plugin.json')) && existsSync(join(dir, CONTROLLER))) { if (dir !== root) copies.add(dir); break }
    }
  }
  const drift = [...copies].map(copy => {
    const files = git(copy, 'ls-files', '-z').split('\0').filter(Boolean)
    return { copy, differing: files.filter(file => { try { return !readFileSync(join(copy, file)).equals(readFileSync(join(root, file))) } catch { return true } }).length, tracked: files.length }
  })
  return { drift, warnings: [...unmerged, ...drift.map(({ copy, differing, tracked }) =>
    `this plan edits ${copy}, a copy of the plugin running it from ${root}; ${differing} of its ${tracked} tracked files differ there. The run uses ${root} throughout, so fixes it merges take effect only after merge, reinstall and /setup; to run the checkout instead, reinstall it and prepare again`)] }
}

/** Appends each of `patterns` missing from the info/exclude file every checkout of `repository` shares. */
function ensureGitExcludes(repository: string, patterns: readonly string[]): void {
  const exclude = resolve(repository, git(repository, 'rev-parse', '--git-path', 'info/exclude'))
  const exclusions = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
  const missing = patterns.filter(pattern => !exclusions.split('\n').includes(pattern))
  if (missing.length) writeFileSync(exclude, `${exclusions}\n${missing.join('\n')}\n`)
}

export function prepare(planPath: string, cwd: string, pluginRoot = PLUGIN_ROOT): { runDir: string; run: Run } {
  const source = readFileSync(planPath, 'utf8')
  const plan = parsePlan(source)
  assertExecutablePlan(plan)
  assertModelPolicy(plan)
  const repository = realpathSync(git(cwd, 'rev-parse', '--show-toplevel'))
  assertClean(repository)
  const root = realpathSync(pluginRoot)
  const { warnings, drift } = prepareWarnings(repository, resolve(planPath), hash(source), plan, root)
  for (const warning of warnings) process.stderr.write(`downbeat: ${warning}\n`)
  const parentBranch = git(repository, 'symbolic-ref', '--short', 'HEAD')
  const parentHead = git(repository, 'rev-parse', 'HEAD')
  const id = `${plan.name}-${randomBytes(6).toString('hex')}`
  ensureGitExcludes(repository, ['/.downbeat/runs/', '/.worktrees/downbeat/'])
  // A run started inside a linked worktree must not grow its own worktrees there: every level nests another full
  // checkout under the last. Its records live in the main checkout too, so removing that linked worktree keeps them.
  const worktreeHome = mainCheckout(repository)
  const runDir = managedDirectory(worktreeHome, `.downbeat/runs/${id}`)
  const worktreeRoot = managedDirectory(worktreeHome, `.worktrees/downbeat/${id}`)
  const branch = `downbeat/${id}`
  const worktree = join(worktreeRoot, 'plan')
  const run: Run = { version: 2, storage: 'runs', id, repository, worktreeHome, ...(worktreeHome === repository ? {} : { runHome: worktreeHome }), planPath: resolve(planPath), planHash: hash(source), parentBranch, parentHead, branch, worktree, status: 'ready', numberedStages: true, stages: {}, receipts: [], active: {}, pluginRoot: root, ...(drift.length ? { pluginDrift: drift } : {}) }
  writeFileSync(join(runDir, 'plan.yaml'), source, { flag: 'wx' })
  save(runDir, run)
  git(repository, 'worktree', 'add', '-b', branch, worktree, parentHead)
  return { runDir, run }
}

/**
 * Reads the journal of the run directory `runDir` and checks it against that directory: its plan snapshot, where the
 * journal places the run, and the worktrees and branches it names. Returns the journal with stage ordinals set, beside
 * its plan.
 */
function load(runDir: string): { run: Run; plan: Plan } {
  const run = parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
  const source = readFileSync(join(runDir, run.planRevision ?? 'plan.yaml'), 'utf8')
  if (hash(source) !== run.planHash) throw new Error('Run plan hash does not match its snapshot')
  const expected = runDirectory(run)
  if (realpathSync(runDir) !== expected) throw new Error(`Run directory does not match its journal identity: its journal places it at ${expected}`)
  if (run.runHome !== undefined && run.runHome !== expectedRunHome(run)) throw new Error('Run home does not match its repository')
  const hasRepository = existsSync(run.repository)
  if (!hasRepository && !isFinishedRun(run.status)) throw new Error(missingRepositoryMessage(run))
  if (hasRepository && run.worktreeHome && run.worktreeHome !== mainCheckout(run.repository)) throw new Error('Run worktree home does not match its repository')
  const expectedWorktree = resolve(run.worktreeHome ?? run.repository, '.worktrees', 'downbeat', run.id, 'plan')
  if (run.worktree !== expectedWorktree) throw new Error('Run worktree does not match its journal identity')
  const plan = parsePlan(source)
  // A merged or abandoned run has released its worktrees; its journal still answers `status`, so only what remains is checked.
  const released = new Set(run.released?.removed)
  if (run.released && !isFinishedRun(run.status)) throw new Error('Only a merged or abandoned run may release its worktrees')
  // A finished run never uses its worktrees again, so one removed without a release record is skipped like a released one.
  const isUnchecked = (worktree: string) => released.has(worktree) || (isFinishedRun(run.status) && !existsSync(worktree))
  if (!isUnchecked(run.worktree)) {
    if (realpathSync(run.worktree) !== expectedWorktree) throw new Error('Run worktree does not match its journal identity')
    if (git(run.worktree, 'symbolic-ref', '--short', 'HEAD') !== run.branch) throw new Error('Run worktree changed branches')
  }
  if (run.branch !== `downbeat/${run.id}`) throw new Error('Run branch does not match its identity')
  for (const [id, entry] of Object.entries(run.stages)) {
    if (id !== '_integration' && !plan.stages.some(stage => stage.id === id)) throw new Error(`Unknown journal stage ${id}`)
    const ordinal = id === '_integration' ? plan.stages.length + 1 : plan.stages.findIndex(stage => stage.id === id) + 1
    entry.ordinal = ordinal
    const suffix = run.numberedStages ? `${String(ordinal).padStart(2, '0')}-${id}` : id
    const expectedStage = resolve(run.worktree, '..', `stage-${suffix}`)
    if (resolve(entry.worktree) !== expectedStage || entry.branch !== `${run.branch}-${suffix}`) throw new Error(`Stage ${id} worktree identity changed`)
    if (isUnchecked(entry.worktree)) continue
    if (realpathSync(entry.worktree) !== expectedStage) throw new Error(`Stage ${id} worktree identity changed`)
    if (git(entry.worktree, 'symbolic-ref', '--short', 'HEAD') !== entry.branch) throw new Error(`Stage ${id} changed branches`)
    if (entry.head && git(entry.worktree, 'rev-parse', 'HEAD') !== entry.head) throw new Error(`Stage ${id} changed after review`)
  }
  return { run, plan }
}

// Once the repository is gone its main checkout can no longer be asked, so the worktree home recorded at prepare stands in.
function expectedRunHome(run: Run): string | undefined {
  if (existsSync(run.repository)) return mainCheckout(run.repository)
  if (run.worktreeHome !== undefined) return run.worktreeHome
  return run.runHome === undefined ? undefined : mainCheckout(run.runHome)
}

function missingRepositoryMessage(run: Run): string {
  const home = run.runHome ?? run.worktreeHome
  return `Run repository ${run.repository} no longer exists; only a merged or abandoned run can be read without it: recreate that checkout with \`git -C ${home} worktree add ${run.repository} ${run.parentBranch}\`, then resume the run.`
}

function stageRun(run: Run, stage: Stage, plan: Plan): StageRun {
  const existing = Object.hasOwn(run.stages, stage.id) ? run.stages[stage.id] : undefined
  if (existing) return existing
  const ordinal = stage.id === '_integration' ? plan.stages.length + 1 : plan.stages.findIndex(candidate => candidate.id === stage.id) + 1
  const suffix = run.numberedStages ? `${String(ordinal).padStart(2, '0')}-${stage.id}` : stage.id
  const branch = `${run.branch}-${suffix}`
  const worktree = join(run.worktree, '..', `stage-${suffix}`)
  const base = git(run.worktree, 'rev-parse', 'HEAD')
  git(run.repository, 'worktree', 'add', '-b', branch, worktree, base)
  const entry: StageRun = { contractPlanHash: run.planHash, ordinal, branch, worktree, base, workerHead: base, status: 'pending', review: initialReview(['correctness', ...stage.reviewers.map(reviewer => reviewer.role)]), implementationDone: false, checksPassed: false }
  run.stages[stage.id] = entry
  return entry
}

// The tree Git would commit from this worktree now, untracked files included, written through a throwaway index so
// HEAD, the real index and the files stay as they are. Seeding it from the real index keeps tracked files an ignore
// rule matches and spares re-hashing the unchanged ones.
function worktreeTree(worktree: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'downbeat-snapshot-'))
  const index = join(directory, 'index')
  const scratch = (...args: string[]) => execFileSync('git', args, { cwd: worktree, env: { ...process.env, GIT_INDEX_FILE: index }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 }).trimEnd()
  try {
    const real = resolve(worktree, git(worktree, 'rev-parse', '--git-path', 'index'))
    if (existsSync(real)) copyFileSync(real, index)
    else scratch('read-tree', 'HEAD')
    scratch('add', '-A')
    return scratch('write-tree')
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

// A repair round's starting point as a commit object on top of HEAD. `git stash create` would miss untracked files,
// which hold most of a stage's work until the controller commits it at the end. startRepair keeps each round's base
// reachable at refs/downbeat/<run-id>/<stage-id>/r<round> for later evaluation, and sweep removes branches only, never
// these refs. To clean up a run's bases, list them with `git for-each-ref --format='%(refname)' refs/downbeat/<run-id>/`
// and delete each with `git update-ref -d <ref>`.
export function snapshotWorktree(worktree: string, message: string): string {
  return git(worktree, 'commit-tree', '--no-gpg-sign', worktreeTree(worktree), '-p', 'HEAD', '-m', message)
}

// A review's findings open a repair round, and the tree that review saw is the round's base, snapshotted in the same
// journal write, before any implementer can touch it. Only a review sets a base: a round that checks alone sent back
// carries the last one forward (see the check failure in executeStage), so the re-review measures every edit since a
// reviewer last looked, and the first review of a stage never gets one.
function startRepair(runDir: string, run: Run, stage: Stage, entry: StageRun, host: RunnerHost): void {
  entry.review = beginRepair(entry.review, repairCap(run, stage.id))
  entry.implementationDone = false
  entry.checksPassed = false
  const round = entry.review.rounds
  try { entry.review.roundBase = { round, commit: snapshotWorktree(entry.worktree, `downbeat repair round ${round} base`) } }
  catch (error) { delete entry.review.roundBase; host.progress(`${stage.id}: repair round ${round} has no snapshot: ${refusal(error)}`) }
  if (entry.review.roundBase) keepRoundBase(run, stage, entry, entry.review.roundBase, host)
  save(runDir, run)
}

// Overwrites without an expected old value, so a recovery that snapshots the same round again keeps one ref. A base
// that cannot be kept still serves its round, so the failure is reported and the round goes on.
function keepRoundBase(run: Run, stage: Stage, entry: StageRun, base: { round: number; commit: string }, host: RunnerHost): void {
  const ref = `refs/downbeat/${run.id}/${stage.id}/r${base.round}`
  try {
    git(entry.worktree, 'check-ref-format', ref)
    git(entry.worktree, 'update-ref', ref, base.commit)
  } catch (error) { host.progress(`${stage.id}: repair round ${base.round} base is not kept: ${refusal(error)}`) }
}

interface RoundDiff { base: string; tree: string; reviewed: string; generation: number }

// What the re-review needs to isolate the repairs since the last review. A bare `git diff <base>` walks the index, so
// every file still untracked in the stage reads as deleted; comparing two trees does not. A re-review that should have a
// base and cannot get one gets the reason instead, so a failed measurement never reads like a first review.
function roundDiff(run: Run, stage: Stage, entry: StageRun, host: RunnerHost): RoundDiff | string | undefined {
  const base = entry.review.roundBase
  const review = [...run.receipts].reverse().find(receipt => receipt.stage === stage.id && receipt.role !== 'implementer' && receipt.round < entry.review.rounds)
  if (!base || base.round !== entry.review.rounds) return review ? 'no snapshot of the tree the last review saw' : undefined
  try { return { base: base.commit, tree: worktreeTree(entry.worktree), reviewed: git(entry.worktree, 'rev-parse', `${base.commit}^{tree}`), generation: review?.generation ?? 0 } }
  catch (error) { host.progress(`${stage.id}: repair round ${base.round} cannot be isolated: ${refusal(error)}`); return `the round cannot be measured: ${refusal(error)}` }
}

function brief(plan: Plan, stage: Stage, entry: StageRun, round?: RoundDiff | string, gate?: string): string {
  return [
    `WORKTREE: ${entry.worktree}`, `STAGE: ${entry.ordinal ?? plan.stages.findIndex(candidate => candidate.id === stage.id) + 1}. ${stage.id} — ${stage.title}`,
    `PLAN OBJECTIVE (context; the task is this stage): ${plan.objective}`,
    `PLAN CONSTRAINTS:\n${plan.constraints.join('\n')}`, `OWNED FILES:\n${stage.files.join('\n')}`,
    `BRIEF:\n${stage.brief}`, `ACCEPTANCE:\n${stage.acceptance.join('\n')}`,
    `CHECKS:\n${stage.checks.map(check => check.command).join('\n')}`,
    ...(gate ? [gate] : []),
    `REVIEW PANEL:\n${[`correctness: ${CORRECTNESS_QUESTION}`, ...stage.reviewers.map(reviewer => `${reviewer.role}: ${reviewer.reason}`)].join('\n')}`,
    `DIFF BASE: ${entry.reviewBase ?? entry.base}`,
    ...(typeof round === 'string' ? [`ROUND BASE: unavailable (${round})`] : round ? [`ROUND BASE: ${round.base} (the tree the previous review saw; diff it to see only the repairs made since: \`git diff ${round.base} ${round.tree}\`; a bare \`git diff ${round.base}\` shows untracked files as deleted)`] : []),
    `REPAIR ROUND: ${entry.review.rounds}`,
    `GENERATION: ${entry.generation ?? 0}`, `RECOVERY: ${entry.recoveryNote ?? 'none'}`,
    `PRIOR CHECK FAILURE: ${entry.checkError ?? 'none'}`,
    `OPEN FINDINGS (review record; cite finding IDs only in reports, never in code, comments or test titles):\n${JSON.stringify(entry.review.open)}`,
    ...(stage.journeys?.length ? [`JOURNEYS (isolated test data only):\n${JSON.stringify(stage.journeys)}`] : []),
  ].join('\n\n')
}

// The report the controller filed from a review receipt. A receipt that records no `filed` counts when its report is
// complete.
function filedReview(receipt: Run['receipts'][number]): Review | undefined {
  if (receipt.filed === false) return undefined
  try { const review = parseReview(receipt.result); return review.complete ? review : undefined } catch { return undefined }
}

// The gate hunts once, and later rounds re-check: the first gap-hunt report the controller filed is the hunt, and one it
// rejected never was, so the amendment that recovers the stage hunts again. A receipt that records no `filed` is not the hunt.
export function hunted(run: Run, stage: string): Run['receipts'][number] | undefined {
  return run.receipts.find(receipt => receipt.stage === stage && receipt.role === 'gap-hunt' && receipt.filed === true)
}

// A stage's repair budget, which the hunt raises to keep GAP_HUNT_REPAIR_ROUNDS after its own round. `collecting` are
// the receipts whose reports are being filed now, so a hunt's round counts in the collection that files it.
function repairCap(run: Run, stage: string, collecting: Run['receipts'] = []): number {
  const hunt = hunted(run, stage) ?? collecting.find(receipt => receipt.role === 'gap-hunt')
  return hunt ? Math.max(MAX_REPAIR_ROUNDS, hunt.round + GAP_HUNT_REPAIR_ROUNDS) : MAX_REPAIR_ROUNDS
}

// A controller pass resolves gapHunt with the rest of its configuration. The Workflow continuation reads it when the
// gate's panel passes, from the layers of the profile it runs in; an unreadable layer holds the gate the way failed
// setup does, until the owner fixes it.
function gapHuntDue(run: Run, plan: Plan, stage: Stage, host: RunnerHost): boolean {
  if (stage.id !== gateStage(plan) || hunted(run, stage.id)) return false
  if (host.gapHunt !== undefined || host.profileDir === undefined) return host.gapHunt === true
  try { return resolvedConfig(run.repository, join(PLUGIN_ROOT, 'scripts'), host.profileDir).gapHunt === true }
  catch (error) { throw new EnvironmentFailure(`Cannot read the gapHunt setting: ${refusal(error)}`) }
}

// The hunt starts from what the run recorded: the gate panel's findings it must not repeat, the defect shapes the other
// stages demonstrated, and each deferred note as a claim to capture or clear. A re-review only re-checks.
function gapHuntPrompt(run: Run, plan: Plan, stage: Stage, entry: StageRun, round?: RoundDiff | string, gate?: string): string {
  const head = `${brief(plan, stage, entry, round, gate)}\nROLE: gap-hunt`
  if (hunted(run, stage.id)) return `${head}\nQUESTION: ${GAP_HUNT_RECHECK}`
  const shown = run.receipts.flatMap(receipt => receipt.role === 'implementer' || receipt.role === 'gap-hunt' ? [] : (filedReview(receipt)?.findings ?? [])
    .filter(finding => finding.severity !== 'minor').map(({ id, severity, file, description }) => ({ stage: receipt.stage, reviewer: receipt.role, id, severity, file, description })))
  const notes = Object.entries(run.stages).flatMap(([id, other]) => other.review.notes.map(({ reviewer, id: note, file, description }) => ({ stage: id, reviewer, id: note, file, description })))
  const guide = join(PLUGIN_ROOT, 'runtime', 'gap-hunt.md')
  return [`INSTRUCTION SOURCE: ${guide}\n${readFileSync(guide, 'utf8').trim()}`, `${head}\nQUESTION: What did the review panel miss? Search the whole change since DIFF BASE, its repairs included.`,
    ...huntSections(shown.filter(finding => finding.stage === stage.id).map(({ stage: _gate, ...finding }) => finding), stage.reviewers.map(reviewer => reviewer.role)),
    `PRIOR FINDINGS (this run's other stages; defect shapes it has already shown):\n${JSON.stringify(shown.filter(finding => finding.stage !== stage.id))}`,
    `DEFERRED NOTES (hunt targets: capture each that claims a defect under a new ID, or clear it in your summary):\n${JSON.stringify(notes)}`].join('\n\n')
}


async function dispatch(runDir: string, run: Run, stage: Stage, request: Dispatch, host: RunnerHost): Promise<Run['receipts'][number]> {
  assertControllerGit(run.stages[stage.id])
  const prior = run.receipts.find(receipt => receipt.stage === stage.id && receipt.role === request.role && receipt.round === run.stages[stage.id].review.rounds && (receipt.generation ?? 0) === (run.stages[stage.id].generation ?? 0))
  if (prior) {
    if (prior.treeHash !== treeFingerprint(run.stages[stage.id])) throw new Error('Worktree changed since a completed dispatch; its receipt cannot be reused')
    return prior
  }
  if (Object.hasOwn(run.active, stage.id) && !host.transport.resumable) throw new Error('A prior dispatch has no recorded completion; reconcile its work before resuming')
  request = { ...request, files: stage.files, controller: { runDir: resolve(runDir), stage: stage.id, planHash: stagePlanHash(run, stage.id), generation: run.stages[stage.id].generation ?? 0, round: run.stages[stage.id].review.rounds, head: run.stages[stage.id].workerHead } }
  const previous = run.stages[stage.id].requestId
  const path = previous && join(runDir, 'requests', `${previous}.json`)
  if (path && existsSync(path) && !existsSync(`${path}.cancelled`)) {
    const prior = readRequest(path).dispatch
    // The same controller state names the same dispatch, and its brief can still read differently, as after the
    // plugin is updated between the dispatch and this pass. Reusing that request keeps a worker it started, a
    // completion it saved, or a Workflow job already handed its path attached to this dispatch.
    const compatible = JSON.stringify(prior.controller) === JSON.stringify(request.controller) ? { ...request, prompt: prior.prompt } : request
    if (JSON.stringify(prior) === JSON.stringify(compatible)) request = prior
  }
  run.stages[stage.id].requestId = hash(JSON.stringify(request)).slice(0, 32)
  run.active[stage.id] = request.role
  save(runDir, run)
  host.progress(`${stage.id}: ${request.role}, round ${run.stages[stage.id].review.rounds}`)
  // Taken once, before this implementation's worker can start, so a change already there is never charged to it.
  const outside = outsideSnapshot(runDir, stage, run.stages[stage.id])
  if (request.role === 'implementer' && !existsSync(outside)) writeFileSync(outside, JSON.stringify(ownedOutside(run, stage)))
  const receipt = await host.transport.dispatch(request)
  assertControllerGit(run.stages[stage.id])
  const recorded = { ...receipt, model: request.model, effort: request.effort, ...(request.modelReason ? { modelReason: request.modelReason } : {}), result: receipt.result ?? null, stage: stage.id, role: request.role, round: run.stages[stage.id].review.rounds, generation: run.stages[stage.id].generation ?? 0, treeHash: treeFingerprint(run.stages[stage.id]), ...(request.role === 'implementer' ? {} : { filed: false }) }
  run.receipts.push(recorded)
  delete run.active[stage.id]
  save(runDir, run)
  return recorded
}

function changedFiles(entry: StageRun): string[] {
  return [...new Set([
    ...git(entry.worktree, 'diff', '--name-only', '--no-renames', entry.base, '--').split('\n'),
    ...git(entry.worktree, 'ls-files', '--others', '--exclude-standard').split('\n'),
  ].filter(Boolean))]
}
// Stages a stage's changed files for the controller's commit. A worker's `git rm` leaves its path in neither the index
// nor the tree, with the deletion already staged, and `git add` refuses such a pathspec, so that path is left out.
function stageChanges(worktree: string, files: string[]): void {
  const indexed = new Set(git(worktree, '--literal-pathspecs', 'ls-files', '-z', '--', ...files).split('\0'))
  const present = files.filter(file => {
    if (indexed.has(file)) return true
    try { lstatSync(join(worktree, file)); return true } catch { return false }
  })
  if (present.length) git(worktree, '--literal-pathspecs', 'add', '--', ...present)
}
// Checks and review accepted this exact tree, so only the controller's own commit can have failed: running again
// retries that commit and re-judges nothing.
function awaitingCommit(entry: StageRun): boolean {
  if (entry.status !== 'blocked' || entry.environmentBlocked || !entry.implementationDone || !entry.checksPassed || entry.review.status !== 'passed') return false
  try { return entry.checkedTree === treeFingerprint(entry) } catch { return false }
}
function assertOwned(stage: Stage, entry: StageRun): void {
  const outside = changedFiles(entry).filter(file => !stage.files.includes(file))
  if (outside.length) throw new Error(`Stage ${stage.id} modified undeclared files: ${outside.join(', ')}`)
  if (git(entry.worktree, 'rev-parse', 'HEAD') !== (entry.checkpointHead ?? entry.base)) throw new Error('Agent changed Git history; controller owns commits')
}
// The revision a stage's change is measured from, for a check that must ask "what did this stage touch". A branch
// name cannot answer that: a dependent stage forks after its producers merged, so a merge-base with the parent
// spans their work too. The stage's work is still uncommitted when checks run, so the range is base-to-worktree
// (`git diff "$DOWNBEAT_STAGE_BASE" --`), never base-to-HEAD. At the gate it is the plan's base.
function checkEnvironment(entry: StageRun): NodeJS.ProcessEnv {
  return { ...process.env, DOWNBEAT_STAGE_BASE: entry.reviewBase ?? entry.base }
}

// An absolute path does not stop a write landing in the wrong tree, so the controller watches where a stage's owned
// files would land outside its worktree: in the repository and in the checkout that holds the worktrees. A commit
// there (a sibling run's merge, the operator's own) leaves a path clean; only uncommitted content can be a stray write.
function ownedOutside(run: Run, stage: Stage): Record<string, string | null> {
  const state: Record<string, string | null> = {}
  for (const tree of new Set([run.repository, run.worktreeHome ?? run.repository])) {
    const dirty = new Set(git(tree, '--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all', '--', ...stage.files).split('\0').map(line => line.slice(3)))
    for (const file of stage.files) {
      const path = join(tree, file)
      try { state[path] = dirty.has(file) ? hash(readFileSync(path)) : 'clean' } catch { state[path] = null }
    }
  }
  return state
}
function outsideSnapshot(runDir: string, stage: Stage, entry: StageRun): string {
  return join(runDir, `${stage.id}-g${entry.generation ?? 0}-r${entry.review.rounds}-outside.json`)
}

interface FailedCheck { check: Check; log: string }
interface CheckFailure { error: string; failed?: FailedCheck }
/** A check or dependency setup changed the worktree it ran on. */
class WorktreeChanged extends Error {}

async function checks(runDir: string, run: Run, stage: Stage, entry: StageRun, host: CheckHost): Promise<CheckFailure | undefined> {
  const outside = outsideWorktreeFailure(runDir, run, stage, entry, host)
  if (outside) return { error: outside }
  for (const [index, check] of stage.checks.entries()) {
    const log = checkLogPath(runDir, stage, entry, index)
    const result = await settledCheck(runDir, run, stage, entry, check, log, host)
    if (result.error) return failedCheck(check, log)
  }
}

function outsideWorktreeFailure(runDir: string, run: Run, stage: Stage, entry: StageRun, host: CheckHost): string | undefined {
  const snapshot = outsideSnapshot(runDir, stage, entry)
  if (!existsSync(snapshot)) return undefined
  const before: Record<string, string | null> = JSON.parse(readFileSync(snapshot, 'utf8'))
  const changed = Object.entries(ownedOutside(run, stage)).filter(([path, digest]) => digest !== 'clean' && (before[path] ?? null) !== digest).map(([path]) => path)
  if (!changed.length) return undefined
  const failure = `Implementer changed owned files outside its worktree: ${changed.join(', ')}. Write them only under WORKTREE; the copies outside are left for the operator`
  host.progress(`${stage.id}: ${failure}`)
  return failure
}

function checkLogPath(runDir: string, stage: Stage, entry: StageRun, index: number): string {
  return join(runDir, `${stage.id}-g${entry.generation ?? 0}-r${entry.review.rounds}-check-${index}.log`)
}

function failedCheck(check: Check, log: string): CheckFailure {
  return { error: `Check "${check.name}" failed; evidence: ${log}`, failed: { check, log } }
}

// EX_TEMPFAIL: a check exits with it to say the environment, not the code, failed.
const ENVIRONMENT_EXIT = 75
const ENVIRONMENT_EXIT_ATTEMPTS = 50
const CHECK_OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024
const PROCESS_GROUP_EXIT_LIMIT_MS = 10_000
const PROCESS_GROUP_POLL_MS = 100
const OUTPUT_DRAIN_GRACE_MS = 500

/** The wait before re-running a check after its `attempt`-th exit 75: 5 s, doubling, at most 600 s. */
export function environmentRetryDelayMs(attempt: number): number {
  return Math.min(5_000 * 2 ** (attempt - 1), 600_000)
}

interface CheckRun { stdout: string; stderr: string; error: Error | null; environmentExit: boolean; outputHeldOpen: boolean; startedAt: string; finishedAt: string; ignored: number[]; leftover: number[] }

// An exit 75 is neither a pass nor a failure: the check runs again after a growing delay, opening no repair round, and
// the stage blocks on its environment only once the check has said so ENVIRONMENT_EXIT_ATTEMPTS times.
async function settledCheck(runDir: string, run: Run, stage: Stage, entry: StageRun, check: Check, log: string, host: CheckHost): Promise<CheckRun> {
  try {
    for (let attempt = 1; ; attempt++) {
      const result = await loggedCheckRun(runDir, run, stage, entry, check, log, host)
      if (!result.environmentExit) return result
      if (attempt >= ENVIRONMENT_EXIT_ATTEMPTS) throw new EnvironmentFailure(`Check ${check.name} reported an environment failure ${ENVIRONMENT_EXIT_ATTEMPTS} times; last output: ${outputTail(result)}; evidence: ${log}`)
      await environmentRetry(runDir, run, stage, entry, check, attempt, host)
    }
  } finally { clearCheckWait(runDir, run, entry) }
}

const CHECK_LOG_ERROR = 'error: '
const CHECK_LOG_PASSED = 'none'

// A check log opens with its command, the directory it ran in and the fingerprint of the tree it ran on, so a log
// vouches for that command on that tree and no other.
function checkLogHead(check: Pick<Check, 'command'>, entry: Pick<StageRun, 'worktree'>, tree: string): string {
  return `command: ${check.command}\ncwd: ${entry.worktree}\ntree: ${tree}\n`
}

const CHECK_LOG_NAME = /^-g(\d+)-r(\d+)-check-(\d+)\.log$/
const CHECK_LOG_RESULTS = 'results: '
const ANSI_SEQUENCE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
const RESULT_COUNT = /\b\d+\s+(?:passed|failed|skipped|todo)\b/i
const ONE_TEST_LINE = /^(?:[✓✔✗✘×✕✖❯›↓○✎﹣▶√]|(?:stdout|stderr) \| |(?:not )?ok \d+\b)/
const RESULT_TAIL_LINES = 40
const RESULT_LINES_SHOWN = 3
const RESULT_LINE_LIMIT = 160
const GATE_PASSED = 'GATE: the controller ran every CHECKS command on exactly the tree you review, and each exited 0. Their logs, in CHECKS order:'
const GATE_RULE = [
  'A log is executed evidence only for what it shows ran: the tests or test files it names or, where it prints only counts, that many of the tests its command selects, not which. A test it shows skipped did not run; where it only counts skipped tests, find which before relying on one. One pass shows neither that a test asserts what acceptance needs nor that it passes every time.',
  'Do not run a CHECKS command, or a subset of its tests, again on this tree only to see the same pass: read the log.',
  'Every other run stays yours, among them:',
  '- a test the logs are no evidence for;',
  '- a probe of your own, and a mutant with its unmutated baseline;',
  '- a run an open finding\'s fixedWhen names;',
  '- a test you have reason to suspect depends on order, timing, load or shared state (from its code, the code it drives or its log), more than once, alone or beside the tests it runs with, whichever would show it.',
].join('\n')
const GATE_NO_COUNTS = 'no line near the end of its output holds a count'

/**
 * What the reviewers of a checked tree are told about its checks, so that they read the logs instead of repeating the
 * commands. A reconciled review keeps its passed checks under a later generation, so a log is chosen by what it records
 * and not by its name: the newest log of each check that opens with the check's command, the stage worktree and the
 * checked tree and records no error. Without one for every check the reviewers are told nothing.
 */
export function gateEvidence(runDir: string, stage: Pick<Stage, 'id' | 'checks'>, entry: Pick<StageRun, 'worktree' | 'checksPassed' | 'checkedTree'>): string | undefined {
  const tree = entry.checkedTree
  if (!entry.checksPassed || !tree || !stage.checks.length) return undefined
  let names: string[]
  try { names = readdirSync(runDir) } catch { return undefined }
  const logs: string[] = []
  for (const [index, check] of stage.checks.entries()) {
    const log = passedCheckLog(runDir, names, stage.id, index, checkLogHead(check, entry, tree))
    if (!log) return undefined
    logs.push(`${log.path} (${log.results ? `last lines of its output that hold a count: ${log.results}` : GATE_NO_COUNTS})`)
  }
  return [GATE_PASSED, ...logs, GATE_RULE].join('\n')
}

function passedCheckLog(runDir: string, names: readonly string[], stage: string, index: number, head: string): { path: string; results?: string } | undefined {
  const candidates = names.flatMap(name => {
    const match = name.startsWith(`${stage}-g`) ? CHECK_LOG_NAME.exec(name.slice(stage.length)) : null
    return match && Number(match[3]) === index ? [{ name, generation: Number(match[1]), round: Number(match[2]) }] : []
  }).sort((earlier, later) => later.generation - earlier.generation || later.round - earlier.round)
  for (const { name } of candidates) {
    const path = resolve(runDir, name)
    let text: string
    try { text = readFileSync(path, 'utf8') } catch { continue }
    if (!text.startsWith(head) || !text.endsWith(`\n${CHECK_LOG_ERROR}${CHECK_LOG_PASSED}\n`)) continue
    const headerEnd = text.indexOf('\n\n', head.length - 1)
    const results = text.slice(head.length, headerEnd < 0 ? head.length : headerEnd).split('\n').find(line => line.startsWith(CHECK_LOG_RESULTS))
    return { path, ...(results ? { results: results.slice(CHECK_LOG_RESULTS.length) } : {}) }
  }
  return undefined
}

// A check log's `results:` line: the last lines near the end of the check's standard output that count results the way
// test runners print them. The two streams are read apart because the log holds one after the other, which would put
// a summary far from the end, and standard error is read only when no line of standard output holds a count at all, so
// a warning never stands in for a summary that sits further up. Lines a reporter prints for one test are left out by
// the marks they open with, since a test's title can hold a count; any other line that holds one can be quoted.
function resultLines(result: Pick<CheckRun, 'stdout' | 'stderr'>): string {
  const countLines = (output: string) => withoutTrailingNewlines(output.replace(ANSI_SEQUENCE, '')).split('\n')
    .map(line => line.trim().replace(/\s+/g, ' ')).map(line => RESULT_COUNT.test(line) && !ONE_TEST_LINE.test(line) ? line : undefined)
  const nearEnd = (lines: Array<string | undefined>) => lines.slice(-RESULT_TAIL_LINES).flatMap(line => line === undefined ? [] : [line.slice(0, RESULT_LINE_LIMIT)]).slice(-RESULT_LINES_SHOWN)
  const fromOutput = countLines(result.stdout)
  return nearEnd(fromOutput.some(line => line !== undefined) ? fromOutput : countLines(result.stderr)).join('; ')
}

function withoutTrailingNewlines(text: string): string {
  let end = text.length
  while (end > 0 && text[end - 1] === '\n') end -= 1
  return text.slice(0, end)
}

async function loggedCheckRun(runDir: string, run: Run, stage: Stage, entry: StageRun, check: Check, log: string, host: CheckHost): Promise<CheckRun> {
  const before = treeFingerprint(entry)
  const lock = await hostLockFor(runDir, run, stage, entry, check, host)
  let result: CheckRun
  try { result = await runCheck(runDir, run, stage, entry, check, host, lock) }
  finally { lock?.release() }
  if (entry.claim) delete entry.claim.checkPid
  save(runDir, run)
  const ignored = result.ignored.length ? `ignored watch-mode vitest: ${result.ignored.join(', ')}\n` : ''
  const heldOpen = result.outputHeldOpen ? 'output: still held open once the check\'s process group had ended or been killed; later output is not captured\n' : ''
  const leftover = result.leftover.length ? `left over: pids ${result.leftover.join(', ')} still ran in the check's process group at its deadline and were sent SIGKILL\n` : ''
  const counts = resultLines(result)
  const results = counts ? `${CHECK_LOG_RESULTS}${counts}\n` : ''
  writeFileSync(log, `${checkLogHead(check, entry, before)}started: ${result.startedAt}\nfinished: ${result.finishedAt}\n${results}${ignored}${heldOpen}${leftover}\n${result.stdout}\n${result.stderr}\n${CHECK_LOG_ERROR}${result.error?.message ?? CHECK_LOG_PASSED}\n`)
  if (before !== treeFingerprint(entry)) throw new WorktreeChanged(`Check "${check.name}" changed the source revision; evidence: ${log}`)
  return result
}

// The timeout starts at spawn, after any wait for the host lock, so it bounds run time only. Once the shell has exited or
// the timeout has killed its process group, the check settles and resolves within PROCESS_GROUP_EXIT_LIMIT_MS plus
// OUTPUT_DRAIN_GRACE_MS, whatever still holds its output open or stays in its group, so a held lock never outlives that.
function runCheck(runDir: string, run: Run, stage: Stage, entry: StageRun, check: Check, host: CheckHost, lock?: HostLock): Promise<CheckRun> {
  delete entry.checkWait
  const startedAt = new Date().toISOString()
  return new Promise<CheckRun>((done, reject) => {
    let failure: Error | null = null
    let exitStatus: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null }
    let endDeadline: number | undefined
    let leftover: number[] = []
    let isSettled = false
    let stdout = ''; let stderr = ''; let bytes = 0
    const child = spawn('bash', ['-lc', check.command], { cwd: entry.worktree, env: checkEnvironment(entry), detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    const group = process.platform === 'win32' ? undefined : child.pid
    const stop = () => {
      if (!child.pid) return
      try { killCheckProcesses(child.pid, group) }
      catch (error) { failure ??= error as Error }
    }
    const output = (chunk: string, error: boolean) => {
      bytes += Buffer.byteLength(chunk)
      if (bytes > CHECK_OUTPUT_LIMIT_BYTES) { failure ??= new Error('Check output exceeds 2 MiB'); stop(); return }
      if (error) stderr += chunk
      else stdout += chunk
    }
    const abandon = (error: unknown) => {
      stop()
      reject(error)
    }
    child.stdout.setEncoding('utf8').on('data', chunk => output(chunk, false))
    child.stderr.setEncoding('utf8').on('data', chunk => output(chunk, true))
    child.once('error', error => { failure = error })
    const settle = (code: number | null, signal: NodeJS.Signals | null, isOutputHeldOpen: boolean) => {
      if (isSettled) return
      isSettled = true
      clearTimeout(timer)
      stop()
      if (isOutputHeldOpen) { child.stdout.destroy(); child.stderr.destroy() }
      const result = { stdout, stderr, error: failure ?? (code === 0 ? null : new Error(`Check exited with ${signal ?? code}`)), environmentExit: failure === null && code === ENVIRONMENT_EXIT, outputHeldOpen: isOutputHeldOpen, startedAt, finishedAt: new Date().toISOString(), ignored: lock?.ignored ?? [] }
      const releaseDeadline = (endDeadline ?? Date.now() + PROCESS_GROUP_EXIT_LIMIT_MS) + OUTPUT_DRAIN_GRACE_MS
      runningAtDeadline(group, releaseDeadline).then(survivors => {
        const pids = [...new Set([...leftover, ...survivors])]
        if (pids.length) host.progress(`${stage.id}: check ${check.name} still had pids ${pids.join(', ')} running in process group ${group} at its deadline; they were sent SIGKILL${lock ? ' and the vitest lock was released' : ''} without waiting further`)
        done({ ...result, leftover: pids })
      }, abandon)
    }
    const settleByDeadline = () => {
      if (endDeadline !== undefined) return
      endDeadline = Date.now() + PROCESS_GROUP_EXIT_LIMIT_MS
      runningAtDeadline(group, endDeadline).then(async running => {
        leftover = running
        if (running.length) stop()
        await delay(OUTPUT_DRAIN_GRACE_MS)
        settle(exitStatus.code, exitStatus.signal, true)
      }).catch(abandon)
    }
    child.once('close', (code, signal) => settle(code, signal, false))
    child.once('exit', (code, signal) => { exitStatus = { code, signal }; settleByDeadline() })
    const timer = setTimeout(() => { failure = new Error(`Check timed out after ${check.timeoutSec}s`); stop(); settleByDeadline() }, check.timeoutSec * 1000)
    try {
      if (group !== undefined) lock?.recordProcessGroup(group, check.timeoutSec * 1000)
      if (entry.claim && child.pid) entry.claim.checkPid = child.pid
      save(runDir, run)
    } catch (error) { abandon(error) }
  })
}

// ESRCH means nothing is left to kill, and EPERM that nothing left can be signalled, as for a group of zombies on macOS.
function killCheckProcesses(pid: number, group: number | undefined): void {
  try { process.kill(group === undefined ? pid : -group, 'SIGKILL') }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ESRCH' && code !== 'EPERM') throw error
  }
}

// The processes of the check's group still running at `deadline`; none once the group has ended first.
async function runningAtDeadline(group: number | undefined, deadline: number): Promise<number[]> {
  if (group === undefined || await processGroupEnded(group, deadline, PROCESS_GROUP_POLL_MS)) return []
  return processGroupMembers(group).filter(member => !member.isZombie).map(member => member.pid)
}

// A failure to take the lock itself (an unwritable lock directory, no ps) is the environment's; one in recording the
// wait to the journal (a lost stage claim) is the stage's and stays as it is.
async function hostLockFor(runDir: string, run: Run, stage: Stage, entry: StageRun, check: Check, host: CheckHost): Promise<HostLock | undefined> {
  if (!needsHostLock(check, entry.worktree)) return undefined
  const recordWait = checkWaitRecorder(runDir, run, stage, entry, check, host)
  let recordingFailure: unknown
  const onWait = (wait: HostLockWait) => {
    try { recordWait(wait) }
    catch (error) { recordingFailure = error; throw error }
  }
  try {
    return await acquireHostLock({ runId: run.id, runDir: resolve(runDir), stage: stage.id, check: check.name, repository: run.repository }, onWait, host.hostLock)
  } catch (error) {
    if (error === recordingFailure) throw error
    throw new EnvironmentFailure(`Check ${check.name} cannot take the host's vitest lock: ${refusal(error)}`)
  }
}

// The journal shows the current wait; the event log gets one entry per wait, not one per poll.
function checkWaitRecorder(runDir: string, run: Run, stage: Stage, entry: StageRun, check: Check, host: CheckHost): (wait: HostLockWait) => void {
  let recordedSince: string | undefined
  return wait => {
    const checkWait = lockCheckWait(check.name, wait)
    if (wait.since !== recordedSince) {
      recordedSince = wait.since
      const reason = lockWaitReason(check.name, wait)
      run.events ??= []
      run.events.push({ kind: 'check-wait', wait: wait.reason, stage: stage.id, reason, at: wait.since })
      host.progress(`${stage.id}: ${reason}`)
    } else if (isDeepStrictEqual(entry.checkWait, checkWait)) return
    entry.checkWait = checkWait
    save(runDir, run)
  }
}

function lockCheckWait(check: string, wait: HostLockWait): CheckWait {
  return {
    check, reason: wait.reason, since: wait.since,
    ...(wait.holder ? { holder: { runId: wait.holder.runId, stage: wait.holder.stage, check: wait.holder.check, pid: wait.holder.pid, ...(wait.holder.pgid === undefined ? {} : { pgid: wait.holder.pgid }) } } : {}),
    ...(wait.foreign?.length ? { foreign: wait.foreign } : {}),
    ...(wait.ignored?.length ? { ignored: wait.ignored } : {}),
  }
}

function lockWaitReason(check: string, wait: HostLockWait): string {
  const ignored = wait.ignored?.length ? `; watch-mode vitest (pids ${wait.ignored.join(', ')}) is not waited for` : ''
  if (wait.holder) return `Check ${check} waits for the host's vitest lock, held by ${wait.holder.runId}/${wait.holder.stage} (check ${wait.holder.check}, pid ${wait.holder.pid}${wait.holder.pgid === undefined ? '' : `, process group ${wait.holder.pgid}`})`
  return `Check ${check} waits for foreign vitest runs (pids ${(wait.foreign ?? []).join(', ')})${ignored}`
}

async function environmentRetry(runDir: string, run: Run, stage: Stage, entry: StageRun, check: Check, attempt: number, host: CheckHost): Promise<void> {
  const waitMs = host.environmentRetryDelayMs?.(attempt) ?? environmentRetryDelayMs(attempt)
  const since = new Date().toISOString()
  const retryAt = new Date(Date.parse(since) + waitMs).toISOString()
  entry.checkWait = { check: check.name, reason: 'exit-75', since, attempts: attempt, limit: ENVIRONMENT_EXIT_ATTEMPTS, retryAt }
  const reason = `Check ${check.name} exited 75, so the environment, not the code, failed (${attempt} of ${ENVIRONMENT_EXIT_ATTEMPTS}); it runs again at ${retryAt}`
  run.events ??= []
  run.events.push({ kind: 'check-wait', wait: 'exit-75', stage: stage.id, reason, at: since })
  host.progress(`${stage.id}: ${reason}`)
  save(runDir, run)
  await delay(waitMs)
}

function clearCheckWait(runDir: string, run: Run, entry: StageRun): void {
  if (!entry.checkWait) return
  delete entry.checkWait
  save(runDir, run)
}

function outputTail(result: CheckRun): string {
  const output = `${result.stdout}\n${result.stderr}`.trim()
  return output ? output.slice(-500).replace(/\s+/g, ' ') : '(none)'
}

function treeFingerprint(entry: StageRun): string {
  return fingerprint(entry.worktree)
}

function assertControllerGit(entry: StageRun): void {
  if (git(entry.worktree, 'symbolic-ref', '--short', 'HEAD') !== entry.branch || (entry.workerHead && git(entry.worktree, 'rev-parse', 'HEAD') !== entry.workerHead)) throw new Error('Worker changed Git history or branch; only the controller may commit. Retain the work and inspect before recovery')
}

async function provisionStage(runDir: string, run: Run, stage: Stage, entry: StageRun, host: Pick<RunnerHost, 'provision'>): Promise<void> {
  assertControllerGit(entry)
  const before = treeFingerprint(entry)
  try {
    await host.provision(entry.worktree, run.repository, stage.files, pid => {
      if (entry.claim) { if (pid) entry.claim.checkPid = pid; else delete entry.claim.checkPid }
      save(runDir, run)
    })
  } catch (error) {
    throw new EnvironmentFailure(error instanceof Error ? error.message : String(error))
  } finally {
    if (treeFingerprint(entry) !== before) throw new WorktreeChanged('Environment setup changed tracked source or Git history; inspect before recovery')
  }
  delete entry.environmentBlocked
  delete entry.error
  save(runDir, run)
}

function refreshStageBase(runDir: string, run: Run, stage: Stage, entry: StageRun): void {
  assertControllerGit(entry)
  const target = git(run.worktree, 'rev-parse', 'HEAD')
  if (entry.base === target || entry.implementationDone || run.active[stage.id]) return
  assertOwned(stage, entry)
  const files = changedFiles(entry)
  if (files.length && git(entry.worktree, 'status', '--porcelain')) {
    stageChanges(entry.worktree, files)
    git(entry.worktree, 'commit', '-m', `checkpoint: retain ${stage.id} before dependency integration`)
    entry.checkpointHead = git(entry.worktree, 'rev-parse', 'HEAD')
    entry.workerHead = entry.checkpointHead
    save(runDir, run)
  }
  try { git(entry.worktree, 'rebase', '--onto', target, entry.base) }
  catch (error) {
    git(entry.worktree, 'rebase', '--abort')
    throw new Error(`Dependency integration for ${stage.id} conflicted; checkpoint retained: ${String(error)}`)
  }
  entry.base = target
  entry.checkpointHead = git(entry.worktree, 'rev-parse', 'HEAD')
  entry.workerHead = entry.checkpointHead
  entry.generation = (entry.generation ?? 0) + 1
  // Measured from before the rebase, the round's snapshot would show the dependency's changes as the round's own.
  delete entry.review.roundBase
  save(runDir, run)
}

const MAX_GRANTS_PER_GATE_FAILURE = 5
const MAX_GRANTS_PER_RUN = 50

/** A failing gate check named files the integration repair was granted under a new plan revision; no repair round was spent. */
class IntegrationFilesGranted extends DispatchPending {}

// Returns when the log names no unowned file. A grant ends the stage's pass before any repair round is counted, so the
// repair runs under the new revision; files it may not grant throw the question that blocks the gate.
function grantFilesTheGateNamed(runDir: string, run: Run, stage: Stage, entry: StageRun, failed: FailedCheck): void {
  const candidates = grantCandidates(readFileSync(failed.log, 'utf8'), entry.worktree, stage.files, planFileInRepository(run))
  if (!candidates.length) return
  const paths = candidates.map(candidate => candidate.path)
  const refused = grantRefusal(run, candidates)
  if (refused) throw new Error(grantQuestion(failed, paths, refused))
  const granted = recordIntegrationGrant(runDir, run, paths, failed)
  // The next repair edits under a wider contract, so a tree it leaves unchanged no longer proves the round was wasted.
  delete entry.failedTree
  throw new IntegrationFilesGranted(`Integration check "${failed.check.name}" named ${paths.join(', ')}, which no stage owned; plan revision ${granted} adds them to integration.files, and the integration repair runs under it`)
}

function grantRefusal(run: Run, candidates: readonly GrantCandidate[]): string | undefined {
  const others = candidates.filter(candidate => !candidate.isTestSupport).map(candidate => candidate.path)
  if (others.length) return `${others.join(', ')} ${others.length === 1 ? 'is not a test, fixture or helper file' : 'are not test, fixture or helper files'}, which only an amendment grants`
  if (candidates.length > MAX_GRANTS_PER_GATE_FAILURE) return `${candidates.length} files exceed the ${MAX_GRANTS_PER_GATE_FAILURE} that one gate failure may grant`
  const granted = grantedIntegrationFileCount(run.events)
  if (granted + candidates.length > MAX_GRANTS_PER_RUN) return `the run has already granted ${granted} of the ${MAX_GRANTS_PER_RUN} files it may grant itself`
  return undefined
}

function grantQuestion(failed: FailedCheck, paths: readonly string[], refused: string): string {
  return `Integration check "${failed.check.name}" failed naming files no stage owns: ${paths.join(', ')}; ${refused}. Should the integration repair edit them? To grant them, add them to integration.files in the plan and run \`downbeat.ts amend <run-dir> <plan.yaml>\` with the reason on stdin; evidence: ${failed.log}`
}

// The run's plan file as the integration worktree tracks it; a log naming it never widens what the repair may edit.
function planFileInRepository(run: Run): string[] {
  const path = relative(run.repository, existsSync(run.planPath) ? realpathSync(run.planPath) : run.planPath)
  return path && !path.startsWith('..') && !isAbsolute(path) ? [path.split(sep).join('/')] : []
}

// The pass's own copy of the run moves to the new revision too: the stage's later saves are refused unless its contract
// hash matches the journal's.
function recordIntegrationGrant(runDir: string, run: Run, files: string[], failed: FailedCheck): string {
  const release = acquireRunLock(runDir, 5000)
  try {
    const { run: current } = load(runDir)
    assertNotAbandoned(current)
    if (stagePlanHash(current, '_integration') !== stagePlanHash(run, '_integration') || current.stages._integration?.claim?.token !== run.stages._integration.claim?.token) throw new Error('Stage claim or plan revision changed before recording its outcome')
    const source = readFileSync(join(runDir, current.planRevision ?? 'plan.yaml'), 'utf8')
    let revised: string
    try { revised = grantedPlanSource(source, files) }
    catch (error) { throw new Error(grantQuestion(failed, files, `adding them to integration.files is refused: ${error instanceof Error ? error.message : String(error)}`)) }
    const previousHash = stagePlanHash(current, '_integration')
    const planHash = hash(revised)
    const log = keepGrantEvidence(failed.log, planHash)
    const reason = `Granted ${files.join(', ')} to the integration repair: check "${failed.check.name}" failed naming them (evidence: ${log}); integration contract ${previousHash.slice(0, 12)} → ${planHash.slice(0, 12)}, no repair round spent`
    const event = { kind: 'integration-files', stage: '_integration', files, check: failed.check.name, log, reason, at: new Date().toISOString(), previousHash, planHash }
    writeAtomicFile(join(runDir, `plan-revision-${planHash}.yaml`), revised)
    moveIntegrationRevision(current, planHash, event)
    save(runDir, current)
    moveIntegrationRevision(run, planHash, event)
    return planHash
  } finally { release() }
}

function grantedPlanSource(source: string, files: readonly string[]): string {
  const revised = withIntegrationFiles(source, files)
  const next = parsePlan(revised)
  assertExecutablePlan(next)
  assertModelPolicy(next, new Set(['_integration']))
  assertPlanWideSonnetScope(next)
  return revised
}

// The check re-runs on the next pass and rewrites its log, so the grant keeps the log that named the files.
function keepGrantEvidence(log: string, planHash: string): string {
  const kept = `${log.replace(/\.log$/, '')}-grant-${planHash.slice(0, 12)}.log`
  copyFileSync(log, kept)
  return kept
}

function moveIntegrationRevision(run: Run, planHash: string, event: NonNullable<Run['events']>[number]): void {
  run.planHash = planHash
  run.planRevision = `plan-revision-${planHash}.yaml`
  run.stages._integration.contractPlanHash = planHash
  run.events = [...run.events ?? [], event]
}

async function executeStage(runDir: string, run: Run, plan: Plan, stage: Stage, host: RunnerHost, reviewOnly = false): Promise<void> {
  const entry = stageRun(run, stage, plan)
  if (entry.status === 'merged') return
  if (entry.status === 'blocked' && !entry.environmentBlocked && !awaitingCommit(entry)) throw new Error(`Stage ${stage.id} is blocked: ${entry.error ?? entry.review.reason}`)
  if (entry.status === 'passed') return
  // The gate's first round has no implementer: the merged stages are its implementation. A gate reconciled in a repair
  // round still owes that round's repair, like any reconciled stage.
  if (reviewOnly && entry.status === 'pending' && entry.review.rounds === 0) { entry.implementationDone = true; entry.reviewBase = run.parentHead }
  refreshStageBase(runDir, run, stage, entry)
  if (!run.active[stage.id]) await provisionStage(runDir, run, stage, entry, host)
  entry.status = 'running'
  save(runDir, run)
  while (entry.review.status !== 'passed' || gapHuntDue(run, plan, stage, host)) {
    // The gate's panel passed: gap-hunt reviews that tree once, as the round's only reviewer.
    if (entry.review.status === 'passed') entry.review = { ...entry.review, status: 'review', reviewers: ['gap-hunt'] }
    if (entry.review.status === 'blocked') throw new Error(entry.review.reason)
    if (entry.review.status === 'repair') startRepair(runDir, run, stage, entry, host)
    if (!entry.implementationDone) {
      const choice = entry.review.rounds > 0 && stage.implementer.repair ? stage.implementer.repair : stage.implementer
      const receipt = await dispatch(runDir, run, stage, { role: 'implementer', model: choice.model, effort: choice.effort, ...(choice.modelReason ? { modelReason: choice.modelReason } : {}), mcp: stage.implementer.mcp ?? [], worktree: entry.worktree, prompt: brief(plan, stage, entry) }, host)
      assertOwned(stage, entry)
      const implementation = parseImplementation(receipt.result)
      if (!implementation.complete) throw new Error(`Implementer blocked: ${implementation.summary}`)
      entry.implementationDone = true
      save(runDir, run)
      await provisionStage(runDir, run, stage, entry, host)
    }
    if (entry.checksPassed && entry.checkedTree !== treeFingerprint(entry)) throw new Error('Worktree changed after successful checks')
    let failure: CheckFailure | undefined
    if (!entry.checksPassed) {
      const recorded = recordedHandInOutcome(runDir, stage, entry)
      failure = recorded ? recorded.failure : await checks(runDir, run, stage, entry, host)
      entry.checkError = failure?.error
    }
    assertOwned(stage, entry)
    if (entry.checkError) {
      if (failure?.failed && stage.id === '_integration' && entry.review.rounds < repairCap(run, stage.id)) grantFilesTheGateNamed(runDir, run, stage, entry, failure.failed)
      const tree = treeFingerprint(entry)
      // A repair that left the tree untouched cannot change the verdict; another round would only replay the same failure.
      if (entry.review.rounds > 0 && entry.failedTree === tree) throw new Error(`Repair round ${entry.review.rounds} changed nothing and the checks still fail: ${entry.checkError}. The check contract or environment needs a successor approach`)
      if (entry.review.rounds >= repairCap(run, stage.id)) throw new Error(entry.checkError)
      entry.failedTree = tree
      entry.review.rounds += 1
      // No reviewer has seen this round's edits, so the next one still measures from the last reviewed tree.
      if (entry.review.roundBase?.round === entry.review.rounds - 1) entry.review.roundBase.round = entry.review.rounds
      entry.implementationDone = false
      save(runDir, run)
      continue
    }
    delete entry.failedTree
    entry.checksPassed = true
    entry.checkedTree = treeFingerprint(entry)
    const reports = new Map<Owner, Review>()
    const receipts: Run['receipts'] = []
    // Journeys re-run after repairs. The gap-hunt round collects gap-hunt alone: the panel that just passed saw this tree,
    // and collecting its reused reports again would re-apply their resolutions to findings already closed.
    const huntRound = entry.review.reviewers.every(role => role === 'gap-hunt')
    if (stage.journeys?.length && !huntRound && !entry.review.reviewers.includes('user-experience')) entry.review.reviewers.push('user-experience')
    const round = roundDiff(run, stage, entry, host)
    // Like an unchanged tree under failing checks: re-reviewing the tree that raised the findings would only re-file them.
    // A generation begun since that review still re-reviews it: an amendment changed what is judged; a recovery costs one panel.
    if (round && typeof round !== 'string' && round.generation === (entry.generation ?? 0) && round.reviewed === round.tree) throw new Error(`Repair round ${entry.review.rounds} left the reviewed tree unchanged, so findings ${entry.review.open.map(finding => finding.id).join(', ')} stand without re-review. Amend the contract for a finding no owned file can close; otherwise revise the approach`)
    const gate = gateEvidence(runDir, stage, entry)
    for (const role of entry.review.reviewers) {
      const choice = role === 'correctness' || role === 'gap-hunt' ? plan.coreReviewer : stage.reviewers.find(reviewer => reviewer.role === role)
      if (!choice) throw new Error(`Missing reviewer configuration: ${role}`)
      const before = treeFingerprint(entry)
      const receipt = await dispatch(runDir, run, stage, {
        role, model: choice.model, effort: choice.effort, ...(choice.modelReason ? { modelReason: choice.modelReason } : {}),
        mcp: choice.mcp ?? [],
        worktree: entry.worktree,
        prompt: role === 'gap-hunt' ? gapHuntPrompt(run, plan, stage, entry, round, gate) : `${brief(plan, stage, entry, round, gate)}\nROLE: ${role}\nQUESTION: ${role === 'correctness' ? CORRECTNESS_QUESTION : `${SPECIALISTS[role]}\nFOCUS (the planner's pointer; answer the whole question): ${'reason' in choice ? choice.reason : ''}`}`,
      }, host)
      if (treeFingerprint(entry) !== before) throw new Error(`Reviewer ${role} modified the worktree`)
      const report = parseReview(receipt.result)
      validateJourneyReview(stage.journeys, role, report)
      reports.set(role, report)
      receipts.push(receipt)
    }
    entry.review = collectReviews(entry.review, reports, repairCap(run, stage.id, receipts))
    // collectReviews files every report, or none when one is incomplete.
    if ([...reports.values()].every(report => report.complete)) for (const receipt of receipts) receipt.filed = true
    save(runDir, run)
    if (entry.review.status === 'passed') continue
    if (entry.review.status === 'blocked') throw new Error(entry.review.reason)
    startRepair(runDir, run, stage, entry, host)
  }
  if (!entry.checksPassed || entry.checkedTree !== treeFingerprint(entry)) throw new Error('Worktree changed after successful checks')
  assertControllerGit(entry)
  assertOwned(stage, entry)
  const files = changedFiles(entry)
  if (files.length && git(entry.worktree, 'status', '--porcelain')) {
    const index = git(entry.worktree, 'write-tree')
    try {
      stageChanges(entry.worktree, files)
      git(entry.worktree, 'commit', '-m', `feat(${plan.name}): ${stage.title}`)
    } catch (error) {
      // Staging moves new files out of the untracked list, which changes the tree fingerprint; restoring the index
      // keeps the tree checks and review accepted, so the retry still matches it.
      git(entry.worktree, 'read-tree', index)
      throw new Error(`Committing stage ${stage.id}'s accepted work failed; correct the cause in its worktree and run again, which retries only the commit: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  entry.head = git(entry.worktree, 'rev-parse', 'HEAD')
  entry.workerHead = entry.head
  entry.status = 'passed'
  save(runDir, run)
}

/**
 * What the hand-in of the stage's current request recorded for the worktree as it is: a pass, when every check has a
 * passed log for that tree, or the failure the run saved. Undefined, and the checks run, for any other record or none.
 */
function recordedHandInOutcome(runDir: string, stage: Stage, entry: StageRun): { failure?: CheckFailure } | undefined {
  if (!entry.requestId) return undefined
  const record = readHandInRecord(join(runDir, 'requests', `${entry.requestId}.json`))
  if (record?.state !== 'passed' && record?.state !== 'failed') return undefined
  const tree = treeFingerprint(entry)
  if (record.tree !== tree) return undefined
  if (record.state === 'failed') return record.failure ? { failure: recordedFailure(stage, record.failure) } : undefined
  return gateEvidence(runDir, stage, { worktree: entry.worktree, checksPassed: true, checkedTree: tree }) === undefined ? undefined : {}
}

function recordedFailure(stage: Stage, failure: HandInFailure): CheckFailure {
  const check = failure.check === undefined ? undefined : stage.checks[failure.check]
  return check && failure.log ? { error: failure.error, failed: { check, log: failure.log } } : { error: failure.error }
}

function mergeStage(runDir: string, run: Run, stage: Stage, entry: StageRun): void {
  assertClean(run.worktree)
  if (!entry.head || git(entry.worktree, 'rev-parse', 'HEAD') !== entry.head) throw new Error(`Stage ${stage.id} changed after review`)
  git(run.worktree, 'merge', '--no-ff', '--no-edit', entry.head)
  entry.status = 'merged'
  save(runDir, run)
}

export async function advanceStage(runDir: string, id: string, host: RunnerHost, completedRequest?: string): Promise<Run> {
  for (;;) {
    try { return await advanceStageOnce(runDir, id, host, completedRequest) }
    catch (error) {
      // A worker's continuation is scoped to the contract revision a grant replaces, so only the controller's own pass
      // advances again under the new one. Every grant widens integration.files within the run's cap, so this ends.
      if (completedRequest !== undefined || !(error instanceof IntegrationFilesGranted)) throw error
      host.progress(`${id}: ${error.message}`)
    }
  }
}

async function advanceStageOnce(runDir: string, id: string, host: RunnerHost, completedRequest?: string): Promise<Run> {
  let run: Run
  let plan: Plan
  let stage: Stage
  const release = acquireRunLock(runDir, 5000)
  try {
    ;({ run, plan } = load(runDir))
    assertNotAbandoned(run)
    stage = id === '_integration' ? integrationStage(plan) : plan.stages.find(stage => stage.id === id)!
    if (!stage) throw new Error(`Unknown stage ${id}`)
    if (stagePrerequisites(plan, id).some(prerequisite => run.stages[prerequisite]?.status !== 'merged')) throw new Error('Stage prerequisites have not been integrated')
    const existing = run.stages[id]
    if (completedRequest && existing?.requestId !== completedRequest) throw new Error('Completion no longer owns the stage transition')
    if (existing && ['passed', 'merged'].includes(existing.status)) return run
    if (isUnsavedHandInHeld(runDir, run, id, existing)) throw new DispatchPending(`Stage ${id}'s implementer request is being handed in; wait for its result`)
    if (existing?.claim) {
      const liveness = stageClaimLiveness(runDir, stage, existing, existing.claim)
      // A worker still recorded against the stage, or an unresolved request occupying its
      // worktree, means the work itself is in doubt even though the controller is gone. That is
      // reconcileRun's job. Only a dead owner with nothing pending is released here.
      const workerPending = Boolean(run.active[id]) || pendingWorkerRequest(runDir, existing.worktree)
      if (liveness.alive || (workerPending && !isHandInClaim(runDir, existing))) throw new DispatchPending(`Stage ${id} has a durable controller claim; wait or reconcile its owner ${existing.claim.pid}`)
      if (workerPending) releaseClaim(run, id, staleHandInClaimReason(liveness.reason))
      else releaseClaim(run, id, `Stale controller claim released before dispatch: ${liveness.reason}. No worker was pending, so no work is in doubt.`)
    }
    if (exceedsConcurrency(runDir, run, id)) throw new DispatchPending('Downbeat concurrency budget is occupied; wait for existing work')
    const entry = stageRun(run, stage, plan)
    const pidStart = processStartTime(process.pid)
    entry.claim = { token: randomBytes(16).toString('hex'), pid: process.pid, ...(pidStart ? { pidStart } : {}) }
    save(runDir, run)
    stageWriters.set(run, { stage: id, token: entry.claim.token })
  } finally { release() }
  try {
    await executeStage(runDir, run, plan, stage, host, id === '_integration')
  } catch (error) {
    if (!(error instanceof DispatchPending)) {
      run.stages[id].status = 'blocked'
      run.stages[id].error = error instanceof Error ? error.message : String(error)
      if (error instanceof EnvironmentFailure) run.stages[id].environmentBlocked = true
      else delete run.stages[id].environmentBlocked
      run.status = 'blocked'
      run.error = run.stages[id].error
    }
    throw error
  } finally {
    delete run.stages[id].claim
    save(runDir, run)
    stageWriters.delete(run)
  }
  return status(runDir)
}

/**
 * What a hand-in's run of the stage's checks answers. `not applicable`: the request does not own a running hand-in of
 * its stage, so the result is saved without a check run. `not checked`, `returned`: nothing is saved and `error` goes
 * back to the session; `not checked` also answers a run that failed before it recorded a verdict. `passed`, `failed`,
 * `unchecked`: the run settled and the result is to be saved while the run still holds the stage claim; `releaseClaim`
 * gives the claim up once the save is done.
 */
export type HandInOutcome =
  | { outcome: 'not applicable' }
  | { outcome: 'not checked'; error: string }
  | { outcome: 'returned'; error: string }
  | { outcome: SettledHandInState; releaseClaim(): Promise<void> }

type SettledHandInState = 'passed' | 'failed' | 'unchecked'

const NOT_APPLICABLE: HandInOutcome = { outcome: 'not applicable' }
const HAND_IN_RUN_LOCK_LIMIT_MS = 60_000
const HAND_IN_RUN_LOCK_POLL_MS = 50
const STAGE_CLAIM_POLL_MS = 200
const CLAIM_RELEASE_RETRY_MS = 1000
const TREE_CHANGED_DURING_HAND_IN = 'The worktree changed while the hand-in ran the stage checks'
const ABANDONED_HERE = 'its run in this process never started, and the journal kept its claim'

// Claims of hand-in runs that never started in this process because the journal could not be written whole, nor put
// back; they name this live process, so nothing else shows them to be stale.
const abandonedHandInClaims = new Set<string>()

/** A hand-in run that holds its stage claim, with the record it wrote when it took it. */
interface ClaimedHandIn { runDir: string; run: Run; stage: Stage; entry: StageRun; requestPath: string; record: HandInRecord }

type HandInClaimStep =
  | { kind: 'answer'; outcome: HandInOutcome }
  | { kind: 'controller lives' }
  | { kind: 'own check group runs'; group: number; checkRun: HandInCheckRun }
  | { kind: 'claimed'; handIn: ClaimedHandIn }

/**
 * Runs the stage's checks on the worktree a hand-in of `result` hands in, before the result is saved: dependency setup,
 * the outside-worktree comparison and each CHECKS command once, stopping at the first that fails; an exit 75 is not run
 * again. The run holds the stage claim from before its record is written until the caller saved the result, so no pass
 * acts in between; a run that hands its result back gives the claim up before it answers. It never throws: a run saves
 * no result itself, so whatever stops it leaves nothing saved and is answered `not checked`.
 */
export async function runHandIn(requestPath: string, result: unknown, options: CheckRunOptions = {}): Promise<HandInOutcome> {
  try { return await handInRun(requestPath, result, options) }
  catch (error) { return { outcome: 'not checked', error: notCheckedError(refusal(error)) } }
}

async function handInRun(requestPath: string, result: unknown, options: CheckRunOptions): Promise<HandInOutcome> {
  const request = readRequest(requestPath)
  const scope = request.dispatch.controller
  if (!scope || !isHandInRequest(request)) return NOT_APPLICABLE
  const host = { provision: options.provision ?? defaultProvision, hostLock: options.hostLock, environmentRetryDelayMs: options.environmentRetryDelayMs, progress() {} }
  for (;;) {
    const runLock = await runLockWithin(scope.runDir, HAND_IN_RUN_LOCK_LIMIT_MS)
    if ('refusal' in runLock) return { outcome: 'not checked', error: notCheckedError(runLock.refusal) }
    let step: HandInClaimStep
    try { step = handInClaimStep(requestPath, request, result) }
    finally { runLock.release() }
    if (step.kind === 'answer') return step.outcome
    if (step.kind === 'controller lives') await waitedForStageClaim(scope.runDir, scope.stage)
    else if (step.kind === 'own check group runs') {
      const ended = await endedCheckGroup(step.group, step.checkRun)
      if (ended !== true) return { outcome: 'not checked', error: notCheckedError(`the check of this request's earlier run may still run: ${ended}`) }
    } else return await claimedHandInOutcome(step.handIn, host)
  }
}

/**
 * Waits, polling, while a live controller holds the stage's claim; returns whether it waited. Only the controller bounds
 * its checks with their timeouts, so a check group a dead controller left behind may never end and is not waited for.
 */
export async function waitedForStageClaim(runDir: string, stage: string): Promise<boolean> {
  let hasWaited = false
  while (isStageClaimControllerLive(runDir, stage)) {
    hasWaited = true
    await delay(STAGE_CLAIM_POLL_MS)
  }
  return hasWaited
}

function isStageClaimControllerLive(runDir: string, stage: string): boolean {
  const claim = status(runDir).stages[stage]?.claim
  return Boolean(claim && pidLiveness(claim.pid, claim.pidStart, 'Controller process').alive)
}

// Every way the run lock can stay out of reach is a refusal, so the caller's session always meets a NOTHING SAVED error.
async function runLockWithin(runDir: string, limitMs: number): Promise<{ release(): void } | { refusal: string }> {
  const deadline = Date.now() + limitMs
  for (;;) {
    try { return { release: acquireRunLock(runDir) } }
    catch (error) {
      if (!isRunLockBusy(runDir, error) || Date.now() >= deadline) return { refusal: refusal(error) }
      await delay(HAND_IN_RUN_LOCK_POLL_MS)
    }
  }
}

/**
 * Whether `error`, thrown by acquireRunLock, reports a run lock another process holds. acquireRunLock reports a lock
 * another process holds, or one whose holder has not yet written its pid, with an error that carries no system error
 * code. When the holder lets go between acquireRunLock's failed create and its read of the holder's pid, that read fails
 * with ENOENT while the run directory is still there.
 */
export function isRunLockBusy(runDir: string, error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (!('code' in error)) return true
  return error.code === 'ENOENT' && existsSync(runDir)
}

// Called under the run lock. Judges the stage's claim, then takes it for this run and writes the record that names it.
function handInClaimStep(requestPath: string, request: Request, result: unknown): HandInClaimStep {
  const scope = request.dispatch.controller
  if (!scope) return { kind: 'answer', outcome: NOT_APPLICABLE }
  const { run, plan } = load(scope.runDir)
  const entry = Object.hasOwn(run.stages, scope.stage) ? run.stages[scope.stage] : undefined
  const stage = plan.stages.find(candidate => candidate.id === scope.stage)
  if (!entry || !stage || run.status === 'abandoned' || !isCurrentHandIn(requestPath, request, run, entry)) return { kind: 'answer', outcome: NOT_APPLICABLE }
  const earlier = readHandInRecord(requestPath)
  let released: string | undefined
  if (entry.claim) {
    const isAbandonedHere = entry.claim.pid === process.pid && abandonedHandInClaims.has(entry.claim.token)
    if (!isAbandonedHere && pidLiveness(entry.claim.pid, entry.claim.pidStart, 'Controller process').alive) return { kind: 'controller lives' }
    if (earlier?.owner.token !== entry.claim.token) return { kind: 'answer', outcome: NOT_APPLICABLE }
    const checkRun = handInCheckRunOf(stage, entry.worktree, requestPath)
    const liveness: ClaimLiveness = isAbandonedHere ? { alive: false, reason: ABANDONED_HERE } : handInClaimLiveness(entry.claim, checkRun)
    if (liveness.alive && entry.claim.checkPid !== undefined) return { kind: 'own check group runs', group: entry.claim.checkPid, checkRun }
    if (isAbandonedHere) released = entry.claim.token
    releaseClaim(run, scope.stage, staleHandInClaimReason(liveness.reason))
  }
  const tree = treeFingerprint(entry)
  const pidStart = processStartTime(process.pid)
  const owner = { token: randomBytes(16).toString('hex'), pid: process.pid, ...(pidStart ? { pidStart } : {}) }
  const settled = earlier && isSettledUnsaved(earlier, tree, result) ? earlier : undefined
  const record: HandInRecord = settled ? { ...settled, owner } : { version: 1, owner, tree, result, state: 'running', returned: earlier?.returned ?? [] }
  writeHandInRecord(requestPath, record)
  entry.claim = { ...owner }
  try {
    save(scope.runDir, run)
    if (released !== undefined) abandonedHandInClaims.delete(released)
  } catch (error) {
    // run.json is written before report.md, so a failed save may have recorded the claim of a run that never starts;
    // saving again without it takes it back off even while report.md still cannot be written.
    delete entry.claim
    try { save(scope.runDir, run) } catch { abandonedHandInClaims.add(owner.token) }
    throw error
  }
  stageWriters.set(run, { stage: scope.stage, token: owner.token })
  return { kind: 'claimed', handIn: { runDir: scope.runDir, run, stage, entry, requestPath, record } }
}

function isCurrentHandIn(requestPath: string, request: Request, run: Run, entry: StageRun): boolean {
  const scope = request.dispatch.controller
  if (!scope || entry.requestId !== request.id || entry.status !== 'running' || run.active[scope.stage] !== 'implementer') return false
  if (stagePlanHash(run, scope.stage) !== scope.planHash || (entry.generation ?? 0) !== scope.generation || entry.review.rounds !== scope.round) return false
  return !existsSync(`${requestPath}.complete`) && !existsSync(`${requestPath}.cancelled`)
}

// A run that settled on this tree and result, whose save never happened, is answered again without a run.
function isSettledUnsaved(record: HandInRecord, tree: string, result: unknown): boolean {
  return isSettledState(record.state) && record.tree === tree && isDeepStrictEqual(record.result, result)
}

function isSettledState(state: HandInRecord['state']): state is SettledHandInState {
  return state === 'passed' || state === 'failed' || state === 'unchecked'
}

/**
 * Kills the process group of a dead hand-in run's check, as a check's timeout kills it, and waits at most
 * PROCESS_GROUP_EXIT_LIMIT_MS for it to end; returns true once the group no longer runs that check, and otherwise why it
 * may. The process table is read again right before the signal; a group that by then runs anything else is left
 * running, and so is one the process table cannot show.
 */
export async function endedCheckGroup(group: number, checkRun: HandInCheckRun): Promise<true | string> {
  const judgment = checkGroupJudgment(group, checkRun)
  if (judgment === 'other') return true
  if (judgment === 'unknown') return `ps could not list the processes that would show whether process group ${group} still runs the check, so it was not signalled`
  killCheckProcesses(group, group)
  if (await processGroupEnded(group, Date.now() + PROCESS_GROUP_EXIT_LIMIT_MS, PROCESS_GROUP_POLL_MS)) return true
  return `the check process group ${group} still runs ${PROCESS_GROUP_EXIT_LIMIT_MS} ms after it was killed`
}

/** The hand-in run of request `requestPath` on stage `stageId` of the run's plan, as its check process group is known by. */
export function handInCheckRun(runDir: string, stageId: string, worktree: string, requestPath: string): HandInCheckRun {
  const stage = load(runDir).plan.stages.find(candidate => candidate.id === stageId)
  return handInCheckRunOf(stage ?? { checks: [] }, worktree, requestPath)
}

function handInCheckRunOf(stage: Pick<Stage, 'checks'>, worktree: string, requestPath: string): HandInCheckRun {
  return { requestPath, worktree, commands: stage.checks.map(check => check.command) }
}

async function claimedHandInOutcome(handIn: ClaimedHandIn, host: CheckHost & Pick<RunnerHost, 'provision'>): Promise<HandInOutcome> {
  const { state } = handIn.record
  if (isSettledState(state)) return { outcome: state, releaseClaim: () => releaseHandInClaim(handIn) }
  let settled: SettledHandIn
  try {
    settled = settledHandIn(handIn, await handInVerdict(handIn, host))
    writeHandInRecord(handIn.requestPath, settled.record)
  } catch (error) {
    await releaseHandInClaim(handIn)
    return { outcome: 'not checked', error: verdictNotRecordedError(refusal(error)) }
  }
  if (settled.state === 'returned') {
    await releaseHandInClaim(handIn)
    return { outcome: 'returned', error: settled.error }
  }
  return { outcome: settled.state, releaseClaim: () => releaseHandInClaim(handIn) }
}

type HandInVerdict =
  | { kind: 'passed' }
  | { kind: 'failed'; failure: CheckFailure; index?: number }
  | { kind: 'tree changed'; error: string }
  | { kind: 'unchecked'; error: string; environment: boolean }

async function handInVerdict({ runDir, run, stage, entry }: ClaimedHandIn, host: CheckHost & Pick<RunnerHost, 'provision'>): Promise<HandInVerdict> {
  try {
    await provisionStage(runDir, run, stage, entry, host)
    const outside = outsideWorktreeFailure(runDir, run, stage, entry, host)
    if (outside) return { kind: 'failed', failure: { error: outside } }
    for (const [index, check] of stage.checks.entries()) {
      const log = checkLogPath(runDir, stage, entry, index)
      const result = await loggedCheckRun(runDir, run, stage, entry, check, log, host)
      if (result.environmentExit) return { kind: 'unchecked', error: `Check ${check.name} reported an environment failure; last output: ${outputTail(result)}; evidence: ${log}`, environment: true }
      if (result.error) return { kind: 'failed', failure: failedCheck(check, log), index }
    }
    return { kind: 'passed' }
  } catch (error) {
    if (error instanceof WorktreeChanged) return { kind: 'tree changed', error: error.message }
    return { kind: 'unchecked', error: error instanceof Error ? error.message : String(error), environment: error instanceof EnvironmentFailure }
  } finally { clearCheckWait(runDir, run, entry) }
}

type SettledHandIn = { state: 'returned'; record: HandInRecord; error: string } | { state: SettledHandInState; record: HandInRecord }

// A run is handed back only while its request has returns left and its session can still call complete; otherwise,
// and for a failure that names no command or a repair round's unchanged failed tree, it is saved as the stage loop's
// checks would have found it.
function settledHandIn({ record, entry, requestPath }: ClaimedHandIn, verdict: HandInVerdict): SettledHandIn {
  const returns = record.returned.length
  const isHandedBack = returns < HAND_IN_RETURNS && !isSessionGone(requestPath)
  const at = new Date().toISOString()
  if (verdict.kind === 'tree changed' || treeFingerprint(entry) !== record.tree) {
    if (!isHandedBack) return savedHandIn(record, 'unchecked', { error: verdict.kind === 'tree changed' ? verdict.error : TREE_CHANGED_DURING_HAND_IN })
    return returnedHandIn(record, { at, tree: record.tree, reason: 'changed' }, worktreeChangedError(returns + 1))
  }
  if (verdict.kind === 'passed') return savedHandIn(record, 'passed')
  if (verdict.kind === 'unchecked') return savedHandIn(record, 'unchecked', { error: verdict.error, ...(verdict.environment ? { environment: true } : {}) })
  const { failed } = verdict.failure
  const isRepairUnchanged = entry.review.rounds > 0 && record.tree === entry.failedTree
  if (!failed || verdict.index === undefined || !isHandedBack || isRepairUnchanged) return savedHandIn(record, 'failed', { error: verdict.failure.error, ...(failed && verdict.index !== undefined ? { check: verdict.index, log: failed.log } : {}) })
  const check = keptFailingCheck(failed, returns + 1)
  return returnedHandIn(record, { at, tree: record.tree, reason: 'failed', check }, checkFailedError(check, returns + 1))
}

function savedHandIn(record: HandInRecord, state: SettledHandInState, failure?: HandInFailure): SettledHandIn {
  return { state, record: { ...withoutFailure(record), state, ...(failure ? { failure } : {}) } }
}

function returnedHandIn(record: HandInRecord, entry: HandInReturn, error: string): SettledHandIn {
  return { state: 'returned', error, record: { ...withoutFailure(record), state: 'returned', returned: [...record.returned, entry] } }
}

function withoutFailure(record: HandInRecord): HandInRecord {
  const copy = { ...record }
  delete copy.failure
  return copy
}

// The round's log is rewritten by the next run, so a run handed back keeps its own copy, under a name no log reader takes
// for a check log.
function keptFailingCheck({ check, log }: FailedCheck, returnNumber: number): ReturnedCheck {
  const kept = `${log}.returned-${returnNumber}`
  copyFileSync(log, kept)
  const results = checkLogResultsLine(readFileSync(kept, 'utf8'))
  return { name: check.name, command: check.command, log: kept, ...(results ? { results } : {}) }
}

function checkLogResultsLine(text: string): string | undefined {
  const headerEnd = text.indexOf('\n\n')
  return text.slice(0, headerEnd < 0 ? text.length : headerEnd).split('\n').find(line => line.startsWith(CHECK_LOG_RESULTS))
}

// Retried every second while the journal's claim still carries the run's token, so a held run lock or a full disk
// never leaves the stage claimed by a run that has ended.
async function releaseHandInClaim({ runDir, run, stage, entry }: ClaimedHandIn): Promise<void> {
  const token = entry.claim?.token
  delete entry.claim
  delete entry.checkWait
  try {
    for (;;) {
      try {
        save(runDir, run)
        return
      } catch (error) {
        if (token === undefined || !mayStillHoldClaim(runDir, stage.id, token)) return
        process.stderr.write(`downbeat: stage ${stage.id}: the hand-in's claim is not released yet; retrying: ${refusal(error)}\n`)
        await delay(CLAIM_RELEASE_RETRY_MS)
      }
    }
  } finally { stageWriters.delete(run) }
}

// A journal that cannot be read may still hold the claim, so the release is tried again.
function mayStillHoldClaim(runDir: string, stage: string, token: string): boolean {
  try { return parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8')).stages[stage]?.claim?.token === token }
  catch { return true }
}

// While a live process holds the hand-in lock of the stage's implementer request, that process may save its result at
// any moment, so no pass releases the stage's claim or dispatches the request until the result is saved or the lock is
// let go.
function isUnsavedHandInHeld(runDir: string, run: Run, id: string, entry: StageRun | undefined): boolean {
  if (!entry?.requestId || run.active[id] !== 'implementer') return false
  const requestPath = join(runDir, 'requests', `${entry.requestId}.json`)
  return !existsSync(`${requestPath}.complete`) && hasLiveHandInHolder(requestPath)
}

// A hand-in run's claim names the process group of its check by a number that may since have come to name another group,
// so every reader of a stage claim, the ones that release it and the ones that only wait or refuse, judges it this way.
function stageClaimLiveness(runDir: string, stage: Pick<Stage, 'checks'> | undefined, entry: StageRun, claim: ControllerClaim): ClaimLiveness {
  if (!stage || !entry.requestId || !isHandInClaim(runDir, entry)) return claimLiveness(claim)
  return handInClaimLiveness(claim, handInCheckRunOf(stage, entry.worktree, join(runDir, 'requests', `${entry.requestId}.json`)))
}

// A hand-in run takes its claim with the token it writes as its record's owner, so the claim of a run whose owner died
// is told apart from a controller's: the worker stays pending, and the record says what the pass does next.
function isHandInClaim(runDir: string, entry: StageRun): boolean {
  if (!entry.requestId || !entry.claim) return false
  return readHandInRecord(join(runDir, 'requests', `${entry.requestId}.json`))?.owner.token === entry.claim.token
}

/** The stages that must have merged before `id` starts: its own dependencies, or every plan stage for the gate. */
function stagePrerequisites(plan: Plan, id: string): string[] {
  if (id === '_integration') return plan.stages.map(stage => stage.id)
  return plan.stages.find(stage => stage.id === id)?.dependsOn ?? []
}

function stageContract(plan: Plan, id: string): Stage | undefined {
  return id === '_integration' ? integrationStage(plan) : plan.stages.find(stage => stage.id === id)
}

/** The stages a pass advances: each running stage, and every stage a controller claims. */
function lifecycleStages(run: Run): string[] {
  return Object.entries(run.stages).filter(([, entry]) => entry.status === 'running' || entry.claim).map(([id]) => id)
}

/**
 * The worktrees holding the run's concurrency slots: running stages, controller claims, and started workers without an
 * outcome, which a blocked stage keeps until it is reconciled.
 */
function occupiedSlots(runDir: string, run: Run): Set<string> {
  const occupied = occupiedWorktrees(runDir, run)
  for (const entry of Object.values(run.stages)) if (entry.status === 'running') occupied.add(entry.worktree)
  return occupied
}

/**
 * Whether advancing the stage would exceed the run's concurrency. A stage that starts needs a slot beside every occupied
 * one; a running stage already holds its own, so only workers and claims count against it.
 */
function exceedsConcurrency(runDir: string, run: Run, id: string): boolean {
  const existing = run.stages[id]
  const occupied = existing?.status === 'running' ? occupiedWorktrees(runDir, run) : occupiedSlots(runDir, run)
  occupied.add(existing?.worktree ?? id)
  return occupied.size > (run.concurrency ?? 2)
}

// Only its environment or the controller's own commit of accepted work stopped it, so a pass retries it.
function isRetriedBlock(entry: StageRun): boolean {
  return entry.status === 'blocked' && (Boolean(entry.environmentBlocked) || awaitingCommit(entry))
}

function stageProgress(entry: StageRun | undefined): StageProgress {
  if (!entry) return 'pending'
  if (entry.claim && !['passed', 'merged', 'blocked'].includes(entry.status)) return 'running'
  return entry.status
}

interface StageSchedule {
  /** Stages holding a lifecycle, which a pass advances. */
  advance: string[]
  /** Within the free slots: blocked stages a pass retries, then ready stages by readyStages' order, then the gate once every stage merged. */
  start: string[]
  waiting: WaitingStage[]
}

function stageSchedule(runDir: string, run: Run, plan: Plan, concurrency = run.concurrency ?? 2): StageSchedule {
  const advance = lifecycleStages(run)
  const slots = Math.max(0, concurrency - occupiedSlots(runDir, run).size)
  const retried = Object.keys(run.stages).filter(id => isRetriedBlock(run.stages[id])).slice(0, slots)
  const progress = Object.fromEntries(plan.stages.map(stage => [stage.id, stageProgress(run.stages[stage.id])]))
  const readiness = readyStages(plan.stages, progress, slots - retried.length, new Set(retried))
  const start = [...retried, ...readiness.start]
  const waiting = [...readiness.waiting]
  if (plan.stages.length > 1 && stageProgress(run.stages._integration) === 'pending') {
    if (plan.stages.every(stage => run.stages[stage.id]?.status === 'merged') && start.length < slots) start.push('_integration')
    else waiting.push({ stage: '_integration', reason: 'waits for every stage to merge' })
  }
  return { advance, start, waiting }
}

/** Why each stage that has not started waits, as a controller pass would schedule the run now. */
export function waitingStages(runDir: string): WaitingStage[] {
  const { run, plan } = load(runDir)
  return isFinishedRun(run.status) ? [] : stageSchedule(runDir, run, plan).waiting
}

/**
 * Merges every passed stage whose own dependencies have merged, in dependency order, so a stage merges in the same pass
 * as the dependency it waited for. A passed stage still claimed is between its controller's last two saves, the second
 * of which rewrites the stage's whole journal slice, so it is left for a later pass and returned; a dead controller's
 * claim is released first, since the stage has passed.
 */
function mergeReadyStages(runDir: string, run: Run, plan: Plan): string[] {
  const order = plan.stages.length > 1 ? [...dependencyOrder(plan.stages), '_integration'] : dependencyOrder(plan.stages)
  const deferred: string[] = []
  for (const id of order) {
    const entry = Object.hasOwn(run.stages, id) ? run.stages[id] : undefined
    const stage = stageContract(plan, id)
    if (!stage || entry?.status !== 'passed' || stagePrerequisites(plan, id).some(prerequisite => run.stages[prerequisite]?.status !== 'merged')) continue
    if (entry.claim) {
      const liveness = stageClaimLiveness(runDir, stage, entry, entry.claim)
      if (liveness.alive) { deferred.push(id); continue }
      releaseClaim(run, id, `Stale controller claim released before merge: ${liveness.reason}. The stage had passed, so no work is in doubt.`)
    }
    mergeStage(runDir, run, stage, entry)
  }
  return deferred
}

/** What one controller pass has seen of the stages it advanced; it advances each at most once. */
interface StagePass {
  advanced: Set<string>
  /** Stages waiting on a worker, a controller claim or a slot. */
  pending: Set<string>
  failures: Map<string, unknown>
}

async function advanceInPass(runDir: string, id: string, host: RunnerHost, pass: StagePass): Promise<void> {
  pass.advanced.add(id)
  try { await advanceStage(runDir, id, host) }
  catch (error) {
    if (error instanceof DispatchPending) pass.pending.add(id)
    else pass.failures.set(id, error)
  }
}

// A failure that left its stage unblocked, such as a journal the pass cannot trust, ends the pass instead of the stage.
function nextStages(runDir: string, pass: StagePass, concurrency: number): string[] {
  const release = acquireRunLock(runDir, 5000)
  try {
    const { run, plan } = load(runDir)
    assertNotAbandoned(run)
    for (const [id, error] of pass.failures) if (run.stages[id]?.status !== 'blocked') throw error
    for (const id of mergeReadyStages(runDir, run, plan)) pass.pending.add(id)
    const schedule = stageSchedule(runDir, run, plan, concurrency)
    return [...schedule.advance, ...schedule.start].filter(id => !pass.advanced.has(id))
  } finally { release() }
}

/**
 * Merges each passed stage once its own dependencies have merged, advances the stages holding a lifecycle and starts
 * ready ones within the free slots, again whenever a stage this pass advanced settles. Throws DispatchPending while a
 * lifecycle still waits, and the blocking error once nothing else can move; returns once every stage has merged.
 */
async function executeStages(runDir: string, host: RunnerHost): Promise<void> {
  const pass: StagePass = { advanced: new Set(), pending: new Set(), failures: new Map() }
  const concurrency = host.transport.concurrency ?? 2
  const inProgress = new Map<string, Promise<void>>()
  let fatal: { error: unknown } | undefined
  for (;;) {
    if (!fatal) {
      try {
        for (const id of nextStages(runDir, pass, concurrency)) inProgress.set(id, advanceInPass(runDir, id, host, pass).finally(() => inProgress.delete(id)))
      } catch (error) { fatal = { error } }
    }
    if (!inProgress.size) break
    await Promise.race(inProgress.values())
  }
  if (fatal) throw fatal.error
  settlePass(runDir, pass)
}

// A request the quota gate held counts as pending work, so a run stays waiting for the reset. Only a pass where no stage
// can still move reports the blocking error, and the controller output attaches any stop beside it.
function settlePass(runDir: string, pass: StagePass): void {
  const { run, plan } = load(runDir)
  if (isRunIntegrated(run, plan)) return
  const isMoving = pass.pending.size > 0 || lifecycleStages(run).some(id => !pass.advanced.has(id))
  if (isMoving) throw new DispatchPending('Stages wait for workers, controller claims, slots or the quota reset')
  throw new Error(blockingError(runDir, run, plan, pass))
}

function isRunIntegrated(run: Run, plan: Plan): boolean {
  const ids = plan.stages.map(stage => stage.id)
  return [...ids, ...(ids.length > 1 ? ['_integration'] : [])].every(id => run.stages[id]?.status === 'merged')
}

function blockingError(runDir: string, run: Run, plan: Plan, pass: StagePass): string {
  const [failure] = pass.failures.values()
  if (failure !== undefined) return failure instanceof Error ? failure.message : String(failure)
  const blocked = Object.values(run.stages).find(entry => entry.status === 'blocked')
  if (blocked) return blocked.error ?? blocked.review.reason
  return `No stage can start: ${stageSchedule(runDir, run, plan).waiting.map(({ stage, reason }) => `${stage} ${reason}`).join('; ')}`
}

/** Whether a pass over a blocked run would merge, advance, retry or start any stage. */
function canAnyStageMove(runDir: string, run: Run, plan: Plan): boolean {
  const schedule = stageSchedule(runDir, run, plan)
  const isMergeable = (id: string) => run.stages[id]?.status === 'passed' && stagePrerequisites(plan, id).every(prerequisite => run.stages[prerequisite]?.status === 'merged')
  return schedule.advance.length > 0 || schedule.start.length > 0 || Object.keys(run.stages).some(isMergeable)
}

export function status(runDir: string): Run { return load(runDir).run }

/** Thrown for a run that grants an MCP server the configuration does not; its message names how to finish or abandon the run. */
export class RunGrantRefusal extends Error {}

/**
 * The configuration of every MCP server `run` grants, from `mcp`: each role of its plan snapshot, then each recorded
 * request's dispatch, whose id hashes its grants, so none can be dropped. A run that grants none reads no configuration.
 * `runningPluginRoot` is the downbeat install making this call; the refusal's guidance depends on whether it prepared the run.
 * @throws RunGrantRefusal when `mcp` does not grant one of them.
 * @throws Error naming a request file that cannot be read.
 */
export function runMcpServers(runDir: string, run: Run, mcp: McpConfiguration, runningPluginRoot: string): Record<string, McpServerConfig> {
  try { return grantedMcpServers(runMcpGrants(runDir, run), mcp) }
  catch (error) {
    if (error instanceof McpGrantRefusal) throw new RunGrantRefusal(runGrantRecovery(runDir, run, error.refused, runningPluginRoot))
    throw error
  }
}

/** The `mcp` block of the configuration a pass over `run` reads: the plugin's layer, the profile's and the repository's. */
export function configuredRunMcp(run: Pick<Run, 'repository' | 'planPath'>, pluginRoot: string, profileDir: string): RuntimeConfig['mcp'] {
  const scriptDir = join(pluginRoot, 'scripts')
  return loadConfig(defaultConfigLayers({ plan: run.planPath, configs: [], profileDir }, run.repository, scriptDir), profileDir, scriptDir).mcp
}

function runMcpGrants(runDir: string, run: Run): McpGrant[] {
  const plan = parsePlan(readFileSync(join(runDir, run.planRevision ?? 'plan.yaml'), 'utf8'))
  const requested = recordedRequests(runDir).flatMap(request => requestMcpGrants(request.id, request.dispatch))
  return [...planMcpGrants(plan), ...requested]
}

function recordedRequests(runDir: string): Request[] {
  const directory = join(runDir, 'requests')
  if (!existsSync(directory)) return []
  return readdirSync(directory).filter(name => name.endsWith('.json')).sort().map(name => {
    const path = join(directory, name)
    try { return readRequest(path) }
    catch (error) { throw new Error(`Request ${path} cannot be read, so the MCP servers it grants are unknown: ${error instanceof Error ? error.message : String(error)}`) }
  })
}

const GRANT_ABANDON_REASON = 'This configuration no longer grants an MCP server the run was written with'

function runGrantRecovery(runDir: string, run: Run, refused: readonly McpGrant[], runningPluginRoot: string): string {
  const isSingle = refused.length === 1
  const refusal = `Run ${run.id} grants ${isSingle ? 'MCP server' : 'MCP servers'} ${describeGrants(refused)}, which this configuration does not grant: an omitted or empty mcp grants no server, and a named server needs an mcp.grantable entry and a catalog entry.`
  return `${refusal} ${grantRecoveryGuidance(runDir, run, isSingle, runningPluginRoot)}`
}

function grantRecoveryGuidance(runDir: string, run: Run, isSingle: boolean, runningPluginRoot: string): string {
  if (run.status === 'merged') return 'It has already merged, so nothing further is needed.'
  if (run.status === 'awaiting-merge') return `Its work is finished and merging starts no worker, so \`downbeat.ts merge ${runDir}\` still merges it.`
  const grant = isSingle ? 'that grant' : 'those grants'
  const serverPronoun = isSingle ? 'it' : 'them'
  const abandon = `\`printf '%s' '${GRANT_ABANDON_REASON}' | downbeat.ts abandon ${runDir}\``
  return `Its requests and briefs were written with ${grant}, so it cannot continue without ${serverPronoun}. Finish it ${grantFinishingOption(run, serverPronoun, runningPluginRoot)}, or abandon it with ${abandon} and prepare its plan again without ${grant}.`
}

function grantFinishingOption(run: Run, serverPronoun: string, runningPluginRoot: string): string {
  if (!run.pluginRoot) return 'on the downbeat install that prepared it'
  if (run.pluginRoot !== realpathSync(runningPluginRoot)) return `on the downbeat install that prepared it (${run.pluginRoot})`
  return `once this configuration grants ${serverPronoun} again, with an mcp.grantable entry and a catalog entry, or on a downbeat install that still grants ${serverPronoun}`
}

// A parent checkpoint changes no stage or receipt; it only records which path handled the settled boundary.
export function recordCheckpoint(runDir: string, checkpoint: { mode: CheckpointMode; reason: string; at?: string }): Run {
  const release = acquireRunLock(runDir, 5000)
  try {
    const { run } = load(runDir)
    run.events ??= []
    run.events.push({ kind: 'checkpoint', mode: checkpoint.mode, reason: checkpoint.reason, at: checkpoint.at ?? new Date().toISOString() })
    save(runDir, run)
    return run
  } finally { release() }
}

function mergeLocked(runDir: string, profileDir?: string): Run {
  const { run, plan } = load(runDir)
  assertNotAbandoned(run)
  if (run.status !== 'awaiting-merge' || plan.stages.some(stage => run.stages[stage.id]?.status !== 'merged')) throw new Error('Run has not passed every stage')
  assertClean(run.repository)
  assertClean(run.worktree)
  if (git(run.worktree, 'rev-parse', 'HEAD') !== run.integratedHead) throw new Error('Plan branch changed after integration review')
  if (git(run.repository, 'symbolic-ref', '--short', 'HEAD') !== run.parentBranch || git(run.repository, 'rev-parse', 'HEAD') !== run.parentHead) throw new Error('Parent branch moved; integration must be reviewed against its new revision')
  attachWorkerEvidence(runDir, run, profileDir)
  git(run.repository, 'merge', '--no-ff', '--no-edit', run.branch)
  run.status = 'merged'
  save(runDir, run)
  // The merge is the deliverable and is already recorded; a removal Git refuses is reported, never a failed merge.
  const targets = [...Object.values(run.stages), run].map(({ worktree, branch }) => ({ worktree, branch }))
  run.released = releaseTargets(run.repository, run.worktreeHome ?? run.repository, run.id, targets, run.released)
  save(runDir, run)
  return run
}

interface ReleaseTarget { worktree: string; branch?: string }

function unfinishedJournal(checkout: string): string | undefined {
  const base = join(checkout, '.downbeat', 'runs')
  for (const name of existsSync(base) ? readdirSync(base) : []) {
    const path = join(base, name, 'run.json')
    if (!existsSync(path)) continue
    // An unreadable journal is not evidence that its run finished.
    try { if (!isFinishedRun(JSON.parse(readFileSync(path, 'utf8')).status)) return path } catch { return path }
  }
}
type Released = NonNullable<Run['released']>

function refusal(error: unknown): string {
  const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr).trim() : ''
  return (stderr || (error instanceof Error ? error.message : String(error))).split('\n').pop()!
}

// A full checkout per stage is the most expensive thing a run leaves behind, so a finished run gives them back.
// Nothing here can lose work: a worktree goes only if Git agrees it is clean (no `--force`), and a branch goes only
// once a branch outside this run contains its commits. `branch -d` cannot express that test -- it compares against
// whatever the calling checkout has at HEAD, which a later sweep does not control -- so containment is checked
// here and the deletion itself is unconditional.
function releaseTargets(repository: string, home: string, id: string, targets: ReleaseTarget[], prior?: Released): Released {
  const root = runWorktreeRoot(home, id)
  const removed = new Set(prior?.removed)
  const retained: Released['retained'] = []
  pruneWorktreeRegistry(repository)
  const held = new Set<string>()
  const registered = registeredWorktrees(repository).map(entry => entry.worktree)
  const dependents = unfinishedRunReasonsByRepository(repository)
  for (const { worktree, branch } of targets) {
    try {
      assertRemovableWorktree(worktree, root, registered, dependents)
      if (existsSync(worktree)) git(repository, 'worktree', 'remove', worktree)
      removed.add(worktree)
    } catch (error) {
      retained.push({ target: worktree, reason: refusal(error) })
      if (branch) held.add(branch)
    }
  }
  // Read from Git rather than from `targets`: a worktree removed by hand leaves its branch behind with no target.
  for (const branch of runBranches(repository, id)) {
    if (held.has(branch)) continue
    try {
      const keepers = git(repository, 'branch', '--format=%(refname:short)', '--contains', `refs/heads/${branch}`).split('\n').filter(name => name && !isRunBranch(id, name))
      if (!keepers.length) throw new Error('No branch outside this run contains its commits')
      git(repository, 'branch', '-D', branch)
      removed.add(branch)
    } catch (error) { retained.push({ target: branch, reason: refusal(error) }) }
  }
  try { rmdirSync(root) } catch { /* still holds a retained worktree */ }
  return { removed: [...removed], retained }
}

function runWorktreeRoot(home: string, id: string): string {
  return resolve(home, '.worktrees', 'downbeat', id)
}

function isRunBranch(id: string, branch: string): boolean {
  return branch === `downbeat/${id}` || branch.startsWith(`downbeat/${id}-`)
}

function runBranches(repository: string, id: string): string[] {
  return git(repository, 'branch', '--format=%(refname:short)', '--list', `downbeat/${id}`, `downbeat/${id}-*`).split('\n').filter(Boolean)
}

function pruneWorktreeRegistry(repository: string): void {
  try { git(repository, 'worktree', 'prune') } catch { /* a stale registration only makes the removals that follow refuse */ }
}

interface RegisteredWorktree { worktree: string; branch?: string }

function registeredWorktrees(repository: string): RegisteredWorktree[] {
  return git(repository, 'worktree', 'list', '--porcelain').split('\n\n').flatMap(block => {
    const worktree = /^worktree (.+)$/m.exec(block)?.[1]
    return worktree ? [{ worktree, branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] }] : []
  })
}

/**
 * For each checkout that a run in the repository's listing was prepared from and may still need, why it must stay. A
 * journal this release cannot parse counts unless it records a finished status: an unreadable journal is not evidence
 * that its run finished.
 */
function unfinishedRunReasonsByRepository(repository: string): Map<string, string> {
  const scan = scanRunDirectories(repository)
  const dependents = new Map<string, string>()
  for (const { journal } of scan.runs) {
    if (!isFinishedRun(journal.status)) dependents.set(resolve(journal.repository), `Is the repository of unfinished run ${journal.id}`)
  }
  for (const entry of scan.unparseable) {
    if (isFinishedRun(entry.recorded?.status)) continue
    const recordedRepository = unparseableJournalRepository(entry.runDir)
    if (recordedRepository !== undefined) dependents.set(resolve(recordedRepository), `Is the repository of run directory ${entry.runDir}, whose journal cannot be parsed and does not say its run finished`)
  }
  return dependents
}

/** The `repository` string an unparseable `run.json` records, when it is JSON that records one. */
function unparseableJournalRepository(runDir: string): string | undefined {
  let journal: unknown
  try { journal = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')) } catch { return undefined }
  if (typeof journal !== 'object' || journal === null || !('repository' in journal)) return undefined
  return typeof journal.repository === 'string' ? journal.repository : undefined
}

function assertRemovableWorktree(worktree: string, root: string, registered: readonly string[], dependents: ReadonlyMap<string, string>): void {
  if (!resolve(worktree).startsWith(`${root}${sep}`)) throw new Error('Outside this run\'s worktree root')
  const dependent = dependents.get(resolve(worktree))
  if (dependent !== undefined) throw new Error(dependent)
  // A worktree that holds another registered worktree, or the journal of an unfinished run, is kept: both are
  // ignored files -- exactly what `git worktree remove` deletes unasked.
  const inner = registered.find(path => path.startsWith(`${worktree}${sep}`))
  if (inner) throw new Error(`Contains another worktree: ${inner}`)
  const journal = unfinishedJournal(worktree)
  if (journal) throw new Error(`Holds the journal of an unfinished run: ${journal}`)
}

function uncommittedFileCount(worktree: string): number {
  return existsSync(worktree) ? git(worktree, 'status', '--porcelain').split('\n').filter(Boolean).length : 0
}

/** A branch of an abandoned run with `commits` that no branch outside the run holds, changing `files`; `dirty` counts its worktree's uncommitted files. */
export interface UniqueBranch { branch: string; head: string; commits: number; files: string[]; dirty: number }

function outsideRunBranches(id: string): string[] {
  return ['--not', `--exclude=downbeat/${id}`, `--exclude=downbeat/${id}-*`, '--branches']
}

function uniqueCommitCount(repository: string, id: string, branch: string): number {
  return Number(git(repository, 'rev-list', '--count', `refs/heads/${branch}`, ...outsideRunBranches(id)))
}

function uniqueBranches(repository: string, id: string): UniqueBranch[] {
  const worktrees = registeredWorktrees(repository)
  return runBranches(repository, id).flatMap(branch => {
    const commits = uniqueCommitCount(repository, id, branch)
    if (!commits) return []
    const files = git(repository, 'log', '--format=', '--name-only', '--no-renames', `refs/heads/${branch}`, ...outsideRunBranches(id)).split('\n').filter(Boolean)
    const worktree = worktrees.find(entry => entry.branch === branch)?.worktree
    return [{ branch, head: git(repository, 'rev-parse', `refs/heads/${branch}`), commits, files: [...new Set(files)].sort(), dirty: worktree ? uncommittedFileCount(worktree) : 0 }]
  })
}

interface DiscardedBranch { worktree?: string; head: string; commits: number; dirty: number }

// The one removal that loses work, so it runs only for a branch the caller named of a run that was abandoned.
function discardBranch(repository: string, home: string, id: string, branch: string): DiscardedBranch {
  pruneWorktreeRegistry(repository)
  const head = git(repository, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`)
  const commits = uniqueCommitCount(repository, id, branch)
  const registered = registeredWorktrees(repository)
  const worktree = registered.find(entry => entry.branch === branch)?.worktree
  if (!worktree) {
    git(repository, 'branch', '-D', branch)
    return { head, commits, dirty: 0 }
  }
  assertRemovableWorktree(worktree, runWorktreeRoot(home, id), registered.map(entry => entry.worktree), unfinishedRunReasonsByRepository(repository))
  const dirty = uncommittedFileCount(worktree)
  git(repository, 'worktree', 'remove', '--force', worktree)
  git(repository, 'branch', '-D', branch)
  return { worktree, head, commits, dirty }
}

function discardBranches(repository: string, home: string, run: Run, branches: readonly string[]): Released {
  const discarded: Released = { removed: [], retained: [] }
  for (const branch of branches) {
    try {
      const { worktree, head, commits, dirty } = discardBranch(repository, home, run.id, branch)
      discarded.removed.push(...(worktree ? [worktree] : []), branch)
      run.events ??= []
      run.events.push({ kind: 'branch-discard', branch, head, commits, dirty, reason: `Discarded ${branch} at ${head}: ${commits} commits no branch outside the run holds, ${dirty} uncommitted files`, at: new Date().toISOString() })
    } catch (error) { discarded.retained.push({ target: branch, reason: refusal(error) }) }
  }
  return discarded
}

type SweepJournals = Map<string, { runDir: string; run: Run }>

// A journal is keyed by its run id, so a run directory renamed by hand still guards its run. A journal that cannot be
// read, or that this release cannot parse and that does not say its run finished, may belong to a run still in flight:
// it is keyed by its directory name and never released as orphaned.
function sweepJournals(repository: string): { journals: SweepJournals; unreadable: Map<string, string>; listed: Set<string> } {
  const scan = scanRunDirectories(repository)
  const listed = new Set([...scan.runs, ...scan.unparseable].map(entry => entry.runDir))
  const journals: SweepJournals = new Map(distinctRuns(scan.runs).map(({ runDir, journal }) => [journal.id, { runDir, run: journal }]))
  const unreadable = new Map<string, string>()
  for (const entry of scan.unparseable) {
    if (isUnlistedStorageDirectory(entry)) throw new Error(`Cannot list run directories in ${entry.runDir}: ${entry.error}`)
    if (!isFinishedRun(entry.recorded?.status)) unreadable.set(basename(entry.runDir), join(entry.runDir, 'run.json'))
  }
  return { journals, unreadable, listed }
}

function isUnlistedStorageDirectory(entry: UnparseableRunDirectory): boolean {
  return dirname(entry.runDir) === join(entry.checkout, '.downbeat')
}

// Every named branch is checked before anything is deleted, so one refused name deletes nothing.
function discardsByRun(repository: string, journals: SweepJournals, discard: readonly string[]): Map<string, string[]> {
  const byRun = new Map<string, string[]>()
  for (const branch of discard) {
    const owner = [...journals.keys()].filter(id => isRunBranch(id, branch)).sort((left, right) => right.length - left.length)[0]
    const run = owner === undefined ? undefined : journals.get(owner)?.run
    if (owner === undefined || !run) throw new Error(`Cannot discard ${branch}: no Downbeat run with a readable journal owns it; only a branch of an abandoned run can be discarded`)
    if (run.status !== 'abandoned') throw new Error(`Cannot discard ${branch}: its run ${owner} is ${run.status}; only a branch of an abandoned run can be discarded`)
    if (!runBranches(repository, owner).includes(branch)) throw new Error(`Cannot discard ${branch}: no such branch`)
    byRun.set(owner, [...byRun.get(owner) ?? [], branch])
  }
  return byRun
}

export interface SweepEntry { run: string; status: Run['status'] | 'orphaned' | 'unreadable'; action: 'release' | 'skip'; reason?: string; worktrees: string[]; released?: Released; unique?: UniqueBranch[] }

// A merged or abandoned run that still holds a worktree or a branch is reclaimed here, as are worktrees whose
// journal is gone. Git's own registry is the inventory -- a journal is consulted only to learn
// whether its run is still in flight, because an unstarted stage is clean and fully contained and would otherwise look
// finished. An abandoned run's branch whose commits exist nowhere else is listed under `unique` and kept until it is
// named in `discard`.
export function sweep(cwd: string, apply: boolean, discard: readonly string[] = []): SweepEntry[] {
  if (discard.length && !apply) throw new Error('Discarding a branch deletes work; it requires --apply')
  const repository = realpathSync(git(cwd, 'rev-parse', '--show-toplevel'))
  const registered = registeredWorktrees(repository)
  const { journals, unreadable, listed } = sweepJournals(repository)
  const groups = new Map<string, { home: string; targets: ReleaseTarget[] }>()
  for (const entry of registered) {
    const match = /^(.+)\/\.worktrees\/downbeat\/([a-z][a-z0-9-]{0,80})\/(?:plan|stage-[^/]+)$/.exec(entry.worktree)
    if (!match) continue
    const group = groups.get(match[2]) ?? { home: match[1], targets: [] }
    group.targets.push(entry)
    groups.set(match[2], group)
  }
  for (const [id, { run }] of journals) {
    if (isFinishedRun(run.status) && !groups.has(id) && runBranches(repository, id).length) groups.set(id, { home: run.worktreeHome ?? run.repository, targets: [] })
  }
  const discards = discardsByRun(repository, journals, discard)
  const report: SweepEntry[] = []
  for (const [id, { home, targets }] of groups) {
    const journal = journals.get(id)
    const entry: SweepEntry = { run: id, status: journal?.run.status ?? 'orphaned', action: 'release', worktrees: targets.map(target => target.worktree) }
    report.push(entry)
    if (!journal && unreadable.has(id)) { Object.assign(entry, { status: 'unreadable', action: 'skip', reason: `Run journal ${unreadable.get(id)} cannot be read, or cannot be parsed and does not say the run finished; restore it before releasing the run` }); continue }
    if (journal && !isFinishedRun(journal.run.status)) { entry.action = 'skip'; entry.reason = 'Run has not merged; finish or abandon it first'; continue }
    const isAbandoned = journal?.run.status === 'abandoned'
    if (!apply) {
      if (isAbandoned) entry.unique = uniqueBranches(repository, id)
      continue
    }
    if (!journal) {
      const unlisted = unlistedRunDirectoryAtHome(repository, id, listed)
      if (unlisted === undefined) entry.released = releaseTargets(repository, home, id, targets)
      else Object.assign(entry, { action: 'skip', reason: `Run directory ${unlisted} holds a journal for this run that the listing did not include; sweep again` })
      continue
    }
    let release: () => void
    try { release = acquireRunLock(journal.runDir) } catch (error) { entry.action = 'skip'; entry.reason = refusal(error); continue }
    try {
      const current = journalUnderLock(journal.runDir, id)
      if (typeof current === 'string') { entry.action = 'skip'; entry.reason = current; continue }
      const discarded = discardBranches(repository, home, current, discards.get(id) ?? [])
      const remaining = targets.filter(target => !discarded.removed.includes(target.worktree))
      const released = releaseTargets(repository, home, id, remaining, { removed: [...current.released?.removed ?? [], ...discarded.removed], retained: [] })
      current.released = entry.released = { removed: released.removed, retained: [...discarded.retained, ...released.retained] }
      save(journal.runDir, current)
    } finally { release() }
    if (isAbandoned) entry.unique = uniqueBranches(repository, id)
  }
  return report
}

// The listing is read once, before anything is released, so a run's journal can appear in the main checkout after it.
// The run directory holding such a journal is returned, and its run is skipped rather than released as orphaned.
function unlistedRunDirectoryAtHome(repository: string, id: string, listed: ReadonlySet<string>): string | undefined {
  const runDir = join(mainCheckout(repository), '.downbeat', 'runs', id)
  return existsSync(join(runDir, 'run.json')) && !listed.has(realpathSync(runDir)) ? runDir : undefined
}

// The listing was read before the lock, and another writer may have changed the journal since.
function journalUnderLock(runDir: string, id: string): Run | string {
  const path = join(runDir, 'run.json')
  let current: Run
  try { current = parseJournal(readFileSync(path, 'utf8')) } catch (error) { return `Run journal ${path} cannot be read again under the run lock: ${refusal(error)}` }
  if (current.id !== id) return `Run directory ${runDir} now holds run ${current.id}`
  return current
}

export interface SiblingRun { runId: string; plan: string; branch: string; overlappingFiles: string[] | null; reason?: string }

// Other runs waiting to merge into the same parent decide merge order and where conflicts land, so the merge question
// names them with the files both runs change. Each run is measured from where it forks off the parent, so a parent
// that moved since a run began is not counted as that run's change. It informs a decision and gates nothing, so it
// never throws: what it cannot read is reported with the reason.
export function siblingRuns(run: Run): SiblingRun[] {
  const changes = (branch: string): string[] | string => {
    const head = `refs/heads/${branch}`
    try { git(run.repository, 'rev-parse', '--verify', '--quiet', `${head}^{commit}`) } catch { return `Branch ${branch} no longer exists` }
    try {
      const fork = git(run.repository, 'merge-base', `refs/heads/${run.parentBranch}`, head)
      return git(run.repository, 'diff', '--name-only', '--no-renames', `${fork}..${head}`).split('\n').filter(Boolean)
    } catch (error) { return refusal(error) }
  }
  const siblings = listedJournalsOrNone(run.repository).filter(candidate => candidate.id !== run.id && candidate.status === 'awaiting-merge' && candidate.parentBranch === run.parentBranch)
  if (!siblings.length) return []
  const own = changes(run.branch)
  return siblings.sort((left, right) => left.id.localeCompare(right.id)).map(sibling => {
    const entry = { runId: sibling.id, plan: sibling.planPath, branch: sibling.branch }
    if (typeof own === 'string') return { ...entry, overlappingFiles: null, reason: `This run's changes cannot be read: ${own}` }
    const theirs = changes(sibling.branch)
    if (typeof theirs === 'string') return { ...entry, overlappingFiles: null, reason: theirs }
    const shared = new Set(theirs)
    return { ...entry, overlappingFiles: own.filter(file => shared.has(file)).sort() }
  })
}

function listedJournalsOrNone(repository: string): Run[] {
  try {
    return distinctRuns(scanRunDirectories(repository).runs).map(entry => entry.journal)
  } catch {
    return []
  }
}

export function summarize(run: Run): object {
  const warnings = servedModelWarnings(run.receipts)
  const effortWarnings = servedEffortWarnings(run.receipts)
  const toolWarnings = servedToolWarnings(run.receipts)
  const suggestions = implementerSuggestions(run).length
  const estimate = estimatedRunCost(run)
  return { report: join(runDirectory(run), 'report.md'), run: run.id, status: run.status, concurrency: run.concurrency, branch: run.branch, worktree: run.worktree, stages: Object.fromEntries(Object.entries(run.stages).map(([id, entry]) => [id, { number: entry.ordinal, status: entry.status, blockedOn: entry.environmentBlocked ? 'environment' : undefined, waiting: stageWaitLine(entry), infraRetries: stageInfraRetries(run.events, id), active: run.active[id], repairs: entry.review.rounds, open: entry.review.open.length, request: entry.requestId, controller: entry.claim ? { pid: entry.claim.pid, checkPid: entry.claim.checkPid } : undefined, error: entry.error }])), dispatches: run.receipts.length, ...(estimate.covered ? { estimatedCostUsd: Number(estimate.usd.toFixed(4)), usageCoverage: `${estimate.covered}/${estimate.dispatches}`, ...(estimate.unpriced.length ? { unpricedModels: estimate.unpriced } : {}) } : {}), ...(warnings.length ? { servedModelWarnings: warnings } : {}), ...(effortWarnings.length ? { servedEffortWarnings: effortWarnings } : {}), ...(toolWarnings.length ? { servedToolWarnings: toolWarnings } : {}), ...(suggestions ? { implementerSuggestions: suggestions } : {}), ...(run.released ? { released: { removed: run.released.removed.length, retained: run.released.retained } } : {}), ...(run.status === 'awaiting-merge' ? { siblingRuns: siblingRuns(run) } : {}), ...(run.status === 'abandoned' ? { abandonReason: abandonReason(run) } : {}), error: run.error }
}

// A native worker's completion is accepted before its transcript is final, so its usage, served models and refusal
// fallbacks are attached on a later controller pass, once the worker has stopped, and never re-read after that. Without
// a readable transcript the stop hook's own record still names the served models.
function attachWorkerEvidence(runDir: string, run: Run, profileDir?: string): void {
  const locate = workerTranscriptLocator(runDir, profileDir)
  for (const receipt of run.receipts) {
    const id = receipt.usage === null ? /^(?:workflow|serial)-request:([a-f0-9]{32})$/.exec(receipt.session)?.[1] : undefined
    if (!id) continue
    const transcripts = locate(id)
    const evidence = transcripts && readTranscriptEvidence(transcripts)
    if (evidence) {
      receipt.usage = evidence.usage
      const version = evidence.versions.at(-1)
      if (evidence.models.length) receipt.served = { models: evidence.models, ...(version ? { claudeCodeVersion: version } : {}), source: 'transcript', ...(evidence.fallbacks.length ? { fallbacks: evidence.fallbacks } : {}), ...(evidence.efforts.length ? { efforts: evidence.efforts } : {}) }
    }
    const served = receipt.served ? undefined : servedFromStopEvidence(join(runDir, 'requests', `${id}.json`))
    if (served) receipt.served = served
  }
}

export async function execute(runDir: string, host: RunnerHost): Promise<Run> {
  // A pass runs while other stages' Workflows advance, and their continuations and binds hold the lock briefly.
  const release = acquireRunLock(runDir, 5000)
  try {
    const { run, plan } = load(runDir)
    assertNotAbandoned(run)
    if (Object.keys(run.active).length && !host.transport.resumable) throw new Error(`Interrupted dispatch (${JSON.stringify(run.active)}); inspect its work before reconciliation`)
    if (['awaiting-merge', 'merged'].includes(run.status)) return run
    if (run.status === 'blocked' && !canAnyStageMove(runDir, run, plan)) return run
    const concurrency = host.transport.concurrency ?? 2
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw new Error('Concurrency must be an integer from 1 to 16')
    if (run.concurrency && run.concurrency !== concurrency && (Object.keys(run.active).length || Object.values(run.stages).some(stage => stage.claim))) throw new Error('Cannot change concurrency while work is active')
    run.concurrency = concurrency
    run.status = 'running'
    delete run.error
    save(runDir, run)
  } finally { release() }
  let failure: unknown
  try { await executeStages(runDir, host) } catch (error) { failure = error }
  const finish = acquireRunLock(runDir, 5000)
  try {
    const { run } = load(runDir)
    attachWorkerEvidence(runDir, run, host.profileDir)
    if (run.status === 'abandoned') {
      save(runDir, run)
      assertNotAbandoned(run)
    }
    if (failure instanceof DispatchPending) { run.status = 'running'; delete run.error }
    else if (failure) { run.status = 'blocked'; run.error = failure instanceof Error ? failure.message : String(failure) }
    else { run.integratedHead = git(run.worktree, 'rev-parse', 'HEAD'); run.status = 'awaiting-merge' }
    save(runDir, run)
    return run
  } finally { finish() }
}

export function merge(runDir: string, options: { profileDir?: string } = {}): Run {
  const release = acquireRunLock(runDir)
  try { return mergeLocked(runDir, options.profileDir) }
  finally { release() }
}

export function revalidateReviews(runDir: string, id: string, reason: string): Run {
  if (!reason.trim()) throw new Error('Review revalidation requires a concrete reason')
  const release = acquireRunLock(runDir)
  try {
    const { run, plan } = load(runDir)
    assertNotAbandoned(run)
    const entry = run.stages[id]
    if (!entry || entry.status !== 'blocked' || entry.review.status !== 'review' || !entry.implementationDone || !entry.checksPassed) throw new Error('Stage has no rejected review panel to revalidate')
    if (entry.claim || run.active[id]) throw new Error('Wait for the active stage owner before revalidating reviews')
    const tree = treeFingerprint(entry)
    if (entry.checkedTree !== tree) throw new Error('Reviewed work changed; saved panel cannot be revalidated')
    const stage = id === '_integration' ? integrationStage(plan) : plan.stages.find(stage => stage.id === id)!
    assertOwned(stage, entry)
    const requestDir = join(runDir, 'requests')
    if (existsSync(requestDir) && readdirSync(requestDir).filter(file => file.endsWith('.json')).some(file => {
      const path = join(requestDir, file)
      return readRequest(path).dispatch.worktree === entry.worktree && !existsSync(`${path}.complete`) && !existsSync(`${path}.cancelled`)
    })) throw new Error('Unresolved worker request prevents review revalidation')
    const reports = new Map<Owner, Review>()
    const saved: Run['receipts'] = []
    for (const role of entry.review.reviewers) {
      const receipts = run.receipts.filter(receipt => receipt.stage === id && receipt.role === role && receipt.round === entry.review.rounds && (receipt.generation ?? 0) === (entry.generation ?? 0))
      if (receipts.length !== 1 || receipts[0].treeHash !== tree) throw new Error(`Saved ${role} review is missing, ambiguous or stale`)
      const report = parseReview(receipts[0].result)
      validateJourneyReview(stage.journeys, role, report)
      reports.set(role, report)
      saved.push(receipts[0])
    }
    const review = collectReviews(entry.review, reports, repairCap(run, id, saved))
    if (review.status === 'blocked') throw new Error(`Review remains blocked: ${review.reason}`)
    for (const receipt of saved) receipt.filed = true
    entry.review = review
    entry.status = 'running'
    delete entry.error
    run.status = 'ready'
    delete run.error
    run.events ??= []
    run.events.push({ kind: 'review-revalidation', stage: id, reason, at: new Date().toISOString() })
    save(runDir, run)
    return run
  } finally { release() }
}

function reopen(run: Run, stage: string, reason: string): void {
  const entry = run.stages[stage]
  if (!entry) return
  entry.generation = (entry.generation ?? 0) + 1
  entry.recoveryNote = reason
  entry.implementationDone = false
  entry.checksPassed = false
  entry.status = 'pending'
  entry.review.status = 'review'
  entry.review.reason = ''
  delete entry.error
  delete entry.checkError
  delete entry.checkedTree
  delete entry.failedTree
  delete entry.head
  delete entry.requestId
  delete entry.environmentBlocked
  delete entry.checkWait
}

function hasDependencyChange(plan: Plan, next: Plan): boolean {
  const dependencies = (stages: readonly Stage[]) => JSON.stringify(stages.map(stage => [...stage.dependsOn].sort()))
  return dependencies(plan.stages) !== dependencies(next.stages)
}

export function amendRun(runDir: string, source: string, reason: string): Run {
  if (!reason.trim()) throw new Error('A contract amendment requires a reason')
  const release = acquireRunLock(runDir)
  try {
    const { run, plan } = load(runDir)
    assertNotAbandoned(run)
    if (['merged', 'awaiting-merge'].includes(run.status)) throw new Error('Cannot amend a completed run')
    const next = parsePlan(source)
    assertExecutablePlan(next)
    if (next.name !== plan.name || JSON.stringify(next.stages.map(stage => stage.id)) !== JSON.stringify(plan.stages.map(stage => stage.id))) throw new Error('Amendments must preserve run identity and stage order')
    if (JSON.stringify(next.constraints) !== JSON.stringify(plan.constraints) || next.objective !== plan.objective || JSON.stringify(next.coreReviewer) !== JSON.stringify(plan.coreReviewer)) throw new Error('Amendment may change stage contracts only')
    // A completed stage's contract is closed, with one exception: whether its checks are re-run at the gate. That
    // flag never touches what the stage itself was verified against -- it ran every one of its checks either way --
    // so changing it amends the gate alone. Without this a check that cannot hold for the integrated plan is
    // terminal: it is discovered only at the gate, by which time the stage that owns it has merged.
    const completed = (id: string) => ['merged', 'passed'].includes(run.stages[id]?.status)
    // A completed stage's stageOnly checks never run again, so only the checks still ahead need a worker cap.
    assertCappedChecks({ ...next, stages: next.stages.map(stage => completed(stage.id) ? { ...stage, checks: stage.checks.filter(check => !check.stageOnly) } : stage) }, run.repository)
    const contract = (stage: Stage) => JSON.stringify(completed(stage.id) ? { ...stage, checks: stage.checks.map(({ stageOnly: _gate, ...check }) => check) } : stage)
    const changed = next.stages.filter((stage, index) => contract(stage) !== contract(plan.stages[index]))
    if (JSON.stringify(integrationStage(next)) !== JSON.stringify(integrationStage(plan)) || JSON.stringify(next.integration) !== JSON.stringify(plan.integration)) changed.push(integrationStage(next))
    if (!changed.length) throw new Error('Amendment has no changes')
    // Stage edits reopen the derived integration stage, but its saved panel is re-checked only when the amendment edits it.
    const edited = changed.map(stage => stage.id).filter(id => id !== '_integration' || JSON.stringify(next.integration) !== JSON.stringify(plan.integration))
    assertModelPolicy(next, new Set(edited))
    assertPlanWideSonnetScope(next)
    if (hasSecurityRisk(next) && !hasSecurityRisk(plan) && next.coreReviewer.effort !== 'xhigh') throw new Error('Model policy (runtime/plan-authoring.md):\nCore reviewer: security work uses xhigh effort, and an amendment cannot change the core reviewer; prepare a new run to add security risk')
    for (const stage of changed) {
      const entry = run.stages[stage.id]
      if (entry && ['merged', 'passed'].includes(entry.status)) throw new Error(`Cannot amend completed stage ${stage.id}`)
      if (run.active[stage.id] || entry?.claim) throw new Error(`Reconcile active workers and controller claims for stage ${stage.id} before amending it`)
      if (entry && entry.review.rounds >= repairCap(run, stage.id)) throw new Error(`Stage ${stage.id} exhausted its repair budget; needs a successor approach`)
      if (entry?.review.open.some(finding => finding.reviewer !== 'correctness' && finding.reviewer !== 'gap-hunt' && !stage.reviewers.some(reviewer => reviewer.role === finding.reviewer))) throw new Error('Amendment cannot remove the owner of an open finding')
      const old = stage.id === '_integration' ? integrationStage(plan) : plan.stages.find(candidate => candidate.id === stage.id)!
      if (old.files.some(file => !stage.files.includes(file)) || old.acceptance.some(item => !stage.acceptance.includes(item))) throw new Error('Amendment cannot remove owned files or acceptance criteria')
      if (old.journeys?.some(prior => !stage.journeys?.some(journey => journey.id === prior.id && prior.expected.every(item => journey.expected.includes(item)) && prior.steps.every(item => journey.steps.includes(item))))) throw new Error('Amendment cannot remove acceptance journeys or their expectations')
    }
    const busy = occupiedWorktrees(runDir, run)
    for (const stage of changed) {
      if (run.stages[stage.id] && busy.has(run.stages[stage.id].worktree)) throw new Error(`Reconcile unresolved worker for stage ${stage.id} before amending it`)
    }
    if ((Object.keys(run.active).length || busy.size) && hasDependencyChange(plan, next)) throw new Error('Cannot change stage dependencies while workers or controller claims are active')
    const previousHash = run.planHash
    // Each stage keeps its own pin while the run-wide revision moves, so existing request and Workflow handoff
    // hashes remain valid for every unchanged stage.
    run.planHash = hash(source)
    run.planRevision = `plan-revision-${run.planHash}.yaml`
    writeAtomicFile(join(runDir, run.planRevision), source)
    for (const stage of changed) {
      reopen(run, stage.id, reason)
      if (run.stages[stage.id]) run.stages[stage.id].contractPlanHash = run.planHash
      // An amended gate checks the integrated tree before any repair: the amendment may be all its failing checks needed.
      // A finding a repair kept is different: the revised contract is for its next repair, so that repair runs first.
      if (stage.id === '_integration' && run.stages[stage.id]) run.stages[stage.id].implementationDone = !run.stages[stage.id].review.open.length
      // The amended panel, and gap-hunt while it owns an open finding: only its own re-review closes one.
      if (run.stages[stage.id]) run.stages[stage.id].review.reviewers = [...new Set<Owner>(['correctness', ...stage.reviewers.map(reviewer => reviewer.role), ...run.stages[stage.id].review.open.map(finding => finding.reviewer)])]
    }
    run.events ??= []
    run.events.push({ kind: 'contract-amendment', reason, at: new Date().toISOString(), previousHash, planHash: run.planHash })
    const blocked = Object.values(run.stages).find(entry => entry.status === 'blocked')
    run.status = blocked ? 'blocked' : Object.keys(run.active).length || Object.values(run.stages).some(entry => entry.claim) ? 'running' : 'ready'
    if (blocked) run.error = blocked.error ?? blocked.review.reason
    else delete run.error
    save(runDir, run)
    return run
  } finally { release() }
}

// The sanctioned route for a claim whose owner the host killed outright. It is deliberately
// narrower than reconciliation: it refuses while anything about the work is unresolved, and it
// moves no budget, so an operator never has to choose between editing run.json by hand and
// abandoning the run.
export function clearClaim(runDir: string, stage: string, reason: string): Run {
  if (!reason.trim()) throw new Error('Clearing a controller claim requires a concrete reason')
  const release = acquireRunLock(runDir)
  try {
    const { run, plan } = load(runDir)
    assertNotAbandoned(run)
    const entry = run.stages[stage]
    if (!entry) throw new Error(`Unknown stage ${stage}`)
    if (!entry.claim) throw new Error(`Stage ${stage} holds no controller claim`)
    const liveness = stageClaimLiveness(runDir, stageContract(plan, stage), entry, entry.claim)
    if (liveness.alive) throw new Error(`Controller or check process is still alive: ${liveness.reason}`)
    if (run.active[stage]) throw new Error('A worker is still recorded against this stage; reconcile its outcome instead')
    if (pendingWorkerRequest(runDir, entry.worktree)) throw new Error('An unresolved worker request occupies this stage worktree; reconcile its outcome instead')
    releaseClaim(run, stage, `${reason} (${liveness.reason})`)
    if (run.status === 'running' && !Object.keys(run.active).length && !Object.values(run.stages).some(candidate => candidate.claim)) run.status = 'ready'
    save(runDir, run)
    return run
  } finally { release() }
}

/**
 * Ends a run that will not continue, such as one a successor plan superseded: cancels its open requests, sets
 * `abandoned` and records `reason` in an `abandon` event. The journal, report, requests and logs stay as evidence, and
 * `sweep` then releases the run's worktrees and branches. Refused for a merged or already abandoned run and while any of
 * its work is active.
 */
export function abandonRun(runDir: string, reason: string): Run {
  if (!reason.trim()) throw new Error('Abandoning a run requires a concrete reason')
  const release = acquireRunLock(runDir)
  try {
    const { run } = load(runDir)
    if (run.status === 'merged') throw new Error('Run has merged; only an unmerged run can be abandoned')
    assertNotAbandoned(run)
    const requests = openRequests(runDir)
    assertNothingActive(runDir, run, requests)
    for (const path of requests) cancelRequest(path, `Run abandoned: ${reason}`)
    run.status = 'abandoned'
    run.events ??= []
    run.events.push({ kind: 'abandon', reason, at: new Date().toISOString() })
    save(runDir, run)
    return run
  } finally { release() }
}

// A dispatch recorded in `run.active` is over when its request saved a completion, accepted or not, or when every open
// request of its stage has an owner that is gone; one with neither has no evidence of how it ended.
function assertNothingActive(runDir: string, run: Run, requests: readonly string[]): void {
  const claimed = Object.keys(run.stages).filter(id => run.stages[id].claim)
  if (claimed.length) throw new Error(`Stage ${claimed.join(', ')} holds a controller claim; wait for its owner, or clear a dead one with clear-claim, before abandoning the run`)
  for (const path of requests) {
    const owner = liveRequestOwner(path)
    if (owner) throw new Error(`${owner} of request ${basename(path, '.json')} is still alive; wait for it or stop it before abandoning the run`)
  }
  for (const [id, role] of Object.entries(run.active)) {
    if (holdsSavedCompletion(runDir, run.stages[id]) || unresolvedRequests(runDir, run.stages[id].worktree).length) continue
    throw new Error(`Stage ${id} records an active ${role} with no open request; reconcile it before abandoning the run`)
  }
}

function holdsSavedCompletion(runDir: string, entry: StageRun): boolean {
  if (!entry.requestId) return false
  const path = join(runDir, 'requests', `${entry.requestId}.json`)
  return existsSync(`${path}.complete`) && !existsSync(`${path}.cancelled`)
}

function openRequests(runDir: string): string[] {
  const requestDir = join(runDir, 'requests')
  if (!existsSync(requestDir)) return []
  return readdirSync(requestDir).filter(file => file.endsWith('.json')).map(file => join(requestDir, file)).filter(path => !existsSync(`${path}.cancelled`) && !existsSync(`${path}.complete`))
}

function liveRequestOwner(path: string): string | undefined {
  const leasePid = recordedOwnerPid(`${path}.lease`)
  if (leasePid !== undefined && isProcessAlive(leasePid)) return `Worker process ${leasePid}`
  const supervisorPid = recordedOwnerPid(`${path}.supervisor`)
  if (supervisorPid !== undefined && isProcessAlive(supervisorPid)) return `Worker supervisor ${supervisorPid}`
  return undefined
}

function recordedOwnerPid(path: string): number | undefined {
  if (!existsSync(path)) return undefined
  const record: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const pid = typeof record === 'object' && record !== null && 'pid' in record ? record.pid : undefined
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 2) throw new Error(`Invalid worker owner record ${path}`)
  return pid
}

// Signal 0 only probes: a process another user owns refuses it, and is still alive.
function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { return !(error instanceof Error && 'code' in error && error.code === 'ESRCH') }
}

/** How the worker of a started request ended, or undefined while that is not proven. */
export type WorkerEndingReader = (requestPath: string) => WorkerEnding | undefined

/** A run loaded under its lock, with the plan revision it runs. */
export interface LoadedRun { runDir: string; run: Run; plan: Plan }

/** What a reconciliation records beside its reason and cause; `detail` is appended to the reason. */
export interface ReconcileRecord { at: number; resetsAt?: string; attempt?: number; retryAt?: string; detail?: string }

/**
 * Reconciles a stage whose workers stopped without a completion. `readEnding` tells how each started worker ended, so a
 * stop an infrastructure failure caused records that uncharged cause; without it only an account limit is recognised.
 */
export function reconcileRun(runDir: string, stage: string, reason: string, now = Date.now(), profileDir?: string, readEnding?: WorkerEndingReader): Run {
  if (!reason.trim()) throw new Error('Reconciliation requires a concrete reason')
  const release = acquireRunLock(runDir)
  try {
    const { run, plan } = load(runDir)
    assertNotAbandoned(run)
    const entry = run.stages[stage]
    if (!entry || ['passed', 'merged'].includes(entry.status)) throw new Error('Stage is missing or already complete')
    if (entry.claim) {
      const liveness = stageClaimLiveness(runDir, stageContract(plan, stage), entry, entry.claim)
      if (liveness.alive) throw new Error(`Controller or check process is still alive: ${liveness.reason}`)
    }
    const requests = unresolvedRequests(runDir, entry.worktree)
    assertWorkersStopped(requests)
    const partial = generationPartial(run, stage, entry)
    if (!requests.length && partial.isComplete && !entry.claim) throw new Error('Reconciliation requires an interrupted worker or a recorded partial result')
    if (run.active[stage] && !requests.length) throw new Error('Active worker lacks reconcilable native evidence; inspect its engine receipt')
    const started = requests.filter(path => existsSync(`${path}.started`))
    const { cause, ...record } = stoppedCause({ runDir, run, stage, started, partial, now, profileDir, readEnding })
    return reconcileStage({ runDir, run, plan }, stage, reason, cause, { ...record, at: now })
  } finally { release() }
}

function assertWorkersStopped(requests: readonly string[]): void {
  for (const path of requests) {
    if (!existsSync(`${path}.started`)) continue
    if (existsSync(`${path}.supervisor`)) {
      const owner = JSON.parse(readFileSync(`${path}.supervisor`, 'utf8'))
      if (!existsSync(`${path}.worker-stopped`) || JSON.parse(readFileSync(`${path}.worker-stopped`, 'utf8')).handle !== owner.handle) throw new Error('Supervisor death is not proof the coding agent stopped; provide its terminal Workflow record with worker-stop or inspect its SubagentStop hook')
    }
    if (existsSync(`${path}.lease`)) {
      const lease = JSON.parse(readFileSync(`${path}.lease`, 'utf8'))
      if (!Number.isInteger(lease.pid) || lease.pid < 2) throw new Error('Invalid worker lease')
      try { process.kill(lease.pid, 0); throw new Error(`Worker process ${lease.pid} is still alive`) }
      catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error }
    } else throw new Error('Scoped worker is missing its process lease; inspect the interrupted bind before recovery')
  }
}

function cancelRequest(path: string, reason: string): void {
  if (!existsSync(`${path}.started`)) writeFileSync(`${path}.started`, 'cancelled-before-start', { flag: 'wx', mode: 0o600 })
  writeAtomicFile(`${path}.cancelled`, JSON.stringify({ reason, at: new Date().toISOString() }))
}

function unresolvedRequests(runDir: string, worktree: string): string[] {
  const requestDir = join(runDir, 'requests')
  if (!existsSync(requestDir)) return []
  return readdirSync(requestDir).filter(file => file.endsWith('.json')).map(file => join(requestDir, file)).filter(path => readRequest(path).dispatch.worktree === worktree && !existsSync(`${path}.cancelled`) && !existsSync(`${path}.complete`))
}

interface GenerationPartial { receipt?: Run['receipts'][number]; isComplete: boolean }

// A panel's later reviewers still report after one that could not finish, so its partial is not always the latest.
function generationPartial(run: Run, stage: string, entry: StageRun): GenerationPartial {
  const generationReceipts = run.receipts.filter(receipt => receipt.stage === stage && (receipt.generation ?? 0) === (entry.generation ?? 0))
  const latest = generationReceipts.at(-1)
  const unfinishedReview = latest && latest.role !== 'implementer'
    ? [...generationReceipts].reverse().find(receipt => receipt.role !== 'implementer' && receipt.round === latest.round && receipt.treeHash === latest.treeHash && !parseReview(receipt.result).complete)
    : undefined
  const receipt = unfinishedReview ?? latest
  const isComplete = receipt ? (receipt.role === 'implementer' ? parseImplementation(receipt.result) : parseReview(receipt.result)).complete : true
  return { receipt, isComplete }
}

/** Whether the stage's current generation holds an incomplete result, a failure `reconcile` charges as `partial-result`. */
export function holdsIncompleteResult(run: Run, stage: string): boolean {
  return !generationPartial(run, stage, run.stages[stage]).isComplete
}

interface StoppedWork { runDir: string; run: Run; stage: string; started: string[]; partial: GenerationPartial; now: number; profileDir?: string; readEnding?: WorkerEndingReader }
type StoppedCause = Omit<ReconcileRecord, 'at'> & { cause: ReconcileCause }

// Derived from the run's own artefacts, never from the operator's prose, so the cheaper causes cannot be claimed into
// existence to dodge the budget.
function stoppedCause({ runDir, run, stage, started, partial, now, profileDir, readEnding }: StoppedWork): StoppedCause {
  const entry = run.stages[stage]
  const limits = started.length ? providerLimits(runDir, started) : undefined
  // A redispatch before the limit resets would die on it again at once, unless it runs under another profile.
  const pending = limits?.filter(found => found.resetsAt && Date.parse(found.resetsAt) > now && !(profileDir && found.profileDir && resolve(found.profileDir) !== resolve(profileDir))).sort((a, b) => Date.parse(a.resetsAt!) - Date.parse(b.resetsAt!)).at(-1)
  if (pending) throw new Error(`Provider limit${pending.kind ? ` ${pending.kind}` : ''} resets at ${pending.resetsAt}; reconcile after it`)
  // A partial result completed its request, so it leaves none started; it is still never a stop that started nothing.
  // It is the worker's own failure, so it stays charged whatever ended a later worker of its panel, a limit included.
  if (!partial.isComplete) return { cause: 'partial-result' }
  const limit = limits && (limits.find(found => !found.resetsAt) ?? limits[0])
  if (limit) return { cause: 'provider-limit', ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}), attempt: infraRetryCount(run.events, stage, 'provider-limit') + 1, detail: `; provider limit${limit.kind ? ` ${limit.kind}` : ''}${limit.resetsAt ? ` resets ${limit.resetsAt}` : ''}: ${limit.message}` }
  const infra = started.length && readEnding ? stageInfraEnding(started.map(readEnding)) : undefined
  if (infra && infra.cause !== 'provider-limit') return { cause: infra.cause, attempt: infraRetryCount(run.events, stage, infra.cause) + 1, detail: `; ${infra.cause}: ${infra.message}` }
  if (started.length) return { cause: 'worker-stopped' }
  return { cause: entry.claim && !run.active[stage] ? 'controller-killed' : 'never-started' }
}

/**
 * Supersedes a stage's unresolved requests and opens a fresh generation that keeps its edits, findings, receipts and
 * repair counts, recording `cause`. The caller holds the run lock and has established that every started worker of the
 * stage stopped.
 */
export function reconcileStage(loaded: LoadedRun, stage: string, reason: string, cause: ReconcileCause, record: ReconcileRecord): Run {
  const { runDir, run, plan } = loaded
  const entry = run.stages[stage]
  if (isCharged({ cause, resetsAt: record.resetsAt, attempt: record.attempt }) && spentReconciliations(run, stage) >= MAX_STAGE_RECONCILIATIONS) throw new Error(RECONCILIATION_BUDGET_EXHAUSTED)
  const contract = stage === '_integration' ? integrationStage(plan) : plan.stages.find(candidate => candidate.id === stage)!
  assertOwned(contract, entry)
  const partial = generationPartial(run, stage, entry)
  const role = run.active[stage] ?? partial.receipt?.role
  const reviewing = role !== undefined && role !== 'implementer' && entry.implementationDone
  const checking = entry.claim && entry.implementationDone && !run.active[stage] && partial.isComplete && partial.receipt?.treeHash === treeFingerprint(entry)
  if (reviewing && (!entry.checksPassed || entry.checkedTree !== treeFingerprint(entry))) throw new Error('Reviewed work changed; inspect it before recovery')
  for (const path of unresolvedRequests(runDir, entry.worktree)) cancelRequest(path, reason)
  delete run.active[stage]
  delete entry.claim
  const checkedTree = entry.checkedTree
  const checksPassed = entry.checksPassed
  const generation = entry.generation ?? 0
  reopen(run, stage, reason)
  // Recovery matches the failure: a complete review of the unchanged tree moves into the new generation, so only the
  // reviewer that did not finish runs again. An amendment reopens without this, since it changes what was judged.
  const kept = reviewing ? run.receipts.filter(receipt => receipt.stage === stage && receipt.role !== 'implementer' && receipt.round === entry.review.rounds && (receipt.generation ?? 0) === generation && receipt.treeHash === checkedTree && (() => { try { return parseReview(receipt.result).complete } catch { return false } })()) : []
  for (const receipt of kept) receipt.generation = entry.generation
  if (reviewing) { entry.implementationDone = true; entry.checksPassed = true; entry.checkedTree = checkedTree }
  else if (checking) { entry.implementationDone = true; entry.checksPassed = checksPassed; entry.checkedTree = checkedTree }
  run.events ??= []
  run.events.push({ kind: 'reconcile', stage, cause, ...(record.resetsAt ? { resetsAt: record.resetsAt } : {}), ...(record.attempt ? { attempt: record.attempt } : {}), ...(record.retryAt ? { retryAt: record.retryAt } : {}), reason: `${reason}${record.detail ?? ''}${kept.length ? `; kept complete reviews: ${kept.map(receipt => receipt.role).join(', ')}` : ''}`, at: new Date(record.at).toISOString() })
  settleRunStatus(run)
  save(runDir, run)
  return run
}

// A stage another failure blocked stays blocked when a sibling is reconciled; the run publishes no state that never held.
function settleRunStatus(run: Run): void {
  const blocked = Object.values(run.stages).find(entry => entry.status === 'blocked')
  run.status = blocked ? 'blocked' : 'ready'
  if (blocked) run.error = blocked.error ?? blocked.review.reason
  else delete run.error
}

/** The cause a stage's reconciliation records when an infrastructure failure ended every one of its started workers. */
export interface InfraEnding { cause: InfraCause; message: string; resetsAt?: string }

type RetriedEndingClass = Exclude<WorkerEndingClass, 'other' | 'provider-limit'>
const INFRA_CAUSE_OF: Readonly<Record<RetriedEndingClass, InfraCause>> = { network: 'infra-network', auth: 'infra-auth', 'parent-exit': 'parent-exit' }
// Workers of one stage can end differently. The failure a fresh worker is likeliest to meet again names the cause: a
// login fails until someone repairs it, a network drop may pass, a parent exit is over.
const INFRA_ENDING_ORDER: readonly RetriedEndingClass[] = ['auth', 'network', 'parent-exit']

/**
 * The infrastructure failure that ended every one of a stage's started workers, or undefined when any ended another
 * way or is not proven to have ended. An account limit counts only when it stopped them all; its reset is the latest
 * of theirs, and none when any limit named no reset.
 */
export function stageInfraEnding(endings: readonly (WorkerEnding | undefined)[]): InfraEnding | undefined {
  const known = endings.filter((ending): ending is WorkerEnding => ending !== undefined)
  if (!known.length || known.length !== endings.length || known.some(ending => ending.class === 'other')) return undefined
  if (known.every(ending => ending.class === 'provider-limit')) return limitEnding(known)
  if (known.some(ending => ending.class === 'provider-limit')) return undefined
  for (const endingClass of INFRA_ENDING_ORDER) {
    const ending = known.find(candidate => candidate.class === endingClass)
    if (ending) return { cause: INFRA_CAUSE_OF[endingClass], message: ending.message }
  }
  return undefined
}

function limitEnding(limits: readonly WorkerEnding[]): InfraEnding {
  const resetting = limits.flatMap(limit => limit.resetsAt ? [{ message: limit.message, resetsAt: limit.resetsAt }] : [])
  const unreset = limits.find(limit => !limit.resetsAt)
  if (unreset || !resetting.length) return { cause: 'provider-limit', message: (unreset ?? limits[0]).message }
  const latest = resetting.reduce((last, limit) => Date.parse(limit.resetsAt) > Date.parse(last.resetsAt) ? limit : last)
  return { cause: 'provider-limit', ...latest }
}

/** A stage whose every started worker an infrastructure failure ended, decided from a journal read before its workers were stopped. */
export interface InfraStop {
  stage: string
  /** The stage's started requests without a completion when the stop was decided. */
  requests: readonly string[]
  cause: InfraCause
  /** One more than the stage's reconciliations counted against the cap of `cause` when the stop was decided. */
  attempt: number
  /** The error that ended the workers. */
  message: string
}

/** A stopped stage whose generation holds an incomplete result; `retryAt` holds its redispatch until a limit's reset. */
export type IncompleteResultStop = Omit<InfraStop, 'attempt'> & { retryAt?: string }

/** What recording an incomplete result's stop did: reconciled the stage, charged, or blocked it on its spent budget. */
export type ChargedStop = { outcome: 'charged'; run: Run } | { outcome: 'blocked'; error: string }

const INFRA_STOP_LOCK_WAIT_MS = 5000

/**
 * Records a stopped stage as an uncharged reconciliation whose redispatch waits for `retryAt`. Undefined when another
 * controller recorded, completed or redispatched the stage since the stop was decided, or when its generation holds an
 * incomplete result, which `reconcileIncompleteStop` charges.
 */
export function reconcileInfraStop(runDir: string, stop: InfraStop & { retryAt: string; resetsAt?: string }, now: number): Run | undefined {
  const release = acquireRunLock(runDir, INFRA_STOP_LOCK_WAIT_MS)
  try {
    const { run, plan } = load(runDir)
    if (!isCurrentInfraStop(runDir, run, plan, stop)) return undefined
    assertWorkersStopped(unresolvedRequests(runDir, run.stages[stop.stage].worktree))
    const reason = `Infra ${infraRetryText(stop.attempt, infraRetryCap(stop.cause), stop.cause)}: ${stop.message}`
    return reconcileStage({ runDir, run, plan }, stop.stage, reason, stop.cause, { at: now, attempt: stop.attempt, retryAt: stop.retryAt, ...(stop.resetsAt ? { resetsAt: stop.resetsAt } : {}) })
  } finally { release() }
}

/**
 * Records a stopped stage whose generation holds an incomplete result as the charged `partial-result`, as `reconcile`
 * does whatever ended its later workers; its redispatch waits for `retryAt` when one is given. With the stage's two
 * charged reconciliations spent it blocks the stage instead. Undefined when the stage changed since the stop was decided.
 */
export function reconcileIncompleteStop(runDir: string, stop: IncompleteResultStop, now: number): ChargedStop | undefined {
  const release = acquireRunLock(runDir, INFRA_STOP_LOCK_WAIT_MS)
  try {
    const { run, plan } = load(runDir)
    if (!isCurrentStop(runDir, run, plan, stop) || !holdsIncompleteResult(run, stop.stage)) return undefined
    assertWorkersStopped(unresolvedRequests(runDir, run.stages[stop.stage].worktree))
    if (spentReconciliations(run, stop.stage) >= MAX_STAGE_RECONCILIATIONS) {
      blockStage(runDir, run, stop.stage, RECONCILIATION_BUDGET_EXHAUSTED)
      return { outcome: 'blocked', error: RECONCILIATION_BUDGET_EXHAUSTED }
    }
    const reason = `Incomplete result in the generation, charged; its remaining workers ended on ${stop.cause}: ${stop.message}`
    return { outcome: 'charged', run: reconcileStage({ runDir, run, plan }, stop.stage, reason, 'partial-result', { at: now, ...(stop.retryAt ? { retryAt: stop.retryAt } : {}) }) }
  } finally { release() }
}

/**
 * Blocks a stopped stage whose cause has spent its cap, naming the cap, the cause and the last error; the stage's request
 * stays for `reconcile`, which charges a retry past the cap. Undefined when the stage changed since the stop was decided.
 */
export function blockInfraStop(runDir: string, stop: InfraStop & { cap: number }): Run | undefined {
  const release = acquireRunLock(runDir, INFRA_STOP_LOCK_WAIT_MS)
  try {
    const { run, plan } = load(runDir)
    if (!isCurrentInfraStop(runDir, run, plan, stop)) return undefined
    return blockStage(runDir, run, stop.stage, `Infra retry cap reached (${stop.attempt - 1}/${stop.cap}, ${stop.cause}): ${stop.message}`)
  } finally { release() }
}

function blockStage(runDir: string, run: Run, stage: string, error: string): Run {
  const entry = run.stages[stage]
  if (entry.status === 'blocked' && entry.error === error) return run
  entry.status = 'blocked'
  entry.error = error
  run.status = 'blocked'
  run.error = error
  save(runDir, run)
  return run
}

// Another controller may have recorded the same stop, banked a late completion or dispatched a new generation since,
// and a live holder of a request's hand-in lock may be saving its result.
function isCurrentStop(runDir: string, run: Run, plan: Plan, stop: Pick<InfraStop, 'stage' | 'requests'>): boolean {
  const entry = run.stages[stop.stage]
  if (run.status === 'abandoned' || !entry || ['passed', 'merged'].includes(entry.status)) return false
  if (entry.claim && stageClaimLiveness(runDir, stageContract(plan, stop.stage), entry, entry.claim).alive) return false
  const started = unresolvedRequests(runDir, entry.worktree).filter(path => existsSync(`${path}.started`))
  if (started.some(hasLiveHandInHolder)) return false
  const decided = new Set(stop.requests)
  return started.length === decided.size && started.every(path => decided.has(path))
}

// A generation holding an incomplete result is the worker's own failure, never an infrastructure retry.
function isCurrentInfraStop(runDir: string, run: Run, plan: Plan, stop: InfraStop): boolean {
  return isCurrentStop(runDir, run, plan, stop) && !holdsIncompleteResult(run, stop.stage) && infraRetryCount(run.events, stop.stage, stop.cause) + 1 === stop.attempt
}

/** A stage whose redispatch its latest reconciliation holds back until `retryAt`, counted against its cause's cap. */
export type HeldRetry = Omit<HeldInfraRetry, 'cause'> & { cause: ReconcileCause }

/**
 * The retry a stage's latest reconciliation holds until `retryAt`. An infrastructure cause counts against its own cap; a
 * charged cause, such as an incomplete result held to a limit's reset, against the stage's reconciliation budget.
 */
export function heldRetry(run: Run, stage: string, now: number): HeldRetry | undefined {
  const infra = heldInfraRetry(run.events, stage, now)
  if (infra) return infra
  const latest = (run.events ?? []).filter(event => event.kind === 'reconcile' && event.stage === stage).at(-1)
  if (!latest?.retryAt || latest.cause === undefined || !isCharged(latest) || !(Date.parse(latest.retryAt) > now)) return undefined
  return { stage, cause: latest.cause, attempt: spentReconciliations(run, stage), cap: MAX_STAGE_RECONCILIATIONS, retryAt: latest.retryAt }
}

// The limits that stopped every started worker, read from each worker's own last turn. The stop hook's record names
// the transcript; otherwise the Workflow records of the profile the request's supervisor ran in do. A worker without a
// readable transcript, or one that ended any other way, leaves the stop charged: then there is no list.
function providerLimits(runDir: string, started: string[]): (ProviderLimit & { profileDir?: string })[] | undefined {
  const locators = new Map<string, (requestId: string) => string[] | undefined>()
  const limits: (ProviderLimit & { profileDir?: string })[] = []
  for (const path of started) {
    let profileDir: unknown
    try { profileDir = JSON.parse(readFileSync(`${path}.supervisor`, 'utf8')).profileDir } catch { profileDir = undefined }
    const key = typeof profileDir === 'string' ? profileDir : ''
    let locate = locators.get(key)
    if (!locate) locators.set(key, locate = workerTranscriptLocator(runDir, key || undefined))
    const transcripts = locate(basename(path, '.json'))
    const found = transcripts && readProviderLimit(transcripts)
    if (!found) return undefined
    limits.push(key ? { ...found, profileDir: key } : found)
  }
  return limits
}
