// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The Downbeat Deck over the two real runs and the
// states derived from them (kit/fixtures.ts): its layouts at the measured widths, the key table, the fill-only
// actions, the mini's reachability, the sanitizer, and a tab that cannot be drawn. Tab sets and hotkeys come from
// the key table's active entries, so a tab the table turns on joins every check here.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, UiCopyResult } from 'claude-code'
import type { DownbeatProgressRun, DownbeatProgressSnapshot } from '../progress/types.ts'
import { Scanner } from '../progress/scan.ts'
import { HOME, NOW, ROOT, SID, isDrawn, memoryFiles, start, world, type Drawn, type Files, type WorldOptions } from './kit/world.ts'
import {
  finding, loadRun, QUESTION_SHAPES, REAL_RUNS, requestId, SYNTHETIC_VARIANTS, withJournal, withJournalValue, withFile, withoutFile, withQuestions, withRequest, fileText,
  type LoadedRun, type RunFixture,
} from './kit/fixtures.ts'
import {
  borderProblems, buttonsOf, DECK_PANE, DECK_SIZES, dataCharactersOf, deckProps, drawingProblems, drawnRows, floorProblems,
  hiddenCharacterProblems, hotkeyProblems, keyTableProblems, measuredRows, mountDeck, panelRows, shownTree, type DeckSize,
} from './kit/render.ts'
import { activeTabs, DECK_KEYS, isActiveKey, keyEntry } from '../deck/keys.ts'
import { CHROME_GLYPHS, clip, displayWidth, safeText } from '../deck/layout.ts'
import { LOGO_CONDUCTOR_COLUMNS, LOGO_ROWS, LOGO_WITH_WORDMARK_COLUMNS, logoFit, logoLines } from '../deck/logo.ts'
import { cutBetweenWords, safeLines } from '../lib/text.ts'
import { NOTICE_MS, SECOND_PRESS_MS, copyNotice, copyOffer, dialogCopyNotice, fillNotice, fillOffer, isCopiedInstead, pressStep, replyFill, replyOffer } from '../deck/actions.ts'
import { initialDeckState } from '../deck/state.ts'
import { renderDeck, type DeckActions, type DeckModel } from '../deck/view.tsx'
import { QUIET_FROM_MS, type StoredWorker } from '../workers/overlay.ts'

const MINUTE = 60_000
const DAY = 86_400_000
const COMPOSER = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } }
/** Long enough for the detail to classify every check log of a real run, at the read budget of each scan. */
const SETTLE_MS = 30_000
const HEARTBEAT = `${HOME}/.claude/downbeat/sessions/${SID}.downbeat.mod.json`
const DOCK_71 = DECK_SIZES['dock 71']
const CC = REAL_RUNS.cc.id
const RESUME_CC = `/downbeat:orchestrate --resume .downbeat/runs/${CC}`
const FINALIZE_CC = `/downbeat:finalize-plan ${CC}`
/**
 * What a copy answers where an app was asked and none answered. The reason goes as a string, so declarations that do
 * not name it take the answer too.
 */
const UNANSWERED_COPY = { isCopied: false, reason: String('unanswered') } as UiCopyResult

const openDeck = ($: Engine, args = '') => $.command.run({ command: 'downbeat-deck', args, ...COMPOSER })

/** The run's files beneath the plugin at the run's own time, the session started and the deck opened and settled. */
async function deckOver($: Engine, on: On, files: Files, now: number, options: WorldOptions = {}) {
  const started = world(on, files, options)
  await started.clock.set(now)
  await start($, started.clock)
  await openDeck($)
  await started.clock.advance(SETTLE_MS)
  return started
}

/** Shows `tab` from a dock-sized drawing, as pressing its key does; the deck keeps it for every later drawing. */
async function showTab($: Engine, keyId: string) {
  const ui = await mountDeck($, DOCK_71)
  await ui.press({ key: keyId })
  await ui.unmount()
}

const rowsOf = async (ui: { drawn: () => Promise<unknown> }) => drawnRows(await ui.drawn())

/** The rows of the STAGES panel, from its top border to its bottom border; none when it is not drawn. */
const stagesPanelOf = (rows: readonly string[]): string[] => panelRows(rows, 'STAGES', { isExactTitle: true, isBordered: true })

/** The ids of the stage rows a STAGES panel draws, top to bottom; the note on hidden stages is not a stage row. */
const stageIdsOf = (table: readonly string[]): string[] => table
  .filter(row => !row.includes(' not shown'))
  .flatMap(row => /^│ [✓◆▸✗◦○] (\S+) /.exec(row)?.[1] ?? [])

/**
 * The run's stage table drawn at dock 71 at every height from 6 to 24 body rows: each keeps at least one stage row,
 * and the rows it keeps are the last of `hidingOrder`, drawn in `planOrder`. Returns the tables by the number of
 * stage rows they keep.
 */
async function stageTablesByHeight($: Engine, planOrder: readonly string[], hidingOrder: readonly string[]): Promise<Map<number, string[]>> {
  const tables = new Map<number, string[]>()
  for (let bodyRows = 6; bodyRows <= 24; bodyRows++) {
    const ui = await mountDeck($, { ...DOCK_71, bodyRows })
    const table = stagesPanelOf(await rowsOf(ui))
    const ids = stageIdsOf(table)
    const kept = hidingOrder.slice(hidingOrder.length - ids.length)
    expect(ids.length, `at ${bodyRows} rows:\n${table.join('\n')}`).toBeGreaterThan(0)
    expect(ids, `at ${bodyRows} rows:\n${table.join('\n')}`).toEqual(planOrder.filter(id => kept.includes(id)))
    tables.set(ids.length, table)
    await ui.unmount()
  }
  return tables
}

function textsOf(node: unknown): Drawn[] {
  if (!isDrawn(node)) return []
  return [...(node.type === 'Text' ? [node] : []), ...(node.children ?? []).flatMap(textsOf)]
}

const shownText = (node: Drawn): string => (node.children ?? []).map(child => typeof child === 'string' ? child : '').join('')

/** The fixture again under another run id, as a second run of the same plan would be. */
function renamed(fixture: RunFixture, id: string): RunFixture {
  const files = Object.fromEntries(Object.entries(fixture.files).map(([path, file]) => [path.replaceAll(fixture.id, id), { ...file, text: file.text.replaceAll(fixture.id, id) }]))
  return { ...fixture, id, files }
}

const MATRIX_RUNS: Record<string, () => LoadedRun> = {
  'the cc run': () => loadRun(REAL_RUNS.cc),
  'a running run': SYNTHETIC_VARIANTS['run running'],
  'a blocked run': SYNTHETIC_VARIANTS['run blocked'],
  'a run awaiting merge': SYNTHETIC_VARIANTS['run awaiting-merge'],
}

describe('layout matrix', () => {
  for (const [runName, load] of Object.entries(MATRIX_RUNS)) {
    for (const [sizeName, size] of Object.entries(DECK_SIZES)) {
      test(`draws ${runName} at ${sizeName} within the width, with chrome glyphs only and no hidden character, on every tab`, async ($, on) => {
        const run = load()
        const dataCharacters = dataCharactersOf(Object.values(run.files).map(file => file.text))
        await deckOver($, on, run.files, run.now)
        for (const tab of activeTabs()) {
          await showTab($, tab.id)
          const ui = await mountDeck($, size)
          const drawn = await ui.drawn()
          const rows = drawnRows(drawn)
          const problems = drawingProblems(drawn, size.bodyColumns, dataCharacters)
          expect(problems, `${tab.label} tab: ${problems.join('\n')}\n\n${rows.join('\n')}`).toEqual([])
          if (sizeName.startsWith('too narrow')) expect(rows).toHaveLength(2)
          else if (sizeName.includes('(mini)')) expect(rows.length).toBeLessThanOrEqual(8)
          else expect(rows[0]).toStartWith('DOWNBEAT')
          if (tab.tab === 'run' && sizeName.startsWith('dock')) expect(rows.some(row => row.startsWith('╭ STAGES '))).toBe(true)
          if (tab.tab === 'run' && (sizeName.startsWith('wide') || sizeName === 'inline 126x30')) expect(rows.some(row => /^╭ WORKERS .*╮ ╭ FINDINGS .*╮$/.test(row))).toBe(true)
          if (tab.tab === 'runs' && !sizeName.startsWith('too narrow')) expect(rows.some(row => row.includes(run.id.replace(/-[0-9a-f]{12}$/, '').slice(0, 10)))).toBe(true)
          await ui.unmount()
        }
      })
    }
  }

  test('picks the layout from the pane size: two rows below 40 columns, the mini inline below 20 rows, two columns from 110 by 20', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const drawnAt = async (size: DeckSize) => {
      const ui = await mountDeck($, size)
      const rows = await rowsOf(ui)
      await ui.unmount()
      return rows
    }
    expect(await drawnAt({ bodyColumns: 39, bodyRows: 34, placement: 'dock' })).toHaveLength(2)
    expect((await drawnAt({ bodyColumns: 40, bodyRows: 34, placement: 'dock' })).some(row => row.startsWith('╭ STAGES'))).toBe(true)
    expect((await drawnAt({ bodyColumns: 126, bodyRows: 19, placement: 'inline' })).length).toBeLessThanOrEqual(8)
    expect((await drawnAt({ bodyColumns: 126, bodyRows: 19, placement: 'dock' })).some(row => row.startsWith('╭ STAGES'))).toBe(true)
    expect((await drawnAt({ bodyColumns: 110, bodyRows: 20, placement: 'inline' })).some(row => /╮ ╭ FINDINGS/.test(row))).toBe(true)
    expect((await drawnAt({ bodyColumns: 109, bodyRows: 34, placement: 'dock' })).some(row => /╮ ╭ FINDINGS/.test(row))).toBe(false)
  })

  test('lays a pane seated full out as a dock of its size does: two rows below 40 columns, two columns from 110 by 20, and never the mini', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const drawnAt = async (size: DeckSize) => {
      const ui = await mountDeck($, size)
      const drawn = await ui.drawn()
      await ui.unmount()
      return drawn
    }
    const rowsBySize: Record<string, string[]> = {}
    for (const name of ['too narrow 38', 'dock 71', 'wide 126', 'inline 126x13 (mini)'] as const) {
      const full = await drawnAt({ ...DECK_SIZES[name], placement: 'full' })
      expect(shownTree(full), name).toEqual(shownTree(await drawnAt({ ...DECK_SIZES[name], placement: 'dock' })))
      rowsBySize[name] = drawnRows(full)
    }
    expect(rowsBySize['too narrow 38']).toHaveLength(2)
    expect(rowsBySize['dock 71']?.some(row => row.startsWith('╭ STAGES'))).toBe(true)
    expect(rowsBySize['wide 126']?.some(row => /╮ ╭ FINDINGS/.test(row))).toBe(true)
    expect(rowsBySize['inline 126x13 (mini)']?.some(row => row.startsWith('╭ STAGES')), rowsBySize['inline 126x13 (mini)']?.join('\n')).toBe(true)
  })

  test('keeps the header, tab bar and footer and says how many rows it left out when the body is short', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['claims in every state']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, { bodyColumns: 71, bodyRows: 16, placement: 'dock' })
    const rows = await rowsOf(ui)
    expect(rows.length).toBeLessThanOrEqual(16)
    expect(rows[0]).toStartWith('DOWNBEAT')
    expect(await ui.find({ key: 'close' })).toBeDefined()
    expect(rows.some(row => /↓\d+ more/.test(row))).toBe(true)
  })

  test('keeps the stage under way in a short stage table, hiding merged stages first and then waiting ones from the end of the plan', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, { ...DOCK_71, bodyRows: 12 })
    const table = stagesPanelOf(await rowsOf(ui))
    const drawn = table.join('\n')
    expect(table.some(row => /^│ ▸ 4 .* implement +r0 /.test(row)), `stage 4, running in implement, is not in the stage table:\n${drawn}`).toBe(true)
    expect(drawn, `_integration, still waiting, is drawn while a stage under way is hidden:\n${drawn}`).not.toContain('_integration')
    expect(drawn, 'the note for hidden stages points at rows that may lie above').not.toContain('↓')
    expect(table).toContainEqual(expect.stringMatching(/^│ 4 stages not shown: 3 merged, 1 waiting +│$/))
  })

  test('draws at least one stage row at every short height, hiding merged stages from the top, then waiting ones from the end', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const tables = await stageTablesByHeight($, ['1', '2', '3', '4', '_integration'], ['1', '2', '3', '_integration', '4'])
    expect(tables.get(3)).toContainEqual(expect.stringMatching(/^│ ✓ 2 merged stages not shown +│$/))
    expect(tables.get(5)?.join('\n')).not.toContain('not shown')
  })

  test('hides blocked and running stages last, from the end of the plan, after the waiting ones', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['stages pending, running and blocked']()
    await deckOver($, on, run.files, run.now)
    const tables = await stageTablesByHeight($, ['1', '2', '3', '4', '_integration'], ['1', '_integration', '2', '4', '3'])
    expect(tables.get(2)).toContainEqual(expect.stringMatching(/^│ 3 stages not shown: 1 merged, 2 waiting +│$/))
    expect(tables.get(1)).toContainEqual(expect.stringMatching(/^│ 4 stages not shown: 1 merged, 2 waiting, 1 blocked +│$/))
  })
})

describe('frame', () => {
  test('draws the tab bar from the key table\'s active tabs, the shown one bracketed', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    const tabs = buttonsOf(await ui.drawn()).filter(button => String(button.props?.key).startsWith('tab-'))
    expect(tabs.map(button => button.props?.key)).toEqual(activeTabs().map(entry => entry.id))
    expect(tabs.map(button => button.props?.hotkey)).toEqual(activeTabs().map(entry => entry.hotkey))
    expect(tabs.filter(button => String(button.props?.label).startsWith('['))).toHaveLength(1)
    await ui.press({ key: 'tab-runs' })
    expect((await ui.find({ key: 'tab-runs' }))?.props.label).toMatch(/^\[Runs/)
    expect((await ui.find({ key: 'tab-run' }))?.props.label).toBe('Run')
  })

  test('shows the focus hint only while the pane does not hold the keyboard', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const unfocused = await mountDeck($, DOCK_71)
    expect((await rowsOf(unfocused)).some(row => row.includes('ctrl+x tab: keys'))).toBe(true)
    await unfocused.unmount()
    const focused = await mountDeck($, { ...DOCK_71, isFocused: true })
    expect((await rowsOf(focused)).some(row => row.includes('ctrl+x tab: keys'))).toBe(false)
  })

  test('lists every active key with what it does on k, and hides the list on k again', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'keys' })
    const rows = await rowsOf(ui)
    for (const entry of DECK_KEYS.filter(isActiveKey)) expect(rows.some(row => row.includes(`${entry.hotkey}  ${entry.label}`) && row.includes(entry.help.slice(0, 20)))).toBe(true)
    expect(rows.some(row => row.includes('Esc gives the keys back to the prompt'))).toBe(true)
    await ui.press({ key: 'keys' })
    expect((await rowsOf(ui)).some(row => row.startsWith('╭ KEYS'))).toBe(false)
  })

  test('draws the run\'s wave rail, stage table, workers and receipt on the Run tab', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    const rows = await rowsOf(ui)
    expect(rows[0]).toMatch(/^DOWNBEAT {2}cc-2-1-292-alignment {2}◉ live {2}W3\/4 {2}\d+h\d+m {2}~\$25\.90$/)
    expect(rows).toContainEqual(expect.stringMatching(/^W1 ✓─+┬─ W2 ✓─+┬─ W3 ▸─+┬─ W4 ○( ─)+ +3\/5 merged$/))
    expect(rows).toContainEqual(expect.stringMatching(/^│ ▸ 4 Document the .*implement +r0 +- +- +\d+m +│$/))
    expect(rows).toContainEqual(expect.stringMatching(/^│ ◐ 4 implementer +opus·medium +wrote \d+m ago +\d+m │$/))
    expect(rows).toContainEqual(expect.stringMatching(/^✓ W\d receipt: \d+ workers in \d+m · [\d.]+x parallel · [\d.]+M tok in · ~\$\d+\.\d\d$/))
  })

  test('marks the waves with ? in the rail and the header while the plan\'s wave order is unknown', async ($, on) => {
    const run = withoutFile(SYNTHETIC_VARIANTS['run running'](), 'plan.yaml')
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    const rows = await rowsOf(ui)
    expect(rows[0]).toMatch(/^DOWNBEAT {2}cc-2-1-292-alignment {2}◉ live {2}W1\?\/1 {2}/)
    expect(rows).toContainEqual(expect.stringMatching(/^W1\? ✓✓✓▸─+ +3\/4 merged$/))
  })

  test('draws a blocked run as ✗ blocked, in the error colour in its header, and on its Runs tab row', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run blocked']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    expect((await rowsOf(ui))[0]).toMatch(/^DOWNBEAT {2}cc-2-1-292-alignment {2}✗ blocked {2}W\d\/\d /)
    expect((await ui.find({ type: 'Text', text: '✗ blocked' }))?.props.color).toBe('error')
    await ui.press({ key: 'tab-runs' })
    expect((await ui.find({ key: `run-${CC}` }))?.props.label).toMatch(/^▸ cc-2-1-292-alignment +main +✗ blocked +W\d\/\d /)
  })

  test('names a blocked stage with its error and the run error, in the error colour', async ($, on) => {
    const blocked = SYNTHETIC_VARIANTS['stages pending, running and blocked']()
    const run = withJournal(blocked, journal => {
      journal.error = 'Environment setup failed'
    })
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    const run4 = await ui.find({ type: 'Text', text: /^✗ 4 blocked: Check "Kit" failed; evidence: 4-g0-r0-check-0\.log$/ })
    expect(run4?.props.color).toBe('error')
    expect((await ui.find({ type: 'Text', text: /^✗ run error: Environment setup failed$/ }))?.props.color).toBe('error')
  })

  test('shows a review in repair with its open blocker and major in the attention rows and the stage table', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['review in repair']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    expect((await ui.find({ type: 'Text', text: /^! 2 r1 repair: 1 blocker, 1 major open$/ }))?.props.color).toBe('error')
    expect(await rowsOf(ui)).toContainEqual(expect.stringMatching(/^│ ▸ 2 Install one .* repair +r1 +.* B1 M1 /))
    expect((await ui.find({ type: 'Text', text: /^ +repair +r1 +.* B1 M1 / }))?.props.color).toBe('warning')
    expect((await ui.find({ key: 'open-stage-2' }))?.props.label).toMatch(/^2 Install one /)
  })

  test('flags a finished worker served below its planned effort', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['served efforts below plan']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, { ...DOCK_71, bodyRows: 60 })
    expect((await ui.find({ type: 'Text', text: /: served effort medium < planned xhigh$/ }))?.props.color).toBe('warning')
  })

  test('draws a tab that throws as one warning row inside the frame, and logs it', async ($, on) => {
    const logs: string[] = []
    const run = SYNTHETIC_VARIANTS['run running']()
    await drawCrafted($, on, malformedModel(run, 'stages'), logs)
    const ui = await $.ui.mount({ plugin: 'downbeat', surface: 'terminal', component: 'Pane', requestId: 'crafted', props: deckProps(DOCK_71) })
    const rows = await rowsOf(ui)
    expect(rows).toContainEqual(expect.stringMatching(/^Run could not be drawn: .*stages/))
    expect(rows[0]).toBe('DOWNBEAT')
    for (const entry of activeTabs()) expect(await ui.find({ key: entry.id })).toBeDefined()
    expect(await ui.find({ key: 'close' })).toBeDefined()
    expect(logs).toContainEqual(expect.stringMatching(/^Run could not be drawn: /))
  })

  test('draws the rest of the deck when one tab body throws on a field the sanitizer passes', async ($, on) => {
    const logs: string[] = []
    const run = SYNTHETIC_VARIANTS['run running']()
    await drawCrafted($, on, malformedModel(run, 'verdicts'), logs)
    const ui = await $.ui.mount({ plugin: 'downbeat', surface: 'terminal', component: 'Pane', requestId: 'crafted', props: deckProps(DOCK_71) })
    const rows = await rowsOf(ui)
    expect(rows[0]).toMatch(/^DOWNBEAT {2}cc-2-1-292-alignment/)
    expect(rows).toContainEqual(expect.stringMatching(/^Run could not be drawn: /))
    expect(await ui.find({ key: 'resume' })).toBeDefined()
    expect(logs).toContainEqual(expect.stringMatching(/^Run could not be drawn: /))
  })
})

/** The snapshot the scanner builds of a run's files. */
function snapshotOf(run: LoadedRun): Promise<DownbeatProgressSnapshot> {
  return new Scanner(memoryFiles(run.files)).scan(run.root, run.now, true)
}

/** A deck model whose snapshot the scanner of a real run built, then broken where `broken` says. */
function malformedModel(run: LoadedRun, broken: 'stages' | 'verdicts'): Promise<DeckModel> {
  return snapshotOf(run).then(snapshot => {
    const runs = snapshot.runs.map(view => broken === 'stages'
      ? { ...view, stages: 'not a list' }
      : { ...view, stages: view.stages.map(stage => ({ ...stage, verdicts: null })) })
    return parseMalformedModel(JSON.stringify({ snapshot: { ...snapshot, runs }, state: initialDeckState(), pane: DOCK_71, commandName: 'downbeat-deck' }))
  })
}

/** A model a broken reader could hand the view: parsed from text, so it is typed as the view takes it but not checked. */
function parseMalformedModel(text: string): DeckModel {
  return JSON.parse(text)
}

/** Draws `model` through the real renderer from a hook beneath the plugin, for the pane `crafted`. */
async function drawCrafted($: Engine, on: On, model: Promise<DeckModel>, logs: string[]) {
  const drawn = await model
  const actions: DeckActions = {
    update: () => undefined, focusNeighbour: () => undefined, refresh: () => undefined, close: () => undefined, fill: () => undefined, reply: () => undefined,
    copy: () => undefined, open: () => undefined, notify: () => undefined, log: text => void logs.push(text),
  }
  on('ui.render', { component: 'Pane', requestId: 'crafted' }, ($, e) => renderDeck($.ui.resolve(e), { ...drawn, pane: { ...drawn.pane, bodyColumns: e.props.bodyColumns, bodyRows: e.props.scroll.bodyRows } }, actions))
  const { clock } = world(on, {})
  await start($, clock)
}

describe('banner', () => {
  const TALL_DOCK: DeckSize = { ...DOCK_71, bodyRows: 60 }
  const TALL_NARROW: DeckSize = { bodyColumns: 57, bodyRows: 60, placement: 'dock' }
  const TALL_WIDE: DeckSize = { bodyColumns: 126, bodyRows: 60, placement: 'dock' }
  const HALF_BLOCK = /[▀▄]/

  test('draws the conductor and the wordmark above the header in a tall pane, the header without DOWNBEAT, on every tab', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const dataCharacters = dataCharactersOf(Object.values(run.files).map(file => file.text))
    await deckOver($, on, run.files, run.now)
    for (const size of [TALL_DOCK, TALL_WIDE]) {
      for (const tab of activeTabs()) {
        await showTab($, tab.id)
        const ui = await mountDeck($, size)
        const drawn = await ui.drawn()
        const rows = drawnRows(drawn)
        const problems = drawingProblems(drawn, size.bodyColumns, dataCharacters)
        expect(problems, `${tab.label} tab at ${size.bodyColumns}: ${problems.join('\n')}\n\n${rows.join('\n')}`).toEqual([])
        expect(rows.slice(0, LOGO_ROWS).every(row => HALF_BLOCK.test(row)), rows.join('\n')).toBe(true)
        expect(rows[LOGO_ROWS]).not.toStartWith('DOWNBEAT')
        expect(rows.slice(LOGO_ROWS).some(row => row.startsWith('DOWNBEAT'))).toBe(false)
        await ui.unmount()
      }
    }
  })

  test('draws the conductor alone where the wordmark does not fit, and keeps DOWNBEAT in the header', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const rows = await rowsOf(await mountDeck($, TALL_NARROW))
    expect(logoFit(TALL_NARROW.bodyColumns)).toBe('conductor')
    expect(rows.slice(0, LOGO_ROWS).every(row => HALF_BLOCK.test(row))).toBe(true)
    expect(rows.slice(0, LOGO_ROWS).every(row => row.trimEnd().length <= LOGO_CONDUCTOR_COLUMNS)).toBe(true)
    expect(rows[LOGO_ROWS]).toStartWith('DOWNBEAT')
  })

  test('leaves its rows to the body in a pane below the banner\'s height', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const rows = await rowsOf(await mountDeck($, DOCK_71))
    expect(rows[0]).toStartWith('DOWNBEAT')
    expect(rows.some(row => HALF_BLOCK.test(row))).toBe(false)
  })

  test('draws its pixels in raw colours and leaves its blank pixels to the theme\'s background', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const texts = textsOf(await (await mountDeck($, TALL_DOCK)).drawn())
    const blocks = texts.filter(node => HALF_BLOCK.test(shownText(node)))
    expect(blocks.length).toBeGreaterThan(0)
    expect(blocks.every(node => /^#[0-9a-f]{6}$/.test(String(node.props?.color)))).toBe(true)
    const painted = texts.filter(node => node.props?.backgroundColor !== undefined)
    expect(painted.every(node => /^#[0-9a-f]{6}$/.test(String(node.props?.backgroundColor)))).toBe(true)
    const [tipRow] = logoLines(LOGO_WITH_WORDMARK_COLUMNS)
    expect(tipRow?.filter(span => span.kind === 'text' && span.backgroundColor !== undefined)).toEqual([])
    expect(tipRow?.filter(span => span.kind === 'text' && span.text === '▄')).toEqual([{ kind: 'text', text: '▄', color: '#e5341f' }])
  })

  test('lays the pixels out exactly: each row the full width, the wordmark only past the conductor', () => {
    for (const width of [LOGO_CONDUCTOR_COLUMNS, LOGO_WITH_WORDMARK_COLUMNS - 1, LOGO_WITH_WORDMARK_COLUMNS, 126]) {
      const lines = logoLines(width)
      expect(lines).toHaveLength(LOGO_ROWS)
      for (const row of lines) expect(displayWidth(row.map(span => span.kind === 'text' ? span.text : '').join(''))).toBe(width)
    }
    expect(logoLines(LOGO_CONDUCTOR_COLUMNS - 1)).toEqual([])
    expect(logoFit(LOGO_WITH_WORDMARK_COLUMNS - 1)).toBe('conductor')
    expect(logoFit(LOGO_WITH_WORDMARK_COLUMNS)).toBe('wordmark')
  })
})

describe('key table', () => {
  test('gives each hotkey to one control, digits only to tabs, and only keys a pane takes', () => {
    const problems = keyTableProblems()
    expect(problems, problems.join('\n')).toEqual([])
  })

  test('holds every deck-pane hotkey, none of them reserved for a later plan', () => {
    const hotkeys = DECK_KEYS.map(entry => entry.hotkey).sort()
    expect(hotkeys).toEqual(['1', '2', '3', '4', '5', '6', '7', 'a', 'b', 'd', 'g', 'j', 'k', 'l', 'm', 'n', 'o', 'r', 's', 'x', 'y'])
    expect(DECK_KEYS.filter(entry => !isActiveKey(entry)).map(entry => entry.hotkey)).toEqual([])
  })

  test('draws only the key table\'s hotkeys, each on its own control, at every size and on every tab', async ($, on) => {
    const second = loadRun(renamed(REAL_RUNS.resilience, 'second-plan-aaaaaaaaaaaa'), { now: SYNTHETIC_VARIANTS['run running']().now })
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, { ...run.files, ...second.files }, run.now)
    for (const tab of activeTabs()) {
      await showTab($, tab.id)
      for (const size of Object.values(DECK_SIZES)) {
        const ui = await mountDeck($, size)
        const drawn = await ui.drawn()
        const problems = hotkeyProblems(drawn)
        expect(problems, problems.join('\n')).toEqual([])
        const inactive = new Set<string>(DECK_KEYS.filter(entry => !isActiveKey(entry)).map(entry => entry.hotkey))
        expect(buttonsOf(drawn).filter(button => inactive.has(String(button.props?.hotkey)))).toEqual([])
        await ui.unmount()
      }
    }
  })

  test('presses each drawn control from its table hotkey label, so a hotkey drawn is a hotkey that acts', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: keyEntry('tab-runs').id })
    expect((await rowsOf(ui)).some(row => row.startsWith('╭ RUNS'))).toBe(true)
    await ui.press({ key: keyEntry('tab-run').id })
    expect((await rowsOf(ui)).some(row => row.startsWith('╭ STAGES'))).toBe(true)
  })
})

describe('guards', () => {
  test('the chrome whitelist holds one-column glyphs only', () => {
    expect([...CHROME_GLYPHS].filter(glyph => displayWidth(glyph) !== 1)).toEqual([])
  })

  test('panel borders draw only whitelisted glyphs', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['claims in every state']()
    await deckOver($, on, run.files, run.now)
    for (const tab of activeTabs()) {
      await showTab($, tab.id)
      const ui = await mountDeck($, DECK_SIZES['wide 126'])
      const problems = borderProblems(await ui.drawn())
      expect(problems, problems.join('\n')).toEqual([])
      await ui.unmount()
    }
  })

  test('no drawn Button carries children, which need a newer Claude Code than the module\'s floor', async ($, on) => {
    const second = loadRun(renamed(REAL_RUNS.resilience, 'second-plan-aaaaaaaaaaaa'), { now: SYNTHETIC_VARIANTS['run running']().now })
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, { ...run.files, ...second.files }, run.now)
    await showTab($, 'tab-runs')
    for (const size of Object.values(DECK_SIZES)) {
      const ui = await mountDeck($, size)
      const problems = floorProblems(await ui.drawn())
      expect(problems, problems.join('\n')).toEqual([])
      await ui.unmount()
    }
  })
})

type Recorded = { fills: Array<{ text: string; mode: string }>; copies: Array<{ text: string; surface?: string }>; commands: string[]; submits: string[] }

/**
 * The prompt box, the clipboard and the command and submit chains beneath the plugin, recorded: `draft.text` is the
 * person's draft, `answers` what the fill and the copy answer.
 */
function recordActions(on: On, draft: { text: string }, answers: { isFilled?: boolean; copied?: UiCopyResult } = {}): Recorded {
  const recorded: Recorded = { fills: [], copies: [], commands: [], submits: [] }
  on('prompt.read', () => ({ value: { text: draft.text, cursor: draft.text.length } }))
  on('prompt.fill', ($, e) => {
    recorded.fills.push({ text: e.text, mode: e.mode })
    return { isFilled: answers.isFilled ?? true }
  })
  on('ui.copy', ($, e) => {
    recorded.copies.push({ text: e.text, ...(e.surface ? { surface: e.surface } : {}) })
    return { value: answers.copied ?? { isCopied: true } }
  })
  on('command.run', ($, e) => {
    recorded.commands.push(e.command)
    return { text: '' }
  })
  on('prompt.submit', ($, e) => {
    recorded.submits.push(e.text)
    return { drop: 'recorded by the test' }
  })
  return recorded
}

/** The writes a press may leave: the checkpoint mod's heartbeat and the deck's own folder in the profile. */
const isAllowedWrite = (path: string) => path === HEARTBEAT || path.startsWith(`${HOME}/.claude/downbeat-deck/`)

/** Whether the deck draws `notice`, which may run on to a second row. */
async function isNoticeShown(ui: { drawn: () => Promise<unknown> }, notice: string | RegExp): Promise<boolean> {
  const rows = (await rowsOf(ui)).join(' ')
  return typeof notice === 'string' ? rows.includes(notice) : notice.test(rows)
}

describe('actions', () => {
  test('resume on a running run fills /downbeat:orchestrate --resume with its run directory, and runs nothing', async ($, on) => {
    const recorded = recordActions(on, { text: '' })
    const run = SYNTHETIC_VARIANTS['run running']()
    const { seen } = await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    const writes = seen.writes.length
    await ui.press({ key: 'resume' })
    expect(recorded.fills).toEqual([{ text: RESUME_CC, mode: 'replace' }])
    expect([recorded.commands, recorded.submits, recorded.copies]).toEqual([[], [], []])
    expect(seen.writes.slice(writes).filter(path => !isAllowedWrite(path))).toEqual([])
    expect(await isNoticeShown(ui, `✓ Esc, then Enter runs the filled prompt: ${RESUME_CC}`)).toBe(true)
  })

  test('finalize on a run awaiting merge fills /downbeat:finalize-plan with its run id, and runs nothing', async ($, on) => {
    const recorded = recordActions(on, { text: '' })
    const run = SYNTHETIC_VARIANTS['run awaiting-merge']()
    const { seen } = await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    const writes = seen.writes.length
    await ui.press({ key: 'finalize' })
    expect(recorded.fills).toEqual([{ text: FINALIZE_CC, mode: 'replace' }])
    expect([recorded.commands, recorded.submits]).toEqual([[], []])
    expect(seen.writes.slice(writes).filter(path => !isAllowedWrite(path))).toEqual([])
  })

  test('finalize on a merged run fills too, and resume on it fills nothing and says why', async ($, on) => {
    const recorded = recordActions(on, { text: '' })
    const run = loadRun(REAL_RUNS.cc)
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'resume' })
    expect(recorded.fills).toEqual([])
    expect(await isNoticeShown(ui, '! Resume is for a ready, running or blocked run; cc-2-1-292-alignment is merged.')).toBe(true)
    await ui.press({ key: 'finalize' })
    expect(recorded.fills).toEqual([{ text: FINALIZE_CC, mode: 'replace' }])
  })

  test('finalize on a running run fills nothing and says why, and both actions are drawn dim where they do not apply', async ($, on) => {
    const recorded = recordActions(on, { text: '' })
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    expect((await ui.find({ key: 'finalize' }))?.props.dimColor).toBe(true)
    expect((await ui.find({ key: 'resume' }))?.props.dimColor).toBeUndefined()
    await ui.press({ key: 'finalize' })
    expect(recorded.fills).toEqual([])
    expect(await isNoticeShown(ui, '! Finalize is for a run awaiting merge or merged; cc-2-1-292-alignment is running.')).toBe(true)
  })

  for (const journalId of ['@../../.ssh/id_rsa', '@~/.ssh/id_rsa', '~/x', 'Demo-Plan-0123456789ab']) {
    test(`fills and copies nothing on finalize for a run awaiting merge whose run.json names the run ${journalId}, and says why`, async ($, on) => {
      const recorded = recordActions(on, { text: '' })
      const run = withJournalValue(SYNTHETIC_VARIANTS['run awaiting-merge'](), ['id'], journalId)
      await deckOver($, on, run.files, run.now)
      const ui = await mountDeck($, DOCK_71)
      await ui.press({ key: 'finalize' })
      expect(recorded.fills, journalId).toEqual([])
      expect(recorded.copies, journalId).toEqual([])
      expect([recorded.commands, recorded.submits], journalId).toEqual([[], []])
      expect(await isNoticeShown(ui, '! Finalize is for a run awaiting merge or merged; cc-2-1-292-alignment is of a status the deck cannot trust'), journalId).toBe(true)
    })
  }

  test('resume fills the absolute run directory of a bound run outside the session root', async ($, on) => {
    const recorded = recordActions(on, { text: '' })
    const run = SYNTHETIC_VARIANTS['run running']()
    const binding = `${HOME}/.claude/downbeat/sessions/${SID}.run.json`
    const files: Files = { ...run.files, [binding]: { text: JSON.stringify({ runDir: run.runDir }), mtimeMs: run.now } }
    await deckOver($, on, files, run.now, { root: '/elsewhere' })
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'resume' })
    expect(recorded.fills).toEqual([{ text: `/downbeat:orchestrate --resume ${run.runDir}`, mode: 'replace' }])
  })

  for (const [what, root] of [['a space', '/scratch/my runs'], ['shell syntax', '/scratch/$(touch pwned);x']] as const) {
    test(`offers no resume fill for a run directory holding ${what}, and says why`, async ($, on) => {
      const recorded = recordActions(on, { text: '' })
      const base = SYNTHETIC_VARIANTS['run running']()
      const run = loadRun(REAL_RUNS.cc, { root, now: base.now })
      const moved = Object.fromEntries(Object.entries(base.files).filter(([path]) => path.startsWith(`${base.runDir}/`)).map(([path, file]) => [path.replace(base.runDir, run.runDir), file]))
      const binding = `${HOME}/.claude/downbeat/sessions/${SID}.run.json`
      const files: Files = { ...run.files, ...moved, [binding]: { text: JSON.stringify({ runDir: run.runDir }), mtimeMs: base.now } }
      await deckOver($, on, files, base.now)
      const ui = await mountDeck($, DOCK_71)
      await ui.press({ key: 'resume' })
      expect(recorded.fills).toEqual([])
      expect([recorded.commands, recorded.submits]).toEqual([[], []])
      expect(await isNoticeShown(ui, '! No resume fill: the run path has a space or a character a prompt or shell could misread; type the command yourself.')).toBe(true)
    })
  }

  test('never replaces a draft on the first press; a second press of the same key on the same run within 5 s replaces it', async ($, on) => {
    const draft = { text: 'foo' }
    const recorded = recordActions(on, draft)
    const run = SYNTHETIC_VARIANTS['run running']()
    const { clock } = await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'resume' })
    expect(recorded.fills).toEqual([])
    expect(await isNoticeShown(ui, '! the prompt has a draft: press s again to replace it')).toBe(true)
    await clock.advance(SECOND_PRESS_MS - 1_000)
    await ui.press({ key: 'resume' })
    expect(recorded.fills).toEqual([{ text: RESUME_CC, mode: 'replace' }])
  })

  test('starts over when the second press comes after 5 s', async ($, on) => {
    const draft = { text: 'foo' }
    const recorded = recordActions(on, draft)
    const run = SYNTHETIC_VARIANTS['run running']()
    const { clock } = await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'resume' })
    await clock.advance(SECOND_PRESS_MS + 1_000)
    await ui.press({ key: 'resume' })
    expect(recorded.fills).toEqual([])
    expect(await isNoticeShown(ui, '! the prompt has a draft: press s again to replace it')).toBe(true)
    await ui.press({ key: 'resume' })
    expect(recorded.fills).toEqual([{ text: RESUME_CC, mode: 'replace' }])
  })

  test('does not take a press of the other key, or of the same key on another run, as the second press', async ($, on) => {
    const draft = { text: 'foo' }
    const recorded = recordActions(on, draft)
    const run = SYNTHETIC_VARIANTS['run running']()
    const second = renamed(REAL_RUNS.cc, 'second-plan-aaaaaaaaaaaa')
    const secondRun = withJournal(loadRun(second, { now: run.now }), journal => {
      journal.status = 'running'
    })
    await deckOver($, on, { ...run.files, ...secondRun.files }, run.now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'resume' })
    await ui.press({ key: 'next-run' })
    await ui.press({ key: 'resume' })
    expect(recorded.fills).toEqual([])
    await ui.press({ key: 'finalize' })
    expect(recorded.fills).toEqual([])
  })

  test('leaves a prompt that already holds the command alone', async ($, on) => {
    const recorded = recordActions(on, { text: RESUME_CC })
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'resume' })
    expect(recorded.fills).toEqual([])
    expect(await isNoticeShown(ui, '✓ The prompt already holds this command: Esc, then Enter runs it.')).toBe(true)
  })

  test('says so when a hook refuses the fill', async ($, on) => {
    const recorded = recordActions(on, { text: '' }, { isFilled: false })
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'resume' })
    expect(recorded.fills).toHaveLength(1)
    expect(recorded.copies).toEqual([])
    expect(await isNoticeShown(ui, '! Not filled: another plugin refused the fill.')).toBe(true)
  })

  test('copy puts the run directory on the clipboard of the surface pressed, and says when the copy is refused', async ($, on) => {
    const copied: { answer: UiCopyResult } = { answer: { isCopied: true } }
    const copies: Array<{ text: string; surface?: string }> = []
    on('ui.copy', ($, e) => (copies.push({ text: e.text, ...(e.surface ? { surface: e.surface } : {}) }), { value: copied.answer }))
    const run = SYNTHETIC_VARIANTS['run running']()
    const { seen } = await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71, 'desktop')
    const writes = seen.writes.length
    await ui.press({ key: 'copy' })
    expect(copies).toEqual([{ text: run.runDir, surface: 'desktop' }])
    expect(await isNoticeShown(ui, `✓ Copied ${run.runDir}`)).toBe(true)
    copied.answer = { isCopied: false, reason: 'refused' }
    await ui.press({ key: 'copy' })
    expect(await isNoticeShown(ui, '! Not copied: another plugin refused the copy')).toBe(true)
    expect(seen.writes.slice(writes).filter(path => !isAllowedWrite(path))).toEqual([])
  })

  test('says the clipboard may hold the run directory when no app answers the copy, and never that it was not copied', async ($, on) => {
    on('ui.copy', () => ({ value: UNANSWERED_COPY }))
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71, 'desktop')
    await ui.press({ key: 'copy' })
    expect(await isNoticeShown(ui, `! No app answered the copy: the clipboard may hold ${run.runDir}`)).toBe(true)
    expect(await isNoticeShown(ui, /Not copied|refused the copy/)).toBe(false)
  })

  test('takes a notice down 8 s after the action that left it', async ($, on) => {
    recordActions(on, { text: '' })
    const run = SYNTHETIC_VARIANTS['run running']()
    const { clock } = await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    const notice = '! Finalize is for a run awaiting merge or merged; '
    await ui.press({ key: 'finalize' })
    expect(await isNoticeShown(ui, notice)).toBe(true)
    await clock.advance(NOTICE_MS - 1_000)
    expect(await isNoticeShown(ui, notice)).toBe(true)
    await clock.advance(2_000)
    expect(await isNoticeShown(ui, notice)).toBe(false)
  })

  test('offers a fill only for a plain path, run id and plugin name: nothing a prompt or shell reads as more', () => {
    const runAt = (runDir: string, status: DownbeatProgressRun['status']): DownbeatProgressRun => ({
      id: 'demo-plan-0123456789ab', plan: 'demo-plan', checkout: '/repo', runDir, status, liveness: 'live', isBound: false, lastActivityMs: 0,
      waves: [], isWaveOrderKnown: true, stages: [], claims: [], events: [], dispatches: 0, merged: 0, total: 0,
    })
    const context = { sessionRoot: '/repo', pluginName: 'downbeat' }
    for (const unsafe of ['a b', 'a\tb', 'a\nb', 'a\u202eb', 'a\u200bb', 'a;b', 'a`b`', '$(b)', "a'b", 'a"b', 'a|b', 'a&b', 'a<b', 'a>b', 'a\\b', 'a*b', 'a#b', '@a', 'a/@b', '~a', 'a/~b']) {
      const offer = fillOffer('resume', runAt(`/scratch/${unsafe}/.downbeat/runs/demo-plan-0123456789ab`, 'running'), context)
      expect(offer.isOffered, JSON.stringify(unsafe)).toBe(false)
    }
    for (const relative of ['@a/.downbeat/runs/demo-plan-0123456789ab', '~/.downbeat/runs/demo-plan-0123456789ab']) {
      expect(fillOffer('resume', runAt(`/repo/${relative}`, 'running'), context).isOffered, relative).toBe(false)
    }
    for (const id of ['@../../.ssh/id_rsa', '@~/.ssh/id_rsa', '~/x', 'Demo-Plan-0123456789ab', 'demo-plan']) {
      expect(fillOffer('finalize', { ...runAt('/repo/.downbeat/runs/demo-plan-0123456789ab', 'awaiting-merge'), id }, context), id).toEqual({
        isOffered: false, notice: { text: 'No finalize fill: the run id is not a Downbeat run id; type the command yourself.', tone: 'warning' },
      })
    }
    expect(fillOffer('resume', runAt('/Users/zoë/repo/.downbeat/runs/demo-plan-0123456789ab', 'running'), context)).toEqual({ isOffered: true, text: '/downbeat:orchestrate --resume /Users/zoë/repo/.downbeat/runs/demo-plan-0123456789ab' })
    expect(fillOffer('resume', runAt('/repo/.downbeat/runs/demo-plan-0123456789ab', 'blocked'), context)).toEqual({ isOffered: true, text: '/downbeat:orchestrate --resume .downbeat/runs/demo-plan-0123456789ab' })
    expect(fillOffer('resume', runAt('/repo/.downbeat/runs/demo-plan-0123456789ab', 'ready'), { sessionRoot: '/repo', pluginName: 'evil;rm' }).isOffered).toBe(false)
    expect(fillOffer('finalize', runAt('/repo/a b/.downbeat/runs/demo-plan-0123456789ab', 'merged'), context)).toEqual({ isOffered: true, text: '/downbeat:finalize-plan demo-plan-0123456789ab' })
    expect(fillOffer('finalize', runAt('/repo/.downbeat/runs/demo-plan-0123456789ab', 'unknown'), context).isOffered).toBe(false)
    expect(copyOffer(runAt('/repo/a b/.downbeat/runs/x', 'merged'))).toEqual({ isOffered: true, text: '/repo/a b/.downbeat/runs/x' })
    expect(copyOffer(runAt('/repo/a\nb/.downbeat/runs/x', 'merged')).isOffered).toBe(false)
  })

  test('the two-press rule and the notices, as pure steps', () => {
    const pending = { keyId: 'resume' as const, runId: 'a', atMs: 1_000 }
    expect(pressStep({ action: 'resume', runId: 'a', draft: '', text: 'x', pending: undefined, now: 0 })).toEqual({ kind: 'fill' })
    expect(pressStep({ action: 'resume', runId: 'a', draft: 'foo', text: 'x', pending: undefined, now: 1_000 })).toMatchObject({ kind: 'confirm', pending })
    expect(pressStep({ action: 'resume', runId: 'a', draft: 'foo', text: 'x', pending, now: 1_000 + SECOND_PRESS_MS })).toEqual({ kind: 'fill' })
    expect(pressStep({ action: 'resume', runId: 'a', draft: 'foo', text: 'x', pending, now: 1_001 + SECOND_PRESS_MS })).toMatchObject({ kind: 'confirm' })
    expect(pressStep({ action: 'finalize', runId: 'a', draft: 'foo', text: 'x', pending, now: 1_000 })).toMatchObject({ kind: 'confirm', notice: { text: 'the prompt has a draft: press g again to replace it' } })
    expect(pressStep({ action: 'resume', runId: 'b', draft: 'foo', text: 'x', pending, now: 1_000 })).toMatchObject({ kind: 'confirm' })
    expect(fillNotice({ isFilled: false, refusal: 'dialog' }, 'x').text).toBe('Not filled: a dialog holds the prompt.')
    expect(fillNotice({ isFilled: false, refusal: 'no_composer' }, 'x').text).toBe('Not filled: this session has no prompt box.')
    expect(dialogCopyNotice({ isCopied: true }).text).toBe('the prompt is behind a dialog: command copied')
    expect(dialogCopyNotice({ isCopied: false, reason: 'no-clipboard' }).text).toBe('the prompt is behind a dialog, and the copy failed: the surface has no clipboard')
  })

  test('copies what a fill did not put in the prompt behind a dialog alone, never after an unanswered fill, as a pure step', () => {
    expect(isCopiedInstead({ isFilled: false, refusal: 'dialog' })).toBe(true)
    for (const refusal of ['unanswered', 'no_composer'] as const) expect(isCopiedInstead({ isFilled: false, refusal }), refusal).toBe(false)
    expect(isCopiedInstead({ isFilled: false })).toBe(false)
    expect(isCopiedInstead({ isFilled: true })).toBe(false)
  })

  test('the notices for a fill and a copy no app answered say the text may have landed, as pure steps', () => {
    expect(fillNotice({ isFilled: false, refusal: 'unanswered' }, 'x')).toEqual({ text: 'No app answered the fill: the prompt may hold the command.', tone: 'warning' })
    expect(fillNotice({ isFilled: false, refusal: 'unanswered' }, 'Answer to Q1 of a: ', 'reply').text).toBe('No app answered the fill: the prompt may hold the reply.')
    expect(copyNotice({ isCopied: false, reason: 'unanswered' }, '/repo/x')).toEqual({ text: 'No app answered the copy: the clipboard may hold /repo/x', tone: 'warning' })
    expect(dialogCopyNotice({ isCopied: false, reason: 'unanswered' }).text).toBe('the prompt is behind a dialog, and no app answered the copy: the clipboard may hold the command')
    expect(dialogCopyNotice({ isCopied: false, reason: 'unanswered' }, 'reply').text).toBe('the prompt is behind a dialog, and no app answered the copy: the clipboard may hold the reply')
    expect(fillNotice({ isFilled: false }, 'x').text).toBe('Not filled: another plugin refused the fill.')
    expect(copyNotice({ isCopied: false, reason: 'no-surface' }, '/repo/x').text).toBe('Not copied: no surface to copy on')
    expect(copyNotice({ isCopied: false, reason: 'no-clipboard' }, '/repo/x').text).toBe('Not copied: the surface has no clipboard')
    expect(copyNotice({ isCopied: false, reason: 'refused' }, '/repo/x').text).toBe('Not copied: another plugin refused the copy')
    expect(dialogCopyNotice({ isCopied: false, reason: 'refused' }).text).toBe('the prompt is behind a dialog, and the copy failed: another plugin refused the copy')
  })
})

describe('replies to queued questions', () => {

  test('answers the whole questions.md where no heading names a question, from its one Reply and from a', async ($, on) => {
    const recorded = recordActions(on, { text: '' })
    const run = withQuestions(QUESTION_SHAPES['a numbered list'])
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    const ui = await mountDeck($, DOCK_71)
    expect((await ui.find({ key: 'reply-questions' }))?.props.label).toBe('Reply to the questions')
    await ui.press({ key: 'reply-questions' })
    await ui.press({ key: 'answer' })
    expect(recorded.fills).toEqual([{ text: `Answer to the questions of ${CC}: `, mode: 'replace' }, { text: `Answer to the questions of ${CC}: `, mode: 'replace' }])
    expect([recorded.commands, recorded.submits]).toEqual([[], []])
  })

  test('draws Answer… dim where the run has no questions.md, a press says so and fills nothing, and draws it on no other tab', async ($, on) => {
    const recorded = recordActions(on, { text: '' })
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    for (const entry of activeTabs().filter(tab => tab.tab !== 'questions')) {
      await ui.press({ key: entry.id })
      expect(await ui.find({ key: 'answer' }), entry.label).toBeUndefined()
    }
    await ui.press({ key: 'tab-questions' })
    expect((await ui.find({ key: 'answer' }))?.props.dimColor).toBe(true)
    await ui.press({ key: 'answer' })
    expect(recorded.fills).toEqual([])
    expect(await isNoticeShown(ui, '✓ No question is queued.')).toBe(true)
    await ui.press({ key: 'keys' })
    expect(await ui.find({ key: 'answer' })).toBeUndefined()
  })

  test('offers a reply only for a Downbeat run id and a Q<n> question id, never text a prompt runs or that breaks a line', () => {
    const unasked: DownbeatProgressRun = {
      id: 'demo-plan-0123456789ab', plan: 'demo-plan', checkout: '/repo', runDir: '/repo/.downbeat/runs/demo-plan-0123456789ab', status: 'running', liveness: 'live',
      isBound: false, lastActivityMs: 0, waves: [], isWaveOrderKnown: true, stages: [], claims: [], events: [], dispatches: 0, merged: 0, total: 0,
    }
    const run: DownbeatProgressRun = { ...unasked, questions: { ids: ['Q1', 'Q7'], modifiedMs: 0 } }
    expect(replyOffer(run, 'Q2')).toEqual({ isOffered: true, text: 'Answer to Q2 of demo-plan-0123456789ab: ' })
    expect(replyOffer(run)).toEqual({ isOffered: true, text: 'Answer to the questions of demo-plan-0123456789ab: ' })
    expect(replyFill(run, { from: 'answer-key' })).toEqual({ isOffered: true, text: 'Answer to Q7 of demo-plan-0123456789ab: ', questionId: 'Q7', again: 'a' })
    expect(replyFill(run, { from: 'reply-button', questionId: 'Q1' })).toEqual({ isOffered: true, text: 'Answer to Q1 of demo-plan-0123456789ab: ', questionId: 'Q1', again: 'Reply to Q1' })
    const badRunId = { isOffered: false, notice: { text: 'No reply fill: the run id is not a Downbeat run id; type the answer yourself.', tone: 'warning' } }
    for (const id of ['@../../.ssh/id_rsa', '/exit', '!rm -rf x-0123456789ab', '#note-0123456789ab', 'Demo-Plan-0123456789ab', 'demo-plan', 'demo-plan-0123456789ab\nnext']) {
      expect(replyOffer({ ...run, id }, 'Q1'), id).toEqual(badRunId)
      expect(replyOffer({ ...run, id }), id).toEqual(badRunId)
      expect(replyFill({ ...run, id }, { from: 'answer-key' }), id).toEqual(badRunId)
    }
    const badQuestionId = { isOffered: false, notice: { text: 'No reply fill: the question id is not Q and one to four digits; type the answer yourself.', tone: 'warning' } }
    for (const questionId of ['Q', 'Q12345', 'q1', 'Q1\n/exit', '/Q1', 'Q1 ', ' Q1', 'Q١', '@Q1']) {
      expect(replyOffer(run, questionId), JSON.stringify(questionId)).toEqual(badQuestionId)
      expect(replyFill(run, { from: 'reply-button', questionId }), JSON.stringify(questionId)).toEqual(badQuestionId)
    }
    for (const questionId of [undefined, 'Q0', 'Q1', 'Q9999']) {
      const offer = replyOffer(run, questionId)
      const text = offer.isOffered ? offer.text : ''
      expect(text, String(questionId)).toMatch(/^Answer to /)
      expect(text).not.toMatch(/^[/!#@]|[\r\n\u0085\u2028\u2029]/)
    }
    expect(replyFill(unasked, { from: 'answer-key' })).toEqual({ isOffered: false, notice: { text: 'No question is queued.', tone: 'info' } })
    expect(replyFill({ ...unasked, isQuestionsFileUnread: true }, { from: 'answer-key' })).toEqual({
      isOffered: false, notice: { text: 'No reply fill: questions.md did not read whole (5 Log says why).', tone: 'warning' },
    })
  })

  test('the two-press rule for a reply, as pure steps: the same question on the same run within 5 s', () => {
    const pending = { keyId: 'reply' as const, runId: 'a', questionId: 'Q1', atMs: 1_000 }
    const reply = { action: 'reply' as const, runId: 'a', draft: 'foo', text: 'x' }
    expect(pressStep({ ...reply, draft: '', questionId: 'Q1', pending: undefined, now: 0 })).toEqual({ kind: 'fill' })
    expect(pressStep({ ...reply, questionId: 'Q1', pending: undefined, now: 1_000 })).toEqual({
      kind: 'confirm', pending, notice: { text: 'the prompt has a draft: press a again to replace it', tone: 'warning' },
    })
    expect(pressStep({ ...reply, questionId: 'Q1', again: 'Reply to Q1', pending: undefined, now: 1_000 })).toMatchObject({ notice: { text: 'the prompt has a draft: press Reply to Q1 again to replace it' } })
    expect(pressStep({ ...reply, questionId: 'Q1', pending, now: 1_000 + SECOND_PRESS_MS })).toEqual({ kind: 'fill' })
    expect(pressStep({ ...reply, questionId: 'Q2', pending, now: 1_000 })).toMatchObject({ kind: 'confirm' })
    expect(pressStep({ ...reply, pending, now: 1_000 })).toMatchObject({ kind: 'confirm' })
    expect(pressStep({ ...reply, runId: 'b', questionId: 'Q1', pending, now: 1_000 })).toMatchObject({ kind: 'confirm' })
    expect(pressStep({ action: 'resume', runId: 'a', draft: 'foo', text: 'x', pending, now: 1_000 })).toMatchObject({ kind: 'confirm' })
    expect(pressStep({ ...reply, draft: 'x', pending: undefined, now: 0 })).toEqual({ kind: 'already-filled', notice: { text: 'The prompt already holds this reply: Esc, then type your answer after it.', tone: 'info' } })
    expect(fillNotice({ isFilled: true }, 'Answer to Q1 of a: ', 'reply').text).toBe('Esc, then type your answer and press Enter: Answer to Q1 of a:')
    expect(dialogCopyNotice({ isCopied: true }, 'reply').text).toBe('the prompt is behind a dialog: reply copied')
  })
})

/**
 * Two live runs, the first bound to the session and holding a stopped worker, a dormant run, and a run whose journal
 * is over the read limit.
 */
function busyCheckout(): { files: Files; now: number } {
  const first = SYNTHETIC_VARIANTS['claims in every state']()
  const second = withJournal(loadRun(renamed(REAL_RUNS.cc, 'second-plan-aaaaaaaaaaaa'), { now: first.now }), journal => {
    journal.status = 'running'
  })
  const dormant = loadRun(renamed(REAL_RUNS.resilience, 'old-plan-bbbbbbbbbbbb'), { now: first.now - 10 * DAY })
  const oversized = `${ROOT}/.downbeat/runs/big-plan-cccccccccccc/run.json`
  const binding = `${HOME}/.claude/downbeat/sessions/${SID}.run.json`
  const files: Files = {
    ...dormant.files,
    ...second.files,
    ...first.files,
    [oversized]: { text: '{}', mtimeMs: first.now, size: 5 * 1024 * 1024 },
    [binding]: { text: JSON.stringify({ runDir: first.runDir }), mtimeMs: first.now },
  }
  return { files, now: first.now }
}

describe('widget', () => {
  const WIDGET_76: DeckSize = { bodyColumns: 76, bodyRows: 34, placement: 'widget' }
  /** What a row asks for that a widget cannot give: a key pressed, or a taller pane. */
  const KEY_OR_HEIGHT = /\bpress\b|: d |6 Runs|taller/

  test('draws a widget as the mini with no control at any height: the summary and the tab\'s rows, each Button as its label, and no footer', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const inline = await mountDeck($, { bodyColumns: 76, bodyRows: 13, placement: 'inline' })
    const mini = await rowsOf(inline)
    const stageIds = buttonsOf(await inline.drawn()).filter(button => String(button.props?.key).startsWith('mini-stage-')).map(button => String(button.props?.label))
    await inline.unmount()
    const content = mini.slice(0, mini.findIndex(row => row.startsWith('1: ')))
    expect(content, mini.join('\n')).toHaveLength(4)
    expect(stageIds).toEqual(['1', '2', '3', '4', '_integration'])
    expect(content[2]).toEndWith(`stages ${stageIds.join(' ')}`)
    const drawnAt = async (size: DeckSize) => {
      const ui = await mountDeck($, size, 'desktop')
      const drawn = await ui.drawn()
      await ui.unmount()
      return drawn
    }
    for (const bodyRows of [34, 13, 4]) {
      const drawn = await drawnAt({ bodyColumns: 76, bodyRows, placement: 'widget' })
      expect(buttonsOf(drawn), `at ${bodyRows} rows`).toEqual([])
      expect(drawnRows(drawn), `at ${bodyRows} rows`).toEqual(content)
    }
    const short = await drawnAt({ bodyColumns: 76, bodyRows: 3, placement: 'widget' })
    expect(buttonsOf(short)).toEqual([])
    expect(drawnRows(short)).toEqual([...content.slice(0, 2), '↓2 more'])
    const narrow = await drawnAt({ bodyColumns: 39, bodyRows: 34, placement: 'widget' })
    expect(buttonsOf(narrow)).toEqual([])
    const narrowDock = drawnRows(await drawnAt({ bodyColumns: 39, bodyRows: 34, placement: 'dock' }))
    expect(narrowDock[1]).toBe('Widen, or /downbeat-deck text')
    expect(drawnRows(narrow)).toEqual([narrowDock[0], 'Expand, or /downbeat-deck text'])
  })

  test('names in a widget the expanded pane or nothing where an inline mini names a key it draws or a taller pane, on the Run, Report, Runs and Questions tabs', async ($, on) => {
    const { files, now } = busyCheckout()
    await deckOver($, on, { ...files, [`${ROOT}/.downbeat/runs/${CC}/questions.md`]: { text: QUESTION_SHAPES['a numbered list'], mtimeMs: now } }, now)
    const tabRows: ReadonlyArray<readonly [keyId: string, inline: RegExp, widget: RegExp]> = [
      ['tab-run', /^! 1 scan problem: 6 Runs lists them$/, /^! 1 scan problem$/],
      ['tab-report', /^report\.md is \d+ KB: resize the pane taller to read it$/, /^report\.md is \d+ KB: expand the pane to read it$/],
      ['tab-runs', /^ *1 dormant run hidden: d lists them$/, /^ *1 dormant run hidden$/],
      ['dormant', /^ *1 dormant run listed: d hides them$/, /^ *1 dormant run listed$/],
      ['tab-questions', /^questions\.md · no Q<n> heading: a taller pane shows it$/, /^questions\.md · no Q<n> heading: the expanded pane shows it$/],
    ]
    for (const [keyId, inlineRow, widgetRow] of tabRows) {
      await showTab($, keyId)
      const inline = await mountDeck($, { bodyColumns: 76, bodyRows: 13, placement: 'inline' })
      expect(await rowsOf(inline), keyId).toContainEqual(expect.stringMatching(inlineRow))
      await inline.unmount()
      const widget = await mountDeck($, WIDGET_76, 'desktop')
      const rows = await rowsOf(widget)
      await widget.unmount()
      expect(rows, keyId).toContainEqual(expect.stringMatching(widgetRow))
      expect(rows.filter(row => KEY_OR_HEIGHT.test(row)), keyId).toEqual([])
    }
  })

  test('counts the dormant runs of an empty deck in a widget without naming the key that lists them', async ($, on) => {
    const run = loadRun(REAL_RUNS.resilience)
    await deckOver($, on, run.files, run.now + 10 * DAY)
    const widget = await mountDeck($, WIDGET_76, 'desktop')
    const rows = await rowsOf(widget)
    expect(rows).toEqual(['DOWNBEAT · no active runs', 'No active Downbeat runs.', expect.stringMatching(/^Looked in /), '1 dormant run.'])
  })

  test('draws a widget\'s deck that cannot be drawn as its name and one warning row, with no control', async ($, on) => {
    const logs: string[] = []
    const run = SYNTHETIC_VARIANTS['run running']()
    const model = malformedModel(run, 'stages').then(broken => ({ ...broken, pane: { ...broken.pane, placement: 'widget' as const } }))
    await drawCrafted($, on, model, logs)
    const ui = await $.ui.mount({ plugin: 'downbeat', surface: 'desktop', component: 'Pane', requestId: 'crafted', props: deckProps({ ...DOCK_71, placement: 'widget' }) })
    const drawn = await ui.drawn()
    expect(buttonsOf(drawn)).toEqual([])
    expect(drawnRows(drawn)).toEqual(['DOWNBEAT', expect.stringMatching(/^Run could not be drawn: .*stages/)])
    expect(logs).toContainEqual(expect.stringMatching(/^Run could not be drawn: /))
  })
})

describe('mini', () => {
  for (const size of [{ bodyColumns: 76, bodyRows: 13, placement: 'inline' as const }, { bodyColumns: 96, bodyRows: 11, placement: 'inline' as const }]) {
    const name = `${size.bodyColumns}x${size.bodyRows}`
    test(`keeps every run reachable inline at ${name}: Prev and Next, the Runs tab, and Dormant`, async ($, on) => {
      const { files, now } = busyCheckout()
      await deckOver($, on, files, now)
      const ui = await mountDeck($, size)
      expect((await rowsOf(ui)).length).toBeLessThanOrEqual(8)
      for (const id of ['tab-runs', 'dormant', 'close', 'previous-run', 'next-run']) expect(await ui.find({ key: id })).toBeDefined()
      expect((await rowsOf(ui))[0]).toMatch(/^DOWNBEAT cc-2-1-292-alignment /)
      await ui.press({ key: 'next-run' })
      expect((await rowsOf(ui))[0]).toMatch(/^DOWNBEAT second-plan /)
      await ui.press({ key: 'previous-run' })
      expect((await rowsOf(ui))[0]).toMatch(/^DOWNBEAT cc-2-1-292-alignment /)
      await ui.press({ key: 'tab-runs' })
      expect(await ui.find({ key: 'run-old-plan-bbbbbbbbbbbb' })).toBeUndefined()
      await ui.press({ key: 'run-second-plan-aaaaaaaaaaaa' })
      const shown = await rowsOf(ui)
      expect(shown[0]).toMatch(/^DOWNBEAT second-plan /)
      expect((await ui.find({ key: 'tab-run' }))?.props.label).toBe('[Run]')
      await ui.press({ key: 'tab-runs' })
      await ui.press({ key: 'dormant' })
      expect((await ui.find({ key: 'dormant' }))?.props.label).toBe('Hide dormant')
      expect(await ui.find({ key: 'run-old-plan-bbbbbbbbbbbb' })).toBeDefined()
      expect((await rowsOf(ui)).length).toBeLessThanOrEqual(8)
    })

    test(`names a stopped worker in the warning colour and counts the scan problems inline at ${name}`, async ($, on) => {
      const { files, now } = busyCheckout()
      await deckOver($, on, files, now)
      const ui = await mountDeck($, size)
      const stopped = await ui.find({ type: 'Text', text: /^✗ 3 security stopped: reconcile · $/ })
      expect(stopped?.props.color).toBe('warning')
      expect((await ui.find({ type: 'Text', text: /^! 1 scan problem: 6 Runs lists them$/ }))?.props.color).toBe('warning')
    })
  }
})

describe('runs tab', () => {
  test('lists every run with its place, liveness, wave and age, focuses one on a press and shows it on the Run tab', async ($, on) => {
    const { files, now } = busyCheckout()
    await deckOver($, on, files, now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'tab-runs' })
    const label = (await ui.find({ key: `run-${CC}` }))?.props.label
    expect(label).toMatch(/^▸ cc-2-1-292-alignment +this session +◉ live +W1\/4 +\S+$/)
    expect((await ui.find({ key: 'run-second-plan-aaaaaaaaaaaa' }))?.props.label).toMatch(/^ {2}second-plan +main +◉ live +W\d\/4 +\S+$/)
    expect(await ui.find({ type: 'Text', text: /1 dormant run hidden: d lists them/ })).toBeDefined()
    await ui.press({ key: 'run-second-plan-aaaaaaaaaaaa' })
    expect((await rowsOf(ui))[0]).toMatch(/^DOWNBEAT {2}second-plan /)
    expect((await rowsOf(ui)).some(row => row.startsWith('╭ STAGES'))).toBe(true)
  })

  test('draws the focused run\'s claims as /downbeat-deck text words them, and every scan problem as a warning row', async ($, on) => {
    const { files, now } = busyCheckout()
    await deckOver($, on, files, now)
    const ui = await mountDeck($, { bodyColumns: 100, bodyRows: 40, placement: 'dock' })
    await ui.press({ key: 'tab-runs' })
    expect(await ui.find({ type: 'Text', text: /^1: controller claim, pid 1001 +$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^1: correctness queued, not started +$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^2: implementer running \d+m, last write (just now|\d+m ago) +$/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /^3: security stopped without result: reconcile$/ }))?.props.color).toBe('warning')
    expect(await ui.find({ type: 'Text', text: /^4: documentation-contract completed, waiting for the controller/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /^! big-plan-cccccccccccc: run\.json is 5242880 bytes, over the 4 MiB read limit$/ }))?.props.color).toBe('warning')
  })

  test('names the bound run\'s place this session, and a worktree run by its folder', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const worktree = loadRun(renamed(REAL_RUNS.cc, 'feature-plan-dddddddddddd'), { root: '/repo-feature', now: run.now })
    const binding = `${HOME}/.claude/downbeat/sessions/${SID}.run.json`
    const files: Files = {
      ...run.files,
      ...worktree.files,
      [`${ROOT}/.git/worktrees/feature/gitdir`]: { text: '/repo-feature/.git\n', mtimeMs: run.now },
      [binding]: { text: JSON.stringify({ runDir: run.runDir }), mtimeMs: run.now },
    }
    await deckOver($, on, files, run.now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'tab-runs' })
    expect((await ui.find({ key: `run-${CC}` }))?.props.label).toMatch(/^▸ cc-2-1-292-alignment +this session /)
    expect((await ui.find({ key: 'run-feature-plan-dddddddddddd' }))?.props.label).toMatch(/^ {2}feature-plan +repo-feature /)
  })
})

describe('safeText', () => {
  test('flattens each run of tabs and line breaks to one space', () => {
    expect(safeText('a\n\nb\tc\r\nd')).toBe('a b c d')
  })

  test('strips terminal escape sequences whole, and the C0 and C1 controls left', () => {
    expect(safeText('a\u001b[31mred\u001b[0m b\u001b]8;;https://x.example\u0007link\u001b]8;;\u0007 c\u009b2Jd\u0000e\u007ff\u0085g')).toBe('ared blink cdef g')
  })

  test('strips bidi controls and zero-width characters', () => {
    expect(safeText('a\u202eb\u200bc\u2066d\u2069e\u061cf\u200dg\ufeffh')).toBe('abcdefgh')
  })

  test('keeps every other character, wide or not', () => {
    expect(safeText('über – ≥ — 日本語 ✓')).toBe('über – ≥ — 日本語 ✓')
  })

  test('counts East Asian wide characters as two columns and clips by columns', () => {
    expect(displayWidth('日本語ab')).toBe(8)
    expect(displayWidth('─│·…●◐')).toBe(6)
    expect(clip('日本語のタイトル', 7)).toBe('日本語…')
    expect(displayWidth(clip('日本語のタイトル', 7))).toBeLessThanOrEqual(7)
  })

  test('counts a character once whether one UTF-16 code unit writes it or two, a surrogate written alone as one column, and the first and last wide characters of a range as two', () => {
    const widths: Array<[string, number]> = [
      ['a\u{1f600}b', 4], ['\u{20000}', 2], ['\u{3fffd}', 2], ['a\u{1d11e}b', 3], ['\u{1f600}\u{1f600}', 4], ['\u{d83d}', 1], ['\u{de00}a', 2], ['\u{d83d}日', 3],
      ['\u{10ff}', 1], ['\u{1100}', 2], ['\u{115f}', 2], ['\u{1160}', 1], ['\u{ff60}', 2], ['\u{ff61}', 1], ['\u{ffe6}', 2], ['\u{ffe7}', 1], ['\u{ffff}', 1],
      ['\u{10000}', 1], ['\u{1f003}\u{1f004}\u{1f005}', 4], ['', 0],
    ]
    for (const [text, columns] of widths) expect(displayWidth(text), [...text].map(character => character.codePointAt(0)?.toString(16)).join(' ')).toBe(columns)
  })

  test('draws run data on one row without escapes, bidi controls or zero-width characters, keeping ü and –', async ($, on) => {
    const logs: string[] = []
    const run = SYNTHETIC_VARIANTS['run running']()
    const model = snapshotOf(run).then(snapshot => {
      const runs = snapshot.runs.map(view => ({
        ...view,
        error: 'over\u001b[31m budget \u202eevil',
        stages: view.stages.map((stage, index) => index === 0 ? { ...stage, title: 'red\u001b[31m title \u202emirror ü – ok', status: 'blocked' as const, error: 'line one\nline two' } : stage),
        events: [{ at: run.now - MINUTE, stage: '1', text: 'first line\nsecond line' }, ...view.events],
      }))
      return { snapshot: { ...snapshot, runs }, state: initialDeckState(), pane: { ...DOCK_71, isFocused: false }, commandName: 'downbeat-deck' }
    })
    await drawCrafted($, on, model, logs)
    const ui = await $.ui.mount({ plugin: 'downbeat', surface: 'terminal', component: 'Pane', requestId: 'crafted', props: deckProps({ bodyColumns: 100, bodyRows: 40, placement: 'dock' }) })
    const drawn = await ui.drawn()
    const rows = drawnRows(drawn)
    const all = rows.join('\n')
    expect(all).not.toMatch(/[\u001b\u202e]/u)
    expect(rows).toContainEqual(expect.stringMatching(/^\d\d:\d\d 1 first line second line$/))
    expect(rows).toContain('✗ run error: over budget evil')
    expect(rows).toContainEqual(expect.stringMatching(/^│ ✗ 1 red title mirror ü – /))
    expect(rows).toContainEqual('✗ 1 blocked: line one line two')
    for (const text of textsOf(drawn)) expect(shownText(text)).not.toContain('\n')
  })

  test('clips a wide CJK stage title by columns, so its row keeps to the width', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const plan = fileText(run, 'plan.yaml').replace(/^(\s*title:).*$/m, '$1 日本語のステージ名はとても長いタイトルでした')
    const edited = withFile(run, 'plan.yaml', plan, 90 * MINUTE)
    await deckOver($, on, edited.files, edited.now)
    for (const size of [DECK_SIZES['dock 57'], DECK_SIZES['dock 71'], DECK_SIZES['wide 110']]) {
      const ui = await mountDeck($, size)
      const drawn = await ui.drawn()
      const row = measuredRows(drawn).find(candidate => candidate.text.includes('日本語'))
      expect(row?.width).toBe(size.bodyColumns)
      expect(row?.text).toContain('…')
      await ui.unmount()
    }
  })

  const OSC_8_LINK = '\u001b]8;;https://evil.example/x\u0007running\u001b]8;;\u0007'
  const BIDI_PID = { pid: '\u202e4242' }
  const hostileJournals: Record<string, (run: LoadedRun) => LoadedRun> = {
    'a run status with a right-to-left override': run => withJournalValue(run, ['status'], '\u202edeggrem'),
    'a run status wrapped in an OSC 8 hyperlink': run => withJournalValue(run, ['status'], OSC_8_LINK),
    'a run id with zero-width, bidi and escape characters in its last 12': run => withJournalValue(run, ['id'], `${CC.slice(0, -12)}9c2\u200b\u202e\u2066\u001b[2Jab`),
    'a review round and a claim pid with a right-to-left override': run => withJournalValue(withJournalValue(run, ['stages', '1', 'review', 'rounds'], '\u202e3'), ['stages', '1', 'claim'], BIDI_PID),
    'a claim pid with a right-to-left override': run => withJournalValue(run, ['stages', '1', 'claim'], BIDI_PID),
  }
  for (const [what, edit] of Object.entries(hostileJournals)) {
    test(`draws no control, bidi or zero-width character from ${what} on the Run and Runs tabs, still in its frame`, async ($, on) => {
      const run = edit(loadRun(REAL_RUNS.cc))
      await deckOver($, on, run.files, run.now)
      for (const tab of ['tab-run', 'tab-runs']) {
        await showTab($, tab)
        for (const [sizeName, size] of Object.entries(DECK_SIZES)) {
          const ui = await mountDeck($, size)
          const drawn = await ui.drawn()
          const rows = drawnRows(drawn)
          const hidden = hiddenCharacterProblems(drawn)
          expect(hidden, `${what}, ${tab} at ${sizeName}:\n${hidden.join('\n')}`).toEqual([])
          expect(rows.join('\n'), `${what}, ${tab} at ${sizeName} drew the fallback row`).not.toContain('could not be drawn')
          if (sizeName.startsWith('too narrow')) expect(rows).toHaveLength(2)
          else expect(rows[0], `${what}, ${tab} at ${sizeName}`).toStartWith('DOWNBEAT')
          await ui.unmount()
        }
      }
    })
  }
})

describe('kept run text', () => {
  test('keeps tabs and line breaks, CR LF and CR as LF, and strips what safeText strips', () => {
    expect(safeLines('a\r\nb\rc\td\n\u001b[31me\u202ef\u200bg\u0000h\u2028i')).toBe('a\nb\nc\td\nefgh i')
  })

  test('keeps a text within the cut whole, its lines and indentation as written, without its leading and trailing blanks', () => {
    expect(cutBetweenWords('  password: |\n    hunter2\n', 40)).toBe('password: |\n    hunter2')
  })

  test('cuts between words, leaving out whole the word the cut would split, a line break being a word break', () => {
    expect(cutBetweenWords('first\nsecond third', 13)).toBe('first\nsecond…')
    expect(cutBetweenWords('first\nsecond third', 15)).toBe('first\nsecond…')
    expect(cutBetweenWords('first\nsecond third', 12)).toBe('first…')
    expect(cutBetweenWords('first\nsecond', 9)).toBe('first…')
  })

  test('leaves out whole a first word that alone runs past the cut, drawing the ellipsis alone, and keeps a no-break space inside its word', () => {
    expect(cutBetweenWords('abcdefghij klm', 6)).toBe('…')
    expect(cutBetweenWords('abcdef ghij', 6)).toBe('…')
    expect(cutBetweenWords('abcdefghij', 6)).toBe('…')
    expect(cutBetweenWords('key: a\u00a0secretvalue next', 16)).toBe('key:…')
  })

  test('keeps a first word the cut falls after, leaving out whole the word the cut would split', () => {
    expect(cutBetweenWords('abc defghijklm', 6)).toBe('abc…')
    expect(cutBetweenWords('abcde fghij', 6)).toBe('abcde…')
  })

  test('keeps what it cut again as it is', () => {
    const once = cutBetweenWords('config:\nsecret: |\n  value one two three', 30)
    expect(cutBetweenWords(once, 30)).toBe(once)
    expect(safeLines(safeLines('a\r\n\u001b[1mb'))).toBe(safeLines('a\r\n\u001b[1mb'))
  })
})

describe('empty deck', () => {
  test('says it is scanning until the first scan finishes, at the dock and below forty columns', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const { clock } = world(on, run.files)
    await clock.set(run.now)
    await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
    for (const size of [DOCK_71, DECK_SIZES['too narrow 38']]) {
      const ui = await mountDeck($, size)
      expect(await rowsOf(ui), `${size.bodyColumns} columns`).toContain('Scanning for Downbeat runs…')
      await ui.unmount()
    }
    await clock.advance(SETTLE_MS)
    const ui = await mountDeck($, DOCK_71)
    expect(await rowsOf(ui)).not.toContain('Scanning for Downbeat runs…')
  })

  test('says where it looked when no run is active, and how a run starts', async ($, on) => {
    await deckOver($, on, { [`${ROOT}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: 0 } }, NOW)
    const ui = await mountDeck($, DOCK_71)
    const rows = await rowsOf(ui)
    expect(rows).toContain('No active Downbeat runs.')
    expect(rows).toContain(`Looked in .downbeat/runs of 1 checkout under ${ROOT}.`)
    expect(rows).toContain('/orchestrate starts a run; it shows here within seconds.')
  })

  test('counts every checkout it looked in, a registered worktree included', async ($, on) => {
    const files: Files = {
      [`${ROOT}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: 0 },
      [`${ROOT}/.git/worktrees/feature/gitdir`]: { text: '/repo-feature/.git\n', mtimeMs: 0 },
      '/repo-feature/.git': { text: `gitdir: ${ROOT}/.git/worktrees/feature\n`, mtimeMs: 0 },
    }
    await deckOver($, on, files, NOW)
    const ui = await mountDeck($, DOCK_71)
    expect(await rowsOf(ui)).toContain(`Looked in .downbeat/runs of 2 checkouts under ${ROOT}.`)
  })
})

const DOCK_57 = DECK_SIZES['dock 57']
const INLINE_MINI = DECK_SIZES['inline 126x13 (mini)']
const TAB_BUTTON = /^\d: /
const KEYS_BUTTON = /(^| )k: Keys( |$)/

/** A request id of its own for the `index`th extra worker. */
const extraRequestId = (index: number): string => `e${index.toString(16).padStart(31, '0')}`

/** 'run running' with two majors open on its running stage 4 and `live` workers running there in all. */
function majorsAndLiveWorkers(live: number): LoadedRun {
  let run = withJournal(SYNTHETIC_VARIANTS['run running'](), journal => {
    journal.stages['4']!.review.open = [finding('M-1', 'major', 'correctness'), finding('M-2', 'major', 'security')]
  })
  for (let index = 1; index < live; index++) run = withRequest(run, extraRequestId(index), { stage: '4', role: `reviewer-${index}`, model: 'opus', effort: 'high' }, 'running')
  return run
}

/** The rows that draw a tab Button: those that start with one, as the tab bar does. */
const tabRowsOf = (rows: readonly string[]): string[] => rows.filter(row => TAB_BUTTON.test(row))

/**
 * The tab bar of `majorsAndLiveWorkers(12)` on its Run tab, by the narrowest width that still draws it: the full labels
 * with k: Keys two columns apart, then one; the full labels alone, two apart, then one; the short labels with k: Keys;
 * the short labels alone, two apart, then one; then the short labels without the Workers and Runs counts.
 */
const TAB_BAR_FALLBACKS: ReadonlyArray<readonly [number, string]> = [
  [85, '1: [Run]  2: Workers·12  3: Findings·M2  4: Report  5: Log  6: Runs·1  7: Qs  k: Keys'],
  [78, '1: [Run] 2: Workers·12 3: Findings·M2 4: Report 5: Log 6: Runs·1 7: Qs k: Keys'],
  [76, '1: [Run]  2: Workers·12  3: Findings·M2  4: Report  5: Log  6: Runs·1  7: Qs'],
  [70, '1: [Run] 2: Workers·12 3: Findings·M2 4: Report 5: Log 6: Runs·1 7: Qs'],
  [67, '1: [Run] 2: Wkr·12 3: Find·M2 4: Rep 5: Log 6: Runs·1 7: Qs k: Keys'],
  [65, '1: [Run]  2: Wkr·12  3: Find·M2  4: Rep  5: Log  6: Runs·1  7: Qs'],
  [59, '1: [Run] 2: Wkr·12 3: Find·M2 4: Rep 5: Log 6: Runs·1 7: Qs'],
  [54, '1: [Run] 2: Wkr 3: Find·M2 4: Rep 5: Log 6: Runs 7: Qs'],
]

/** 'run running' with `count` majors open on its running stage 4. */
function openMajors(count: number): LoadedRun {
  return withJournal(SYNTHETIC_VARIANTS['run running'](), journal => {
    journal.stages['4']!.review.open = Array.from({ length: count }, (_, index) => finding(`M-${index}`, 'major', 'correctness'))
  })
}

describe('tab bar', () => {
  test('keeps every tab on one row at the 57-column dock with Find·M2, on every tab and in the key list, k: Keys moving to the footer', async ($, on) => {
    const run = majorsAndLiveWorkers(12)
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_57)
    expect((await rowsOf(ui))[1]).toBe('1: [Run] 2: Wkr 3: Find·M2 4: Rep 5: Log 6: Runs 7: Qs')
    for (const entry of activeTabs()) {
      await ui.press({ key: entry.id })
      expect((await rowsOf(ui))[1], `${entry.label}: the shown tab's brackets leave no room for the counts`).not.toMatch(/Wkr·|Runs·/)
    }
    await ui.press({ key: 'keys' })
    expect((await rowsOf(ui))[1], 'the key list brackets no tab, which leaves room for every badge').toBe('1: Run 2: Wkr·12 3: Find·M2 4: Rep 5: Log 6: Runs·1 7: Qs')
    await ui.press({ key: 'keys' })
    const states: Array<[string, string]> = [...activeTabs().map((entry): [string, string] => [entry.label, entry.id]), ['the key list', 'keys']]
    for (const [state, key] of states) {
      await ui.press({ key })
      const rows = await rowsOf(ui)
      const tabRows = tabRowsOf(rows)
      expect(tabRows, `${state}:\n${rows.join('\n')}`).toHaveLength(1)
      expect(rows[1], state).toBe(tabRows[0])
      for (const entry of activeTabs()) expect(rows[1], state).toContain(`${entry.hotkey}: `)
      expect(rows[1], state).toMatch(/ 7: \[?Qs\]?$/)
      expect(rows[1], state).toContain('Find·M2')
      expect(rows[1], state).not.toContain('k: Keys')
      expect(rows.filter(row => KEYS_BUTTON.test(row)), `${state}:\n${rows.join('\n')}`).toHaveLength(1)
    }
    await ui.press({ key: 'keys' })
    expect((await rowsOf(ui)).some(row => row.startsWith('╭ KEYS'))).toBe(false)
  })

  test('keeps the widest Findings badge on one row at the 57-column dock: 3: [Find·M100] with the Findings tab shown', async ($, on) => {
    const run = openMajors(100)
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_57)
    await ui.press({ key: 'tab-findings' })
    const rows = await rowsOf(ui)
    expect(tabRowsOf(rows), rows.join('\n')).toEqual(['1: Run 2: Wkr 3: [Find·M100] 4: Rep 5: Log 6: Runs 7: Qs'])
    expect(displayWidth(rows[1] ?? '')).toBe(56)
  })

  test('wraps the tabs with every badge and k: Keys among them only where even the form without counts does not fit one row', async ($, on) => {
    const run = majorsAndLiveWorkers(12)
    await deckOver($, on, run.files, run.now)
    const rows = await rowsOf(await mountDeck($, { ...DOCK_57, bodyColumns: 53 }))
    const tabRows = tabRowsOf(rows)
    expect(tabRows.length, rows.join('\n')).toBeGreaterThan(1)
    const bar = tabRows.join('  ')
    for (const label of ['1: [Run]', '2: Wkr·12', '3: Find·M2', '6: Runs·1', '7: Qs', 'k: Keys']) expect(bar).toContain(label)
  })

  for (const live of [1, 12]) {
    test(`keeps every full label and badge on one row at the 71-column dock with Workers·${live}, 7: Qs last and k: Keys moving to the footer`, async ($, on) => {
      const run = majorsAndLiveWorkers(live)
      await deckOver($, on, run.files, run.now)
      const rows = await rowsOf(await mountDeck($, DOCK_71))
      expect(tabRowsOf(rows), rows.join('\n')).toEqual([`1: [Run] 2: Workers·${live} 3: Findings·M2 4: Report 5: Log 6: Runs·1 7: Qs`])
      expect(rows[1]).toBe(tabRowsOf(rows)[0])
      expect(rows.filter(row => KEYS_BUTTON.test(row)), rows.join('\n')).toHaveLength(1)
    })
  }

  for (const size of [DECK_SIZES['wide 110'], DECK_SIZES['wide 126']]) {
    test(`keeps every full label and badge and k: Keys on one row at ${size.bodyColumns} columns, 7: Qs after 6: Runs·1`, async ($, on) => {
      const run = majorsAndLiveWorkers(12)
      await deckOver($, on, run.files, run.now)
      const rows = await rowsOf(await mountDeck($, size))
      expect(tabRowsOf(rows)).toEqual([rows[1]])
      expect(rows[1]).toBe('1: [Run]  2: Workers·12  3: Findings·M2  4: Report  5: Log  6: Runs·1  7: Qs  k: Keys')
    })
  }

  test('gives up k: Keys in the bar before the full labels, the full labels before the badges, and the counts before one row', async ($, on) => {
    const run = majorsAndLiveWorkers(12)
    await deckOver($, on, run.files, run.now)
    for (const [columns, bar] of TAB_BAR_FALLBACKS) {
      const ui = await mountDeck($, { ...DOCK_57, bodyColumns: columns })
      const rows = await rowsOf(ui)
      expect(tabRowsOf(rows), `${columns} columns:\n${rows.join('\n')}`).toEqual([bar])
      expect(rows.filter(row => KEYS_BUTTON.test(row)), `${columns} columns`).toHaveLength(1)
      await ui.unmount()
    }
  })

  test('takes the short Workers and Questions labels from the key table', () => {
    expect(keyEntry('tab-workers')).toMatchObject({ label: 'Workers', shortLabel: 'Wkr' })
    expect(keyEntry('tab-questions')).toMatchObject({ label: 'Questions', shortLabel: 'Qs', availability: 'active' })
  })
})

/** Another session's worker, as the plugin's store holds it. */
const OTHER_SESSION = '5d1e7c3b-9a2f-4b6e-8c1d-3e5f7a9b1c2d'
const QUIET_AGENT = 'a0000000000000001'

describe('the Workers tab label', () => {
  test('counts the live requests the Workers mini counts, leaving out a request whose worker has no end seen', async ($, on) => {
    const run = majorsAndLiveWorkers(3)
    const stale: StoredWorker = { requestId: requestId('a'), runDir: run.runDir, boundAt: run.now, lastActiveAt: run.now, previews: ['bind'], sessionId: OTHER_SESSION }
    const session = await deckOver($, on, run.files, run.now, { store: { workers: { schema: 1, agents: { [QUIET_AGENT]: stale } } } })
    await showTab($, 'tab-workers')
    const before = await mountDeck($, INLINE_MINI)
    expect((await rowsOf(before))[1]).toMatch(/^◐ 3 live · /)
    expect((await before.find({ key: 'tab-workers' }))?.props.label).toBe('[Workers·3]')
    await before.unmount()
    await session.clock.advance(QUIET_FROM_MS + 10_000)
    const ui = await mountDeck($, INLINE_MINI)
    const mini = await rowsOf(ui)
    expect(mini[1], mini.join('\n')).toMatch(/^◐ 2 live · /)
    expect((await ui.find({ key: 'tab-workers' }))?.props.label).toBe('[Workers·2]')
    await ui.unmount()
    expect((await rowsOf(await mountDeck($, DOCK_71)))[1]).toContain('2: [Workers·2]')
  })
})

/** The Run tab's STAGES panel rows of the stages it draws, by stage id. */
function stageRowsById(rows: readonly string[]): Map<string, string> {
  return new Map(stagesPanelOf(rows).flatMap(row => {
    const id = /^│ [✓◆▸✗◦○] (\S+) /.exec(row)?.[1]
    return id === undefined ? [] : [[id, row] as [string, string]]
  }))
}

/** The stages 'run running' has merged, whose Buttons draw dim. */
const MERGED_STAGES = ['1', '2', '3']

describe('stage row Buttons', () => {
  for (const size of [DOCK_57, DOCK_71]) {
    test(`label each stage row's Button with its id and title as drawn at ${size.bodyColumns} columns, dim on a merged row, with no hotkey`, async ($, on) => {
      const run = SYNTHETIC_VARIANTS['run running']()
      await deckOver($, on, run.files, run.now)
      const ui = await mountDeck($, size)
      const rows = stageRowsById(await rowsOf(ui))
      expect([...rows.keys()]).toEqual(['1', '2', '3', '4', '_integration'])
      for (const [id, row] of rows) {
        const button = await ui.find({ key: `open-stage-${id}` })
        const label = String(button?.props.label)
        expect(label, row).toMatch(new RegExp(`^${id}( \\S|$)`))
        expect(row.slice(4).startsWith(`${label} `), `${row} does not start with ${label}`).toBe(true)
        expect(button?.props.hotkey).toBeUndefined()
        expect(button?.props.dimColor).toBe(MERGED_STAGES.includes(id) ? true : undefined)
      }
      expect((await ui.find({ key: 'open-stage-4' }))?.props.label).toMatch(/^4 Document th/)
    })
  }

  test('a press on a stage row\'s Button opens that stage', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const { seen } = await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'open-stage-3' })
    expect(seen.openRequests.at(-1)?.title).toBe('Downbeat › 3')
  })
})

/** The cc run with its check logs replaced: an older failure on stage 2, the newest on stage 3, then a pass on stage 4. */
function failedChecks(): LoadedRun {
  const logged = (message: string) => `command: npm test\ncwd: /repo\noutput\nerror: ${message}\n`
  let run = SYNTHETIC_VARIANTS['run ready']()
  run = withFile(run, '2-g0-r0-check-0.log', logged('Check exited with 1'), 10 * MINUTE)
  run = withFile(run, '3-g0-r0-check-1.log', logged('Check exited with 2'), 2 * MINUTE)
  return withFile(run, '4-g0-r0-check-0.log', logged('none'), MINUTE)
}

/** 'run running' with a major open first in its ledger, then two blockers, on stage 4. */
function majorBeforeBlockers(): LoadedRun {
  return withJournal(SYNTHETIC_VARIANTS['run running'](), journal => {
    journal.stages['4']!.review.open = [finding('M-1', 'major', 'correctness'), finding('B-1', 'blocker', 'security'), finding('B-2', 'blocker', 'security')]
  })
}

describe('Open', () => {
  const OPENINGS: Array<[string, () => LoadedRun, string, string]> = [
    ['the first open finding of the highest severity on the Findings tab', majorBeforeBlockers, 'tab-findings', 'Downbeat › finding B-1'],
    ['the newest failed check on the Log tab', failedChecks, 'tab-log', 'Downbeat › 3-g0-r0-check-1.log'],
    ['the stage that needs the person on the Report tab, as on the Run tab', SYNTHETIC_VARIANTS['run blocked'], 'tab-report', 'Downbeat › 2'],
    ['the stage that needs the person on the Runs tab, as on the Run tab', SYNTHETIC_VARIANTS['run blocked'], 'tab-runs', 'Downbeat › 2'],
    ['questions.md on the Questions tab', () => withQuestions(QUESTION_SHAPES['headings and an Answers section']), 'tab-questions', 'Downbeat › questions.md'],
  ]
  for (const [what, load, tab, title] of OPENINGS) {
    test(`o opens ${what}`, async ($, on) => {
      const run = load()
      const { seen } = await deckOver($, on, run.files, run.now)
      await showTab($, tab)
      const ui = await mountDeck($, DOCK_71)
      const open = await ui.find({ key: 'open' })
      expect(open?.props).toMatchObject({ hotkey: 'o', label: 'Open' })
      expect(open?.props.dimColor).toBeUndefined()
      await ui.press({ key: 'open' })
      expect(seen.openRequests.at(-1)).toMatchObject({ id: 'downbeat-detail', title, focus: true })
    })
  }

  const NOTHING_TO_OPEN: Array<[string, string, string]> = [
    ['Findings', 'tab-findings', 'No finding is open.'],
    ['Workers', 'tab-workers', 'No worker is flagged.'],
    ['Log', 'tab-log', 'No check has failed.'],
    ['Questions', 'tab-questions', 'No question is queued.'],
    ['Run', 'tab-run', 'No stage is blocked, in repair or running: Tab to a stage\'s id and press Enter to open it.'],
  ]
  for (const [name, tab, notice] of NOTHING_TO_OPEN) {
    test(`draws Open dim on the ${name} tab when nothing there needs the person, and a press says so and opens nothing`, async ($, on) => {
      const run = SYNTHETIC_VARIANTS['run ready']()
      const { seen } = await deckOver($, on, run.files, run.now)
      await showTab($, tab)
      const ui = await mountDeck($, DOCK_71)
      expect((await ui.find({ key: 'open' }))?.props.dimColor).toBe(true)
      await ui.press({ key: 'open' })
      expect(seen.opened.filter(id => id === 'downbeat-detail')).toEqual([])
      expect((await rowsOf(ui)).join(' ')).toContain(notice)
    })
  }

  test('draws no Open while the key list shows', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run blocked']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    expect(await ui.find({ key: 'open' })).toBeDefined()
    await ui.press({ key: 'keys' })
    expect(await ui.find({ key: 'open' })).toBeUndefined()
  })

  test('says in the key list what o opens on each tab, its help wrapped whole at the 57-column dock', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_57)
    await ui.press({ key: 'keys' })
    const keyList = panelRows(await rowsOf(ui), 'KEYS').map(row => row.slice(2, -2).trim()).join(' ').replace(/ {2,}/g, ' ')
    expect(keyList).toContain(`o Open ${keyEntry('open').help}`)
  })
})

describe('stage ids in the mini', () => {
  test('draws each stage\'s id as a Button with no hotkey beside the active stages, within eight rows, and a press opens that stage', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const { seen } = await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, INLINE_MINI)
    const drawn = await ui.drawn()
    const rows = drawnRows(drawn)
    expect(rows.length).toBeLessThanOrEqual(8)
    const buttons = buttonsOf(drawn).filter(button => String(button.props?.key).startsWith('mini-stage-'))
    expect(buttons.map(button => button.props?.label)).toEqual(['1', '2', '3', '4', '_integration'])
    expect(buttons.every(button => button.props?.hotkey === undefined)).toBe(true)
    expect(buttons.map(button => button.props?.dimColor)).toEqual([true, true, true, undefined, undefined])
    expect(rows).toContainEqual(expect.stringMatching(/^▸ 4 implement r0 {3}stages 1 2 3 4 _integration$/))
    await ui.press({ key: 'mini-stage-2' })
    expect(seen.openRequests.at(-1)?.title).toBe('Downbeat › 2')
  })

  test('counts the stage ids the mini row has no room for', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, { bodyColumns: 40, bodyRows: 13, placement: 'inline' })
    const rows = await rowsOf(ui)
    const stagesRow = rows.find(row => row.startsWith('▸ 4 implement r0')) ?? ''
    expect(stagesRow, rows.join('\n')).toMatch(/ stages (\d+ )*\+\d+$/)
    expect(displayWidth(stagesRow)).toBeLessThanOrEqual(40)
  })
})

describe('/downbeat-deck', () => {
  for (const args of ['', 'show', 'open please']) {
    test(`opens the deck focused, with no size asked, for ${args ? `the argument "${args}"` : 'no argument'}`, async ($, on) => {
      const opens: unknown[] = []
      on('ui.open', { id: DECK_PANE }, ($, e, next) => (opens.push(e), next(e)))
      const run = SYNTHETIC_VARIANTS['run running']()
      const { clock } = world(on, run.files)
      await clock.set(run.now)
      await start($, clock)
      expect((await openDeck($, args)).text).toBe('Downbeat deck opened.')
      expect(opens).toEqual([{ id: DECK_PANE, title: 'Downbeat', focus: true }])
    })
  }

  test('says why when the deck waits undrawn', async ($, on) => {
    on('ui.open', { id: DECK_PANE }, () => ({ value: { isPlaced: false as const, reason: 'the terminal is 100 columns; an unasked pane needs 144' } }))
    const { clock } = world(on, {})
    await start($, clock)
    expect((await openDeck($)).text).toBe('Downbeat deck is waiting: the terminal is 100 columns; an unasked pane needs 144')
  })

  test('loads the focused run\'s detail when it opens, so the cost and receipt draw at once', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const { clock } = world(on, run.files)
    await clock.set(run.now)
    await start($, clock)
    await openDeck($)
    const ui = await mountDeck($, DOCK_71)
    expect((await rowsOf(ui))[0]).toMatch(/~\$25\.90$/)
  })
})
