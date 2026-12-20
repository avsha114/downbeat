// Fuzzes the deck's secret redaction past the suite's counts, with the generators redact.test.ts uses
// (tests/kit/redact-fuzz.ts). Run from the repository root with the plugin's tsx, which loads the module's .ts and
// .tsx files:
//
//   scripts/node_modules/.bin/tsx mods/smoke/redact-fuzz.mjs [--seed N] [--count N] [--base <redact.ts>]
//
// --seed N   seeds the generated lines with N and the random texts with N + 1 (default 20261020, the suite's lines).
// --count N  how many generated lines, and how many random texts, to read (default 20000).
// --base P   also loads redactSecrets and redactedLine from P, the deck/redact.ts of another tree's mods/ extracted
//            whole, for example:
//              b=$(mktemp -d) && git archive <commit> mods | tar -x -C "$b"
//              ... --base "$b/mods/deck/redact.ts"
//
// Each reader, redactSecrets, redactedLine and the run file cleaner (plainDocumentLines), reads every input. For each
// reader and kind of input it prints the inputs read, the leaks (inputs whose reading draws a generated secret), the
// texts not settled in one reading (a second reading changes them) and the time its first readings took. With --base it
// prints, for redactSecrets and redactedLine, the regressions: inputs whose reading by the base draws no secret and by
// this tree draws one. Exits 1 when any reader leaks or any regression shows, 2 on a wrong argument, and 0 otherwise.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { redactedLine, redactSecrets } from '../deck/redact.ts'
import { plainDocumentLines } from '../deck/view.tsx'
import { generatedLine, RANDOM_TEXT_SECRET_MARKER, randomText, seededRandom, SUITE_GENERATED_LINE_SEED } from '../tests/kit/redact-fuzz.ts'

const DEFAULT_COUNT = 20_000
const EXAMPLES_SHOWN = 5
const WRONG_ARGUMENT_STATUS = 2

const drawnRunFile = text => plainDocumentLines({ text, isTruncated: false }).join('\n')

const READERS = [['redactSecrets', redactSecrets], ['redactedLine', redactedLine], ['the run file cleaner', drawnRunFile]]

class WrongArgument extends Error {}

/** The codes parseArgs throws with for an argument it does not take. */
const PARSE_ARGUMENT_CODES = new Set(['ERR_PARSE_ARGS_UNKNOWN_OPTION', 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE', 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL'])

const isWrongArgument = error => error instanceof WrongArgument || PARSE_ARGUMENT_CODES.has(error?.code)

function wholeNumber(name, value, least) {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < least) throw new WrongArgument(`--${name} takes a whole number of at least ${least}, not ${JSON.stringify(value)}`)
  return number
}

function parsedOptions(argumentList) {
  const { values } = parseArgs({
    args: argumentList,
    options: { seed: { type: 'string' }, count: { type: 'string' }, base: { type: 'string' } },
    strict: true,
    allowPositionals: false,
  })
  const seed = values.seed === undefined ? SUITE_GENERATED_LINE_SEED : wholeNumber('seed', values.seed, 0)
  const count = values.count === undefined ? DEFAULT_COUNT : wholeNumber('count', values.count, 1)
  const base = values.base === undefined ? undefined : resolve(values.base)
  if (base !== undefined && !existsSync(base)) throw new WrongArgument(`--base names no file: ${base}`)
  return { seed, count, base }
}

/** Each kind of input: its name, the seed it is generated from, and its inputs, each a text and the secrets it holds. */
function fuzzInputs(seed, count) {
  const lineRandom = seededRandom(seed)
  const textRandom = seededRandom(seed + 1)
  const lines = Array.from({ length: count }, () => {
    const { text, markers } = generatedLine(lineRandom)
    return { text, secrets: markers }
  })
  const texts = Array.from({ length: count }, () => ({ text: randomText(textRandom), secrets: [RANDOM_TEXT_SECRET_MARKER] }))
  return [{ kind: 'generated lines', seed, inputs: lines }, { kind: 'random texts', seed: seed + 1, inputs: texts }]
}

const drawsASecret = (drawn, secrets) => secrets.some(secret => drawn.includes(secret))

const example = (text, drawn) => `  ${JSON.stringify(text)} -> ${JSON.stringify(drawn)}`

/** Reads every input with `read`: its leaks and its texts not settled in one reading, each with examples, and the time. */
function readingOf(read, inputs) {
  let elapsedMs = 0
  const leaks = []
  const unsettled = []
  for (const { text, secrets } of inputs) {
    const started = performance.now()
    const drawn = read(text)
    elapsedMs += performance.now() - started
    if (drawsASecret(drawn, secrets)) leaks.push(example(text, drawn))
    if (read(drawn) !== drawn) unsettled.push(example(text, drawn))
  }
  return { leaks, unsettled, elapsedMs }
}

/** The inputs `baseRead` draws no secret of and `read` draws one of. */
function regressionsOf(read, baseRead, inputs) {
  const regressions = []
  for (const { text, secrets } of inputs) {
    const drawn = read(text)
    if (drawsASecret(drawn, secrets) && !drawsASecret(baseRead(text), secrets)) regressions.push(example(text, drawn))
  }
  return regressions
}

function printExamples(heading, examples) {
  if (examples.length === 0) return
  console.log(`  ${heading}, the first ${Math.min(examples.length, EXAMPLES_SHOWN)}:`)
  for (const line of examples.slice(0, EXAMPLES_SHOWN)) console.log(`  ${line}`)
}

/** Prints each reader's reading of each kind of input; true when one leaked. */
function reportReadings(inputKinds) {
  let hasLeak = false
  for (const [name, read] of READERS) {
    for (const { kind, inputs } of inputKinds) {
      const { leaks, unsettled, elapsedMs } = readingOf(read, inputs)
      console.log(`${name}, ${kind}: ${inputs.length} read, ${leaks.length} leaks, ${unsettled.length} not settled in one reading, ${elapsedMs.toFixed(0)} ms`)
      printExamples('leaks', leaks)
      printExamples('not settled', unsettled)
      hasLeak ||= leaks.length > 0
    }
  }
  return hasLeak
}

/** Prints the regressions against the base's readers; true when one showed. */
async function reportRegressions(basePath, inputKinds) {
  const base = await import(pathToFileURL(basePath).href)
  const comparedReaders = [['redactSecrets', redactSecrets, base.redactSecrets], ['redactedLine', redactedLine, base.redactedLine]]
  let hasRegression = false
  for (const [name, read, baseRead] of comparedReaders) {
    if (typeof baseRead !== 'function') throw new WrongArgument(`--base exports no ${name}: ${basePath}`)
    for (const { kind, inputs } of inputKinds) {
      const regressions = regressionsOf(read, baseRead, inputs)
      console.log(`${name} against the base, ${kind}: ${regressions.length} regressions`)
      printExamples('regressions', regressions)
      hasRegression ||= regressions.length > 0
    }
  }
  return hasRegression
}

async function main(argumentList) {
  const { seed, count, base } = parsedOptions(argumentList)
  const inputKinds = fuzzInputs(seed, count)
  console.log(`redact-fuzz: ${inputKinds.map(({ kind, seed: kindSeed, inputs }) => `${inputs.length} ${kind} (seed ${kindSeed})`).join(', ')}${base ? `; base ${base}` : ''}`)
  const hasLeak = reportReadings(inputKinds)
  const hasRegression = base !== undefined && await reportRegressions(base, inputKinds)
  console.log(`redact-fuzz: ${hasLeak ? 'a reader leaks' : 'no reader leaks'}${base ? `, ${hasRegression ? 'a regression against the base' : 'no regression against the base'}` : ''}`)
  return hasLeak || hasRegression ? 1 : 0
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  if (!isWrongArgument(error)) throw error
  console.error(`redact-fuzz: ${error.message}`)
  process.exitCode = WRONG_ARGUMENT_STATUS
}
