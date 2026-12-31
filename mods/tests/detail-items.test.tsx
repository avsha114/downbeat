// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The detail pane's drill-downs of one item of a
// run: a finding, a worker card, a check log, report.md and questions.md, each opened with the keyboard from its Button
// on the deck's Findings, Workers, Log, Report and Questions tabs and left with b; drawn from the real runs at every
// size with `-` where a source lacks a value; a check log's secrets redacted, its hidden characters dropped, each
// line's indentation kept and its wrapped rows marked, a log over the read limit never read and a log read again only
// once its size or its modification time changed; the worker card of a retried request with no raw tool input, of a worker
// joined by its spawn alone, and its label and previews defanged and redacted when they fold to a URL; the card of an
// agent no request holds; report.md's mini saying a taller pane shows it; a finding's fix redacted wherever drawn;
// report.md and questions.md drawn as the plain rows their tabs draw, links as written text with every URL defanged and
// nothing pressable, and no part of a token its 60 KB cut splits drawn; questions.md's state; every credential in the
// free run text of each item, of a stage's brief, acceptance, review and checks, of the integration gate's brief and of
// report.md, written through literal() or not, drawn as «redacted», ids and paths as written, save the spellings plain
// text draws as the file holds them; and y copying each item's path, never one that looks like a secret.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentSpawnInput, On, ToolCallInput, UiCopyResult } from 'claude-code'
import { ROOT, memoryFiles, start, world, type Files, type WorldOptions } from './kit/world.ts'
import { PARTS, WHOLE_MOST_PARTS_TIMES, elapsedTime, leastReadings, timedMs, wholeInParts } from './kit/timing.ts'
import {
  QUESTION_LINK, QUESTION_SECRET, QUESTION_SHAPES, REAL_RUNS, SYNTHETIC_VARIANTS, fileText, finding, loadRun, requestId, withFile, withJournal, withoutFile, withQuestions,
  type LoadedRun,
} from './kit/fixtures.ts'
import {
  DECK_SIZES, DETAIL_PANE, buttonsOf, dataCharactersOf, deckProps, detailDrawingProblems, drawnDocument, drawnRows, hiddenCharacterProblems, mountDeck, mountDetail,
  nodesOfType, panelRows, panelTitles, schemesWhereWordsWrap, shownTree, widthProblems, workingUrlProblems, WRAPPED_URL_PROBLEM, type DeckSize,
} from './kit/render.ts'
import { REDACTED } from '../deck/redact.ts'
import { renderSignedDetail, type DetailActions, type DetailModel } from '../deck/detail-pane.tsx'
import { checkLogTailOf, itemBlocks, itemCopyOffer, itemPath } from '../deck/detail-items.tsx'
import { cleanRunDetail } from '../deck/view.tsx'
import { inertText } from '../deck/links.ts'
import type { Line } from '../deck/layout.ts'
import type { DetailTarget } from '../deck/state.ts'
import type { DownbeatProgressRun, DownbeatProgressRunDetail } from '../progress/types.ts'
import { REPORT_CHARS } from '../progress/report-file.ts'
import { Scanner } from '../progress/scan.ts'
import { WorkerOverlay, type WorkerAgent } from '../workers/overlay.ts'

const SECOND = 1_000
const MINUTE = 60_000
const MEBIBYTE = 1024 * 1024
/** Long enough for the detail to read every request file of the resilience run, at the read budget of each scan. */
const SETTLE_MS = 150_000
const COMPOSER = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } }
const DOCK_71 = DECK_SIZES['dock 71']
const MEASURED_SIZES: Record<string, DeckSize> = { 'dock 57': DECK_SIZES['dock 57'], 'dock 71': DOCK_71, 'wide 126': DECK_SIZES['wide 126'] }
/** As wide as the wide layout and taller, so the deck's every row is drawn. */
const TALL_WIDE: DeckSize = { bodyColumns: 126, bodyRows: 60, placement: 'dock' }
const DECK_OPEN = { id: 'downbeat-deck', title: 'Downbeat', focus: true }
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

/** Presses the control keyed `key` in the deck drawn tall, as its hotkey or Enter on it does. */
async function pressInDeck($: Engine, key: string) {
  const ui = await mountDeck($, TALL_WIDE)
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

async function deckDrawn($: Engine, size: DeckSize): Promise<unknown> {
  const ui = await mountDeck($, size)
  const drawn = await ui.drawn()
  await ui.unmount()
  return drawn
}

const deckRows = async ($: Engine, size: DeckSize): Promise<string[]> => drawnRows(await deckDrawn($, size))

/** A log panel row's text within the border, the mark that starts a wrapped line's continuation left out. */
const logRowText = (row: string): string => row.replace(/^│ (.*?) *│$/, '$1').replace(/^( *)↳ /, '$1')

/** A panel's rows as one paragraph: each row's text within the border, joined by single spaces. */
const paragraphOf = (rows: readonly string[], title: string): string => panelRows(rows, title).map(row => row.replace(/^│ (.*?) *│$/, '$1')).join(' ')

/** The resilience run, its journal fresh and awaiting merge so it stays listed while every request file reads. */
const resilienceRun = (): LoadedRun => withJournal(loadRun(REAL_RUNS.resilience), journal => {
  journal.status = 'awaiting-merge'
})

/** The repair variant: stage 2 holds an open blocker DM-9 the data-migration reviewer raised, with no round on record. */
const REPAIR_RUN = SYNTHETIC_VARIANTS['review in repair']
const OPEN_FINDING = 'open-finding-open-2-data-migration-DM-9'
const FINDING_FILE = 'mods/progress/scan.ts'
/** What fixes a finding, quoting three credentials as a reviewer may: the last a line break sets apart from its scheme. */
const LEAKY_FIX = 'password: hunter2 is gone and ANTHROPIC_API_KEY=sk-ant-api03-REALKEY rotated\nAuthorization: Bearer\n  9f8e7d6c'
const LEAKY_FIX_SECRETS = ['hunter2', 'REALKEY', '9f8e7d6c']

/** Stage 3's failure-recovery reviewer of round 1, generation 1: its stop record names RETRY_AGENT, served high. */
const RETRIED_REQUEST = '0043962c48764396dd57ce0cc657fe8d'
const STALLED_AGENT = 'a0000000000000001'
const RETRY_AGENT = 'a1111111111112222'
const REVIEWER_TYPE = 'downbeat-worker-0123456789ab-reviewer-v2'
const REVIEWER_BIND = 'mcp__downbeat_worker_0123456789ab_v2_reviewer__bind'
const RAW_TOOL_INPUTS = ['sk-ant-abc123', 'ANTHROPIC_API_KEY', 'vitest run', 'private-notes', `${ROOT}/mods`]

/** The request 'run running' leaves running, with no stop record and no worker this process saw. */
const RUNNING_REQUEST = requestId('a')

const CC_NEW_LOG = '4-g0-r1-check-0.log'
/** A GitHub token, which report.md's 60 KB cut splits in the test that plants it there. */
const CUT_TOKEN = 'ghp_PLANTED0123456789abcdef'

/** A Read in a worker loop, as the engine raises it with the agent's id. */
function readOf(agentId: string, path: string): ToolCallInput {
  return { tool: 'Read', file_path: path, tool_use_id: 'toolu_read', agentId }
}

/** A Bash call in a worker loop, as the engine raises it with the agent's id. */
function bashOf(agentId: string, command: string): ToolCallInput {
  return { tool: 'Bash', command, tool_use_id: 'toolu_bash', agentId }
}

function writeOf(agentId: string, path: string): ToolCallInput {
  return { tool: 'Write', file_path: path, content: 'notes', tool_use_id: 'toolu_write', agentId }
}

function editOf(agentId: string, path: string): ToolCallInput {
  return { tool: 'Edit', file_path: path, old_string: 'a', new_string: 'b', tool_use_id: 'toolu_edit', agentId }
}

/** Names that fold to a URL a terminal or a click opens, each ending in a credential-shaped query. */
const URL_FOLDING_NAMES = ['ｈｔｔｐｓ：／／evil.com?token=x', 'https﹕//evil.com?token=x', 'https：//evil.com?token=x', 'ｗｗｗ．evil．com?token=x', 'www﹒evil﹒com?token=x']
/** A URL as a terminal or a click opens it: a scheme's colon and slashes, or a `www.` host, with no defang between. */
const LIVE_URL = /https?:\/\/|www\./i
const IMPLEMENTER_TYPE = 'downbeat-worker-0123456789ab-implementer-v2'
const IMPLEMENTER_BIND = 'mcp__downbeat_worker_0123456789ab_v2_implementer__bind'
const RUNNING_CARD = '4 implementer · implement r0'

const bindPromptOf = (requestPath: string): string => `Bind request ${requestPath} with your scoped MCP bind tool; its instructions are your assigned task.`

function spawnOf(prompt: string): AgentSpawnInput {
  return {
    tool_use_id: 'toolu_workflow', prompt, description: '3: failure-recovery', subagentType: REVIEWER_TYPE,
    provider: { plugin: 'user', tier: 'user' }, parentModel: 'claude-opus-5-5', background: true, fork: false, workflow: { runId: 'wf_0123', agentIndex: 1 },
  }
}

/**
 * The resilience run with stage 3's retried request as Workflow ran it: the first attempt spawns and binds, then stalls;
 * its retry, raised by no spawn, binds the same request, reads a file, runs a command holding a key, and ends; then the
 * deck opens and settles.
 */
async function retriedSession($: Engine, on: On) {
  const run = resilienceRun()
  const session = world(on, run.files)
  await session.clock.set(run.now)
  await start($, session.clock)
  const requestPath = `${run.runDir}/requests/${RETRIED_REQUEST}.json`
  session.workers.queuedSpawns.push({ model: 'claude-opus-5-5', agentId: STALLED_AGENT })
  await $.agent.spawn(spawnOf(bindPromptOf(requestPath)))
  await session.clock.advance(SECOND)
  await $.tool.call({ tool: REVIEWER_BIND, requestPath, tool_use_id: 'toolu_bind_stalled', agentId: STALLED_AGENT })
  await session.clock.advance(5 * MINUTE)
  await $.tool.call({ tool: REVIEWER_BIND, requestPath, tool_use_id: 'toolu_bind_retry', agentId: RETRY_AGENT })
  await $.tool.call(readOf(RETRY_AGENT, `${ROOT}/mods/private-notes/view.tsx`))
  await $.tool.call(bashOf(RETRY_AGENT, 'ANTHROPIC_API_KEY=sk-ant-abc123 npx vitest run'))
  await session.clock.advance(MINUTE)
  await $.turn.complete({ answer: '', durationMs: 12 * MINUTE, isAborted: false, turnId: 'turn-retry', reason: 'answer', agentId: RETRY_AGENT })
  await openDeck($)
  await session.clock.advance(SETTLE_MS)
  return { run, session }
}

/**
 * 'run running' with stage 4's running implementer spawned by a Downbeat agent whose label is `name`; it binds and reads
 * a file of that name; then the deck opens and settles, and the worker card opens from the Workers tab.
 */
async function urlNamedWorkerSession($: Engine, on: On, name: string) {
  const run = SYNTHETIC_VARIANTS['run running']()
  const session = world(on, run.files)
  await session.clock.set(run.now)
  await start($, session.clock)
  const requestPath = `${run.runDir}/requests/${RUNNING_REQUEST}.json`
  session.workers.queuedSpawns.push({ model: 'claude-opus-5-5', agentId: RETRY_AGENT })
  await $.agent.spawn({ ...spawnOf(bindPromptOf(requestPath)), description: name, subagentType: IMPLEMENTER_TYPE })
  await $.tool.call({ tool: IMPLEMENTER_BIND, requestPath, tool_use_id: 'toolu_bind', agentId: RETRY_AGENT })
  await $.tool.call(readOf(RETRY_AGENT, `${ROOT}/tmp/${name}`))
  await openDeck($)
  await session.clock.advance(SETTLE_MS)
  await pressInDeck($, 'tab-workers')
  await pressInDeck($, `open-worker-${RUNNING_REQUEST}`)
}

/** Every URL the card draws at each measured size is defanged, and `«redacted»` stands where each credential was. */
async function expectInertWorkerCard($: Engine): Promise<void> {
  for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
    const rows = await detailRows($, size)
    const shown = rows.join('\n')
    expect(shown, `${sizeName}:\n${shown}`).not.toMatch(LIVE_URL)
    expect(shown, sizeName).not.toContain('token=x')
    const isRedactedThere = (row: string): boolean => row.includes(`token=${REDACTED}`)
    expect(panelRows(rows, RUNNING_CARD).some(isRedactedThere), `${sizeName}: the last calls\n${shown}`).toBe(true)
    expect(panelRows(rows, 'ATTEMPTS · 1').some(isRedactedThere), `${sizeName}: the label\n${shown}`).toBe(true)
  }
}

/** The cc run with one more check log for stage 4, written a minute before the run's time. */
function withCheckLog(text: string, size?: number): LoadedRun {
  const run = loadRun(REAL_RUNS.cc)
  return { ...run, files: { ...run.files, [`${run.runDir}/${CC_NEW_LOG}`]: { text, mtimeMs: run.now - MINUTE, ...(size === undefined ? {} : { size }) } } }
}

/** A check log holding a key, a bearer token, a PEM block, URL userinfo and a password among ordinary lines. */
const LEAKY_LOG = [
  'command: ANTHROPIC_API_KEY=sk-ant-abc123 npm test',
  'cwd: /repo',
  'Authorization: Bearer eyJhbGciOi…',
  '-----BEGIN PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
  '-----END PRIVATE KEY-----',
  'fetching https://user:pw@host/x',
  'password: hunter2',
  'error: Check exited with 1',
  '',
].join('\n')
const LEAKED_VALUES = ['sk-ant-abc123', 'abc123', 'eyJhbGciOi', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', ':pw@', 'hunter2']

/** A tab inside each kind of terminal escape sequence, the sequence closed as its kind closes. */
const ESCAPES_SPLIT_BY_A_TAB = {
  'CSI': '\u{1b}[\t@',
  'CSI holding two tabs': '\u{1b}[\t\t@',
  'OSC ended by BEL': '\u{1b}]\t\u{7}',
  'OSC ended by ST': '\u{1b}]\t\u{1b}\\',
  'DCS': '\u{1b}P\t\u{1b}\\',
  'SOS': '\u{1b}X\t\u{1b}\\',
  'PM': '\u{1b}^\t\u{1b}\\',
  'APC': '\u{1b}_\t\u{1b}\\',
  '0x9B CSI': '\u{9b}\t@',
  '0x9D OSC ended by BEL': '\u{9d}\t\u{7}',
  '0x9D OSC ended by 0x9C': '\u{9d}\t\u{9c}',
} as const
/** A GitHub token with `split` inside it, which joins the token back together once the escape is dropped. */
const githubTokenSplitBy = (split: string): string => `ghp_ABCDEFGHI${split}JKLMNOPQRSTUVWXYZabcdefghij`
/**
 * Schemes after host dots, a `]` after each colon but the last starting the host whose dot sets the next scheme apart,
 * written and as the deck draws them.
 */
const SCHEME_CHAINS: ReadonlyArray<readonly [string, string]> = [
  ['ftp:A.javascript:]b.mailto:evil@evil.example', 'ftp[:]A[.]javascript[:]b[.]mailto[:]evil@evil[.]example'],
  ['www.javascript:]b.mailto:x', 'www[.]javascript[:]b[.]mailto[:]x'],
  ['www.ftp:]A.javascript:A', 'www[.]ftp[:]A[.]javascript[:]A'],
  ['see [:]b.javascript:]c.mailto:evil@evil.example', 'see [:]b[.]javascript[:]c[.]mailto[:]evil@evil[.]example'],
  ['ftp:A.javascript:]b.javascript:]c.javascript:alert(1)', 'ftp[:]A[.]javascript[:]b[.]javascript[:]c[.]javascript[:]alert(1)'],
]

/** Run data characters a drawing may hold: the run's files. */
const drawnCharacters = (run: LoadedRun): Set<string> => dataCharactersOf(Object.values(run.files).map(file => file.text))

type Opening = { what: string; load: () => LoadedRun; tab: string; button: string; title: string; heading: RegExp }

/** Each item kind: the run it is drawn from, the tab and Button that open it, the pane's title and its heading row. */
const OPENINGS: readonly Opening[] = [
  { what: 'a finding row', load: REPAIR_RUN, tab: 'tab-findings', button: OPEN_FINDING, title: 'Downbeat › finding DM-9', heading: /^‹ b: back {2}Finding DM-9 · blocker · open$/ },
  { what: 'a worker row', load: SYNTHETIC_VARIANTS['run running'], tab: 'tab-workers', button: `open-worker-${RUNNING_REQUEST}`, title: 'Downbeat › worker', heading: /^‹ b: back {2}Worker 4 implementer r0 · running$/ },
  { what: 'the Report tab\'s report.md', load: () => loadRun(REAL_RUNS.cc), tab: 'tab-report', button: 'open-report', title: 'Downbeat › report.md', heading: /^‹ b: back {2}report\.md · cc-2-1-292-alignment$/ },
]

describe('opening an item', () => {
  for (const opening of OPENINGS) {
    test(`${opening.what}'s Button opens downbeat-detail with the keyboard on that item, and b gives the deck the keyboard back`, async ($, on) => {
      const run = opening.load()
      const { seen } = await deckOver($, on, run.files, run.now)
      await pressInDeck($, opening.tab)
      await pressInDeck($, opening.button)
      expect(seen.openRequests.at(-1)).toEqual({ id: DETAIL_PANE, title: opening.title, rows: DETAIL_ROWS, focus: true })
      const rows = await detailRows($)
      expect(rows[0]).toMatch(opening.heading)
      expect(rows[1]).toMatch(/^y: Copy path/)
      await pressInDetail($, 'back')
      expect(seen.closed.at(-1)).toBe(DETAIL_PANE)
      expect(seen.openRequests.at(-1)).toEqual(DECK_OPEN)
    })

    test(`draws ${opening.what}'s drill-down at every size within the width, hotkeys from its table, chrome glyphs only`, async ($, on) => {
      const run = opening.load()
      await deckOver($, on, run.files, run.now)
      await pressInDeck($, opening.tab)
      await pressInDeck($, opening.button)
      for (const [sizeName, size] of Object.entries(DECK_SIZES)) {
        const drawn = await detailDrawn($, size)
        const problems = detailDrawingProblems(drawn, size.bodyColumns, drawnCharacters(run))
        expect(problems, `${sizeName}: ${problems.join('\n')}\n\n${drawnRows(drawn).join('\n')}`).toEqual([])
        expect(buttonsOf(drawn).some(button => button.props?.key === 'back'), sizeName).toBe(true)
      }
    })
  }

  test('draws the row Buttons with no hotkey, in the rows\' own text', async ($, on) => {
    const run = REPAIR_RUN()
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-findings')
    const ui = await mountDeck($, DOCK_71)
    const button = await ui.find({ key: OPEN_FINDING })
    expect(button?.props.label).toBe('2')
    expect(button?.props.hotkey).toBeUndefined()
    expect(drawnRows(await ui.drawn())).toContainEqual(expect.stringMatching(/^│ B 2 +scan\.ts +DM-9 description +│$/))
  })
})

describe('a finding', () => {
  for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
    test(`draws its severity, state, stage, file, reviewer, description, evidence and what fixes it at ${sizeName}, and - for the round no receipt gave`, async ($, on) => {
      const run = REPAIR_RUN()
      await deckOver($, on, run.files, run.now)
      await pressInDeck($, 'tab-findings')
      await pressInDeck($, OPEN_FINDING)
      const rows = await detailRows($, size)
      expect(panelTitles(rows)).toEqual(['FINDING', 'DESCRIPTION', 'EVIDENCE', 'FIXED WHEN'])
      expect(panelRows(rows, 'FINDING')).toEqual([
        expect.stringMatching(/^│ severity {3}B blocker +│$/),
        expect.stringMatching(/^│ state {6}open +│$/),
        expect.stringMatching(/^│ stage {6}2 \S.* +│$/),
        expect.stringMatching(/^│ file {7}mods\/.*scan\.ts +│$/),
        expect.stringMatching(/^│ reviewer {3}data-migration +│$/),
        expect.stringMatching(/^│ round {6}- +│$/),
      ])
      expect(panelRows(rows, 'DESCRIPTION')).toEqual([expect.stringMatching(/^│ DM-9 description +│$/)])
      expect(panelRows(rows, 'EVIDENCE')).toEqual([expect.stringMatching(/^│ DM-9 evidence +│$/)])
      expect(panelRows(rows, 'FIXED WHEN')).toEqual([expect.stringMatching(/^│ DM-9 fixed +│$/)])
    })
  }

  test('draws a description and evidence holding secrets with every secret redacted and the text around it kept', async ($, on) => {
    const run = withJournal(REPAIR_RUN(), journal => {
      const open = journal.stages['2']!.review.open[0]!
      open.description = 'the client logs Authorization: Bearer 9f8e7d6c5b4a3f2e1d0c on each retry'
      open.evidence = 'the log reads\npassword:\n  hunter2 after cloning https://deploy:Zq7v9xPw@git.example.com/x'
    })
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-findings')
    await pressInDeck($, OPEN_FINDING)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      for (const secret of ['9f8e7d6c', 'hunter2', 'Zq7v9xPw']) expect(rows.join('\n'), `${sizeName}: ${secret}`).not.toContain(secret)
      expect(paragraphOf(rows, 'DESCRIPTION'), sizeName).toBe(`the client logs Authorization: Bearer ${REDACTED} on each retry`)
      expect(paragraphOf(rows, 'EVIDENCE'), sizeName).toBe(`the log reads password: ${REDACTED} after cloning https[:]//deploy:${REDACTED}@git[.]example[.]com/x`)
    }
  })

  test('draws what fixes it with every secret redacted and each key kept, in the Findings tab, the stage\'s Findings and the finding', async ($, on) => {
    const run = withJournal(REPAIR_RUN(), journal => {
      journal.stages['2']!.review.open[0]!.fixedWhen = LEAKY_FIX
    })
    const expectNoSecret = (rows: readonly string[], where: string): void => {
      for (const secret of LEAKY_FIX_SECRETS) expect(rows.join('\n'), `${where}: ${secret}`).not.toContain(secret)
    }
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-findings')
    const tab = await deckRows($, DECK_SIZES['wide 126'])
    expectNoSecret(tab, 'the Findings tab')
    expect(tab, tab.join('\n')).toContainEqual(expect.stringContaining(`fixed when: password: ${REDACTED} is gone and ANTHROPIC_API_KEY=${REDACTED}`))
    await pressInDeck($, OPEN_FINDING)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      expectNoSecret(rows, `the finding at ${sizeName}`)
      expect(paragraphOf(rows, 'FIXED WHEN'), sizeName).toBe(`password: ${REDACTED} is gone and ANTHROPIC_API_KEY=${REDACTED} rotated Authorization: Bearer ${REDACTED}`)
    }
    await pressInDeck($, 'tab-run')
    await pressInDeck($, 'open-stage-2')
    await pressInDetail($, 'detail-findings')
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      expectNoSecret(rows, `the stage's Findings at ${sizeName}`)
      expect(rows, `${sizeName}:\n${rows.join('\n')}`).toContainEqual(expect.stringContaining(`fixed when: password: ${REDACTED} is gone`))
    }
  })

  test('says so when the ledger no longer holds the finding, and keeps the way back', async ($, on) => {
    const run = REPAIR_RUN()
    const { clock } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-findings')
    await pressInDeck($, OPEN_FINDING)
    const resolved = withJournal(run, journal => {
      journal.stages['2']!.review.open = journal.stages['2']!.review.open.filter(open => open.id !== 'DM-9')
    }, 0)
    run.files[`${run.runDir}/run.json`] = { text: fileText(resolved, 'run.json'), mtimeMs: clock.now() }
    await clock.advance(6 * SECOND)
    const rows = await detailRows($)
    expect(rows[0]).toMatch(/^‹ b: back {2}Finding DM-9$/)
    expect(panelRows(rows, 'FINDING')).toEqual([expect.stringMatching(/^│ Finding DM-9 is no longer in the run's ledger\. +│$/)])
  })
})

describe('the worker card', () => {
  for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
    test(`lists both attempts of stage 3's retried request at ${sizeName}, the stop record's served effort and its transcript path`, async ($, on) => {
      await retriedSession($, on)
      await pressInDeck($, 'tab-workers')
      await pressInDeck($, `open-worker-${RETRIED_REQUEST}`)
      const rows = await detailRows($, size)
      expect(rows[0]).toMatch(/^‹ b: back {2}Worker 3 failure-recovery r1 g1 · done$/)
      const card = panelRows(rows, '3 failure-recovery · review r1 g1')
      expect(card).toContainEqual(expect.stringMatching(/^│ state {6}✓ done +│$/))
      expect(card).toContainEqual(expect.stringMatching(/^│ planned {4}opus·high +│$/))
      expect(card).toContainEqual(expect.stringMatching(/^│ served {5}claude-opus-5-5·high +│$/))
      expect(card).toContainEqual(expect.stringMatching(/^│ ctx {8}- {2}output - +│$/))
      expect(card).toContainEqual(expect.stringMatching(/^│ ended {6}complete +│$/))
      expect(card).toContainEqual(expect.stringMatching(/^│ last {7}Bash npx · Read view\.tsx · bind +│$/))
      expect(card).toContainEqual(expect.stringMatching(new RegExp(`^│ request {4}${RETRIED_REQUEST.slice(0, 8)}`)))
      expect(card).toContainEqual(expect.stringMatching(/^│ transcript \/home\/dev\/\S*\.jsonl +│$/))
      expect(card).toContainEqual(expect.stringMatching(/^│ joined via bind +│$/))
      expect(panelRows(rows, 'ATTEMPTS · 2')).toEqual([
        expect.stringMatching(/^│ {3}#1 {2}a000…0001 \d\d:\d\d - +retried +│$/),
        expect.stringMatching(/^│ {7}3: failure-recovery +│$/),
        expect.stringMatching(/^│ ▸ #2 {2}a111…2222 \d\d:\d\d 12m +ended answer +│$/),
        expect.stringMatching(/^│ {7}- · stop record +│$/),
      ])
    })
  }

  test('shows a worker\'s previews and never a raw tool input: no command, argument, key or folder', async ($, on) => {
    await retriedSession($, on)
    await pressInDeck($, 'tab-workers')
    await pressInDeck($, `open-worker-${RETRIED_REQUEST}`)
    for (const size of Object.values(DECK_SIZES)) {
      const shown = (await detailRows($, size)).join('\n')
      for (const raw of RAW_TOOL_INPUTS) expect(shown, raw).not.toContain(raw)
    }
  })

  test('shows - for the served model and effort and the transcript of a worker with no stop record, joined via the request files', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-workers')
    await pressInDeck($, `open-worker-${RUNNING_REQUEST}`)
    const rows = await detailRows($)
    const card = panelRows(rows, '4 implementer · implement r0')
    expect(card).toContainEqual(expect.stringMatching(/^│ planned {4}opus·medium +│$/))
    expect(card).toContainEqual(expect.stringMatching(/^│ served {5}- +│$/))
    expect(card).toContainEqual(expect.stringMatching(/^│ transcript - +│$/))
    expect(card).toContainEqual(expect.stringMatching(/^│ last {7}- +│$/))
    expect(card).toContainEqual(expect.stringMatching(/^│ joined via files +│$/))
    expect(panelRows(rows, 'ATTEMPTS · 0')).toEqual([expect.stringMatching(/^│ No attempt seen: this process saw no event of this worker\. +│$/)])
  })

  test('says a worker whose spawn proved its request, and that has not bound, was joined via its spawn', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const session = world(on, run.files)
    await session.clock.set(run.now)
    await start($, session.clock)
    session.workers.queuedSpawns.push({ model: 'claude-opus-5-5', agentId: RETRY_AGENT })
    await $.agent.spawn({ ...spawnOf(bindPromptOf(`${run.runDir}/requests/${RUNNING_REQUEST}.json`)), description: '4: implementer', subagentType: IMPLEMENTER_TYPE })
    await openDeck($)
    await session.clock.advance(SETTLE_MS)
    await pressInDeck($, 'tab-workers')
    await pressInDeck($, `open-worker-${RUNNING_REQUEST}`)
    const rows = await detailRows($)
    expect(panelRows(rows, RUNNING_CARD)).toContainEqual(expect.stringMatching(/^│ joined via spawn +│$/))
    expect(panelRows(rows, 'ATTEMPTS · 1')[0]).toMatch(/^│ ▸ #1 {2}a111…2222 \d\d:\d\d \S+ +running +│$/)
  })

  for (const name of URL_FOLDING_NAMES) {
    test(`draws a label and Read, Write, Edit and Bash previews holding ${name} defanged, with its credential redacted`, async ($, on) => {
      await urlNamedWorkerSession($, on, name)
      await expectInertWorkerCard($)
      const path = `${ROOT}/tmp/${name}`
      await $.tool.call(writeOf(RETRY_AGENT, path))
      await $.tool.call(editOf(RETRY_AGENT, path))
      await $.tool.call(bashOf(RETRY_AGENT, `${path} --verbose`))
      await expectInertWorkerCard($)
    })

    test(`keeps drawing previews holding ${name} inert in the Workers tab and the stage's Workers`, async ($, on) => {
      await urlNamedWorkerSession($, on, name)
      const expectInertPreview = (rows: readonly string[], where: string): void => {
        expect(rows.join('\n'), where).not.toMatch(LIVE_URL)
        expect(rows.some(row => row.includes('↳ Read ')), `${where} draws the preview\n${rows.join('\n')}`).toBe(true)
      }
      const previewSizes = { 'dock 71': DOCK_71, 'wide 126': DECK_SIZES['wide 126'] }
      for (const [sizeName, size] of Object.entries(previewSizes)) expectInertPreview(await deckRows($, size), `the Workers tab at ${sizeName}`)
      await pressInDeck($, 'tab-run')
      await pressInDeck($, 'open-stage-4')
      await pressInDetail($, 'detail-workers')
      for (const [sizeName, size] of Object.entries(previewSizes)) expectInertPreview(await detailRows($, size), `the stage's Workers at ${sizeName}`)
    })
  }
})

describe('a check log', () => {
  test('draws none of the secret values of a key, a bearer token, a PEM block, URL userinfo and a password, and keeps the text around them', async ($, on) => {
    const run = withCheckLog(LEAKY_LOG)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      const shown = rows.join('\n')
      for (const value of LEAKED_VALUES) expect(shown, `${sizeName}: ${value}`).not.toContain(value)
      expect(panelRows(rows, 'CHECK · 4 g0 r1 #0')).toContainEqual(expect.stringMatching(new RegExp(`^│ command {4}ANTHROPIC_API_KEY=${REDACTED} npm test +│$`)))
      expect(panelRows(rows, 'LOG · 9 lines').map(row => row.replace(/^│ (.*?) *│$/, '$1'))).toEqual([
        `command: ANTHROPIC_API_KEY=${REDACTED} npm test`,
        'cwd: /repo',
        `Authorization: Bearer ${REDACTED}`,
        '-----BEGIN PRIVATE KEY-----',
        REDACTED,
        '-----END PRIVATE KEY-----',
        `fetching https[:]//user:${REDACTED}@host/x`,
        `password: ${REDACTED}`,
        'error: Check exited with 1',
      ])
    }
  })

  test('draws no credential a line break sets apart from its scheme or key, and keeps the lines around it', async ($, on) => {
    const opaqueToken = '9f8e7d6c5b4a3f2e1d0cOPAQUE'
    const yamlPassword = 'hunter2secret'
    const run = withCheckLog(`Authorization: Bearer\n  ${opaqueToken}\npassword: |\n  ${yamlPassword}\nerror: Check exited with 1\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      const shown = rows.join('\n')
      for (const value of [opaqueToken, yamlPassword]) expect(shown, `${sizeName}: ${value}`).not.toContain(value)
      expect(panelRows(rows, 'LOG · 5 lines').map(row => row.replace(/^│ (.*?) *│$/, '$1')), sizeName).toEqual([
        'Authorization: Bearer',
        `  ${REDACTED}`,
        'password: |',
        `  ${REDACTED}`,
        'error: Check exited with 1',
      ])
    }
  })

  test('draws no credential behind pytest\'s markers or below a tagged YAML block scalar header, and keeps the header row', async ($, on) => {
    const opaqueToken = '9f8e7d6c5b4a3f2e1d0cOPAQUE9f8e7d6c5b4a3f2e1d0cOPAQUE'
    const yamlPassword = 'hunter2secret'
    const pytestDiff = [
      '>       assert headers == expected',
      'E       AssertionError: assert {...} == {...}',
      'E         Full diff:',
      'E           {',
      'E         -     \'Authorization\': \'Bearer x\',',
      'E         +     \'Authorization\': \'Bearer \'',
      `E         +     '${opaqueToken}',`,
      'E           }',
    ]
    const yamlBlock = ['db:', '  password: !!str |', `    ${yamlPassword}`, '  host: localhost']
    const run = withCheckLog(`${[...pytestDiff, ...yamlBlock, 'error: Check exited with 1'].join('\n')}\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      const shown = rows.join('\n')
      for (const value of [opaqueToken.slice(0, 12), yamlPassword]) expect(shown, `${sizeName}: ${value}`).not.toContain(value)
      expect(rows, sizeName).toContainEqual(expect.stringMatching(/^│ E {9}\+ {5}'Authorization': 'Bearer ' +│$/))
      expect(rows, sizeName).toContainEqual(expect.stringMatching(new RegExp(`^│ E {9}\\+ {5}'${REDACTED}', +│$`)))
      expect(rows, sizeName).toContainEqual(expect.stringMatching(/^│ {3}password: !!str \| +│$/))
    }
  })

  test('draws the key of a credential assignment on the line after a scheme word, and none of its value', async ($, on) => {
    const secret = 'hunter2secretXYZ'
    const run = withCheckLog(`auth:\n  type: "bearer"\n  token: "${secret}"\ntoken_type: Bearer\nrefresh_token: ${secret}\nerror: Check exited with 1\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      expect(rows.join('\n'), sizeName).not.toContain(secret)
      expect(rows, sizeName).toContainEqual(expect.stringMatching(new RegExp(`^│ {3}token: "${REDACTED}" +│$`)))
      expect(rows, sizeName).toContainEqual(expect.stringMatching(new RegExp(`^│ refresh_token: ${REDACTED} +│$`)))
    }
  })

  test('draws no credential that starts with `!` or `&`, in the check\'s command or its log, and keeps the key and the text after it', async ($, on) => {
    const run = withCheckLog('command: DB_PASSWORD=!Qx7#a npm test\nlogin failed: password: !Qx7#a for bob\nPASSWORD=&Zq7v9 next\nerror: Check exited with 1\n')
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      for (const secret of ['Qx7#a', 'Zq7v9']) expect(rows.join('\n'), `${sizeName}: ${secret}`).not.toContain(secret)
      expect(panelRows(rows, 'CHECK · 4 g0 r1 #0'), sizeName).toContainEqual(expect.stringMatching(new RegExp(`^│ command {4}DB_PASSWORD=${REDACTED} npm test +│$`)))
      expect(panelRows(rows, 'LOG · 4 lines').map(row => row.replace(/^│ (.*?) *│$/, '$1')), sizeName).toEqual([
        `command: DB_PASSWORD=${REDACTED} npm test`,
        `login failed: password: ${REDACTED} ${REDACTED} bob`,
        `PASSWORD=${REDACTED} next`,
        'error: Check exited with 1',
      ])
    }
  })

  test('draws no value that looks like a YAML tag or anchor before a second credential, nor the second value, and keeps both keys', async ($, on) => {
    const run = withCheckLog([
      'command: npm test',
      'cwd: /repo',
      'password: !Qx7#a token: hunter2',
      'login failed: {password: !Qx7#a, token: hunter2}',
      'password: &pw token: hunter2',
      'token: !a !b password: hunter2',
      'password: !Qx7#a token = hunter2',
      'retry with password: &Zq7v9 api_key: AbCdEf123 now',
      'error: retrying with password: !Qx7#a api_key: AbCdEf123 host db',
      '',
    ].join('\n'))
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    const paragraph = (rows: string[], title: string): string => panelRows(rows, title).map(logRowText).join(' ').replace(/ +/g, ' ')
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      for (const secret of ['hunter2', 'AbCdEf123', 'Qx7#a', 'Zq7v9', '&pw']) expect(rows.join('\n'), `${sizeName}: ${secret}`).not.toContain(secret)
      expect(paragraph(rows, 'CHECK · 4 g0 r1 #0'), sizeName).toContain(` message retrying with password: ${REDACTED} api_key: ${REDACTED} host db written `)
      expect(paragraph(rows, 'LOG · 9 lines'), sizeName).toBe([
        'command: npm test',
        'cwd: /repo',
        `password: ${REDACTED} token: ${REDACTED}`,
        `login failed: {password: ${REDACTED} token: ${REDACTED}`,
        `password: ${REDACTED} token: ${REDACTED}`,
        `token: ${REDACTED} ${REDACTED} password: ${REDACTED}`,
        `password: ${REDACTED} token = ${REDACTED}`,
        `retry with password: ${REDACTED} api_key: ${REDACTED} now`,
        `error: retrying with password: ${REDACTED} api_key: ${REDACTED} host db`,
      ].join(' '))
    }
  })

  test('draws no value before a key that a bracket or sigil opens, nor that key\'s value, and keeps the key with its opening', async ($, on) => {
    const linesAndDrawn: ReadonlyArray<[string, string]> = [
      ['secrets: &defaults {token: hunter2}', `secrets: ${REDACTED} {token: ${REDACTED}`],
      ['password: !!map {token: hunter2}', `password: ${REDACTED} {token: ${REDACTED}`],
      ['secret: !vault {api_key: AbCdEf123, user: bob}', `secret: ${REDACTED} {api_key: ${REDACTED} user: bob}`],
      ['secrets: &d {token: "hunter2"}', `secrets: ${REDACTED} {token: "${REDACTED}"}`],
      ['password: !Qx7#a (token: hunter2)', `password: ${REDACTED} (token: ${REDACTED}`],
      ['{password: !Qx7#a, {token: hunter2}}', `{password: ${REDACTED} {token: ${REDACTED}`],
      ['password: !Qx7#a [token: hunter2]', `password: ${REDACTED} [token: ${REDACTED}`],
      ['password: !Qx7#a <token: hunter2>', `password: ${REDACTED} <token: ${REDACTED}`],
      ['password: !Qx7#a (token = hunter2)', `password: ${REDACTED} (token = ${REDACTED}`],
      ['password: !Qx7#a (token=\'hunter2\')', `password: ${REDACTED} (token='${REDACTED}')`],
      ['password: !Qx7#a $token = hunter2', `password: ${REDACTED} $token = ${REDACTED}`],
      ['password: &pw {token: hunter2}', `password: ${REDACTED} {token: ${REDACTED}`],
      ['token: !a !b (password: hunter2)', `token: ${REDACTED} ${REDACTED} (password: ${REDACTED}`],
      ['error: auth failed (password: !Qx7#a) (token: hunter2)', `error: auth failed (password: ${REDACTED} (token: ${REDACTED}`],
    ]
    const logLines = ['command: npm test', 'cwd: /repo', ...linesAndDrawn.map(([line]) => line)]
    const run = withCheckLog(`${logLines.join('\n')}\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    const paragraph = (rows: string[], title: string): string => panelRows(rows, title).map(logRowText).join(' ').replace(/ +/g, ' ')
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      for (const secret of ['hunter2', 'AbCdEf123', 'Qx7#a', '&pw', '&defaults']) expect(rows.join('\n'), `${sizeName}: ${secret}`).not.toContain(secret)
      expect(paragraph(rows, 'CHECK · 4 g0 r1 #0'), sizeName).toContain(` message auth failed (password: ${REDACTED} (token: ${REDACTED} written `)
      expect(paragraph(rows, `LOG · ${logLines.length} lines`), sizeName).toBe(['command: npm test', 'cwd: /repo', ...linesAndDrawn.map(([, drawnLine]) => drawnLine)].join(' '))
    }
  })

  test('draws no value a blank NFKC keeps sets apart from its key or scheme word, and draws that blank as a space', async ($, on) => {
    const oghamSpaceMark = '\u{1680}'
    const run = withCheckLog(`command: npm test\nDB_PASSWORD=${oghamSpaceMark}hunter2\npassword:${oghamSpaceMark}hunter3\nAuthorization: Bearer${oghamSpaceMark}abcdef123456\nerror: Check exited with 1\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      for (const secret of ['hunter2', 'hunter3', 'abcdef123456']) expect(rows.join('\n'), `${sizeName}: ${secret}`).not.toContain(secret)
      expect(panelRows(rows, 'LOG · 5 lines').map(row => row.replace(/^│ (.*?) *│$/, '$1')), sizeName).toEqual([
        'command: npm test',
        `DB_PASSWORD= ${REDACTED}`,
        `password: ${REDACTED}`,
        `Authorization: Bearer ${REDACTED}`,
        'error: Check exited with 1',
      ])
    }
  })

  test('draws no value an object replacement character sets apart from its key or scheme word, and draws that character as a space', async ($, on) => {
    const objectReplacement = '\u{fffc}'
    const run = withCheckLog([
      'command: npm test',
      `bearer${objectReplacement}abcdef123456`,
      `token${objectReplacement}=${objectReplacement}hunter2`,
      `"password"${objectReplacement}:${objectReplacement}"hunter3"`,
      `password:${objectReplacement}`,
      `${objectReplacement}hunter4`,
      'error: Check exited with 1',
      '',
    ].join('\n'))
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const rows = await detailRows($, size)
      for (const secret of ['abcdef123456', 'hunter2', 'hunter3', 'hunter4']) expect(rows.join('\n'), `${sizeName}: ${secret}`).not.toContain(secret)
      expect(panelRows(rows, 'LOG · 7 lines').map(row => row.replace(/^│ (.*?) *│$/, '$1')), sizeName).toEqual([
        'command: npm test',
        `bearer ${REDACTED}`,
        `token = ${REDACTED}`,
        `"password" : "${REDACTED}"`,
        'password:',
        ` ${REDACTED}`,
        'error: Check exited with 1',
      ])
    }
  })

  test('opens a log holding a scheme word followed by 1 MiB of spaces and no line break, its tail taken in under four times the time the tails of 16 logs of a 16th of the spaces take', async ($, on) => {
    const logOf = (spaces: number): string => `command: npm test\ncwd: /repo\nauth scheme: bearer${' '.repeat(spaces)}|\nerror: Check exited with 1\n`
    const run = withCheckLog(logOf(MEBIBYTE))
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    expect(panelTitles(await detailRows($))).toContain('LOG · 4 lines')
    const tailOf = (text: string) => (): number[] => {
      let lineCount = 0
      const elapsedMs = timedMs(() => {
        const tail = checkLogTailOf(`${run.runDir}/${CC_NEW_LOG}`, { size: text.length, mtimeMs: run.now }, text)
        if (tail.kind === 'read') lineCount = tail.lineCount
      })
      expect(lineCount).toBe(4)
      return [elapsedMs]
    }
    const [times] = leastReadings(WHOLE_MOST_PARTS_TIMES, () => wholeInParts(tailOf(logOf(MEBIBYTE)), Array.from({ length: PARTS }, () => tailOf(logOf(MEBIBYTE / PARTS)))))
    expect(times, elapsedTime('the tail of the whole log, in the time the tails of its parts take')).toBeLessThan(WHOLE_MOST_PARTS_TIMES)
  })

  test('draws one row saying a 5 MiB log is over the read limit, and never reads it', async ($, on) => {
    const run = withCheckLog('command: npm test\ncwd: /repo\nerror: none\n', 5 * MEBIBYTE)
    const { seen } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    expect(panelRows(await detailRows($), 'LOG')).toEqual([expect.stringMatching(/^│ Not read: 5\.0 MiB is over the 4 MiB read limit\. +│$/)])
    expect(seen.reads.filter(path => path === `${run.runDir}/${CC_NEW_LOG}`)).toEqual([])
  })

  test('draws a line holding colour escapes, a bell, a bidi override and a zero-width space clean', async ($, on) => {
    const run = withCheckLog('\u{1b}[31mFAIL\u{1b}[0m src/a.test.ts\u{7}\nmirror\u{202e}ed \u{200b}text\nerror: Check exited with 1\n')
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    const drawn = await detailDrawn($)
    expect(hiddenCharacterProblems(drawn)).toEqual([])
    expect(panelRows(drawnRows(drawn), 'LOG · 3 lines')).toEqual([
      expect.stringMatching(/^│ FAIL src\/a\.test\.ts +│$/),
      expect.stringMatching(/^│ mirrored text +│$/),
      expect.stringMatching(/^│ error: Check exited with 1 +│$/),
    ])
  })

  test('draws no credential that an escape sequence of any kind split by a tab sets apart, and keeps each line and its indentation', async ($, on) => {
    const splitLines = Object.values(ESCAPES_SPLIT_BY_A_TAB).flatMap(split => [githubTokenSplitBy(split), `pass${split}word: hunter2`])
    const indentedLine = `\t${githubTokenSplitBy(ESCAPES_SPLIT_BY_A_TAB.CSI)}`
    const run = withCheckLog(`command: npm test\n${splitLines.join('\n')}\n${indentedLine}\nerror: Check exited with 1\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    const drawnSplits = Object.keys(ESCAPES_SPLIT_BY_A_TAB).flatMap(() => [`ghp_${REDACTED}`, `password: ${REDACTED}`])
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const drawn = await detailDrawn($, size)
      const rows = drawnRows(drawn)
      for (const secret of ['JKLMNOPQRSTUVWXYZ', 'hunter2']) expect(rows.join('\n'), `${sizeName}: ${secret}`).not.toContain(secret)
      expect(hiddenCharacterProblems(drawn), sizeName).toEqual([])
      expect(panelTexts(rows, `LOG · ${splitLines.length + 3} lines`), sizeName).toEqual([
        'command: npm test',
        ...drawnSplits,
        `        ghp_${REDACTED}`,
        'error: Check exited with 1',
      ])
    }
  })

  test('draws no scheme of a chain after host dots working, and each such line whole as one defang draws it', async ($, on) => {
    const run = withCheckLog(`command: npm test\n${SCHEME_CHAINS.map(([written]) => written).join('\n')}\nerror: Check exited with 1\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    const title = `LOG · ${SCHEME_CHAINS.length + 2} lines`
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const drawn = await detailDrawn($, size)
      expect(workingUrlProblems(drawn), sizeName).toEqual([])
      expect(panelTexts(drawnRows(drawn), title).filter(row => inertText(row) !== row), sizeName).toEqual([])
    }
    expect(panelTexts(await detailRows($, DECK_SIZES['wide 126']), title)).toEqual([
      'command: npm test',
      ...SCHEME_CHAINS.map(([, drawnLine]) => drawnLine),
      'error: Check exited with 1',
    ])
  })

  test('keeps a log\'s lines made plain, its character references as written, before it cuts one, so the cut counts the characters drawn', () => {
    const colouredLine = `\u{1b}[31m${'x'.repeat(1_000)}\u{1b}[0m`
    const longLine = 'y'.repeat(1_200)
    const referencesLine = 'expected &lt;div&gt; &amp; &#103;hp_ token'
    const text = `command: npm test\n${colouredLine}\n${longLine}\n${referencesLine}\nerror: Check exited with 1\n`
    const tail = checkLogTailOf('/repo/check.log', { size: text.length, mtimeMs: 0 }, text)
    expect(tail).toEqual({
      kind: 'read', path: '/repo/check.log', size: text.length, mtimeMs: 0, lineCount: 5,
      lines: ['command: npm test', 'x'.repeat(1_000), `${'y'.repeat(1_000)}…`, referencesLine, 'error: Check exited with 1'],
    })
  })

  test('draws a quoted token\'s value as «redacted» and keeps the stack frame below it indented', async ($, on) => {
    const run = withCheckLog('command: npm test\ncwd: /repo\nError: invalid token=\'abc\n    at Object.<anonymous> (/repo/src/a.ts:1:1)\nDone\n')
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      expect(panelTexts(await detailRows($, size), 'LOG · 5 lines'), sizeName).toEqual([
        'command: npm test',
        'cwd: /repo',
        `Error: invalid token='${REDACTED}`,
        '    at Object.<anonymous> (/repo/src/a.ts:1:1)',
        'Done',
      ])
    }
  })

  test('draws a 200-character path whole across the rows its line wraps onto, with nothing cut', async ($, on) => {
    const longPath = `/repo/${'nested-folder/'.repeat(13)}spec-file.ts`
    expect(longPath).toHaveLength(200)
    const run = withCheckLog(`command: npm test\n${longPath}\nerror: Check exited with 1\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    for (const sizeName of ['wide 110', 'wide 126'] as const) {
      const log = panelTexts(await detailRows($, DECK_SIZES[sizeName]), 'LOG · 3 lines')
      const pathRows = log.slice(1, -1)
      expect(pathRows.length, `${sizeName}:\n${log.join('\n')}`).toBeGreaterThan(1)
      expect(pathRows.slice(1).every(row => row.startsWith('↳ ')), sizeName).toBe(true)
      expect(pathRows.map(logRowText).join(''), sizeName).toBe(longPath)
      expect(log.filter(row => row.includes('…')), sizeName).toEqual([])
    }
  })

  test('draws the name, command, status and message from the index, then the log\'s last 400 lines', async ($, on) => {
    const lines = Array.from({ length: 1_000 }, (_, index) => `line ${index + 1}`)
    const run = withCheckLog(`command: npm test\ncwd: /repo\n${lines.join('\n')}\nerror: Check exited with 1\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-log')
    await pressInDeck($, `open-check-log-${CC_NEW_LOG}`)
    const rows = await detailRows($)
    expect(panelRows(rows, 'CHECK · 4 g0 r1 #0')).toEqual([
      expect.stringMatching(/^│ status {5}✗ fail +│$/),
      expect.stringMatching(/^│ check {6}- +│$/),
      expect.stringMatching(/^│ command {4}npm test +│$/),
      expect.stringMatching(/^│ message {4}Check exited with 1 +│$/),
      expect.stringMatching(/^│ written {4}\d\d:\d\d +│$/),
      expect.stringMatching(new RegExp(`^│ file {7}${CC_NEW_LOG} +│$`)),
    ])
    const tail = panelRows(rows, 'LOG · last 400 of 1003 lines')
    expect(tail).toHaveLength(400)
    expect(tail[0]).toMatch(/^│ line 602 +│$/)
    expect(tail.at(-1)).toMatch(/^│ error: Check exited with 1 +│$/)
  })

  test('starts no row a long log line wraps onto with a URL scheme, at 57 and 71 columns', async () => {
    const widths = [57, 71]
    const lines = widths.flatMap(schemesWhereWordsWrap)
    const text = `command: npm test\n${lines.join('\n')}\nerror: Check exited with 1\n`
    const run = withCheckLog(text)
    const { snapshot, detail } = await scannedRun(run)
    const shown = snapshot.runs.find(candidate => candidate.id === run.id)
    if (!shown) throw new Error(`the scanner lists no ${run.id}`)
    const path = `${run.runDir}/${CC_NEW_LOG}`
    const checkLogTail = checkLogTailOf(path, { size: text.length, mtimeMs: run.now - MINUTE }, text)
    const blocks = itemBlocks({ kind: 'checkLog', runId: run.id, path }, { run: shown, detail: cleanRunDetail(detail), now: run.now, checkLogTail })
    const tail = blocks.find(block => block.title.startsWith('LOG'))
    expect(tail?.title).toBe(`LOG · ${lines.length + 2} lines`)
    for (const width of widths) {
      const rows = (tail?.rows(width) ?? []).map(rowText)
      const drawn = textColumn(rows)
      expect(workingUrlProblems(drawn), `${WRAPPED_URL_PROBLEM} at ${width} columns`).toEqual([])
      expect(rows.filter(row => inertText(row) !== row), `${WRAPPED_URL_PROBLEM} at ${width} columns`).toEqual([])
      expect(widthProblems(drawn, width), `${width} columns`).toEqual([])
      expect(hiddenCharacterProblems(drawn), `${width} columns`).toEqual([])
      const read = rows.map(row => row.replace(CONTINUED_LOG_ROW_START, '')).join('')
      expect(schemesWhereWordsWrap(width).filter(logLine => !read.includes(logLine)), `lines not drawn whole at ${width} columns`).toEqual([])
    }
  })
})

/** What starts a log row before its text: the line's indentation, then the mark of a row it wraps onto. */
const CONTINUED_LOG_ROW_START = /^ *(?:↳ )?/

const rowText = (row: Line): string => row.map(span => span.kind === 'text' ? span.text : span.label).join('')

/** Rows as the deck draws lines of text alone: a column Box of one Text each. */
const textColumn = (rows: readonly string[]) => ({ type: 'Box', props: { flexDirection: 'column' }, children: rows.map(row => ({ type: 'Text', props: {}, children: [row] })) })

describe('report.md', () => {
  test('says in its inline mini that a taller pane shows the document, and draws the document with no such row where the pane is taller', async ($, on) => {
    const run = loadRun(REAL_RUNS.cc)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-report')
    await pressInDeck($, 'open-report')
    const mini = await detailDrawn($, DECK_SIZES['inline 126x13 (mini)'])
    const miniRows = drawnRows(mini)
    expect(drawnDocument(mini)).toEqual([])
    expect(miniRows, miniRows.join('\n')).toContain('↓ a taller pane shows the document')
    expect(miniRows.length).toBeLessThanOrEqual(8)
    const full = await detailDrawn($, DOCK_71)
    expect(drawnDocument(full)[0]).toBe('# Downbeat run cc-2-1-292-alignment-9c25a7b61fa8')
    expect(drawnRows(full)).not.toContain('↓ a taller pane shows the document')
  })

  test('draws its links as written text with every URL defanged and nothing pressable, as the Report tab draws them', async ($, on) => {
    const base = loadRun(REAL_RUNS.cc)
    const links = `See [log](file://${base.runDir}/1-g0-r0-check-0.log), [evil](https://evil.example/x) and [up](../../../../etc/passwd).`
    const run = withFile(base, 'report.md', `${fileText(base, 'report.md')}\n\n${links}\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-report')
    await pressInDeck($, 'open-report')
    for (const size of Object.values(MEASURED_SIZES)) {
      const inReportTab = drawnDocument(await deckDrawn($, size))
      const drawn = await detailDrawn($, size)
      const inDetail = drawnDocument(drawn)
      expect(inDetail, `${size.bodyColumns} columns`).toEqual(inReportTab)
      const shown = inDetail.join('\n')
      expect(shown).toContain('[log](file[:]///repo/')
      expect(shown).toContain('[evil](https[:]//evil[.]example/x)')
      expect(shown).toContain('[up](../../../../etc/passwd).')
      expect(shown).not.toContain('://')
      expect(workingUrlProblems(drawn)).toEqual([])
      expect([...nodesOfType(drawn, 'Markdown'), ...nodesOfType(drawn, 'Link')]).toEqual([])
      expect(buttonsOf(drawn).map(button => button.props?.key)).toEqual(['back', 'copy-worktree'])
      expect(panelRows(drawnRows(drawn), 'REPORT.MD')).toEqual([expect.stringMatching(/^│ report\.md · \d+ KB +│$/)])
    }
  })

  test('draws no part of a token report.md\'s 60 KB cut splits, on the Report tab and in the detail pane, and still says it is cut', async ($, on) => {
    const base = loadRun(REAL_RUNS.cc)
    const head = `${fileText(base, 'report.md')}\n## Padding\n\n`
    const keptOfToken = 6
    const fillerLength = REPORT_CHARS - keptOfToken - head.length
    const filler = `${'word '.repeat(Math.ceil(fillerLength / 5)).slice(0, fillerLength - 1)} `
    const report = `${head}${filler}${CUT_TOKEN} and more words\n${'tail words\n'.repeat(400)}`
    expect(report.slice(0, REPORT_CHARS).endsWith(` ${CUT_TOKEN.slice(0, keptOfToken)}`)).toBe(true)
    const lastWholeWord = report.slice(0, REPORT_CHARS - keptOfToken).trimEnd().split(' ').at(-1) ?? ''
    const run = withFile(base, 'report.md', report)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-report')
    const ui = await mountDeck($, TALL_WIDE)
    const inReportTab = await ui.drawn()
    await ui.press({ key: 'open-report' })
    await ui.unmount()
    const inDetail = await detailDrawn($, DOCK_71)
    for (const [where, drawn] of [['the Report tab', inReportTab], ['the detail pane', inDetail]] as const) {
      const shown = drawnDocument(drawn).join('\n')
      expect(shown, `${where} draws the cut token's fragment ${/ghp_\S*/.exec(shown)?.[0]}`).not.toContain('ghp_')
      expect(drawnDocument(drawn).at(-1)?.endsWith(` ${lastWholeWord}`), where).toBe(true)
    }
    expect(drawnRows(inReportTab)).toContainEqual(expect.stringMatching(/^report\.md is \d+ KB; the first 60 KB are shown$/))
    expect(panelRows(drawnRows(inDetail), 'REPORT.MD')).toEqual([expect.stringMatching(/^│ report\.md is \d+ KB; the first 60 KB are shown +│$/)])
  })
})

describe('questions.md', () => {

  test('draws a quoted credential as «redacted» and an outside link inert, exactly as the Questions tab draws them, at every measured size', async ($, on) => {
    const run = withQuestions(QUESTION_SHAPES['a credential and an outside link'])
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-questions')
    await pressInDeck($, 'open-questions')
    for (const [sizeName, size] of Object.entries(MEASURED_SIZES)) {
      const inQuestionsTab = drawnDocument(await deckDrawn($, size))
      const drawn = await detailDrawn($, size)
      const inDetail = drawnDocument(drawn)
      expect(inDetail, sizeName).toEqual(inQuestionsTab)
      expect(drawnRows(drawn).join('\n'), sizeName).not.toContain(QUESTION_SECRET)
      expect(workingUrlProblems(drawn), sizeName).toEqual([])
      expect(inDetail.join('\n')).not.toContain(QUESTION_LINK)
      expect(inDetail).toContain(`password: ${REDACTED}`)
      expect(inDetail).toContain('The incident note is at [x](https[:]//evil[.]example/x).')
    }
  })

  test('says questions.md is cut to its first 60 KB', async ($, on) => {
    const long = `${QUESTION_SHAPES['headings and an Answers section']}\n${'more words past the cut\n'.repeat(3_000)}`
    const run = withQuestions(long)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-questions')
    await pressInDeck($, 'open-questions')
    const drawn = await detailDrawn($)
    expect(panelRows(drawnRows(drawn), 'QUESTIONS.MD')[0]).toMatch(/^│ questions\.md is \d+ KB; the first 60 KB are shown +│$/)
    const kept = drawnDocument(drawn).filter(row => row === 'more words past the cut').length
    expect(kept).toBeGreaterThan(2_000)
    expect(kept).toBeLessThan(3_000)
  })

  test('says no question is queued, copies nothing and says why, once the run\'s questions.md is gone', async ($, on) => {
    const copies: string[] = []
    on('ui.copy', ($, e) => (copies.push(e.text), { value: { isCopied: true } }))
    const run = withQuestions(QUESTION_SHAPES['bullets only'])
    const { clock } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-questions')
    await pressInDeck($, 'open-questions')
    expect(panelRows(await detailRows($), 'QUESTIONS.MD')).toEqual([
      expect.stringMatching(/^│ questions\.md · \d+ bytes +│$/), expect.stringMatching(/^│ No ## Q<n> heading: the file is shown whole below\. +│$/),
    ])
    delete run.files[`${run.runDir}/questions.md`]
    await clock.advance(6 * SECOND)
    const ui = await mountDetail($, DOCK_71)
    expect(panelRows(drawnRows(await ui.drawn()), 'QUESTIONS.MD')).toEqual([expect.stringMatching(/^│ No question is queued\. +│$/)])
    expect(drawnDocument(await ui.drawn())).toEqual([])
    expect((await ui.find({ key: 'copy-worktree' }))?.props.dimColor).toBe(true)
    await ui.press({ key: 'copy-worktree' })
    expect(copies).toEqual([])
    expect(drawnRows(await ui.drawn()).join(' ')).toContain('! No copy: the run has no questions.md.')
  })

  test('names the path of a questions.md the scan could not read, and refuses to copy one that looks like a secret', () => {
    const runDir = '/repo/.downbeat/runs/demo-plan-0123456789ab'
    const run: DownbeatProgressRun = {
      id: 'demo-plan-0123456789ab', plan: 'demo-plan', checkout: '/repo', runDir, status: 'running', liveness: 'live', isBound: false, lastActivityMs: 0,
      waves: [], isWaveOrderKnown: true, stages: [], claims: [], events: [], dispatches: 0, merged: 0, total: 0,
    }
    const detail: DownbeatProgressRunDetail = { runDir, events: [], checkLogs: [], waveReceipts: [], requests: [], unreadRequests: 0, problems: [] }
    const target = { kind: 'questions' as const, runId: run.id }
    const isSame = (value: string, drawn: string): boolean => value === drawn
    const read = { ...detail, questions: { text: '## Q1 x', bytes: 7, isTruncated: false, items: [{ id: 'Q1', title: 'x' }] } }
    expect(itemPath(target, run, read, isSame)).toBe(`${runDir}/questions.md`)
    expect(itemPath(target, run, { ...detail, problems: ['questions.md could not be read: EACCES: permission denied'] }, isSame)).toBe(`${runDir}/questions.md`)
    expect(itemPath(target, run, detail, isSame)).toBeUndefined()
    expect(itemCopyOffer(target, undefined)).toEqual({ isOffered: false, notice: { text: 'No copy: the run has no questions.md.', tone: 'warning' } })
    expect(itemCopyOffer(target, `${runDir}/questions.md`)).toEqual({ isOffered: true, text: `${runDir}/questions.md` })
    const secretShaped = itemPath(target, { ...run, runDir: '/repo/token=abc123def/.downbeat/runs/demo-plan-0123456789ab' }, read, isSame)
    expect(itemCopyOffer(target, secretShaped)).toEqual({ isOffered: false, notice: { text: 'No copy: the path holds what looks like a secret.', tone: 'warning' } })
  })
})

describe('copying an item\'s path', () => {
  type Copied = { load: () => LoadedRun; tab: string; button: string; path: (run: LoadedRun) => string }
  const COPIES: Record<string, Copied> = {
    'the finding\'s file': { load: REPAIR_RUN, tab: 'tab-findings', button: OPEN_FINDING, path: () => FINDING_FILE },
    'the request file of a worker with no transcript': { load: SYNTHETIC_VARIANTS['run running'], tab: 'tab-workers', button: `open-worker-${RUNNING_REQUEST}`, path: run => `${run.runDir}/requests/${RUNNING_REQUEST}.json` },
    'report.md': { load: () => loadRun(REAL_RUNS.cc), tab: 'tab-report', button: 'open-report', path: run => `${run.runDir}/report.md` },
  }
  for (const [what, copied] of Object.entries(COPIES)) {
    test(`y copies ${what} and says so`, async ($, on) => {
      const copies: string[] = []
      const answer: { value: UiCopyResult } = { value: { isCopied: true } }
      on('ui.copy', ($, e) => (copies.push(e.text), { value: answer.value }))
      const run = copied.load()
      await deckOver($, on, run.files, run.now)
      await pressInDeck($, copied.tab)
      await pressInDeck($, copied.button)
      await pressInDetail($, 'copy-worktree')
      expect(copies).toEqual([copied.path(run)])
      expect((await detailRows($)).join(' ')).toContain(`✓ Copied ${copied.path(run).slice(0, 30)}`)
    })
  }

  test('y copies the worker\'s transcript path from its stop record', async ($, on) => {
    const copies: string[] = []
    on('ui.copy', ($, e) => (copies.push(e.text), { value: { isCopied: true } }))
    const { run } = await retriedSession($, on)
    await pressInDeck($, 'tab-workers')
    await pressInDeck($, `open-worker-${RETRIED_REQUEST}`)
    await pressInDetail($, 'copy-worktree')
    const stop = JSON.parse(fileText(run, `requests/${RETRIED_REQUEST}.json.worker-stopped`)) as { transcript: string }
    expect(copies).toEqual([stop.transcript])
  })

  test('copies nothing, and says why, for a report.md the run does not have', async ($, on) => {
    const copies: string[] = []
    on('ui.copy', ($, e) => (copies.push(e.text), { value: { isCopied: true } }))
    const run = loadRun(REAL_RUNS.cc)
    const { clock } = await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-report')
    await pressInDeck($, 'open-report')
    delete run.files[`${run.runDir}/report.md`]
    await clock.advance(6 * SECOND)
    const ui = await mountDetail($, DOCK_71)
    expect((await ui.find({ key: 'copy-worktree' }))?.props.dimColor).toBe(true)
    await ui.press({ key: 'copy-worktree' })
    expect(copies).toEqual([])
    expect(drawnRows(await ui.drawn()).join(' ')).toContain('! No copy: the run has no report.md yet.')
  })
})

/** A credential of each family the deck redacts: an Anthropic key, a GitHub token and a password assignment. */
const PLANTED = 'sk-ant-api03-PLANTEDsecret0 ghp_PLANTED0123456789abcdef password=PlantedPw9'
/** PLANTED as every surface draws it. */
const PLANTED_DRAWN = `sk-ant-${REDACTED} ghp_${REDACTED} password=${REDACTED}`
/** The secret part of each credential PLANTED holds: no drawing holds any of them. */
const PLANTED_SECRETS = ['PLANTEDsecret0', 'PLANTED0123456789abcdef', 'PlantedPw9']
/** Wide enough that every field these tests read draws on one row, whole. */
const VERY_WIDE: DeckSize = { bodyColumns: 220, bodyRows: 80, placement: 'dock' }
const CREDENTIAL_LOOKING_FILE = 'mods/auth/password=reset.ts'
const CREDENTIAL_LOOKING_TRANSCRIPT = '/home/dev/.claude/projects/token=abc123/agent-a1111111111112222.jsonl'

/** A panel's rows, each the text within its border with the padding dropped. */
const panelTexts = (rows: readonly string[], title: string): string[] => panelRows(rows, title).map(row => row.replace(/^│ (.*?) *│$/, '$1'))

function expectNoPlantedSecret(rows: readonly string[], where: string): void {
  const shown = rows.join('\n')
  for (const secret of PLANTED_SECRETS) expect(shown, `${where} draws ${secret}:\n${shown}`).not.toContain(secret)
}

/** A panel's rows as one text, each run of blanks one space, as wrapped prose reads. */
const flowingText = (rows: readonly string[], title: string): string => panelTexts(rows, title).join(' ').replace(/\s+/g, ' ')

/** The run with `edit` applied to its plan revision, or to its plan.yaml when it holds no revision. */
function withPlanEdited(run: LoadedRun, edit: (plan: string) => string): LoadedRun {
  const planFile = Object.keys(run.files).map(path => path.slice(run.runDir.length + 1)).find(path => path.startsWith('plan-revision-')) ?? 'plan.yaml'
  const plan = fileText(run, planFile)
  const edited = edit(plan)
  if (edited === plan) throw new Error(`${planFile} holds none of the text the test plants a credential beside`)
  return withFile(run, planFile, edited)
}

/** scripts/report.ts literal(), which writes every model-written field of report.md: Markdown's own characters as numeric references. */
const literal = (value: string): string => value.replace(/[&<>|\\\r\n`\[\]*_]/g, character => /[\r\n]/.test(character) ? ' ' : `&#${character.charCodeAt(0)};`)

/** The ways report.md may write a credential's `_` and `` ` ``: as literal() writes them, as hex or named references, or escaped. */
const REPORT_ENCODINGS: Readonly<Record<string, (text: string) => string>> = {
  'literal()': literal,
  'hex references': text => literal(text).replaceAll('&#95;', '&#x5f;').replaceAll('&#96;', '&#x60;'),
  'named references': text => literal(text).replaceAll('&#95;', '&lowbar;').replaceAll('&#96;', '&grave;'),
  'backslash escapes': text => literal(text).replaceAll('&#95;', '\\_').replaceAll('&#96;', '\\`'),
}

/** Credentials a reviewer or a worker may quote: the parts after each one's prefix or key, which no drawing holds, and how it draws. */
const QUOTED_CREDENTIALS: ReadonlyArray<{ text: string; secrets: readonly string[]; drawn: string }> = [
  { text: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', secrets: ['abcdefghijklmnopqrstuvwxyz0123456789'], drawn: `ghp_${REDACTED}` },
  { text: 'gho_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', secrets: ['ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'], drawn: `gho_${REDACTED}` },
  { text: 'github_pat_11ABCDEFG0123456789_abcdefghij', secrets: ['11ABCDEFG0123456789', 'abcdefghij'], drawn: `github_pat_${REDACTED}` },
  { text: 'sk_live_abcdefghijklmnop1234', secrets: ['abcdefghijklmnop1234'], drawn: `sk_live_${REDACTED}` },
  { text: 'AIzaSyA_bcdefghijklmnop', secrets: ['SyA_bcdefghijklmnop', 'bcdefghijklmnop'], drawn: `AIza${REDACTED}` },
  { text: 'export API_KEY=abcdef123456', secrets: ['abcdef123456'], drawn: `export API_KEY=${REDACTED}` },
  { text: '`password`: hunter2secret', secrets: ['hunter2secret'], drawn: `\`password\`: ${REDACTED}` },
  { text: '{\\"password\\": \\"hunter2secret\\"}', secrets: ['hunter2secret'], drawn: `{\\"password\\": \\"${REDACTED}\\"}` },
  { text: 'sk-ant-api03-AbC_dEfGhIjKlMnOp_QrStUv', secrets: ['api03-AbC', 'dEfGhIjKlMnOp', 'QrStUv'], drawn: `sk-ant-${REDACTED}` },
]

/** The cc run with a section of report.md quoting each credential once in each of REPORT_ENCODINGS, and a link out. */
function withReportQuotingCredentials(base: LoadedRun): LoadedRun {
  const sections = Object.entries(REPORT_ENCODINGS).map(([name, encode]) =>
    [`### Written with ${name}`, '', ...QUOTED_CREDENTIALS.map(({ text }) => `- 2 / security / major: Leaks ${encode(text)} on start — a.ts`), ''].join('\n'))
  return withFile(base, 'report.md', `${fileText(base, 'report.md')}\n## Findings quoting credentials\n\n${sections.join('\n')}\nSee [evil](https://evil.example/x).\n`)
}

/** The encodings plain text decodes before it redacts: numeric, hex and named character references. */
const DECODED_ENCODINGS = ['literal()', 'hex references', 'named references'] as const
/** The encoding plain text draws as the file holds it: backslash escapes, which Markdown undoes and plain text does not. */
const AS_WRITTEN_ENCODING = 'backslash escapes'
const QUOTED_GITHUB_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'

/** The rows of the list under `heading`: after the blank row below it, up to the next blank row. */
function listUnder(rows: readonly string[], heading: string): string[] {
  const headingAt = rows.indexOf(heading)
  if (headingAt < 0) return []
  const end = rows.findIndex((row, index) => index > headingAt + 1 && row.trim() === '')
  return rows.slice(headingAt + 2, end < 0 ? undefined : end)
}

/** A credential's line as withReportQuotingCredentials writes it, `quoted` the credential as written or as drawn. */
const findingLine = (quoted: string): string => `- 2 / security / major: Leaks ${quoted} on start — a.ts`

describe('free run text holding credentials, drawn in the detail pane', () => {
  test('draws a finding\'s description, evidence and what fixes it with each credential «redacted», and its file as written', async ($, on) => {
    const run = withJournal(REPAIR_RUN(), journal => {
      const open = journal.stages['2']!.review.open[0]!
      open.file = CREDENTIAL_LOOKING_FILE
      open.description = `leaks ${PLANTED} on start`
      open.evidence = `the log reads ${PLANTED}`
      open.fixedWhen = `no log holds ${PLANTED}`
    })
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-findings')
    await pressInDeck($, OPEN_FINDING)
    const rows = await detailRows($, VERY_WIDE)
    expectNoPlantedSecret(rows, 'the finding')
    expect(panelTexts(rows, 'FINDING')).toContain(`file       ${CREDENTIAL_LOOKING_FILE}`)
    expect(panelTexts(rows, 'DESCRIPTION')).toEqual([`leaks ${PLANTED_DRAWN} on start`])
    expect(panelTexts(rows, 'EVIDENCE')).toEqual([`the log reads ${PLANTED_DRAWN}`])
    expect(panelTexts(rows, 'FIXED WHEN')).toEqual([`no log holds ${PLANTED_DRAWN}`])
  })

  test('draws a worker\'s label and last call with each credential «redacted», its stop record\'s served model too, and its transcript path as written', async ($, on) => {
    const running = SYNTHETIC_VARIANTS['run running']()
    const stopped = withFile(running, `requests/${RUNNING_REQUEST}.json.worker-stopped`, JSON.stringify({
      kind: 'SubagentStop', agentId: STALLED_AGENT, models: [PLANTED], efforts: ['medium'], at: new Date(running.now - MINUTE).toISOString(), transcript: CREDENTIAL_LOOKING_TRANSCRIPT,
    }), MINUTE)
    const session = world(on, stopped.files)
    await session.clock.set(stopped.now)
    await start($, session.clock)
    const requestPath = `${stopped.runDir}/requests/${RUNNING_REQUEST}.json`
    session.workers.queuedSpawns.push({ model: 'claude-opus-5-5', agentId: RETRY_AGENT })
    await $.agent.spawn({ ...spawnOf(bindPromptOf(requestPath)), description: `4: implementer ${PLANTED}`, subagentType: IMPLEMENTER_TYPE })
    await $.tool.call({ tool: IMPLEMENTER_BIND, requestPath, tool_use_id: 'toolu_bind', agentId: RETRY_AGENT })
    await $.tool.call(readOf(RETRY_AGENT, `${ROOT}/tmp/${PLANTED}`))
    await openDeck($)
    await session.clock.advance(SETTLE_MS)
    await pressInDeck($, 'tab-workers')
    await pressInDeck($, `open-worker-${RUNNING_REQUEST}`)
    const rows = await detailRows($, VERY_WIDE)
    expectNoPlantedSecret(rows, 'the worker card')
    const card = panelTexts(rows, '4 implementer · implement r0')
    expect(card).toContain(`last       Read ${PLANTED_DRAWN} · bind`)
    expect(card).toContain(`served     ${PLANTED_DRAWN}·medium`)
    expect(card).toContain(`transcript ${CREDENTIAL_LOOKING_TRANSCRIPT}`)
    expect(panelTexts(rows, 'ATTEMPTS · 2')).toContain(`      4: implementer ${PLANTED_DRAWN}`)
  })

  test('draws a stage\'s review reason with each credential «redacted» in its Review', async ($, on) => {
    const run = withJournal(SYNTHETIC_VARIANTS['run blocked'](), journal => {
      journal.stages['2']!.review.reason = `revise the approach; ${PLANTED}`
    })
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-run')
    await pressInDeck($, 'open-stage-2')
    await pressInDetail($, 'detail-review')
    const rows = await detailRows($, VERY_WIDE)
    expectNoPlantedSecret(rows, 'the stage\'s Review')
    expect(panelTexts(rows, 'REVIEW')).toContain(`revise the approach; ${PLANTED_DRAWN}`)
  })

  test('draws report.md\'s decisions with each credential «redacted», as the Report tab draws them', async ($, on) => {
    const base = loadRun(REAL_RUNS.cc)
    const run = withFile(base, 'report.md', `${fileText(base, 'report.md')}\n## Decisions\n\n- D1: rotated the leaked keys ${PLANTED}\n`)
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-report')
    await pressInDeck($, 'open-report')
    const inReportTab = drawnDocument(await deckDrawn($, VERY_WIDE))
    const inDetail = drawnDocument(await detailDrawn($, VERY_WIDE))
    expect(inDetail).toEqual(inReportTab)
    expectNoPlantedSecret(inDetail, 'report.md in the detail pane')
    expect(inDetail).toContain(`- D1: rotated the leaked keys ${PLANTED_DRAWN}`)
  })

  test('draws report.md written through literal(), with hex references or with named references with every credential «redacted», on the Report tab and in the detail pane alike', async ($, on) => {
    const run = withReportQuotingCredentials(loadRun(REAL_RUNS.cc))
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-report')
    await pressInDeck($, 'open-report')
    const reportTab = await deckDrawn($, VERY_WIDE)
    const inReportTab = drawnDocument(reportTab)
    expect(drawnDocument(await detailDrawn($, VERY_WIDE))).toEqual(inReportTab)
    expect(inReportTab[0]).toBe('# Downbeat run cc-2-1-292-alignment-9c25a7b61fa8')
    for (const name of DECODED_ENCODINGS) {
      const list = listUnder(inReportTab, `### Written with ${name}`)
      expect(list, name).toEqual(QUOTED_CREDENTIALS.map(({ drawn }) => findingLine(drawn)))
      for (const secret of QUOTED_CREDENTIALS.flatMap(credential => credential.secrets)) expect(list.join('\n'), `${name} draws ${secret}`).not.toContain(secret)
    }
    expect(inReportTab).toContain('See [evil](https[:]//evil[.]example/x).')
    expect(workingUrlProblems(reportTab)).toEqual([])
  })

  test('draws a token written with a backslash escape as report.md holds it', async ($, on) => {
    const run = withReportQuotingCredentials(loadRun(REAL_RUNS.cc))
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-report')
    const inReportTab = drawnDocument(await deckDrawn($, VERY_WIDE))
    expect(listUnder(inReportTab, `### Written with ${AS_WRITTEN_ENCODING}`)).toContain(findingLine(REPORT_ENCODINGS[AS_WRITTEN_ENCODING]?.(QUOTED_GITHUB_TOKEN) ?? ''))
  })

  test('draws the same credentials in findings\' descriptions on the Findings tab as «redacted»', async ($, on) => {
    const run = withJournal(REPAIR_RUN(), journal => {
      journal.stages['2']!.review.open = QUOTED_CREDENTIALS.map(({ text }, index) => ({ ...finding(`Q-${index}`, 'major', 'security'), description: `Leaks ${text} on start` }))
    })
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'tab-findings')
    const rows = await deckRows($, VERY_WIDE)
    const shown = rows.join('\n')
    for (const secret of QUOTED_CREDENTIALS.flatMap(credential => credential.secrets)) expect(shown, `the Findings tab draws ${secret}:\n${shown}`).not.toContain(secret)
    for (const { drawn } of QUOTED_CREDENTIALS) expect(rows).toContainEqual(expect.stringContaining(`Leaks ${drawn} on start`))
  })

  test('draws a stage\'s plan brief and an acceptance item with each credential «redacted» in its Brief', async ($, on) => {
    const run = withPlanEdited(resilienceRun(), plan => plan
      .replace('Problem. `checks()` in runner.ts', `Problem. ${PLANTED} \`checks()\` in runner.ts`)
      .replace('Two controllers in two mkdtemp repositories', `Two controllers ${PLANTED} in two mkdtemp repositories`))
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-1')
    const rows = await detailRows($, VERY_WIDE)
    expectNoPlantedSecret(rows, 'the stage\'s Brief')
    expect(flowingText(rows, 'BRIEF')).toContain(`Problem. ${PLANTED_DRAWN} \`checks()\` in runner.ts`)
    const acceptance = panelTitles(rows).find(title => title.startsWith('ACCEPTANCE · ')) ?? 'ACCEPTANCE'
    expect(flowingText(rows, acceptance)).toContain(`Two controllers ${PLANTED_DRAWN} in two mkdtemp repositories`)
  })

  test('draws the integration gate\'s brief with each credential «redacted» in its Brief', async ($, on) => {
    const sentence = 'Verify the eight stages compose on the integrated branch.'
    const run = withPlanEdited(resilienceRun(), plan => plan.replace(sentence, `Verify the eight stages compose ${PLANTED} on the integrated branch.`))
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-_integration')
    const rows = await detailRows($, VERY_WIDE)
    expectNoPlantedSecret(rows, 'the integration gate\'s Brief')
    expect(flowingText(rows, 'BRIEF')).toContain(`Verify the eight stages compose ${PLANTED_DRAWN} on the integrated branch.`)
  })

  test('draws a plan check whose log was never written with each credential in its name «redacted» in the gate\'s Checks', async ($, on) => {
    const run = withPlanEdited(resilienceRun(), plan => plan.replace('name: Full downbeat scripts suite', `name: Full suite ${PLANTED}`))
    await deckOver($, on, run.files, run.now)
    await pressInDeck($, 'open-stage-_integration')
    await pressInDetail($, 'detail-checks')
    const rows = await detailRows($, VERY_WIDE)
    expectNoPlantedSecret(rows, 'the gate\'s Checks')
    expect(rows.find(row => row.includes(`  Full suite ${PLANTED_DRAWN}`))).toMatch(/^│ ◦ no log #\d+ {2}Full suite /)
  })
})

const CRAFTED_DETAIL = 'crafted-detail'
const NO_DETAIL_ACTIONS: DetailActions = { show: () => undefined, open: () => undefined, step: () => undefined, back: () => undefined, copy: () => undefined, log: () => undefined }

/** The run's snapshot and its detail as the scanner reads them from the run's files. */
async function scannedRun(run: LoadedRun) {
  const scanner = new Scanner(memoryFiles(run.files))
  const snapshot = await scanner.scan(run.root, run.now, true)
  const view = snapshot.runs.find(candidate => candidate.id === run.id)
  if (!view) throw new Error(`the scanner lists no ${run.id}`)
  return { snapshot, detail: await scanner.detail(view, run.now) }
}

/**
 * Draws the detail pane from the model `shown.model` holds at each drawing, by a hook of the test's own as the hooks
 * module draws it; returns what a drawing at a size gives.
 */
async function craftedDetail($: Engine, on: On, shown: { model: DetailModel }): Promise<(size: DeckSize) => Promise<unknown>> {
  on('ui.render', { component: 'Pane', requestId: CRAFTED_DETAIL }, ($, e) => {
    const pane = { ...shown.model.pane, bodyColumns: e.props.bodyColumns, bodyRows: e.props.scroll.bodyRows }
    return renderSignedDetail($.ui.resolve(e), { ...shown.model, pane }, NO_DETAIL_ACTIONS).element
  })
  const { clock } = world(on, {})
  await start($, clock)
  return async size => {
    const ui = await $.ui.mount({ plugin: 'downbeat', surface: 'terminal', component: 'Pane', requestId: CRAFTED_DETAIL, props: deckProps(size) })
    const drawn = await ui.drawn()
    await ui.unmount()
    return drawn
  }
}

/** The detail pane's model showing `target` over the run's snapshot, its detail when read, and the overlay's `agents`. */
function detailModelOf(snapshot: DetailModel['snapshot'], target: DetailTarget, detail?: DetailModel['detail'], agents: readonly WorkerAgent[] = []): DetailModel {
  return {
    snapshot, ...(detail ? { detail } : {}), workers: new WorkerOverlay(agents).viewAt(snapshot.scannedAt), state: { target },
    pane: { ...DOCK_71, isFocused: true }, commandName: 'downbeat-deck',
  }
}

const isCopyDim = (drawn: unknown): unknown => buttonsOf(drawn).find(button => button.props?.key === 'copy-worktree')?.props?.dimColor

describe('the card of an agent no request holds', () => {
  const HELPER = 'a1234567890abcdef'
  const helperAgent = (now: number, over: Partial<WorkerAgent> = {}): WorkerAgent => ({
    agentId: HELPER, label: 'scratch: helper', spawnedAt: now - 3 * MINUTE, lastActiveAt: now - MINUTE, previews: ['Bash npx', 'Read notes.md'], ...over,
  })

  test('draws its state, label, id, when it started and how long it ran, what it did last, and that no request of the run holds it', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const { snapshot, detail } = await scannedRun(run)
    const draw = await craftedDetail($, on, { model: detailModelOf(snapshot, { kind: 'agent', runId: run.id, agentId: HELPER }, detail, [helperAgent(run.now)]) })
    const drawn = await draw(DOCK_71)
    const rows = drawnRows(drawn)
    expect(rows[0]).toBe('‹ b: back  Agent scratch: helper · running')
    expect(panelRows(rows, 'AGENT · scratch: helper'), rows.join('\n')).toEqual([
      expect.stringMatching(/^│ state {6}◐ running +│$/),
      expect.stringMatching(/^│ label {6}scratch: helper +│$/),
      expect.stringMatching(new RegExp(`^│ agent {6}${HELPER} +│$`)),
      expect.stringMatching(/^│ started {4}\d\d:\d\d · ran 3m +│$/),
      expect.stringMatching(/^│ last {7}Bash npx · Read notes\.md +│$/),
      expect.stringMatching(/^│ request {4}- +│$/),
      expect.stringMatching(/^│ joined via spawn, no request of the run holds it +│$/),
    ])
    expect(isCopyDim(drawn)).toBe(true)
    for (const [sizeName, size] of Object.entries(DECK_SIZES)) {
      const problems = detailDrawingProblems(await draw(size), size.bodyColumns, new Set())
      expect(problems, `${sizeName}: ${problems.join('\n')}`).toEqual([])
    }
  })

  test('draws an agent quiet past five minutes with no end as no end seen, its time to its last activity', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const { snapshot, detail } = await scannedRun(run)
    const quiet = helperAgent(run.now, { spawnedAt: run.now - 20 * MINUTE, lastActiveAt: run.now - 10 * MINUTE })
    const draw = await craftedDetail($, on, { model: detailModelOf(snapshot, { kind: 'agent', runId: run.id, agentId: HELPER }, detail, [quiet]) })
    const rows = drawnRows(await draw(DOCK_71))
    expect(rows[0]).toBe('‹ b: back  Agent scratch: helper · no end seen')
    const card = panelRows(rows, 'AGENT · scratch: helper')
    expect(card).toContainEqual(expect.stringMatching(/^│ state {6}◌ no end seen +│$/))
    expect(card).toContainEqual(expect.stringMatching(/^│ started {4}\d\d:\d\d · ran 10m +│$/))
  })

  test('says so when the run no longer has the agent, and keeps the way back', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const { snapshot, detail } = await scannedRun(run)
    const draw = await craftedDetail($, on, { model: detailModelOf(snapshot, { kind: 'agent', runId: run.id, agentId: HELPER }, detail) })
    const drawn = await draw(DOCK_71)
    const rows = drawnRows(drawn)
    expect(rows[0]).toBe('‹ b: back  Agent a123…cdef')
    expect(panelRows(rows, 'AGENT')).toEqual([expect.stringMatching(/^│ Agent a123…cdef is no longer among the run's agents\. +│$/)])
    expect(buttonsOf(drawn).some(button => button.props?.key === 'back')).toBe(true)
  })
})

describe('copying before the run is read', () => {
  test('draws Copy path plain while the run is not read, for a stage and for an item, and dim once it is read and names no path', async ($, on) => {
    const run = withoutFile(SYNTHETIC_VARIANTS['run ready'](), 'report.md')
    const { snapshot, detail } = await scannedRun(run)
    const stage: DetailTarget = { kind: 'stage', runId: run.id, stageId: '1', tab: 'brief' }
    const report: DetailTarget = { kind: 'report', runId: run.id }
    const shown = { model: detailModelOf(snapshot, stage) }
    const draw = await craftedDetail($, on, shown)
    expect(isCopyDim(await draw(DOCK_71)), 'a stage not read yet').toBeUndefined()
    shown.model = detailModelOf(snapshot, stage, detail)
    expect(isCopyDim(await draw(DOCK_71)), 'a stage run.json records no worktree for').toBe(true)
    shown.model = detailModelOf(snapshot, report)
    expect(isCopyDim(await draw(DOCK_71)), 'report.md not read yet').toBeUndefined()
    shown.model = detailModelOf(snapshot, report, detail)
    expect(isCopyDim(await draw(DOCK_71)), 'a run with no report.md').toBe(true)
  })
})

describe('a stage\'s brief, kept cleaned from one drawing to the next', () => {
  test('draws a brief anew when its last line alone changes', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const { snapshot, detail } = await scannedRun(run)
    const target: DetailTarget = { kind: 'stage', runId: run.id, stageId: '4', tab: 'brief' }
    const opening = 'The opening line of a brief, the same in both, longer than one row of the pane shows.'
    const endingIn = (last: string): DetailModel => {
      if (!detail?.plan) throw new Error('the run has no plan')
      const stages = detail.plan.stages.map(stage => stage.id === '4' ? { ...stage, brief: `${opening}\n${last}` } : stage)
      return detailModelOf(snapshot, target, { ...detail, plan: { ...detail.plan, stages } })
    }
    const shown = { model: endingIn('Ends as first planned.') }
    const draw = await craftedDetail($, on, shown)
    const lastRow = async (): Promise<string | undefined> => panelRows(drawnRows(await draw(DOCK_71)), 'BRIEF').at(-1)
    expect(await lastRow()).toMatch(/^│ Ends as first planned\. +│$/)
    shown.model = endingIn('Ends as revised.')
    expect(await lastRow()).toMatch(/^│ Ends as revised\. +│$/)
  })
})

describe('the seat the surface gives the detail pane', () => {
  /** A row that holds a control of the detail pane: the way back, the sub-tabs or a footer key. */
  const CONTROL_ROW = /^‹ |^1: |b: back|Copy path|j: Prev|ctrl\+x tab: keys/
  const WIDGET_76: DeckSize = { bodyColumns: 76, bodyRows: 34, placement: 'widget' }
  const seated = (model: DetailModel, placement: DeckSize['placement']): DetailModel => ({ ...model, pane: { ...model.pane, placement, isFocused: false } })

  test('draws a stage, an item and a target that is gone with no control: no way back, sub-tab or footer, a row\'s Button as its label, in at most eight rows', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const { snapshot, detail } = await scannedRun(run)
    const stage: DetailTarget = { kind: 'stage', runId: run.id, stageId: '4', tab: 'brief' }
    const report: DetailTarget = { kind: 'report', runId: run.id }
    const shown = { model: seated(detailModelOf(snapshot, stage, detail), 'widget') }
    const draw = await craftedDetail($, on, shown)
    const stageDrawn = await draw(WIDGET_76)
    const stageRows = drawnRows(stageDrawn)
    expect(buttonsOf(stageDrawn)).toEqual([])
    expect(stageRows.length, stageRows.join('\n')).toBeLessThanOrEqual(8)
    expect(stageRows[0]).toMatch(/^4 \S.* · implement r0 · \d+m$/)
    expect(stageRows[1]).toBe('BRIEF')
    expect(stageRows.at(-1)).toMatch(/^↓\d+ more · the expanded pane shows all$/)
    expect(stageRows.filter(row => CONTROL_ROW.test(row))).toEqual([])
    expect(drawnRows(await draw({ ...WIDGET_76, bodyColumns: 39 }))).toEqual(['4 implement r0', 'Expand to read the stage.'])

    const checks: DetailTarget = { ...stage, tab: 'checks' }
    const logRows = (drawn: unknown): string[] => drawnRows(drawn).filter(row => row.startsWith('⋯ unread '))
    shown.model = seated(detailModelOf(snapshot, checks, detail), 'inline')
    const inlineChecks = await draw({ ...WIDGET_76, bodyRows: 13 })
    shown.model = seated(detailModelOf(snapshot, checks, detail), 'widget')
    const checksDrawn = await draw(WIDGET_76)
    const logButtons = buttonsOf(inlineChecks).filter(button => String(button.props?.key).startsWith('open-check-log-'))
    expect(logButtons.length).toBeGreaterThan(0)
    expect(logRows(inlineChecks).length).toBe(logButtons.length)
    expect(buttonsOf(checksDrawn)).toEqual([])
    expect(logRows(checksDrawn).slice(0, logButtons.length)).toEqual(logRows(inlineChecks))

    shown.model = seated(detailModelOf(snapshot, report, detail), 'inline')
    const inlineRows = drawnRows(await draw({ ...WIDGET_76, bodyRows: 13 }))
    shown.model = seated(detailModelOf(snapshot, report, detail), 'widget')
    const reportDrawn = await draw(WIDGET_76)
    const reportRows = drawnRows(reportDrawn)
    expect(inlineRows[0]).toStartWith('‹ b: back  ')
    expect(buttonsOf(reportDrawn)).toEqual([])
    expect(reportRows[0]).toBe(inlineRows[0]?.replace('‹ b: back  ', ''))
    expect(reportRows.length, reportRows.join('\n')).toBeLessThanOrEqual(8)
    expect(reportRows.filter(row => CONTROL_ROW.test(row))).toEqual([])
    expect(reportRows).toContain('↓ the expanded pane shows the document')
    expect(drawnRows(await draw({ ...WIDGET_76, bodyColumns: 39 }))).toEqual([reportRows[0], 'Expand to read it.'])

    shown.model = seated(detailModelOf(snapshot, { ...stage, runId: 'gone-plan-0123456789ab' }, detail), 'widget')
    const goneDrawn = await draw(WIDGET_76)
    expect(buttonsOf(goneDrawn)).toEqual([])
    expect(drawnRows(goneDrawn)).toEqual(['Downbeat detail', 'Run gone-plan-0123456789ab is no longer listed.'])
  })

  test('draws a pane seated full as a dock of its size does: the same tree for a stage at three sizes and for an item where an inline pane draws the mini', async ($, on) => {
    const run = SYNTHETIC_VARIANTS['run running']()
    const { snapshot, detail } = await scannedRun(run)
    const stage: DetailTarget = { kind: 'stage', runId: run.id, stageId: '_integration', tab: 'brief' }
    const report: DetailTarget = { kind: 'report', runId: run.id }
    const shown = { model: detailModelOf(snapshot, stage, detail) }
    const draw = await craftedDetail($, on, shown)
    const cases = [[stage, 'dock 71'], [stage, 'wide 126'], [stage, 'inline 126x13 (mini)'], [report, 'inline 126x13 (mini)']] as const
    for (const [target, sizeName] of cases) {
      shown.model = seated(detailModelOf(snapshot, target, detail), 'dock')
      const docked = await draw(DECK_SIZES[sizeName])
      shown.model = seated(detailModelOf(snapshot, target, detail), 'full')
      expect(shownTree(await draw(DECK_SIZES[sizeName])), `${target.kind} at ${sizeName}`).toEqual(shownTree(docked))
      expect(drawnRows(docked).length, `${target.kind} at ${sizeName}`).toBeGreaterThan(8)
    }
  })
})
