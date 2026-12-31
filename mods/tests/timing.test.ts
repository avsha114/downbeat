// d=$(sh mods/test-dir.sh) && claude plugin test "$d". The growth helper of ./kit/timing.ts on readings whose cost is
// known: one that goes over its text once for each part of it is named, one that goes over it once is not, and a text
// that does not grow, or holds nothing, is refused rather than taken for a reading that does not grow.
import { describe, expect, test } from 'claude-code/testing'
import { GROWTH_TIMEOUT_MS, elapsedTime, readingGrowthProblem } from './kit/timing.ts'

const MOST_SIZE = 64 * 1024
/** Of how many characters each part is that readingEachPartAgain goes over its text for. */
const PART = 32

const textOf = (size: number): string => 'x'.repeat(size)

function readingOnce(text: string): number {
  let sum = 0
  for (let at = 0; at < text.length; at += 1) sum += text.charCodeAt(at)
  return sum
}

function readingEachPartAgain(text: string): number {
  let sum = 0
  for (let part = 0; part < text.length; part += PART) sum += readingOnce(text)
  return sum
}

describe('how a reading grows with its text', () => {
  test('is a problem for a reading that goes over its text once for each part of it', { timeoutMs: GROWTH_TIMEOUT_MS }, () => {
    expect(readingGrowthProblem(textOf, readingEachPartAgain, MOST_SIZE), elapsedTime('a reading that goes over its text once for each part of it')).toBeDefined()
  })

  test('is no problem for a reading that goes over its text once', { timeoutMs: GROWTH_TIMEOUT_MS }, () => {
    expect(readingGrowthProblem(textOf, readingOnce, MOST_SIZE), elapsedTime('a reading that goes over its text once')).toBeUndefined()
  })

  test('is not measured on a text that does not grow with its size, or is empty', () => {
    expect(() => readingGrowthProblem(() => textOf(MOST_SIZE), readingOnce, MOST_SIZE)).toThrow('no growth to time')
    expect(() => readingGrowthProblem(() => '', readingOnce, MOST_SIZE)).toThrow('no growth to time')
  })
})
