// d=$(sh mods/test-dir.sh) && claude plugin test "$d". How the time of redactSecrets grows with its text: each crafted
// class, a log of short lines that are not plain ASCII, and, in each plain reader, a line of JSON pairs ending in a
// secret, read at growing sizes, each reading compared with the one before it in the same process, so a pattern or a
// line by line reading whose time grows with the square of its text fails its class's test whatever the speed and load
// of the machine. A pattern the kit's engine gives up on takes no such time and finds no match: redact.test.ts reads
// each shape's secret after texts that such a pattern gives up on. The classes of one line and the log are then
// redacted as written at their largest size, and the line of JSON pairs to its secret alone. redact-budgets.test.ts
// measures redactedLine and the run file cleaner on the crafted classes.
import { describe, expect, test } from 'claude-code/testing'
import { REDACTED, redactSecrets } from '../deck/redact.ts'
import { CRAFTED, CRAFTED_LINES, jsonLineEndingInASecret, LINE_SECRET, MEBIBYTE, PLAIN_READERS, SCHEME_BEFORE_WHITE_SPACE } from './kit/crafted.ts'
import { GROWTH_TIMEOUT_MS, readingGrowthProblem } from './kit/timing.ts'

/** A log of short lines that are not plain ASCII, as a check of a localised tool prints, built for `size` characters. */
const nonAsciiShortLines = (size: number): string => `\u{e9}\u{fc}\n`.repeat(size / 3)

/** The time each test measuring how a reading grows may take. */
const GROWTH_TIMEOUT = { timeoutMs: GROWTH_TIMEOUT_MS }

/**
 * How `read`'s time grows faster than its text, if it does, on the text `build` makes above a line holding `://`. No
 * shape's pattern reads a text holding no word of a secret shape: that line has every shape's pattern read every class.
 */
const growthProblem = (build: (size: number) => string, read: (text: string) => string, mostSize: number): string | undefined =>
  readingGrowthProblem(size => `${build(size)}\n://`, read, mostSize)

describe('a long line built to make a pattern backtrack', () => {
  for (const [what, build] of CRAFTED) {
    test(`redacts a 1 MiB line of ${what} as written, in time linear in the line's length`, GROWTH_TIMEOUT, () => {
      expect(growthProblem(build, redactSecrets, MEBIBYTE), what).toBeUndefined()
      const text = build(MEBIBYTE)
      expect(redactSecrets(text)).toBe(text)
    })
  }

  for (const [what, build] of CRAFTED_LINES) {
    test(`redacts 1 MiB of ${what} in time linear in the text's length`, GROWTH_TIMEOUT, () => {
      expect(growthProblem(build, redactSecrets, MEBIBYTE), what).toBeUndefined()
    })
  }

  for (const [what, build] of SCHEME_BEFORE_WHITE_SPACE) {
    test(`redacts ${what} over 1 MiB in time linear in the text's length`, GROWTH_TIMEOUT, () => {
      expect(growthProblem(build, redactSecrets, MEBIBYTE), what).toBeUndefined()
    })
  }

  test('redacts a 4 MiB log of short lines that are not plain ASCII as written, in time linear in the log\'s length', GROWTH_TIMEOUT, () => {
    expect(growthProblem(nonAsciiShortLines, redactSecrets, 4 * MEBIBYTE)).toBeUndefined()
    const text = nonAsciiShortLines(4 * MEBIBYTE)
    expect(redactSecrets(text)).toBe(text)
  })

  for (const [name, read] of PLAIN_READERS) {
    test(`${name} redacts the secret ending a 1 MiB line of JSON pairs, and nothing else, in time linear in the line's length`, GROWTH_TIMEOUT, () => {
      expect(growthProblem(jsonLineEndingInASecret, read, MEBIBYTE), name).toBeUndefined()
      const text = jsonLineEndingInASecret(MEBIBYTE)
      expect(read(text) === text.replace(LINE_SECRET, REDACTED)).toBe(true)
    })
  }
})
