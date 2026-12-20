// The run transitions that need the person, raised once each as a toast by the install that draws the deck, and each
// question newly queued in a run's questions.md. A scan yields the conditions present now (marks, each keyed by its
// condition, never a time) and names each run whose questions.md it did not read; a mark toasts when its key was not
// seen before. A question has no cleared state, so its key is kept once seen. When the session first reads the
// questions.md of a run its first scan could not read, the questions in it are taken in without a toast, all but the
// last of a file modified since that scan. What was seen survives a module reload in the plugin's store, keyed by
// session. Each mark also carries a notice: its toast without the run's error, the only words of it a native
// notification may carry, since a notification leaves the terminal. Pure: the progress mod reads the store, raises the
// toasts and the notification and writes the store back.
import type { DownbeatProgressRun as Run, DownbeatProgressSnapshot as Snapshot } from '../progress/types.ts'
import { isObject, milliseconds } from '../../scripts/lib/checkpoint-protocol.ts'
import { isoTime } from '../checkpoint/protocol.ts'
import { fillOffer } from './actions.ts'
import { clip, displayWidth, safeText } from './layout.ts'
import { inertText } from './links.ts'

export type AttentionKind = 'stage-blocked' | 'run-blocked' | 'worker-stopped' | 'awaiting-merge' | 'question-queued'

/** The kind of the mark naming a run whose questions.md a scan did not read. */
const QUESTIONS_UNREAD = 'questions-unread'

/**
 * What a scan names: a toast's subject, keyed by its condition, or a run whose questions.md the scan did not read
 * (kind `questions-unread`, keyed by the scan's time, its text and notice empty), which never toasts. `notice` is the
 * toast's text without the run's error: the plan name, stage id, review round, question id, finalize command and
 * fixed words alone.
 */
export type AttentionMark = { key: string; kind: AttentionKind | typeof QUESTIONS_UNREAD; runId: string; text: string; notice: string }

export type AttentionContext = { pluginName: string; sessionRoot: string; commandName: string }

/** The `$.store` key the seen keys live under. */
export const ATTENTION_STORE_KEY = 'attention'
/** How long each attention toast stays. */
export const ATTENTION_TOAST_MS = 10_000
/** Toasts one scan raises at most; past it the last one counts the rest. */
export const ATTENTION_TOASTS_PER_SCAN = 3
/**
 * The kinds that wait on the person and so raise a native notification as well as a toast. A stopped worker does not:
 * a reconcile heals it, and one left unhealed blocks its stage, which notifies.
 */
export const NOTIFY_KINDS: ReadonlySet<AttentionKind> = new Set(['stage-blocked', 'run-blocked', 'awaiting-merge', 'question-queued'])
/**
 * The condition keys (of every kind but a question's) a session keeps: every key the current scan marks and every one
 * of a run the snapshot names stays, and those of runs gone from it only while the condition keys number fewer than
 * this, the oldest dropped first.
 */
export const ATTENTION_KEYS_KEPT = 256
/**
 * The question and unread-questions keys a session keeps, by the rule of ATTENTION_KEYS_KEPT but counted apart: a
 * question key stays once seen, so neither group may crowd the other out.
 */
export const ATTENTION_QUESTION_KEYS_KEPT = 1024
/**
 * The most keys the store holds for one session, read or written, the first in the order given: a ceiling against a
 * stored value no step wrote, far above what the bounds above keep short of hundreds of live runs.
 */
export const ATTENTION_STORED_KEYS_MOST = 4096
/** Each store write drops the entries of sessions not written for this long. */
export const ATTENTION_KEPT_MS = 24 * 60 * 60_000

const ATTENTION_SCHEMA = 1
/** A toast stays under 200 characters. */
const TOAST_MOST_COLUMNS = 199
const PLAN_MOST_COLUMNS = 60
const NAME_MOST_COLUMNS = 24

export type AttentionStore = { schema: typeof ATTENTION_SCHEMA; sessions: Record<string, { at: string; seen: string[] }> }

/** What one mark's wording draws from: run data already made safe to draw, and the commands to name. */
type AttentionFacts = {
  plan: string
  commandName: string
  stageId?: string
  reviewRound?: number
  role?: string
  /** The stage's or run's error, made safe to draw but not yet clipped. */
  error?: string
  finalizeCommand?: string
  /** A queued question's id; absent for a questions.md that names no question. */
  questionId?: string
}

/** A toast's words: those before the error, the error, clipped to the room the others leave, and those after it. */
type Wording = { before: string; error?: string; after: string }

const WORDING: Record<AttentionKind, (facts: AttentionFacts) => Wording> = {
  'stage-blocked': facts => ({
    before: `${facts.plan}: stage ${facts.stageId} blocked${facts.reviewRound === undefined ? '' : ` in review round ${facts.reviewRound}`}`,
    ...(facts.error ? { error: facts.error } : {}),
    after: `. /${facts.commandName} shows why`,
  }),
  'run-blocked': facts => ({
    before: `${facts.plan}: run blocked`,
    ...(facts.error ? { error: facts.error } : {}),
    after: `. /${facts.commandName} shows why`,
  }),
  'worker-stopped': facts => ({
    before: `${facts.plan}: stage ${facts.stageId} ${facts.role} stopped without a result; the run needs a reconcile`,
    after: '',
  }),
  'awaiting-merge': facts => ({
    before: `${facts.plan}: every stage passed, awaiting merge${facts.finalizeCommand ? `: ${facts.finalizeCommand}` : ''}`,
    after: '',
  }),
  'question-queued': facts => ({
    before: `${facts.plan}: ${facts.questionId ? `question ${facts.questionId}` : 'questions'} queued in questions.md · 7 Questions`,
    after: '',
  }),
}

/** Run data drawn in a toast: made safe to draw on one row, then every URL in it defanged, in that order. */
const drawable = (value: string): string => inertText(safeText(value))

const clippedDrawable = (value: string, columns: number): string => clip(drawable(value), columns)

/** One plain line under 200 characters, the error clipped to the room the other words leave. */
function toastText(wording: Wording): string {
  if (!wording.error) return clip(`${wording.before}${wording.after}`, TOAST_MOST_COLUMNS)
  const room = TOAST_MOST_COLUMNS - displayWidth(`${wording.before}: ${wording.after}`)
  return clip(`${wording.before}: ${clip(wording.error, Math.max(room, 1))}${wording.after}`, TOAST_MOST_COLUMNS)
}

function attentionMark(kind: AttentionKind, key: string, run: Run, facts: AttentionFacts): AttentionMark {
  const wording = WORDING[kind](facts)
  return { key, kind, runId: run.id, text: toastText(wording), notice: toastText({ before: wording.before, after: wording.after }) }
}

/** Whether a scan can say what a run needs: it was read whole, with a status Downbeat writes, and is not dormant. */
function isJudged(run: Run): boolean {
  return run.status !== 'unknown' && run.liveness !== 'dormant'
}

function finalizeCommand(run: Run, context: AttentionContext): string | undefined {
  const offer = fillOffer('finalize', run, { sessionRoot: context.sessionRoot, pluginName: context.pluginName })
  return offer.isOffered ? drawable(offer.text) : undefined
}

function runMarks(run: Run, context: AttentionContext): AttentionMark[] {
  const base = { plan: clippedDrawable(run.plan, PLAN_MOST_COLUMNS), commandName: context.commandName }
  const blockedStages = run.stages.filter(stage => stage.status === 'blocked')
  const marks = blockedStages.map(stage => attentionMark('stage-blocked', `${run.id}:stage:${stage.id}:blocked`, run, {
    ...base,
    stageId: clippedDrawable(stage.id, NAME_MOST_COLUMNS),
    ...(stage.review === 'blocked' ? { reviewRound: stage.round } : {}),
    ...(stage.error ? { error: drawable(stage.error) } : {}),
  }))
  if (run.status === 'blocked' && blockedStages.length === 0) {
    marks.push(attentionMark('run-blocked', `${run.id}:run:blocked`, run, { ...base, ...(run.error ? { error: drawable(run.error) } : {}) }))
  }
  for (const claim of run.claims) {
    if (claim.kind !== 'dispatch' || claim.state !== 'stopped') continue
    const role = claim.role ?? 'worker'
    marks.push(attentionMark('worker-stopped', `${run.id}:stage:${claim.stage}:stopped:${role}`, run, {
      ...base, stageId: clippedDrawable(claim.stage, NAME_MOST_COLUMNS), role: clippedDrawable(role, NAME_MOST_COLUMNS),
    }))
  }
  if (run.status === 'awaiting-merge') {
    const command = finalizeCommand(run, context)
    marks.push(attentionMark('awaiting-merge', `${run.id}:awaiting-merge`, run, { ...base, ...(command ? { finalizeCommand: command } : {}) }))
  }
  return [...marks, ...questionMarks(run, base)]
}

/**
 * A mark per question id queued in the run's questions.md, or one for the file when it holds text but no question id.
 * The wording names the plan and the id only: a heading is free text, which no toast carries.
 */
function questionMarks(run: Run, base: AttentionFacts): AttentionMark[] {
  const { questions } = run
  if (!questions) return []
  if (questions.ids.length === 0) return [attentionMark('question-queued', `${run.id}:questions`, run, base)]
  return questions.ids.map(id => attentionMark('question-queued', `${run.id}:question:${id}`, run, { ...base, questionId: clippedDrawable(id, NAME_MOST_COLUMNS) }))
}

/**
 * What a scan names: the conditions that need the person now, over every run the scan read whole with a status
 * Downbeat writes and that is not dormant (a blocked stage, a run blocked with no stage blocked, a dispatched worker
 * stopped without a result, a run awaiting merge, and each question queued in questions.md), one mark per key; then a
 * `questions-unread` mark for each run whose questions.md the scan did not read: listed but not judged, judged with a
 * questions.md not read whole, or a run directory it could not read at all.
 */
export function attentionMarks(snapshot: Snapshot, context: AttentionContext): AttentionMark[] {
  const marks = new Map<string, AttentionMark>()
  for (const mark of snapshot.runs.filter(isJudged).flatMap(run => runMarks(run, context))) {
    if (!marks.has(mark.key)) marks.set(mark.key, mark)
  }
  return [...marks.values(), ...unreadQuestionsMarks(snapshot)]
}

function unreadQuestionsMarks(snapshot: Snapshot): AttentionMark[] {
  const listedUnread = snapshot.runs.filter(run => !isJudged(run) || run.isQuestionsFileUnread).map(run => run.id)
  const runIds = new Set([...listedUnread, ...snapshot.unreadRunIds ?? []])
  return [...runIds].map((runId): AttentionMark => ({ key: unreadQuestionsKey(runId, snapshot.scannedAt), kind: QUESTIONS_UNREAD, runId, text: '', notice: '' }))
}

const runIdOfKey = (key: string): string => key.slice(0, key.indexOf(':'))

/** A queued question's key, `<runId>:question:<id>`, or `<runId>:questions` for a questions.md that names none. */
const QUESTION_KEY = /^[^:]+:(?:question:.+|questions)$/

/**
 * The key of a run whose questions.md the session's first scan did not read, `<runId>:questions:unread:<ms>`, `<ms>`
 * that scan's time. Kept until a scan reads the run's questions.md or finds it has none.
 */
const UNREAD_QUESTIONS_KEY = /^([^:]+):questions:unread:(\d+)$/

const unreadQuestionsKey = (runId: string, scannedAt: number): string => `${runId}:questions:unread:${scannedAt}`

/** The run and the session's first scan an unread-questions key names; undefined for any other key. */
function unreadQuestionsOf(key: string): { runId: string; since: number } | undefined {
  const match = UNREAD_QUESTIONS_KEY.exec(key)
  return match?.[1] !== undefined && match[2] !== undefined ? { runId: match[1], since: Number(match[2]) } : undefined
}

const isQuestionKey = (key: string): boolean => QUESTION_KEY.test(key)

const isUnreadQuestionsKey = (key: string): boolean => UNREAD_QUESTIONS_KEY.test(key)

const isUnreadQuestionsMark = (mark: AttentionMark): boolean => mark.kind === QUESTIONS_UNREAD

type KeyGroup = 'condition' | 'question'

const groupOf = (key: string): KeyGroup => isQuestionKey(key) || isUnreadQuestionsKey(key) ? 'question' : 'condition'

/**
 * The question marks of each run whose questions.md this scan reads first since the session's first scan could not,
 * taken in without a toast: all of them, but the last in file order when the file changed after that first scan.
 */
function questionsTakenIn(marks: readonly AttentionMark[], previous: ReadonlySet<string>, questionsRead: ReadonlySet<string>, runs: readonly Run[]): Set<string> {
  const takenIn = new Set<string>()
  for (const key of previous) {
    const unread = unreadQuestionsOf(key)
    if (!unread || !questionsRead.has(unread.runId)) continue
    const runQuestions = marks.filter(mark => mark.kind === 'question-queued' && mark.runId === unread.runId)
    const modifiedMs = runs.find(run => run.id === unread.runId)?.questions?.modifiedMs
    const announced = modifiedMs !== undefined && modifiedMs > unread.since ? runQuestions.at(-1) : undefined
    for (const mark of runQuestions) if (mark !== announced) takenIn.add(mark.key)
  }
  return takenIn
}

/**
 * The keys seen after a scan: the current ones, then the carried ones in the order seen before. A carried key of a run
 * the scan names stays; one of a run gone from it stays only while its group, conditions or questions, holds fewer
 * keys than its bound, so the oldest of those go first and no key the scan marks ever goes.
 */
function keptKeys(current: readonly string[], carried: readonly string[], named: ReadonlySet<string>): Set<string> {
  const isNamed = (key: string): boolean => named.has(runIdOfKey(key))
  const room: Record<KeyGroup, number> = { condition: ATTENTION_KEYS_KEPT, question: ATTENTION_QUESTION_KEYS_KEPT }
  for (const key of new Set([...current, ...carried.filter(isNamed)])) room[groupOf(key)] -= 1
  const kept = new Set(current)
  for (const key of carried) {
    if (kept.has(key)) continue
    if (!isNamed(key)) {
      const group = groupOf(key)
      if (room[group] <= 0) continue
      room[group] -= 1
    }
    kept.add(key)
  }
  return kept
}

/**
 * One scan's toasts and the keys seen after it. With nothing seen before (`previous` undefined) the scan is a
 * baseline: it toasts nothing, and keeps the key of each `questions-unread` mark, which records the baseline's time.
 * Otherwise a mark toasts when its key was not seen; what is seen is the current keys, then the keys seen before of
 * every run this scan cannot judge (listed with status unknown, dormant, or missing from the snapshot after a bad
 * read), so a run that reads again later does not toast again; every question key seen before, so a question a torn,
 * cut or rewritten questions.md hid for a while never toasts again; and each unread-questions key until a scan reads
 * its run's questions.md or finds none. The questions of that first read are taken in without a toast, but the last
 * of a questions.md modified after the baseline. A condition that cleared on a run read whole and comes back toasts
 * again. What is kept is bounded as keptKeys says.
 */
export function attentionStep(previous: ReadonlySet<string> | undefined, marks: readonly AttentionMark[], runs: readonly Run[]): { toasts: AttentionMark[]; seen: Set<string> } {
  const unreadMarks = marks.filter(isUnreadQuestionsMark)
  const toastable = marks.filter(mark => !isUnreadQuestionsMark(mark))
  const current = toastable.map(mark => mark.key)
  if (!previous) return { toasts: [], seen: new Set([...current, ...unreadMarks.map(mark => mark.key)]) }
  const unreadNow = new Set(unreadMarks.map(mark => mark.runId))
  const judged = new Set(runs.filter(isJudged).map(run => run.id))
  const questionsRead = new Set([...judged].filter(runId => !unreadNow.has(runId)))
  const isCarried = (key: string): boolean => {
    if (isQuestionKey(key)) return true
    if (isUnreadQuestionsKey(key)) return !questionsRead.has(runIdOfKey(key))
    return !judged.has(runIdOfKey(key))
  }
  const takenIn = questionsTakenIn(toastable, previous, questionsRead, runs)
  const toasts = toastable.filter(mark => !previous.has(mark.key) && !takenIn.has(mark.key))
  const named = new Set([...runs.map(run => run.id), ...unreadNow])
  return { toasts, seen: keptKeys(current, [...previous].filter(isCarried), named) }
}

/** The texts to raise for one scan's toasts: at most three, the third counting the rest when there are more. */
export function attentionToastTexts(toasts: readonly AttentionMark[], commandName: string): string[] {
  if (toasts.length <= ATTENTION_TOASTS_PER_SCAN) return toasts.map(mark => mark.text)
  const shown = toasts.slice(0, ATTENTION_TOASTS_PER_SCAN - 1).map(mark => mark.text)
  return [...shown, `${toasts.length - shown.length} more Downbeat runs need attention: /${commandName}`]
}

const isNotifyMark = (mark: AttentionMark): boolean => mark.kind !== QUESTIONS_UNREAD && NOTIFY_KINDS.has(mark.kind)

/**
 * The one notification a scan's toasts raise, if any: none without a mark of a NOTIFY_KINDS kind, that mark's notice
 * for one, and a count naming the deck's command for more.
 */
export function attentionNotificationText(toasts: readonly AttentionMark[], commandName: string): string | undefined {
  const notified = toasts.filter(isNotifyMark)
  if (notified.length === 0) return undefined
  if (notified.length === 1) return notified[0]?.notice
  return `${notified.length} Downbeat updates need attention: /${commandName}`
}

/** The stored sessions of a value in this schema, or undefined for a missing, malformed or other-schema value. */
function storedSessions(stored: unknown): Record<string, unknown> | undefined {
  if (!isObject(stored) || stored.schema !== ATTENTION_SCHEMA || !isObject(stored.sessions)) return undefined
  return stored.sessions
}

function storedSeen(entry: unknown): string[] | undefined {
  if (!isObject(entry) || !Array.isArray(entry.seen)) return undefined
  return entry.seen.filter((key): key is string => typeof key === 'string').slice(0, ATTENTION_STORED_KEYS_MOST)
}

/** The keys the session saw as the store holds them; undefined, the baseline case, when it holds none for it. */
export function seenOfSession(stored: unknown, sessionId: string): Set<string> | undefined {
  const seen = storedSeen(storedSessions(stored)?.[sessionId])
  return seen ? new Set(seen) : undefined
}

/**
 * The store's next value: this session's entry replaced by `seen` at `now`, every other session's entry kept unless
 * written more than a day before, each holding at most ATTENTION_STORED_KEYS_MOST keys in the order given.
 */
export function attentionStoreValue(stored: unknown, sessionId: string, seen: ReadonlySet<string>, now: number): AttentionStore {
  const kept = Object.entries(storedSessions(stored) ?? {}).flatMap(([otherId, entry]) => {
    const at = isObject(entry) ? milliseconds(entry.at) : undefined
    const otherSeen = storedSeen(entry)
    if (otherId === sessionId || at === undefined || !otherSeen || now - at > ATTENTION_KEPT_MS) return []
    return [[otherId, { at: isoTime(at), seen: otherSeen }] as const]
  })
  const current = [sessionId, { at: isoTime(now), seen: [...seen].slice(0, ATTENTION_STORED_KEYS_MOST) }] as const
  return { schema: ATTENTION_SCHEMA, sessions: Object.fromEntries([...kept, current]) }
}
