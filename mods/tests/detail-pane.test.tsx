// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The downbeat-detail pane: a stage drilled into
// from the deck's stage rows and its open key, the inline rows it asks for and what its mini and the deck's say of what
// they leave out, its sub-tabs, stepping and the way back, its key table, its drawing of the real resilience
// run at the measured widths with `-` where a source lacks a value, and its lifecycle: the election and the deck
// option, a drawing fault, a pane the engine dropped or kept through a reload, a target gone.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, UiCopyResult } from 'claude-code'
import {
  BOUND_RUN_DIR, CHECKPOINT_BINDING, HOME, NOW, PLUGIN_ROOT, RESUME_PROMPT, ROOT, RUN_STATE, SID, checkpointTurn, checkpointWorld, isoTime, memoryFiles,
  start, startCheckpointSession, world, type Files, type WorldOptions,
} from './kit/world.ts'
import {
  REAL_RUNS, REPAIR_REASON, SYNTHETIC_VARIANTS, fileText, loadRun, requestId, withFile, withJournal, withJournalValue, withoutFiles, type LoadedRun,
} from './kit/fixtures.ts'
import {
  DECK_SIZES, DETAIL_PANE, buttonsOf, dataCharactersOf, deckProps, detailDrawingProblems, drawnRows, hotkeyProblems, keyTableProblems, mountDeck,
  mountDetail, panelRows, panelTitles, shownTree, type DeckSize,
} from './kit/render.ts'
import { BAND_KEYS, DECK_KEYS, DETAIL_KEYS, detailTabs, siteKeyEntry } from '../deck/keys.ts'
import { CLAIM_REFRESH_MS } from '../deck/election.ts'
import { clipMiddle } from '../deck/layout.ts'
import { checksByStage } from '../progress/check-logs.ts'
import { planDetails } from '../progress/plan-index.ts'
import { Scanner } from '../progress/scan.ts'

const SECOND = 1_000
/** Long enough for the detail to read every request file of the resilience run, at the read budget of each scan. */
const SETTLE_MS = 150_000
const COMPOSER = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } }
const DOCK_71 = DECK_SIZES['dock 71']
const MEASURED_SIZES: Record<string, DeckSize> = { 'dock 57': DECK_SIZES['dock 57'], 'dock 71': DOCK_71, 'wide 126': DECK_SIZES['wide 126'] }
const DECK_PANE = 'downbeat-deck'
const DECK_OPEN = { id: DECK_PANE, title: 'Downbeat', focus: true }
/** The rows the detail pane asks for inline: the fewest that draw it in full. */
const DETAIL_ROWS = 20
const DEV_CLAIM_FILE = `${HOME}/.claude/downbeat-deck/downbeat-dev.json`
const WORKER_ROW = /^│ [◐◌◦✓✗○] /
const INLINE_MINI = DECK_SIZES['inline 126x13 (mini)']
/** As wide as the wide layout and taller, so every row of the deck is drawn. */
const TALL_WIDE: DeckSize = { bodyColumns: 126, bodyRows: 60, placement: 'dock' }
/** Stage 3's failure-recovery reviewer of round 1, generation 1, in the resilience run. */
const STAGE_3_REQUEST = '0043962c48764396dd57ce0cc657fe8d'
const HIDDEN_ROWS_FAILURE = 'the inline drill-down hides rows the person cannot reach'
const FINDING_ROW = /^│ [BMm] (open|pending|note|resolved) /
/** Every path under a checkout's run directories. */
const RUN_FILES = /\/\.downbeat\/runs\//
const CHECK_ROW = /^│ [✓✗⋯] (pass|fail|unread) /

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

/** The resilience run, its journal fresh and awaiting merge so it stays listed while every request file reads. */
const resilienceRun = (): LoadedRun => withJournal(loadRun(REAL_RUNS.resilience), journal => {
  journal.status = 'awaiting-merge'
})


/** Presses the control keyed `key` in the deck drawn at `size`, dock 71 unless named, as its hotkey or Enter on it does. */
async function pressInDeck($: Engine, key: string, size: DeckSize = DOCK_71) {
  const ui = await mountDeck($, size)
  await ui.press({ key })
  await ui.unmount()
}

/** Presses the control keyed `key` in the detail pane drawn at dock 71. */
async function pressInDetail($: Engine, key: string) {
  const ui = await mountDetail($, DOCK_71)
  await ui.press({ key })
  await ui.unmount()
}

async function detailDrawn($: Engine, size: DeckSize = DOCK_71): Promise<unknown> {
  const ui = await mountDetail($, size)
  const drawn = await ui.drawn()
  await ui.unmount()
  return drawn
}

const detailRows = async ($: Engine, size: DeckSize = DOCK_71): Promise<string[]> => drawnRows(await detailDrawn($, size))

async function deckRows($: Engine): Promise<string[]> {
  const ui = await mountDeck($, DOCK_71)
  const rows = drawnRows(await ui.drawn())
  await ui.unmount()
  return rows
}

/** The name of the run's plan revision file, plan.yaml when the run holds no revision. */
const planFileOf = (run: LoadedRun): string =>
  Object.keys(run.files).map(path => path.slice(run.runDir.length + 1)).find(path => path.startsWith('plan-revision-')) ?? 'plan.yaml'

/** The run's plan revision, as the run directory holds it. */
function runPlan(run: LoadedRun) {
  const plan = planDetails(fileText(run, planFileOf(run)))
  if (!plan) throw new Error(`the run ${run.id} has no plan`)
  return plan
}

/** The run with its plan revision naming `files` as the integration repair's own. */
function withIntegrationFiles(run: LoadedRun, files: readonly string[]): LoadedRun {
  const planFile = planFileOf(run)
  const source = fileText(run, planFile)
  const integration = '\nintegration:\n'
  if (source.split(integration).length !== 2) throw new Error(`${planFile} has no single integration contract`)
  return withFile(run, planFile, source.replace(integration, `${integration}  files:\n${files.map(file => `    - ${file}\n`).join('')}`))
}

/** The stage `stageId` of the run's plan revision. */
function plannedStage(run: LoadedRun, stageId: string) {
  const stage = runPlan(run).stages.find(candidate => candidate.id === stageId)
  if (!stage) throw new Error(`the plan has no stage ${stageId}`)
  return stage
}

/** How many request files of the run name `stageId`. */
function stageRequestCount(run: LoadedRun, stageId: string): number {
  return Object.entries(run.files).filter(([path, file]) => /\/requests\/[0-9a-f]{32}\.json$/.test(path)
    && (JSON.parse(file.text) as { dispatch: { controller: { stage: string } } }).dispatch.controller.stage === stageId).length
}

/** The findings the reader gives the stage, from a scanner of its own over the run's files. */
async function stageFindingCount(run: LoadedRun, stageId: string): Promise<number> {
  const scanner = new Scanner(memoryFiles(run.files))
  const view = (await scanner.scan(run.root, run.now, true)).runs.find(candidate => candidate.id === run.id)
  if (!view) throw new Error(`the scanner lists no ${run.id}`)
  return ((await scanner.detail(view, run.now)).findings ?? []).filter(finding => finding.stage === stageId).length
}

/** The worktree run.json records for the stage. */
function stageWorktree(run: LoadedRun, stageId: string): string | undefined {
  const journal = JSON.parse(fileText(run, 'run.json')) as { stages: Record<string, { worktree?: string }> }
  return journal.stages[stageId]?.worktree
}

/** The reviewers run.json names for the stage. */
function stageReviewers(run: LoadedRun, stageId: string): string[] {
  const journal = JSON.parse(fileText(run, 'run.json')) as { stages: Record<string, { review: { reviewers: string[] } }> }
  return journal.stages[stageId]?.review.reviewers ?? []
}

const words = (value: string): string => value.replace(/\s+/g, ' ').trim()

/** The first `count` words of a plan text. */
const openingWords = (value: string | undefined, count: number): string => words(value ?? '').split(' ').slice(0, count).join(' ')

/** The first three words of a plan text, as the Brief's first row starts. */
const opening = (value: string | undefined): string => openingWords(value, 3)

/** A claim file of downbeat-dev on this session, fresh at `at`. */
const devClaim = (at: number) => ({ text: JSON.stringify({ schema: 1, sessions: { [SID]: { at: new Date(at).toISOString() } } }), mtimeMs: at })

describe('key table', () => {
  test('gives each detail hotkey to one control, digits only to the sub-tabs, letters and digits only', () => {
    const problems = keyTableProblems(DETAIL_KEYS)
    expect(problems, problems.join('\n')).toEqual([])
    expect(DETAIL_KEYS.map(entry => entry.hotkey).sort()).toEqual(['1', '2', '3', '4', '5', '6', 'b', 'j', 'l', 'y'])
    expect(detailTabs().map(entry => entry.label)).toEqual(['Brief', 'Review', 'Findings', 'Checks', 'Workers', 'Timeline'])
    expect(DETAIL_KEYS.every(entry => entry.scope === 'detail' && entry.owner === 'plan 3' && entry.availability === 'active')).toBe(true)
  })

  test('names each key of the three tables once, so every Button resolves to its own site\'s entry', () => {
    const ids = [...DECK_KEYS, ...DETAIL_KEYS, ...BAND_KEYS].map(entry => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const entry of DETAIL_KEYS) expect(siteKeyEntry(entry.id)).toBe(entry)
    expect(siteKeyEntry('open')).toMatchObject({ hotkey: 'o', availability: 'active' })
  })
})

describe('opening a stage', () => {
  test('a press on a stage\'s id opens downbeat-detail with the keyboard on that stage\'s Brief', async ($, on) => {
    const run = resilienceRun()
    const { seen } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-3')
    expect(seen.openRequests.at(-1)).toEqual({ id: DETAIL_PANE, title: 'Downbeat › 3', rows: DETAIL_ROWS, focus: true })
    const rows = await detailRows($)
    expect(rows[0]).toMatch(/^‹ b: back {2}3 .* · merged r1 · \d/)
    expect(rows[1]).toMatch(/^1: \[Brief\] {2}2: Review/)
    const planned = plannedStage(run, '3')
    expect(panelTitles(rows)).toEqual(['BRIEF', `ACCEPTANCE · ${planned.acceptance.length}`, `FILES · ${planned.files.length}`, 'STAGE'])
  })

  const KEYBOARD_OPENS: Array<[string, () => LoadedRun, string, string]> = [
    ['Enter on a stage\'s id', resilienceRun, 'open-stage-3', '3'],
    ['o on a run with a blocked stage', SYNTHETIC_VARIANTS['run blocked'], 'open', '2'],
  ]
  for (const [what, load, key, stageId] of KEYBOARD_OPENS) {
    test(`${what} in the deck holding the keyboard brings downbeat-detail to the front with it, the deck a tab behind, and b gives it back`, async ($, on) => {
      const run = load()
      const { panes, keyboard } = await deckOver($, on, run.files, run.now)
      expect(keyboard.focusedId).toBe(DECK_PANE)
      await pressInDeck($, key)
      expect([...panes.values()]).toEqual([
        { id: DETAIL_PANE, title: `Downbeat › ${stageId}`, isShown: true, isFocused: true, isPlaced: true },
        { id: DECK_PANE, title: 'Downbeat', isShown: false, isFocused: false, isPlaced: true },
      ])
      expect((await detailRows($))[0]).toMatch(new RegExp(`^‹ b: back {2}${stageId} `))
      await pressInDetail($, 'detail-review')
      expect(panelTitles(await detailRows($))[0]).toBe('REVIEW')
      await pressInDetail($, 'back')
      expect([...panes.values()]).toEqual([{ id: DECK_PANE, title: 'Downbeat', isShown: true, isFocused: true, isPlaced: true }])
    })
  }

  test('opens downbeat-detail while the press still asks for it, before the deck gives up the keyboard, then asks for the keyboard again', async ($, on) => {
    const run = resilienceRun()
    // The hooks above the world's, registered first, record each open and close of the press with who held the keys.
    const calls: string[] = []
    let held: () => string | undefined = () => undefined
    let isRecording = false
    const record = (call: string) => { if (isRecording) calls.push(call) }
    const opening = (e: { id: string; focus?: true }) => `open ${e.id}${e.focus ? ' focus' : ''} keys:${held() ?? 'prompt'}`
    // Claude Code counts an open made after the deck's release as unasked, and seats an unasked pane beside a docked
    // deck narrower than 144 columns only for an id once asked.
    let isDetailAsked = false
    on('ui.open', { id: DETAIL_PANE }, ($, e, next) => {
      record(opening(e))
      if (calls.includes(`close ${DECK_PANE}`) && !isDetailAsked) return { value: { isPlaced: false as const, reason: 'the terminal is 130 columns; an unasked pane needs 144' } }
      isDetailAsked = true
      return next(e)
    })
    on('ui.open', { id: DECK_PANE }, ($, e, next) => (record(opening(e)), next(e)))
    on('ui.close', { id: DECK_PANE }, ($, e, next) => (record(`close ${e.id}`), next(e)))
    const { panes, keyboard } = await deckOver($, on, run.files, run.now)
    held = () => keyboard.focusedId
    expect(keyboard.focusedId).toBe(DECK_PANE)
    isRecording = true
    await pressInDeck($, 'open-stage-3')
    expect(calls).toEqual([
      `open ${DETAIL_PANE} focus keys:${DECK_PANE}`,
      `close ${DECK_PANE}`,
      `open ${DECK_PANE} keys:prompt`,
      `open ${DETAIL_PANE} focus keys:prompt`,
    ])
    expect([...panes.values()]).toEqual([
      { id: DETAIL_PANE, title: 'Downbeat › 3', isShown: true, isFocused: true, isPlaced: true },
      { id: DECK_PANE, title: 'Downbeat', isShown: false, isFocused: false, isPlaced: true },
    ])
  })

  test('asks for the keyboard once when no pane holds it', async ($, on) => {
    const run = resilienceRun()
    const { seen, keyboard } = await deckOver($, on, run.files, run.now)
    keyboard.release()
    const before = seen.openRequests.length
    await pressInDeck($, 'open-stage-3')
    expect(seen.openRequests.slice(before)).toEqual([{ id: DETAIL_PANE, title: 'Downbeat › 3', rows: DETAIL_ROWS, focus: true }])
    expect(keyboard.focusedId).toBe(DETAIL_PANE)
  })

  test('leaves the deck where it stands when it does not hold the keyboard', async ($, on) => {
    const run = resilienceRun()
    const { seen, panes, keyboard } = await deckOver($, on, run.files, run.now)
    keyboard.release()
    await pressInDeck($, 'open-stage-3')
    expect(seen.closed).toEqual([])
    expect([...panes.values()]).toEqual([
      { id: DECK_PANE, title: 'Downbeat', isShown: false, isFocused: false, isPlaced: true },
      { id: DETAIL_PANE, title: 'Downbeat › 3', isShown: true, isFocused: true, isPlaced: true },
    ])
  })

  test('draws each stage row\'s id and title as a Button with no hotkey, in the row\'s own text and colours', async ($, on) => {
    const run = resilienceRun()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    const drawn = await ui.drawn()
    const rows = drawnRows(drawn)
    for (const id of ['1', '2', '3', '4', '5', '6', '7', '8', '_integration']) {
      const button = await ui.find({ key: `open-stage-${id}` })
      const label = String(button?.props.label)
      expect(label).toMatch(new RegExp(`^${id}( \\S|$)`))
      expect(rows.some(row => row.startsWith(`│ ✓ ${label} `)), `no row starts with ${label}`).toBe(true)
      expect(button?.props.hotkey).toBeUndefined()
      expect(button?.props.dimColor).toBe(true)
      expect(rows).toContainEqual(expect.stringMatching(new RegExp(`^│ ✓ ${id} .* merged +r\\d `)))
    }
    expect(hotkeyProblems(drawn)).toEqual([])
    expect((await ui.find({ key: 'open-stage-7' }))?.props).toMatchObject({ label: '7 Let the integration…', dimColor: true })
    expect((await ui.find({ type: 'Text', text: /^ +merged +r2 / }))?.props.dimColor).toBe(true)
  })

  const NEEDING: Array<[string, () => LoadedRun, string]> = [
    ['the blocked stage of a blocked run', SYNTHETIC_VARIANTS['run blocked'], '2'],
    ['a blocked stage before a running one earlier in the plan', SYNTHETIC_VARIANTS['stages pending, running and blocked'], '4'],
    ['the stage in repair', SYNTHETIC_VARIANTS['review in repair'], '2'],
    ['the stage in repair, not a running stage earlier in the plan', SYNTHETIC_VARIANTS['running before repair'], '3'],
    ['the running stage', SYNTHETIC_VARIANTS['run running'], '4'],
  ]
  for (const [what, load, stageId] of NEEDING) {
    test(`o on the Run tab opens ${what}`, async ($, on) => {
      const run = load()
      const { seen } = await deckOver($, on, run.files, run.now)
      const ui = await mountDeck($, DOCK_71)
      const open = await ui.find({ key: 'open' })
      expect(open?.props).toMatchObject({ hotkey: 'o', label: 'Open' })
      expect(open?.props.dimColor).toBeUndefined()
      await ui.press({ key: 'open' })
      expect(seen.openRequests.at(-1)).toEqual({ id: DETAIL_PANE, title: `Downbeat › ${stageId}`, rows: DETAIL_ROWS, focus: true })
      expect((await detailRows($))[0]).toMatch(new RegExp(`^‹ b: back {2}${stageId} `))
    })
  }

  const WHY_NEEDED: Array<[string, () => LoadedRun, string, string, string]> = [
    ['a blocked stage', SYNTHETIC_VARIANTS['run blocked'], '2', 'NEEDS YOU · blocked', 'A repair did not resolve its finding; revise the approach before retrying'],
    ['a stage in repair', SYNTHETIC_VARIANTS['running before repair'], '3', 'NEEDS YOU · repair', REPAIR_REASON],
  ]
  for (const [what, load, stageId, title, reason] of WHY_NEEDED) {
    test(`o on ${what} lands on its Brief with its review's reason drawn above the brief`, async ($, on) => {
      const run = load()
      await deckOver($, on, run.files, run.now)
      await pressInDeck($, 'open')
      const rows = await detailRows($)
      expect(rows[0]).toMatch(new RegExp(`^‹ b: back {2}${stageId} `))
      expect(panelTitles(rows).slice(0, 2), rows.join('\n')).toEqual([title, 'BRIEF'])
      expect(words(panelRows(rows, title).map(row => row.replace(/^│ (.*?) *│$/, '$1')).join(' '))).toBe(reason)
    })
  }

  test('draws no reason above the Brief of a stage that does not need the person', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['running before repair']()
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-2')
    expect(panelTitles(await detailRows($))[0]).toBe('BRIEF')
  })

  test('draws Open dim where no stage needs the person, and a press says how to open one instead', async ($, on) => {
    const run = resilienceRun()
    const { seen } = await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    expect((await ui.find({ key: 'open' }))?.props.dimColor).toBe(true)
    await ui.press({ key: 'open' })
    expect(seen.opened.filter(id => id === DETAIL_PANE)).toEqual([])
    expect(drawnRows(await ui.drawn()).join(' ')).toContain('No stage is blocked, in repair or running: Tab to a stage\'s id and press Enter to open it.')
  })

  test('draws Open on every tab', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run blocked']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    for (const tab of ['tab-findings', 'tab-workers', 'tab-report', 'tab-log', 'tab-runs', 'tab-questions', 'tab-run']) {
      await ui.press({ key: tab })
      expect(await ui.find({ key: 'open' }), tab).toBeDefined()
    }
  })
})

describe('the inline drill-down', () => {
  test('opens from a stage\'s id and a worker row asking for the rows that draw it in full, and its mini says a taller pane shows the rest', async ($, on) => {
    const run = resilienceRun()
    const { seen } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-3')
    const stageOpen = seen.openRequests.at(-1)
    const stageMini = await detailRows($, INLINE_MINI)
    await pressInDeck($, 'tab-workers', TALL_WIDE)
    await pressInDeck($, `open-worker-${STAGE_3_REQUEST}`, TALL_WIDE)
    const workerOpen = seen.openRequests.at(-1)
    const workerMini = await detailRows($, INLINE_MINI)
    for (const opened of [stageOpen, workerOpen]) {
      expect(opened, HIDDEN_ROWS_FAILURE).toMatchObject({ id: DETAIL_PANE, focus: true })
      expect(opened?.rows ?? 0, HIDDEN_ROWS_FAILURE).toBeGreaterThanOrEqual(DETAIL_ROWS)
    }
    for (const rows of [stageMini, workerMini]) {
      expect(rows, `${HIDDEN_ROWS_FAILURE}:\n${rows.join('\n')}`).toContainEqual(expect.stringMatching(/^↓\d+ more · a taller pane shows all$/))
    }
    await pressInDetail($, 'back')
    expect(seen.closed.at(-1)).toBe(DETAIL_PANE)
    expect(seen.openRequests.at(-1)).toEqual(DECK_OPEN)
  })

  test('says in the deck\'s mini that a taller pane lists the stages when o finds none needing the person, naming no control the mini lacks', async ($, on) => {
    const run = resilienceRun()
    const { seen } = await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, INLINE_MINI)
    expect(buttonsOf(await ui.drawn()).filter(button => String(button.props?.key).startsWith('open-stage-'))).toEqual([])
    await ui.press({ key: 'open' })
    const rows = drawnRows(await ui.drawn())
    await ui.unmount()
    expect(seen.opened.filter(id => id === DETAIL_PANE)).toEqual([])
    expect(rows, `the deck's mini names a control it does not draw:\n${rows.join('\n')}`).toContainEqual(expect.stringMatching(/^✓ No stage needs you: a taller pane lists the stages\.$/))
  })
})

describe('the seat the surface gives the pane', () => {
  test('draws the stage with no control where the surface seats the pane as a widget, and as a dock of its size where it seats it full', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const session = world(on, run.files)
    await session.clock.set(run.now)
    await start($, session.clock)
    await openDeck($)
    await session.clock.advance(30 * SECOND)
    await pressInDeck($, 'open-stage-_integration')
    const widget = await mountDetail($, { bodyColumns: 76, bodyRows: 34, placement: 'widget' }, 'desktop')
    const drawn = await widget.drawn()
    await widget.unmount()
    const rows = drawnRows(drawn)
    expect(buttonsOf(drawn)).toEqual([])
    expect(rows.length, rows.join('\n')).toBeLessThanOrEqual(8)
    expect(rows[0]).toStartWith('_integration Verify integrated behavior · ')
    expect(rows[1]).toBe('BRIEF')
    expect(rows.at(-1)).toMatch(/^↓\d+ more · the expanded pane shows all$/)
    const full = await detailDrawn($, { ...INLINE_MINI, placement: 'full' })
    expect(shownTree(full)).toEqual(shownTree(await detailDrawn($, { ...INLINE_MINI, placement: 'dock' })))
    expect(drawnRows(full)[0]).toStartWith('‹ b: back  _integration Verify integrated behavior · ')
    expect(drawnRows(full).length).toBeGreaterThan(8)
  })
})

describe('in the pane', () => {

  test('steps through the stages in plan order on j and l, wrapping at both ends, and retitles the pane', async ($, on) => {
    const run = resilienceRun()
    const { seen } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-1')
    await pressInDetail($, 'detail-review')
    const shownStage = async () => /^‹ b: back {2}(\S+) /.exec((await detailRows($))[0] ?? '')?.[1]
    for (const id of ['2', '3', '4', '5', '6', '7', '8', '_integration', '1']) {
      await pressInDetail($, 'next-stage')
      expect(await shownStage()).toBe(id)
      expect(seen.openRequests.at(-1)).toEqual({ id: DETAIL_PANE, title: `Downbeat › ${id}`, rows: DETAIL_ROWS })
    }
    await pressInDetail($, 'previous-stage')
    expect(await shownStage()).toBe('_integration')
    expect(panelTitles(await detailRows($))[0]).toBe('REVIEW')
  })

  test('b closes the pane and opens the deck again with the keyboard', async ($, on) => {
    const run = resilienceRun()
    const { seen, panes } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-2')
    expect([...panes.keys()]).toContain(DETAIL_PANE)
    await pressInDetail($, 'back')
    expect(seen.closed.at(-1)).toBe(DETAIL_PANE)
    expect([...panes.keys()]).toEqual(['downbeat-deck'])
    expect(seen.openRequests.at(-1)).toEqual(DECK_OPEN)
  })

  test('y copies the stage\'s worktree path, and says why it copies nothing where run.json names none', async ($, on) => {
    const copies: string[] = []
    const answer: { value: UiCopyResult } = { value: { isCopied: true } }
    on('ui.copy', ($, e) => (copies.push(e.text), { value: answer.value }))
    const run = withJournalValue(resilienceRun(), ['stages', '2', 'worktree'], undefined)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-3')
    await pressInDetail($, 'copy-worktree')
    const worktree = `${ROOT}/.worktrees/downbeat/${run.id}/stage-03-3`
    expect(copies).toEqual([worktree])
    expect((await detailRows($)).join(' ')).toContain(`✓ Copied ${ROOT}/.worktrees/downbeat/`)
    await pressInDetail($, 'previous-stage')
    const ui = await mountDetail($, DOCK_71)
    expect((await ui.find({ key: 'copy-worktree' }))?.props.dimColor).toBe(true)
    await ui.press({ key: 'copy-worktree' })
    expect(copies).toHaveLength(1)
    expect(drawnRows(await ui.drawn()).join(' ')).toContain('! No copy: run.json records no worktree for this stage.')
  })
})

/** A row of a stage's sub-tab that opens an item: the sub-tab, the row's Button and label, and the item's heading. */
type ItemRow = { what: string; load: () => LoadedRun; stageId: string; tab: string; button: string; label: string; title: string; heading: RegExp; panel: RegExp }

const ITEM_ROWS: readonly ItemRow[] = [
  {
    what: 'a worker row', load: resilienceRun, stageId: '3', tab: 'detail-workers', button: `open-worker-${STAGE_3_REQUEST}`, label: 'failure-recovery r1 g1',
    title: 'Downbeat › worker', heading: /^‹ b: back {2}Worker 3 failure-recovery r1 g1 · done$/, panel: /^WORKERS · /,
  },
  {
    what: 'a finding row', load: SYNTHETIC_VARIANTS['review in repair'], stageId: '2', tab: 'detail-findings', button: 'open-finding-open-2-data-migration-DM-9',
    label: 'DM-9 · data-migration', title: 'Downbeat › finding DM-9', heading: /^‹ b: back {2}Finding DM-9 · blocker · open$/, panel: /^FINDINGS · /,
  },
]

describe('a stage\'s rows', () => {
  for (const row of ITEM_ROWS) {
    test(`${row.what} on the stage's sub-tab is a Button over its id and title, with no hotkey, that opens its item in the same pane`, async ($, on) => {
      const run = row.load()
      const { seen, keyboard } = await deckOver($, on, run.files, run.now)
      await pressInDeck($, `open-stage-${row.stageId}`)
      await pressInDetail($, row.tab)
      const ui = await mountDetail($, DOCK_71)
      const drawn = await ui.drawn()
      const button = await ui.find({ key: row.button })
      expect(String(button?.props.label).startsWith(row.label), String(button?.props.label)).toBe(true)
      expect(button?.props.hotkey).toBeUndefined()
      expect(hotkeyProblems(drawn, DETAIL_KEYS)).toEqual([])
      const closedBefore = seen.closed.length
      await ui.press({ key: row.button })
      await ui.unmount()
      expect(seen.openRequests.at(-1)).toEqual({ id: DETAIL_PANE, title: row.title, rows: DETAIL_ROWS })
      expect(seen.closed).toHaveLength(closedBefore)
      expect(keyboard.focusedId).toBe(DETAIL_PANE)
      expect((await detailRows($))[0]).toMatch(row.heading)
    })

    test(`b from ${row.what}'s item goes back to the stage's sub-tab, and b again gives the deck the keyboard`, async ($, on) => {
      const run = row.load()
      const { seen, keyboard } = await deckOver($, on, run.files, run.now)
      await pressInDeck($, `open-stage-${row.stageId}`)
      await pressInDetail($, row.tab)
      await pressInDetail($, row.button)
      const closedBefore = seen.closed.length
      await pressInDetail($, 'back')
      expect(seen.closed).toHaveLength(closedBefore)
      expect(seen.openRequests.at(-1)).toEqual({ id: DETAIL_PANE, title: `Downbeat › ${row.stageId}`, rows: DETAIL_ROWS })
      const rows = await detailRows($)
      expect(rows[0]).toMatch(new RegExp(`^‹ b: back {2}${row.stageId} `))
      expect(panelTitles(rows)[0]).toMatch(row.panel)
      expect(keyboard.focusedId).toBe(DETAIL_PANE)
      await pressInDetail($, 'back')
      expect(seen.closed.at(-1)).toBe(DETAIL_PANE)
      expect(seen.openRequests.at(-1)).toEqual(DECK_OPEN)
      expect(keyboard.focusedId).toBe(DECK_PANE)
    })
  }
})

describe('the drill-down of the real runs', () => {
  const RUNS: Array<[string, () => LoadedRun, string]> = [['resilience', resilienceRun, '7']]
  for (const [name, load, stageId] of RUNS) {
    for (const [sizeName, size] of Object.entries(DECK_SIZES)) {
      test(`draws every sub-tab of the ${name} run's stage ${stageId} at ${sizeName} within the width, hotkeys from its table, chrome glyphs only`, async ($, on) => {
        const run = load()
        const dataCharacters = dataCharactersOf(Object.values(run.files).map(file => file.text))
        await deckOver($, on, run.files, run.now)
        await pressInDeck($, `open-stage-${stageId}`)
        for (const entry of detailTabs()) {
          await pressInDetail($, entry.id)
          const drawn = await detailDrawn($, size)
          const problems = detailDrawingProblems(drawn, size.bodyColumns, dataCharacters)
          expect(problems, `${entry.label}: ${problems.join('\n')}\n\n${drawnRows(drawn).join('\n')}`).toEqual([])
          expect(buttonsOf(drawn).some(button => button.props?.key === 'back')).toBe(true)
        }
      })
    }

    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      test(`draws the ${name} run's stage ${stageId} at ${sizeName}: brief, acceptance, verdicts with served models, findings, workers, timeline`, async ($, on) => {
        const run = load()
        await deckOver($, on, run.files, run.now)
        await pressInDeck($, `open-stage-${stageId}`)
        const planned = plannedStage(run, stageId)
        const brief = await detailRows($, size)
        expect(words(panelRows(brief, 'BRIEF')[0] ?? '')).toContain(opening(planned.brief))
        expect(panelRows(brief, `ACCEPTANCE · ${planned.acceptance.length}`).filter(row => row.startsWith('│ ◦ '))).toHaveLength(planned.acceptance.length)
        expect(planned.files.length).toBeGreaterThan(0)
        expect(panelRows(brief, `FILES · ${planned.files.length}`).map(row => row.replace(/^│ (.*?) *│$/, '$1'))).toEqual(planned.files.map(file => clipMiddle(file, size.bodyColumns - 4)))
        expect(panelRows(brief, 'STAGE')[0]).toMatch(/^│ worktree {2}\/repo\/\.worktrees\//)

        await pressInDetail($, 'detail-review')
        const review = panelRows(await detailRows($, size), 'REVIEW')
        expect(review[0]).toMatch(/^│ rounds done \d · now r\d · review passed/)
        for (const role of stageReviewers(run, stageId)) {
          const index = review.findIndex(row => row.startsWith(`│ ✓ ${role} `))
          expect(index, `${role}:\n${review.join('\n')}`).toBeGreaterThan(0)
          expect(review[index]).toMatch(/ pass r\d +\d+m +r\d [✓✗?]/)
          expect(review[index + 1]).toMatch(/^│ {3}planned opus·\w+ · served claude-opus-/)
        }

        await pressInDetail($, 'detail-findings')
        expect((await detailRows($, size)).filter(row => FINDING_ROW.test(row))).toHaveLength(await stageFindingCount(run, stageId))

        await pressInDetail($, 'detail-workers')
        expect((await detailRows($, size)).filter(row => WORKER_ROW.test(row))).toHaveLength(stageRequestCount(run, stageId))

        await pressInDetail($, 'detail-timeline')
        const timeline = await detailRows($, size)
        const title = panelTitles(timeline)[0] ?? ''
        expect(title).toMatch(/^TIMELINE · \d\d:\d\d to \d\d:\d\d · /)
        const lanes = panelRows(timeline, title).filter(row => /[▰▮░∙]/.test(row) && !row.startsWith('│ ▰ implement'))
        expect(lanes).toHaveLength(stageRequestCount(run, stageId))
      })
    }
  }

  const INTEGRATION_OPENINGS: Array<[string, () => LoadedRun, string]> = [
    ['resilience', resilienceRun, 'Verify the eight stages compose'],
  ]
  for (const [name, load, expectedOpening] of INTEGRATION_OPENINGS) {
    test(`draws the ${name} run's integration gate with the plan's integration brief and its gate checks`, async ($, on) => {
      const run = load()
      const plan = runPlan(run)
      await deckOver($, on, run.files, run.now)
      await pressInDeck($, 'open-stage-_integration')
      const rows = await detailRows($)
      expect(openingWords(plan.integration?.brief, 5)).toBe(expectedOpening)
      expect(words(panelRows(rows, 'BRIEF')[0] ?? '')).toContain(expectedOpening)
      expect(panelRows(rows, 'ACCEPTANCE · -')).toEqual([expect.stringMatching(/^│ - +│$/)])
      expect(panelRows(rows, 'FILES · -')).toEqual([expect.stringMatching(/^│ - +│$/)])
      await pressInDetail($, 'detail-checks')
      const checks = await detailRows($)
      const gateChecks = checksByStage(plan).get('_integration') ?? []
      const gateLogs = Object.keys(run.files).filter(path => /\/_integration-g\d+-r\d+-check-\d+\.log$/.test(path))
      expect(gateChecks.length).toBeGreaterThan(0)
      expect(checks.filter(row => CHECK_ROW.test(row)), checks.join('\n')).toHaveLength(gateLogs.length)
      expect(checks.filter(row => /^│ ◦ no log #\d+ /.test(row))).toHaveLength(gateLogs.length === 0 ? gateChecks.length : 0)
      expect(checks.find(row => / #0 {2}/.test(row))).toContain(openingWords(gateChecks[0]?.name, 1))
    })
  }

  for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
    test(`draws the resilience run's stage 7 Brief at ${sizeName} line by line as written: its paragraphs apart, each numbered item and indented line on rows of its own`, async ($, on) => {
      const run = resilienceRun()
      await deckOver($, on, run.files, run.now)
      await pressInDeck($, 'open-stage-7')
      const brief = panelRows(await detailRows($, size), 'BRIEF').map(row => row.replace(/^│ (.*?) *│$/, '$1'))
      const written = (plannedStage(run, '7').brief ?? '').split('\n')
      expect(written.filter(line => line.trim() === '').length).toBeGreaterThan(0)
      expect(brief.filter(row => row === '').length, brief.join('\n')).toBe(written.filter((line, index) => line.trim() === '' && written[index - 1]?.trim() !== '' && index < written.length - 1).length)
      for (const line of written.filter(candidate => candidate.trim() !== '')) {
        const indent = /^ */.exec(line)?.[0] ?? ''
        const firstWord = line.trim().split(' ')[0] ?? ''
        expect(brief.some(row => row.startsWith(`${indent}${firstWord}`)), `no row starts ${JSON.stringify(`${indent}${firstWord}`)}:\n${brief.join('\n')}`).toBe(true)
      }
      const item = brief.findIndex(row => row.startsWith('1. plan.ts:'))
      expect(item, brief.join('\n')).toBeGreaterThan(0)
      expect(brief[item + 1]).toMatch(/^ {3}\S/)
    })
  }

  test('lists the files the plan names for the integration repair in the integration gate\'s Brief', async ($, on) => {
    const files = ['README.md', 'runtime/recovery.md']
    const run = withIntegrationFiles(resilienceRun(), files)
    expect(runPlan(run).integration?.files).toEqual(files)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-_integration')
    const rows = await detailRows($)
    expect(panelRows(rows, `FILES · ${files.length}`).map(row => row.replace(/^│ (.*?) *│$/, '$1')), rows.join('\n')).toEqual(files)
  })

  test('draws - where the plan is missing: no brief, no acceptance, the stage named by its id', async ($, on) => {
    const run = withoutFiles(resilienceRun(), path => path.startsWith('plan'))
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-3')
    const rows = await detailRows($)
    expect(rows[0]).toMatch(/^‹ b: back {2}3 · merged r1 · /)
    expect(panelRows(rows, 'BRIEF')).toEqual([expect.stringMatching(/^│ - +│$/)])
    expect(panelRows(rows, 'ACCEPTANCE · -')).toEqual([expect.stringMatching(/^│ - +│$/)])
    expect(panelRows(rows, 'FILES · -')).toEqual([expect.stringMatching(/^│ - +│$/)])
  })

  test('draws - where the journal records nothing of the stage: no worktree, no round done, no worker', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run ready']()
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-1')
    expect(panelRows(await detailRows($), 'STAGE')).toEqual([
      expect.stringMatching(/^│ worktree {2}- +│$/), expect.stringMatching(/^│ branch {4}- +│$/),
      expect.stringMatching(/^│ base {6}- +│$/), expect.stringMatching(/^│ head {6}- +│$/),
    ])
    await pressInDetail($, 'detail-review')
    const review = panelRows(await detailRows($), 'REVIEW')
    expect(review[0]).toMatch(/^│ rounds done - · now r0 · review - +│$/)
    expect(review).toContainEqual(expect.stringMatching(/^│ ◦ implementer +not yet +- +│$/))
    expect(review).toContainEqual(expect.stringMatching(/^│ {3}planned - · served - +│$/))
    await pressInDetail($, 'detail-timeline')
    expect(await detailRows($)).toContainEqual(expect.stringMatching(/^│ No worker of this stage has started\. +│$/))
  })
})

/** A bound run with one stage under review, its plan and journal in the checkpoint world's run directory. */
function boundStageFiles(): Record<string, string> {
  return {
    [`${ROOT}/.git/HEAD`]: 'ref: refs/heads/main\n',
    [CHECKPOINT_BINDING]: JSON.stringify({ runDir: BOUND_RUN_DIR, pluginRoot: PLUGIN_ROOT, at: isoTime(NOW - 3_600_000) }),
    [`${BOUND_RUN_DIR}/plan.yaml`]: ['downbeat: 2', 'name: demo-plan', 'stages:', "  - id: '1'", '    title: First stage', '    dependsOn: []', '    files: [a.ts]', ''].join('\n'),
    [`${BOUND_RUN_DIR}/run.json`]: JSON.stringify({
      version: 2, storage: 'runs', id: 'demo-plan-0123456789ab', planHash: 'h1', status: 'running', active: {},
      stages: { '1': { status: 'running', implementationDone: true, checksPassed: true, review: { rounds: 0, open: [], notes: [], reviewers: ['correctness'], status: 'review', reason: '' } } },
      receipts: [],
    }),
  }
}

const DETAIL_BENEATH = 'the stage detail another install draws'
/** A pane id no hook of this install matches: its drawing reaches the hooks beneath with nothing of downbeat above them. */
const UNHOOKED_PANE = 'a-pane-downbeat-does-not-hook'

/** How a mounted pane settles: the tree it draws, or the message of the failure its mount or its drawing rejects with. */
async function settledPane(mounted: Promise<{ drawn: () => Promise<unknown> }>): Promise<{ drawn: unknown } | { failure: string }> {
  try {
    return { drawn: await (await mounted).drawn() }
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) }
  }
}

function drawsDetailBeneath(on: On): void {
  on('ui.render', { component: 'Pane', requestId: DETAIL_PANE }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{DETAIL_BENEATH}</Text>
  })
}

describe('lifecycle', () => {
  test('passes the detail pane\'s drawing on while another install draws the deck', async ($, on) => {
    drawsDetailBeneath(on)
    const run = resilienceRun()
    const session = world(on, { ...run.files, [DEV_CLAIM_FILE]: devClaim(run.now) })
    await session.clock.set(run.now)
    await start($, session.clock)
    expect(await detailRows($)).toEqual([DETAIL_BENEATH])
  })

  test('passes the detail pane\'s drawing on with the deck off', { options: { deck: 'off' } }, async ($, on) => {
    drawsDetailBeneath(on)
    const run = resilienceRun()
    const session = world(on, run.files)
    await session.clock.set(run.now)
    await start($, session.clock)
    expect(await detailRows($)).toEqual([DETAIL_BENEATH])
  })

  test('closes the detail pane with the deck once another install claims the session', async ($, on) => {
    const run = resilienceRun()
    const { seen, clock, panes } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-2')
    const closedBefore = seen.closed.length
    run.files[DEV_CLAIM_FILE] = devClaim(clock.now())
    await clock.advance(CLAIM_REFRESH_MS)
    expect(seen.closed.slice(closedBefore)).toEqual([DETAIL_PANE, DECK_PANE])
    expect([...panes.keys()]).toEqual([])
  })

  test('still closes the deck once another install claims the session when a hook refuses the detail pane\'s close', async ($, on) => {
    on('ui.close', { id: DETAIL_PANE }, () => ({ deny: 'a hook keeps the detail pane' }))
    const run = resilienceRun()
    const { seen, clock, panes } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-2')
    run.files[DEV_CLAIM_FILE] = devClaim(clock.now())
    await clock.advance(CLAIM_REFRESH_MS)
    expect([...panes.keys()]).toEqual([DETAIL_PANE])
    expect(seen.closed.at(-1)).toBe(DECK_PANE)
    expect(seen.logs).toContainEqual(expect.stringMatching(/^detail close failed: .*a hook keeps the detail pane/))
  })

  test('/downbeat-deck close still closes the deck when a hook refuses the detail pane\'s close', async ($, on) => {
    on('ui.close', { id: DETAIL_PANE }, () => ({ deny: 'a hook keeps the detail pane' }))
    const run = resilienceRun()
    const { seen, panes } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-2')
    expect((await $.command.run({ command: 'downbeat-deck', args: 'close', ...COMPOSER })).text).toBe('Downbeat progress pane closed.')
    expect([...panes.keys()]).toEqual([DETAIL_PANE])
    expect(seen.closed.at(-1)).toBe(DECK_PANE)
    expect(seen.logs).toContainEqual(expect.stringMatching(/^detail close failed: .*a hook keeps the detail pane/))
  })

  test('draws one warning row when the detail drawing throws, and the checkpoint keeps serving', async ($, on) => {
    const w = checkpointWorld(on, { files: boundStageFiles() })
    on('ui.resolve', async ($, e, next) => {
      const elements = await next(e)
      return e.surface === 'desktop' ? { ...elements, Box: () => { throw new Error('the box element failed') } } : elements
    })
    await startCheckpointSession($)
    await w.clock.advance(300)
    await openDeck($)
    await pressInDeck($, 'open-stage-1')
    const ui = await mountDetail($, DOCK_71, 'desktop')
    expect(drawnRows(await ui.drawn())).toEqual(['Downbeat stage detail could not be drawn: the box element failed. /downbeat-deck opens the deck.'])
    expect(w.logs).toContain('detail drawing failed: the box element failed')
    await checkpointTurn($, w)
    expect(w.compactions).toEqual([{ trigger: 'plugin', instructions: RUN_STATE }])
    expect(w.submitted).toEqual([RESUME_PROMPT])
  })

  test('runs the close beneath once when it fails under the detail pane\'s hook, keeps the pane and still closes the deck', async ($, on) => {
    let isFailing = false
    let beneathRuns = 0
    on('ui.close', { id: DETAIL_PANE }, ($, e, next) => {
      if (!isFailing) return next(e)
      beneathRuns += 1
      throw new Error('the close beneath failed')
    })
    const run = resilienceRun()
    const { seen, panes } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-2')
    const closedBefore = seen.closed.length
    isFailing = true
    expect((await $.command.run({ command: 'downbeat-deck', args: 'close', ...COMPOSER })).text).toBe('Downbeat progress pane closed.')
    expect(beneathRuns).toBe(1)
    expect(seen.closed.slice(closedBefore)).toEqual([DECK_PANE])
    expect([...panes.keys()]).toEqual([DETAIL_PANE])
    expect(seen.logs).toContainEqual('detail close failed: no implementation for ui.close')
  })

  test('runs the drawing beneath once when it fails under a detail pane this install leaves to others, and the pane settles as one no hook of this install draws', { options: { deck: 'off' } }, async ($, on) => {
    const failed: string[] = []
    on('ui.render', { component: 'Pane' }, ($, e) => {
      failed.push(e.requestId)
      throw new Error('the drawing beneath failed')
    })
    const session = world(on, {})
    await start($, session.clock)
    const detail = await settledPane(mountDetail($, DOCK_71))
    expect(failed).toEqual([DETAIL_PANE])
    // Claude Code skips a drawing hook that fails and goes on with what lies beneath it: what the pane then draws is
    // its to settle, and this install adds nothing to it.
    const unhooked = await settledPane($.ui.mount({ plugin: 'downbeat', surface: 'terminal', component: 'Pane', requestId: UNHOOKED_PANE, props: deckProps(DOCK_71) }))
    expect(failed).toEqual([DETAIL_PANE, UNHOOKED_PANE])
    expect(detail).toEqual(unhooked)
  })

  test('forgets a detail pane the engine dropped at the next discovery pass, and opens it again on the next press', async ($, on) => {
    const run = resilienceRun()
    const { seen, clock, panes } = await deckOver($, on, run.files, run.now)
    const scans = () => seen.lists.filter(path => path === run.runDir).length
    await pressInDeck($, 'open-stage-2')
    await pressInDeck($, 'close')
    expect([...panes.keys()]).toEqual([DETAIL_PANE])
    const shown = scans()
    await clock.advance(10 * SECOND)
    expect(scans()).toBe(shown + 2)
    // A pane whose drawing threw is closed with origin unload, and the opener's ui.close hook never hears of it.
    panes.delete(DETAIL_PANE)
    await clock.advance(30 * SECOND)
    const gone = scans()
    await clock.advance(10 * SECOND)
    expect(scans() - gone).toBeLessThanOrEqual(1)
    await pressInDeck($, 'open-stage-2')
    // The first press opened it twice, the second time asking for the keyboard the deck had just given up.
    expect(seen.opened.filter(id => id === DETAIL_PANE)).toHaveLength(3)
    expect(panes.get(DETAIL_PANE)).toMatchObject({ isShown: true, isFocused: true })
    expect((await detailRows($))[0]).toMatch(/^‹ b: back {2}2 /)
  })

  test('redraws the detail pane, shown without the deck, when its run\'s files change', async ($, on) => {
    let redraws = 0
    on('ui.invalidate', ($, e, next) => (redraws++, next(e)))
    const run = SYNTHETIC_VARIANTS['run running']()
    const { clock } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-4')
    await pressInDeck($, 'close')
    await pressInDetail($, 'detail-workers')
    const ui = await mountDetail($, DOCK_71)
    expect(drawnRows(await ui.drawn())).toContainEqual(expect.stringMatching(/^│ ◐ implementer r0 /))
    const before = redraws
    const complete = { result: { complete: true, status: 'complete', summary: 'done' }, treeHash: 't', durationMs: 60_000 }
    run.files[`${run.runDir}/requests/${requestId('a')}.json.complete`] = { text: JSON.stringify(complete), mtimeMs: clock.now() }
    await clock.advance(6 * SECOND)
    expect(redraws).toBeGreaterThan(before)
    expect(drawnRows(await ui.drawn())).toContainEqual(expect.stringMatching(/^│ ✓ implementer r0 /))
  })

  test('closes a detail pane the engine kept through a reload, whose stage went with the module\'s memory', async ($, on) => {
    const run = resilienceRun()
    const session = world(on, run.files)
    session.panes.set(DETAIL_PANE, { id: DETAIL_PANE, title: 'Downbeat › 3', isShown: true, isFocused: false, isPlaced: true })
    await session.clock.set(run.now)
    await start($, session.clock)
    expect(session.seen.closed).toEqual([DETAIL_PANE])
    expect([...session.panes.keys()]).toEqual([])
  })

  test('says the run is no longer listed once it is gone, and keeps the way back to the deck', async ($, on) => {
    const run = resilienceRun()
    const { clock, seen } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-2')
    for (const path of Object.keys(run.files)) if (path.startsWith(`${run.runDir}/`)) delete run.files[path]
    await clock.advance(30 * SECOND)
    const ui = await mountDetail($, DOCK_71)
    expect(drawnRows(await ui.drawn())).toEqual(['‹ b: back  Downbeat detail', `Run ${run.id} is no longer listed.`])
    await ui.press({ key: 'back' })
    expect(seen.openRequests.at(-1)).toEqual(DECK_OPEN)
  })
})
