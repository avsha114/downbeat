// Reads a run's questions.md for the deck: the text itself for the Questions tab and the questions queued in it. The
// parent model writes the file free-form, so a question is read only from a `## Q<n>` heading line outside fenced
// code, and whether it is still open is not read: no layout says so reliably. Pure: the scanner reads the file.
import type { DownbeatProgressQuestion as Question, DownbeatProgressQuestions as Questions } from './types.ts'
import { cutBetweenWords } from '../lib/text.ts'

/** The most of questions.md the Questions tab keeps. */
export const QUESTIONS_CHARS = 60_000
/** The questions one questions.md lists at most, the first in file order: each is a toast's key and a row the deck draws. */
export const QUESTIONS_KEPT = 100
/**
 * The most of a question's heading kept as its title, cut between words. The deck draws no title read from the raw
 * file: it reads each title once per file from questions.md's cleaned lines.
 */
export const QUESTION_TITLE_CHARS = 200

const LINE_BREAK = /\r\n|\r|\n/
/** `## `, optional blanks, then `Q` and one to four digits that no word character follows; the rest of the line after. */
const QUESTION_HEADING = /^## [ \t]*(Q\d{1,4})(?!\w)(.*)$/s
/** A code fence's whole run of three or more backticks or tildes, indented up to three spaces. */
const FENCE_RUN = /^ {0,3}(`{3,}|~{3,})/
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

/**
 * questions.md as the deck shows it: the text cut to QUESTIONS_CHARS characters, `bytes` its full size, and the
 * question headings of the whole text, the first of each id, in file order, at most QUESTIONS_KEPT of them.
 */
export function readQuestions(text: string, bytes: number): Questions {
  const isTruncated = text.length > QUESTIONS_CHARS
  return { text: isTruncated ? text.slice(0, QUESTIONS_CHARS) : text, bytes, isTruncated, items: questionHeadings(text) }
}

/**
 * Whether `text` is all of a file a listing gave `size` bytes: `size` lies between the text's length in UTF-16 code
 * units and in UTF-8 bytes, the bounds a decoding that replaces undecodable bytes keeps. A shorter read met a write
 * that cut the file; a longer one, a write that added to it after the listing.
 */
export function isWholeRead(text: string, size: number): boolean {
  return text.length <= size && size <= utf8Length(text)
}

function utf8Length(text: string): number {
  let bytes = 0
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4
  }
  return bytes
}

function questionHeadings(text: string): Question[] {
  const titles = new Map<string, string>()
  let openFence: string | undefined
  for (const line of text.split(LINE_BREAK)) {
    if (titles.size === QUESTIONS_KEPT) break
    if (openFence !== undefined) {
      if (isClosingFence(line, openFence)) openFence = undefined
      continue
    }
    openFence = openingFenceOf(line)
    if (openFence !== undefined) continue
    const heading = QUESTION_HEADING.exec(line)
    const id = heading?.[1]
    if (id !== undefined && !titles.has(id)) titles.set(id, cutBetweenWords(heading?.[2] ?? '', QUESTION_TITLE_CHARS))
  }
  return [...titles].map(([id, title]) => ({ id, title }))
}

/**
 * The run that opens a code fence on `line`, or undefined when `line` opens none. A backtick fence holds no backtick
 * after its run; the line is searched for one only past the whole run, so a long run costs time linear in the line.
 */
function openingFenceOf(line: string): string | undefined {
  const opening = FENCE_RUN.exec(line)
  const run = opening?.[1]
  if (opening === null || run === undefined) return undefined
  const isBacktickAfterRun = run[0] === '`' && line.includes('`', opening[0].length)
  return isBacktickAfterRun ? undefined : run
}

/** Whether `line` closes the fence `openFence` opened: a run of the same character at least as long, then only blanks. */
function isClosingFence(line: string, openFence: string): boolean {
  const closing = CLOSING_FENCE.exec(line)?.[1]
  return closing !== undefined && closing[0] === openFence[0] && closing.length >= openFence.length
}
