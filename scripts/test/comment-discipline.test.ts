import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const SCRIPTS_DIR = join(__dirname, '..')
const FIXTURES_PATH = join(__dirname, 'comment-discipline.fixtures.json')

/**
 * A comment or test title that opens with a stage, round or plan label and attributes the code to
 * it. `runtime/engineering.md` forbids this in source: the history belongs in the implementation
 * report. The constraint a comment states may stay; the label naming which round produced it may
 * not.
 *
 * The label is caught whatever follows it — colon, em-dash, parenthesis, comma, or nothing at all —
 * because the attribution is the label itself, not the punctuation after it. The pattern stays
 * anchored to a line-leading `//` comment so it cannot match the label mentioned mid-sentence.
 */
const PROVENANCE_COMMENT = /^\s*\/\/\s*(?:Stage|Round|Plan)\s+[0-9]+(?:\.[0-9]+)?\b/
const PROVENANCE_TITLE = /\b(?:describe|it)\(\s*(['"`])\s*(?:M|E|W|PB|RC|X|H)[0-9]+\b/

interface SamplePair {
  readonly matches: readonly string[]
  readonly nonMatches: readonly string[]
}

interface CommentDisciplineFixture {
  readonly knownProvenanceSites: readonly string[]
  readonly commentSamples: SamplePair
  readonly titleSamples: SamplePair
}

/**
 * The pinned sites and the predicate self-test samples live in a `.json` fixture, not as string
 * literals in this file. This file is itself part of the `*.ts` corpus the scan below reads, so a
 * title-shaped sample quoted inline here would make the guard match its own bookkeeping. Reading
 * that data from a file the scan never inspects makes the corpus and the record disjoint by
 * construction rather than by care.
 */
const FIXTURE: CommentDisciplineFixture = JSON.parse(readFileSync(FIXTURES_PATH, 'utf8'))

/**
 * Every site in the tree that carries one today, as `<path>|<first 70 chars, whitespace-collapsed>`.
 * Keyed by site rather than counted per file: two opposite edits to one file cancel under a count
 * and stay invisible, which is how a census stops catching the thing it exists to catch.
 *
 * This set may SHRINK freely — removing a label and re-pinning is the point. It may only GROW with
 * a deliberate edit to the fixture, which is what makes a new violation visible in review instead
 * of silent.
 */
const KNOWN_PROVENANCE_SITES: readonly string[] = FIXTURE.knownProvenanceSites

function trackedTypeScriptFiles(): readonly string[] {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*.ts'], { cwd: SCRIPTS_DIR, encoding: 'utf8' })
    .split('\n')
    .filter(path => path && existsSync(join(SCRIPTS_DIR, path)))
}

function provenanceSites(): string[] {
  const found: string[] = []
  for (const relativePath of trackedTypeScriptFiles()) {
    for (const line of readFileSync(join(SCRIPTS_DIR, relativePath), 'utf8').split('\n')) {
      if (!PROVENANCE_COMMENT.test(line) && !PROVENANCE_TITLE.test(line)) continue
      found.push(relativePath + '|' + line.trim().replace(/\s+/g, ' ').slice(0, 70))
    }
  }
  return found.sort()
}

describe('source comments and test titles carry no round or finding provenance', () => {
  it('every provenance-labelled site in the tree is one already known, and no new one appeared', () => {
    const actual = provenanceSites()
    const known = new Set(KNOWN_PROVENANCE_SITES)
    const appeared = actual.filter((site) => !known.has(site))
    expect(appeared, `new provenance-labelled site(s); move the label to the implementation report, and keep only the constraint the comment states:\n` + appeared.join('\n')).toEqual([])
  })

  it('a site that dropped its label is removed from the pinned set, so the set only ever shrinks', () => {
    const actual = new Set(provenanceSites())
    const departed = KNOWN_PROVENANCE_SITES.filter((site) => !actual.has(site))
    expect(departed, `pinned site(s) no longer present — delete them from KNOWN_PROVENANCE_SITES:\n` + departed.join('\n')).toEqual([])
  })

  it('both predicates fire on a labelled sample and spare its unlabelled equivalent', () => {
    expect(FIXTURE.commentSamples.matches.length, 'fixture commentSamples.matches count changed; the loops below only assert something if this array is non-empty').toBe(3)
    expect(FIXTURE.commentSamples.nonMatches.length, 'fixture commentSamples.nonMatches count changed; the loops below only assert something if this array is non-empty').toBe(2)
    expect(FIXTURE.titleSamples.matches.length, 'fixture titleSamples.matches count changed; the loops below only assert something if this array is non-empty').toBe(2)
    expect(FIXTURE.titleSamples.nonMatches.length, 'fixture titleSamples.nonMatches count changed; the loops below only assert something if this array is non-empty').toBe(2)

    for (const sample of FIXTURE.commentSamples.matches) {
      expect(PROVENANCE_COMMENT.test(sample)).toBe(true)
    }
    for (const sample of FIXTURE.commentSamples.nonMatches) {
      expect(PROVENANCE_COMMENT.test(sample)).toBe(false)
    }
    for (const sample of FIXTURE.titleSamples.matches) {
      expect(PROVENANCE_TITLE.test(sample)).toBe(true)
    }
    for (const sample of FIXTURE.titleSamples.nonMatches) {
      expect(PROVENANCE_TITLE.test(sample)).toBe(false)
    }
  })

  it('the scan reaches a real corpus rather than an empty file list', () => {
    expect(trackedTypeScriptFiles().length).toBeGreaterThan(50)
  })
})
