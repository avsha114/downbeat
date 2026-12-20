import { Ajv } from 'ajv'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { nativeTransport } from './native.js'
import { advanceNativeRequest } from './native-continuation.js'
import { pipelineItem, pipelineScript } from './pipeline.js'
import { advanceStage, amendRun, execute, prepare, reconcileRun, revalidateReviews, status, waitingStages } from './runner.js'
import { completeWorker, readRequest, startWorker, type Request } from './workflow.js'
import { setupWorkers, workerAgentType } from './worker-setup.js'
import * as journal from './journal.js'
import * as reviews from './review.js'
import { sessionsDirectory } from './checkpoint.js'
import { quotaContinuation, quotaGate } from './quota.js'
import { checkFailedError, notCheckedError, worktreeChangedError } from './hand-in.js'

interface FileReadHook {
  /** Runs after each file-system read the code under test makes, so a test can land another process's write between two of them. */
  observer?: (read: { kind: 'readdir' | 'readFile' | 'exists'; path: string }) => void
}
const fileReads = vi.hoisted((): FileReadHook => ({}))
type FileWrite = { kind: 'open'; path: string; flags: string } | { kind: 'writeFile'; path: string } | { kind: 'rename'; path: string; destination: string }
interface FileWriteHook {
  /** Runs before each file-system write the code under test makes, so a test can see what its target held then. */
  observer?: (write: FileWrite) => void
}
const fileWrites = vi.hoisted((): FileWriteHook => ({}))
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const observed = (kind: 'readdir' | 'readFile' | 'exists', path: unknown) => { fileReads.observer?.({ kind, path: String(path) }) }
  const readdirSync = (...args: Parameters<typeof actual.readdirSync>) => { try { return actual.readdirSync(...args) } finally { observed('readdir', args[0]) } }
  const readFileSync = (...args: Parameters<typeof actual.readFileSync>) => { try { return actual.readFileSync(...args) } finally { observed('readFile', args[0]) } }
  const existsSync = (...args: Parameters<typeof actual.existsSync>) => { try { return actual.existsSync(...args) } finally { observed('exists', args[0]) } }
  const openSync = (...args: Parameters<typeof actual.openSync>) => { fileWrites.observer?.({ kind: 'open', path: String(args[0]), flags: String(args[1] ?? 'r') }); return actual.openSync(...args) }
  const writeFileSync = (...args: Parameters<typeof actual.writeFileSync>) => { fileWrites.observer?.({ kind: 'writeFile', path: String(args[0]) }); return actual.writeFileSync(...args) }
  const renameSync = (...args: Parameters<typeof actual.renameSync>) => { fileWrites.observer?.({ kind: 'rename', path: String(args[0]), destination: String(args[1]) }); return actual.renameSync(...args) }
  const interposed = { readdirSync, readFileSync, existsSync, openSync, writeFileSync, renameSync }
  return { ...actual, ...interposed, default: { ...actual, ...interposed } }
})

const plugin = resolve('..')
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const review = { complete: true, findings: [], resolved: [], summary: 'Verified' }
const implemented = { complete: true, summary: 'Implemented' }
function planWithStages(count = 2) {
  const plan = fixturePlan()
  plan.coreReviewer.mcp = []
  plan.stages = Array.from({ length: count }, (_, index) => ({ ...structuredClone(plan.stages[0]), id: `s${index}`, files: [`s${index}.txt`], implementer: { ...plan.stages[0].implementer, mcp: [] }, checks: [{ name: 'file exists', command: `test -f s${index}.txt`, timeoutSec: 5 }] }))
  return plan
}
/**
 * A prepared run after its first pass. With `parentSession`, every pass runs in the live parent session PARENT_SESSION,
 * whose transcript the fixture starts empty, so the scripts a pass offers stay claimed while that session may run them.
 */
async function fixture(plan = planWithStages(), options: { parentSession?: boolean; concurrency?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'downbeat-pipeline-')); roots.push(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'fixture')
  const { runDir } = prepare(join(root, 'plan.yaml'), root)
  const profile = join(root, 'profile')
  setupWorkers(plugin, profile)
  if (options.parentSession) startParentSession(runDir, profile)
  const transportOptions = { ...(options.parentSession ? { sessionId: PARENT_SESSION } : {}), ...(options.concurrency ? { concurrency: options.concurrency } : {}) }
  const host = () => ({ transport: nativeTransport(runDir, plugin, profile, {}, 'workflow', transportOptions), provision() {}, progress() {} })
  const initial = host()
  await execute(runDir, initial)
  const batch = initial.transport.batch()
  const scripts = batchScripts(batch)
  const scriptPaths = (batch as { scriptPaths?: string[] }).scriptPaths ?? []
  const paths = () => readdirSync(join(runDir, 'requests')).filter(file => file.endsWith('.json')).map(file => join(runDir, 'requests', file))
  const advance = (path: string) => advanceNativeRequest(path, plugin, profile, () => {})
  return { root, runDir, profile, host, scripts, scriptPaths, paths, advance }
}
/** The contents of every Workflow script a batch wrote, one per stage lifecycle. */
function batchScripts(batch: object): string[] {
  return ((batch as { scriptPaths?: string[] }).scriptPaths ?? []).map(path => readFileSync(path, 'utf8'))
}
/** The request each item of a Workflow script binds first. */
function scriptRequests(script: string): string[] {
  return (JSON.parse(/^const items = (.*);$/m.exec(script)![1]) as Array<{ next: { id: string } }>).map(item => item.next.id)
}
async function runScript(script: string, agent: (prompt: string, options: any) => Promise<unknown>) {
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
  const pipeline = (items: unknown[], callback: (item: unknown) => Promise<unknown>) => Promise.all(items.map(item => callback(item).catch(() => null)))
  return await new AsyncFunction('agent', 'pipeline', 'log', script.replace('export const meta', 'const meta'))(agent, pipeline, () => {})
}
/** Runs the stage Workflows side by side, as the parent launches them, and combines their results. */
async function runScripts(scripts: readonly string[], agent: (prompt: string, options: any) => Promise<unknown>) {
  const outcomes: Array<{ results: any[]; incomplete: number }> = await Promise.all(scripts.map(script => runScript(script, agent)))
  return { results: outcomes.flatMap(outcome => outcome.results), incomplete: outcomes.reduce((sum, outcome) => sum + outcome.incomplete, 0) }
}
function requestPath(prompt: string) { return prompt.match(/^Bind request (.+?) with your scoped MCP bind tool/)![1] }
// A repair writes a new value: one that leaves the reviewed tree unchanged is blocked without re-review.
function implement(request: Request) { writeFileSync(join(request.dispatch.worktree, `${request.dispatch.controller!.stage}.txt`), String(request.dispatch.controller!.round + 1)) }
/** The stages a Workflow script's items advance. */
function scriptStages(script: string): string[] {
  return (JSON.parse(/^const items = (.*);$/m.exec(script)![1]) as Array<{ stage: string }>).map(item => item.stage)
}
const PARENT_SESSION = '7a2e4c1d-bbbb-4ccc-8ddd-0123456789ab'
const parentSessionDirectory = (profile: string) => join(profile, 'projects', 'fixture', PARENT_SESSION)
const parentTranscript = (profile: string) => `${parentSessionDirectory(profile)}.jsonl`
const parentSessionProcess = (profile: string) => join(profile, 'sessions', `${process.pid}.json`)
/**
 * What Claude Code keeps of a Workflow still running in a live parent session: the transcript of an agent given
 * `requestPath`, which bound it unless `bound` is false, the run's journal showing it started, and no Workflow record.
 * Returns the session directory.
 */
function runningWorkflowTrace(runDir: string, profile: string, requestPath: string, runId: string, bound = true): string {
  const session = parentSessionDirectory(profile)
  const directory = join(session, 'subagents', 'workflows', runId)
  mkdirSync(directory, { recursive: true })
  const prompt = { type: 'user', message: { role: 'user', content: `Bind request ${requestPath} with your scoped MCP bind tool; its instructions are your assigned task.` } }
  const bind = { type: 'assistant', message: { content: [{ type: 'tool_use', id: `toolu_${runId}`, name: 'mcp__downbeat_worker_0123456789ab_v2_implementer__bind', input: { requestPath } }] } }
  const result = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `toolu_${runId}`, content: JSON.stringify({ handle: 'a'.repeat(48) }) }] } }
  writeFileSync(join(directory, 'agent-a1.jsonl'), `${[prompt, ...(bound ? [bind, result] : [])].map(record => JSON.stringify(record)).join('\n')}\n`)
  writeFileSync(join(directory, 'journal.jsonl'), `${JSON.stringify({ type: 'started', agentId: 'a1' })}\n`)
  writeFileSync(join(runDir, 'parent-sessions.json'), JSON.stringify([PARENT_SESSION]))
  return session
}
/** The parent session as Claude Code records it while it lives: this process, the run's binding and an empty transcript. */
function startParentSession(runDir: string, profile: string): void {
  mkdirSync(join(profile, 'sessions'), { recursive: true })
  writeFileSync(parentSessionProcess(profile), JSON.stringify({ pid: process.pid, sessionId: PARENT_SESSION }))
  writeFileSync(join(runDir, 'parent-sessions.json'), JSON.stringify([PARENT_SESSION]))
  mkdirSync(dirname(parentTranscript(profile)), { recursive: true })
  writeFileSync(parentTranscript(profile), '')
}
/** Appends the parent's Workflow call for a script and its result to the parent transcript, as Claude Code records a launch. */
function recordLaunch(profile: string, scriptPath: string, outcome: 'launched' | 'failed' = 'launched'): void {
  const id = `toolu_${randomBytes(6).toString('hex')}`
  const call = { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Workflow', input: { scriptPath } }] } }
  const content = outcome === 'launched' ? { content: `Workflow launched in background.\nScript file: ${scriptPath}` } : { is_error: true, content: 'Workflow could not start' }
  const result = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, ...content }] } }
  appendFileSync(parentTranscript(profile), `${JSON.stringify(call)}\n${JSON.stringify(result)}\n`)
}
/** Claude Code's record of a Workflow that ran `scriptPath` and ended, its agents given `requestPaths` all stopped. */
function endedWorkflowRecord(profile: string, runId: string, scriptPath: string, requestPaths: readonly string[]): void {
  const directory = join(parentSessionDirectory(profile), 'workflows')
  mkdirSync(directory, { recursive: true })
  const agents = requestPaths.map((path, index) => ({ type: 'workflow_agent', agentId: `e${index}`, state: 'done', promptPreview: `Bind request ${path} with your scoped MCP bind tool; its instructions are your assigned task.` }))
  writeFileSync(join(directory, `${runId}.json`), JSON.stringify({ runId, scriptPath, status: 'completed', workflowProgress: agents }))
}
/**
 * A one-stage run whose implementer request a running Workflow `wf_a` bound and completed, and whose continuation answered
 * by handing the stage's correctness request to that Workflow's item. The persisted answer is held back, as one the
 * continuation has not written yet; `land` writes it.
 */
async function heldBackHandoff() {
  const task = await fixture(planWithStages(1))
  const [handing] = task.paths()
  startWorker(handing); implement(readRequest(handing)); completeWorker(handing, JSON.stringify(implemented))
  runningWorkflowTrace(task.runDir, task.profile, handing, 'wf_a')
  const continuation = await task.advance(handing)
  const handedOver = status(task.runDir).stages.s0.requestId!
  const handoff = `${handing}.advance`
  const answer = readFileSync(handoff, 'utf8')
  rmSync(handoff)
  return { task, handing, continuation, handedOver, handoff, answer, land: () => writeFileSync(handoff, answer) }
}
/** A pass in the parent session: the controller pass, then the batch of Workflow scripts it offers. */
async function parentPass(task: Awaited<ReturnType<typeof fixture>>, beforeBatch?: () => void) {
  const pass = task.host(); await execute(task.runDir, pass)
  beforeBatch?.()
  try { return pass.transport.batch() as { scriptPaths?: string[]; queued?: string[] } }
  finally { delete fileReads.observer }
}
/** The parent session's checkpoint mod heartbeat, reporting the seven-day window at `percentUsed`, resetting in three days. */
function rateLimit(profile: string, percentUsed: number) {
  mkdirSync(sessionsDirectory(profile), { recursive: true })
  const resetsAt = new Date(Date.now() + 72 * 3_600_000).toISOString()
  writeFileSync(join(sessionsDirectory(profile), 'parent.downbeat.mod.json'), JSON.stringify({ protocol: 1, plugin: 'downbeat', interactive: true, at: new Date().toISOString(), rateLimits: [{ kind: 'seven_day', percentUsed, resetsAt }] }))
}

describe('independent Workflow stage lifecycles', () => {
  it('recovers a blocked stage in a second Workflow while the original sibling continues on its pinned contract', async () => {
    const plan = planWithStages()
    const task = await fixture(plan)
    const originalHash = status(task.runDir).planHash
    let releaseSibling!: () => void
    let siblingStarted!: () => void
    const waiting = new Promise<void>(done => { releaseSibling = done })
    const started = new Promise<void>(done => { siblingStarted = done })
    const deadline = setTimeout(releaseSibling, 15000)
    try {
      const original = await runScripts(task.scripts, async prompt => {
        const path = requestPath(prompt); const request = readRequest(path); const id = request.dispatch.controller!.stage
        startWorker(path)
        if (id === 's1' && request.dispatch.role === 'implementer') { siblingStarted(); await waiting }
        if (request.dispatch.role === 'implementer') implement(request)
        completeWorker(path, JSON.stringify(id === 's0' ? { complete: false, status: 'blocked', summary: 'Need extra.txt' } : request.dispatch.role === 'implementer' ? implemented : review))
        const continuation = await task.advance(path)
        if (id === 's1') { expect(continuation.planHash).toBe(originalHash); return continuation }
        expect(continuation.status).toBe('blocked')
        await started
        const sibling = structuredClone(status(task.runDir).stages.s1)
        plan.stages[0].files.push('extra.txt')
        const amended = amendRun(task.runDir, stringify(plan), 'Grant omitted wiring')
        expect(amended.stages.s1).toEqual({ ...sibling, contractPlanHash: originalHash })
        expect(amended.active).toEqual({ s1: 'implementer' })
        // A second amendment must not repin the unaffected original Workflow.
        plan.stages[0].brief += '\nRetain prior implementation.'
        const revised = amendRun(task.runDir, stringify(plan), 'Clarify recovery')
        expect(revised.stages.s1.contractPlanHash).toBe(originalHash)
        await expect(task.advance(path)).rejects.toThrow('Stale')
        const recovery = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', resolve('downbeat.ts'), 'run-stage', task.runDir, 's0'], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile }, stdio: ['ignore', 'pipe', 'pipe'] }))
        const script = readFileSync(recovery.workflow.scriptPath, 'utf8')
        const recovered = await runScript(script, async prompt => {
          const nextPath = requestPath(prompt); const next = readRequest(nextPath)
          expect(next.dispatch.controller).toMatchObject({ stage: 's0', planHash: revised.planHash, generation: 2 })
          startWorker(nextPath)
          if (next.dispatch.role === 'implementer') writeFileSync(join(next.dispatch.worktree, 'extra.txt'), 'wired')
          completeWorker(nextPath, JSON.stringify(next.dispatch.role === 'implementer' ? implemented : review))
          return await task.advance(nextPath)
        })
        expect(recovered.incomplete).toBe(0)
        expect(status(task.runDir).stages.s0.status).toBe('passed')
        expect(status(task.runDir).active).toEqual({ s1: 'implementer' })
        releaseSibling()
        return continuation
      })
      expect(original.incomplete).toBe(1) // Original stage-0 result remains historical.
      const run = status(task.runDir)
      expect(run.stages.s1.status).toBe('passed')
      expect(run.events?.filter(event => event.kind === 'contract-amendment')).toHaveLength(2)
      expect(run.receipts.filter(receipt => receipt.stage === 's1')).toHaveLength(2)
      const integration = task.host(); await execute(task.runDir, integration)
      await runScript(readFileSync((integration.transport.batch() as { scriptPath: string }).scriptPath, 'utf8'), async prompt => {
        const path = requestPath(prompt); startWorker(path); completeWorker(path, JSON.stringify(review)); return task.advance(path)
      })
      expect((await execute(task.runDir, task.host())).status).toBe('awaiting-merge')
    } finally { clearTimeout(deadline); releaseSibling() }
  }, 25000)

  it('rejects amendments to live stages and dependency changes while workers are active', async () => {
    const plan = planWithStages()
    const task = await fixture(plan)
    const before = readFileSync(join(task.runDir, 'run.json'), 'utf8')
    const changed = structuredClone(plan); changed.stages[0].files.push('extra.txt')
    expect(() => amendRun(task.runDir, stringify(changed), 'Change active stage')).toThrow('active workers')
    expect(readFileSync(join(task.runDir, 'run.json'), 'utf8')).toBe(before)
    const path = task.paths().find(path => readRequest(path).dispatch.controller!.stage === 's0')!
    startWorker(path); completeWorker(path, JSON.stringify({ complete: false, summary: 'Missing scope' })); await task.advance(path)
    const blocked = readFileSync(join(task.runDir, 'run.json'), 'utf8')
    changed.stages[0].files.push('s1.txt')
    expect(() => amendRun(task.runDir, stringify(changed), 'Conflicting ownership')).toThrow('ambiguous ownership')
    const dependency = structuredClone(plan); dependency.stages[0].dependsOn = ['s1']
    expect(() => amendRun(task.runDir, stringify(dependency), 'Change scheduling')).toThrow('Cannot change stage dependencies while workers or controller claims are active')
    expect(readFileSync(join(task.runDir, 'run.json'), 'utf8')).toBe(blocked)
    plan.stages[0].files.push('extra.txt')
    amendRun(task.runDir, stringify(plan), 'Independent scope correction')
    const sibling = task.paths().find(path => readRequest(path).dispatch.controller!.stage === 's1')!
    const snapshot = join(task.runDir, 'plan.yaml'); const source = readFileSync(snapshot, 'utf8')
    writeFileSync(snapshot, source + '\n')
    expect(() => startWorker(sibling)).toThrow('Stage contract snapshot changed')
    writeFileSync(snapshot, source)
    expect(startWorker(sibling)).toEqual({ started: readRequest(sibling).id, worktree: readRequest(sibling).dispatch.worktree })
  })

  it('preserves a sibling controller check outcome across a concurrent amendment', async () => {
    const plan = planWithStages()
    plan.stages[1].checks = [{ name: 'wait', command: 'while [ ! -f ../../../../release-check ]; do sleep 0.05; done', timeoutSec: 10 }]
    const task = await fixture(plan)
    const paths = task.paths().sort((a, b) => readRequest(a).dispatch.controller!.stage.localeCompare(readRequest(b).dispatch.controller!.stage))
    startWorker(paths[0]); completeWorker(paths[0], JSON.stringify({ complete: false, summary: 'Missing scope' })); await task.advance(paths[0])
    startWorker(paths[1]); implement(readRequest(paths[1])); completeWorker(paths[1], JSON.stringify(implemented))
    const checking = task.advance(paths[1])
    try {
      for (let attempt = 0; attempt < 100 && !status(task.runDir).stages.s1.claim?.checkPid; attempt++) await delay(10)
      expect(status(task.runDir).stages.s1.claim?.checkPid).toBeGreaterThan(1)
      plan.stages[0].files.push('extra.txt')
      const amended = amendRun(task.runDir, stringify(plan), 'Recover independent blocked stage')
      writeFileSync(join(task.root, 'release-check'), 'done')
      const continuation = await checking
      expect(continuation.status).toBe('next')
      const run = status(task.runDir)
      expect(run.planHash).toBe(amended.planHash)
      expect(run.stages.s0).toEqual(amended.stages.s0)
      expect(run.stages.s1.checksPassed).toBe(true)
      expect(run.stages.s1.claim).toBeUndefined()
      const next = join(task.runDir, 'requests', `${continuation.next!.id}.json`)
      startWorker(next); completeWorker(next, JSON.stringify(review))
      expect((await task.advance(next)).status).toBe('passed')
    } finally { writeFileSync(join(task.root, 'release-check'), 'done'); await checking }
  }, 15000)

  it('dispatches a targeted recovery even when another stage still blocks the run', async () => {
    const plan = planWithStages()
    const task = await fixture(plan)
    for (const path of task.paths()) {
      startWorker(path); completeWorker(path, JSON.stringify({ complete: false, summary: 'Missing scope' })); await task.advance(path)
    }
    const sibling = status(task.runDir).stages.s1
    plan.stages[0].files.push('extra.txt')
    const amended = amendRun(task.runDir, stringify(plan), 'Recover only s0')
    expect(amended.status).toBe('blocked')
    expect(amended.error).toBe(sibling.error)
    const result = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', resolve('downbeat.ts'), 'run-stage', task.runDir, 's0'], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile }, stdio: ['ignore', 'pipe', 'pipe'] }))
    expect(result.status).toBe('blocked')
    expect(result.workflow.scriptPath).toBeTruthy()
    expect(status(task.runDir).active).toEqual({ s0: 'implementer' })
    expect(status(task.runDir).stages.s1).toEqual(sibling)
  })

  it('executes the explicit integration panel through native continuations with its own routes', async () => {
    const plan = planWithStages()
    plan.integration = { brief: 'Verify integrated operations and architecture', risks: ['operations', 'architecture'], reviewers: [
      { role: 'operations', model: 'opus', effort: 'medium', reason: 'Combined environment', mcp: [] },
      { role: 'architecture', model: 'opus', effort: 'high', reason: 'Combined invariants', mcp: [] },
    ] }
    const task = await fixture(plan)
    await runScripts(task.scripts, async prompt => {
      const path = requestPath(prompt); const request = readRequest(path)
      startWorker(path)
      if (request.dispatch.role === 'implementer') implement(request)
      completeWorker(path, JSON.stringify(request.dispatch.role === 'implementer' ? implemented : review))
      return await task.advance(path)
    })
    const integration = task.host(); await execute(task.runDir, integration)
    const script = readFileSync((integration.transport.batch() as { scriptPath: string }).scriptPath, 'utf8')
    const roles: string[] = []
    const result = await runScript(script, async (prompt, options) => {
      const path = requestPath(prompt); const request = readRequest(path)
      roles.push(request.dispatch.role)
      expect(options.phase).toBe('Verify')
      expect(options.model).toBe(request.dispatch.model)
      expect(options.effort).toBe(request.dispatch.effort)
      startWorker(path); completeWorker(path, JSON.stringify(review))
      return await task.advance(path)
    })
    expect(result.incomplete).toBe(0)
    expect(roles).toEqual(['correctness', 'operations', 'architecture'])
    expect((await execute(task.runDir, task.host())).status).toBe('awaiting-merge')
  })
  it('hands the gate\'s gap-hunt to its own route from the continuation that sees the panel pass', async () => {
    const plan = planWithStages()
    plan.integration = { brief: 'Verify integrated operations', risks: ['operations'], reviewers: [{ role: 'operations', model: 'opus', effort: 'medium', reason: 'Combined environment', mcp: [] }] }
    const task = await fixture(plan)
    // The parent's pass plans the gate's route from this layer; the continuation reads it when the panel passes.
    writeFileSync(join(task.profile, 'orchestrate-plan.config.json'), JSON.stringify({ gapHunt: true }))
    const settle = (scripts: readonly string[], seen: Array<{ role: string; options: any }> = []) => runScripts(scripts, async (prompt, options) => {
      const path = requestPath(prompt); const request = readRequest(path)
      seen.push({ role: request.dispatch.role, options })
      startWorker(path)
      if (request.dispatch.role === 'implementer') implement(request)
      completeWorker(path, JSON.stringify(request.dispatch.role === 'implementer' ? implemented : review))
      return await task.advance(path)
    })
    const stages: Array<{ role: string; options: any }> = []
    await settle(task.scripts, stages)
    expect(stages.map(({ role }) => role)).not.toContain('gap-hunt')
    const integration = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', resolve('downbeat.ts'), 'run', task.runDir], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile }, stdio: ['ignore', 'pipe', 'pipe'] }))
    const seen: Array<{ role: string; options: any }> = []
    const result = await settle([readFileSync(integration.workflow.scriptPath, 'utf8')], seen)
    expect(result.incomplete).toBe(0)
    expect(seen.map(({ role }) => role)).toEqual(['correctness', 'operations', 'gap-hunt'])
    expect(seen[2].options).toMatchObject({ phase: 'Verify', model: 'opus', effort: 'high', label: '_integration: gap-hunt' })
    expect(seen[2].options.agentType).toMatch(/-reviewer-v2$/)
    expect((await execute(task.runDir, task.host())).status).toBe('awaiting-merge')
  })
  it('routes gap-hunt only at the plan\'s gate while the pass has it on, and counts its worker in the gate\'s dispatch bound', () => {
    const request = (stage: string) => ({ id: 'a'.repeat(32), beforeHash: '', agentType: '', dispatch: { role: 'correctness', model: 'opus', effort: 'high', worktree: tmpdir(), prompt: '', mcp: [], controller: { runDir: tmpdir(), stage, planHash: 'b'.repeat(64), generation: 0, round: 0 } } }) as Request
    const profile = join(tmpdir(), 'downbeat-pipeline-profile')
    const plan = planWithStages()
    plan.coreReviewer.effort = 'medium'
    const gate = pipelineItem(request('_integration'), plan, plugin, profile, true)
    const stage = pipelineItem(request('s0'), planWithStages(), plugin, profile, true)
    const sole = pipelineItem(request('s0'), planWithStages(1), plugin, profile, true)
    const off = pipelineItem(request('_integration'), plan, plugin, profile, false)
    const unset = pipelineItem(request('s0'), planWithStages(1), plugin, profile)
    expect([gate, stage, sole, off, unset].map(item => Object.hasOwn(item.routes, 'gap-hunt:initial'))).toEqual([true, false, true, false, false])
    expect(gate.routes['gap-hunt:initial']).toMatchObject({ model: 'opus', effort: 'medium', phase: 'Verify', label: '_integration: gap-hunt' })
    // A gate round can add gap-hunt's re-review to its panel, the gate adds the hunt itself, and the hunt keeps two
    // repair rounds after its own. Every other item keeps the plain bounds and carries no round field.
    const kept = reviews.MAX_REPAIR_ROUNDS + 2
    expect([gate, stage, sole, off, unset].map(item => [item.limit, item.rounds])).toEqual([[(kept + 1) * 3, kept], [(reviews.MAX_REPAIR_ROUNDS + 1) * 2, undefined], [(kept + 1) * 3, kept], [(reviews.MAX_REPAIR_ROUNDS + 1) * 2, undefined], [(reviews.MAX_REPAIR_ROUNDS + 1) * 2, undefined]])
    expect([stage, off, unset].map(item => Object.hasOwn(item, 'rounds'))).toEqual([false, false, false])
  })
  it('routes every role to its per-role worker definition with that role\'s planned effort', () => {
    const request = { id: 'a'.repeat(32), beforeHash: '', agentType: '', dispatch: { role: 'implementer', model: 'opus', effort: 'low', worktree: tmpdir(), prompt: '', mcp: [], controller: { runDir: tmpdir(), stage: 's0', planHash: 'b'.repeat(64), generation: 0, round: 0 } } } as Request
    const profile = join(tmpdir(), 'downbeat-pipeline-profile')
    const plan = planWithStages(1)
    plan.coreReviewer.effort = 'high'
    plan.stages[0].implementer = { model: 'opus', effort: 'low', mcp: [], repair: { model: 'opus', effort: 'medium' } }
    plan.stages[0].risks = ['operations']
    plan.stages[0].reviewers = [{ role: 'operations', model: 'opus', effort: 'xhigh', reason: 'Exercises a specialist effort', mcp: [] }]
    const { routes } = pipelineItem(request, plan, plugin, profile, true)
    const implementer = workerAgentType(plugin, profile, 'implementer')
    const reviewer = workerAgentType(plugin, profile, 'reviewer')
    expect(Object.fromEntries(Object.entries(routes).map(([key, route]) => [key, { agentType: (route as { agentType: string }).agentType, effort: (route as { effort: string }).effort }]))).toEqual({
      'implementer:initial': { agentType: implementer, effort: 'low' },
      'implementer:repair': { agentType: implementer, effort: 'medium' },
      'correctness:initial': { agentType: reviewer, effort: 'high' },
      'operations:initial': { agentType: reviewer, effort: 'xhigh' },
      'gap-hunt:initial': { agentType: reviewer, effort: 'high' },
    })
    expect(implementer).toMatch(/-implementer-v2$/)
    expect((routes['gap-hunt:initial'] as { agentType: string }).agentType).toMatch(/-reviewer-v2$/)
  })
  it('bounds a continuation\'s repair counter by the rounds its item allows, in each route\'s schema and in the script', async () => {
    const request = (stage: string) => ({ id: 'a'.repeat(32), beforeHash: '', agentType: '', dispatch: { role: 'correctness', model: 'opus', effort: 'high', worktree: tmpdir(), prompt: '', mcp: [], controller: { runDir: tmpdir(), stage, planHash: 'b'.repeat(64), generation: 0, round: 0 } } }) as Request
    const profile = join(tmpdir(), 'downbeat-pipeline-profile')
    const plan = planWithStages()
    const max = reviews.MAX_REPAIR_ROUNDS
    const items: Array<[ReturnType<typeof pipelineItem>, number]> = [[pipelineItem(request('_integration'), plan, plugin, profile, true), max + 2], [pipelineItem(request('s0'), plan, plugin, profile, true), max], [pipelineItem(request('_integration'), plan, plugin, profile, false), max]]
    const handoff = (item: ReturnType<typeof pipelineItem>, round: number) => ({ stage: item.stage, completed: 'a'.repeat(32), planHash: item.planHash, generation: item.generation, status: 'next', next: { id: 'c'.repeat(32), role: 'correctness', round }, reason: '' })
    const outcome = async (item: ReturnType<typeof pipelineItem>, round: number) => {
      let step = 0
      const { results } = await runScript(pipelineScript('x', '/tmp/run', [item], 1), async () => step++ ? { ...handoff(item, round), completed: 'c'.repeat(32), status: 'passed', next: null } : handoff(item, round))
      return results[0].status === 'passed' ? 'passed' : results[0].reason
    }
    for (const [item, rounds] of items) {
      expect(Object.values(item.routes).map(route => [rounds, rounds + 1].map(round => new Ajv().validate((route as { schema: object }).schema, handoff(item, round))))).toEqual(Object.keys(item.routes).map(() => [true, false]))
      expect([await outcome(item, rounds), await outcome(item, rounds + 1)]).toEqual(['passed', 'Error: Invalid repair counter'])
    }
  })
  it.each([
    ['its hunt is pending', 'gap-hunt:0'],
    ['it owns an open finding', 'implementer:1'],
  ])('still plans the gate\'s gap-hunt after gapHunt is turned off while %s', async (_case, cut) => {
    const hunted = { id: 'gh-1', severity: 'blocker', file: 's0.txt', description: 'Hunted defect', evidence: 'Synthetic reproduction', fixedWhen: 'Repair verified' }
    const task = await fixture(planWithStages(1))
    const layer = (gapHunt: boolean) => writeFileSync(join(task.profile, 'orchestrate-plan.config.json'), JSON.stringify({ gapHunt }))
    // A controller pass as `downbeat.ts run` builds one from the setting it resolved.
    const pass = async (gapHunt: boolean) => {
      const host = { transport: nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow', { gapHunt }), provision() {}, progress() {}, profileDir: task.profile, gapHunt }
      await execute(task.runDir, host)
      return readFileSync((host.transport.batch() as { scriptPath: string }).scriptPath, 'utf8')
    }
    let stopped = false
    const settle = (script: string) => runScript(script, async prompt => {
      const path = requestPath(prompt); const request = readRequest(path); const { role } = request.dispatch; const { round } = request.dispatch.controller!
      // The Workflow ends before this worker starts, a quota stop say, and the owner turns the paid critic off.
      if (`${role}:${round}` === cut && !stopped) { stopped = true; layer(false); return null }
      startWorker(path)
      if (role === 'implementer') implement(request)
      completeWorker(path, JSON.stringify(role === 'implementer' ? implemented : role === 'gap-hunt' ? { ...review, ...(round ? { resolved: ['gh-1'] } : { findings: [hunted] }) } : review))
      return await task.advance(path)
    })
    layer(true)
    await settle(await pass(true))
    const result = await settle(await pass(false))
    expect(result.incomplete, JSON.stringify(result.results)).toBe(0)
    expect(status(task.runDir).stages.s0.status).toBe('passed')
  })
  const last = reviews.MAX_REPAIR_ROUNDS
  it.each([
    ['in the Workflow that ran the hunt', '', [`implementer:${last + 1}`, `correctness:${last + 1}`, `gap-hunt:${last + 1}`]],
    // Gap-hunt owns no finding by then, so only its filed report still makes the item the gate's.
    ['and the repair of what that repair broke in a Workflow planned after gapHunt is turned off', `implementer:${last + 2}`, [`implementer:${last + 1}`, `correctness:${last + 1}`, `gap-hunt:${last + 1}`, `implementer:${last + 2}`, `correctness:${last + 2}`]],
  ])('runs a hunt in the gate panel\'s last round, the repair it keeps after it %s', async (_case, cut, after) => {
    const finding = (id: string) => ({ id, severity: 'major', file: 's0.txt', description: `Defect ${id}`, evidence: 'Synthetic reproduction', fixedWhen: 'Repair verified' })
    const task = await fixture(planWithStages(1))
    const layer = (gapHunt: boolean) => writeFileSync(join(task.profile, 'orchestrate-plan.config.json'), JSON.stringify({ gapHunt }))
    const pass = async (gapHunt: boolean) => {
      const host = { transport: nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow', { gapHunt }), provision() {}, progress() {}, profileDir: task.profile, gapHunt }
      await execute(task.runDir, host)
      return readFileSync((host.transport.batch() as { scriptPath: string }).scriptPath, 'utf8')
    }
    const seen: string[] = []
    let stopped = false
    const settle = (script: string) => runScript(script, async (prompt, options) => {
      const path = requestPath(prompt); const request = readRequest(path); const { role } = request.dispatch; const { round } = request.dispatch.controller!
      if (`${role}:${round}` === cut && !stopped) { stopped = true; layer(false); return null }
      seen.push(`${role}:${round}`)
      startWorker(path)
      if (role === 'implementer') implement(request)
      // The panel files a new major in every round before its last; the hunt files one there, which its re-check closes.
      // With a cut, the hunt's repair breaks something correctness files and the next round repairs.
      const panel = { ...review, resolved: round ? [`c-${round - 1}`] : [], findings: round < last ? [finding(`c-${round}`)] : [] }
      const later = cut && round === last + 1 ? { ...review, findings: [finding('c-new')] } : cut && round === last + 2 ? { ...review, resolved: ['c-new'] } : review
      completeWorker(path, JSON.stringify(role === 'implementer' ? implemented : role === 'gap-hunt' ? { ...review, ...(round === last ? { findings: [finding('gh-1')] } : { resolved: ['gh-1'] }) } : round <= last ? panel : later))
      const continuation = await task.advance(path)
      // A Workflow worker returns only the structured output its route's schema admits.
      if (!new Ajv().validate(options.schema, continuation)) throw new Error(`Continuation outside its route's schema: ${JSON.stringify(continuation)}`)
      return continuation
    })
    layer(true)
    let result = await settle(await pass(true))
    if (cut) result = await settle(await pass(false))
    expect(result.incomplete, JSON.stringify(result.results)).toBe(0)
    expect(seen).toEqual([...Array.from({ length: last + 1 }, (_, round) => [`implementer:${round}`, `correctness:${round}`]).flat(), `gap-hunt:${last}`, ...after])
    expect(status(task.runDir).stages.s0.status).toBe('passed')
  }, 60000)
  it('plans no gap-hunt route at the gate from a pass with gapHunt off or unset before any hunt has begun', async () => {
    const task = await fixture(planWithStages(1))
    const planned = (script: string) => (JSON.parse(/^const items = (.*);$/m.exec(script)![1]) as Array<{ routes: object }>).map(item => Object.hasOwn(item.routes, 'gap-hunt:initial'))
    const pass = async (gapHunt: boolean) => {
      const host = { transport: nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow', { gapHunt }), provision() {}, progress() {}, profileDir: task.profile, gapHunt }
      await execute(task.runDir, host)
      return readFileSync((host.transport.batch() as { scriptPath: string }).scriptPath, 'utf8')
    }
    expect([task.scripts[0], await pass(false), await pass(true)].map(planned)).toEqual([[false], [false], [true]])
  })
  it('shows the gate\'s hunt the panel findings the controller filed, not those of a journey report it rejected, after the amendment that recovers the stage', async () => {
    const plan = planWithStages(1)
    plan.stages[0].risks = ['user-experience']
    plan.stages[0].reviewers = [{ role: 'user-experience', model: 'opus', effort: 'medium', reason: 'Verify journey', mcp: [] }]
    plan.stages[0].journeys = [{ id: 'switch', url: 'http://localhost:3000', steps: ['Switch'], expected: ['Changed'] }]
    const task = await fixture(plan)
    writeFileSync(join(task.profile, 'orchestrate-plan.config.json'), JSON.stringify({ gapHunt: true }))
    const finding = (id: string) => ({ id, severity: 'blocker', file: 's0.txt', description: `Defect ${id}`, evidence: 'Synthetic reproduction', fixedWhen: 'Repair verified' })
    const journey = { id: 'switch', status: 'passed', evidence: 'Synthetic outcome' }
    let generation = 0
    let hunt = ''
    const settle = (script: string) => runScript(script, async prompt => {
      const path = requestPath(prompt); const request = readRequest(path); const { role } = request.dispatch; const { round } = request.dispatch.controller!
      startWorker(path)
      if (role === 'implementer') writeFileSync(join(request.dispatch.worktree, 's0.txt'), `${generation}:${round}`)
      if (role === 'gap-hunt') hunt = request.dispatch.prompt
      // Filed in round 0. In round 1 the journey reviewer calls a blocked journey complete: completion accepts the
      // report, and only the controller rejects it.
      completeWorker(path, JSON.stringify(role === 'implementer' ? implemented
        : role === 'correctness' ? { ...review, findings: generation || round ? [] : [finding('c-1')], resolved: round ? ['c-1'] : [] }
        : role === 'user-experience' ? { ...review, ...(!generation && round ? { findings: [finding('ux-rejected')], journeys: [{ ...journey, status: 'blocked' }] } : { journeys: [journey] }) }
        : review))
      return await task.advance(path)
    })
    await settle(task.scripts[0])
    expect(status(task.runDir).stages.s0.error).toBe('Blocked or skipped journeys cannot be reported as complete')
    plan.stages[0].acceptance.push('s0.txt ends with a newline')
    amendRun(task.runDir, stringify(plan), 'Acceptance names the newline')
    generation = 1
    const host = { transport: nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow', { gapHunt: true }), provision() {}, progress() {}, profileDir: task.profile, gapHunt: true }
    await execute(task.runDir, host)
    await settle(readFileSync((host.transport.batch() as { scriptPath: string }).scriptPath, 'utf8'))
    const run = status(task.runDir)
    expect(run.stages.s0.status).toBe('passed')
    // Each review receipt records whether the controller filed its report; an implementer's has none to file.
    expect(run.receipts.map(({ role, round, generation, filed }) => `${role}:${round}:${generation}:${filed}`)).toEqual([
      'implementer:0:0:undefined', 'correctness:0:0:true', 'user-experience:0:0:true',
      'implementer:1:0:undefined', 'correctness:1:0:false', 'user-experience:1:0:false',
      'implementer:1:1:undefined', 'correctness:1:1:true', 'user-experience:1:1:true', 'gap-hunt:1:1:true',
    ])
    const panel = hunt.split('\n\n').find(part => part.startsWith('PANEL FINDINGS (never re-report):'))!
    expect(panel).toContain('"reviewer":"correctness","id":"c-1","severity":"blocker"')
    expect(panel).not.toContain('ux-rejected')
  })
  it('finishes A including a repair while B is still implementing, then retains integration as a separate gate', async () => {
    const task = await fixture()
    const events: string[] = []
    let releaseB!: () => void
    const aPassed = new Promise<void>(done => { releaseB = done })
    const deadline = setTimeout(releaseB, 15000)
    try {
      const result = await runScripts(task.scripts, async (prompt, options) => {
        const path = requestPath(prompt); const request = readRequest(path); const scope = request.dispatch.controller!
        startWorker(path)
        events.push(`${scope.stage}:${request.dispatch.role}:${scope.round}:start`)
        expect(options.phase).toBe(request.dispatch.role === 'implementer' ? 'Implement' : 'Review')
        if (request.dispatch.role === 'implementer') {
          if (scope.stage === 's1') { await aPassed; expect(status(task.runDir).stages.s0.status).toBe('passed') }
          implement(request)
        }
        const finding = { id: 'fix', severity: 'major', file: 's0.txt', description: 'Needs repair', evidence: 'Fixture', fixedWhen: 'Repaired' }
        const result = request.dispatch.role === 'implementer' ? implemented : scope.stage === 's0' ? { ...review, findings: scope.round === 0 ? [finding] : [], resolved: scope.round > 0 ? ['fix'] : [] } : review
        completeWorker(path, JSON.stringify(result))
        const continuation = await task.advance(path)
        events.push(`${scope.stage}:${continuation.status}`)
        if (scope.stage === 's0' && continuation.status === 'passed') releaseB()
        return continuation
      })
      expect(result.incomplete).toBe(0)
      expect(events.indexOf('s0:passed')).toBeLessThan(events.indexOf('s1:correctness:0:start'))
      expect(status(task.runDir).stages.s0.review.rounds).toBe(1)
      expect(status(task.runDir).receipts).toHaveLength(6)
      const integration = task.host()
      expect((await execute(task.runDir, integration)).status).toBe('running')
      const script = readFileSync((integration.transport.batch() as { scriptPath: string }).scriptPath, 'utf8')
      await runScript(script, async (prompt, options) => {
        expect(options.phase).toBe('Verify')
        const path = requestPath(prompt); startWorker(path); completeWorker(path, JSON.stringify(review)); return await task.advance(path)
      })
      expect((await execute(task.runDir, task.host())).status).toBe('awaiting-merge')
    } finally { clearTimeout(deadline); releaseB() }
  }, 25000)

  it('lets B complete and preserves its journal writes while A runs a slow claimed check', async () => {
    const plan = planWithStages()
    plan.stages[0].checks[0] = { name: 'wait for B', command: 'while [ ! -f ../../../../release-check ]; do sleep 0.05; done', timeoutSec: 10 }
    const task = await fixture(plan)
    const paths = task.paths().sort((a, b) => readRequest(a).dispatch.controller!.stage.localeCompare(readRequest(b).dispatch.controller!.stage))
    for (const path of paths) { startWorker(path); implement(readRequest(path)); completeWorker(path, JSON.stringify(implemented)) }
    const checking = task.advance(paths[0])
    try {
      for (let attempt = 0; attempt < 100 && !status(task.runDir).stages.s0.claim?.checkPid; attempt++) await delay(10)
      expect(status(task.runDir).stages.s0.claim?.checkPid).toBeGreaterThan(1)
      journal.acquireRunLock(task.runDir)()
      const amended = structuredClone(plan); amended.stages[0].files.push('extra.txt')
      expect(() => amendRun(task.runDir, stringify(amended), 'Cannot amend during checks')).toThrow('claims')
      expect(() => reconcileRun(task.runDir, 's0', 'Cannot replace live checks')).toThrow('still alive')
      const next = await task.advance(paths[1])
      const path = join(task.runDir, 'requests', `${next.next!.id}.json`)
      startWorker(path); completeWorker(path, JSON.stringify(review))
      expect((await task.advance(path)).status).toBe('passed')
      expect(status(task.runDir).stages.s0.claim?.checkPid).toBeGreaterThan(1)
    } finally { writeFileSync(join(task.root, 'release-check'), 'done'); await checking }
    expect(status(task.runDir).stages.s1.status).toBe('passed')
    expect(status(task.runDir).receipts.filter(receipt => receipt.stage === 's1')).toHaveLength(2)
    expect(status(task.runDir).stages.s0.checksPassed).toBe(true)
  }, 20000)

  it('starts two of four independent stages and the other two once those lifecycles end, with at most two workers at once', async () => {
    const task = await fixture(planWithStages(4))
    const startedStages = () => [...new Set(task.paths().map(path => readRequest(path).dispatch.controller!.stage))].sort()
    expect(startedStages()).toEqual(['s0', 's1'])
    expect(task.scripts).toHaveLength(2)
    let active = 0; let peak = 0
    const agent = async (prompt: string) => {
      active++; peak = Math.max(peak, active)
      try {
        await delay(10)
        const path = requestPath(prompt); const request = readRequest(path)
        startWorker(path)
        if (request.dispatch.role === 'implementer') implement(request)
        completeWorker(path, JSON.stringify(request.dispatch.role === 'implementer' ? implemented : review))
        return await task.advance(path)
      } finally { active-- }
    }
    expect((await runScripts(task.scripts, agent)).incomplete).toBe(0)
    const next = task.host(); await execute(task.runDir, next)
    expect([status(task.runDir).stages.s0.status, status(task.runDir).stages.s1.status]).toEqual(['merged', 'merged'])
    const scripts = batchScripts(next.transport.batch())
    expect(scripts).toHaveLength(2)
    expect(startedStages()).toEqual(['s0', 's1', 's2', 's3'])
    expect((await runScripts(scripts, agent)).incomplete).toBe(0)
    expect(peak).toBe(2)
    expect(status(task.runDir).receipts).toHaveLength(8)
  }, 20000)

  it('refuses to bind a third stage lifecycle while two hold their slots, one of them between workers', async () => {
    const task = await fixture(planWithStages(3))
    const [first, second] = task.paths().sort((a, b) => readRequest(a).dispatch.controller!.stage.localeCompare(readRequest(b).dispatch.controller!.stage))
    startWorker(first); implement(readRequest(first)); completeWorker(first, JSON.stringify(implemented))
    expect(await task.advance(first)).toMatchObject({ status: 'next', next: { role: 'correctness' } })
    startWorker(second)
    // Raising the recorded concurrency for one pass leaves a third stage running beyond the budget, as an over-budget journal does.
    const setConcurrency = (concurrency: number) => {
      const journal = JSON.parse(readFileSync(join(task.runDir, 'run.json'), 'utf8'))
      writeFileSync(join(task.runDir, 'run.json'), JSON.stringify({ ...journal, concurrency }))
    }
    setConcurrency(3)
    await expect(advanceStage(task.runDir, 's2', task.host())).rejects.toThrow('Waiting for native worker completion')
    setConcurrency(2)
    const third = task.paths().find(path => readRequest(path).dispatch.controller!.stage === 's2')!
    expect(() => startWorker(third)).toThrow('concurrency budget')
    expect(existsSync(`${third}.started`)).toBe(false)
  })

  it('starts B once A merges while C still runs, re-offers none of C\'s queued workers, and starts the gate only after A, B and C merged', async () => {
    const plan = planWithStages(3)
    plan.stages[1].dependsOn = ['s0']
    const task = await fixture(plan)
    const scriptOf = (scripts: readonly string[], stage: string) => scripts.find(script => scriptStages(script).includes(stage))!
    expect(task.scripts.map(scriptStages).flat().sort()).toEqual(['s0', 's2'])
    expect(waitingStages(task.runDir)).toEqual([{ stage: 's1', reason: 'waits for dependency "s0" (running) to merge' }, { stage: '_integration', reason: 'waits for every stage to merge' }])
    let releaseReview!: () => void
    const reviewReleased = new Promise<void>(done => { releaseReview = done })
    const merged = (id: string) => status(task.runDir).stages[id]?.status === 'merged'
    const running: number[] = []
    const agent = async (prompt: string) => {
      const path = requestPath(prompt); const request = readRequest(path); const { stage } = request.dispatch.controller!
      if (stage === 's2' && request.dispatch.role === 'correctness') await reviewReleased
      if (stage === '_integration') expect(['s0', 's1', 's2'].filter(merged)).toEqual(['s0', 's1', 's2'])
      startWorker(path)
      running.push(Object.values(status(task.runDir).stages).filter(entry => entry.status === 'running').length)
      if (request.dispatch.role === 'implementer') implement(request)
      completeWorker(path, JSON.stringify(request.dispatch.role === 'implementer' ? implemented : review))
      return await task.advance(path)
    }
    const slow = runScript(scriptOf(task.scripts, 's2'), agent)
    try {
      expect((await runScript(scriptOf(task.scripts, 's0'), agent)).incomplete).toBe(0)
      const handing = task.paths().find(path => readRequest(path).dispatch.controller!.stage === 's2' && readRequest(path).dispatch.role === 'implementer')!
      for (let attempt = 0; attempt < 300 && !existsSync(`${handing}.advance`); attempt++) await delay(10)
      runningWorkflowTrace(task.runDir, task.profile, handing, 'wf_c')
      const queued = status(task.runDir).stages.s2.requestId!
      const pass = task.host(); await execute(task.runDir, pass)
      expect(merged('s0')).toBe(true)
      expect(status(task.runDir).stages.s2.status).toBe('running')
      const batch = pass.transport.batch() as { scriptPaths: string[]; scriptPath: string; queued: string[] }
      expect(batch.queued).toEqual([queued])
      expect(batch.scriptPath).toBe(batch.scriptPaths[0])
      const offered = batchScripts(batch)
      expect(offered.map(scriptStages)).toEqual([['s1']])
      expect(offered.join('\n')).not.toContain(queued)
      expect((await runScripts(offered, agent)).incomplete).toBe(0)
      const idle = task.host(); await execute(task.runDir, idle)
      expect(merged('s1')).toBe(true)
      expect(status(task.runDir).stages._integration).toBeUndefined()
      const waiting = idle.transport.batch()
      expect(waiting).toMatchObject({ queued: [queued] })
      expect(waiting).not.toHaveProperty('scriptPaths')
    } finally { releaseReview() }
    expect((await slow).incomplete).toBe(0)
    const gate = task.host(); await execute(task.runDir, gate)
    const gateScripts = batchScripts(gate.transport.batch())
    expect(gateScripts.map(scriptStages)).toEqual([['_integration']])
    expect((await runScripts(gateScripts, agent)).incomplete).toBe(0)
    expect((await execute(task.runDir, task.host())).status).toBe('awaiting-merge')
    expect(Math.max(...running)).toBeLessThanOrEqual(2)
  }, 30000)

  it('offers a handed-over worker again once its Workflow\'s record shows it ended, or once no live session runs it', async () => {
    const task = await fixture(planWithStages(1))
    const [handing] = task.paths()
    startWorker(handing); implement(readRequest(handing)); completeWorker(handing, JSON.stringify(implemented))
    const { next } = await task.advance(handing)
    const offered = async () => {
      const pass = task.host(); await execute(task.runDir, pass)
      return pass.transport.batch() as { scriptPaths?: string[]; queued?: string[] }
    }
    const session = runningWorkflowTrace(task.runDir, task.profile, handing, 'wf_a')
    expect(await offered()).toMatchObject({ queued: [next!.id] })
    const [script] = readdirSync(task.runDir).filter(name => /^workflow-.+\.js$/.test(name))
    mkdirSync(join(session, 'workflows'))
    const record = (state: string) => JSON.stringify({ runId: 'wf_a', scriptPath: join(task.runDir, script), status: 'completed', workflowProgress: [{ type: 'workflow_agent', agentId: 'a1', state, promptPreview: `Bind request ${handing} with your scoped MCP bind tool; its instructions are your assigned task.` }] })
    writeFileSync(join(session, 'workflows', 'wf_a.json'), record('running'))
    expect(await offered()).toMatchObject({ queued: [next!.id] })
    writeFileSync(join(session, 'workflows', 'wf_a.json'), record('done'))
    const ended = await offered()
    expect(ended.queued).toBeUndefined()
    expect(batchScripts(ended).join('\n')).toContain(next!.id)
    rmSync(join(session, 'workflows'), { recursive: true })
    expect(await offered()).toMatchObject({ queued: [next!.id] })
    writeFileSync(`${handing}.supervisor`, JSON.stringify({ profileDir: task.profile }))
    const exited = await offered()
    expect(exited.queued).toBeUndefined()
    expect(batchScripts(exited).join('\n')).toContain(next!.id)
  })

  it('keeps a handed-over worker queued for the running Workflow that bound its handing request, beside an ended Workflow whose record names that request', async () => {
    const task = await fixture(planWithStages(1))
    const [handing] = task.paths()
    // That Workflow's agent was given the handing request and ended without binding it, as a quota continuation at bind does.
    endedWorkflowRecord(task.profile, 'wf_old', task.scriptPaths[0], [handing])
    startWorker(handing); implement(readRequest(handing)); completeWorker(handing, JSON.stringify(implemented))
    const { next } = await task.advance(handing)
    runningWorkflowTrace(task.runDir, task.profile, handing, 'wf_new')
    const pass = task.host(); await execute(task.runDir, pass)
    const batch = pass.transport.batch() as { scriptPaths?: string[]; queued?: string[] }
    expect(batch.queued, 'the running Workflow wf_new binds the handed-over request itself, so it must not be offered again').toEqual([next!.id])
    expect(batchScripts(batch).flatMap(scriptRequests)).not.toContain(next!.id)
  })

  it('keeps the first worker of each script a live parent session launched claimed until its Workflow\'s record shows it ended or no live session can run it', async () => {
    const task = await fixture(planWithStages(2), { parentSession: true })
    expect(task.scriptPaths).toHaveLength(2)
    for (const path of task.scriptPaths) recordLaunch(task.profile, path)
    const [ended, running] = task.scriptPaths.map((path, index) => ({ path, request: scriptRequests(task.scripts[index])[0] }))
    const pass = async () => {
      const host = task.host(); await execute(task.runDir, host)
      const batch = host.transport.batch() as { scriptPaths?: string[]; queued?: string[] }
      return { queued: batch.queued ?? [], offered: batchScripts(batch).flatMap(scriptRequests) }
    }
    const second = await pass()
    for (const { path, request } of [ended, running]) {
      expect(second.offered, `${basename(path)} was launched in the live parent session and may still bind ${request}`).not.toContain(request)
      expect(existsSync(join(task.runDir, 'requests', `${request}.json.started`))).toBe(false)
    }
    expect(second.queued.sort()).toEqual([ended.request, running.request].sort())
    endedWorkflowRecord(task.profile, 'wf_ended', ended.path, [join(task.runDir, 'requests', `${ended.request}.json`)])
    expect(await pass()).toEqual({ queued: [running.request], offered: [ended.request] })
    rmSync(parentSessionProcess(task.profile))
    const afterExit = await pass()
    expect(afterExit.queued).toEqual([])
    expect(afterExit.offered.sort()).toEqual([ended.request, running.request].sort())
  })

  it('offers a script\'s first worker again in the next pass when the live parent session never launched the script or its launch failed', async () => {
    const task = await fixture(planWithStages(3), { parentSession: true, concurrency: 3 })
    expect(task.scriptPaths).toHaveLength(3)
    const [launched, failed, skipped] = task.scriptPaths.map((path, index) => ({ path, request: scriptRequests(task.scripts[index])[0] }))
    recordLaunch(task.profile, launched.path)
    recordLaunch(task.profile, failed.path, 'failed')
    const host = task.host(); await execute(task.runDir, host)
    const batch = host.transport.batch() as { scriptPaths?: string[]; queued?: string[] }
    expect(batch.queued).toEqual([launched.request])
    expect(batchScripts(batch).flatMap(scriptRequests).sort()).toEqual([failed.request, skipped.request].sort())
  })

  it('offers a launched script\'s first worker again once its parent session lives on only in a process resumed after the offer', async () => {
    const task = await fixture(planWithStages(1), { parentSession: true })
    recordLaunch(task.profile, task.scriptPaths[0])
    const [request] = scriptRequests(task.scripts[0])
    // ps reports a process's start to the second, so the resumed process starts a full second after the offer.
    await delay(1100)
    const resumed = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      rmSync(parentSessionProcess(task.profile))
      writeFileSync(join(task.profile, 'sessions', `${resumed.pid}.json`), JSON.stringify({ pid: resumed.pid, sessionId: PARENT_SESSION }))
      const host = task.host(); await execute(task.runDir, host)
      expect(batchScripts(host.transport.batch()).flatMap(scriptRequests)).toEqual([request])
    } finally { resumed.kill() }
  })

  it('offers the third stage beside a running Workflow whose agent has not bound its first worker yet, and that worker again only once the Workflow\'s record shows every agent stopped', async () => {
    const task = await fixture(planWithStages(3), { parentSession: true })
    expect(task.scripts.map(scriptStages).flat().sort()).toEqual(['s0', 's1'])
    const scriptOf = (stage: string) => task.scriptPaths[task.scripts.findIndex(script => scriptStages(script).includes(stage))]
    for (const path of task.scriptPaths) recordLaunch(task.profile, path)
    const [unbound] = scriptRequests(readFileSync(scriptOf('s1'), 'utf8'))
    const unboundPath = join(task.runDir, 'requests', `${unbound}.json`)
    runningWorkflowTrace(task.runDir, task.profile, unboundPath, 'wf_s1', false)
    const settled = await runScript(readFileSync(scriptOf('s0'), 'utf8'), async prompt => {
      const path = requestPath(prompt); const request = readRequest(path)
      startWorker(path)
      if (request.dispatch.role === 'implementer') implement(request)
      completeWorker(path, JSON.stringify(request.dispatch.role === 'implementer' ? implemented : review))
      return await task.advance(path)
    })
    expect(settled.incomplete).toBe(0)
    const pass = async () => {
      const host = task.host(); await execute(task.runDir, host)
      const batch = host.transport.batch() as { scriptPaths?: string[]; queued?: string[] }
      for (const path of batch.scriptPaths ?? []) recordLaunch(task.profile, path)
      return { queued: batch.queued, scripts: batchScripts(batch) }
    }
    const second = await pass()
    expect(second.scripts.flatMap(scriptRequests), 'a running Workflow\'s unbound item request was offered again').not.toContain(unbound)
    expect(second.queued).toEqual([unbound])
    expect(second.scripts.map(scriptStages)).toEqual([['s2']])
    expect(status(task.runDir).stages.s0.status).toBe('merged')
    endedWorkflowRecord(task.profile, 'wf_s1', scriptOf('s1'), [unboundPath])
    expect((await pass()).scripts.flatMap(scriptRequests)).toContain(unbound)
  }, 20000)

  it('leaves a passed stage its controller still claims to a later pass, so a pass in another process neither merges it nor starts its dependent early', async () => {
    const plan = planWithStages(3)
    plan.stages[2].dependsOn = ['s0']
    const task = await fixture(plan, { concurrency: 3 })
    const openRequest = (stage: string) => task.paths().find(path => readRequest(path).dispatch.controller!.stage === stage && !existsSync(`${path}.complete`))!
    const implementer = openRequest('s0')
    startWorker(implementer); implement(readRequest(implementer)); completeWorker(implementer, JSON.stringify(implemented))
    const { next } = await task.advance(implementer)
    const reviewer = join(task.runDir, 'requests', `${next!.id}.json`)
    startWorker(reviewer); completeWorker(reviewer, JSON.stringify(review))
    const parentPassCode = `import { execute } from ${JSON.stringify(pathToFileURL(resolve('runner.ts')).href)}; import { nativeTransport } from ${JSON.stringify(pathToFileURL(resolve('native.ts')).href)};
const [runDir, plugin, profile] = process.argv.slice(1);
const run = await execute(runDir, { transport: nativeTransport(runDir, plugin, profile, {}, 'workflow', { concurrency: 3 }), provision() {}, progress() {} });
console.log(JSON.stringify(Object.fromEntries(Object.entries(run.stages).map(([id, entry]) => [id, entry.status]))));`
    const isPassedUnderClaim = () => { const entry = status(task.runDir).stages.s0; return entry.status === 'passed' && entry.claim !== undefined }
    const acquire = journal.acquireRunLock
    let parentPass: Record<string, string> | undefined
    // The parent pass runs between the controller's save recording s0 passed under its claim and the save releasing it.
    const lock = vi.spyOn(journal, 'acquireRunLock').mockImplementation((runDir, waitMs) => {
      const release = acquire(runDir, waitMs)
      return () => {
        release()
        if (parentPass || !isPassedUnderClaim()) return
        parentPass = JSON.parse(execFileSync(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), '--input-type=module', '-e', parentPassCode, task.runDir, plugin, task.profile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
      }
    })
    try { expect(await task.advance(reviewer)).toMatchObject({ status: 'passed' }) } finally { lock.mockRestore() }
    const run = status(task.runDir)
    const isOnPlanBranch = spawnSync('git', ['merge-base', '--is-ancestor', run.stages.s0.head ?? '', 'HEAD'], { cwd: run.worktree }).status === 0
    expect({ journal: run.stages.s0.status, onPlanBranch: isOnPlanBranch }, 'the journal and the plan branch disagree on s0').toEqual({ journal: isOnPlanBranch ? 'merged' : 'passed', onPlanBranch: isOnPlanBranch })
    expect(run.stages.s2?.status, 's2 started while s0 has not merged').toBeUndefined()
    expect(parentPass).toMatchObject({ s0: 'passed', s1: 'running' })
    const later = task.host(); await execute(task.runDir, later)
    expect(status(task.runDir).stages.s0.status).toBe('merged')
    const dependent = openRequest('s2')
    startWorker(dependent); implement(readRequest(dependent)); completeWorker(dependent, JSON.stringify(implemented))
    expect(await task.advance(dependent)).toMatchObject({ status: 'next', next: { role: 'correctness' } })
  }, 30000)

  it('never lets a pass offer the request a continuation is handing to its running Workflow, even before the handoff is written', async () => {
    const handOver = async (passBeforeHandoff: boolean) => {
      const task = await fixture(planWithStages(1))
      const [handing] = task.paths()
      startWorker(handing); implement(readRequest(handing)); completeWorker(handing, JSON.stringify(implemented))
      const continuationHost = { transport: nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow', { continuation: true, concurrency: 2 }), provision() {}, progress() {}, profileDir: task.profile }
      // The continuation's first half: it advances the stage under its claim, and releases the claim before writing `.advance`.
      await expect(advanceStage(task.runDir, 's0', continuationHost, readRequest(handing).id)).rejects.toThrow('Waiting for native worker completion')
      const handedOver = status(task.runDir).stages.s0.requestId!
      runningWorkflowTrace(task.runDir, task.profile, handing, 'wf_a')
      const early = passBeforeHandoff ? await parentPass(task) : undefined
      const continuation = await task.advance(handing)
      const batch = early ?? await parentPass(task)
      const dispatchers = [batchScripts(batch).flatMap(scriptRequests).includes(handedOver) && 'pass', continuation.next?.id === handedOver && 'continuation'].filter(Boolean)
      return { handedOver, role: readRequest(join(task.runDir, 'requests', `${handedOver}.json`)).dispatch.role, batch, dispatchers }
    }
    const forced = await handOver(true)
    expect(forced.dispatchers, 'the running Workflow binds the handed-over request itself, so the pass must not offer it').toHaveLength(1)
    expect(forced.role).toBe('correctness')
    const control = await handOver(false)
    expect(control.dispatchers).toEqual(['continuation'])
    expect(control.batch.queued).toEqual([control.handedOver])
  }, 30000)

  it('never lets a pass offer the request a continuation hands over when the handoff lands after the pass listed the handoffs and before it decided', async () => {
    const { task, continuation, handedOver, land } = await heldBackHandoff()
    const lockPath = join(task.runDir, 'runner.lock')
    let lockHolder: string | undefined
    let hasLanded = false
    const batch = await parentPass(task, () => {
      fileReads.observer = read => {
        if (read.kind !== 'readdir' || read.path !== join(task.runDir, 'requests')) return
        delete fileReads.observer
        lockHolder = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : undefined
        land(); hasLanded = true
      }
    })
    expect(hasLanded, 'the pass never listed the requests directory for handoffs').toBe(true)
    const dispatchers = [batchScripts(batch).flatMap(scriptRequests).includes(handedOver) && 'pass', continuation.next?.id === handedOver && 'continuation'].filter(Boolean)
    expect(dispatchers, 'the running Workflow binds the handed-over request itself, so the pass must not offer it').toHaveLength(1)
    expect(continuation).toMatchObject({ status: 'next', next: { id: handedOver, role: 'correctness' } })
    expect(batch.queued).toEqual([handedOver])
    expect(lockHolder, 'a continuation persists its handoff under the run lock, which the pass holds while it reads the handoffs').toBe(String(process.pid))
  }, 30000)

  it('never lets a pass offer the request a continuation hands over, whichever of the pass\'s file reads the handoff lands after', async () => {
    const { task, continuation, handedOver, handoff, land } = await heldBackHandoff()
    expect(continuation).toMatchObject({ status: 'next', next: { id: handedOver } })
    const passLandingHandoffAfterRead = async (landingRead: number) => {
      rmSync(handoff, { force: true })
      let reads = 0
      const batch = await parentPass(task, () => { fileReads.observer = () => { if (++reads === landingRead) land() } })
      return { reads, isOffered: batchScripts(batch).flatMap(scriptRequests).includes(handedOver) }
    }
    const unlanded = await passLandingHandoffAfterRead(0)
    expect(unlanded.reads).toBeGreaterThan(1)
    const offeredAfter: number[] = unlanded.isOffered ? [0] : []
    for (let landingRead = 1; landingRead <= unlanded.reads; landingRead++) if ((await passLandingHandoffAfterRead(landingRead)).isOffered) offeredAfter.push(landingRead)
    expect(offeredAfter, 'the running Workflow binds the handed-over request itself, so the pass must not offer it').toEqual([])
  }, 60000)

  it('waits while a continuation in another process holds runner.lock to persist its handoff, then leaves the handed-over request to it', async () => {
    const { task, handedOver, handoff, answer } = await heldBackHandoff()
    const lockPath = join(task.runDir, 'runner.lock')
    const continuationCode = `import { closeSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
const [lock, handoff, answer] = process.argv.slice(1)
const descriptor = openSync(lock, 'wx', 0o600); writeFileSync(descriptor, String(process.pid)); process.stdout.write('held\\n')
setTimeout(() => { writeFileSync(handoff, answer); closeSync(descriptor); unlinkSync(lock) }, 300)`
    const pass = task.host(); await execute(task.runDir, pass)
    const continuation = spawn(process.execPath, ['--input-type=module', '-e', continuationCode, lockPath, handoff, answer], { stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = new Promise(done => continuation.once('close', done))
    await new Promise(done => continuation.stdout.once('data', done))
    const batch = pass.transport.batch() as { scriptPaths?: string[]; queued?: string[] }
    await exited
    expect(batch.queued).toEqual([handedOver])
    expect(batchScripts(batch).flatMap(scriptRequests), 'the running Workflow binds the handed-over request itself, so the pass must not offer it').not.toContain(handedOver)
  }, 30000)

  it('offers a request whose handing continuation persisted an answer naming no next worker, or whose Workflow ended without answering', async () => {
    const waiting = await heldBackHandoff()
    writeFileSync(waiting.handoff, JSON.stringify({ ...JSON.parse(waiting.answer), status: 'waiting', next: null }))
    const afterWaiting = await parentPass(waiting.task)
    expect(afterWaiting.queued).toBeUndefined()
    expect(batchScripts(afterWaiting).flatMap(scriptRequests)).toEqual([waiting.handedOver])

    const unanswered = await heldBackHandoff()
    expect(await parentPass(unanswered.task)).toMatchObject({ queued: [unanswered.handedOver] })
    endedWorkflowRecord(unanswered.task.profile, 'wf_a', unanswered.task.scriptPaths[0], [unanswered.handing])
    const afterEnd = await parentPass(unanswered.task)
    expect(afterEnd.queued).toBeUndefined()
    expect(batchScripts(afterEnd).flatMap(scriptRequests)).toEqual([unanswered.handedOver])
  }, 30000)

  it('waits out a short runner.lock transaction another process holds when a pass starts, and still fails on one held past the wait', async () => {
    const task = await fixture(planWithStages(1))
    const [implementer] = task.paths()
    startWorker(implementer); implement(readRequest(implementer)); completeWorker(implementer, JSON.stringify(implemented))
    const lockPath = join(task.runDir, 'runner.lock')
    const holderCode = `import { closeSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
const descriptor = openSync(process.argv[1], 'wx', 0o600); writeFileSync(descriptor, String(process.pid)); process.stdout.write('held\\n')
setTimeout(() => { closeSync(descriptor); unlinkSync(process.argv[1]) }, 300)`
    const holder = spawn(process.execPath, ['--input-type=module', '-e', holderCode, lockPath], { stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = new Promise(done => holder.once('close', done))
    await new Promise(done => holder.stdout.once('data', done))
    const run = await execute(task.runDir, task.host())
    await exited
    expect(run.status).toBe('running')
    expect(run.receipts.map(receipt => receipt.role)).toEqual(['implementer'])
    expect(readRequest(join(task.runDir, 'requests', `${run.stages.s0.requestId}.json`)).dispatch.role).toBe('correctness')

    writeFileSync(lockPath, String(holder.pid))
    try { await expect(execute(task.runDir, task.host())).rejects.toThrow(`Run is already owned by process ${holder.pid}`) }
    finally { rmSync(lockPath, { force: true }) }
  }, 30000)

  it('runs A and B to merged after C\'s Workflow blocked it, reporting the run running while they move and then blocked on C alone', async () => {
    const plan = planWithStages(3)
    plan.stages[1].dependsOn = ['s0']
    const task = await fixture(plan)
    const blockedPath = task.paths().find(path => readRequest(path).dispatch.controller!.stage === 's2')!
    startWorker(blockedPath); completeWorker(blockedPath, JSON.stringify({ complete: false, summary: 'Missing scope' }))
    expect(await task.advance(blockedPath)).toMatchObject({ status: 'blocked' })
    expect(status(task.runDir).stages.s2.status).toBe('blocked')
    const settle = (scripts: readonly string[]) => runScripts(scripts, async prompt => {
      const path = requestPath(prompt); const request = readRequest(path)
      startWorker(path)
      if (request.dispatch.role === 'implementer') implement(request)
      completeWorker(path, JSON.stringify(request.dispatch.role === 'implementer' ? implemented : review))
      return await task.advance(path)
    })
    expect((await settle(task.scripts.filter(script => scriptStages(script).includes('s0')))).incomplete).toBe(0)
    const pass = task.host()
    const moving = await execute(task.runDir, pass)
    expect(moving).toMatchObject({ status: 'running', stages: { s0: { status: 'merged' }, s1: { status: 'running' }, s2: { status: 'blocked' } } })
    expect(moving.error).toBeUndefined()
    expect((await settle(batchScripts(pass.transport.batch()))).incomplete).toBe(0)
    const blocked = await execute(task.runDir, task.host())
    expect(blocked).toMatchObject({ status: 'blocked', error: 'Implementer blocked: Missing scope', stages: { s0: { status: 'merged' }, s1: { status: 'merged' }, s2: { status: 'blocked' } } })
    expect(blocked.stages._integration).toBeUndefined()
  }, 20000)

  it('stops every stage Workflow at the quota stop: the tripping item ends, its sibling\'s next bind returns the quota continuation, and the next requests wait unstarted', async () => {
    const task = await fixture(planWithStages(4))
    expect(task.scripts).toHaveLength(2)
    let otherAdvanced!: () => void
    let firstReturned!: () => void
    const advanced = new Promise<void>(done => { otherAdvanced = done })
    const returned = new Promise<void>(done => { firstReturned = done })
    const started: string[] = []
    let tripped = ''
    const result = await runScripts(task.scripts, async prompt => {
      const path = requestPath(prompt); const request = readRequest(path)
      // As the bind tool does: a new start at a quota stop returns the quota continuation and starts no worker.
      const decision = quotaGate({ pluginRoot: plugin, profileDir: task.profile, runDir: task.runDir })
      if (decision.state === 'stop') return quotaContinuation(request.id, request.dispatch.controller!, decision)
      const isFirst = started.push(path) === 1
      startWorker(path); implement(request); completeWorker(path, JSON.stringify(implemented))
      if (isFirst) {
        // The window crosses stopAt while the first worker runs; its sibling had already been handed its next worker.
        await advanced
        rateLimit(task.profile, 97)
        const continuation = await task.advance(path)
        tripped = path
        firstReturned()
        return continuation
      }
      const continuation = await task.advance(path)
      expect(continuation.status).toBe('next')
      otherAdvanced()
      await returned
      return continuation
    })
    expect(started).toHaveLength(2)
    expect(result.incomplete).toBe(2)
    for (const item of result.results) expect(item).toMatchObject({ status: 'incomplete', reason: expect.stringMatching(/^Quota stop: seven_day window at 97% \(guards\.quota\.stopAt 95\)/) })
    expect(existsSync(`${tripped}.advance`)).toBe(false)
    const stage = readRequest(tripped).dispatch.controller!.stage
    const next = status(task.runDir).stages[stage].requestId!
    expect(next).not.toBe(readRequest(tripped).id)
    expect(existsSync(join(task.runDir, 'requests', `${next}.json.started`))).toBe(false)
    const sibling = started.find(path => path !== tripped)!
    const siblingNext = status(task.runDir).stages[readRequest(sibling).dispatch.controller!.stage].requestId!
    expect(existsSync(join(task.runDir, 'requests', `${siblingNext}.json.started`))).toBe(false)
    expect(await task.advance(tripped)).toMatchObject({ status: 'quota', next: null })
    rateLimit(task.profile, 60)
    expect(await task.advance(tripped)).toMatchObject({ status: 'next', next: { id: next } })
    expect(existsSync(`${tripped}.advance`)).toBe(true)
  }, 30000)

  it('tells every worker to return a continuation from bind or complete unchanged, so a bind refusal ends its item', () => {
    expect(pipelineScript('x', '/tmp/run', [], 2)).toContain('If bind or complete returns a controller continuation, return it unchanged as structured output.')
  })

  it('tells every worker to call complete again after an error that saved nothing and to stop on any other complete error', () => {
    expect(pipelineScript('x', '/tmp/run', [], 2)).toContain('return it unchanged as structured output. If complete returns an error whose first line contains NOTHING SAVED, nothing was saved: do what the error says and call complete again. On any other error from complete, stop; never invent a continuation.')
  })

  it('names a phrase on the first line of every error a hand-in leaves nothing saved with, and on no other complete error', () => {
    const rule = /If complete returns an error whose first line contains (.+?), nothing was saved: /.exec(pipelineScript('x', '/tmp/run', [], 2))
    const phrase = rule?.[1] ?? 'no such rule'
    const firstLine = (error: string) => error.split('\n')[0]
    const nothingSaved = [
      checkFailedError({ name: 'suite', command: 'npm test', log: '/runs/1-g0-r0-check-0.log.returned-1', results: 'results: Tests 1 failed' }, 1),
      checkFailedError({ name: 'suite', command: 'npm test', log: '/runs/1-g0-r0-check-0.log.returned-3' }, 3),
      worktreeChangedError(2),
      notCheckedError('Run is already owned by process 42'),
    ]
    for (const error of nothingSaved) expect(firstLine(error), error).toContain(phrase)
    for (const error of ['Completion retry differs from the saved result or worktree', 'Worker request is completed or stopped', 'Worker request was superseded']) expect(firstLine(error)).not.toContain(phrase)
  })

  it('hands over the next worker when a configuration layer is malformed: the guard fails open', async () => {
    const task = await fixture()
    rateLimit(task.profile, 99)
    writeFileSync(join(task.profile, 'orchestrate-plan.config.json'), '{"guards": {')
    const path = task.paths()[0]
    startWorker(path); implement(readRequest(path)); completeWorker(path, JSON.stringify(implemented))
    expect(await task.advance(path)).toMatchObject({ status: 'next' })
  })

  it('regenerates only unfinished stage lifecycles and safely refuses stale handoffs', async () => {
    const task = await fixture()
    const first = task.paths().find(path => readRequest(path).dispatch.controller!.stage === 's0')!
    startWorker(first); implement(readRequest(first)); completeWorker(first, JSON.stringify(implemented))
    const next = await task.advance(first)
    expect(await task.advance(first)).toEqual(next)
    const reviewer = join(task.runDir, 'requests', `${next.next!.id}.json`)
    startWorker(reviewer); completeWorker(reviewer, JSON.stringify(review)); await task.advance(reviewer)
    expect(() => startWorker(first)).toThrow('completed')
    const old = task.paths().find(path => readRequest(path).dispatch.controller!.stage === 's1')!
    reconcileRun(task.runDir, 's1', 'Unstarted stage needs fresh delivery')
    expect(() => startWorker(old)).toThrow('superseded')
    const resumed = task.host()
    const resumedRun = await execute(task.runDir, resumed)
    expect(resumedRun.stages.s0.status).toBe('merged')
    expect(resumedRun.stages.s1).toMatchObject({ generation: 2, base: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: resumedRun.worktree, encoding: 'utf8' }).trim() })
    const script = readFileSync((resumed.transport.batch() as { scriptPath: string }).scriptPath, 'utf8')
    const stages: string[] = []
    await runScript(script, async prompt => {
      const path = requestPath(prompt); const request = readRequest(path); stages.push(request.dispatch.controller!.stage)
      expect(request.dispatch.controller!.generation).toBe(2)
      startWorker(path)
      if (request.dispatch.role === 'implementer') implement(request)
      completeWorker(path, JSON.stringify(request.dispatch.role === 'implementer' ? implemented : review))
      return await task.advance(path)
    })
    expect(stages).toEqual(['s1', 's1'])
    expect(status(task.runDir).receipts.filter(receipt => receipt.stage === 's0')).toHaveLength(2)
  }, 15000)

  it('stops at the shared repair bound and never invokes a reviewer on failing checks', async () => {
    const plan = planWithStages(1); plan.stages[0].checks[0].command = 'exit 1'
    const task = await fixture(plan)
    const rounds: number[] = []
    const result = await runScripts(task.scripts, async prompt => {
      const path = requestPath(prompt); const request = readRequest(path)
      expect(request.dispatch.role).toBe('implementer'); rounds.push(request.dispatch.controller!.round)
      startWorker(path); completeWorker(path, JSON.stringify(implemented)); return await task.advance(path)
    })
    expect(rounds).toEqual([0, 1]); expect(result.incomplete).toBe(1)
    expect(String(result.results[0].reason)).toContain('changed nothing')
    expect(status(task.runDir).stages.s0.status).toBe('blocked')
    expect(status(task.runDir).status).toBe('blocked')
    expect((await execute(task.runDir, task.host())).status).toBe('blocked')
  })

  it('revalidates a controller-rejected UX panel from saved receipts without rerunning workers or resetting repairs', async () => {
    const plan = planWithStages(1)
    plan.stages[0].risks = ['user-experience']
    plan.stages[0].reviewers = [{ role: 'user-experience', model: 'opus', effort: 'low', reason: 'Verify recovery flow', mcp: [] }]
    const task = await fixture(plan)
    const findings = [1, 2, 3].map(index => ({ id: `ux-${index}`, severity: 'major' as const, file: 's0.txt', description: 'UX issue', evidence: 'Fixture', fixedWhen: 'Owner verifies fix' }))
    const collect = vi.spyOn(reviews, 'collectReviews')
    try {
      await runScripts(task.scripts, async prompt => {
        const path = requestPath(prompt); const request = readRequest(path); const scope = request.dispatch.controller!
        startWorker(path)
        if (request.dispatch.role === 'implementer') implement(request)
        const report = request.dispatch.role === 'implementer' ? implemented : { ...review, findings: scope.round === 0 && request.dispatch.role === 'user-experience' ? findings : [], resolved: scope.round === 1 ? findings.map(finding => finding.id) : [] }
        completeWorker(path, JSON.stringify(report))
        if (scope.round === 1 && request.dispatch.role === 'user-experience') collect.mockImplementationOnce(() => { throw new Error('correctness resolved an unknown finding: ux-1') })
        return await task.advance(path)
      })
    } finally { collect.mockRestore() }
    const blocked = await execute(task.runDir, task.host())
    expect(blocked.status).toBe('blocked')
    expect(blocked.stages.s0.review.rounds).toBe(1)
    expect(blocked.active).toEqual({})
    const source = readFileSync(join(task.runDir, 'run.json'), 'utf8')
    const missing = JSON.parse(source)
    missing.receipts = missing.receipts.filter((receipt: any) => !(receipt.role === 'user-experience' && receipt.round === 1))
    writeFileSync(join(task.runDir, 'run.json'), JSON.stringify(missing))
    expect(() => revalidateReviews(task.runDir, 's0', 'Fix ownership handling')).toThrow('missing')
    writeFileSync(join(task.runDir, 'run.json'), source)
    const stage = status(task.runDir).stages.s0
    writeFileSync(join(stage.worktree, 'changed.txt'), 'unreviewed')
    expect(() => revalidateReviews(task.runDir, 's0', 'Fix ownership handling')).toThrow('changed')
    rmSync(join(stage.worktree, 'changed.txt'))
    const result = JSON.parse(execFileSync(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), resolve('downbeat.ts'), 'revalidate-review', task.runDir, 's0'], { input: 'The panel resolved findings it owns', encoding: 'utf8' }))
    expect(result.status).toBe('ready')
    const recovered = status(task.runDir)
    expect(recovered.stages.s0.review).toMatchObject({ rounds: 1, status: 'passed', open: [] })
    // No worker reran: the saved round-1 reports are the ones revalidation filed, and their receipts now say so.
    expect(recovered.receipts).toEqual(blocked.receipts.map(receipt => receipt.round === 1 && receipt.role !== 'implementer' ? { ...receipt, filed: true } : receipt))
    expect(recovered.events?.at(-1)?.kind).toBe('review-revalidation')
    const recoveredSource = readFileSync(join(task.runDir, 'run.json'), 'utf8')
    writeFileSync(join(stage.worktree, 's0.txt'), 'unreviewed edit after revalidation')
    expect((await execute(task.runDir, task.host())).error).toContain('changed after successful checks')
    writeFileSync(join(stage.worktree, 's0.txt'), '2')
    writeFileSync(join(task.runDir, 'run.json'), recoveredSource)
    expect((await execute(task.runDir, task.host())).status).toBe('awaiting-merge')
    expect(task.paths()).toHaveLength(6)
  }, 20000)

  it('kills a timed-out check process group and retains bounded failure evidence', async () => {
    const plan = planWithStages(1)
    plan.stages[0].checks[0] = { name: 'timeout', command: 'sleep 30 & wait', timeoutSec: 1 }
    const task = await fixture(plan)
    const path = task.paths()[0]
    startWorker(path); completeWorker(path, JSON.stringify(implemented))
    const result = await task.advance(path)
    expect(result).toMatchObject({ status: 'next', next: { role: 'implementer', round: 1 } })
    expect(status(task.runDir).stages.s0.claim).toBeUndefined()
    expect(readFileSync(join(task.runDir, 's0-g0-r0-check-0.log'), 'utf8')).toContain('timed out')
  }, 5000)

  it('re-runs a check that exits 75 inside the worker\'s completion and hands the stage to review, with no repair round', async () => {
    const plan = planWithStages(1)
    plan.stages[0].checks[0] = { name: 'environment probe', command: 'if [ ! -e ../../../../environment-ready ]; then touch ../../../../environment-ready; exit 75; fi', timeoutSec: 10 }
    const task = await fixture(plan)
    const path = task.paths()[0]
    startWorker(path); implement(readRequest(path)); completeWorker(path, JSON.stringify(implemented))
    expect(await task.advance(path)).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    const run = status(task.runDir)
    expect(run.stages.s0).toMatchObject({ checksPassed: true, review: { rounds: 0 } })
    expect(run.stages.s0.checkWait).toBeUndefined()
    expect(run.events?.filter(event => event.kind === 'check-wait')).toEqual([expect.objectContaining({ wait: 'exit-75', stage: 's0', reason: expect.stringContaining('(1 of 50)') })])
    expect(task.paths().map(request => readRequest(request).dispatch.role).sort()).toEqual(['correctness', 'implementer'])
  }, 20000)

  it('keeps a third stage out of the two lifecycle slots while two controller checks run, and starts it once one ends', async () => {
    const plan = planWithStages(3)
    for (const stage of plan.stages) stage.checks[0] = { name: 'held check', command: 'while [ ! -f ../../../../release-check ]; do sleep 0.05; done', timeoutSec: 10 }
    const task = await fixture(plan)
    const paths = task.paths()
    expect(paths.map(path => readRequest(path).dispatch.controller!.stage).sort()).toEqual(['s0', 's1'])
    for (const path of paths) { startWorker(path); implement(readRequest(path)); completeWorker(path, JSON.stringify(implemented)) }
    const first = task.advance(paths[0]); const second = task.advance(paths[1])
    try {
      for (let attempt = 0; attempt < 200 && Object.values(status(task.runDir).stages).filter(stage => stage.claim?.checkPid).length < 2; attempt++) await delay(10)
      expect(Object.values(status(task.runDir).stages).filter(stage => stage.claim)).toHaveLength(2)
      await expect(advanceStage(task.runDir, 's2', task.host())).rejects.toThrow('concurrency budget')
      expect(status(task.runDir).stages.s2).toBeUndefined()
    } finally { writeFileSync(join(task.root, 'release-check'), 'done'); await Promise.all([first, second]) }
    for (const continuation of [await first, await second]) {
      expect(continuation.status).toBe('next')
      const reviewer = join(task.runDir, 'requests', `${continuation.next!.id}.json`)
      startWorker(reviewer); completeWorker(reviewer, JSON.stringify(review))
      expect((await task.advance(reviewer)).status).toBe('passed')
    }
    await execute(task.runDir, task.host())
    expect(task.paths().filter(path => readRequest(path).dispatch.controller!.stage === 's2')).toHaveLength(1)
    expect(status(task.runDir).receipts).toHaveLength(4)
  }, 15000)

  it('reconciles a killed controller only after its check group stops and retains the completed implementation', async () => {
    const plan = planWithStages(1); plan.stages[0].checks[0] = { name: 'interrupted', command: 'sleep 30 & wait', timeoutSec: 40 }
    const task = await fixture(plan)
    const path = task.paths()[0]
    startWorker(path); implement(readRequest(path)); completeWorker(path, JSON.stringify(implemented))
    const code = `import { advanceNativeRequest } from ${JSON.stringify(pathToFileURL(resolve('native-continuation.ts')).href)}; await advanceNativeRequest(process.argv[1], process.argv[2], process.argv[3], () => {});`
    const child = spawn(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), '--input-type=module', '-e', code, path, plugin, task.profile], { stdio: 'ignore' })
    const exited = new Promise<void>(done => child.once('close', () => done()))
    let checkPid: number | undefined
    const stopCheck = () => { if (checkPid) try { process.kill(-checkPid, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error } }
    try {
      const deadline = Date.now() + 5000
      while (!checkPid && Date.now() < deadline) { checkPid = status(task.runDir).stages.s0.claim?.checkPid; if (!checkPid) await delay(20) }
      expect(checkPid).toBeGreaterThan(1)
      child.kill('SIGKILL'); await exited
      expect(() => reconcileRun(task.runDir, 's0', 'Controller was killed')).toThrow('still alive')
      stopCheck()
      for (let attempt = 0; attempt < 100; attempt++) {
        try { process.kill(-checkPid!, 0); await delay(20) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') break; throw error }
      }
      const recovered = reconcileRun(task.runDir, 's0', 'Controller and its check group have stopped')
      expect(recovered.stages.s0).toMatchObject({ implementationDone: true, checksPassed: false, generation: 1, review: { rounds: 0 } })
      expect(recovered.stages.s0.claim).toBeUndefined()
      expect(recovered.receipts).toHaveLength(1)
    } finally { child.kill('SIGKILL'); stopCheck(); await exited }
  }, 15000)

  it('rejects a changed plan before binding and source changes made by a check before acceptance', async () => {
    const plan = planWithStages(1); plan.stages[0].checks[0].command = 'printf changed > s0.txt'
    const task = await fixture(plan)
    const path = task.paths()[0]
    const snapshot = readFileSync(join(task.runDir, 'plan.yaml'), 'utf8')
    writeFileSync(join(task.runDir, 'plan.yaml'), `${snapshot}\n# changed`)
    expect(() => startWorker(path)).toThrow('snapshot changed')
    expect(existsSync(`${path}.started`)).toBe(false)
    writeFileSync(join(task.runDir, 'plan.yaml'), snapshot)
    startWorker(path); implement(readRequest(path)); completeWorker(path, JSON.stringify(implemented))
    expect(await task.advance(path)).toMatchObject({ status: 'blocked', reason: expect.stringContaining('changed the source revision') })
    expect(status(task.runDir).stages.s0.review.rounds).toBe(0)
  })

  for (const output of [null, {}, { stage: 'other', status: 'passed' }]) it(`treats ${JSON.stringify(output)} as incomplete without accepting model assertions`, async () => {
    const task = await fixture(planWithStages(1))
    const result = await runScripts(task.scripts, async () => output)
    expect(result.incomplete).toBe(1)
    expect(status(task.runDir).receipts).toHaveLength(0)
    expect(status(task.runDir).stages.s0.status).toBe('running')
  })
})

describe('request files', () => {
  it('are created and rewritten only by renaming a complete temporary file into place', async () => {
    const root = mkdtempSync(join(tmpdir(), 'downbeat-pipeline-requests-')); roots.push(root)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
    git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
    const plan = planWithStages(1)
    plan.stages[0].implementer.mcp = ['fixture']
    writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
    writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'fixture')
    const { runDir } = prepare(join(root, 'plan.yaml'), root)
    const profile = join(root, 'profile')
    const requests = join(runDir, 'requests')
    const entry = (release: string) => ({ type: 'stdio' as const, command: process.execPath, args: ['server.mjs', release], env: {} })
    const pass = (release: string) => execute(runDir, { transport: nativeTransport(runDir, plugin, profile, { fixture: entry(release) }, 'workflow'), provision() {}, progress() {} })
    const inPlaceWrites: FileWrite[] = []
    const renames: Array<{ source: string; destination: string; existed: boolean; held: unknown }> = []
    fileWrites.observer = write => {
      if (write.kind === 'rename' && dirname(write.destination) === requests) renames.push({ source: write.path, destination: write.destination, existed: existsSync(write.destination), held: JSON.parse(readFileSync(write.path, 'utf8')) })
      else if (write.kind === 'writeFile' || (write.kind === 'open' && write.flags !== 'r')) inPlaceWrites.push(write)
    }
    try {
      await pass('1.0.0')
      await pass('1.0.1')
    } finally { delete fileWrites.observer }
    const [path, ...others] = readdirSync(requests).filter(name => name.endsWith('.json')).map(name => join(requests, name))
    expect(others).toEqual([])
    const id = basename(path, '.json')
    expect(inPlaceWrites.filter(write => write.path === path)).toEqual([])
    const intoRequest = renames.filter(rename => rename.destination === path)
    expect(intoRequest.map(rename => rename.existed)).toEqual([false, true])
    for (const { source } of intoRequest) expect(basename(source)).toMatch(new RegExp(`^\\.${id}\\.json\\.[a-f0-9]+\\.tmp$`))
    expect(intoRequest.map(rename => rename.held)).toEqual([
      expect.objectContaining({ id, catalog: { fixture: entry('1.0.0') } }),
      expect.objectContaining({ id, catalog: { fixture: entry('1.0.1') } }),
    ])
  }, 30000)
})
