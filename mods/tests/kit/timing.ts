// Time as a kit test may hold the mods to it: never a number of milliseconds, which a slower or a busier machine
// passes, but two times read in one process moments apart. One measure is how long some work on a whole text takes in
// the time the same work takes on the text's parts together: work that takes time in proportion to its text takes the
// parts' time for the whole, on any machine; work that reads the text once for each of its lines, words or characters
// takes as many times longer as the text has parts. The other is how a reading's time grows as its text grows fourfold,
// size after size. Both hold growth alone: work that takes the same number of times longer at every size passes them,
// and only a comparison with other work, or the test's time limit, holds that.
// Not a test file, so `claude plugin test` loads it only through the tests that import it.

/**
 * What the message of an assertion on elapsed time starts with, before a colon and what was timed. A busy machine can
 * fail such an assertion beside other test files, so `mods/kit-check.sh` reads a failure whose first error line starts
 * so, after the error's name, as a wall-clock failure and judges it by running the file alone, as it does every failure
 * of the group `a long line built to make a pattern backtrack`.
 */
export const ELAPSED_TIME = 'elapsed time'

/** The message of an assertion on the time `what` took, as `expect` takes it. */
export const elapsedTime = (what: string): string => `${ELAPSED_TIME}: ${what}`

/** The parts a whole text is timed against: texts that many times shorter, as long together as the whole. */
export const PARTS = 16
/**
 * The most the work on a whole text may take, in the time the work on its PARTS parts takes together: one where the
 * work takes time in proportion to its text, PARTS where it reads the text once for each piece of it.
 */
export const WHOLE_MOST_PARTS_TIMES = 4
/** The readings taken of a time at most, the least kept, so a pause the test did not cause is not counted. */
export const READINGS_AT_MOST = 3

/** How long one run of `work` took, in milliseconds. */
export function timedMs(work: () => unknown): number {
  const started = performance.now()
  work()
  return performance.now() - started
}

/**
 * Each time `whole` reads, in the same time summed over `parts`. The whole is read between the halves of its parts, so
 * what slows the process for a while slows both alike.
 */
export function wholeInParts(whole: () => readonly number[], parts: ReadonlyArray<() => readonly number[]>): number[] {
  const half = Math.ceil(parts.length / 2)
  const partsMs = parts.slice(0, half).map(part => part())
  const wholeMs = whole()
  partsMs.push(...parts.slice(half).map(part => part()))
  return wholeMs.map((ms, index) => ms / partsMs.reduce((sum, part) => sum + (part[index] ?? 0), 0))
}

/**
 * The least of each reading `read` gives over its runs: READINGS_AT_MOST runs at most, and no further run once every
 * reading is under `limit`. A pause in one run is read past in the next; a reading that is over the limit in every run
 * stays over it.
 */
export function leastReadings(limit: number, read: (run: number) => readonly number[]): number[] {
  let least: number[] = []
  for (let run = 0; run < READINGS_AT_MOST; run += 1) {
    const readings = read(run)
    least = readings.map((reading, index) => Math.min(reading, least[index] ?? Number.POSITIVE_INFINITY))
    if (least.every(reading => reading < limit)) break
  }
  return least
}

/** The size a text is first read at when the growth of its reading's time is measured. */
const FIRST_GROWTH_SIZE = 4 * 1024
/** How many times longer each text read is than the one read before it. */
const GROWTH_STEP = 4
/** In how many rounds, at most, two texts are read back to back before the longer is held to take too long. */
const MOST_GROWTH_ROUNDS = 5
/**
 * How long the readings of the longer text in a round are to last, judged by its reading so far, so that a pause of the
 * machine is a small part of them.
 */
const STEADY_ROUND_MS = 100
/**
 * How long the rounds of two texts last before no further round starts: rounds that long are of readings long enough
 * to be steady.
 */
const MOST_ROUNDS_MS = 5_000
/** How long a test may run that measures how one reading grows up to its largest size, its rounds included. */
export const GROWTH_TIMEOUT_MS = 30_000

/**
 * The time a reading stays under when growth linear in the length gives it `linearMs`: twice that, which is half the
 * time quadratic growth gives it, with room for the noise of a short reading.
 */
const grownLimitMs = (linearMs: number): number => 2 * linearMs + 10

function elapsedMs(text: string, read: (text: string) => unknown, times: number = 1): number {
  const started = performance.now()
  for (let time = 0; time < times; time += 1) read(text)
  return performance.now() - started
}

/**
 * How `read`'s time grows faster than the length of the text `build` makes, if it does. The text is read at sizes
 * growing GROWTH_STEP-fold from FIRST_GROWTH_SIZE up to `mostSize`, and each reading is compared with the one before
 * it: one that goes over the text again for each part of it takes GROWTH_STEP squared times as long, and is named at
 * the first size that shows it, before any larger text is read. A pattern that backtracks past what the engine allows
 * is not named: the engine gives up on it in little time and finds no match, which only what `read` returns shows.
 * Throws at a text not over twice as long as the one before it, an empty one included, as the two then show no growth.
 * A reading under grownLimitMs of GROWTH_STEP times the one before it settles its size. One at or over it may be a busy
 * machine's, which slows a long reading more than one too short to be interrupted, so the two texts are then read in
 * rounds, back to back, the shorter GROWTH_STEP times for each reading of the longer, which is read as often as fills
 * STEADY_ROUND_MS at the time its reading so far took: where growth is linear the two take about as long, and a busy
 * machine slows them alike. The growth is a problem only when the longer's readings are at or over grownLimitMs of the
 * shorter's in each round, of which there are MOST_GROWTH_ROUNDS, or fewer once they have lasted MOST_ROUNDS_MS.
 */
export function readingGrowthProblem(build: (size: number) => string, read: (text: string) => unknown, mostSize: number): string | undefined {
  let shorter: { text: string; ms: number } | undefined
  for (let size = FIRST_GROWTH_SIZE; size <= mostSize; size *= GROWTH_STEP) {
    const text = build(size)
    const shorterLength = shorter?.text.length ?? 0
    if (text.length <= 2 * shorterLength) throw new Error(`a text of ${text.length} characters was built for a size of ${size}, after one of ${shorterLength}: no growth to time`)
    let ms = elapsedMs(text, read)
    if (shorter !== undefined && ms >= grownLimitMs(GROWTH_STEP * shorter.ms)) {
      const times = Math.ceil(STEADY_ROUND_MS / ms)
      let problem: string | undefined
      let roundsMs = 0
      for (let round = 0; round < MOST_GROWTH_ROUNDS && roundsMs < MOST_ROUNDS_MS; round += 1) {
        const shorterMs = elapsedMs(shorter.text, read, GROWTH_STEP * times)
        const longerMs = elapsedMs(text, read, times)
        roundsMs += shorterMs + longerMs
        ms = Math.min(ms, longerMs / times)
        problem = longerMs < grownLimitMs(shorterMs)
          ? undefined
          : `${shorterMs.toFixed(1)} ms for ${GROWTH_STEP * times} readings of ${shorter.text.length} characters, then ${longerMs.toFixed(1)} ms for ${times} of ${text.length}`
        if (problem === undefined) break
      }
      if (problem !== undefined) return problem
    }
    shorter = { text, ms }
  }
  return undefined
}
