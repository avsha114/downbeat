// d=$(sh mods/test-dir.sh) && claude plugin test "$d". How the time of redaction grows with its text where the deck
// reads it as a one-row field and draws it as a run file: each crafted class read by redactedLine and drawn by the run
// file cleaner at growing sizes, each reading compared with the one before it in the same process, so a pattern or a
// line by line reading whose time on a class grows with the square of its text fails that class's test whatever the
// speed and load of the machine. redact-growth.test.ts measures redactSecrets on the same classes, and each plain
// reader on a line of JSON pairs ending in a secret.
import { describe, expect, test } from 'claude-code/testing'
import { redactedLine } from '../deck/redact.ts'
import { CRAFTED_CLASSES, drawnRunFile, MEBIBYTE } from './kit/crafted.ts'
import { GROWTH_TIMEOUT_MS, readingGrowthProblem } from './kit/timing.ts'

/** The readers that read a crafted class as a row or draw it as a run file, each named as its tests name it. */
const ROW_AND_RUN_FILE_READERS: ReadonlyArray<readonly [name: string, read: (text: string) => string]> = [
  ['redactedLine reads', redactedLine], ['the run file cleaner draws', drawnRunFile],
]

/**
 * The largest size each crafted class is read at as a row and drawn at as a run file: over four times what the deck
 * keeps of a run file (REPORT_CHARS, QUESTIONS_CHARS). A cost that shows only on a longer text is not seen here:
 * redact-growth.test.ts reads redactSecrets, which both readers call, up to 1 MiB.
 */
const MOST_ROW_AND_RUN_FILE_SIZE = MEBIBYTE / 4

describe('a long line built to make a pattern backtrack', () => {
  for (const [name, read] of ROW_AND_RUN_FILE_READERS) {
    for (const [what, build] of CRAFTED_CLASSES) {
      test(`${name} ${what} in time linear in the text's length`, { timeoutMs: GROWTH_TIMEOUT_MS }, () => {
        expect(readingGrowthProblem(build, read, MOST_ROW_AND_RUN_FILE_SIZE), what).toBeUndefined()
      })
    }
  }
})
