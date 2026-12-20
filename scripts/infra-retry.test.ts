import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { sessionsDirectory } from './checkpoint.js'
import { fixturePlan } from './fixtures.js'
import { handInLockPath, readHandInRecord, writeHandInRecord, type HandInRecord, type HandInState } from './hand-in.js'
import { finishOrphanedHandIns, infraRetryDelayMs, retireInfraStops, workerEndingReader } from './infra-retry.js'
import { acquireRunLock, heldInfraRetry, parseJournal, stageInfraRetries } from './journal.js'
import { isProcessGroupRunning, processStartTime } from './lib/process.js'
import { nativeTransport } from './native.js'
import { advanceNativeRequest } from './native-continuation.js'
import type { Plan } from './plan.js'
import { execute, prepare, reconcileInfraStop, reconcileRun, runHandIn, stageInfraEnding, status, type Run } from './runner.js'
import type { Dispatch, Receipt } from './transport.js'
import { completeWorker, fingerprint, readRequest, startWorker } from './workflow.js'
import { stopWorkerFromWorkflow } from './worker-lifecycle.js'
import { bindSupervisedWorker, callSupervisedWorker, readSupervisor, stopSupervisedWorker, supervisorDirectory, supervisorRpc, type Supervisor } from './worker-owner.js'
import { setupWorkers } from './worker-setup.js'

const savingHook = vi.hoisted(() => ({ beforeSave: undefined as ((requestPath: string) => void) | undefined }))
vi.mock('./workflow.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./workflow.js')>()
  return {
    ...actual,
    completeWorker(requestPath: string, result: string) {
      savingHook.beforeSave?.(requestPath)
      return actual.completeWorker(requestPath, result)
    },
  }
})

const plugin = resolve('..')
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const SESSION = '0f5e4c2a-1111-4222-8333-444455556666'
const T0 = Date.parse('2026-10-14T12:00:00.000Z')
const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()

// Shapes of the last records Claude Code 2.1.296 wrote for workers that ended on each failure.
const synthetic = (text: string, fields: Record<string, unknown>) => JSON.stringify({
  isSidechain: true, type: 'assistant', timestamp: '2026-10-14T11:58:00.000Z',
  message: { id: 'synthetic', model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', stop_sequence: '', type: 'message', usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text }] },
  isApiErrorMessage: true, userType: 'external', entrypoint: 'cli', version: '2.1.296', ...fields,
})
const UNREACHABLE = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)"
const LOGIN_EXPIRED = 'Login expired · Please run /login'
const SESSION_LIMIT = "You've hit your session limit · resets 11:20pm (UTC)"
const PARENT_EXIT = 'The parent session exited while the worker waited on a tool result: its Workflow has no record and its journal shows it started only'
const work = JSON.stringify({ type: 'assistant', timestamp: '2026-10-14T11:55:00.000Z', message: { id: 'msg_w', model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } })
const toolResult = JSON.stringify({ type: 'user', timestamp: '2026-10-14T11:56:00.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } })
const ENDINGS = {
  enotfound: [work, toolResult, synthetic(UNREACHABLE, { error: 'server_error' })],
  loginExpired: [work, toolResult, synthetic(LOGIN_EXPIRED, { error: 'authentication_failed', apiErrorStatus: 401 })],
  promptTooLong: [work, toolResult, synthetic('Prompt is too long', { error: 'invalid_request', apiErrorStatus: 400 })],
  endTurn: [work, toolResult, JSON.stringify({ type: 'assistant', timestamp: '2026-10-14T11:57:00.000Z', message: { id: 'msg_e', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }], usage: { input_tokens: 1, output_tokens: 1 } } })],
  parentExit: [work, toolResult],
  sessionLimit: (resetsAt: number) => [work, toolResult, synthetic(SESSION_LIMIT, { error: 'rate_limit', apiErrorStatus: 429, quotaLimits: { status: 'rejected', resetsAt: resetsAt / 1000, rateLimitType: 'five_hour' } })],
  modelLimit: [work, toolResult, synthetic("You've reached your Fable limit", { error: 'rate_limit', apiErrorStatus: 429 })],
}

function fixture(plan: Plan = fixturePlan()) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-infra-'))); roots.push(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\nlocks/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'initial')
  const profile = join(root, 'profile'); mkdirSync(profile)
  // Definitions installed before the first dispatch, so a batch is not held back for their registration.
  setupWorkers(plugin, profile)
  const { runDir } = prepare(join(root, 'plan.yaml'), root)
  writeFileSync(join(runDir, 'parent-sessions.json'), JSON.stringify([SESSION]))
  return { root, profile, runDir, session: join(profile, 'projects', 'project', SESSION) }
}
type Task = ReturnType<typeof fixture>

interface Batch { scriptPath?: string; waiting: string[]; retrying?: Array<{ stage: string; cause: string; attempt: number; cap: number | null; retryAt: string }> }

/** One controller pass whose batch reads the clock at `now`. */
async function pass(task: Task, now: number, concurrency = 2): Promise<{ run: Run; batch: Batch }> {
  const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow', { now: () => now, concurrency })
  const run = await execute(task.runDir, { transport, provision() {}, progress() {}, profileDir: task.profile })
  return { run, batch: transport.batch() as Batch }
}

const requestPaths = (task: Task) => readdirSync(join(task.runDir, 'requests')).filter(name => name.endsWith('.json')).map(name => join(task.runDir, 'requests', name))
function openRequest(task: Task, stage = '1'): string {
  const path = requestPaths(task).find(candidate => readRequest(candidate).dispatch.controller?.stage === stage && !existsSync(`${candidate}.started`) && !existsSync(`${candidate}.cancelled`))
  if (!path) throw new Error(`Stage ${stage} has no unstarted request`)
  return path
}
/** The requests a batch handed its Workflow script, as its batch record names them. */
const offered = (task: Task, batch: Batch): string[] => batch.scriptPath ? JSON.parse(readFileSync(join(task.runDir, 'native-batch.json'), 'utf8')).map((name: string) => join(task.runDir, 'requests', name)) : []
const deadPid = () => Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))

/** Claims a request the way its supervisor does, for an owner process `pid` that, by default, has already exited. */
function boundWorker(task: Task, path: string, pid = deadPid()): string {
  const handle = randomBytes(24).toString('hex')
  const role = readRequest(path).dispatch.role === 'implementer' ? 'implementer' : 'reviewer'
  const owner = { version: 1, handle, path, profileDir: task.profile, role, endpoint: join(task.root, 'gone.sock'), pid }
  writeFileSync(`${path}.started`, String(Date.now()))
  writeFileSync(`${path}.lease`, JSON.stringify({ pid, startedAt: Date.now() }))
  writeFileSync(join(supervisorDirectory(task.profile), `${handle}.json`), JSON.stringify(owner))
  writeFileSync(`${path}.supervisor`, JSON.stringify(owner))
  return handle
}

/** A Workflow agent transcript whose first turns bind `requestPath` and receive `handle`, followed by `lines`. */
function transcript(requestPath: string, handle: string, lines: readonly string[]): string {
  const bind = [
    { type: 'user', message: { role: 'user', content: `Bind request ${requestPath} with your scoped MCP bind tool; its instructions are your assigned task.` } },
    { type: 'assistant', timestamp: '2026-10-14T11:50:00.000Z', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'bind-1', name: 'mcp__downbeat_worker_0123456789ab_v2_implementer__bind', input: { requestPath } }] } },
    { type: 'user', timestamp: '2026-10-14T11:50:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'bind-1', content: [{ type: 'text', text: JSON.stringify({ request: basename(requestPath, '.json'), handle }) }] }] } },
  ]
  return `${[...bind.map(record => JSON.stringify(record)), ...lines].join('\n')}\n`
}

let workflowRuns = 0
interface RecordedAgent { request: string; state: string; lines?: readonly string[]; handle?: string }

/** A Workflow run that ended: its record in the parent session names each agent's request and state. Returns the record. */
function endedWorkflow(task: Task, agents: readonly RecordedAgent[]): string {
  const runId = `wf_${++workflowRuns}`
  const script = join(task.runDir, `workflow-${runId}.js`)
  writeFileSync(script, '')
  const directory = join(task.session, 'subagents', 'workflows', runId)
  mkdirSync(directory, { recursive: true }); mkdirSync(join(task.session, 'workflows'), { recursive: true })
  agents.forEach((agent, index) => {
    if (agent.lines) writeFileSync(join(directory, `agent-a${index}.jsonl`), agent.handle ? transcript(agent.request, agent.handle, agent.lines) : `${agent.lines.join('\n')}\n`)
  })
  const progress = agents.map((agent, index) => ({ type: 'workflow_agent', agentId: `a${index}`, state: agent.state, promptPreview: `Bind request ${agent.request} with your scoped MCP bind tool; its instructions are your assigned task.` }))
  const record = join(task.session, 'workflows', `${runId}.json`)
  writeFileSync(record, JSON.stringify({ runId, scriptPath: script, status: 'completed', workflowProgress: progress }))
  return record
}

/** A Workflow run with no record, as a parent session that exited mid-run leaves it: its journal shows the agent started. */
function abandonedWorkflow(task: Task, request: string, handle: string, lines: readonly string[]): string {
  const directory = join(task.session, 'subagents', 'workflows', `wf_${++workflowRuns}`)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'journal.jsonl'), [{ type: 'launched' }, { type: 'started', key: 'k-a0', agentId: 'a0', label: 'a0' }].map(entry => JSON.stringify(entry)).join('\n'))
  writeFileSync(join(directory, 'agent-a0.jsonl'), transcript(request, handle, lines))
  return join(directory, 'journal.jsonl')
}

/** Records this test process as a process of the parent session in the profile's sessions directory. */
function runsSession(task: Task): void {
  mkdirSync(join(task.profile, 'sessions'), { recursive: true })
  writeFileSync(join(task.profile, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SESSION }))
}
const beforeThisProcess = () => new Date(Date.now() - process.uptime() * 1000 - 60_000)

function seed(task: Task, stage: string, ...events: Array<{ cause: string; attempt?: number }>): void {
  const path = join(task.runDir, 'run.json')
  const journal = JSON.parse(readFileSync(path, 'utf8'))
  journal.events = [...journal.events ?? [], ...events.map(event => ({ kind: 'reconcile', stage, reason: 'seeded', at: iso(T0 - HOUR), ...event }))]
  writeFileSync(path, JSON.stringify(journal))
}
const reconciles = (task: Task) => (status(task.runDir).events ?? []).filter(event => event.kind === 'reconcile')

describe('the infrastructure retry policy', () => {
  it('waits 30 s before the first network or authentication retry, doubling to at most 600 s', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 30].map(infraRetryDelayMs)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000])
  })

  it('names a stage cause only when an infrastructure failure ended every started worker, and a limit only when it stopped them all', () => {
    const network = { class: 'network', message: 'down' } as const
    const auth = { class: 'auth', message: 'login', status: 401 } as const
    const exit = { class: 'parent-exit', message: 'gone' } as const
    const limit = (resetsAt?: string) => ({ class: 'provider-limit', message: `limit ${resetsAt}`, ...(resetsAt ? { resetsAt } : {}) }) as const
    expect(stageInfraEnding([network])).toEqual({ cause: 'infra-network', message: 'down' })
    expect(stageInfraEnding([exit, network, auth])).toEqual({ cause: 'infra-auth', message: 'login' })
    expect(stageInfraEnding([exit, network])).toEqual({ cause: 'infra-network', message: 'down' })
    expect(stageInfraEnding([exit])).toEqual({ cause: 'parent-exit', message: 'gone' })
    expect(stageInfraEnding([limit(iso(T0)), limit(iso(T0 + HOUR))])).toEqual({ cause: 'provider-limit', message: `limit ${iso(T0 + HOUR)}`, resetsAt: iso(T0 + HOUR) })
    expect(stageInfraEnding([limit(iso(T0)), limit()])).toEqual({ cause: 'provider-limit', message: 'limit undefined' })
    expect(stageInfraEnding([limit(iso(T0)), network])).toBeUndefined()
    expect(stageInfraEnding([network, { class: 'other', message: 'end_turn' }])).toBeUndefined()
    expect(stageInfraEnding([network, undefined])).toBeUndefined()
    expect(stageInfraEnding([])).toBeUndefined()
  })

  it('counts network and authentication retries against one cap, keeps parent exits and limits apart, and holds only the latest reconciliation', () => {
    const at = iso(T0)
    const events: Run['events'] = [
      { kind: 'reconcile', stage: '1', cause: 'infra-network', attempt: 1, retryAt: iso(T0 + 30_000), reason: 'r', at },
      { kind: 'reconcile', stage: '1', cause: 'infra-auth', attempt: 2, retryAt: iso(T0 + 60_000), reason: 'r', at },
      { kind: 'reconcile', stage: '1', cause: 'parent-exit', attempt: 1, retryAt: at, reason: 'r', at },
      { kind: 'reconcile', stage: '2', cause: 'provider-limit', attempt: 1, resetsAt: iso(T0 + HOUR), retryAt: iso(T0 + HOUR), reason: 'r', at },
      { kind: 'reconcile', stage: '3', cause: 'infra-network', attempt: 1, retryAt: iso(T0 + 30_000), reason: 'r', at },
      { kind: 'reconcile', stage: '3', cause: 'worker-stopped', reason: 'r', at },
    ]
    expect(stageInfraRetries(events, '1')).toEqual({ count: 1, cap: 2, lastCause: 'parent-exit', retryAt: at })
    expect(stageInfraRetries(events, '2')).toEqual({ count: 1, cap: null, lastCause: 'provider-limit', retryAt: iso(T0 + HOUR) })
    expect(stageInfraRetries(events, '4')).toBeUndefined()
    expect(heldInfraRetry(events, '2', T0)).toEqual({ stage: '2', cause: 'provider-limit', attempt: 1, cap: null, retryAt: iso(T0 + HOUR) })
    expect(heldInfraRetry(events, '2', T0 + HOUR)).toBeUndefined()
    expect(heldInfraRetry(events, '1', T0)).toBeUndefined()
    expect(heldInfraRetry(events, '3', T0)).toBeUndefined()
  })

  it('accepts the new causes with an attempt and retry time in the journal, and refuses an attempt below 1', () => {
    const task = fixture()
    const journal = JSON.parse(readFileSync(join(task.runDir, 'run.json'), 'utf8'))
    const event = { kind: 'reconcile', stage: '1', cause: 'parent-exit', attempt: 1, retryAt: iso(T0), reason: 'r', at: iso(T0) }
    expect(parseJournal(JSON.stringify({ ...journal, events: [event, { ...event, cause: 'infra-network' }, { ...event, cause: 'infra-auth' }] })).events).toHaveLength(3)
    expect(() => parseJournal(JSON.stringify({ ...journal, events: [{ ...event, attempt: 0 }] }))).toThrow('Invalid run journal')
  })
})

describe('retiring workers an infrastructure failure ended', () => {
  it('stops a worker whose transcript ends on ENOTFOUND, offers nothing for its stage for 30 s, then a fresh generation, however much charged budget is spent', async () => {
    const task = fixture()
    await pass(task, T0)
    const first = openRequest(task)
    const handle = boundWorker(task, first)
    endedWorkflow(task, [{ request: first, state: 'error', handle, lines: ENDINGS.enotfound }])
    seed(task, '1', { cause: 'worker-stopped' }, { cause: 'partial-result' })

    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([{ stage: '1', outcome: 'retried', cause: 'infra-network', attempt: 1, cap: 30, retryAt: iso(T0 + 30_000) }])
    expect(JSON.parse(readFileSync(`${first}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'InfraStop', class: 'network', handle, transcript: join(task.session, 'subagents', 'workflows', `wf_${workflowRuns}`, 'agent-a0.jsonl') })
    expect(existsSync(`${first}.cancelled`)).toBe(true)
    const run = status(task.runDir)
    expect(reconciles(task).at(-1)).toEqual({ kind: 'reconcile', stage: '1', cause: 'infra-network', attempt: 1, retryAt: iso(T0 + 30_000), reason: `Infra retry 1/30 (infra-network): ${UNREACHABLE}`, at: iso(T0) })
    expect(run).toMatchObject({ status: 'ready', active: {} })
    expect(run.stages['1']).toMatchObject({ generation: 1, status: 'pending', recoveryNote: `Infra retry 1/30 (infra-network): ${UNREACHABLE}` })

    const held = await pass(task, T0 + 29_999)
    const second = openRequest(task)
    expect(held.batch.scriptPath).toBeUndefined()
    expect(held.batch.retrying).toEqual([{ stage: '1', cause: 'infra-network', attempt: 1, cap: 30, retryAt: iso(T0 + 30_000) }])
    expect(held.run.status).toBe('running')
    expect(JSON.parse(readFileSync(join(task.runDir, 'native-batch.json'), 'utf8'))).toEqual([basename(first)])

    const due = await pass(task, T0 + 30_000)
    expect(due.batch.retrying).toBeUndefined()
    expect(offered(task, due.batch)).toEqual([second])
    expect(readRequest(second).dispatch.controller).toMatchObject({ stage: '1', generation: 1 })
  })

  it('records the auth stop that spends the 30 shared network and authentication retries as a block naming the cap, the cause and the last error', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    const handle = boundWorker(task, path)
    endedWorkflow(task, [{ request: path, state: 'error', handle, lines: ENDINGS.loginExpired }])
    seed(task, '1', ...Array.from({ length: 29 }, (_, index) => ({ cause: 'infra-network', attempt: index + 1 })), { cause: 'infra-auth', attempt: 30 })
    const error = `Infra retry cap reached (30/30, infra-auth): ${LOGIN_EXPIRED}`

    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([{ stage: '1', outcome: 'blocked', cause: 'infra-auth', error }])
    expect(status(task.runDir)).toMatchObject({ status: 'blocked', error, stages: { '1': { status: 'blocked', error } } })
    expect(JSON.parse(readFileSync(`${path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'InfraStop', class: 'auth', handle })
    expect(existsSync(`${path}.cancelled`)).toBe(false)
    expect(reconciles(task)).toHaveLength(30)

    expect(await retireInfraStops(task.runDir, task.profile, T0 + HOUR)).toEqual([{ stage: '1', outcome: 'blocked', cause: 'infra-auth', error }])
    expect(reconciles(task)).toHaveLength(30)
    expect((await pass(task, T0 + HOUR)).run).toMatchObject({ status: 'blocked', error })
  })

  it('charges a hand reconcile past the cap, so the stage budget bounds it', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    const handle = boundWorker(task, path)
    endedWorkflow(task, [{ request: path, state: 'error', handle, lines: ENDINGS.enotfound }])
    seed(task, '1', ...Array.from({ length: 30 }, (_, index) => ({ cause: 'infra-network', attempt: index + 1 })))
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toMatchObject([{ outcome: 'blocked' }])
    seed(task, '1', { cause: 'worker-stopped' }, { cause: 'partial-result' })
    const readEnding = workerEndingReader(task.runDir, task.profile)
    expect(() => reconcileRun(task.runDir, '1', 'The network is back; retrying by hand', T0, task.profile, readEnding)).toThrow('Reconciliation budget exhausted')

    const fresh = fixture()
    await pass(fresh, T0)
    const freshPath = openRequest(fresh)
    const freshHandle = boundWorker(fresh, freshPath)
    endedWorkflow(fresh, [{ request: freshPath, state: 'error', handle: freshHandle, lines: ENDINGS.enotfound }])
    seed(fresh, '1', ...Array.from({ length: 30 }, (_, index) => ({ cause: 'infra-network', attempt: index + 1 })))
    await retireInfraStops(fresh.runDir, fresh.profile, T0)
    const recovered = reconcileRun(fresh.runDir, '1', 'The network is back; retrying by hand', T0, fresh.profile, workerEndingReader(fresh.runDir, fresh.profile))
    expect(recovered.events?.at(-1)).toMatchObject({ cause: 'infra-network', attempt: 31, reason: `The network is back; retrying by hand; infra-network: ${UNREACHABLE}` })
    expect(recovered.events?.at(-1)).not.toHaveProperty('retryAt')
    expect(recovered).toMatchObject({ status: 'ready', stages: { '1': { status: 'pending', generation: 1 } } })
  })

  it.each([
    ['ends on invalid_request', ENDINGS.promptTooLong],
    ['ends its turn normally', ENDINGS.endTurn],
    ['names no reset for its account limit', ENDINGS.modelLimit],
  ])('leaves a worker whose transcript %s claimed', async (_ending, lines) => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    const handle = boundWorker(task, path)
    endedWorkflow(task, [{ request: path, state: 'error', handle, lines }])
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([])
    expect(existsSync(`${path}.worker-stopped`)).toBe(false)
    expect(existsSync(`${path}.cancelled`)).toBe(false)
    expect(reconciles(task)).toEqual([])
    expect((await pass(task, T0)).batch.waiting).toEqual([readRequest(path).id])
  })

  it('leaves a request two agents bound, one ended by the network and one by itself, claimed', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    const handle = boundWorker(task, path)
    endedWorkflow(task, [{ request: path, state: 'error', handle, lines: ENDINGS.endTurn }, { request: path, state: 'error', handle, lines: ENDINGS.enotfound }])
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([])
    expect(existsSync(`${path}.worker-stopped`)).toBe(false)
    expect((await pass(task, T0)).batch.waiting).toEqual([readRequest(path).id])
  })

  it('leaves a stage whose two started workers ended one on the network and one on another ending claimed', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    const handle = boundWorker(task, path)
    const request = JSON.parse(readFileSync(path, 'utf8'))
    const dispatch = { ...request.dispatch, prompt: `${request.dispatch.prompt}\nSecond worker.` }
    const id = createHash('sha256').update(JSON.stringify(dispatch)).digest('hex').slice(0, 32)
    const other = join(task.runDir, 'requests', `${id}.json`)
    writeFileSync(other, JSON.stringify({ ...request, id, dispatch }))
    const otherHandle = boundWorker(task, other)
    endedWorkflow(task, [{ request: path, state: 'error', handle, lines: ENDINGS.enotfound }, { request: other, state: 'done', handle: otherHandle, lines: ENDINGS.endTurn }])
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([])
    expect([path, other].filter(candidate => existsSync(`${candidate}.worker-stopped`) || existsSync(`${candidate}.cancelled`))).toEqual([])
  })

  it('retires a worker whose parent session exited once a later resume is all that runs the session, redispatches at once, and blocks the third parent exit', async () => {
    const task = fixture()
    await pass(task, T0)
    runsSession(task)
    const exitedParent = (path: string) => {
      const journal = abandonedWorkflow(task, path, boundWorker(task, path), ENDINGS.parentExit)
      utimesSync(journal, beforeThisProcess(), beforeThisProcess())
    }
    const first = openRequest(task)
    exitedParent(first)
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([{ stage: '1', outcome: 'retried', cause: 'parent-exit', attempt: 1, cap: 2, retryAt: iso(T0) }])
    expect(JSON.parse(readFileSync(`${first}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'InfraStop', class: 'parent-exit' })
    const redispatched = await pass(task, T0)
    expect(redispatched.batch.retrying).toBeUndefined()
    const second = openRequest(task)
    expect(offered(task, redispatched.batch)).toEqual([second])

    exitedParent(second)
    expect(await retireInfraStops(task.runDir, task.profile, T0 + 1_000)).toMatchObject([{ stage: '1', outcome: 'retried', cause: 'parent-exit', attempt: 2 }])
    await pass(task, T0 + 1_000)
    const third = openRequest(task)
    exitedParent(third)
    const error = `Infra retry cap reached (2/2, parent-exit): ${PARENT_EXIT}`
    expect(await retireInfraStops(task.runDir, task.profile, T0 + 2_000)).toEqual([{ stage: '1', outcome: 'blocked', cause: 'parent-exit', error }])
    expect(status(task.runDir)).toMatchObject({ status: 'blocked', stages: { '1': { status: 'blocked', error } } })
    expect(existsSync(`${third}.worker-stopped`)).toBe(true)
    expect(existsSync(`${third}.cancelled`)).toBe(false)
  })

  it('retires a worker an account limit stopped, uncharged, offers its stage only from the reset, and records nothing in the quota state', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    const handle = boundWorker(task, path)
    const reset = Date.parse('2026-10-14T14:00:00.000Z')
    endedWorkflow(task, [{ request: path, state: 'error', handle, lines: ENDINGS.sessionLimit(reset) }])
    seed(task, '1', { cause: 'worker-stopped' }, { cause: 'partial-result' })
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([{ stage: '1', outcome: 'retried', cause: 'provider-limit', attempt: 1, cap: null, retryAt: iso(reset) }])
    expect(reconciles(task).at(-1)).toMatchObject({ cause: 'provider-limit', resetsAt: iso(reset), retryAt: iso(reset), attempt: 1, reason: `Infra retry 1/unbounded (provider-limit): ${SESSION_LIMIT}` })
    expect(existsSync(sessionsDirectory(task.profile))).toBe(false)

    const held = await pass(task, reset - 1)
    expect(held.batch).toMatchObject({ retrying: [{ stage: '1', cause: 'provider-limit', attempt: 1, cap: null, retryAt: iso(reset) }] })
    expect(held.batch.scriptPath).toBeUndefined()
    expect(offered(task, (await pass(task, reset)).batch)).toEqual([openRequest(task)])
    expect((status(task.runDir).events ?? []).filter(event => event.kind === 'quota-stop')).toEqual([])
  })

  it('retires a stage beside a sibling another failure blocked, and leaves the run blocked on that sibling', async () => {
    const plan = fixturePlan(); plan.coreReviewer.mcp = []
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: 'second', title: 'Write two', files: ['two.txt'] })
    const task = fixture(plan)
    await pass(task, T0)
    const path = openRequest(task)
    endedWorkflow(task, [{ request: path, state: 'error', handle: boundWorker(task, path), lines: ENDINGS.enotfound }])
    const journalPath = join(task.runDir, 'run.json')
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'))
    Object.assign(journal.stages.second, { status: 'blocked', error: 'Review findings stand' })
    Object.assign(journal, { status: 'blocked', error: 'Review findings stand' })
    writeFileSync(journalPath, JSON.stringify(journal))
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toMatchObject([{ stage: '1', outcome: 'retried' }])
    expect(status(task.runDir)).toMatchObject({ status: 'blocked', error: 'Review findings stand', stages: { '1': { status: 'pending', generation: 1 }, second: { status: 'blocked' } } })
  })

  it('lets the quota guard still decide whether the retried stage starts once its retry is due', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    endedWorkflow(task, [{ request: path, state: 'error', handle: boundWorker(task, path), lines: ENDINGS.sessionLimit(T0 + HOUR) }])
    await retireInfraStops(task.runDir, task.profile, T0)
    const stop = { state: 'stop', reason: 'Quota stop: seven_day window at 96%.', window: { kind: 'seven_day', percentUsed: 96, resetsAt: iso(T0 + 72 * HOUR) }, stopAt: 95 } as const
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow', { now: () => T0 + HOUR, quota: () => stop })
    await execute(task.runDir, { transport, provision() {}, progress() {}, profileDir: task.profile })
    const batch = transport.batch() as Batch & { held?: string[] }
    expect(batch.retrying).toBeUndefined()
    expect(batch.held).toEqual([readRequest(openRequest(task)).id])
    expect(batch.scriptPath).toBeUndefined()
  })
})

describe('never retiring a worker that may still run', () => {
  it('leaves a request whose Workflow record shows an agent still running, one that has written no transcript yet included', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    const handle = boundWorker(task, path)
    endedWorkflow(task, [{ request: path, state: 'error', handle, lines: ENDINGS.enotfound }, { request: path, state: 'running' }])
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([])
    expect(existsSync(`${path}.worker-stopped`)).toBe(false)
  })

  it('leaves a request whose record-less Workflow a live session may still run, whatever its transcript ends on', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    runsSession(task)
    abandonedWorkflow(task, path, boundWorker(task, path), ENDINGS.enotfound)
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([])
    expect(existsSync(`${path}.worker-stopped`)).toBe(false)
  })

  it('leaves a request another agent bound after the ending its evidence shows, and one no shown agent bound', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    const handle = boundWorker(task, path)
    endedWorkflow(task, [{ request: path, state: 'error', handle, lines: ENDINGS.enotfound }])
    writeFileSync(`${path}.instructions.md`, 'rebound')
    const afterTheEnding = new Date('2026-10-14T11:59:00.000Z')
    utimesSync(`${path}.instructions.md`, afterTheEnding, afterTheEnding)
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([])
    rmSync(`${path}.instructions.md`)

    const unbound = fixture()
    await pass(unbound, T0)
    const request = openRequest(unbound)
    boundWorker(unbound, request)
    endedWorkflow(unbound, [{ request, state: 'error', lines: ENDINGS.enotfound }, { request, state: 'error', handle: 'f'.repeat(48), lines: ENDINGS.enotfound }])
    expect(await retireInfraStops(unbound.runDir, unbound.profile, T0)).toEqual([])
    expect(existsSync(`${request}.worker-stopped`)).toBe(false)
  })

  it('never reconciles a stage whose owner process is still alive, and leaves a request without a supervisor to its engine', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    const handle = boundWorker(task, path, process.pid)
    endedWorkflow(task, [{ request: path, state: 'error', handle, lines: ENDINGS.enotfound }])
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toMatchObject([{ stage: '1', outcome: 'failed' }])
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([{ stage: '1', outcome: 'failed', error: `Worker process ${process.pid} is still alive` }])
    expect(existsSync(`${path}.cancelled`)).toBe(false)
    expect(reconciles(task)).toEqual([])

    const unsupervised = fixture()
    await pass(unsupervised, T0)
    const request = openRequest(unsupervised)
    const unsupervisedHandle = boundWorker(unsupervised, request)
    rmSync(`${request}.supervisor`)
    endedWorkflow(unsupervised, [{ request, state: 'error', handle: unsupervisedHandle, lines: ENDINGS.enotfound }])
    expect(await retireInfraStops(unsupervised.runDir, unsupervised.profile, T0)).toEqual([])
  })
})

describe('a review panel whose later reviewer an infrastructure failure ended', () => {
  const COMPLETE_REVIEW = { complete: true, findings: [], resolved: [], summary: 'Verified' }
  const INCOMPLETE_REVIEW = { complete: false, findings: [], resolved: [], summary: 'Stopped before reading the diff' }
  const REASON = 'Accessibility reviewer died'
  const BUDGET_SPENT = 'Reconciliation budget exhausted; investigate before creating successor work'
  const chargedReason = (cause: string, message: string) => `Incomplete result in the generation, charged; its remaining workers ended on ${cause}: ${message}; kept complete reviews: correctness`
  function panelPlan(): Plan {
    const plan = fixturePlan()
    plan.stages[0].risks = ['performance', 'accessibility']
    plan.stages[0].reviewers = [
      { role: 'performance', model: 'opus', effort: 'high', reason: 'Hot path', mcp: [] },
      { role: 'accessibility', model: 'opus', effort: 'high', reason: 'Keyboard paths', mcp: [] },
    ]
    return plan
  }
  /** A pass whose implementer, correctness and performance reviewers report at once, performance with `performance`, and whose accessibility reviewer is handed to a Workflow. */
  async function panelPass(task: Task, performance: object): Promise<Run> {
    const native = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow')
    const transport = { ...native, async dispatch(request: Dispatch): Promise<Receipt> {
      if (request.role === 'accessibility') return native.dispatch(request)
      if (request.role === 'implementer') writeFileSync(join(request.worktree, 'value.txt'), '1\n')
      const result = request.role === 'implementer' ? { complete: true, summary: 'Implemented' } : request.role === 'performance' ? performance : COMPLETE_REVIEW
      return { result, session: `session-${request.role}`, costUsd: null, usage: null, durationMs: 1 }
    } }
    return execute(task.runDir, { transport, provision() {}, progress() {}, profileDir: task.profile })
  }
  /** A panel whose performance report reads `performance` and whose accessibility request a worker bound. */
  async function boundAccessibility(performance: object): Promise<{ task: Task; path: string; handle: string }> {
    const task = fixture(panelPlan())
    await panelPass(task, performance)
    const path = openRequest(task)
    expect(readRequest(path).dispatch.role).toBe('accessibility')
    return { task, path, handle: boundWorker(task, path) }
  }
  /** That panel once the accessibility worker's Workflow ended with a record whose transcript ends on `lines`. */
  async function accessibilityRecorded(performance: object, lines: readonly string[]): Promise<{ task: Task; path: string; handle: string; record: string }> {
    const bound = await boundAccessibility(performance)
    return { ...bound, record: endedWorkflow(bound.task, [{ request: bound.path, state: 'error', handle: bound.handle, lines }]) }
  }
  /** That panel once the accessibility worker's parent session exited: no record, and only a later resume runs the session. */
  async function accessibilityParentExited(performance: object): Promise<{ task: Task; path: string; handle: string }> {
    const bound = await boundAccessibility(performance)
    runsSession(bound.task)
    const journal = abandonedWorkflow(bound.task, bound.path, bound.handle, ENDINGS.parentExit)
    utimesSync(journal, beforeThisProcess(), beforeThisProcess())
    return bound
  }

  const recordedFailures = [
    ['network', ENDINGS.enotfound, 'infra-network', UNREACHABLE],
    ['auth', ENDINGS.loginExpired, 'infra-auth', LOGIN_EXPIRED],
  ] as const

  it.each(recordedFailures)('stops the later reviewer a %s failure ended beside an incomplete report, records the charged partial-result itself and re-runs the panel', async (endingClass, lines, cause, message) => {
    const { task, path, handle } = await accessibilityRecorded(INCOMPLETE_REVIEW, lines)
    const retirements = await retireInfraStops(task.runDir, task.profile, T0)
    const recorded = reconciles(task).at(-1)
    expect(retirements, `recorded cause: ${recorded?.cause}`).toEqual([{ stage: '1', outcome: 'charged', cause: 'partial-result', ending: cause }])
    expect(recorded, `recorded cause: ${recorded?.cause}`).toEqual({ kind: 'reconcile', stage: '1', cause: 'partial-result', reason: chargedReason(cause, message), at: iso(T0) })
    expect(JSON.parse(readFileSync(`${path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'InfraStop', class: endingClass, handle })
    expect(existsSync(`${path}.cancelled`)).toBe(true)
    await panelPass(task, COMPLETE_REVIEW)
    expect(readRequest(openRequest(task)).dispatch).toMatchObject({ role: 'accessibility', controller: { generation: 1 } })
  })

  it('blocks that stage on its spent reconciliation budget, with the later reviewer already stopped, on every pass', async () => {
    const { task, path, handle } = await accessibilityRecorded(INCOMPLETE_REVIEW, ENDINGS.enotfound)
    seed(task, '1', { cause: 'worker-stopped' }, { cause: 'partial-result' })
    const blocked = { stage: '1', outcome: 'blocked', cause: 'partial-result', error: BUDGET_SPENT }
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([blocked])
    expect(status(task.runDir)).toMatchObject({ status: 'blocked', error: BUDGET_SPENT, stages: { '1': { status: 'blocked', error: BUDGET_SPENT } } })
    expect(JSON.parse(readFileSync(`${path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'InfraStop', class: 'network', handle })
    expect(existsSync(`${path}.cancelled`)).toBe(false)
    expect(await retireInfraStops(task.runDir, task.profile, T0 + HOUR)).toEqual([blocked])
    expect(reconciles(task).map(event => event.cause), 'recorded causes').toEqual(['worker-stopped', 'partial-result'])
  })

  it.each(recordedFailures)('records partial-result on a hand reconcile after worker-stop once a %s failure ended the later reviewer, and refuses it once two charged reconciliations are spent', async (_endingClass, lines, cause, message) => {
    const { task, path, record } = await accessibilityRecorded(INCOMPLETE_REVIEW, lines)
    await stopWorkerFromWorkflow(task.profile, path, record)
    const decidedBeforeTheReport = { stage: '1', requests: [path], cause, attempt: 1, message, retryAt: iso(T0 + 30_000) }
    expect(reconcileInfraStop(task.runDir, decidedBeforeTheReport, T0)).toBeUndefined()
    const recorded = reconcileRun(task.runDir, '1', REASON, T0, task.profile, workerEndingReader(task.runDir, task.profile)).events?.at(-1)
    expect(recorded, `recorded cause: ${recorded?.cause}`).toMatchObject({ cause: 'partial-result', reason: `${REASON}; kept complete reviews: correctness` })
    expect(recorded).not.toHaveProperty('attempt')

    const spent = await accessibilityRecorded(INCOMPLETE_REVIEW, lines)
    await stopWorkerFromWorkflow(spent.task.profile, spent.path, spent.record)
    seed(spent.task, '1', { cause: 'worker-stopped' }, { cause: 'partial-result' })
    expect(() => reconcileRun(spent.task.runDir, '1', REASON, T0, spent.task.profile, workerEndingReader(spent.task.runDir, spent.task.profile))).toThrow(BUDGET_SPENT)
    expect(reconciles(spent.task).map(event => event.cause), 'recorded causes').toEqual(['worker-stopped', 'partial-result'])
  })

  it('charges a hand reconcile beside a later reviewer an account limit stopped once its limit resets, and refuses it before or with the budget spent', async () => {
    const reset = T0 + HOUR
    const { task, path, record } = await accessibilityRecorded(INCOMPLETE_REVIEW, ENDINGS.sessionLimit(reset))
    await stopWorkerFromWorkflow(task.profile, path, record)
    const readEnding = workerEndingReader(task.runDir, task.profile)
    expect(() => reconcileRun(task.runDir, '1', REASON, reset - 1, task.profile, readEnding)).toThrow(`Provider limit five_hour resets at ${iso(reset)}; reconcile after it`)
    const recorded = reconcileRun(task.runDir, '1', REASON, reset + 1_000, task.profile, readEnding).events?.at(-1)
    expect(recorded, `recorded cause: ${recorded?.cause}`).toMatchObject({ cause: 'partial-result', reason: `${REASON}; kept complete reviews: correctness` })
    expect(recorded, `recorded cause: ${recorded?.cause}`).not.toHaveProperty('attempt')
    expect(recorded, `recorded cause: ${recorded?.cause}`).not.toHaveProperty('resetsAt')

    const spent = await accessibilityRecorded(INCOMPLETE_REVIEW, ENDINGS.sessionLimit(reset))
    await stopWorkerFromWorkflow(spent.task.profile, spent.path, spent.record)
    seed(spent.task, '1', { cause: 'worker-stopped' }, { cause: 'partial-result' })
    const reconcileAfterReset = () => reconcileRun(spent.task.runDir, '1', REASON, reset + 1_000, spent.task.profile, workerEndingReader(spent.task.runDir, spent.task.profile))
    expect(reconcileAfterReset, `recorded causes: ${reconciles(spent.task).map(event => event.cause).join(', ')}`).toThrow(BUDGET_SPENT)
    expect(reconciles(spent.task).map(event => event.cause), 'recorded causes').toEqual(['worker-stopped', 'partial-result'])
  })

  it('records that limit stop automatically as the charged partial-result, never an uncharged cause, and offers the panel only from the reset', async () => {
    const reset = T0 + HOUR
    const { task, path, handle } = await accessibilityRecorded(INCOMPLETE_REVIEW, ENDINGS.sessionLimit(reset))
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([{ stage: '1', outcome: 'charged', cause: 'partial-result', ending: 'provider-limit', retryAt: iso(reset) }])
    const causes = reconciles(task).map(event => event.cause)
    expect(causes, `recorded causes: ${causes.join(', ')}`).toEqual(['partial-result'])
    expect(reconciles(task).at(-1)).toEqual({ kind: 'reconcile', stage: '1', cause: 'partial-result', retryAt: iso(reset), reason: chargedReason('provider-limit', SESSION_LIMIT), at: iso(T0) })
    expect(JSON.parse(readFileSync(`${path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'InfraStop', class: 'provider-limit', handle })

    const held = await pass(task, reset - 1)
    expect(held.batch.scriptPath).toBeUndefined()
    expect(held.batch.retrying).toEqual([{ stage: '1', cause: 'partial-result', attempt: 1, cap: 2, retryAt: iso(reset) }])
    const due = await pass(task, reset)
    expect(due.batch.retrying).toBeUndefined()
    expect(offered(task, due.batch).map(request => readRequest(request).dispatch)).toContainEqual(expect.objectContaining({ role: 'performance', controller: expect.objectContaining({ stage: '1', generation: 1 }) }))
  })

  it('stops the later reviewer whose parent session exited beside an incomplete report and records the charged partial-result itself', async () => {
    const { task, path, handle } = await accessibilityParentExited(INCOMPLETE_REVIEW)
    const retirements = await retireInfraStops(task.runDir, task.profile, T0)
    const recorded = reconciles(task).at(-1)
    expect(retirements, `recorded cause: ${recorded?.cause}`).toEqual([{ stage: '1', outcome: 'charged', cause: 'partial-result', ending: 'parent-exit' }])
    expect(recorded, `recorded cause: ${recorded?.cause}`).toEqual({ kind: 'reconcile', stage: '1', cause: 'partial-result', reason: chargedReason('parent-exit', PARENT_EXIT), at: iso(T0) })
    expect(JSON.parse(readFileSync(`${path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'InfraStop', class: 'parent-exit', handle })
    expect(existsSync(`${path}.cancelled`)).toBe(true)
  })

  it('blocks that parent-exit stage on its spent reconciliation budget with the later reviewer already stopped', async () => {
    const { task, path, handle } = await accessibilityParentExited(INCOMPLETE_REVIEW)
    seed(task, '1', { cause: 'worker-stopped' }, { cause: 'partial-result' })
    const retirements = await retireInfraStops(task.runDir, task.profile, T0)
    const causes = reconciles(task).map(event => event.cause)
    expect(retirements, `recorded causes: ${causes.join(', ')}`).toEqual([{ stage: '1', outcome: 'blocked', cause: 'partial-result', error: BUDGET_SPENT }])
    expect(causes, 'recorded causes').toEqual(['worker-stopped', 'partial-result'])
    expect(status(task.runDir)).toMatchObject({ status: 'blocked', stages: { '1': { status: 'blocked', error: BUDGET_SPENT } } })
    expect(JSON.parse(readFileSync(`${path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'InfraStop', class: 'parent-exit', handle })
  })

  it('retries a panel whose earlier reports are all complete as parent-exit attempt 1 at once, uncharged', async () => {
    const { task } = await accessibilityParentExited(COMPLETE_REVIEW)
    seed(task, '1', { cause: 'worker-stopped' }, { cause: 'partial-result' })
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([{ stage: '1', outcome: 'retried', cause: 'parent-exit', attempt: 1, cap: 2, retryAt: iso(T0) }])
    const recorded = reconciles(task).at(-1)
    expect(recorded, `recorded cause: ${recorded?.cause}`).toMatchObject({ cause: 'parent-exit', attempt: 1, retryAt: iso(T0), reason: `Infra retry 1/2 (parent-exit): ${PARENT_EXIT}; kept complete reviews: correctness, performance` })
  })

  it('retries a stage whose earlier reports are all complete as infra-network, uncharged, and re-runs only the reviewer the network ended', async () => {
    const { task, path } = await accessibilityRecorded(COMPLETE_REVIEW, ENDINGS.enotfound)
    seed(task, '1', { cause: 'worker-stopped' }, { cause: 'partial-result' })
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([{ stage: '1', outcome: 'retried', cause: 'infra-network', attempt: 1, cap: 30, retryAt: iso(T0 + 30_000) }])
    expect(existsSync(`${path}.cancelled`)).toBe(true)
    const recorded = reconciles(task).at(-1)
    expect(recorded, `recorded cause: ${recorded?.cause}`).toMatchObject({ cause: 'infra-network', attempt: 1, reason: `Infra retry 1/30 (infra-network): ${UNREACHABLE}; kept complete reviews: correctness, performance` })
    await panelPass(task, COMPLETE_REVIEW)
    expect(readRequest(openRequest(task)).dispatch).toMatchObject({ role: 'accessibility', controller: { generation: 1 } })
  })

  it('records one charged partial-result when two controllers retire that stage together', async () => {
    const { task } = await accessibilityRecorded(INCOMPLETE_REVIEW, ENDINGS.enotfound)
    const outcomes = (await Promise.all([retireInfraStops(task.runDir, task.profile, T0), retireInfraStops(task.runDir, task.profile, T0)])).flat()
    const causes = reconciles(task).map(event => event.cause)
    expect(outcomes.filter(outcome => outcome.outcome === 'charged'), `recorded causes: ${causes.join(', ')}`).toHaveLength(1)
    expect(causes, 'recorded causes').toEqual(['partial-result'])
  })
})

describe('an integration gate whose worker an infrastructure failure ended', () => {
  const GATE = '_integration'
  const COMPLETE_REVIEW = { complete: true, findings: [], resolved: [], summary: 'Verified' }
  function gatePlan(): Plan {
    const plan = fixturePlan()
    plan.coreReviewer.mcp = []
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', title: 'Write two', files: ['two.txt'], checks: [{ name: 'two exists', command: 'test -f two.txt', timeoutSec: 5 }] })
    plan.integration = {
      brief: 'Verify the combined value files.', risks: ['performance'],
      reviewers: [{ role: 'performance', model: 'opus', effort: 'high', reason: 'Hot path', mcp: [] }],
      checks: [{ name: 'gate', command: 'grep -q fixed value.txt', timeoutSec: 5 }],
    }
    return plan
  }
  /** A pass at `now` whose stage workers report at once, writing their files, while the gate's workers go to Workflows. */
  async function gatePass(task: Task, now: number): Promise<{ run: Run; batch: Batch }> {
    const native = nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow', { now: () => now })
    const transport = { ...native, async dispatch(request: Dispatch): Promise<Receipt> {
      if (request.controller?.stage === GATE) return native.dispatch(request)
      if (request.role === 'implementer') writeFileSync(join(request.worktree, request.files?.[0] ?? 'value.txt'), '1\n')
      const result = request.role === 'implementer' ? { complete: true, summary: 'Implemented' } : COMPLETE_REVIEW
      return { result, session: `session-${request.role}`, costUsd: null, usage: null, durationMs: 1 }
    } }
    const run = await execute(task.runDir, { transport, provision() {}, progress() {}, profileDir: task.profile })
    return { run, batch: native.batch() as Batch }
  }
  /** Ends the gate's open request on ENOTFOUND in a Workflow whose record shows it, and retires the stop at `now`. */
  async function gateNetworkDeath(task: Task, now: number) {
    const path = openRequest(task, GATE)
    endedWorkflow(task, [{ request: path, state: 'error', handle: boundWorker(task, path), lines: ENDINGS.enotfound }])
    return { path, retirements: await retireInfraStops(task.runDir, task.profile, now) }
  }
  /** The gate's repair rounds and the role and round of its open request, as one comparable value and its description. */
  function gateProgress(task: Task): { observed: { rounds: number; role: string; round?: number }; description: string } {
    const rounds = status(task.runDir).stages[GATE].review.rounds
    const next = readRequest(openRequest(task, GATE)).dispatch
    return { observed: { rounds, role: next.role, round: next.controller?.round }, description: `gate rounds ${rounds}; next request ${next.role}, round ${next.controller?.round}` }
  }
  const gateRequests = (task: Task, role: string) => requestPaths(task).filter(path => readRequest(path).dispatch.controller?.stage === GATE && readRequest(path).dispatch.role === role)
  function completeGateRequest(task: Task, result: object, work: (worktree: string) => void = () => {}): string {
    const path = openRequest(task, GATE)
    startWorker(path)
    work(readRequest(path).dispatch.worktree)
    completeWorker(path, JSON.stringify(result))
    return path
  }

  it('redispatches the repair implementer the network ended in the same round, five deaths over, without re-running the gate checks', async () => {
    const task = fixture(gatePlan())
    let now = T0
    await gatePass(task, now)
    const repairRound = status(task.runDir).stages[GATE].review.rounds
    expect(gateProgress(task).observed, 'the failing gate check opens repair round 1').toEqual({ rounds: 1, role: 'implementer', round: 1 })
    for (let death = 1; death <= 5; death++) {
      const { path, retirements } = await gateNetworkDeath(task, now)
      const retryAt = now + infraRetryDelayMs(death)
      expect(retirements).toEqual([{ stage: GATE, outcome: 'retried', cause: 'infra-network', attempt: death, cap: 30, retryAt: iso(retryAt) }])
      expect(JSON.parse(readFileSync(`${path}.worker-stopped`, 'utf8'))).toMatchObject({ kind: 'InfraStop', class: 'network' })
      expect(reconciles(task).at(-1)).toMatchObject({ stage: GATE, cause: 'infra-network', attempt: death, retryAt: iso(retryAt) })

      const held = await gatePass(task, retryAt - 1)
      expect(held.batch.scriptPath).toBeUndefined()
      expect(held.batch.retrying).toEqual([{ stage: GATE, cause: 'infra-network', attempt: death, cap: 30, retryAt: iso(retryAt) }])
      now = retryAt
      const due = await gatePass(task, now)
      const { observed, description } = gateProgress(task)
      expect(observed, description).toEqual({ rounds: repairRound, role: 'implementer', round: repairRound })
      expect(offered(task, due.batch), description).toEqual([openRequest(task, GATE)])
    }
    expect(status(task.runDir).stages[GATE]).toMatchObject({ status: 'running', review: { rounds: repairRound } })
    expect(stageInfraRetries(status(task.runDir).events, GATE)).toMatchObject({ count: 5, cap: 30, lastCause: 'infra-network' })
  }, 60_000)

  it('keeps the gate panel\'s complete report when the network ends its later reviewer, and re-runs only that reviewer in the same round', async () => {
    const task = fixture(gatePlan())
    await gatePass(task, T0)
    const repair = openRequest(task, GATE)
    startWorker(repair)
    writeFileSync(join(readRequest(repair).dispatch.worktree, 'value.txt'), 'fixed\n')
    completeWorker(repair, JSON.stringify({ complete: true, summary: 'Fixed' }))
    await gatePass(task, T0)
    const correctness = openRequest(task, GATE)
    expect(readRequest(correctness).dispatch.role).toBe('correctness')
    startWorker(correctness)
    completeWorker(correctness, JSON.stringify(COMPLETE_REVIEW))
    await gatePass(task, T0)
    const before = gateProgress(task)
    expect(before.observed, before.description).toEqual({ rounds: 1, role: 'performance', round: 1 })

    const { retirements } = await gateNetworkDeath(task, T0)
    expect(retirements).toEqual([{ stage: GATE, outcome: 'retried', cause: 'infra-network', attempt: 1, cap: 30, retryAt: iso(T0 + 30_000) }])
    expect(reconciles(task).at(-1)?.reason).toContain('kept complete reviews: correctness')
    const due = await gatePass(task, T0 + 30_000)
    const after = gateProgress(task)
    expect(after.observed, after.description).toEqual({ rounds: 1, role: 'performance', round: 1 })
    expect(offered(task, due.batch), after.description).toEqual([openRequest(task, GATE)])
    expect(gateRequests(task, 'correctness'), 'the complete correctness report is kept, so no correctness reviewer runs again').toEqual([correctness])
  }, 60_000)

  it('redispatches the gate\'s review-finding repair the network ended in the same round, without re-reviewing the unrepaired tree', async () => {
    const task = fixture(gatePlan())
    await gatePass(task, T0)
    completeGateRequest(task, { complete: true, summary: 'Fixed' }, worktree => writeFileSync(join(worktree, 'value.txt'), 'fixed\n'))
    await gatePass(task, T0)
    const finding = { id: 'G1', severity: 'major', file: 'value.txt', description: 'Holds an unexplained value', evidence: 'cat value.txt', fixedWhen: 'value.txt explains its value' }
    const correctness = completeGateRequest(task, { ...COMPLETE_REVIEW, findings: [finding] })
    await gatePass(task, T0)
    const performance = completeGateRequest(task, COMPLETE_REVIEW)
    await gatePass(task, T0)
    const before = gateProgress(task)
    expect(before.observed, before.description).toEqual({ rounds: 2, role: 'implementer', round: 2 })

    const { retirements } = await gateNetworkDeath(task, T0)
    expect(retirements).toEqual([{ stage: GATE, outcome: 'retried', cause: 'infra-network', attempt: 1, cap: 30, retryAt: iso(T0 + 30_000) }])
    const due = await gatePass(task, T0 + 30_000)
    const after = gateProgress(task)
    expect(after.observed, after.description).toEqual({ rounds: 2, role: 'implementer', round: 2 })
    expect(offered(task, due.batch), after.description).toEqual([openRequest(task, GATE)])
    expect([...gateRequests(task, 'correctness'), ...gateRequests(task, 'performance')], 'no reviewer runs again on the tree whose findings the repair has not touched').toEqual([correctness, performance])
  }, 60_000)
})

describe('controllers that act on the same run at once', () => {
  it('records one retry when two controllers retire the same stop together', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    endedWorkflow(task, [{ request: path, state: 'error', handle: boundWorker(task, path), lines: ENDINGS.enotfound }])
    const outcomes = (await Promise.all([retireInfraStops(task.runDir, task.profile, T0), retireInfraStops(task.runDir, task.profile, T0)])).flat()
    expect(outcomes.filter(outcome => outcome.outcome === 'retried')).toHaveLength(1)
    expect(reconciles(task)).toHaveLength(1)
    expect(status(task.runDir).stages['1'].generation).toBe(1)
  })

  it('records nothing for a stop whose request completed, or whose stage another controller recorded, since it was decided', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    boundWorker(task, path)
    const stop = { stage: '1', requests: [path], cause: 'infra-network', attempt: 1, message: UNREACHABLE, retryAt: iso(T0 + 30_000) } as const
    writeFileSync(`${path}.complete`, '{}')
    expect(reconcileInfraStop(task.runDir, stop, T0)).toBeUndefined()
    rmSync(`${path}.complete`)
    seed(task, '1', { cause: 'infra-network', attempt: 1 })
    expect(reconcileInfraStop(task.runDir, stop, T0)).toBeUndefined()
    expect(existsSync(`${path}.cancelled`)).toBe(false)
    expect(reconciles(task)).toHaveLength(1)
  })
})

describe('a wave whose Workflow lost the network', () => {
  function sixStages(): Plan {
    const plan = fixturePlan()
    plan.stages = Array.from({ length: 6 }, (_, index) => ({ ...structuredClone(fixturePlan().stages[0]), id: String(index + 1), title: `Write value ${index + 1}`, files: [`v${index + 1}.txt`], checks: [{ name: `v${index + 1}`, command: `test -f v${index + 1}.txt`, timeoutSec: 5 }] }))
    return plan
  }

  it('retires the four implementers that ended on ENOTFOUND, re-offers the two that never bound at once, and offers the four after 30 s', async () => {
    const task = fixture(sixStages())
    const stages = ['1', '2', '3', '4', '5', '6']
    await pass(task, T0, 6)
    const first = Object.fromEntries(stages.map(stage => [stage, openRequest(task, stage)]))
    const bound = stages.slice(0, 4).map(stage => ({ request: first[stage], state: 'error', handle: boundWorker(task, first[stage]), lines: ENDINGS.enotfound }))
    const neverBound = stages.slice(4).map(stage => ({ request: first[stage], state: 'error', lines: [synthetic(UNREACHABLE, { error: 'server_error' })] }))
    endedWorkflow(task, [...bound, ...neverBound])

    const ended = T0 + 60_000
    const retired = await retireInfraStops(task.runDir, task.profile, ended)
    expect(retired.sort((left, right) => left.stage.localeCompare(right.stage))).toEqual(stages.slice(0, 4).map(stage => ({ stage, outcome: 'retried', cause: 'infra-network', attempt: 1, cap: 30, retryAt: iso(ended + 30_000) })))
    const afterRetire = await pass(task, ended, 6)
    expect(afterRetire.batch.retrying?.map(retry => retry.stage).sort()).toEqual(['1', '2', '3', '4'])
    expect(offered(task, afterRetire.batch).sort()).toEqual([first['5'], first['6']].sort())

    const relaunched = stages.slice(4).map(stage => boundWorker(task, first[stage]))
    expect(relaunched).toHaveLength(2)
    const due = ended + 30_000
    expect(await retireInfraStops(task.runDir, task.profile, due)).toEqual([])
    const redispatch = await pass(task, due, 6)
    expect(redispatch.batch.retrying).toBeUndefined()
    expect(offered(task, redispatch.batch).sort()).toEqual(stages.slice(0, 4).map(stage => openRequest(task, stage)).sort())
    expect([...redispatch.batch.waiting].sort()).toEqual([readRequest(first['5']).id, readRequest(first['6']).id].sort())
    expect(reconciles(task).map(event => event.cause)).toEqual(['infra-network', 'infra-network', 'infra-network', 'infra-network'])
  })
})

describe('what the controller shows of a retry', () => {
  it('prints the retry on stderr, lists it in workflow.retrying and per stage in infraRetries, and adds the attempt to report.md', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    endedWorkflow(task, [{ request: path, state: 'error', handle: boundWorker(task, path), lines: ENDINGS.enotfound }])
    const locks = join(task.root, 'locks'); mkdirSync(locks)
    const cli = spawnSync(join(plugin, 'scripts', 'node_modules', '.bin', 'tsx'), [join(plugin, 'scripts', 'downbeat.ts'), 'run', task.runDir], { cwd: task.root, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile, CLAUDE_CODE_SESSION_ID: '', DOWNBEAT_HOST_LOCK_DIR: locks } })
    expect(cli.status, cli.stderr).toBe(0)
    const output = JSON.parse(cli.stdout)
    const retryAt = reconciles(task).at(-1)?.retryAt
    expect(Date.parse(String(retryAt)) - Date.parse(String(reconciles(task).at(-1)?.at))).toBe(30_000)
    expect(output).toMatchObject({ status: 'running', workflow: { retrying: [{ stage: '1', cause: 'infra-network', attempt: 1, cap: 30, retryAt }] }, stages: { '1': { infraRetries: { count: 1, cap: 30, lastCause: 'infra-network', retryAt } } } })
    expect(output.workflow.scriptPath).toBeUndefined()
    expect(cli.stderr).toContain(`stage 1: retry 1/30 (infra-network) at ${retryAt}\n`)
    const report = readFileSync(join(task.runDir, 'report.md'), 'utf8')
    expect(report).toContain('| When | Event | Stage | Cause | Attempt | Reason |\n|---|---|---|---|---|---|\n')
    expect(report).toMatch(/\| reconcile \| 1 \| infra-network \| 1\/30 \| Infra retry 1\/30 \(infra-network\): /)
    expect(report).toContain(`- Infra retries, stage 1: retry 1/30 (infra-network) at ${retryAt}`)
  })

  it('records a hand reconcile after an infrastructure death as its uncharged cause through downbeat.ts', async () => {
    const task = fixture()
    await pass(task, T0)
    const path = openRequest(task)
    const handle = boundWorker(task, path)
    endedWorkflow(task, [{ request: path, state: 'error', handle, lines: ENDINGS.loginExpired }])
    writeFileSync(`${path}.worker-stopped`, JSON.stringify({ kind: 'Workflow', handle, evidencePath: 'record' }))
    seed(task, '1', { cause: 'worker-stopped' }, { cause: 'partial-result' })
    expect(() => reconcileRun(task.runDir, '1', 'Login renewed')).toThrow('Reconciliation budget exhausted')
    const cli = spawnSync(join(plugin, 'scripts', 'node_modules', '.bin', 'tsx'), [join(plugin, 'scripts', 'downbeat.ts'), 'reconcile', task.runDir, '1'], { cwd: task.root, encoding: 'utf8', input: 'Login renewed', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile } })
    expect(cli.status, cli.stderr).toBe(0)
    expect(JSON.parse(cli.stdout).stages['1']).toMatchObject({ status: 'pending', infraRetries: { count: 1, cap: 30, lastCause: 'infra-auth' } })
    expect(reconciles(task).at(-1)).toMatchObject({ cause: 'infra-auth', attempt: 1, reason: `Login renewed; infra-auth: ${LOGIN_EXPIRED}` })
  })
})

describe('a hand-in whose run died before it saved its result', () => {
  const TSX_LOADER = resolve('node_modules/tsx/dist/loader.mjs')
  const implemented = { complete: true, summary: 'Wrote value.txt' }
  const supervisors: Supervisor[] = []
  const children: ChildProcess[] = []
  const groups: number[] = []

  beforeEach(() => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-orphan-home-'))); roots.push(home)
    vi.stubEnv('HOME', home)
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
    vi.stubEnv('PATH', '/usr/bin:/bin')
    vi.stubEnv('CLAUDE_CODE_EXECPATH', undefined)
    vi.stubEnv('DOWNBEAT_CLAUDE_EXECUTABLE', undefined)
  })
  afterEach(async () => {
    savingHook.beforeSave = undefined
    for (const child of children.splice(0)) child.kill('SIGKILL')
    for (const group of groups.splice(0)) killGroup(group)
    await Promise.allSettled(supervisors.splice(0).map(owner => stopSupervisedWorker(owner, { kind: 'test-cleanup' })))
    vi.unstubAllEnvs()
  })

  type HandInTask = Task & { path: string; worktree: string; counter: string; support: string; command: string }

  /**
   * A run whose first pass dispatched stage 1's implementer; stage 1's check appends a line to `counter` on each run,
   * then runs `check`.
   */
  async function handInTask(options: { engine?: 'workflow' | 'serial'; secondStage?: boolean; check?: string } = {}): Promise<HandInTask> {
    const support = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-orphan-checks-'))); roots.push(support)
    const counter = join(support, 'count')
    const plan = fixturePlan()
    plan.stages[0].checks = [{ name: 'value', command: `echo run >> ${counter}; ${options.check ?? 'test -f value.txt'}`, timeoutSec: 30 }]
    if (options.secondStage) plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', title: 'Write two', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 30 }] })
    const task = fixture(plan)
    const transport = nativeTransport(task.runDir, plugin, task.profile, {}, options.engine ?? 'workflow')
    await execute(task.runDir, { transport, provision() {}, progress() {}, profileDir: task.profile })
    const path = openRequest(task)
    return { ...task, path, worktree: readRequest(path).dispatch.worktree, counter, support, command: plan.stages[0].checks[0].command }
  }

  const checkRuns = (task: HandInTask) => existsSync(task.counter) ? readFileSync(task.counter, 'utf8').split('\n').filter(Boolean) : []
  const writeValue = (task: HandInTask, content = '1\n') => writeFileSync(join(task.worktree, 'value.txt'), content)
  const requestId = (path: string) => readRequest(path).id
  const implementerReceipts = (task: HandInTask) => status(task.runDir).receipts.filter(receipt => receipt.stage === '1' && receipt.role === 'implementer' && receipt.round === 0)

  function editJournal(task: Task, change: (run: Run) => void): void {
    const release = acquireRunLock(task.runDir, 5000)
    try {
      const run = parseJournal(readFileSync(join(task.runDir, 'run.json'), 'utf8'))
      change(run)
      writeFileSync(join(task.runDir, 'run.json'), JSON.stringify(run))
    } finally { release() }
  }

  function deadOwnerRecord(worktree: string, state: HandInState): HandInRecord {
    const failure = state === 'failed' || state === 'unchecked' ? { failure: { error: 'Check value reported an environment failure; last output: (none)', environment: true } } : {}
    return { version: 1, owner: { token: randomBytes(16).toString('hex'), pid: deadPid() }, tree: fingerprint(worktree), result: implemented, state, returned: [], ...failure }
  }

  function returnedRecord(task: HandInTask): HandInRecord {
    const check = { name: 'value', command: 'test -f value.txt', log: join(task.runDir, '1-g0-r0-check-0.log.returned-1') }
    return { ...deadOwnerRecord(task.worktree, 'returned'), returned: [{ at: new Date().toISOString(), tree: fingerprint(task.worktree), reason: 'failed', check }] }
  }

  /** Writes the record and, for a run that had not handed its result back, the stage claim that run took. */
  function orphaned(task: Task & { path: string }, record: HandInRecord, options: { path?: string; stage?: string; checkPid?: number } = {}): void {
    writeHandInRecord(options.path ?? task.path, record)
    if (record.state === 'returned') return
    editJournal(task, run => { run.stages[options.stage ?? '1'].claim = { ...record.owner, ...(options.checkPid === undefined ? {} : { checkPid: options.checkPid }) } })
  }

  /** A hand-in's own run that settled on `expected`, whose owner then died before it saved, its claim still standing. */
  async function settledRun(task: HandInTask, expected: 'passed' | 'failed'): Promise<void> {
    const outcome = await runHandIn(task.path, implemented, { provision() {} })
    if (outcome.outcome !== expected) throw new Error(`Expected a ${expected} run, not ${outcome.outcome}`)
    const record = readHandInRecord(task.path)
    if (!record) throw new Error('The run wrote no record')
    orphaned(task, { ...record, owner: { token: record.owner.token, pid: deadPid() } })
  }

  async function boundSupervisor(task: HandInTask): Promise<Supervisor> {
    const bound = await bindSupervisedWorker(plugin, task.profile, 'implementer', task.path) as { handle: string }
    const owner = readSupervisor(task.profile, 'implementer', bound.handle)
    supervisors.push(owner)
    return owner
  }

  function liveChild(): ChildProcess & { pid: number } {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
    children.push(child)
    const { pid } = child
    if (pid === undefined) throw new Error('The process did not start')
    return Object.assign(child, { pid })
  }

  const liveProcess = (): number => liveChild().pid

  /** Starts `command` as the leader of a process group of its own, which the test's cleanup kills whole. */
  function startedGroup(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): number {
    const leader = spawn(command, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: 'ignore' })
    leader.unref()
    if (leader.pid === undefined) throw new Error(`${command} did not start`)
    groups.push(leader.pid)
    return leader.pid
  }

  // ESRCH: the group has ended already; EPERM: only zombies are left in it, as macOS answers for such a group.
  function killGroup(group: number): void {
    try { process.kill(-group, 'SIGKILL') }
    catch (error) { if (!['ESRCH', 'EPERM'].includes(String((error as NodeJS.ErrnoException).code))) throw error }
  }

  // A stage check that waits two minutes in a run whose environment sets HOLD_ABANDONED_CHECK, as a check a dead owner
  // left running does, and otherwise passes once value.txt exists.
  const HOLDING_CHECK = 'test -z "$HOLD_ABANDONED_CHECK" || sleep 120; test -f value.txt'

  /** Starts the stage's check in its worktree as the owner's run of it would, held until it is killed. */
  async function abandonedCheck(task: HandInTask): Promise<number> {
    const group = startedGroup('bash', ['-lc', task.command], task.worktree, { HOLD_ABANDONED_CHECK: '1' })
    await until(() => checkRuns(task).length > 0, 'the abandoned check started')
    return group
  }

  async function killed(child: ChildProcess): Promise<void> {
    const exited = new Promise(done => child.once('exit', done))
    child.kill('SIGKILL')
    await exited
  }

  const CONCURRENT_PASS = [
    'const [runnerModule, nativeModule, runDir, pluginRoot, profileDir] = process.argv.slice(2)',
    'const { execute } = await import(runnerModule)',
    'const { nativeTransport } = await import(nativeModule)',
    "const transport = nativeTransport(runDir, pluginRoot, profileDir, {}, 'workflow')",
    'const run = await execute(runDir, { transport, provision() {}, progress() {}, profileDir })',
    "process.stdout.write(JSON.stringify(run.stages['1']))",
  ].join('\n')

  /** One controller pass in another process, run to its end; answers stage 1's entry as that pass left it. */
  function concurrentPass(task: Task): Run['stages'][string] {
    const script = join(realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-concurrent-pass-'))), 'pass.mjs')
    roots.push(resolve(script, '..'))
    writeFileSync(script, CONCURRENT_PASS)
    const modules = ['runner.ts', 'native.ts'].map(name => pathToFileURL(resolve(name)).href)
    const pass = spawnSync(process.execPath, ['--import', TSX_LOADER, script, ...modules, task.runDir, plugin, task.profile], { encoding: 'utf8' })
    if (pass.status !== 0) throw new Error(`The concurrent pass failed: ${pass.stderr}`)
    return JSON.parse(pass.stdout)
  }

  function heldByLiveProcess(path: string): void {
    const pid = liveProcess()
    writeFileSync(handInLockPath(path), JSON.stringify({ token: 'live-holder', pid, pidStart: processStartTime(pid) }))
  }

  /** The journal and every file beside the run's requests. */
  function runFiles(task: Task): Record<string, string> {
    const requests = join(task.runDir, 'requests')
    return { 'run.json': readFileSync(join(task.runDir, 'run.json'), 'utf8'), ...Object.fromEntries(readdirSync(requests).sort().map(name => [name, readFileSync(join(requests, name), 'utf8')])) }
  }

  function controller(task: Task, ...args: string[]) {
    const locks = join(task.root, 'locks'); mkdirSync(locks, { recursive: true })
    return spawnSync(process.execPath, ['--import', TSX_LOADER, resolve('downbeat.ts'), ...args], { cwd: task.root, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile, CLAUDE_CODE_SESSION_ID: '', DOWNBEAT_HOST_LOCK_DIR: locks } })
  }

  async function until(isReached: () => boolean, description: string): Promise<void> {
    const deadline = Date.now() + 20_000
    while (!isReached()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting until ${description}`)
      await new Promise(done => setTimeout(done, 25))
    }
  }

  // A supervisor writes `.ended` as it closes, so the file can be seen before its content is.
  function endedRecord(path: string): unknown {
    try { return JSON.parse(readFileSync(`${path}.ended`, 'utf8')) } catch { return undefined }
  }

  function expectNoRecovery(task: HandInTask): void {
    expect(reconciles(task)).toEqual([])
    expect(status(task.runDir).stages['1'].generation ?? 0).toBe(0)
    expect(existsSync(`${task.path}.cancelled`)).toBe(false)
  }

  const finished = (task: HandInTask, state: HandInState, stage = '1', path = task.path) => [{ stage, request: requestId(path), outcome: 'finished', state }]

  for (const state of ['running', 'unchecked'] as const) {
    it(`saves the result of a hand-in record in state ${state} once its owner died, and the pass runs the stage checks once with no reconcile`, async () => {
      const task = await handInTask()
      boundWorker(task, task.path)
      writeValue(task)
      orphaned(task, deadOwnerRecord(task.worktree, state))
      expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, state))
      expect(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')).result).toEqual(implemented)
      expect(existsSync(handInLockPath(task.path))).toBe(false)
      const { run } = await pass(task, Date.now())
      expect(checkRuns(task)).toEqual(['run'])
      expect(run.active['1']).toBe('correctness')
      expect(run.stages['1'].claim).toBeUndefined()
      expect(implementerReceipts(task)).toHaveLength(1)
      expectNoRecovery(task)
    }, 60_000)
  }

  it('saves the result of a record whose owner died after it gave up its claim, judged by the record\'s own process', async () => {
    const task = await handInTask()
    boundWorker(task, task.path)
    writeValue(task)
    await settledRun(task, 'passed')
    editJournal(task, run => { delete run.stages['1'].claim })
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'passed'))
    expect(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')).result).toEqual(implemented)
    const { run } = await pass(task, Date.now())
    expect(checkRuns(task)).toEqual(['run'])
    expect(run.active['1']).toBe('correctness')
    expect(run.stages['1'].claim).toBeUndefined()
    expect(implementerReceipts(task)).toHaveLength(1)
    expectNoRecovery(task)
  }, 60_000)

  it('saves a passed record\'s result and the pass sends it to review without running the checks again', async () => {
    const task = await handInTask()
    boundWorker(task, task.path)
    writeValue(task)
    await settledRun(task, 'passed')
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'passed'))
    const { run } = await pass(task, Date.now())
    expect(checkRuns(task)).toEqual(['run'])
    expect(run.active['1']).toBe('correctness')
    expect(run.stages['1']).toMatchObject({ checksPassed: true, checkedTree: fingerprint(task.worktree) })
    expect(run.stages['1'].claim).toBeUndefined()
    expectNoRecovery(task)
  }, 60_000)

  it('saves a failed record\'s result and the pass opens repair round 1 with the recorded failure without running the checks again', async () => {
    const task = await handInTask()
    boundWorker(task, task.path)
    await settledRun(task, 'failed')
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'failed'))
    const { run } = await pass(task, Date.now())
    expect(checkRuns(task)).toEqual(['run'])
    expect(run.active['1']).toBe('implementer')
    expect(run.stages['1']).toMatchObject({ review: { rounds: 1 }, checkError: `Check "value" failed; evidence: ${join(task.runDir, '1-g0-r0-check-0.log')}` })
    expect(implementerReceipts(task)).toHaveLength(1)
    expectNoRecovery(task)
  }, 60_000)

  it('saves a returned record\'s result once its session ended, and the pass\'s failing check opens repair round 1 with no reconcile', async () => {
    const task = await handInTask()
    boundWorker(task, task.path)
    orphaned(task, returnedRecord(task))
    writeFileSync(`${task.path}.ended`, JSON.stringify({ pid: deadPid(), completed: false }))
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'returned'))
    const { run } = await pass(task, Date.now())
    expect(checkRuns(task)).toEqual(['run'])
    expect(run.active['1']).toBe('implementer')
    expect(run.stages['1']).toMatchObject({ review: { rounds: 1 }, checkError: `Check "value" failed; evidence: ${join(task.runDir, '1-g0-r0-check-0.log')}` })
    expectNoRecovery(task)
  }, 60_000)

  it('saves through the request\'s supervisor while it answers, and that supervisor then ends', async () => {
    const task = await handInTask()
    await boundSupervisor(task)
    writeValue(task)
    orphaned(task, deadOwnerRecord(task.worktree, 'running'))
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'running'))
    await until(() => endedRecord(task.path) !== undefined, 'the supervisor ends')
    expect(endedRecord(task.path)).toMatchObject({ completed: true })
    expect(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')).result).toEqual(implemented)
  }, 60_000)

  it('saves in this process once a stop hook stopped the supervisor', async () => {
    const task = await handInTask()
    const owner = await boundSupervisor(task)
    writeValue(task)
    await stopSupervisedWorker(owner, { kind: 'SubagentStop', agentId: 'fixture', at: new Date().toISOString() })
    expect(JSON.parse(readFileSync(`${task.path}.worker-stopped`, 'utf8')).handle).toBe(owner.handle)
    expect(existsSync(`${task.path}.ended`)).toBe(true)
    orphaned(task, deadOwnerRecord(task.worktree, 'running'))
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'running'))
    expect(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')).result).toEqual(implemented)
    const { run } = await pass(task, Date.now())
    expect(checkRuns(task)).toEqual(['run'])
    expect(run.active['1']).toBe('correctness')
    expectNoRecovery(task)
  }, 60_000)

  it('kills the check process group the dead owner\'s claim still runs, then saves', async () => {
    const task = await handInTask({ check: HOLDING_CHECK })
    boundWorker(task, task.path)
    writeValue(task)
    const record = deadOwnerRecord(task.worktree, 'running')
    orphaned(task, record)
    const group = await abandonedCheck(task)
    editJournal(task, run => { run.stages['1'].claim = { ...record.owner, checkPid: group } })
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'running'))
    expect(isProcessGroupRunning(group)).toBe(false)
    const { run } = await pass(task, Date.now())
    expect(run.stages['1'].claim).toBeUndefined()
    expect(checkRuns(task)).toEqual(['run', 'run'])
    expectNoRecovery(task)
  }, 60_000)

  it('defers the finish, and signals nothing, while ps cannot list the processes that would show what the dead owner\'s claim group runs', async () => {
    const task = await handInTask()
    boundWorker(task, task.path)
    writeValue(task)
    const group = startedGroup('sleep', ['60'], task.support)
    orphaned(task, deadOwnerRecord(task.worktree, 'running'), { checkPid: group })
    const withoutPs = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-no-ps-'))); roots.push(withoutPs)
    for (const tool of ['/usr/bin/git', '/bin/bash', '/bin/sh']) symlinkSync(tool, join(withoutPs, tool.split('/').pop()!))
    vi.stubEnv('PATH', withoutPs)
    expect(await finishOrphanedHandIns(task.runDir), 'a hand-in was finished, or given up, while its claim group could not be shown').toEqual([{ stage: '1', request: readRequest(task.path).id, outcome: 'deferred', error: `ps could not list the processes that would show whether process group ${group} runs the dead run's check` }])
    vi.stubEnv('PATH', '/usr/bin:/bin')
    expect(existsSync(`${task.path}.complete`)).toBe(false)
    expect(isProcessGroupRunning(group), 'a group ps could not show was signalled').toBe(true)
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'running'))
  }, 60_000)

  it('leaves running a process group the dead owner\'s claim names when it runs no check of the hand-in, then saves and goes on', async () => {
    const task = await handInTask()
    boundWorker(task, task.path)
    writeValue(task)
    const group = startedGroup('sleep', ['60'], task.support)
    orphaned(task, deadOwnerRecord(task.worktree, 'running'), { checkPid: group })
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'running'))
    expect(isProcessGroupRunning(group), 'an unrelated process group was killed').toBe(true)
    const { run } = await pass(task, Date.now())
    expect(run.stages['1'].claim).toBeUndefined()
    expect(run.active['1']).toBe('correctness')
    expect(checkRuns(task)).toEqual(['run'])
    expect(isProcessGroupRunning(group), 'an unrelated process group was killed').toBe(true)
    expectNoRecovery(task)
  }, 60_000)

  const UNFINISHED: ReadonlyArray<readonly [string, (task: HandInTask) => void]> = [
    ['the worktree differs from the record', task => { orphaned(task, deadOwnerRecord(task.worktree, 'running')); writeValue(task, '2\n') }],
    ['the controller of the claim the record names lives', task => {
      const pid = liveProcess()
      orphaned(task, { ...deadOwnerRecord(task.worktree, 'passed'), owner: { token: 'c'.repeat(32), pid, pidStart: processStartTime(pid) } })
    }],
    ['the record\'s owner lives and holds no claim', task => {
      const pid = liveProcess()
      writeHandInRecord(task.path, { ...deadOwnerRecord(task.worktree, 'running'), owner: { token: 'c'.repeat(32), pid, pidStart: processStartTime(pid) } })
    }],
    ['the record is returned and its session has not ended', task => { orphaned(task, returnedRecord(task)) }],
    ['the request was cancelled', task => { orphaned(task, deadOwnerRecord(task.worktree, 'running')); writeFileSync(`${task.path}.cancelled`, '') }],
    ['the request has no record', task => { editJournal(task, run => { run.stages['1'].claim = { token: 'c'.repeat(32), pid: deadPid() } }) }],
    ['the record does not parse', task => { orphaned(task, deadOwnerRecord(task.worktree, 'running')); writeFileSync(`${task.path}.handin`, '{') }],
    ['the record is of another version', task => {
      const record = deadOwnerRecord(task.worktree, 'running')
      orphaned(task, record)
      writeFileSync(`${task.path}.handin`, JSON.stringify({ ...record, version: 2 }))
    }],
    ['another live process holds the hand-in lock', task => { orphaned(task, deadOwnerRecord(task.worktree, 'running')); heldByLiveProcess(task.path) }],
  ]
  for (const [condition, arrange] of UNFINISHED) {
    it(`saves nothing and leaves the journal and request files as they were when ${condition}`, async () => {
      const task = await handInTask()
      boundWorker(task, task.path)
      writeValue(task)
      arrange(task)
      const before = runFiles(task)
      expect(await finishOrphanedHandIns(task.runDir)).toEqual([])
      expect(runFiles(task)).toEqual(before)
      expect(existsSync(`${task.path}.complete`)).toBe(false)
    }, 60_000)
  }

  const RACED_RECORDS: ReadonlyArray<readonly ['running' | 'returned', (task: HandInTask) => HandInRecord]> = [
    ['running', task => deadOwnerRecord(task.worktree, 'running')],
    ['returned', returnedRecord],
  ]

  for (const [state, recordOf] of RACED_RECORDS) {
    it(`keeps a pass that runs while it saves a ${state} record from releasing the claim or dispatching the request`, async () => {
      const task = await handInTask()
      boundWorker(task, task.path)
      writeValue(task)
      orphaned(task, recordOf(task))
      writeFileSync(`${task.path}.ended`, JSON.stringify({ pid: deadPid(), completed: false }))
      let racing: Run['stages'][string] | undefined
      savingHook.beforeSave = requestPath => { if (requestPath === task.path) racing = concurrentPass(task) }
      expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, state))
      expect(racing?.status, 'a pass that raced the hand-in save blocked the stage').toBe('running')
      expect(status(task.runDir).stages['1'].status, 'a pass that raced the hand-in save blocked the stage').toBe('running')
      expect(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')).result).toEqual(implemented)
      const { run } = await pass(task, Date.now())
      expect(run.stages['1'].status).toBe('running')
      expect(run.active['1']).toBe('correctness')
      expect(run.stages['1'].claim).toBeUndefined()
      expect(implementerReceipts(task)).toHaveLength(1)
      expect(checkRuns(task)).toEqual(['run'])
      expectNoRecovery(task)
    }, 60_000)

    for (const end of ['released', 'dead'] as const) {
      it(`saves no ${state} record while a live controller holds the stage claim under another token, and saves it once that claim is ${end}`, async () => {
        const task = await handInTask()
        boundWorker(task, task.path)
        writeValue(task)
        writeHandInRecord(task.path, recordOf(task))
        writeFileSync(`${task.path}.ended`, JSON.stringify({ pid: deadPid(), completed: false }))
        const controllerProcess = liveChild()
        editJournal(task, run => { run.stages['1'].claim = { token: 'b'.repeat(32), pid: controllerProcess.pid, pidStart: processStartTime(controllerProcess.pid) } })
        const before = runFiles(task)
        expect(await finishOrphanedHandIns(task.runDir)).toEqual([])
        expect(runFiles(task)).toEqual(before)
        if (end === 'released') editJournal(task, run => { delete run.stages['1'].claim })
        else await killed(controllerProcess)
        expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, state))
        expect(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')).result).toEqual(implemented)
      }, 60_000)
    }
  }

  it('saves nothing for an integration repair\'s implementer request', async () => {
    const task = await handInTask()
    const request = readRequest(task.path)
    const scope = request.dispatch.controller
    if (!scope) throw new Error('The request carries no controller scope')
    const dispatch = { ...request.dispatch, controller: { ...scope, stage: '_integration' } }
    const id = createHash('sha256').update(JSON.stringify(dispatch)).digest('hex').slice(0, 32)
    const repair = join(task.runDir, 'requests', `${id}.json`)
    writeFileSync(repair, JSON.stringify({ ...request, id, dispatch }))
    expect(readRequest(repair).dispatch.controller?.stage).toBe('_integration')
    boundWorker(task, repair)
    writeValue(task)
    const record = deadOwnerRecord(task.worktree, 'running')
    writeHandInRecord(repair, record)
    editJournal(task, run => {
      run.stages._integration = { ...structuredClone(run.stages['1']), requestId: id, claim: record.owner }
      run.active._integration = 'implementer'
    })
    const before = runFiles(task)
    expect(await finishOrphanedHandIns(task.runDir)).toEqual([])
    expect(runFiles(task)).toEqual(before)
    expect(existsSync(`${repair}.complete`)).toBe(false)
  }, 60_000)

  it('finishes nothing when taken again, and the next controller pass ends with one completion, one implementer receipt and no claim', async () => {
    const task = await handInTask()
    boundWorker(task, task.path)
    writeValue(task)
    orphaned(task, deadOwnerRecord(task.worktree, 'running'))
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'running'))
    const saved = readFileSync(`${task.path}.complete`, 'utf8')
    const before = runFiles(task)
    expect(await finishOrphanedHandIns(task.runDir)).toEqual([])
    expect(runFiles(task)).toEqual(before)
    const cli = controller(task, 'run', task.runDir)
    expect(cli.status, cli.stderr).toBe(0)
    expect(JSON.parse(cli.stdout)).toMatchObject({ status: 'running', stages: { '1': { status: 'running', active: 'correctness' } } })
    expect(cli.stderr).not.toContain('hand-in')
    expect(readFileSync(`${task.path}.complete`, 'utf8')).toBe(saved)
    expect(implementerReceipts(task)).toHaveLength(1)
    expect(status(task.runDir).stages['1'].claim).toBeUndefined()
    expect(checkRuns(task)).toEqual(['run'])
    expectNoRecovery(task)
  }, 90_000)

  it('finishes nothing after an interruption past the save left its hand-in lock to a dead process, and the session\'s complete and the next pass end with one completion', async () => {
    const task = await handInTask()
    const owner = await boundSupervisor(task)
    writeValue(task)
    orphaned(task, deadOwnerRecord(task.worktree, 'running'))
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'running'))
    const saved = readFileSync(`${task.path}.complete`, 'utf8')
    writeFileSync(handInLockPath(task.path), JSON.stringify({ token: 'dead-step', pid: deadPid() }))
    const continuation = await callSupervisedWorker(plugin, task.profile, 'implementer', owner.handle, 'complete', { result: implemented }, { provision() {} })
    expect(JSON.stringify(continuation)).not.toContain('NOTHING SAVED')
    expect(continuation).toMatchObject({ status: 'next', next: { role: 'correctness', round: 0 } })
    const rebindStarted = Date.now()
    expect(await bindSupervisedWorker(plugin, task.profile, 'implementer', task.path), 'a rebind waited on the dead process\'s hand-in lock').toEqual(continuation)
    expect(Date.now() - rebindStarted).toBeLessThan(15_000)
    const cli = controller(task, 'run', task.runDir)
    expect(cli.status, cli.stderr).toBe(0)
    expect(readFileSync(`${task.path}.complete`, 'utf8')).toBe(saved)
    expect(implementerReceipts(task)).toHaveLength(1)
    expect(status(task.runDir).stages['1'].claim).toBeUndefined()
    expect(checkRuns(task)).toEqual(['run'])
    expectNoRecovery(task)
  }, 90_000)

  it('saves nothing when the worktree changes while the request\'s supervisor is asked to save, and leaves the record for a later pass', async () => {
    const task = await handInTask()
    boundWorker(task, task.path, liveProcess())
    writeValue(task)
    orphaned(task, deadOwnerRecord(task.worktree, 'running'))
    const server = createServer(socket => {
      writeValue(task, '2\n')
      socket.destroy()
    })
    await new Promise<void>(done => server.listen(join(task.root, 'gone.sock'), done))
    try { expect(await finishOrphanedHandIns(task.runDir)).toEqual([]) }
    finally { await new Promise(done => server.close(done)) }
    expect(existsSync(`${task.path}.complete`), 'a result was saved for a tree it was not handed in on').toBe(false)
    expect(readHandInRecord(task.path)?.state).toBe('running')
  }, 60_000)

  it('retires a stage whose finishing step failed in this pass for a reason other than a busy run lock', async () => {
    const task = await handInTask()
    const handle = boundWorker(task, task.path)
    endedWorkflow(task, [{ request: task.path, state: 'error', handle, lines: ENDINGS.enotfound }])
    writeValue(task)
    orphaned(task, deadOwnerRecord(task.worktree, 'running'))
    expect(await retireInfraStops(task.runDir, task.profile, T0, new Set(['1']))).toMatchObject([{ stage: '1', outcome: 'retried' }])
  }, 60_000)

  it('has a supervisor refuse to save a recorded result for a tree that is no longer the worktree', async () => {
    const task = await handInTask()
    const owner = await boundSupervisor(task)
    writeValue(task)
    const tree = fingerprint(task.worktree)
    writeValue(task, '2\n')
    await expect(supervisorRpc(owner, 'complete', { result: implemented, tree })).rejects.toThrow('Worktree changed since the result was handed in')
    expect(existsSync(`${task.path}.complete`)).toBe(false)
    await supervisorRpc(owner, 'complete', { result: implemented, tree: fingerprint(task.worktree) })
    expect(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')).result).toEqual(implemented)
  }, 60_000)

  it('never retires a stage whose hand-in the finishing step would save, as when a busy run lock kept that step from it, so its result is saved and not retried', async () => {
    const task = await handInTask()
    const handle = boundWorker(task, task.path)
    endedWorkflow(task, [{ request: task.path, state: 'error', handle, lines: ENDINGS.enotfound }])
    writeValue(task)
    orphaned(task, deadOwnerRecord(task.worktree, 'running'))
    expect(await retireInfraStops(task.runDir, task.profile, T0), 'a stage whose recorded result another pass would save was retried').toEqual([])
    expectNoRecovery(task)
    const runLock = join(task.runDir, 'runner.lock')
    writeFileSync(runLock, String(process.pid))
    expect(await finishOrphanedHandIns(task.runDir)).toEqual([{ stage: '1', request: requestId(task.path), outcome: 'deferred', error: `Run is already owned by process ${process.pid}` }])
    rmSync(runLock)
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([])
    expectNoRecovery(task)
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'running'))
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([])
    expectNoRecovery(task)
  }, 60_000)

  it('makes a returning session\'s complete wait for the step and answers it from the saved result', async () => {
    const task = await handInTask()
    const owner = await boundSupervisor(task)
    writeValue(task)
    orphaned(task, deadOwnerRecord(task.worktree, 'running'))
    const [finishing, completing] = await Promise.allSettled([
      finishOrphanedHandIns(task.runDir),
      callSupervisedWorker(plugin, task.profile, 'implementer', owner.handle, 'complete', { result: implemented }, { provision() {} }),
    ])
    expect(finishing).toEqual({ status: 'fulfilled', value: finished(task, 'running') })
    expect(completing).toMatchObject({ status: 'fulfilled', value: { completed: requestId(task.path), status: 'next', next: { role: 'correctness', round: 0 } } })
    const again = await callSupervisedWorker(plugin, task.profile, 'implementer', owner.handle, 'complete', { result: implemented }, { provision() {} })
    expect(again).toEqual(completing.status === 'fulfilled' ? completing.value : undefined)
    expect(implementerReceipts(task)).toHaveLength(1)
    expect(status(task.runDir).stages['1'].claim).toBeUndefined()
    expect(checkRuns(task)).toEqual(['run'])
    expectNoRecovery(task)
  }, 60_000)

  it('is not taken by a Workflow continuation, which leaves another stage\'s orphaned hand-in to the next controller pass', async () => {
    const task = await handInTask({ secondStage: true })
    const second = openRequest(task, '2')
    const secondWorktree = readRequest(second).dispatch.worktree
    boundWorker(task, second)
    writeFileSync(join(secondWorktree, 'two.txt'), '2\n')
    orphaned(task, deadOwnerRecord(secondWorktree, 'running'), { path: second, stage: '2' })
    boundWorker(task, task.path)
    writeValue(task)
    completeWorker(task.path, JSON.stringify(implemented))
    expect(await advanceNativeRequest(task.path, plugin, task.profile, () => {})).toMatchObject({ status: 'next', next: { role: 'correctness' } })
    expect(existsSync(`${second}.complete`)).toBe(false)
    expect(await finishOrphanedHandIns(task.runDir)).toEqual(finished(task, 'running', '2', second))
  }, 60_000)

  it('keeps retirement from recording a stop of a request whose hand-in lock a live process holds', async () => {
    const task = await handInTask()
    const handle = boundWorker(task, task.path)
    endedWorkflow(task, [{ request: task.path, state: 'error', handle, lines: ENDINGS.enotfound }])
    heldByLiveProcess(task.path)
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toEqual([])
    expect(reconciles(task)).toEqual([])
    expect(existsSync(`${task.path}.cancelled`)).toBe(false)
    rmSync(handInLockPath(task.path))
    expect(await retireInfraStops(task.runDir, task.profile, T0)).toMatchObject([{ stage: '1', outcome: 'retried' }])
  }, 60_000)

  for (const command of ['run', 'run-stage', 'serial-run'] as const) {
    it(`${command} saves the hand-in before it retires stopped workers and runs its pass, keeping its JSON output`, async () => {
      const engine = command === 'serial-run' ? 'serial' : 'workflow'
      const task = await handInTask({ engine })
      const handle = boundWorker(task, task.path)
      if (engine === 'workflow') endedWorkflow(task, [{ request: task.path, state: 'error', handle, lines: ENDINGS.enotfound }])
      writeValue(task)
      orphaned(task, deadOwnerRecord(task.worktree, 'running'))
      const cli = controller(task, ...(command === 'run-stage' ? [command, task.runDir, '1'] : [command, task.runDir]))
      expect(cli.status, cli.stderr).toBe(0)
      expect(JSON.parse(cli.stdout).stages['1']).toMatchObject({ status: 'running', active: 'correctness', repairs: 0 })
      expect(cli.stderr).toContain(`downbeat: stage 1: hand-in of request ${requestId(task.path)} finished from its record (running)\n`)
      expect(JSON.parse(readFileSync(`${task.path}.complete`, 'utf8')).result).toEqual(implemented)
      expect(checkRuns(task)).toEqual(['run'])
      expect(status(task.runDir).stages['1'].claim).toBeUndefined()
      expectNoRecovery(task)
    }, 90_000)
  }
})
