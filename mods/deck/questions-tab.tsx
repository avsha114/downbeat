// The Questions tab: the questions queued in the run's questions.md, one row each with a Reply Button that fills the
// prompt with an answer to that question and its title, or a fixed hint where its heading lies past the part shown;
// whether the file is cut short, empty, missing or unreadable; and questions.md itself, drawn as plain rows below the
// deck's controls from the lines the view cleaned, its secrets redacted. A questions.md with no `## Q<n>` heading is
// shown whole, with one Reply to all of it. Nothing in the file says reliably whether a question is still open, so
// every question is listed with no state. Where questions.md holds anything its name is a Button that opens it in the
// detail pane, as `o` does. Its mini lists the question ids beside that Button. Pure: lines in the deck's line model.
import type { DownbeatProgressQuestions as Questions, DownbeatProgressRunDetail as RunDetail } from '../progress/types.ts'
import type { DeckPane, DrawnQuestion, DrawnQuestions, FocusedContext, TabDrawing, TabOpening } from './view.tsx'
import {
  clip, displayWidth, fixedSection, fullerPane, line, panel, rowButton, text, wrapText, type ButtonSpan, type Line, type Section, type TextSpan, type TextStyle,
} from './layout.ts'
import { colorOf } from './theme.ts'
import { NO_QUESTION_QUEUED, replyButtonLabel } from './actions.ts'
import { QUESTIONS_CHARS } from '../progress/questions-file.ts'
import { runTab } from './run-tab.tsx'

export const questionsTab: TabDrawing = {
  header: runTab.header, body: questionsBody, mini: questionsMini, flow: 'scrolled', document: questionsDocument, opening: questionsOpening,
}

const DIM: TextStyle = { isDim: true }
const WARNING: TextStyle = { color: colorOf('attention') }
const READING = 'Reading the run\'s questions…'
/** The file the tab and the drill-down draw. */
export const QUESTIONS_NAME = 'questions.md'
const DIVIDER_HEAD = '── '
const MINI_SEPARATOR = ' · '
/** The columns a panel's border and padding take from its width. */
const PANEL_INSET = 4
/** The blank columns between a Reply Button and its question's title. */
const TITLE_GAP = 2
const PROBLEM_MOST_ROWS = 3
const NO_HEADING_MOST_ROWS = 2
const NO_HEADING = 'No ## Q<n> heading names a question: the file is shown whole below.'
const UNTITLED = '-'
/** What a question's row draws for a heading that lies past the part of questions.md shown, never text of the heading. */
const PAST_CUT_HINT = 'past the shown part'
/** What a heading may put between its question id and its title: blanks, a colon, a dot or a dash. */
const LEADING_SEPARATORS = /^[\s:.\-–—]+/
const KILOBYTE = 1_000

/** Whether questions.md holds a question or any text. */
export function holdsQuestions(questions: Questions): boolean {
  return questions.items.length > 0 || questions.text.trim() !== ''
}

function questionsBody(context: FocusedContext): Section[] {
  const { detail } = context.data
  if (!detail) return [fixedSection([line(READING, DIM)])]
  const { questions } = detail
  if (!questions || !holdsQuestions(questions)) return [fixedSection(noQuestionsLines(detail, context.width))]
  const contentWidth = context.width - PANEL_INSET
  const title = questions.items.length > 0 ? `QUESTIONS · ${questions.items.length}` : 'QUESTIONS'
  return [
    fixedSection(panel(title, context.width, questionRows(context, questions, contentWidth))),
    fixedSection(documentLines(questions, context.width, questionsButton(context))),
  ]
}

/**
 * One row per question, its Reply Button then its title; with no question id, a row that says so and one Reply for the
 * whole file.
 */
function questionRows(context: FocusedContext, questions: DrawnQuestions, contentWidth: number): Line[] {
  if (questions.items.length === 0) {
    const notice = wrapText(NO_HEADING, contentWidth, NO_HEADING_MOST_ROWS).map(row => line(row, DIM))
    return [...notice, [replyButton(context, undefined)]]
  }
  const labelColumns = Math.max(...questions.items.map(item => displayWidth(replyButtonLabel(item.id)))) + TITLE_GAP
  return questions.items.map(item => questionRow(context, item, labelColumns, contentWidth))
}

function questionRow(context: FocusedContext, item: DrawnQuestion, labelColumns: number, contentWidth: number): Line {
  const button = replyButton(context, item.id)
  const gap = ' '.repeat(labelColumns - displayWidth(button.label))
  return [button, text(gap), titleSpan(item, Math.max(1, contentWidth - labelColumns))]
}

/** A question's title clipped to `room`, `-` for a heading with no title, or the hint for a heading past the cut. */
function titleSpan(item: DrawnQuestion, room: number): TextSpan {
  if (item.isPastCut) return text(clip(PAST_CUT_HINT, room), DIM)
  const title = shownTitle(item.title)
  return title === '' ? text(UNTITLED, DIM) : text(clip(title, room))
}

/** A heading's title as the row draws it: without the colon, dot or dash that may part it from its question id. */
function shownTitle(title: string): string {
  return title.replace(LEADING_SEPARATORS, '')
}

/** `Reply to Q2`: a Button with no hotkey that fills the prompt with an answer to its question or to the whole file. */
function replyButton(context: FocusedContext, questionId: string | undefined): ButtonSpan {
  const runId = context.data.focused.id
  const id = questionId === undefined ? 'reply-questions' : `reply-question-${questionId}`
  const press = { from: 'reply-button' as const, ...(questionId !== undefined ? { questionId } : {}) }
  return rowButton(id, replyButtonLabel(questionId), ({ surface }) => context.actions.reply(runId, press, surface))
}

/** `questions.md` as a Button that opens questions.md in the detail pane, dim as the text beside it. */
function questionsButton(context: FocusedContext): ButtonSpan {
  const runId = context.data.focused.id
  return { ...rowButton('open-questions', QUESTIONS_NAME, () => context.actions.open({ kind: 'questions', runId })), isDim: true }
}

/** Whether questions.md is cut short, and the rule above it, `questions.md` its Button. */
function documentLines(questions: Questions, width: number, open: ButtonSpan): Line[] {
  const truncation = questions.isTruncated ? [line(cutText(questions))] : []
  const rule = '─'.repeat(Math.max(0, width - displayWidth(DIVIDER_HEAD) - displayWidth(QUESTIONS_NAME) - 1))
  return [...truncation, [text(DIVIDER_HEAD, DIM), open, text(` ${rule}`, DIM)]]
}

/** `questions.md is 75 KB; the first 60 KB are shown`. */
export function cutText(questions: Questions): string {
  return `${QUESTIONS_NAME} is ${kilobytes(questions.bytes)} KB; the first ${kilobytes(QUESTIONS_CHARS)} KB are shown`
}

const kilobytes = (bytes: number): number => Math.round(bytes / KILOBYTE)

/**
 * What the run's questions.md is when it lists nothing: unreadable or over the read limit, with why; empty; or missing,
 * which means no question is queued.
 */
export function noQuestionsLines(detail: RunDetail, width: number): Line[] {
  const problem = detail.problems.find(candidate => candidate.startsWith(`${QUESTIONS_NAME} `))
  if (problem !== undefined) return wrapText(problem, width, PROBLEM_MOST_ROWS).map(row => line(row, WARNING))
  if (detail.questions) return [line(`${QUESTIONS_NAME} is empty.`, DIM)]
  return [line(NO_QUESTION_QUEUED, DIM)]
}

/** questions.md's lines as the view cleaned them, when the run has a questions.md that holds anything. */
function questionsDocument(context: FocusedContext): readonly string[] | undefined {
  const questions = context.data.detail?.questions
  return questions && holdsQuestions(questions) ? questions.lines : undefined
}

/**
 * The questions.md drill-down while the run has a questions.md that holds anything or did not read whole; else why
 * none opens.
 */
function questionsOpening(context: FocusedContext): TabOpening {
  const run = context.data.focused
  if (!run.questions && !run.isQuestionsFileUnread) return { none: NO_QUESTION_QUEUED }
  return { target: { kind: 'questions', runId: run.id } }
}

function questionsMini(context: FocusedContext): Line[] {
  const { detail } = context.data
  if (!detail) return [line(READING, DIM)]
  const { questions } = detail
  if (!questions || !holdsQuestions(questions)) return noQuestionsLines(detail, context.width).slice(0, 1)
  const open = questionsButton(context)
  const room = context.width - displayWidth(open.label) - displayWidth(MINI_SEPARATOR)
  return [[open, text(`${MINI_SEPARATOR}${clip(miniIdsText(questions, room, context.pane), room)}`, DIM)]]
}

/** `2 queued: Q1 Q2`, as many ids as `room` holds and the count of the rest; for a file with none, how to read it. */
function miniIdsText(questions: Questions, room: number, pane: DeckPane): string {
  const ids = questions.items.map(item => item.id)
  if (ids.length === 0) return `no Q<n> heading: ${fullerPane(pane)} shows it`
  const head = `${ids.length} queued:`
  const shown: string[] = []
  for (const id of ids) {
    const rest = ids.length - shown.length - 1
    const candidate = [head, ...shown, id, ...(rest > 0 ? [`+${rest}`] : [])].join(' ')
    if (displayWidth(candidate) > room) break
    shown.push(id)
  }
  const hidden = ids.length - shown.length
  return [head, ...shown, ...(hidden > 0 ? [`+${hidden}`] : [])].join(' ')
}
