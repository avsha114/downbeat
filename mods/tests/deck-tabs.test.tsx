// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The deck's Findings, Report, Log and Questions
// tabs over the real runs, the states derived from them and questions.md as the parent model writes it
// (kit/fixtures.ts): their layouts at the measured widths and in the mini, the truncation, empty-state, unread and
// running notices, the findings filters, the questions with their Reply Buttons, report.md and questions.md drawn as
// plain rows with their references decoded and their indentation kept, the link guard that keeps every model-written
// URL from working on screen, on these tabs and on the Run and Runs tabs that share the view, and the redaction that
// draws every credential in their free run text as «redacted», ids and paths as written: report.md and questions.md
// over their whole decoded text, a question's title, and the errors the attention toasts and `text` answer draw.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { ElementTable, On, RenderElement, RenderSurface } from 'claude-code'
import { ROOT, isDrawn, start, turnEnds, world, type Files, type WorldOptions } from './kit/world.ts'
import { PARTS, WHOLE_MOST_PARTS_TIMES, elapsedTime, leastReadings, timedMs, wholeInParts } from './kit/timing.ts'
import {
  QUESTION_LINK, QUESTION_SECRET, QUESTION_SHAPES, REAL_RUNS, SYNTHETIC_VARIANTS, fileText, finding, loadRun, withFile, withJournal, withoutFile, withQuestions,
  type JournalDraft, type LoadedRun,
} from './kit/fixtures.ts'
import {
  DECK_SIZES, PANE_MOST_NODES, buttonsOf, dataCharactersOf, deckProps, drawingProblems, drawnDocument, drawnRows, hiddenCharacterProblems, hotkeyProblems,
  keyTableProblems, mountDeck, mountDetail, nodeCount, nodesOfType, panelRows, schemesWhereWordsWrap, widthProblems, workingUrlProblems, WRAPPED_URL_PROBLEM,
  type DeckSize,
} from './kit/render.ts'
import { activeTabs, keyEntry } from '../deck/keys.ts'
import { initialDeckState } from '../deck/state.ts'
import {
  cleanRunDetail, deckSignature, documentRows, indentedLineRows, plainDocumentLines, plainRunText, redactedRunText, rememberingCleaner, renderSignedDeck, type DeckActions, type DeckModel,
} from '../deck/view.tsx'
import { readReport, REPORT_CHARS } from '../progress/report-file.ts'
import { QUESTIONS_CHARS, readQuestions } from '../progress/questions-file.ts'
import { clip, displayWidth, line, wrapText, type Line } from '../deck/layout.ts'
import { BARE_SCHEMES, inertText } from '../deck/links.ts'
import { REDACTED, redactSecrets } from '../deck/redact.ts'

const SECOND = 1_000
const MINUTE = 60_000
const DAY = 86_400_000
const MEBIBYTE = 1024 * 1024
/** Long enough for the detail to classify every check log of a real run, at the read budget of each scan. */
const SETTLE_MS = 30_000
const COMPOSER = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } }
const DOCK_57 = DECK_SIZES['dock 57']
const DOCK_71 = DECK_SIZES['dock 71']
const MINI = DECK_SIZES['inline 126x13 (mini)']
/** As wide as the wide layout and taller, so no row a test reads is clipped or hidden. */
const TALL_WIDE: DeckSize = { bodyColumns: 126, bodyRows: 60, placement: 'dock' }
const LONG_TABS = activeTabs().filter(entry => entry.tab === 'findings' || entry.tab === 'report' || entry.tab === 'log' || entry.tab === 'questions')
const EVIL_URL = 'https://evil.example/x'
const DEFANGED_URL = 'https[:]//evil[.]example/x'
const ZERO_WIDTH_SPACE = '\u{200b}'
const RIGHT_TO_LEFT_OVERRIDE = '\u{202e}'
/** The rows the detail pane asks for inline: the fewest that draw it in full. */
const DETAIL_ROWS = 20

/** The run's files beneath the plugin at the run's own time, the session started and the deck opened and settled. */
async function deckOver($: Engine, on: On, files: Files, now: number, options: WorldOptions = {}) {
  const started = world(on, files, options)
  await started.clock.set(now)
  await start($, started.clock)
  await $.command.run({ command: 'downbeat-deck', args: '', ...COMPOSER })
  await started.clock.advance(SETTLE_MS)
  return started
}

/** Shows a tab, as pressing its key does; the deck keeps it for every later drawing. */
async function showTab($: Engine, keyId: string) {
  const ui = await mountDeck($, DOCK_71)
  await ui.press({ key: keyId })
  await ui.unmount()
}

async function drawnAt($: Engine, size: DeckSize, surface: RenderSurface = 'terminal'): Promise<unknown> {
  const ui = await mountDeck($, size, surface)
  const drawn = await ui.drawn()
  await ui.unmount()
  return drawn
}

/** Panels are found by their whole title: `OPEN · 2` is not `OPEN · 20`. */
const WHOLE_TITLE = { isExactTitle: true } as const

/** The severity letters of the finding rows drawn, top to bottom. */
const findingLetters = (rows: readonly string[]): string[] => rows.flatMap(row => /^│ ([BMm]) \S/.exec(row)?.[1] ?? [])

const MATRIX_RUNS: Record<string, () => LoadedRun> = {
  'the cc run': () => loadRun(REAL_RUNS.cc),
  'a review in repair': SYNTHETIC_VARIANTS['review in repair'],
  'a blocked run': SYNTHETIC_VARIANTS['run blocked'],
  'a blocked stage beside a running one': SYNTHETIC_VARIANTS['stages pending, running and blocked'],
}

const MATRIX_SIZES: Record<string, DeckSize> = {
  'dock 57': DECK_SIZES['dock 57'],
  'dock 71': DECK_SIZES['dock 71'],
  'wide 110': DECK_SIZES['wide 110'],
  'wide 126': DECK_SIZES['wide 126'],
  'the mini': MINI,
}

describe('tab matrix', () => {
  for (const [runName, load] of Object.entries(MATRIX_RUNS)) {
    for (const [sizeName, size] of Object.entries(MATRIX_SIZES)) {
      test(`draws ${runName}'s Findings, Report, Log and Questions tabs at ${sizeName} within the width, with chrome glyphs only and no hidden character or working URL`, async ($, on) => {
        const run = load()
        const dataCharacters = dataCharactersOf(Object.values(run.files).map(file => file.text))
        await deckOver($, on, run.files, run.now)
        for (const tab of LONG_TABS) {
          await showTab($, tab.id)
          const drawn = await drawnAt($, size)
          const rows = drawnRows(drawn)
          const problems = drawingProblems(drawn, size.bodyColumns, dataCharacters)
          expect(problems, `${tab.label} tab: ${problems.join('\n')}\n\n${rows.join('\n')}`).toEqual([])
          if (size === MINI) expect(rows.length).toBeLessThanOrEqual(8)
          else expect(rows[0]).toStartWith('DOWNBEAT')
        }
      })
    }
  }
})

/** The repair variant plus a major in a report not filed yet: an open blocker and major, a pending major, notes. */
function everySeverity(): LoadedRun {
  return withJournal(SYNTHETIC_VARIANTS['review in repair'](), journal => {
    journal.receipts.push({
      stage: '4', role: 'correctness', round: 0, result: { complete: true, findings: [finding('C-NEW', 'major')], resolved: [], summary: 'changes' },
      session: `workflow-request:${'e'.repeat(32)}`, costUsd: null, usage: null, durationMs: MINUTE, filed: false,
    })
  })
}

describe('findings tab', () => {

  test('counts open, pending and noted findings by severity in the strip, and lists open findings before pending ones', async ($, on) => {
    const run = everySeverity()
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    const rows = drawnRows(await drawnAt($, DOCK_71))
    expect(rows).toContainEqual(expect.stringMatching(/^▪▪▪▫{9} blocker 1 · major 2 · minor 9$/))
    expect(findingLetters(panelRows(rows, 'OPEN · 2', WHOLE_TITLE))).toEqual(['B', 'M'])
    expect(findingLetters(panelRows(rows, 'PENDING · 1', WHOLE_TITLE))).toEqual(['M'])
    expect(rows.findIndex(row => row.startsWith('╭ OPEN '))).toBeLessThan(rows.findIndex(row => row.startsWith('╭ PENDING ')))
  })

  test('adds what fixes an open or pending finding from 71 columns, and leaves it out at 57', async ($, on) => {
    const run = everySeverity()
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    const wide = drawnRows(await drawnAt($, DOCK_71))
    expect(wide).toContainEqual(expect.stringMatching(/^│ +fixed when: DM-9 fixed +│$/))
    expect(wide).toContainEqual(expect.stringMatching(/^│ +fixed when: C-NEW fixed +│$/))
    expect(drawnRows(await drawnAt($, DOCK_57)).some(row => row.includes('fixed when:'))).toBe(false)
  })

  test('lists one severity on b, m or n, and every severity again on a second press of the same key', async ($, on) => {
    const run = everySeverity()
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    const ui = await mountDeck($, DOCK_71)
    const letters = async () => findingLetters(drawnRows(await ui.drawn()))
    expect(new Set(await letters())).toEqual(new Set(['B', 'M', 'm']))
    await ui.press({ key: 'filter-majors' })
    expect(await letters()).toEqual(['M', 'M'])
    expect((await ui.find({ key: 'filter-majors' }))?.props.label).toBe('[Majors]')
    expect((await ui.find({ key: 'filter-blockers' }))?.props.dimColor).toBe(true)
    expect(drawnRows(await ui.drawn())).toContainEqual(expect.stringContaining('· majors only; m again shows all'))
    await ui.press({ key: 'filter-majors' })
    expect(new Set(await letters())).toEqual(new Set(['B', 'M', 'm']))
    expect(drawnRows(await ui.drawn())).toContainEqual(expect.stringContaining('· all shown'))
    await ui.press({ key: 'filter-blockers' })
    expect(await letters()).toEqual(['B'])
    await ui.press({ key: 'filter-minors' })
    expect(new Set(await letters())).toEqual(new Set(['m']))
    await ui.press({ key: 'filter-minors' })
    expect(new Set(await letters())).toEqual(new Set(['B', 'M', 'm']))
  })

  test('draws the filter Buttons with their key-table hotkeys, each once, beside the other controls', async ($, on) => {
    const run = everySeverity()
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    for (const size of [DOCK_57, DOCK_71, TALL_WIDE]) {
      const drawn = await drawnAt($, size)
      const problems = hotkeyProblems(drawn)
      expect(problems, problems.join('\n')).toEqual([])
      for (const id of ['filter-blockers', 'filter-majors', 'filter-minors'] as const) {
        expect(buttonsOf(drawn).filter(button => button.props?.key === id).map(button => button.props?.hotkey)).toEqual([keyEntry(id).hotkey])
      }
    }
    expect(keyTableProblems()).toEqual([])
  })

  test('says when no finding has the filtered severity, and which key lists them all again', async ($, on) => {
    const run = loadRun(REAL_RUNS.cc)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'filter-blockers' })
    expect(drawnRows(await ui.drawn())).toContain('No blocker findings; b again shows all 9.')
  })

  test('counts the findings past 200 below the list instead of drawing them', async ($, on) => {
    const run = withJournal(loadRun(REAL_RUNS.cc), journal => {
      journal.stages['1']!.review.notes = Array.from({ length: 230 }, (_, index) => finding(`N-${index}`, 'minor', 'correctness'))
    })
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    const rows = drawnRows(await drawnAt($, DOCK_71))
    expect(panelRows(rows, 'NOTES · 239', WHOLE_TITLE)).toHaveLength(200)
    expect(rows).toContain('39 more findings not shown: b, m or n lists one severity')
  })

  test('labels the Findings tab with the count of its most severe open findings, in its short label at the 57-column dock', async ($, on) => {
    const run = everySeverity()
    await deckOver($, on, run.files, run.now)
    const ui = await mountDeck($, DOCK_71)
    expect((await ui.find({ key: 'tab-findings' }))?.props.label).toBe('Findings·B1')
    await ui.press({ key: 'tab-findings' })
    expect((await ui.find({ key: 'tab-findings' }))?.props.label).toBe('[Findings·B1]')
    await ui.unmount()
    expect(drawnRows(await drawnAt($, DOCK_57))[1]).toContain('3: [Find·B1]')
  })

  test('draws the strip and the open findings in the mini, then how many more', async ($, on) => {
    const run = everySeverity()
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    const rows = drawnRows(await drawnAt($, { ...MINI, bodyColumns: 76 }))
    expect(rows[1]).toMatch(/^▪▪▪▫{9} blocker 1 · major 2 · minor 9$/)
    expect(rows[2]).toMatch(/^B 2 +scan\.ts +DM-9 description$/)
    expect(rows.length).toBeLessThanOrEqual(8)
  })

  test('says no finding is recorded for a run whose journal reads whole and holds none', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run ready']()
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    const rows = drawnRows(await drawnAt($, DOCK_71))
    expect(rows).toContain('No findings recorded for this run yet.')
    expect(rows.join('\n')).not.toContain('Findings not known')
  })

  test('keeps the findings of the journal last read whole while run.json no longer reads', async ($, on) => {
    const run = loadRun(REAL_RUNS.cc)
    const { clock } = await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    run.files[`${run.runDir}/run.json`] = { text: fileText(run, 'run.json').slice(0, 5_000), mtimeMs: clock.now() }
    await clock.advance(31_000)
    const rows = drawnRows(await drawnAt($, DOCK_71))
    const unreadableJournal = `run.json cut to its first 5,000 characters drew the Findings tab as:\n${rows.join('\n')}`
    expect(rows, unreadableJournal).not.toContain('No findings recorded for this run yet.')
    expect(rows.join('\n'), unreadableJournal).not.toContain('minor 0')
    expect(panelRows(rows, 'NOTES · 9', WHOLE_TITLE), unreadableJournal).toHaveLength(9)
  })

  test('says the findings are not known, and where to read why, in a widget without the key, while no journal of the run has read whole', async ($, on) => {
    const whole = loadRun(REAL_RUNS.cc)
    const run = withFile(whole, 'run.json', fileText(whole, 'run.json').slice(0, 5_000), 0)
    const { clock } = await deckOver($, on, run.files, run.now + 4 * DAY)
    const ui = await mountDeck($, DOCK_71)
    await ui.press({ key: 'dormant' })
    await clock.advance(SETTLE_MS)
    await ui.press({ key: 'tab-findings' })
    const rows = drawnRows(await ui.drawn())
    expect(rows[0]).toMatch(/^DOWNBEAT {2}cc-2-1-292-alignment /)
    expect(rows).toContain('Findings not known: run.json could not be read (5 Log says why).')
    expect(rows.join('\n')).not.toContain('No findings recorded for this run yet.')
    const widgetRows = drawnRows(await drawnAt($, { bodyColumns: 76, bodyRows: 34, placement: 'widget' }, 'desktop'))
    expect(widgetRows.slice(1)).toEqual(['Findings not known: run.json could not be read.'])
  })
})

describe('report tab', () => {
  test('draws the estimated cost, the cost of each stage, then report.md as plain rows below the controls', async ($, on) => {
    const run = loadRun(REAL_RUNS.cc)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-report')
    const drawn = await drawnAt($, TALL_WIDE)
    const rows = drawnRows(drawn)
    expect(rows).toContain('~$25.90 est. for 17 of 17 dispatches · list prices 2026-10-02 · not an invoice')
    expect(panelRows(rows, 'COST BY STAGE', WHOLE_TITLE)).toContainEqual(expect.stringMatching(/^│ 2 +Install one worker definition per role.* \$9\.80 │$/))
    expect(drawnDocument(drawn)[0]).toBe('# Downbeat run cc-2-1-292-alignment-9c25a7b61fa8')
    expect(nodesOfType(drawn, 'Markdown')).toEqual([])
    expect(rows.findIndex(row => row.includes('x: Close'))).toBeLessThan(rows.findIndex(row => row.startsWith('── report.md ')))
    expect(rows.findIndex(row => row.startsWith('── report.md '))).toBeLessThan(rows.indexOf('# Downbeat run cc-2-1-292-alignment-9c25a7b61fa8'))
  })

  test('says cost unavailable when report.md prices no dispatch', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['receipts before back-fill']()
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-report')
    expect(drawnRows(await drawnAt($, DOCK_71))).toContain('cost unavailable')
  })

  test('says no report.md yet, and draws no document, for a run without one', async ($, on) => {
    const run = withoutFile(loadRun(REAL_RUNS.cc), 'report.md')
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-report')
    const drawn = await drawnAt($, DOCK_71)
    expect(drawnRows(drawn)).toContain('no report.md yet')
    expect(drawnDocument(drawn)).toEqual([])
  })

  test('says report.md could not be read, and why, when its read is refused with EACCES', async ($, on) => {
    const run = loadRun(REAL_RUNS.cc)
    const reportPath = `${run.runDir}/report.md`
    on('fs.read', { path: reportPath }, () => ({ deny: `EACCES: permission denied, open '${reportPath}'` }))
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-report')
    const ui = await mountDeck($, TALL_WIDE)
    const rows = drawnRows(await ui.drawn())
    expect(rows.join(' ')).toMatch(new RegExp(`report\\.md could not be read: .*EACCES: permission denied, open '${reportPath}'`))
    expect(rows).not.toContain('no report.md yet')
    expect((await ui.find({ type: 'Text', text: /^report\.md could not be read: / }))?.props.color).toBe('warning')
  })
})

describe('log tab', () => {

  test('marks a stage whose checks are running, in the running colour', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['claims in every state']()
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-log')
    const ui = await mountDeck($, DOCK_71)
    expect(panelRows(drawnRows(await ui.drawn()), 'CHECKS', WHOLE_TITLE)).toContainEqual(expect.stringMatching(/^│ _integr… ◐ checks running +│$/))
    expect((await ui.find({ type: 'Text', text: '◐ checks running' }))?.props.color).toBe('claude')
  })

  test('says unread, before the check\'s name, for a log with no result line yet, and lists it as a problem', async ($, on) => {
    const base = loadRun(REAL_RUNS.cc)
    const started = fileText(base, '4-g0-r0-check-0.log').split('\n').slice(0, 2).join('\n')
    const run = withFile(base, '4-g0-r1-check-0.log', `${started}\n`, MINUTE)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-log')
    const rows = drawnRows(await drawnAt($, DOCK_71))
    expect(panelRows(rows, 'CHECKS', WHOLE_TITLE)).toContainEqual(expect.stringMatching(/^│ 4 +⋯ unread: README stale wording.* r1 +\d\d:\d\d │$/))
    expect(rows).toContain('! 4-g0-r1-check-0.log has no result line yet')
  })

  test('draws every problem reading the run as a warning row', async ($, on) => {
    const run = loadRun(REAL_RUNS.cc)
    const reportPath = `${run.runDir}/report.md`
    on('fs.read', { path: reportPath }, () => ({ deny: 'EACCES: permission denied' }))
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-log')
    const ui = await mountDeck($, DOCK_71)
    expect((await ui.find({ type: 'Text', text: /^! report\.md: .*EACCES: permission denied$/ }))?.props.color).toBe('warning')
  })

  test('lists the run\'s events newest first', async ($, on) => {
    const run = loadRun(REAL_RUNS.cc)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-log')
    const events = panelRows(drawnRows(await drawnAt($, TALL_WIDE)), 'EVENTS', WHOLE_TITLE)
    const paths = Object.keys(run.files)
    const hasMarker = (path: string, marker: string): boolean => run.files[path.replace(/\.json\.[a-z-]+$/, `.json.${marker}`)] !== undefined
    const journal: { events?: unknown[] } = JSON.parse(fileText(run, 'run.json'))
    const journalEvents = journal.events ?? []
    const markers = paths.filter(path => /\/requests\/[0-9a-f]{32}\.json\.(started|complete|ended|worker-stopped|cancelled|advance)$/.test(path))
    const neverStarted = markers.filter(path => path.endsWith('.json.started') && run.files[path]?.text.trim() === 'cancelled-before-start' && !hasMarker(path, 'complete')).length
    const stopsWithResult = markers.filter(path => /\.json\.(ended|worker-stopped)$/.test(path) && hasMarker(path, 'complete')).length
    const secondStops = markers.filter(path => path.endsWith('.json.worker-stopped') && hasMarker(path, 'ended') && !hasMarker(path, 'complete')).length
    expect(events).toHaveLength(journalEvents.length + markers.length - neverStarted - stopsWithResult - secondStops)
    expect(events[0]).toMatch(/^│ \d\d:\d\d checkpoint below-floor: context 100067 tokens/)
    expect(events[1]).toMatch(/^│ \d\d:\d\d _integration documentation-contract r0 advanced +│$/)
  })

  test('draws the newest events in the mini, then how many more', async ($, on) => {
    const run = loadRun(REAL_RUNS.cc)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-log')
    const rows = drawnRows(await drawnAt($, MINI))
    expect(rows[1]).toMatch(/^\d\d:\d\d checkpoint below-floor: /)
    expect(rows).toContainEqual(expect.stringMatching(/^↓\d+ more$/))
  })
})

/** questions.md over the 60 KB the deck keeps: the credential shape, then filler words. */
const LONG_QUESTIONS = `${QUESTION_SHAPES['a credential and an outside link']}\n${'filler words to read past the cut\n'.repeat(2_500)}`

describe('questions tab', () => {

  for (const [shape, text] of Object.entries(QUESTION_SHAPES)) {
    for (const [sizeName, size] of Object.entries(MATRIX_SIZES)) {
      test(`draws questions.md written as ${shape} at ${sizeName} within the width, with chrome glyphs only and no hidden character or working URL`, async ($, on) => {
        const run = withQuestions(text)
        await deckOver($, on, run.files, run.now)
        await showTab($, 'tab-questions')
        const drawn = await drawnAt($, size)
        const rows = drawnRows(drawn)
        const problems = drawingProblems(drawn, size.bodyColumns, dataCharactersOf(Object.values(run.files).map(file => file.text)))
        expect(problems, `${problems.join('\n')}\n\n${rows.join('\n')}`).toEqual([])
        expect(rows.join('\n')).not.toContain(QUESTION_SECRET)
        if (size === MINI) expect(rows.length).toBeLessThanOrEqual(8)
        else expect(drawnDocument(drawn).length).toBeGreaterThan(0)
      })
    }
  }

  test('shows a questions.md with no question heading whole, saying so, with one Reply to all of it', async ($, on) => {
    const run = withQuestions(QUESTION_SHAPES['free headings'])
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    const drawn = await drawnAt($, TALL_WIDE)
    expect(panelRows(drawnRows(drawn), 'QUESTIONS', WHOLE_TITLE)).toEqual([
      expect.stringMatching(/^│ No ## Q<n> heading names a question: the file is shown whole below\. +│$/),
      expect.stringMatching(/^│ Reply to the questions +│$/),
    ])
    expect(drawnDocument(drawn).map(row => row.trimEnd())).toEqual(QUESTION_SHAPES['free headings'].replace(/\n$/, '').split('\n'))
  })

  test('draws a credential as «redacted» and an outside link inert in questions.md and in a question\'s title', async ($, on) => {
    const titled = `${QUESTION_SHAPES['a credential and an outside link']}\n## Q2 is password=${QUESTION_SECRET} still live at ${EVIL_URL}?\n`
    const run = withQuestions(titled)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    for (const size of [DOCK_57, TALL_WIDE]) {
      const drawn = await drawnAt($, size)
      const document = drawnDocument(drawn)
      expect(workingUrlProblems(drawn)).toEqual([])
      expect(drawnRows(drawn).join('\n')).not.toContain(QUESTION_SECRET)
      expect(document).toContain(`password: ${REDACTED}`)
      expect(document).toContain(`The incident note is at [x](${DEFANGED_URL}).`)
      expect(document.join('\n')).not.toContain(QUESTION_LINK)
    }
    expect(panelRows(drawnRows(await drawnAt($, TALL_WIDE)), 'QUESTIONS · 2', WHOLE_TITLE)).toEqual([
      expect.stringMatching(/^│ Reply to Q1 {2}\(CRITICAL\) rotate the leaked deploy password\? +│$/),
      expect.stringMatching(new RegExp(`^│ Reply to Q2 {2}is password=${REDACTED} still live at ${escaped(DEFANGED_URL)}\\? +│$`)),
    ])
  })

  test('says no question is queued, and draws no document, for a run without questions.md', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    const drawn = await drawnAt($, DOCK_71)
    expect(drawnRows(drawn)).toContain('No question is queued.')
    expect(drawnDocument(drawn)).toEqual([])
    expect(buttonsKeyed(drawn, 'reply-')).toEqual([])
    expect(buttonsKeyed(drawn, 'open-questions')).toEqual([])
  })

  test('says questions.md is empty for a blank one', async ($, on) => {
    const run = withQuestions('\n\n')
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    const drawn = await drawnAt($, DOCK_71)
    expect(drawnRows(drawn)).toContain('questions.md is empty.')
    expect(drawnDocument(drawn)).toEqual([])
  })

  test('says questions.md could not be read, and why, when its read is refused with EACCES', async ($, on) => {
    const run = withQuestions(QUESTION_SHAPES['headings and an Answers section'])
    const questionsPath = `${run.runDir}/questions.md`
    on('fs.read', { path: questionsPath }, () => ({ deny: `EACCES: permission denied, open '${questionsPath}'` }))
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    const ui = await mountDeck($, TALL_WIDE)
    const rows = drawnRows(await ui.drawn())
    expect(rows.join(' ')).toMatch(new RegExp(`questions\\.md could not be read: .*EACCES: permission denied, open '${questionsPath}'`))
    expect(rows).not.toContain('No question is queued.')
    expect((await ui.find({ type: 'Text', text: /^questions\.md could not be read: / }))?.props.color).toBe('warning')
  })

  test('says a questions.md over the read limit is not read', async ($, on) => {
    const run = withQuestions('')
    const questionsPath = `${run.runDir}/questions.md`
    await deckOver($, on, { ...run.files, [questionsPath]: { text: '', mtimeMs: run.now, size: 5 * 1024 * 1024 } }, run.now)
    await showTab($, 'tab-questions')
    expect(drawnRows(await drawnAt($, DOCK_71))).toContain('questions.md is 5242880 bytes, over the 4 MiB read limit')
  })

  test('says questions.md is cut to its first 60 KB, and draws that much of it', async ($, on) => {
    const run = withQuestions(LONG_QUESTIONS)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    const drawn = await drawnAt($, DOCK_71)
    expect(drawnRows(drawn)).toContain(`questions.md is ${Math.round(LONG_QUESTIONS.length / 1_000)} KB; the first 60 KB are shown`)
    const document = drawnDocument(drawn)
    const fillerLines = document.filter(row => row === 'filler words to read past the cut').length
    expect(fillerLines).toBeGreaterThan(1_500)
    expect(fillerLines).toBeLessThan(2_500)
    expect(document.join('\n')).not.toContain(QUESTION_SECRET)
  })

  test('counts the question ids the mini has no room for', async ($, on) => {
    const many = Array.from({ length: 30 }, (_, index) => `## Q${index + 1} question ${index + 1}\n`).join('\n')
    const run = withQuestions(many)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    const rows = drawnRows(await drawnAt($, { bodyColumns: 60, bodyRows: 13, placement: 'inline' }))
    expect(rows[1]).toMatch(/^questions\.md · 30 queued: Q1 Q2 (Q\d+ )*\+\d+$/)
    expect(displayWidth(rows[1] ?? '')).toBeLessThanOrEqual(60)
  })

  test('says no question is queued in the mini of a run without questions.md', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    expect(drawnRows(await drawnAt($, MINI))[1]).toBe('No question is queued.')
  })
})

/** The sizes the dock and wide layouts are measured at. */
const MEASURED_SIZES: Record<string, DeckSize> = {
  'dock 57': DECK_SIZES['dock 57'], 'dock 71': DECK_SIZES['dock 71'], 'wide 110': DECK_SIZES['wide 110'], 'wide 126': DECK_SIZES['wide 126'],
}
const GITHUB_TOKEN_BODY = 'Z'.repeat(36)
const PRIVATE_KEY_BODY = ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', 'BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj']
/** questions.md holding a token and a password only their references spell, and a private key whose body spans lines. */
const ENCODED_SECRETS = [
  '# Deferred questions', '',
  '## Q1 rotate the leaked keys?', '',
  `token ghp&#95;${GITHUB_TOKEN_BODY}`,
  `password&#58; ${QUESTION_SECRET}`, '',
  '-----BEGIN PRIVATE KEY-----', ...PRIVATE_KEY_BODY, '-----END PRIVATE KEY-----', '',
  'after the key', '',
].join('\n')
/** A line whose references decode to a tab, an escape sequence, a right-to-left override and a line break. */
const ENCODED_CONTROLS = 'tab a&#9;b, escape &#27;[31mred&#27;[0m, override c&#8238;d, break first&#10;second'
const SPLIT_TOKEN_HEAD = 'ghp_ABCDEFGHI'
const SPLIT_TOKEN_TAIL = 'JKLMNOPQRSTUVWXYZabcdefghij'
const SPLIT_ACCESS_KEY = 'AKIAIOSFODNN7EXAMPLE'
/** Terminal escape sequences that hold a tab, as raw characters and as the references that decode to them. */
const ESCAPES_HOLDING_A_TAB = [
  '\x1b[\t@', '\x1b[\t\t@', '\x1b]\t\x07', '\x1b]\t\x1b\\', '\x1bP\t\x1b\\', '\x1bX\t\x1b\\', '\x1b^\t\x1b\\', '\x1b_\t\x1b\\', '\x9b\t@', '\x9d\t\x07',
  '&#27;[&#9;@', '&#27;]&#9;&#7;',
]
/** A run file whose only secrets are split by an escape sequence holding a tab. */
const SECRETS_SPLIT_BY_ESCAPES = [
  '# Deferred questions', '',
  ...ESCAPES_HOLDING_A_TAB.map(escape => `${SPLIT_TOKEN_HEAD}${escape}${SPLIT_TOKEN_TAIL}`),
  `pass\x1b]\t\x07word: ${QUESTION_SECRET}`,
  `${SPLIT_ACCESS_KEY.slice(0, 4)}\x1b]\t\x07${SPLIT_ACCESS_KEY.slice(4)}`, '',
].join('\n')
const SECRETS_JOINED = [`${SPLIT_TOKEN_HEAD}${SPLIT_TOKEN_TAIL}`, QUESTION_SECRET, SPLIT_ACCESS_KEY]
/** A run file holding a token, the controls ENCODED_CONTROLS decodes to, a zero-width space and a private key spanning lines. */
const SECRETS_AND_CONTROLS = [
  '# Deferred questions', '',
  `ghp_${GITHUB_TOKEN_BODY}`, ENCODED_CONTROLS, `zero${ZERO_WIDTH_SPACE}width`,
  '-----BEGIN PRIVATE KEY-----', ...PRIVATE_KEY_BODY, '-----END PRIVATE KEY-----', '',
].join('\n')
/**
 * A run file holding values emphasis wraps and tokens a `_` binds, as written and as report.ts writes them, and private
 * keys below a block scalar header and after a value carried onto the BEGIN line.
 */
const SECRETS_EMPHASIS_AND_UNDERSCORES_SET_APART = [
  '# Deferred questions', '',
  '**Password:** EmphasisSecret1', '&#42;&#42;Token:&#42;&#42; EmphasisSecret2', '__sk-ant-api03-UnderscoreSecret3__', `x&#95;ghp&#95;${GITHUB_TOKEN_BODY}`,
  'token: |', '-----BEGIN PRIVATE KEY-----', 'MIIEbodyPemSecret4', '-----END PRIVATE KEY-----',
  'password:', 'CarriedSecret5 -----BEGIN PRIVATE KEY-----', 'MIIEbodyPemSecret6', '-----END PRIVATE KEY-----', '',
].join('\n')
/** SECRETS_EMPHASIS_AND_UNDERSCORES_SET_APART's rows below its heading, as every surface draws them. */
const DRAWN_EMPHASIS_AND_UNDERSCORES_SET_APART = [
  `**Password:** ${REDACTED}`, `**Token:** ${REDACTED}`, `__sk-ant-${REDACTED}`, `x_ghp_${REDACTED}`,
  'token: |', '-----BEGIN PRIVATE KEY-----', REDACTED, '-----END PRIVATE KEY-----',
  'password:', `${REDACTED} -----BEGIN PRIVATE KEY-----`, REDACTED, '-----END PRIVATE KEY-----',
]
/** Where a run file draws: the run's own files with `text` in it, how the deck comes to show it, and its drawing at a size. */
type RunFileSurface = { name: string; load: (text: string) => LoadedRun; open: ($: Engine) => Promise<void>; draw: ($: Engine, size: DeckSize) => Promise<unknown> }
const RUN_FILE_SURFACES: readonly RunFileSurface[] = [
  { name: 'questions.md on the Questions tab', load: text => withQuestions(text), open: $ => showTab($, 'tab-questions'), draw: drawnAt },
  { name: 'report.md on the Report tab', load: text => withFile(loadRun(REAL_RUNS.cc), 'report.md', text), open: $ => showTab($, 'tab-report'), draw: drawnAt },
  {
    name: 'questions.md in the detail pane', load: text => withQuestions(text), draw: detailDrawnAt,
    open: async $ => {
      await showTab($, 'tab-questions')
      await pressInDeck($, 'open-questions')
    },
  },
]
/** A path of 150 characters with no space in it and no secret's shape. */
const LONG_PATH = Array.from({ length: 15 }, (_, index) => `/worktree-${String(index).padStart(2, '0')}`).join('').slice(0, 150)
/** What starts a document row before its text: the line's indentation, then the mark of a row it wraps onto. */
const CONTINUED_ROW_START = /^ *(?:↳ )?/

function sharedPrefixLength(first: string, second: string): number {
  let length = 0
  while (length < first.length && first[length] === second[length]) length += 1
  return length
}

/** Run files of exactly 60,000 characters, the most the deck keeps of one, drawn as many short rows. */
const MANY_ROW_FILES: Record<string, string> = {
  'list items': '- ok\n'.repeat(12_000),
  'blank lines below a heading': `# Blank lines\n${'\n'.repeat(REPORT_CHARS - '# Blank lines\n'.length)}`,
}
const BOUND_SIZES: Record<string, DeckSize> = { 'dock 57': DOCK_57, 'wide 126': DECK_SIZES['wide 126'] }
/**
 * Drawing a 60,000-character run file up to the node bound on four surfaces at two sizes each, and again at each press
 * that leads to one, comes near the kit's five seconds on a busy machine.
 */
const NODE_BOUND_TIMEOUT_MS = 12_000
const DECK_CONTROLS = ['tab-run', 'tab-report', 'tab-questions', 'refresh', 'close']
const REST_NOT_DRAWN = /^… the rest of the file, from line \d+, is not drawn$/
/** Where a long run file draws, reached by pressing `press` in the deck, what its first row starts with and its controls. */
type BoundedSurface = { name: string; press: string; draw: ($: Engine, size: DeckSize) => Promise<unknown>; header: RegExp; controls: string[] }
/** The surfaces in the order pressing reaches them: each detail pane opens from the tab before it. */
const BOUNDED_SURFACES: readonly BoundedSurface[] = [
  { name: 'the Report tab', press: 'tab-report', draw: drawnAt, header: /^DOWNBEAT /, controls: DECK_CONTROLS },
  { name: 'report.md in the detail pane', press: 'open-report', draw: detailDrawnAt, header: /^‹ b: back {2}report\.md · /, controls: ['back', 'copy-worktree'] },
  { name: 'the Questions tab', press: 'tab-questions', draw: drawnAt, header: /^DOWNBEAT /, controls: DECK_CONTROLS },
  { name: 'questions.md in the detail pane', press: 'open-questions', draw: detailDrawnAt, header: /^‹ b: back {2}questions\.md · /, controls: ['back', 'copy-worktree'] },
]

describe('report.md and questions.md drawn as plain rows', () => {

  test('keeps a line\'s indentation, marks the rows it wraps onto and draws a blank line as an empty row', async ($, on) => {
    const long = `    indented ${'word '.repeat(40)}end`
    const run = withQuestions(['# Deferred questions', '', long, '', 'last'].join('\n'))
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    const document = drawnDocument(await drawnAt($, DOCK_57)).map(row => row.trimEnd())
    expect(document[0]).toBe('# Deferred questions')
    expect(document[1]).toBe('')
    expect(document[2]).toMatch(/^ {4}indented word /)
    const wrapped = document.slice(3, document.indexOf('last') - 1)
    expect(wrapped.length).toBeGreaterThan(1)
    expect(wrapped.every(row => /^ {4}↳ \S/.test(row))).toBe(true)
    expect(wrapped.at(-1)).toMatch(/ end$/)
    expect(document.slice(-2)).toEqual(['', 'last'])
  })

  test('draws a token and a password only their references spell as «redacted», and a private key whose body spans lines as one «redacted»', async ($, on) => {
    const run = withQuestions(ENCODED_SECRETS)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    for (const size of [DOCK_57, TALL_WIDE]) {
      const drawn = await drawnAt($, size)
      const shown = drawnRows(drawn).join('\n')
      for (const secret of [GITHUB_TOKEN_BODY, QUESTION_SECRET, ...PRIVATE_KEY_BODY]) expect(shown, `${size.bodyColumns} columns draw ${secret}`).not.toContain(secret)
      expect(drawnDocument(drawn).slice(4, 12).map(row => row.trimEnd())).toEqual([
        `token ghp_${REDACTED}`, `password: ${REDACTED}`, '', '-----BEGIN PRIVATE KEY-----', REDACTED, '-----END PRIVATE KEY-----', '', 'after the key',
      ])
    }
  })

  test('draws a link\'s text as written with its URL defanged, so no row holds https://', async ($, on) => {
    const run = withQuestions(QUESTION_SHAPES['a credential and an outside link'])
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    for (const size of Object.values(MEASURED_SIZES)) {
      const drawn = await drawnAt($, size)
      expect(drawnDocument(drawn)).toContain(`The incident note is at [x](${DEFANGED_URL}).`)
      expect(drawnRows(drawn).join('\n')).not.toContain('https://')
      expect(workingUrlProblems(drawn)).toEqual([])
    }
  })

  for (const [tab, keyId, load] of [
    ['report.md on the Report tab', 'tab-report', () => withFile(loadRun(REAL_RUNS.cc), 'report.md', `${fileText(loadRun(REAL_RUNS.cc), 'report.md')}\n${ENCODED_CONTROLS}\n`)],
    ['questions.md on the Questions tab', 'tab-questions', () => withQuestions(`# Deferred questions\n\n${ENCODED_CONTROLS}\n`)],
  ] as const) {
    test(`draws no control, bidi or tab character that a reference in ${tab} decodes to, and ends the line where one decodes to a line break`, async ($, on) => {
      const run = load()
      await deckOver($, on, run.files, run.now)
      await showTab($, keyId)
      const drawn = await drawnAt($, TALL_WIDE)
      expect(hiddenCharacterProblems(drawn)).toEqual([])
      const document = drawnDocument(drawn)
      const decoded = document.indexOf('tab a   b, escape red, override cd, break first')
      expect(decoded, document.join('\n')).toBeGreaterThanOrEqual(0)
      expect(document[decoded + 1]).toBe('second')
    })
  }

  test('draws no fragment of a token or a reference that questions.md\'s 60 KB cut splits', async ($, on) => {
    const lead = 'a '.repeat((QUESTIONS_CHARS - 6) / 2)
    const text = `${lead}ghp&#95;${GITHUB_TOKEN_BODY} after\n`
    expect(text.slice(0, QUESTIONS_CHARS).endsWith(' ghp&#9')).toBe(true)
    const run = withQuestions(text)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    const drawn = await drawnAt($, DOCK_71)
    expect(drawnRows(drawn)).toContain(`questions.md is ${Math.round(text.length / 1_000)} KB; the first 60 KB are shown`)
    const document = drawnDocument(drawn)
    expect(document.join('\n')).not.toMatch(/ghp|&#/)
    expect(document.at(-1)).toMatch(/ a$/)
  })

  for (const surface of RUN_FILE_SURFACES) {
    test(`draws no secret that an escape sequence holding a tab splits joined back together, in ${surface.name}`, async ($, on) => {
      const run = surface.load(SECRETS_SPLIT_BY_ESCAPES)
      await deckOver($, on, run.files, run.now)
      await surface.open($)
      for (const size of Object.values(MEASURED_SIZES)) {
        const shown = drawnRows(await surface.draw($, size)).join('\n')
        for (const secret of SECRETS_JOINED) expect(shown, 'a row joins a secret an escape and a tab split').not.toContain(secret)
      }
      for (const drawnLine of plainDocumentLines({ text: SECRETS_SPLIT_BY_ESCAPES, isTruncated: false })) expect(redactSecrets(drawnLine)).toBe(drawnLine)
    })

    test(`draws a value emphasis wraps, a token a \`_\` sets apart and a private key below a block header or a carried value as «redacted», in ${surface.name}`, async ($, on) => {
      const run = surface.load(SECRETS_EMPHASIS_AND_UNDERSCORES_SET_APART)
      await deckOver($, on, run.files, run.now)
      await surface.open($)
      for (const size of Object.values(MEASURED_SIZES)) {
        const document = drawnDocument(await surface.draw($, size)).map(row => row.trimEnd())
        expect(document.join('\n'), `${size.bodyColumns} columns`).not.toMatch(/Secret\d|ZZZZ/)
        expect(document.slice(2, 2 + DRAWN_EMPHASIS_AND_UNDERSCORES_SET_APART.length), `${size.bodyColumns} columns`).toEqual(DRAWN_EMPHASIS_AND_UNDERSCORES_SET_APART)
      }
    })

    test(`still draws a token and a private key spanning lines as one «redacted» each, tabs as spaces and no decoded control, in ${surface.name}`, async ($, on) => {
      const run = surface.load(SECRETS_AND_CONTROLS)
      await deckOver($, on, run.files, run.now)
      await surface.open($)
      for (const size of Object.values(MEASURED_SIZES)) {
        const drawn = await surface.draw($, size)
        expect(hiddenCharacterProblems(drawn), `${size.bodyColumns} columns`).toEqual([])
        expect(drawnRows(drawn).join('\n')).not.toContain('\t')
        expect(drawnDocument(drawn).slice(2, 9).map(row => row.trimEnd()), `${size.bodyColumns} columns`).toEqual([
          `ghp_${REDACTED}`, 'tab a   b, escape red, override cd, break first', 'second', 'zerowidth', '-----BEGIN PRIVATE KEY-----', REDACTED, '-----END PRIVATE KEY-----',
        ])
      }
    })
  }

  test('draws a word longer than a row whole across the rows it wraps onto, with no ellipsis, at 57, 71, 110 and 126 columns', async ($, on) => {
    const run = withFile(loadRun(REAL_RUNS.cc), 'report.md', `# Report\n\n- touched ${LONG_PATH}\n\n    ${LONG_PATH} after\n\nend\n`)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-report')
    for (const size of Object.values(MEASURED_SIZES)) {
      const document = drawnDocument(await drawnAt($, size))
      expect(document.filter(row => displayWidth(row) > size.bodyColumns), `${size.bodyColumns} columns`).toEqual([])
      const read = document.map(row => row.replace(CONTINUED_ROW_START, '')).join('')
      const pathHead = LONG_PATH.slice(0, 24)
      for (const start of [read.indexOf(pathHead), read.lastIndexOf(pathHead)]) {
        const drawnPath = start < 0 ? '' : read.slice(start, start + LONG_PATH.length)
        expect(drawnPath, `long word clipped: ${LONG_PATH.slice(sharedPrefixLength(drawnPath, LONG_PATH))}`).toBe(LONG_PATH)
      }
      expect(document.filter(row => row.includes('…')), `${size.bodyColumns} columns`).toEqual([])
    }
  })

  test('starts no row a long word wraps onto with a URL scheme, on the Report and Questions tabs and in the detail pane, at 57, 71, 110 and 126 columns', async ($, on) => {
    const lines = Object.values(MEASURED_SIZES).flatMap(size => schemesWhereWordsWrap(size.bodyColumns))
    const text = ['# Run file', '', ...lines, '', 'end', ''].join('\n')
    expect(plainDocumentLines({ text, isTruncated: false }).slice(2, -2)).toEqual(lines)
    const run = withFile(withQuestions(text), 'report.md', text)
    await deckOver($, on, run.files, run.now)
    for (const surface of BOUNDED_SURFACES) {
      await pressInDeck($, surface.press)
      for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
        const drawn = await surface.draw($, size)
        const where = `${surface.name} at ${sizeName}`
        const document = drawnDocument(drawn)
        expect(workingUrlProblems(drawn), `${WRAPPED_URL_PROBLEM} in ${where}`).toEqual([])
        expect(document.filter(row => inertText(row) !== row), `${WRAPPED_URL_PROBLEM} in ${where}`).toEqual([])
        expect(widthProblems(drawn, size.bodyColumns), where).toEqual([])
        expect(hiddenCharacterProblems(drawn), where).toEqual([])
        const read = document.map(row => row.replace(CONTINUED_ROW_START, '')).join('')
        expect(lines.filter(drawnLine => !read.includes(drawnLine)), `lines not drawn whole in ${where}`).toEqual([])
        expect(document.filter(row => row.includes('…')), where).toEqual([])
      }
    }
  })
})

/** questions.md whose two headings hold a password and a GitHub token only their references spell. */
const SECRETS_IN_ENCODED_HEADINGS = `# Deferred questions\n\n## Q1 password&#58; ${QUESTION_SECRET}\n\n## Q2 rotate ghp&#95;${GITHUB_TOKEN_BODY}\n`
/** A token's 36 characters after its prefix, starting with `head`, so a row that draws any of the token draws `head`. */
const tokenBody = (head: string): string => head.padEnd(36, 'x')
/** `## Q<n>` headings holding a credential only references spell, each with the start of the value it plants. */
const ENCODED_HEADINGS: ReadonlyArray<{ heading: string; planted: string }> = [
  { heading: `## Q1 rotate ghp&#95;${tokenBody('DecimalReference')}?`, planted: 'DecimalReference' },
  { heading: `## Q2 rotate ghp&#x5f;${tokenBody('HexReference')}?`, planted: 'HexReference' },
  { heading: `## Q3 revoke sk&#95;live&#95;${tokenBody('StripeLiveKey')}`, planted: 'StripeLiveKey' },
  { heading: '## Q4 is API&#95;KEY=ApiKeyValue4Secret still set?', planted: 'ApiKeyValue4' },
  { heading: '## Q5 is password&#58; PasswordValue5Secret still valid?', planted: 'PasswordValue5' },
]
const ENCODED_HEADINGS_FILE = ['# Deferred questions', '', ...ENCODED_HEADINGS.flatMap(({ heading }) => [heading, ''])].join('\n')
/** questions.md whose second heading is the body of a private key that a block scalar's first heading begins. */
const PRIVATE_KEY_IN_HEADINGS = ['key: |', '## Q1 -----BEGIN RSA PRIVATE KEY-----', `## Q2 MIIE${tokenBody('PrivateKeyBody')}`, '-----END RSA PRIVATE KEY-----', ''].join('\n')
const ENCODED_TOKEN_BODY = 'abcdefghijklmnopqrstuvwxyz0123456789'
const TOKEN_IN_ENCODED_HEADING = `## Q1 Should I use ghp&#95;${ENCODED_TOKEN_BODY} here?\n`
/** The sizes a question's title row is drawn at: the dock and wide layouts, and the inline pane at 126 columns. */
const TITLE_SIZES: Record<string, DeckSize> = { ...MEASURED_SIZES, 'inline 126x30': DECK_SIZES['inline 126x30'] }
/** A row of the QUESTIONS panel: its Reply Button's question id, then the title drawn after it, blanks left out. */
const TITLE_ROW = /^│ Reply to (Q\d+) +(.*?) *│$/
/** A `## Q<n>` row of the drawn document: its question id, then the rest of the heading. */
const HEADING_ROW = /^## (Q\d+)(.*)$/
/** What a title row leaves out between a heading's question id and its title. */
const TITLE_SEPARATORS = /^[\s:.\-–—]+/
/** What a question's row draws, dim, in place of the title of a heading that lies past questions.md's cut. */
const PAST_CUT_HINT = 'past the shown part'
/** A title that lies past questions.md's cut, which no row may draw. */
const HIDDEN_TITLE = 'a title only the cut hides'

/** The run's detail with questions.md read from `text` and nothing else. */
function questionsOnlyDetail(text: string): NonNullable<DeckModel['detail']> {
  return {
    runDir: `${ROOT}/.downbeat/runs/questions-only-0123456789ab`, events: [], checkLogs: [], waveReceipts: [], requests: [], unreadRequests: 0, problems: [],
    questions: readQuestions(text, text.length),
  }
}

/** Each question id the QUESTIONS panel lists, with the title its row draws after the Reply Button. */
function drawnTitles(rows: readonly string[], panelTitle: string): Array<[string, string]> {
  return panelRows(rows, panelTitle, WHOLE_TITLE).map(row => {
    const [, id = '', title = ''] = TITLE_ROW.exec(row) ?? []
    return [id, title]
  })
}

/** Each `## Q<n>` row of the drawn document, with what the row says after its question id as a title row draws it. */
function headingRowTitles(document: readonly string[]): Array<[string, string]> {
  return document.flatMap(row => {
    const [, id, rest = ''] = HEADING_ROW.exec(row.trimEnd()) ?? []
    return id === undefined ? [] : [[id, rest.replace(TITLE_SEPARATORS, '')] as [string, string]]
  })
}

describe('a question\'s title, cleaned as its heading row in questions.md', () => {
  test('draws no password or token a heading spells with references at 57, 71, 110 and 126 columns, and reads each title as its heading row', async ($, on) => {
    const run = withQuestions(SECRETS_IN_ENCODED_HEADINGS)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    for (const size of Object.values(MEASURED_SIZES)) {
      const drawn = await drawnAt($, size)
      const shown = drawnRows(drawn).join('\n')
      for (const secret of [QUESTION_SECRET, GITHUB_TOKEN_BODY]) expect(shown, `${size.bodyColumns} columns draw ${secret}`).not.toContain(secret)
      expect(buttonsKeyed(drawn, 'reply-').map(button => button.props?.key), `${size.bodyColumns} columns`).toEqual(['reply-question-Q1', 'reply-question-Q2'])
    }
    expect(cleanRunDetail(questionsOnlyDetail(SECRETS_IN_ENCODED_HEADINGS)).questions?.items).toEqual([
      { id: 'Q1', title: `password: ${REDACTED}` }, { id: 'Q2', title: `rotate ghp_${REDACTED}` },
    ])
  })

  test('draws no part of a credential a heading spells with references on any row of the dock, wide and inline panes, each title as its heading row, each Reply still filling its answer', async ($, on) => {
    const fills: string[] = []
    on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
    on('prompt.fill', ($, e) => {
      fills.push(e.text)
      return { isFilled: true }
    })
    const run = withQuestions(ENCODED_HEADINGS_FILE)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    for (const [sizeName, size] of Object.entries(TITLE_SIZES)) {
      const rows = drawnRows(await drawnAt($, size))
      for (const { heading, planted } of ENCODED_HEADINGS) {
        const leaks = rows.filter(row => row.includes(planted))
        expect(leaks, `${heading} at ${sizeName} draws ${planted} on: ${leaks.join(' | ')}`).toEqual([])
      }
    }
    const drawn = await drawnAt($, TALL_WIDE)
    const titles = drawnTitles(drawnRows(drawn), 'QUESTIONS · 5')
    expect(titles.map(([id]) => id)).toEqual(['Q1', 'Q2', 'Q3', 'Q4', 'Q5'])
    expect(titles).toEqual(headingRowTitles(drawnDocument(drawn)))
    const ui = await mountDeck($, DOCK_71)
    for (const [id] of titles) await ui.press({ key: `reply-question-${id}` })
    await ui.unmount()
    expect(fills).toEqual(titles.map(([id]) => `Answer to ${id} of ${run.id}: `))
  })

  test('draws a heading the document redacts as a private key\'s body as «redacted» in its title row too, at every size', async ($, on) => {
    const run = withQuestions(PRIVATE_KEY_IN_HEADINGS)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    for (const [sizeName, size] of Object.entries(TITLE_SIZES)) {
      const leaks = drawnRows(await drawnAt($, size)).filter(row => row.includes('PrivateKeyBody'))
      expect(leaks, `## Q2 MIIE… at ${sizeName} draws the key's body on: ${leaks.join(' | ')}`).toEqual([])
    }
    const drawn = await drawnAt($, TALL_WIDE)
    expect(drawnDocument(drawn).map(row => row.trimEnd())).toEqual(['key: |', '## Q1 -----BEGIN RSA PRIVATE KEY-----', REDACTED, '-----END RSA PRIVATE KEY-----'])
    expect(drawnTitles(drawnRows(drawn), 'QUESTIONS · 2')).toEqual([['Q1', 'BEGIN RSA PRIVATE KEY-----'], ['Q2', REDACTED]])
  })

  test('draws no token a heading spells with a reference on the Questions tab, in its mini or in the questions.md drill-down', async ($, on) => {
    const run = withQuestions(TOKEN_IN_ENCODED_HEADING)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    const tab = await drawnAt($, TALL_WIDE)
    expect(buttonsKeyed(tab, 'reply-').map(button => button.props?.label)).toEqual(['Reply to Q1'])
    expect(drawnTitles(drawnRows(tab), 'QUESTIONS · 1')).toEqual([['Q1', `Should I use ghp_${REDACTED} here?`]])
    const drawings = [tab, await drawnAt($, DOCK_57), await drawnAt($, MINI)]
    await pressInDeck($, 'open-questions')
    drawings.push(await detailDrawnAt($, DOCK_71))
    for (const drawn of drawings) expect(drawnRows(drawn).join('\n'), ENCODED_TOKEN_BODY).not.toContain(ENCODED_TOKEN_BODY)
  })

  test('draws ordinary titles as written, a `*` and a `_` in them included', async ($, on) => {
    const text = `${QUESTION_SHAPES['headings and an Answers section']}\n## Q3 keep deck_state and 2 * 3 rows as they are?\n`
    const run = withQuestions(text)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    expect(drawnTitles(drawnRows(await drawnAt($, TALL_WIDE)), 'QUESTIONS · 3')).toEqual([
      ['Q1', 'should the Runs tab keep its count badge at 57 columns?'],
      ['Q2', '(non-blocking) — keep the drill-down beside the deck?'],
      ['Q3', 'keep deck_state and 2 * 3 rows as they are?'],
    ])
  })

  test('lists a question whose heading lies past questions.md\'s 60 KB cut by its id alone, with no title, marked past the cut', () => {
    const text = `## Q1 first\n${'a '.repeat(QUESTIONS_CHARS / 2)}\n## Q2 password&#58; ${QUESTION_SECRET}\n`
    const questions = cleanRunDetail(questionsOnlyDetail(text)).questions
    expect(questions?.isTruncated).toBe(true)
    expect(questions?.lines.join('\n')).not.toContain('Q2')
    expect(questions?.items).toEqual([{ id: 'Q1', title: 'first' }, { id: 'Q2', title: '', isPastCut: true }])
  })

  test('draws `-` after a heading with no title and the dim hint `past the shown part` after one past questions.md\'s cut, never its title', async ($, on) => {
    const text = `## Q1\n${'a '.repeat(QUESTIONS_CHARS / 2)}\n## Q2 ${HIDDEN_TITLE}\n`
    expect(cleanRunDetail(questionsOnlyDetail(text)).questions?.items).toEqual([{ id: 'Q1', title: '' }, { id: 'Q2', title: '', isPastCut: true }])
    const run = withQuestions(text)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-questions')
    for (const size of [DOCK_57, DECK_SIZES['wide 126']]) {
      const drawn = await drawnAt($, size)
      const rows = drawnRows(drawn)
      expect(drawnTitles(rows, 'QUESTIONS · 2'), `${size.bodyColumns} columns`).toEqual([['Q1', '-'], ['Q2', PAST_CUT_HINT]])
      expect(rows.join('\n'), `${size.bodyColumns} columns`).not.toContain(HIDDEN_TITLE)
      expect(textsDrawing(drawn, PAST_CUT_HINT).map(node => node.props?.dimColor), `${size.bodyColumns} columns`).toEqual([true])
      expect(textsDrawing(drawn, '-').map(node => node.props?.dimColor), `${size.bodyColumns} columns`).toEqual([true])
    }
  })

  test('takes a question\'s title from the heading the reader lists, not from a `## Q<n>` line inside a code fence above it', () => {
    const text = ['# Deferred questions', '', '```', '## Q1 a fenced example', '```', '', '## Q1 the real question?', ''].join('\n')
    expect(cleanRunDetail(questionsOnlyDetail(text)).questions?.items).toEqual([{ id: 'Q1', title: 'the real question?' }])
  })
})

/** A line of questions.md that holds nothing a cleaner changes, repeated to fill the file up to its cut. */
const ORDINARY_LINE = 'an ordinary line of the questions file\n'
/** What the 60 KB cut keeps of `## Q1234` when it falls inside the id. */
const ID_CUT_HEAD = '## Q12'
const BEGIN_HEADING = '## Q1 -----BEGIN RSA PRIVATE KEY-----'
const END_LINE = '-----END RSA PRIVATE KEY-----'
const SURFACES: readonly RenderSurface[] = ['terminal', 'desktop']

/** A `## Q<n>` heading that plants a credential, and the value of it no row may draw. */
type PlantedHeading = { heading: string; value: string }
/** A heading that plants a credential, with the lines above and below it. */
type HeadingShape = { before: readonly string[]; planted: PlantedHeading; after: readonly string[] }

/** Ordinary lines of `length` characters in all, the last ending in a line break. */
function ordinaryLines(length: number): string {
  return `${ORDINARY_LINE.repeat(Math.ceil(length / ORDINARY_LINE.length)).slice(0, length - 1)}\n`
}

const shapeLines = (shape: HeadingShape): string => [...shape.before, shape.planted.heading, ...shape.after, ''].join('\n')

/** questions.md with `shape` placed so that the 60 KB cut falls `cut` characters into its planted heading. */
function cutAt(shape: HeadingShape, cut: number): string {
  const tail = shapeLines(shape)
  return `${ordinaryLines(QUESTIONS_CHARS - tail.indexOf(shape.planted.heading) - cut)}${tail}`
}

/** questions.md with `shape`'s lines starting `distance` characters past the 60 KB cut. */
function pastTheCut(shape: HeadingShape, distance: number): string {
  return `${ordinaryLines(QUESTIONS_CHARS + distance)}${shapeLines(shape)}`
}

/** Fails on the first drawn row that holds a planted value, naming the heading, where it was drawn and the row. */
function expectNoPlantedValue(rows: readonly string[], planted: readonly PlantedHeading[], where: string) {
  for (const { heading, value } of planted) {
    const leak = rows.find(row => row.includes(value))
    expect(leak, `${heading} at ${where} draws ${value} on: ${leak}`).toBeUndefined()
  }
}

const KEY_BODY_PAST_THE_CUT: HeadingShape = {
  before: ['key: |', BEGIN_HEADING], planted: { heading: `## Q2 MIIE${tokenBody('PastCutKeyBody')}`, value: 'MIIEPastCutKeyBody' }, after: [END_LINE],
}
const OTHER_HEADINGS_PAST_THE_CUT: readonly PlantedHeading[] = [
  { heading: '## Q3 password&#10;: PastCutLineFeedSecret', value: 'PastCutLineFeedSecret' },
  { heading: '## Q4 password&#13;: PastCutCarriageReturnSecret', value: 'PastCutCarriageReturnSecret' },
  { heading: `## Q5 rotate ghp&#95;${tokenBody('PastCutDecimal')}?`, value: 'PastCutDecimal' },
  { heading: `## Q6 rotate ghp&#x5f;${tokenBody('PastCutHex')}?`, value: 'PastCutHex' },
  { heading: `## Q7 revoke sk&#95;live&#95;${tokenBody('PastCutStripeKey')}`, value: 'PastCutStripeKey' },
  { heading: '## Q8 is API&#95;KEY=PastCutApiKeyValue still set?', value: 'PastCutApiKeyValue' },
  { heading: '## Q9 is password&#58; PastCutPasswordValue still valid?', value: 'PastCutPasswordValue' },
]
const KEY_BODY_CUT_IN_ID: HeadingShape = {
  before: ['key: |', BEGIN_HEADING], planted: { heading: `## Q1234 MIIE${tokenBody('CutInIdKeyBody')}`, value: 'MIIECutInIdKeyBody' }, after: [END_LINE],
}
const LINE_FEED_CUT_IN_ID: HeadingShape = {
  before: ['## Q1 which password is this?'], planted: { heading: '## Q1234 password&#10;: CutInIdLineFeedSecret', value: 'CutInIdLineFeedSecret' }, after: [],
}

/** questions.md with headings its cleaned text does not hold, what they plant, and each question's title row as drawn. */
type UnheldHeadingsFile = { text: string; planted: readonly PlantedHeading[]; titles: ReadonlyArray<[string, string]> }
const UNHELD_HEADINGS_FILES: Record<string, UnheldHeadingsFile> = {
  'headings past the cut': {
    text: `${pastTheCut(KEY_BODY_PAST_THE_CUT, 0)}${[...OTHER_HEADINGS_PAST_THE_CUT.map(({ heading }) => heading), ''].join('\n')}`,
    planted: [KEY_BODY_PAST_THE_CUT.planted, ...OTHER_HEADINGS_PAST_THE_CUT],
    titles: ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'Q8', 'Q9'].map((id): [string, string] => [id, PAST_CUT_HINT]),
  },
  'a private key\'s body heading the cut falls inside the id of': {
    text: cutAt(KEY_BODY_CUT_IN_ID, ID_CUT_HEAD.length),
    planted: [KEY_BODY_CUT_IN_ID.planted],
    titles: [['Q1', 'BEGIN RSA PRIVATE KEY-----'], ['Q1234', PAST_CUT_HINT]],
  },
  'a heading the cut falls inside the id of, its key parted from its separator by an encoded line feed': {
    text: cutAt(LINE_FEED_CUT_IN_ID, ID_CUT_HEAD.length),
    planted: [LINE_FEED_CUT_IN_ID.planted],
    titles: [['Q1', 'which password is this?'], ['Q1234', PAST_CUT_HINT]],
  },
}

const UNHELD_HEADING_SHAPES: Record<string, HeadingShape> = {
  'a private key\'s body below a BEGIN heading': {
    before: ['key: |', BEGIN_HEADING], planted: { heading: `## Q1234 MIIE${tokenBody('GeneratedKeyBody')}`, value: 'GeneratedKeyBody' }, after: [END_LINE],
  },
  'a key an encoded line feed parts from its separator': {
    before: ['## Q1 which password is this?'], planted: { heading: '## Q1234 password&#10;: GeneratedLineFeedSecret', value: 'GeneratedLineFeedSecret' }, after: [],
  },
  'a key an encoded carriage return parts from its separator': {
    before: ['## Q1 which password is this?'], planted: { heading: '## Q1234 password&#13;: GeneratedCarriageReturnSecret', value: 'GeneratedCarriageReturnSecret' }, after: [],
  },
}
/** Where the cut falls in `## Q1234`: before its id, after each of its characters. */
const CUTS_IN_ID = Array.from({ length: 'Q1234'.length + 1 }, (_, characters) => '## '.length + characters)
/** How far past the cut a shape's lines start. */
const DISTANCES_PAST_THE_CUT = [0, 1, ORDINARY_LINE.length]

describe('a question whose heading the cleaned questions.md does not hold', () => {
  for (const [name, file] of Object.entries(UNHELD_HEADINGS_FILES)) {
    test(`draws ${name} as its id and the past-the-cut hint, no planted value on any row of either pane at every size on both surfaces, each Reply still filling its answer`, async ($, on) => {
      const fills: string[] = []
      const sent: string[] = []
      on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
      on('prompt.fill', ($, e) => {
        fills.push(e.text)
        return { isFilled: true }
      })
      on('prompt.submit', ($, e) => {
        sent.push(e.text)
        return { drop: 'recorded by the test' }
      })
      expect(questionsOnlyDetail(file.text).questions?.isTruncated).toBe(true)
      const ids = file.titles.map(([id]) => id)
      const panelTitle = `QUESTIONS · ${ids.length}`
      const run = withQuestions(file.text)
      await deckOver($, on, run.files, run.now)
      await showTab($, 'tab-questions')
      for (const surface of SURFACES) {
        for (const [sizeName, size] of Object.entries(TITLE_SIZES)) {
          const where = `${sizeName} on ${surface}`
          const drawn = await drawnAt($, size, surface)
          const rows = drawnRows(drawn)
          expectNoPlantedValue(rows, file.planted, where)
          expect(buttonsKeyed(drawn, 'reply-').map(button => button.props?.key), where).toEqual(ids.map(id => `reply-question-${id}`))
          const titles = drawnTitles(rows, panelTitle)
          expect(titles.map(([id]) => id), where).toEqual(ids)
          for (const [id, title] of titles) expect(redactedRunText(title), `${id}'s title at ${where}`).toBe(title)
        }
      }
      expect(drawnTitles(drawnRows(await drawnAt($, TALL_WIDE)), panelTitle)).toEqual(file.titles)
      const ui = await mountDeck($, DOCK_71)
      for (const id of ids) await ui.press({ key: `reply-question-${id}` })
      await ui.unmount()
      expect(fills).toEqual(ids.map(id => `Answer to ${id} of ${run.id}: `))
      expect(sent).toEqual([])
      await pressInDeck($, 'open-questions')
      for (const surface of SURFACES) {
        for (const [sizeName, size] of Object.entries(TITLE_SIZES)) {
          expectNoPlantedValue(drawnRows(await detailDrawnAt($, size, surface)), file.planted, `${sizeName} on ${surface} in the detail pane`)
        }
      }
    })
  }

  test('lists a heading by its id with no title wherever the cut falls in its id or however far past the cut it lies, for each planted shape', () => {
    for (const [shape, placement] of Object.entries(UNHELD_HEADING_SHAPES)) {
      const texts = [
        ...CUTS_IN_ID.map(cut => ({ where: `the cut ${cut} characters into ${placement.planted.heading}`, text: cutAt(placement, cut) })),
        ...DISTANCES_PAST_THE_CUT.map(distance => ({ where: `${distance} characters past the cut`, text: pastTheCut(placement, distance) })),
      ]
      for (const { where, text } of texts) {
        const questions = cleanRunDetail(questionsOnlyDetail(text)).questions
        expect(questions?.isTruncated, `${shape} at ${where}`).toBe(true)
        expect(questions?.lines.join('\n'), `${shape} at ${where}`).not.toContain(placement.planted.value)
        expect(questions?.items.find(item => item.id === 'Q1234'), `${shape} at ${where}`).toEqual({ id: 'Q1234', title: '', isPastCut: true })
        for (const item of questions?.items ?? []) expect(item.title, `${item.id} of ${shape} at ${where}`).not.toContain(placement.planted.value)
      }
    }
  })
})

describe('a run file with more rows than the pane may draw', () => {
  for (const [shape, text] of Object.entries(MANY_ROW_FILES)) {
    test(`draws a 60,000-character report.md and questions.md of ${shape} within the engine's node bound, keeping the deck's controls, then says the rest is not drawn`, { timeoutMs: NODE_BOUND_TIMEOUT_MS }, async ($, on) => {
      expect(text.length).toBe(REPORT_CHARS)
      const run = withFile(withQuestions(text), 'report.md', text)
      await deckOver($, on, run.files, run.now)
      for (const surface of BOUNDED_SURFACES) {
        await pressInDeck($, surface.press)
        for (const [sizeName, size] of Object.entries(BOUND_SIZES)) {
          const drawn = await surface.draw($, size)
          const where = `${shape} in ${surface.name} at ${sizeName}: ${nodeCount(drawn)} nodes`
          expect(nodeCount(drawn), where).toBeLessThanOrEqual(PANE_MOST_NODES)
          expect(drawnRows(drawn)[0], where).toMatch(surface.header)
          expect(buttonsOf(drawn).map(button => button.props?.key), where).toEqual(expect.arrayContaining(surface.controls))
          expect(drawnDocument(drawn).at(-1), where).toMatch(REST_NOT_DRAWN)
        }
      }
    })
  }

  test('draws a 60,000-character report.md and questions.md of blank lines alone as empty, within the node bound', async ($, on) => {
    const blank = '\n'.repeat(REPORT_CHARS)
    const run = withFile(withQuestions(blank), 'report.md', blank)
    await deckOver($, on, run.files, run.now)
    for (const [keyId, empty] of [['tab-report', 'report.md is empty.'], ['tab-questions', 'questions.md is empty.']] as const) {
      await showTab($, keyId)
      for (const [sizeName, size] of Object.entries(BOUND_SIZES)) {
        const drawn = await drawnAt($, size)
        const where = `blank lines on ${keyId} at ${sizeName}: ${nodeCount(drawn)} nodes`
        expect(nodeCount(drawn), where).toBeLessThanOrEqual(PANE_MOST_NODES)
        expect(buttonsOf(drawn).map(button => button.props?.key), where).toEqual(expect.arrayContaining(DECK_CONTROLS))
        expect(drawnRows(drawn), where).toContain(empty)
        expect(drawnDocument(drawn), where).toEqual([])
      }
    }
  })
})

const TIMED_DECK = 'timed-deck'
const UNPRESSABLE: DeckActions = {
  update: () => undefined, focusNeighbour: () => undefined, refresh: () => undefined, close: () => undefined, fill: () => undefined, reply: () => undefined,
  copy: () => undefined, open: () => undefined, notify: () => undefined, log: () => undefined,
}
/** The later signatures timed at each width, the fastest kept, so a pause the test did not cause is not counted. */
const SIGNED_AGAIN = 20
/** The drawings timed at each width, the fastest kept likewise. */
const DRAWN_AGAIN = 3
/**
 * The most a later signature may take, and a later drawing before it builds its first element, as a part of the first
 * signature at the width: the first wraps the text, and at the first width cleans it, and a later one that did either
 * again would take as long. The most a later cleaning of a run text may take as a part of its first, likewise.
 */
const LATER_MOST_PART = 1 / 4
/** The most a drawing may take in the time plainColumn takes over its document's rows: it builds each element once, a few for a row. */
const DRAWING_MOST_PLAIN_TIMES = 4
/** The characters of a text's lines dealt to one part before the next part's, so every part holds each kind of line. */
const DEALT_BLOCK_CHARACTERS = 250
const LONG_REPORT_NOW = Date.parse('2026-10-23T08:00:00Z')

/** report.md 60 KB long once cut, about 1,500 lines: the cc run's own, then list items, table rows, indented code and blanks. */
function longReportText(): string {
  const shapes = [
    (index: number) => `- 2 / correctness / minor: finding ${index} on &#95;integration`,
    (index: number) => `| ${index} | stage ${index % 9} | $0.${index % 100} |`,
    (index: number) => `    code line ${index} = value;`,
    () => '',
  ]
  const added = Array.from({ length: 1_600 }, (_, index) => shapes[index % shapes.length]?.(index) ?? '').join('\n')
  return `${fileText(loadRun(REAL_RUNS.cc), 'report.md')}\n${added}\n`
}

/** `text`'s lines dealt into `parts` texts, a block of them to each in turn; each part starts with a line of its own, `name` in it. */
function dealt(text: string, parts: number, name: string): string[] {
  const lines: string[][] = Array.from({ length: parts }, (_, part) => [`Part ${part} of ${name}`])
  let charactersBefore = 0
  for (const line of text.split('\n')) {
    lines[Math.floor(charactersBefore / DEALT_BLOCK_CHARACTERS) % parts]?.push(line)
    charactersBefore += line.length + 1
  }
  return lines.map(part => part.join('\n'))
}

/** The Report tab of one run whose detail holds `report` alone, so its drawing times report.md and not the rest. */
function reportOnlyModel(report: string): DeckModel {
  const runId = 'long-report-0123456789ab'
  const runDir = `${ROOT}/.downbeat/runs/${runId}`
  const run: DeckModel['snapshot']['runs'][number] = {
    id: runId, plan: 'long-report', checkout: ROOT, runDir, status: 'running', liveness: 'live', isBound: true, lastActivityMs: LONG_REPORT_NOW,
    waves: [], isWaveOrderKnown: true, stages: [], claims: [], events: [], dispatches: 0, merged: 0, total: 0,
  }
  const detail: DeckModel['detail'] = {
    runDir, events: [], checkLogs: [], waveReceipts: [], requests: [], unreadRequests: 0, problems: [], report: readReport(report, report.length).report,
  }
  return {
    snapshot: { scannedAt: LONG_REPORT_NOW, root: ROOT, checkouts: [ROOT], runs: [run], problems: [] }, detail,
    state: { ...initialDeckState(), tab: 'report' }, pane: { ...DOCK_57, isFocused: true }, commandName: 'downbeat-deck',
  }
}

/** `rows` as a column of one Text for each row, the fewest elements that draw them. */
function plainColumn({ Box, Text }: ElementTable, rows: readonly Line[]): RenderElement {
  const texts = rows.map((row, index) => <Text key={`row-${index}`} wrap="truncate-end">{row.map(span => span.kind === 'text' ? span.text : span.label).join('')}</Text>)
  return <Box flexDirection="column">{texts}</Box>
}

const sizedModel = (model: DeckModel, size: DeckSize): DeckModel => ({ ...model, pane: { ...model.pane, bodyColumns: size.bodyColumns, bodyRows: size.bodyRows } })

/** A report.md as its Report tab is signed for the first time, and the texts as long together it is timed against. */
type WholeAndParts = { whole: string; parts: readonly string[]; signed?: (signature: string, size: DeckSize) => void }

/**
 * How long the first signature of each text of `wholeAndParts(run)` takes at each of `sizes` in turn, the whole text's
 * in the time its parts' take together: the least of the runs at each size. No drawing has cleaned a text, so its
 * signature at the first size cleans it and each one wraps it. `signed` is handed each signature of the whole text.
 */
function firstSignaturesInParts(sizes: readonly DeckSize[], wholeAndParts: (run: number) => WholeAndParts): number[] {
  const firstSignaturesMs = (text: string, signed?: WholeAndParts['signed']) => (): number[] => {
    const model = reportOnlyModel(text)
    return sizes.map(size => {
      let signature = ''
      const elapsedMs = timedMs(() => {
        signature = deckSignature(sizedModel(model, size))
      })
      signed?.(signature, size)
      return elapsedMs
    })
  }
  return leastReadings(WHOLE_MOST_PARTS_TIMES, run => {
    const { whole, parts, signed } = wholeAndParts(run)
    expect(Math.abs(parts.join('').length - whole.length), `how far the parts of run ${run} are together from the whole text's length`).toBeLessThan(whole.length / parts.length)
    return wholeInParts(firstSignaturesMs(whole, signed), parts.map(part => firstSignaturesMs(part)))
  })
}

describe('a 60 KB report.md drawn as rows', () => {
  test('signs a 1,500-line report.md again at 57, 71, 110 and 126 columns, and has its rows to draw it again, in under a quarter of the first signature\'s time, and draws it in under four times the time one Text for each row takes', async ($, on) => {
    const model = reportOnlyModel(longReportText())
    expect(model.detail?.report?.isTruncated).toBe(true)
    expect(model.detail?.report?.text.split('\n').length).toBeGreaterThan(1_400)
    const rowsReadyMs: number[] = []
    const drawnMs: number[] = []
    const plainMs: number[] = []
    on('ui.render', { component: 'Pane', requestId: TIMED_DECK }, ($, e) => {
      const pane = { ...model.pane, bodyColumns: e.props.bodyColumns, bodyRows: e.props.scroll.bodyRows }
      const started = performance.now()
      let firstElementAt: number | undefined
      // A drawing has made its rows by the time it asks the table for the first element to draw them with.
      const elements = new Proxy($.ui.resolve(e), {
        get: (table, name, receiver) => {
          firstElementAt ??= performance.now()
          return Reflect.get(table, name, receiver) as unknown
        },
      })
      const signed = renderSignedDeck(elements, { ...model, pane }, UNPRESSABLE)
      drawnMs.push(performance.now() - started)
      if (firstElementAt !== undefined) rowsReadyMs.push(firstElementAt - started)
      const rows = documentRows(model.detail ? cleanRunDetail(model.detail).report?.lines ?? [] : [], pane.bodyColumns)
      plainMs.push(timedMs(() => plainColumn($.ui.resolve(e), rows)))
      return signed.element
    })
    const { clock } = world(on, {})
    await start($, clock)
    for (const size of Object.values(MEASURED_SIZES)) {
      const sized = sizedModel(model, size)
      const firstMs = timedMs(() => deckSignature(sized))
      const againMs = Math.min(...Array.from({ length: SIGNED_AGAIN }, () => timedMs(() => deckSignature(sized))))
      const where = `${size.bodyColumns} columns`
      for (const readings of [rowsReadyMs, drawnMs, plainMs]) readings.length = 0
      for (let drawing = 0; drawing < DRAWN_AGAIN; drawing += 1) {
        const ui = await $.ui.mount({ plugin: 'downbeat', surface: 'terminal', component: 'Pane', requestId: TIMED_DECK, props: deckProps(size) })
        if (drawing === 0) expect(drawnDocument(await ui.drawn()).length, where).toBeGreaterThan(1_400)
        await ui.unmount()
      }
      expect(rowsReadyMs.length, where).toBeGreaterThanOrEqual(DRAWN_AGAIN)
      expect(againMs, elapsedTime(`${where}, a later signature: ${againMs} ms, and ${firstMs} ms the first`)).toBeLessThan(firstMs * LATER_MOST_PART)
      expect(Math.min(...rowsReadyMs), elapsedTime(`${where}, a drawing's rows: ${Math.min(...rowsReadyMs)} ms, and ${firstMs} ms the first signature`)).toBeLessThan(firstMs * LATER_MOST_PART)
      const [drawingMs, plainColumnMs] = [Math.min(...drawnMs), Math.min(...plainMs)]
      expect(drawingMs, elapsedTime(`${where}, a drawing: ${drawingMs} ms, and ${plainColumnMs} ms one Text for each row`)).toBeLessThan(plainColumnMs * DRAWING_MOST_PLAIN_TIMES)
    }
  })

  test('signs a 1,500-line report.md the first time at 57, 71, 110 and 126 columns in under four times the time its lines dealt into 16 texts take', () => {
    const sizes = Object.values(MEASURED_SIZES)
    const times = firstSignaturesInParts(sizes, run => {
      const whole = `Report ${run}\n${longReportText()}`.slice(0, REPORT_CHARS)
      return { whole, parts: dealt(whole, PARTS, `report ${run}`) }
    })
    for (const [index, size] of sizes.entries()) expect(times[index], elapsedTime(`${size.bodyColumns} columns`)).toBeLessThan(WHOLE_MOST_PARTS_TIMES)
  })

  test('cleans a run file once for every drawing of the same text, and wraps its lines once for each width', () => {
    const model = reportOnlyModel(longReportText())
    const detail = model.detail
    if (!detail?.report) throw new Error('the model holds no report.md')
    const lines = cleanRunDetail(detail).report?.lines ?? []
    expect(lines).toEqual(plainDocumentLines(detail.report))
    expect(cleanRunDetail({ ...detail, report: { ...detail.report, text: `${detail.report.text}` } }).report?.lines).toBe(lines)
    expect(documentRows(lines, 57)).toBe(documentRows(lines, 57))
    expect(documentRows(lines, 71)).not.toBe(documentRows(lines, 57))
    const rewritten = cleanRunDetail({ ...detail, report: { ...detail.report, text: detail.report.text.replace('finding 0 ', 'finding zero ') } }).report?.lines ?? []
    expect(rewritten).not.toBe(lines)
    expect(rewritten.find(line => line.includes('finding zero'))).toBeDefined()
  })

  test('signs a 60,000-character report.md of tabs and one-letter words, one line once its tabs expand, the first time at 57, 71, 110, 126 and 200 columns in under four times the time 16 texts a 16th as long take', () => {
    const sizes = TAB_HEAVY_WIDTHS.map((bodyColumns): DeckSize => ({ ...TALL_WIDE, bodyColumns }))
    const signedSizes: number[] = []
    const times = firstSignaturesInParts(sizes, run => {
      const [wholeWord = '', ...partWords] = TAB_HEAVY_WORDS.slice(run * (PARTS + 1), (run + 1) * (PARTS + 1))
      expect(partWords).toHaveLength(PARTS)
      const whole = readReport(tabHeavyText(wholeWord, REPORT_CHARS), REPORT_CHARS).report
      expect(whole).toMatchObject({ isTruncated: false })
      expect(whole.text.length).toBe(REPORT_CHARS)
      const signed = (signature: string, size: DeckSize): void => {
        expect(signature.includes(tabHeavyRowText(wholeWord)), `${size.bodyColumns} columns, the text of ${wholeWord}`).toBe(true)
        signedSizes.push(size.bodyColumns)
      }
      return { whole: whole.text, parts: partWords.map(word => tabHeavyText(word, REPORT_CHARS / PARTS)), signed }
    })
    expect(signedSizes.slice(0, sizes.length)).toEqual(TAB_HEAVY_WIDTHS)
    for (const [index, size] of sizes.entries()) expect(times[index], elapsedTime(`${size.bodyColumns} columns`)).toBeLessThan(WHOLE_MOST_PARTS_TIMES)
  })
})

describe('a cleaner that remembers the texts it cleaned', () => {
  /** The later cleanings timed of a run text, the fastest kept, so a pause the test did not cause is not counted. */
  const CLEANED_AGAIN = 20

  /** A cleaner that keeps 20 characters a generation, a text counted with its cleaned form, and the texts it cleaned anew. */
  function countingCleaner(): { clean: (value: string) => string; cleanedAnew: string[] } {
    const cleanedAnew: string[] = []
    const clean = rememberingCleaner(value => {
      cleanedAnew.push(value)
      return value.toUpperCase()
    }, 20)
    return { clean, cleanedAnew }
  }

  test('cleans a text once however often it is asked for, and answers with what the cleaning gave', () => {
    const { clean, cleanedAnew } = countingCleaner()
    expect([clean('abc'), clean('abc'), clean('de'), clean('abc'), clean('')]).toEqual(['ABC', 'ABC', 'DE', 'ABC', ''])
    expect(cleanedAnew).toEqual(['abc', 'de', ''])
  })

  test('keeps a text met again while generations of other texts pass, and cleans anew a text not met for two', () => {
    const { clean, cleanedAnew } = countingCleaner()
    for (const value of ['aaaaa', 'bbbbb', 'ccccc', 'aaaaa', 'ddddd', 'aaaaa', 'bbbbb']) expect(clean(value)).toBe(value.toUpperCase())
    expect(cleanedAnew).toEqual(['aaaaa', 'bbbbb', 'ccccc', 'ddddd', 'bbbbb'])
  })

  test('starts each generation empty: one begun after another filled keeps as many texts as the first did', () => {
    const { clean, cleanedAnew } = countingCleaner()
    for (const value of ['aaaaa', 'bbbbb', 'ccccc', 'ddddd', 'ccccc', 'ddddd', 'eeeee', 'ccccc', 'ddddd']) expect(clean(value)).toBe(value.toUpperCase())
    expect(cleanedAnew).toEqual(['aaaaa', 'bbbbb', 'ccccc', 'ddddd', 'eeeee'])
  })

  test('cleans a text longer than a generation keeps at every call', () => {
    const { clean, cleanedAnew } = countingCleaner()
    const long = 'x'.repeat(11)
    expect([clean(long), clean('abc'), clean(long), clean('abc')]).toEqual([long.toUpperCase(), 'ABC', long.toUpperCase(), 'ABC'])
    expect(cleanedAnew).toEqual([long, 'abc', long])
  })

  test('cleans 3,200 texts in under four times the time 16 cleaners take to clean a 16th of them each', () => {
    const partTexts = 200
    const texts = Array.from({ length: partTexts * PARTS }, (_, index) => `text ${index}`)
    const cleanEach = (cleaned: readonly string[]) => (): number[] => {
      const clean = rememberingCleaner(value => value.toUpperCase(), 1_000_000)
      return [timedMs(() => cleaned.forEach(clean))]
    }
    const parts = Array.from({ length: PARTS }, (_, part) => cleanEach(texts.slice(partTexts * part, partTexts * (part + 1))))
    const [times] = leastReadings(WHOLE_MOST_PARTS_TIMES, () => wholeInParts(cleanEach(texts), parts))
    expect(times, elapsedTime('one cleaner over every text, in the time the 16 take')).toBeLessThan(WHOLE_MOST_PARTS_TIMES)
  })

  test('gives a run text and a redacted run text the same cleaned text the second time as the first', () => {
    const written = `see ${EVIL_URL} with ghp_${GITHUB_TOKEN_BODY} then more`
    const plain = `see ${DEFANGED_URL} with ghp_${GITHUB_TOKEN_BODY} then more`
    const redacted = `see ${DEFANGED_URL} with ghp_${REDACTED} then more`
    expect([plainRunText(written), plainRunText(written)]).toEqual([plain, plain])
    expect([redactedRunText(written), redactedRunText(written)]).toEqual([redacted, redacted])
  })

  test('cleans a 20,000-character run text again in under a quarter of the first cleaning\'s time, plain and redacted', () => {
    const cleaners = { 'a plain text': plainRunText, 'a redacted text': redactedRunText }
    for (const [name, clean] of Object.entries(cleaners)) {
      const written = `${name}: ${`see ${EVIL_URL} `.repeat(1_000)}`.slice(0, 20_000)
      const firstMs = timedMs(() => clean(written))
      const againMs = Math.min(...Array.from({ length: CLEANED_AGAIN }, () => timedMs(() => clean(written))))
      expect(againMs, elapsedTime(`${name}: ${againMs} ms again, and ${firstMs} ms the first time`)).toBeLessThan(firstMs * LATER_MOST_PART)
    }
  })
})

/** `characters` characters of tabs, each followed by the one-letter word `word`: one line of four times as many columns once its tabs expand. */
const tabHeavyText = (word: string, characters: number): string => `\t${word}`.repeat(characters / 2)
/** The one-letter words of the tab-heavy texts: a text of each is one no drawing of another has cleaned. */
const TAB_HEAVY_WORDS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
/** What a tab-heavy text's rows draw once its tabs expand: each word seven spaces after the one before it. */
const tabHeavyRowText = (word: string): string => [word, word, word].join(' '.repeat(7))
const TAB_HEAVY_WIDTHS = [57, 71, 110, 126, 200]
/** The widest row the differential wraps a line to; it wraps every line to each width from 1 up. */
const WIDEST_ROW = 200
/** How many rows the differential lets a line draw: few, the last then holding the rest of the line clipped, and every row. */
const DIFFERENTIAL_MOST_ROWS = [1, 3, Number.MAX_SAFE_INTEGER]
const EVERY_ROW = [Number.MAX_SAFE_INTEGER]
/** Wrapping a run file's lines at every width from 1 to 200, twice, takes past the kit's five seconds. */
const DIFFERENTIAL_TIMEOUT_MS = 180_000
/** What starts each row a wrapped line draws after its first, under the line's indentation. */
const CONTINUATION = '↳ '
/** Text a URL may go on with, read after a row's start so that a scheme whose colon ends the row counts. */
const URL_TEXT = 'x'
/** A character after which inertText reads no URL scheme and with which none starts. */
const IN_WORD = '.'
const LEADING_SPACES = /^ */

/** A run's report.md as the deck draws it: the lines plainDocumentLines cleans from the part the deck keeps. */
function drawnReportLines(run: LoadedRun): string[] {
  const report = fileText(run, 'report.md')
  return plainDocumentLines(readReport(report, report.length).report)
}

/** Lines the differential wraps, with the most rows it lets each draw. */
type WrappedLines = { lines: readonly string[]; mostRows: readonly number[] }
const WRAPPED_LINES: Record<string, WrappedLines> = {
  'the cc run\'s report.md': { lines: drawnReportLines(loadRun(REAL_RUNS.cc)), mostRows: EVERY_ROW },
  'a line of tabs and one-letter words': { lines: plainDocumentLines({ text: '\ta'.repeat(150), isTruncated: false }), mostRows: DIFFERENTIAL_MOST_ROWS },
  'CJK and emoji text': {
    lines: [
      '漢字の文章 とても長い単語漢字漢字漢字漢字漢字漢字漢字漢字漢字 混合 mixed 文字 '.repeat(6),
      '🎉 party 👩\u{200d}💻 coder 🇺🇸 flag 😀😀😀😀😀😀😀😀😀😀😀😀😀😀 e\u{301} combining  double  spaces '.repeat(5),
      '    한국어 텍스트 and ｆｕｌｌｗｉｄｔｈ letters, 漢字 after an indent',
    ],
    mostRows: DIFFERENTIAL_MOST_ROWS,
  },
  'words wider than the row': {
    lines: [
      `${'x'.repeat(450)} short ${'https://evil.example/'.repeat(12)} tail ${'y'.repeat(30)}`,
      `- touched ${LONG_PATH} and ${'漢'.repeat(120)}`,
      `  ${LONG_PATH}  ${LONG_PATH}`,
      `${'x'.repeat(56)}sftp:evil@evil.example ftp://evil.example/${'z'.repeat(60)}`,
    ],
    mostRows: DIFFERENTIAL_MOST_ROWS,
  },
}

/** Every line, width and most rows at which a wrapper's rows differ from its reference's, named. */
function wrappingDifferences(wrapped: WrappedLines): string[] {
  const differences: string[] = []
  for (let width = 1; width <= WIDEST_ROW; width += 1) {
    for (const mostRows of wrapped.mostRows) {
      for (const [index, drawn] of wrapped.lines.entries()) {
        const where = `line ${index + 1} at ${width} columns, ${mostRows === Number.MAX_SAFE_INTEGER ? 'every row' : `at most ${mostRows} rows`}`
        const rows = JSON.stringify(indentedLineRows(drawn, width, mostRows))
        if (rows !== JSON.stringify(referenceIndentedLineRows(drawn, width, mostRows))) differences.push(`indentedLineRows: ${where}`)
        if (JSON.stringify(wrapText(drawn, width, mostRows)) !== JSON.stringify(referenceWrapText(drawn, width, mostRows))) differences.push(`wrapText: ${where}`)
      }
    }
  }
  return differences
}

/** wrapText that measures each whole candidate row as it adds a word: the rows the linear wrapText must draw. */
function referenceWrapText(text: string, width: number, maxRows: number): string[] {
  const rows: string[] = []
  let current = ''
  for (const word of text.split(' ')) {
    const candidate = current === '' ? word : `${current} ${word}`
    if (current !== '' && displayWidth(candidate) > width) {
      rows.push(current)
      current = word
    } else {
      current = candidate
    }
  }
  rows.push(current)
  if (rows.length <= maxRows) return rows.map(row => clip(row, width))
  const kept = rows.slice(0, maxRows)
  const last = `${kept.pop() ?? ''} ${rows.slice(maxRows).join(' ')}`
  return [...kept.map(row => clip(row, width)), clip(last, width)]
}

/** indentedLineRows that measures each whole candidate row as it adds a word: the rows the linear one must draw. */
function referenceIndentedLineRows(drawn: string, width: number, mostRows: number): Line[] {
  const indentColumns = Math.min(LEADING_SPACES.exec(drawn)?.[0].length ?? 0, Math.floor(width / 2))
  const indent = ' '.repeat(indentColumns)
  const body = drawn.trim()
  if (body === '') return [[]]
  const firstWidth = Math.max(1, width - indentColumns)
  const [first = '', ...rest] = referenceWrappedRows(body, firstWidth, Math.max(1, firstWidth - CONTINUATION.length), mostRows)
  return [line(`${indent}${first}`), ...rest.map((row): Line => [...line(`${indent}${CONTINUATION}`, { isDim: true }), ...line(row)])]
}

function referenceWrappedRows(body: string, firstWidth: number, restWidth: number, mostRows: number): string[] {
  const rows = referenceBodyRows(body, firstWidth, restWidth)
  if (rows.length <= mostRows) return rows.map(row => row.text)
  const kept = rows.slice(0, mostRows - 1).map(row => row.text)
  const restStart = rows[kept.length]?.start ?? body.length
  return [...kept, clip(body.slice(restStart), mostRows === 1 ? firstWidth : restWidth)]
}

type ReferenceRow = { text: string; start: number }

function referenceBodyRows(body: string, firstWidth: number, restWidth: number): ReferenceRow[] {
  const rows: ReferenceRow[] = []
  const nextRowWidth = (): number => rows.length === 0 ? firstWidth : restWidth
  let current: ReferenceRow = { text: '', start: 0 }
  let wordStart = 0
  for (const word of body.split(' ')) {
    const start = wordStart
    wordStart += word.length + 1
    const isRowStart = current.text === ''
    const candidate = isRowStart ? word : `${current.text} ${word}`
    if (displayWidth(candidate) <= nextRowWidth()) {
      current = { text: candidate, start: isRowStart ? start : current.start }
      continue
    }
    if (!isRowStart) rows.push(current)
    const pieces = referencePiecesOf(word, start, nextRowWidth(), restWidth)
    current = pieces.pop() ?? { text: '', start }
    rows.push(...pieces)
  }
  rows.push(current)
  return rows
}

function referencePiecesOf(word: string, start: number, firstWidth: number, restWidth: number): ReferenceRow[] {
  if (word === '') return [{ text: '', start }]
  const characters = [...word]
  const pieces: ReferenceRow[] = []
  let first = 0
  let pieceStart = start
  while (first < characters.length) {
    const end = referencePieceEnd(characters, first, pieces.length === 0 ? firstWidth : restWidth, restWidth)
    const piece = characters.slice(first, end).join('')
    pieces.push({ text: piece, start: pieceStart })
    pieceStart += piece.length
    first = end
  }
  return pieces
}

function referencePieceEnd(characters: readonly string[], first: number, width: number, restWidth: number): number {
  const fitted = referenceFittedEnd(characters, first, width)
  if (fitted === characters.length) return fitted
  for (let end = fitted; end > first; end -= 1) {
    const rowStart = characters.slice(end, referenceFittedEnd(characters, end, restWidth)).join('')
    if (!referenceStartsUrlScheme(rowStart)) return end
  }
  return fitted
}

function referenceFittedEnd(characters: readonly string[], first: number, width: number): number {
  let end = first
  let columns = 0
  while (end < characters.length) {
    columns += displayWidth(characters[end] ?? '')
    if (end > first && columns > width) break
    end += 1
  }
  return end
}

function referenceStartsUrlScheme(rowStart: string): boolean {
  const probe = `${rowStart}${URL_TEXT}`
  return inertText(probe) !== inertText(`${IN_WORD}${probe}`).slice(IN_WORD.length)
}

/** The narrower and the wider rows a long line's wrapping is timed at. */
const [NARROW_ROWS, WIDE_ROWS] = [50, 800]
/**
 * The most the wrapping into the wider rows may take in the time the narrower take: a wrapper that measures each word
 * once takes about as long at every width, one that measures its row again for each word a time in proportion to it.
 */
const WIDE_MOST_NARROW_TIMES = 2

describe('a line wrapped into rows, each word measured once', () => {
  test('wraps a 60,000-character line of tabs and one-letter words into rows of 800 columns in under twice the time rows of 50 columns take', () => {
    const [drawn = ''] = plainDocumentLines({ text: tabHeavyText('a', REPORT_CHARS), isTruncated: false })
    expect(drawn.length).toBeGreaterThan(REPORT_CHARS)
    for (const [name, wrap] of Object.entries({ indentedLineRows, wrapText })) {
      const wrapMs = (width: number): number => timedMs(() => wrap(drawn, width, Number.MAX_SAFE_INTEGER))
      const [times] = leastReadings(WIDE_MOST_NARROW_TIMES, () => {
        const narrowMs = wrapMs(NARROW_ROWS)
        return [wrapMs(WIDE_ROWS) / narrowMs]
      })
      expect(times, elapsedTime(`${name} at ${WIDE_ROWS} columns, in the time it takes at ${NARROW_ROWS}`)).toBeLessThan(WIDE_MOST_NARROW_TIMES)
    }
  })

  for (const [name, wrapped] of Object.entries(WRAPPED_LINES)) {
    test(`wraps ${name} into the rows that measuring each whole candidate row draws, at every width from 1 to 200`, { timeoutMs: DIFFERENTIAL_TIMEOUT_MS }, () => {
      const differences = wrappingDifferences(wrapped)
      expect(differences.slice(0, 10), `${differences.length} differ`).toEqual([])
    })
  }
})

/** The Buttons the drawing holds whose key starts with `prefix`. */
const buttonsKeyed = (drawn: unknown, prefix: string) => buttonsOf(drawn).filter(button => String(button.props?.key).startsWith(prefix))

/** The Text nodes of the drawing that draw exactly `value`. */
function textsDrawing(node: unknown, value: string): Array<{ props?: Record<string, unknown> }> {
  if (!isDrawn(node)) return []
  const isMatch = node.type === 'Text' && (node.children ?? []).join('') === value
  return [...(isMatch ? [node] : []), ...(node.children ?? []).flatMap(child => textsDrawing(child, value))]
}

describe('row Buttons that open the detail pane', () => {

  test('a finding row\'s Button opens that finding, by its stage, id and reviewer', async ($, on) => {
    const run = everySeverity()
    const { seen } = await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    const ui = await mountDeck($, DOCK_71)
    const majorLetters = textsDrawing(await ui.drawn(), 'M ')
    expect(majorLetters.length).toBeGreaterThan(0)
    expect(majorLetters.every(letter => letter.props?.color === 'warning')).toBe(true)
    await ui.press({ key: 'open-finding-pending-4-correctness-C-NEW' })
    expect(seen.openRequests.at(-1)).toEqual({ id: 'downbeat-detail', title: 'Downbeat › finding C-NEW', rows: DETAIL_ROWS, focus: true })
  })

  test('draws no report.md Button for a run without one', async ($, on) => {
    const run = withoutFile(loadRun(REAL_RUNS.cc), 'report.md')
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-report')
    expect(buttonsKeyed(await drawnAt($, DOCK_71), 'open-report')).toEqual([])
  })
})

const FENCE = '```'
/** Works if the renderer reads it as Markdown: a scheme a code span splits from its slashes, a file link, an issue reference. */
const PAYLOAD = 'https:`//evil.example/x` [a](/etc/passwd) evil-org/phish#1'
/** The payload as the deck draws it: its scheme's colon defanged, nothing else changed. */
const HELD_PAYLOAD = 'https[:]`//evil.example/x` [a](/etc/passwd) evil-org/phish#1'

const FENCE_AFTER_A_LINE_START_REFERENCE = [`&#32;${FENCE}\n${FENCE}\n${PAYLOAD}\n${FENCE}\n`, `&#32;${FENCE}\n${FENCE}\n${HELD_PAYLOAD}\n${FENCE}\n`] as const
const CDATA_BESIDE_A_DEFANGED_COLON = [`<![CDATA[ https:]> ${PAYLOAD} ]]>`, `<![CDATA[ https[:]> ${HELD_PAYLOAD} ]]>`] as const

/** A chain after a `[:]` written as text, written and as inertText draws it. */
const SCHEME_CHAIN_AFTER_A_WRITTEN_DEFANG = ['see [:]b.javascript:]c.mailto:evil@evil.example', 'see [:]b[.]javascript[:]c[.]mailto[:]evil@evil[.]example'] as const
/**
 * Schemes written right after a host's dot, each as inertText draws it: alone, then chained, a `]` after a scheme's
 * colon starting the host whose dot sets the next scheme apart.
 */
const SCHEMES_AFTER_A_HOST_DOT: ReadonlyArray<readonly [string, string]> = [
  ['ftp:A.javascript:alert(1)', 'ftp[:]A[.]javascript[:]alert(1)'],
  ['see file:.mailto:evil@evil.example', 'see file[:][.]mailto[:]evil@evil[.]example'],
  ['tel:1.mailto:evil@evil.example', 'tel[:]1[.]mailto[:]evil@evil[.]example'],
  ['see data:.javascript:alert(1)', 'see data[:][.]javascript[:]alert(1)'],
  ['www.javascript:alert(1)', 'www[.]javascript[:]alert(1)'],
  ['ftp:A.javascript:]x', 'ftp[:]A[.]javascript[:]x'],
  ['ftp:A.javascript:]b.mailto:evil@evil.example', 'ftp[:]A[.]javascript[:]b[.]mailto[:]evil@evil[.]example'],
  ['www.javascript:]b.mailto:x', 'www[.]javascript[:]b[.]mailto[:]x'],
  ['www.ftp:]A.javascript:A', 'www[.]ftp[:]A[.]javascript[:]A'],
  SCHEME_CHAIN_AFTER_A_WRITTEN_DEFANG,
  ['ftp:A.javascript:]b.javascript:]c.javascript:alert(1)', 'ftp[:]A[.]javascript[:]b[.]javascript[:]c[.]javascript[:]alert(1)'],
]
/** `links` schemes after host dots, each colon before a `]` that starts the next host, then `mailto:`, written and drawn. */
const schemeChainOf = (links: number): readonly [string, string] => [
  `ftp:A${'.javascript:]b'.repeat(links)}.mailto:evil@evil.example`,
  `ftp[:]A${'[.]javascript[:]b'.repeat(links)}[.]mailto[:]evil@evil[.]example`,
]
/** A chain longer than any row, so each row it wraps onto starts inside it. */
const SCHEME_CHAIN_LONGER_THAN_A_ROW = schemeChainOf(12)
/** A chain short enough for a toast to draw whole. */
const SCHEME_CHAIN_OF_FOUR = schemeChainOf(4)
const HOST_WORDS = ['A', 'evil', 'example', '1', 'x@y', 'www', 'WWW']
const URL_JOINERS = ['.', ':', ']', '[', '/', '//', '\\', ' ', '?']
const GENERATED_URL_TEXTS = 20_000
const GENERATED_URL_SEED = 20_261_029
const GENERATED_URL_MOST_PIECES = 10

/** A generator of numbers in [0, 1) that gives the same numbers for the same seed. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Up to GENERATED_URL_MOST_PIECES pieces, then a host word. A piece is a scheme with its colon or a host word with its
 * dot, half the time followed by a joiner (`:]`, `.]`, `:[`), or a joiner alone, so two joiners may meet anywhere.
 */
function generatedUrlText(random: () => number): string {
  const pick = (choices: readonly string[]): string => choices[Math.floor(random() * choices.length)] ?? ''
  const joinerOrNothing = (): string => random() < 0.5 ? pick(URL_JOINERS) : ''
  const piece = (): string => {
    const kind = random()
    if (kind < 0.4) return `${pick(BARE_SCHEMES)}:${joinerOrNothing()}`
    if (kind < 0.8) return `${pick(HOST_WORDS)}.${joinerOrNothing()}`
    return pick(URL_JOINERS)
  }
  const pieceCount = 1 + Math.floor(random() * GENERATED_URL_MOST_PIECES)
  return `${Array.from({ length: pieceCount }, piece).join('')}${pick(HOST_WORDS)}`
}

/**
 * Four 1 MiB lines each defanged a character at a time, defanged again and read for working URLs, and 16 lines a 16th
 * as long defanged for each, take past the kit's five seconds on a busy machine.
 */
const LONG_LINES_TIMEOUT_MS = 24_000

describe('link guard', () => {
  test('defangs every URL in a string drawn as Text', () => {
    expect(inertText(`see ${EVIL_URL}, www.evil.example and javascript:alert(1)`)).toBe(`see ${DEFANGED_URL}, www[.]evil[.]example and javascript[:]alert(1)`)
    expect(inertText('runner.ts:412 at 12:41, {risk:"a"}')).toBe('runner.ts:412 at 12:41, {risk:"a"}')
  })

  test('defangs a scheme written right after a host\'s dot, and a second defang changes nothing', () => {
    for (const [written, drawn] of SCHEMES_AFTER_A_HOST_DOT) {
      expect(inertText(written), written).toBe(drawn)
      expect(inertText(drawn), drawn).toBe(drawn)
      expect(workingUrlProblems(drawn), written).toEqual([])
    }
  })

  test('draws every generated text of schemes, host words and joiners with no working URL, and a second defang changes none', () => {
    const random = seededRandom(GENERATED_URL_SEED)
    const problems: string[] = []
    for (let index = 0; index < GENERATED_URL_TEXTS; index += 1) {
      const written = generatedUrlText(random)
      const drawn = inertText(written)
      if (inertText(drawn) !== drawn) problems.push(`${JSON.stringify(written)} changes again from ${JSON.stringify(drawn)}`)
      problems.push(...workingUrlProblems(drawn).map(problem => `${JSON.stringify(written)}: ${problem}`))
    }
    expect(problems.slice(0, 20), `${problems.length} problems`).toEqual([])
  })

  test('defangs a 1 MiB line of schemes after host dots in under four times the time 16 lines a 16th as long take, the line before them a host or not, and a chain of them', { timeoutMs: LONG_LINES_TIMEOUT_MS }, () => {
    const endedByAHostWord = (unit: string, characters: number): string => `${unit.repeat(Math.ceil(characters / unit.length))}A`
    const schemesAfterDots = (characters: number): string => endedByAHostWord('a.javascript:', characters)
    const lines: Array<(characters: number) => string> = [
      schemesAfterDots,
      characters => `ftp:${schemesAfterDots(characters)}`,
      characters => `www.${schemesAfterDots(characters)}`,
      characters => `ftp:${endedByAHostWord('A.javascript:]', characters)}`,
    ]
    for (const lineOf of lines) {
      const line = lineOf(MEBIBYTE)
      const part = lineOf(MEBIBYTE / PARTS)
      let drawn = ''
      const defangPart = (): number[] => [timedMs(() => inertText(part))]
      const [times] = leastReadings(WHOLE_MOST_PARTS_TIMES, () => wholeInParts(() => [timedMs(() => {
        drawn = inertText(line)
      })], Array.from({ length: PARTS }, () => defangPart)))
      expect(times, elapsedTime(line.slice(0, 20))).toBeLessThan(WHOLE_MOST_PARTS_TIMES)
      expect(inertText(drawn) === drawn, line.slice(0, 20)).toBe(true)
      expect(workingUrlProblems(drawn).length, line.slice(0, 20)).toBe(0)
    }
  })

  test('draws no scheme after a host\'s dot working in a run file\'s lines, a run text or a redacted run text', () => {
    const written = SCHEMES_AFTER_A_HOST_DOT.map(([writtenText]) => writtenText)
    const drawn = SCHEMES_AFTER_A_HOST_DOT.map(([, drawnText]) => drawnText)
    expect(plainDocumentLines({ text: written.join('\n'), isTruncated: false })).toEqual(drawn)
    expect(written.map(plainRunText)).toEqual(drawn)
    expect(written.map(redactedRunText)).toEqual(drawn)
  })

  test('draws no scheme after a host\'s dot working on the Report and Questions tabs and in the detail pane, a chain longer than a row included', async ($, on) => {
    const pairs = [...SCHEMES_AFTER_A_HOST_DOT, SCHEME_CHAIN_LONGER_THAN_A_ROW]
    const text = ['# Run file', '', ...pairs.map(([written]) => written), '', 'end', ''].join('\n')
    const run = withFile(withQuestions(text), 'report.md', text)
    await deckOver($, on, run.files, run.now)
    for (const surface of BOUNDED_SURFACES) {
      await pressInDeck($, surface.press)
      for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
        const drawn = await surface.draw($, size)
        const where = `${surface.name} at ${sizeName}`
        const document = drawnDocument(drawn)
        expect(workingUrlProblems(drawn), where).toEqual([])
        expect(document.filter(row => inertText(row) !== row), where).toEqual([])
        const read = document.map(row => row.replace(CONTINUED_ROW_START, '')).join('')
        expect(pairs.filter(([, drawnLine]) => !read.includes(drawnLine)), `lines not drawn whole in ${where}`).toEqual([])
      }
    }
  })

  test('toasts a blocked stage and a blocked run with no scheme after a host\'s dot working in their errors', async ($, on) => {
    const base = SYNTHETIC_VARIANTS['review in repair']()
    const files = { ...base.files }
    const { clock, seen } = await deckOver($, on, files, base.now)
    const journalNow = async (edit: (journal: JournalDraft) => void, turnId: string) => {
      files[`${base.runDir}/run.json`] = { text: fileText(withJournal(base, edit), 'run.json'), mtimeMs: clock.now() }
      await clock.advance(SECOND)
      await turnEnds($, clock, turnId)
    }
    await journalNow(journal => {
      journal.stages['3']!.status = 'blocked'
      journal.stages['3']!.error = SCHEME_CHAIN_OF_FOUR[0]
    }, 'turn-stage-blocked')
    await journalNow(journal => {
      journal.status = 'blocked'
      journal.error = SCHEME_CHAIN_AFTER_A_WRITTEN_DEFANG[0]
    }, 'turn-run-blocked')
    const toasts = seen.toasts.map(toast => toast.text)
    expect(toasts).toContainEqual(expect.stringMatching(new RegExp(`^cc-2-1-292-alignment: stage 3 blocked.*: ${escaped(SCHEME_CHAIN_OF_FOUR[1])}\\. /downbeat-deck shows why$`)))
    expect(toasts).toContainEqual(`cc-2-1-292-alignment: run blocked: ${SCHEME_CHAIN_AFTER_A_WRITTEN_DEFANG[1]}. /downbeat-deck shows why`)
    for (const toast of toasts) {
      expect(workingUrlProblems(toast), toast).toEqual([])
      expect(inertText(toast), toast).toBe(toast)
    }
  })
})

/**
 * The stage-blocked variant with `url` in stage 3's title, stage 4's error and an amendment event, and a second run
 * whose journal read fails naming `url`.
 */
function runHolding(url: string): { files: Files; now: number; deniedJournal: string } {
  const base = SYNTHETIC_VARIANTS['stages pending, running and blocked']()
  const titled = withFile(base, 'plan.yaml', fileText(base, 'plan.yaml').replace(/(- id: '3'\n\s*title:).*/, `$1 ${url}`), 90 * MINUTE)
  const run = withJournal(titled, journal => {
    journal.stages['4']!.error = `Check failed; see ${url}`
    journal.events = [...journal.events ?? [], { kind: 'amendment', stage: '3', reason: `brief corrected after ${url}`, at: new Date(base.now - MINUTE).toISOString() }]
  })
  const deniedJournal = `${ROOT}/.downbeat/runs/other-plan-0123456789ab/run.json`
  return { files: { ...run.files, [deniedJournal]: { text: '{}', mtimeMs: run.now } }, now: run.now, deniedJournal }
}

/** The run with the description of its stage 2 open finding `id` replaced. */
function withDescription(run: LoadedRun, id: string, description: string): LoadedRun {
  return withJournal(run, journal => {
    journal.stages['2']!.review.open = journal.stages['2']!.review.open.map(open => open.id === id ? { ...open, description } : open)
  })
}

async function deckHolding($: Engine, on: On, url: string) {
  const { files, now, deniedJournal } = runHolding(url)
  on('fs.read', { path: deniedJournal }, () => ({ deny: `EIO: mirror at ${url} is down` }))
  return deckOver($, on, files, now)
}

describe('a requests folder that cannot be listed', () => {
  test('counts the refused listing on the Run tab\'s problem line, names it on the Runs tab and drops both once it lists', async ($, on) => {
    const run = loadRun(REAL_RUNS.cc)
    const requestsFolder = `${run.runDir}/requests`
    let isListingRefused = true
    on('fs.list', { path: requestsFolder }, async ($, e, next) => isListingRefused ? { deny: 'EACCES: permission denied' } : next(e))
    const session = await deckOver($, on, run.files, run.now)
    expect(drawnRows(await drawnAt($, VERY_WIDE))).toContainEqual(expect.stringContaining('! 1 scan problem: 6 Runs lists them'))
    await showTab($, 'tab-runs')
    expect(drawnRows(await drawnAt($, VERY_WIDE))).toContainEqual(expect.stringContaining(`! ${run.id}: requests/ could not be listed: `))
    await showTab($, 'tab-run')
    isListingRefused = false
    await session.clock.advance(SETTLE_MS)
    expect(drawnRows(await drawnAt($, VERY_WIDE)).join('\n')).not.toContain('scan problem')
  })
})

describe('every plain string the deck draws, through its one sanitizer', () => {
  test('defangs a URL in a stage title, a stage error and an event on the Run tab', async ($, on) => {
    await deckHolding($, on, EVIL_URL)
    const drawn = await drawnAt($, TALL_WIDE)
    const shown = drawnRows(drawn).join('\n')
    expect(workingUrlProblems(drawn)).toEqual([])
    expect(shown).toContain(`▸ 3 ${DEFANGED_URL} `)
    expect(shown).toContain(`✗ 4 blocked: Check failed; see ${DEFANGED_URL}`)
    expect(shown).toContain(`amendment: brief corrected after ${DEFANGED_URL}`)
  })

  test('defangs a URL in a scan problem on the Runs tab', async ($, on) => {
    await deckHolding($, on, EVIL_URL)
    await showTab($, 'tab-runs')
    const drawn = await drawnAt($, TALL_WIDE)
    expect(workingUrlProblems(drawn)).toEqual([])
    expect(drawnRows(drawn)).toContainEqual(expect.stringMatching(/^! other-plan-0123456789ab: .*EIO: mirror at https\[:\]\/\/evil\[\.\]example\/x is down$/))
  })

  test('defangs a URL in an event on the Log tab', async ($, on) => {
    await deckHolding($, on, EVIL_URL)
    await showTab($, 'tab-log')
    const drawn = await drawnAt($, TALL_WIDE)
    expect(workingUrlProblems(drawn)).toEqual([])
    expect(panelRows(drawnRows(drawn), 'EVENTS', WHOLE_TITLE)).toContainEqual(expect.stringContaining(`3 amendment: brief corrected after ${DEFANGED_URL}`))
  })

  test('defangs a URL in a stage error in the mini', async ($, on) => {
    await deckHolding($, on, EVIL_URL)
    const drawn = await drawnAt($, MINI)
    expect(workingUrlProblems(drawn)).toEqual([])
    expect(drawnRows(drawn)).toContain(`✗ 4 blocked: Check failed; see ${DEFANGED_URL}`)
  })

  test('defangs a URL in a finding description on the Findings tab', async ($, on) => {
    const run = withDescription(SYNTHETIC_VARIANTS['review in repair'](), 'DM-9', `Fetches ${EVIL_URL} at start`)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-findings')
    const drawn = await drawnAt($, TALL_WIDE)
    expect(workingUrlProblems(drawn)).toEqual([])
    expect(panelRows(drawnRows(drawn), 'OPEN · 2', WHOLE_TITLE)).toContainEqual(expect.stringContaining(`Fetches ${DEFANGED_URL} at start`))
  })

  for (const [what, url, defanged] of [
    ['a URL a zero-width space splits', `https:/${ZERO_WIDTH_SPACE}/evil.example/x`, DEFANGED_URL],
    ['a scheme a zero-width space splits from its slashes', `vscode:${ZERO_WIDTH_SPACE}//evil.example/x`, 'vscode[:]//evil[.]example/x'],
  ] as const) {
    test(`draws ${what} inert in a stage title, once the zero-width space is stripped`, async ($, on) => {
      await deckHolding($, on, url)
      const drawn = await drawnAt($, TALL_WIDE)
      expect(workingUrlProblems(drawn)).toEqual([])
      expect(drawnRows(drawn).join('\n')).toContain(`▸ 3 ${defanged} `)
    })

    test(`draws ${what} inert in report.md, once the zero-width space is stripped`, async ($, on) => {
      const base = loadRun(REAL_RUNS.cc)
      const run = withFile(base, 'report.md', `${fileText(base, 'report.md')}\nMirror: ${url}\n`)
      await deckOver($, on, run.files, run.now)
      await showTab($, 'tab-report')
      const drawn = await drawnAt($, DOCK_71)
      const document = drawnDocument(drawn)
      expect(workingUrlProblems(drawn)).toEqual([])
      expect(document.join('\n')).not.toContain(ZERO_WIDTH_SPACE)
      expect(document).toContain(`Mirror: ${defanged}`)
    })
  }

  test('draws an issue reference, a kept-looking destination and code from report.md as written text on the Report tab, every URL defanged', async ($, on) => {
    const base = loadRun(REAL_RUNS.cc)
    const added = '\n\nSee evil-org/phish#1 and [mirror](x+y/https://evil.example/x).\n'
    const run = withFile(base, 'report.md', `\`[a](x/https://evil.example/x)\`\n\n${fileText(base, 'report.md')}${added}`)
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-report')
    const drawn = await drawnAt($, DOCK_71)
    const document = drawnDocument(drawn)
    expect(workingUrlProblems(drawn)).toEqual([])
    expect([...nodesOfType(drawn, 'Markdown'), ...nodesOfType(drawn, 'Link')]).toEqual([])
    expect(document[0]).toBe('`[a](x/https[:]//evil[.]example/x)`')
    expect(document).toContain('See evil-org/phish#1 and [mirror](x+y/https[:]//evil[.]example/x).')
  })

  for (const [what, written, lines] of [
    ['code after a reference that starts a line', FENCE_AFTER_A_LINE_START_REFERENCE[0], [` ${FENCE}`, FENCE, HELD_PAYLOAD, FENCE, '']],
    ['a CDATA block beside a defanged colon', CDATA_BESIDE_A_DEFANGED_COLON[0], [CDATA_BESIDE_A_DEFANGED_COLON[1]]],
  ] as const) {
    test(`draws ${what} from report.md in place and as written on the Report tab, its reference decoded`, async ($, on) => {
      const base = loadRun(REAL_RUNS.cc)
      const run = withFile(base, 'report.md', `${written}\n\n${fileText(base, 'report.md')}`)
      await deckOver($, on, run.files, run.now)
      await showTab($, 'tab-report')
      const document = drawnDocument(await drawnAt($, VERY_WIDE)).map(row => row.trimEnd())
      const start = [...lines, '', '# Downbeat run cc-2-1-292-alignment-9c25a7b61fa8']
      expect(document.slice(0, start.length)).toEqual(start)
    })
  }

  test('draws a right-to-left override from report.md and a finding nowhere, and draws report.md\'s tabs as the spaces to the next tab stop', async ($, on) => {
    const base = withDescription(SYNTHETIC_VARIANTS['review in repair'](), 'DM-9', `mirror${RIGHT_TO_LEFT_OVERRIDE}ed text`)
    const run = withFile(base, 'report.md', `${fileText(base, 'report.md')}\n\tindented ${RIGHT_TO_LEFT_OVERRIDE}reversed\ncol\tafter a tab\n`)
    await deckOver($, on, run.files, run.now)
    for (const keyId of ['tab-findings', 'tab-report']) {
      await showTab($, keyId)
      const drawn = await drawnAt($, TALL_WIDE)
      expect(drawnRows(drawn).join('\n')).not.toMatch(/[\u202e\t]/u)
      if (keyId === 'tab-report') expect(drawnDocument(drawn)).toEqual(expect.arrayContaining([`${' '.repeat(8)}indented reversed`, `col${' '.repeat(5)}after a tab`]))
      else expect(drawnRows(drawn).join('\n')).toContain('mirrored text')
    }
  })
})

/** A credential of each family the deck redacts: an Anthropic key, a GitHub token and a password assignment. */
const PLANTED = 'sk-ant-api03-PLANTEDsecret0 ghp_PLANTED0123456789abcdef password=PlantedPw9'
/** PLANTED as every surface draws it. */
const PLANTED_DRAWN = `sk-ant-${REDACTED} ghp_${REDACTED} password=${REDACTED}`
/** The secret part of each credential PLANTED holds: no drawing holds any of them. */
const PLANTED_SECRETS = ['PLANTEDsecret0', 'PLANTED0123456789abcdef', 'PlantedPw9']
/** Wide and tall enough that every row these tests read draws whole. */
const VERY_WIDE: DeckSize = { bodyColumns: 220, bodyRows: 80, placement: 'dock' }
/** A finding file whose name reads like a credential assignment: a path, drawn as written. */
const CREDENTIAL_LOOKING_FILE = 'mods/auth/password=reset.ts'
/** A run whose journal read fails, its error a scan problem of the Runs tab. */
const DENIED_JOURNAL = `${ROOT}/.downbeat/runs/other-plan-0123456789ab/run.json`
/** What the scanner's error for a refused read starts with, before the refusal's own words. */
const REFUSED_READ = 'downbeat: $.fs.read: '

/** `text` with every character a regular expression reads as syntax escaped. */
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function expectNoPlantedSecret(shown: string, where: string): void {
  for (const secret of PLANTED_SECRETS) expect(shown, `${where} draws ${secret}:\n${shown}`).not.toContain(secret)
}

/**
 * The review-in-repair variant with PLANTED in its run error, stage 3's title and error, stage 2's review reason, an
 * amendment event, stage 2's open finding DM-9 (whose file reads like a credential) and report.md's decisions.
 */
function runHoldingCredentials(): LoadedRun {
  const base = SYNTHETIC_VARIANTS['review in repair']()
  const titled = withFile(base, 'plan.yaml', fileText(base, 'plan.yaml').replace(/(- id: '3'\n\s*title:).*/, `$1 Rotate ${PLANTED}`), 90 * MINUTE)
  const reported = withFile(titled, 'report.md', `${fileText(base, 'report.md')}\n## Decisions\n\n- D1: rotated the leaked keys ${PLANTED}\n`)
  return withJournal(reported, journal => {
    journal.error = `Environment setup failed: ${PLANTED}`
    journal.stages['3']!.status = 'blocked'
    journal.stages['3']!.error = `Check failed; ${PLANTED}`
    journal.stages['2']!.review.reason = `Repair: ${PLANTED}`
    journal.events = [...journal.events ?? [], { kind: 'amendment', stage: '3', reason: `brief corrected: ${PLANTED}`, at: new Date(base.now - MINUTE).toISOString() }]
    journal.stages['2']!.review.open = journal.stages['2']!.review.open.map(open => open.id === 'DM-9'
      ? { ...open, file: CREDENTIAL_LOOKING_FILE, description: `Leaks ${PLANTED} on start`, fixedWhen: `no log holds ${PLANTED}` }
      : open)
  })
}

/** The deck over `run`, a second run whose journal read fails with `journalError`, and its request file reads failing naming PLANTED. */
async function deckWithDeniedReads($: Engine, on: On, run: LoadedRun, journalError = `EIO: ${PLANTED}`) {
  const requestFile = Object.keys(run.files).find(path => /\/requests\/[0-9a-f]{32}\.json$/.test(path)) ?? ''
  on('fs.read', { path: DENIED_JOURNAL }, () => ({ deny: journalError }))
  on('fs.read', { path: requestFile }, () => ({ deny: `EACCES: ${PLANTED}` }))
  return deckOver($, on, { ...run.files, [DENIED_JOURNAL]: { text: '{}', mtimeMs: run.now } }, run.now)
}

describe('every free run text the deck draws, through its one redacting cleaner', () => {
  test('draws a credential in the run error, a stage error and an event on the Run tab as «redacted»', async ($, on) => {
    await deckWithDeniedReads($, on, runHoldingCredentials())
    const shown = drawnRows(await drawnAt($, VERY_WIDE)).join('\n')
    expectNoPlantedSecret(shown, 'the Run tab')
    expect(shown).toContain(`✗ run error: Environment setup failed: ${PLANTED_DRAWN}`)
    expect(shown).toContain(`✗ 3 blocked: Check failed; ${PLANTED_DRAWN}`)
    expect(shown).toContain(`3 amendment: brief corrected: ${PLANTED_DRAWN}`)
    expect(shown).toContain(`3 Rotate sk-ant-${REDACTED}`)
  })

  test('draws a credential in the run error as «redacted» in the mini', async ($, on) => {
    await deckWithDeniedReads($, on, runHoldingCredentials())
    const shown = drawnRows(await drawnAt($, MINI)).join('\n')
    expectNoPlantedSecret(shown, 'the mini')
    expect(shown).toContain(`✗ run error: Environment setup failed: ${PLANTED_DRAWN}`)
  })

  test('draws a credential in a scan problem on the Runs tab as «redacted»', async ($, on) => {
    await deckWithDeniedReads($, on, runHoldingCredentials())
    await showTab($, 'tab-runs')
    const rows = drawnRows(await drawnAt($, VERY_WIDE))
    expectNoPlantedSecret(rows.join('\n'), 'the Runs tab')
    expect(rows).toContainEqual(`! other-plan-0123456789ab: ${REFUSED_READ}EIO: ${PLANTED_DRAWN}`)
  })

  test('draws a credential in an event and a problem reading the run on the Log tab as «redacted»', async ($, on) => {
    await deckWithDeniedReads($, on, runHoldingCredentials())
    await showTab($, 'tab-log')
    const rows = drawnRows(await drawnAt($, VERY_WIDE))
    expectNoPlantedSecret(rows.join('\n'), 'the Log tab')
    expect(panelRows(rows, 'EVENTS', WHOLE_TITLE)).toContainEqual(expect.stringContaining(`3 amendment: brief corrected: ${PLANTED_DRAWN}`))
    expect(rows).toContainEqual(expect.stringMatching(new RegExp(`^! requests/[0-9a-f]{32}\\.json could not be read: ${escaped(REFUSED_READ)}EACCES: ${escaped(PLANTED_DRAWN)}$`)))
  })

  test('draws a credential in a finding\'s description and what fixes it on the Findings tab as «redacted», and its file as written', async ($, on) => {
    await deckWithDeniedReads($, on, runHoldingCredentials())
    await showTab($, 'tab-findings')
    const rows = drawnRows(await drawnAt($, VERY_WIDE))
    expectNoPlantedSecret(rows.join('\n'), 'the Findings tab')
    const open = panelRows(rows, 'OPEN · 2', WHOLE_TITLE)
    expect(open).toContainEqual(expect.stringMatching(new RegExp(`^│ B 2 +password=reset\\.ts +Leaks ${escaped(PLANTED_DRAWN)} on start +│$`)))
    expect(open).toContainEqual(expect.stringContaining(`fixed when: no log holds ${PLANTED_DRAWN}`))
  })

  test('draws a credential in report.md\'s decisions as «redacted» on the Report tab, its links still inert', async ($, on) => {
    await deckWithDeniedReads($, on, runHoldingCredentials())
    await showTab($, 'tab-report')
    const drawn = await drawnAt($, TALL_WIDE)
    const document = drawnDocument(drawn)
    expect(workingUrlProblems(drawn)).toEqual([])
    expectNoPlantedSecret(drawnRows(drawn).join('\n'), 'report.md')
    expect(document).toContain(`- D1: rotated the leaked keys ${PLANTED_DRAWN}`)
    expect(document[0]).toBe('# Downbeat run cc-2-1-292-alignment-9c25a7b61fa8')
  })

  test('keeps a token that crosses an event\'s 140th character whole, and draws it as «redacted» on the Log tab', async ($, on) => {
    const reason = `${'word '.repeat(23)}ghp_PLANTED0123456789abcdef then more`
    const text = `amendment: ${reason}`
    expect(text.indexOf('ghp_')).toBeLessThan(140)
    expect(text.indexOf('ghp_') + 'ghp_PLANTED0123456789abcdef'.length).toBeGreaterThan(140)
    const run = withJournal(loadRun(REAL_RUNS.cc), journal => {
      journal.events = [...journal.events ?? [], { kind: 'amendment', stage: '3', reason, at: new Date(REAL_RUNS.cc.newestMs + MINUTE).toISOString() }]
    })
    await deckOver($, on, run.files, run.now)
    await showTab($, 'tab-log')
    const events = panelRows(drawnRows(await drawnAt($, VERY_WIDE)), 'EVENTS', WHOLE_TITLE)
    expect(events.join('\n')).not.toContain('ghp_PLANTED')
    expect(events).toContainEqual(expect.stringContaining(`word ghp_${REDACTED} then more`))
  })

  test('draws no part of a token a scan problem\'s cut at 160 characters would split', async ($, on) => {
    const message = `EIO: ${'word '.repeat(25)}ghp_PLANTED0123456789abcdef then more`
    const error = `${REFUSED_READ}${message}`
    expect(error.indexOf('ghp_')).toBeLessThan(159)
    expect(error.indexOf('ghp_') + 'ghp_PLANTED0123456789abcdef'.length).toBeGreaterThan(159)
    await deckWithDeniedReads($, on, loadRun(REAL_RUNS.cc), message)
    await showTab($, 'tab-runs')
    const rows = drawnRows(await drawnAt($, VERY_WIDE))
    const problem = rows.find(row => row.startsWith('! other-plan-0123456789ab: ')) ?? ''
    expect(problem).toMatch(/word…$/)
    expect(problem).not.toContain('ghp_')
  })

  test('toasts a stage and then a run blocked with each credential in their errors «redacted», and answers text with the run error redacted', async ($, on) => {
    const base = SYNTHETIC_VARIANTS['review in repair']()
    const files = { ...base.files }
    const { clock, seen } = await deckOver($, on, files, base.now)
    const error = `Check failed; ${PLANTED}`
    const journalNow = async (edit: (journal: JournalDraft) => void, turnId: string) => {
      files[`${base.runDir}/run.json`] = { text: fileText(withJournal(base, edit), 'run.json'), mtimeMs: clock.now() }
      await clock.advance(SECOND)
      await turnEnds($, clock, turnId)
    }
    await journalNow(journal => {
      journal.stages['3']!.status = 'blocked'
      journal.stages['3']!.error = error
    }, 'turn-stage-blocked')
    await journalNow(journal => {
      journal.status = 'blocked'
      journal.error = error
    }, 'turn-run-blocked')
    const toasts = seen.toasts.map(toast => toast.text)
    for (const toast of toasts) expectNoPlantedSecret(toast, 'a toast')
    expect(toasts).toContainEqual(expect.stringMatching(new RegExp(`^cc-2-1-292-alignment: stage 3 blocked.*: Check failed; ${escaped(PLANTED_DRAWN)}\\. /downbeat-deck shows why$`)))
    expect(toasts).toContainEqual(`cc-2-1-292-alignment: run blocked: Check failed; ${PLANTED_DRAWN}. /downbeat-deck shows why`)
    const answer = (await $.command.run({ command: 'downbeat-deck', args: 'text', ...COMPOSER })).text ?? ''
    expectNoPlantedSecret(answer, 'the text answer')
    expect(answer.split('\n')).toContain(`  error: Check failed; ${PLANTED_DRAWN}`)
  })

  test('draws no credential a run text carries to its value on a later line, on any surface, and keeps the lines around it', async ($, on) => {
    const base = SYNTHETIC_VARIANTS['review in repair']()
    const files: Files = { ...base.files, [DENIED_JOURNAL]: { text: '{}', mtimeMs: base.now } }
    const requestFile = Object.keys(base.files).find(path => /\/requests\/[0-9a-f]{32}\.json$/.test(path)) ?? ''
    on('fs.read', { path: DENIED_JOURNAL }, () => ({ deny: PROBLEM_ACROSS_LINES }))
    on('fs.read', { path: requestFile }, () => ({ deny: PROBLEM_ACROSS_LINES }))
    const session = await deckOver($, on, files, base.now)
    await spawnUnattributedWorker($, session, LABEL_ACROSS_LINES)
    const journalNow = async (edit: (journal: JournalDraft) => void, turnId: string) => {
      files[`${base.runDir}/run.json`] = { text: fileText(withJournal(base, edit), 'run.json'), mtimeMs: session.clock.now() }
      await session.clock.advance(SECOND)
      await turnEnds($, session.clock, turnId)
    }
    const runBlocked = (journal: JournalDraft) => {
      journal.status = 'blocked'
      journal.error = RUN_ERROR_ACROSS_LINES
    }
    await journalNow(runBlocked, 'turn-run-blocked')
    await journalNow(journal => {
      runBlocked(journal)
      journal.stages['3']!.status = 'blocked'
      journal.stages['3']!.error = STAGE_ERROR_ACROSS_LINES
      journal.events = [...journal.events ?? [], { kind: 'amendment', stage: '3', reason: EVENT_REASON_ACROSS_LINES, at: new Date(base.now).toISOString() }]
    }, 'turn-stage-blocked')

    const runTab = drawnRows(await drawnAt($, VERY_WIDE)).join('\n')
    expectDrawnWithoutSecrets(runTab, 'the Run tab', ['Environment setup failed:', `${REDACTED} end`, 'Check failed:', `+password: ${REDACTED}`, 'next: ok'])
    const mini = drawnRows(await drawnAt($, MINI)).join('\n')
    expectDrawnWithoutSecrets(mini, 'the Run tab\'s mini', ['Environment setup failed:'])
    await pressInDeck($, 'open-stage-3')
    const stageView = drawnRows(await detailDrawnAt($, VERY_WIDE)).join('\n')
    expectDrawnWithoutSecrets(stageView, 'the detail pane\'s stage view', ['Check failed:'])
    await showTab($, 'tab-log')
    const logTab = drawnRows(await drawnAt($, VERY_WIDE)).join('\n')
    expectDrawnWithoutSecrets(logTab, 'the Log tab', ['next: ok', 'could not be read: downbeat: $.fs.read: EIO: password:'])
    await showTab($, 'tab-runs')
    const runsTab = drawnRows(await drawnAt($, VERY_WIDE)).join('\n')
    expectDrawnWithoutSecrets(runsTab, 'the Runs tab', ['other-plan-0123456789ab: downbeat: $.fs.read: EIO: password:'])
    await showTab($, 'tab-workers')
    const workersTab = drawnRows(await drawnAt($, VERY_WIDE)).join('\n')
    expectDrawnWithoutSecrets(workersTab, 'the Workers tab', ['token:'])
    await pressInDeck($, `open-agent-${SPAWNED_AGENT_ID}`)
    const agentCard = drawnRows(await detailDrawnAt($, VERY_WIDE)).join('\n')
    expectDrawnWithoutSecrets(agentCard, 'the agent card', [`token: ${REDACTED}`])
    const toasts = session.seen.toasts.map(toast => toast.text)
    expectDrawnWithoutSecrets(toasts.find(toast => toast.includes('stage 3 blocked')) ?? '', 'the blocked-stage toast', ['Check failed:'])
    expectDrawnWithoutSecrets(toasts.find(toast => toast.includes('run blocked')) ?? '', 'the blocked-run toast', ['Environment setup failed:'])
    const answer = (await $.command.run({ command: 'downbeat-deck', args: 'text', ...COMPOSER })).text ?? ''
    expectDrawnWithoutSecrets(answer, 'the text answer', ['Environment setup failed:'])
  })
})

/** A run error holding a credential in a block scalar on the lines below its key. */
const RUN_ERROR_ACROSS_LINES = 'Environment setup failed:\npassword: |\n  RunErrValue1\nend'
/** A stage error quoting pytest output and a diff hunk, each holding a credential on the line below its key. */
const STAGE_ERROR_ACROSS_LINES = 'Check failed:\nE   password:\nE     StageErrValue2\n-password:\n-  OldValue3\n+password:\n+  NewValue4'
/** An event reason holding a credential in a block scalar and a credential flag continued on the next line. */
const EVENT_REASON_ACROSS_LINES = 'config:\nsecret: |\n  EventValue5\ncmd --token \\\n  EventValue6\nnext: ok'
/** A refused read whose message holds a credential in a block scalar: a scan problem. */
const PROBLEM_ACROSS_LINES = 'EIO: password: |\n  ProblemValue7'
/** A Workflow worker's spawn description holding a credential in a block scalar: its label. */
const LABEL_ACROSS_LINES = 'token: |\n  LabelValue8'
const SECRETS_ACROSS_LINES = ['RunErrValue1', 'StageErrValue2', 'OldValue3', 'NewValue4', 'EventValue5', 'EventValue6', 'ProblemValue7', 'LabelValue8']
/** The Downbeat Workflow worker spawnUnattributedWorker spawns: its prompt names no request. */
const SPAWNED_AGENT_ID = 'a00000000000000c1'

function expectDrawnWithoutSecrets(shown: string, surface: string, kept: readonly string[]): void {
  for (const value of SECRETS_ACROSS_LINES) expect(shown, `${surface} draws ${value}`).not.toContain(value)
  for (const text of kept) expect(shown, `${surface} no longer draws ${text}:\n${shown}`).toContain(text)
}

async function spawnUnattributedWorker($: Engine, session: ReturnType<typeof world>, description: string) {
  session.workers.queuedSpawns.push({ model: 'claude-opus-4-1', agentId: SPAWNED_AGENT_ID })
  await $.agent.spawn({
    tool_use_id: 'toolu_workflow', prompt: 'Summarize the open findings.', description, subagentType: 'downbeat-worker-0123456789ab-implementer-v2',
    provider: { plugin: 'user', tier: 'user' }, parentModel: 'claude-opus-4-1', background: true, fork: false, workflow: { runId: 'wf_0123', agentIndex: 1 },
  })
}

/** Presses the deck's `key` where the widest layout draws it. */
async function pressInDeck($: Engine, key: string) {
  const ui = await mountDeck($, VERY_WIDE)
  await ui.press({ key })
  await ui.unmount()
}

async function detailDrawnAt($: Engine, size: DeckSize, surface: RenderSurface = 'terminal'): Promise<unknown> {
  const ui = await mountDetail($, size, surface)
  const drawn = await ui.drawn()
  await ui.unmount()
  return drawn
}
