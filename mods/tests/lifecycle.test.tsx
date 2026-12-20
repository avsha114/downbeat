// d=$(sh mods/test-dir.sh) && claude plugin test "$d". How the deck opens and redraws over a session:
// typing /orchestrate opens it beside the transcript without the keyboard where it docks and this install draws, and
// passes the command on as typed; /downbeat-deck gives an open deck the keyboard, or says how to; new run data redraws
// it only when what it draws changed, at most once a second, while a person's press redraws it at once.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { CommandRunInput, CommandRunResult, On } from 'claude-code'
import { HOME, NEXT_SID, NOW, ROOT, SID, start, world, type Files, type WorldOptions } from './kit/world.ts'
import { drawnRows } from './kit/render.ts'
import { claimFileText } from '../deck/election.ts'

const SECOND = 1_000
const MIN = 60_000
const PANE_ID = 'downbeat-deck'
const ORCHESTRATE = 'orchestrate'
const PANE_PROPS = { title: 'Downbeat', isFocused: false, bodyColumns: 76, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 40 }, view: {} }
const PANE = { plugin: 'downbeat', surface: 'terminal' as const, component: 'Pane' as const, requestId: PANE_ID, props: PANE_PROPS }
const RUN = 'burst-plan-0123456789ab'
const RUN_DIR = `${ROOT}/.downbeat/runs/${RUN}`
/** Every worker started, and last wrote, two minutes before the session starts. */
const STARTED = NOW - 2 * MIN
/** /downbeat-deck typed at the prompt of a fullscreen session 160 columns wide. */
const DECK_COMMAND: CommandRunInput = { command: 'downbeat-deck', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } }
const DETAIL_PANE_ID = 'downbeat-detail'
/** What the command beneath the plugin answers, so a test can tell it ran and that its answer came back whole. */
const RAN: CommandRunResult = { text: 'orchestrate ran', context: ['the run started'] }

const stageIds = (count: number): string[] => Array.from({ length: count }, (_, index) => String(index + 1))
const requestOf = (stageId: string): string => stageId.repeat(32)

function planText(count: number): string {
  const stages = stageIds(count).flatMap(id => [`  - id: '${id}'`, `    title: Stage ${id}`, '    dependsOn: []', `    files: [s${id}.ts]`])
  return ['downbeat: 2', 'name: burst-plan', 'stages:', ...stages, ''].join('\n')
}

const runDirOf = (runId: string): string => `${ROOT}/.downbeat/runs/${runId}`

/** Run `runId`'s journal with `count` implementers in flight, the first stage's review at round `firstRound`. */
function journalText(count: number, firstRound: number, runId = RUN): string {
  const stages = Object.fromEntries(stageIds(count).map(id => [id, {
    worktree: `${ROOT}/.worktrees/downbeat/${runId}/stage-0${id}-${id}`, branch: `downbeat/${runId}-0${id}-${id}`, base: '0'.repeat(40),
    status: 'running', implementationDone: false, checksPassed: false, requestId: requestOf(id),
    review: { rounds: id === '1' ? firstRound : 0, open: [], notes: [], reviewers: ['correctness'], status: 'review', reason: '' },
  }]))
  return JSON.stringify({
    version: 2, storage: 'runs', id: runId, repository: ROOT, planPath: `${ROOT}/plan.yaml`, planHash: 'h1', parentBranch: 'main', parentHead: '0'.repeat(40),
    branch: `downbeat/${runId}`, worktree: `${ROOT}/.worktrees/downbeat/${runId}/plan`, status: 'running', numberedStages: true, concurrency: count,
    active: Object.fromEntries(stageIds(count).map(id => [id, 'implementer'])), stages, receipts: [],
  })
}

const startedMarkerOf = (stageId: string, runId = RUN): string => `${runDirOf(runId)}/requests/${requestOf(stageId)}.json.started`

/** A live run with `count` workers in flight, each started, and every file last written, at `writtenAt`. */
function workersRun(count: number, runId = RUN, writtenAt = STARTED): Files {
  const runDir = runDirOf(runId)
  const files: Files = {
    [`${ROOT}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: NOW - 60 * MIN },
    [`${runDir}/run.json`]: { text: journalText(count, 0, runId), mtimeMs: writtenAt },
    [`${runDir}/plan.yaml`]: { text: planText(count), mtimeMs: writtenAt },
  }
  for (const id of stageIds(count)) {
    files[`${runDir}/requests/${requestOf(id)}.json`] = { text: JSON.stringify({ id: requestOf(id), dispatch: { role: 'implementer', controller: { stage: id, round: 0 } } }), mtimeMs: writtenAt }
    files[startedMarkerOf(id, runId)] = { text: String(writtenAt), mtimeMs: writtenAt }
  }
  return files
}

/** `/<command>` as typed at the prompt of a session `columns` wide, fullscreen unless said otherwise. */
function typed(command: string, columns: number, over: Partial<CommandRunInput> = {}): CommandRunInput {
  return { command, args: '--auto-all plans/burst.yaml', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns }, ...over }
}

/** The session over a one-worker run, with the command beneath the plugin recording each input it receives. */
async function typingSession($: Engine, on: On, options: WorldOptions = {}, files: Files = workersRun(1)) {
  const session = world(on, files, options)
  const received: CommandRunInput[] = []
  on('command.run', ($, e) => (received.push(e), RAN))
  await start($, session.clock)
  return { ...session, received }
}

const claimOf = (installName: string) => `${HOME}/.claude/downbeat-deck/${installName}.json`
const freshClaim = (at: number) => ({ text: claimFileText(undefined, SID, { at, isEnded: false }, at), mtimeMs: at })

/** The command's answer and the input that reached the command beneath: both untouched by the plugin. */
async function expectPassedOn($: Engine, received: CommandRunInput[], input: CommandRunInput) {
  expect(await $.command.run(input)).toEqual(RAN)
  expect(received).toEqual([input])
}

describe('opening on /orchestrate', () => {
  const ZETA_LISTED = [{ name: ORCHESTRATE, plugin: 'downbeat-zeta' }]
  for (const columns of [110, 160]) {
    for (const command of ['downbeat:orchestrate', 'orchestrate', 'downbeat-zeta:orchestrate']) {
      test(`opens the deck docked without the keyboard for /${command} typed at ${columns} columns, and runs it as typed`, async ($, on) => {
        const { seen, received } = await typingSession($, on, { listed: ZETA_LISTED })
        await expectPassedOn($, received, typed(command, columns))
        expect(seen.openRequests).toEqual([{ id: PANE_ID, title: 'Downbeat' }])
        expect(seen.opened).toEqual([PANE_ID])
      })
    }
  }

  const notOpening: Array<[string, CommandRunInput]> = [
    ['typed at 109 columns', typed('orchestrate', 109)],
    ['typed on the main screen', typed('orchestrate', 160, { presentation: { isFullscreen: false, columns: 160 } })],
    ['run by a plugin', typed('downbeat:orchestrate', 160, { origin: { kind: 'plugin', name: 'downbeat-zeta' } })],
    ['named xorchestrate', typed('xorchestrate', 160)],
    ['named orchestrate-x', typed('orchestrate-x', 160)],
    ['under a plugin that registers no /orchestrate', typed('other:orchestrate', 160)],
  ]
  for (const [label, input] of notOpening) {
    test(`opens nothing for a command ${label}, and runs it as typed`, async ($, on) => {
      const { seen, received } = await typingSession($, on, { listed: [...ZETA_LISTED, { name: 'deploy', plugin: 'other' }] })
      await expectPassedOn($, received, input)
      expect(seen.openRequests).toEqual([])
    })
  }

  test('opens nothing while this install\'s deck is off, and runs the command as typed', { options: { deck: 'off' } }, async ($, on) => {
    const { seen, received } = await typingSession($, on)
    await expectPassedOn($, received, typed('downbeat:orchestrate', 160))
    expect(seen.openRequests).toEqual([])
  })

  for (const command of ['orchestrate', 'downbeat-dev:orchestrate']) {
    test(`opens nothing for /${command} while a fresh downbeat-dev claim draws the deck, and runs it as typed`, async ($, on) => {
      const files = { ...workersRun(1), [claimOf('downbeat-dev')]: freshClaim(NOW) }
      const { seen, received } = await typingSession($, on, { listed: [{ name: ORCHESTRATE, plugin: 'downbeat-dev' }] }, files)
      await expectPassedOn($, received, typed(command, 160))
      expect(seen.openRequests).toEqual([])
    })
  }

  test('runs the command as typed when the engine refuses the open, and logs why', async ($, on) => {
    const { seen, received } = await typingSession($, on, { openDenied: 'no room for a pane' })
    await expectPassedOn($, received, typed('orchestrate', 160))
    expect(seen.openRequests).toEqual([{ id: PANE_ID, title: 'Downbeat' }])
    expect(seen.logs).toContainEqual(expect.stringMatching(/^deck open failed: .*no room for a pane/))
  })

  test('opens an open deck again in place, and /downbeat-deck then closes it and opens it again with the keyboard', async ($, on) => {
    const { seen, received, keyboard } = await typingSession($, on)
    await expectPassedOn($, received, typed('orchestrate', 160))
    received.length = 0
    await expectPassedOn($, received, typed('downbeat:orchestrate', 160))
    expect(seen.closed).toEqual([])
    expect(keyboard.focusedId).toBeUndefined()
    expect((await $.command.run(DECK_COMMAND)).text).toBe('Downbeat deck opened.')
    expect(seen.openRequests).toEqual([{ id: PANE_ID, title: 'Downbeat' }, { id: PANE_ID, title: 'Downbeat' }, { id: PANE_ID, title: 'Downbeat', focus: true }])
    expect(seen.closed).toEqual([PANE_ID])
    expect(keyboard.focusedId).toBe(PANE_ID)
  })
})

describe('/downbeat-deck on an open deck', () => {
  test('leaves a deck that holds the keyboard where it is', async ($, on) => {
    const { seen, keyboard } = await typingSession($, on)
    expect((await $.command.run(DECK_COMMAND)).text).toBe('Downbeat deck opened.')
    expect((await $.command.run(DECK_COMMAND)).text).toBe('Downbeat deck opened.')
    expect(seen.closed).toEqual([])
    expect(keyboard.focusedId).toBe(PANE_ID)
  })

  test('takes the keyboard back for a deck the person left with Escape', async ($, on) => {
    const { seen, keyboard } = await typingSession($, on)
    await $.command.run(DECK_COMMAND)
    keyboard.release()
    expect((await $.command.run(DECK_COMMAND)).text).toBe('Downbeat deck opened.')
    expect(seen.closed).toEqual([PANE_ID])
    expect(keyboard.focusedId).toBe(PANE_ID)
  })

  test('says ctrl+x Tab gives the deck the keys when the surface refuses it the keyboard, and keeps the deck open', async ($, on) => {
    const { panes, keyboard, received } = await typingSession($, on)
    await expectPassedOn($, received, typed('orchestrate', 160))
    keyboard.isFocusRefused = true
    expect((await $.command.run(DECK_COMMAND)).text).toBe('Downbeat deck opened; ctrl+x Tab gives it the keys.')
    expect([...panes.keys()]).toEqual([PANE_ID])
    expect(keyboard.focusedId).toBeUndefined()
  })

  test('says ctrl+x Tab gives the deck the keys while the detail pane holds them', async ($, on) => {
    const { panes, keyboard, clock } = await typingSession($, on)
    await $.command.run(DECK_COMMAND)
    await clock.advance(5 * SECOND)
    const ui = await $.ui.mount(PANE)
    await ui.press({ key: 'open-stage-1' })
    await ui.unmount()
    expect(keyboard.focusedId).toBe(DETAIL_PANE_ID)
    expect((await $.command.run(DECK_COMMAND)).text).toBe('Downbeat deck opened; ctrl+x Tab gives it the keys.')
    expect([...panes.keys()].sort()).toEqual([PANE_ID, DETAIL_PANE_ID].sort())
    expect(keyboard.focusedId).toBe(DETAIL_PANE_ID)
  })
})

/** The session over `files` with the deck opened by /downbeat-deck and drawn on the terminal; counts every redraw. */
async function shownDeck($: Engine, on: On, files: Files) {
  const session = world(on, files)
  const redraws = { count: 0 }
  on('ui.invalidate', ($, e, next) => (redraws.count += 1, next(e)))
  await start($, session.clock)
  await $.command.run({ command: 'downbeat-deck', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  const ui = await $.ui.mount(PANE)
  return { ...session, redraws, ui }
}

/** Ends one turn of each of `count` Workflow workers. */
async function workersEndTurns($: Engine, count: number, tick: number) {
  for (const id of stageIds(count)) {
    await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: `worker-${id}-${tick}`, reason: 'answer', agentId: `agent-${id}` })
  }
}

/** What the worker table draws for `stageId`'s implementer: its status column and its elapsed time. */
const workerRow = (stageId: string, status: string, elapsed: string) => new RegExp(`◐ ${stageId} implementer +- +${status} +${elapsed} │$`)

async function rowsOf(ui: { drawn: () => Promise<unknown> }): Promise<string[]> {
  return drawnRows(await ui.drawn())
}

describe('redraws', () => {
  test('redraws eight workers ending turns every 100 ms for ten seconds at most eleven times, Refresh presses between scans included', async ($, on) => {
    const files = workersRun(8)
    const { clock, redraws, ui } = await shownDeck($, on, files)
    await clock.advance(5 * SECOND)
    const before = redraws.count
    for (let tick = 1; tick <= 100; tick += 1) {
      files[`${RUN_DIR}/run.json`] = { text: journalText(8, tick), mtimeMs: clock.now() }
      for (const id of stageIds(8)) files[startedMarkerOf(id)] = { text: String(STARTED), mtimeMs: clock.now() }
      await workersEndTurns($, 8, tick)
      if (tick % 5 === 0) await ui.press({ key: 'refresh' })
      await clock.advance(100)
    }
    const burst = redraws.count - before
    expect(burst).toBeLessThanOrEqual(11)
    expect(burst).toBeGreaterThanOrEqual(9)
    await clock.advance(SECOND)
    expect(await rowsOf(ui)).toContainEqual(expect.stringMatching(/^│ ▸ 1 Stage 1 +implement +r100 /))
  })

  test('does not redraw thirty seconds of unchanged scans while no drawn time label changes', async ($, on) => {
    const { seen, clock, redraws } = await shownDeck($, on, workersRun(1))
    const scans = () => seen.lists.filter(path => path === RUN_DIR).length
    // Every label counts from STARTED and turns over at 30 s past each minute: none does from 35 s to 65 s.
    await clock.set(NOW + 35 * SECOND)
    const [beforeScans, before] = [scans(), redraws.count]
    await clock.set(NOW + 65 * SECOND)
    expect(scans()).toBe(beforeScans + 6)
    expect(redraws.count).toBe(before)
  })

  test('redraws a quiet run once for each change of its drawn minutes, so its worker\'s times keep advancing', async ($, on) => {
    const { clock, redraws, ui } = await shownDeck($, on, workersRun(1))
    expect(await rowsOf(ui)).toContainEqual(expect.stringMatching(workerRow('1', 'wrote 2m ago', '2m')))
    const before = redraws.count
    let drawn = (await rowsOf(ui)).join('\n')
    let drawnChanges = 0
    for (let step = 0; step < 120; step += 1) {
      await clock.advance(5 * SECOND)
      const rows = (await rowsOf(ui)).join('\n')
      if (rows !== drawn) drawnChanges += 1
      drawn = rows
    }
    expect(await rowsOf(ui)).toContainEqual(expect.stringMatching(workerRow('1', 'wrote 12m ago', '12m')))
    expect(redraws.count - before).toBe(drawnChanges)
    expect(drawnChanges).toBeGreaterThanOrEqual(10)
  })

  test('asks once to redraw a pane the engine kept through a reload that no surface drew since, then only for a change', async ($, on) => {
    const files = workersRun(1)
    const { clock, panes } = world(on, files)
    let redraws = 0
    on('ui.invalidate', ($, e, next) => (redraws += 1, next(e)))
    panes.set(PANE_ID, { id: PANE_ID, title: 'Downbeat', isShown: false, isFocused: false, isPlaced: true })
    await start($, clock)
    expect(redraws).toBe(1)
    await clock.set(NOW + 25 * SECOND)
    expect(redraws).toBe(1)
    files[`${RUN_DIR}/run.json`] = { text: journalText(1, 1), mtimeMs: clock.now() }
    await clock.advance(5 * SECOND)
    expect(redraws).toBe(2)
  })

  test('redraws the Report tab when a report.md rewrite changes only its text', async ($, on) => {
    const report = `${RUN_DIR}/report.md`
    const files: Files = { ...workersRun(1), [report]: { text: '# Report\n\nFIRST--VERSIO of the report\n', mtimeMs: STARTED } }
    const { clock, redraws, ui } = await shownDeck($, on, files)
    await ui.press({ key: 'tab-report' })
    expect((await rowsOf(ui)).join('\n')).toContain('FIRST--VERSIO of the report')
    // No drawn time label turns over from 35 s to 65 s past the start, so only report.md's rows can ask for this redraw.
    await clock.set(NOW + 35 * SECOND)
    const before = redraws.count
    files[report] = { text: '# Report\n\nSECOND-VERSIO of the report\n', mtimeMs: clock.now() }
    await clock.advance(6 * SECOND)
    expect(redraws.count - before, 'a report.md rewrite of the same size, with no cost line, redraws the Report tab').toBeGreaterThanOrEqual(1)
    const rows = (await rowsOf(ui)).join('\n')
    expect(rows).toContain('SECOND-VERSIO of the report')
    expect(rows).not.toContain('FIRST--VERSIO')
  })

  test('redraws at once for a key press, even right after new data was drawn', async ($, on) => {
    const files = workersRun(1)
    const { clock, redraws, ui } = await shownDeck($, on, files)
    files[`${RUN_DIR}/run.json`] = { text: journalText(1, 1), mtimeMs: clock.now() }
    await clock.advance(10 * SECOND)
    expect(await rowsOf(ui)).toContainEqual(expect.stringMatching(/^│ ▸ 1 Stage 1 +implement +r1 /))
    const before = redraws.count
    await ui.press({ key: 'tab-runs' })
    expect(redraws.count).toBe(before + 1)
    expect((await ui.find({ key: 'tab-runs' }))?.props.label).toMatch(/^\[Runs/)
  })

  const RUN_NAMES = ['alpha', 'bravo', 'charlie', 'delta']
  const namedRunId = (name: string): string => `${name}-plan-0123456789ab`
  const reorders = [
    { focus: 'bravo', moved: 'charlie', key: 'next-run', listed: ['charlie', 'alpha', 'bravo', 'delta'], switched: 'delta' },
    { focus: 'charlie', moved: 'bravo', key: 'previous-run', listed: ['bravo', 'alpha', 'charlie', 'delta'], switched: 'alpha' },
  ]
  for (const { focus, moved, key, listed, switched } of reorders) {
    test(`presses ${key} from ${focus} against the runs as listed now, after a rescan moved ${moved} first without redrawing`, async ($, on) => {
      // Written 31 to 34 s before the session starts, and 35 s later still: every drawn time reads 1m throughout.
      const files: Files = Object.fromEntries(RUN_NAMES.flatMap((name, index) => Object.entries(workersRun(1, namedRunId(name), NOW - (31 + index) * SECOND))))
      const { seen, clock, redraws, ui } = await shownDeck($, on, files)
      const discoveries = () => seen.lists.filter(path => path === `${ROOT}/.downbeat/runs`).length
      const header = async () => (await rowsOf(ui))[0] ?? ''
      for (let step = 0; step < RUN_NAMES.indexOf(focus); step += 1) await ui.press({ key: 'next-run' })
      expect(await header()).toMatch(new RegExp(`^DOWNBEAT {2}${focus}-plan `))
      files[`${runDirOf(namedRunId(moved))}/run.json`] = { text: journalText(1, 0, namedRunId(moved)), mtimeMs: clock.now() }
      const [before, discoveredBefore] = [redraws.count, discoveries()]
      await clock.advance(35 * SECOND)
      expect(discoveries()).toBeGreaterThan(discoveredBefore)
      expect(redraws.count, 'a reorder the Run tab does not draw redraws nothing').toBe(before)
      await ui.press({ key })
      const focused = await header()
      expect(focused, `${key} from ${focus} focused: ${focused}`).toMatch(new RegExp(`^DOWNBEAT {2}${switched}-plan `))
      await ui.press({ key: 'tab-runs' })
      expect((await rowsOf(ui)).flatMap(row => row.match(/^│ [▸ ] (\w+)-plan /)?.[1] ?? [])).toEqual(listed)
    })
  }
})


describe('a session that goes on under a new id', () => {
  /** Every list and read the scans made under the checkout's run directories. */
  const runDirectoryCalls = (seen: { lists: string[]; reads: string[] }): number => [...seen.lists, ...seen.reads].filter(path => path.startsWith(`${ROOT}/.downbeat/`)).length

  test('keeps scanning and showing the status line after a resume, and redraws the deck /orchestrate opens then', async ($, on) => {
    const redraws = { count: 0 }
    on('ui.invalidate', ($, e, next) => (redraws.count += 1, next(e)))
    const files = workersRun(1)
    const { seen, clock, session } = await typingSession($, on, {}, files)
    await clock.advance(5 * SECOND)
    expect(seen.statuses.at(-1)).toMatch(/^downbeat burst-plan: /)
    await $.session.end({ reason: 'resume', sessionId: SID, resume: { id: SID } })
    session.id = NEXT_SID
    const callsAtResume = runDirectoryCalls(seen)
    await clock.advance(30 * SECOND)
    expect(runDirectoryCalls(seen), 'no rescan reached the run directories in the 30 s after the resume').toBeGreaterThan(callsAtResume)
    expect(seen.statuses.at(-1), 'the status line went blank after the resume').toMatch(/^downbeat burst-plan: /)

    await $.command.run(typed('orchestrate', 160))
    expect(seen.opened).toEqual([PANE_ID])
    const ui = await $.ui.mount(PANE)
    const redrawsBefore = redraws.count
    files[`${RUN_DIR}/run.json`] = { text: journalText(1, 1), mtimeMs: clock.now() }
    await clock.advance(10 * SECOND)
    expect(redraws.count, 'the deck opened after the resume never redrew the changed journal').toBeGreaterThan(redrawsBefore)
    expect(await rowsOf(ui)).toContainEqual(expect.stringMatching(/^│ ▸ 1 Stage 1 +implement +r1 /))
  })

  test('stops scanning and clears the status line once the person leaves the session', async ($, on) => {
    const { seen, clock } = await typingSession($, on)
    await clock.advance(5 * SECOND)
    expect(seen.statuses.at(-1)).toMatch(/^downbeat burst-plan: /)
    await $.session.end({ reason: 'prompt_input_exit', sessionId: SID, resume: { id: SID } })
    const callsAtExit = runDirectoryCalls(seen)
    await clock.advance(60 * SECOND)
    expect(runDirectoryCalls(seen)).toBe(callsAtExit)
    expect(seen.statuses.at(-1)).toBeUndefined()
  })
})
