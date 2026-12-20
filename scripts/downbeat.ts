#!/usr/bin/env tsx
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { assertExecutablePlan, assertModelPolicy, CORRECTNESS_QUESTION, parsePlan, SPECIALISTS, type Plan } from './plan.js'
import { abandonRun, amendRun, clearClaim, configuredRunMcp, reconcileRun, revalidateReviews, defaultProvision, advanceStage, execute, merge, prepare, runMcpServers, status, summarize, sweep, waitingStages, type HeldRetry } from './runner.js'
import { DispatchPending, grantedMcpServers, planMcpGrants, shellWords } from './transport.js'
import { completeWorker, startWorker } from './workflow.js'
import { nativeTransport, recordDeliveryFailure } from './native.js'
import { setupWorkers } from './worker-setup.js'
import { stopWorkerFromWorkflow } from './worker-lifecycle.js'
import { resolvedConfig } from './runtime-config.js'
import { epicStatus } from './epic-status.js'
import { bindSession, checkpoint } from './checkpoint.js'
import { assertCappedChecks } from './check-guard.js'
import { quotaGate, quotaOf, quotaOverlay, type QuotaDecision } from './quota.js'
import { exclusiveOwner, parseExclusiveArguments, runExclusive } from './host-lock.js'
import { finishOrphanedHandIns, retireInfraStops, workerEndingReader } from './infra-retry.js'
import { handInFinishedNotice } from './hand-in.js'
import { infraRetryText } from './report.js'
import { assertNoModelOverride } from './model-override.js'
import { analyzeBash, cappedCommand, guardSettings, uncappedReason, type VitestStart } from '../hooks/vitest-guard.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(scriptDir, '..')

// Configuration layers live at the repository root, so a command run from a subdirectory still finds them.
function repositoryRoot(cwd: string): string {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return cwd }
}

function assertPlanMcpGrants(plan: Plan, planPath: string, repository: string, profileDir: string): void {
  grantedMcpServers(planMcpGrants(plan), configuredRunMcp({ repository, planPath }, pluginRoot, profileDir))
}

const EXCLUSIVE_REFUSED_EXIT = 2

// Neither the worker hooks nor the plugin's vitest guard follow the wrapper's arguments, so the wrapper keeps the cap.
function uncappedVitestRefusal(starts: readonly VitestStart[], maxWorkers: number): string | undefined {
  const hit = starts.find(start => start.capped === false)
  if (!hit) return undefined
  return `downbeat exclusive: \`${hit.words.join(' ')}\` starts vitest in ${hit.dir} with no worker cap (${uncappedReason(hit, maxWorkers)}); wrap \`${cappedCommand(hit, maxWorkers)}\` instead`
}

// A worker's Bash call starts outside its worktree and changes into it inside the command, so the directory vitest
// starts in, not the wrapper's own, names the run and stage the slot is held for.
function ownerDirectory(starts: readonly VitestStart[], cwd: string): string {
  return starts.find(start => start.dir !== null)?.dir ?? cwd
}

async function exclusive(args: string[]): Promise<number> {
  const { waitSeconds, role, command } = parseExclusiveArguments(args)
  const cwd = process.cwd()
  const settings = guardSettings(cwd)
  const starts = analyzeBash(shellWords(...command), cwd, { limit: settings.maxWorkers }).hits
  const refusal = settings.enabled ? uncappedVitestRefusal(starts, settings.maxWorkers) : undefined
  if (refusal) {
    process.stderr.write(`${refusal}\n`)
    return EXCLUSIVE_REFUSED_EXIT
  }
  return runExclusive({ command, cwd, owner: exclusiveOwner(repositoryRoot(ownerDirectory(starts, cwd)), role), waitSeconds })
}

// Like retirement, finishing a hand-in never fails a controller pass. It runs first, so a hand-in it saves is never
// retired as a worker that stopped without completing; retirement also leaves alone one it could not finish yet, unless
// the step failed for a reason other than a busy run lock: those stages are returned and retired.
async function finishHandInsFromRecords(runDir: string): Promise<Set<string>> {
  const unfinished = new Set<string>()
  try {
    for (const finish of await finishOrphanedHandIns(runDir)) {
      if (finish.outcome === 'finished') process.stderr.write(`${handInFinishedNotice(finish.stage, finish.request, finish.state)}\n`)
      else if (finish.outcome === 'deferred') process.stderr.write(`downbeat: stage ${finish.stage}: hand-in of request ${finish.request} not finished from its record yet; the next pass tries again: ${finish.error}\n`)
      else {
        unfinished.add(finish.stage)
        process.stderr.write(`downbeat: stage ${finish.stage}: hand-in of request ${finish.request} not finished from its record: ${finish.error}\n`)
      }
    }
  } catch (error) { process.stderr.write(`downbeat: hand-ins not finished from their records: ${error instanceof Error ? error.message : String(error)}\n`) }
  return unfinished
}

// Retirement never fails a controller pass: what it could not do is named here, and the next pass tries again.
async function retireStoppedWorkers(runDir: string, profileDir: string, unfinished: ReadonlySet<string>): Promise<void> {
  try {
    for (const retirement of await retireInfraStops(runDir, profileDir, Date.now(), unfinished)) {
      if (retirement.outcome === 'failed') process.stderr.write(`downbeat: stage ${retirement.stage}: infrastructure retry not recorded: ${retirement.error}\n`)
    }
  } catch (error) { process.stderr.write(`downbeat: infrastructure retries skipped: ${error instanceof Error ? error.message : String(error)}\n`) }
}

const SWEEP_USAGE = 'usage: downbeat.ts sweep [--apply [--discard <branch>]...]'

function parseSweepArguments(args: readonly string[]): { apply: boolean; discard: string[] } {
  const discard: string[] = []
  let apply = false
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--apply') apply = true
    else if (args[index] === '--discard' && args[index + 1]) discard.push(args[++index])
    else throw new Error(SWEEP_USAGE)
  }
  if (discard.length && !apply) throw new Error(SWEEP_USAGE)
  return { apply, discard }
}

// A stage starts once its own dependencies have merged and a lifecycle slot is free, so a pass names what the others wait for.
function waitingOutput(runDir: string): Record<string, unknown> {
  const waiting = waitingStages(runDir)
  return waiting.length ? { waitingStages: Object.fromEntries(waiting.map(({ stage, reason }) => [stage, reason])) } : {}
}

function reportRetrying(retrying: readonly HeldRetry[] = []): void {
  for (const retry of retrying) process.stderr.write(`stage ${retry.stage}: ${infraRetryText(retry.attempt, retry.cap, retry.cause, retry.retryAt)}\n`)
}

async function main(argv: string[]): Promise<void> {
  const [command, path, ...rest] = argv
  if (command === 'exclusive') { process.exitCode = await exclusive(argv.slice(1)); return }
  const profileDir = process.env.CLAUDE_CONFIG_DIR ?? resolve(process.env.HOME ?? '', '.claude')
  if ((command === 'setup' || command === 'unsetup') && !path) { console.log(JSON.stringify(setupWorkers(pluginRoot, profileDir, command === 'unsetup'))); return }
  if (command === 'worker-stop' && path && rest.length === 1) {
    await stopWorkerFromWorkflow(profileDir, resolve(path), resolve(rest[0])); console.log(JSON.stringify({ stopped: resolve(path) })); return
  }
  if (command === 'amend' && path && rest.length === 1) {
    const reason = readFileSync(0, 'utf8').trim()
    const source = readFileSync(rest[0], 'utf8')
    assertPlanMcpGrants(parsePlan(source), resolve(rest[0]), status(resolve(path)).repository, profileDir)
    console.log(JSON.stringify(summarize(amendRun(resolve(path), source, reason)))); return
  }
  if (command === 'reconcile' && path && rest.length === 1) {
    console.log(JSON.stringify(summarize(reconcileRun(resolve(path), rest[0], readFileSync(0, 'utf8').trim(), Date.now(), profileDir, workerEndingReader(resolve(path), profileDir))))); return
  }
  if (command === 'clear-claim' && path && rest.length === 1) {
    console.log(JSON.stringify(summarize(clearClaim(resolve(path), rest[0], readFileSync(0, 'utf8').trim())))); return
  }
  if (command === 'revalidate-review' && path && rest.length === 1) {
    console.log(JSON.stringify(summarize(revalidateReviews(resolve(path), rest[0], readFileSync(0, 'utf8').trim())))); return
  }
  if (command === 'abandon' && path && !rest.length) {
    console.log(JSON.stringify(summarize(abandonRun(resolve(path), readFileSync(0, 'utf8').trim())))); return
  }
  if (command === 'sweep') {
    const { apply, discard } = parseSweepArguments(argv.slice(1))
    console.log(JSON.stringify(sweep(process.cwd(), apply, discard), null, 2)); return
  }
  if (command === 'delivery-failed' && path && !rest.length) { console.log(JSON.stringify(recordDeliveryFailure(resolve(path), readFileSync(0, 'utf8').trim()))); return }
  if (command === 'config' && !path) { console.log(JSON.stringify(resolvedConfig(repositoryRoot(process.cwd()), scriptDir, profileDir))); return }
  if (command === 'epic-status' && path && !rest.length) { console.log(JSON.stringify(epicStatus(resolve(path), process.cwd()))); return }
  if (command === 'checkpoint' && path && (!rest.length || (rest.length === 1 && rest[0] === '--resumed'))) {
    const runDir = resolve(path)
    const sessionId = process.env.CLAUDE_CODE_SESSION_ID
    console.log(JSON.stringify(checkpoint(runDir, { pluginRoot, profileDir, sessionId, resumed: rest[0] === '--resumed', quota: () => quotaGate({ pluginRoot, profileDir, runDir, sessionId }) }))); return
  }
  // review-standalone loads the Agent SDK, which no other command may load at startup.
  if (command === 'review-scope') {
    const { reviewScopeCli } = await import('./review-standalone.js')
    console.log(JSON.stringify(reviewScopeCli(argv.slice(1)))); return
  }
  if (command === 'review-run' && !path) {
    const { runReview } = await import('./review-standalone.js')
    console.log(JSON.stringify(await runReview(JSON.parse(readFileSync(0, 'utf8')), { pluginRoot, profileDir }))); return
  }
  const selectedStage = command === 'run-stage' && rest.length === 1 ? rest[0] : undefined
  if (rest.length && !selectedStage) throw new Error('Unexpected arguments')
  if (command === 'run-stage' && !selectedStage) throw new Error('usage: downbeat.ts run-stage <run-dir> <stage>')
  if (command === 'roles' && !path) { console.log(JSON.stringify({ correctness: CORRECTNESS_QUESTION, ...SPECIALISTS }, null, 2)); return }
  if (!path || !['validate', 'prepare', 'run', 'run-stage', 'serial-run', 'status', 'merge', 'worker-start', 'worker-complete'].includes(command)) throw new Error('usage: downbeat.ts roles | validate <plan.yaml> | prepare <plan.yaml> | run <run-dir> | run-stage <run-dir> <stage> | serial-run <run-dir> | amend <run-dir> <plan.yaml> | reconcile <run-dir> <stage> | clear-claim <run-dir> <stage> | abandon <run-dir> | setup | unsetup | status <run-dir> | merge <run-dir> | sweep [--apply [--discard <branch>]...] | config | checkpoint <run-dir> [--resumed] | epic-status <epic-dir> | review-scope [--base <ref>] [--plan <plan.yaml> [--stage <id>|--integration]] [--spec <plan.yaml|spec.md>] | review-run < request.json | exclusive [--wait <seconds>] [--role <role>] -- <command…>')
  if (command === 'worker-start' || command === 'worker-complete') {
    console.log(JSON.stringify(command === 'worker-start' ? startWorker(resolve(path)) : completeWorker(resolve(path), readFileSync(0, 'utf8'))))
    return
  }
  if (command === 'validate') {
    const plan = parsePlan(readFileSync(path, 'utf8'))
    assertExecutablePlan(plan)
    assertModelPolicy(plan)
    const repository = repositoryRoot(process.cwd())
    assertCappedChecks(plan, repository)
    assertPlanMcpGrants(plan, resolve(path), repository, profileDir)
    console.log(JSON.stringify({ valid: true, name: plan.name, stages: plan.stages.length }))
    return
  }
  if (command === 'prepare') {
    assertPlanMcpGrants(parsePlan(readFileSync(path, 'utf8')), resolve(path), repositoryRoot(process.cwd()), profileDir)
    const prepared = prepare(resolve(path), process.cwd())
    console.log(JSON.stringify({ runDir: prepared.runDir, ...summarize(prepared.run) }))
    return
  }
  if (command === 'status' || command === 'merge') {
    console.log(JSON.stringify(summarize(command === 'merge' ? merge(resolve(path), { profileDir }) : status(resolve(path)))))
    return
  }
  const run = status(resolve(path))
  // Each pass command warns here, not in advanceStage, which the Workflow continuation calls with nowhere to print.
  if (run.pluginRoot && run.pluginRoot !== pluginRoot) process.stderr.write(`downbeat: this run was prepared under ${run.pluginRoot} and is now running under ${pluginRoot}\n`)
  // A refused grant ends the pass before it binds a session, claims a stage or writes a request.
  const catalog = runMcpServers(resolve(path), run, configuredRunMcp(run, pluginRoot, profileDir), pluginRoot)
  // Read once with the layers above, so a layer edited during the pass never holds the gate.
  const gapHunt = resolvedConfig(run.repository, scriptDir, profileDir).gapHunt === true
  assertNoModelOverride({ command, runDir: resolve(path), run, env: process.env, profileDir, sessionId: process.env.CLAUDE_CODE_SESSION_ID })
  // The binding lets the compaction hook, the checkpoint mod's compaction instructions, worker usage lookup and the
  // claims running Workflows hold on their requests find this run from the session; without one, nothing is claimed.
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID
  if (sessionId) {
    try { bindSession(profileDir, sessionId, resolve(path), pluginRoot) }
    catch (error) { process.stderr.write(`downbeat: session binding skipped: ${error instanceof Error ? error.message : String(error)}\n`) }
  }

  // The gate asks this session whether Claude Code can wait out a limit for the Workflow it launches.
  const workflow = nativeTransport(resolve(path), pluginRoot, profileDir, catalog, command === 'serial-run' ? 'serial' : 'workflow', { quota: () => quotaGate({ pluginRoot, profileDir, runDir: resolve(path), sessionId }), gapHunt, sessionId })
  const progress = (message: string) => { process.stderr.write(`${message}\n`) }
  const host = { transport: workflow, provision: defaultProvision, progress, profileDir, gapHunt }
  // Every controller output carries the quota decision the transport's own gate acted on, or the run's when it has
  // none. A stop that held requests back reports the pass blocked on quota, unless the run is already blocked: that
  // error stays and the stop rides along as `quota`. Without a reading, dispatch is not gated, and stderr says so.
  let runQuota: QuotaDecision | undefined
  const quota = (): QuotaDecision => quotaOf(host.transport) ?? (runQuota ??= quotaGate({ pluginRoot, profileDir, runDir: resolve(path), repository: run.repository, sessionId }))
  type Batch = { held?: string[]; waiting?: string[]; limitStopped?: Array<{ id: string }>; retrying?: HeldRetry[] }
  const quotaOutput = (blocked: boolean, batch?: Batch): Record<string, unknown> => {
    const decision = quota()
    if (decision.state === 'unknown' || decision.state === 'off') process.stderr.write(`downbeat: quota ${decision.state} (${decision.reason}); dispatch is not gated\n`)
    return quotaOverlay(decision, blocked ? [] : batch?.held ?? [], batch?.waiting, batch?.limitStopped?.map(stopped => stopped.id))
  }
  const unfinished = await finishHandInsFromRecords(resolve(path))
  await retireStoppedWorkers(resolve(path), profileDir, unfinished)
  if (selectedStage) {
    try { await advanceStage(resolve(path), selectedStage, host) }
    catch (error) {
      if (error instanceof DispatchPending) { /* the stage waits on a worker or a slot */ }
      else if (status(resolve(path)).stages[selectedStage]?.status !== 'blocked') throw error
      else {
        // The stage is blocked: reported like `run` reports a blocked run, with the quota decision beside it.
        const message = error instanceof Error ? error.message : String(error)
        process.stderr.write(`downbeat: ${message}\n`)
        console.log(JSON.stringify({ ...summarize(status(resolve(path))), error: message, ...quotaOutput(true) }))
        process.exitCode = 1
        return
      }
    }
    const result = status(resolve(path))
    const batch: Batch = workflow.batch()
    reportRetrying(batch.retrying)
    console.log(JSON.stringify({ ...summarize(result), ...waitingOutput(resolve(path)), workflow: batch, ...quotaOutput(result.status === 'blocked', batch) }))
    if (batch.held?.length) process.exitCode = 1
    return
  }
  const result = await execute(resolve(path), host)
  const batch: Batch | undefined = result.status === 'running' ? workflow.batch() : undefined
  reportRetrying(batch?.retrying)
  const overlay = quotaOutput(result.status === 'blocked', batch)
  console.log(JSON.stringify({ ...summarize(result), ...waitingOutput(resolve(path)), ...(batch ? { workflow: batch } : {}), ...overlay }))
  if (result.status === 'blocked' || overlay.status === 'blocked') process.exitCode = 1
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(`downbeat: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
