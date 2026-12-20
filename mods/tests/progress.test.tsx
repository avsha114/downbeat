// d=$(sh mods/test-dir.sh) && claude plugin test "$d". Every world the plugin touches is answered beneath it
// by the shared kit (kit/world.ts): the file system from a fixture, the clock from mock.clock, the environment from
// mock.env, and the ui/command/session calls the plugin passes on by recording them.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine, EngineCall, MockClock } from 'claude-code/testing'
import type { On, PromptAutocompleteSuggestion } from 'claude-code'
import { HOME, NOW, ROOT, SID, start, turnEnds, world, type Files, type WorldOptions } from './kit/world.ts'
import { drawnRows } from './kit/render.ts'

const MIN = 60_000
/** The checkpoint mod shares the hooks module and keeps its heartbeat here. */
const HEARTBEAT = `${HOME}/.claude/downbeat/sessions/${SID}.downbeat.mod.json`
/** The deck's one file: this install's claim on the sessions it draws in. */
const CLAIM = `${HOME}/.claude/downbeat-deck/downbeat.json`
const SESSIONS_DIR = `${HOME}/.claude/downbeat/sessions/`
const RUN = 'demo-plan-0123456789ab'
const RUN_DIR = `${ROOT}/.downbeat/runs/${RUN}`
const IMPLEMENTER_REQUEST = 'a'.repeat(32)
const REVIEWER_REQUEST = 'b'.repeat(32)
const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const
const PANE_PROPS = { title: 'Downbeat', isFocused: false, bodyColumns: 76, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 30 }, view: {} }
const PANE = { plugin: 'downbeat', component: 'Pane' as const, requestId: 'downbeat-deck', props: PANE_PROPS }
const COMPOSER = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } }

const PLAN = [
  'downbeat: 2', 'name: demo-plan', 'stages:',
  "  - id: '1'", '    title: First stage', '    dependsOn: []', '    files: [a.ts]',
  "  - id: '2'", '    title: Second stage', '    dependsOn: []', '    files: [b.ts]',
  "  - id: '3'", '    title: Third stage', "    dependsOn: ['1', '2']", '    files: [c.ts]', '',
].join('\n')

const review = (status: string, rounds: number, reviewers: string[]) => ({ rounds, open: [], notes: [], reviewers, status, reason: '' })
const stage = (id: string, status: string, extra: object) => ({
  worktree: `${ROOT}/.worktrees/downbeat/${RUN}/stage-0${id}-${id}`, branch: `downbeat/${RUN}-0${id}-${id}`, base: '0'.repeat(40),
  status, implementationDone: status !== 'running', checksPassed: status === 'merged', ...extra,
})
const receipt = (stageId: string, role: string, result: object) => ({ stage: stageId, role, round: 0, result, session: 's', costUsd: null, usage: {}, durationMs: 1, treeHash: 't' })

function journal(over: { status?: string; active?: Record<string, string>; stage2?: object; receipts?: object[]; events?: object[] } = {}): string {
  return JSON.stringify({
    version: 2, storage: 'runs', id: RUN, repository: ROOT, planPath: `${ROOT}/plan.yaml`, planHash: 'h1', parentBranch: 'main', parentHead: '0'.repeat(40),
    branch: `downbeat/${RUN}`, worktree: `${ROOT}/.worktrees/downbeat/${RUN}/plan`, status: over.status ?? 'running', numberedStages: true, concurrency: 2,
    active: over.active ?? { '2': 'implementer' },
    stages: {
      '1': stage('1', 'merged', { review: review('passed', 0, ['correctness']), head: '1'.repeat(40), checkedTree: 't' }),
      '2': stage('2', 'running', { requestId: IMPLEMENTER_REQUEST, review: review('review', 0, ['correctness', 'security']), ...over.stage2 }),
    },
    receipts: over.receipts ?? [receipt('1', 'implementer', { complete: true, status: 'done', summary: 's' }), receipt('1', 'correctness', { complete: true, findings: [], resolved: [], summary: 'ok' })],
    ...(over.events ? { events: over.events } : {}),
  })
}

function liveRun(extra: Files = {}, over: Parameters<typeof journal>[0] = {}): Files {
  return {
    [`${ROOT}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: NOW - 60 * MIN },
    [`${RUN_DIR}/run.json`]: { text: journal(over), mtimeMs: NOW - 2 * MIN },
    [`${RUN_DIR}/plan.yaml`]: { text: PLAN, mtimeMs: NOW - 90 * MIN },
    [`${RUN_DIR}/report.md`]: { text: '# Downbeat run', mtimeMs: NOW - 2 * MIN },
    [`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json`]: { text: JSON.stringify({ id: IMPLEMENTER_REQUEST, dispatch: { role: 'implementer', controller: { stage: '2', round: 0 } } }), mtimeMs: NOW - 2 * MIN },
    [`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.started`]: { text: String(NOW - 2 * MIN), mtimeMs: NOW - 2 * MIN },
    ...extra,
  }
}

/**
 * The run directory of `files` again under another checkout and run id. Its journal keeps naming ROOT as its
 * repository, as a journal does after its worktree moved.
 */
function relocated(files: Files, checkout: string, id: string): Files {
  const moved: Files = {}
  for (const [path, file] of Object.entries(files)) {
    if (path.startsWith(RUN_DIR)) moved[path.replace(RUN_DIR, `${checkout}/.downbeat/runs/${id}`)] = { ...file, text: file.text.replaceAll(RUN, id) }
  }
  return moved
}

const without = (files: Files, prefix: string) => { for (const path of Object.keys(files)) if (path.startsWith(prefix)) delete files[path] }

const open = ($: Engine, args = '') => $.command.run({ command: 'downbeat-deck', args, ...COMPOSER })

describe('status line', () => {
  test('names the live run, its wave, merged count and the running worker', async ($, on) => {
    const { seen, clock } = world(on, liveRun())
    await start($, clock)
    expect(seen.statuses.at(-1)).toBe('downbeat demo-plan: wave 1/3 · 1/4 merged · 2 implementer 2m')
  })

  test('clears when nothing is active and never shows dormant runs', async ($, on) => {
    const old = NOW - 10 * 86_400_000
    const files = liveRun({}, { status: 'merged', active: {} })
    for (const file of Object.values(files)) file.mtimeMs = old
    const { seen, clock } = world(on, files)
    await start($, clock)
    expect(seen.statuses.every(text => text === undefined)).toBe(true)
  })

  test('stays inert in a headless session', async ($, on) => {
    const { seen, clock } = world(on, liveRun())
    await start($, clock, false)
    expect(seen.registered).toEqual([])
    expect(seen.statuses).toEqual([])
  })
})

describe('status line shared with the checkpoint mod', () => {
  const RESUME_FAILED = 'checkpoint resume failed; type continue'
  const REQUEST = `${HOME}/.claude/downbeat/sessions/${SID}.compact.json`
  const compactRequest = (requestedAt: number) => JSON.stringify({
    protocol: 1, plugin: 'downbeat', runDir: RUN_DIR, pluginRoot: '/install/downbeat', requestedAt: new Date(requestedAt).toISOString(),
    minParentTokens: 350_000, instructions: 'Run state is authoritative.', resumePrompt: `Resume orchestrate at ${RUN_DIR}.`,
  })

  test('keeps a failed-resume notice through rescans of a live run, and shows the run again when the next turn starts', async ($, on) => {
    const files = liveRun()
    const { seen, clock } = world(on, files)
    on('turn.start', ($, e) => ({ turnId: e.turnId }))
    on('prompt.submit', () => ({ drop: 'a hook refused it' }))
    await start($, clock)
    const first = 'downbeat demo-plan: wave 1/3 · 1/4 merged · 2 implementer 2m'
    expect(seen.statuses.at(-1)).toBe(first)
    await $.turn.start({ text: 'continue the run', turnId: 'turn-1' })
    files[REQUEST] = { text: compactRequest(clock.now() + 1_000), mtimeMs: clock.now() }
    await clock.advance(5_000)
    await $.turn.complete({ answer: 'Checkpoint requested.', durationMs: 5_000, isAborted: false, turnId: 'turn-1', reason: 'answer' })
    await clock.advance(1_000)
    expect(seen.statuses.at(-1)).toBe(RESUME_FAILED)
    // The run line changes every minute meanwhile.
    await clock.advance(3 * MIN)
    expect(seen.statuses.at(-1)).toBe(RESUME_FAILED)
    await $.turn.start({ text: 'continue', turnId: 'turn-2' })
    expect(seen.statuses.at(-1)).toMatch(/^downbeat demo-plan: wave 1\/3 · 1\/4 merged · 2 implementer \d+m$/)
    expect(seen.statuses.at(-1)).not.toBe(first)
  })
})

describe('command', () => {
  test('registers /downbeat-deck, or /downbeat-runs when another plugin holds the name', async ($, on) => {
    const { seen, clock } = world(on, liveRun(), { listed: [{ name: 'downbeat-deck', plugin: 'someone-else' }] })
    await start($, clock)
    expect(seen.registered).toEqual(['downbeat-runs'])
  })

  test('takes /downbeat-deck again when the name it holds is its own', async ($, on) => {
    const { seen, clock } = world(on, liveRun(), { listed: [{ name: 'downbeat-deck', plugin: 'downbeat' }] })
    await start($, clock)
    expect(seen.registered).toEqual(['downbeat-deck'])
  })

  test('serves only the name it registered, leaving the other to the install that holds it', async ($, on) => {
    const { seen, clock } = world(on, liveRun(), { listed: [{ name: 'downbeat-deck', plugin: 'downbeat-dev' }] })
    on('command.run', ($, e) => ({ text: `passed on /${e.command}` }))
    await start($, clock)
    expect((await open($)).text).toBe('passed on /downbeat-deck')
    expect(seen.opened).toEqual([])
    expect((await $.command.run({ command: 'downbeat-runs', args: '', ...COMPOSER })).text).toBe('Downbeat deck opened.')
    expect(seen.opened).toEqual(['downbeat-deck'])
  })

  test('opens the deck when asked and says so', async ($, on) => {
    const { seen, clock } = world(on, liveRun())
    await start($, clock)
    expect((await open($)).text).toBe('Downbeat deck opened.')
    expect(seen.opened).toEqual(['downbeat-deck'])
  })

  test('text prints a summary without opening anything', async ($, on) => {
    const { seen, clock } = world(on, liveRun())
    await start($, clock)
    const { text } = await open($, 'text')
    expect(text).toMatch(/demo-plan \(demo-plan-0123456789ab\) running, live/)
    expect(seen.opened).toEqual([])
  })
})

/** The rows the deck draws on its Runs tab, where the focused run's claims read as /downbeat-deck text words them. */
async function runsTabRows(ui: { press: (target: { key: string }) => Promise<unknown>; drawn: () => Promise<unknown> }): Promise<string[]> {
  await ui.press({ key: 'tab-runs' })
  return drawnRows(await ui.drawn())
}

describe('deck', () => {
  test('draws the wave rail, the running worker, the stage table and the controls on every surface', async ($, on) => {
    const { clock } = world(on, liveRun())
    await start($, clock)
    for (const surface of SURFACES) {
      const ui = await $.ui.mount({ ...PANE, surface })
      const rows = drawnRows(await ui.drawn())
      expect(rows).toContainEqual(expect.stringMatching(/^W1 ✓▸─+┬─ W2 ○[ ─]+┬─ W3 ○[ ─]+ 1\/4 merged$/))
      expect(rows).toContainEqual(expect.stringMatching(/^│ ◐ 2 implementer +- +wrote 2m ago +2m │$/))
      expect(rows).toContainEqual(expect.stringMatching(/^│ ▸ 2 Second stage +implement +r0 /))
      expect(await ui.find({ key: 'refresh' })).toBeDefined()
      await ui.unmount()
    }
  })

  test('draws the focused run\'s claims on the Runs tab as /downbeat-deck text words them', async ($, on) => {
    const { clock } = world(on, liveRun())
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await runsTabRows(ui)).toContainEqual(expect.stringMatching(/^│ 2: implementer running 2m, last write 2m ago +│$/))
  })

  test('counts a reviewer verdict from its completion before the controller records it', async ($, on) => {
    const files = liveRun({
      [`${RUN_DIR}/requests/${REVIEWER_REQUEST}.json`]: { text: JSON.stringify({ id: REVIEWER_REQUEST, dispatch: { role: 'security', controller: { stage: '2', round: 0 } } }), mtimeMs: NOW - 4 * MIN },
      [`${RUN_DIR}/requests/${REVIEWER_REQUEST}.json.started`]: { text: '1', mtimeMs: NOW - 4 * MIN },
      [`${RUN_DIR}/requests/${REVIEWER_REQUEST}.json.complete`]: { text: JSON.stringify({ result: { complete: true, findings: [{ id: 'S1', severity: 'major' }], resolved: [], summary: 'x' }, treeHash: 't', durationMs: 1 }), mtimeMs: NOW - MIN },
    }, {
      active: { '2': 'security' },
      stage2: { requestId: REVIEWER_REQUEST, implementationDone: true, checksPassed: true, checkedTree: 't' },
      receipts: [receipt('2', 'implementer', { complete: true, status: 'done', summary: 's' }), receipt('2', 'correctness', { complete: true, findings: [], resolved: [], summary: 'ok' })],
    })
    const { clock } = world(on, files)
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(drawnRows(await ui.drawn())).toContainEqual(expect.stringMatching(/^│ \S 2 Second stage +review +r0 +✓1 ✗1 +- /))
    expect((await ui.find({ key: 'open-stage-2' }))?.props.label).toBe('2 Second stage')
    expect(drawnRows(await ui.drawn())).toContainEqual(expect.stringMatching(/^│ ✓ 2 security +- +done, awaiting controller +\d+m │$/))
    expect(await runsTabRows(ui)).toContainEqual(expect.stringMatching(/^│ 2: security completed, waiting for the controller to record it +│$/))
  })

  test('shows a started worker that ended without a completion as stopped, and does not trust the journal\'s running', async ($, on) => {
    const files = liveRun({ [`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.ended`]: { text: '{"pid":1,"completed":false}', mtimeMs: NOW - 30 * MIN } })
    for (const file of Object.values(files)) file.mtimeMs = Math.min(file.mtimeMs, NOW - 30 * MIN)
    const { seen, clock } = world(on, files)
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: '! 2 implementer stopped without result: reconcile' }))?.props.color).toBe('warning')
    await runsTabRows(ui)
    expect((await ui.find({ type: 'Text', text: '2: implementer stopped without result: reconcile' }))?.props.color).toBe('warning')
    expect(seen.statuses.at(-1)).toBe('downbeat demo-plan: wave 1/3 · 1/4 merged · 2 implementer stopped without result: reconcile')
    expect((await open($, 'text')).text).toMatch(/running, waiting:/)
  })

  const stopRecords = {
    SubagentStop: { kind: 'SubagentStop', agentId: 'a1', transcript: '/tmp/a.jsonl', at: '2026-10-02T08:59:00Z', handle: 'h' },
    Workflow: { kind: 'Workflow', evidencePath: '/tmp/wf.json', at: '2026-10-02T08:59:00Z', handle: 'h' },
  }
  for (const [kind, record] of Object.entries(stopRecords)) {
    test(`takes a ${kind} stop record without an .ended as stopped too`, async ($, on) => {
      const { clock } = world(on, liveRun({ [`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.worker-stopped`]: { text: JSON.stringify(record), mtimeMs: NOW - MIN } }))
      await start($, clock)
      const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
      expect(await ui.find({ type: 'Text', text: '! 2 implementer stopped without result: reconcile' })).toBeDefined()
      await runsTabRows(ui)
      expect(await ui.find({ type: 'Text', text: '2: implementer stopped without result: reconcile' })).toBeDefined()
    })
  }

  test('keeps a worker running when its stop record names no known kind', async ($, on) => {
    const { clock } = world(on, liveRun({ [`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.worker-stopped`]: { text: '{"kind":"Other"}', mtimeMs: NOW - MIN } }))
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /^◐ 2 implementer +- +wrote 1m ago +2m$/ })).toBeDefined()
    expect(await runsTabRows(ui)).toContainEqual(expect.stringMatching(/^│ 2: implementer running 2m, /))
  })

  test('shows a request reconcile marked cancelled-before-start as cancelled, never as started', async ($, on) => {
    const files = liveRun({ [`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.started`]: { text: 'cancelled-before-start', mtimeMs: NOW - MIN } })
    const { clock } = world(on, files)
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /^○ 2 implementer +- +cancelled / })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /implementer r0 started/ })).toBeUndefined()
    expect(await runsTabRows(ui)).toContainEqual(expect.stringMatching(/^│ 2: implementer cancelled +│$/))
  })

  test('labels a request reconcile cancelled before it started apart from one a newer dispatch superseded', async ($, on) => {
    const cancelled = 'c'.repeat(32)
    const superseded = 'd'.repeat(32)
    const request = (id: string, role: string) => ({ text: JSON.stringify({ id, dispatch: { role, controller: { stage: '2', round: 0 } } }), mtimeMs: NOW - 20 * MIN })
    const files = liveRun({
      [`${RUN_DIR}/requests/${cancelled}.json`]: request(cancelled, 'security'),
      [`${RUN_DIR}/requests/${cancelled}.json.started`]: { text: 'cancelled-before-start', mtimeMs: NOW - 20 * MIN },
      [`${RUN_DIR}/requests/${cancelled}.json.cancelled`]: { text: JSON.stringify({ reason: 'reconciled', at: '2026-10-02T08:40:00Z' }), mtimeMs: NOW - 20 * MIN },
      [`${RUN_DIR}/requests/${superseded}.json`]: request(superseded, 'correctness'),
      [`${RUN_DIR}/requests/${superseded}.json.started`]: { text: String(NOW - 15 * MIN), mtimeMs: NOW - 15 * MIN },
      [`${RUN_DIR}/requests/${superseded}.json.cancelled`]: { text: JSON.stringify({ reason: 'superseded', at: '2026-10-02T08:46:00Z' }), mtimeMs: NOW - 14 * MIN },
    })
    const { clock } = world(on, files)
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /security r0 cancelled before start/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /security r0 (started|superseded)/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /correctness r0 superseded/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /correctness r0 started/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /correctness r0 cancelled before start/ })).toBeUndefined()
  })

  test('shows the active request as cancelled once it has a cancellation marker', async ($, on) => {
    const { clock } = world(on, liveRun({ [`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.cancelled`]: { text: '{"reason":"superseded"}', mtimeMs: NOW - MIN } }))
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /· 2 dispatches · active/ })).toBeDefined()
    expect(await runsTabRows(ui)).toContainEqual(expect.stringMatching(/^│ 2: implementer cancelled +│$/))
  })

  test('counts a dispatch still out before the controller records its receipt', async ($, on) => {
    const { clock } = world(on, liveRun({}, { receipts: [] }))
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /^running · live · 1 dispatch · active/ })).toBeDefined()
  })

  test('says just now for activity under a minute old, never now ago', async ($, on) => {
    const { seen, clock } = world(on, liveRun({ [`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.started`]: { text: String(NOW - 20_000), mtimeMs: NOW - 20_000 } }))
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /· active just now$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^◐ 2 implementer +- +wrote just now +<1m$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /now ago/ })).toBeUndefined()
    const claims = await runsTabRows(ui)
    expect(claims).toContainEqual(expect.stringMatching(/^│ 2: implementer running <1m, last write just now +│$/))
    expect(claims.join('\n')).not.toMatch(/now ago/)
    expect(seen.statuses.at(-1)).toBe('downbeat demo-plan: wave 1/3 · 1/4 merged · 2 implementer <1m')
  })

  test('keeps a space between the stage and phase columns, cutting a long stage id short', async ($, on) => {
    const plan = PLAN.replace("id: '3'", "id: 'database-migration'")
    const { clock } = world(on, liveRun({ [`${RUN_DIR}/plan.yaml`]: { text: plan, mtimeMs: NOW - 90 * MIN } }))
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE_PROPS, bodyColumns: 40 } })
    const rows = drawnRows(await ui.drawn())
    expect(rows).toContainEqual(expect.stringMatching(/^│ ○ database-migrati… waiting +r0 +│$/))
    expect(rows).toContainEqual(expect.stringMatching(/^│ ○ _integration Ver… waiting +r0 +│$/))
  })

  test('lists a finished run as awaiting merge, without the live marker, while its journal is still fresh', async ($, on) => {
    const { clock } = world(on, { ...liveRun({}, { status: 'awaiting-merge', active: {} }), ...relocated(liveRun(), ROOT, 'second-plan-ba9876543210') })
    await start($, clock)
    expect((await open($, 'text')).text).toMatch(/^demo-plan \(demo-plan-0123456789ab\) awaiting-merge, awaiting-merge:/m)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'tab-runs' })
    expect((await ui.find({ key: 'run-second-plan-ba9876543210' }))?.props.label).toMatch(/^▸ second-plan +main +◉ live /)
    const finished = String((await ui.find({ key: 'run-demo-plan-0123456789ab' }))?.props.label)
    expect(finished).toMatch(/^ {2}demo-plan +main +◆ awaiting merge /)
    expect(finished).not.toContain('◉')
  })

  test('lists a blocked run as blocked while its journal is fresh, and as live only while a worker still runs', async ($, on) => {
    const { clock } = world(on, { ...liveRun({}, { status: 'blocked', active: {}, stage2: { status: 'blocked' } }), ...relocated(liveRun({}, { status: 'blocked' }), ROOT, 'second-plan-ba9876543210') })
    await start($, clock)
    const { text } = await open($, 'text')
    expect(text).toMatch(/^demo-plan \(demo-plan-0123456789ab\) blocked, blocked:/m)
    expect(text).toMatch(/^second-plan \(second-plan-ba9876543210\) blocked, live:/m)
  })

  test('lists an abandoned run as dormant even while its journal is fresh and a request is still open', async ($, on) => {
    const { seen, clock } = world(on, liveRun({}, { status: 'abandoned' }))
    await start($, clock)
    expect(seen.statuses.every(text => text === undefined)).toBe(true)
    expect((await open($, 'text')).text).toMatch(/^No active Downbeat runs under .+ \(1 dormant\)\.$/)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /1 dormant run; press d/ })).toBeDefined()
  })

  test('names the latest checkpoint mode in the run header', async ($, on) => {
    const events = [
      { kind: 'checkpoint', mode: 'fallback', reason: 'no checkpoint mod heartbeat', at: '2026-10-02T08:40:00Z' },
      { kind: 'reconcile', stage: '2', cause: 'worker-stopped', reason: 'worker stopped', at: '2026-10-02T08:45:00Z' },
      { kind: 'checkpoint', mode: 'mod', reason: 'compaction requested at context 400000 tokens', at: '2026-10-02T08:50:00Z' },
    ]
    const { clock } = world(on, liveRun({}, { events }))
    await start($, clock)
    for (const surface of SURFACES) {
      const ui = await $.ui.mount({ ...PANE, surface })
      expect(await ui.find({ type: 'Text', text: /live · checkpoint mod · \d+ dispatches · active/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /live · checkpoint fallback/ })).toBeUndefined()
      await ui.unmount()
    }
    expect((await open($, 'text')).text).toMatch(/running, live, checkpoint mod:/)
  })

  test('falls back to a no-run notice, and lists dormant runs on d', async ($, on) => {
    const old = NOW - 10 * 86_400_000
    const files = liveRun({}, { status: 'merged', active: {} })
    for (const file of Object.values(files)) file.mtimeMs = old
    const { clock } = world(on, files)
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: 'No active Downbeat runs.' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /1 dormant run; press d/ })).toBeDefined()
    await ui.press({ key: 'dormant' })
    expect(await ui.find({ type: 'Text', text: 'demo-plan' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^merged · dormant · / })).toBeDefined()
    expect((await ui.find({ key: 'dormant' }))?.props.label).toBe('Hide dormant')
  })

  test('shows the empty notice in a checkout with no .downbeat directory', async ($, on) => {
    const { seen, clock } = world(on, { [`${ROOT}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: NOW } })
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'mobile' })
    expect(await ui.find({ type: 'Text', text: /\/orchestrate starts a run/ })).toBeDefined()
    expect(seen.statuses.every(text => text === undefined)).toBe(true)
  })

  test('draws the mini on a short inline body: the run line and the running worker within eight rows, with every run in reach', async ($, on) => {
    const events = [{ kind: 'checkpoint', mode: 'mod', reason: 'compaction requested at context 80000 tokens', at: '2026-10-02T08:50:00Z' }]
    const { clock } = world(on, { ...liveRun({}, { events }), ...relocated(liveRun({}, { events }), ROOT, 'second-plan-ba9876543210') })
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE_PROPS, bodyColumns: 54, placement: 'inline' as const, scroll: { offset: 0, bodyRows: 9 } } })
    const rows = drawnRows(await ui.drawn())
    expect(rows.length).toBeLessThanOrEqual(8)
    expect(rows).not.toContain('')
    expect(rows[0]).toMatch(/^DOWNBEAT demo-plan · ◉ live W1\/3 · ✓1 ▸1 ◦2/)
    expect(rows).toContain('wave 1/3 · 1/4 merged · 2 implementer 2m')
    expect(rows).toContain('◐ 1 running')
    for (const id of ['tab-runs', 'dormant', 'close', 'previous-run', 'next-run']) expect(await ui.find({ key: id })).toBeDefined()
  })

  const rails = [
    ['the first wave under way', {}, /^W1 ✓▸─+┬─ W2 ○[ ─]+┬─ W3 ○[ ─]+ 1\/4 merged$/],
    ['the first wave merged', { active: {}, stage2: { status: 'merged' } }, /^W1 ✓─+┬─ W2 ○[ ─]+┬─ W3 ○[ ─]+ 2\/4 merged$/],
  ] as const
  for (const [name, over, rail] of rails) {
    test(`keeps the wave rail in view on a short body as one row: ${name}`, async ($, on) => {
      const { clock } = world(on, liveRun({}, over))
      await start($, clock)
      const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE_PROPS, scroll: { offset: 0, bodyRows: 6 } } })
      const rows = drawnRows(await ui.drawn())
      expect(rows.slice(0, 6)).toContainEqual(expect.stringMatching(rail))
      expect(rows.filter(row => /^W\d/.test(row))).toHaveLength(1)
    })
  }

  test('counts nothing left out when the body has room, the rail above the workers', async ($, on) => {
    const { clock } = world(on, liveRun())
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const rows = drawnRows(await ui.drawn())
    expect(rows.length).toBeLessThanOrEqual(PANE_PROPS.scroll.bodyRows)
    expect(rows.filter(row => /↓\d+ more/.test(row))).toEqual([])
    expect(rows[0]).toMatch(/^DOWNBEAT {2}demo-plan {2}◉ live {2}W1\/3/)
    expect(rows.findIndex(row => row.startsWith('W1 '))).toBeLessThan(rows.findIndex(row => row.startsWith('╭ WORKERS')))
  })

  test('drops the verdict, open and time columns on a narrow body, keeping the phase and round', async ($, on) => {
    const { clock } = world(on, liveRun())
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE_PROPS, bodyColumns: 40 } })
    const rows = drawnRows(await ui.drawn())
    expect(rows).toContainEqual(expect.stringMatching(/^│ {3}STAGE +PHASE +ROUND +│$/))
    expect(rows).toContainEqual(expect.stringMatching(/^│ ▸ 2 Second stage +implement r0 +│$/))
  })

  test('Close closes the pane', async ($, on) => {
    const { seen, clock } = world(on, liveRun())
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect((await ui.find({ key: 'close' }))?.props).toMatchObject({ hotkey: 'x', role: 'dismiss' })
    await ui.press({ key: 'close' })
    expect(seen.closed).toEqual(['downbeat-deck'])
  })

  test('Close settles quietly when a hook refuses the close', async ($, on) => {
    const { seen, clock, panes } = world(on, liveRun(), { closeDenied: 'another plugin keeps it open' })
    await start($, clock)
    await open($)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'close' })
    expect(seen.closed).toEqual(['downbeat-deck'])
    expect([...panes.keys()]).toEqual(['downbeat-deck'])
    // The press settles either way; a refusal left unhandled fails only the kit's file-level check, so look for the
    // handler's own record of it.
    expect(seen.logs.filter(text => text.startsWith('close refused:'))).toEqual([expect.stringMatching(/another plugin keeps it open$/)])
  })

  test('switches the focused run with Next and Prev, and from its row on the Runs tab', async ($, on) => {
    const { clock } = world(on, { ...liveRun(), ...relocated(liveRun(), ROOT, 'second-plan-ba9876543210') })
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const header = async () => drawnRows(await ui.drawn())[0]
    expect(await header()).toMatch(/^DOWNBEAT {2}demo-plan /)
    await ui.press({ key: 'next-run' })
    expect(await header()).toMatch(/^DOWNBEAT {2}second-plan /)
    await ui.press({ key: 'previous-run' })
    expect(await header()).toMatch(/^DOWNBEAT {2}demo-plan /)
    await ui.press({ key: 'tab-runs' })
    await ui.press({ key: 'run-second-plan-ba9876543210' })
    expect(await header()).toMatch(/^DOWNBEAT {2}second-plan /)
    expect(await ui.find({ type: 'Text', text: /^demo-plan$/ })).toBeUndefined()
  })

  test('says on the Log tab that questions.md changed while it was read, never what the read found', async ($, on) => {
    const torn = '## Q1: Which database password? hunter2'
    const { clock } = world(on, liveRun({ [`${RUN_DIR}/questions.md`]: { text: torn, mtimeMs: NOW - MIN, size: torn.length + 40 } }))
    await start($, clock)
    await open($)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'tab-log' })
    const rows = drawnRows(await ui.drawn())
    expect(rows, rows.join('\n')).toContainEqual(expect.stringMatching(/^! questions\.md changed while it was read; it is read again at the next scan$/))
    expect(rows.join('\n')).not.toContain('hunter2')
  })
})

describe('check waits and infrastructure retries', () => {
  const iso = (at: number) => new Date(at).toISOString()
  const hhmm = (at: number) => `${String(new Date(at).getHours()).padStart(2, '0')}:${String(new Date(at).getMinutes()).padStart(2, '0')}`
  const STATUS = 'downbeat demo-plan: wave 1/3 · 1/4 merged · '
  const lockWait = { check: 'unit', reason: 'lock', since: iso(NOW - 3 * MIN), holder: { runId: 'other-plan-0123456789ab', stage: '7', check: 'suite', pid: 4242 } }
  const networkRetry = (retryAt: number) => ({ kind: 'reconcile', stage: '2', cause: 'infra-network', attempt: 3, retryAt: iso(retryAt), reason: 'Infra retry 3/30 (infra-network): getaddrinfo ENOTFOUND api.anthropic.com', at: iso(NOW - MIN) })

  // The Run tab names a held stage's wait or retry in its attention list; the mini, in its run line.
  const WIDE = { ...PANE, surface: 'terminal' as const, props: { ...PANE_PROPS, bodyColumns: 120 } }
  const holdRows = async (ui: { drawn: () => Promise<unknown> }) => drawnRows(await ui.drawn()).filter(row => row.startsWith('… '))

  test('shows whose vitest lock a running stage waits for and how long, in the Run tab, the status line and the text summary', async ($, on) => {
    const { seen, clock } = world(on, liveRun({}, { stage2: { checkWait: lockWait } }))
    await start($, clock)
    const ui = await $.ui.mount(WIDE)
    expect(await holdRows(ui)).toEqual([expect.stringContaining('… 2 waiting: vitest lock held by other-plan-0123456789ab/7 3m')])
    expect(seen.statuses.at(-1)).toBe(`${STATUS}2 waiting: vitest lock held by other-plan-0123456789ab/7 3m`)
    expect((await open($, 'text')).text).toContain('open=0B/0M · waiting: vitest lock held by other-plan-0123456789ab/7 3m')
  })

  test('names the foreign vitest pids a stage waits for', async ($, on) => {
    const { seen, clock } = world(on, liveRun({}, { stage2: { checkWait: { check: 'unit', reason: 'foreign', since: iso(NOW - 5 * MIN), foreign: [4242, 4343], ignored: [5151] } } }))
    await start($, clock)
    const ui = await $.ui.mount(WIDE)
    expect(await holdRows(ui)).toEqual([expect.stringContaining('… 2 waiting: foreign vitest pids 4242, 4343 5m')])
    expect(seen.statuses.at(-1)).toBe(`${STATUS}2 waiting: foreign vitest pids 4242, 4343 5m`)
  })

  test('counts environment-exit retries against their limit and names the next attempt\'s time', async ($, on) => {
    const retryAt = NOW + 40_000
    const checkWait = { check: 'probe', reason: 'exit-75', since: iso(NOW - 10_000), attempts: 4, limit: 50, retryAt: iso(retryAt) }
    const { seen, clock } = world(on, liveRun({}, { stage2: { checkWait } }))
    await start($, clock)
    const ui = await $.ui.mount(WIDE)
    expect(await holdRows(ui)).toEqual([expect.stringContaining(`… 2 waiting: env retry 4/50, next ${hhmm(retryAt)}`)])
    expect(seen.statuses.at(-1)).toBe(`${STATUS}2 waiting: env retry 4/50, next ${hhmm(retryAt)}`)
  })

  test('shows a held infrastructure retry against its cap with the time it redispatches', async ($, on) => {
    const retryAt = NOW + 5 * MIN
    const { seen, clock } = world(on, liveRun({}, { active: {}, stage2: { status: 'pending' }, events: [networkRetry(retryAt)] }))
    await start($, clock)
    const ui = await $.ui.mount(WIDE)
    expect(await holdRows(ui)).toEqual([expect.stringContaining(`… 2 retry 3/30 network, next ${hhmm(retryAt)}`)])
    expect(seen.statuses.at(-1)).toBe(`${STATUS}2 retry 3/30 network, next ${hhmm(retryAt)}`)
  })

  test('keeps the retry count on the Run tab once its redispatched worker runs, and the status line on the worker', async ($, on) => {
    const { seen, clock } = world(on, liveRun({}, { events: [networkRetry(NOW - MIN)] }))
    await start($, clock)
    const ui = await $.ui.mount(WIDE)
    expect(await holdRows(ui)).toEqual([expect.stringContaining('… 2 retry 3/30 network')])
    expect(seen.statuses.at(-1)).toBe(`${STATUS}2 implementer 2m`)
  })

  test('shows a usage-limit retry without a cap', async ($, on) => {
    const resetAt = NOW + 60 * MIN
    const limitRetry = { ...networkRetry(resetAt), cause: 'provider-limit', attempt: 1, resetsAt: iso(resetAt) }
    const { clock } = world(on, liveRun({}, { active: {}, stage2: { status: 'pending' }, events: [limitRetry] }))
    await start($, clock)
    const ui = await $.ui.mount(WIDE)
    expect(await holdRows(ui)).toEqual([expect.stringContaining(`… 2 retry 1 usage limit, next ${hhmm(resetAt)}`)])
  })

  test('adds nothing for a wait on a stage that is not running, a charged reconcile, or a retry recorded without an attempt', async ($, on) => {
    const events = [
      { kind: 'reconcile', stage: '2', cause: 'worker-crash', reason: 'charged', at: iso(NOW - 2 * MIN) },
      { kind: 'reconcile', stage: '1', cause: 'infra-network', attempt: 1, retryAt: iso(NOW + MIN), reason: 'r', at: iso(NOW - 3 * MIN) },
      { kind: 'reconcile', stage: '2', cause: 'infra-auth', reason: 'no attempt', at: iso(NOW - MIN) },
    ]
    const { seen, clock } = world(on, liveRun({}, { stage2: { status: 'blocked', checkWait: lockWait }, events }))
    await start($, clock)
    const ui = await $.ui.mount(WIDE)
    const rows = drawnRows(await ui.drawn())
    expect(rows.filter(row => /waiting:|retry \d/.test(row))).toEqual([])
    expect(seen.statuses.at(-1)).not.toMatch(/waiting:|retry \d/)
  })

  test('keeps the wait in the mini\'s run line on a short inline body', async ($, on) => {
    const { clock } = world(on, liveRun({}, { stage2: { checkWait: lockWait } }))
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE_PROPS, bodyColumns: 120, placement: 'inline' as const, scroll: { offset: 0, bodyRows: 9 } } })
    const rows = drawnRows(await ui.drawn())
    expect(rows.length).toBeLessThanOrEqual(8)
    expect(rows).toContain('wave 1/3 · 1/4 merged · 2 waiting: vitest lock held by other-plan-0123456789ab/7 3m')
  })
})

describe('rescans', () => {
  test('writes into no run directory: besides the checkpoint mod\'s heartbeat its only write is its own claim file', async ($, on) => {
    const { seen, clock } = world(on, liveRun())
    await start($, clock)
    await open($)
    await turnEnds($, clock, 'turn-1')
    await clock.advance(MIN)
    await $.session.end({ reason: 'prompt_input_exit', sessionId: SID, resume: { id: SID } })
    expect(seen.writes).toContain(HEARTBEAT)
    expect(seen.writes).toContain(CLAIM)
    expect(seen.writes.filter(path => (path.includes('/.downbeat/') || path.startsWith(SESSIONS_DIR)) && path !== HEARTBEAT)).toEqual([])
    expect(seen.writes.filter(path => path !== HEARTBEAT && path !== CLAIM)).toEqual([])
  })

  test('writes no claim in a headless session: its only write is the checkpoint mod\'s heartbeat', async ($, on) => {
    const { seen, clock } = world(on, liveRun())
    await start($, clock, false)
    await clock.advance(MIN)
    await $.session.end({ reason: 'other', sessionId: SID, resume: { id: SID } })
    expect(seen.writes).toContain(HEARTBEAT)
    expect(seen.writes.filter(path => path !== HEARTBEAT)).toEqual([])
  })

  test('looks again soon after a turn ends, at most once a second', async ($, on) => {
    const files = liveRun()
    const { seen, clock } = world(on, files)
    await start($, clock)
    expect(seen.statuses.at(-1)).toBe('downbeat demo-plan: wave 1/3 · 1/4 merged · 2 implementer 2m')
    files[`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.complete`] = { text: JSON.stringify({ result: { complete: true, status: 'done', summary: 's' }, treeHash: 't', durationMs: 1 }), mtimeMs: NOW }
    await clock.advance(1_000)
    await turnEnds($, clock, 'turn-1')
    expect(seen.statuses.at(-1)).toBe('downbeat demo-plan: wave 1/3 · 1/4 merged · 2 implementer done, awaiting controller')
    const [reads, lists] = [seen.reads.length, seen.lists.length]
    await turnEnds($, clock, 'turn-2')
    expect([seen.reads.length, seen.lists.length]).toEqual([reads, lists])
  })

  test('falls back to the status line\'s pace and stops redrawing once the engine drops the pane without a close', async ($, on) => {
    const files = liveRun()
    const { seen, clock, panes } = world(on, files)
    let redraws = 0
    on('ui.invalidate', ($, e, next) => (redraws++, next(e)))
    const scans = () => seen.lists.filter(path => path === RUN_DIR).length
    await start($, clock)
    await open($)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await clock.advance(10_000)
    const [shownScans, shownRedraws] = [scans(), redraws]
    // A rescan that finds what the pane already draws leaves it be; one that finds a worker done redraws it once.
    await clock.advance(5_000)
    expect(scans()).toBe(shownScans + 1)
    expect(redraws).toBe(shownRedraws)
    files[`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.complete`] = { text: JSON.stringify({ result: { complete: true, status: 'done', summary: 's' }, treeHash: 't', durationMs: 1 }), mtimeMs: clock.now() }
    await clock.advance(5_000)
    expect(scans()).toBe(shownScans + 2)
    expect(redraws).toBe(shownRedraws + 1)
    // A pane whose drawing threw is closed with origin unload: gone from the engine's list before any hook hears
    // of it, and the opener's ui.close hook never runs. The discovery pass 30 s after the last one notices.
    await ui.unmount()
    panes.delete('downbeat-deck')
    await clock.advance(15_000)
    const [goneScans, goneRedraws] = [scans(), redraws]
    await clock.advance(10_000)
    expect([scans(), redraws]).toEqual([goneScans, goneRedraws])
    await clock.advance(5_000)
    expect(scans()).toBe(goneScans + 1)
    expect(redraws).toBe(goneRedraws)
  })

  test('falls back to the status line\'s pace and stops redrawing once its own Close closes the pane', async ($, on) => {
    const { seen, clock } = world(on, liveRun())
    let redraws = 0
    on('ui.invalidate', ($, e, next) => (redraws++, next(e)))
    const scans = () => seen.lists.filter(path => path === RUN_DIR).length
    await start($, clock)
    await open($)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // On 2.1.289 a plugin's $.ui.close from its own Button skips its own ui.close hook.
    await ui.press({ key: 'close' })
    const [closedScans, closedRedraws] = [scans(), redraws]
    await clock.advance(10_000)
    expect([scans(), redraws]).toEqual([closedScans, closedRedraws])
    await clock.advance(10_000)
    expect([scans(), redraws]).toEqual([closedScans + 1, closedRedraws])
  })

  test('keeps the pane\'s pace and redraws when a hook beneath refuses a close', async ($, on) => {
    const files = liveRun()
    const { seen, clock, panes } = world(on, files, { closeDenied: 'another plugin keeps it open' })
    let redraws = 0
    on('ui.invalidate', ($, e, next) => (redraws++, next(e)))
    const scans = () => seen.lists.filter(path => path === RUN_DIR).length
    await start($, clock)
    await open($)
    await $.ui.mount({ ...PANE, surface: 'terminal' })
    // From its command hook, unlike from a Button, the plugin's close runs its own ui.close hook first.
    expect((await open($, 'close')).text).toMatch(/^Downbeat deck could not do that: .*another plugin keeps it open/)
    expect([...panes.keys()]).toEqual(['downbeat-deck'])
    const [refusedScans, refusedRedraws] = [scans(), redraws]
    files[`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.complete`] = { text: JSON.stringify({ result: { complete: true, status: 'done', summary: 's' }, treeHash: 't', durationMs: 1 }), mtimeMs: clock.now() }
    await clock.advance(10_000)
    expect(scans()).toBe(refusedScans + 1)
    expect(redraws).toBe(refusedRedraws + 1)
  })

  test('keeps the status line and its rescans when the engine refuses to list panes at session start', async ($, on) => {
    const { seen, clock } = world(on, liveRun(), { panesDenied: 'the pane list is unavailable' })
    const scans = () => seen.lists.filter(path => path === RUN_DIR).length
    await start($, clock)
    expect(seen.statuses.at(-1)).toBe('downbeat demo-plan: wave 1/3 · 1/4 merged · 2 implementer 2m')
    const started = scans()
    await clock.advance(20_000)
    expect(scans()).toBe(started + 1)
  })

  test('asks the engine for its panes on discovery passes only, not on every rescan of a shown pane', async ($, on) => {
    const { seen, clock } = world(on, liveRun())
    const scans = () => seen.lists.filter(path => path === RUN_DIR).length
    await start($, clock)
    await open($)
    await $.ui.mount({ ...PANE, surface: 'terminal' })
    const [queries, shownScans] = [seen.paneQueries, scans()]
    // The open ran a discovery pass; the next one is 30 s later, with a rescan every 5 s up to it.
    await clock.advance(30_000)
    expect(scans()).toBe(shownScans + 5)
    expect(seen.paneQueries).toBe(queries)
    await clock.advance(5_000)
    expect(seen.paneQueries).toBe(queries + 1)
    await clock.advance(25_000)
    expect(seen.paneQueries).toBe(queries + 1)
  })

  test('keeps the pane\'s pace and redraws through a discovery pass when the engine refuses to list its panes', async ($, on) => {
    const files = liveRun()
    const options: { panesDenied?: string } = {}
    const { seen, clock } = world(on, files, options)
    let redraws = 0
    on('ui.invalidate', ($, e, next) => (redraws++, next(e)))
    const scans = () => seen.lists.filter(path => path === RUN_DIR).length
    await start($, clock)
    await open($)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    options.panesDenied = 'the pane list is unavailable'
    await clock.advance(30_000)
    files[`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.complete`] = { text: JSON.stringify({ result: { complete: true, status: 'done', summary: 's' }, treeHash: 't', durationMs: 1 }), mtimeMs: NOW }
    const [queries, beforeScans, beforeRedraws] = [seen.paneQueries, scans(), redraws]
    await clock.advance(5_000)
    expect(seen.paneQueries).toBe(queries + 1)
    expect(scans()).toBe(beforeScans + 1)
    expect(redraws).toBe(beforeRedraws + 1)
    expect(seen.statuses.at(-1)).toMatch(/done, awaiting controller$/)
    await clock.advance(5_000)
    expect(scans()).toBe(beforeScans + 2)
    expect(await ui.find({ type: 'Text', text: /^✓ 2 implementer +- +done, awaiting controller / })).toBeDefined()
    expect(seen.logs.filter(text => text.startsWith('scan failed'))).toEqual([])
  })

  test('keeps redrawing a pane left as a tab behind another across a discovery pass, so it is current back in front', async ($, on) => {
    const files = liveRun()
    const { seen, clock, panes } = world(on, files)
    let redraws = 0
    on('ui.invalidate', ($, e, next) => (redraws++, next(e)))
    await start($, clock)
    await open($)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // Another pane comes to the front: the engine still lists ours, as a tab behind it, past the next discovery pass.
    const pane = panes.get('downbeat-deck')!
    panes.set(pane.id, { ...pane, isShown: false })
    await clock.advance(35_000)
    files[`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.complete`] = { text: JSON.stringify({ result: { complete: true, status: 'done', summary: 's' }, treeHash: 't', durationMs: 1 }), mtimeMs: NOW }
    // Back in front with unchanged props, the engine draws the answer it holds: only an invalidate brings a new one.
    panes.set(pane.id, pane)
    const frontRedraws = redraws
    await clock.advance(15_000)
    expect(seen.statuses.at(-1)).toMatch(/done, awaiting controller$/)
    expect(redraws).toBe(frontRedraws + 1)
    expect(await ui.find({ type: 'Text', text: /^✓ 2 implementer +- +done, awaiting controller / })).toBeDefined()
  })

  test('redraws a pane the engine lists as a tab behind another when the module starts again', async ($, on) => {
    const { clock, panes } = world(on, liveRun())
    let redraws = 0
    on('ui.invalidate', ($, e, next) => (redraws++, next(e)))
    // A reload starts the module again while the engine keeps the drawing of the pane it opened, as a tab behind another.
    panes.set('downbeat-deck', { id: 'downbeat-deck', title: 'Downbeat', isShown: false, isFocused: false, isPlaced: true })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await start($, clock)
    expect(redraws).toBe(1)
    expect(await ui.find({ type: 'Text', text: /^◐ 2 implementer +- +wrote 2m ago +2m$/ })).toBeDefined()
  })

  test('tries an unreadable request file once, not again on every rescan', async ($, on) => {
    const orphan = 'c'.repeat(32)
    const files = liveRun({ [`${RUN_DIR}/requests/${orphan}.json.started`]: { text: String(NOW - MIN), mtimeMs: NOW - MIN } })
    const { seen, clock } = world(on, files)
    await start($, clock)
    files[`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.complete`] = { text: JSON.stringify({ result: { complete: true, status: 'done', summary: 's' }, treeHash: 't', durationMs: 1 }), mtimeMs: NOW }
    await clock.advance(1_000)
    await turnEnds($, clock, 'turn-1')
    expect(seen.statuses.at(-1)).toMatch(/done, awaiting controller$/)
    expect(seen.reads.filter(path => path === `${RUN_DIR}/requests/${orphan}.json`)).toHaveLength(1)
  })

  test('reads the session binding again on each discovery pass', async ($, on) => {
    const elsewhere = '/scratch/elsewhere'
    const bound = 'bound-plan-ffeeddccbbaa'
    const binding = `${HOME}/.claude/downbeat/sessions/${SID}.run.json`
    const files: Files = { ...liveRun(), ...relocated(liveRun(), elsewhere, bound), [binding]: { text: JSON.stringify({ runDir: RUN_DIR }), mtimeMs: NOW } }
    const { seen, clock } = world(on, files)
    await start($, clock)
    expect(seen.statuses.at(-1)).toMatch(/^downbeat demo-plan: [^(]*$/)
    files[binding] = { text: JSON.stringify({ runDir: `${elsewhere}/.downbeat/runs/${bound}` }), mtimeMs: NOW + MIN }
    await clock.advance(35_000)
    expect(seen.statuses.at(-1)).toMatch(/^downbeat bound-plan: .*\(\+1 more\)$/)
  })

  test('drops a run whose directory was removed instead of showing its last state', async ($, on) => {
    const second = 'second-plan-ba9876543210'
    const files = { ...liveRun(), ...relocated(liveRun(), ROOT, second) }
    const { seen, clock } = world(on, files)
    await start($, clock)
    expect(seen.statuses.at(-1)).toMatch(/\(\+1 more\)$/)
    without(files, `${ROOT}/.downbeat/runs/${second}`)
    await clock.advance(1_000)
    await turnEnds($, clock, 'turn-1')
    expect(seen.statuses.at(-1)).toBe('downbeat demo-plan: wave 1/3 · 1/4 merged · 2 implementer 2m')
    const { text } = await open($, 'text')
    expect(text).not.toMatch(/second-plan/)
  })

  test('drops a dormant run whose directory was removed at the next discovery pass', async ($, on) => {
    const old = NOW - 10 * 86_400_000
    const files = liveRun({}, { status: 'merged', active: {} })
    for (const file of Object.values(files)) file.mtimeMs = old
    const { clock } = world(on, files)
    await start($, clock)
    let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /1 dormant run; press d/ })).toBeDefined()
    await ui.unmount()
    without(files, RUN_DIR)
    await clock.advance(35_000)
    ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /dormant run/ })).toBeUndefined()
  })
})

const HOUR = 60 * MIN
/** The deck's rescan pace while a pane shows, while only the status line does, and its discovery pace. */
const PANE_MS = 5_000
const STATUS_MS = 15_000
const DISCOVER_MS = 30_000
/** The least time between two redraws for new data. */
const DATA_REDRAW_FLOOR_MS = 1_000
const BINDING = `${HOME}/.claude/downbeat/sessions/${SID}.run.json`
const WORKER_DONE = { text: JSON.stringify({ result: { complete: true, status: 'done', summary: 's' }, treeHash: 't', durationMs: 1 }), mtimeMs: NOW }

/** World options whose `$.clock.now()` reads `backMs` behind the kit's clock from `jumpBack` on, as after a clock change. */
function clockThatJumpsBack(backMs: number) {
  let kitClock: MockClock | undefined
  let isBehind = false
  const options: WorldOptions = {
    get clockTime() {
      return isBehind && kitClock ? kitClock.now() - backMs : undefined
    },
  }
  return { options, follow: (clock: MockClock) => { kitClock = clock }, jumpBack: () => { isBehind = true } }
}

/** A world over `files` whose clock can jump back `backMs`, with each scan of the run, each discovery pass and each invalidate counted. */
function jumpingWorld(on: On, files: Files, backMs = HOUR) {
  const backward = clockThatJumpsBack(backMs)
  const session = world(on, files, backward.options)
  backward.follow(session.clock)
  const invalidatedAt: number[] = []
  on('ui.invalidate', ($, e, next) => (invalidatedAt.push(session.clock.now()), next(e)))
  return {
    ...session,
    jumpBack: backward.jumpBack,
    invalidatedAt,
    scans: () => session.seen.lists.filter(path => path === RUN_DIR).length,
    discoveries: () => session.seen.reads.filter(path => path === BINDING).length,
  }
}

const gapsBetween = (times: readonly number[]): number[] => times.slice(1).map((time, index) => time - (times[index] ?? time))

describe('a clock that jumps back', () => {
  test('keeps the pane\'s rescans and discovery passes and redraws new data within their floors, at most once a second', async ($, on) => {
    const files = liveRun()
    const session = jumpingWorld(on, files)
    const { clock } = session
    await start($, clock)
    await open($)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await clock.advance(10_000)
    session.jumpBack()
    const jumpedAt = clock.now()
    const [scans, discoveries] = [session.scans(), session.discoveries()]
    files[`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.complete`] = WORKER_DONE
    await clock.advance(PANE_MS)
    expect(session.scans(), 'no rescan within a pane\'s pace of the jump').toBe(scans + 1)
    expect(session.discoveries(), 'no discovery pass at the first rescan after the jump').toBe(discoveries + 1)
    expect(session.seen.statuses.at(-1)).toMatch(/done, awaiting controller$/)
    const scannedAt = clock.now()
    const redraws = session.invalidatedAt.filter(at => at > jumpedAt)
    expect(redraws.length, 'no redraw for the new data after the jump').toBeGreaterThan(0)
    expect(await ui.find({ type: 'Text', text: /^✓ 2 implementer +- +done, awaiting controller / })).toBeDefined()
    await clock.advance(DISCOVER_MS)
    expect(session.scans() - scans, 'the rescans after the jump left the pane\'s pace').toBe((clock.now() - jumpedAt) / PANE_MS)
    expect(session.discoveries() - discoveries, 'the discovery passes after the jump left their pace').toBe(2)
    const redrawsAfter = session.invalidatedAt.filter(at => at > jumpedAt)
    expect((redrawsAfter[0] ?? Number.POSITIVE_INFINITY) - scannedAt).toBeLessThanOrEqual(DATA_REDRAW_FLOOR_MS)
    expect(gapsBetween(redrawsAfter).filter(gap => gap < DATA_REDRAW_FLOOR_MS)).toEqual([])
  })

  test('keeps the pane\'s rescans after a jump back shorter than the time since the last discovery pass', async ($, on) => {
    const session = jumpingWorld(on, liveRun(), 10_000)
    const { clock } = session
    await start($, clock)
    await open($)
    await $.ui.mount({ ...PANE, surface: 'terminal' })
    await clock.advance(20_000)
    session.jumpBack()
    const [scans, discoveries] = [session.scans(), session.discoveries()]
    await clock.advance(PANE_MS)
    expect(session.scans(), 'no rescan within a pane\'s pace of the jump').toBe(scans + 1)
    expect(session.discoveries()).toBe(discoveries)
    await clock.advance(2 * PANE_MS)
    expect(session.scans()).toBe(scans + 3)
  })

  test('keeps the status line\'s rescans and a turn\'s look again after the clock jumps back', async ($, on) => {
    const files = liveRun()
    const session = jumpingWorld(on, files)
    const { clock } = session
    await start($, clock)
    await clock.advance(20_000)
    session.jumpBack()
    const scans = session.scans()
    await clock.advance(STATUS_MS)
    expect(session.scans(), 'no rescan within the status line\'s pace of the jump').toBe(scans + 1)
    files[`${RUN_DIR}/requests/${IMPLEMENTER_REQUEST}.json.complete`] = WORKER_DONE
    await clock.advance(1_000)
    await turnEnds($, clock, 'turn-1')
    expect(session.scans(), 'no look again after a turn ended past the jump').toBe(scans + 2)
    expect(session.seen.statuses.at(-1)).toMatch(/done, awaiting controller$/)
    await clock.advance(STATUS_MS + PANE_MS)
    expect(session.scans() - scans, 'the rescans after the jump left the status line\'s pace').toBe(3)
  })
})

describe('discovery', () => {
  test('finds runs in registered worktrees and skips downbeat-owned ones', async ($, on) => {
    const files: Files = {
      ...liveRun(),
      [`${ROOT}/.git/worktrees/feature/gitdir`]: { text: '/repo-feature/.git\n', mtimeMs: NOW },
      [`${ROOT}/.git/worktrees/stage/gitdir`]: { text: `${ROOT}/.worktrees/downbeat/${RUN}/plan/.git\n`, mtimeMs: NOW },
      ...relocated(liveRun(), '/repo-feature', 'feature-run-00112233aabb'),
    }
    const { seen, clock } = world(on, files)
    await start($, clock)
    expect(seen.statuses.at(-1)).toMatch(/\(\+1 more\)$/)
    expect(seen.reads.some(path => path.includes('/.worktrees/downbeat/'))).toBe(false)
  })

  test('resolves relative gitdir pointers against the directory that holds them', async ($, on) => {
    const main = '/work/main'
    const files: Files = {
      '/work/wt-rel/.git': { text: 'gitdir: ../main/.git/worktrees/wt-rel\n', mtimeMs: NOW },
      [`${main}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: NOW },
      [`${main}/.git/worktrees/wt-rel/gitdir`]: { text: '../../../../wt-rel/.git\n', mtimeMs: NOW },
      [`${main}/.git/worktrees/side/gitdir`]: { text: '../../../../side/.git\n', mtimeMs: NOW },
      '/work/side/.git': { text: 'gitdir: ../main/.git/worktrees/side\n', mtimeMs: NOW },
      ...relocated(liveRun(), main, 'main-run-00112233aabb'),
      ...relocated(liveRun(), '/work/side', 'side-run-445566778899'),
    }
    const { seen, clock } = world(on, files, { root: '/work/wt-rel' })
    await start($, clock)
    const { text } = await open($, 'text')
    expect(text).toMatch(/main-run \(main-run-00112233aabb\) running, live/)
    expect(text).toMatch(/side-run \(side-run-445566778899\) running, live/)
    expect(seen.statuses.at(-1)).toMatch(/\(\+1 more\)$/)
    expect(seen.reads.some(path => !path.startsWith('/'))).toBe(false)
  })

  test('lists the session-bound run first, wherever it lives', async ($, on) => {
    const elsewhere = '/scratch/elsewhere'
    const bound = 'bound-plan-ffeeddccbbaa'
    const files: Files = {
      ...liveRun(),
      ...relocated(liveRun(), elsewhere, bound),
      [`/profiles/work/downbeat/sessions/${SID}.run.json`]: { text: JSON.stringify({ runDir: `${elsewhere}/.downbeat/runs/${bound}`, pluginRoot: '/install/downbeat', at: '2026-10-02T08:00:00Z' }), mtimeMs: NOW },
      [`${HOME}/.claude/downbeat/sessions/${SID}.run.json`]: { text: JSON.stringify({ runDir: RUN_DIR, pluginRoot: '/install/downbeat', at: '2026-10-02T08:00:00Z' }), mtimeMs: NOW },
    }
    const { seen, clock } = world(on, files, { env: { CLAUDE_CONFIG_DIR: '/profiles/work', HOME } })
    await start($, clock)
    expect(seen.statuses.at(-1)).toMatch(/^downbeat bound-plan: .*\(\+1 more\)$/)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /^bound-plan$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^this session · running · live/ })).toBeDefined()
    await ui.press({ key: 'next-run' })
    expect(await ui.find({ type: 'Text', text: /^demo-plan$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /this session/ })).toBeUndefined()
  })

  test('refuses a journal over the 4 MiB read limit without reading it', async ($, on) => {
    const files = liveRun()
    files[`${RUN_DIR}/run.json`]!.size = 5 * 1024 * 1024
    const { seen, clock } = world(on, files)
    await start($, clock)
    expect(seen.reads).not.toContain(`${RUN_DIR}/run.json`)
    const { text } = await open($, 'text')
    expect(text).toMatch(/No active Downbeat runs/)
  })
})

describe('prompt completion', () => {
  const PLANS_DIR = `${ROOT}/docs/dev/demo/plans`
  const DEMO_PLAN = 'docs/dev/demo/plans/2026-10-01-plan-1-demo.yaml'
  const OTHER_PLAN = 'docs/dev/demo/plans/2026-10-03-plan-2-other.yaml'
  const OTHER_RUN = 'other-plan-abcdef012345'
  const OLD_RUN = 'old-plan-0a0b0c0d0e0f'
  const BINDING = `${HOME}/.claude/downbeat/sessions/${SID}.run.json`
  const DEMO_ROW = { text: DEMO_PLAN, label: DEMO_PLAN, description: 'demo-plan · run running' }
  const OTHER_ROW = { text: OTHER_PLAN, label: OTHER_PLAN, description: 'other-plan · no run' }
  const planFile = (text: string) => ({ text, mtimeMs: NOW - 60 * MIN })

  /** Two v2 plans among files that are no plan to offer: notes, a YAML file without the `downbeat: 2` line, bad names, and unwritable file names. */
  function planFiles(): Files {
    return {
      [`${ROOT}/${DEMO_PLAN}`]: planFile(PLAN),
      [`${ROOT}/${OTHER_PLAN}`]: planFile("downbeat: 2\nname: 'other-plan' # the second plan\nstages: []\n"),
      [`${PLANS_DIR}/2026-10-02-indented.yaml`]: planFile('downbeat: 2\nmeta:\n  name: nested-plan\n'),
      [`${PLANS_DIR}/2026-10-02-bad-name.yaml`]: planFile('downbeat: 2\nname: Bad_Name\n'),
      [`${PLANS_DIR}/2026-10-04-notes.md`]: planFile('downbeat: 2\nname: notes-plan\n'),
      [`${PLANS_DIR}/2026-10-05-unmarked.yaml`]: planFile('name: unmarked-plan\nstages: []\n'),
      [`${PLANS_DIR}/2026-10-06 spaced.yaml`]: planFile('downbeat: 2\nname: spaced-plan\n'),
      [`${PLANS_DIR}/2026-10-07-escape\u001b[2J.yaml`]: planFile('downbeat: 2\nname: escape-plan\n'),
      [`${PLANS_DIR}/2026-10-08-delete\u007f.yaml`]: planFile('downbeat: 2\nname: delete-plan\n'),
    }
  }

  /** The demo run awaiting merge, another plan's run still running, and a run quiet for ten days whose status is unread. */
  function runsToFinish(): Files {
    const old = relocated(liveRun({}, { status: 'merged', active: {} }), ROOT, OLD_RUN)
    for (const file of Object.values(old)) file.mtimeMs = NOW - 10 * 86_400_000
    return { ...liveRun({}, { status: 'awaiting-merge', active: {} }), ...relocated(liveRun(), ROOT, OTHER_RUN), ...old }
  }

  /** The prompt box with the cursor at the end of `text`, the token being its last word. */
  function promptBox(text: string) {
    const start = text.search(/\S+$/)
    return { text, cursor: text.length, token: text.slice(start), start }
  }

  // The testing kit's Engine type does not list prompt.autocomplete yet, though the engine raises it.
  function promptAutocompleteOf($: Engine): EngineCall<'prompt.autocomplete'> {
    const prompt = $.prompt as unknown as { autocomplete: EngineCall<'prompt.autocomplete'> }
    return e => prompt.autocomplete(e)
  }

  async function typed($: Engine, text: string): Promise<readonly PromptAutocompleteSuggestion[]> {
    return (await promptAutocompleteOf($)(promptBox(text))).suggestions
  }

  async function startedWith($: Engine, on: On, files: Files, options: Parameters<typeof world>[2] = {}) {
    const started = world(on, files, options)
    await start($, started.clock)
    return started
  }

  test('offers v2 plans by path with their name and run status, leaving out notes, files without the plan marker, bad names and unwritable file names', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/orchestrate d')).toEqual([OTHER_ROW, DEMO_ROW])
  })

  test('offers plans with the deck turned off', { options: { deck: 'off' } }, async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/orchestrate d')).toEqual([OTHER_ROW, DEMO_ROW])
  })

  test('matches a plan by a word inside its path or by its name', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/orchestrate plan-2')).toEqual([OTHER_ROW])
    expect(await typed($, '/orchestrate DEMO-p')).toEqual([DEMO_ROW])
    expect(await typed($, '/orchestrate emo')).toEqual([])
  })

  test('offers plans after --auto and the --engine= form', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/orchestrate --engine=workflow d')).toEqual([OTHER_ROW, DEMO_ROW])
    expect(await typed($, '/orchestrate --auto --engine=serial d')).toEqual([OTHER_ROW, DEMO_ROW])
  })

  test('offers a plan by its absolute path when it lies outside the session root', async ($, on) => {
    const files: Files = { ...liveRun(), ...planFiles(), [`${ROOT}/sub/.keep`]: { text: '', mtimeMs: NOW } }
    await startedWith($, on, files, { root: `${ROOT}/sub` })
    expect(await typed($, '/orchestrate d')).toEqual([
      { ...OTHER_ROW, text: `${ROOT}/${OTHER_PLAN}`, label: `${ROOT}/${OTHER_PLAN}` },
      { ...DEMO_ROW, text: `${ROOT}/${DEMO_PLAN}`, label: `${ROOT}/${DEMO_PLAN}` },
    ])
  })

  test('drops the row the token already spells', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, `/orchestrate ${DEMO_PLAN}`)).toEqual([])
  })

  test('offers runs to finalize as the first /finalize-plan argument, by run directory with status and merged count', async ($, on) => {
    await startedWith($, on, { ...runsToFinish(), ...planFiles() })
    expect(await typed($, '/finalize-plan .')).toEqual([
      { text: `.downbeat/runs/${RUN}`, label: RUN, description: 'awaiting-merge · 1/4 merged' },
      { text: `.downbeat/runs/${OLD_RUN}`, label: OLD_RUN, description: 'dormant · status not read' },
    ])
  })

  test('offers runs to resume after --resume, the session-bound run marked', async ($, on) => {
    const files: Files = { ...runsToFinish(), [BINDING]: { text: JSON.stringify({ runDir: `${ROOT}/.downbeat/runs/${OTHER_RUN}` }), mtimeMs: NOW } }
    await startedWith($, on, files)
    expect(await typed($, '/orchestrate --resume .')).toEqual([
      { text: `.downbeat/runs/${OTHER_RUN}`, label: OTHER_RUN, description: 'running · 1/4 merged · this session' },
      { text: `.downbeat/runs/${OLD_RUN}`, label: OLD_RUN, description: 'dormant · status not read' },
    ])
  })

  test('offers an abandoned run neither to resume nor to finalize', async ($, on) => {
    const abandoned = relocated(liveRun({}, { status: 'abandoned', active: {} }), ROOT, 'abandoned-plan-abcabcabcabc')
    await startedWith($, on, { ...liveRun(), ...abandoned })
    expect(await typed($, '/orchestrate --resume .')).toEqual([{ text: `.downbeat/runs/${RUN}`, label: RUN, description: 'running · 1/4 merged' }])
    expect(await typed($, '/finalize-plan .')).toEqual([])
  })

  test('answers this install\'s own prefix', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/downbeat:orchestrate d')).toEqual([OTHER_ROW, DEMO_ROW])
  })

  test('leaves a command under another plugin\'s prefix to that plugin', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/downbeat-dev:orchestrate d')).toEqual([])
    expect(await typed($, '/other:finalize-plan .')).toEqual([])
  })

  test('adds only the rows a second install did not, after its rows', async ($, on) => {
    const secondInstall = [{ text: DEMO_PLAN, label: DEMO_PLAN, description: 'demo-plan · run running' }]
    await startedWith($, on, { ...liveRun(), ...planFiles() }, { prior: secondInstall })
    expect(await typed($, '/orchestrate d')).toEqual([...secondInstall, OTHER_ROW])
  })

  test('passes the rows beneath on unchanged where it adds none', async ($, on) => {
    const beneath = [{ text: '#123', label: 'issue 123' }]
    await startedWith($, on, { ...liveRun(), ...planFiles() }, { prior: beneath })
    expect(await typed($, '/orchestrate --auto -')).toEqual(beneath)
  })

  test('offers plans after --journeys= for /qa', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/qa --url=http://localhost:3000 --journeys=d')).toEqual([
      { ...OTHER_ROW, text: `--journeys=${OTHER_PLAN}` },
      { ...DEMO_ROW, text: `--journeys=${DEMO_PLAN}` },
    ])
  })

  test('offers plans after --qa= for /ship', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/ship --qa=docs/dev/demo/plans/2026-10-01')).toEqual([{ ...DEMO_ROW, text: `--qa=${DEMO_PLAN}` }])
  })

  test('offers plans after /review --plan and /review spec', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/review code --base main --plan d')).toEqual([OTHER_ROW, DEMO_ROW])
    expect(await typed($, '/review spec d')).toEqual([OTHER_ROW, DEMO_ROW])
  })

  test('offers nothing while the command name is typed', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/orchestr')).toEqual([])
    expect(await typed($, '/orchestrate')).toEqual([])
  })

  test('offers nothing for a flag in the plan position', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/orchestrate --a')).toEqual([])
    expect(await typed($, '/finalize-plan --a')).toEqual([])
  })

  test('offers nothing once /orchestrate has its plan', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, `/orchestrate ${DEMO_PLAN} d`)).toEqual([])
  })

  test('offers nothing for a word after a flag, which /finalize-plan does not take', async ($, on) => {
    await startedWith($, on, { ...runsToFinish(), ...planFiles() })
    expect(await typed($, '/finalize-plan --auto d')).toEqual([])
  })

  test('offers nothing in plain text', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, 'look at d')).toEqual([])
  })

  test('offers nothing for the /review --base value', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/review --base d')).toEqual([])
  })

  test('offers nothing for a /review code argument', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/review code d')).toEqual([])
  })

  test('offers nothing for the /review --stage value after --plan', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, `/review --plan ${DEMO_PLAN} --stage d`)).toEqual([])
  })

  test('offers nothing after /review spec has its plan', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, `/review spec ${DEMO_PLAN} d`)).toEqual([])
  })

  test('offers nothing after --plan in the /review spec and --resume forms, which take no flags', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/review spec --plan d')).toEqual([])
    expect(await typed($, '/review --resume .downbeat/reviews/r1 --plan d')).toEqual([])
    expect(await typed($, '/review --plan d')).toEqual([OTHER_ROW, DEMO_ROW])
  })

  test('offers nothing for the /review --resume value', async ($, on) => {
    await startedWith($, on, { ...runsToFinish(), ...planFiles() })
    expect(await typed($, '/review --resume d')).toEqual([])
  })

  test('offers nothing for a bare /qa argument', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/qa d')).toEqual([])
  })

  test('offers nothing for the /qa --url= value', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/qa --url=d')).toEqual([])
  })

  test('offers nothing for a bare /ship argument', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/ship d')).toEqual([])
  })

  test('offers nothing for a word after /ship --qa without its =', async ($, on) => {
    await startedWith($, on, { ...liveRun(), ...planFiles() })
    expect(await typed($, '/ship --qa d')).toEqual([])
  })

  test('offers nothing once /orchestrate --resume has its run', async ($, on) => {
    await startedWith($, on, { ...runsToFinish(), ...planFiles() })
    expect(await typed($, `/orchestrate --resume ${RUN_DIR} d`)).toEqual([])
  })

  test('offers nothing once /finalize-plan has its run', async ($, on) => {
    await startedWith($, on, { ...runsToFinish(), ...planFiles() })
    expect(await typed($, `/finalize-plan ${RUN_DIR} d`)).toEqual([])
  })

  test('touches no file and logs or writes nothing while answering', async ($, on) => {
    const { seen } = await startedWith($, on, { ...runsToFinish(), ...planFiles() })
    const before = { reads: [...seen.reads], lists: [...seen.lists], logs: [...seen.logs], writes: [...seen.writes] }
    for (const text of ['/orchestrate d', '/orchestrate --resume .', '/finalize-plan .', '/qa --journeys=d', '/review --plan d', 'look at d']) await typed($, text)
    expect({ reads: seen.reads, lists: seen.lists, logs: seen.logs, writes: seen.writes }).toEqual(before)
  })

  test('lists the plans again on a discovery pass without reading an unchanged plan again', async ($, on) => {
    const { seen, clock } = await startedWith($, on, { ...liveRun(), ...planFiles() })
    const listsBefore = seen.lists.filter(path => path === PLANS_DIR).length
    await clock.advance(35_000)
    expect(seen.lists.filter(path => path === PLANS_DIR).length).toBe(listsBefore + 1)
    expect(seen.reads.filter(path => path === `${ROOT}/${DEMO_PLAN}`)).toHaveLength(1)
  })

  test('reads a changed plan once at the next discovery pass and offers its new name', async ($, on) => {
    const files = { ...liveRun(), ...planFiles() }
    const { seen, clock } = await startedWith($, on, files)
    files[`${ROOT}/${OTHER_PLAN}`] = { text: 'downbeat: 2\nname: renamed-plan\n', mtimeMs: NOW + MIN }
    expect(await typed($, '/orchestrate plan-2')).toEqual([OTHER_ROW])
    await clock.advance(35_000)
    expect(await typed($, '/orchestrate plan-2')).toEqual([{ ...OTHER_ROW, description: 'renamed-plan · no run' }])
    await clock.advance(35_000)
    expect(seen.reads.filter(path => path === `${ROOT}/${OTHER_PLAN}`)).toHaveLength(2)
  })

  test('forgets a plan file that is gone at the next discovery pass', async ($, on) => {
    const files = { ...liveRun(), ...planFiles() }
    const { clock } = await startedWith($, on, files)
    without(files, `${ROOT}/${OTHER_PLAN}`)
    await clock.advance(35_000)
    expect(await typed($, '/orchestrate d')).toEqual([DEMO_ROW])
  })

  test('offers nothing in a headless session', async ($, on) => {
    const { clock } = world(on, { ...liveRun(), ...planFiles() })
    await start($, clock, false)
    expect(await typed($, '/orchestrate d')).toEqual([])
  })
})
