// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The checkpoint mod shares the hooks module with
// the deck: whatever the deck meets (a call that throws or is refused, a malformed journal, a drawing that throws, its
// option off, a toast that fails, a notification refused or not sent, a store that rejects, a worker record that throws,
// any value of the folds option), the checkpoint still writes its heartbeat, serves a compaction request and enriches a
// manual /compact, the deck's hooks catch the fault where it happens and pass their events on, and every worker spawn
// and tool call reaches the hooks beneath as it came. The module hooks only the events and calls only the engine nouns
// the allowlists name.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine, TestOptions } from 'claude-code/testing'
import type { AgentSpawnInput, CommandRunResult, On, PluginRegisterUses, ToolCallInput } from 'claude-code'
import {
  BOUND_RUN_DIR, CHECKPOINT_BINDING, CHECKPOINT_HEARTBEAT, CHECKPOINT_PROFILE, NOW, PLUGIN_ROOT, RESUME_PROMPT, ROOT, RUN_STATE, SID, TRANSCRIPT,
  checkpointTurn, checkpointWorld, isoTime, requestOutcome, startCheckpointSession, type CheckpointWorld, type DeckFaults,
} from './kit/world.ts'
import { drawnRows } from './kit/render.ts'

const SECOND = 1_000
const MIN = 60_000
const PANE_ID = 'downbeat-deck'
const REQUEST_ID = 'a'.repeat(32)
const COMPOSER = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } }
const PANE_PROPS = { title: 'Downbeat', isFocused: false, bodyColumns: 76, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 30 }, view: {} }
const PANE = { plugin: 'downbeat', surface: 'terminal' as const, component: 'Pane' as const, requestId: PANE_ID, props: PANE_PROPS }
const CLAIM_FILE = `${CHECKPOINT_PROFILE}/downbeat-deck/downbeat.json`
const RUN_LINE = /^downbeat demo-plan: /
/** What Claude Code's own pane component, beneath every plugin's render hook, draws in these tests. */
const ENGINE_PANE = 'the engine draws its own pane'

const PLAN = [
  'downbeat: 2', 'name: demo-plan', 'stages:',
  "  - id: '1'", '    title: First stage', '    dependsOn: []', '    files: [a.ts]', '',
].join('\n')

/** The bound run's journal: one implementer in flight, its parts replaced by `over`. */
function journal(over: { stages?: unknown; receipts?: unknown[] } = {}): string {
  return JSON.stringify({
    version: 2, storage: 'runs', id: 'demo-plan-0123456789ab', repository: ROOT, planPath: `${ROOT}/plan.yaml`, planHash: 'h1', parentBranch: 'main',
    parentHead: '0'.repeat(40), branch: 'downbeat/demo-plan-0123456789ab', worktree: `${ROOT}/.worktrees/downbeat/demo-plan-0123456789ab/plan`,
    status: 'running', numberedStages: true, concurrency: 1, active: { '1': 'implementer' },
    stages: over.stages ?? {
      '1': {
        worktree: `${ROOT}/.worktrees/downbeat/demo-plan-0123456789ab/stage-01-1`, branch: 'downbeat/demo-plan-0123456789ab-01-1', base: '0'.repeat(40),
        status: 'running', implementationDone: false, checksPassed: false, requestId: REQUEST_ID,
        review: { rounds: 0, open: [], notes: [], reviewers: ['correctness'], status: 'review', reason: '' },
      },
    },
    receipts: over.receipts ?? [],
  })
}

/** The session bound to a live run of BOUND_RUN_DIR with one implementer in flight. */
function liveRunFiles(): Record<string, string> {
  return {
    [`${ROOT}/.git/HEAD`]: 'ref: refs/heads/main\n',
    [CHECKPOINT_BINDING]: JSON.stringify({ runDir: BOUND_RUN_DIR, pluginRoot: PLUGIN_ROOT, at: isoTime(NOW - 3_600_000) }),
    [`${BOUND_RUN_DIR}/run.json`]: journal(),
    [`${BOUND_RUN_DIR}/plan.yaml`]: PLAN,
    [`${BOUND_RUN_DIR}/requests/${REQUEST_ID}.json`]: JSON.stringify({ id: REQUEST_ID, dispatch: { role: 'implementer', controller: { stage: '1', round: 0 } } }),
    [`${BOUND_RUN_DIR}/requests/${REQUEST_ID}.json.started`]: String(NOW - 2 * MIN),
  }
}

const WORKER_ID = 'a0123456789abcdef'
const WORKER_TOOL = 'mcp__downbeat_worker_0123456789ab_v2_implementer__bind'
const REQUEST_PATH = `${BOUND_RUN_DIR}/requests/${REQUEST_ID}.json`
const WORKER_SPAWN: AgentSpawnInput = {
  tool_use_id: 'toolu_workflow', prompt: `Bind request ${REQUEST_PATH} with your scoped MCP bind tool; its instructions are your assigned task.`,
  description: '1: implementer', subagentType: 'downbeat-worker-0123456789ab-implementer-v2', provider: { plugin: 'user', tier: 'user' },
  parentModel: 'claude-opus-4-1', background: true, fork: false, workflow: { runId: 'wf_0123', agentIndex: 1 },
}
const WORKER_STARTED = { model: 'claude-opus-4-1', agentId: WORKER_ID }
/** The worker's bind and a Bash call, then a call of the main loop. */
const WORKER_CALLS: ToolCallInput[] = [
  { tool: WORKER_TOOL, requestPath: REQUEST_PATH, tool_use_id: 'toolu_bind', agentId: WORKER_ID },
  { tool: 'Bash', command: 'npx vitest run', tool_use_id: 'toolu_bash', agentId: WORKER_ID },
  { tool: 'Read', file_path: `${ROOT}/plan.yaml`, tool_use_id: 'toolu_main' },
]
const BOUND_LINE = `downbeat worker ${WORKER_ID} bound ${REQUEST_ID} attempt 1 via bind`
/** The store holding the worker as bound a minute before the session started. */
const STORED_WORKER = {
  workers: { schema: 1, agents: { [WORKER_ID]: { requestId: REQUEST_ID, runDir: BOUND_RUN_DIR, boundAt: NOW - MIN, lastActiveAt: NOW - MIN, previews: ['bind'] } } },
}

/** What reached the bottom of the chain for the worker's events, and what the plugin answered for each. */
type WorkersOutcome = { spawned: unknown; called: unknown[]; ended: unknown }

/** What the deck did beside the checkpoint: the command answers, what the pane drew, the worker events, and the world beneath. */
type DeckOutcome = { orchestrate: CommandRunResult; progress: CommandRunResult; drawn: string[]; workers: WorkersOutcome; world: CheckpointWorld }

type DeckFault = {
  name: string
  options?: TestOptions
  files?: Record<string, string>
  /** What the plugin's store holds at the start. */
  store?: Record<string, unknown>
  inject?: (world: CheckpointWorld, on: On) => void
  /** Faults set only while the worker's events run, so the checkpoint's own calls never meet them. */
  duringWorkers?: Pick<DeckFaults, 'clockTime'>
  /** Where the deck caught the fault, and that the rest of its work went on. */
  expectDeck: (outcome: DeckOutcome) => void
}

const loggedFailure = (part: string, message: string) => expect.stringMatching(new RegExp(`^${part} failed: .*${message}`))

/** The bound run's journal with its one stage blocked in review. */
const blockedJournal = () => journal({
  stages: {
    '1': {
      worktree: `${ROOT}/.worktrees/downbeat/demo-plan-0123456789ab/stage-01-1`, branch: 'downbeat/demo-plan-0123456789ab-01-1', base: '0'.repeat(40),
      status: 'blocked', implementationDone: true, checksPassed: true, error: 'Check "Kit" failed',
      review: { rounds: 1, open: [], notes: [], reviewers: ['correctness'], status: 'blocked', reason: '' },
    },
  },
})

/** The notification of the bound run's blocked stage: its toast without the check's error. */
const BLOCKED_NOTICE = 'demo-plan: stage 1 blocked in review round 1. /downbeat-deck shows why'

/** The session saw nothing needing attention before this module loaded, so a blocked stage is news. */
const SEEN_NOTHING = { attention: { schema: 1, sessions: { [SID]: { at: isoTime(NOW), seen: [] } } } }

const DECK_FAULTS: DeckFault[] = [
  {
    name: '$.command.list() throwing at session start',
    inject: world => { world.faults.commandList = 'the command list is unavailable' },
    expectDeck: ({ world, orchestrate, progress }) => {
      expect(world.logs).toContainEqual(expect.stringMatching(/^command registration failed: /))
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
      expect(world.files[CLAIM_FILE]).toBeDefined()
      expect(orchestrate.text).toBe('ran /orchestrate')
      expect(progress.text).toBe('ran /downbeat-deck')
      expect(world.opened).toEqual([PANE_ID])
    },
  },
  {
    name: 'every listing of a run directory throwing',
    inject: world => { world.faults.listing = { path: /\/\.downbeat\/runs(\/|$)/, message: 'EIO: i/o error' } },
    expectDeck: ({ world, drawn }) => {
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
      expect(world.keyboard.focusedId).toBe(PANE_ID)
      expect(drawn).toContain('No active Downbeat runs.')
      expect(drawn).toContainEqual(expect.stringMatching(/^! demo-plan-0123456789ab: /))
    },
  },
  {
    name: '$.ui.panes() and $.ui.open() refused',
    inject: world => {
      world.faults.panes = 'the pane list is unavailable'
      world.faults.open = 'no room for a pane'
    },
    expectDeck: ({ world, orchestrate, progress }) => {
      expect(orchestrate.text).toBe('ran /orchestrate')
      expect(world.logs).toContainEqual(loggedFailure('deck open', 'no room for a pane'))
      expect(progress.text).toMatch(/^Downbeat deck could not do that: .*no room for a pane/)
      expect(world.opened).toEqual([])
      expect(world.keyboard.focusedId).toBeUndefined()
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
    },
  },
  {
    name: 'a run.json whose stages are no object',
    files: { [`${BOUND_RUN_DIR}/run.json`]: journal({ stages: 'not an object' }) },
    expectDeck: ({ world, drawn }) => {
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
      expect(drawn).toContain('No active Downbeat runs.')
    },
  },
  {
    name: 'a run.json with a receipt whose result is a string',
    files: { [`${BOUND_RUN_DIR}/run.json`]: journal({ receipts: [{ stage: '1', role: 'implementer', round: 0, result: 'done', session: 's', costUsd: null, usage: {}, durationMs: 1, treeHash: 't' }] }) },
    expectDeck: ({ world, drawn }) => {
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
      expect(drawn[0]).toMatch(/^DOWNBEAT {2}demo-plan /)
    },
  },
  {
    name: 'a deck drawing that throws',
    inject: (world, on) => {
      on('ui.resolve', async ($, e, next) => ({ ...(await next(e)), Box: () => { throw new Error('the box element failed') } }))
    },
    expectDeck: ({ world, drawn }) => {
      expect(drawn).toEqual(['Downbeat deck could not be drawn: the box element failed. /downbeat-deck text still works.'])
      expect(world.logs).toContainEqual(loggedFailure('deck drawing', 'the box element failed'))
    },
  },
  {
    name: 'every write of the claim file rejected',
    inject: world => { world.faults.writing = { path: /\/downbeat-deck\//, message: 'EACCES: permission denied' } },
    expectDeck: ({ world }) => {
      expect(world.logs).toContainEqual(loggedFailure('claim', 'EACCES: permission denied'))
      expect(world.files[CLAIM_FILE]).toBeUndefined()
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
    },
  },
  {
    name: 'every list of the claim directory failing',
    inject: world => { world.faults.listing = { path: /\/downbeat-deck$/, message: 'EIO: i/o error' } },
    expectDeck: ({ world }) => {
      expect(world.files[CLAIM_FILE]).toBeDefined()
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
    },
  },
  {
    name: '$.ui.toast failing, which the engine drops and reports itself',
    files: { [`${BOUND_RUN_DIR}/run.json`]: blockedJournal() },
    store: SEEN_NOTHING,
    inject: world => { world.faults.toast = 'the toast stack is unavailable' },
    expectDeck: ({ world }) => {
      expect(world.toasts).toEqual([])
      expect(world.stored.written.at(-1)).toMatchObject({ sessions: { [SID]: { seen: ['demo-plan-0123456789ab:stage:1:blocked'] } } })
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
    },
  },
  {
    name: '$.ui.notify refused by a hook',
    files: { [`${BOUND_RUN_DIR}/run.json`]: blockedJournal() },
    store: SEEN_NOTHING,
    inject: world => { world.faults.notify = { deny: 'notifications are refused here' } },
    expectDeck: ({ world }) => {
      expect(world.notifications).toEqual([{ text: BLOCKED_NOTICE, title: 'downbeat' }])
      expect(world.logs).toContainEqual(loggedFailure('attention notification', 'notifications are refused here'))
      expect(world.toasts).toEqual([expect.objectContaining({ text: expect.stringMatching(/^demo-plan: stage 1 blocked/) })])
      expect(world.stored.written.at(-1)).toMatchObject({ sessions: { [SID]: { seen: ['demo-plan-0123456789ab:stage:1:blocked'] } } })
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
    },
  },
  {
    name: '$.ui.notify sent by no channel',
    files: { [`${BOUND_RUN_DIR}/run.json`]: blockedJournal() },
    store: SEEN_NOTHING,
    inject: world => { world.faults.notify = { notSent: 'no-channel' } },
    expectDeck: ({ world }) => {
      expect(world.notifications).toEqual([{ text: BLOCKED_NOTICE, title: 'downbeat' }])
      expect(world.logs).toContainEqual('attention notification not sent: no-channel')
      expect(world.toasts).toEqual([expect.objectContaining({ text: expect.stringMatching(/^demo-plan: stage 1 blocked/) })])
      expect(world.stored.written.at(-1)).toMatchObject({ sessions: { [SID]: { seen: ['demo-plan-0123456789ab:stage:1:blocked'] } } })
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
    },
  },
  {
    name: '$.store.get rejecting',
    files: { [`${BOUND_RUN_DIR}/run.json`]: blockedJournal() },
    store: SEEN_NOTHING,
    inject: world => { world.faults.storeGet = 'the store is unreadable' },
    expectDeck: ({ world }) => {
      expect(world.logs).toContainEqual(loggedFailure('attention load', 'the store is unreadable'))
      expect(world.logs).toContainEqual(loggedFailure('attention store', 'the store is unreadable'))
      expect(world.toasts).toEqual([])
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
    },
  },
  {
    name: '$.store.set rejecting',
    files: { [`${BOUND_RUN_DIR}/run.json`]: blockedJournal() },
    store: SEEN_NOTHING,
    inject: world => { world.faults.storeSet = 'the store is full' },
    expectDeck: ({ world }) => {
      expect(world.logs).toContainEqual(loggedFailure('attention store', 'the store is full'))
      expect(world.toasts).toEqual([expect.objectContaining({ text: expect.stringMatching(/^demo-plan: stage 1 blocked/) })])
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
    },
  },
  {
    name: 'the deck turned off',
    options: { options: { deck: 'off' } },
    store: STORED_WORKER,
    expectDeck: ({ world, orchestrate, progress, drawn }) => {
      expect(orchestrate.text).toBe('ran /orchestrate')
      expect(progress.text).toMatch(/^Downbeat deck is off/)
      expect(drawn).toEqual([ENGINE_PANE])
      expect(world.opened).toEqual([])
      expect(world.files[CLAIM_FILE]).toBeUndefined()
      expect(world.logs.filter(line => line.startsWith('downbeat worker '))).toEqual([])
      expect(world.workersStored).toEqual({ reads: 0, written: [] })
    },
  },
  {
    name: 'every worker record throwing',
    store: STORED_WORKER,
    duringWorkers: { clockTime: Number.NaN },
    expectDeck: ({ world }) => {
      expect(world.logs.filter(line => /^worker (spawn|call|end) failed: /.test(line))).toEqual([
        'worker spawn failed: not a time: NaN', 'worker call failed: not a time: NaN', 'worker call failed: not a time: NaN', 'worker end failed: not a time: NaN',
      ])
      expect(world.logs.filter(line => line.startsWith('downbeat worker '))).toEqual([])
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
    },
  },
  {
    name: 'the workers store refusing every read and write',
    inject: world => {
      world.faults.workersStoreGet = 'the store is unreadable'
      world.faults.workersStoreSet = 'the store is full'
    },
    expectDeck: ({ world }) => {
      expect(world.logs).toContainEqual(loggedFailure('workers load', 'the store is unreadable'))
      expect(world.logs).toContainEqual(loggedFailure('workers store', 'the store is unreadable'))
      expect(world.workersStored.written).toEqual([])
      expect(world.logs).toContainEqual(BOUND_LINE)
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
    },
  },
  {
    name: 'the workers store refusing every write',
    inject: world => {
      world.faults.workersStoreSet = 'the store is full'
    },
    expectDeck: ({ world }) => {
      expect(world.logs).toContainEqual(loggedFailure('workers store', 'the store is full'))
      expect(world.logs).toContainEqual(BOUND_LINE)
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
      expect(world.opened).toEqual([PANE_ID, PANE_ID])
    },
  },
]

/** Claude Code's own component, which answers a pane render no plugin hook draws. */
function drawsEnginePane(on: On): void {
  on('ui.render', { component: 'Pane', requestId: PANE_ID }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return Text({ children: [ENGINE_PANE] })
  })
}

/** The implementer of the bound run spawns, binds, runs a command and ends, and the main loop reads a file. */
async function workersAtWork($: Engine, world: CheckpointWorld, during: DeckFault['duringWorkers']): Promise<WorkersOutcome> {
  world.workers.queuedSpawns.push(WORKER_STARTED)
  world.faults.clockTime = during?.clockTime
  try {
    const spawned = await $.agent.spawn(WORKER_SPAWN)
    const called: unknown[] = []
    for (const call of WORKER_CALLS) called.push(await $.tool.call(call))
    const ended = await $.turn.complete({ answer: 'done', durationMs: 90 * SECOND, isAborted: false, turnId: 'worker-turn', reason: 'answer', agentId: WORKER_ID })
    return { spawned, called, ended }
  } finally {
    world.faults.clockTime = undefined
  }
}

/** The person types /orchestrate and /downbeat-deck, the terminal draws the pane, and a worker of the run works. */
async function deckAtWork($: Engine, world: CheckpointWorld, fault: DeckFault): Promise<DeckOutcome> {
  const orchestrate = await $.command.run({ command: 'orchestrate', args: 'plans/demo.yaml', ...COMPOSER })
  const progress = await $.command.run({ command: 'downbeat-deck', args: '', ...COMPOSER })
  const ui = await $.ui.mount(PANE)
  const workers = await workersAtWork($, world, fault.duringWorkers)
  return { orchestrate, progress, drawn: drawnRows(await ui.drawn()), workers, world }
}

/** Every worker event reached the bottom as it came, and the plugin answered what the bottom answered. */
function expectWorkersPassedOn({ workers, world }: DeckOutcome): void {
  expect(world.workers.spawned).toEqual([WORKER_SPAWN])
  expect(workers.spawned).toEqual(WORKER_STARTED)
  expect(world.workers.toolCalls).toEqual(WORKER_CALLS)
  expect(workers.called).toEqual(WORKER_CALLS.map(call => ({ result: { reached: call } })))
  expect(workers.ended).toEqual({ text: 'done' })
}

describe('checkpoint under deck faults', () => {
  for (const fault of DECK_FAULTS) {
    test(`keeps the heartbeat, compaction serving and /compact enrichment with ${fault.name}`, fault.options ?? {}, async ($, on) => {
      drawsEnginePane(on)
      const world = checkpointWorld(on, { files: { ...liveRunFiles(), ...fault.files }, ...(fault.store ? { store: fault.store } : {}) })
      fault.inject?.(world, on)
      await startCheckpointSession($)
      await world.clock.advance(300)
      const outcome = await deckAtWork($, world, fault)
      await world.clock.advance(30 * SECOND)
      expect(JSON.parse(world.files[CHECKPOINT_HEARTBEAT]!)).toMatchObject({ protocol: 1, plugin: 'downbeat', interactive: true, at: isoTime(NOW + 30 * SECOND) })

      await checkpointTurn($, world)
      expect(world.compactions).toEqual([{ trigger: 'plugin', instructions: RUN_STATE }])
      expect(world.submitted).toEqual([RESUME_PROMPT])
      expect(requestOutcome(world)).toMatchObject({ compacted: true, tokensBefore: 400_000, tokensAfter: 30_000 })

      await $.session.compact({ trigger: 'manual', instructions: 'keep the API naming notes', messages: TRANSCRIPT })
      expect(world.compactions.at(-1)).toEqual({ trigger: 'manual', instructions: `keep the API naming notes\n\n${RUN_STATE}` })
      expectWorkersPassedOn(outcome)
      fault.expectDeck(outcome)
    })
  }
})

/** Every engine call the hooks module may make; adding one is a scope change, never a quiet addition here. */
const ALLOWED_CALLS = [
  'clock.after', 'clock.every', 'clock.now', 'command.list', 'command.register', 'env.get', 'fs.list', 'fs.read', 'fs.stat', 'fs.write',
  'prompt.fill', 'prompt.read', 'prompt.submit', 'session.compact', 'session.id', 'session.root', 'session.usage', 'store.get', 'store.set',
  'ui.close', 'ui.copy', 'ui.invalidate', 'ui.log', 'ui.notify', 'ui.open', 'ui.panes', 'ui.resolve', 'ui.status', 'ui.toast',
]
/** Families that run a process, reach the network, a model or an agent, report telemetry, call tools, change config or drive turns. */
const FORBIDDEN_FAMILY = /^(process|http|mcp|model|agent|telemetry|tool|config|turn)\./
const FORBIDDEN_CALLS = ['command.run', 'env.set', 'session.append', 'session.send', 'session.authorize']

const isForbiddenCall = (call: string): boolean => FORBIDDEN_FAMILY.test(call) || FORBIDDEN_CALLS.includes(call)

/**
 * The worker observers, the module's only agent.* and tool.* events, registered only with the deck enabled: each passes
 * its event on as it came and answers what `next` answered (overlay.test.tsx).
 */
const WORKER_OBSERVERS = ['agent.spawn', 'tool.call']
/**
 * The event patterns the module hooks, in registration order. session.compact is the checkpoint's own hook, which adds
 * the run state to a /compact's instructions; every ui.render hook only draws.
 */
const ALLOWED_EVENTS = [
  'session.start', 'session.end', 'session.measure', 'turn.start', 'turn.complete', 'session.compact', ...WORKER_OBSERVERS, 'command.run',
  'prompt.autocomplete', 'ui.close', 'ui.render',
]
/** Events through which a hook would change what the model reads or sends. */
const MODEL_FACING_EVENTS = ['prompt.submit', 'prompt.compose', 'prompt.section', 'prompt.context', 'session.append', 'session.send', 'turn.step']

const isAgentOrToolEvent = (pattern: string): boolean => pattern.startsWith('agent.') || pattern.startsWith('tool.')

/** What the module's registration says it hooks and calls, read as the kit loads it. */
function registeredUses(on: On): { uses: PluginRegisterUses | undefined } {
  const registered: { uses: PluginRegisterUses | undefined } = { uses: undefined }
  on('plugin.register', ($, e, next) => {
    if (e.name === 'downbeat') registered.uses = e.uses
    return next(e)
  })
  return registered
}

describe('hooked events', () => {
  test('hooks only the events of the deck and the checkpoint, none through which the model reads or sends anything, and of agents and tools only the two worker observers', async ($, on) => {
    const registered = registeredUses(on)
    checkpointWorld(on)
    await startCheckpointSession($)
    const events = registered.uses?.events ?? []
    const modelFacing = events.filter(pattern => MODEL_FACING_EVENTS.includes(pattern) || pattern.includes('*'))
    expect(modelFacing, `model-facing events: ${modelFacing.join(', ')}`).toEqual([])
    expect(events.filter(isAgentOrToolEvent)).toEqual(WORKER_OBSERVERS)
    expect(events).toEqual(ALLOWED_EVENTS)
  })
})

describe('plugin option folds', () => {
  const values: Array<[string, Record<string, string | number | boolean>]> = [
    ['no value', {}],
    ['off', { folds: 'off' }],
    ['a value outside on and off', { folds: 'sometimes' }],
    ['a number', { folds: 0 }],
    ['a boolean', { folds: false }],
  ]
  for (const [label, options] of values) {
    test(`loads the module and keeps the heartbeat and compaction serving with ${label}`, { options }, async ($, on) => {
      const world = checkpointWorld(on, { files: liveRunFiles() })
      await startCheckpointSession($)
      await world.clock.advance(30 * SECOND)
      expect(JSON.parse(world.files[CHECKPOINT_HEARTBEAT]!)).toMatchObject({ protocol: 1, plugin: 'downbeat', interactive: true, at: isoTime(NOW + 30 * SECOND) })
      await checkpointTurn($, world)
      expect(world.compactions).toEqual([{ trigger: 'plugin', instructions: RUN_STATE }])
      expect(world.submitted).toEqual([RESUME_PROMPT])
      expect(world.statuses).toContainEqual(expect.stringMatching(RUN_LINE))
    })
  }
})

describe('engine calls', () => {
  test('makes only the 29 allowlisted engine calls: no process, network, model, tool, config, turn or command run', async ($, on) => {
    const registered = registeredUses(on)
    checkpointWorld(on)
    await startCheckpointSession($)
    const uses = registered.uses
    const calls = uses?.calls ?? []
    const unexpected = calls.filter(call => !ALLOWED_CALLS.includes(call))
    expect(unexpected, `calls outside the allowlist: ${unexpected.join(', ')}`).toEqual([])
    const forbidden = calls.filter(isForbiddenCall)
    expect(forbidden, `forbidden calls: ${forbidden.join(', ')}`).toEqual([])
    expect(calls).toEqual(ALLOWED_CALLS)
    expect(uses?.env).toEqual({ reads: ['CLAUDE_CONFIG_DIR', 'HOME'], writes: [] })
  })
})
