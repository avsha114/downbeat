import { Ajv } from 'ajv'
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SPECIALISTS } from './plan.js'
import type { ReconcileCause, Run } from './runner.js'

const string = { type: 'string' }
const revision = { type: 'string', pattern: '^[0-9a-f]{40}$' }
// A sanity bound on persisted counters, deliberately NOT the repair-round policy budget.
// Binding stored data to the policy constant forks the on-disk format every time the policy
// moves: a journal written under a higher budget stops parsing the moment the budget drops,
// which strands a live run rather than merely refusing it another repair.
export const PERSISTED_ROUND_CEILING = 1000
// Every kind downbeat itself writes. Closing the list keeps an out-of-band edit from inventing
// a kind that the reconciliation-budget filter would silently ignore.
const eventKinds = ['contract-amendment', 'reconcile', 'review-revalidation', 'claim-released', 'checkpoint', 'quota-stop', 'check-wait', 'abandon', 'branch-discard', 'integration-files']
const checkWaitReasons = ['lock', 'foreign', 'exit-75']
// Reconciliations are charged against the per-stage budget only when the interruption leaves
// the WORK in doubt. An event with no cause is charged, conservatively.
const reconcileCauses = ['worker-stopped', 'partial-result', 'controller-killed', 'never-started', 'provider-limit', 'infra-network', 'infra-auth', 'parent-exit']
const checkpointModes = ['mod', 'below-floor', 'fallback', 'disabled', 'resumed']
const roles = ['correctness', ...Object.keys(SPECIALISTS), 'gap-hunt']
const finding = {
  type: 'object', additionalProperties: false,
  required: ['id', 'severity', 'file', 'description', 'evidence', 'fixedWhen', 'reviewer'],
  properties: {
    ...Object.fromEntries(['id', 'file', 'description', 'evidence', 'fixedWhen'].map(key => [key, string])),
    severity: { enum: ['blocker', 'major', 'minor'] }, reviewer: { enum: roles },
  },
}
const review = {
  type: 'object', additionalProperties: false, required: ['rounds', 'open', 'notes', 'reviewers', 'status', 'reason'],
  properties: {
    rounds: { type: 'integer', minimum: 0, maximum: PERSISTED_ROUND_CEILING },
    open: { type: 'array', items: finding }, notes: { type: 'array', items: finding },
    reviewers: { type: 'array', uniqueItems: true, items: { enum: roles } },
    status: { enum: ['review', 'repair', 'passed', 'blocked'] }, reason: string,
    roundBase: { type: 'object', additionalProperties: false, required: ['round', 'commit'], properties: { round: { type: 'integer', minimum: 1, maximum: PERSISTED_ROUND_CEILING }, commit: revision } },
  },
}
const processId = { type: 'integer', minimum: 1 }
const nonNegativeInteger = { type: 'integer', minimum: 0 }
const checkWait = {
  type: 'object', additionalProperties: false, required: ['check', 'reason', 'since'],
  properties: {
    check: string, reason: { enum: checkWaitReasons }, since: string, retryAt: string,
    holder: { type: 'object', additionalProperties: false, required: ['runId', 'stage', 'check', 'pid'], properties: { runId: string, stage: string, check: string, pid: processId, pgid: processId } },
    foreign: { type: 'array', items: processId }, ignored: { type: 'array', items: processId },
    attempts: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1 },
  },
}
const stage = {
  type: 'object', additionalProperties: false,
  required: ['worktree', 'branch', 'base', 'status', 'review', 'implementationDone', 'checksPassed'],
  properties: {
    contractPlanHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    workerHead: revision, environmentBlocked: { type: 'boolean' },
    ordinal: { type: 'integer', minimum: 1 }, generation: { type: 'integer', minimum: 0 }, checkpointHead: revision, recoveryNote: string, worktree: string, branch: string, base: revision, reviewBase: revision,
    status: { enum: ['pending', 'running', 'passed', 'merged', 'blocked'] }, review,
    implementationDone: { type: 'boolean' }, checksPassed: { type: 'boolean' }, head: revision,
    error: string, checkError: string, checkedTree: string, failedTree: string, checkWait,
    requestId: { type: 'string', pattern: '^[a-f0-9]{32}$' },
    // pidStart qualifies the pid with its wall-clock start time, so a recycled number cannot
    // masquerade as the original owner; it is optional because a start time cannot always be read.
    claim: { type: 'object', additionalProperties: false, required: ['token', 'pid'], properties: { token: string, pid: { type: 'integer', minimum: 2 }, checkPid: { type: 'integer', minimum: 2 }, pidStart: string } },
  },
}
const validate = new Ajv({ allErrors: true }).compile<Run>({
  type: 'object', additionalProperties: false,
  required: ['version', 'id', 'repository', 'planPath', 'planHash', 'parentBranch', 'parentHead', 'branch', 'worktree', 'status', 'stages', 'receipts', 'active'],
  properties: {
    version: { const: 2 }, id: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,80}$' },
    concurrency: { type: 'integer', minimum: 1, maximum: 16 },
    storage: { const: 'runs' },
    ...Object.fromEntries(['repository', 'worktreeHome', 'runHome', 'planPath', 'planHash', 'parentBranch', 'branch', 'worktree', 'error', 'pluginRoot'].map(key => [key, string])),
    pluginDrift: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['copy', 'differing', 'tracked'], properties: { copy: string, differing: { type: 'integer', minimum: 0 }, tracked: { type: 'integer', minimum: 0 } } } },
    released: { type: 'object', additionalProperties: false, required: ['removed', 'retained'], properties: { removed: { type: 'array', items: string }, retained: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['target', 'reason'], properties: { target: string, reason: string } } } } },
    numberedStages: { type: 'boolean' }, planRevision: { type: 'string', pattern: '^plan-revision-[a-f0-9]+\\.yaml$' }, events: { type: 'array', items: { type: 'object', required: ['kind', 'reason', 'at'], additionalProperties: false, properties: { ...Object.fromEntries(['stage', 'reason', 'at', 'previousHash', 'planHash', 'window', 'resetsAt', 'retryAt', 'branch', 'check', 'log'].map(key => [key, string])), files: { type: 'array', minItems: 1, items: string }, kind: { enum: eventKinds }, cause: { enum: reconcileCauses }, mode: { enum: checkpointModes }, wait: { enum: checkWaitReasons }, attempt: { type: 'integer', minimum: 1 }, head: revision, commits: nonNegativeInteger, dirty: nonNegativeInteger } } }, parentHead: revision, integratedHead: revision,
    status: { enum: ['ready', 'running', 'blocked', 'awaiting-merge', 'merged', 'abandoned'] },
    stages: { type: 'object', additionalProperties: stage },
    active: { type: 'object', additionalProperties: { enum: ['implementer', ...roles] } },
    receipts: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      required: ['stage', 'role', 'round', 'result', 'session', 'costUsd', 'usage', 'durationMs', 'treeHash'],
      properties: {
        served: { type: 'object', additionalProperties: false, required: ['models', 'source'], properties: {
          models: { type: 'array', items: string }, claudeCodeVersion: string, source: { const: 'transcript' },
          fallbacks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['from', 'to'], properties: { from: string, to: string, category: string } } },
          efforts: { type: 'array', items: string },
        } },
        model: string, effort: { enum: ['low', 'medium', 'high', 'xhigh', 'max'] }, modelReason: string, generation: { type: 'integer', minimum: 0 }, stage: string, role: { enum: ['implementer', ...roles] }, round: { type: 'integer', minimum: 0, maximum: PERSISTED_ROUND_CEILING }, result: {}, session: string, costUsd: { type: ['number', 'null'], minimum: 0 }, usage: {}, durationMs: { type: 'number', minimum: 0 }, treeHash: string, filed: { type: 'boolean' },
      },
    } },
  },
})

export function parseJournal(source: string): Run {
  const value: unknown = JSON.parse(source)
  if (!validate(value)) throw new Error(`Invalid run journal: ${new Ajv().errorsText(validate.errors)}`)
  for (const stage of Object.values(value.stages)) {
    if (stage.checksPassed && !stage.checkedTree) throw new Error('Passing checks lack a source fingerprint')
    if (['passed', 'merged'].includes(stage.status) && (stage.review.status !== 'passed' || stage.review.open.length > 0 || !stage.checksPassed || !stage.head)) throw new Error('Completed stage lacks passing evidence')
  }
  return value
}

/** A reconcile cause recording that an infrastructure failure, not the worker, ended a stage's workers. */
export type InfraCause = Extract<ReconcileCause, 'infra-network' | 'infra-auth' | 'parent-exit' | 'provider-limit'>

// Network and authentication failures share one cap. A limit is retried at its reset and has none; one that names no
// reset is never retried automatically.
const INFRA_RETRY_CAPS: Readonly<Record<InfraCause, number | null>> = { 'infra-network': 30, 'infra-auth': 30, 'parent-exit': 2, 'provider-limit': null }
const SHARED_INFRA_CAPS: readonly (readonly InfraCause[])[] = [['infra-network', 'infra-auth']]

type RunEvents = Run['events']

export function isInfraCause(cause: string | undefined): cause is InfraCause {
  return cause !== undefined && Object.hasOwn(INFRA_RETRY_CAPS, cause)
}

/** How many times a stage may be retried for `cause`; null when only a limit's reset bounds it. */
export function infraRetryCap(cause: InfraCause): number | null {
  return INFRA_RETRY_CAPS[cause]
}

function sharesInfraCap(cause: InfraCause, other: InfraCause): boolean {
  return cause === other || SHARED_INFRA_CAPS.some(group => group.includes(cause) && group.includes(other))
}

/** How many of the stage's reconciliations count against the cap that `cause` counts against. */
export function infraRetryCount(events: RunEvents, stage: string, cause: InfraCause): number {
  return (events ?? []).filter(event => event.kind === 'reconcile' && event.stage === stage && isInfraCause(event.cause) && sharesInfraCap(event.cause, cause)).length
}

/** A stage's infrastructure retries: how many its last cause's cap has counted, that cap, and when the last may dispatch. */
export interface InfraRetries { count: number; cap: number | null; lastCause: InfraCause; retryAt?: string }

export function stageInfraRetries(events: RunEvents, stage: string): InfraRetries | undefined {
  const last = (events ?? []).filter(event => event.kind === 'reconcile' && event.stage === stage && isInfraCause(event.cause)).at(-1)
  if (!last || !isInfraCause(last.cause)) return undefined
  return { count: infraRetryCount(events, stage, last.cause), cap: infraRetryCap(last.cause), lastCause: last.cause, ...(last.retryAt ? { retryAt: last.retryAt } : {}) }
}

/** A stage whose redispatch its latest reconciliation holds back until `retryAt`. */
export interface HeldInfraRetry { stage: string; cause: InfraCause; attempt: number; cap: number | null; retryAt: string }

export function heldInfraRetry(events: RunEvents, stage: string, now: number): HeldInfraRetry | undefined {
  const latest = (events ?? []).filter(event => event.kind === 'reconcile' && event.stage === stage).at(-1)
  if (!latest?.retryAt || !isInfraCause(latest.cause) || !(Date.parse(latest.retryAt) > now)) return undefined
  return { stage, cause: latest.cause, attempt: latest.attempt ?? infraRetryCount(events, stage, latest.cause), cap: infraRetryCap(latest.cause), retryAt: latest.retryAt }
}

/** The reason the run's latest `abandon` event records; undefined for a run never abandoned. */
export function abandonReason(run: Pick<Run, 'events'>): string | undefined {
  return (run.events ?? []).filter(event => event.kind === 'abandon').at(-1)?.reason
}

/** How many files the run's `integration-files` events have granted the integration repair. */
export function grantedIntegrationFileCount(events: RunEvents): number {
  return (events ?? []).filter(event => event.kind === 'integration-files').reduce((count, event) => count + (event.files?.length ?? 0), 0)
}

/**
 * The reasons of the `integration-files` events that moved `stage`'s contract from revision `from` to `to`, oldest first;
 * undefined when nothing moved it or another change, such as an amendment, did.
 */
export function integrationGrantsBetween(events: RunEvents, stage: string, from: string, to: string): string[] | undefined {
  let revision = from
  const reasons: string[] = []
  for (const event of events ?? []) {
    if (event.kind !== 'integration-files' || event.stage !== stage || event.previousHash !== revision || !event.planHash) continue
    revision = event.planHash
    reasons.push(event.reason)
  }
  return reasons.length && revision === to ? reasons : undefined
}

export function runDirectory(run: Pick<Run, 'repository' | 'runHome' | 'id'>): string {
  return join(run.runHome ?? run.repository, '.downbeat', 'runs', run.id)
}

/** Takes the run lock in `runDir`, waiting up to `waitMs` for another holder, and returns its release. */
export function acquireRunLock(runDir: string, waitMs = 0): () => void {
  const path = join(runDir, 'runner.lock')
  let descriptor: number
  const deadline = Date.now() + waitMs
  while (true) {
    try { descriptor = openSync(path, 'wx', 0o600); break }
    catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error
      if (Date.now() < deadline) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); continue }
      const pid = Number(readFileSync(path, 'utf8'))
      if (!Number.isInteger(pid) || pid <= 1) throw new Error('Invalid run lock; inspect it before recovery')
      throw new Error(`Run is already owned by process ${pid}`)
    }
  }
  writeFileSync(descriptor, String(process.pid))
  return () => { closeSync(descriptor); unlinkSync(path) }
}
