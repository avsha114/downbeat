// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The worker overlay: every spawn and tool call
// passes through the module's observers as it came, answered by what lies beneath, an error or a deny included; each
// Downbeat Workflow worker is joined to its request by its spawn and by a bind answered without error, never by a
// refused one, its attempts numbered in the order first seen; the model its spawn was answered with is kept through the
// store and a reload, and one outside the planned family flags its row; what it did is kept only as a short redacted
// preview; at most 512 agents are kept, live ones first; the overlay reaches the store within a second of a change, one
// just after another write too, and at the session's end, under the session's id, and comes back from it after a reload
// as the session's own; a sync takes in what other sessions of the profile stored and writes this session's agents over
// it, again when another write undid them; and a burst of calls costs one clock read for each call it records, at most
// one store write and one redraw a second.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { AgentSpawnInput, On, ToolCallInput, TurnCompleteInput, TurnUsage } from 'claude-code'
import { isObject } from '../../scripts/lib/checkpoint-protocol.ts'
import { NOW, ROOT, SID, start, turnEnds, world, type Files, type ToolAnswer, type WorldOptions } from './kit/world.ts'
import { requestId, SYNTHETIC_VARIANTS, withRequest, type LoadedRun } from './kit/fixtures.ts'
import { DECK_SIZES, drawnRows, mountDeck } from './kit/render.ts'
import {
  downbeatBind, downbeatSpawn, overlayOf, overlayStoreValue, previewOf, QUIET_FROM_MS, WORKER_AGENTS_KEPT, WorkerOverlay, WORKERS_STORE_KEY,
  type DownbeatBind, type DownbeatRequest, type StoredWorker, type WorkerAgent, type WorkersStore,
} from '../workers/overlay.ts'

const SECOND = 1_000
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const COMPOSER = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } }
const RUN_A = 'demo-plan-0123456789ab'
const RUN_B = 'other-plan-ba9876543210'
const SECRETS = ['sk-ant-x', 'abc', 'hunter2', '/home/dev']
/** Another Claude Code session of the profile, in another process. */
const OTHER_SESSION = '5d1e7c3b-9a2f-4b6e-8c1d-3e5f7a9b1c2d'
/** How often the workers tick runs: the least time between two redraws for new data, and between two store writes. */
const WORKERS_TICK_MS = SECOND

type Request = DownbeatRequest & { path: string }
type Kind = 'implementer' | 'reviewer'
type Worker = { agentId: string; kind: Kind; label: string; request: Request }
type WorkerToolName = `mcp__downbeat_worker_0123456789ab_v2_${Kind}__${'bind' | 'call' | 'complete'}`

function requestOf(runId: string, digit: string, runsDirectory = `${ROOT}/.downbeat/runs`): Request {
  const runDir = `${runsDirectory}/${runId}`
  const requestId = digit.repeat(32)
  return { runDir, runId, requestId, path: `${runDir}/requests/${requestId}.json` }
}

const A1 = requestOf(RUN_A, '1')
const A2 = requestOf(RUN_A, '2')
const B1 = requestOf(RUN_B, '3')
const B2 = requestOf(RUN_B, '4')

/** An agent id shaped as the engine mints a Workflow agent's. */
const agentIdOf = (n: number): string => `a${n.toString(16).padStart(16, '0')}`

const IMPLEMENTER_A1: Worker = { agentId: agentIdOf(1), kind: 'implementer', label: '1: implementer', request: A1 }
const IMPLEMENTER_A2: Worker = { agentId: agentIdOf(2), kind: 'implementer', label: '2: implementer', request: A2 }
const IMPLEMENTER_B1: Worker = { agentId: agentIdOf(3), kind: 'implementer', label: '1: implementer', request: B1 }
const REVIEWER_B2: Worker = { agentId: agentIdOf(4), kind: 'reviewer', label: '1: correctness', request: B2 }
const WORKERS = [IMPLEMENTER_A1, IMPLEMENTER_A2, IMPLEMENTER_B1, REVIEWER_B2]
/** A retry of stage 2's implementer: Workflow raises no spawn for it, and it binds the same request again. */
const RETRY: Worker = { agentId: agentIdOf(5), kind: 'implementer', label: '2: implementer (retry 1)', request: A2 }

/** Agent `index`, an implementer of `request`. */
const implementerOf = (index: number, request: Request): Worker => ({ agentId: agentIdOf(index), kind: 'implementer', label: `${index}: implementer`, request })

const workerTool = (kind: Kind, name: 'bind' | 'call' | 'complete'): WorkerToolName => `mcp__downbeat_worker_0123456789ab_v2_${kind}__${name}`
const BIND_TOOL = workerTool('implementer', 'bind')
const CALL_TOOL = workerTool('implementer', 'call')
const bindPrompt = (path: string): string => `Bind request ${path} with your scoped MCP bind tool; its instructions are your assigned task.`

/** The fields every spawn of `worker` carries, its prompt as Downbeat writes it unless `prompt` is given. */
function spawnFields(worker: Worker, prompt = bindPrompt(worker.request.path)): AgentSpawnInput {
  return {
    tool_use_id: 'toolu_workflow', prompt, description: worker.label, subagentType: `downbeat-worker-0123456789ab-${worker.kind}-v2`,
    provider: { plugin: 'user', tier: 'user' }, parentModel: 'claude-opus-4-1', background: true, fork: false,
  }
}

/** `worker`'s spawn by a Workflow script's agent(), as the `agentIndex`th agent of its run. */
const workflowSpawnOf = (worker: Worker, agentIndex: number, prompt?: string): AgentSpawnInput =>
  ({ ...spawnFields(worker, prompt), workflow: { runId: 'wf_0123', agentIndex } })

function bindOf(worker: Worker, requestPath = worker.request.path, tool: `mcp__${string}__${string}` = workerTool(worker.kind, 'bind')): ToolCallInput {
  return { tool, requestPath, tool_use_id: `toolu_bind_${worker.agentId}`, agentId: worker.agentId }
}

/** The bind `worker` makes of `requestPath`, as downbeatBind proves it. */
function provenBind(worker: Worker, requestPath = worker.request.path): DownbeatBind {
  const bind = downbeatBind(bindOf(worker, requestPath))
  if (!bind) throw new Error(`downbeatBind proves no request of ${requestPath}`)
  return bind
}

/** How a worker's MCP server refuses a bind of a request a worker already completed. */
const BIND_REFUSED: ToolAnswer = { isError: true, result: 'Worker request is completed, stopped or superseded' }
/** A hook beneath that denies a bind. */
const BIND_DENIED: ToolAnswer = { deny: 'a hook beneath denied the bind' }
/** A bind answered with a handle, as a worker's first bind is. */
const BIND_HANDLE: ToolAnswer = { result: { handle: 'f00d', worktree: `${ROOT}/.worktrees/stage-2` } }
/** A bind answered with the continuation a completed request saved, as a restarted worker's bind is. */
const BIND_CONTINUATION: ToolAnswer = { result: { continuation: { status: 'next', reason: 'the request completed before this restart' } } }

/** What the tool.call hook notes of `worker`'s bind made at `at` and answered without error: the call as it starts, then the bind. */
function noteAnsweredBind(overlay: WorkerOverlay, worker: Worker, at: number, requestPath = worker.request.path) {
  const bind = bindOf(worker, requestPath)
  overlay.noteToolCall(worker.agentId, bind.tool, bind, at)
  return overlay.noteBind(provenBind(worker, requestPath), at)
}

function bashOf(agentId: string | undefined, command: string, id: string): ToolCallInput {
  return { tool: 'Bash', command, tool_use_id: id, ...(agentId === undefined ? {} : { agentId }) }
}

function readOf(agentId: string | undefined, path: string, id: string): ToolCallInput {
  return { tool: 'Read', file_path: path, tool_use_id: id, ...(agentId === undefined ? {} : { agentId }) }
}

/** A worker's run ending: answered unless `reason` says otherwise, ninety seconds long unless `durationMs` says otherwise. */
function workerEnd(agentId: string, reason: 'answer' | 'aborted' | 'error', run: { durationMs?: number; usage?: TurnUsage } = {}): TurnCompleteInput {
  return {
    answer: 'done', durationMs: run.durationMs ?? 90 * SECOND, isAborted: reason === 'aborted', turnId: `turn-${agentId}`, reason, agentId,
    ...(run.usage ? { usage: run.usage } : {}),
  }
}

function checkoutFiles(): Files {
  return { [`${ROOT}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: NOW - HOUR } }
}

type Session = ReturnType<typeof world> & { $: Engine; options: WorldOptions }

/** A session over the session's checkout, started at NOW or at `startAt`, interactive unless `isInteractive` is false. */
async function workersSession($: Engine, on: On, options: WorldOptions & { isInteractive?: boolean; startAt?: number } = {}): Promise<Session> {
  const session = world(on, checkoutFiles(), options)
  if (options.startAt !== undefined) await session.clock.set(options.startAt)
  await start($, session.clock, options.isInteractive ?? true)
  return { ...session, $, options }
}

/** The model the engine resolves each worker's spawn to unless a test says otherwise. */
const SPAWNED_MODEL = 'claude-opus-4-1'

/** Spawns `worker` as Workflow does, the agent beneath starting under its id. */
async function spawnWorker(session: Session, worker: Worker, agentIndex: number): Promise<unknown> {
  session.workers.queuedSpawns.push({ model: SPAWNED_MODEL, agentId: worker.agentId })
  return session.$.agent.spawn(workflowSpawnOf(worker, agentIndex))
}

/** When the join scenario's first worker spawns: start() moves the clock 300 ms on. */
const JOIN_START = NOW + 300

/** A worker's spawn or tool call, raised on the engine. */
type WorkerEvent = () => Promise<unknown>
type WorkerEventRunner = (event: WorkerEvent) => Promise<unknown>

/**
 * Four workers of two runs, each spawned and a second later bound, then stage 2's retry binding with no spawn; each
 * spawn and bind raised through `runEvent`.
 */
async function joinScenario(session: Session, runEvent: WorkerEventRunner = event => event()): Promise<void> {
  for (const [index, worker] of WORKERS.entries()) {
    await runEvent(() => spawnWorker(session, worker, index + 1))
    await session.clock.advance(SECOND)
    await runEvent(() => session.$.tool.call(bindOf(worker)))
    await session.clock.advance(SECOND)
  }
  await runEvent(() => session.$.tool.call(bindOf(RETRY)))
  await session.clock.advance(SECOND)
}

/** Runs each worker event it is given, adding the `$.clock.now()` reads the module made within it to `count`. */
function countingClockReads(session: Session, count: { reads: number }): WorkerEventRunner {
  return async event => {
    const before = session.seen.clockReads
    await event()
    count.reads += session.seen.clockReads - before
  }
}

/**
 * The store value the join scenario leaves: each worker spawned on SPAWNED_MODEL at 2 s steps from JOIN_START, bound a
 * second later, all of them the session's own.
 */
function joinedStore(): WorkersStore {
  const spawned = WORKERS.map((worker, index): [string, StoredWorker] => {
    const spawnedAt = JOIN_START + 2 * index * SECOND
    return [worker.agentId, {
      requestId: worker.request.requestId, runDir: worker.request.runDir, label: worker.label, spawnedAt, spawnModel: SPAWNED_MODEL, boundAt: spawnedAt + SECOND,
      lastActiveAt: spawnedAt + SECOND, previews: ['bind'], sessionId: SID,
    }]
  })
  const retryBoundAt = JOIN_START + 2 * WORKERS.length * SECOND
  const retry: StoredWorker = { requestId: A2.requestId, runDir: A2.runDir, boundAt: retryBoundAt, lastActiveAt: retryBoundAt, previews: ['bind'], sessionId: SID }
  return { schema: 1, agents: Object.fromEntries([...spawned, [RETRY.agentId, retry]]) }
}

const workerLines = (session: Session): string[] => session.seen.logs.filter(line => line.startsWith('downbeat worker '))

const boundLine = (worker: Worker, attempt: number, via: 'bind' | 'spawn', request = worker.request): string =>
  `downbeat worker ${worker.agentId} bound ${request.requestId} attempt ${attempt} via ${via}`

/** A main-loop turn ends and the scan after it runs, which writes the overlay to the store when it changed. */
async function scanAfterATurn(session: Session, turnId: string): Promise<void> {
  await session.clock.advance(SECOND)
  await turnEnds(session.$, session.clock, turnId)
}

const lastStored = (session: Session): unknown => session.seen.workersStored.written.at(-1)

/** What the session stores of IMPLEMENTER_A1 bound at JOIN_START with nothing done since: the session's own. */
const BOUND_BEFORE_RELOAD: WorkersStore = {
  schema: 1, agents: { [IMPLEMENTER_A1.agentId]: { requestId: A1.requestId, runDir: A1.runDir, boundAt: JOIN_START, lastActiveAt: JOIN_START, previews: ['bind'], sessionId: SID } },
}
/** A retry of stage 1's implementer, binding A1 with no spawn. */
const RETRY_OF_A1: Worker = { ...RETRY, label: '1: implementer (retry 1)', request: A1 }

/** The agents of the last value written to the store, by id in the order stored; none when it holds none. */
function lastStoredAgents(session: Session): Record<string, unknown> {
  const stored = lastStored(session)
  return isObject(stored) && isObject(stored.agents) ? stored.agents : {}
}

/**
 * A session over the session's checkout, started at NOW, with the time of each workers store write: what the module's
 * clock read answered when the write came.
 */
async function writeTimedSession($: Engine, on: On, options: WorldOptions = {}): Promise<{ session: Session; writeTimes: number[] }> {
  const writeTimes: number[] = []
  let clock: MockClock | undefined
  on('store.set', { key: WORKERS_STORE_KEY }, ($, e, next) => {
    writeTimes.push(options.clockTime ?? clock?.now() ?? Number.NaN)
    return next(e)
  })
  const session = world(on, checkoutFiles(), options)
  clock = session.clock
  await start($, session.clock)
  return { session: { ...session, $, options }, writeTimes }
}

/** A main-loop turn ends after the first workers tick wrote the overlay; the rescan 400 ms later writes it off the ticks. */
const TURN_BEFORE_SCAN_WRITE = NOW + 2_100
const SCAN_WRITE_AT = TURN_BEFORE_SCAN_WRITE + 400
/** A retry binds 100 ms after that scan's write, inside the write floor. */
const RETRY_BOUND_AFTER_SCAN = SCAN_WRITE_AT + 100
/** What the store holds a second after that retry bound: stage 1's worker as its Read left it, and the retry. */
const STORED_A_SECOND_AFTER_THE_RETRY: WorkersStore = {
  schema: 1,
  agents: {
    [IMPLEMENTER_A1.agentId]: {
      requestId: A1.requestId, runDir: A1.runDir, boundAt: JOIN_START, lastActiveAt: TURN_BEFORE_SCAN_WRITE, previews: ['Read a.ts', 'bind'], sessionId: SID,
    },
    [RETRY_OF_A1.agentId]: {
      requestId: A1.requestId, runDir: A1.runDir, boundAt: RETRY_BOUND_AFTER_SCAN, lastActiveAt: RETRY_BOUND_AFTER_SCAN, previews: ['bind'], sessionId: SID,
    },
  },
}

describe('pass-through', () => {
  test('passes every spawn on as it came and answers what the spawn beneath answered', async ($, on) => {
    const session = await workersSession($, on)
    const spawns: Array<[AgentSpawnInput, { model: string; agentId: string } | undefined]> = [
      [workflowSpawnOf(IMPLEMENTER_A1, 1), { model: 'claude-opus-4-1', agentId: IMPLEMENTER_A1.agentId }],
      [{ ...workflowSpawnOf(IMPLEMENTER_A2, 2), subagentType: 'workflow-subagent' }, { model: 'claude-opus-4-1', agentId: agentIdOf(40) }],
      [spawnFields(IMPLEMENTER_A2), { model: 'claude-haiku-4-5', agentId: agentIdOf(41) }],
      [workflowSpawnOf(IMPLEMENTER_A2, 3), undefined],
    ]
    for (const [input, answer] of spawns) {
      if (answer) session.workers.queuedSpawns.push(answer)
      expect(await $.agent.spawn(input)).toEqual(answer ?? { deny: 'no agent was queued for this spawn' })
      expect(session.workers.spawned.at(-1)).toEqual(input)
    }
    expect(session.workers.spawned).toHaveLength(spawns.length)
  })

  test('passes every tool call on once as it came and answers what the tool beneath answered: a result, an error or a deny', async ($, on) => {
    const session = await workersSession($, on)
    await spawnWorker(session, IMPLEMENTER_A1, 1)
    const agentId = IMPLEMENTER_A1.agentId
    const calls: Array<[ToolCallInput, ToolAnswer | undefined]> = [
      [bashOf(agentId, 'FOO=sk-ant-x npx vitest run --token abc', 'toolu_bash'), undefined],
      [{ tool: 'Write', file_path: '/home/dev/.env', content: 'TOKEN=1', tool_use_id: 'toolu_write', agentId }, undefined],
      [bindOf(IMPLEMENTER_A1), undefined],
      [bindOf(IMPLEMENTER_A1), BIND_HANDLE],
      [bindOf(RETRY), BIND_REFUSED],
      [bindOf(RETRY), BIND_DENIED],
      [bindOf(RETRY), BIND_CONTINUATION],
      [bashOf(agentId, 'npm test', 'toolu_bash_failing'), { isError: true, result: 'Exit code 1' }],
      [{ tool: 'mcp__code-index__find_symbol', name_path: 'WorkerOverlay', tool_use_id: 'toolu_code_index', agentId }, { deny: 'not now' }],
      [readOf(undefined, `${ROOT}/plan.yaml`, 'toolu_main'), undefined],
    ]
    for (const [call, answer] of calls) {
      session.workers.toolAnswers.clear()
      if (answer) session.workers.toolAnswers.set(call.tool, answer)
      const reachedBefore = session.workers.toolCalls.length
      expect(await $.tool.call(call)).toEqual(answer ?? { result: { reached: call } })
      expect(session.workers.toolCalls.slice(reachedBefore)).toEqual([call])
    }
  })

  test('passes every spawn, call and end on as it came with each worker record throwing, and logs each fault', async ($, on) => {
    const known = IMPLEMENTER_A1
    const stored: WorkersStore = {
      schema: 1, agents: { [known.agentId]: { requestId: A1.requestId, runDir: A1.runDir, boundAt: NOW - MINUTE, lastActiveAt: NOW - MINUTE, previews: ['bind'] } },
    }
    const session = await workersSession($, on, { store: { workers: stored } })
    const spawn = workflowSpawnOf(IMPLEMENTER_A2, 2)
    const calls = [bindOf(RETRY), bashOf(known.agentId, 'npx vitest run', 'toolu_bash'), readOf(undefined, `${ROOT}/a.ts`, 'toolu_main')]
    const spawnAnswer = { model: 'claude-opus-4-1', agentId: IMPLEMENTER_A2.agentId }
    session.workers.queuedSpawns.push(spawnAnswer)
    session.options.clockTime = Number.NaN
    const spawned = await $.agent.spawn(spawn)
    const callAnswers: unknown[] = []
    for (const call of calls) callAnswers.push(await $.tool.call(call))
    const ended = await $.turn.complete(workerEnd(known.agentId, 'answer'))
    session.options.clockTime = undefined
    await session.clock.advance(2 * SECOND)

    expect(spawned).toEqual(spawnAnswer)
    expect(session.workers.spawned).toEqual([spawn])
    expect(callAnswers).toEqual(calls.map(call => ({ result: { reached: call } })))
    expect(session.workers.toolCalls).toEqual(calls)
    expect(ended).toEqual({ text: 'done' })
    expect(session.seen.logs.filter(line => /^worker (spawn|call|end) failed: /.test(line))).toEqual([
      'worker spawn failed: not a time: NaN', 'worker call failed: not a time: NaN', 'worker call failed: not a time: NaN', 'worker end failed: not a time: NaN',
    ])
    expect(workerLines(session)).toEqual([])
  })

  test('runs a bind beneath once and answers what it answered when recording the bind throws after it ran', async ($, on) => {
    const session = await workersSession($, on)
    session.workers.toolAnswers.set(BIND_TOOL, BIND_CONTINUATION)
    session.options.clockTime = Number.NaN
    const answer = await $.tool.call(bindOf(RETRY))
    session.options.clockTime = undefined
    await scanAfterATurn(session, 'turn-1')
    expect(answer).toEqual(BIND_CONTINUATION)
    expect(session.workers.toolCalls).toEqual([bindOf(RETRY)])
    expect(session.seen.logs.filter(line => line.startsWith('worker call failed: '))).toEqual(['worker call failed: not a time: NaN'])
    expect(workerLines(session)).toEqual([])
    expect(session.seen.workersStored.written).toEqual([])
  })
})

describe('join', () => {
  test('numbers each request\'s attempts by first sight: four workers of two runs, and a retry binding with no spawn', async ($, on) => {
    const session = await workersSession($, on)
    await joinScenario(session)
    expect(workerLines(session)).toEqual([
      ...WORKERS.flatMap(worker => [boundLine(worker, 1, 'spawn'), boundLine(worker, 1, 'bind')]),
      boundLine(RETRY, 2, 'bind'),
    ])
    await scanAfterATurn(session, 'turn-1')
    expect(lastStored(session)).toEqual(joinedStore())
  })

  test('reads the same attempts from the overlay: 1 and 2 for stage 2\'s request in first-sight order, 1 elsewhere', () => {
    const overlay = new WorkerOverlay()
    for (const [index, worker] of WORKERS.entries()) {
      const at = JOIN_START + 2 * index * SECOND
      const spawn = downbeatSpawn(workflowSpawnOf(worker, index + 1))
      if (spawn) overlay.noteSpawn(spawn, { agentId: worker.agentId, model: SPAWNED_MODEL }, at)
      noteAnsweredBind(overlay, worker, at + SECOND)
    }
    const retryAttribution = noteAnsweredBind(overlay, RETRY, JOIN_START + 8 * SECOND)
    expect(retryAttribution).toEqual({ agentId: RETRY.agentId, requestId: A2.requestId, attempt: 2, via: 'bind' })
    expect(overlay.attempts(A2.requestId).map(attempt => [attempt.agentId, attempt.attempt])).toEqual([[IMPLEMENTER_A2.agentId, 1], [RETRY.agentId, 2]])
    for (const request of [A1, B1, B2]) expect(overlay.attempts(request.requestId).map(attempt => attempt.attempt)).toEqual([1])
    expect(overlay.syncWith(undefined, SID, JOIN_START + 9 * SECOND).value).toEqual(joinedStore())
  })

  test('joins a worker once whichever of its spawn and its bind comes first, and binding again joins nothing', () => {
    const agentId = IMPLEMENTER_A1.agentId
    const spawn = downbeatSpawn(workflowSpawnOf(IMPLEMENTER_A1, 1))
    expect(spawn).toEqual({ label: '1: implementer', request: { runDir: A1.runDir, runId: RUN_A, requestId: A1.requestId } })
    if (!spawn) return
    const joined = (via: 'bind' | 'spawn') => ({ agentId, requestId: A1.requestId, attempt: 1, via })
    const spawnFirst = new WorkerOverlay()
    expect(spawnFirst.noteSpawn(spawn, { agentId }, NOW)).toEqual(joined('spawn'))
    expect(noteAnsweredBind(spawnFirst, IMPLEMENTER_A1, NOW + SECOND)).toEqual(joined('bind'))
    expect(noteAnsweredBind(spawnFirst, IMPLEMENTER_A1, NOW + 2 * SECOND)).toBeUndefined()
    const bindFirst = new WorkerOverlay()
    expect(noteAnsweredBind(bindFirst, IMPLEMENTER_A1, NOW)).toEqual(joined('bind'))
    expect(bindFirst.noteSpawn(spawn, { agentId }, NOW + SECOND)).toEqual(joined('spawn'))
    expect(bindFirst.noteSpawn(spawn, { agentId }, NOW + 2 * SECOND)).toBeUndefined()
    for (const overlay of [spawnFirst, bindFirst]) {
      expect(overlay.attempts(A1.requestId)).toEqual([expect.objectContaining({ agentId, attempt: 1, spawnedAt: expect.any(Number), boundAt: expect.any(Number) })])
    }
  })

  test('takes the request a bind proves over the one its spawn named', () => {
    const agentId = IMPLEMENTER_A1.agentId
    const overlay = new WorkerOverlay()
    const spawn = downbeatSpawn(workflowSpawnOf(IMPLEMENTER_A1, 1))
    if (spawn) overlay.noteSpawn(spawn, { agentId }, NOW)
    expect(noteAnsweredBind(overlay, IMPLEMENTER_A1, NOW + SECOND, A2.path)).toEqual({ agentId, requestId: A2.requestId, attempt: 1, via: 'bind' })
    expect(overlay.attempts(A1.requestId)).toEqual([])
    expect(overlay.attempts(A2.requestId).map(attempt => attempt.agentId)).toEqual([agentId])
  })


  test('keeps a spawn\'s label with its lines, made safe to draw, through the store', () => {
    const agentId = IMPLEMENTER_A1.agentId
    const spawn = downbeatSpawn({ ...workflowSpawnOf(IMPLEMENTER_A1, 1), description: '\u001b[1m1: implementer\u001b[0m\r\ntoken: |\n  value\u202e' })
    expect(spawn?.label).toBe('1: implementer\ntoken: |\n  value')
    const overlay = new WorkerOverlay()
    if (spawn) overlay.noteSpawn(spawn, { agentId }, NOW)
    expect(overlayOf(overlay.syncWith(undefined, SID, NOW + SECOND).value)?.agent(agentId)?.label).toBe('1: implementer\ntoken: |\n  value')
  })

  const UNPROVEN_BINDS: Array<[string, ToolCallInput]> = [
    ['a path with a control character', bindOf(RETRY, `${ROOT}/\u001b[31m/.downbeat/runs/${RUN_A}/requests/${A2.requestId}.json`)],
    ['a relative path', bindOf(RETRY, `.downbeat/runs/${RUN_A}/requests/${A2.requestId}.json`)],
    ['a run id isRunId rejects', bindOf(RETRY, `${ROOT}/.downbeat/runs/Demo_Plan/requests/${A2.requestId}.json`)],
    ['a path through ..', bindOf(RETRY, `${ROOT}/.downbeat/runs/${RUN_A}/../${RUN_A}/requests/${A2.requestId}.json`)],
    ['a request file that is no 32-hex id', bindOf(RETRY, `${ROOT}/.downbeat/runs/${RUN_A}/requests/${'2'.repeat(31)}.json`)],
    ['a marker file of the request', bindOf(RETRY, `${A2.path}.started`)],
    ['a tool name of another server', bindOf(RETRY, A2.path, 'mcp__downbeat_worker_0123456789ab_v3_implementer__bind')],
    ['a bind tool of no Downbeat worker', bindOf(RETRY, A2.path, 'mcp__other_server__bind')],
  ]
  const MAIN_LOOP_BIND: ToolCallInput = { tool: BIND_TOOL, requestPath: A2.path, tool_use_id: 'toolu_main_bind' }

  test('attributes nothing for a bind it cannot prove', () => {
    for (const [label, bind] of UNPROVEN_BINDS) {
      const overlay = new WorkerOverlay()
      expect(downbeatBind(bind), label).toBeUndefined()
      expect(overlay.isRecordedCall(RETRY.agentId, bind.tool, bind), label).toBe(false)
      expect(overlay.noteToolCall(RETRY.agentId, bind.tool, bind, NOW), label).toBe(false)
      expect(overlay.agents(), label).toEqual([])
    }
    expect(downbeatBind(MAIN_LOOP_BIND)).toBeUndefined()
    expect(downbeatBind(bindOf(RETRY))).toEqual({ agentId: RETRY.agentId, request: { runDir: A2.runDir, runId: RUN_A, requestId: A2.requestId } })
  })

  test('attributes nothing for a spawn outside a Workflow or of another agent type, nor for unproven binds, and stores nothing', async ($, on) => {
    const session = await workersSession($, on)
    const spawns = [
      spawnFields(IMPLEMENTER_A1),
      { ...workflowSpawnOf(IMPLEMENTER_A1, 1), subagentType: 'workflow-subagent' },
      { ...workflowSpawnOf(IMPLEMENTER_A1, 1), subagentType: 'downbeat-worker-0123456789ab-planner-v2' },
    ]
    for (const spawn of spawns) {
      expect(downbeatSpawn(spawn)).toBeUndefined()
      session.workers.queuedSpawns.push({ model: 'claude-opus-4-1', agentId: IMPLEMENTER_A1.agentId })
      await $.agent.spawn(spawn)
    }
    for (const [, bind] of UNPROVEN_BINDS) await $.tool.call(bind)
    await $.tool.call(MAIN_LOOP_BIND)
    await $.tool.call(bashOf(IMPLEMENTER_A1.agentId, 'npx vitest run', 'toolu_bash'))
    await scanAfterATurn(session, 'turn-1')
    expect(workerLines(session)).toEqual([])
    expect(session.seen.workersStored.written).toEqual([])
  })

  test('lists a Downbeat spawn whose prompt proves no request as unattributed, its label cleaned, until a bind joins it', async ($, on) => {
    const session = await workersSession($, on)
    const reviewer: Worker = { ...RETRY, kind: 'reviewer', label: '\u001b[1m2: correctness\u001b[0m\u202e\u200b' }
    session.workers.queuedSpawns.push({ model: 'claude-opus-4-1', agentId: reviewer.agentId })
    await $.agent.spawn(workflowSpawnOf(reviewer, 1, 'Review the stage named in your instructions.'))
    await scanAfterATurn(session, 'turn-1')
    expect(workerLines(session)).toEqual([])
    expect(lastStored(session)).toEqual({
      schema: 1, agents: { [reviewer.agentId]: { label: '2: correctness', spawnedAt: JOIN_START, spawnModel: 'claude-opus-4-1', lastActiveAt: JOIN_START, previews: [], sessionId: SID } },
    })
    expect(overlayOf(lastStored(session))?.runWorkers(RUN_A, new Set([A2.requestId])).unattributed().map(agent => agent.agentId)).toEqual([reviewer.agentId])
    await $.tool.call(bindOf(reviewer))
    await session.clock.advance(SECOND)
    expect(workerLines(session)).toEqual([boundLine(reviewer, 1, 'bind')])
  })

  test('keeps a bind of a run the session does not list attributed to its request', async ($, on) => {
    const session = await workersSession($, on)
    const elsewhere = requestOf('far-plan-0123456789ab', '5', '/elsewhere/.downbeat/runs')
    await $.tool.call(bindOf({ ...RETRY, request: elsewhere }))
    await scanAfterATurn(session, 'turn-1')
    expect(workerLines(session)).toEqual([boundLine(RETRY, 1, 'bind', elsewhere)])
    expect(lastStoredAgents(session)).toEqual({
      [RETRY.agentId]: {
        requestId: elsewhere.requestId, runDir: '/elsewhere/.downbeat/runs/far-plan-0123456789ab', boundAt: JOIN_START, lastActiveAt: JOIN_START, previews: ['bind'], sessionId: SID,
      },
    })
  })

  test('ignores every call and end of an agent it never saw spawn or bind, keeping nothing of it', () => {
    const overlay = new WorkerOverlay()
    const stranger = agentIdOf(77)
    expect(overlay.isRecordedCall(stranger, 'Bash', { command: 'cat /home/dev/.env' })).toBe(false)
    expect(overlay.noteToolCall(stranger, 'Bash', { command: 'cat /home/dev/.env' }, NOW)).toBe(false)
    expect(overlay.noteTurnEnd(stranger, 'answer', SECOND, undefined, NOW)).toBeUndefined()
    expect(overlay.agents()).toEqual([])
    expect(overlay.isChanged).toBe(false)
  })

  test('keeps the last three previews newest first and the time of the last call', () => {
    const agentId = IMPLEMENTER_A1.agentId
    const overlay = new WorkerOverlay()
    noteAnsweredBind(overlay, IMPLEMENTER_A1, NOW)
    overlay.noteToolCall(agentId, 'Read', { file_path: '/repo/a.ts' }, NOW + SECOND)
    overlay.noteToolCall(agentId, 'Edit', { file_path: '/repo/b.ts' }, NOW + 2 * SECOND)
    overlay.noteToolCall(agentId, 'Bash', { command: 'npm test' }, NOW + 3 * SECOND)
    expect(overlay.agent(agentId)).toMatchObject({ boundAt: NOW, lastActiveAt: NOW + 3 * SECOND, previews: ['Bash npm', 'Edit b.ts', 'Read a.ts'] })
  })

  test('notes a known worker\'s end with its usage, an error end without, and ignores the end of an agent it does not know', async ($, on) => {
    const session = await workersSession($, on)
    await spawnWorker(session, IMPLEMENTER_A1, 1)
    await spawnWorker(session, IMPLEMENTER_A2, 2)
    const usage = { input_tokens: 10, output_tokens: 2_000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 4_000, model: 'claude-opus-4-1-20250805' }
    await $.turn.complete(workerEnd(IMPLEMENTER_A1.agentId, 'answer', { usage }))
    await $.turn.complete(workerEnd(IMPLEMENTER_A2.agentId, 'error', { durationMs: 5 * SECOND }))
    await $.turn.complete(workerEnd(agentIdOf(78), 'aborted'))
    await scanAfterATurn(session, 'turn-1')
    expect(workerLines(session).slice(2)).toEqual([`downbeat worker ${IMPLEMENTER_A1.agentId} ended answer`, `downbeat worker ${IMPLEMENTER_A2.agentId} ended error`])
    expect(lastStoredAgents(session)).toMatchObject({
      [IMPLEMENTER_A1.agentId]: { ended: { reason: 'answer', durationMs: 90 * SECOND, at: JOIN_START, inputTokens: 54_010, outputTokens: 2_000, model: 'claude-opus-4-1-20250805' } },
      [IMPLEMENTER_A2.agentId]: { ended: { reason: 'error', durationMs: 5 * SECOND, at: JOIN_START } },
    })
    expect(Object.keys(lastStoredAgents(session))).toEqual([IMPLEMENTER_A1.agentId, IMPLEMENTER_A2.agentId])
  })

  test('joins no agent by a refused or a denied bind: the spawned worker keeps its one attempt, the refusal its activity, and no bound line is logged', async ($, on) => {
    const session = await workersSession($, on)
    await spawnWorker(session, IMPLEMENTER_A2, 1)
    await session.clock.advance(SECOND)
    session.workers.toolAnswers.set(BIND_TOOL, BIND_REFUSED)
    await $.tool.call(bindOf(IMPLEMENTER_A2))
    await $.tool.call(bindOf(RETRY))
    session.workers.toolAnswers.set(BIND_TOOL, BIND_DENIED)
    await $.tool.call(bindOf(RETRY))
    await scanAfterATurn(session, 'turn-1')
    expect(workerLines(session)).toEqual([boundLine(IMPLEMENTER_A2, 1, 'spawn')])
    expect(lastStored(session)).toEqual({
      schema: 1,
      agents: {
        [IMPLEMENTER_A2.agentId]: {
          requestId: A2.requestId, runDir: A2.runDir, label: IMPLEMENTER_A2.label, spawnedAt: JOIN_START, spawnModel: SPAWNED_MODEL, lastActiveAt: JOIN_START + SECOND,
          previews: ['bind'], sessionId: SID,
        },
      },
    })
  })

  test('joins a bind answered with a handle or a saved continuation: a retry bound after a refusal is attempt 2, a restarted worker attempt 3', async ($, on) => {
    const session = await workersSession($, on)
    const restarted: Worker = { ...RETRY, agentId: agentIdOf(6), label: '2: implementer (restarted)' }
    await spawnWorker(session, IMPLEMENTER_A2, 1)
    session.workers.toolAnswers.set(BIND_TOOL, BIND_REFUSED)
    await $.tool.call(bindOf(RETRY))
    await session.clock.advance(SECOND)
    session.workers.toolAnswers.set(BIND_TOOL, BIND_HANDLE)
    await $.tool.call(bindOf(RETRY))
    await session.clock.advance(SECOND)
    session.workers.toolAnswers.set(BIND_TOOL, BIND_CONTINUATION)
    await $.tool.call(bindOf(restarted))
    await session.clock.advance(SECOND)
    expect(workerLines(session)).toEqual([boundLine(IMPLEMENTER_A2, 1, 'spawn'), boundLine(RETRY, 2, 'bind'), boundLine(restarted, 3, 'bind')])
  })

  test('keeps at most 512 agents, dropping the least recently active ended one before a live one, then the least recently active', () => {
    const overlay = new WorkerOverlay()
    for (let index = 0; index < 512; index += 1) noteAnsweredBind(overlay, implementerOf(index, A1), NOW + index * SECOND)
    overlay.noteTurnEnd(agentIdOf(300), 'answer', SECOND, undefined, NOW + 600 * SECOND)
    overlay.noteTurnEnd(agentIdOf(200), 'answer', SECOND, undefined, NOW + 601 * SECOND)
    noteAnsweredBind(overlay, implementerOf(1_000, A2), NOW + 700 * SECOND)
    expect(overlay.agents()).toHaveLength(512)
    expect(overlay.agent(agentIdOf(300))).toBeUndefined()
    expect(overlay.agent(agentIdOf(0))).toBeDefined()
    noteAnsweredBind(overlay, implementerOf(1_001, A2), NOW + 701 * SECOND)
    expect(overlay.agent(agentIdOf(200))).toBeUndefined()
    noteAnsweredBind(overlay, implementerOf(1_002, A2), NOW + 702 * SECOND)
    expect(overlay.agent(agentIdOf(0))).toBeUndefined()
    expect(overlay.attempts(A2.requestId).map(attempt => attempt.attempt)).toEqual([1, 2, 3])
  })

  test('keeps a live agent over the least recently active ended one at the cap on add, from a store value, on adopt and on a sync', () => {
    const at = (index: number): number => NOW + index * SECOND
    const ended = Array.from({ length: 512 }, (_, index): WorkerAgent => ({
      agentId: agentIdOf(index + 1), requestId: A1.requestId, runDir: A1.runDir, boundAt: at(index + 1), lastActiveAt: at(index + 1), previews: [],
      ended: { reason: 'answer', durationMs: SECOND, at: at(index + 1) },
    }))
    const live: WorkerAgent = { agentId: agentIdOf(0), requestId: A2.requestId, runDir: A2.runDir, boundAt: at(0), lastActiveAt: at(0), previews: [] }
    const keptIds = [live, ...ended.slice(1)].map(agent => agent.agentId).sort()
    const idsOf = (agents: readonly { agentId: string }[]): string[] => agents.map(agent => agent.agentId).sort()

    expect(idsOf(new WorkerOverlay([live, ...ended]).agents())).toEqual(keptIds)
    const adopting = new WorkerOverlay([live])
    adopting.adopt(new WorkerOverlay(ended), at(600), SID)
    expect(idsOf(adopting.agents())).toEqual(keptIds)
    const stored = { schema: 1, agents: Object.fromEntries(ended.map(({ agentId, ...entry }) => [agentId, entry])) }
    const syncing = new WorkerOverlay([live])
    expect(Object.keys(syncing.syncWith(stored, SID, at(600)).value.agents).sort()).toEqual(keptIds)
    expect(idsOf(syncing.agents())).toEqual(keptIds)
    const adding = new WorkerOverlay([live, ...ended.slice(1)])
    noteAnsweredBind(adding, implementerOf(1_000, A2), at(700))
    expect(adding.agents()).toHaveLength(512)
    expect(adding.agent(live.agentId)).toBeDefined()
    expect(adding.agent(agentIdOf(2))).toBeUndefined()
  })
})

const PREVIEWS: Array<[string, string, unknown, string]> = [
  ['an env-prefixed Bash command', 'Bash', { command: 'FOO=sk-ant-x npx vitest run --token abc' }, 'Bash npx'],
  ['a Write of a dotfile', 'Write', { file_path: '/home/dev/.env', content: 'TOKEN=1' }, 'Write .env'],
  ['a Grep for a password', 'Grep', { pattern: 'password=hunter2', path: '/home/dev' }, 'Grep'],
  ['a worker call of a server tool', CALL_TOOL, { handle: 'h', name: 'code-index/find_symbol', arguments: { name_path: 'secret' } }, 'call code-index/find_symbol'],
  ['a worker call naming no tool', CALL_TOOL, { handle: 'h', name: 'x; rm -rf ~' }, 'call'],
  ['a Read', 'Read', { file_path: '/repo/src/a.ts' }, 'Read a.ts'],
  ['an Edit', 'Edit', { file_path: '/repo/src/b.ts', old_string: 'secret', new_string: 'x' }, 'Edit b.ts'],
  ['a MultiEdit', 'MultiEdit', { file_path: '/repo/c.ts', edits: [{ old_string: 'secret' }] }, 'MultiEdit c.ts'],
  ['a NotebookEdit', 'NotebookEdit', { notebook_path: '/repo/n.ipynb', new_source: 'secret' }, 'NotebookEdit n.ipynb'],
  ['a Write of a directory path', 'Write', { file_path: '/home/dev/' }, 'Write'],
  ['a Write with no path', 'Write', { content: 'secret' }, 'Write'],
  ['a Windows path', 'Read', { file_path: 'C:\\Users\\dev\\notes.txt' }, 'Read notes.txt'],
  ['a file name with an escape sequence and a bidi override', 'Read', { file_path: '/repo/\u001b[31mred\u202e.txt' }, 'Read red.txt'],
  ['a program by its path', 'Bash', { command: '/usr/local/bin/node --env-file=.env run.js' }, 'Bash node'],
  ['several assignments', 'Bash', { command: 'A=1 B=two ./node_modules/.bin/vitest run' }, 'Bash vitest'],
  ['a quoted assignment', 'Bash', { command: 'TOKEN="sk-ant x" npx vitest' }, 'Bash'],
  ['an escaped space in an assignment', 'Bash', { command: 'TOKEN=sk\\ ant npx vitest' }, 'Bash'],
  ['a substitution in an assignment', 'Bash', { command: 'TOKEN=$(cat key) npx vitest' }, 'Bash'],
  ['an assignment ending its command', 'Bash', { command: 'TOKEN=sk;ant npx' }, 'Bash'],
  ['a no-break space inside an assignment', 'Bash', { command: 'TOKEN=sk\u00a0secret npx vitest' }, 'Bash npx'],
  ['a quoted program', 'Bash', { command: '"npx" vitest' }, 'Bash'],
  ['a program behind a bidi override', 'Bash', { command: '\u202enpx vitest' }, 'Bash'],
  ['a subshell', 'Bash', { command: '(cd /home/dev && cat .env)' }, 'Bash'],
  ['only an assignment', 'Bash', { command: 'TOKEN=sk-ant-x' }, 'Bash'],
  ['an empty command', 'Bash', { command: '' }, 'Bash'],
  ['a worker bind', BIND_TOOL, { requestPath: A1.path }, 'bind'],
  ['a worker complete', workerTool('reviewer', 'complete'), { handle: 'h', result: { summary: 'secret' } }, 'complete'],
  ['another MCP tool', 'mcp__code-index__find_symbol', { name_path: 'secret' }, 'mcp__code-index__find_symbol'],
  ['a tool name past 40 columns', 'mcp__a_very_long_server_name__and_a_long_tool_name', {}, 'mcp__a_very_long_server_name__and_a_lon…'],
  ['a WebFetch', 'WebFetch', { url: 'https://user:pw@host/x' }, 'WebFetch'],
  ['an Agent', 'Agent', { prompt: 'secret' }, 'Agent'],
]

describe('previews', () => {
  test('previews each tool by its name and at most a basename, a program or a worker call\'s tool', () => {
    const previews = PREVIEWS.map(([label, tool, input]) => [label, previewOf(tool, input)])
    expect(previews).toEqual(PREVIEWS.map(([label, , , preview]) => [label, preview]))
  })

  test('keeps none of the secrets the inputs held in its state, its store value or the debug log', async ($, on) => {
    const session = await workersSession($, on, { env: { HOME: '/Users/person' } })
    const agentId = IMPLEMENTER_A1.agentId
    await spawnWorker(session, IMPLEMENTER_A1, 1)
    await $.tool.call(bindOf(IMPLEMENTER_A1))
    const calls: ToolCallInput[] = [
      bashOf(agentId, 'FOO=sk-ant-x npx vitest run --token abc', 'toolu_bash'),
      { tool: 'Write', file_path: '/home/dev/.env', content: 'TOKEN=sk-ant-x', tool_use_id: 'toolu_write', agentId },
      bashOf(agentId, "grep -rn 'password=hunter2' /home/dev", 'toolu_grep'),
      { tool: CALL_TOOL, handle: 'h', name: 'code-index/find_symbol', arguments: { name_path: 'hunter2' }, tool_use_id: 'toolu_call', agentId },
      { tool: CALL_TOOL, handle: 'h', name: 'x; rm -rf ~', arguments: {}, tool_use_id: 'toolu_call_2', agentId },
    ]
    const overlay = new WorkerOverlay()
    noteAnsweredBind(overlay, IMPLEMENTER_A1, NOW)
    overlay.noteToolCall(agentId, 'Grep', { pattern: 'password=hunter2', path: '/home/dev' }, NOW)
    for (const call of calls) {
      await $.tool.call(call)
      overlay.noteToolCall(agentId, call.tool, call, NOW)
    }
    await $.turn.complete(workerEnd(agentId, 'answer'))
    await scanAfterATurn(session, 'turn-1')
    expect(lastStoredAgents(session)).toMatchObject({ [agentId]: { previews: ['call', 'call code-index/find_symbol', 'Bash grep'] } })
    expect(overlay.agent(agentId)?.previews).toEqual(['call', 'call code-index/find_symbol', 'Bash grep'])
    const kept = { store: JSON.stringify(session.seen.workersStored.written), log: session.seen.logs.join('\n'), state: JSON.stringify(overlay.agents()) }
    for (const [where, text] of Object.entries(kept)) {
      expect(SECRETS.filter(secret => text.includes(secret)), where).toEqual([])
    }
  })
})

describe('reload', () => {
  test('a session started from the store the first session wrote takes up its attempts and previews', async ($, on) => {
    const startAt = NOW + MINUTE
    const session = await workersSession($, on, { store: { workers: joinedStore() }, startAt })
    expect(session.seen.workersStored.reads, 'one read to load, then one before each write').toBe(1 + session.seen.workersStored.written.length)
    const nextRetry: Worker = { ...RETRY, agentId: agentIdOf(6), label: '2: implementer (retry 2)' }
    await $.tool.call(bashOf(IMPLEMENTER_A2.agentId, 'npx vitest run', 'toolu_bash'))
    await $.tool.call(bindOf(nextRetry))
    await scanAfterATurn(session, 'turn-1')
    expect(workerLines(session)).toEqual([boundLine(nextRetry, 3, 'bind')])
    const before = joinedStore().agents
    const at = startAt + 300
    expect(lastStoredAgents(session)).toEqual({
      ...before,
      [IMPLEMENTER_A2.agentId]: { ...before[IMPLEMENTER_A2.agentId], lastActiveAt: at, previews: ['Bash npx', 'bind'] },
      [nextRetry.agentId]: { requestId: A2.requestId, runDir: A2.runDir, boundAt: at, lastActiveAt: at, previews: ['bind'], sessionId: SID },
    })
    expect(overlayOf(lastStored(session))?.attempts(A2.requestId).map(attempt => [attempt.agentId, attempt.attempt, attempt.previews])).toEqual([
      [IMPLEMENTER_A2.agentId, 1, ['Bash npx', 'bind']], [RETRY.agentId, 2, ['bind']], [nextRetry.agentId, 3, ['bind']],
    ])
  })

  const UNUSABLE_STORES: Array<[string, unknown]> = [
    ['a missing value', undefined],
    ['a string', 'workers'],
    ['another schema', { ...joinedStore(), schema: 2 }],
    ['agents that are a list', { schema: 1, agents: [joinedStore().agents] }],
    ['no agents', { schema: 1 }],
  ]

  test('starts empty from a missing, malformed or other-schema store value', async ($, on) => {
    for (const [label, stored] of UNUSABLE_STORES) expect(overlayOf(stored), label).toBeUndefined()
    const session = await workersSession($, on, { store: { workers: { ...joinedStore(), schema: 2 } } })
    await $.tool.call(bindOf(RETRY))
    await session.clock.advance(SECOND)
    expect(workerLines(session)).toEqual([boundLine(RETRY, 1, 'bind')])
  })

  test('leaves out each malformed entry of a store value and keeps the others, their strings made safe', () => {
    const agents = joinedStore().agents
    const overlay = overlayOf({
      schema: 1,
      agents: {
        ...agents,
        [IMPLEMENTER_A1.agentId]: { ...agents[IMPLEMENTER_A1.agentId], lastActiveAt: 'yesterday' },
        [IMPLEMENTER_A2.agentId]: { ...agents[IMPLEMENTER_A2.agentId], runDir: '/elsewhere/runs/x' },
        [IMPLEMENTER_B1.agentId]: { ...agents[IMPLEMENTER_B1.agentId], label: '\u001b[31mred\u001b[0m', previews: ['Read \u202ea.ts', 'two', 'three', 'four'] },
        [REVIEWER_B2.agentId]: { ...agents[REVIEWER_B2.agentId], ended: { reason: 'answer' } },
        'agent with spaces': agents[RETRY.agentId],
      },
    })
    expect(overlay?.agents().map(agent => agent.agentId)).toEqual([IMPLEMENTER_B1.agentId, RETRY.agentId])
    expect(overlay?.agent(IMPLEMENTER_B1.agentId)).toMatchObject({ label: 'red', previews: ['Read a.ts', 'two', 'three'] })
  })

  test('drops from the store value each agent not active for a day and those past the 512 most recently active', async ($, on) => {
    const startAt = NOW + MINUTE
    const recent = Array.from({ length: WORKER_AGENTS_KEPT + 8 }, (_, index) => [agentIdOf(index), startAt - (index + 1) * SECOND] as const)
    const aged = Array.from({ length: 10 }, (_, index) => [agentIdOf(2_000 + index), startAt - 25 * HOUR] as const)
    const entryAt = (at: number): StoredWorker => ({ requestId: A1.requestId, runDir: A1.runDir, boundAt: at, lastActiveAt: at, previews: ['bind'] })
    const agents = Object.fromEntries([...aged, ...recent].map(([agentId, at]) => [agentId, entryAt(at)]))
    const session = await workersSession($, on, { store: { workers: { schema: 1, agents } }, startAt })
    await scanAfterATurn(session, 'turn-1')
    expect(Object.keys(lastStoredAgents(session))).toEqual(recent.slice(0, WORKER_AGENTS_KEPT).map(([agentId]) => agentId))
    const dayOld = new WorkerOverlay([{ agentId: agentIdOf(1), boundAt: startAt - 25 * HOUR, lastActiveAt: startAt - 25 * HOUR, previews: [] }])
    expect(overlayStoreValue(dayOld, startAt)).toEqual({ schema: 1, agents: {} })
    expect(Object.keys(overlayStoreValue(dayOld, startAt - 2 * HOUR).agents)).toEqual([agentIdOf(1)])
  })

  test('with the deck off records nothing and never reads or writes the workers store', { options: { deck: 'off' } }, async ($, on) => {
    const session = await workersSession($, on, { store: { workers: joinedStore() } })
    await joinScenario(session)
    await $.tool.call(bashOf(RETRY.agentId, 'npx vitest run', 'toolu_bash'))
    await scanAfterATurn(session, 'turn-1')
    expect(session.workers.toolCalls).toHaveLength(WORKERS.length + 2)
    expect(workerLines(session)).toEqual([])
    expect(session.seen.workersStored).toEqual({ reads: 0, written: [] })
  })

  test('a headless session records nothing: no clock read in any worker event, no worker line once it ends, no workers store read or write', async ($, on) => {
    const session = await workersSession($, on, { isInteractive: false, store: { workers: joinedStore() } })
    const clockReadsInEvents = { reads: 0 }
    const countedEvent = countingClockReads(session, clockReadsInEvents)
    await joinScenario(session, countedEvent)
    await countedEvent(() => $.tool.call(bashOf(RETRY.agentId, 'npx vitest run', 'toolu_bash')))
    await $.turn.complete(workerEnd(RETRY.agentId, 'answer'))
    await turnEnds($, session.clock, 'turn-1')
    await session.clock.advance(30 * SECOND)
    await $.session.end({ reason: 'prompt_input_exit', sessionId: SID, resume: { id: SID } })
    expect(session.workers.spawned).toHaveLength(WORKERS.length)
    expect(session.workers.toolCalls).toHaveLength(WORKERS.length + 2)
    expect(clockReadsInEvents.reads).toBe(0)
    expect(workerLines(session)).toEqual([])
    expect(session.seen.workersStored).toEqual({ reads: 0, written: [] })
  })

  test('stores a bound worker within one workers tick, with no scan or turn end between', async ($, on) => {
    const session = await workersSession($, on)
    await $.tool.call(bindOf(IMPLEMENTER_A1))
    expect(session.seen.workersStored.written).toEqual([])
    await session.clock.advance(WORKERS_TICK_MS)
    expect(lastStored(session), `a worker bound ${WORKERS_TICK_MS} ms before a reload was forgotten`).toEqual(BOUND_BEFORE_RELOAD)
  })

  test('a session reloaded from that store takes the worker as its own: its next call, its end and a retry numbered 2', async ($, on) => {
    const reloadAt = JOIN_START + WORKERS_TICK_MS
    const session = await workersSession($, on, { store: { workers: BOUND_BEFORE_RELOAD }, startAt: reloadAt })
    const at = reloadAt + 300
    await $.tool.call(bashOf(IMPLEMENTER_A1.agentId, 'npx vitest run', 'toolu_bash'))
    await $.turn.complete(workerEnd(IMPLEMENTER_A1.agentId, 'answer'))
    await $.tool.call(bindOf(RETRY_OF_A1))
    await session.clock.advance(2 * WORKERS_TICK_MS)
    expect(workerLines(session), 'a reload within the scan interval lost a bound worker').toEqual([
      `downbeat worker ${IMPLEMENTER_A1.agentId} ended answer`, boundLine(RETRY_OF_A1, 2, 'bind'),
    ])
    expect(lastStoredAgents(session)).toEqual({
      [IMPLEMENTER_A1.agentId]: {
        ...BOUND_BEFORE_RELOAD.agents[IMPLEMENTER_A1.agentId], lastActiveAt: at, previews: ['Bash npx', 'bind'], ended: { reason: 'answer', durationMs: 90 * SECOND, at },
      },
      [RETRY_OF_A1.agentId]: { requestId: A1.requestId, runDir: A1.runDir, boundAt: at, lastActiveAt: at, previews: ['bind'], sessionId: SID },
    })
  })

  test('takes in as its own what the module before a reload wrote after this one loaded: a newer copy, and a worker it lacked', async ($, on) => {
    const reloadAt = JOIN_START + WORKERS_TICK_MS
    const session = await workersSession($, on, { store: { workers: BOUND_BEFORE_RELOAD }, startAt: reloadAt })
    const boundBefore = BOUND_BEFORE_RELOAD.agents[IMPLEMENTER_A1.agentId]
    const newer: StoredWorker = { ...boundBefore, lastActiveAt: JOIN_START + 500, previews: ['Read a.ts', 'bind'] }
    const retry: StoredWorker = { requestId: A1.requestId, runDir: A1.runDir, boundAt: JOIN_START + 800, lastActiveAt: JOIN_START + 800, previews: ['bind'], sessionId: SID }
    session.writeAsAnotherProcess(WORKERS_STORE_KEY, { schema: 1, agents: { [IMPLEMENTER_A1.agentId]: newer, [RETRY_OF_A1.agentId]: retry } })
    await session.clock.advance(WORKERS_TICK_MS)
    const readAt = session.clock.now()
    await $.tool.call(readOf(RETRY_OF_A1.agentId, `${ROOT}/src/b.ts`, 'toolu_read'))
    await session.clock.advance(2 * WORKERS_TICK_MS)
    expect(lastStoredAgents(session), 'a write landing inside the reload lost a worker bound before it').toEqual({
      [IMPLEMENTER_A1.agentId]: newer, [RETRY_OF_A1.agentId]: { ...retry, lastActiveAt: readAt, previews: ['Read b.ts', 'bind'] },
    })
  })

  test('stores a change not yet stored when the session ends, within the write floor too, before it passes the end on', async ($, on) => {
    const storedWhenEndPassed: unknown[] = []
    let storedNow = (): unknown => undefined
    on('session.end', { reason: 'prompt_input_exit' }, ($, e, next) => (storedWhenEndPassed.push(storedNow()), next(e)))
    const session = await workersSession($, on)
    storedNow = () => lastStored(session)
    await $.tool.call(bindOf(IMPLEMENTER_A1))
    await session.clock.advance(WORKERS_TICK_MS)
    await $.tool.call(readOf(IMPLEMENTER_A1.agentId, `${ROOT}/src/a.ts`, 'toolu_read'))
    await $.session.end({ reason: 'prompt_input_exit', sessionId: SID, resume: { id: SID } })
    const at = JOIN_START + WORKERS_TICK_MS
    const stored = { ...BOUND_BEFORE_RELOAD.agents[IMPLEMENTER_A1.agentId], lastActiveAt: at, previews: ['Read a.ts', 'bind'] }
    expect(lastStoredAgents(session)).toEqual({ [IMPLEMENTER_A1.agentId]: stored })
    expect(storedWhenEndPassed).toEqual([{ schema: 1, agents: { [IMPLEMENTER_A1.agentId]: stored } }])
  })

  test('retries a refused store write at the next workers tick, and a sync whose read was refused once the store answers', async ($, on) => {
    const refusals = { get: 0, set: 0 }
    on('store.get', { key: WORKERS_STORE_KEY }, ($, e, next) => refusals.get > 0 ? (refusals.get -= 1, { deny: 'the store is unreadable' }) : next(e))
    on('store.set', { key: WORKERS_STORE_KEY }, ($, e, next) => refusals.set > 0 ? (refusals.set -= 1, { deny: 'the store is full' }) : next(e))
    const session = await workersSession($, on)
    refusals.set = 1
    await $.tool.call(bindOf(IMPLEMENTER_A1))
    await session.clock.advance(WORKERS_TICK_MS)
    expect(session.seen.workersStored.written).toEqual([])
    await session.clock.advance(WORKERS_TICK_MS)
    expect(lastStored(session), 'a refused write dropped the bound worker').toEqual(BOUND_BEFORE_RELOAD)
    refusals.get = 1
    await $.tool.call(readOf(IMPLEMENTER_A1.agentId, `${ROOT}/src/a.ts`, 'toolu_read'))
    await session.clock.advance(WORKERS_TICK_MS)
    expect(lastStoredAgents(session)[IMPLEMENTER_A1.agentId]).toMatchObject({ previews: ['bind'] })
    await session.clock.advance(WORKERS_TICK_MS)
    expect(lastStoredAgents(session)[IMPLEMENTER_A1.agentId], 'a refused read dropped the worker\'s call').toMatchObject({ previews: ['Read a.ts', 'bind'] })
    expect(session.seen.logs.filter(line => line.startsWith('workers store failed: '))).toEqual([
      expect.stringMatching(/the store is full$/), expect.stringMatching(/the store is unreadable$/),
    ])
  })

  test('stores a bind made just after a scan\'s write the moment the write floor passes, within a second of the bind', async ($, on) => {
    const { session, writeTimes } = await writeTimedSession($, on)
    await $.tool.call(bindOf(IMPLEMENTER_A1))
    await session.clock.advance(WORKERS_TICK_MS)
    await session.clock.set(TURN_BEFORE_SCAN_WRITE)
    await $.tool.call(readOf(IMPLEMENTER_A1.agentId, `${ROOT}/src/a.ts`, 'toolu_read'))
    await turnEnds($, session.clock, 'turn-1')
    expect(writeTimes, 'the rescan after the turn wrote nothing').toEqual([NOW + WORKERS_TICK_MS, SCAN_WRITE_AT])
    await session.clock.set(RETRY_BOUND_AFTER_SCAN)
    await $.tool.call(bindOf(RETRY_OF_A1))
    await session.clock.set(RETRY_BOUND_AFTER_SCAN + 950)
    expect(lastStoredAgents(session)[RETRY_OF_A1.agentId], 'a bind 950 ms before a reload is not in the store').toMatchObject({ requestId: A1.requestId, runDir: A1.runDir })
    await session.clock.set(RETRY_BOUND_AFTER_SCAN + WORKERS_TICK_MS)
    expect(lastStoredAgents(session)[RETRY_OF_A1.agentId], 'a bind is not in the store one second after it').toMatchObject({ sessionId: SID })
    expect(lastStored(session), 'a worker bound one second before a reload was not yet stored').toEqual(STORED_A_SECOND_AFTER_THE_RETRY)
    expect(writeTimes, 'the write floor held or dropped a write').toEqual([NOW + WORKERS_TICK_MS, SCAN_WRITE_AT, SCAN_WRITE_AT + WORKERS_TICK_MS])
  })

  test('stores a bind within a second when a workers tick\'s clock read lands just inside the write floor', async ($, on) => {
    const options: WorldOptions = {}
    const { session, writeTimes } = await writeTimedSession($, on, options)
    await $.tool.call(bindOf(IMPLEMENTER_A1))
    options.clockTime = NOW + WORKERS_TICK_MS + 3
    await session.clock.set(NOW + WORKERS_TICK_MS)
    options.clockTime = undefined
    const retryBoundAt = NOW + 1_500
    await session.clock.set(retryBoundAt)
    await $.tool.call(bindOf(RETRY_OF_A1))
    options.clockTime = NOW + 2 * WORKERS_TICK_MS + 1
    await session.clock.set(NOW + 2 * WORKERS_TICK_MS)
    options.clockTime = undefined
    await session.clock.set(retryBoundAt + WORKERS_TICK_MS)
    expect(lastStoredAgents(session)[RETRY_OF_A1.agentId], 'a worker bound one second before a reload was not yet stored').toEqual({
      requestId: A1.requestId, runDir: A1.runDir, boundAt: retryBoundAt, lastActiveAt: retryBoundAt, previews: ['bind'], sessionId: SID,
    })
    expect(writeTimes, 'the write floor held or dropped a write').toEqual([NOW + WORKERS_TICK_MS + 3, NOW + 2 * WORKERS_TICK_MS + 3])
  })

  test('stores a bind within a second of it after the clock jumped back an hour behind the last write', async ($, on) => {
    let kitClock: MockClock | undefined
    let isBehind = false
    const options: WorldOptions = {
      get clockTime() {
        return isBehind && kitClock ? kitClock.now() - HOUR : undefined
      },
    }
    const { session, writeTimes } = await writeTimedSession($, on, options)
    kitClock = session.clock
    await $.tool.call(bindOf(IMPLEMENTER_A1))
    await session.clock.advance(WORKERS_TICK_MS)
    isBehind = true
    const retryBoundAt = NOW + 1_500
    await session.clock.set(retryBoundAt)
    await $.tool.call(bindOf(RETRY_OF_A1))
    await session.clock.set(retryBoundAt + WORKERS_TICK_MS)
    expect(lastStoredAgents(session)[RETRY_OF_A1.agentId], 'a bind after the clock went back waited for the clock to pass the last write').toEqual({
      requestId: A1.requestId, runDir: A1.runDir, boundAt: retryBoundAt - HOUR, lastActiveAt: retryBoundAt - HOUR, previews: ['bind'], sessionId: SID,
    })
    expect(writeTimes).toEqual([NOW + WORKERS_TICK_MS, NOW + 2 * WORKERS_TICK_MS - HOUR])
  })

  test('stores a bind within a second of it again after the engine refused an earlier wait for the write floor', async ($, on) => {
    const refusedWaits: number[] = []
    let isRefusing = false
    on('clock.after', {}, ($, e, next) => {
      if (!isRefusing || e.ms >= WORKERS_TICK_MS) return next(e)
      isRefusing = false
      refusedWaits.push(e.ms)
      return { deny: 'the engine refused the wait' }
    })
    const { session, writeTimes } = await writeTimedSession($, on)
    await $.tool.call(bindOf(IMPLEMENTER_A1))
    await session.clock.advance(WORKERS_TICK_MS)
    await session.clock.set(TURN_BEFORE_SCAN_WRITE)
    await $.tool.call(readOf(IMPLEMENTER_A1.agentId, `${ROOT}/src/a.ts`, 'toolu_read'))
    await turnEnds($, session.clock, 'turn-1')
    isRefusing = true
    await session.clock.set(RETRY_BOUND_AFTER_SCAN)
    await $.tool.call(bindOf(RETRY_OF_A1))
    await session.clock.set(NOW + 4 * WORKERS_TICK_MS)
    expect(refusedWaits).toEqual([SCAN_WRITE_AT + WORKERS_TICK_MS - (NOW + 3 * WORKERS_TICK_MS)])
    expect(lastStoredAgents(session)[RETRY_OF_A1.agentId], 'a refused wait for the write floor dropped the bind').toMatchObject({ sessionId: SID })
    await session.clock.set(NOW + 5 * WORKERS_TICK_MS + 100)
    await $.tool.call(readOf(RETRY_OF_A1.agentId, `${ROOT}/src/b.ts`, 'toolu_read_retry'))
    await turnEnds($, session.clock, 'turn-2')
    const nextWorker = implementerOf(6, A2)
    const nextBoundAt = NOW + 5 * WORKERS_TICK_MS + 600
    await session.clock.set(nextBoundAt)
    await $.tool.call(bindOf(nextWorker))
    await session.clock.set(nextBoundAt + WORKERS_TICK_MS)
    expect(lastStoredAgents(session)[nextWorker.agentId], 'a refused wait for the write floor held every later write to the workers tick').toMatchObject({ sessionId: SID })
    expect(writeTimes).toEqual([NOW + WORKERS_TICK_MS, SCAN_WRITE_AT, NOW + 4 * WORKERS_TICK_MS, NOW + 5 * WORKERS_TICK_MS + 500, NOW + 6 * WORKERS_TICK_MS + 500])
  })

  test('a session reloaded a second after a bind made just after a scan\'s write joins that worker\'s call and end with no bind again', async ($, on) => {
    const reloadAt = RETRY_BOUND_AFTER_SCAN + WORKERS_TICK_MS
    const session = await workersSession($, on, { store: { workers: STORED_A_SECOND_AFTER_THE_RETRY }, startAt: reloadAt })
    const at = reloadAt + 300
    await $.tool.call(readOf(RETRY_OF_A1.agentId, `${ROOT}/src/b.ts`, 'toolu_read'))
    await $.turn.complete(workerEnd(RETRY_OF_A1.agentId, 'answer'))
    await session.clock.advance(WORKERS_TICK_MS)
    expect(workerLines(session), 'a worker bound one second before a reload was not yet stored').toEqual([`downbeat worker ${RETRY_OF_A1.agentId} ended answer`])
    expect(lastStoredAgents(session)[RETRY_OF_A1.agentId]).toEqual({
      ...STORED_A_SECOND_AFTER_THE_RETRY.agents[RETRY_OF_A1.agentId], lastActiveAt: at, previews: ['Read b.ts', 'bind'], ended: { reason: 'answer', durationMs: 90 * SECOND, at },
    })
    expect(overlayOf(lastStored(session))?.attempts(A1.requestId).map(attempt => [attempt.agentId, attempt.attempt])).toEqual([
      [IMPLEMENTER_A1.agentId, 1], [RETRY_OF_A1.agentId, 2],
    ])
  })
})

/**
 * Process A's worker, process B's, and A's retry of its worker's request: two Claude Code processes of one profile, the
 * session under test being process A's.
 */
const PROCESS_A_WORKER: Worker = { agentId: agentIdOf(31), kind: 'implementer', label: '1: implementer', request: A1 }
const PROCESS_B_WORKER: Worker = { agentId: agentIdOf(32), kind: 'implementer', label: '1: implementer', request: B1 }
const PROCESS_A_RETRY: Worker = { agentId: agentIdOf(33), kind: 'implementer', label: '1: implementer (retry 1)', request: A1 }
const RELOAD_LOST_WORKERS = 'a reload lost this process\'s workers to another process\'s store write'
const WRITE_UNDONE = 'another process\'s write undid this session\'s workers and they were never written again'
/** With no pane shown, the scan after the one at 250 ms: the first 5 s rescan tick 15 s past it. */
const NEXT_STATUS_SCAN = NOW + 20 * SECOND

/** What a process stores of `worker` bound at `at` with nothing done since, under the session observing it. */
const boundAt = (worker: Worker, at: number, sessionId = SID): StoredWorker => ({
  requestId: worker.request.requestId, runDir: worker.request.runDir, boundAt: at, lastActiveAt: at, previews: ['bind'], sessionId,
})
/** The store as process A's first write after its worker bound leaves it. */
const STORED_BY_PROCESS_A: WorkersStore = { schema: 1, agents: { [PROCESS_A_WORKER.agentId]: boundAt(PROCESS_A_WORKER, JOIN_START) } }
/** What process B stores of its worker bound at JOIN_START. */
const STORED_BY_PROCESS_B: WorkersStore = { schema: 1, agents: { [PROCESS_B_WORKER.agentId]: boundAt(PROCESS_B_WORKER, JOIN_START, OTHER_SESSION) } }
/** The store once each process wrote its worker over the other's. */
const STORED_BY_BOTH_PROCESSES: WorkersStore = { schema: 1, agents: { ...STORED_BY_PROCESS_A.agents, ...STORED_BY_PROCESS_B.agents } }

/** Process B's worker as B writes it once the worker answered at `at`. */
const endedInProcessB = (at: number): StoredWorker => ({
  ...boundAt(PROCESS_B_WORKER, JOIN_START, OTHER_SESSION), lastActiveAt: at, previews: ['complete', 'bind'], ended: { reason: 'answer', durationMs: 90 * SECOND, at },
})

describe('two processes on one profile', () => {
  test('process A writes its bound worker to the profile\'s store under its session at the tick after the bind', async ($, on) => {
    const session = await workersSession($, on)
    await $.tool.call(bindOf(PROCESS_A_WORKER))
    await session.clock.advance(WORKERS_TICK_MS)
    expect(lastStored(session)).toEqual(STORED_BY_PROCESS_A)
  })

  test('process A, started before process B wrote, keeps B\'s workers when it writes the store after B did', async ($, on) => {
    const session = await workersSession($, on)
    expect(session.seen.workersStored.reads, 'one read to load, one at the first scan').toBe(2)
    session.writeAsAnotherProcess(WORKERS_STORE_KEY, STORED_BY_PROCESS_B)
    await $.tool.call(bindOf(PROCESS_A_WORKER))
    await scanAfterATurn(session, 'turn-1')
    expect(overlayOf(lastStored(session))?.attempts(B1.requestId), RELOAD_LOST_WORKERS).toHaveLength(1)
    expect(lastStored(session)).toEqual(STORED_BY_BOTH_PROCESSES)
  })

  test('process A reloaded from the store B wrote still holds its worker and numbers that request\'s retry attempt 2', async ($, on) => {
    const session = await workersSession($, on, { store: { workers: STORED_BY_BOTH_PROCESSES }, startAt: NOW + MINUTE })
    await scanAfterATurn(session, 'turn-1')
    expect(overlayOf(lastStored(session))?.attempts(A1.requestId), RELOAD_LOST_WORKERS).toHaveLength(1)
    await $.tool.call(bindOf(PROCESS_A_RETRY))
    await session.clock.advance(SECOND)
    expect(workerLines(session)).toEqual([boundLine(PROCESS_A_RETRY, 2, 'bind')])
  })

  test('writes another process\'s worker as that process last stored it, never as the older copy it loaded at its start', async ($, on) => {
    const startAt = NOW + MINUTE
    const session = await workersSession($, on, { store: { workers: STORED_BY_BOTH_PROCESSES }, startAt })
    const at = startAt + 300
    session.writeAsAnotherProcess(WORKERS_STORE_KEY, { schema: 1, agents: { ...STORED_BY_BOTH_PROCESSES.agents, [PROCESS_B_WORKER.agentId]: endedInProcessB(at) } })
    await $.tool.call(bindOf(PROCESS_A_RETRY))
    await scanAfterATurn(session, 'turn-1')
    expect(lastStoredAgents(session)).toEqual({
      ...STORED_BY_BOTH_PROCESSES.agents, [PROCESS_B_WORKER.agentId]: endedInProcessB(at), [PROCESS_A_RETRY.agentId]: boundAt(PROCESS_A_RETRY, at),
    })
  })

  test('writes its workers again at the next tick when another process\'s write lacks them', async ($, on) => {
    const session = await workersSession($, on)
    await $.tool.call(bindOf(PROCESS_A_WORKER))
    await session.clock.advance(WORKERS_TICK_MS)
    expect(lastStored(session)).toEqual(STORED_BY_PROCESS_A)
    session.writeAsAnotherProcess(WORKERS_STORE_KEY, STORED_BY_PROCESS_B)
    await session.clock.advance(WORKERS_TICK_MS)
    expect(lastStored(session), WRITE_UNDONE).toEqual(STORED_BY_BOTH_PROCESSES)
    const written = session.seen.workersStored.written.length
    await session.clock.advance(3 * WORKERS_TICK_MS)
    expect(session.seen.workersStored.written, 'it writes again while the store holds its workers').toHaveLength(written)
  })

  test('writes its workers again at the next scan when another process\'s write lacking them came after its last check', async ($, on) => {
    const session = await workersSession($, on)
    await $.tool.call(bindOf(PROCESS_A_WORKER))
    await session.clock.advance(3 * WORKERS_TICK_MS)
    const written = session.seen.workersStored.written.length
    session.writeAsAnotherProcess(WORKERS_STORE_KEY, STORED_BY_PROCESS_B)
    await session.clock.advance(WORKERS_TICK_MS)
    expect(session.seen.workersStored.written).toHaveLength(written)
    await session.clock.set(NEXT_STATUS_SCAN + 300)
    expect(lastStored(session), WRITE_UNDONE).toEqual(STORED_BY_BOTH_PROCESSES)
  })

  test('a sync keeps its own agents, takes the store\'s copy of every other, and writes back a copy the store no longer holds', () => {
    const loaded = overlayOf({ schema: 1, agents: { ...STORED_BY_BOTH_PROCESSES.agents, [REVIEWER_B2.agentId]: boundAt(REVIEWER_B2, JOIN_START, OTHER_SESSION) } })
    expect(loaded).toBeDefined()
    if (!loaded) return
    const startAt = NOW + MINUTE
    const overlay = new WorkerOverlay()
    overlay.adopt(loaded, startAt, SID)
    overlay.noteToolCall(PROCESS_A_WORKER.agentId, 'Read', { file_path: `${ROOT}/src/a.ts` }, startAt + SECOND)
    const storedNow = { schema: 1, agents: { ...STORED_BY_BOTH_PROCESSES.agents, [PROCESS_B_WORKER.agentId]: endedInProcessB(startAt) } }
    expect([PROCESS_A_WORKER, PROCESS_B_WORKER, REVIEWER_B2].map(worker => overlay.isObserved(worker.agentId))).toEqual([true, false, false])
    const sync = overlay.syncWith(storedNow, SID, startAt + 2 * SECOND)
    expect(sync).toMatchObject({ isWriteNeeded: true, isRefreshed: true })
    expect(sync.value).toEqual({
      schema: 1,
      agents: {
        [PROCESS_A_WORKER.agentId]: { ...boundAt(PROCESS_A_WORKER, JOIN_START), lastActiveAt: startAt + SECOND, previews: ['Read a.ts', 'bind'] },
        [PROCESS_B_WORKER.agentId]: endedInProcessB(startAt),
        [REVIEWER_B2.agentId]: boundAt(REVIEWER_B2, JOIN_START, OTHER_SESSION),
      },
    })
    expect(overlay.agent(PROCESS_B_WORKER.agentId), 'the other process\'s worker stayed as loaded').toMatchObject({ ended: { reason: 'answer' } })
    expect(overlay.syncWith({ ...storedNow, schema: 2 }, SID, startAt + 2 * SECOND).value).toEqual(sync.value)
  })

  test('a sync never takes an older copy of its own agent, and takes a newer one stored under its session, as a write before a reload', () => {
    const overlay = new WorkerOverlay()
    noteAnsweredBind(overlay, PROCESS_A_WORKER, JOIN_START)
    overlay.noteToolCall(PROCESS_A_WORKER.agentId, 'Read', { file_path: `${ROOT}/src/a.ts` }, JOIN_START + SECOND)
    const written = overlay.syncWith(undefined, SID, JOIN_START + SECOND)
    overlay.markStored(written.revision)
    const older = { schema: 1, agents: { ...STORED_BY_PROCESS_A.agents, ...STORED_BY_PROCESS_B.agents } }
    const keeping = overlay.syncWith(older, SID, JOIN_START + 2 * SECOND)
    expect(overlay.agent(PROCESS_A_WORKER.agentId)?.previews).toEqual(['Read a.ts', 'bind'])
    expect(keeping.isWriteNeeded, WRITE_UNDONE).toBe(true)
    expect(keeping.value.agents[PROCESS_A_WORKER.agentId]).toEqual(written.value.agents[PROCESS_A_WORKER.agentId])
    overlay.markStored(keeping.revision)

    const newer: StoredWorker = { ...boundAt(PROCESS_A_WORKER, JOIN_START), lastActiveAt: JOIN_START + 3 * SECOND, previews: ['Bash npx', 'Read a.ts', 'bind'] }
    const retryBound = boundAt(PROCESS_A_RETRY, JOIN_START + 3 * SECOND)
    const taking = overlay.syncWith({ schema: 1, agents: { ...keeping.value.agents, [PROCESS_A_WORKER.agentId]: newer, [PROCESS_A_RETRY.agentId]: retryBound } }, SID, JOIN_START + 4 * SECOND)
    expect(taking).toMatchObject({ isWriteNeeded: false, isRefreshed: true })
    expect(overlay.agent(PROCESS_A_WORKER.agentId)?.previews).toEqual(['Bash npx', 'Read a.ts', 'bind'])
    expect(overlay.isObserved(PROCESS_A_RETRY.agentId)).toBe(true)
    expect(overlay.attempts(A1.requestId).map(attempt => [attempt.agentId, attempt.attempt])).toEqual([[PROCESS_A_WORKER.agentId, 1], [PROCESS_A_RETRY.agentId, 2]])
  })
})

/** One session of the profile in a pure sync: its overlay and its id. */
type SyncingSession = { overlay: WorkerOverlay; sessionId: string }

/** `session` syncs with the store holding `stored` at `now`, writing when the sync needs it; returns what the store then holds. */
function storeAfterSync(stored: unknown, session: SyncingSession, now: number): unknown {
  const sync = session.overlay.syncWith(stored, session.sessionId, now)
  if (!sync.isWriteNeeded) return stored
  session.overlay.markStored(sync.revision)
  return sync.value
}

const previewsIn = (stored: unknown, agentId: string): unknown => overlayOf(stored)?.agent(agentId)?.previews

describe('two sessions writing alternately', () => {
  const first: Worker = PROCESS_A_WORKER
  const second: Worker = PROCESS_B_WORKER
  /** Whether `session` marks each attempt at `request` of run `runId` stale at `at`. */
  const staleOf = (session: SyncingSession, runId: string, request: Request, at: number): Array<boolean | undefined> =>
    session.overlay.runWorkers(runId, new Set([request.requestId]), at).attempts(request.requestId).map(attempt => attempt.isStale)

  /** Each session binds its worker, then each worker runs a call, the sessions syncing in turn a second apart. */
  function alternateWrites(): { a: SyncingSession; b: SyncingSession; stored: unknown } {
    const a: SyncingSession = { overlay: new WorkerOverlay(), sessionId: SID }
    const b: SyncingSession = { overlay: new WorkerOverlay(), sessionId: OTHER_SESSION }
    noteAnsweredBind(a.overlay, first, JOIN_START)
    let stored = storeAfterSync(undefined, a, JOIN_START)
    noteAnsweredBind(b.overlay, second, JOIN_START + SECOND)
    stored = storeAfterSync(stored, b, JOIN_START + SECOND)
    a.overlay.noteToolCall(first.agentId, 'Read', { file_path: `${ROOT}/src/a.ts` }, JOIN_START + 2 * SECOND)
    stored = storeAfterSync(stored, a, JOIN_START + 2 * SECOND)
    b.overlay.noteToolCall(second.agentId, 'Bash', { command: 'npx vitest run' }, JOIN_START + 3 * SECOND)
    stored = storeAfterSync(stored, b, JOIN_START + 3 * SECOND)
    return { a, b, stored }
  }

  test('both keep their agents, and each takes in the other\'s newer copy at its next write', () => {
    const { a, b, stored } = alternateWrites()
    expect(previewsIn(stored, first.agentId)).toEqual(['Read a.ts', 'bind'])
    expect(previewsIn(stored, second.agentId)).toEqual(['Bash npx', 'bind'])
    expect(b.overlay.agent(first.agentId)?.previews, 'the second session never took in the first one\'s newer copy').toEqual(['Read a.ts', 'bind'])
    expect(a.overlay.agent(second.agentId)?.previews).toEqual(['bind'])
    a.overlay.noteToolCall(first.agentId, 'Edit', { file_path: `${ROOT}/src/b.ts` }, JOIN_START + 4 * SECOND)
    const next = storeAfterSync(stored, a, JOIN_START + 4 * SECOND)
    expect(a.overlay.agent(second.agentId)?.previews, 'the first session never took in the second one\'s newer copy').toEqual(['Bash npx', 'bind'])
    expect(overlayOf(next)?.agent(second.agentId)).toMatchObject({ previews: ['Bash npx', 'bind'], sessionId: OTHER_SESSION })
    expect(overlayOf(next)?.agent(first.agentId)).toMatchObject({ previews: ['Edit b.ts', 'Read a.ts', 'bind'], sessionId: SID })
  })

  test('neither marks the other\'s worker stale before five quiet minutes, both do from then on, and neither marks its own', () => {
    const { a, b, stored } = alternateWrites()
    storeAfterSync(stored, a, JOIN_START + 4 * SECOND)
    const firstQuietAt = JOIN_START + 2 * SECOND + QUIET_FROM_MS
    const secondQuietAt = JOIN_START + 3 * SECOND + QUIET_FROM_MS
    expect(staleOf(a, RUN_B, B1, secondQuietAt - 1)).toEqual([undefined])
    expect(staleOf(b, RUN_A, A1, firstQuietAt - 1)).toEqual([undefined])
    expect(staleOf(a, RUN_B, B1, secondQuietAt), 'the first session draws the second one\'s quiet worker running').toEqual([true])
    expect(staleOf(b, RUN_A, A1, firstQuietAt), 'the second session draws the first one\'s quiet worker running').toEqual([true])
    expect(staleOf(a, RUN_A, A1, secondQuietAt + HOUR)).toEqual([undefined])
    expect(staleOf(b, RUN_B, B1, secondQuietAt + HOUR)).toEqual([undefined])
  })
})

/** The four requests the burst's workers bind, running at stages 1 to 4 of BURST_RUN. */
const BURST_REQUEST_IDS = ['1', '2', '3', '4'].map(requestId)

/** 'run running' with BURST_REQUEST_IDS running too, so the Workers tab draws each one's newest preview. */
function burstRun(): LoadedRun {
  let run = SYNTHETIC_VARIANTS['run running']()
  for (const [index, id] of BURST_REQUEST_IDS.entries()) {
    run = withRequest(run, id, { stage: String(index + 1), role: 'implementer', model: 'opus', effort: 'high' }, 'running', 10 * MINUTE)
  }
  return run
}

const BURST_RUN = burstRun()
const burstRequestOf = (id: string): Request => ({ runDir: BURST_RUN.runDir, runId: BURST_RUN.id, requestId: id, path: `${BURST_RUN.runDir}/requests/${id}.json` })

/** Eight workers, each spawned and bound to one of the burst's four requests. */
const BURST_WORKERS: Worker[] = Array.from({ length: 8 }, (_, index) => ({
  agentId: agentIdOf(10 + index), kind: 'implementer', label: `${index + 1}: implementer`, request: burstRequestOf(BURST_REQUEST_IDS[index % 4] ?? requestId('1')),
}))
const BURST_CALLS = 1_000
/** Long enough for the deck to read every request file of the burst's run. */
const BURST_SETTLE_MS = 150 * SECOND
/** The burst runs from just after the rescan 155 s into the session to before the one at 160 s, so only the workers tick fires within it. */
const BURST_FROM = BURST_RUN.now + 155 * SECOND + 50
const BURST_STEP_MS = 4
/** The workers ticks within the burst: 156, 157, 158 and 159 s into the session. */
const BURST_TICKS = 4
/** A main-loop turn ends once in this many calls of the longer burst, each asking for a rescan 400 ms later. */
const TURN_EVERY_CALLS = 250
/** The Workers tab at this width draws each running request's newest preview under its row. */
const BURST_DECK = DECK_SIZES['dock 71']

/** The burst's `index`th call: mostly the workers', every tenth the main loop's and every tenth an unknown agent's. */
function burstCall(index: number): ToolCallInput {
  const id = `toolu_burst_${index}`
  if (index % 10 === 9) return readOf(undefined, `${ROOT}/plan.yaml`, id)
  if (index % 10 === 8) return bashOf(agentIdOf(99), 'npm test', id)
  const worker = BURST_WORKERS[index % BURST_WORKERS.length] ?? IMPLEMENTER_A1
  return index % 2 === 0 ? bashOf(worker.agentId, 'npx vitest run', id) : readOf(worker.agentId, `${ROOT}/src/file-${index}.ts`, id)
}

/** The calls of the burst the overlay records: the workers' own. */
const RECORDED_BURST_CALLS = Array.from({ length: BURST_CALLS }, (_, index) => index).filter(index => index % 10 < 8).length

/** Each redraw the module asked for, at the time it asked. */
type Redraws = { count: number; times: number[] }

/** Every engine call the world records besides the clock: logs, store, files, statuses, toasts and redraws. */
const otherCalls = (session: Session, redraws: Redraws): number => session.seen.logs.length + session.seen.workersStored.reads
  + session.seen.workersStored.written.length + session.seen.stored.reads + session.seen.stored.written.length + session.seen.reads.length
  + session.seen.lists.length + session.seen.writes.length + session.seen.statuses.length + session.seen.toasts.length + redraws.count

type BurstCost = { clockReadsInCalls: number; otherCallsInCalls: number; clockReadsBetweenCalls: number; redrawTimes: number[]; storeWrites: number }

/** Runs the burst, counting what the module calls inside the calls and, between them, the clock reads, redraws and store writes. */
async function burst(session: Session, redraws: Redraws): Promise<BurstCost> {
  await session.clock.set(BURST_FROM)
  const cost: BurstCost = { clockReadsInCalls: 0, otherCallsInCalls: 0, clockReadsBetweenCalls: 0, redrawTimes: [], storeWrites: 0 }
  const [redrawsBefore, writesBefore] = [redraws.times.length, session.seen.workersStored.written.length]
  for (let index = 0; index < BURST_CALLS; index += 1) {
    const [clockBefore, otherBefore] = [session.seen.clockReads, otherCalls(session, redraws)]
    await session.$.tool.call(burstCall(index))
    cost.clockReadsInCalls += session.seen.clockReads - clockBefore
    cost.otherCallsInCalls += otherCalls(session, redraws) - otherBefore
    const clockBetween = session.seen.clockReads
    await session.clock.advance(BURST_STEP_MS)
    cost.clockReadsBetweenCalls += session.seen.clockReads - clockBetween
  }
  cost.redrawTimes = redraws.times.slice(redrawsBefore)
  cost.storeWrites = session.seen.workersStored.written.length - writesBefore
  return cost
}

/** What the spawns and binds of the burst's workers called: clock reads, and every other engine call the world records. */
type JoinCost = { clockReads: number; otherCalls: number }

/** Opens the deck on the Workers tab and draws it at BURST_DECK, the size every later redraw is measured at. */
async function showWorkersTab($: Engine): Promise<void> {
  await $.command.run({ command: 'downbeat-deck', args: '', ...COMPOSER })
  const ui = await mountDeck($, BURST_DECK)
  await ui.press({ key: 'tab-workers' })
  await ui.unmount()
}

/**
 * A session over BURST_RUN, settled, its Workers tab shown or no pane open, whose eight workers spawned and bound;
 * counts every redraw with its time, and what the joins called.
 */
async function burstSession($: Engine, on: On, isPaneShown: boolean): Promise<{ session: Session; redraws: Redraws; joinCost: JoinCost }> {
  const redraws: Redraws = { count: 0, times: [] }
  const clock: { current?: MockClock } = {}
  on('ui.invalidate', ($, e, next) => (redraws.count += 1, redraws.times.push(clock.current?.now() ?? Number.NaN), next(e)))
  const options: WorldOptions = {}
  const session: Session = { ...world(on, BURST_RUN.files, options), $, options }
  clock.current = session.clock
  await session.clock.set(BURST_RUN.now)
  await start($, session.clock)
  if (isPaneShown) await showWorkersTab($)
  await session.clock.advance(BURST_SETTLE_MS)
  const [clockBefore, otherBefore] = [session.seen.clockReads, otherCalls(session, redraws)]
  for (const [index, worker] of BURST_WORKERS.entries()) {
    await spawnWorker(session, worker, index + 1)
    await $.tool.call(bindOf(worker))
  }
  const joinCost = { clockReads: session.seen.clockReads - clockBefore, otherCalls: otherCalls(session, redraws) - otherBefore }
  return { session, redraws, joinCost }
}

/** The gaps between consecutive times. */
const gapsOf = (times: readonly number[]): number[] => times.slice(1).map((time, index) => time - (times[index] ?? time))

describe('cost', () => {
  test('reads the clock once for each spawn and each bind it joins, and calls nothing else then, its debug lines waiting for the tick', async ($, on) => {
    const { session, joinCost } = await burstSession($, on, true)
    expect(joinCost).toEqual({ clockReads: 2 * BURST_WORKERS.length, otherCalls: 0 })
    await session.clock.advance(SECOND)
    expect(workerLines(session)).toHaveLength(2 * BURST_WORKERS.length)
  })

  test('a burst of 1000 calls of 8 workers over the shown Workers tab reads the clock once per worker call, calls nothing else, and redraws at most once a second', async ($, on) => {
    const { session, redraws } = await burstSession($, on, true)
    const cost = await burst(session, redraws)
    expect(cost.clockReadsInCalls).toBe(RECORDED_BURST_CALLS)
    expect(cost.otherCallsInCalls).toBe(0)
    expect(cost.clockReadsBetweenCalls, 'one clock read for each tick\'s redraw and one for each tick\'s store sync').toBe(2 * BURST_TICKS)
    expect(cost.redrawTimes.length, 'the overlay\'s changes were never drawn').toBeGreaterThan(0)
    expect(cost.redrawTimes.length).toBeLessThanOrEqual(BURST_TICKS)
    expect(gapsOf(cost.redrawTimes).filter(gap => gap < WORKERS_TICK_MS), `redraws at ${cost.redrawTimes.join(', ')}`).toEqual([])
    expect(cost.storeWrites).toBe(BURST_TICKS)
  })

  test('a burst twice as long, across a rescan and with main-loop turns ending in it, still redraws at most once a second', async ($, on) => {
    const { session, redraws } = await burstSession($, on, true)
    await session.clock.set(BURST_FROM)
    const redrawsBefore = redraws.times.length
    for (let index = 0; index < 2 * BURST_CALLS; index += 1) {
      await $.tool.call(burstCall(index))
      if (index % TURN_EVERY_CALLS === TURN_EVERY_CALLS / 2) await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: `turn-${index}`, reason: 'answer' })
      await session.clock.advance(BURST_STEP_MS)
    }
    const redrawTimes = redraws.times.slice(redrawsBefore)
    expect(redrawTimes.length, 'the overlay\'s changes were never drawn').toBeGreaterThan(BURST_TICKS)
    expect(gapsOf(redrawTimes).filter(gap => gap < WORKERS_TICK_MS), `redraws at ${redrawTimes.join(', ')}`).toEqual([])
  })

  test('the same burst asks for no redraw while no pane is open, and still stores the overlay at most once a second', async ($, on) => {
    const { session, redraws } = await burstSession($, on, false)
    const cost = await burst(session, redraws)
    expect(cost.clockReadsInCalls).toBe(RECORDED_BURST_CALLS)
    expect(cost.otherCallsInCalls).toBe(0)
    expect(cost.clockReadsBetweenCalls, 'one clock read for each tick\'s store sync').toBe(BURST_TICKS)
    expect(cost.redrawTimes).toEqual([])
    expect(cost.storeWrites).toBe(BURST_TICKS)
  })
})

/** The first request of BURST_RUN, planned for opus, which a worker spawned on sonnet serves. */
const OPUS_REQUEST = burstRequestOf(BURST_REQUEST_IDS[0] ?? requestId('1'))
const SONNET_WORKER: Worker = { agentId: agentIdOf(60), kind: 'implementer', label: '1: implementer', request: OPUS_REQUEST }
const SONNET_MODEL = 'claude-sonnet-4-5'
const OFF_PLAN_FLAG = 'spawned sonnet ≠ opus'
/** What a session stores of SONNET_WORKER spawned on SONNET_MODEL at `at` and bound a second later. */
const storedSonnetWorker = (at: number): StoredWorker => ({
  requestId: OPUS_REQUEST.requestId, runDir: OPUS_REQUEST.runDir, label: SONNET_WORKER.label, spawnedAt: at, spawnModel: SONNET_MODEL, boundAt: at + SECOND,
  lastActiveAt: at + SECOND, previews: ['bind'], sessionId: SID,
})

/** A session over BURST_RUN started at its time, its store holding `store`. */
async function modelSession($: Engine, on: On, store: Record<string, unknown> = {}): Promise<Session> {
  const options: WorldOptions = { store }
  const session: Session = { ...world(on, BURST_RUN.files, options), $, options }
  await session.clock.set(BURST_RUN.now)
  await start($, session.clock)
  return session
}

/** The Workers tab's rows that draw a model-off-plan flag, once the deck opened on that tab read the run, at `size`. */
async function offPlanRows(session: Session, size = DECK_SIZES['dock 71']): Promise<string[]> {
  await showWorkersTab(session.$)
  await session.clock.advance(BURST_SETTLE_MS)
  const ui = await mountDeck(session.$, size)
  const rows = drawnRows(await ui.drawn())
  await ui.unmount()
  return rows.filter(row => row.includes('≠'))
}

describe('the spawn model', () => {
  test('flags the row of an opus request whose worker spawned on sonnet, and stores the model the spawn was answered with', async ($, on) => {
    const session = await modelSession($, on)
    session.workers.queuedSpawns.push({ model: SONNET_MODEL, agentId: SONNET_WORKER.agentId })
    await $.agent.spawn(workflowSpawnOf(SONNET_WORKER, 1))
    await $.tool.call(bindOf(SONNET_WORKER))
    const rows = await offPlanRows(session)
    expect(rows).toEqual([expect.stringMatching(/^│ ◐ implementer r0 .* spawned sonnet ≠ opus/)])
    expect(lastStoredAgents(session)[SONNET_WORKER.agentId]).toMatchObject({ spawnModel: SONNET_MODEL })
  })

  test('keeps the flag after a reload from the store that held the worker', async ($, on) => {
    const session = await modelSession($, on, { workers: { schema: 1, agents: { [SONNET_WORKER.agentId]: storedSonnetWorker(BURST_RUN.now - MINUTE) } } })
    expect(await offPlanRows(session)).toEqual([expect.stringContaining(OFF_PLAN_FLAG)])
  })

  test('keeps the flag after a reload whose first bind of the worker lands before the store is taken in', async ($, on) => {
    let release = () => {}
    let reached = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    const isReached = new Promise<void>(resolve => { reached = resolve })
    let isHolding = true
    on('store.get', { key: WORKERS_STORE_KEY }, async ($, e, next) => {
      if (isHolding) {
        isHolding = false
        reached()
        await held
      }
      return next(e)
    })
    const store = { workers: { schema: 1, agents: { [SONNET_WORKER.agentId]: storedSonnetWorker(BURST_RUN.now - MINUTE) } } }
    const options: WorldOptions = { store }
    const session: Session = { ...world(on, BURST_RUN.files, options), $, options }
    await session.clock.set(BURST_RUN.now)
    const started = start($, session.clock)
    await isReached
    await $.tool.call(bindOf(SONNET_WORKER))
    release()
    await started
    expect(await offPlanRows(session)).toEqual([expect.stringContaining(OFF_PLAN_FLAG)])
    expect(workerLines(session)).toEqual([boundLine(SONNET_WORKER, 1, 'bind', OPUS_REQUEST)])
    expect(lastStoredAgents(session)[SONNET_WORKER.agentId]).toMatchObject({ spawnModel: SONNET_MODEL })
  })

  test('parses a stored worker without a spawn model, or with one that is no string, as an agent with none, in schema 1', () => {
    const { spawnModel, ...withoutModel } = storedSonnetWorker(NOW)
    expect(spawnModel).toBe(SONNET_MODEL)
    const overlay = overlayOf({ schema: 1, agents: { [agentIdOf(61)]: withoutModel, [agentIdOf(62)]: { ...withoutModel, spawnModel: 7 }, [agentIdOf(63)]: storedSonnetWorker(NOW) } })
    expect(overlay?.agents().map(agent => [agent.agentId, agent.spawnModel])).toEqual([[agentIdOf(61), undefined], [agentIdOf(62), undefined], [agentIdOf(63), SONNET_MODEL]])
    expect(overlay?.syncWith(undefined, SID, NOW).value).toMatchObject({ schema: 1, agents: { [agentIdOf(63)]: { spawnModel: SONNET_MODEL } } })
    expect(overlay?.syncWith(undefined, SID, NOW).value.agents[agentIdOf(61)]).toEqual(withoutModel)
  })

  test('keeps a spawn model made safe to draw and cut as other kept texts are, and none for an empty one', () => {
    const spawn = downbeatSpawn(workflowSpawnOf(SONNET_WORKER, 1))
    const overlay = new WorkerOverlay()
    if (spawn) {
      overlay.noteSpawn(spawn, { agentId: agentIdOf(64), model: '\u001b[31mclaude-sonnet-4-5\u202e' }, NOW)
      overlay.noteSpawn(spawn, { agentId: agentIdOf(65), model: '' }, NOW)
    }
    expect(overlay.agent(agentIdOf(64))?.spawnModel).toBe(SONNET_MODEL)
    expect(overlay.agent(agentIdOf(65))).toBeDefined()
    expect(overlay.agent(agentIdOf(65))?.spawnModel).toBeUndefined()
  })
})
