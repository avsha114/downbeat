// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The time budgets of redaction: each family of
// crafted classes read at 1 MiB in well under a second as a row and drawn as a run file, and each class, and a line of
// JSON pairs ending in a secret, taking about twice the time when its input doubles, in each plain reader.
import { describe, expect, test } from 'claude-code/testing'
import { redactedLine, redactSecrets } from '../deck/redact.ts'
import { CRAFTED_FAMILIES, drawnRunFile, jsonLineEndingInASecret, MEBIBYTE, PLAIN_READERS, type CraftedClass } from './kit/crafted.ts'

/** How long a test may take for each class it reads twice at 1/2 MiB and 1 MiB, its readings repeated at most twice. */
const DOUBLING_MS_PER_CLASS = 800
/** How long a test may take for each class it reads at 1 MiB, and again as blanks where that reading is slow. */
const MEBIBYTE_READING_MS_PER_CLASS = 1_300
/** How long the doubling of a line of JSON pairs may take in every plain reader. */
const JSON_LINE_DOUBLING_TIMEOUT_MS = 180_000

/** The readers that read a crafted class as a row or draw it as a run file. */
const ROW_AND_RUN_FILE_READERS: ReadonlyArray<readonly [name: string, read: (text: string) => string]> = [
  ['redactedLine', redactedLine], ['the run file cleaner', drawnRunFile],
]

/**
 * The size each crafted class is read at before it doubles, for the readers that read it as a row or a run file: each
 * class already takes milliseconds there, so a cost growing faster than its text shows.
 */
const PLAIN_READER_DOUBLING_SIZE = MEBIBYTE / 8

/**
 * `text` with every character but its tabs and line breaks a space: as many lines and columns for the run file cleaner
 * to draw, and nothing to redact.
 */
const blanksShapedLike = (text: string): string => text.replace(/[^\t\n\r]/g, ' ')

function elapsedMs(text: string, read: (text: string) => string): number {
  const started = performance.now()
  read(text)
  return performance.now() - started
}

/** The time a reader stays under on a text twice as long as one it read in `onceMs`: about twice, with room for noise. */
const doubledLimitMs = (onceMs: number): number => 3 * onceMs + 20

/** How many times a reader reads each text of a doubling at most. */
const MOST_DOUBLING_RUNS = 3

type DoublingTimes = { onceMs: number; doubledMs: number }

/**
 * The fastest of up to MOST_DOUBLING_RUNS runs of `read` on each text, both read again only while the fastest doubled
 * run is at or over doubledLimitMs. The doubled text is read first, so a slow first run only calls for another run.
 */
function doublingTimes(text: string, doubledText: string, read: (text: string) => string): DoublingTimes {
  let doubledMs = elapsedMs(doubledText, read)
  let onceMs = elapsedMs(text, read)
  for (let run = 1; run < MOST_DOUBLING_RUNS && doubledMs >= doubledLimitMs(onceMs); run += 1) {
    doubledMs = Math.min(doubledMs, elapsedMs(doubledText, read))
    onceMs = Math.min(onceMs, elapsedMs(text, read))
  }
  return { onceMs, doubledMs }
}

/** The time a test reading each of `classes` may take, at `msPerClass` for each. */
const timeoutFor = (classes: readonly CraftedClass[], msPerClass: number): { timeoutMs: number } => ({ timeoutMs: classes.length * msPerClass })

describe('a long line built to make a pattern backtrack', () => {
  for (const [family, classes] of CRAFTED_FAMILIES) {
    test(`takes at most about twice the time on each crafted class of ${family} when its input doubles`, timeoutFor(classes, DOUBLING_MS_PER_CLASS), () => {
      for (const [what, build] of classes) {
        const { onceMs, doubledMs } = doublingTimes(build(MEBIBYTE / 2), build(MEBIBYTE), redactSecrets)
        expect(doubledMs, `${what}: ${onceMs.toFixed(1)} ms, then ${doubledMs.toFixed(1)} ms`).toBeLessThan(doubledLimitMs(onceMs))
      }
    })

    test(`redactedLine reads 1 MiB of each crafted class of ${family} in well under a second`, timeoutFor(classes, MEBIBYTE_READING_MS_PER_CLASS), () => {
      const slow: string[] = []
      for (const [what, build] of classes) {
        const elapsed = elapsedMs(build(MEBIBYTE), redactedLine)
        if (elapsed >= 1_000) slow.push(`${what}: ${elapsed.toFixed(0)} ms`)
      }
      expect(slow).toEqual([])
    })

    test(`the run file cleaner draws 1 MiB of each crafted class of ${family} in well under a second beyond what drawing as many lines and columns of blanks takes`, timeoutFor(classes, MEBIBYTE_READING_MS_PER_CLASS), () => {
      const slow: string[] = []
      for (const [what, build] of classes) {
        const text = build(MEBIBYTE)
        const elapsed = elapsedMs(text, drawnRunFile)
        if (elapsed < 1_000) continue
        const blanksTime = elapsedMs(blanksShapedLike(text), drawnRunFile)
        if (elapsed >= 1_000 + blanksTime) slow.push(`${what}: ${elapsed.toFixed(0)} ms, its blanks ${blanksTime.toFixed(0)} ms`)
      }
      expect(slow).toEqual([])
    })

    for (const [name, read] of ROW_AND_RUN_FILE_READERS) {
      test(`${name} takes at most about twice the time on each crafted class of ${family} when its input doubles`, timeoutFor(classes, DOUBLING_MS_PER_CLASS), () => {
        for (const [what, build] of classes) {
          const { onceMs, doubledMs } = doublingTimes(build(PLAIN_READER_DOUBLING_SIZE), build(2 * PLAIN_READER_DOUBLING_SIZE), read)
          expect(doubledMs, `${name}, ${what}: ${onceMs.toFixed(1)} ms, then ${doubledMs.toFixed(1)} ms`).toBeLessThan(doubledLimitMs(onceMs))
        }
      })
    }
  }

  test('takes at most about twice the time on a line of JSON pairs ending in a secret when the line doubles, in each plain reader', { timeoutMs: JSON_LINE_DOUBLING_TIMEOUT_MS }, () => {
    for (const [name, read] of PLAIN_READERS) {
      const { onceMs, doubledMs } = doublingTimes(jsonLineEndingInASecret(MEBIBYTE / 2), jsonLineEndingInASecret(MEBIBYTE), read)
      expect(doubledMs, `${name}: ${onceMs.toFixed(1)} ms, then ${doubledMs.toFixed(1)} ms`).toBeLessThan(doubledLimitMs(onceMs))
    }
  })
})
