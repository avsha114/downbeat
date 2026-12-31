// The pure half of the deck's actions: which run an action is for, the exact command or reply text a press puts in the
// prompt, the two-press rule that protects the person's draft, and every notice an action leaves. The hooks module
// does the calls ($.prompt.read, $.prompt.fill, $.ui.copy). An action only ever fills the prompt or the clipboard: it
// never runs a command, submits a prompt or writes a file. A reply starts with `Answer to`, so the prompt never reads
// it as a command, and holds the run id and a question id alone of the run's data, each checked against its pattern.
import type { DownbeatProgressRun as Run } from '../progress/types.ts'
import type { DeckNotice, PendingFill } from './state.ts'
import { keyEntry } from './keys.ts'
import { isRunId } from '../lib/text.ts'

/** A press that fills the prompt with a command: resume or finalize. */
export type FillAction = Exclude<PendingFill['keyId'], 'reply'>

/** How long an action's notice stays. */
export const NOTICE_MS = 8_000
/** How long a first press on a draft waits for the second press that replaces it. */
export const SECOND_PRESS_MS = 5_000

const RESUMABLE_STATUSES: ReadonlySet<Run['status']> = new Set(['ready', 'running', 'blocked'])
const FINALIZABLE_STATUSES: ReadonlySet<Run['status']> = new Set(['awaiting-merge', 'merged'])
/** One prompt argument with nothing a prompt or a shell reads as more than a path: letters, digits and `._/@+,=:~-`. */
const SAFE_ARGUMENT = /^[\p{L}\p{N}._/@+,=:~-]+$/u
/** A path part the prompt reads as a file mention (`@`) or a shell as a home folder (`~`). */
const MENTION_OR_HOME = /(?:^|\/)[@~]/
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/
/** A question id as a questions.md heading gives it: `Q` and one to four digits. */
const QUESTION_ID = /^Q\d{1,4}$/

/** What `a` and the Questions tab say while the run has no questions.md that holds anything. */
export const NO_QUESTION_QUEUED = 'No question is queued.'

export type Offer = { isOffered: true; text: string } | { isOffered: false; notice: DeckNotice }

/**
 * Where a reply press came from: `a`, which answers the run's newest question, or a Reply Button, which names its
 * question, or none when it answers the whole questions.md.
 */
export type ReplyPress = { from: 'answer-key' } | { from: 'reply-button'; questionId?: string }

/** A reply a press would put in the prompt: its text, the question it answers, and what to press again over a draft. */
export type ReplyFill = { isOffered: true; text: string; questionId?: string; again: string } | { isOffered: false; notice: DeckNotice }

/** Whether a run's status takes /orchestrate --resume. */
export function isResumable(run: Run): boolean {
  return RESUMABLE_STATUSES.has(run.status)
}

/** Whether a run's status takes /finalize-plan. */
export function isFinalizable(run: Run): boolean {
  return FINALIZABLE_STATUSES.has(run.status)
}

const info = (text: string): DeckNotice => ({ text, tone: 'info' })
const warning = (text: string): DeckNotice => ({ text, tone: 'warning' })

/** `path` relative to `root` when it lies inside it, else as it is. */
function shownRunDir(path: string, root: string): string {
  if (!root) return path
  const inside = root.endsWith('/') ? root : `${root}/`
  return path.startsWith(inside) ? path.slice(inside.length) : path
}

/**
 * The command a resume or finalize press would put in the prompt for `run`, or why it offers none: the run's status
 * does not take that command, or the path, run id or plugin name holds something other than a plain argument.
 */
export function fillOffer(action: FillAction, run: Run, context: { sessionRoot: string; pluginName: string }): Offer {
  if (action === 'resume') return resumeOffer(run, context)
  return finalizeOffer(run, context.pluginName)
}

function resumeOffer(run: Run, context: { sessionRoot: string; pluginName: string }): Offer {
  if (!isResumable(run)) return { isOffered: false, notice: warning(`Resume is for a ready, running or blocked run; ${run.plan} is ${statusWords(run)}.`) }
  const path = shownRunDir(run.runDir, context.sessionRoot)
  if (!SAFE_ARGUMENT.test(path) || MENTION_OR_HOME.test(path)) {
    return { isOffered: false, notice: warning('No resume fill: the run path has a space or a character a prompt or shell could misread; type the command yourself.') }
  }
  if (!SAFE_ARGUMENT.test(context.pluginName)) return { isOffered: false, notice: warning(`No resume fill: the plugin name ${context.pluginName} is not a plain command prefix.`) }
  return { isOffered: true, text: `/${context.pluginName}:orchestrate --resume ${path}` }
}

function finalizeOffer(run: Run, pluginName: string): Offer {
  if (!isFinalizable(run)) return { isOffered: false, notice: warning(`Finalize is for a run awaiting merge or merged; ${run.plan} is ${statusWords(run)}.`) }
  if (!isRunId(run.id)) return { isOffered: false, notice: warning('No finalize fill: the run id is not a Downbeat run id; type the command yourself.') }
  if (!SAFE_ARGUMENT.test(pluginName)) return { isOffered: false, notice: warning(`No finalize fill: the plugin name ${pluginName} is not a plain command prefix.`) }
  return { isOffered: true, text: `/${pluginName}:finalize-plan ${run.id}` }
}

/**
 * The reply a Reply Button or `a` would put in the prompt for `run`: `Answer to <id> of <run-id>: `, or `Answer to the
 * questions of <run-id>: ` with no id; none, with why, when the run id is not a Downbeat run id or the question id is
 * not `Q` and one to four digits.
 */
export function replyOffer(run: Run, questionId?: string): Offer {
  if (!isRunId(run.id)) return { isOffered: false, notice: warning('No reply fill: the run id is not a Downbeat run id; type the answer yourself.') }
  if (questionId === undefined) return { isOffered: true, text: `Answer to the questions of ${run.id}: ` }
  if (!QUESTION_ID.test(questionId)) return { isOffered: false, notice: warning('No reply fill: the question id is not Q and one to four digits; type the answer yourself.') }
  return { isOffered: true, text: `Answer to ${questionId} of ${run.id}: ` }
}

/** The label of the Reply Button of a question, or of the whole questions.md when `questionId` is absent. */
export function replyButtonLabel(questionId: string | undefined): string {
  return questionId === undefined ? 'Reply to the questions' : `Reply to ${questionId}`
}

/**
 * What a reply press fills for `run`: the question its Button names, or for `a` the newest question, the last in file
 * order, else the whole file; nothing, with why, while `a` finds no questions.md that holds anything.
 */
export function replyFill(run: Run, press: ReplyPress): ReplyFill {
  if (press.from === 'answer-key' && !run.questions) return { isOffered: false, notice: noQuestionNotice(run) }
  const questionId = press.from === 'answer-key' ? run.questions?.ids.at(-1) : press.questionId
  const offer = replyOffer(run, questionId)
  if (!offer.isOffered) return offer
  const again = press.from === 'answer-key' ? keyEntry('answer').hotkey : replyButtonLabel(questionId)
  return { isOffered: true, text: offer.text, ...(questionId !== undefined ? { questionId } : {}), again }
}

function noQuestionNotice(run: Run): DeckNotice {
  if (!run.isQuestionsFileUnread) return info(NO_QUESTION_QUEUED)
  const log = keyEntry('tab-log')
  return warning(`No reply fill: questions.md did not read whole (${log.hotkey} ${log.label} says why).`)
}

function statusWords(run: Run): string {
  if (run.status !== 'unknown') return run.status
  if (run.liveness === 'dormant') return 'dormant, its status not read'
  const runs = keyEntry('tab-runs')
  return `of a status the deck cannot trust (${runs.hotkey} ${runs.label} lists why)`
}

/** The run directory a copy press puts on the clipboard, or why it copies nothing. */
export function copyOffer(run: Run): Offer {
  if (CONTROL_CHARACTER.test(run.runDir)) return { isOffered: false, notice: warning('No copy: the run path holds a control character.') }
  return { isOffered: true, text: run.runDir }
}

export type PressStep =
  | { kind: 'fill' }
  | { kind: 'confirm'; pending: PendingFill; notice: DeckNotice }
  | { kind: 'already-filled'; notice: DeckNotice }

/**
 * A press that fills the prompt: the key behind it, the run, the question a reply answers, and what the notice tells
 * the person to press again over a draft, the key's hotkey (`a` for a reply) unless given.
 */
export type FillPress = { action: PendingFill['keyId']; runId: string; questionId?: string; again?: string }

/** Whether a fill puts a command in the prompt, which Enter runs, or a reply the person finishes. */
export type FillKind = 'command' | 'reply'

const ALREADY_FILLED: Readonly<Record<FillKind, string>> = {
  command: 'The prompt already holds this command: Esc, then Enter runs it.',
  reply: 'The prompt already holds this reply: Esc, then type your answer after it.',
}

/**
 * What a resume, finalize or reply press does to the prompt: fill an empty one; leave a draft alone on the first press
 * and wait for the same key on the same run, and for a reply the same question, within SECOND_PRESS_MS, which replaces
 * it; leave a prompt that already holds the text alone.
 */
export function pressStep(input: FillPress & { draft: string; text: string; pending: PendingFill | undefined; now: number }): PressStep {
  if (input.draft === '') return { kind: 'fill' }
  if (input.draft === input.text) return { kind: 'already-filled', notice: info(ALREADY_FILLED[fillKind(input.action)]) }
  const press: PendingFill = { keyId: input.action, runId: input.runId, ...(input.questionId !== undefined ? { questionId: input.questionId } : {}), atMs: input.now }
  if (isSecondPress(input.pending, press)) return { kind: 'fill' }
  const again = input.again ?? keyEntry(input.action === 'reply' ? 'answer' : input.action).hotkey
  return { kind: 'confirm', pending: press, notice: warning(`the prompt has a draft: press ${again} again to replace it`) }
}

function isSecondPress(pending: PendingFill | undefined, press: PendingFill): boolean {
  if (pending === undefined) return false
  const isSamePress = pending.keyId === press.keyId && pending.runId === press.runId && pending.questionId === press.questionId
  return isSamePress && press.atMs - pending.atMs <= SECOND_PRESS_MS
}

/** What a key's fill puts in the prompt: a reply for a reply press, a command for resume and finalize. */
export function fillKind(action: PendingFill['keyId']): FillKind {
  return action === 'reply' ? 'reply' : 'command'
}

/**
 * Why a fill answered that it did not fill, as Claude Code names it: the session has no prompt box, a dialog holds the
 * prompt, or an app was asked and none answered, so the text may have landed. A hook that refuses names none.
 */
export type FillRefusal = 'no_composer' | 'dialog' | 'unanswered'

/** What `$.prompt.fill` answers, as the notices read it. */
export type FillAnswer = { isFilled: boolean; refusal?: FillRefusal }

/**
 * Whether the clipboard takes what a fill did not put in the prompt: behind a dialog alone. After an unanswered fill
 * the prompt may hold the text already, and every other refusal has a notice of its own.
 */
export function isCopiedInstead(filled: FillAnswer): boolean {
  return !filled.isFilled && filled.refusal === 'dialog'
}

/**
 * Why a copy answered false, as Claude Code names it: nothing draws, the surface wrote no clipboard, an app was asked
 * and none answered, so the copy may have landed, or a hook answered without copying.
 */
export type CopyRefusal = 'no-surface' | 'no-clipboard' | 'unanswered' | 'refused'

/** What `$.ui.copy` answers, as the notices read it. */
export type CopyAnswer = { isCopied: true } | { isCopied: false; reason: CopyRefusal }

/**
 * The notice for a fill the prompt answered: filled, with what the person does next for a command or a reply; refused,
 * with the engine's reason when it gave one; or answered by no app, so that the prompt may hold the text.
 */
export function fillNotice(filled: FillAnswer, filledText: string, kind: FillKind = 'command'): DeckNotice {
  if (filled.isFilled && kind === 'reply') return info(`Esc, then type your answer and press Enter: ${filledText.trimEnd()}`)
  if (filled.isFilled) return info(`Esc, then Enter runs the filled prompt: ${filledText}`)
  if (filled.refusal === 'no_composer') return warning('Not filled: this session has no prompt box.')
  if (filled.refusal === 'dialog') return warning('Not filled: a dialog holds the prompt.')
  if (filled.refusal === 'unanswered') return warning(`No app answered the fill: the prompt may hold the ${kind}.`)
  return warning('Not filled: another plugin refused the fill.')
}

/** The notice for a fill refused behind a dialog, after the same command or reply went to the clipboard instead. */
export function dialogCopyNotice(copied: CopyAnswer, kind: FillKind = 'command'): DeckNotice {
  if (copied.isCopied) return warning(`the prompt is behind a dialog: ${kind} copied`)
  const failure = copyFailure(copied.reason)
  if (failure === undefined) return warning(`the prompt is behind a dialog, and no app answered the copy: the clipboard may hold the ${kind}`)
  return warning(`the prompt is behind a dialog, and the copy failed: ${failure}`)
}

export function copyNotice(copied: CopyAnswer, copiedText: string): DeckNotice {
  if (copied.isCopied) return info(`Copied ${copiedText}`)
  const failure = copyFailure(copied.reason)
  if (failure === undefined) return warning(`No app answered the copy: the clipboard may hold ${copiedText}`)
  return warning(`Not copied: ${failure}`)
}

/** Why nothing was copied; none for an unanswered copy, which may have landed. */
function copyFailure(reason: CopyRefusal): string | undefined {
  if (reason === 'unanswered') return undefined
  if (reason === 'no-surface') return 'no surface to copy on'
  if (reason === 'no-clipboard') return 'the surface has no clipboard'
  return 'another plugin refused the copy'
}

export function failureNotice(what: string, error: unknown): DeckNotice {
  return warning(`${what} failed: ${error instanceof Error ? error.message : String(error)}`)
}
