import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema, ErrorCode, type Progress } from '@modelcontextprotocol/sdk/types.js'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { hostLockPath, type HostLockRecord } from './host-lock.js'
import { processStartTime } from './lib/process.js'
import { nativeTransport } from './native.js'
import { execute, prepare, status, type Run } from './runner.js'
import { readSupervisor, stopSupervisedWorker, type Supervisor } from './worker-owner.js'

const plugin = resolve('..')
// Wider than the synchronous stretch of a settled complete's stage pass, during which the adapter sends no progress.
const IDLE_LIMIT_MS = 3000
const PROGRESS_INTERVAL_MS = 200
const implemented = { complete: true, summary: 'Wrote value.txt' }
// The adapter's lock wait must not depend on the vitest runs this machine happens to have, this suite's own included.
const EMPTY_PROCESS_TABLE = `import { createRequire, syncBuiltinESMExports } from 'node:module'
const childProcess = createRequire(import.meta.url)('node:child_process')
const realExecFileSync = childProcess.execFileSync
childProcess.execFileSync = (file, args, options) => file === 'ps' && args?.includes('-axww') ? '' : realExecFileSync(file, args, options)
syncBuiltinESMExports()
`

const roots: string[] = []
const clients: Client[] = []
const owners: Supervisor[] = []
const holders: ChildProcess[] = []
afterEach(async () => {
  for (const holder of holders.splice(0)) holder.kill('SIGKILL')
  await Promise.allSettled(owners.splice(0).map(owner => stopSupervisedWorker(owner, { kind: 'test-cleanup' })))
  await Promise.allSettled(clients.splice(0).map(client => client.close()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  roots.push(directory)
  return directory
}

async function workflowStageWithExclusiveCheck() {
  const root = temporaryDirectory('downbeat-worker-mcp-')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  const plan = fixturePlan()
  plan.stages[0].checks = [{ name: 'suite', command: 'test -f value.txt', timeoutSec: 5, exclusive: true }]
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'fixture')
  const profile = join(root, 'profile')
  const { runDir } = prepare(join(root, 'plan.yaml'), root)
  await execute(runDir, { transport: nativeTransport(runDir, plugin, profile, {}, 'workflow'), provision() {}, progress() {} })
  const [path] = readdirSync(join(runDir, 'requests')).filter(file => file.endsWith('.json')).map(file => join(runDir, 'requests', file))
  const support = temporaryDirectory('downbeat-worker-mcp-support-')
  const processTable = join(support, 'empty-process-table.mjs')
  writeFileSync(processTable, EMPTY_PROCESS_TABLE)
  return { runDir, profile, path, lockDirectory: join(support, 'locks'), processTable }
}

type Task = Awaited<ReturnType<typeof workflowStageWithExclusiveCheck>>

async function adapter(task: Task): Promise<Client> {
  const client = new Client({ name: 'idle-limited-claude-fixture', version: '1' })
  clients.push(client)
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined)),
    DOWNBEAT_HOST_LOCK_DIR: task.lockDirectory,
    DOWNBEAT_WORKER_PROGRESS_INTERVAL_MS: String(PROGRESS_INTERVAL_MS),
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${JSON.stringify(task.processTable)}`,
  }
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', resolve('node_modules/tsx/dist/loader.mjs'), resolve('worker-mcp.ts'), 'implementer', task.profile], stderr: 'pipe', env }))
  return client
}

function unpack(response: unknown) {
  const result = CallToolResultSchema.parse(response)
  const text = result.content.find(block => block.type === 'text')
  if (result.isError || text?.type !== 'text') throw new Error(text?.type === 'text' ? text.text : 'Missing text')
  return JSON.parse(text.text)
}

async function bind(client: Client, task: Task) {
  const bound = unpack(await client.callTool({ name: 'bind', arguments: { requestPath: task.path } }))
  owners.push(readSupervisor(task.profile, 'implementer', bound.handle))
  return bound
}

function holdHostLock(lockDirectory: string): ChildProcess {
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  holders.push(holder)
  if (holder.pid === undefined) throw new Error('The fake lock holder did not start')
  const record: HostLockRecord = { token: 'holder-token', runId: 'other-run', runDir: '/elsewhere/runs/other-run', stage: '7', check: 'suite', repository: '/elsewhere', pid: holder.pid, pidStart: processStartTime(holder.pid), since: new Date().toISOString() }
  mkdirSync(lockDirectory, { recursive: true })
  writeFileSync(hostLockPath(lockDirectory), JSON.stringify(record))
  return holder
}

async function endHolder(holder: ChildProcess): Promise<void> {
  const closed = new Promise(done => holder.once('close', done))
  holder.kill('SIGKILL')
  await closed
}

async function stageState(runDir: string, isReached: (run: Run) => boolean, description: string): Promise<Run> {
  for (let polls = 0; polls < 500; polls++) {
    const run = status(runDir)
    if (isReached(run)) return run
    await delay(20)
  }
  throw new Error(`Stage never reached: ${description}`)
}

const isWaitingForLock = (run: Run) => run.stages['1']?.checkWait?.reason === 'lock'

describe('the worker adapter\'s complete tool', () => {
  it('says a hand-in runs the checks before it saves and that a call after a NOTHING SAVED error runs them again', async () => {
    const client = new Client({ name: 'tool-listing-fixture', version: '1' })
    clients.push(client)
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', resolve('node_modules/tsx/dist/loader.mjs'), resolve('worker-mcp.ts'), 'implementer', temporaryDirectory('downbeat-worker-mcp-profile-')], stderr: 'pipe' }))
    const { tools } = await client.listTools()
    const description = tools.find(tool => tool.name === 'complete')?.description ?? ''
    expect(description).toBe('Persist your result and advance only this request. Workflow returns a controller continuation to copy unchanged into StructuredOutput. May wait for deterministic checks. For an implementer whose instructions carry CHECKS AT COMPLETE, the stage checks run before the result is saved, and a failing check is returned as an error with nothing saved. Use complete:false when partial or blocked. An identical retry after a saved result is safe; after an error whose first line contains NOTHING SAVED, another call runs the checks again.')
    expect(description).not.toContain('An identical retry is safe.')
    expect(description).not.toContain('Persist your final result')
  }, 30_000)
})

describe('the worker adapter\'s complete call while its checks wait', () => {
  it('sends progress notifications that keep the call alive past the client\'s idle limit, and stops once it settles', async () => {
    const task = await workflowStageWithExclusiveCheck()
    const holder = holdHostLock(task.lockDirectory)
    const client = await adapter(task)
    const bound = await bind(client, task)
    writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
    const updates: Progress[] = []
    const began = Date.now()
    const completion = client.callTool({ name: 'complete', arguments: { handle: bound.handle, result: implemented } }, undefined, { timeout: IDLE_LIMIT_MS, resetTimeoutOnProgress: true, onprogress: update => updates.push(update) })
    const waiting = await stageState(task.runDir, isWaitingForLock, 'waiting for the host vitest lock')
    expect(waiting.stages['1'].checkWait).toMatchObject({ check: 'suite', holder: { runId: 'other-run', stage: '7', pid: holder.pid } })
    expect(existsSync(`${task.path}.complete`)).toBe(false)
    await delay(3 * IDLE_LIMIT_MS)
    expect(updates.length).toBeGreaterThanOrEqual(5)
    expect(updates.map(update => update.progress)).toEqual(updates.map((_, index) => index + 1))
    await endHolder(holder)
    const continuation = unpack(await completion)
    expect(Date.now() - began).toBeGreaterThan(3 * IDLE_LIMIT_MS)
    expect(continuation).toMatchObject({ completed: bound.request, status: 'next', next: { role: 'correctness', round: 0 } })
    expect(status(task.runDir).stages['1']).toMatchObject({ checksPassed: true, review: { rounds: 0 } })
    const sent = updates.length
    await delay(3 * PROGRESS_INTERVAL_MS)
    expect(updates).toHaveLength(sent)
  }, 30000)

  it('stops its progress notifications once the client cancels the call', async () => {
    const task = await workflowStageWithExclusiveCheck()
    const holder = holdHostLock(task.lockDirectory)
    const client = await adapter(task)
    const bound = await bind(client, task)
    writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
    const strayProgress: Error[] = []
    client.onerror = error => { if (error.message.includes('progress notification for an unknown token')) strayProgress.push(error) }
    const cancellation = new AbortController()
    const updates: Progress[] = []
    const completion = client.callTool({ name: 'complete', arguments: { handle: bound.handle, result: implemented } }, undefined, { signal: cancellation.signal, onprogress: update => updates.push(update) })
    await stageState(task.runDir, isWaitingForLock, 'waiting for the host vitest lock')
    for (let polls = 0; polls < 100 && updates.length < 2; polls++) await delay(PROGRESS_INTERVAL_MS / 4)
    expect(updates.length).toBeGreaterThanOrEqual(2)
    cancellation.abort()
    await expect(completion).rejects.toThrow()
    await delay(4 * PROGRESS_INTERVAL_MS)
    expect(strayProgress).toEqual([])
    await endHolder(holder)
    await stageState(task.runDir, run => run.stages['1'].checksPassed, 'checks passed after the cancelled call')
  }, 30000)

  it('is aborted by the same idle limit when the call asks for no progress', async () => {
    const task = await workflowStageWithExclusiveCheck()
    const holder = holdHostLock(task.lockDirectory)
    const client = await adapter(task)
    const bound = await bind(client, task)
    writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
    const completion = client.callTool({ name: 'complete', arguments: { handle: bound.handle, result: implemented } }, undefined, { timeout: IDLE_LIMIT_MS })
    await expect(completion).rejects.toMatchObject({ code: ErrorCode.RequestTimeout })
    const waiting = await stageState(task.runDir, isWaitingForLock, 'waiting for the host vitest lock after the call was aborted')
    expect(waiting.stages['1'].checksPassed).toBe(false)
    await endHolder(holder)
    await stageState(task.runDir, run => run.stages['1'].checksPassed, 'checks passed after the abandoned call')
  }, 30000)
})

describe('the worker adapter\'s bind of a request whose abandoned complete still waits on its checks', () => {
  async function abandonedCompleteWaitingForLock() {
    const task = await workflowStageWithExclusiveCheck()
    const holder = holdHostLock(task.lockDirectory)
    const client = await adapter(task)
    const bound = await bind(client, task)
    writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
    const cancellation = new AbortController()
    const completion = client.callTool({ name: 'complete', arguments: { handle: bound.handle, result: implemented } }, undefined, { signal: cancellation.signal })
    await stageState(task.runDir, isWaitingForLock, 'waiting for the host vitest lock')
    expect(existsSync(`${task.path}.complete`)).toBe(false)
    cancellation.abort()
    await expect(completion).rejects.toThrow()
    return { task, holder, client, bound }
  }

  it('sends progress notifications that keep the rebind alive past the client\'s idle limit, then returns the saved continuation', async () => {
    const { task, holder, client, bound } = await abandonedCompleteWaitingForLock()
    const updates: Progress[] = []
    const began = Date.now()
    const rebind = client.callTool({ name: 'bind', arguments: { requestPath: task.path } }, undefined, { timeout: IDLE_LIMIT_MS, resetTimeoutOnProgress: true, onprogress: update => updates.push(update) })
    await delay(3 * IDLE_LIMIT_MS)
    expect(updates.length).toBeGreaterThanOrEqual(5)
    expect(updates.map(update => update.progress)).toEqual(updates.map((_, index) => index + 1))
    expect(updates[0].message).toBe('bind is still running or waiting for the stage checks')
    await endHolder(holder)
    const continuation = unpack(await rebind)
    expect(Date.now() - began).toBeGreaterThan(3 * IDLE_LIMIT_MS)
    expect(continuation).toMatchObject({ completed: bound.request, status: 'next', next: { role: 'correctness', round: 0 } })
    expect(continuation).toEqual(JSON.parse(readFileSync(`${task.path}.advance`, 'utf8')))
    expect(status(task.runDir).stages['1']).toMatchObject({ checksPassed: true, review: { rounds: 0 } })
    const sent = updates.length
    await delay(3 * PROGRESS_INTERVAL_MS)
    expect(updates).toHaveLength(sent)
  }, 30000)

  it('is aborted by the client\'s idle limit when the rebind asks for no progress', async () => {
    const { task, holder, client } = await abandonedCompleteWaitingForLock()
    const rebind = client.callTool({ name: 'bind', arguments: { requestPath: task.path } }, undefined, { timeout: IDLE_LIMIT_MS })
    await expect(rebind).rejects.toMatchObject({ code: ErrorCode.RequestTimeout })
    expect(status(task.runDir).stages['1'].checksPassed).toBe(false)
    await endHolder(holder)
    await stageState(task.runDir, run => run.stages['1'].checksPassed, 'checks passed after the abandoned rebind')
  }, 30000)
})
