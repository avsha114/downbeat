// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The attention toasts: the install that draws the
// deck raises one toast for each run transition that needs the person (a stage or run blocked, a worker stopped
// without a result, every stage passed and awaiting merge) and for each question newly queued in questions.md, never
// again for the same transition or question across rescans, bad or torn reads and module reloads, and never from a
// losing install, with the deck off or headless. Beside them it raises one native notification a scan for the
// transitions that wait on the person, a stopped worker not among them, worded without the run's error, and a failed or
// unsent one never holds the toasts or the store back.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On } from 'claude-code'
import { HOME, NEXT_SID, NOW, ROOT, SID, isoTime, memoryFiles, start, turnEnds, world, type Files, type NotifyFault, type WorldOptions } from './kit/world.ts'
import { LIMITS, Scanner } from '../progress/scan.ts'
import { QUESTIONS_KEPT } from '../progress/questions-file.ts'
import type { DownbeatProgressRun, DownbeatProgressSnapshot } from '../progress/types.ts'
import {
  ATTENTION_KEPT_MS, ATTENTION_KEYS_KEPT, ATTENTION_QUESTION_KEYS_KEPT, ATTENTION_STORED_KEYS_MOST, attentionMarks, attentionNotificationText, attentionStep,
  attentionStoreValue, attentionToastTexts, seenOfSession, type AttentionMark,
} from '../deck/attention.ts'
import { CLAIM_REFRESH_MS } from '../deck/election.ts'

const SECOND = 1_000
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
/** A discovery pass runs on the first 5 s tick at least 30 s after the one before: within 35 s. */
const DISCOVERY_WAIT_MS = 35 * SECOND
const RUN_ID = 'demo-plan-0123456789ab'
const OTHER_RUN_ID = 'other-plan-ba9876543210'
const BLOCKED_KEY = `${RUN_ID}:stage:2:blocked`
const AWAITING_KEY = `${RUN_ID}:awaiting-merge`
const FINALIZE = `/downbeat:finalize-plan ${RUN_ID}`
const CONTEXT = { pluginName: 'downbeat', sessionRoot: ROOT, commandName: 'downbeat-deck' }
const PROFILE = `${HOME}/.claude`
const DEV_CLAIM = `${PROFILE}/downbeat-deck/downbeat-dev.json`
const REVIEW_BLOCKED = 'A repair did not resolve its finding; revise the approach before retrying'

const runDirOf = (runId: string) => `${ROOT}/.downbeat/runs/${runId}`
const QUESTIONS_PATH = `${runDirOf(RUN_ID)}/questions.md`
const questionKey = (id: string) => `${RUN_ID}:question:${id}`
const questionToast = (id: string) => `demo-plan: question ${id} queued in questions.md · 7 Questions`
const UNNUMBERED_QUESTIONS_TOAST = 'demo-plan: questions queued in questions.md · 7 Questions'

/** A questions.md as the parent model writes one, with a `## Q<n>` heading and a body for each id. */
const questionsText = (...ids: string[]): string =>
  ['# Deferred questions', '', ...ids.flatMap(id => [`## ${id}: should the cache for ${id} expire?`, '', 'Context the parent recorded.', ''])].join('\n')

const PLAN = [
  'downbeat: 2', 'name: demo-plan', 'stages:',
  "  - id: '1'", '    title: First stage', '    dependsOn: []', '    files: [a.ts]',
  "  - id: '2'", '    title: Second stage', "    dependsOn: ['1']", '    files: [b.ts]', '',
].join('\n')

type StageStatus = 'pending' | 'running' | 'passed' | 'merged' | 'blocked'
type StageState = { status: StageStatus; error?: string; requestId?: string }
type RunState = { status: string; stages: Record<string, StageState>; error?: string }

/** The run states the replay walks through. */
const STATES = {
  running: { status: 'running', stages: { '1': { status: 'passed' }, '2': { status: 'running' } } },
  stageBlocked: { status: 'blocked', stages: { '1': { status: 'passed' }, '2': { status: 'blocked', error: REVIEW_BLOCKED } } },
  awaitingMerge: { status: 'awaiting-merge', stages: { '1': { status: 'passed' }, '2': { status: 'passed' } } },
  merged: { status: 'merged', stages: { '1': { status: 'merged' }, '2': { status: 'merged' } } },
} satisfies Record<string, RunState>

function stageEntry(runId: string, id: string, stage: StageState): unknown {
  const isBlocked = stage.status === 'blocked'
  return {
    worktree: `${ROOT}/.worktrees/downbeat/${runId}/stage-0${id}-${id}`, branch: `downbeat/${runId}-0${id}-${id}`, base: '0'.repeat(40),
    status: stage.status, implementationDone: stage.status !== 'running', checksPassed: stage.status !== 'running',
    ...(stage.error ? { error: stage.error } : {}),
    ...(stage.requestId ? { requestId: stage.requestId } : {}),
    review: { rounds: isBlocked ? 1 : 0, open: [], notes: [], reviewers: ['correctness'], status: isBlocked ? 'blocked' : 'review', reason: '' },
  }
}

/** A Downbeat v2 journal for `runId` in `state`; `journalId` is the run it names. */
function journalText(runId: string, state: RunState, journalId = runId): string {
  const active = Object.fromEntries(Object.entries(state.stages).flatMap(([id, stage]) => stage.requestId ? [[id, 'implementer']] : []))
  return JSON.stringify({
    version: 2, storage: 'runs', id: journalId, repository: ROOT, planPath: `${ROOT}/plan.yaml`, planHash: 'h1', parentBranch: 'main',
    parentHead: '0'.repeat(40), branch: `downbeat/${journalId}`, worktree: `${ROOT}/.worktrees/downbeat/${journalId}/plan`,
    status: state.status, numberedStages: true, concurrency: 1, active,
    ...(state.error ? { error: state.error } : {}),
    stages: Object.fromEntries(Object.entries(state.stages).map(([id, stage]) => [id, stageEntry(journalId, id, stage)])),
    receipts: [],
  })
}

/** The session's checkout, with no run in it yet. */
function checkoutFiles(): Files {
  return { [`${ROOT}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: NOW - 60 * MINUTE } }
}

/** Puts the run's plan and its journal written at `at` into `files`. */
function writeRun(files: Files, runId: string, journal: string, at: number): void {
  files[`${runDirOf(runId)}/plan.yaml`] = { text: PLAN, mtimeMs: at }
  files[`${runDirOf(runId)}/run.json`] = { text: journal, mtimeMs: at }
}

/** An implementer dispatch on stage 2 that started and ended with no result. */
function writeStoppedWorker(files: Files, runId: string, requestId: string, at: number): void {
  const requestPath = `${runDirOf(runId)}/requests/${requestId}.json`
  files[requestPath] = { text: JSON.stringify({ id: requestId, dispatch: { role: 'implementer', controller: { stage: '2', round: 0, generation: 0 } } }), mtimeMs: at - MINUTE }
  files[`${requestPath}.started`] = { text: String(at - MINUTE), mtimeMs: at - MINUTE }
  files[`${requestPath}.ended`] = { text: JSON.stringify({ pid: 4242, completed: false }), mtimeMs: at }
}

type Session = { $: Engine; clock: MockClock; files: Files; seen: ReturnType<typeof world>['seen']; session: { id: string } }

/** How the run's files stand when a session starts: when they were written, the run the journal names, questions.md's size. */
type RunStart = { writtenAt?: number; journalId?: string; questionsSize?: number }

/**
 * A session over the session's checkout holding the run in `initial`, and its questions.md holding `questions` when
 * given, started once the run is in place.
 */
async function startSession($: Engine, on: On, initial: RunState | undefined, options: WorldOptions & RunStart & { isInteractive?: boolean; claims?: Files; sessionId?: string; questions?: string } = {}): Promise<Session> {
  const files: Files = { ...checkoutFiles(), ...options.claims }
  const writtenAt = options.writtenAt ?? NOW
  if (initial) writeRun(files, RUN_ID, journalText(RUN_ID, initial, options.journalId), writtenAt)
  if (options.questions !== undefined) {
    files[QUESTIONS_PATH] = { text: options.questions, mtimeMs: writtenAt, ...(options.questionsSize !== undefined ? { size: options.questionsSize } : {}) }
  }
  const { seen, clock, session } = world(on, files, options)
  session.id = options.sessionId ?? SID
  await start($, clock, options.isInteractive ?? true)
  return { $, clock, files, seen, session }
}

let turnCount = 0

/** The run's journal, naming `journalId`, moves to `state`, and a turn's end rescans it. */
async function moveTo(session: Session, state: RunState, journalId = RUN_ID): Promise<void> {
  writeRun(session.files, RUN_ID, journalText(RUN_ID, state, journalId), session.clock.now())
  await rescan(session)
}

async function rescan(session: Session): Promise<void> {
  await session.clock.advance(SECOND)
  turnCount += 1
  await turnEnds(session.$, session.clock, `turn-${turnCount}`)
}

/** The run's journal is replaced by `text`, which a read may not take as a journal, and a turn's end rescans it. */
async function readsAs(session: Session, text: string): Promise<void> {
  session.files[`${runDirOf(RUN_ID)}/run.json`] = { text, mtimeMs: session.clock.now() }
  await rescan(session)
}

const toastTexts = (session: Session) => session.seen.toasts.map(toast => toast.text)

const notificationTexts = (session: Session) => session.seen.notifications.map(notification => notification.text)

/** The run's questions.md is written with `text` now, and a turn's end rescans it. */
async function writeQuestions(session: Session, text: string): Promise<void> {
  session.files[QUESTIONS_PATH] = { text, mtimeMs: session.clock.now() }
  await rescan(session)
}

describe('replay', () => {
  test('toasts stage 2 blocked twice and awaiting merge once over running, blocked, resumed, blocked, awaiting merge and merged', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await rescan(session)
    await moveTo(session, STATES.stageBlocked)
    await rescan(session)
    await moveTo(session, STATES.running)
    await rescan(session)
    await moveTo(session, STATES.stageBlocked)
    await rescan(session)
    await moveTo(session, STATES.awaitingMerge)
    await rescan(session)
    await moveTo(session, STATES.merged)
    await rescan(session)
    const blocked = `demo-plan: stage 2 blocked in review round 1: ${REVIEW_BLOCKED}. /downbeat-deck shows why`
    expect(toastTexts(session)).toEqual([blocked, blocked, `demo-plan: every stage passed, awaiting merge: ${FINALIZE}`])
    expect(session.seen.toasts.map(toast => toast.timeoutMs)).toEqual([10_000, 10_000, 10_000])
  })

  test('stores the keys it saw under the session id after the first block', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await moveTo(session, STATES.stageBlocked)
    expect(session.seen.stored.written.at(-1)).toEqual({ schema: 1, sessions: { [SID]: { at: isoTime(session.clock.now()), seen: [BLOCKED_KEY] } } })
    expect(session.seen.stored.reads).toBeGreaterThanOrEqual(1)
  })

  test('writes the store only when what it saw changed', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await moveTo(session, STATES.stageBlocked)
    const writes = session.seen.stored.written.length
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(session.seen.stored.written).toHaveLength(writes)
  })
})

/** What the first session stored once stage 2 first blocked, as the replay above writes it. */
const STORED_AFTER_FIRST_BLOCK = { schema: 1, sessions: { [SID]: { at: isoTime(NOW), seen: [BLOCKED_KEY] } } }

describe('reload', () => {
  test('a reload while stage 2 stays blocked toasts nothing for that block, then goes on with the sequence', async ($, on) => {
    const session = await startSession($, on, STATES.stageBlocked, { store: { attention: STORED_AFTER_FIRST_BLOCK } })
    await rescan(session)
    expect(toastTexts(session)).toEqual([])
    await moveTo(session, STATES.running)
    await moveTo(session, STATES.stageBlocked)
    await moveTo(session, STATES.awaitingMerge)
    expect(toastTexts(session)).toEqual([expect.stringMatching(/^demo-plan: stage 2 blocked/), `demo-plan: every stage passed, awaiting merge: ${FINALIZE}`])
  })

  test('a reload after the run reached awaiting merge while the module was down toasts that transition once', async ($, on) => {
    const session = await startSession($, on, STATES.awaitingMerge, { store: { attention: STORED_AFTER_FIRST_BLOCK } })
    await rescan(session)
    expect(toastTexts(session)).toEqual([`demo-plan: every stage passed, awaiting merge: ${FINALIZE}`])
  })

  for (const [label, state] of [['blocked', STATES.stageBlocked], ['awaiting merge', STATES.awaitingMerge]] as const) {
    test(`a session with no stored entry that finds the run already ${label} toasts nothing`, async ($, on) => {
      const session = await startSession($, on, state, { store: { attention: { schema: 1, sessions: { [NEXT_SID]: { at: isoTime(NOW), seen: [] } } } } })
      await rescan(session)
      await session.clock.advance(DISCOVERY_WAIT_MS)
      expect(toastTexts(session)).toEqual([])
    })
  }

  test('a /clear carries what was seen over to the new session id', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await moveTo(session, STATES.stageBlocked)
    await $.session.end({ reason: 'clear', sessionId: SID, resume: { id: SID } })
    session.session.id = NEXT_SID
    await rescan(session)
    await moveTo(session, STATES.awaitingMerge)
    expect(toastTexts(session)).toEqual([expect.stringMatching(/^demo-plan: stage 2 blocked/), expect.stringMatching(/^demo-plan: every stage passed/)])
    expect(session.seen.stored.written.at(-1)).toMatchObject({ sessions: { [NEXT_SID]: { seen: [AWAITING_KEY] } } })
  })
})

describe('session switch', () => {
  const storedForNextSession = { attention: { schema: 1, sessions: { [NEXT_SID]: { at: isoTime(NOW - 60 * MINUTE), seen: [] } } } }

  for (const reason of ['resume', 'clear'] as const) {
    test(`a ${reason} stores what was seen under the new session id at the next scan, with nothing changed`, async ($, on) => {
      const session = await startSession($, on, STATES.running, { store: storedForNextSession })
      await moveTo(session, STATES.stageBlocked)
      await $.session.end({ reason, sessionId: SID, resume: { id: SID } })
      session.session.id = NEXT_SID
      await rescan(session)
      expect(session.seen.stored.written.at(-1), 'the seen set was not stored under the new session id').toMatchObject({
        schema: 1, sessions: { [SID]: { seen: [BLOCKED_KEY] }, [NEXT_SID]: { seen: [BLOCKED_KEY] } },
      })
    })
  }

  /** What the store holds once the session switched to NEXT_SID with stage 2 still blocked, as the tests above write it. */
  const storedAfterSwitch = { schema: 1, sessions: { [SID]: { at: isoTime(NOW), seen: [BLOCKED_KEY] }, [NEXT_SID]: { at: isoTime(NOW + SECOND), seen: [BLOCKED_KEY] } } }

  test('a reload after the switch toasts nothing for the block the session already saw', async ($, on) => {
    const session = await startSession($, on, STATES.stageBlocked, { store: { attention: storedAfterSwitch }, sessionId: NEXT_SID })
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(toastTexts(session), 'the block seen before the switch was toasted again').toEqual([])
  })

  test('a reload after the switch toasts the awaiting merge reached while the module was down', async ($, on) => {
    const session = await startSession($, on, STATES.awaitingMerge, { store: { attention: storedAfterSwitch }, sessionId: NEXT_SID })
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(toastTexts(session)).toEqual([`demo-plan: every stage passed, awaiting merge: ${FINALIZE}`])
  })
})

describe('bad reads', () => {
  const foreignNotBlocked = journalText(RUN_ID, STATES.running, OTHER_RUN_ID)
  const badReads: Array<[string, string, boolean]> = [
    ['a run.json naming another run whose stage 2 is not blocked', foreignNotBlocked, false],
    ['a run.json that parses but is no journal', JSON.stringify({ hello: 'world' }), true],
    ['a run.json that does not parse', '{"version":2,"storage":"runs","id":"demo-', false],
  ]
  for (const [label, text, isForgotten] of badReads) {
    test(`raises one toast in all for a block read again after ${label}`, async ($, on) => {
      const session = await startSession($, on, STATES.running)
      await moveTo(session, STATES.stageBlocked)
      await readsAs(session, text)
      await moveTo(session, STATES.stageBlocked)
      if (isForgotten) await session.clock.advance(DISCOVERY_WAIT_MS)
      await rescan(session)
      expect(toastTexts(session)).toEqual([expect.stringMatching(/^demo-plan: stage 2 blocked/)])
    })
  }

  test('raises no toast for a foreign journal showing a blocked stage', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await moveTo(session, STATES.stageBlocked, OTHER_RUN_ID)
    await rescan(session)
    expect(toastTexts(session)).toEqual([])
  })

  test('toasts a stopped implementer claim once', async ($, on) => {
    const session = await startSession($, on, { status: 'running', stages: { '1': { status: 'passed' }, '2': { status: 'running', requestId: 'b'.repeat(32) } } })
    writeStoppedWorker(session.files, RUN_ID, 'b'.repeat(32), session.clock.now())
    await rescan(session)
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(toastTexts(session)).toEqual(['demo-plan: stage 2 implementer stopped without a result; the run needs a reconcile'])
  })

  test('raises none for a dormant run found blocked', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    writeRun(session.files, OTHER_RUN_ID, journalText(OTHER_RUN_ID, STATES.stageBlocked), NOW - 4 * DAY)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    await rescan(session)
    expect(toastTexts(session)).toEqual([])
  })
})

describe('questions', () => {
  test('toasts a question queued after the session started once, naming the plan and its id', async ($, on) => {
    const session = await startSession($, on, STATES.running, { questions: questionsText('Q1', 'Q2') })
    await rescan(session)
    expect(toastTexts(session), 'the questions present at the session start were toasted').toEqual([])
    await writeQuestions(session, questionsText('Q1', 'Q2', 'Q3'))
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(toastTexts(session)).toEqual([questionToast('Q3')])
    expect(session.seen.toasts.map(toast => toast.timeoutMs)).toEqual([10_000])
  })

  test('toasts nothing again for questions a file read empty, cut, rewritten or gone hid for a while', async ($, on) => {
    const session = await startSession($, on, STATES.running, { questions: questionsText('Q1', 'Q2') })
    await rescan(session)
    await writeQuestions(session, '')
    await writeQuestions(session, questionsText('Q1').slice(0, 30))
    await writeQuestions(session, questionsText('Q1', 'Q2'))
    await writeQuestions(session, questionsText('Q2'))
    await writeQuestions(session, questionsText('Q2', 'Q1'))
    delete session.files[QUESTIONS_PATH]
    await rescan(session)
    await writeQuestions(session, questionsText('Q1', 'Q2'))
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(toastTexts(session)).toEqual([])
    expect(session.seen.stored.written.at(-1)).toMatchObject({ sessions: { [SID]: { seen: [questionKey('Q1'), questionKey('Q2')] } } })
  })

  test('a reload toasts only the question queued while the module was down', async ($, on) => {
    const stored = { schema: 1, sessions: { [SID]: { at: isoTime(NOW), seen: [questionKey('Q1')] } } }
    const session = await startSession($, on, STATES.running, { questions: questionsText('Q1', 'Q2'), store: { attention: stored } })
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(toastTexts(session)).toEqual([questionToast('Q2')])
  })

  test('toasts a questions.md that names no question once, as the file\'s questions', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await rescan(session)
    await writeQuestions(session, '# Questions\n\n1. Should the cache expire?\n')
    await writeQuestions(session, '# Questions\n\n1. Should the cache expire?\n2. Which branch?\n')
    await rescan(session)
    expect(toastTexts(session)).toEqual([UNNUMBERED_QUESTIONS_TOAST])
    expect(session.seen.stored.written.at(-1)).toMatchObject({ sessions: { [SID]: { seen: [`${RUN_ID}:questions`] } } })
  })

  test('draws only the plan and the id, under 200 characters, whatever the heading holds', async ($, on) => {
    const session = await startSession($, on, STATES.running, { questions: questionsText('Q1') })
    await rescan(session)
    const heading = `## Q3 password: hunter2 \u202esee https://evil.example/x ${'y'.repeat(300)}`
    await writeQuestions(session, `${questionsText('Q1')}\n${heading}\n\npassword: hunter2\n`)
    const texts = toastTexts(session)
    expect(texts).toEqual([questionToast('Q3')])
    for (const text of texts) {
      expect(text.length).toBeLessThan(200)
      expect(text).not.toMatch(/hunter2|evil|yyy|https?:|\u202e/)
    }
  })

  const unreadStarts: Array<[string, RunStart]> = [
    ['dormant after 7 quiet hours', { writtenAt: NOW - 7 * HOUR }],
    ['listed without its journal after 4 untouched days', { writtenAt: NOW - 4 * DAY }],
    ['whose journal names another run', { journalId: OTHER_RUN_ID }],
  ]
  for (const [label, runStart] of unreadStarts) {
    test(`toasts none of the questions a run ${label} held at the session start once it resumes, then the next one queued`, async ($, on) => {
      const session = await startSession($, on, STATES.running, { questions: questionsText('Q1', 'Q2'), ...runStart })
      await rescan(session)
      await session.clock.advance(DISCOVERY_WAIT_MS)
      expect(toastTexts(session), 'a run the session start could not judge toasted').toEqual([])
      await moveTo(session, STATES.running)
      await session.clock.advance(DISCOVERY_WAIT_MS)
      await rescan(session)
      expect(toastTexts(session), `${RUN_ID}, ${label} at the session start, toasted the questions it held then once it resumed`).toEqual([])
      await writeQuestions(session, questionsText('Q1', 'Q2', 'Q3'))
      expect(toastTexts(session)).toEqual([questionToast('Q3')])
    })
  }

  test('toasts none of the questions of a questions.md over the read limit at the session start once it reads unchanged since, then the next one queued', async ($, on) => {
    const session = await startSession($, on, STATES.running, { questions: questionsText('Q1', 'Q2'), questionsSize: LIMITS.readBytes + 1 })
    await rescan(session)
    session.files[QUESTIONS_PATH] = { text: questionsText('Q1', 'Q2'), mtimeMs: NOW }
    await rescan(session)
    expect(toastTexts(session), 'the questions in the file the session start could not read were toasted').toEqual([])
    await writeQuestions(session, questionsText('Q1', 'Q2', 'Q3'))
    expect(toastTexts(session)).toEqual([questionToast('Q3')])
  })

  test('toasts only the last question of a questions.md over the read limit at the session start that a rewrite made readable', async ($, on) => {
    const session = await startSession($, on, STATES.running, { questions: questionsText('Q1'), questionsSize: LIMITS.readBytes + 1 })
    await rescan(session)
    await writeQuestions(session, questionsText('Q1', 'Q2'))
    await rescan(session)
    expect(toastTexts(session)).toEqual([questionToast('Q2')])
  })

  const unreadJournals: Array<[string, string]> = [['parses but is no journal', '{}'], ['is cut short', '{"version": 2, "id": "demo-pl']]
  for (const [label, journal] of unreadJournals) {
    test(`toasts none of the questions of a run whose run.json ${label} at the session start once it reads, then the next one queued`, async ($, on) => {
      const claims = { [`${runDirOf(RUN_ID)}/plan.yaml`]: { text: PLAN, mtimeMs: NOW }, [`${runDirOf(RUN_ID)}/run.json`]: { text: journal, mtimeMs: NOW } }
      const session = await startSession($, on, undefined, { claims, questions: questionsText('Q1', 'Q2') })
      await rescan(session)
      await session.clock.advance(DISCOVERY_WAIT_MS)
      expect(toastTexts(session)).toEqual([])
      await moveTo(session, STATES.running)
      await session.clock.advance(DISCOVERY_WAIT_MS)
      await rescan(session)
      expect(toastTexts(session), `${RUN_ID}, whose run.json ${label} at the session start, toasted the questions it held then once it read`).toEqual([])
      await writeQuestions(session, questionsText('Q1', 'Q2', 'Q3'))
      expect(toastTexts(session)).toEqual([questionToast('Q3')])
    })
  }

  /** Puts `count` more runs, journals in `state` written at `at`, into `files`, named `<prefix>-<index>-0123456789ab`. */
  function writeRuns(files: Files, prefix: string, count: number, state: RunState, at: number): void {
    for (let index = 0; index < count; index += 1) {
      const runId = `${prefix}-${String(index).padStart(3, '0')}-0123456789ab`
      writeRun(files, runId, journalText(runId, state), at)
    }
  }

  /** The run, unjudged at the session start, written anew and read on the next discovery pass. */
  async function resume(session: Session): Promise<void> {
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    await moveTo(session, STATES.running)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    await rescan(session)
  }

  test('toasts none of the questions a run listed at the session start held once it resumes, with 256 other runs listed', async ($, on) => {
    const claims: Files = {}
    writeRuns(claims, 'listed', 256, STATES.running, NOW - 4 * DAY)
    const session = await startSession($, on, STATES.running, { claims, questions: questionsText('Q1', 'Q2'), writtenAt: NOW - 5 * DAY })
    await resume(session)
    expect(toastTexts(session), `${RUN_ID}, listed among 257 runs at the session start, toasted the questions it held then`).toEqual([])
  })

  test('toasts none of the questions a run held at the session start once it resumes, with 300 runs blocked at the start', async ($, on) => {
    const claims: Files = {}
    writeRuns(claims, 'blocked', 300, STATES.stageBlocked, NOW)
    const session = await startSession($, on, STATES.running, { claims, questions: questionsText('Q1', 'Q2'), writtenAt: NOW - 4 * DAY })
    await resume(session)
    expect(toastTexts(session), `${RUN_ID}, beside 300 blocked runs at the session start, toasted the questions it held then`).toEqual([])
  })

  test('toasts none of 400 questions present at the session start on later scans, and lists only the first 100', async ($, on) => {
    const ids = Array.from({ length: 400 }, (_, index) => `Q${index + 1}`)
    const session = await startSession($, on, STATES.running, { questions: questionsText(...ids) })
    await rescan(session)
    await writeQuestions(session, questionsText(...ids))
    await session.clock.advance(DISCOVERY_WAIT_MS)
    await writeQuestions(session, questionsText(...ids, 'Q401'))
    expect(toastTexts(session)).toEqual([])
    expect(session.seen.stored.written.at(-1)).toMatchObject({ sessions: { [SID]: { seen: ids.slice(0, QUESTIONS_KEPT).map(questionKey) } } })
  })

  for (const [label, text, toast] of [
    ['its last question', questionsText('Q1', 'Q2'), questionToast('Q2')],
    ['the file\'s questions when it names none', '# Questions\n\n1. Should the cache expire?\n2. Which branch?\n', UNNUMBERED_QUESTIONS_TOAST],
  ] as const) {
    test(`toasts only ${label} of a questions.md written after the session start in a run it could not judge until then`, async ($, on) => {
      const session = await startSession($, on, STATES.running, { journalId: OTHER_RUN_ID })
      await rescan(session)
      await writeQuestions(session, text)
      expect(toastTexts(session), 'a run the scan could not judge toasted').toEqual([])
      await moveTo(session, STATES.running)
      await rescan(session)
      expect(toastTexts(session)).toEqual([toast])
    })
  }

  test('takes no question from a read shorter than the listed size, and toasts only the new one once the file reads whole', async ($, on) => {
    const session = await startSession($, on, STATES.running, { questions: questionsText('Q1', 'Q2') })
    await rescan(session)
    const whole = questionsText('Q1', 'Q2', 'Q34')
    const writtenAt = session.clock.now()
    session.files[QUESTIONS_PATH] = { text: whole.slice(0, whole.indexOf('## Q34') + '## Q3'.length), mtimeMs: writtenAt, size: whole.length }
    await rescan(session)
    expect(toastTexts(session), 'a read cut short toasted the id the cut left').toEqual([])
    session.files[QUESTIONS_PATH] = { text: whole, mtimeMs: writtenAt, size: whole.length }
    await rescan(session)
    await rescan(session)
    expect(toastTexts(session)).toEqual([questionToast('Q34')])
    expect(session.seen.stored.written.at(-1)).toMatchObject({ sessions: { [SID]: { seen: ['Q1', 'Q2', 'Q34'].map(questionKey) } } })
  })

  test('toasts no question of a run whose journal reads as another run\'s', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await moveTo(session, STATES.running, OTHER_RUN_ID)
    await writeQuestions(session, questionsText('Q1'))
    expect(toastTexts(session)).toEqual([])
  })
})

/**
 * Each scan's snapshot, read by the scanner from `files` as each step leaves them: the journal `text`, and the run's
 * questions.md holding `questions`, or no questions.md when a step names none.
 */
async function snapshotsOf(steps: Array<{ text: string; discover: boolean; questions?: string }>): Promise<DownbeatProgressSnapshot[]> {
  const files = checkoutFiles()
  const scanner = new Scanner(memoryFiles(files))
  const snapshots: DownbeatProgressSnapshot[] = []
  let now = NOW
  for (const step of steps) {
    now += 5 * SECOND
    writeRun(files, RUN_ID, step.text, now)
    if (step.questions === undefined) delete files[QUESTIONS_PATH]
    else files[QUESTIONS_PATH] = { text: step.questions, mtimeMs: now }
    snapshots.push(await scanner.scan(ROOT, now, step.discover))
  }
  return snapshots
}

/** The toasts of a scan sequence under `step`, which turns what was seen and the marks into the toasts and the next seen. */
function replayedToasts(snapshots: readonly DownbeatProgressSnapshot[], step: typeof attentionStep): string[] {
  let seen: ReadonlySet<string> | undefined
  const toasts: string[] = []
  for (const snapshot of snapshots) {
    const next = step(seen, attentionMarks(snapshot, CONTEXT), snapshot.runs)
    toasts.push(...next.toasts.map(mark => mark.key))
    seen = next.seen
  }
  return toasts
}

/** attentionStep with the carry-over removed: what is seen is only what this scan marks for a toast. */
const withoutCarryOver: typeof attentionStep = (previous, marks) => {
  const toastable = marks.filter(mark => mark.kind !== 'questions-unread')
  const seen = new Set(toastable.map(mark => mark.key))
  return { toasts: previous ? toastable.filter(mark => !previous.has(mark.key)) : [], seen }
}

describe('carry-over across bad reads', () => {
  const running = journalText(RUN_ID, STATES.running)
  const blocked = journalText(RUN_ID, STATES.stageBlocked)
  const cases: Array<[string, string, boolean]> = [
    ['a run.json naming another run', journalText(RUN_ID, STATES.running, OTHER_RUN_ID), false],
    ['a run.json that parses but is no journal', JSON.stringify({ hello: 'world' }), true],
  ]
  for (const [label, text, isForgotten] of cases) {
    test(`keeps the block seen across ${label}, which a step without the carry-over would toast twice`, async () => {
      const snapshots = await snapshotsOf([
        { text: running, discover: true },
        { text: blocked, discover: false },
        { text, discover: false },
        { text: blocked, discover: isForgotten },
      ])
      const middle = snapshots[2]!
      const isUnjudged = (run: DownbeatProgressRun | undefined) => run === undefined || run.status === 'unknown'
      expect(isUnjudged(middle.runs.find(run => run.id === RUN_ID))).toBe(true)
      expect(replayedToasts(snapshots, attentionStep)).toEqual([BLOCKED_KEY])
      expect(replayedToasts(snapshots, withoutCarryOver)).toEqual([BLOCKED_KEY, BLOCKED_KEY])
    })
  }
})

/** attentionStep with a question key dropped once a scan of its run read whole misses it, as other kinds' keys are. */
const withoutStickyQuestions: typeof attentionStep = (previous, marks, runs) => {
  const step = attentionStep(previous, marks, runs)
  const current = new Set(marks.map(mark => mark.key))
  const judged = new Set(runs.filter(run => run.status !== 'unknown' && run.liveness !== 'dormant').map(run => run.id))
  return { toasts: step.toasts, seen: new Set([...step.seen].filter(key => current.has(key) || !judged.has(key.slice(0, key.indexOf(':'))))) }
}

describe('sticky question keys', () => {
  test('toasts only the question queued after the start across a torn read, which a step without sticky keys would toast again', async () => {
    const running = journalText(RUN_ID, STATES.running)
    const snapshots = await snapshotsOf([
      { text: running, discover: true, questions: questionsText('Q1', 'Q2') },
      { text: running, discover: false, questions: '' },
      { text: running, discover: false, questions: questionsText('Q1', 'Q2', 'Q3') },
    ])
    expect(snapshots.map(snapshot => snapshot.runs[0]?.questions?.ids)).toEqual([['Q1', 'Q2'], undefined, ['Q1', 'Q2', 'Q3']])
    expect(replayedToasts(snapshots, attentionStep)).toEqual([questionKey('Q3')])
    expect(replayedToasts(snapshots, withoutStickyQuestions)).toEqual([questionKey('Q1'), questionKey('Q2'), questionKey('Q3')])
  })
})

describe('gate', () => {
  const devClaim = (at: number, isEnded = false) => JSON.stringify({ schema: 1, sessions: { [SID]: { at: isoTime(at), ...(isEnded ? { ended: true } : {}) } } })

  const openDeck = ($: Engine) => $.command.run({ command: 'downbeat-runs', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })

  test('a losing install toasts nothing, and once it wins, nothing for the state it inherited', async ($, on) => {
    const session = await startSession($, on, STATES.running, { claims: { [DEV_CLAIM]: { text: devClaim(NOW), mtimeMs: NOW } }, listed: [{ name: 'downbeat-deck', plugin: 'downbeat-dev' }] })
    await moveTo(session, STATES.stageBlocked)
    expect((await openDeck($)).text).toBe('Downbeat deck is drawn by downbeat-dev: use /downbeat-deck')
    expect(toastTexts(session)).toEqual([])
    session.files[DEV_CLAIM] = { text: devClaim(session.clock.now(), true), mtimeMs: session.clock.now() }
    await session.clock.advance(CLAIM_REFRESH_MS)
    expect((await openDeck($)).text).toBe('Downbeat deck opened.')
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(toastTexts(session)).toEqual([])
    await moveTo(session, STATES.awaitingMerge)
    expect(toastTexts(session)).toEqual([`demo-plan: every stage passed, awaiting merge: ${FINALIZE}`])
  })

  test('an install that lost after it had seen a scan toasts nothing, once it wins again, for the block it inherited', async ($, on) => {
    const session = await startSession($, on, STATES.running, { listed: [{ name: 'downbeat-deck', plugin: 'downbeat-dev' }] })
    await rescan(session)
    expect((await openDeck($)).text).toBe('Downbeat deck opened.')
    session.files[DEV_CLAIM] = { text: devClaim(session.clock.now()), mtimeMs: session.clock.now() }
    await session.clock.advance(CLAIM_REFRESH_MS)
    expect((await openDeck($)).text).toBe('Downbeat deck is drawn by downbeat-dev: use /downbeat-deck')
    await moveTo(session, STATES.stageBlocked)
    expect(toastTexts(session), 'the losing install toasted').toEqual([])
    const storedWhileLosing = session.seen.stored.written.at(-1)
    session.files[DEV_CLAIM] = { text: devClaim(session.clock.now(), true), mtimeMs: session.clock.now() }
    await session.clock.advance(CLAIM_REFRESH_MS)
    expect((await openDeck($)).text).toBe('Downbeat deck opened.')
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(toastTexts(session), 'the stage 2 block inherited while losing was toasted once the install won').toEqual([])
    expect(storedWhileLosing, 'the losing install did not store the block it saw').toMatchObject({ sessions: { [SID]: { seen: [BLOCKED_KEY] } } })
  })

  test('with the deck off raises no toast and never reads or writes the attention store', { options: { deck: 'off' } }, async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await moveTo(session, STATES.stageBlocked)
    await moveTo(session, STATES.awaitingMerge)
    expect(toastTexts(session)).toEqual([])
    expect(session.seen.stored).toEqual({ reads: 0, written: [] })
  })

  test('a headless session raises none and never reads or writes the attention store', async ($, on) => {
    const session = await startSession($, on, STATES.running, { isInteractive: false })
    writeRun(session.files, RUN_ID, journalText(RUN_ID, STATES.stageBlocked), session.clock.now())
    await turnEnds($, session.clock, 'headless-turn')
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(toastTexts(session)).toEqual([])
    expect(session.seen.stored).toEqual({ reads: 0, written: [] })
  })
})

describe('cap and wording', () => {
  test('five new marks in one scan raise three toasts, the third counting the three others', async ($, on) => {
    const session = await startSession($, on, undefined)
    const runIds = ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map(plan => `${plan}-0123456789ab`)
    for (const runId of runIds) writeRun(session.files, runId, journalText(runId, STATES.stageBlocked), session.clock.now())
    await session.clock.advance(DISCOVERY_WAIT_MS)
    const texts = toastTexts(session)
    expect(texts).toHaveLength(3)
    expect(texts.slice(0, 2)).toEqual([expect.stringMatching(/: stage 2 blocked/), expect.stringMatching(/: stage 2 blocked/)])
    expect(texts[2]).toBe('3 more Downbeat runs need attention: /downbeat-deck')
  })

  test('draws no control, bidi or zero-width character and no pressable URL from a journal error', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    const error = 'Check\u0007 failed\u202e: see https://evil.example/x\u200b now\x1b[31m red'
    await moveTo(session, { ...STATES.stageBlocked, stages: { '1': { status: 'passed' }, '2': { status: 'blocked', error } } })
    const [text] = toastTexts(session)
    expect(text).toBe('demo-plan: stage 2 blocked in review round 1: Check failed: see https[:]//evil[.]example/x now red. /downbeat-deck shows why')
    expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/)
    expect(text).not.toMatch(/https?:\/\//)
  })

  test('leaves out whole an error whose one word runs past the cut, and keeps the command', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await moveTo(session, { status: 'blocked', error: 'x'.repeat(500), stages: { '1': { status: 'passed' }, '2': { status: 'running' } } })
    const [text = ''] = toastTexts(session)
    expect(text).toBe('demo-plan: run blocked: …. /downbeat-deck shows why')
  })

  test('clips a long error of many words so the toast stays under 200 characters and keeps the command', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await moveTo(session, { status: 'blocked', error: 'word '.repeat(100), stages: { '1': { status: 'passed' }, '2': { status: 'running' } } })
    const [text = ''] = toastTexts(session)
    expect(text.length).toBeLessThan(200)
    expect(text).toMatch(/^demo-plan: run blocked: (?:word )+(?:w|wo|wor|word)?…\. \/downbeat-deck shows why$/)
  })
})

describe('notifications', () => {
  const blockedToast = `demo-plan: stage 2 blocked in review round 1: ${REVIEW_BLOCKED}. /downbeat-deck shows why`
  const blockedNotice = 'demo-plan: stage 2 blocked in review round 1. /downbeat-deck shows why'
  const awaitingMerge = `demo-plan: every stage passed, awaiting merge: ${FINALIZE}`
  const STOPPED_REQUEST_ID = 'b'.repeat(32)
  const stoppedWorkerState: RunState = { status: 'running', stages: { '1': { status: 'passed' }, '2': { status: 'running', requestId: STOPPED_REQUEST_ID } } }
  /** A notification as the engine passes it on: downbeat gives no title, so the engine heads it with the plugin's name. */
  const notified = (text: string) => ({ text, title: 'downbeat' })

  /** A session whose run stage 2 then blocks in review, rescanned once after the block. */
  async function blockedSession($: Engine, on: On, options: WorldOptions = {}): Promise<Session> {
    const session = await startSession($, on, STATES.running, options)
    await moveTo(session, STATES.stageBlocked)
    await rescan(session)
    return session
  }

  test('raises the stage 2 notice twice and the awaiting merge toast once over the replay, beside the same toasts, headed by the plugin\'s name', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await rescan(session)
    await moveTo(session, STATES.stageBlocked)
    await rescan(session)
    await moveTo(session, STATES.running)
    await rescan(session)
    await moveTo(session, STATES.stageBlocked)
    await rescan(session)
    await moveTo(session, STATES.awaitingMerge)
    await rescan(session)
    await moveTo(session, STATES.merged)
    await rescan(session)
    expect(session.seen.notifications).toEqual([notified(blockedNotice), notified(blockedNotice), notified(awaitingMerge)])
    expect(toastTexts(session)).toEqual([blockedToast, blockedToast, awaitingMerge])
  })

  test('leaves the error of a blocked stage and of a blocked run out of the notification, which their toasts carry', async ($, on) => {
    const session = await blockedSession($, on)
    await moveTo(session, { status: 'blocked', error: 'Environment setup failed', stages: { '1': { status: 'passed' }, '2': { status: 'running' } } })
    expect(toastTexts(session)).toEqual([blockedToast, 'demo-plan: run blocked: Environment setup failed. /downbeat-deck shows why'])
    expect(notificationTexts(session)).toEqual([blockedNotice, 'demo-plan: run blocked. /downbeat-deck shows why'])
    for (const text of notificationTexts(session)) expect(text).not.toMatch(/A repair did not resolve|Environment setup failed/)
  })

  test('carries no word of a journal error however it is written, only the plan, the stage, the round and the command', async ($, on) => {
    const session = await startSession($, on, STATES.running)
    const error = 'Check\u0007 failed\u202e: see https://evil.example/x\u200b now\x1b[31m red'
    await moveTo(session, { ...STATES.stageBlocked, stages: { '1': { status: 'passed' }, '2': { status: 'blocked', error } } })
    expect(toastTexts(session)).toEqual(['demo-plan: stage 2 blocked in review round 1: Check failed: see https[:]//evil[.]example/x now red. /downbeat-deck shows why'])
    expect(notificationTexts(session)).toEqual([blockedNotice])
  })

  test('toasts a worker stopped without a result and raises no notification for it', async ($, on) => {
    const session = await startSession($, on, stoppedWorkerState)
    writeStoppedWorker(session.files, RUN_ID, STOPPED_REQUEST_ID, session.clock.now())
    await rescan(session)
    await rescan(session)
    expect(toastTexts(session)).toEqual(['demo-plan: stage 2 implementer stopped without a result; the run needs a reconcile'])
    expect(session.seen.notifications).toEqual([])
  })

  test('raises one notification for a newly queued question, its toast\'s text', async ($, on) => {
    const session = await startSession($, on, STATES.running, { questions: questionsText('Q1', 'Q2') })
    await rescan(session)
    await writeQuestions(session, questionsText('Q1', 'Q2', 'Q3'))
    await rescan(session)
    expect(toastTexts(session)).toEqual([questionToast('Q3')])
    expect(notificationTexts(session)).toEqual([questionToast('Q3')])
  })

  test('raises one notification counting two runs blocked in one scan, beside a toast for each', async ($, on) => {
    const session = await startSession($, on, undefined)
    for (const runId of [RUN_ID, OTHER_RUN_ID]) writeRun(session.files, runId, journalText(runId, STATES.stageBlocked), session.clock.now())
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(toastTexts(session)).toEqual([blockedToast, blockedToast.replace('demo-plan', 'other-plan')])
    expect(notificationTexts(session)).toEqual(['2 Downbeat updates need attention: /downbeat-deck'])
  })

  test('raises the block\'s notice alone for a block and a stopped worker in one scan', async ($, on) => {
    const session = await startSession($, on, stoppedWorkerState)
    writeStoppedWorker(session.files, RUN_ID, STOPPED_REQUEST_ID, session.clock.now())
    await moveTo(session, { status: 'running', stages: { '1': { status: 'blocked', error: REVIEW_BLOCKED }, '2': { status: 'running', requestId: STOPPED_REQUEST_ID } } })
    expect(toastTexts(session)).toEqual([
      `demo-plan: stage 1 blocked in review round 1: ${REVIEW_BLOCKED}. /downbeat-deck shows why`,
      'demo-plan: stage 2 implementer stopped without a result; the run needs a reconcile',
    ])
    expect(notificationTexts(session)).toEqual(['demo-plan: stage 1 blocked in review round 1. /downbeat-deck shows why'])
  })

  test('logs a notification no channel sent and never sends it again, while the toast is raised and the store written', async ($, on) => {
    const session = await blockedSession($, on, { notifyFault: { notSent: 'no-channel' } })
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(notificationTexts(session)).toEqual([blockedNotice])
    expect(session.seen.logs.filter(line => line.startsWith('attention notification '))).toEqual(['attention notification not sent: no-channel'])
    expect(toastTexts(session)).toEqual([blockedToast])
    expect(session.seen.stored.written.at(-1)).toMatchObject({ sessions: { [SID]: { seen: [BLOCKED_KEY] } } })
  })

  const failures: Array<[string, NotifyFault, RegExp]> = [
    ['a hook\'s refusal', { deny: 'notifications are refused here' }, /^attention notification failed: .*notifications are refused here/],
    ['a hook that throws', { throws: 'the notify hook crashed' }, /^attention notification failed: /],
  ]
  for (const [label, notifyFault, logged] of failures) {
    test(`logs a notification rejected by ${label} and never sends it again, while the toast is raised and the store written`, async ($, on) => {
      const session = await blockedSession($, on, { notifyFault })
      await rescan(session)
      expect(session.seen.notifications).toEqual([notified(blockedNotice)])
      expect(session.seen.logs.filter(line => line.startsWith('attention notification '))).toEqual([expect.stringMatching(logged)])
      expect(toastTexts(session)).toEqual([blockedToast])
      expect(session.seen.stored.written.at(-1)).toMatchObject({ sessions: { [SID]: { seen: [BLOCKED_KEY] } } })
    })
  }

  const devClaim = (at: number) => JSON.stringify({ schema: 1, sessions: { [SID]: { at: isoTime(at) } } })

  test('a losing install raises none', async ($, on) => {
    const session = await startSession($, on, STATES.running, { claims: { [DEV_CLAIM]: { text: devClaim(NOW), mtimeMs: NOW } }, listed: [{ name: 'downbeat-deck', plugin: 'downbeat-dev' }] })
    await moveTo(session, STATES.stageBlocked)
    await moveTo(session, STATES.awaitingMerge)
    expect(session.seen.notifications).toEqual([])
  })

  test('with the deck off raises none', { options: { deck: 'off' } }, async ($, on) => {
    const session = await startSession($, on, STATES.running)
    await moveTo(session, STATES.stageBlocked)
    await moveTo(session, STATES.awaitingMerge)
    expect(session.seen.notifications).toEqual([])
  })

  test('a headless session raises none', async ($, on) => {
    const session = await startSession($, on, STATES.running, { isInteractive: false })
    writeRun(session.files, RUN_ID, journalText(RUN_ID, STATES.stageBlocked), session.clock.now())
    await turnEnds($, session.clock, 'headless-turn')
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(session.seen.notifications).toEqual([])
  })

  test('the first scan of a session that finds the run already blocked raises none', async ($, on) => {
    const session = await startSession($, on, STATES.stageBlocked, { questions: questionsText('Q1') })
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(session.seen.notifications).toEqual([])
  })

  test('a reload while stage 2 stays blocked raises none for that block', async ($, on) => {
    const session = await startSession($, on, STATES.stageBlocked, { store: { attention: STORED_AFTER_FIRST_BLOCK } })
    await rescan(session)
    await session.clock.advance(DISCOVERY_WAIT_MS)
    expect(session.seen.notifications).toEqual([])
  })
})

const run = (over: Partial<DownbeatProgressRun>): DownbeatProgressRun => ({
  id: RUN_ID, plan: 'demo-plan', checkout: ROOT, runDir: runDirOf(RUN_ID), status: 'running', liveness: 'live', isBound: false, lastActivityMs: NOW,
  waves: [], isWaveOrderKnown: true, stages: [], claims: [], events: [], dispatches: 0, merged: 0, total: 2, ...over,
})

const stage = (id: string, status: DownbeatProgressRun['stages'][number]['status']): DownbeatProgressRun['stages'][number] => ({
  id, title: `Stage ${id}`, status, round: 0, open: { blocker: 0, major: 0 }, notes: 0, panel: [], verdicts: { pass: 0, changes: 0, incomplete: 0, pending: 0 },
})

const snapshotOf = (runs: DownbeatProgressRun[], over: Partial<DownbeatProgressSnapshot> = {}): DownbeatProgressSnapshot => ({
  scannedAt: NOW, root: ROOT, checkouts: [ROOT], runs, problems: [], ...over,
})

const keysOf = (marks: readonly AttentionMark[]) => marks.map(mark => mark.key)

describe('marks', () => {
  test('names each condition by run, stage and role, never by time', () => {
    const marks = attentionMarks(snapshotOf([
      run({ status: 'blocked', stages: [stage('1', 'blocked'), stage('2', 'running')], claims: [{ stage: '2', kind: 'dispatch', role: 'security', state: 'stopped' }, { stage: '2', kind: 'dispatch', role: 'implementer', state: 'running' }] }),
      run({ id: OTHER_RUN_ID, plan: 'other-plan', status: 'blocked', error: 'Environment setup failed' }),
      run({ id: 'third-plan-0123456789ab', plan: 'third-plan', status: 'awaiting-merge', questions: { ids: ['Q2', 'Q1'], modifiedMs: NOW } }),
      run({ id: 'fourth-plan-0123456789ab', plan: 'fourth-plan', questions: { ids: [], modifiedMs: NOW } }),
    ]), CONTEXT)
    expect(keysOf(marks)).toEqual([
      `${RUN_ID}:stage:1:blocked`, `${RUN_ID}:stage:2:stopped:security`, `${OTHER_RUN_ID}:run:blocked`, 'third-plan-0123456789ab:awaiting-merge',
      'third-plan-0123456789ab:question:Q2', 'third-plan-0123456789ab:question:Q1', 'fourth-plan-0123456789ab:questions',
    ])
    expect(marks.map(mark => mark.kind)).toEqual(['stage-blocked', 'worker-stopped', 'run-blocked', 'awaiting-merge', 'question-queued', 'question-queued', 'question-queued'])
    expect(marks[2]?.text).toBe('other-plan: run blocked: Environment setup failed. /downbeat-deck shows why')
    expect(marks.slice(4).map(mark => mark.text)).toEqual([
      'third-plan: question Q2 queued in questions.md · 7 Questions', 'third-plan: question Q1 queued in questions.md · 7 Questions',
      'fourth-plan: questions queued in questions.md · 7 Questions',
    ])
  })

  test('keeps a question toast under 200 characters with no control, bidi or zero-width character and no pressable URL', () => {
    const marks = attentionMarks(snapshotOf([
      run({ plan: `long-${'p'.repeat(300)}`, questions: { ids: ['Q9999', `Q1 \u202esee https://evil.example/x\u200b ${'q'.repeat(300)}`], modifiedMs: NOW } }),
    ]), CONTEXT)
    expect(marks).toHaveLength(2)
    for (const mark of marks) {
      expect(mark.text.length).toBeLessThan(200)
      expect(mark.text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/)
      expect(mark.text).not.toMatch(/https?:\/\//)
    }
  })

  test('marks no condition or question of a run of unknown status or a dormant run, only that its questions.md was not read', () => {
    const marks = attentionMarks(snapshotOf([
      run({ status: 'unknown', stages: [stage('2', 'blocked')], questions: { ids: ['Q1'], modifiedMs: NOW } }),
      run({ id: OTHER_RUN_ID, status: 'blocked', liveness: 'dormant', stages: [stage('2', 'blocked')], questions: { ids: [], modifiedMs: NOW } }),
    ]), CONTEXT)
    expect(marks).toEqual([
      { key: `${RUN_ID}:questions:unread:${NOW}`, kind: 'questions-unread', runId: RUN_ID, text: '', notice: '' },
      { key: `${OTHER_RUN_ID}:questions:unread:${NOW}`, kind: 'questions-unread', runId: OTHER_RUN_ID, text: '', notice: '' },
    ])
  })

  test('marks as not read the questions.md of a run read whole that was not read whole, and each run directory that did not read', () => {
    const marks = attentionMarks(snapshotOf([run({ isQuestionsFileUnread: true }), run({ id: OTHER_RUN_ID })], { unreadRunIds: ['third-plan-0123456789ab'], scannedAt: NOW + SECOND }), CONTEXT)
    expect(keysOf(marks)).toEqual([`${RUN_ID}:questions:unread:${NOW + SECOND}`, `third-plan-0123456789ab:questions:unread:${NOW + SECOND}`])
  })

  test('names no command for a run awaiting merge the finalize fill does not offer', () => {
    const [mark] = attentionMarks(snapshotOf([run({ id: 'not a run id', plan: 'odd', status: 'awaiting-merge' })]), CONTEXT)
    expect(mark?.text).toBe('odd: every stage passed, awaiting merge')
  })
})

describe('step', () => {
  const blockedMark: AttentionMark = { key: BLOCKED_KEY, kind: 'stage-blocked', runId: RUN_ID, text: 'blocked', notice: 'blocked' }
  const THIRD_RUN_ID = 'third-plan-0123456789ab'
  const unreadKey = (runId: string, scannedAt: number) => `${runId}:questions:unread:${scannedAt}`
  /** The questions a run's questions.md lists, modified at `modifiedMs`: an hour before the baseline unless given. */
  const asked = (ids: string[], modifiedMs = NOW - HOUR) => ({ ids, modifiedMs })
  /** One step over a scan of `runs`, its marks drawn from the snapshot those runs and `over` make. */
  const stepOver = (previous: ReadonlySet<string> | undefined, runs: DownbeatProgressRun[], over: Partial<DownbeatProgressSnapshot> = {}) =>
    attentionStep(previous, attentionMarks(snapshotOf(runs, over), CONTEXT), runs)

  test('a baseline toasts nothing and sees the current keys', () => {
    expect(attentionStep(undefined, [blockedMark], [run({})])).toEqual({ toasts: [], seen: new Set([BLOCKED_KEY]) })
  })

  test('a condition that cleared on a run read whole toasts again when it returns', () => {
    const cleared = attentionStep(new Set([BLOCKED_KEY]), [], [run({})])
    expect(cleared.seen).toEqual(new Set())
    expect(attentionStep(cleared.seen, [blockedMark], [run({})]).toasts).toEqual([blockedMark])
  })

  test('keeps the keys of a run listed with status unknown or missing, and drops those of a run read whole', () => {
    const previous = new Set([BLOCKED_KEY, `${OTHER_RUN_ID}:run:blocked`, 'gone-plan-0123456789ab:awaiting-merge'])
    const step = attentionStep(previous, [], [run({ status: 'unknown' }), run({ id: OTHER_RUN_ID })])
    expect([...step.seen]).toEqual([BLOCKED_KEY, 'gone-plan-0123456789ab:awaiting-merge'])
  })

  test('keeps every question key seen before, of a run read whole that no longer shows the question too', () => {
    const previous = new Set([BLOCKED_KEY, questionKey('Q1'), `${RUN_ID}:questions`, `${OTHER_RUN_ID}:question:Q4`])
    const step = attentionStep(previous, [], [run({}), run({ id: OTHER_RUN_ID })])
    expect([...step.seen]).toEqual([questionKey('Q1'), `${RUN_ID}:questions`, `${OTHER_RUN_ID}:question:Q4`])
    const questionMark: AttentionMark = { key: questionKey('Q1'), kind: 'question-queued', runId: RUN_ID, text: 'q1', notice: 'q1' }
    expect(attentionStep(step.seen, [questionMark], [run({})]).toasts).toEqual([])
  })

  test('takes in the questions of a run the baseline did not read once a scan reads them unchanged since, then toasts the next', () => {
    const unreadRuns = [run({ liveness: 'dormant' }), run({ id: OTHER_RUN_ID, isQuestionsFileUnread: true })]
    const baseline = stepOver(undefined, unreadRuns, { unreadRunIds: [THIRD_RUN_ID] })
    expect([...baseline.seen]).toEqual([unreadKey(RUN_ID, NOW), unreadKey(OTHER_RUN_ID, NOW), unreadKey(THIRD_RUN_ID, NOW)])
    const stillUnread = stepOver(baseline.seen, unreadRuns, { unreadRunIds: [THIRD_RUN_ID], scannedAt: NOW + MINUTE })
    expect(stillUnread).toEqual({ toasts: [], seen: baseline.seen })
    const readRuns = [run({ questions: asked(['Q1', 'Q2'], NOW) }), run({ id: OTHER_RUN_ID, questions: asked(['Q1']) }), run({ id: THIRD_RUN_ID, questions: asked([]) })]
    const firstRead = stepOver(stillUnread.seen, readRuns, { scannedAt: NOW + 2 * MINUTE })
    expect(firstRead.toasts).toEqual([])
    expect([...firstRead.seen]).toEqual([questionKey('Q1'), questionKey('Q2'), `${OTHER_RUN_ID}:question:Q1`, `${THIRD_RUN_ID}:questions`])
    const next = stepOver(firstRead.seen, [run({ questions: asked(['Q1', 'Q2', 'Q3'], NOW + 3 * MINUTE) }), ...readRuns.slice(1)], { scannedAt: NOW + 3 * MINUTE })
    expect(keysOf(next.toasts)).toEqual([questionKey('Q3')])
  })

  test('toasts only the last question of a questions.md modified after the baseline when the session first reads it', () => {
    const baseline = stepOver(undefined, [run({ liveness: 'dormant' }), run({ id: OTHER_RUN_ID, liveness: 'dormant' })])
    const firstRead = stepOver(baseline.seen, [run({ questions: asked(['Q1', 'Q2', 'Q3'], NOW + 1) }), run({ id: OTHER_RUN_ID, questions: asked([], NOW + 1) })], { scannedAt: NOW + MINUTE })
    expect(keysOf(firstRead.toasts)).toEqual([questionKey('Q3'), `${OTHER_RUN_ID}:questions`])
    expect([...firstRead.seen]).toEqual([questionKey('Q1'), questionKey('Q2'), questionKey('Q3'), `${OTHER_RUN_ID}:questions`])
  })

  test('keeps a run\'s unread-questions key while its questions.md does not read whole, and takes its questions in once it does', () => {
    const baseline = stepOver(undefined, [run({ isQuestionsFileUnread: true })])
    const torn = stepOver(baseline.seen, [run({ isQuestionsFileUnread: true })], { scannedAt: NOW + MINUTE })
    expect(torn).toEqual({ toasts: [], seen: new Set([unreadKey(RUN_ID, NOW)]) })
    const whole = stepOver(torn.seen, [run({ questions: asked(['Q1', 'Q2']) })], { scannedAt: NOW + 2 * MINUTE })
    expect(whole).toEqual({ toasts: [], seen: new Set([questionKey('Q1'), questionKey('Q2')]) })
  })

  test('drops a run\'s unread-questions key once a scan reads that it has no questions.md, so a question queued after it toasts', () => {
    const baseline = stepOver(undefined, [run({}), run({ id: OTHER_RUN_ID, liveness: 'dormant' })])
    expect([...baseline.seen]).toEqual([unreadKey(OTHER_RUN_ID, NOW)])
    const read = stepOver(baseline.seen, [run({}), run({ id: OTHER_RUN_ID })])
    expect([...read.seen]).toEqual([])
    const queued = stepOver(read.seen, [run({}), run({ id: OTHER_RUN_ID, questions: asked(['Q1']) })])
    expect(keysOf(queued.toasts)).toEqual([`${OTHER_RUN_ID}:question:Q1`])
  })

  test('keeps every key the current scan marks however many there are, so none toasts again', () => {
    const conditions = Array.from({ length: 300 }, (_, index): AttentionMark => ({ key: `${RUN_ID}:stage:${index}:blocked`, kind: 'stage-blocked', runId: RUN_ID, text: `s${index}`, notice: `s${index}` }))
    const questions = Array.from({ length: 400 }, (_, index): AttentionMark => ({ key: questionKey(`Q${index + 1}`), kind: 'question-queued', runId: RUN_ID, text: `q${index}`, notice: `q${index}` }))
    const baseline = attentionStep(undefined, [...conditions, ...questions], [run({})])
    const again = attentionStep(baseline.seen, [...conditions, ...questions], [run({})])
    expect(again.toasts).toHaveLength(0)
    expect(again.seen.size).toBe(700)
  })

  test('drops only carried keys of runs gone from the snapshot, past each group\'s own bound, the oldest first', () => {
    const listedConditions = Array.from({ length: 300 }, (_, index) => `${RUN_ID}:stage:${index}:blocked`)
    const goneConditions = Array.from({ length: 300 }, (_, index) => `gone-plan-0123456789ab:stage:${index}:blocked`)
    const goneQuestions = Array.from({ length: 1_100 }, (_, index) => `gone-plan-0123456789ab:question:Q${index}`)
    const previous = new Set([...listedConditions, ...goneConditions, unreadKey(OTHER_RUN_ID, NOW - HOUR), ...goneQuestions])
    const step = stepOver(previous, [run({ status: 'unknown' })], { unreadRunIds: [OTHER_RUN_ID] })
    expect([...step.seen]).toEqual([...listedConditions, unreadKey(OTHER_RUN_ID, NOW - HOUR), ...goneQuestions.slice(0, ATTENTION_QUESTION_KEYS_KEPT - 1)])
  })

  test('keeps at most 256 keys, the current ones first', () => {
    const previous = new Set(Array.from({ length: 300 }, (_, index) => `gone-plan-0123456789ab:stage:${index}:blocked`))
    const step = attentionStep(previous, [blockedMark], [run({})])
    expect(step.seen.size).toBe(ATTENTION_KEYS_KEPT)
    expect([...step.seen][0]).toBe(BLOCKED_KEY)
  })

  test('raises at most three toasts, the third counting the rest', () => {
    const marks = Array.from({ length: 4 }, (_, index): AttentionMark => ({ key: `k${index}`, kind: 'stage-blocked', runId: RUN_ID, text: `t${index}`, notice: `t${index}` }))
    expect(attentionToastTexts(marks.slice(0, 3), 'downbeat-deck')).toEqual(['t0', 't1', 't2'])
    expect(attentionToastTexts(marks, 'downbeat-runs')).toEqual(['t0', 't1', '2 more Downbeat runs need attention: /downbeat-runs'])
  })
})

describe('store value', () => {
  test('reads a session\'s keys, and nothing from a missing, malformed or other-schema value', () => {
    expect(seenOfSession({ schema: 1, sessions: { [SID]: { at: isoTime(NOW), seen: [BLOCKED_KEY, 7] } } }, SID)).toEqual(new Set([BLOCKED_KEY]))
    expect(seenOfSession({ schema: 1, sessions: { [SID]: { at: isoTime(NOW), seen: [] } } }, NEXT_SID)).toBeUndefined()
    expect(seenOfSession(undefined, SID)).toBeUndefined()
    expect(seenOfSession('torn', SID)).toBeUndefined()
    expect(seenOfSession({ schema: 2, sessions: { [SID]: { at: isoTime(NOW), seen: [] } } }, SID)).toBeUndefined()
    expect(seenOfSession({ schema: 1, sessions: { [SID]: { at: isoTime(NOW), seen: 'k' } } }, SID)).toBeUndefined()
  })

  test('replaces the session\'s entry, keeps another session\'s and drops one older than a day', () => {
    const stored = {
      schema: 1,
      sessions: {
        [SID]: { at: isoTime(NOW - MINUTE), seen: ['old'] },
        [NEXT_SID]: { at: isoTime(NOW - ATTENTION_KEPT_MS), seen: ['kept'] },
        'stale-session': { at: isoTime(NOW - ATTENTION_KEPT_MS - SECOND), seen: ['stale'] },
        'torn-session': 'not an entry',
      },
    }
    expect(attentionStoreValue(stored, SID, new Set([BLOCKED_KEY]), NOW)).toEqual({
      schema: 1, sessions: { [NEXT_SID]: { at: isoTime(NOW - ATTENTION_KEPT_MS), seen: ['kept'] }, [SID]: { at: isoTime(NOW), seen: [BLOCKED_KEY] } },
    })
    expect(attentionStoreValue({ schema: 2, sessions: stored.sessions }, SID, new Set(), NOW)).toEqual({ schema: 1, sessions: { [SID]: { at: isoTime(NOW), seen: [] } } })
  })

  test('keeps at most 4,096 keys per session in the order given, written or read', () => {
    const keys = Array.from({ length: ATTENTION_STORED_KEYS_MOST + 100 }, (_, index) => `k${index}`)
    const value = attentionStoreValue(undefined, SID, new Set(keys), NOW)
    expect(value.sessions[SID]?.seen).toEqual(keys.slice(0, ATTENTION_STORED_KEYS_MOST))
    expect([...seenOfSession({ schema: 1, sessions: { [SID]: { at: isoTime(NOW), seen: keys } } }, SID) ?? []]).toEqual(keys.slice(0, ATTENTION_STORED_KEYS_MOST))
  })

  test('keeps more than 256 keys a step kept, so a reload toasts none of them again', () => {
    const keys = Array.from({ length: 700 }, (_, index) => index < 300 ? `${RUN_ID}:stage:${index}:blocked` : questionKey(`Q${index}`))
    const value = attentionStoreValue(undefined, SID, new Set(keys), NOW)
    expect(seenOfSession(value, SID)).toEqual(new Set(keys))
  })
})

describe('notices', () => {
  const MARKED_RUNS = [
    run({ status: 'blocked', stages: [{ ...stage('1', 'blocked'), error: REVIEW_BLOCKED, review: 'blocked', round: 2 }, stage('2', 'running')], claims: [{ stage: '2', kind: 'dispatch', role: 'security', state: 'stopped' }] }),
    run({ id: OTHER_RUN_ID, plan: 'other-plan', status: 'blocked', error: 'Environment setup failed' }),
    run({ id: 'third-plan-0123456789ab', plan: 'third-plan', runDir: runDirOf('third-plan-0123456789ab'), status: 'awaiting-merge', questions: { ids: ['Q2'], modifiedMs: NOW } }),
    run({ id: 'fourth-plan-0123456789ab', plan: 'fourth-plan', runDir: runDirOf('fourth-plan-0123456789ab'), liveness: 'dormant' }),
  ]

  test('words each mark\'s notice as its toast with the run\'s error left out, and a questions.md not read with none', () => {
    const marks = attentionMarks(snapshotOf(MARKED_RUNS), CONTEXT)
    expect(marks.map(mark => [mark.kind, mark.text, mark.notice])).toEqual([
      ['stage-blocked', `demo-plan: stage 1 blocked in review round 2: ${REVIEW_BLOCKED}. /downbeat-deck shows why`, 'demo-plan: stage 1 blocked in review round 2. /downbeat-deck shows why'],
      ['worker-stopped', 'demo-plan: stage 2 security stopped without a result; the run needs a reconcile', 'demo-plan: stage 2 security stopped without a result; the run needs a reconcile'],
      ['run-blocked', 'other-plan: run blocked: Environment setup failed. /downbeat-deck shows why', 'other-plan: run blocked. /downbeat-deck shows why'],
      ['awaiting-merge', 'third-plan: every stage passed, awaiting merge: /downbeat:finalize-plan third-plan-0123456789ab', 'third-plan: every stage passed, awaiting merge: /downbeat:finalize-plan third-plan-0123456789ab'],
      ['question-queued', 'third-plan: question Q2 queued in questions.md · 7 Questions', 'third-plan: question Q2 queued in questions.md · 7 Questions'],
      ['questions-unread', '', ''],
    ])
  })

  test('keeps a notice under 200 characters and free of the error, however long the plan and the error run', () => {
    const [mark] = attentionMarks(snapshotOf([run({ plan: `long-${'p'.repeat(300)}`, status: 'blocked', error: `password: hunter2 ${'word '.repeat(80)}` })]), CONTEXT)
    expect(mark?.notice.length).toBeLessThan(200)
    expect(mark?.notice).not.toMatch(/hunter2|word/)
    expect(mark?.notice).toMatch(/^long-p+…: run blocked\. \/downbeat-deck shows why$/)
  })

  test('raises nothing without a mark of a notified kind, the one mark\'s notice, and a count of two or more', () => {
    const marks = attentionMarks(snapshotOf(MARKED_RUNS), CONTEXT)
    const ofKind = (kind: string) => marks.filter(mark => mark.kind === kind)
    expect(attentionNotificationText([], 'downbeat-deck')).toBeUndefined()
    expect(attentionNotificationText([...ofKind('worker-stopped'), ...ofKind('questions-unread')], 'downbeat-deck')).toBeUndefined()
    expect(attentionNotificationText([...ofKind('worker-stopped'), ...ofKind('run-blocked')], 'downbeat-deck')).toBe('other-plan: run blocked. /downbeat-deck shows why')
    expect(attentionNotificationText(ofKind('question-queued'), 'downbeat-deck')).toBe('third-plan: question Q2 queued in questions.md · 7 Questions')
    expect(attentionNotificationText(marks, 'downbeat-runs')).toBe('4 Downbeat updates need attention: /downbeat-runs')
  })
})
