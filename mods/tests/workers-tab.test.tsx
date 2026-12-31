// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The Workers tab: one row per request of the
// focused run, grouped by stage in plan order, with what was planned and served, a time lane, how long it ran and the
// flags that need the person, over the real resilience run at the measured widths and over workers this process saw
// spawn, bind, retry and end; the rows behind it, numbered by the overlay's one join as the debug lines are, each flagged
// when an attempt was spawned outside the planned model's family; its key,
// Button and badge; each row's name a Button to its worker or agent card; redraws kept to the focused run; an agent with no end seen for five quiet minutes drawn as such
// unless it is this session's own attempt; another session's workers followed as that session stores them; one
// retried request told alike by the stored overlay, the tab, the worker card and the stage's drill-down, live, after a
// reload and while another session writes the store; and every credential in a worker's label, previews and end
// reason drawn as «redacted», each preview the same in both panes.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentSpawnInput, On, ToolCallInput, TurnCompleteInput } from 'claude-code'
import type { DownbeatProgressRequest as RequestRecord, DownbeatProgressRun as Run, DownbeatProgressRunDetail as RunDetail } from '../progress/types.ts'
import { ROOT, SID, start, turnEnds, world, type Files, type WorldOptions } from './kit/world.ts'
import { PARTS, WHOLE_MOST_PARTS_TIMES, elapsedTime, leastReadings, timedMs, wholeInParts } from './kit/timing.ts'
import { REAL_RUNS, SYNTHETIC_VARIANTS, fileText, loadRun, requestId, withFile, withJournal, withRequest, withoutFiles, type LoadedRun } from './kit/fixtures.ts'
import { DECK_SIZES, buttonsOf, dataCharactersOf, drawingProblems, drawnRows, glyphProblems, mountDeck, mountDetail, panelRows, panelTitles, type DeckSize } from './kit/render.ts'
import {
  attributionLine, downbeatBind, downbeatSpawn, overlayOf, QUIET_FROM_MS, WorkerOverlay, WORKERS_STORE_KEY, type StoredWorker, type WorkerAgent, type WorkerAttribution,
  type WorkersStore,
} from '../workers/overlay.ts'
import {
  laneFill, laneSpan, modelFamily, NO_END_SEEN, phaseOf, servedBelowPlan, unattributedRows, workerRows, type WorkerAttemptsSource, type WorkerRow,
} from '../workers/rows.ts'
import { deckSignature, focusedWorkers, type DeckModel } from '../deck/view.tsx'
import { workerTimeText } from '../deck/worker-cells.ts'
import { workersBadge } from '../deck/workers-tab.tsx'
import { initialDeckState } from '../deck/state.ts'
import { REDACTED } from '../deck/redact.ts'

const SECOND = 1_000
const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** Long enough for the detail to read every request file of the resilience run, at the read budget of each scan. */
const SETTLE_MS = 150_000
const COMPOSER = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } }
const DOCK_57 = DECK_SIZES['dock 57']
const DOCK_71 = DECK_SIZES['dock 71']
const WIDE_110 = DECK_SIZES['wide 110']
const WIDE_126 = DECK_SIZES['wide 126']
const MINI = DECK_SIZES['inline 126x13 (mini)']
const MEASURED_SIZES: Record<string, DeckSize> = { 'dock 57': DOCK_57, 'dock 71': DOCK_71, 'wide 110': WIDE_110, 'wide 126': WIDE_126 }
const WORKER_ROW = /^│ [◐◌◦✓✗○] /
/** The rows the detail pane asks for inline: the fewest that draw it in full. */
const DETAIL_ROWS = 20

const openDeck = ($: Engine) => $.command.run({ command: 'downbeat-deck', args: '', ...COMPOSER })

/** The run's files beneath the plugin at the run's own time, the session started, the deck opened and settled. */
async function deckOver($: Engine, on: On, files: Files, now: number, options: WorldOptions = {}) {
  const session = world(on, files, options)
  await session.clock.set(now)
  await start($, session.clock)
  await openDeck($)
  await session.clock.advance(SETTLE_MS)
  return session
}

/** Shows the Workers tab by pressing its Button, as its hotkey does; the deck keeps it for every later drawing. */
async function showWorkers($: Engine) {
  const ui = await mountDeck($, DOCK_71)
  await ui.press({ key: 'tab-workers' })
  await ui.unmount()
}

async function drawnAt($: Engine, size: DeckSize): Promise<unknown> {
  const ui = await mountDeck($, size)
  const drawn = await ui.drawn()
  await ui.unmount()
  return drawn
}

/** The resilience run, its journal fresh and awaiting merge so it stays listed while every request file reads. */
const resilienceRun = (): LoadedRun => withJournal(loadRun(REAL_RUNS.resilience), journal => {
  journal.status = 'awaiting-merge'
})

/** The stage ids of the run's plan revision, in plan order. */
function planStageIds(run: LoadedRun): string[] {
  const planFile = Object.keys(run.files).map(path => path.slice(run.runDir.length + 1)).find(path => path.startsWith('plan-revision-')) ?? 'plan.yaml'
  return [...fileText(run, planFile).matchAll(/^ {2}- id: '?([^'\n]+)'?$/gm)].map(match => match[1] ?? '')
}

/** Each request file's stage, by request id. */
function requestStages(run: LoadedRun): Map<string, string> {
  const stages = new Map<string, string>()
  for (const [path, file] of Object.entries(run.files)) {
    const id = /\/requests\/([0-9a-f]{32})\.json$/.exec(path)?.[1]
    if (id) stages.set(id, (JSON.parse(file.text) as { dispatch: { controller: { stage: string } } }).dispatch.controller.stage)
  }
  return stages
}

const headerRowOf = (rows: readonly string[]): string => rows.find(row => row.startsWith('│   WORKER')) ?? ''

describe('the resilience run at the measured widths', () => {
  for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
    test(`draws one row per request at ${sizeName}, a panel per stage in plan order, every row within the width`, async ($, on) => {
      const run = resilienceRun()
      await deckOver($, on, run.files, run.now)
      await showWorkers($)
      const drawn = await drawnAt($, size)
      const rows = drawnRows(drawn)
      const problems = drawingProblems(drawn, size.bodyColumns, dataCharactersOf(Object.values(run.files).map(file => file.text)))
      expect(problems, `${problems.join('\n')}\n\n${rows.join('\n')}`).toEqual([])
      const stages = [...requestStages(run).values()]
      expect(rows.filter(row => WORKER_ROW.test(row))).toHaveLength(stages.length)
      const stageIds = [...planStageIds(run), '_integration'].filter(id => stages.includes(id))
      const titles = panelTitles(rows)
      expect(titles.map(title => title.split(' ')[0])).toEqual(stageIds)
      for (const [index, id] of stageIds.entries()) {
        const count = stages.filter(stage => stage === id).length
        expect(panelRows(rows, titles[index] ?? '').filter(row => WORKER_ROW.test(row)), id).toHaveLength(count)
        if (size.bodyColumns >= WIDE_126.bodyColumns) expect(titles[index]).toEndWith(`· ${count} workers`)
      }
      expect(rows).toContain(`◐ 0 live · ${stages.length - 3} done`)
    })
  }

  test('drops the lane first as the width shrinks, then the served effort, and keeps the plan and the time', async ($, on) => {
    const run = resilienceRun()
    await deckOver($, on, run.files, run.now)
    await showWorkers($)
    const columnsAt = async (size: DeckSize) => {
      const header = headerRowOf(drawnRows(await drawnAt($, size)))
      return ['PLANNED', 'SERVED', 'TIMELINE', 'TIME '].filter(name => header.includes(name))
    }
    expect(await columnsAt(WIDE_126)).toEqual(['PLANNED', 'SERVED', 'TIMELINE', 'TIME '])
    expect(await columnsAt(WIDE_110)).toEqual(['PLANNED', 'SERVED', 'TIMELINE', 'TIME '])
    expect(await columnsAt(DOCK_71)).toEqual(['PLANNED', 'SERVED', 'TIME '])
    expect(await columnsAt(DOCK_57)).toEqual(['PLANNED', 'TIME '])
  })

  test('fills each row\'s lane in its phase\'s glyph between dim background, and says what each glyph means', async ($, on) => {
    const run = resilienceRun()
    await deckOver($, on, run.files, run.now)
    await showWorkers($)
    const rows = drawnRows(await drawnAt($, WIDE_126))
    const shown = rows.join('\n')
    expect(rows).toContain('▰ implement  ▮ repair  ░ review  ∙ gap hunt')
    expect(rows.some(row => /^│ ✓ implementer r0 +opus·xhigh +xhigh +─*▰+─* +\d+m +│$/.test(row)), shown).toBe(true)
    expect(rows.some(row => /^│ ✓ correctness r\d .*xhigh +─*░+─* /.test(row)), shown).toBe(true)
    expect(rows.some(row => /^│ [✓○] implementer repair r\d .*xhigh +─*▮+─* /.test(row)), shown).toBe(true)
  })
})

/** An agent id shaped as the engine mints a Workflow agent's. */
const agentIdOf = (n: number): string => `a${n.toString(16).padStart(16, '0')}`

type Kind = 'implementer' | 'reviewer'
type Worker = { agentId: string; kind: Kind; label: string }

const JOINED_RUN = SYNTHETIC_VARIANTS['run running']
const STAGE_1 = requestId('1')
const STAGE_2 = requestId('2')
const QUIET = requestId('3')
const ERRORED = requestId('5')
const SERVED_BELOW = requestId('6')
/** The request 'run running' leaves running, which no worker of this process binds. */
const UNSEEN = requestId('a')

const STAGE_1_WORKER: Worker = { agentId: agentIdOf(1), kind: 'implementer', label: '1: implementer' }
const STAGE_2_WORKER: Worker = { agentId: agentIdOf(2), kind: 'implementer', label: '2: implementer' }
/** A retry of stage 2's implementer: Workflow raises no spawn for it, and it binds the same request again. */
const STAGE_2_RETRY: Worker = { agentId: agentIdOf(5), kind: 'implementer', label: '2: implementer (retry 1)' }
const QUIET_WORKER: Worker = { agentId: agentIdOf(3), kind: 'reviewer', label: '3: correctness' }
const ERRORED_WORKER: Worker = { agentId: agentIdOf(4), kind: 'reviewer', label: '4: security' }
/** The worker of the request served below plan, whose stop record names it. */
const SERVED_BELOW_WORKER: Worker = { agentId: agentIdOf(6), kind: 'reviewer', label: '3: security' }
const UNATTRIBUTED_WORKER: Worker = { agentId: agentIdOf(7), kind: 'implementer', label: 'scratch: helper' }

/** The 'run running' run with the requests the join scenario's workers bind, each in the state its row needs. */
function joinedRun(): LoadedRun {
  let run = JOINED_RUN()
  run = withRequest(run, STAGE_1, { stage: '1', role: 'implementer', model: 'opus', effort: 'high' }, 'running', 10 * MINUTE)
  run = withRequest(run, STAGE_2, { stage: '2', role: 'implementer', model: 'opus', effort: 'xhigh' }, 'running', 10 * MINUTE)
  run = withRequest(run, QUIET, { stage: '3', role: 'correctness', model: 'opus', effort: 'xhigh' }, 'running', 10 * MINUTE)
  run = withRequest(run, ERRORED, { stage: '4', role: 'security', model: 'opus', effort: 'high' }, 'running', 10 * MINUTE)
  run = withRequest(run, SERVED_BELOW, { stage: '3', role: 'security', model: 'opus', effort: 'xhigh' }, 'completed', 20 * MINUTE)
  const stop = { kind: 'SubagentStop', agentId: agentIdOf(6), models: ['claude-opus-4-1'], efforts: ['high'], at: new Date(run.now - 10 * MINUTE).toISOString() }
  return withFile(run, `requests/${SERVED_BELOW}.json.worker-stopped`, JSON.stringify(stop), 10 * MINUTE)
}

const requestPathOf = (run: LoadedRun, id: string): string => `${run.runDir}/requests/${id}.json`

const bindPrompt = (path: string): string => `Bind request ${path} with your scoped MCP bind tool; its instructions are your assigned task.`

function spawnOf(worker: Worker, prompt: string, agentIndex: number): AgentSpawnInput {
  return {
    tool_use_id: 'toolu_workflow', prompt, description: worker.label, subagentType: `downbeat-worker-0123456789ab-${worker.kind}-v2`,
    provider: { plugin: 'user', tier: 'user' }, parentModel: 'claude-opus-4-1', background: true, fork: false, workflow: { runId: 'wf_0123', agentIndex },
  }
}

function bindOf(worker: Worker, requestPath: string): ToolCallInput {
  return { tool: `mcp__downbeat_worker_0123456789ab_v2_${worker.kind}__bind`, requestPath, tool_use_id: `toolu_bind_${worker.agentId}`, agentId: worker.agentId }
}

function readOf(agentId: string, path: string, id: string): ToolCallInput {
  return { tool: 'Read', file_path: path, tool_use_id: id, agentId }
}

function bashOf(agentId: string, command: string, id: string): ToolCallInput {
  return { tool: 'Bash', command, tool_use_id: id, agentId }
}

function erroredEnd(agentId: string): TurnCompleteInput {
  return { answer: '', durationMs: 30 * SECOND, isAborted: false, turnId: `turn-${agentId}`, reason: 'error', agentId }
}

type Session = ReturnType<typeof world>

/** The models a joined scenario's spawns are answered with: opus, as every request of the run plans, or sonnet off it. */
const OPUS_MODEL = 'claude-opus-4-1'
const SONNET_MODEL = 'claude-sonnet-4-5'

/** Spawns `worker` as Workflow does with `prompt`, the agent beneath starting under its id on `model`. */
async function spawnWorker($: Engine, session: Session, worker: Worker, prompt: string, agentIndex: number, model = OPUS_MODEL) {
  session.workers.queuedSpawns.push({ model, agentId: worker.agentId })
  await $.agent.spawn(spawnOf(worker, prompt, agentIndex))
}

/** Spawns `worker` on `model` as Workflow does for `requestPath`, then binds it a second later. */
async function spawnAndBind($: Engine, session: Session, worker: Worker, requestPath: string, agentIndex: number, model = OPUS_MODEL) {
  await spawnWorker($, session, worker, bindPrompt(requestPath), agentIndex, model)
  await session.clock.advance(SECOND)
  await $.tool.call(bindOf(worker, requestPath))
  await session.clock.advance(SECOND)
}

/**
 * The join scenario over `joinedRun`: the quiet reviewer binds, six minutes pass, then stage 1's and stage 2's
 * implementers spawn and bind, stage 2's retry binds and reads a file, a security reviewer binds and its run ends in
 * an error, and a Downbeat worker whose prompt proves no request spawns; then the deck opens on the Workers tab. Each
 * spawn is answered with opus, as its request plans, except those of `sonnetWorkers`, answered with sonnet.
 */
async function joinedSession($: Engine, on: On, sonnetWorkers: readonly Worker[] = []) {
  const run = joinedRun()
  const session = world(on, run.files)
  const modelOf = (worker: Worker) => sonnetWorkers.includes(worker) ? SONNET_MODEL : OPUS_MODEL
  await session.clock.set(run.now)
  await start($, session.clock)
  await spawnAndBind($, session, QUIET_WORKER, requestPathOf(run, QUIET), 1, modelOf(QUIET_WORKER))
  await session.clock.advance(6 * MINUTE)
  await spawnAndBind($, session, STAGE_1_WORKER, requestPathOf(run, STAGE_1), 2, modelOf(STAGE_1_WORKER))
  await spawnAndBind($, session, STAGE_2_WORKER, requestPathOf(run, STAGE_2), 3, modelOf(STAGE_2_WORKER))
  await $.tool.call(bindOf(STAGE_2_RETRY, requestPathOf(run, STAGE_2)))
  await $.tool.call(readOf(STAGE_2_RETRY.agentId, `${ROOT}/mods/deck/view.tsx`, 'toolu_read_retry'))
  await spawnAndBind($, session, ERRORED_WORKER, requestPathOf(run, ERRORED), 4, modelOf(ERRORED_WORKER))
  await $.turn.complete(erroredEnd(ERRORED_WORKER.agentId))
  await spawnWorker($, session, UNATTRIBUTED_WORKER, 'Summarize the open findings.', 5, modelOf(UNATTRIBUTED_WORKER))
  await openDeck($)
  await session.clock.advance(30 * SECOND)
  await showWorkers($)
  return { run, session }
}

/** The worker row of `stage`'s panel that starts with `start` (its glyph and who), and the row drawn under it. */
function workerRowOf(rows: readonly string[], stage: string, start: string): { row: string; next: string } {
  const title = panelTitles(rows).find(candidate => candidate.startsWith(`${stage} `)) ?? `${stage} `
  const inside = panelRows(rows, title)
  const index = inside.findIndex(row => row.startsWith(`│ ${start} `))
  return { row: inside[index] ?? '', next: inside[index + 1] ?? '' }
}

describe('workers this process saw', () => {
  test('flags stage 2\'s request with its retry and draws its newest preview under it at 71 columns, not at 57', async ($, on) => {
    await joinedSession($, on)
    const at71 = drawnRows(await drawnAt($, DOCK_71))
    const stage2At71 = workerRowOf(at71, '2', '◐ implementer r0')
    expect(stage2At71.row, at71.join('\n')).toContain('retry 1')
    expect(stage2At71.next).toMatch(/^│ {3}↳ Read view\.tsx +│$/)
    const at57 = drawnRows(await drawnAt($, DOCK_57))
    const stage2At57 = workerRowOf(at57, '2', '◐ implementer r0')
    expect(stage2At57.row, at57.join('\n')).toContain('retry 1')
    expect(at57.some(row => row.includes('↳'))).toBe(false)
  })

  test('flags a running request with no attempt, a quiet one, one whose newest attempt ended in an error, and one served below plan', async ($, on) => {
    await joinedSession($, on)
    for (const size of [DOCK_71, WIDE_126]) {
      const rows = drawnRows(await drawnAt($, size))
      const shown = rows.join('\n')
      expect(workerRowOf(rows, '4', '◐ implementer r0').row, shown).toContain('no live events')
      expect(workerRowOf(rows, '3', '◐ correctness r0').row, shown).toContain('quiet 6m')
      expect(workerRowOf(rows, '4', '◐ security r0').row, shown).toContain('ended error')
      expect(workerRowOf(rows, '3', '✓ security r0').row, shown).toContain('served high < xhigh')
      expect(workerRowOf(rows, '1', '◐ implementer r0').row, shown).not.toMatch(/quiet|retry|ended|served|no live events/)
    }
  })

  test('keeps the retry count and the quiet time beside the off-plan flag of workers spawned on sonnet, at every measured width', async ($, on) => {
    await joinedSession($, on, [STAGE_2_WORKER, QUIET_WORKER])
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = drawnRows(await drawnAt($, size))
      const shown = `${sizeName}\n${rows.join('\n')}`
      expect(workerRowOf(rows, '2', '◐ implementer r0').row, shown).toContain('spawned sonnet ≠ opus · retry 1')
      expect(workerRowOf(rows, '3', '◐ correctness r0').row, shown).toContain('quiet 6m · spawned sonnet ≠ opus')
    }
  })

  test('draws served below plan beside the off-plan flag of a finished worker spawned on sonnet, at 71 and 126 columns', async ($, on) => {
    const { run, session } = await joinedSession($, on, [STAGE_2_WORKER, QUIET_WORKER])
    await spawnAndBind($, session, SERVED_BELOW_WORKER, requestPathOf(run, SERVED_BELOW), 6, SONNET_MODEL)
    await $.turn.complete({ answer: '', durationMs: 30 * SECOND, isAborted: false, turnId: 'turn-served-below', reason: 'answer', agentId: SERVED_BELOW_WORKER.agentId })
    await session.clock.advance(2 * SECOND)
    for (const size of [DOCK_71, WIDE_126]) {
      const rows = drawnRows(await drawnAt($, size))
      expect(workerRowOf(rows, '3', '✓ security r0').row, rows.join('\n')).toContain('spawned sonnet ≠ opus · served high < xhigh')
    }
  })

  test('gives long flags the plan\'s and the served effort\'s room from 71 columns down and the time\'s at 57, keeping every column wider', async ($, on) => {
    await joinedSession($, on, [STAGE_2_WORKER, QUIET_WORKER])
    const columnsAt = async (size: DeckSize) => {
      const header = headerRowOf(drawnRows(await drawnAt($, size)))
      return ['PLANNED', 'SERVED', 'TIMELINE', 'TIME '].filter(name => header.includes(name))
    }
    expect(await columnsAt(WIDE_126)).toEqual(['PLANNED', 'SERVED', 'TIMELINE', 'TIME '])
    expect(await columnsAt(WIDE_110)).toEqual(['PLANNED', 'SERVED', 'TIMELINE', 'TIME '])
    expect(await columnsAt(DOCK_71)).toEqual(['TIME '])
    expect(await columnsAt(DOCK_57)).toEqual([])
  })

  test('shows the served effort from the stop record, and - where no stop record says', async ($, on) => {
    await joinedSession($, on)
    const rows = drawnRows(await drawnAt($, WIDE_126))
    expect(workerRowOf(rows, '3', '✓ security r0').row).toMatch(/^│ ✓ security r0 +opus·xhigh +high +/)
    expect(workerRowOf(rows, '2', '◐ implementer r0').row).toMatch(/^│ ◐ implementer r0 +opus·xhigh +- +/)
  })

  test('lists a Downbeat worker whose spawn proves no request in its own panel', async ($, on) => {
    await joinedSession($, on)
    const rows = drawnRows(await drawnAt($, DOCK_71))
    const unattributed = panelRows(rows, 'UNATTRIBUTED · 1 agent')
    expect(unattributed, rows.join('\n')).toHaveLength(1)
    expect(unattributed[0]).toMatch(/^│ ◐ scratch: helper +<1m +no activity yet +│$/)
  })

  test('passes the kit\'s glyph, hotkey, width and floor checks at every size with the overlay drawn', async ($, on) => {
    const { run } = await joinedSession($, on)
    const dataCharacters = dataCharactersOf([...Object.values(run.files).map(file => file.text), UNATTRIBUTED_WORKER.label])
    for (const [sizeName, size] of Object.entries(DECK_SIZES)) {
      const drawn = await drawnAt($, size)
      const problems = drawingProblems(drawn, size.bodyColumns, dataCharacters)
      expect(problems, `${sizeName}: ${problems.join('\n')}\n\n${drawnRows(drawn).join('\n')}`).toEqual([])
    }
  })

  test('flags no retry for a retry whose bind was refused, and flags it once a bind of the retry is answered', async ($, on) => {
    const run = joinedRun()
    const session = world(on, run.files)
    await session.clock.set(run.now)
    await start($, session.clock)
    await spawnAndBind($, session, STAGE_2_WORKER, requestPathOf(run, STAGE_2), 1)
    const retryBind = bindOf(STAGE_2_RETRY, requestPathOf(run, STAGE_2))
    session.workers.toolAnswers.set(retryBind.tool, { isError: true, result: 'Worker request is completed, stopped or superseded' })
    await $.tool.call(retryBind)
    await openDeck($)
    await session.clock.advance(30 * SECOND)
    await showWorkers($)
    const refused = drawnRows(await drawnAt($, DOCK_71))
    expect(workerRowOf(refused, '2', '◐ implementer r0').row, refused.join('\n')).not.toContain('retry')
    session.workers.toolAnswers.clear()
    await $.tool.call(retryBind)
    await session.clock.advance(2 * SECOND)
    const answered = drawnRows(await drawnAt($, DOCK_71))
    expect(workerRowOf(answered, '2', '◐ implementer r0').row, answered.join('\n')).toContain('retry 1')
    expect(session.seen.logs.filter(line => line.startsWith(`downbeat worker ${STAGE_2_RETRY.agentId} `))).toEqual([
      `downbeat worker ${STAGE_2_RETRY.agentId} bound ${STAGE_2} attempt 2 via bind`,
    ])
  })

  test('counts the live and finished workers in the mini, then shows the first flagged row in plan order, whatever its flag', async ($, on) => {
    await joinedSession($, on)
    const rows = drawnRows(await drawnAt($, MINI))
    expect(rows[1], rows.join('\n')).toMatch(/^◐ 5 live · \d+ done$/)
    expect(rows[2]).toMatch(/^◐ 2 implementer r0 {2}retry 1$/)
    expect(rows.length).toBeLessThanOrEqual(8)
  })

  test('o on the tab opens the worker card of the first flagged row in plan order', async ($, on) => {
    const { session } = await joinedSession($, on)
    const ui = await mountDeck($, DOCK_71)
    const open = await ui.find({ key: 'open' })
    expect(open?.props).toMatchObject({ hotkey: 'o', label: 'Open' })
    expect(open?.props.dimColor).toBeUndefined()
    await ui.press({ key: 'open' })
    expect(session.seen.openRequests.at(-1)).toEqual({ id: 'downbeat-detail', title: 'Downbeat › worker', rows: DETAIL_ROWS, focus: true })
    expect(drawnRows(await detailDrawnAt($, DOCK_71))[0]).toMatch(/^‹ b: back {2}Worker 2 implementer r0 · running$/)
  })
})

describe('the tab', () => {
  test('is reached by its Button, which carries hotkey 2, and labels itself with the live workers', async ($, on) => {
    const run = JOINED_RUN()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    const button = await ui.find({ key: 'tab-workers' })
    expect(button?.props.hotkey).toBe('2')
    expect(button?.props.label).toBe('Workers·1')
    await ui.press({ key: 'tab-workers' })
    expect((await ui.find({ key: 'tab-workers' }))?.props.label).toBe('[Workers·1]')
    const drawn = await ui.drawn()
    expect(drawnRows(drawn)).toContainEqual(expect.stringMatching(/^│ ◐ implementer r0 +opus·medium +\d+m +no live events +│$/))
    expect(buttonsOf(drawn).filter(button => button.props?.hotkey === '2')).toHaveLength(1)
  })

  for (const live of [2, 3]) {
    test(`labels itself with the count of its ${live} live workers`, async ($, on) => {
      let run = JOINED_RUN()
      for (let index = 1; index < live; index++) run = withRequest(run, requestId(String(index)), { stage: '3', role: `reviewer-${index}`, model: 'opus', effort: 'high' }, 'running')
      await deckOver($, on, run.files, run.now)
      const ui = await mountDeck($, DOCK_71)
      expect((await ui.find({ key: 'tab-workers' }))?.props.label).toBe(`Workers·${live}`)
      await ui.press({ key: 'tab-workers' })
      expect(drawnRows(await ui.drawn())).toContainEqual(expect.stringMatching(new RegExp(`^◐ ${live} live · \\d+ done`)))
    })
  }

  test('labels itself without a count while no worker runs', async ($, on) => {
    const run = resilienceRun()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    expect((await ui.find({ key: 'tab-workers' }))?.props.label).toBe('Workers')
  })
})

describe('row Buttons', () => {
  test('draws each request row\'s name as a Button with no hotkey, in the row\'s own text and colours', async ($, on) => {
    const { run } = await joinedSession($, on)
    for (const size of [DOCK_57, WIDE_126]) {
      const drawn = await drawnAt($, size)
      const buttons = buttonsOf(drawn).filter(button => String(button.props?.key).startsWith('open-worker-'))
      const requests = [...requestStages(run).keys()]
      expect(buttons.map(button => button.props?.key).sort()).toEqual(requests.map(id => `open-worker-${id}`).sort())
      expect(buttons.every(button => button.props?.hotkey === undefined && button.props?.dimColor === undefined)).toBe(true)
      expect(buttons.find(button => button.props?.key === `open-worker-${QUIET}`)?.props?.label).toBe('correctness r0')
      expect(workerRowOf(drawnRows(drawn), '3', '◐ correctness r0').row).toContain('quiet 6m')
    }
  })

  test('a row\'s Button opens its worker card, the newest attempt this process saw marked, each numbered as its debug line', async ($, on) => {
    const { session } = await joinedSession($, on)
    expect(session.seen.logs.filter(line => line.includes(` bound ${STAGE_2} `))).toEqual([
      `downbeat worker ${STAGE_2_WORKER.agentId} bound ${STAGE_2} attempt 1 via spawn`,
      `downbeat worker ${STAGE_2_WORKER.agentId} bound ${STAGE_2} attempt 1 via bind`,
      `downbeat worker ${STAGE_2_RETRY.agentId} bound ${STAGE_2} attempt 2 via bind`,
    ])
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: `open-worker-${STAGE_2}` })
    expect(session.seen.openRequests.at(-1)).toEqual({ id: 'downbeat-detail', title: 'Downbeat › worker', rows: DETAIL_ROWS, focus: true })
    const detail = await mountDetail($, DOCK_71)
    const attempts = panelRows(drawnRows(await detail.drawn()), 'ATTEMPTS · 2')
    expect(attempts[0]).toMatch(/^│ {3}#1 {2}a000…0002 \d\d:\d\d - +retried +│$/)
    expect(attempts[2]).toMatch(/^│ ▸ #2 {2}a000…0005 \d\d:\d\d \S+ +running +│$/)
  })

  test('draws the name of an agent no request proves as a Button with no hotkey, in its own row', async ($, on) => {
    await joinedSession($, on)
    for (const size of [DOCK_57, WIDE_126]) {
      const drawn = await drawnAt($, size)
      const buttons = buttonsOf(drawn).filter(button => String(button.props?.key).startsWith('open-agent-'))
      expect(buttons.map(button => button.props?.key)).toEqual([`open-agent-${UNATTRIBUTED_WORKER.agentId}`])
      expect(buttons[0]?.props).toMatchObject({ label: 'scratch: helper' })
      expect(buttons[0]?.props?.hotkey).toBeUndefined()
      expect(buttons[0]?.props?.dimColor).toBeUndefined()
      expect(panelRows(drawnRows(drawn), 'UNATTRIBUTED · 1 agent')).toEqual([expect.stringMatching(/^│ ◐ scratch: helper +<1m +no activity yet +│$/)])
    }
  })

  test('an agent row\'s Button opens the agent\'s card, and b from it returns to the deck', async ($, on) => {
    const { session } = await joinedSession($, on)
    await pressIn(mountDeck, $, `open-agent-${UNATTRIBUTED_WORKER.agentId}`)
    expect(session.seen.openRequests.at(-1)).toEqual({ id: 'downbeat-detail', title: 'Downbeat › agent', rows: DETAIL_ROWS, focus: true })
    const card = drawnRows(await detailDrawnAt($, DOCK_71))
    expect(card[0], card.join('\n')).toBe('‹ b: back  Agent scratch: helper · running')
    expect(panelRows(card, 'AGENT · scratch: helper')).toContainEqual(expect.stringMatching(new RegExp(`^│ agent {6}${UNATTRIBUTED_WORKER.agentId} +│$`)))
    expect(panelRows(card, 'AGENT · scratch: helper')).toContainEqual(expect.stringMatching(/^│ joined via spawn, no request of the run holds it +│$/))
    await pressIn(mountDetail, $, 'back')
    expect(session.seen.openRequests.at(-1)?.id).toBe('downbeat-deck')
  })
})

describe('redraws', () => {
  test('a worker of a run not in focus causes no redraw, and one of the focused run one', async ($, on) => {
    const redraws = { count: 0 }
    on('ui.invalidate', ($, e, next) => (redraws.count += 1, next(e)))
    const run = JOINED_RUN()
    const options: WorldOptions = {}
    const session = await deckOver($, on, run.files, run.now, options)
    await showWorkers($)
    await drawnAt($, DOCK_71)
    await session.clock.advance(5 * SECOND)
    options.clockTime = session.clock.now()
    const elsewhere = `${ROOT}/.downbeat/runs/other-plan-ba9876543210/requests/${requestId('b')}.json`
    const elsewhereWorker = { ...STAGE_1_WORKER, agentId: agentIdOf(20) }
    const before = redraws.count
    await spawnAndBind($, session, elsewhereWorker, elsewhere, 1)
    for (let index = 0; index < 5; index += 1) {
      await $.tool.call(readOf(elsewhereWorker.agentId, `${ROOT}/src/file-${index}.ts`, `toolu_elsewhere_${index}`))
      await session.clock.advance(SECOND)
    }
    expect(redraws.count - before).toBe(0)
    await spawnAndBind($, session, { ...STAGE_1_WORKER, agentId: agentIdOf(21) }, requestPathOf(run, UNSEEN), 2)
    await session.clock.advance(3 * SECOND)
    expect(redraws.count - before).toBe(1)
  })

  test('a burst of the focused run\'s worker calls redraws at most once a second', async ($, on) => {
    const redraws = { count: 0 }
    on('ui.invalidate', ($, e, next) => (redraws.count += 1, next(e)))
    const run = JOINED_RUN()
    const session = await deckOver($, on, run.files, run.now)
    await showWorkers($)
    await drawnAt($, DOCK_71)
    const worker = { ...STAGE_1_WORKER, agentId: agentIdOf(22) }
    await spawnAndBind($, session, worker, requestPathOf(run, UNSEEN), 1)
    await session.clock.advance(2 * SECOND)
    const before = redraws.count
    const calls = 200
    const burstMs = 4 * SECOND
    for (let index = 0; index < calls; index += 1) {
      await $.tool.call(readOf(worker.agentId, `${ROOT}/src/file-${index}.ts`, `toolu_burst_${index}`))
      await session.clock.advance(burstMs / calls)
    }
    const count = redraws.count - before
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThanOrEqual(burstMs / SECOND + 1)
  })
})

const T0 = Date.parse('2026-10-15T08:00:00Z')

function request(id: string, over: Partial<RequestRecord> = {}): RequestRecord {
  return { id, stage: '1', role: 'implementer', round: 0, generation: 0, planned: { model: 'opus', effort: 'high' }, state: 'completed', lastTouchMs: T0, ...over }
}

const NO_ATTEMPTS: WorkerAttemptsSource = { attempts: () => [], unattributed: () => [] }

const agent = (n: number, over: Partial<WorkerAgent> = {}): WorkerAgent => ({ agentId: agentIdOf(n), spawnedAt: T0 + n * SECOND, lastActiveAt: T0 + n * SECOND, previews: [], ...over })

const ROWS_RUN_ID = 'demo-plan-0123456789ab'

/** The overlay's join, of a run whose only request is 'r', over `agents`. */
const joinOf = (agents: readonly WorkerAgent[]): WorkerAttemptsSource => new WorkerOverlay(agents).runWorkers(ROWS_RUN_ID, new Set(['r']))

function rowOf(record: RequestRecord, overlay: WorkerAttemptsSource = NO_ATTEMPTS, now = T0 + 10 * MINUTE): WorkerRow {
  const [row] = workerRows([record], overlay, now)
  if (!row) throw new Error(`no row for ${record.id}`)
  return row
}

const flagTexts = (row: WorkerRow): string[] => row.flags.map(flag => flag.text)

describe('worker rows', () => {
  test('names each phase: implement at round 0, repair after it, the gate\'s gap hunt, review otherwise', () => {
    expect(phaseOf({ role: 'implementer', round: 0 })).toBe('implement')
    expect(phaseOf({ role: 'implementer', round: 2 })).toBe('repair')
    expect(phaseOf({ role: 'gap-hunt', round: 0 })).toBe('gap-hunt')
    expect(phaseOf({ role: 'correctness', round: 1 })).toBe('review')
  })

  test('groups the rows by stage in plan order, a stage the plan lacks last, each oldest start first', () => {
    const requests = [
      request('r1', { stage: '2', startedMs: T0 + 3 * MINUTE }),
      request('r2', { stage: '1', startedMs: T0 + 2 * MINUTE }),
      request('r3', { stage: 'x', startedMs: T0 }),
      request('r4', { stage: '2', startedMs: T0 + MINUTE }),
      request('r5', { stage: '1', lastTouchMs: T0 + MINUTE }),
    ]
    expect(workerRows(requests, NO_ATTEMPTS, T0, ['1', '2', '3']).map(row => row.request.id)).toEqual(['r5', 'r2', 'r4', 'r1', 'r3'])
  })

  test('flags a running worker quiet from five minutes without activity, its own or its request files\'', () => {
    const running = request('r', { state: 'running', startedMs: T0, lastTouchMs: T0 })
    expect(flagTexts(rowOf(running, NO_ATTEMPTS, T0 + 5 * MINUTE - 1))).toEqual(['no live events'])
    expect(flagTexts(rowOf(running, NO_ATTEMPTS, T0 + 5 * MINUTE))).toEqual(['quiet 5m', 'no live events'])
    const active = joinOf([agent(1, { requestId: 'r', lastActiveAt: T0 + 4 * MINUTE })])
    expect(rowOf(running, active).lastActiveMs).toBe(T0 + 4 * MINUTE)
    expect(flagTexts(rowOf(running, active))).toEqual(['quiet 6m'])
    expect(flagTexts(rowOf({ ...running, state: 'completed' }, NO_ATTEMPTS, T0 + HOUR))).toEqual([])
  })

  test('counts the retries, and flags a running request that no attempt this process saw serves', () => {
    const running = request('r', { state: 'running', startedMs: T0, lastTouchMs: T0 + 9 * MINUTE })
    expect(flagTexts(rowOf(running))).toEqual(['no live events'])
    const retried = joinOf([agent(1, { requestId: 'r' }), agent(2, { requestId: 'r', boundAt: T0 + 30 * SECOND })])
    const row = rowOf(running, retried)
    expect(row.attempts.map(attempt => [attempt.agentId, attempt.attempt])).toEqual([[agentIdOf(1), 1], [agentIdOf(2), 2]])
    expect(flagTexts(row)).toEqual(['retry 1'])
  })

  test('flags an error or abort of the newest attempt only while the request still runs', () => {
    const ended = (reason: string) => joinOf([agent(1, { requestId: 'r', ended: { reason, durationMs: SECOND, at: T0 + 2 * SECOND } })])
    const running = request('r', { state: 'running', startedMs: T0, lastTouchMs: T0 + 9 * MINUTE })
    expect(flagTexts(rowOf(running, ended('error')))).toEqual(['ended error'])
    expect(flagTexts(rowOf(running, ended('aborted')))).toEqual(['ended aborted'])
    expect(flagTexts(rowOf(running, ended('answer')))).toEqual([])
    expect(flagTexts(rowOf({ ...running, state: 'stopped' }, ended('error')))).toEqual([])
  })

  test('takes the served models and efforts from the stop record alone, and flags an effort served below plan', () => {
    const stop = { kind: 'SubagentStop', models: ['claude-opus-4-1'], efforts: ['high'] }
    const below = rowOf(request('r', { planned: { model: 'opus', effort: 'xhigh' }, stop }))
    expect(below.served).toEqual({ models: ['claude-opus-4-1'], efforts: ['high'] })
    expect(flagTexts(below)).toEqual(['served high < xhigh'])
    expect(flagTexts(rowOf(request('r', { planned: { effort: 'high' }, stop })))).toEqual([])
    expect(rowOf(request('r')).served).toBeUndefined()
    expect(rowOf(request('r', { stop: { kind: 'Workflow', models: [], efforts: [] } })).served).toBeUndefined()
    expect(servedBelowPlan('xhigh', ['max', 'medium', 'high'])).toBe('medium')
    expect(servedBelowPlan(undefined, ['low'])).toBeUndefined()
    expect(servedBelowPlan('high', ['turbo'])).toBeUndefined()
  })

  test('reads each request\'s attempts once, so building the rows is linear in the requests', () => {
    let reads = 0
    const counting: WorkerAttemptsSource = { attempts: () => (reads += 1, []), unattributed: () => [] }
    const requests = Array.from({ length: 101 }, (_, index) => request(`r${index}`, { stage: String(index % 9), startedMs: T0 + index * MINUTE }))
    expect(workerRows(requests, counting, T0)).toHaveLength(101)
    expect(reads).toBe(101)
  })
})

describe('the spawn model\'s family', () => {
  const OPUS = 'claude-opus-4-1'
  const SONNET = 'claude-sonnet-4-5'
  const running = (over: Partial<RequestRecord> = {}) => request('r', { state: 'running', startedMs: T0, lastTouchMs: T0 + 9 * MINUTE, ...over })
  /** The join of attempts at 'r' spawned in order on `models`, `undefined` for one whose spawn the overlay never saw. */
  const spawnedOn = (...models: Array<string | undefined>) =>
    joinOf(models.map((model, index) => agent(index + 1, { requestId: 'r', ...(model === undefined ? {} : { spawnModel: model }) })))
  const offPlan = (row: WorkerRow) => row.flags.filter(flag => flag.key === 'model-off-plan')

  test('reads the family of an alias or a Claude id, past a context window suffix and a cloud provider prefix', () => {
    const families: Array<[string, string | undefined]> = [
      ['opus', 'opus'], ['claude-opus-5-5', 'opus'], ['claude-opus-4-1[1m]', 'opus'], ['us.anthropic.claude-opus-4-1-20250805-v1:0', 'opus'],
      ['claude-opus-4-1@20250805', 'opus'], ['claude-3-5-sonnet-20241022', 'sonnet'], ['sonnet[1m]', 'sonnet'], ['Claude-Sonnet-4-5', 'sonnet'],
      ['anthropic.claude-3-haiku-20240307-v1:0', 'haiku'], ['inherit', undefined], ['default', undefined], ['foo-1.2', undefined], ['', undefined],
    ]
    expect(families.map(([model]) => [model, modelFamily(model)])).toEqual(families)
  })

  test('flags an opus request whose newest attempt off the family was spawned on sonnet, whichever attempt came first', () => {
    for (const models of [[OPUS, SONNET], [SONNET, OPUS]]) {
      expect(offPlan(rowOf(running(), spawnedOn(...models))), models.join(', ')).toEqual([{ key: 'model-off-plan', text: 'spawned sonnet ≠ opus', isWarning: true }])
    }
    expect(flagTexts(rowOf(running(), spawnedOn(SONNET, 'claude-haiku-4-5')))).toEqual(['spawned haiku ≠ opus', 'retry 1'])
  })

  test('flags a spawn model whose family it cannot read as unknown', () => {
    expect(flagTexts(rowOf(running(), spawnedOn('foo-1.2')))).toEqual(['spawned unknown ≠ opus'])
    expect(flagTexts(rowOf(running(), spawnedOn('inherit')))).toEqual(['spawned unknown ≠ opus'])
  })

  test('counts only the attempts whose spawn it saw, and flags nothing while the planned family is unknown', () => {
    expect(flagTexts(rowOf(running(), spawnedOn(undefined, OPUS)))).toEqual(['retry 1'])
    expect(flagTexts(rowOf(running(), spawnedOn(undefined)))).toEqual([])
    expect(flagTexts(rowOf(running(), spawnedOn('opus', 'claude-opus-4-1[1m]', 'us.anthropic.claude-opus-4-1-20250805-v1:0')))).toEqual(['retry 2'])
    for (const planned of [{ effort: 'high' }, { model: 'inherit', effort: 'high' }, { model: 'foo-1.2', effort: 'high' }]) {
      expect(flagTexts(rowOf(running({ planned }), spawnedOn(SONNET))), JSON.stringify(planned)).toEqual([])
    }
  })

  test('puts the flag after a quiet one and before served below plan and the retry count', () => {
    const stop = { kind: 'SubagentStop', models: [SONNET], efforts: ['high'] }
    const quietAttempts = joinOf([
      agent(1, { requestId: 'r', spawnModel: OPUS }), agent(2, { requestId: 'r', spawnModel: SONNET, lastActiveAt: T0 + 2 * MINUTE }),
    ])
    const row = rowOf(running({ planned: { model: 'opus', effort: 'xhigh' }, lastTouchMs: T0, stop }), quietAttempts)
    expect(flagTexts(row)).toEqual(['quiet 8m', 'spawned sonnet ≠ opus', 'served high < xhigh', 'retry 1'])
    expect(row.flags.map(flag => flag.isWarning)).toEqual([true, true, true, false])
  })
})

describe('the run\'s agents', () => {
  const runId = ROWS_RUN_ID
  const runDir = `${ROOT}/.downbeat/runs/${runId}`
  const otherRunDir = `${ROOT}/.downbeat/runs/other-plan-ba9876543210`
  const requestIds = new Set(['r1', 'r2'])
  const agents = [
    agent(3, { requestId: 'r1', runDir }),
    agent(1, { requestId: 'r1', runDir }),
    agent(2, { requestId: 'r2', runDir }),
    agent(8, { requestId: 'r9', runDir, spawnedAt: T0 + 9 * SECOND, boundAt: T0 + 8 * SECOND, lastActiveAt: T0 + 9 * SECOND }),
    agent(4, { requestId: 'r9', runDir }),
    agent(5, { requestId: 'r1', runDir: otherRunDir }),
    agent(6, { requestId: 'r7', runDir: otherRunDir }),
    agent(7, { label: 'scratch: helper', previews: ['Bash npx'] }),
  ]

  test('numbers each request\'s attempts in the order first seen, as the overlay numbers them for its debug lines', () => {
    const overlay = new WorkerOverlay(agents)
    const workers = overlay.runWorkers(runId, requestIds)
    expect(workers.attempts('r1').map(attempt => [attempt.agentId, attempt.attempt])).toEqual([[agentIdOf(1), 1], [agentIdOf(3), 2], [agentIdOf(5), 3]])
    for (const requestId of requestIds) expect(workers.attempts(requestId)).toEqual(overlay.attempts(requestId))
    expect(workers.attempts('r9')).toEqual([])
  })

  test('lists the run\'s agents its requests do not hold, first seen first: those its path names outside them, and those no request proves', () => {
    const unattributed = unattributedRows(new WorkerOverlay(agents).runWorkers(runId, requestIds))
    expect(unattributed.map(row => row.agent.agentId)).toEqual([agentIdOf(4), agentIdOf(7), agentIdOf(8)])
    expect(unattributed[1]).toMatchObject({ firstSeenMs: T0 + 7 * SECOND, status: 'running', preview: 'Bash npx' })
    expect(unattributed[2]).toMatchObject({ firstSeenMs: T0 + 8 * SECOND })
  })
})

describe('one join', () => {
  const runDir = `${ROOT}/.downbeat/runs/${ROWS_RUN_ID}`
  const pathOf = (id: string): string => `${runDir}/requests/${id}.json`
  const workerOf = (n: number, kind: Kind): Worker => ({ agentId: agentIdOf(n), kind, label: `${n}: ${kind}` })

  /** Notes in `overlay` the spawn of `worker` at `at` for `requestPath`; returns what it attributes. */
  function noteSpawnAt(overlay: WorkerOverlay, worker: Worker, requestPath: string, at: number): WorkerAttribution | undefined {
    const spawn = downbeatSpawn(spawnOf(worker, bindPrompt(requestPath), 1))
    return spawn && overlay.noteSpawn(spawn, { agentId: worker.agentId }, at)
  }

  /** Notes in `overlay` the bind of `requestPath` `worker` made at `at`, answered without error; returns what it attributes. */
  function noteBindAt(overlay: WorkerOverlay, worker: Worker, requestPath: string, at: number): WorkerAttribution | undefined {
    const call = bindOf(worker, requestPath)
    overlay.noteToolCall(worker.agentId, call.tool, call, at)
    const bind = downbeatBind(call)
    return bind && overlay.noteBind(bind, at)
  }

  test('numbers each row\'s attempts as the debug lines numbered them, spawned or bound first, a retry with no spawn included', () => {
    const [first, second] = [requestId('1'), requestId('2')]
    const requests = [request(first, { state: 'running', startedMs: T0 }), request(second, { stage: '2', state: 'running', startedMs: T0 })]
    const overlay = new WorkerOverlay()
    const [spawnedFirst, boundFirst, retry, reviewer] = [workerOf(1, 'implementer'), workerOf(2, 'implementer'), workerOf(3, 'implementer'), workerOf(4, 'reviewer')]
    const attributions = [
      noteSpawnAt(overlay, spawnedFirst, pathOf(first), T0 + SECOND),
      noteBindAt(overlay, boundFirst, pathOf(second), T0 + 2 * SECOND),
      noteBindAt(overlay, spawnedFirst, pathOf(first), T0 + 3 * SECOND),
      noteSpawnAt(overlay, boundFirst, pathOf(second), T0 + 4 * SECOND),
      noteBindAt(overlay, retry, pathOf(first), T0 + 5 * SECOND),
      noteSpawnAt(overlay, reviewer, pathOf(first), T0 + 6 * SECOND),
      noteBindAt(overlay, reviewer, pathOf(first), T0 + 7 * SECOND),
    ].flatMap(attribution => attribution ? [attribution] : [])
    const detail: RunDetail = { runDir, events: [], checkLogs: [], waveReceipts: [], requests, unreadRequests: 0, problems: [] }
    const rows = workerRows(requests, focusedWorkers(overlay, ROWS_RUN_ID, detail), T0 + MINUTE)
    const rowAttempts = rows.flatMap(row => row.attempts.map(attempt => `${attempt.agentId} ${row.request.id} ${attempt.attempt}`))
    const loggedAttempts = new Set(attributions.map(attributionLine).map(line => /^downbeat worker (\S+) bound (\S+) attempt (\d+) via /.exec(line)?.slice(1).join(' ')))
    expect(rowAttempts).toEqual([`${agentIdOf(1)} ${first} 1`, `${agentIdOf(3)} ${first} 2`, `${agentIdOf(4)} ${first} 3`, `${agentIdOf(2)} ${second} 1`])
    expect([...loggedAttempts].sort()).toEqual([...rowAttempts].sort())
  })
})

describe('the lane', () => {
  const WIDTH = 40
  const SPAN_MS = 8 * HOUR
  const NOW = T0 + SPAN_MS
  const early = rowOf(request('early', { startedMs: T0, endedMs: T0 + MINUTE }), NO_ATTEMPTS, NOW)
  const quarter = rowOf(request('quarter', { startedMs: T0 + SPAN_MS / 4, endedMs: T0 + SPAN_MS / 2 }), NO_ATTEMPTS, NOW)
  const running = rowOf(request('running', { state: 'running', startedMs: T0 + SPAN_MS / 2 }), NO_ATTEMPTS, NOW)
  const queued = rowOf(request('queued', { state: 'queued' }), NO_ATTEMPTS, NOW)

  test('spans from the earliest start to now while a row runs, else to the latest end', () => {
    expect(laneSpan([early, quarter, running, queued], NOW)).toEqual({ startMs: T0, spanMs: SPAN_MS })
    expect(laneSpan([early, quarter, queued], NOW + HOUR)).toEqual({ startMs: T0, spanMs: SPAN_MS / 2 })
    expect(laneSpan([queued], NOW)).toBeUndefined()
  })

  test('fills a request started at a quarter of the span and done at half columns w/4 to w/2 - 1, and a running row to the last', () => {
    const span = { startMs: T0, spanMs: SPAN_MS }
    expect(laneFill(quarter, span, WIDTH, NOW)).toEqual({ first: WIDTH / 4, last: WIDTH / 2 - 1 })
    expect(laneFill(running, span, WIDTH, NOW)).toEqual({ first: WIDTH / 2, last: WIDTH - 1 })
    expect(laneFill(early, span, WIDTH, NOW)).toEqual({ first: 0, last: 0 })
    expect(laneFill(queued, span, WIDTH, NOW)).toBeUndefined()
  })
})

describe('the drawn lane', () => {
  const SPAN_MS = 40 * MINUTE
  /** A dock wide enough that the rows of `quarterRun` draw a lane. */
  const LANE_SIZE: DeckSize = { bodyColumns: 117, bodyRows: 34, placement: 'dock' }
  const RUNNING = requestId('a')
  const QUARTER = requestId('c')

  /**
   * 'run running' with only two requests: stage 4's implementer running since t0, the lane's start, and a stage 3
   * implementer started at t0 + span/4 and done at t0 + span/2, when the span ends at the run's time.
   */
  function quarterRun(): LoadedRun {
    let run = withoutFiles(JOINED_RUN(), path => path.startsWith('requests/'))
    run = withRequest(run, RUNNING, { stage: '4', role: 'implementer', model: 'opus', effort: 'medium' }, 'running', SPAN_MS)
    run = withRequest(run, QUARTER, { stage: '3', role: 'implementer', model: 'opus', effort: 'high' }, 'running', SPAN_MS * 3 / 4)
    const completion = { result: { complete: true, status: 'complete', summary: 'done' }, treeHash: 't', durationMs: SPAN_MS / 4 }
    return withFile(run, `requests/${QUARTER}.json.complete`, JSON.stringify(completion), SPAN_MS / 2)
  }

  const columnsOf = (lane: string, glyph: string): number[] => [...lane].flatMap((character, index) => character === glyph ? [index] : [])
  const columnRange = (first: number, last: number): number[] => Array.from({ length: last - first + 1 }, (_, index) => first + index)

  test('draws a request started at a quarter of the span and done at half in the lane\'s columns w/4 to w/2 - 1, and a running row to the last', async ($, on) => {
    const run = quarterRun()
    await deckOver($, on, run.files, run.now - SETTLE_MS)
    await showWorkers($)
    const rows = drawnRows(await drawnAt($, LANE_SIZE))
    const shown = rows.join('\n')
    const header = headerRowOf(rows)
    const laneStart = header.indexOf('TIMELINE')
    const timeStart = header.indexOf('TIME ', laneStart + 'TIMELINE'.length)
    expect(laneStart, shown).toBeGreaterThan(0)
    const laneWidth = timeStart - laneStart - 1
    expect(laneWidth, `lane width in\n${shown}`).toBeGreaterThanOrEqual(8)
    const laneOf = (row: string): string => row.slice(laneStart, laneStart + laneWidth + 1)
    const quarterFirst = Math.floor(laneWidth / 4)
    const halfLast = Math.ceil(laneWidth / 2) - 1

    const quarterLane = laneOf(workerRowOf(rows, '3', '✓ implementer r0').row)
    const quarterColumns = columnsOf(quarterLane, '▰')
    const expectedQuarter = columnRange(quarterFirst, halfLast)
    expect(quarterColumns, `expected ▰ in lane columns ${expectedQuarter.join(',')}, drawn in ${quarterColumns.join(',')}: ${quarterLane}`).toEqual(expectedQuarter)
    expect(quarterLane[quarterFirst - 1], quarterLane).toBe('─')
    expect(quarterLane[halfLast + 1], quarterLane).toBe('─')
    expect(quarterLane[laneWidth], quarterLane).toBe(' ')

    const runningLane = laneOf(workerRowOf(rows, '4', '◐ implementer r0').row)
    const runningColumns = columnsOf(runningLane, '▰')
    const expectedRunning = columnRange(0, laneWidth - 1)
    expect(runningColumns, `expected ▰ in lane columns ${expectedRunning.join(',')}, drawn in ${runningColumns.join(',')}: ${runningLane}`).toEqual(expectedRunning)
    expect(runningLane[laneWidth], runningLane).toBe(' ')
  })
})

describe('a 101-request run', () => {
  /**
   * The Workers tab of a run of eight stages with `count` requests, the last five running. Each request is given two
   * attempts, of which the overlay keeps WORKER_AGENTS_KEPT in all, so most requests of a larger run hold none.
   */
  function manyRequestsModel(count: number): DeckModel {
    const now = T0 + (count * 5 + 215) * MINUTE
    const runId = 'big-plan-0123456789ab'
    const runDir = `${ROOT}/.downbeat/runs/${runId}`
    const requests = Array.from({ length: count }, (_, index) => request(index.toString(16).padStart(32, '0'), {
      stage: String(1 + (index % 8)), role: index % 3 === 0 ? 'implementer' : 'correctness', round: index % 4, startedMs: T0 + index * 5 * MINUTE,
      endedMs: T0 + (index * 5 + 20) * MINUTE, lastTouchMs: T0 + (index * 5 + 20) * MINUTE,
      stop: { kind: 'SubagentStop', models: ['claude-opus-4-1'], efforts: ['high'] }, ...(index >= count - 5 ? { state: 'running' as const } : {}),
    }))
    const overlay = new WorkerOverlay(requests.flatMap((record, index) => [
      agent(2 * index, { requestId: record.id, runDir, previews: ['Read rows.ts'] }),
      agent(2 * index + 1, { requestId: record.id, runDir, previews: ['Bash npx'] }),
    ]))
    const stages: Run['stages'] = Array.from({ length: 8 }, (_, index) => ({
      id: String(index + 1), title: `Stage ${index + 1}`, status: 'running', round: 0, open: { blocker: 0, major: 0 }, notes: 0, panel: [],
      verdicts: { pass: 0, changes: 0, incomplete: 0, pending: 0 },
    }))
    const run: Run = {
      id: runId, plan: 'big-plan', checkout: ROOT, runDir, status: 'running', liveness: 'live', isBound: true, lastActivityMs: now,
      waves: [], isWaveOrderKnown: true, stages, claims: [], events: [], dispatches: count, merged: 0, total: 8,
    }
    const detail: RunDetail = { runDir, events: [], checkLogs: [], waveReceipts: [], requests, unreadRequests: 0, problems: [] }
    return {
      snapshot: { scannedAt: now, root: ROOT, checkouts: [ROOT], runs: [run], problems: [] }, detail, workers: overlay,
      state: { ...initialDeckState(), tab: 'workers' }, pane: { bodyColumns: 126, bodyRows: 40, placement: 'dock', isFocused: true }, commandName: 'downbeat-deck',
    }
  }

  test('signs the Workers tab of a run with 101 requests and two attempts each, and of a run with 16 times the requests in under four times the time 16 signatures of the first take', () => {
    const model = manyRequestsModel(101)
    const larger = manyRequestsModel(101 * PARTS)
    const signature = deckSignature(model)
    expect(signature).toContain('retry 1')
    expect(signature).toContain('Stage 8 · 12 workers')
    expect(deckSignature(larger)).toContain('Stage 8 · 202 workers')
    const sign = (signed: DeckModel) => (): number[] => [timedMs(() => deckSignature(signed))]
    const [times] = leastReadings(WHOLE_MOST_PARTS_TIMES, () => wholeInParts(sign(larger), Array.from({ length: PARTS }, () => sign(model))))
    expect(times, elapsedTime('the larger run\'s signature, in the time the signatures of the first take')).toBeLessThan(WHOLE_MOST_PARTS_TIMES)
  })
})

/** Another Claude Code session of the profile, in another process. */
const OTHER_SESSION = '5d1e7c3b-9a2f-4b6e-8c1d-3e5f7a9b1c2d'

describe('agents with no end seen', () => {
  const OWN_SESSION = SID
  const running = request('r', { state: 'running', startedMs: T0, lastTouchMs: T0 })
  const lastActiveAt = T0 + MINUTE
  const quietAt = lastActiveAt + QUIET_FROM_MS

  /** The overlay's join of a run whose only request is 'r', read at `now`, over `agents`; those stored under SID are this session's own. */
  function joinAt(agents: readonly WorkerAgent[], now: number): WorkerAttemptsSource {
    const overlay = new WorkerOverlay()
    overlay.adopt(new WorkerOverlay(agents), now, OWN_SESSION)
    return overlay.runWorkers(ROWS_RUN_ID, new Set(['r']), now)
  }

  test('flags a running request whose newest attempt another session observed no end seen, not quiet, from five quiet minutes', () => {
    const foreign = [agent(1, { requestId: 'r', lastActiveAt, sessionId: OTHER_SESSION })]
    expect(flagTexts(rowOf(running, joinAt(foreign, quietAt - 1), quietAt - 1))).toEqual([])
    expect(flagTexts(rowOf(running, joinAt(foreign, quietAt), quietAt))).toEqual(['no end seen'])
    expect(flagTexts(rowOf(running, joinAt(foreign, quietAt + HOUR), quietAt + HOUR))).toEqual(['no end seen'])
  })

  test('keeps the quiet flag for this session\'s own running attempt, and for a running request whose newest attempt ended', () => {
    const own = [agent(1, { requestId: 'r', lastActiveAt, sessionId: OWN_SESSION })]
    expect(joinAt(own, quietAt).attempts('r').map(attempt => attempt.isStale)).toEqual([undefined])
    expect(flagTexts(rowOf(running, joinAt(own, quietAt), quietAt))).toEqual(['quiet 5m'])
    const ended = [agent(1, { requestId: 'r', lastActiveAt, sessionId: OTHER_SESSION, ended: { reason: 'answer', durationMs: MINUTE, at: lastActiveAt } })]
    expect(joinAt(ended, quietAt).attempts('r').map(attempt => attempt.isStale)).toEqual([undefined])
    expect(flagTexts(rowOf(running, joinAt(ended, quietAt), quietAt))).toEqual(['quiet 5m'])
  })

  test('stops drawing an agent no request holds as running from five quiet minutes with no end, its own or another session\'s', () => {
    const unplaced = [
      agent(7, { label: 'scratch: helper', previews: ['Bash npx'], lastActiveAt, sessionId: OWN_SESSION }),
      agent(8, { lastActiveAt, sessionId: OTHER_SESSION }),
      agent(9, { lastActiveAt, previews: ['complete'], ended: { reason: 'answer', durationMs: MINUTE, at: lastActiveAt } }),
    ]
    const shown = (now: number) => unattributedRows(joinAt(unplaced, now)).map(row => ({ status: row.status, preview: row.preview }))
    expect(shown(quietAt - 1)).toEqual([{ status: 'running', preview: 'Bash npx' }, { status: 'running', preview: undefined }, { status: 'ended', preview: 'complete' }])
    expect(shown(quietAt)).toEqual([{ status: 'no-end-seen', preview: 'Bash npx' }, { status: 'no-end-seen', preview: undefined }, { status: 'ended', preview: 'complete' }])
  })

  test('ends the time and the lane of a request with no end seen at its attempts\' last activity', () => {
    const foreign = [agent(1, { requestId: 'r', lastActiveAt, sessionId: OTHER_SESSION })]
    const later = quietAt + HOUR
    const row = rowOf(running, joinAt(foreign, later), later)
    expect(laneSpan([row], later)).toEqual({ startMs: T0, spanMs: MINUTE })
    expect(workerTimeText(row.request, row.attempts, later)).toBe('1m')
    const own = [agent(1, { requestId: 'r', lastActiveAt, sessionId: OWN_SESSION })]
    expect(laneSpan([rowOf(running, joinAt(own, later), later)], later)).toEqual({ startMs: T0, spanMs: later - T0 })
  })

  test('leaves a request with no end seen out of the live workers the tab\'s label counts', () => {
    const detail: RunDetail = { runDir: `${ROOT}/.downbeat/runs/${ROWS_RUN_ID}`, events: [], checkLogs: [], waveReceipts: [], requests: [running], unreadRequests: 0, problems: [] }
    const foreign = [agent(1, { requestId: 'r', lastActiveAt, sessionId: OTHER_SESSION })]
    expect(workersBadge(detail, joinAt(foreign, quietAt - 1))).toBe('1')
    expect(workersBadge(detail, joinAt(foreign, quietAt))).toBe('')
    const own = [agent(1, { requestId: 'r', lastActiveAt, sessionId: OWN_SESSION })]
    expect(workersBadge(detail, joinAt(own, quietAt))).toBe('1')
  })
})

/** The unattributed panel's rows as `run`'s Workers tab draws them at dock 71. */
async function unattributedPanel($: Engine): Promise<string[]> {
  const rows = drawnRows(await drawnAt($, DOCK_71))
  return panelRows(rows, panelTitles(rows).find(title => title.startsWith('UNATTRIBUTED')) ?? 'UNATTRIBUTED')
}

describe('workers with no end seen, drawn', () => {
  test('lists an agent no request holds, last active three hours ago with no end, without the running glyph and as no end seen', async ($, on) => {
    const run = JOINED_RUN()
    const helper: StoredWorker = { label: 'scratch: helper', spawnedAt: run.now - 3 * HOUR, lastActiveAt: run.now - 3 * HOUR, previews: [] }
    await deckOver($, on, run.files, run.now, { store: { workers: { schema: 1, agents: { [UNATTRIBUTED_WORKER.agentId]: helper } } } })
    await showWorkers($)
    expect(await unattributedPanel($)).toEqual([expect.stringMatching(/^│ ◌ scratch: helper +<1m +no end seen +│$/)])
  })

  test('stops drawing this session\'s worker no request holds as running after five quiet minutes', async ($, on) => {
    const { session } = await joinedSession($, on)
    expect(await unattributedPanel($)).toEqual([expect.stringMatching(/^│ ◐ scratch: helper +<1m +no activity yet +│$/)])
    await session.clock.advance(QUIET_FROM_MS)
    expect(await unattributedPanel($), 'an agent whose end was never seen still draws as running').toEqual([expect.stringMatching(/^│ ◌ scratch: helper +<1m +no end seen +│$/)])
  })

  test('flags another session\'s quiet worker no end seen, never quiet, while this session\'s own quiet worker is flagged quiet', async ($, on) => {
    const run = joinedRun()
    const theirs: StoredWorker = { requestId: STAGE_1, runDir: run.runDir, boundAt: run.now, lastActiveAt: run.now, previews: ['Read a.ts', 'bind'], sessionId: OTHER_SESSION }
    const session = await deckOver($, on, run.files, run.now, { store: { workers: { schema: 1, agents: { [STAGE_1_WORKER.agentId]: theirs } } } })
    await showWorkers($)
    await $.tool.call(bindOf(QUIET_WORKER, requestPathOf(run, QUIET)))
    expect(workerRowOf(drawnRows(await drawnAt($, DOCK_71)), '1', '◐ implementer r0').row).not.toMatch(/no end seen|quiet/)
    await session.clock.advance(QUIET_FROM_MS + 10 * SECOND)
    const rows = drawnRows(await drawnAt($, DOCK_71))
    const theirRow = workerRowOf(rows, '1', '◌ implementer r0')
    expect(theirRow.row, `another session's worker drawn running after five quiet minutes\n${rows.join('\n')}`).toContain('no end seen')
    expect(theirRow.row).not.toContain('quiet')
    expect(workerRowOf(rows, '3', '◐ correctness r0').row).toMatch(/quiet 5m/)
  })
})

describe('the worker column', () => {
  test('widens to an unattributed agent\'s label longer than every request row\'s, at most 25 columns, keeping the flags at every measured width', async ($, on) => {
    const run = withRequest(withoutFiles(JOINED_RUN(), path => path.startsWith('requests/')), STAGE_1, { stage: '1', role: 'implementer' }, 'running')
    const stored = (label: string): StoredWorker => ({ label, spawnedAt: run.now - 3 * HOUR, lastActiveAt: run.now - 3 * HOUR, previews: [] })
    const helpers = { [UNATTRIBUTED_WORKER.agentId]: stored('scratch: review the spec'), [ENDED_HELPER.agentId]: stored('scratch: summarize every open finding') }
    await deckOver($, on, run.files, run.now, { store: { workers: { schema: 1, agents: helpers } } })
    await showWorkers($)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const drawn = await drawnAt($, size)
      const rows = drawnRows(drawn)
      const shown = `${sizeName}\n${rows.join('\n')}`
      expect(drawingProblems(drawn, size.bodyColumns, dataCharactersOf(Object.values(run.files).map(file => file.text))), shown).toEqual([])
      expect(panelRows(rows, 'UNATTRIBUTED · 2 agents'), shown).toEqual([
        expect.stringMatching(/^│ ◌ scratch: review the spec +<1m +no end seen +│$/),
        expect.stringMatching(/^│ ◌ scratch: summarize ever… <1m +no end seen +│$/),
      ])
      expect(headerRowOf(rows), shown).toMatch(/ FLAGS +│$/)
    }
  })
})

describe('a reload', () => {
  test('keeps this session\'s stored worker its own: quiet five minutes later it is flagged quiet, never no end seen', async ($, on) => {
    const run = joinedRun()
    const ours: StoredWorker = { requestId: QUIET, runDir: run.runDir, boundAt: run.now, lastActiveAt: run.now, previews: ['bind'], sessionId: SID }
    const session = await deckOver($, on, run.files, run.now, { store: { workers: { schema: 1, agents: { [QUIET_WORKER.agentId]: ours } } } })
    await showWorkers($)
    await session.clock.advance(QUIET_FROM_MS)
    const row = workerRowOf(drawnRows(await drawnAt($, DOCK_71)), '3', '◐ correctness r0').row
    expect(row, 'a reload made this session\'s worker another session\'s').toMatch(/quiet \d+m/)
    expect(row).not.toContain('no end seen')
  })
})

/** How long a scan of the shown pane takes to come round, and the workers tick after it to redraw. */
const SCAN_AND_TICK_MS = 6 * SECOND

describe('another session\'s workers', () => {
  const theirWorker: Worker = { agentId: agentIdOf(9), kind: 'implementer', label: '4: implementer' }

  test('follows another session\'s worker as that session stores it: its newer preview at the next scan, then its end, never the copy loaded at the start', async ($, on) => {
    const run = JOINED_RUN()
    const loaded: StoredWorker = { requestId: UNSEEN, runDir: run.runDir, boundAt: run.now, lastActiveAt: run.now, previews: ['Read old.ts', 'bind'], sessionId: OTHER_SESSION }
    const session = await deckOver($, on, run.files, run.now, { store: { workers: { schema: 1, agents: { [theirWorker.agentId]: loaded } } } })
    await showWorkers($)
    expect(workerRowOf(drawnRows(await drawnAt($, DOCK_71)), '4', '◐ implementer r0').next).toMatch(/^│ {3}↳ Read old\.ts +│$/)
    const at = session.clock.now()
    const working: StoredWorker = { ...loaded, lastActiveAt: at, previews: ['Bash npx', 'Read old.ts', 'bind'] }
    session.writeAsAnotherProcess(WORKERS_STORE_KEY, { schema: 1, agents: { [theirWorker.agentId]: working } })
    await session.clock.advance(SCAN_AND_TICK_MS)
    expect(workerRowOf(drawnRows(await drawnAt($, DOCK_71)), '4', '◐ implementer r0').next, 'the preview loaded at the start is drawn as current').toMatch(/^│ {3}↳ Bash npx +│$/)
    const endedAt = session.clock.now()
    const ended: StoredWorker = { ...working, lastActiveAt: endedAt, previews: ['complete', 'Bash npx', 'Read old.ts'], ended: { reason: 'answer', durationMs: 2 * MINUTE, at: endedAt } }
    session.writeAsAnotherProcess(WORKERS_STORE_KEY, { schema: 1, agents: { [theirWorker.agentId]: ended } })
    await session.clock.advance(SCAN_AND_TICK_MS)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: `open-worker-${UNSEEN}` })
    await ui.unmount()
    const attempts = panelRows(drawnRows(await detailDrawnAt($, DOCK_71)), 'ATTEMPTS · 1')
    expect(attempts[0], attempts.join('\n')).toMatch(/#1 {2}a000…0009 \d\d:\d\d 2m +ended answer +│$/)
    expect(attempts.some(row => row.includes('running'))).toBe(false)
  })
})

async function detailDrawnAt($: Engine, size: DeckSize): Promise<unknown> {
  const ui = await mountDetail($, size)
  const drawn = await ui.drawn()
  await ui.unmount()
  return drawn
}

/** As wide as the wide layout and taller, so every row of the deck is drawn. */
const TALL_WIDE: DeckSize = { bodyColumns: 126, bodyRows: 60, placement: 'dock' }

/** Stage 3's failure-recovery reviewer of round 1, generation 1, in the resilience run: done, its stop record naming RETRIED's agent. */
const RETRIED_REQUEST = '0043962c48764396dd57ce0cc657fe8d'
const STALLED: Worker = { agentId: agentIdOf(1), kind: 'reviewer', label: '3: failure-recovery' }
/** The retry Workflow ran with no spawn, the agent the request's stop record names. */
const RETRIED: Worker = { agentId: 'a1111111111112222', kind: 'reviewer', label: '3: failure-recovery (retry 1)' }
/** A worker restarted after the request completed, whose bind is answered with the saved continuation. */
const RESTARTED: Worker = { agentId: agentIdOf(0x43), kind: 'reviewer', label: '3: failure-recovery (restarted)' }
/** This session's own worker, of a run the deck does not focus. */
const ELSEWHERE: Worker = { agentId: agentIdOf(0x44), kind: 'implementer', label: '1: implementer' }
const ELSEWHERE_REQUEST_PATH = `${ROOT}/.downbeat/runs/other-plan-ba9876543210/requests/${requestId('b')}.json`

/**
 * Stage 3's retried request as Workflow ran it, from the session's start at the run's time: the first attempt spawns,
 * binds a second later and stalls; five minutes on its retry binds with no spawn, reads a file, runs a command and,
 * a minute later, ends.
 */
async function retriedStory($: Engine, session: Session, run: LoadedRun): Promise<void> {
  const requestPath = requestPathOf(run, RETRIED_REQUEST)
  await spawnWorker($, session, STALLED, bindPrompt(requestPath), 1)
  await session.clock.advance(SECOND)
  await $.tool.call(bindOf(STALLED, requestPath))
  await session.clock.advance(5 * MINUTE)
  await $.tool.call(bindOf(RETRIED, requestPath))
  await $.tool.call(readOf(RETRIED.agentId, `${ROOT}/mods/deck/view.tsx`, 'toolu_read_retry'))
  await $.tool.call(bashOf(RETRIED.agentId, 'npx vitest run', 'toolu_bash_retry'))
  await session.clock.advance(MINUTE)
  await $.turn.complete({ answer: '', durationMs: 12 * MINUTE, isAborted: false, turnId: 'turn-retry', reason: 'answer', agentId: RETRIED.agentId })
}

/** The store value retriedStory leaves, both attempts under `sessionId`, the first spawned on the model spawnWorker answers. */
function retriedStore(run: LoadedRun, sessionId: string): WorkersStore {
  const startedAt = run.now + 300
  const retryBoundAt = startedAt + SECOND + 5 * MINUTE
  const endedAt = retryBoundAt + MINUTE
  const joined = { requestId: RETRIED_REQUEST, runDir: run.runDir }
  return {
    schema: 1,
    agents: {
      [STALLED.agentId]: {
        ...joined, label: STALLED.label, spawnedAt: startedAt, spawnModel: 'claude-opus-4-1', boundAt: startedAt + SECOND, lastActiveAt: startedAt + SECOND, previews: ['bind'],
        sessionId,
      },
      [RETRIED.agentId]: {
        ...joined, boundAt: retryBoundAt, lastActiveAt: endedAt, previews: ['Bash npx', 'Read view.tsx', 'bind'], ended: { reason: 'answer', durationMs: 12 * MINUTE, at: endedAt }, sessionId,
      },
    },
  }
}

/** The worker card's row of each attempt, first seen first, as it draws the retried request's attempts. */
const STALLED_CARD_ROW = /#1 {2}a000…0001 \d\d:\d\d - +retried +│$/
const RETRIED_CARD_ROW = /#2 {2}a111…2222 \d\d:\d\d 12m +ended answer +│$/
const RESTARTED_CARD_ROW = /#3 {2}a000…0043 \d\d:\d\d - +- +│$/

/** What every view of the retried request must say: its attempts by agent id in the order first seen, and each one's card row. */
type RetriedRequestStory = { agentIds: readonly string[]; cardRows: readonly RegExp[] }

async function pressIn(mount: typeof mountDeck, $: Engine, key: string): Promise<void> {
  const ui = await mount($, TALL_WIDE)
  await ui.press({ key })
  await ui.unmount()
}

/**
 * The stored overlay, the request records, the Workers tab row, the worker card and the stage's Workers sub-tab tell
 * the retried request's story alike: its attempts, the order and ends of them, and its retry flag.
 */
async function expectAgreement($: Engine, session: Session, story: RetriedRequestStory, when: string): Promise<void> {
  const retryFlag = `retry ${story.agentIds.length - 1}`
  const stored = overlayOf(session.seen.workersStored.written.at(-1))
  expect(stored?.attempts(RETRIED_REQUEST).map(attempt => attempt.agentId), `${when}: the stored overlay`).toEqual(story.agentIds)
  await pressIn(mountDeck, $, 'tab-workers')
  const tab = drawnRows(await drawnAt($, TALL_WIDE))
  expect(workerRowOf(tab, '3', '✓ failure-recovery r1 g1').row, `${when}: the Workers tab row\n${tab.join('\n')}`).toContain(retryFlag)
  await pressIn(mountDeck, $, `open-worker-${RETRIED_REQUEST}`)
  const card = drawnRows(await detailDrawnAt($, TALL_WIDE))
  expect(card[0], `${when}: the worker card`).toMatch(/Worker 3 failure-recovery r1 g1 · done$/)
  expect(panelRows(card, `ATTEMPTS · ${story.agentIds.length}`).filter(row => /#\d/.test(row)), `${when}: the card's attempts\n${card.join('\n')}`)
    .toEqual(story.cardRows.map(row => expect.stringMatching(row)))
  await pressIn(mountDeck, $, 'tab-run')
  await pressIn(mountDeck, $, 'open-stage-3')
  await pressIn(mountDetail, $, 'detail-workers')
  const stage = drawnRows(await detailDrawnAt($, TALL_WIDE))
  const stageWorkers = panelRows(stage, panelTitles(stage).find(title => title.startsWith('WORKERS')) ?? 'WORKERS')
  expect(stageWorkers.filter(row => row.includes('failure-recovery r1 g1')), `${when}: the stage's Workers sub-tab\n${stage.join('\n')}`)
    .toEqual([expect.stringContaining(retryFlag)])
}

const RETRIED_TWICE: RetriedRequestStory = { agentIds: [STALLED.agentId, RETRIED.agentId], cardRows: [STALLED_CARD_ROW, RETRIED_CARD_ROW] }
const RESTARTED_TOO: RetriedRequestStory = {
  agentIds: [STALLED.agentId, RETRIED.agentId, RESTARTED.agentId], cardRows: [STALLED_CARD_ROW, RETRIED_CARD_ROW, RESTARTED_CARD_ROW],
}

const workerLinesOf = (session: Session, worker: Worker): string[] => session.seen.logs.filter(line => line.startsWith(`downbeat worker ${worker.agentId} `))

describe('one retried request across a reload and two sessions', () => {
  test('the stored overlay, the request records, the tab, the worker card and the stage\'s drill-down agree on its attempts as they ran', async ($, on) => {
    const run = resilienceRun()
    const session = world(on, run.files)
    await session.clock.set(run.now)
    await start($, session.clock)
    await retriedStory($, session, run)
    await openDeck($)
    await session.clock.advance(SETTLE_MS)
    expect(session.seen.workersStored.written.at(-1)).toEqual(retriedStore(run, SID))
    expect([...workerLinesOf(session, STALLED), ...workerLinesOf(session, RETRIED)]).toEqual([
      `downbeat worker ${STALLED.agentId} bound ${RETRIED_REQUEST} attempt 1 via spawn`, `downbeat worker ${STALLED.agentId} bound ${RETRIED_REQUEST} attempt 1 via bind`,
      `downbeat worker ${RETRIED.agentId} bound ${RETRIED_REQUEST} attempt 2 via bind`, `downbeat worker ${RETRIED.agentId} ended answer`,
    ])
    await expectAgreement($, session, RETRIED_TWICE, 'as they ran')
  })

  test('they agree again after a reload from that store, which keeps the attempts the session\'s own, and on a restart bound as attempt 3', async ($, on) => {
    const run = resilienceRun()
    const session = await deckOver($, on, run.files, run.now + 10 * MINUTE, { store: { workers: retriedStore(run, SID) } })
    await expectAgreement($, session, RETRIED_TWICE, 'after a reload')
    await $.tool.call(bindOf(RESTARTED, requestPathOf(run, RETRIED_REQUEST)))
    await session.clock.advance(2 * SECOND)
    expect(workerLinesOf(session, RESTARTED)).toEqual([`downbeat worker ${RESTARTED.agentId} bound ${RETRIED_REQUEST} attempt 3 via bind`])
    await expectAgreement($, session, RESTARTED_TOO, 'after the restart bound')
    const storedSessions = overlayOf(session.seen.workersStored.written.at(-1))?.agents().map(agent => agent.sessionId)
    expect(storedSessions, 'a reload left the session\'s attempts another session\'s').toEqual([SID, SID, SID])
  })

  test('they agree while another session that ran the attempts writes the store between this session\'s writes', async ($, on) => {
    const run = resilienceRun()
    const theirs = retriedStore(run, OTHER_SESSION)
    const session = await deckOver($, on, run.files, run.now + 10 * MINUTE, { store: { workers: theirs } })
    await expectAgreement($, session, RETRIED_TWICE, 'as the other session stored them')
    await $.tool.call(bindOf(ELSEWHERE, ELSEWHERE_REQUEST_PATH))
    await session.clock.advance(2 * SECOND)
    const restartedAt = session.clock.now()
    const restarted: StoredWorker = { requestId: RETRIED_REQUEST, runDir: run.runDir, boundAt: restartedAt, lastActiveAt: restartedAt, previews: ['bind'], sessionId: OTHER_SESSION }
    session.writeAsAnotherProcess(WORKERS_STORE_KEY, { schema: 1, agents: { ...theirs.agents, [RESTARTED.agentId]: restarted } })
    await session.clock.advance(SCAN_AND_TICK_MS)
    const stored = overlayOf(session.seen.workersStored.written.at(-1))
    expect(stored?.agent(ELSEWHERE.agentId), 'the other session\'s write lost this session\'s worker').toMatchObject({ sessionId: SID, previews: ['bind'] })
    expect(stored?.agent(RESTARTED.agentId)).toMatchObject({ sessionId: OTHER_SESSION })
    await expectAgreement($, session, RESTARTED_TOO, 'with the other session\'s write between')
    expect(workerLinesOf(session, RESTARTED), 'this session logged a worker it never observed').toEqual([])
  })
})

/** What a worker card's attempt row says of the attempt's end: the text after its duration. */
const attemptEndOf = (row: string): string => /#\d+ {2}\S+ \d\d:\d\d \S+ +(.*?) *│$/.exec(row)?.[1] ?? row

/** The worker card of `request`, opened from the Workers tab: its one attempt's row. */
async function onlyAttemptRow($: Engine, request: string): Promise<string> {
  await pressIn(mountDeck, $, `open-worker-${request}`)
  const card = drawnRows(await detailDrawnAt($, TALL_WIDE))
  return panelRows(card, 'ATTEMPTS · 1').find(row => row.includes('#1')) ?? card.join('\n')
}

describe('the worker card of an attempt with no end seen', () => {
  test('draws another session\'s attempt quiet five minutes no end seen, as its tab row is flagged, and this session\'s own quiet attempt running', async ($, on) => {
    const run = joinedRun()
    const lastActiveAt = run.now
    const theirs: StoredWorker = { requestId: STAGE_1, runDir: run.runDir, boundAt: lastActiveAt - 3 * MINUTE, lastActiveAt, previews: ['bind'], sessionId: OTHER_SESSION }
    const session = await deckOver($, on, run.files, run.now, { store: { workers: { schema: 1, agents: { [STAGE_1_WORKER.agentId]: theirs } } } })
    await showWorkers($)
    const ownBoundAt = session.clock.now()
    await $.tool.call(bindOf(QUIET_WORKER, requestPathOf(run, QUIET)))

    await session.clock.set(lastActiveAt + QUIET_FROM_MS - 1 - 400)
    const listsBeforeScan = session.seen.lists.length
    await turnEnds($, session.clock, 'turn-before-quiet')
    expect(session.seen.lists.length, 'no scan ran one millisecond before five quiet minutes').toBeGreaterThan(listsBeforeScan)
    const beforeQuiet = await onlyAttemptRow($, STAGE_1)
    expect(attemptEndOf(beforeQuiet), `another session's attempt drawn stale before five quiet minutes\n${beforeQuiet}`).toBe('running')
    expect(beforeQuiet).toMatch(/#1 {2}a000…0001 \d\d:\d\d 8m +running/)

    await session.clock.set(lastActiveAt + QUIET_FROM_MS + 10 * SECOND)
    const quiet = await onlyAttemptRow($, STAGE_1)
    const theirTabRow = workerRowOf(drawnRows(await drawnAt($, DOCK_71)), '1', '◌ implementer r0').row
    expect(quiet, 'the card draws another session\'s quiet worker as running').not.toContain('running')
    expect(attemptEndOf(quiet), 'the worker card draws another session\'s quiet attempt as running').toBe(NO_END_SEEN)
    expect({ card: attemptEndOf(quiet), isTabFlagged: theirTabRow.includes(NO_END_SEEN) }, 'the worker card draws another session\'s quiet worker as running')
      .toEqual({ card: NO_END_SEEN, isTabFlagged: true })
    expect(quiet, 'a stale attempt\'s duration runs on past its last activity').toMatch(/#1 {2}a000…0001 \d\d:\d\d 3m +no end seen/)

    await session.clock.set(ownBoundAt + QUIET_FROM_MS + 10 * SECOND)
    const tab = drawnRows(await drawnAt($, DOCK_71))
    expect(workerRowOf(tab, '3', '◐ correctness r0').row, tab.join('\n')).toMatch(/quiet 5m/)
    const own = await onlyAttemptRow($, QUIET)
    expect(attemptEndOf(own), `this session's own quiet attempt drawn stale\n${own}`).toBe('running')
    expect(await onlyAttemptRow($, STAGE_1), 'a stale attempt\'s card row changed as the clock moved on').toBe(quiet)
  })
})

/** What each surface draws of stage 1's request: its Workers tab row, the mini, its card's rows, and its stage's Workers and Review rows. */
type StageOneSurfaces = { tab: string; mini: string[]; heading: string; state: string; started: string; ended: string; stageWorkers: string; review: string }

/** Stage 1's implementer row of STAGE_1, drawn with any mark but those of a finished request: the stage holds a done one too. */
const STAGE_1_UNFINISHED = /^│ [^✓✗○] implementer r0 /

const rowWith = (rows: readonly string[], pattern: RegExp): string => rows.find(row => pattern.test(row)) ?? `no row matching ${pattern} in\n${rows.join('\n')}`

/** Draws stage 1's implementer on each surface, from the Workers tab to the stage's Review sub-tab. */
async function stageOneSurfaces($: Engine): Promise<StageOneSurfaces> {
  await pressIn(mountDeck, $, 'tab-workers')
  const tab = drawnRows(await drawnAt($, TALL_WIDE))
  const mini = drawnRows(await drawnAt($, MINI))
  await pressIn(mountDeck, $, `open-worker-${STAGE_1}`)
  const card = drawnRows(await detailDrawnAt($, TALL_WIDE))
  await pressIn(mountDeck, $, 'tab-run')
  await pressIn(mountDeck, $, 'open-stage-1')
  await pressIn(mountDetail, $, 'detail-workers')
  const stageWorkers = rowWith(drawnRows(await detailDrawnAt($, TALL_WIDE)), STAGE_1_UNFINISHED)
  await pressIn(mountDetail, $, 'detail-review')
  const review = rowWith(drawnRows(await detailDrawnAt($, TALL_WIDE)), /^│ \S implementer /)
  return {
    tab: rowWith(panelRows(tab, panelTitles(tab).find(title => title.startsWith('1 ')) ?? '1 '), STAGE_1_UNFINISHED),
    mini,
    heading: card[0] ?? '',
    state: rowWith(card, /^│ state /),
    started: rowWith(card, /^│ started /),
    ended: rowWith(card, /^│ ended /),
    stageWorkers,
    review,
  }
}

/** Drawing every surface of stage 1 twice takes past the kit's five seconds. */
const SURFACES_TWICE_TIMEOUT_MS = 20_000

describe('a request whose worker has no end seen, on every surface', () => {
  /** 'run running' with stage 1's request, started ten minutes before the run's time, bound by another session's worker last active then. */
  async function staleSession($: Engine, on: On) {
    const run = joinedRun()
    const theirs: StoredWorker = { requestId: STAGE_1, runDir: run.runDir, boundAt: run.now - 3 * MINUTE, lastActiveAt: run.now, previews: ['bind'], sessionId: OTHER_SESSION }
    const session = await deckOver($, on, run.files, run.now, { store: { workers: { schema: 1, agents: { [STAGE_1_WORKER.agentId]: theirs } } } })
    await showWorkers($)
    return { run, session }
  }

  test('draws another session\'s attempt quiet five minutes and ten seconds as ◌ no end seen everywhere, its time held at its last activity', { timeoutMs: SURFACES_TWICE_TIMEOUT_MS }, async ($, on) => {
    const { run, session } = await staleSession($, on)
    await session.clock.set(run.now + QUIET_FROM_MS + 10 * SECOND)
    const stale = await stageOneSurfaces($)
    expect(stale.tab).toMatch(/^│ ◌ implementer r0 .* 10m +no end seen +│$/)
    expect(stale.mini.slice(1, 3)).toEqual([expect.stringMatching(/^◐ 4 live · \d+ done$/), '◌ 1 implementer r0  no end seen'])
    expect(stale.heading).toMatch(/Worker 1 implementer r0 · no end seen$/)
    expect(stale.state).toMatch(/^│ state {6}◌ no end seen +│$/)
    expect(stale.started).toMatch(/^│ started {4}\d\d:\d\d · ran 10m +│$/)
    expect(stale.ended).toMatch(/^│ ended {6}no end seen +│$/)
    expect(stale.stageWorkers).toMatch(/^│ ◌ implementer r0 .* 10m +no end seen +│$/)
    expect(stale.review).toMatch(/^│ ◌ implementer +no end seen +10m /)
    await session.clock.advance(10 * MINUTE)
    const unchanged = { ...stale, tab: expect.stringMatching(/ 10m +no end seen +│$/), mini: [expect.any(String), ...stale.mini.slice(1)] }
    expect(await stageOneSurfaces($), 'a worker with no end seen kept counting its time').toEqual(unchanged)
  })

  test('draws another session\'s attempt a millisecond short of five quiet minutes running everywhere, and this session\'s own quiet attempt running and quiet', async ($, on) => {
    const { run, session } = await staleSession($, on)
    const ownBoundAt = session.clock.now()
    await $.tool.call(bindOf(QUIET_WORKER, requestPathOf(run, QUIET)))
    await session.clock.set(run.now + QUIET_FROM_MS - 1 - 400)
    await turnEnds($, session.clock, 'turn-before-quiet')
    const running = await stageOneSurfaces($)
    expect(running.tab).toMatch(/^│ ◐ implementer r0 .* 15m +│$/)
    expect(running.mini[1]).toMatch(/^◐ 5 live · \d+ done$/)
    expect(running.heading).toMatch(/Worker 1 implementer r0 · running$/)
    expect(running.state).toMatch(/^│ state {6}◐ running +│$/)
    expect(running.started).toMatch(/^│ started {4}\d\d:\d\d · ran 15m +│$/)
    expect(running.ended).toMatch(/^│ ended {6}running +│$/)
    expect(running.stageWorkers).toMatch(/^│ ◐ implementer r0 .* 15m +│$/)
    expect(running.review).toMatch(/^│ ◐ implementer +running r0 +15m /)

    await session.clock.set(ownBoundAt + QUIET_FROM_MS + 10 * SECOND)
    await pressIn(mountDeck, $, 'tab-workers')
    const tab = drawnRows(await drawnAt($, TALL_WIDE))
    expect(workerRowOf(tab, '3', '◐ correctness r0').row, tab.join('\n')).toMatch(/ quiet 5m +│$/)
    await pressIn(mountDeck, $, `open-worker-${QUIET}`)
    const card = drawnRows(await detailDrawnAt($, TALL_WIDE))
    expect([card[0], rowWith(card, /^│ state /), rowWith(card, /^│ ended /)]).toEqual([
      expect.stringMatching(/Worker 3 correctness r0 · running$/), expect.stringMatching(/^│ state {6}◐ running +│$/), expect.stringMatching(/^│ ended {6}running +│$/),
    ])
  })

  test('draws another session\'s attempt with no end seen in glyphs the kit counts as chrome, on its tab row and its worker card', async ($, on) => {
    const { run, session } = await staleSession($, on)
    await session.clock.set(run.now + QUIET_FROM_MS + 10 * SECOND)
    const dataCharacters = dataCharactersOf(Object.values(run.files).map(file => file.text))
    const tab = await drawnAt($, TALL_WIDE)
    expect(drawnRows(tab).some(row => row.startsWith('│ ◌ implementer r0 ')), drawnRows(tab).join('\n')).toBe(true)
    await pressIn(mountDeck, $, `open-worker-${STAGE_1}`)
    const card = await detailDrawnAt($, TALL_WIDE)
    expect(drawnRows(card).some(row => /^│ state {6}◌ no end seen/.test(row)), drawnRows(card).join('\n')).toBe(true)
    const problems = [...glyphProblems(tab, dataCharacters), ...glyphProblems(card, dataCharacters)]
    expect(problems, problems.join('\n')).toEqual([])
  })
})

/** A credential of each family the deck redacts: an Anthropic key, a GitHub token and a password assignment. */
const PLANTED = 'sk-ant-api03-PLANTEDsecret0 ghp_PLANTED0123456789abcdef password=PlantedPw9'
/** PLANTED as every surface draws it. */
const PLANTED_DRAWN = `sk-ant-${REDACTED} ghp_${REDACTED} password=${REDACTED}`
/** The secret part of each credential PLANTED holds: no drawing holds any of them. */
const PLANTED_SECRETS = ['PLANTEDsecret0', 'PLANTED0123456789abcdef', 'PlantedPw9']
const PLANTED_TOKEN = 'ghp_PLANTED0123456789abcdef'
/** Wide enough that every row these tests read draws whole. */
const VERY_WIDE: DeckSize = { bodyColumns: 220, bodyRows: 80, placement: 'dock' }
/** A Downbeat worker no request holds, which another session stored ended. */
const ENDED_HELPER: Worker = { agentId: agentIdOf(0x51), kind: 'implementer', label: `scratch: ${PLANTED}` }

/** `text` with every character a regular expression reads as syntax escaped. */
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function expectNoPlantedSecret(rows: readonly string[], where: string): void {
  const shown = rows.join('\n')
  for (const secret of PLANTED_SECRETS) expect(shown, `${where} draws ${secret}:\n${shown}`).not.toContain(secret)
}

/** The `↳ …` preview a drawn row holds, without the border and padding after it; empty for any other row. */
const previewText = (row: string): string => /↳ .*?(?= *│$)/.exec(row)?.[0] ?? ''

/**
 * 'run running' with stage 1's request bound by a worker that read a file named PLANTED, and an ended helper no
 * request holds that another session stored with PLANTED in its label, previews and end reason; then the deck opens on
 * the Workers tab.
 */
async function plantedSession($: Engine, on: On) {
  const run = joinedRun()
  const helper: StoredWorker = {
    label: ENDED_HELPER.label, spawnedAt: run.now - MINUTE, lastActiveAt: run.now - MINUTE, previews: [`Read ${PLANTED}`],
    ended: { reason: PLANTED, durationMs: MINUTE, at: run.now - MINUTE }, sessionId: OTHER_SESSION,
  }
  const session = world(on, run.files, { store: { workers: { schema: 1, agents: { [ENDED_HELPER.agentId]: helper } } } })
  await session.clock.set(run.now)
  await start($, session.clock)
  const worker: Worker = { ...STAGE_1_WORKER, label: `1: implementer ${PLANTED}` }
  await spawnAndBind($, session, worker, requestPathOf(run, STAGE_1), 1)
  await $.tool.call(readOf(worker.agentId, `${ROOT}/tmp/${PLANTED}`, 'toolu_read_planted'))
  await openDeck($)
  await session.clock.advance(30 * SECOND)
  await showWorkers($)
}

describe('a worker\'s free text, redacted where it is drawn', () => {
  test('draws a credential in a preview, a label and an end reason as «redacted» in the tab\'s rows and its unattributed panel', async ($, on) => {
    await plantedSession($, on)
    const rows = drawnRows(await drawnAt($, VERY_WIDE))
    expectNoPlantedSecret(rows, 'the Workers tab')
    expect(workerRowOf(rows, '1', '◐ implementer r0').next).toMatch(new RegExp(`^│ {3}↳ Read ${escaped(PLANTED_DRAWN)} +│$`))
    const unattributed = panelRows(rows, panelTitles(rows).find(title => title.startsWith('UNATTRIBUTED')) ?? 'UNATTRIBUTED')
    expect(unattributed, rows.join('\n')).toEqual([expect.stringMatching(new RegExp(`^│ ✗ scratch: sk-ant-«.* ended ${escaped(PLANTED_DRAWN)} +│$`))])
  })

  test('names an unattributed agent\'s Button, clipped to the worker column, and its card with its label redacted', async ($, on) => {
    await plantedSession($, on)
    const agentButton = buttonsOf(await drawnAt($, VERY_WIDE)).find(button => button.props?.key === `open-agent-${ENDED_HELPER.agentId}`)
    expect(agentButton?.props?.label).toBe(`scratch: sk-ant-${REDACTED.slice(0, 7)}…`)
    await pressIn(mountDeck, $, `open-agent-${ENDED_HELPER.agentId}`)
    const card = drawnRows(await detailDrawnAt($, VERY_WIDE))
    expectNoPlantedSecret(card, 'the agent card')
    expect(card[0], card.join('\n')).toBe(`‹ b: back  Agent scratch: ${PLANTED_DRAWN} · ended ${PLANTED_DRAWN}`)
  })

  test('draws a worker\'s preview alike in the Workers tab, the worker card and the stage\'s Workers', async ($, on) => {
    await plantedSession($, on)
    const inTab = previewText(workerRowOf(drawnRows(await drawnAt($, VERY_WIDE)), '1', '◐ implementer r0').next)
    expect(inTab).toBe(`↳ Read ${PLANTED_DRAWN}`)
    await pressIn(mountDeck, $, `open-worker-${STAGE_1}`)
    const card = drawnRows(await detailDrawnAt($, VERY_WIDE))
    expectNoPlantedSecret(card, 'the worker card')
    expect(panelRows(card, '1 implementer · implement r0')).toContainEqual(expect.stringMatching(new RegExp(`^│ last {7}Read ${escaped(PLANTED_DRAWN)} · bind +│$`)))
    expect(panelRows(card, 'ATTEMPTS · 1')).toContainEqual(expect.stringMatching(new RegExp(`^│ {7}1: implementer ${escaped(PLANTED_DRAWN)} +│$`)))
    await pressIn(mountDeck, $, 'tab-run')
    await pressIn(mountDeck, $, 'open-stage-1')
    await pressIn(mountDetail, $, 'detail-workers')
    const stage = drawnRows(await detailDrawnAt($, VERY_WIDE))
    expectNoPlantedSecret(stage, 'the stage\'s Workers')
    expect(stage.map(previewText).filter(preview => preview !== '')).toEqual([inTab])
  })

  test('keeps whole a label within the overlay\'s 120-character cut, and leaves out whole a word that cut would split', async ($, on) => {
    const withinTheCut = `1: implementer ${'note '.repeat(8)}${PLANTED_TOKEN}`
    const acrossTheCut = `2: implementer ${'note '.repeat(20)}${PLANTED_TOKEN}`
    expect([withinTheCut.length <= 120, acrossTheCut.indexOf(PLANTED_TOKEN) < 119, acrossTheCut.length > 120]).toEqual([true, true, true])
    const run = joinedRun()
    const session = world(on, run.files)
    await session.clock.set(run.now)
    await start($, session.clock)
    await spawnAndBind($, session, { ...STAGE_1_WORKER, label: withinTheCut }, requestPathOf(run, STAGE_1), 1)
    await spawnAndBind($, session, { ...STAGE_2_WORKER, label: acrossTheCut }, requestPathOf(run, STAGE_2), 2)
    await openDeck($)
    await session.clock.advance(30 * SECOND)
    await showWorkers($)
    await pressIn(mountDeck, $, `open-worker-${STAGE_1}`)
    const whole = panelRows(drawnRows(await detailDrawnAt($, VERY_WIDE)), 'ATTEMPTS · 1')
    expect(whole).toContainEqual(expect.stringMatching(new RegExp(`^│ {7}1: implementer (?:note ){8}ghp_${REDACTED} +│$`)))
    expect(whole.join('\n')).not.toContain('ghp_PLAN')
    await pressIn(mountDeck, $, `open-worker-${STAGE_2}`)
    const cut = panelRows(drawnRows(await detailDrawnAt($, VERY_WIDE)), 'ATTEMPTS · 1')
    expect(cut).toContainEqual(expect.stringMatching(/^│ {7}2: implementer (?:note ){19}note… +│$/))
    expect(cut.join('\n')).not.toContain('ghp_')
  })
})
