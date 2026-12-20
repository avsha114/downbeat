// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The band above the prompt and the prompt hint:
// the run row at the measured widths over the real runs and the states that need the person, the order it drops its
// parts in, what it yields to, its `d` Button and the band's key table, the hint's next command, the status line's
// handoff to the row, and the redraws the row and the hint add.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderElement } from 'claude-code'
import type { DownbeatProgressRun, DownbeatProgressSnapshot } from '../progress/types.ts'
import { Scanner } from '../progress/scan.ts'
import { shownRuns } from '../progress/summary.ts'
import { HOME, NOW, ROOT, SID, isoTime, memoryFiles, start, turnEnds, world, type Files, type WorldOptions } from './kit/world.ts'
import { finding, loadRun, REAL_RUNS, SYNTHETIC_VARIANTS, type FindingDraft, type LoadedRun } from './kit/fixtures.ts'
import {
  BAND_COLUMNS, ENGINE_BAND, bandProblems, dataCharactersOf, drawnRows, engineBeneath, expectBeneath, hintProps, keyTableProblems, mountBand, mountDeck,
  mountHint, DECK_SIZES,
} from './kit/render.ts'
import { BAND_KEYS, DECK_KEYS, siteKeyEntry } from '../deck/keys.ts'
import { displayWidth } from '../deck/layout.ts'
import { BAND_LEAST_COLUMNS, bandLine, nextActionTail } from '../deck/band.tsx'

const SECOND = 1_000
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const RUN_ID = 'demo-plan-0123456789ab'
const OTHER_RUN_ID = 'other-plan-ba9876543210'
const RUN_DIR = `${ROOT}/.downbeat/runs/${RUN_ID}`
const LONG_STAGE = 'stage-fourteen'
const BINDING = `${HOME}/.claude/downbeat/sessions/${SID}.run.json`
const DEV_CLAIM = `${HOME}/.claude/downbeat-deck/downbeat-dev.json`
const FINALIZE_TAIL = `downbeat: demo-plan awaits merge · /downbeat:finalize-plan ${RUN_ID}`
const RESUME_COMMAND = `/downbeat:orchestrate --resume .downbeat/runs/${RUN_ID}`
const COMPOSER = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } }
const WIDTHS = Object.values(BAND_COLUMNS)
const BUTTON = 'd: deck'
const WORDMARK = '▪ downbeat'

type StageStatus = 'pending' | 'running' | 'passed' | 'merged' | 'blocked'
type StageSpec = {
  id: string
  status: StageStatus
  dependsOn?: string[]
  review?: 'review' | 'repair' | 'passed' | 'blocked'
  rounds?: number
  open?: FindingDraft[]
}
type WorkerSpec = { stage: string; role: string; state: 'running' | 'stopped'; digit: string }
type RunSpec = { id: string; status: string; stages: StageSpec[]; workers?: WorkerSpec[]; writtenAgoMs?: number }

const planText = (spec: RunSpec): string => [
  'downbeat: 2', `name: ${spec.id.replace(/-[0-9a-f]{12}$/, '')}`, 'stages:',
  ...spec.stages.flatMap(stage => [
    `  - id: '${stage.id}'`, `    title: Stage ${stage.id}`, `    dependsOn: [${(stage.dependsOn ?? []).map(id => `'${id}'`).join(', ')}]`, `    files: [${stage.id}.ts]`,
  ]),
  '',
].join('\n')

function stageEntry(spec: RunSpec, stage: StageSpec): unknown {
  const worker = spec.workers?.find(candidate => candidate.stage === stage.id)
  return {
    worktree: `${ROOT}/.worktrees/downbeat/${spec.id}/stage-${stage.id}`, branch: `downbeat/${spec.id}-${stage.id}`, base: '0'.repeat(40),
    status: stage.status, implementationDone: stage.status !== 'running', checksPassed: stage.status !== 'running',
    ...(worker ? { requestId: worker.digit.repeat(32) } : {}),
    review: { rounds: stage.rounds ?? 0, open: stage.open ?? [], notes: [], reviewers: ['correctness'], status: stage.review ?? 'review', reason: '' },
  }
}

function journalText(spec: RunSpec): string {
  return JSON.stringify({
    version: 2, storage: 'runs', id: spec.id, repository: ROOT, planPath: `${ROOT}/plan.yaml`, planHash: 'h1', parentBranch: 'main',
    parentHead: '0'.repeat(40), branch: `downbeat/${spec.id}`, worktree: `${ROOT}/.worktrees/downbeat/${spec.id}/plan`,
    status: spec.status, numberedStages: false, concurrency: 3,
    active: Object.fromEntries((spec.workers ?? []).map(worker => [worker.stage, worker.role])),
    stages: Object.fromEntries(spec.stages.map(stage => [stage.id, stageEntry(spec, stage)])),
    receipts: [],
  })
}

/** The run's plan, journal, report and worker requests, its journal written `writtenAgoMs` before `now`. */
function runFiles(spec: RunSpec, now = NOW): Files {
  const runDir = `${ROOT}/.downbeat/runs/${spec.id}`
  const written = now - (spec.writtenAgoMs ?? 30 * SECOND)
  const files: Files = {
    [`${runDir}/plan.yaml`]: { text: planText(spec), mtimeMs: written - HOUR },
    [`${runDir}/run.json`]: { text: journalText(spec), mtimeMs: written },
    [`${runDir}/report.md`]: { text: '# Downbeat run\n', mtimeMs: written },
  }
  for (const worker of spec.workers ?? []) {
    const request = `${runDir}/requests/${worker.digit.repeat(32)}.json`
    files[request] = { text: JSON.stringify({ id: worker.digit.repeat(32), dispatch: { role: worker.role, controller: { runDir, stage: worker.stage, round: 0, generation: 0 }, prompt: `ROLE: ${worker.role}` } }), mtimeMs: now - 3 * MINUTE }
    files[`${request}.started`] = { text: String(now - 2 * MINUTE), mtimeMs: now - 2 * MINUTE }
    if (worker.state === 'stopped') files[`${request}.ended`] = { text: JSON.stringify({ pid: 4242, completed: false }), mtimeMs: now - MINUTE }
  }
  return files
}

const checkout = (now = NOW): Files => ({ [`${ROOT}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: now - HOUR } })

/** The session's binding to `runDir`, as downbeat.ts writes it. */
const binding = (runDir = RUN_DIR): Files => ({ [BINDING]: { text: JSON.stringify({ runDir, pluginRoot: '/install/downbeat', at: isoTime(NOW - HOUR) }), mtimeMs: NOW - HOUR } })

/** A live run with three stages under way, a worker stopped without a result, a blocker and two majors open. */
const NEEDS_PERSON: RunSpec = {
  id: RUN_ID,
  status: 'running',
  stages: [
    { id: '1', status: 'merged', review: 'passed' },
    { id: '2', status: 'running', dependsOn: ['1'], review: 'review', rounds: 1, open: [finding('C-1', 'major'), finding('C-2', 'major')] },
    { id: '3', status: 'running', dependsOn: ['1'] },
    { id: '4', status: 'running', dependsOn: ['1'], review: 'repair', rounds: 2, open: [finding('S-1', 'blocker')] },
    { id: '5', status: 'pending', dependsOn: ['2', '3', '4'] },
  ],
  workers: [
    { stage: '2', role: 'correctness', state: 'stopped', digit: 'a' },
    { stage: '3', role: 'implementer', state: 'running', digit: 'b' },
    { stage: '4', role: 'implementer', state: 'running', digit: 'c' },
  ],
}

/** A second run, quiet for an hour with nothing in flight, so the status line and the band count it. */
const QUIET_OTHER: RunSpec = { id: OTHER_RUN_ID, status: 'running', stages: [{ id: '1', status: 'running' }], writtenAgoMs: HOUR }

const AWAITING_MERGE: RunSpec = { id: RUN_ID, status: 'awaiting-merge', stages: [{ id: '1', status: 'passed', review: 'passed' }, { id: '2', status: 'passed', review: 'passed', dependsOn: ['1'] }] }

const LONG_STAGE_BLOCKED: RunSpec = {
  id: RUN_ID,
  status: 'blocked',
  stages: [{ id: LONG_STAGE, status: 'blocked', review: 'blocked', rounds: 1 }, { id: '2', status: 'pending', dependsOn: [LONG_STAGE] }],
}

const BLOCKED: RunSpec = { id: RUN_ID, status: 'blocked', stages: [{ id: '1', status: 'passed', review: 'passed' }, { id: '2', status: 'blocked', review: 'blocked', rounds: 1, dependsOn: ['1'] }] }

/** A blocked run whose other stage still has its implementer running, so the scanner keeps it live. */
const BLOCKED_WITH_WORKER_RUNNING: RunSpec = {
  id: RUN_ID,
  status: 'blocked',
  stages: [
    { id: '1', status: 'passed', review: 'passed' },
    { id: '2', status: 'blocked', review: 'blocked', rounds: 1, dependsOn: ['1'] },
    { id: '3', status: 'running', dependsOn: ['1'] },
  ],
  workers: [{ stage: '3', role: 'implementer', state: 'running', digit: 'b' }],
}

const RUNNING: RunSpec = { id: RUN_ID, status: 'running', stages: [{ id: '1', status: 'running' }], workers: [{ stage: '1', role: 'implementer', state: 'running', digit: 'a' }] }

type Scenario = { files: Files; now: number; marker: string | undefined }

const fixtureScenario = (run: LoadedRun, marker: string | undefined): Scenario => ({ files: run.files, now: run.now, marker })

const SCENARIOS: Record<string, () => Scenario> = {
  'the cc-alignment run': () => fixtureScenario(loadRun(REAL_RUNS.cc), undefined),
  'the cc-alignment run blocked at stage 2': () => fixtureScenario(SYNTHETIC_VARIANTS['run blocked'](), '✗ blocked 2'),
  'a run with a stopped worker, open majors and a second shown run': () => ({
    files: { ...checkout(), ...runFiles(NEEDS_PERSON), ...runFiles(QUIET_OTHER) }, now: NOW, marker: '! reconcile 2',
  }),
  'a run awaiting merge': () => ({ files: { ...checkout(), ...runFiles(AWAITING_MERGE) }, now: NOW, marker: '◆ awaiting merge' }),
  'a run blocked at a stage whose id is 14 characters': () => ({ files: { ...checkout(), ...runFiles(LONG_STAGE_BLOCKED) }, now: NOW, marker: '✗ blocked sta…en' }),
}

/** The session over `files` at `now`, the engine and any plugin loaded after this one answering beneath it. */
async function sessionOver($: Engine, on: On, files: Files, now = NOW, options: WorldOptions & { beneath?: RenderElement; isInteractive?: boolean } = {}) {
  const hints = engineBeneath(on, options.beneath)
  const started = world(on, files, options)
  await started.clock.set(now)
  await start($, started.clock, options.isInteractive ?? true)
  return { ...started, hints }
}

const bandRows = async ($: Engine, bodyColumns: number, options: { hasSurvey?: boolean } = {}) => {
  const ui = await mountBand($, { bodyColumns, ...options })
  return { ui, drawn: await ui.drawn() }
}

/** The snapshot the scanner builds of `files` at `now`, `bound` the run the session is bound to. */
function snapshotOf(files: Files, now = NOW, bound?: string): Promise<DownbeatProgressSnapshot> {
  return new Scanner(memoryFiles(files)).scan(ROOT, now, true, false, bound)
}

describe('band row', () => {
  for (const [name, scenarioOf] of Object.entries(SCENARIOS)) {
    test(`fits ${name} at every measured width with the wordmark, its marker and the deck Button, and yields below 41`, async ($, on) => {
      const scenario = scenarioOf()
      await sessionOver($, on, scenario.files, scenario.now)
      const dataCharacters = dataCharactersOf(Object.values(scenario.files).map(file => file.text))
      for (const bodyColumns of WIDTHS) {
        const { drawn } = await bandRows($, bodyColumns)
        const rows = drawnRows(drawn)
        const [row = ''] = rows
        expect(bandProblems(drawn, bodyColumns, dataCharacters), `at ${bodyColumns}`).toEqual([])
        expect(rows, `at ${bodyColumns}`).toHaveLength(1)
        expect(row.startsWith(`${WORDMARK} `), row).toBe(true)
        expect(row.endsWith(` ${BUTTON}`), row).toBe(true)
        expect(displayWidth(row), row).toBe(bodyColumns)
        if (scenario.marker) expect(row, `at ${bodyColumns}`).toContain(` ${scenario.marker} `)
      }
      expectBeneath((await bandRows($, BAND_LEAST_COLUMNS - 1)).drawn, ENGINE_BAND)
    })
  }

  test('names each running stage\'s phase and round, the live workers, the open findings and the other shown run at full width', async ($, on) => {
    await sessionOver($, on, { ...checkout(), ...runFiles(NEEDS_PERSON), ...runFiles(QUIET_OTHER) })
    const [row] = drawnRows((await bandRows($, BAND_COLUMNS['fullscreen 130, no pane'])).drawn)
    expect(row).toMatch(/^▪ downbeat {2}demo-plan {2}W2\/4 {2}2 review r1 · 3 implement · 4 repair r2 · 2 live · B1 M2 {2}! reconcile 2 {2}\+1 +d: deck$/)
  })

  test('draws the blockers in the blocker colour, the majors in the warning colour and each marker with its glyph and word', async ($, on) => {
    await sessionOver($, on, { ...checkout(), ...runFiles(NEEDS_PERSON) })
    const { ui } = await bandRows($, BAND_COLUMNS['fullscreen 130, no pane'])
    expect((await ui.find({ type: 'Text', text: 'B1' }))?.props.color).toBe('error')
    expect((await ui.find({ type: 'Text', text: 'M2' }))?.props.color).toBe('warning')
    expect((await ui.find({ type: 'Text', text: '! reconcile 2' }))?.props.color).toBe('warning')
  })

  test('drops the other runs, the findings, the live count, the later phases, the wave and the first phase in that order, then clips the plan name', async () => {
    const snapshot = await snapshotOf({ ...checkout(), ...runFiles(NEEDS_PERSON), ...runFiles(QUIET_OTHER) })
    const runs = shownRuns(snapshot, NOW)
    const segments: Array<[string, RegExp]> = [
      ['the other runs', /\+1 /], ['the findings', /B1|M2/], ['the live count', /2 live/], ['the later phases', /3 implement|4 repair r2/], ['the wave', /W2\/4/], ['the first phase', /2 review r1/],
    ]
    const dropped: string[] = []
    for (let bodyColumns = BAND_COLUMNS['fullscreen 130, no pane']; bodyColumns >= BAND_LEAST_COLUMNS; bodyColumns--) {
      const row = rowText(bandLine(runs, bodyColumns, () => undefined))
      const present = segments.map(([, pattern]) => pattern.test(row))
      const firstKept = present.indexOf(true)
      expect(present.slice(firstKept < 0 ? present.length : firstKept).every(Boolean), `at ${bodyColumns}: ${row}`).toBe(true)
      for (const [index, [segment]] of segments.entries()) if (!present[index] && !dropped.includes(segment)) dropped.push(segment)
      expect(row.includes(' demo-plan ') || present.every(isPresent => !isPresent), `at ${bodyColumns}: ${row}`).toBe(true)
      expect(row, `at ${bodyColumns}`).toMatch(/^▪ downbeat .* ! reconcile 2( +\+1)? +d: deck$/)
      expect(displayWidth(row)).toBe(bodyColumns)
    }
    expect(dropped).toEqual(segments.map(([segment]) => segment))
    expect(rowText(bandLine(runs, BAND_LEAST_COLUMNS, () => undefined))).toBe('▪ downbeat demo…lan ! reconcile 2 d: deck')
    expect(bandLine(runs, BAND_LEAST_COLUMNS - 1, () => undefined)).toBeUndefined()
  })

  test('keeps a 64-character plan name and stage id within 41 columns, the name no shorter than five', () => {
    const longName = 'p'.repeat(64)
    const runs = [run({ plan: longName, status: 'blocked', liveness: 'blocked', stages: [stage('s'.repeat(64), 'blocked')] })]
    const row = rowText(bandLine(runs, BAND_LEAST_COLUMNS, () => undefined))
    expect(row).toBe('▪ downbeat pp…pp ✗ blocked sss…ss d: deck')
    expect(displayWidth(row)).toBe(BAND_LEAST_COLUMNS)
  })

  test('marks a run blocked with no stage blocked, and awaiting merge in exactly 16 columns', () => {
    const blocked = rowText(bandLine([run({ status: 'blocked', liveness: 'blocked' })], 80, () => undefined))
    expect(blocked).toMatch(/ {2}✗ blocked +d: deck$/)
    const awaiting = rowText(bandLine([run({ status: 'awaiting-merge', liveness: 'awaiting-merge' })], 80, () => undefined))
    expect(awaiting).toMatch(/ {2}◆ awaiting merge +d: deck$/)
    expect(displayWidth('◆ awaiting merge')).toBe(16)
  })

  test('draws run data without its control, bidi and zero-width characters or a working URL', async () => {
    const runs = [run({ plan: 'evil\u202e-https://x.example/\u200bplan', stages: [{ ...stage('s\u00072', 'blocked') }], status: 'blocked', liveness: 'blocked' })]
    const row = rowText(bandLine(runs, 125, () => undefined))
    expect(row).not.toMatch(/[\u0000-\u001f\u202e\u200b]/)
    expect(row).not.toContain('https://')
    expect(row).toContain('✗ blocked s2')
  })

  test('yields to a survey and draws whatever the hooks beneath drew unchanged', async ($, on) => {
    const beneath: RenderElement = { type: 'Box', props: { flexDirection: 'row' }, children: [{ type: 'Text', props: {}, children: ['another plugin\'s band row'] }] }
    await sessionOver($, on, { ...checkout(), ...runFiles(NEEDS_PERSON) }, NOW, { beneath })
    expectBeneath((await bandRows($, 125, { hasSurvey: true })).drawn, beneath)
    const { drawn } = await bandRows($, 125)
    expect(drawnRows(drawn)).toEqual([expect.stringMatching(/^▪ downbeat .* d: deck$/), 'another plugin\'s band row'])
    expectBeneath((drawn.type === 'Box' ? drawn.children : [])?.[1], beneath)
  })

  test('yields while no run is shown', async ($, on) => {
    const old = NOW - 10 * 86_400_000
    await sessionOver($, on, { ...checkout(), ...runFiles({ ...AWAITING_MERGE, status: 'merged' }, old) })
    expectBeneath((await bandRows($, 125)).drawn, ENGINE_BAND)
  })

  test('yields for an install that loses the election to downbeat-dev', async ($, on) => {
    const claim = JSON.stringify({ schema: 1, sessions: { [SID]: { at: isoTime(NOW) } } })
    await sessionOver($, on, { ...checkout(), ...runFiles(NEEDS_PERSON), [DEV_CLAIM]: { text: claim, mtimeMs: NOW } }, NOW, { listed: [{ name: 'downbeat-deck', plugin: 'downbeat-dev' }] })
    expectBeneath((await bandRows($, 125)).drawn, ENGINE_BAND)
  })

  test('yields with the deck off', { options: { deck: 'off' } }, async ($, on) => {
    await sessionOver($, on, { ...checkout(), ...runFiles(NEEDS_PERSON) })
    expectBeneath((await bandRows($, 125)).drawn, ENGINE_BAND)
  })

  test('yields in a headless session, where nothing was scanned', async ($, on) => {
    await sessionOver($, on, { ...checkout(), ...runFiles(NEEDS_PERSON) }, NOW, { isInteractive: false })
    expectBeneath((await bandRows($, 125)).drawn, ENGINE_BAND)
  })
})

describe('band Button', () => {
  test('opens the deck with the keyboard as /downbeat-deck does and loads the focused run\'s detail', async ($, on) => {
    const { seen } = await sessionOver($, on, { ...checkout(), ...runFiles(NEEDS_PERSON) })
    const { ui } = await bandRows($, 125)
    expect(seen.reads).not.toContain(`${RUN_DIR}/report.md`)
    await ui.press({ key: 'open-deck' })
    expect(seen.openRequests).toEqual([{ id: 'downbeat-deck', title: 'Downbeat', focus: true }])
    expect(seen.opened).toEqual(['downbeat-deck'])
    expect(seen.reads).toContain(`${RUN_DIR}/report.md`)
    await $.command.run({ command: 'downbeat-deck', args: '', ...COMPOSER })
    expect(seen.openRequests.at(-1)).toEqual(seen.openRequests[0])
  })

  test('logs a refused open and draws on', async ($, on) => {
    const { seen } = await sessionOver($, on, { ...checkout(), ...runFiles(NEEDS_PERSON) }, NOW, { openDenied: 'no room for a pane' })
    const { ui } = await bandRows($, 125)
    await ui.press({ key: 'open-deck' })
    expect(seen.logs).toContainEqual(expect.stringMatching(/^band deck open failed: .*no room for a pane/))
    expect(drawnRows(await ui.drawn())).toEqual([expect.stringMatching(/ d: deck$/)])
  })

  test('takes letters only from its own table, every hotkey once, no id shared with the deck\'s table', () => {
    expect(keyTableProblems(BAND_KEYS)).toEqual([])
    expect(BAND_KEYS.every(entry => /^[a-z]$/.test(entry.hotkey) && entry.scope === 'band')).toBe(true)
    const deckIds = new Set<string>(DECK_KEYS.map(entry => entry.id))
    expect(BAND_KEYS.filter(entry => deckIds.has(entry.id))).toEqual([])
    expect(siteKeyEntry('open-deck')).toMatchObject({ hotkey: 'd', label: 'deck', owner: 'plan 2', availability: 'active' })
    expect(siteKeyEntry('dormant')).toMatchObject({ hotkey: 'd', label: 'Dormant' })
  })

  test('leaves the deck pane\'s own d toggling dormant runs', async ($, on) => {
    await sessionOver($, on, { ...checkout(), ...runFiles(NEEDS_PERSON) })
    await $.command.run({ command: 'downbeat-deck', args: '', ...COMPOSER })
    const deck = await mountDeck($, DECK_SIZES['dock 71'])
    expect((await deck.find({ key: 'dormant' }))?.props).toMatchObject({ hotkey: 'd', label: 'Dormant' })
    await deck.press({ key: 'dormant' })
    expect((await deck.find({ key: 'dormant' }))?.props).toMatchObject({ hotkey: 'd', label: 'Hide dormant' })
  })
})

describe('prompt hint', () => {
  test('adds /finalize-plan for the run awaiting merge, the engine\'s line left as it is', async ($, on) => {
    const { hints } = await sessionOver($, on, { ...checkout(), ...runFiles(AWAITING_MERGE) })
    await mountHint($, { isDraft: true })
    expect(hints.at(-1)).toEqual({ ...hintProps({ isDraft: true }), tail: FINALIZE_TAIL })
  })

  test('adds the resume command for the bound run blocked with no worker running', async ($, on) => {
    const { hints } = await sessionOver($, on, { ...checkout(), ...binding(), ...runFiles(BLOCKED) })
    await mountHint($)
    expect(hints.at(-1)).toEqual({ ...hintProps(), tail: `downbeat: demo-plan blocked · ${RESUME_COMMAND}` })
  })

  test('adds the resume command for the bound run gone quiet with no worker running', async ($, on) => {
    const { hints } = await sessionOver($, on, { ...checkout(), ...binding(), ...runFiles({ ...RUNNING, workers: [], writtenAgoMs: HOUR }) })
    await mountHint($)
    expect(hints.at(-1)?.tail).toBe(`downbeat: demo-plan paused · ${RESUME_COMMAND}`)
  })

  test('adds nothing while a turn runs', async ($, on) => {
    const { hints } = await sessionOver($, on, { ...checkout(), ...binding(), ...runFiles(BLOCKED) })
    await mountHint($, { isWorking: true })
    expect(hints.at(-1)).toEqual(hintProps({ isWorking: true }))
  })

  test('adds nothing for the bound run while its worker runs', async ($, on) => {
    const { hints } = await sessionOver($, on, { ...checkout(), ...binding(), ...runFiles(RUNNING) })
    await mountHint($)
    expect(hints.at(-1)).toEqual(hintProps())
  })

  test('adds nothing for the bound run blocked while another stage\'s worker runs', async ($, on) => {
    const files = { ...checkout(), ...binding(), ...runFiles(BLOCKED_WITH_WORKER_RUNNING) }
    const [scanned] = (await snapshotOf(files, NOW, RUN_DIR)).runs
    expect(scanned).toMatchObject({ status: 'blocked', liveness: 'live', isBound: true })
    expect(scanned?.claims.map(claim => [claim.kind, claim.state])).toEqual([['dispatch', 'running']])
    const { hints } = await sessionOver($, on, files)
    await mountHint($)
    expect(hints.at(-1)?.tail, `unexpected resume tail for a blocked run with a worker running: ${hints.at(-1)?.tail}`).toBeUndefined()
    expect(hints.at(-1)).toEqual(hintProps())
  })

  test('adds nothing with the deck off', { options: { deck: 'off' } }, async ($, on) => {
    const { hints } = await sessionOver($, on, { ...checkout(), ...runFiles(AWAITING_MERGE) })
    await mountHint($)
    expect(hints.at(-1)).toEqual(hintProps())
  })

  test('keeps the resume tail of a bound run blocked longer than the status line lists it', () => {
    const snapshot = snapshotWith([run({ status: 'blocked', liveness: 'blocked', isBound: true, lastActivityMs: NOW - 7 * HOUR })])
    expect(shownRuns(snapshot, NOW)).toEqual([])
    expect(nextActionTail(snapshot, NOW, TAIL_CONTEXT)).toBe(`downbeat: demo-plan blocked · ${RESUME_COMMAND}`)
  })

  test('prefers the lead run awaiting merge over the bound run, and offers nothing a fill would refuse', () => {
    const awaiting = run({ id: OTHER_RUN_ID, plan: 'other-plan', runDir: `${ROOT}/.downbeat/runs/${OTHER_RUN_ID}`, status: 'awaiting-merge', liveness: 'awaiting-merge' })
    const bound = run({ status: 'blocked', liveness: 'blocked', isBound: true })
    expect(nextActionTail(snapshotWith([awaiting, bound]), NOW, TAIL_CONTEXT)).toBe(`downbeat: other-plan awaits merge · /downbeat:finalize-plan ${OTHER_RUN_ID}`)
    expect(nextActionTail(snapshotWith([run({ status: 'blocked', liveness: 'blocked', isBound: true, runDir: `${ROOT}/runs with space/x` })]), NOW, TAIL_CONTEXT)).toBeUndefined()
    expect(nextActionTail(snapshotWith([run({ status: 'blocked', liveness: 'blocked' })]), NOW, TAIL_CONTEXT)).toBeUndefined()
  })
})

describe('status line handoff', () => {
  const RESUME_FAILED = 'checkpoint resume failed; type continue'
  const REQUEST = `${HOME}/.claude/downbeat/sessions/${SID}.compact.json`
  const RUN_LINE = /^downbeat demo-plan: /
  const compactRequest = (requestedAt: number) => JSON.stringify({
    protocol: 1, plugin: 'downbeat', runDir: RUN_DIR, pluginRoot: '/install/downbeat', requestedAt: new Date(requestedAt).toISOString(),
    minParentTokens: 350_000, instructions: 'Run state is authoritative.', resumePrompt: `Resume orchestrate at ${RUN_DIR}.`,
  })

  test('clears the run line at the next scan after the band draws, and a checkpoint notice still shows', async ($, on) => {
    const files = { ...checkout(), ...runFiles(RUNNING) }
    on('turn.start', ($, e) => ({ turnId: e.turnId }))
    on('prompt.submit', () => ({ drop: 'a hook refused it' }))
    const { seen, clock } = await sessionOver($, on, files)
    expect(seen.statuses.at(-1)).toMatch(RUN_LINE)
    await bandRows($, 125)
    await clock.advance(SECOND)
    await turnEnds($, clock, 'turn-0')
    expect(seen.statuses.at(-1)).toBeUndefined()
    await $.turn.start({ text: 'continue the run', turnId: 'turn-1' })
    files[REQUEST] = { text: compactRequest(clock.now() + 1_000), mtimeMs: clock.now() }
    await clock.advance(5_000)
    await $.turn.complete({ answer: 'Checkpoint requested.', durationMs: 5_000, isAborted: false, turnId: 'turn-1', reason: 'answer' })
    await clock.advance(1_000)
    expect(seen.statuses.at(-1)).toBe(RESUME_FAILED)
    await clock.advance(3 * MINUTE)
    expect(seen.statuses.at(-1)).toBe(RESUME_FAILED)
    await $.turn.start({ text: 'continue', turnId: 'turn-2' })
    expect(seen.statuses.at(-1)).toBeUndefined()
    expect(seen.statuses.filter(status => status !== undefined && RUN_LINE.test(status))).toHaveLength(1)
  })

  test('keeps the run line while the band yields', async ($, on) => {
    const { seen, clock } = await sessionOver($, on, { ...checkout(), ...runFiles(RUNNING) })
    await bandRows($, BAND_LEAST_COLUMNS - 1)
    await bandRows($, 125, { hasSurvey: true })
    await turnEnds($, clock, 'turn-0')
    await clock.advance(MINUTE)
    expect(seen.statuses.at(-1)).toMatch(RUN_LINE)
  })

  test('keeps the run line with the deck off', { options: { deck: 'off' } }, async ($, on) => {
    const { seen, clock } = await sessionOver($, on, { ...checkout(), ...runFiles(RUNNING) })
    await bandRows($, 125)
    await turnEnds($, clock, 'turn-0')
    await clock.advance(MINUTE)
    expect(seen.statuses.at(-1)).toMatch(RUN_LINE)
  })
})

describe('band redraws', () => {
  /** A session with the band and the hint drawn on the terminal; counts every redraw from then on. */
  async function drawnBand($: Engine, on: On, files: Files) {
    const redraws = { count: 0 }
    on('ui.invalidate', ($, e, next) => (redraws.count += 1, next(e)))
    const session = await sessionOver($, on, files)
    const band = await mountBand($, { bodyColumns: 125 })
    await mountHint($)
    redraws.count = 0
    return { ...session, redraws, band }
  }

  test('does not redraw over ten minutes of rescans of an unchanged run', async ($, on) => {
    const { clock, redraws } = await drawnBand($, on, { ...checkout(), ...binding(), ...runFiles(NEEDS_PERSON), ...runFiles(QUIET_OTHER) })
    for (let turn = 0; turn < 24; turn++) {
      await clock.advance(25 * SECOND)
      await turnEnds($, clock, `turn-${turn}`)
    }
    expect(redraws.count).toBe(0)
  })

  test('redraws once for a stage status change, the row then naming it', async ($, on) => {
    const files = { ...checkout(), ...runFiles(NEEDS_PERSON) }
    const { clock, redraws, band } = await drawnBand($, on, files)
    await clock.advance(20 * SECOND)
    files[`${RUN_DIR}/run.json`] = { text: journalText({ ...NEEDS_PERSON, stages: NEEDS_PERSON.stages.map(entry => entry.id === '3' ? { ...entry, status: 'blocked', review: 'blocked' } : entry) }), mtimeMs: clock.now() }
    await clock.advance(SECOND)
    await turnEnds($, clock, 'turn-1')
    expect(redraws.count).toBe(1)
    expect(drawnRows(await band.drawn())[0]).toContain(' ✗ blocked 3 ')
    await clock.advance(MINUTE)
    expect(redraws.count).toBe(1)
  })

  test('redraws once when the run comes to await merge, the hint then naming /finalize-plan', async ($, on) => {
    const files = { ...checkout(), ...runFiles(RUNNING) }
    const { clock, redraws, hints } = await drawnBand($, on, files)
    expect(hints.at(-1)?.tail).toBeUndefined()
    await clock.advance(20 * SECOND)
    files[`${RUN_DIR}/run.json`] = { text: journalText({ ...AWAITING_MERGE, workers: [] }), mtimeMs: clock.now() }
    await clock.advance(SECOND)
    await turnEnds($, clock, 'turn-1')
    expect(redraws.count).toBe(1)
    expect(hints.at(-1)?.tail).toBe(FINALIZE_TAIL)
  })

  test('redraws the pane and the band at most once for changes inside one second', async ($, on) => {
    const files = { ...checkout(), ...runFiles(NEEDS_PERSON) }
    const { clock, redraws, band } = await drawnBand($, on, files)
    await $.command.run({ command: 'downbeat-deck', args: '', ...COMPOSER })
    const deck = await mountDeck($, DECK_SIZES['dock 71'])
    await clock.advance(2 * SECOND)
    const before = redraws.count
    for (const rounds of [3, 4, 5, 6]) {
      files[`${RUN_DIR}/run.json`] = { text: journalText({ ...NEEDS_PERSON, stages: NEEDS_PERSON.stages.map(entry => entry.id === '2' ? { ...entry, rounds } : entry) }), mtimeMs: clock.now() }
      await deck.press({ key: 'refresh' })
      await clock.advance(200)
    }
    expect(redraws.count - before).toBeLessThanOrEqual(1)
    await clock.advance(SECOND)
    expect(redraws.count - before).toBeLessThanOrEqual(2)
    expect(drawnRows(await band.drawn())[0]).toContain(' 2 review r6 ')
  })
})

const TAIL_CONTEXT = { sessionRoot: ROOT, pluginName: 'downbeat' }

/** A row's text as the terminal draws it: each text span, each Button as `k: label`. */
function rowText(row: ReturnType<typeof bandLine>): string {
  return (row ?? []).map(span => span.kind === 'text' ? span.text : `${span.keyId ? `${siteKeyEntry(span.keyId).hotkey}: ` : ''}${span.label}`).join('')
}

const run = (over: Partial<DownbeatProgressRun>): DownbeatProgressRun => ({
  id: RUN_ID, plan: 'demo-plan', checkout: ROOT, runDir: RUN_DIR, status: 'running', liveness: 'live', isBound: false, lastActivityMs: NOW,
  waves: [], isWaveOrderKnown: true, stages: [], claims: [], events: [], dispatches: 0, merged: 0, total: 2, ...over,
})

const stage = (id: string, status: DownbeatProgressRun['stages'][number]['status']): DownbeatProgressRun['stages'][number] => ({
  id, title: `Stage ${id}`, status, round: 0, open: { blocker: 0, major: 0 }, notes: 0, panel: [], verdicts: { pass: 0, changes: 0, incomplete: 0, pending: 0 },
})

const snapshotWith = (runs: DownbeatProgressRun[]): DownbeatProgressSnapshot => ({ scannedAt: NOW, root: ROOT, checkouts: [ROOT], runs, problems: [] })
