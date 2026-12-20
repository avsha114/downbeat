import { assertStagePlan, stagePlanHash } from './stage-contract.js'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { writeAtomicFile } from './atomic-file.js'
import { advanceStage, configuredRunMcp, defaultProvision, RunGrantRefusal, runMcpServers, status, type Run, type RunnerHost } from './runner.js'
import { nativeTransport } from './native.js'
import { fingerprint, readRequest } from './workflow.js'
import { acquireRunLock, integrationGrantsBetween } from './journal.js'
import { DispatchPending } from './transport.js'
import type { Continuation } from './pipeline.js'
import { quotaGate } from './quota.js'

type ContinuationScope = Pick<Continuation, 'stage' | 'planHash' | 'generation'>

// A failing gate check that names test files no stage owns grants them by moving the integration contract to a new plan
// revision in the same pass. The Workflow item ends there; the parent's next run dispatches the repair under it.
function grantedSince(run: Run, scope: ContinuationScope): string | undefined {
  if ((run.stages[scope.stage]?.generation ?? 0) !== scope.generation) return undefined
  return integrationGrantsBetween(run.events, scope.stage, scope.planHash, stagePlanHash(run, scope.stage))?.join('; ')
}

function waitingForRepair(scope: ContinuationScope, completed: string, reason: string): Continuation {
  return { stage: scope.stage, completed, planHash: scope.planHash, generation: scope.generation, status: 'waiting', next: null, reason }
}

type RunServers = { servers: Record<string, McpServerConfig> } | { refusal: string }

// Resolved from the configuration as a pass resolves it, so a catalog change reaches the next request. A refusal writes
// nothing, so the completion stays durable for the install that prepared the run.
function configuredRunServers(runDir: string, run: Run, pluginRoot: string, profileDir: string): RunServers {
  try { return { servers: runMcpServers(runDir, run, () => configuredRunMcp(run, pluginRoot, profileDir), pluginRoot) } }
  catch (error) {
    if (error instanceof RunGrantRefusal) return { refusal: error.message }
    throw error
  }
}

export async function advanceNativeRequest(path: string, pluginRoot: string, profileDir: string, provision: RunnerHost['provision'] = defaultProvision, checkHost: Pick<RunnerHost, 'hostLock' | 'environmentRetryDelayMs'> = {}): Promise<Continuation> {
  const request = readRequest(path)
  const scope = request.dispatch.controller
  if (!scope || request.engine !== 'workflow' || resolve(path) !== join(scope.runDir, 'requests', `${request.id}.json`)) throw new Error('Request has no Workflow continuation scope')
  if (!existsSync(`${path}.complete`) || existsSync(`${path}.cancelled`)) throw new Error('Continuation requires a durable, unsuperseded completion')
  let run = status(scope.runDir)
  const granted = grantedSince(run, scope)
  if (granted !== undefined) return waitingForRepair(scope, request.id, granted)
  assertStagePlan(scope.runDir, run, scope.stage, scope.planHash)
  if (stagePlanHash(run, scope.stage) !== scope.planHash || (run.stages[scope.stage]?.generation ?? 0) !== scope.generation) throw new Error('Stale continuation revision')
  if (existsSync(`${path}.advance`)) return JSON.parse(readFileSync(`${path}.advance`, 'utf8'))
  const configured = configuredRunServers(scope.runDir, run, pluginRoot, profileDir)
  if ('refusal' in configured) return { stage: scope.stage, completed: request.id, planHash: scope.planHash, generation: scope.generation, status: 'blocked', next: null, reason: configured.refusal }
  const accepted = run.receipts.some(receipt => receipt.stage === scope.stage && receipt.session === `workflow-request:${request.id}`)
  if (!accepted && run.stages[scope.stage]?.requestId !== request.id) throw new Error('Request does not own this stage continuation')
  if (!accepted && JSON.parse(readFileSync(`${path}.complete`, 'utf8')).treeHash !== fingerprint(request.dispatch.worktree)) throw new Error('Worktree changed before accepting completion')
  let reason = ''
  if (run.stages[scope.stage].requestId === request.id && !['passed', 'merged', 'blocked'].includes(run.stages[scope.stage].status)) {
    const transport = nativeTransport(scope.runDir, pluginRoot, profileDir, configured.servers, 'workflow', { continuation: true, concurrency: run.concurrency })
    try { await advanceStage(scope.runDir, scope.stage, { transport, provision, progress() {}, profileDir, ...checkHost }, request.id) }
    catch (error) { reason = error instanceof Error ? error.message : String(error); if (!(error instanceof DispatchPending) && status(scope.runDir).stages[scope.stage].status !== 'blocked') throw error }
  }
  const release = acquireRunLock(scope.runDir, 5000)
  try {
    run = status(scope.runDir)
    const entry = run.stages[scope.stage]
    const grantedNow = grantedSince(run, scope)
    if (grantedNow !== undefined) return waitingForRepair(scope, request.id, reason || grantedNow)
    if (stagePlanHash(run, scope.stage) !== scope.planHash || (entry.generation ?? 0) !== scope.generation) throw new Error('Stage revision changed while advancing')
    if (existsSync(`${path}.advance`)) return JSON.parse(readFileSync(`${path}.advance`, 'utf8'))
    const result: Continuation = { stage: scope.stage, completed: request.id, planHash: scope.planHash, generation: scope.generation, status: 'waiting', next: null, reason }
    if (entry.claim) return result
    if (['passed', 'merged'].includes(entry.status)) result.status = 'passed'
    else if (entry.status === 'blocked') { result.status = 'blocked'; result.reason = entry.error ?? entry.review.reason }
    else if (entry.requestId && entry.requestId !== request.id && run.active[scope.stage]) {
      const next = readRequest(join(scope.runDir, 'requests', `${entry.requestId}.json`))
      if (next.dispatch.controller?.stage !== scope.stage || next.dispatch.controller.planHash !== scope.planHash || next.dispatch.controller.generation !== scope.generation) throw new Error('Next request escaped its stage revision')
      result.status = 'next'
      result.next = { id: next.id, role: next.dispatch.role, round: next.dispatch.controller.round }
      result.reason = entry.checkError ?? ''
      // The stage's next worker is new paid work. At a quota stop it stays written and unstarted for the next
      // controller pass, and the answer is not persisted, so a retried complete asks the gate again.
      const quota = quotaGate({ pluginRoot, profileDir, repository: run.repository, runDir: scope.runDir })
      if (quota.state === 'stop') Object.assign(result, { status: 'quota', next: null, reason: quota.reason })
    }
    if (result.status !== 'waiting' && result.status !== 'quota') writeAtomicFile(`${path}.advance`, JSON.stringify(result))
    return result
  } finally { release() }
}
