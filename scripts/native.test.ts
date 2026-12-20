import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stringify, parse } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { nativeTransport, recordDeliveryFailure, serialEffortWarning } from './native.js'
import { advanceNativeRequest } from './native-continuation.js'
import { acquireRunLock, parseJournal } from './journal.js'
import { processStartTime } from './lib/process.js'
import { amendRun, clearClaim, execute, prepare, reconcileRun, status, summarize, type Run } from './runner.js'
import { DispatchPending, INSTRUCTIONS_END, TREE_REWRITE_REASON } from './transport.js'
import { completeWorker, readRequest, startWorker } from './workflow.js'
import { setupWorkers, workerAgentType, workerIdentity } from './worker-setup.js'
import { WorkerConnection } from './worker-connection.js'
import { bindSupervisedWorker, callSupervisedWorker, readSupervisor, stopSupervisedWorker, supervisorDirectory } from './worker-owner.js'

const roots: string[] = []
const plugin = resolve('..')
// Worker setup finds the Claude Code install and the profiles its hook protects from HOME and PATH, here and inside
// nativeTransport, so every test runs against a mkdtemp HOME and a PATH that holds no claude.
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'downbeat-native-home-')); roots.push(home)
  vi.stubEnv('HOME', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
  vi.stubEnv('PATH', '/usr/bin:/bin')
  vi.stubEnv('CLAUDE_CODE_EXECPATH', undefined)
  vi.stubEnv('DOWNBEAT_CLAUDE_EXECUTABLE', undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture(plan = fixturePlan(), files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'downbeat-native-')); roots.push(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content)
  writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'initial')
  return { root, plan, profile: join(root, 'profile'), ...prepare(join(root, 'plan.yaml'), root) }
}
const CONFIG_FILE = 'orchestrate-plan.config.json'
const TEST_CATALOG = 'test-mcp-catalog.json'
const fixtureServer = (...args: string[]): McpServerConfig => ({ type: 'stdio', command: process.execPath, args: [resolve('fixtures/mcp-server.mjs'), ...args], env: {} })
/**
 * A copy of this plugin whose configuration grants exactly `catalog`. A worker supervisor reads the configuration of the
 * plugin it runs from, so the scripts are copied rather than linked; their packages and every other entry are linked.
 */
function pluginGranting(catalog: Record<string, McpServerConfig>): string {
  const root = mkdtempSync(join(tmpdir(), 'downbeat-native-plugin-')); roots.push(root)
  for (const entry of readdirSync(plugin)) if (entry !== CONFIG_FILE && entry !== 'scripts') symlinkSync(join(plugin, entry), join(root, entry))
  cpSync(join(plugin, 'scripts'), join(root, 'scripts'), { recursive: true, filter: source => basename(source) !== 'node_modules' && !source.endsWith('.test.ts') })
  symlinkSync(join(plugin, 'scripts', 'node_modules'), join(root, 'scripts', 'node_modules'))
  const shipped = JSON.parse(readFileSync(join(plugin, CONFIG_FILE), 'utf8'))
  writeFileSync(join(root, TEST_CATALOG), JSON.stringify(catalog))
  writeFileSync(join(root, CONFIG_FILE), JSON.stringify({ ...shipped, mcp: { catalog: TEST_CATALOG, grantable: Object.keys(catalog) } }))
  return root
}
function paths(runDir: string) { return readdirSync(join(runDir, 'requests')).filter(file => file.endsWith('.json')).map(file => join(runDir, 'requests', file)) }
const review = { complete: true, findings: [], resolved: [], summary: 'Verified behavior' }
const host = (transport: ReturnType<typeof nativeTransport>) => ({ transport, provision() {}, progress() {} })
const workerTranscript = resolve('fixtures/worker-transcript.jsonl')
function fileContents(directory: string): Record<string, string> {
  return Object.fromEntries(readdirSync(directory).sort().map(name => [name, readFileSync(join(directory, name), 'utf8')]))
}
async function waitForFile(path: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`)
    await new Promise(done => setTimeout(done, 50))
  }
}
function planWithSlowCheck() {
  const plan = fixturePlan()
  plan.stages[0].checks = [{ name: 'slow value check', command: 'sleep 2 && test -f value.txt', timeoutSec: 30 }]
  return plan
}
async function waitForStageClaim(runDir: string, stage: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (!status(runDir).stages[stage]?.claim) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for stage ${stage}'s controller claim`)
    await new Promise(done => setTimeout(done, 20))
  }
}
function editJournal(runDir: string, change: (run: Run) => void) {
  const release = acquireRunLock(runDir, 5000)
  try {
    const run = parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
    change(run)
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(run))
  } finally { release() }
}
const exitedProcessId = () => Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))
const PROMPT_ANSWER_MS = 5_000
const ORPHANED_CHECK_WAIT_LIMIT_MS = 20_000
function startOrphanedCheckGroup(): number {
  const leader = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: 'ignore' })
  leader.unref()
  if (leader.pid === undefined) throw new Error('The orphaned check group did not start')
  return leader.pid
}
function stopProcessGroup(groupId: number) {
  try { process.kill(-groupId, 'SIGKILL') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
}
function orphanedCheckClaim(checkGroup: number) {
  return { token: 'b'.repeat(32), pid: exitedProcessId(), checkPid: checkGroup }
}
async function answeredDespiteOrphanedCheckGroup<T>(call: Promise<T>): Promise<{ answer: T; elapsedMs: number }> {
  const startedAt = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Still waiting after ${ORPHANED_CHECK_WAIT_LIMIT_MS} ms on the orphaned check process group of a dead controller's claim`)), ORPHANED_CHECK_WAIT_LIMIT_MS)
  })
  try {
    const answer = await Promise.race([call, limit])
    return { answer, elapsedMs: Date.now() - startedAt }
  } finally { clearTimeout(timer) }
}
function completeImplementation(path: string) {
  startWorker(path)
  writeFileSync(join(readRequest(path).dispatch.worktree, 'value.txt'), '1\n')
  completeWorker(path, JSON.stringify({ complete: true, summary: 'Created value.txt' }))
}
async function completedWorkflowRequest(task: ReturnType<typeof fixture>) {
  await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
  const path = paths(task.runDir)[0]
  completeImplementation(path)
  const scope = readRequest(path).dispatch.controller
  if (!scope) throw new Error('A Workflow request carries controller scope')
  return { path, scope, continuation: await advanceNativeRequest(path, plugin, task.profile, () => {}) }
}

describe('reusable native workers', () => {
  it.each(['workflow', 'serial'] as const)('%s delivers the applicable conventions for implementation and review', async engine => {
    const plan = fixturePlan(); plan.coreReviewer.mcp = []
    plan.stages[0].files = ['value.ts']; plan.stages[0].checks[0].command = 'test -f value.ts'
    const task = fixture(plan, { 'CLAUDE.md': 'Name values after the billing domain.\n' })
    const advance = () => execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, engine)))
    await advance()
    writeFileSync(join(task.profile, 'code-conventions.md'), 'Use project domain terms.\n')
    for (const role of ['implementer', 'reviewer'] as const) {
      const path = paths(task.runDir).find(path => !existsSync(`${path}.complete`))!
      const worker = new WorkerConnection(plugin, task.profile, role)
      try {
        const bound = await worker.bind(path)
        expect(readRequest(path).dispatch.files).toEqual(['value.ts'])
        expect(bound.instructions.endsWith(`\n${INSTRUCTIONS_END}`)).toBe(true)
        expect(bound.instructions).toContain('runtime/engineering.md')
        expect(bound.instructions).toContain('javascript-typescript.md')
        expect(bound.instructions).toContain('Use project domain terms.')
        expect(bound.instructions).toContain(`PROJECT INSTRUCTION SOURCE: ${join(bound.worktree, 'CLAUDE.md')}\nName values after the billing domain.`)
        if (role === 'implementer') writeFileSync(join(bound.worktree, 'value.ts'), '1\n')
        worker.complete(role === 'implementer' ? { complete: true, summary: 'Created value.ts' } : review)
      } finally { await worker.close() }
      await advance()
    }
    expect(status(task.runDir).status).toBe('awaiting-merge')
  })

  it('saves what call and complete need ahead of the instructions, so a worker whose bind result a hook replaced recovers from the file alone', async () => {
    const plan = fixturePlan(); plan.stages[0].implementer.mcp = ['fixture']
    const task = fixture(plan)
    const catalog = { fixture: fixtureServer() }
    const granting = pluginGranting(catalog)
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, catalog, 'workflow')))
    const path = paths(task.runDir)[0]
    const bound = await bindSupervisedWorker(granting, task.profile, 'implementer', path) as { handle: string; worktree: string; instructions: string; tools: unknown[]; processes: Array<{ pid: number }> }
    const owner = readSupervisor(task.profile, 'implementer', bound.handle)
    try {
      const saved = readFileSync(`${path}.instructions.md`, 'utf8')
      const head = saved.slice(0, saved.indexOf('\n}\n') + 2)
      const recovered = JSON.parse(head)
      expect(recovered).toEqual({ handle: bound.handle, worktree: bound.worktree, tools: bound.tools })
      expect(saved.slice(head.length)).toBe(`\n\n${bound.instructions}`)
      expect(bound.instructions.endsWith(`\n${INSTRUCTIONS_END}`)).toBe(true)
      const called = await callSupervisedWorker(granting, task.profile, 'implementer', recovered.handle, 'call', { name: recovered.tools[0].name, arguments: {} }) as { content: Array<{ text: string }> }
      expect(JSON.parse(called.content[0].text)).toEqual({ pid: bound.processes[0].pid, cwd: recovered.worktree })
      writeFileSync(join(recovered.worktree, 'value.txt'), '1\n')
      expect(await callSupervisedWorker(granting, task.profile, 'implementer', recovered.handle, 'complete', { result: { complete: true, summary: 'Created value.txt' } })).toMatchObject({ completed: readRequest(path).id, status: 'next' })
    } finally { await stopSupervisedWorker(owner, { kind: 'test-cleanup' }) }
  }, 60_000)

  it('hands a restarted Workflow worker the continuation its first attempt\'s complete returned, writing no marker and starting no supervisor', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    const bound = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as { handle: string; worktree: string }
    const owner = readSupervisor(task.profile, 'implementer', bound.handle)
    try {
      writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
      const continuation = await callSupervisedWorker(plugin, task.profile, 'implementer', bound.handle, 'complete', { result: { complete: true, summary: 'Created value.txt' } })
      await waitForFile(`${path}.ended`)
      const requestFiles = fileContents(join(task.runDir, 'requests'))
      const supervisors = readdirSync(supervisorDirectory(task.profile))
      const rebound = await bindSupervisedWorker(plugin, task.profile, 'implementer', path)
      const { controller } = readRequest(path).dispatch
      expect(rebound).toEqual(continuation)
      expect(rebound).toMatchObject({ stage: controller?.stage, completed: readRequest(path).id, planHash: controller?.planHash, generation: controller?.generation, status: 'next' })
      expect(fileContents(join(task.runDir, 'requests'))).toEqual(requestFiles)
      expect(readdirSync(supervisorDirectory(task.profile))).toEqual(supervisors)
    } finally { await stopSupervisedWorker(owner, { kind: 'test-cleanup' }) }
  }, 60_000)

  it('hands the saved continuation to a rebind that lands after complete was recorded but before the worker ended', async () => {
    const task = fixture()
    const { path, continuation } = await completedWorkflowRequest(task)
    expect(existsSync(`${path}.ended`)).toBe(false)
    const requestFiles = fileContents(join(task.runDir, 'requests'))
    expect(await bindSupervisedWorker(plugin, task.profile, 'implementer', path)).toEqual(continuation)
    expect(fileContents(join(task.runDir, 'requests'))).toEqual(requestFiles)
  })

  it('hands a rebind that lands while the first attempt\'s complete still runs the stage checks the continuation that complete returns', async () => {
    const task = fixture(planWithSlowCheck())
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    completeImplementation(path)
    const stage = readRequest(path).dispatch.controller?.stage ?? ''
    const firstAdvance = advanceNativeRequest(path, plugin, task.profile, () => {})
    const rebind = waitForStageClaim(task.runDir, stage).then(() => bindSupervisedWorker(plugin, task.profile, 'implementer', path))
    const [continuation, rebound] = await Promise.all([firstAdvance, rebind])
    expect(continuation.status).toBe('next')
    expect(readRequest(join(task.runDir, 'requests', `${continuation.next?.id}.json`)).dispatch.role).not.toBe('implementer')
    expect(rebound, 'a rebind during the first attempt\'s advance must return the same continuation, not waiting').toEqual(continuation)
  }, 60_000)

  it('hands a complete retried while the first complete still runs the stage checks the continuation the first complete returns', async () => {
    const task = fixture(planWithSlowCheck())
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    const bound = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as { handle: string; worktree: string }
    const owner = readSupervisor(task.profile, 'implementer', bound.handle)
    try {
      writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
      const result = { complete: true, summary: 'Created value.txt' }
      const stage = readRequest(path).dispatch.controller?.stage ?? ''
      const firstComplete = callSupervisedWorker(plugin, task.profile, 'implementer', bound.handle, 'complete', { result })
      const retry = waitForStageClaim(task.runDir, stage).then(() => callSupervisedWorker(plugin, task.profile, 'implementer', bound.handle, 'complete', { result }))
      const [continuation, retried] = await Promise.all([firstComplete, retry])
      expect(continuation).toMatchObject({ status: 'next' })
      expect(retried).toEqual(continuation)
    } finally { await stopSupervisedWorker(owner, { kind: 'test-cleanup' }) }
  }, 60_000)

  it('hands a first complete that lands on another controller\'s live stage claim the continuation once that claim is released', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    const bound = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as { handle: string; worktree: string }
    const owner = readSupervisor(task.profile, 'implementer', bound.handle)
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
    try {
      writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
      const pid = holder.pid
      if (pid === undefined) throw new Error('The claim holder did not start')
      editJournal(task.runDir, run => { run.stages['1'].claim = { token: 'b'.repeat(32), pid, pidStart: processStartTime(pid) } })
      const complete = callSupervisedWorker(plugin, task.profile, 'implementer', bound.handle, 'complete', { result: { complete: true, summary: 'Created value.txt' } })
      await waitForFile(`${path}.handin-lock`)
      await new Promise(done => setTimeout(done, 1000))
      expect(['.complete', '.handin'].filter(suffix => existsSync(`${path}${suffix}`)), 'the hand-in waits for the claim before it runs or saves anything').toEqual([])
      editJournal(task.runDir, run => { delete run.stages['1'].claim })
      const continuation = await complete
      expect(continuation).toMatchObject({ completed: readRequest(path).id, status: 'next', next: { role: 'correctness', round: 0 } })
      expect(status(task.runDir).stages['1']).toMatchObject({ checksPassed: true })
    } finally {
      holder.kill('SIGKILL')
      await stopSupervisedWorker(owner, { kind: 'test-cleanup' })
    }
  }, 60_000)

  it('still answers waiting to a first complete that lands on a dead controller\'s stage claim', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    const bound = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as { handle: string; worktree: string }
    const owner = readSupervisor(task.profile, 'implementer', bound.handle)
    try {
      writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
      editJournal(task.runDir, run => { run.stages['1'].claim = { token: 'b'.repeat(32), pid: exitedProcessId() } })
      const continuation = await callSupervisedWorker(plugin, task.profile, 'implementer', bound.handle, 'complete', { result: { complete: true, summary: 'Created value.txt' } })
      expect(continuation).toMatchObject({ completed: readRequest(path).id, status: 'waiting', next: null, reason: expect.stringContaining('durable controller claim') })
      expect(existsSync(`${path}.advance`)).toBe(false)
    } finally { await stopSupervisedWorker(owner, { kind: 'test-cleanup' }) }
  }, 60_000)

  it('answers waiting promptly to a first complete on a dead controller\'s claim whose check process group still runs', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    const bound = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as { handle: string; worktree: string }
    const owner = readSupervisor(task.profile, 'implementer', bound.handle)
    const checkGroup = startOrphanedCheckGroup()
    try {
      writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
      editJournal(task.runDir, run => { run.stages['1'].claim = orphanedCheckClaim(checkGroup) })
      const { answer, elapsedMs } = await answeredDespiteOrphanedCheckGroup(callSupervisedWorker(plugin, task.profile, 'implementer', bound.handle, 'complete', { result: { complete: true, summary: 'Created value.txt' } }))
      expect(answer).toMatchObject({ completed: readRequest(path).id, status: 'waiting', next: null, reason: expect.stringContaining('durable controller claim') })
      expect(elapsedMs).toBeLessThan(PROMPT_ANSWER_MS)
      expect(existsSync(`${path}.advance`)).toBe(false)
    } finally {
      stopProcessGroup(checkGroup)
      await stopSupervisedWorker(owner, { kind: 'test-cleanup' })
    }
  }, 60_000)

  it('answers waiting promptly to a complete retried on a dead controller\'s claim whose check process group still runs', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    const bound = await bindSupervisedWorker(plugin, task.profile, 'implementer', path) as { handle: string; worktree: string }
    const owner = readSupervisor(task.profile, 'implementer', bound.handle)
    const checkGroup = startOrphanedCheckGroup()
    try {
      writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
      const result = { complete: true, summary: 'Created value.txt' }
      editJournal(task.runDir, run => { run.stages['1'].claim = { token: 'b'.repeat(32), pid: exitedProcessId() } })
      expect(await callSupervisedWorker(plugin, task.profile, 'implementer', bound.handle, 'complete', { result })).toMatchObject({ status: 'waiting' })
      editJournal(task.runDir, run => { run.stages['1'].claim = orphanedCheckClaim(checkGroup) })
      const { answer, elapsedMs } = await answeredDespiteOrphanedCheckGroup(callSupervisedWorker(plugin, task.profile, 'implementer', bound.handle, 'complete', { result }))
      expect(answer).toMatchObject({ completed: readRequest(path).id, status: 'waiting', next: null, reason: expect.stringContaining('durable controller claim') })
      expect(elapsedMs).toBeLessThan(PROMPT_ANSWER_MS)
    } finally {
      stopProcessGroup(checkGroup)
      await stopSupervisedWorker(owner, { kind: 'test-cleanup' })
    }
  }, 60_000)

  it('answers waiting promptly to a rebind of a completed Workflow request on a dead controller\'s claim whose check process group still runs', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    completeImplementation(path)
    const checkGroup = startOrphanedCheckGroup()
    try {
      editJournal(task.runDir, run => { run.stages['1'].claim = orphanedCheckClaim(checkGroup) })
      const { answer, elapsedMs } = await answeredDespiteOrphanedCheckGroup(bindSupervisedWorker(plugin, task.profile, 'implementer', path))
      expect(answer).toMatchObject({ completed: readRequest(path).id, status: 'waiting', next: null, reason: expect.stringContaining('durable controller claim') })
      expect(elapsedMs).toBeLessThan(PROMPT_ANSWER_MS)
      expect(existsSync(`${path}.advance`)).toBe(false)
    } finally { stopProcessGroup(checkGroup) }
  }, 60_000)

  it('refuses to rebind a completed Workflow request once it was cancelled', async () => {
    const task = fixture()
    const { path } = await completedWorkflowRequest(task)
    writeFileSync(`${path}.cancelled`, '{}')
    await expect(bindSupervisedWorker(plugin, task.profile, 'implementer', path)).rejects.toThrow('Worker request is completed, stopped or superseded')
  })

  it('refuses to bind a Workflow request that ended without completing', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    writeFileSync(`${path}.ended`, JSON.stringify({ completed: false }))
    await expect(bindSupervisedWorker(plugin, task.profile, 'implementer', path)).rejects.toThrow('Worker request is completed, stopped or superseded')
    expect(['.started', '.supervisor', '.lease', '.instructions.md'].filter(suffix => existsSync(`${path}${suffix}`))).toEqual([])
  })

  it('refuses to rebind a completed serial request', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'serial')))
    const path = paths(task.runDir)[0]
    completeImplementation(path)
    await expect(bindSupervisedWorker(plugin, task.profile, 'implementer', path)).rejects.toThrow('Worker request is completed, stopped or superseded')
  })

  it('refuses to rebind a completed Workflow request whose stage moved to a new generation', async () => {
    const task = fixture()
    const { path, scope } = await completedWorkflowRequest(task)
    reconcileRun(task.runDir, scope.stage, 'Restart the stage under a new generation')
    expect(status(task.runDir).stages[scope.stage].generation).toBeGreaterThan(scope.generation)
    await expect(bindSupervisedWorker(plugin, task.profile, 'implementer', path)).rejects.toThrow('Stale continuation revision')
  })

  it('refuses to rebind a completed Workflow request whose stage contract moved to another plan hash', async () => {
    const task = fixture()
    const { path, scope } = await completedWorkflowRequest(task)
    const journalPath = join(task.runDir, 'run.json')
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'))
    journal.stages[scope.stage].contractPlanHash = 'f'.repeat(64)
    writeFileSync(journalPath, JSON.stringify(journal))
    await expect(bindSupervisedWorker(plugin, task.profile, 'implementer', path)).rejects.toThrow('Stale stage contract revision')
  })

  it('attaches the transcript\'s served model, effort, usage and fallbacks to a Workflow receipt accepted before its stop hook ran, and never re-reads them', async () => {
    const task = fixture()
    const advance = () => execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    await advance()
    const implementation = paths(task.runDir)[0]
    const worker = new WorkerConnection(plugin, task.profile, 'implementer')
    try {
      const bound = await worker.bind(implementation)
      writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
      worker.complete({ complete: true, summary: 'Created value.txt' })
    } finally { await worker.close() }
    await advance()
    expect(status(task.runDir).receipts[0].served).toBeUndefined()
    writeFileSync(`${implementation}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', models: ['claude-opus-4-8'], versions: ['2.1.285'], efforts: ['xhigh'] }))
    await advance()
    let run = status(task.runDir)
    expect(run.receipts[0]).toMatchObject({ model: 'opus', effort: 'high', usage: null, served: { models: ['claude-opus-4-8'], claudeCodeVersion: '2.1.285', source: 'transcript', efforts: ['xhigh'] } })
    expect(readFileSync(join(task.runDir, 'report.md'), 'utf8')).toContain('| 1 / implementer / 0 | opus / high | claude-opus-4-8 | xhigh | 2.1.285 |\n- Warning: 1 / implementer / 0: requested high effort but ran at xhigh\n')
    expect(summarize(run)).not.toHaveProperty('servedModelWarnings')
    expect(summarize(run)).toMatchObject({ servedEffortWarnings: ['1 / implementer / 0: requested high effort but ran at xhigh'] })
    expect(summarize(run)).not.toHaveProperty('estimatedCostUsd')

    const transcript = join(task.root, 'agent-fixture.jsonl')
    copyFileSync(workerTranscript, transcript)
    writeFileSync(`${implementation}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', agentId: 'fixture', transcript, models: ['claude-opus-4-8'], versions: ['2.1.285'] }))
    await advance()
    run = status(task.runDir)
    expect(run.receipts[0].usage).toMatchObject({ source: 'transcript', transcripts: 1, messages: 4, inputTokens: 53_802, outputTokens: 13_099, cacheReadTokens: 190_890, cacheWrite5mTokens: 26_636, cacheWrite1hTokens: 4_778 })
    expect(run.receipts[0].served).toEqual({ models: ['claude-sonnet-5', 'claude-opus-4-8'], claudeCodeVersion: '2.1.287', source: 'transcript', fallbacks: [
      { from: 'claude-fable-5', to: 'claude-opus-4-8' }, { from: 'claude-opus-5-5', to: 'claude-opus-5', category: 'cyber' }, { from: 'claude-sonnet-5-5', to: 'claude-sonnet-5', category: 'bio' },
    ] })
    const report = readFileSync(join(task.runDir, 'report.md'), 'utf8')
    expect(report).toContain('Dispatches: 1; estimated list-price cost: $0.6086 for 1 of 1 dispatches (Anthropic list prices retrieved 2026-11-02; not an invoice)')
    expect(report).toContain('## Worker usage')
    expect(report).toContain('| 1 / implementer / 0 | claude-sonnet-5, claude-opus-4-8 | 53,802 | 190,890 | 26,636 / 4,778 | 13,099 | $0.6086 |')
    expect(report).toContain('| claude-opus-5-5 (advisor) | 1 | 53,793 | 0 | 0 / 0 | 12,252 | $0.4602 |')
    expect(report).toContain('| claude-fable-5 (refused) | 1 | 2 | 40,776 | 0 / 1,404 | 200 | not charged |')
    expect(report).toContain('- Messages whose final usage was never written, so their output is undercounted: 1.')
    expect(report).toContain('| 1 / implementer / 0 | opus / high | claude-sonnet-5, claude-opus-4-8 | unknown | 2.1.287 |')
    expect(summarize(run)).toMatchObject({ estimatedCostUsd: 0.6086, usageCoverage: '1/1' })
    expect(summarize(run)).not.toHaveProperty('servedEffortWarnings')

    const attached = run.receipts[0]
    writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', version: '2.1.288', effort: 'low', message: { id: 'msg_late', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [], usage: { input_tokens: 10, output_tokens: 20 } } })}\n`, { flag: 'a' })
    writeFileSync(`${implementation}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', agentId: 'fixture', transcript, models: ['claude-opus-4-8'], versions: ['2.1.288'], efforts: ['low'] }))
    await advance()
    expect(status(task.runDir).receipts[0]).toEqual(attached)
  })

  it('sums every stopped Workflow agent that bound a request through the parent session\'s Workflow records, and waits while one still runs', async () => {
    const task = fixture(); setupWorkers(plugin, task.profile)
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')
    await execute(task.runDir, host(transport))
    const { scriptPath } = transport.batch() as { scriptPath: string }
    const implementation = paths(task.runDir)[0]
    const worker = new WorkerConnection(plugin, task.profile, 'implementer')
    try {
      const bound = await worker.bind(implementation)
      writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
      worker.complete({ complete: true, summary: 'Created value.txt' })
    } finally { await worker.close() }
    const sessionId = '6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab'
    const session = join(task.profile, 'projects', 'x', sessionId)
    for (const runId of ['wf_a', 'wf_b']) mkdirSync(join(session, 'subagents', 'workflows', runId), { recursive: true })
    mkdirSync(join(session, 'workflows'))
    copyFileSync(workerTranscript, join(session, 'subagents', 'workflows', 'wf_a', 'agent-a1.jsonl'))
    writeFileSync(join(session, 'subagents', 'workflows', 'wf_a', 'agent-a2.jsonl'), `${JSON.stringify({ type: 'assistant', version: '2.1.287', message: { id: 'msg_z', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [], usage: { input_tokens: 10, output_tokens: 20 } } })}\n`)
    copyFileSync(workerTranscript, join(session, 'subagents', 'workflows', 'wf_b', 'agent-b1.jsonl'))
    writeFileSync(join(task.runDir, 'parent-sessions.json'), JSON.stringify([sessionId]))
    // Records name the run directory as it was when the Workflow started; only the script's file name still matches.
    const promptPreview = `Bind request /moved/run/requests/${basename(implementation)} with your scoped MCP bind tool; its instructions are your assigned task.`
    const record = (runId: string, script: string, agents: object[]) => JSON.stringify({ runId, scriptPath: script, status: 'completed', workflowProgress: agents.map(agent => ({ type: 'workflow_agent', promptPreview, ...agent })) })
    const ownRecord = (secondState: string) => record('wf_a', join('/moved/run', basename(scriptPath)), [{ state: 'error' }, { agentId: 'a1', state: 'done' }, { agentId: 'a2', state: secondState }])
    writeFileSync(join(session, 'workflows', 'wf_a.json'), ownRecord('running'))
    writeFileSync(join(session, 'workflows', 'wf_b.json'), record('wf_b', '/elsewhere/exec-workflow.js', [{ agentId: 'b1', state: 'done' }]))
    const advance = () => execute(task.runDir, { ...host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')), profileDir: task.profile })
    await advance()
    expect(status(task.runDir).receipts[0].usage).toBeNull()
    writeFileSync(join(session, 'workflows', 'wf_a.json'), ownRecord('done'))
    await advance()
    const receipt = status(task.runDir).receipts[0]
    expect(receipt.usage).toMatchObject({ transcripts: 2, messages: 5, inputTokens: 53_812, outputTokens: 13_119, byModel: { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 20, messages: 1 } } })
    expect(receipt.served?.models).toEqual(['claude-sonnet-5', 'claude-opus-4-8', 'claude-opus-5-5'])
  })

  it('keeps an outstanding request whose brief reads differently for the same controller state', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    const outstanding = readRequest(path)
    expect(outstanding.dispatch.prompt).toContain('REVIEW PANEL:')
    outstanding.dispatch.prompt = outstanding.dispatch.prompt.replace(/\n\nREVIEW PANEL:[^]*?(?=\n\nDIFF BASE:)/, '')
    outstanding.id = createHash('sha256').update(JSON.stringify(outstanding.dispatch)).digest('hex').slice(0, 32)
    const outstandingPath = join(task.runDir, 'requests', `${outstanding.id}.json`)
    writeFileSync(outstandingPath, JSON.stringify(outstanding)); rmSync(path)
    const journal = status(task.runDir); journal.stages['1'].requestId = outstanding.id
    writeFileSync(join(task.runDir, 'run.json'), JSON.stringify(journal))
    startWorker(outstandingPath)
    const run = await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    expect(run.status, run.error).toBe('running')
    expect(run.stages['1'].requestId).toBe(outstanding.id)
    expect(paths(task.runDir)).toEqual([outstandingPath])
    expect(readFileSync(outstandingPath, 'utf8')).toBe(JSON.stringify(outstanding))
  })

  it.runIf(process.getuid?.() !== 0)('reads the conventions before claiming a request, so an unreadable file leaves it retryable', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    const conventions = join(task.profile, 'code-conventions.md')
    writeFileSync(conventions, 'Use project domain terms.\n'); chmodSync(conventions, 0o000)
    const worker = new WorkerConnection(plugin, task.profile, 'implementer')
    try { await expect(worker.bind(path)).rejects.toThrow() } finally { await worker.close() }
    expect(existsSync(`${path}.started`)).toBe(false)
    chmodSync(conventions, 0o600)
    const retry = new WorkerConnection(plugin, task.profile, 'implementer')
    try { expect((await retry.bind(path)).instructions).toContain('Use project domain terms.') } finally { await retry.close() }
  })

  for (const engine of ['workflow', 'serial'] as const) it(`${engine} refuses completion after a worker commit without spending repair attempts`, async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, engine)))
    const path = paths(task.runDir)[0]
    const request = readRequest(path)
    expect(request.dispatch.controller?.head).toMatch(/^[a-f0-9]{40}$/)
    startWorker(path)
    writeFileSync(join(request.dispatch.worktree, 'value.txt'), '1')
    execFileSync('git', ['add', 'value.txt'], { cwd: request.dispatch.worktree })
    execFileSync('git', ['commit', '-m', 'worker-created commit'], { cwd: request.dispatch.worktree })
    expect(() => completeWorker(path, JSON.stringify({ complete: true, summary: 'Committed work' }))).toThrow('only the controller may commit')
    expect(existsSync(`${path}.complete`)).toBe(false)
    const run = await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, engine)))
    expect(run.status).toBe('blocked')
    expect(run.error).toContain('only the controller may commit')
    expect(run.stages['1'].review.rounds).toBe(0)
    expect(run.receipts).toHaveLength(0)
    expect(paths(task.runDir)).toEqual([path])
  })

  it('keeps the registered Node executable when another Node version invokes setup', () => {
    const task = fixture()
    setupWorkers(plugin, task.profile)
    const runtime = join(task.root, 'registered-node')
    symlinkSync(process.execPath, runtime)
    const receipt = join(task.profile, 'downbeat', `${workerIdentity(plugin, task.profile).prefix}.json`)
    const owned: Record<string, string> = JSON.parse(readFileSync(receipt, 'utf8'))
    for (const path of Object.keys(owned)) {
      const parts = owned[path].split('---')
      const definition = parse(parts[1])
      const server = Object.keys(definition.mcpServers[0])[0]
      definition.mcpServers[0][server].command = runtime
      for (const hook of Object.values<Array<{ hooks: Array<{ command: string }> }>>(definition.hooks)) hook[0].hooks[0].command = hook[0].hooks[0].command.replaceAll(process.execPath, runtime)
      owned[path] = `---\n${stringify(definition)}---${parts.slice(2).join('---').replaceAll(process.execPath, runtime)}`
      writeFileSync(path, owned[path])
    }
    writeFileSync(receipt, JSON.stringify(owned))
    expect(setupWorkers(plugin, task.profile).changed).toEqual([])
    rmSync(runtime)
    expect(setupWorkers(plugin, task.profile).registrationChanged).toBe(true)
    expect(setupWorkers(plugin, task.profile).registrationChanged).toBe(false)
  })

  it('offers an unstarted request again on the next pass without rewriting it', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'serial')))
    const path = paths(task.runDir)[0]
    const original = readFileSync(path, 'utf8')
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'serial')
    await execute(task.runDir, host(transport))
    const batch = transport.batch() as { agents: Array<{ subagent_type: string; prompt: string }> }
    expect(batch.agents[0].subagent_type).toBe(readRequest(path).agentType)
    expect(batch.agents[0].prompt).toContain(path)
    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(existsSync(`${path}.started`)).toBe(false)
  })

  it('installs a fixed set, preflights user edits and removes only owned definitions', () => {
    const task = fixture()
    const setup = setupWorkers(plugin, task.profile)
    expect(setup.agents).toHaveLength(2)
    expect(setupWorkers(plugin, task.profile).registrationChanged).toBe(false)
    const first = readFileSync(setup.changed[0], 'utf8')
    const lastPath = setup.changed.at(-1)!; const last = readFileSync(lastPath, 'utf8')
    const definition = parse(first.split('---')[1])
    expect(definition.effort).toBe('xhigh')
    expect(setup.changed.map(path => parse(readFileSync(path, 'utf8').split('---')[1]).omitClaudeMd)).toEqual(Array(2).fill(true))
    expect(definition.mcpServers[0][`${setup.server}_v2_implementer`].args).toContain(join(plugin, 'scripts/worker-mcp.ts'))
    writeFileSync(lastPath, 'user edit')
    expect(() => setupWorkers(plugin, task.profile, true)).toThrow('user edits')
    expect(readFileSync(setup.changed[0], 'utf8')).toBe(first)
    writeFileSync(lastPath, last)
    const moved = join(task.root, 'new-cache'); mkdirSync(join(moved, '.claude-plugin'), { recursive: true })
    writeFileSync(join(moved, '.claude-plugin/plugin.json'), readFileSync(join(plugin, '.claude-plugin/plugin.json')))
    mkdirSync(join(moved, 'runtime'), { recursive: true })
    writeFileSync(join(moved, 'runtime/worker-discipline.md'), readFileSync(join(plugin, 'runtime/worker-discipline.md')))
    const updated = setupWorkers(moved, task.profile)
    expect(updated.agents).toEqual(setup.agents); expect(updated.registrationChanged).toBe(true)
    expect(readFileSync(setup.changed[0], 'utf8')).toContain(join(moved, 'scripts/worker-mcp.ts'))
    setupWorkers(moved, task.profile, true)
    expect(setup.changed.some(path => existsSync(path))).toBe(false)
  })
  it('gives every worker a Bash hook that denies the git commands that discard edits, and the instructions file as the fallback for an altered bind result', () => {
    const task = fixture()
    for (const path of setupWorkers(plugin, task.profile).changed) {
      const [, frontmatter, body] = readFileSync(path, 'utf8').split('---')
      expect(body).toContain(`If bind's result lacks \`instructions\` ending with \`${INSTRUCTIONS_END}\`, Read \`<request path>.instructions.md\`: it starts with your handle, worktree and granted tools.`)
      const hooks = parse(frontmatter).hooks.PreToolUse
      expect(hooks).toEqual([{ matcher: 'Bash|Write|Edit', hooks: [expect.objectContaining({ type: 'command' })] }])
      const run = (command: string) => spawnSync('/bin/sh', ['-c', hooks[0].hooks[0].command], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' })
      for (const command of ['cd /w && git stash', 'git ls-files -o | xargs /usr/bin/git clean -f', 'git switch --discard-changes main', 'git read-tree --reset -u HEAD']) {
        const denied = run(command)
        expect(denied.status).toBe(0)
        expect(JSON.parse(denied.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: TREE_REWRITE_REASON } })
      }
      expect(run('git status --porcelain')).toMatchObject({ status: 0, stdout: '', stderr: '' })
    }
  })
  for (const engine of ['workflow', 'serial'] as const) for (const upgrade of [false, true]) it(`${engine} holds the dispatch back from the run whose ${upgrade ? 'helper-root switch' : 'first setup'} rewrote definitions and offers it on the next run`, async () => {
    const task = fixture()
    const sharedAgents = join(task.root, 'shared-agents')
    mkdirSync(sharedAgents); mkdirSync(task.profile)
    symlinkSync(sharedAgents, join(task.profile, 'agents'), 'dir')
    if (upgrade) {
      const installed = join(task.root, 'old-install')
      mkdirSync(join(installed, '.claude-plugin'), { recursive: true })
      writeFileSync(join(installed, '.claude-plugin/plugin.json'), readFileSync(join(plugin, '.claude-plugin/plugin.json')))
      mkdirSync(join(installed, 'runtime'), { recursive: true })
      writeFileSync(join(installed, 'runtime/worker-discipline.md'), readFileSync(join(plugin, 'runtime/worker-discipline.md')))
      setupWorkers(installed, task.profile)
    }
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, engine)
    await execute(task.runDir, host(transport))
    const batch = transport.batch() as { registrationChanged: boolean; scriptPath?: string; agents?: unknown[] }
    expect(batch).toEqual({ engine, registrationChanged: true, waiting: [] })
    expect(readdirSync(task.runDir).filter(name => name.startsWith('workflow-') || name === 'native-batch.json')).toEqual([])
    const requestPath = paths(task.runDir)[0]
    const original = readFileSync(requestPath, 'utf8')
    const resumed = nativeTransport(task.runDir, plugin, task.profile, {}, engine)
    await execute(task.runDir, host(resumed))
    const offered = resumed.batch() as { registrationChanged: boolean; scriptPath?: string; agents?: unknown[] }
    expect(offered).toMatchObject({ registrationChanged: false, waiting: [] })
    if (engine === 'workflow') expect(readFileSync(offered.scriptPath!, 'utf8')).toContain(`"id":"${readRequest(requestPath).id}"`)
    else expect(offered.agents).toEqual([expect.objectContaining({ prompt: expect.stringContaining(requestPath) })])
    expect(readFileSync(requestPath, 'utf8')).toBe(original)
    expect(existsSync(`${requestPath}.started`)).toBe(false)
    expect(existsSync(`${requestPath}.delivery-failures`)).toBe(false)
    const setup = setupWorkers(plugin, task.profile)
    expect(setup.registrationChanged).toBe(false)
    expect(readFileSync(join(sharedAgents, `${setup.agents[0]}.md`), 'utf8')).toContain(join(plugin, 'scripts/worker-mcp.ts'))
  })
  for (const engine of ['workflow', 'serial'] as const) it(`${engine} finishes multiple batches with stable definitions and numbered worktrees`, async () => {
    const plan = fixturePlan(); plan.coreReviewer.mcp = []; plan.stages[0].implementer.mcp = []
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: 'second', files: ['two.txt'], checks: [{ name: 'second', command: 'test -f two.txt', timeoutSec: 5 }] })
    const task = fixture(plan); const setup = setupWorkers(plugin, task.profile)
    let batches = 0
    for (; batches < 10; batches++) {
      const transport = nativeTransport(task.runDir, plugin, task.profile, {}, engine)
      const run = await execute(task.runDir, host(transport))
      expect(run.status, run.error).not.toBe('blocked')
      if (run.status === 'awaiting-merge') break
      const batch = transport.batch() as { registrationChanged: boolean; scriptPath?: string; agents?: unknown[] }
      expect(batch.registrationChanged).toBe(false)
      if (engine === 'workflow') expect(readFileSync(batch.scriptPath!, 'utf8')).toMatch(/^export const meta = /)
      else expect(batch.agents).toHaveLength(1)
      const pending = paths(task.runDir).filter(path => !existsSync(`${path}.started`))
      expect(pending.length).toBeLessThanOrEqual(engine === 'serial' ? 1 : 2)
      for (const path of pending) {
        const request = readRequest(path)
        expect(setup.agents).toContain(request.agentType)
        expect(request.dispatch.worktree).toMatch(/stage-\d\d-/)
        const worker = new WorkerConnection(plugin, task.profile, request.dispatch.role === 'implementer' ? 'implementer' : 'reviewer')
        try {
          const bound = await worker.bind(path)
          expect(bound.worktree).toBe(request.dispatch.worktree)
          await expect(worker.bind(path)).rejects.toThrow('already bound')
          await expect(worker.call('retired-server/any_tool', {})).rejects.toThrow('outside')
          if (request.dispatch.role === 'implementer') writeFileSync(join(bound.worktree, bound.worktree.endsWith('-second') ? 'two.txt' : 'value.txt'), '1\n')
          worker.complete(request.dispatch.role === 'implementer' ? { complete: true, summary: 'Implemented' } : review)
        } finally { await worker.close() }
      }
    }
    expect(batches).toBeLessThan(10)
    expect(status(task.runDir).receipts).toHaveLength(5)
    expect(status(task.runDir).receipts.every(receipt => receipt.model && receipt.effort)).toBe(true)
    expect(setupWorkers(plugin, task.profile).changed).toEqual([])
  })
  it('amends omitted ownership without losing work or replacing the original plan', async () => {
    const plan = fixturePlan(); plan.stages[0].implementer.mcp = []
    const task = fixture(plan); const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')
    await execute(task.runDir, host(transport))
    const path = paths(task.runDir)[0]; const request = readRequest(path)
    startWorker(path); writeFileSync(join(request.dispatch.worktree, 'outside.txt'), 'retained')
    completeWorker(path, JSON.stringify({ complete: true, summary: 'Done' }))
    expect((await execute(task.runDir, host(transport))).error).toContain('undeclared')
    const original = readFileSync(join(task.runDir, 'plan.yaml'), 'utf8')
    plan.stages[0].files.push('outside.txt')
    const amended = amendRun(task.runDir, stringify(plan), 'The inspected call path requires this file')
    expect(amended.status).toBe('ready'); expect(amended.stages['1'].review.rounds).toBe(0)
    expect(amended.receipts).toHaveLength(1)
    expect(readFileSync(join(task.runDir, 'plan.yaml'), 'utf8')).toBe(original)
    expect(readFileSync(join(request.dispatch.worktree, 'outside.txt'), 'utf8')).toBe('retained')
    expect(status(task.runDir).events?.at(-1)?.kind).toBe('contract-amendment')
  })
  it('refuses a live process and reconciles a stopped one without deleting its request', async () => {
    const plan = fixturePlan(); plan.stages[0].implementer.mcp = []
    const task = fixture(plan)
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]; const request = readRequest(path)
    startWorker(path); writeFileSync(`${path}.lease`, JSON.stringify({ pid: process.pid }))
    expect(() => reconcileRun(task.runDir, '1', 'Worker exited')).toThrow('still alive')
    expect(existsSync(`${path}.cancelled`)).toBe(false)
    const endedPid = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))
    writeFileSync(`${path}.lease`, JSON.stringify({ pid: endedPid }))
    writeFileSync(join(request.dispatch.worktree, 'value.txt'), 'partial')
    const recovered = reconcileRun(task.runDir, '1', 'Worker exited; inspected retained edits')
    expect(recovered.active).toEqual({}); expect(recovered.stages['1'].generation).toBe(1)
    expect(existsSync(`${path}.cancelled`)).toBe(true)
    expect(() => startWorker(path)).toThrow('superseded')
    expect(readFileSync(join(request.dispatch.worktree, 'value.txt'), 'utf8')).toBe('partial')
  })
  it('refuses to reconcile a started request that has no process lease, and cancels nothing', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const path = paths(task.runDir)[0]
    startWorker(path)
    expect(() => reconcileRun(task.runDir, '1', 'Worker exited')).toThrow('Scoped worker is missing its process lease; inspect the interrupted bind before recovery')
    expect(existsSync(`${path}.cancelled`)).toBe(false)
    expect(status(task.runDir).events ?? []).toEqual([])
  })
  it('connects simultaneous requests to different upstream processes rooted in their worktrees', async () => {
    const plan = fixturePlan(); plan.stages[0].implementer.mcp = ['fixture']
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: 'second', files: ['two.txt'] })
    const task = fixture(plan)
    const catalog = { fixture: fixtureServer() }
    const granting = pluginGranting(catalog)
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, catalog, 'workflow')))
    const workers = paths(task.runDir).map(path => ({ path, worker: new WorkerConnection(granting, task.profile, 'implementer') }))
    try {
      const bound = await Promise.all(workers.map(({path, worker}) => worker.bind(path)))
      expect(new Set(bound.map(result => result.processes[0].pid)).size).toBe(2)
      for (const [index, { path, worker }] of workers.entries()) {
        const result = await worker.call('fixture/identity', {})
        const identity = JSON.parse((result.content as Array<{text: string}>)[0].text)
        expect(identity.cwd).toBe(bound[index].worktree)
        expect(identity.pid).toBe(bound[index].processes[0].pid)
        await expect(worker.call('fixture/identity', { invalid: true })).rejects.toThrow('Invalid arguments')
        expect(existsSync(`${path}.mcp-fixture`)).toBe(true)
        worker.complete({ complete: true, summary: 'Verified process identity' })
      }
    } finally { await Promise.all(workers.map(({worker}) => worker.close())) }
  })

  it('validates arguments in the dialect a tool declares, so a draft 2020-12 server is callable', async () => {
    const plan = fixturePlan(); plan.stages[0].implementer.mcp = ['fixture']
    const task = fixture(plan)
    const catalog = { fixture: fixtureServer('2020-12') }
    const granting = pluginGranting(catalog)
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, catalog, 'workflow')))
    const worker = new WorkerConnection(granting, task.profile, 'implementer')
    try {
      const bound = await worker.bind(paths(task.runDir)[0])
      const result = await worker.call('fixture/identity', {})
      expect(JSON.parse((result.content as Array<{text: string}>)[0].text).pid).toBe(bound.processes[0].pid)
      await expect(worker.call('fixture/identity', { invalid: true })).rejects.toThrow('Invalid arguments')
    } finally { await worker.close() }
  })

  it('bounds pre-start delivery retries and safely supersedes an unclaimed batch', async () => {
    const task = fixture(); setupWorkers(plugin, task.profile); const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')
    await execute(task.runDir, host(transport)); transport.batch()
    expect(recordDeliveryFailure(task.runDir, 'Registry unavailable')).toMatchObject({ attempts: 1, retryAllowed: true })
    expect(recordDeliveryFailure(task.runDir, 'Registry still unavailable')).toMatchObject({ attempts: 2, retryAllowed: false })
    const blocked = await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    expect(blocked.error).toContain('failed twice')
    const old = paths(task.runDir)[0]
    expect(reconcileRun(task.runDir, '1', 'Registration repaired; old request never started').status).toBe('ready')
    expect(() => startWorker(old)).toThrow('superseded')
  })

  it('rebases retained work after an amended dependency and verifies it before integration', async () => {
    const plan = fixturePlan(); plan.coreReviewer.mcp = []
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: 'second', files: ['two.txt'], checks: [{name: 'two', command: 'test -f two.txt && test -f value.txt', timeoutSec: 5}] })
    const task = fixture(plan)
    let transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')
    await execute(task.runDir, host(transport))
    for (const path of paths(task.runDir)) {
      const request = readRequest(path); startWorker(path)
      if (request.dispatch.worktree.endsWith('-second')) {
        writeFileSync(join(request.dispatch.worktree, 'two.txt'), 'retained')
        writeFileSync(join(request.dispatch.worktree, 'outside.txt'), 'required wiring')
        completeWorker(path, JSON.stringify({complete: true, summary: 'Scope omitted from plan'}))
      } else {
        writeFileSync(join(request.dispatch.worktree, 'value.txt'), 'partial')
        completeWorker(path, JSON.stringify({complete: false, status: 'partial', summary: 'Needs completion'}))
      }
    }
    expect((await execute(task.runDir, host(transport))).status).toBe('blocked')
    reconcileRun(task.runDir, '1', 'Partial result retained; finish the value')
    plan.stages[1].files.push('outside.txt'); plan.stages[1].dependsOn = ['1']; plan.stages[1].checks[0].requires = ['1']
    amendRun(task.runDir, stringify(plan), 'Router ownership and check prerequisite were omitted')
    for (let batch = 0; batch < 8; batch++) {
      transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')
      const run = await execute(task.runDir, host(transport))
      expect(run.status, run.error).not.toBe('blocked')
      if (run.status === 'awaiting-merge') {
        expect(readFileSync(join(run.worktree, 'two.txt'), 'utf8')).toBe('retained')
        expect(readFileSync(join(run.worktree, 'outside.txt'), 'utf8')).toBe('required wiring')
        expect(run.stages.second.base).not.toBe(task.run.parentHead)
        expect(run.stages.second.review.rounds).toBe(0)
        execFileSync('git', ['merge-base', '--is-ancestor', run.stages['1'].head ?? '', run.stages.second.base], { cwd: run.worktree })
        const secondReview = paths(task.runDir).map(path => readRequest(path)).find(request => request.dispatch.role === 'correctness' && request.dispatch.worktree.endsWith('-second') && request.dispatch.controller?.generation === run.stages.second.generation)
        expect(secondReview?.dispatch.prompt).toContain(`DIFF BASE: ${run.stages.second.base}`)
        expect(run.receipts.filter(receipt => receipt.stage === 'second' && receipt.role === 'correctness').map(receipt => receipt.generation)).toEqual([run.stages.second.generation])
        return
      }
      for (const path of paths(task.runDir).filter(path => !existsSync(`${path}.started`))) {
        const request = readRequest(path); startWorker(path)
        if (request.dispatch.role === 'implementer' && request.dispatch.worktree.endsWith('-1')) writeFileSync(join(request.dispatch.worktree, 'value.txt'), '1')
        completeWorker(path, JSON.stringify(request.dispatch.role === 'implementer' ? {complete: true, summary: 'Finished retained work'} : review))
      }
    }
    throw new Error('Recovery did not complete')
  })

  it('reconciles a stopped reviewer without dispatching another implementer or discarding passed checks', async () => {
    const plan = fixturePlan(); plan.coreReviewer.mcp = []
    const task = fixture(plan)
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const impl = paths(task.runDir)[0]; const request = readRequest(impl)
    startWorker(impl); writeFileSync(join(request.dispatch.worktree, 'value.txt'), '1')
    completeWorker(impl, JSON.stringify({ complete: true, summary: 'Implemented' }))
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const reviewer = paths(task.runDir).find(path => readRequest(path).dispatch.role === 'correctness')!
    startWorker(reviewer)
    const pid = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))
    writeFileSync(`${reviewer}.lease`, JSON.stringify({ pid }))
    const before = status(task.runDir).stages['1'].checkedTree
    const recovered = reconcileRun(task.runDir, '1', 'Reviewer process exited before its report')
    expect(recovered.stages['1'].implementationDone).toBe(true)
    expect(recovered.stages['1'].checkedTree).toBe(before)
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const pending = paths(task.runDir).filter(path => !existsSync(`${path}.started`))
    expect(pending).toHaveLength(1)
    expect(readRequest(pending[0]).dispatch.role).toBe('correctness')
  })

})

describe('stage recovery budgets and controller claims', () => {
  const deadPid = () => Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))
  const journalPath = (runDir: string) => join(runDir, 'run.json')
  const rewrite = (runDir: string, change: (journal: any) => void) => {
    const journal = JSON.parse(readFileSync(journalPath(runDir), 'utf8'))
    change(journal)
    writeFileSync(journalPath(runDir), JSON.stringify(journal))
  }
  const seed = (runDir: string, ...causes: Array<string | undefined>) => rewrite(runDir, journal => {
    journal.events = [...(journal.events ?? []), ...causes.map(cause => ({ kind: 'reconcile', stage: '1', reason: 'seeded', at: new Date().toISOString(), ...(cause ? { cause } : {}) }))]
  })
  const transport = (task: ReturnType<typeof fixture>) => host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow'))
  async function stoppedWorker(task: ReturnType<typeof fixture>) {
    await execute(task.runDir, transport(task))
    const path = paths(task.runDir).find(candidate => !existsSync(`${candidate}.started`) && !existsSync(`${candidate}.cancelled`))!
    startWorker(path)
    writeFileSync(`${path}.lease`, JSON.stringify({ pid: deadPid() }))
    return path
  }

  it('spends the budget on a worker whose outcome is unknown, never on one that started nothing', async () => {
    const task = fixture()
    seed(task.runDir, 'controller-killed', 'controller-killed', 'never-started', 'never-started')
    await stoppedWorker(task)
    const recovered = reconcileRun(task.runDir, '1', 'Worker exited without completion')
    expect(recovered.events!.at(-1)).toMatchObject({ kind: 'reconcile', stage: '1', cause: 'worker-stopped' })
  })

  it('records an unstarted request as a cause that costs nothing', async () => {
    const task = fixture()
    seed(task.runDir, 'worker-stopped', 'partial-result')
    await execute(task.runDir, transport(task))
    const recovered = reconcileRun(task.runDir, '1', 'Registration repaired; the old request never started')
    expect(recovered.events!.at(-1)).toMatchObject({ kind: 'reconcile', cause: 'never-started' })
  })

  for (const seeded of [['worker-stopped', 'partial-result'], [undefined, undefined]] as const) {
    it(`exhausts the budget after two charged reconciliations (${seeded[0] ?? 'recorded without a cause'})`, async () => {
      const task = fixture()
      seed(task.runDir, ...seeded)
      const path = await stoppedWorker(task)
      expect(() => reconcileRun(task.runDir, '1', 'Worker exited without completion')).toThrow('Reconciliation budget exhausted')
      expect(existsSync(`${path}.cancelled`)).toBe(false)
    })
  }

  it('releases a dead controller claim at dispatch without spending a reconciliation', async () => {
    const task = fixture()
    await execute(task.runDir, transport(task))
    const path = paths(task.runDir)[0]
    const request = readRequest(path)
    startWorker(path)
    writeFileSync(join(request.dispatch.worktree, 'value.txt'), '1')
    completeWorker(path, JSON.stringify({ complete: true, summary: 'Implemented' }))
    // A controller the host killed after it had accepted the implementation and moved on to
    // checks: acceptance is recorded, no worker is outstanding, and only the claim outlives it.
    rewrite(task.runDir, journal => { journal.stages['1'].claim = { token: 'a'.repeat(32), pid: deadPid() }; journal.active = {}; journal.status = 'running' })
    expect(status(task.runDir).stages['1'].claim).toBeDefined()
    await execute(task.runDir, transport(task))
    const run = status(task.runDir)
    expect(run.stages['1'].claim).toBeUndefined()
    expect(run.events!.filter(event => event.kind === 'claim-released')).toHaveLength(1)
    expect(run.events!.filter(event => event.kind === 'reconcile')).toHaveLength(0)
    expect(run.stages['1'].generation ?? 0).toBe(0)
  })

  it('refuses to release a claim whose owner is alive or whose worker is unresolved', async () => {
    const task = fixture()
    await execute(task.runDir, transport(task))
    const path = paths(task.runDir)[0]
    rewrite(task.runDir, journal => { journal.stages['1'].claim = { token: 'a'.repeat(32), pid: process.pid } })
    expect(() => clearClaim(task.runDir, '1', 'The host killed the controller')).toThrow('still alive')
    rewrite(task.runDir, journal => { journal.stages['1'].claim = { token: 'a'.repeat(32), pid: deadPid() } })
    startWorker(path)
    expect(() => clearClaim(task.runDir, '1', 'The host killed the controller')).toThrow('A worker is still recorded')
    rewrite(task.runDir, journal => { journal.active = {} })
    expect(() => clearClaim(task.runDir, '1', 'The host killed the controller')).toThrow('reconcile its outcome instead')
    expect(() => clearClaim(task.runDir, '1', '   ')).toThrow('concrete reason')
    writeFileSync(join(readRequest(path).dispatch.worktree, 'value.txt'), '1')
    completeWorker(path, JSON.stringify({ complete: true, summary: 'Implemented' }))
    const cleared = clearClaim(task.runDir, '1', 'The host killed the controller')
    expect(cleared.stages['1'].claim).toBeUndefined()
    expect(cleared.events!.at(-1)).toMatchObject({ kind: 'claim-released', stage: '1' })
    expect(cleared.events!.filter(event => event.kind === 'reconcile')).toHaveLength(0)
    expect(cleared.stages['1'].generation ?? 0).toBe(0)
    expect(() => clearClaim(task.runDir, '1', 'Already released')).toThrow('holds no controller claim')
  })
})

describe('per-role worker definitions and planned effort', () => {
  const agent = process.env.AI_AGENT
  afterEach(() => { if (agent === undefined) delete process.env.AI_AGENT; else process.env.AI_AGENT = agent })
  function effortPlan() {
    const plan = fixturePlan()
    plan.coreReviewer = { model: 'opus', effort: 'high' }
    plan.stages[0].implementer = { model: 'opus', effort: 'low', mcp: [], repair: { model: 'opus', effort: 'medium' } }
    plan.stages[0].risks = ['operations']
    plan.stages[0].reviewers = [{ role: 'operations', model: 'opus', effort: 'xhigh', reason: 'Exercises a specialist effort', mcp: [] }]
    return plan
  }
  const effortWarnings = (writes: unknown[][]) => writes.map(([text]) => String(text)).filter(text => text.includes('drops the serial Agent effort'))

  it('names the per-role agent type and passes each serial entry its planned effort', async () => {
    const task = fixture(effortPlan()); setupWorkers(plugin, task.profile)
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'serial')
    await execute(task.runDir, host(transport))
    const batch = transport.batch() as { agents: Array<{ subagent_type: string; effort: string; model: string }> }
    expect(batch.agents).toHaveLength(1)
    expect(batch.agents[0]).toMatchObject({ subagent_type: workerAgentType(plugin, task.profile, 'implementer'), effort: 'low', model: 'opus' })
    expect(Object.keys(batch.agents[0]).sort()).toEqual(['description', 'effort', 'model', 'prompt', 'subagent_type'])
    expect(readRequest(paths(task.runDir)[0]).agentType).toBe(`${workerIdentity(plugin, task.profile).prefix}-implementer-v2`)
  })

  it('refuses a full model ID on the serial engine naming Workflow alone, writing nothing, while a Workflow dispatch of it writes the request', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
    const written = paths(task.runDir)
    const pinned = { ...readRequest(written[0]).dispatch, model: 'claude-opus-4-1-20250805' }
    const refusal = await nativeTransport(task.runDir, plugin, task.profile, {}, 'serial').dispatch(pinned).then(() => undefined, (error: unknown) => error)
    if (!(refusal instanceof Error)) throw new Error('The serial engine accepted a full model ID')
    expect(refusal.message).toBe('Native Agent supports model aliases sonnet, opus, haiku or fable; use Workflow for full model IDs')
    expect(refusal.message).not.toMatch(/sdk/i)
    expect(paths(task.runDir)).toEqual(written)
    await expect(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow').dispatch(pinned)).rejects.toBeInstanceOf(DispatchPending)
    const added = paths(task.runDir).filter(path => !written.includes(path))
    expect(added.map(path => readRequest(path).dispatch.model)).toEqual(['claude-opus-4-1-20250805'])
  })

  it.each([
    [['xhigh'], ['1 / implementer / 0: requested low effort but ran at xhigh']],
    [['low'], undefined],
  ])('records the served efforts %j of a serial worker planned at low effort and flags a difference', async (served, warnings) => {
    const task = fixture(effortPlan())
    const pass = async () => {
      const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'serial')
      await execute(task.runDir, host(transport))
      return transport
    }
    await pass()
    const offered = (await pass()).batch() as { agents: Array<{ effort: string }> }
    expect(offered.agents[0].effort).toBe('low')
    const implementation = paths(task.runDir)[0]
    writeFileSync(`${implementation}.worker-stopped`, JSON.stringify({ kind: 'SubagentStop', handle: 'fixture', models: ['claude-opus-4-8'], versions: ['2.1.291'], efforts: served }))
    startWorker(implementation)
    writeFileSync(join(readRequest(implementation).dispatch.worktree, 'value.txt'), '1\n')
    completeWorker(implementation, JSON.stringify({ complete: true, summary: 'Created value.txt' }))
    await pass()
    const run = status(task.runDir)
    expect(run.receipts[0]).toMatchObject({ effort: 'low', served: { efforts: served } })
    if (warnings) expect(summarize(run)).toMatchObject({ servedEffortWarnings: warnings })
    else expect(summarize(run)).not.toHaveProperty('servedEffortWarnings')
  })

  it('binds the role\'s worker name, and refuses every other name before any worker file exists', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'serial')))
    const path = paths(task.runDir)[0]
    const request = readRequest(path)
    const { prefix } = workerIdentity(plugin, task.profile)
    const bindAs = (agentType: string) => {
      writeFileSync(path, JSON.stringify({ ...request, agentType }))
      return bindSupervisedWorker(plugin, task.profile, 'implementer', path)
    }
    writeFileSync(`${path}.cancelled`, '{}')
    await expect(bindAs(`${prefix}-implementer-v2`)).rejects.toThrow('Worker request is completed, stopped or superseded')
    rmSync(`${path}.cancelled`)
    for (const [agentType, refusal] of [
      [`${prefix}-reviewer-v2`, 'Request does not belong to this worker profile'],
      ['downbeat-worker-000000000000-implementer-v2', 'Request does not belong to this worker profile'],
      [`${prefix}-implementer`, 'Workflow agent identity changed'],
    ]) {
      await expect(bindAs(agentType), agentType).rejects.toThrow(refusal)
      expect(['.started', '.supervisor', '.lease'].filter(suffix => existsSync(`${path}${suffix}`))).toEqual([])
    }
  })

  it('refuses to bind an unstarted request that names no controller scope before any worker file exists', async () => {
    const task = fixture()
    await execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'serial')))
    const saved = readRequest(paths(task.runDir)[0])
    const dispatch = { ...saved.dispatch, controller: undefined }
    const id = createHash('sha256').update(JSON.stringify(dispatch)).digest('hex').slice(0, 32)
    const path = join(task.runDir, 'requests', `${id}.json`)
    writeFileSync(path, JSON.stringify({ ...saved, id, dispatch }))
    await expect(bindSupervisedWorker(plugin, task.profile, 'implementer', path)).rejects.toThrow('Unstarted request names no controller scope; reconcile its stage before binding')
    expect(['.started', '.supervisor', '.lease'].filter(suffix => existsSync(`${path}${suffix}`))).toEqual([])
  })

  it.each([
    ['claude-code_2-1-291_agent', ['high'], true],
    ['claude-code_2-1-292_agent', ['low'], false],
    ['claude-code_2-1-1000_agent', ['low'], false],
    ['claude-code_2-1-291_agent', ['xhigh'], false],
    ['claude-code_2-1-291_agent', [], false],
    [undefined, ['medium'], true],
  ] as const)('serialEffortWarning(%s, %j) warns: %s', (agentName, efforts, warns) => {
    const warning = serialEffortWarning(agentName, efforts)
    if (!warns) return expect(warning).toBeUndefined()
    expect(warning).toMatch(/^downbeat: /)
    expect(warning).not.toContain('\n')
    expect(warning).toContain('2.1.292')
    expect(warning).toContain('xhigh')
    for (const effort of efforts) expect(warning).toContain(effort)
    expect(warning).toContain(agentName ? 'Claude Code 2.1.291' : 'AI_AGENT names no Claude Code release')
  })

  it('writes one effort warning per serial batch below 2.1.292 and none on 2.1.292, for a Workflow batch or for an empty batch', async () => {
    const batchWarnings = async (engine: 'serial' | 'workflow', agentName: string, dispatch = true) => {
      const task = fixture(effortPlan())
      process.env.AI_AGENT = agentName
      const transport = nativeTransport(task.runDir, plugin, task.profile, {}, engine)
      if (dispatch) {
        await execute(task.runDir, host(transport))
        const resumed = nativeTransport(task.runDir, plugin, task.profile, {}, engine)
        await execute(task.runDir, host(resumed))
        return captureWarnings(() => resumed.batch())
      }
      return captureWarnings(() => transport.batch())
    }
    const captureWarnings = (batch: () => object) => {
      const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      try { batch(); return effortWarnings(write.mock.calls) } finally { write.mockRestore() }
    }
    expect(await batchWarnings('serial', 'claude-code_2-1-291_agent')).toHaveLength(1)
    expect(await batchWarnings('serial', 'claude-code_2-1-292_agent')).toEqual([])
    expect(await batchWarnings('workflow', 'claude-code_2-1-291_agent')).toEqual([])
    expect(await batchWarnings('serial', 'claude-code_2-1-291_agent', false)).toEqual([])
  })
})

describe('a Workflow gate check that grants files', () => {
  const FIXTURE = 'data.fixture.json'
  const NAMES_FIXTURE_UNTIL_FIXED = `grep -q fixed ${FIXTURE} || { echo '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯'; echo ' FAIL  tests/data.test.ts > loads'; echo " ❯ ${FIXTURE}:3:1"; exit 1; }`
  const grants = (runDir: string) => (status(runDir).events ?? []).filter(event => event.kind === 'integration-files')

  function gateTask(gate: string) {
    const plan = fixturePlan(); plan.coreReviewer.mcp = []; plan.stages[0].implementer.mcp = []
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
    plan.integration = { brief: 'Verify the combined value files; no specialist risk crosses stages.', risks: [], reviewers: [], checks: [{ name: 'integrated suite', command: gate, timeoutSec: 5 }] }
    return fixture(plan, { [FIXTURE]: '{}\n' })
  }
  const run = (task: ReturnType<typeof gateTask>) => execute(task.runDir, host(nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')))
  const integrationImplementer = (runDir: string) => paths(runDir).find(path => readRequest(path).dispatch.controller?.stage === '_integration' && readRequest(path).dispatch.role === 'implementer' && !existsSync(`${path}.complete`))

  /** Completes the stages' workers until a run dispatches the integration repair; returns it and the grants recorded before that run. */
  async function untilIntegrationRepair(task: ReturnType<typeof gateTask>): Promise<{ repairPath: string; earlierGrants: number }> {
    for (let batch = 0; batch < 6; batch++) {
      const earlierGrants = grants(task.runDir).length
      await run(task)
      const repairPath = integrationImplementer(task.runDir)
      if (repairPath) return { repairPath, earlierGrants }
      for (const path of paths(task.runDir).filter(path => !existsSync(`${path}.started`))) {
        const request = readRequest(path)
        startWorker(path)
        if (request.dispatch.role === 'implementer') writeFileSync(join(request.dispatch.worktree, request.dispatch.controller?.stage === '2' ? 'two.txt' : 'value.txt'), '1\n')
        completeWorker(path, JSON.stringify(request.dispatch.role === 'implementer' ? { complete: true, summary: 'Implemented' } : review))
      }
    }
    throw new Error('The gate dispatched no repair')
  }

  it('dispatches the repair with the granted file in the same run whose own gate check granted it', async () => {
    const task = gateTask(NAMES_FIXTURE_UNTIL_FIXED)
    const { repairPath, earlierGrants } = await untilIntegrationRepair(task)
    const granted = status(task.runDir)
    expect(earlierGrants).toBe(0)
    expect(granted.status, granted.error).toBe('running')
    expect(grants(task.runDir)).toEqual([expect.objectContaining({ files: [FIXTURE], previousHash: task.run.planHash, planHash: granted.planHash })])
    expect(granted.stages._integration).toMatchObject({ contractPlanHash: granted.planHash, review: { rounds: 1 } })
    expect(readRequest(repairPath).dispatch.files).toEqual(['value.txt', 'two.txt', FIXTURE])
    expect(readRequest(repairPath).dispatch.controller).toMatchObject({ stage: '_integration', planHash: granted.planHash, round: 1 })
  }, 60_000)

  it('returns waiting from a continuation whose gate check granted files, again when retried, and the next run dispatches the repair with the granted file', async () => {
    const task = gateTask(`grep -q ok value.txt || { echo "value.txt is not ok"; exit 1; }; ${NAMES_FIXTURE_UNTIL_FIXED}`)
    const { repairPath } = await untilIntegrationRepair(task)
    const repair = readRequest(repairPath)
    expect(grants(task.runDir)).toEqual([])
    startWorker(repairPath)
    writeFileSync(join(repair.dispatch.worktree, 'value.txt'), 'ok\n')
    completeWorker(repairPath, JSON.stringify({ complete: true, summary: 'Repaired value.txt' }))

    const continuation = await advanceNativeRequest(repairPath, plugin, task.profile, () => {})
    expect(continuation).toMatchObject({ stage: '_integration', completed: repair.id, planHash: repair.dispatch.controller?.planHash, status: 'waiting', next: null })
    expect(continuation.reason).toContain(`named ${FIXTURE}, which no stage owned`)
    const granted = status(task.runDir)
    expect(grants(task.runDir)).toEqual([expect.objectContaining({ files: [FIXTURE], previousHash: repair.dispatch.controller?.planHash, planHash: granted.planHash })])
    expect(granted.stages._integration).toMatchObject({ contractPlanHash: granted.planHash, review: { rounds: 1 } })
    expect(existsSync(`${repairPath}.advance`)).toBe(false)
    expect(await advanceNativeRequest(repairPath, plugin, task.profile, () => {})).toMatchObject({ status: 'waiting', planHash: repair.dispatch.controller?.planHash, reason: expect.stringContaining(`Granted ${FIXTURE} to the integration repair`) })

    await run(task)
    const next = integrationImplementer(task.runDir)
    if (!next) throw new Error('The next run dispatched no repair')
    expect(readRequest(next).dispatch.files).toEqual(['value.txt', 'two.txt', FIXTURE])
    expect(readRequest(next).dispatch.controller).toMatchObject({ stage: '_integration', planHash: granted.planHash, round: 2 })
  }, 60_000)
})
