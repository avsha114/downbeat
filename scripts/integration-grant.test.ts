import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { grantCandidates, isTestSupportPath } from './integration-grant.js'
import { parsePlan, type Plan } from './plan.js'
import { amendRun, execute, prepare, type Run, type RunnerHost } from './runner.js'
import type { Dispatch, Receipt } from './transport.js'

const FIXTURE = 'backend/src/shared/__tests__/valueFixtures/valueOverrides.fixture.ts'
const HELPER = 'test/helpers/x.ts'
const PASSING_TESTS = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map(name => `src/tests/${name}.test.js`)
const VALUE_SUITE = [...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(name => `tests/${name}.test.ts`), 'tests/value.test.ts', 'src/value.ts']
const PYTEST_SUITE = [
  'owned/test_c.py', ...['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 's', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'value', 'helper_user', 'skip', 'db'].map(name => `tests/test_${name}.py`),
  'tests/helpers/db.py', 'src/value.py', 'owned/printing.py',
]
const NODE_TEST_SUITE = ['tests/a.test.mjs', 'tests/value.test.mjs', 'tests/helpers/value.mjs', 'tests/helpers/logged.mjs', 'tests/helpers/data.mjs']
const VITEST_HELPER_SUITE = ['tests/a.test.js', 'tests/db.test.js', 'tests/helpers/db.js']
const VITEST_SUITE = ['tests/db.test.ts', 'tests/broken.test.ts', 'tests/diff.test.ts', 'tests/helpers/broken.ts', 'tests/helpers/logged.ts', 'tests/helpers/logged.js']
const BACKEND_SUITE = ['backend/test/helpers/db.js', 'backend/test/db.test.js', 'backend/test/a.test.js', 'backend/test/helpers/prisma.fixture.js']
const CONSOLE_SUITE = ['tests/helpers/x.ts', 'tests/helpers/db.ts', 'tests/p1.test.ts', 'tests/p2.test.ts', 'tests/helpers/x.js', 'tests/p1.test.js', 'tests/value.test.js', 'src/value.js', 'owned/test_errors.py']
const REPORTED_FILES = [
  ...PASSING_TESTS, 'src/tests/s.test.js', 'src/tests/logs.test.js', 'src/tests/fixtures/data.json', 'src/owned/c.test.js', ...VALUE_SUITE, ...PYTEST_SUITE,
  ...NODE_TEST_SUITE, ...VITEST_HELPER_SUITE, ...VITEST_SUITE, ...BACKEND_SUITE, ...CONSOLE_SUITE,
]
/** The root helper a runner configured with a backend root reports as test/helpers/db.js, as backend/test/helpers/db.js is. */
const ROOT_HELPER = 'test/helpers/db.js'
/** The package manifests the worktree tracks: every script keeps to its package's directory but test:backend and pretest:prepared. */
const MANIFESTS = {
  'package.json': { scripts: { test: 'vitest run', 'test:nested': 'npm test', 'test:prepared': 'vitest run', 'pretest:prepared': 'cd backend && echo ready', 'test:backend': 'cd backend && vitest run' } },
  'backend/package.json': { scripts: { test: 'vitest run' } },
}
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

/**
 * A worktree whose HEAD tracks the fixture, a helper, package manifests, a tracked .downbeat file, a symlink, a submodule,
 * the files the captured test runner outputs below name and `extra`.
 */
function integrationWorktree(extra: readonly string[] = []): string {
  const worktree = mkdtempSync(join(tmpdir(), 'downbeat-grant-'))
  roots.push(worktree)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  for (const path of [FIXTURE, HELPER, 'src/owned.ts', '.downbeat/runs/a', 'docs/plans/test/plan.yaml', ...REPORTED_FILES, ...extra]) write(worktree, path, 'tracked\n')
  for (const [path, manifest] of Object.entries(MANIFESTS)) write(worktree, path, JSON.stringify(manifest))
  symlinkSync('x.ts', join(worktree, 'test/helpers/link.ts'))
  git('add', '--force', '.')
  git('commit', '-m', 'tracked files')
  git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD')},test/fixtures/vendored`)
  git('commit', '-m', 'submodule')
  write(worktree, 'test/helpers/untracked.ts', 'untracked\n')
  return worktree
}

/** A check log as the controller writes it: command, directory and timing lines, a blank line, then the output. */
function checkLog(worktree: string, output: string, command = 'npm test'): string {
  return `command: ${command}\ncwd: ${worktree}\nstarted: 2026-10-15T00:00:00.000Z\nfinished: 2026-10-15T00:00:01.000Z\n\n${output}\n\nerror: Check exited with 1\n`
}

const paths = (log: string, worktree: string, owned: string[] = [], refused: string[] = []) => grantCandidates(log, worktree, owned, refused).map(candidate => candidate.path)
const streams = (stdout: string[], stderr: string[]) => `${stdout.join('\n')}\n${stderr.join('\n')}`

/** vitest 3.2.7's report of one failed test whose stack lists `locations`. */
function vitestFailure(locations: readonly string[]): string {
  return [
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯', '', ' FAIL  tests/gate.test.ts > gate', 'TypeError: prisma.$executeRaw is not a function',
    ...locations.map(location => ` ❯ ${location}`), '', '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  ].join('\n')
}

/** A header as pytest 9.1.1's terminal writer draws it across `width` columns. */
function pytestHeader(fill: string, title: string, width = 80): string {
  const side = fill.repeat(Math.max(Math.floor((width - title.length - 2) / 2), 1))
  const line = `${side} ${title} ${side}`
  return line.length < width ? `${line}${fill}` : line
}

/** vitest 3.2.7's non-TTY output at `root`: six passing files, one skipped, and src/owned/c.test.js failing. */
const vitestRun = (root: string) => streams([
  '',
  ` RUN  v3.2.7 ${root}`,
  '',
  ' ❯ src/owned/c.test.js (1 test | 1 failed) 3ms',
  '   × fails 2ms',
  '     → expected 1 to be 2 // Object.is equality',
  ' ✓ src/tests/p3.test.js (1 test) 1ms',
  ' ✓ src/tests/p5.test.js (1 test) 1ms',
  ' ✓ src/tests/p6.test.js (1 test) 1ms',
  ' ✓ src/tests/p4.test.js (1 test) 1ms',
  ' ✓ src/tests/p1.test.js (1 test) 1ms',
  ' ✓ src/tests/p2.test.js (1 test) 1ms',
  ' ↓ src/tests/s.test.js (1 test | 1 skipped)',
  '',
  ' Test Files  1 failed | 6 passed | 1 skipped (8)',
  '      Tests  1 failed | 6 passed | 1 skipped (8)',
  '   Start at  05:36:46',
  '   Duration  649ms (transform 9ms, setup 0ms, collect 13ms, tests 7ms, environment 0ms, prepare 155ms)',
  '',
], [
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  src/owned/c.test.js > fails',
  'AssertionError: expected 1 to be 2 // Object.is equality',
  '',
  '\x1b[32m- Expected\x1b[39m',
  '\x1b[31m+ Received\x1b[39m',
  '',
  '\x1b[32m- 2\x1b[39m',
  '\x1b[31m+ 1\x1b[39m',
  '',
  ' ❯ src/owned/c.test.js:1:33',
  '      1| test(\'fails\', () => { expect(1).toBe(2) })',
  '       |                                 ^',
  '      2| ',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  '',
])

/** vitest 3.2.7's non-TTY output at `root`: tests/a to g pass, and tests/value.test.ts fails on the value src/value.ts exports. */
const vitestValueRun = (root: string) => streams([
  '',
  ` RUN  v3.2.7 ${root}`,
  '',
  ' ❯ tests/value.test.ts (1 test | 1 failed) 3ms',
  '   × value 3ms',
  '     → expected 2 to be 1 // Object.is equality',
  ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(name => ` ✓ tests/${name}.test.ts (1 test) 1ms`),
  '',
  ' Test Files  1 failed | 7 passed (8)',
  '      Tests  1 failed | 7 passed (8)',
  '   Start at  05:34:10',
  '   Duration  723ms (transform 48ms, setup 0ms, collect 61ms, tests 8ms, environment 0ms, prepare 158ms)',
  '',
], [
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  tests/value.test.ts > value',
  'AssertionError: expected 2 to be 1 // Object.is equality',
  '',
  '\x1b[32m- Expected\x1b[39m',
  '\x1b[31m+ Received\x1b[39m',
  '',
  '\x1b[32m- 1\x1b[39m',
  '\x1b[31m+ 2\x1b[39m',
  '',
  ' ❯ tests/value.test.ts:3:37',
  '      1| import { expect, test } from \'vitest\'',
  '      2| import { value } from \'../src/value\'',
  '      3| test(\'value\', () => { expect(value).toBe(1) })',
  '       |                                     ^',
  '      4| ',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  '',
])

/** vitest 3.2.7's non-TTY output at `root` when a passing test logs file paths and the failing src/owned/c.test.js logs too. */
const vitestConsoleRun = (root: string) => streams([
  '',
  ` RUN  v3.2.7 ${root}`,
  '',
  'stdout | src/tests/logs.test.js > logs',
  'loading src/tests/fixtures/data.json',
  '',
  ' ✓ src/tests/logs.test.js (1 test) 1ms',
  'stdout | src/owned/c.test.js > fails',
  'owned log',
  '',
  ' ❯ src/owned/c.test.js (1 test | 1 failed) 3ms',
  '   × fails 3ms',
  '     → expected 1 to be 2 // Object.is equality',
  ' ✓ src/tests/p1.test.js (1 test) 1ms',
  '',
  ' Test Files  1 failed | 2 passed (3)',
  '      Tests  1 failed | 2 passed (3)',
  '   Start at  05:31:07',
  '   Duration  263ms (transform 8ms, setup 0ms, collect 5ms, tests 5ms, environment 0ms, prepare 70ms)',
  '',
], [
  'stderr | src/tests/logs.test.js > logs',
  'warned about src/tests/p1.test.js',
  '',
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  src/owned/c.test.js > fails',
  'AssertionError: expected 1 to be 2 // Object.is equality',
  '',
  ' ❯ src/owned/c.test.js:1:59',
  '      1| test(\'fails\', () => { console.log(\'owned log\'); expect(1).toBe(2) })',
  '       |                                                           ^',
  '      2| ',
  '',
])

/** vitest 3.2.7's verbose output at `root`: tests/a.test.js passes logging tests/helpers/db.js, and tests/db.test.js fails inside it. */
const vitestVerboseHelperRun = (root: string) => [
  '',
  ` RUN  v3.2.7 ${root}`,
  '',
  'stdout | tests/a.test.js > passes',
  'reading tests/helpers/db.js',
  '',
  ' ✓ tests/a.test.js > passes 1ms',
  ' × tests/db.test.js > loads 2ms',
  '   → prisma.$executeRaw is not a function',
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  tests/db.test.js > loads',
  'TypeError: prisma.$executeRaw is not a function',
  ' ❯ missing tests/helpers/db.js:5:9',
  '      3| }',
  '      4| function missing() {',
  '      5|   throw new TypeError(\'prisma.$executeRaw is not a function\')',
  '       |         ^',
  '      6| }',
  '      7| ',
  ' ❯ load tests/helpers/db.js:2:10',
  ' ❯ tests/db.test.js:3:27',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  '',
  '',
  ' Test Files  1 failed | 1 passed (2)',
  '      Tests  1 failed | 1 passed (2)',
  '   Start at  06:45:18',
  '   Duration  94ms (transform 9ms, setup 0ms, collect 10ms, tests 3ms, environment 0ms, prepare 47ms)',
].join('\n')

const JEST_FAILURE = [
  'FAIL src/owned/c.test.js',
  '  ● fails',
  '',
  '    expect(received).toBe(expected) // Object.is equality',
  '',
  '    Expected: 2',
  '    Received: 1',
  '',
  '    > 1 | test(\'fails\', () => { expect(1).toBe(2) })',
  '        |                                 ^',
  '      2 |',
  '',
  '      at Object.toBe (src/owned/c.test.js:1:33)',
  '',
]

/** jest 30.5.1's output outside an agent: src/owned/c.test.js fails, and the passing src/tests/logs.test.js logs a path. */
const jestRun = streams([], [
  ...JEST_FAILURE,
  'PASS src/tests/p6.test.js',
  'PASS src/tests/logs.test.js',
  '  ● Console',
  '',
  '    console.log',
  '      loading src/tests/fixtures/data.json',
  '',
  '      at Object.log (src/tests/logs.test.js:1:30)',
  '',
  'PASS src/tests/p4.test.js',
  'PASS src/tests/p1.test.js',
  'PASS src/tests/p2.test.js',
  'PASS src/tests/p3.test.js',
  'PASS src/tests/p5.test.js',
  '',
  'Test Suites: 1 failed, 7 passed, 8 total',
  'Tests:       1 failed, 7 passed, 8 total',
  'Snapshots:   0 total',
  'Time:        0.117 s, estimated 1 s',
  'Ran all test suites.',
  '',
])

/** jest 30.5.1's `--verbose` output under Claude Code, which reports only failures but keeps a passing test's console call. */
const jestAgentRun = streams([
  '  console.log',
  '    loading src/tests/fixtures/data.json',
  '',
  '      at Object.log (src/tests/logs.test.js:1:30)',
  '',
  '',
], [
  ...JEST_FAILURE,
  'Test Suites: 1 failed, 7 passed, 8 total',
  'Tests:       1 failed, 7 passed, 8 total',
  'Snapshots:   0 total',
  'Time:        0.118 s, estimated 1 s',
  'Ran all test suites.',
  '',
])

/** pytest 9.1.1's default output at `root`: owned/test_c.py fails, tests/test_p1 to p6 pass and tests/test_s.py is skipped. */
const pytestRun = (root: string) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
  `rootdir: ${root}`,
  'collected 8 items',
  '',
  'owned/test_c.py F                                                        [ 12%]',
  'tests/test_p1.py .                                                       [ 25%]',
  'tests/test_p2.py .                                                       [ 37%]',
  'tests/test_p3.py .                                                       [ 50%]',
  'tests/test_p4.py .                                                       [ 62%]',
  'tests/test_p5.py .                                                       [ 75%]',
  'tests/test_p6.py .                                                       [ 87%]',
  'tests/test_s.py s                                                        [100%]',
  '',
  '=================================== FAILURES ===================================',
  '__________________________________ test_fails __________________________________',
  '',
  '    def test_fails():',
  '>       assert 1 == 2',
  'E       assert 1 == 2',
  '',
  'owned/test_c.py:2: AssertionError',
  '=========================== short test summary info ============================',
  'FAILED owned/test_c.py::test_fails - assert 1 == 2',
  '==================== 1 failed, 6 passed, 1 skipped in 0.01s ====================',
].join('\n')

/** The same pytest run with `-v`. */
const pytestVerboseRun = (root: string) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0 -- /usr/local/bin/python3',
  `rootdir: ${root}`,
  'collecting ... collected 8 items',
  '',
  'owned/test_c.py::test_fails FAILED                                       [ 12%]',
  'tests/test_p1.py::test_p1 PASSED                                         [ 25%]',
  'tests/test_p2.py::test_p2 PASSED                                         [ 37%]',
  'tests/test_p3.py::test_p3 PASSED                                         [ 50%]',
  'tests/test_p4.py::test_p4 PASSED                                         [ 62%]',
  'tests/test_p5.py::test_p5 PASSED                                         [ 75%]',
  'tests/test_p6.py::test_p6 PASSED                                         [ 87%]',
  'tests/test_s.py::test_skipped SKIPPED (not here)                         [100%]',
  '',
  '=================================== FAILURES ===================================',
  '__________________________________ test_fails __________________________________',
  '',
  '    def test_fails():',
  '>       assert 1 == 2',
  'E       assert 1 == 2',
  '',
  'owned/test_c.py:2: AssertionError',
  '=========================== short test summary info ============================',
  'FAILED owned/test_c.py::test_fails - assert 1 == 2',
  '==================== 1 failed, 6 passed, 1 skipped in 0.01s ====================',
].join('\n')

/** The same pytest run with `-q`, which names a file only in its failure report. */
const pytestQuietRun = [
  'F......s                                                                 [100%]',
  '=================================== FAILURES ===================================',
  '__________________________________ test_fails __________________________________',
  '',
  '    def test_fails():',
  '>       assert 1 == 2',
  'E       assert 1 == 2',
  '',
  'owned/test_c.py:2: AssertionError',
  '=========================== short test summary info ============================',
  'FAILED owned/test_c.py::test_fails - assert 1 == 2',
  '1 failed, 6 passed, 1 skipped in 0.01s',
].join('\n')

/** The same pytest run with `-v -rs`, whose summary lists the skipped test and not the failed one. */
const pytestSkipSummaryRun = (root: string) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0 -- /usr/local/bin/python3',
  `rootdir: ${root}`,
  'collecting ... collected 8 items',
  '',
  'owned/test_c.py::test_fails FAILED                                       [ 12%]',
  'tests/test_p1.py::test_p1 PASSED                                         [ 25%]',
  'tests/test_p2.py::test_p2 PASSED                                         [ 37%]',
  'tests/test_p3.py::test_p3 PASSED                                         [ 50%]',
  'tests/test_p4.py::test_p4 PASSED                                         [ 62%]',
  'tests/test_p5.py::test_p5 PASSED                                         [ 75%]',
  'tests/test_p6.py::test_p6 PASSED                                         [ 87%]',
  'tests/test_s.py::test_skipped SKIPPED (not here)                         [100%]',
  '',
  '=================================== FAILURES ===================================',
  '__________________________________ test_fails __________________________________',
  '',
  '    def test_fails():',
  '>       assert 1 == 2',
  'E       assert 1 == 2',
  '',
  'owned/test_c.py:2: AssertionError',
  '=========================== short test summary info ============================',
  'SKIPPED [1] tests/test_s.py:5: not here',
  '==================== 1 failed, 6 passed, 1 skipped in 0.01s ====================',
].join('\n')

/** pytest 9.1.1's default output at `root`: tests/test_a to g pass, and tests/test_value.py fails on the value src/value.py sets. */
const pytestValueRun = (root: string) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
  `rootdir: ${root}`,
  'collected 8 items',
  '',
  'tests/test_a.py .                                                        [ 12%]',
  'tests/test_b.py .                                                        [ 25%]',
  'tests/test_c.py .                                                        [ 37%]',
  'tests/test_d.py .                                                        [ 50%]',
  'tests/test_e.py .                                                        [ 62%]',
  'tests/test_f.py .                                                        [ 75%]',
  'tests/test_g.py .                                                        [ 87%]',
  'tests/test_value.py F                                                    [100%]',
  '',
  '=================================== FAILURES ===================================',
  '__________________________________ test_value __________________________________',
  '',
  '    def test_value():',
  '>       assert value == 1',
  'E       assert 2 == 1',
  '',
  'tests/test_value.py:5: AssertionError',
  '=========================== short test summary info ============================',
  'FAILED tests/test_value.py::test_value - assert 2 == 1',
  '========================= 1 failed, 7 passed in 0.01s ==========================',
].join('\n')

/** pytest 9.1.1's default output at `root`: owned/test_c.py fails, and tests/test_helper_user.py fails inside tests/helpers/db.py. */
const pytestHelperRun = (root: string) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
  `rootdir: ${root}`,
  'collected 10 items',
  '',
  'owned/test_c.py F                                                        [ 10%]',
  'tests/test_helper_user.py F                                              [ 20%]',
  'tests/test_p1.py .                                                       [ 30%]',
  'tests/test_p2.py .                                                       [ 40%]',
  'tests/test_p3.py .                                                       [ 50%]',
  'tests/test_p4.py .                                                       [ 60%]',
  'tests/test_p5.py .                                                       [ 70%]',
  'tests/test_p6.py .                                                       [ 80%]',
  'tests/test_skip.py s.                                                    [100%]',
  '',
  '=================================== FAILURES ===================================',
  '__________________________________ test_fails __________________________________',
  '',
  '    def test_fails():',
  '>       assert 1 == 2',
  'E       assert 1 == 2',
  '',
  'owned/test_c.py:2: AssertionError',
  '_______________________________ test_uses_helper _______________________________',
  '',
  '    def test_uses_helper():',
  '>       setup()',
  '',
  'tests/test_helper_user.py:6: ',
  '_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ ',
  'tests/helpers/db.py:13: in setup',
  '    return query(connection)',
  '           ^^^^^^^^^^^^^^^^^',
  '_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ ',
  '',
  'connection = None',
  '',
  '    def query(connection):',
  '>       return connection.execute("select 1")',
  '               ^^^^^^^^^^^^^^^^^^',
  'E       AttributeError: \'NoneType\' object has no attribute \'execute\'',
  '',
  'tests/helpers/db.py:6: AttributeError',
  '=========================== short test summary info ============================',
  'FAILED owned/test_c.py::test_fails - assert 1 == 2',
  'FAILED tests/test_helper_user.py::test_uses_helper - AttributeError: \'NoneTyp...',
  '==================== 2 failed, 7 passed, 1 skipped in 0.01s ====================',
].join('\n')

/** pytest 9.1.1's output at `root` with `-rN`: the fixture tests/test_db.py uses errors inside tests/helpers/db.py at setup. */
const pytestSetupErrorRun = (root: string) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
  `rootdir: ${root}`,
  'collected 3 items',
  '',
  'tests/test_a.py .                                                        [ 33%]',
  'tests/test_b.py .                                                        [ 66%]',
  'tests/test_db.py E                                                       [100%]',
  '',
  '==================================== ERRORS ====================================',
  '_________________________ ERROR at setup of test_query _________________________',
  '',
  '    @pytest.fixture',
  '    def connection():',
  '>       return connect()',
  '               ^^^^^^^^^',
  '',
  'tests/test_db.py:7: ',
  '_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ ',
  '',
  '    def connect():',
  '>       raise ConnectionError("no database at tests/fixtures/db.sqlite")',
  'E       ConnectionError: no database at tests/fixtures/db.sqlite',
  '',
  'tests/helpers/db.py:2: ConnectionError',
  '========================== 2 passed, 1 error in 0.01s ==========================',
].join('\n')

/** pytest 9.1.1's default output at `root`: owned/test_c.py fails after printing a passing test file's path to stdout and stderr. */
const pytestCapturedOutputRun = (root: string) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
  `rootdir: ${root}`,
  'collected 2 items',
  '',
  'owned/test_c.py F                                                        [ 50%]',
  'tests/test_p1.py .                                                       [100%]',
  '',
  '=================================== FAILURES ===================================',
  '__________________________________ test_fails __________________________________',
  '',
  '    def test_fails():',
  '        print("Cannot open tests/test_p1.py")',
  '        print("Error: tests/test_p1.py is fine", file=sys.stderr)',
  '>       assert 1 == 2',
  'E       assert 1 == 2',
  '',
  'owned/test_c.py:7: AssertionError',
  '----------------------------- Captured stdout call -----------------------------',
  'Cannot open tests/test_p1.py',
  '----------------------------- Captured stderr call -----------------------------',
  'Error: tests/test_p1.py is fine',
  '=========================== short test summary info ============================',
  'FAILED owned/test_c.py::test_fails - assert 1 == 2',
  '========================= 1 failed, 1 passed in 0.01s ==========================',
].join('\n')

/**
 * node 24.18.0's `node --test` output at `root`: tests/a.test.mjs passes after logging an error tests/helpers/logged.mjs
 * threw, tests/value.test.mjs fails once on its own assertion and once inside tests/helpers/value.mjs, and one test is skipped.
 */
const nodeTestRun = (root: string) => [
  'Error: logged helper broke',
  `    at logged (file://${root}/tests/helpers/logged.mjs:1:34)`,
  `    at TestContext.<anonymous> (file://${root}/tests/a.test.mjs:4:9)`,
  '    at Test.runInAsyncScope (node:async_hooks:227:14)',
  '    at Test.run (node:internal/test_runner/test:1325:25)',
  '    at Test.start (node:internal/test_runner/test:1191:17)',
  '    at startSubtestAfterBootstrap (node:internal/test_runner/harness:385:17)',
  'Build summary',
  '',
  '✔ compiled 3 modules',
  'Error: Cannot open tests/helpers/data.mjs',
  '✔ a passes (0.557917ms)',
  '✖ value (0.5055ms)',
  '✖ helper (0.041625ms)',
  '﹣ skipped (0.053917ms) # not here',
  'ℹ tests 4',
  'ℹ suites 0',
  'ℹ pass 1',
  'ℹ fail 2',
  'ℹ cancelled 0',
  'ℹ skipped 1',
  'ℹ todo 0',
  'ℹ duration_ms 34.9595',
  '',
  '✖ failing tests:',
  '',
  'test at tests/value.test.mjs:4:1',
  '✖ value (0.5055ms)',
  '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
  '  ',
  '  1 !== 2',
  '  ',
  `      at TestContext.<anonymous> (file://${root}/tests/value.test.mjs:4:30)`,
  '      at Test.runInAsyncScope (node:async_hooks:227:14)',
  '      at Test.run (node:internal/test_runner/test:1325:25)',
  '      at Test.start (node:internal/test_runner/test:1191:17)',
  '      at startSubtestAfterBootstrap (node:internal/test_runner/harness:385:17) {',
  '    generatedMessage: true,',
  '    code: \'ERR_ASSERTION\',',
  '    actual: 1,',
  '    expected: 2,',
  '    operator: \'strictEqual\',',
  '    diff: \'simple\'',
  '  }',
  '',
  'test at tests/value.test.mjs:5:1',
  '✖ helper (0.041625ms)',
  '  Error: value helper broke',
  `      at value (file://${root}/tests/helpers/value.mjs:1:33)`,
  `      at TestContext.<anonymous> (file://${root}/tests/value.test.mjs:5:24)`,
  '      at Test.runInAsyncScope (node:async_hooks:227:14)',
  '      at Test.run (node:internal/test_runner/test:1325:25)',
  '      at Test.processPendingSubtests (node:internal/test_runner/test:911:18)',
  '      at Test.postRun (node:internal/test_runner/test:1465:19)',
  '      at Test.run (node:internal/test_runner/test:1390:12)',
  '      at async startSubtestAfterBootstrap (node:internal/test_runner/harness:385:3)',
].join('\n')

/** The same node --test run with `--test-reporter=tap`, which prints the tests' own output as comments. */
const nodeTestTapRun = (root: string) => [
  'TAP version 13',
  '# Error: logged helper broke',
  `#     at logged (file://${root}/tests/helpers/logged.mjs:1:34)`,
  `#     at TestContext.<anonymous> (file://${root}/tests/a.test.mjs:4:9)`,
  '#     at Test.runInAsyncScope (node:async_hooks:227:14)',
  '#     at Test.run (node:internal/test_runner/test:1325:25)',
  '#     at Test.start (node:internal/test_runner/test:1191:17)',
  '#     at startSubtestAfterBootstrap (node:internal/test_runner/harness:385:17)',
  '# Build summary',
  '# ✔ compiled 3 modules',
  '# Error: Cannot open tests/helpers/data.mjs',
  '# Subtest: a passes',
  'ok 1 - a passes',
  '  ---',
  '  duration_ms: 0.571417',
  '  type: \'test\'',
  '  ...',
  '# Subtest: value',
  'not ok 2 - value',
  '  ---',
  '  duration_ms: 0.516917',
  '  type: \'test\'',
  `  location: '${root}/tests/value.test.mjs:4:1'`,
  '  failureType: \'testCodeFailure\'',
  '  error: |-',
  '    Expected values to be strictly equal:',
  '    ',
  '    1 !== 2',
  '    ',
  '  code: \'ERR_ASSERTION\'',
  '  name: \'AssertionError\'',
  '  expected: 2',
  '  actual: 1',
  '  operator: \'strictEqual\'',
  '  stack: |-',
  `    TestContext.<anonymous> (file://${root}/tests/value.test.mjs:4:30)`,
  '    Test.runInAsyncScope (node:async_hooks:227:14)',
  '    Test.run (node:internal/test_runner/test:1325:25)',
  '    Test.start (node:internal/test_runner/test:1191:17)',
  '    startSubtestAfterBootstrap (node:internal/test_runner/harness:385:17)',
  '  ...',
  '# Subtest: helper',
  'not ok 3 - helper',
  '  ---',
  '  duration_ms: 0.042166',
  '  type: \'test\'',
  `  location: '${root}/tests/value.test.mjs:5:1'`,
  '  failureType: \'testCodeFailure\'',
  '  error: \'value helper broke\'',
  '  code: \'ERR_TEST_FAILURE\'',
  '  stack: |-',
  `    value (file://${root}/tests/helpers/value.mjs:1:33)`,
  `    TestContext.<anonymous> (file://${root}/tests/value.test.mjs:5:24)`,
  '    Test.runInAsyncScope (node:async_hooks:227:14)',
  '    Test.run (node:internal/test_runner/test:1325:25)',
  '    Test.processPendingSubtests (node:internal/test_runner/test:911:18)',
  '    Test.postRun (node:internal/test_runner/test:1465:19)',
  '    Test.run (node:internal/test_runner/test:1390:12)',
  '    async startSubtestAfterBootstrap (node:internal/test_runner/harness:385:3)',
  '  ...',
  '# Subtest: skipped',
  'ok 4 - skipped # SKIP not here',
  '  ---',
  '  duration_ms: 0.052667',
  '  type: \'test\'',
  '  ...',
  '1..4',
  '# tests 4',
  '# suites 0',
  '# pass 1',
  '# fail 2',
  '# cancelled 0',
  '# skipped 1',
  '# todo 0',
  '# duration_ms 35.597959',
].join('\n')

/** tsc 5.9.3's output for a type error in test/helpers/x.ts, plain and with `--pretty`. */
const TSC_RUNS = [
  ['plain', 'test/helpers/x.ts(1,14): error TS2322: Type \'string\' is not assignable to type \'number\'.'],
  ['--pretty', [
    '\x1b[96mtest/helpers/x.ts\x1b[0m:\x1b[93m1\x1b[0m:\x1b[93m14\x1b[0m - \x1b[91merror\x1b[0m\x1b[90m TS2322: \x1b[0mType \'string\' is not assignable to type \'number\'.',
    '',
    '\x1b[7m1\x1b[0m export const helper: number = \'x\'',
    '\x1b[7m \x1b[0m \x1b[91m             ~~~~~~\x1b[0m',
    '',
    '',
    'Found 1 error in test/helpers/x.ts\x1b[90m:1\x1b[0m',
  ].join('\n')],
]

/** vitest 3.2.7's output from `cd backend && vitest run` at `root`: backend/test/db.test.js fails inside backend/test/helpers/db.js. */
const vitestBackendRun = (root: string) => streams([
  '',
  ` RUN  v3.2.7 ${root}`,
  '',
  ' ✓ test/a.test.js (1 test) 1ms',
  ' ❯ test/db.test.js (1 test | 1 failed) 2ms',
  '   × loads 2ms',
  '     → prisma.executeRaw is not a function',
  '',
  ' Test Files  1 failed | 1 passed (2)',
  '      Tests  1 failed | 1 passed (2)',
  '   Start at  08:04:53',
  '   Duration  98ms (transform 8ms, setup 0ms, collect 7ms, tests 3ms, environment 0ms, prepare 53ms)',
  '',
], [
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  test/db.test.js > loads',
  'TypeError: prisma.executeRaw is not a function',
  ' ❯ connect test/helpers/db.js:3:17',
  '      1| export function connect(prisma) {',
  '      2|   const value = 1',
  '      3|   return prisma.executeRaw(value)',
  '       |                 ^',
  '      4| }',
  '      5| ',
  ' ❯ test/db.test.js:2:30',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  '',
])

const VITEST_VALUE_FAILURE = [
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  tests/value.test.ts > value',
  'AssertionError: expected 2 to be 1 // Object.is equality',
  '',
  '\x1b[32m- Expected\x1b[39m',
  '\x1b[31m+ Received\x1b[39m',
  '',
  '\x1b[32m- 1\x1b[39m',
  '\x1b[31m+ 2\x1b[39m',
  '',
  ' ❯ tests/value.test.ts:2:37',
  '      1| import { value } from \'../src/value\'',
  '      2| test(\'value\', () => { expect(value).toBe(1) })',
  '       |                                     ^',
  '      3| ',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  '',
]

/**
 * vitest 3.2.7's output at `root`: tests/p1 and p2 pass, logging with console.log and console.warn a message with a blank
 * line before a line that names tests/helpers/x.ts or db.ts, and tests/value.test.ts fails on the value src/value.ts exports.
 */
const VITEST_BLANK_LINE_CONSOLE_RUNS: Array<[string, (root: string) => string]> = [
  ['default', root => streams([
    '',
    ` RUN  v3.2.7 ${root}`,
    '',
    'stdout | tests/p1.test.ts > logs',
    'Loading fixtures',
    '',
    'Error: Cannot open tests/helpers/x.ts, falling back',
    '',
    ' ✓ tests/p1.test.ts (1 test) 1ms',
    ' ✓ tests/p2.test.ts (1 test) 1ms',
    ' ❯ tests/value.test.ts (1 test | 1 failed) 3ms',
    '   × value 2ms',
    '     → expected 2 to be 1 // Object.is equality',
    '',
    ' Test Files  1 failed | 2 passed (3)',
    '      Tests  1 failed | 2 passed (3)',
    '   Start at  08:05:01',
    '   Duration  193ms (transform 26ms, setup 0ms, collect 26ms, tests 5ms, environment 0ms, prepare 69ms)',
    '',
  ], [
    'stderr | tests/p2.test.ts > warns',
    'deprecated helper',
    '',
    'Could not load tests/helpers/db.ts; using defaults',
    '',
    '',
    ...VITEST_VALUE_FAILURE,
  ])],
  ['--reporter=verbose 2>&1', root => [
    '',
    ` RUN  v3.2.7 ${root}`,
    '',
    'stdout | tests/p1.test.ts > logs',
    'Loading fixtures',
    '',
    'Error: Cannot open tests/helpers/x.ts, falling back',
    '',
    ' ✓ tests/p1.test.ts > logs 1ms',
    ' × tests/value.test.ts > value 3ms',
    '   → expected 2 to be 1 // Object.is equality',
    'stderr | tests/p2.test.ts > warns',
    'deprecated helper',
    '',
    'Could not load tests/helpers/db.ts; using defaults',
    '',
    ' ✓ tests/p2.test.ts > warns 1ms',
    '',
    ...VITEST_VALUE_FAILURE,
    '',
    ' Test Files  1 failed | 2 passed (3)',
    '      Tests  1 failed | 2 passed (3)',
    '   Start at  08:13:28',
    '   Duration  189ms (transform 25ms, setup 0ms, collect 26ms, tests 5ms, environment 0ms, prepare 68ms)',
    '',
  ].join('\n')],
  ['--printConsoleTrace', root => streams([
    '',
    ` RUN  v3.2.7 ${root}`,
    '',
    'stdout | tests/p1.test.ts > logs',
    'Loading fixtures',
    '',
    'Error: Cannot open tests/helpers/x.ts, falling back',
    ' ❯ tests/p1.test.ts:1:30',
    '',
    ' ✓ tests/p1.test.ts (1 test) 2ms',
    ' ❯ tests/value.test.ts (1 test | 1 failed) 3ms',
    '   × value 3ms',
    '     → expected 2 to be 1 // Object.is equality',
    ' ✓ tests/p2.test.ts (1 test) 2ms',
    '',
    ' Test Files  1 failed | 2 passed (3)',
    '      Tests  1 failed | 2 passed (3)',
    '   Start at  08:13:29',
    '   Duration  193ms (transform 26ms, setup 0ms, collect 26ms, tests 7ms, environment 0ms, prepare 68ms)',
    '',
  ], [
    'stderr | tests/p2.test.ts > warns',
    'deprecated helper',
    '',
    'Could not load tests/helpers/db.ts; using defaults',
    ' ❯ tests/p2.test.ts:1:31',
    '',
    '',
    ...VITEST_VALUE_FAILURE,
  ])],
]

const JEST_VALUE_FAILURE = [
  '  ● value',
  '',
  '    expect(received).toBe(expected) // Object.is equality',
  '',
  '    Expected: 1',
  '    Received: 2',
  '',
  '      2 | test(\'value\', () => {',
  '      3 |   console.error(\'broken fixture\\n\\nUnable to read tests/helpers/db.js\\n\\n    at helper (tests/helpers/db.js:3:5)\')',
  '    > 4 |   expect(value).toBe(1)',
  '        |                 ^',
  '      5 | })',
  '      6 |',
  '',
  '      at Object.toBe (tests/value.test.js:4:17)',
  '',
]
const JEST_SUMMARY = ['Test Suites: 1 failed, 1 passed, 2 total', 'Tests:       1 failed, 1 passed, 2 total', 'Snapshots:   0 total', 'Time:        0.123 s, estimated 1 s', 'Ran all test suites.']
const jestConsoleError = (indent: string, origin: string, source: string[]) => [
  `${indent}console.error`, `${indent}  broken fixture`, `${indent}  `, `${indent}  Unable to read tests/helpers/db.js`, `${indent}  `,
  `${indent}      at helper (tests/helpers/db.js:3:5)`, '', ...source, '', `      at Object.error (${origin})`, '',
]
const JEST_P1_SOURCE = [
  '      1 | test(\'logs\', () => {',
  '      2 |   console.log(\'Loading fixtures\\n\\nError: Cannot open tests/helpers/x.js, falling back\')',
  '    > 3 |   console.warn(\'deprecated helper\\n\\nCould not load tests/helpers/db.js; using defaults\')',
  '        |           ^',
  '      4 |   console.error(\'broken fixture\\n\\nUnable to read tests/helpers/db.js\\n\\n    at helper (tests/helpers/db.js:3:5)\')',
  '      5 |   expect(1).toBe(1)',
  '      6 | })',
]
const JEST_P1_ERROR_SOURCE = [
  '      2 |   console.log(\'Loading fixtures\\n\\nError: Cannot open tests/helpers/x.js, falling back\')',
  '      3 |   console.warn(\'deprecated helper\\n\\nCould not load tests/helpers/db.js; using defaults\')',
  '    > 4 |   console.error(\'broken fixture\\n\\nUnable to read tests/helpers/db.js\\n\\n    at helper (tests/helpers/db.js:3:5)\')',
  '        |           ^',
  '      5 |   expect(1).toBe(1)',
  '      6 | })',
  '      7 |',
]
const JEST_VALUE_ERROR_SOURCE = [
  '      1 | const value = require(\'../src/value\')',
  '      2 | test(\'value\', () => {',
  '    > 3 |   console.error(\'broken fixture\\n\\nUnable to read tests/helpers/db.js\\n\\n    at helper (tests/helpers/db.js:3:5)\')',
  '        |           ^',
  '      4 |   expect(value).toBe(1)',
  '      5 | })',
  '      6 |',
]
const jestP1Console = (indent: string) => [
  `${indent}console.log`, `${indent}  Loading fixtures`, `${indent}  `, `${indent}  Error: Cannot open tests/helpers/x.js, falling back`, '',
  '      at Object.log (tests/p1.test.js:2:11)', '',
  `${indent}console.warn`, `${indent}  deprecated helper`, `${indent}  `, `${indent}  Could not load tests/helpers/db.js; using defaults`, '',
  ...JEST_P1_SOURCE, '', '      at Object.warn (tests/p1.test.js:3:11)', '',
  ...jestConsoleError(indent, 'tests/p1.test.js:4:11', JEST_P1_ERROR_SOURCE),
]

/**
 * jest 30.5.1's output: tests/value.test.js fails after a console.error, and the passing tests/p1.test.js logs with
 * console.log, console.warn and console.error messages that name tests/helpers/x.js or db.js after a blank line.
 */
const JEST_BLANK_LINE_CONSOLE_RUNS: Array<[string, string]> = [
  ['outside an agent', streams([], [
    'FAIL tests/value.test.js', '  ● Console', '',
    ...jestConsoleError('    ', 'tests/value.test.js:3:11', JEST_VALUE_ERROR_SOURCE),
    ...JEST_VALUE_FAILURE,
    'PASS tests/p1.test.js', '  ● Console', '',
    ...jestP1Console('    '),
    '',
    ...JEST_SUMMARY,
  ])],
  ['under Claude Code with --verbose', streams([
    ...jestConsoleError('  ', 'tests/value.test.js:3:11', JEST_VALUE_ERROR_SOURCE),
    ...jestP1Console('  '),
  ], [
    'FAIL tests/value.test.js',
    ...JEST_VALUE_FAILURE,
    ...JEST_SUMMARY,
  ])],
]

const JEST_PLAIN_VALUE_FAILURE = [
  'FAIL tests/value.test.js',
  '  ● value',
  '',
  '    expect(received).toBe(expected) // Object.is equality',
  '',
  '    Expected: 1',
  '    Received: 2',
  '',
  '      1 | const { value } = require(\'../src/value\')',
  '    > 2 | test(\'value\', () => { expect(value).toBe(1) })',
  '        |                                     ^',
  '      3 |',
  '',
  '      at Object.toBe (tests/value.test.js:2:37)',
  '',
]
const JEST_RAW_FRAME_WRITE = ['    Retrying the connection', '      at connect (tests/helpers/db.js:4:4)']

/**
 * jest 30.5.1's output: tests/value.test.js fails, and the passing tests/p1.test.js writes an indented message and a
 * frame in tests/helpers/db.js to stderr itself, which jest passes through between its own reports.
 */
const JEST_RAW_FRAME_WRITE_RUNS: Array<[string, string]> = [
  ['outside an agent', streams([], [
    ...JEST_RAW_FRAME_WRITE,
    'PASS tests/p1.test.js',
    ...JEST_PLAIN_VALUE_FAILURE,
    'Test Suites: 1 failed, 1 passed, 2 total', 'Tests:       1 failed, 1 passed, 2 total', 'Snapshots:   0 total', 'Time:        0.202 s', 'Ran all test suites.',
  ])],
  ['under Claude Code', streams([], [
    ...JEST_PLAIN_VALUE_FAILURE,
    ...JEST_RAW_FRAME_WRITE,
    '',
    'Test Suites: 1 failed, 1 passed, 2 total', 'Tests:       1 failed, 1 passed, 2 total', 'Snapshots:   0 total', 'Time:        0.088 s, estimated 1 s', 'Ran all test suites.',
  ])],
]

/**
 * pytest 9.1.1's output at `root`: owned/test_c.py fails, and it and the passing tests/test_p1.py print, in setup, call and
 * teardown and through logging, lines starting `---` or `===` followed by errors naming tests/helpers/db.py. With `-rP` the
 * passing test's capture follows in a PASSES section.
 */
const pytestSeparatorCaptureRun = (root: string, reportsPasses: boolean) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
  `rootdir: ${root}`,
  'collected 2 items',
  '',
  'owned/test_c.py F                                                        [ 50%]',
  'tests/test_p1.py .                                                       [100%]',
  '',
  '=================================== FAILURES ===================================',
  '__________________________________ test_fails __________________________________',
  '',
  'prepared = None',
  '',
  '    def test_fails(prepared):',
  '        print("--- step 2")',
  '        print("Could not load tests/helpers/db.py")',
  '        print("=== Summary ===", file=sys.stderr)',
  '        print("Error: Cannot open tests/helpers/db.py, using defaults", file=sys.stderr)',
  '        logging.getLogger("fixtures").warning("--- step 3\\nUnable to read tests/helpers/db.py")',
  '>       assert 1 == 2',
  'E       assert 1 == 2',
  '',
  'owned/test_c.py:22: AssertionError',
  '---------------------------- Captured stdout setup -----------------------------',
  '=== Setup ===',
  'Error: Cannot open tests/helpers/db.py during setup',
  '----------------------------- Captured stdout call -----------------------------',
  '--- step 2',
  'Could not load tests/helpers/db.py',
  '----------------------------- Captured stderr call -----------------------------',
  '=== Summary ===',
  'Error: Cannot open tests/helpers/db.py, using defaults',
  '------------------------------ Captured log call -------------------------------',
  'WARNING  fixtures:test_c.py:21 --- step 3',
  'Unable to read tests/helpers/db.py',
  '--------------------------- Captured stdout teardown ---------------------------',
  '--- teardown',
  'Could not load tests/helpers/db.py at teardown',
  ...reportsPasses ? [
    '==================================== PASSES ====================================',
    '___________________________________ test_p1 ____________________________________',
    '----------------------------- Captured stdout call -----------------------------',
    '--- loading fixtures',
    'Error: Cannot open tests/helpers/db.py, using defaults',
    '----------------------------- Captured stderr call -----------------------------',
    '=== Summary ===',
    'Could not load tests/helpers/db.py',
  ] : [
    '=========================== short test summary info ============================',
    'FAILED owned/test_c.py::test_fails - assert 1 == 2',
  ],
  '========================= 1 failed, 1 passed in 0.01s ==========================',
].join('\n')

/** pytest 9.1.1's output at `root`: owned/test_errors.py errors in a fixture's setup and another's teardown, each capturing output. */
const pytestCapturedErrorsRun = (root: string) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
  `rootdir: ${root}`,
  'collected 2 items',
  '',
  'owned/test_errors.py E.E                                                 [100%]',
  '',
  '==================================== ERRORS ====================================',
  '______________________ ERROR at setup of test_setup_error ______________________',
  '',
  '    @pytest.fixture',
  '    def broken_setup():',
  '        print("--- connecting")',
  '        print("Could not load tests/helpers/db.py")',
  '        logging.getLogger("fixtures").error("=== retry ===\\nFailed to read tests/helpers/db.py")',
  '>       raise RuntimeError("database unavailable")',
  'E       RuntimeError: database unavailable',
  '',
  'owned/test_errors.py:12: RuntimeError',
  '---------------------------- Captured stdout setup -----------------------------',
  '--- connecting',
  'Could not load tests/helpers/db.py',
  '------------------------------ Captured log setup ------------------------------',
  'ERROR    fixtures:test_errors.py:11 === retry ===',
  'Failed to read tests/helpers/db.py',
  '___________________ ERROR at teardown of test_teardown_error ___________________',
  '',
  '    @pytest.fixture',
  '    def broken_teardown():',
  '        yield',
  '        print("=== cleanup ===")',
  '        print("Error: Cannot open tests/helpers/db.py", file=sys.stderr)',
  '>       raise RuntimeError("cleanup failed")',
  'E       RuntimeError: cleanup failed',
  '',
  'owned/test_errors.py:20: RuntimeError',
  '--------------------------- Captured stdout teardown ---------------------------',
  '=== cleanup ===',
  '--------------------------- Captured stderr teardown ---------------------------',
  'Error: Cannot open tests/helpers/db.py',
  '=========================== short test summary info ============================',
  'ERROR owned/test_errors.py::test_setup_error - RuntimeError: database unavail...',
  'ERROR owned/test_errors.py::test_teardown_error - RuntimeError: cleanup failed',
  '========================= 1 passed, 2 errors in 0.01s ==========================',
].join('\n')

/**
 * vitest 3.2.7's non-TTY output at `root`: tests/p1 and p2 pass, logging messages in which a blank line comes before a line
 * starting ✓, ✔, √, ↓ or PASS and then an error naming tests/helpers/x.ts or db.ts, and tests/value.test.ts fails on the
 * value src/value.ts exports.
 */
const vitestReportLineConsoleRun = (root: string) => streams([
  '',
  ` RUN  v3.2.7 ${root}`,
  '',
  'stdout | tests/p1.test.ts > builds',
  'Build summary',
  '',
  '✓ compiled 3 modules',
  'Error: Cannot open tests/helpers/x.ts, falling back',
  'Steps',
  '',
  '√ step one',
  'TypeError: Could not load tests/helpers/x.ts',
  '',
  ' ✓ tests/p1.test.ts (1 test) 1ms',
  ' ✓ tests/p2.test.ts (1 test) 1ms',
  ' ❯ tests/value.test.ts (1 test | 1 failed) 3ms',
  '   × value 3ms',
  '     → expected 2 to be 1 // Object.is equality',
  '',
  ' Test Files  1 failed | 2 passed (3)',
  '      Tests  1 failed | 2 passed (3)',
  '   Start at  09:25:15',
  '   Duration  226ms (transform 74ms, setup 0ms, collect 75ms, tests 5ms, environment 0ms, prepare 80ms)',
  '',
], [
  'stderr | tests/p2.test.ts > warns',
  'Migration report',
  '',
  '✔ schema up to date',
  'Could not load tests/helpers/db.ts; using defaults',
  'Cleanup',
  '',
  '↓ skipped step',
  'Error: Unable to read tests/helpers/db.ts',
  'Suites',
  '',
  'PASS cleanup done',
  'Error: Unable to read tests/helpers/db.ts',
  '',
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  tests/value.test.ts > value',
  'AssertionError: expected 2 to be 1 // Object.is equality',
  '',
  '\x1b[32m- Expected\x1b[39m',
  '\x1b[31m+ Received\x1b[39m',
  '',
  '\x1b[32m- 1\x1b[39m',
  '\x1b[31m+ 2\x1b[39m',
  '',
  ' ❯ tests/value.test.ts:3:37',
  '      1| import { expect, test } from \'vitest\'',
  '      2| import { value } from \'../src/value\'',
  '      3| test(\'value\', () => { expect(value).toBe(1) })',
  '       |                                     ^',
  '      4| ',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  '',
])

/**
 * vitest 3.2.7's non-TTY output at `root`: tests/broken.test.ts fails to load tests/helpers/broken.ts, tests/db.test.ts
 * fails inside tests/helpers/db.ts, tests/diff.test.ts fails with a diff of text that looks like stack frames, and the
 * passing tests/p1.test.ts logs an error tests/helpers/logged.ts threw and text that looks like frames in tests/helpers/x.ts.
 */
const vitestSuiteRun = (root: string) => streams([
  '',
  ` RUN  v3.2.7 ${root}`,
  '',
  'stdout | tests/p1.test.ts > logs',
  'Trace',
  ' ❯ tests/helpers/x.ts:1:1',
  '    at helper (tests/helpers/x.ts:2:2)',
  '',
  ' ❯ tests/diff.test.ts (1 test | 1 failed) 3ms',
  '   × report 3ms',
  '     → expected \'report\\n ❯ tests/helpers/x.ts:1:1\\n  …\' to be \'report\\n ❯ tests/helpers/x.ts:1:1\\n  …\' // Object.is equality',
  ' ✓ tests/p1.test.ts (1 test) 2ms',
  ' ❯ tests/db.test.ts (1 test | 1 failed) 2ms',
  '   × loads 1ms',
  '     → prisma.executeRaw is not a function',
  '',
  ' Test Files  3 failed | 1 passed (4)',
  '      Tests  2 failed | 1 passed (3)',
  '   Start at  09:25:28',
  '   Duration  211ms (transform 38ms, setup 0ms, collect 34ms, tests 7ms, environment 0ms, prepare 104ms)',
  '',
], [
  'stderr | tests/p1.test.ts > logs',
  'Error: logged helper failed',
  `    at logged \x1b[90m(${root}/\x1b[39mtests/helpers/logged.ts:2:9\x1b[90m)\x1b[39m`,
  `    at \x1b[90m${root}/\x1b[39mtests/p1.test.ts:4:9`,
  '    at file:///opt/vitest/node_modules/\x1b[4m@vitest/runner\x1b[24m/dist/chunk-hooks.js:155:11',
  '    at file:///opt/vitest/node_modules/\x1b[4m@vitest/runner\x1b[24m/dist/chunk-hooks.js:752:26',
  '    at file:///opt/vitest/node_modules/\x1b[4m@vitest/runner\x1b[24m/dist/chunk-hooks.js:1897:20',
  '    at new Promise (<anonymous>)',
  '    at runWithTimeout (file:///opt/vitest/node_modules/\x1b[4m@vitest/runner\x1b[24m/dist/chunk-hooks.js:1863:10)',
  '    at runTest (file:///opt/vitest/node_modules/\x1b[4m@vitest/runner\x1b[24m/dist/chunk-hooks.js:1574:12)',
  '\x1b[90m    at processTicksAndRejections (node:internal/process/task_queues:104:5)\x1b[39m',
  '    at runSuite (file:///opt/vitest/node_modules/\x1b[4m@vitest/runner\x1b[24m/dist/chunk-hooks.js:1729:8)',
  '',
  '',
  '⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  tests/broken.test.ts [ tests/broken.test.ts ]',
  'Error: broken helper',
  ' ❯ tests/helpers/broken.ts:1:38',
  '      1| export const broken = (() => { throw new Error(\'broken helper\') })()',
  '       |                                      ^',
  '      2| ',
  ' ❯ tests/helpers/broken.ts:1:65',
  ' ❯ tests/broken.test.ts:2:1',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/3]⎯',
  '',
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  tests/db.test.ts > loads',
  'TypeError: prisma.executeRaw is not a function',
  ' ❯ connect tests/helpers/db.ts:2:17',
  '      1| export function connect(prisma: any) {',
  '      2|   return prisma.executeRaw(1)',
  '       |                 ^',
  '      3| }',
  '      4| ',
  ' ❯ tests/db.test.ts:3:23',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/3]⎯',
  '',
  ' FAIL  tests/diff.test.ts > report',
  'AssertionError: expected \'report\\n ❯ tests/helpers/x.ts:1:1\\n  …\' to be \'report\\n ❯ tests/helpers/x.ts:1:1\\n  …\' // Object.is equality',
  '',
  '\x1b[32m- Expected\x1b[39m',
  '\x1b[31m+ Received\x1b[39m',
  '',
  '\x1b[2m  report\x1b[22m',
  '\x1b[2m   ❯ tests/helpers/x.ts:1:1\x1b[22m',
  '\x1b[2m      at h (tests/helpers/x.ts:1:1)\x1b[22m',
  '\x1b[32m- other\x1b[39m',
  '\x1b[31m+ end\x1b[39m',
  '',
  ' ❯ tests/diff.test.ts:3:87',
  '      1| import { expect, test } from \'vitest\'',
  '      2| test(\'report\', () => {',
  '      3|   expect(\'report\\n ❯ tests/helpers/x.ts:1:1\\n    at h (tests/helpers/x…',
  '       |                                                                                       ^',
  '      4| })',
  '      5| ',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[3/3]⎯',
  '',
])

const JEST_DB_FAILURE = [
  'FAIL tests/db.test.js',
  '  ● loads',
  '',
  '    TypeError: prisma.executeRaw is not a function',
  '',
  '      1 | exports.connect = function connect(prisma) {',
  '    > 2 |   return prisma.executeRaw(1)',
  '        |                 ^',
  '      3 | }',
  '      4 |',
  '',
  '      at executeRaw (tests/helpers/db.js:2:17)',
  '      at Object.connect (tests/db.test.js:2:23)',
  '',
]
const JEST_RAW_WRITE = ['Error: raw', '      at raw (tests/helpers/x.js:4:4)', '']

/**
 * jest 30.5.1's output at `root`: tests/db.test.js fails inside tests/helpers/db.js, and the passing tests/p1.test.js logs
 * an error tests/helpers/logged.js threw, a message whose lines look like frames in tests/helpers/x.js, and writes such a
 * frame to stdout itself.
 */
const JEST_LOGGED_ERROR_RUNS: Array<[string, (root: string) => string]> = [
  ['outside an agent', root => streams(JEST_RAW_WRITE, [
    ...JEST_DB_FAILURE,
    'PASS tests/p1.test.js',
    '  ● Console',
    '',
    '    console.error',
    '      Error: logged helper failed',
    `          at logged (${root}/tests/helpers/logged.js:2:9)`,
    `          at Object.logged (${root}/tests/p1.test.js:3:9)`,
    '          at Promise.finally.completed (/opt/jest/node_modules/jest-circus/build/jestAdapterInit.js:1834:28)',
    '          at new Promise (<anonymous>)',
    '          at callAsyncCircusFn (/opt/jest/node_modules/jest-circus/build/jestAdapterInit.js:1774:10)',
    '          at _callCircusTest (/opt/jest/node_modules/jest-circus/build/jestAdapterInit.js:1167:40)',
    '          at _runTestInContext (/opt/jest/node_modules/jest-circus/build/jestAdapterInit.js:1103:3)',
    '          at runTestWithContext (/opt/jest/node_modules/jest-circus/build/jestAdapterInit.js:996:5)',
    '          at _runTestsForDescribeBlockOnce (/opt/jest/node_modules/jest-circus/build/jestAdapterInit.js:1008:11)',
    '          at _runTestsForDescribeBlock (/opt/jest/node_modules/jest-circus/build/jestAdapterInit.js:824:5)',
    '          at run (/opt/jest/node_modules/jest-circus/build/jestAdapterInit.js:789:3)',
    '          at runAndTransformResultsToJestFormat (/opt/jest/node_modules/jest-circus/build/jestAdapterInit.js:2300:21)',
    '          at jestAdapter (/opt/jest/node_modules/jest-circus/build/runner.js:111:19)',
    '          at runTestInternal (/opt/jest/node_modules/jest-runner/build/index.js:247:16)',
    '          at runTest (/opt/jest/node_modules/jest-runner/build/index.js:315:7)',
    '',
    '      1 | const { logged } = require(\'./helpers/logged\')',
    '      2 | test(\'logs\', () => {',
    '    > 3 |   try { logged() } catch (error) { console.error(error) }',
    '        |                                            ^',
    '      4 |   console.log(\'Trace\\nat helper (tests/helpers/x.js:2:2)\\n    at helper (tests/helpers/x.js:3:3)\')',
    '      5 |   process.stdout.write(\'Error: raw\\n      at raw (tests/helpers/x.js:4:4)\\n\')',
    '      6 | })',
    '',
    '      at Object.error (tests/p1.test.js:3:44)',
    '',
    '    console.log',
    '      Trace',
    '      at helper (tests/helpers/x.js:2:2)',
    '          at helper (tests/helpers/x.js:3:3)',
    '',
    '      at Object.log (tests/p1.test.js:4:11)',
    '',
    '',
    'Test Suites: 1 failed, 1 passed, 2 total',
    'Tests:       1 failed, 1 passed, 2 total',
    'Snapshots:   0 total',
    'Time:        0.176 s, estimated 1 s',
    'Ran all test suites.',
    '',
  ])],
  ['under Claude Code', () => streams(JEST_RAW_WRITE, [
    ...JEST_DB_FAILURE,
    '',
    'Test Suites: 1 failed, 1 passed, 2 total',
    'Tests:       1 failed, 1 passed, 2 total',
    'Snapshots:   0 total',
    'Time:        0.086 s, estimated 1 s',
    'Ran all test suites.',
    '',
  ])],
]

/**
 * jest 30.5.1's output from the repository root whose jest.config.js sets `projects: ['<rootDir>/backend']`, and the same
 * for `rootDir: 'backend'`: backend/test/db.test.js fails inside backend/test/helpers/db.js, whose frames jest prints
 * relative to backend.
 */
const JEST_BACKEND_ROOT_RUN = streams([], [
  'FAIL backend/test/db.test.js',
  '  ● loads',
  '',
  '    TypeError: prisma.executeRaw is not a function',
  '',
  '      1 | exports.connect = function connect(prisma) {',
  '      2 |   const value = 1',
  '    > 3 |   return prisma.executeRaw(value)',
  '        |                 ^',
  '      4 | }',
  '      5 |',
  '',
  '      at executeRaw (test/helpers/db.js:3:17)',
  '      at Object.connect (test/db.test.js:2:23)',
  '',
  'Test Suites: 1 failed, 1 total',
  'Tests:       1 failed, 1 total',
  'Snapshots:   0 total',
  'Time:        0.165 s',
  'Ran all test suites.',
  '',
])

/**
 * vitest 3.2.7's output at `root`, whose vitest.config.mjs sets `test.projects: [{ test: { name: 'backend', root:
 * './backend' } }]`: backend/test/db.test.js fails inside backend/test/helpers/db.js, whose frames vitest prints relative
 * to backend.
 */
const vitestBackendProjectRun = (root: string) => streams([
  '',
  ` RUN  v3.2.7 ${root}`,
  '',
  ' ❯ |backend| test/db.test.js (1 test | 1 failed) 2ms',
  '   × loads 2ms',
  '     → prisma.executeRaw is not a function',
  '',
  ' Test Files  1 failed (1)',
  '      Tests  1 failed (1)',
  '   Start at  09:19:50',
  '   Duration  104ms (transform 9ms, setup 0ms, collect 4ms, tests 2ms, environment 0ms, prepare 29ms)',
  '',
], [
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  |backend| test/db.test.js > loads',
  'TypeError: prisma.executeRaw is not a function',
  ' ❯ connect test/helpers/db.js:3:17',
  '      1| export function connect(prisma) {',
  '      2|   const value = 1',
  '      3|   return prisma.executeRaw(value)',
  '       |                 ^',
  '      4| }',
  '      5| ',
  ' ❯ test/db.test.js:2:30',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  '',
])

/** What owned/printing.py's print_report(stage) leaves in pytest 9.1.1's captures of `stage`: full-width rules and banners, each followed by a line naming tests/helpers/db.py. */
const pytestPrintedReport = (stage: string) => [
  pytestHeader('-', `Captured stdout ${stage}`),
  '='.repeat(80),
  `Could not load tests/helpers/db.py during ${stage}`,
  '-'.repeat(80),
  'tests/helpers/db.py:2: in connect',
  pytestHeader('-', `Captured stderr ${stage}`),
  '_'.repeat(80),
  'Error: Cannot open tests/helpers/db.py, using defaults',
  pytestHeader('=', 'Results'),
  'tests/helpers/db.py:2: AttributeError',
  pytestHeader('-', `Captured log ${stage}`),
  `WARNING  fixtures:printing.py:14 ${pytestHeader('-', 'Summary')}`,
  'tests/helpers/db.py:2: in connect',
]

/**
 * pytest 9.1.1's output at `root`: owned/test_c.py fails, owned/test_errors.py errors at setup and at teardown, and they and
 * the passing tests/test_p1.py print through print_report. With `-rP` the passing test's capture follows in a PASSES section.
 */
const pytestPrintedRulesRun = (root: string, reportsPasses: boolean) => [
  '============================= test session starts ==============================',
  'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
  `rootdir: ${root}`,
  'collected 4 items',
  '',
  'owned/test_c.py F                                                        [ 25%]',
  'owned/test_errors.py E.E                                                 [ 75%]',
  'tests/test_p1.py .                                                       [100%]',
  '',
  '==================================== ERRORS ====================================',
  '______________________ ERROR at setup of test_setup_error ______________________',
  '',
  '    @pytest.fixture',
  '    def broken_setup():',
  '        print_report("setup")',
  '>       raise RuntimeError("database unavailable")',
  'E       RuntimeError: database unavailable',
  '',
  'owned/test_errors.py:9: RuntimeError',
  ...pytestPrintedReport('setup'),
  '___________________ ERROR at teardown of test_teardown_error ___________________',
  '',
  '    @pytest.fixture',
  '    def broken_teardown():',
  '        yield',
  '        print_report("teardown")',
  '>       raise RuntimeError("cleanup failed")',
  'E       RuntimeError: cleanup failed',
  '',
  'owned/test_errors.py:16: RuntimeError',
  ...pytestPrintedReport('teardown'),
  '=================================== FAILURES ===================================',
  '__________________________________ test_fails __________________________________',
  '',
  'prepared = None',
  '',
  '    def test_fails(prepared):',
  '        print_report("call")',
  '>       assert 1 == 2',
  'E       assert 1 == 2',
  '',
  'owned/test_c.py:15: AssertionError',
  ...['setup', 'call', 'teardown'].flatMap(stage => pytestPrintedReport(stage)),
  ...reportsPasses ? [
    '==================================== PASSES ====================================',
    '___________________________________ test_p1 ____________________________________',
    ...pytestPrintedReport('call'),
  ] : [
    '=========================== short test summary info ============================',
    'FAILED owned/test_c.py::test_fails - assert 1 == 2',
    'ERROR owned/test_errors.py::test_setup_error - RuntimeError: database unavail...',
    'ERROR owned/test_errors.py::test_teardown_error - RuntimeError: cleanup failed',
  ],
  '==================== 1 failed, 2 passed, 2 errors in 0.01s =====================',
].join('\n')

describe('the files a failing gate check names', () => {
  it('finds a tracked, unowned fixture a vitest failure\'s stack points at, and classifies it as a test fixture', () => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, vitestFailure([`${FIXTURE}:128:5`, 'src/owned.ts:4:2']))
    expect(grantCandidates(log, worktree, ['src/owned.ts'])).toEqual([{ path: FIXTURE, isTestSupport: true }])
  })

  it('reads an absolute frame inside the worktree, through its real path too, and coloured output', () => {
    const worktree = integrationWorktree()
    const output = [
      'FAIL tests/value.test.js', '  ● value', '', '    Error: helper broke', '',
      `      at Object.<anonymous> (${worktree}/${HELPER}:3:1)`, `      at ${realpathSync(worktree)}/${FIXTURE}:9:9`, '',
      vitestFailure(['\x1b[90m./docs/plans/test/plan.yaml:1:1\x1b[39m']),
    ]
    expect(paths(checkLog(worktree, output.join('\n')), worktree)).toEqual([FIXTURE, 'docs/plans/test/plan.yaml', HELPER])
  })

  it('leaves out files a stage owns and the files the caller refuses', () => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, vitestFailure([`${HELPER}:1:1`, 'src/owned.ts:2:2', 'docs/plans/test/plan.yaml:3:3']))
    expect(paths(log, worktree, ['src/owned.ts'], ['docs/plans/test/plan.yaml'])).toEqual([HELPER])
  })

  it('names nothing outside the worktree or under .git, .downbeat and .worktrees', () => {
    const worktree = integrationWorktree()
    const named = ['../x', '/etc/passwd', `${dirname(worktree)}/x.test.ts`, '.downbeat/runs/a', '.git/config', '.worktrees/downbeat/run/plan/x.test.ts']
    expect(paths(checkLog(worktree, vitestFailure(named.map(path => `${path}:1:1`))), worktree)).toEqual([])
  })

  it('names nothing through a .. segment, even one that leads back to a tracked helper in the worktree', () => {
    const worktree = integrationWorktree()
    const named = [`../${basename(worktree)}/${HELPER}`, `test/../${HELPER}`, `${worktree}/test/../${HELPER}`]
    expect(paths(checkLog(worktree, vitestFailure(named.map(path => `${path}:3:1`))), worktree)).toEqual([])
    expect(paths(checkLog(worktree, vitestFailure([`../${HELPER}:3:1`]), 'cd backend && ./node_modules/.bin/vitest run'), worktree)).toEqual([])
  })

  it('names only regular files tracked at HEAD, never an untracked, missing, symlinked or submodule path', () => {
    const worktree = integrationWorktree()
    const named = ['test/helpers/untracked.ts', 'test/helpers/missing.ts', 'test/helpers/link.ts', 'test/fixtures/vendored']
    expect(paths(checkLog(worktree, vitestFailure(named.map(path => `${path}:1:1`))), worktree)).toEqual([])
  })

  it('reads only the output below the header, so a path only the check command names is not a candidate', () => {
    const worktree = integrationWorktree()
    const command = `cat <<'EXPECTED' >/dev/null\n${vitestFailure([`${HELPER}:3:1`])}\n\nEXPECTED\nnpm test -- ${HELPER}`
    expect(paths(checkLog(worktree, 'expected 1 to be 2', command), worktree)).toEqual([])
    expect(paths(checkLog(worktree, vitestFailure([`${HELPER}:3:1`]), command), worktree)).toEqual([HELPER])
  })

  it('names nothing in a log without the controller\'s header', () => {
    const worktree = integrationWorktree()
    expect(paths(`${vitestFailure([`${HELPER}:1:1`])}\n`, worktree)).toEqual([])
    expect(paths(`command: npm test\ncwd: /elsewhere\nstarted: now\n\n${vitestFailure([`${HELPER}:1:1`])}\n`, worktree)).toEqual([])
  })

  it('reports package.json, named in a failure\'s stack, as not test support', () => {
    const worktree = integrationWorktree()
    expect(grantCandidates(checkLog(worktree, vitestFailure([`${worktree}/package.json:1:1`])), worktree, [])).toEqual([{ path: 'package.json', isTestSupport: false }])
  })

  it.each([
    `Error: ENOENT: no such file or directory, open '<worktree>/${HELPER}'`,
    `TypeError [ERR_INVALID_ARG_TYPE]: bad helper ${HELPER}`,
    `E       FileNotFoundError: ${HELPER}`,
    `error: ${HELPER} is invalid`,
    `Could not load ${HELPER}.`,
    `Unable to read ${HELPER}`,
    `Failed to load url ./${HELPER}`,
    'Cannot parse package.json',
  ])('names no file an error message names, even inside a failure report: %s', message => {
    const worktree = integrationWorktree()
    const reports = [message, vitestFailure([]).replace('TypeError: prisma.$executeRaw is not a function', message), ['FAIL tests/value.test.js', '  ● value', '', `    ${message}`].join('\n')]
    for (const report of reports) expect(paths(checkLog(worktree, report.replace('<worktree>', worktree)), worktree)).toEqual([])
  })

  it('names no file in a line that is not a stack frame inside a runner\'s failure report', () => {
    const worktree = integrationWorktree()
    const unrecognised = [
      HELPER, `${HELPER}:1:1`, ` ❯ ${HELPER}:1:1`, `      at Object.<anonymous> (${HELPER}:3:1)`, `${HELPER}:3: in setup`, `see ${HELPER}`,
      `loading ${HELPER}`, `FAIL ${HELPER}`, ` FAIL  ${HELPER} > fails`, `FAILED ${HELPER}::test_x - assert 1 == 2`, `ERROR ${HELPER}`,
      `${HELPER} F [100%]`, `${HELPER}::test_x FAILED`, `test at ${HELPER}:1:1`, ` ❯ ${HELPER} (1 test | 1 failed) 3ms`,
      '# Error: Cannot parse package.json', `PASSED ${HELPER}::test_x`,
    ]
    expect(paths(checkLog(worktree, unrecognised.join('\n')), worktree)).toEqual([])
  })

  it('names no file vitest reports only as passed or skipped, so a failure in an owned file names nothing', () => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, vitestRun(worktree))
    expect(grantCandidates(log, worktree, ['src/owned/c.test.js'])).toEqual([])
    expect(grantCandidates(log, worktree, [])).toEqual([{ path: 'src/owned/c.test.js', isTestSupport: true }])
  })

  it('names the test file a real vitest failure points at and none of the files the run lists as passed', () => {
    const worktree = integrationWorktree()
    expect(grantCandidates(checkLog(worktree, vitestValueRun(worktree)), worktree, ['src/value.ts'])).toEqual([{ path: 'tests/value.test.ts', isTestSupport: true }])
  })

  it('names the helper a verbose vitest failure passes through, not the passing test that logged it', () => {
    const worktree = integrationWorktree()
    expect(paths(checkLog(worktree, vitestVerboseHelperRun(worktree)), worktree)).toEqual(['tests/db.test.js', 'tests/helpers/db.js'])
    expect(paths(checkLog(worktree, vitestVerboseHelperRun(worktree)), worktree, ['tests/db.test.js', 'tests/helpers/db.js'])).toEqual([])
  })

  it('names the helpers vitest\'s failed suites and tests pass through, never what a passing test logged nor an assertion diff', () => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, vitestSuiteRun(worktree), './node_modules/.bin/vitest run --maxWorkers=2')
    expect(paths(log, worktree, ['tests/broken.test.ts', 'tests/db.test.ts', 'tests/diff.test.ts'])).toEqual(['tests/helpers/broken.ts', 'tests/helpers/db.ts'])
    expect(paths(log, worktree)).toEqual(['tests/broken.test.ts', 'tests/db.test.ts', 'tests/diff.test.ts', 'tests/helpers/broken.ts', 'tests/helpers/db.ts'])
  })

  it('names no file only a captured console call mentions', () => {
    const worktree = integrationWorktree()
    expect(paths(checkLog(worktree, vitestConsoleRun(worktree)), worktree, ['src/owned/c.test.js'])).toEqual([])
    expect(paths(checkLog(worktree, jestAgentRun), worktree, ['src/owned/c.test.js'])).toEqual([])
  })

  it('names no file jest reports only as passed, nor what a passing test logged', () => {
    const worktree = integrationWorktree()
    expect(paths(checkLog(worktree, jestRun), worktree, ['src/owned/c.test.js'])).toEqual([])
    expect(paths(checkLog(worktree, jestRun), worktree)).toEqual(['src/owned/c.test.js'])
  })

  it.each(JEST_LOGGED_ERROR_RUNS)('names the helper a jest failure passes through, never a passing test\'s logged error, console text or raw write, %s', (_, output) => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, output(worktree), 'jest --ci')
    expect(paths(log, worktree, ['tests/db.test.js'])).toEqual(['tests/helpers/db.js'])
    expect(paths(log, worktree)).toEqual(['tests/db.test.js', 'tests/helpers/db.js'])
  })

  it.each([
    ['default', pytestRun],
    ['-v', pytestVerboseRun],
    ['-q', () => pytestQuietRun],
    ['-v -rs', pytestSkipSummaryRun],
  ])('names no file pytest\'s %s output reports only as passed or skipped', (_, output) => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, output(worktree), 'pytest')
    expect(paths(log, worktree, ['owned/test_c.py'])).toEqual([])
    expect(paths(log, worktree)).toEqual(['owned/test_c.py'])
  })

  it('names the failing pytest file and none of the seven passing ones', () => {
    const worktree = integrationWorktree()
    expect(grantCandidates(checkLog(worktree, pytestValueRun(worktree), 'pytest'), worktree, ['src/value.py'])).toEqual([{ path: 'tests/test_value.py', isTestSupport: true }])
  })

  it('names the helper a pytest failure or setup error passes through', () => {
    const worktree = integrationWorktree()
    expect(paths(checkLog(worktree, pytestHelperRun(worktree), 'pytest'), worktree, ['owned/test_c.py', 'tests/test_helper_user.py'])).toEqual(['tests/helpers/db.py'])
    expect(paths(checkLog(worktree, pytestSetupErrorRun(worktree), 'pytest -rN'), worktree)).toEqual(['tests/helpers/db.py', 'tests/test_db.py'])
  })

  it('names no file only a failing pytest test\'s captured output mentions', () => {
    const worktree = integrationWorktree()
    expect(paths(checkLog(worktree, pytestCapturedOutputRun(worktree), 'pytest'), worktree, ['owned/test_c.py'])).toEqual([])
  })

  it.each([
    ['spec', nodeTestRun],
    ['TAP', nodeTestTapRun],
  ])('names the files a node --test failure\'s stack points at in its %s output, never what a passing test logged', (_, output) => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, output(worktree), 'node --test')
    expect(paths(log, worktree)).toEqual(['tests/helpers/value.mjs', 'tests/value.test.mjs'])
    expect(paths(log, worktree, ['tests/value.test.mjs'])).toEqual(['tests/helpers/value.mjs'])
  })

  it.each(TSC_RUNS)('names no file a TypeScript error reports, which is no stack frame, in tsc\'s %s output', (_, output) => {
    const worktree = integrationWorktree()
    expect(paths(checkLog(worktree, output, 'tsc --noEmit'), worktree)).toEqual([])
  })

  it('names no file only a package manager\'s echo of the command mentions', () => {
    const worktree = integrationWorktree()
    const echoes = [
      'npm notice run downbeat-fixture@1.0.0 test',
      `npm notice run node -e "process.exit(1)" ${HELPER}`,
      '> downbeat-fixture@1.0.0 test',
      `> vitest run ${HELPER}`,
      `npm error command sh -c vitest run ${HELPER}`,
      `$ vitest run ${HELPER}`,
      `Ran all test suites matching ${HELPER}.`,
    ]
    expect(paths(checkLog(worktree, echoes.join('\n'), `npm test -- ${HELPER}`), worktree)).toEqual([])
    expect(paths(checkLog(worktree, [...echoes, vitestFailure([`${HELPER}:3:1`])].join('\n'), `npm test -- ${HELPER}`), worktree)).toEqual([HELPER])
  })

  it('names every file six failure frames point at', () => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, vitestFailure(PASSING_TESTS.map(path => `${path}:1:1`)))
    expect(paths(log, worktree)).toEqual(PASSING_TESTS)
  })

  it.each(VITEST_BLANK_LINE_CONSOLE_RUNS)('names no file passing vitest tests log after a blank line, in its %s output, and still reads the report that follows', (_, output) => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, output(worktree), './node_modules/.bin/vitest run --maxWorkers=2')
    expect(paths(log, worktree, ['src/value.ts', 'tests/value.test.ts'])).toEqual([])
    expect(paths(log, worktree, ['src/value.ts'])).toEqual(['tests/value.test.ts'])
  })

  it('names no file passing vitest tests log after a blank line and a line starting ✓, ✔, √, ↓ or PASS, and still names the failing test', () => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, vitestReportLineConsoleRun(worktree), './node_modules/.bin/vitest run --maxWorkers=2')
    expect(paths(log, worktree, ['src/value.ts', 'tests/value.test.ts'])).toEqual([])
    expect(paths(log, worktree, ['src/value.ts'])).toEqual(['tests/value.test.ts'])
  })

  it.each(JEST_BLANK_LINE_CONSOLE_RUNS)('names no file a jest console.log, console.warn or console.error message names after a blank line, %s', (_, output) => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, output, 'jest --ci')
    expect(paths(log, worktree, ['src/value.js', 'tests/value.test.js'])).toEqual([])
    expect(paths(log, worktree, ['src/value.js'])).toEqual(['tests/value.test.js'])
  })

  it.each(JEST_RAW_FRAME_WRITE_RUNS)('names no file a passing jest test writes to stderr itself, even after a failure\'s stack, %s', (_, output) => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, output, 'jest --ci')
    expect(paths(log, worktree, ['src/value.js', 'tests/value.test.js'])).toEqual([])
    expect(paths(log, worktree, ['src/value.js'])).toEqual(['tests/value.test.js'])
  })

  it.each([
    ['default', false],
    ['-rP', true],
  ])('names no file pytest\'s %s output captured after a printed line that starts like a separator', (_, reportsPasses) => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, pytestSeparatorCaptureRun(worktree, reportsPasses), reportsPasses ? 'pytest -rP' : 'pytest')
    expect(paths(log, worktree, ['owned/test_c.py'])).toEqual([])
    expect(paths(log, worktree)).toEqual(['owned/test_c.py'])
  })

  it.each([
    ['default', false],
    ['-rP', true],
  ])('names no file pytest\'s %s output captured after a full-width rule or banner, in its FAILURES, ERRORS and PASSES sections', (_, reportsPasses) => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, pytestPrintedRulesRun(worktree, reportsPasses), reportsPasses ? 'pytest -rP' : 'pytest')
    expect(paths(log, worktree, ['owned/test_c.py', 'owned/test_errors.py'])).toEqual([])
    expect(paths(log, worktree)).toEqual(['owned/test_c.py', 'owned/test_errors.py'])
  })

  it('ends a pytest capture only at a header pytest draws at full width with a title of its own', () => {
    const worktree = integrationWorktree()
    const output = [
      pytestHeader('=', 'FAILURES'), pytestHeader('_', 'test_fails'), '', 'owned/test_c.py:2: AssertionError',
      pytestHeader('-', 'Captured stdout call'),
      pytestHeader('=', 'FAILURES', 60), 'tests/test_p1.py:2: in connect',
      pytestHeader('_', 'Results'), 'tests/test_p2.py:2: in connect',
      pytestHeader('=', 'Results'), 'tests/test_p3.py:2: AttributeError',
      pytestHeader('-', 'step'), 'tests/test_p4.py:2: in connect',
      pytestHeader('_', 'test_uses_helper'), '', 'tests/helpers/db.py:2: AttributeError',
      pytestHeader('=', 'short test summary info'), 'tests/test_p5.py:2: in connect',
    ]
    expect(paths(checkLog(worktree, output.join('\n'), 'pytest'), worktree, ['owned/test_c.py'])).toEqual(['tests/helpers/db.py'])
  })

  it('names no file pytest captured during an erroring setup or teardown', () => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, pytestCapturedErrorsRun(worktree), 'pytest')
    expect(paths(log, worktree, ['owned/test_errors.py'])).toEqual([])
    expect(paths(log, worktree)).toEqual(['owned/test_errors.py'])
  })
})

describe('the directory a gate check\'s relative paths start from', () => {
  // test/helpers/db.js is tracked only below backend, test/helpers/x.ts only at the root.
  const directoryFailure = (worktree: string) => vitestFailure(['connect test/helpers/db.js:3:17', `${HELPER}:5:5`, `${worktree}/${FIXTURE}:2:30`])

  it.each([
    'cd backend && ./node_modules/.bin/vitest run --maxWorkers=2',
    'cd \'backend\' && ./node_modules/.bin/vitest run --maxWorkers=2',
    'cd ./backend/ && ./node_modules/.bin/vitest run --maxWorkers=2',
    'cd <worktree>/backend && ./node_modules/.bin/vitest run --maxWorkers=2',
    'cd backend && npm test -- --maxWorkers=2',
  ])('counts them from the directory a leading cd moves the check to: %s', command => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, vitestBackendRun(`${realpathSync(worktree)}/backend`), command.replace('<worktree>', worktree))
    expect(paths(log, worktree)).toEqual(['backend/test/db.test.js', 'backend/test/helpers/db.js'])
    expect(paths(log, worktree, ['backend/test/db.test.js'])).toEqual(['backend/test/helpers/db.js'])
  })

  it('counts them from the last directory of a chain of leading cds', () => {
    const worktree = integrationWorktree()
    const log = checkLog(worktree, vitestFailure(['helpers/prisma.fixture.js:3:17']), 'cd backend && cd test && ../node_modules/.bin/vitest run')
    expect(paths(log, worktree)).toEqual(['backend/test/helpers/prisma.fixture.js'])
  })

  it.each([
    './node_modules/.bin/vitest run --maxWorkers=2',
    'npx vitest run --maxWorkers=2',
    'bunx vitest run --maxWorkers=2',
    'npm test',
    'npm run test:nested',
    'pnpm test',
    'yarn run test',
    'bun run test',
  ])('counts them from the worktree when the command runs everything there: %s', command => {
    const worktree = integrationWorktree()
    expect(paths(checkLog(worktree, directoryFailure(worktree), command), worktree)).toEqual([FIXTURE, HELPER])
  })

  it.each([
    'cd "$BACKEND" && ./node_modules/.bin/vitest run',
    '(cd backend && ./node_modules/.bin/vitest run)',
    'cd backend; ./node_modules/.bin/vitest run',
    './node_modules/.bin/tsc --noEmit && cd backend && ./node_modules/.bin/vitest run',
    'pushd backend && ./node_modules/.bin/vitest run',
    'cd .. && ./node_modules/.bin/vitest run',
    'cd - && ./node_modules/.bin/vitest run',
    'bash -c \'cd backend && ./node_modules/.bin/vitest run\'',
    'sh mods/typecheck.sh 2.1.296',
    './scripts/test.sh',
    '. ./env && ./node_modules/.bin/vitest run',
    'make test',
    'env -C backend ./node_modules/.bin/vitest run',
    './node_modules/.bin/vitest run --root backend',
    'npm --prefix backend test',
    'pnpm -C backend test',
    'yarn --cwd backend test',
    'npm test -w backend',
    'pnpm --filter backend test',
    'yarn workspace backend test',
    'npm exec vitest run',
    'npm run test:backend',
    'npm run test:prepared',
    'npm run missing',
    'cd backend/test && npm test',
  ])('counts none, and still counts absolute paths, when the command could run a program elsewhere: %s', command => {
    const worktree = integrationWorktree()
    expect(paths(checkLog(worktree, directoryFailure(worktree), command), worktree)).toEqual([FIXTURE])
  })

  it('counts none when a vitest banner reports a root other than the directory the command runs in', () => {
    const worktree = integrationWorktree()
    expect(paths(checkLog(worktree, vitestRun(`${worktree}/backend`), './node_modules/.bin/vitest run'), worktree)).toEqual([])
    expect(paths(checkLog(worktree, vitestBackendRun(worktree), 'cd backend && ./node_modules/.bin/vitest run'), worktree)).toEqual([])
    expect(paths(checkLog(worktree, vitestRun(realpathSync(worktree)), './node_modules/.bin/vitest run'), worktree)).toEqual(['src/owned/c.test.js'])
  })

  it('counts no relative path that another tracked file also ends with', () => {
    const worktree = integrationWorktree([ROOT_HELPER])
    const backendRun = checkLog(worktree, vitestBackendRun(`${realpathSync(worktree)}/backend`), 'cd backend && ./node_modules/.bin/vitest run')
    expect(paths(backendRun, worktree)).toEqual(['backend/test/db.test.js'])
    expect(paths(checkLog(worktree, vitestFailure([`${ROOT_HELPER}:3:17`])), worktree)).toEqual([])
    expect(paths(checkLog(worktree, vitestFailure([`${worktree}/${ROOT_HELPER}:3:17`])), worktree)).toEqual([ROOT_HELPER])
    expect(paths(checkLog(worktree, vitestFailure(['package.json:1:1'])), worktree)).toEqual([])
  })

  const backendRootRuns: Array<[string, (root: string) => string]> = [
    ['./node_modules/.bin/jest --ci', () => JEST_BACKEND_ROOT_RUN],
    ['npx jest', () => JEST_BACKEND_ROOT_RUN],
    ['./node_modules/.bin/vitest run --maxWorkers=4', vitestBackendProjectRun],
    ['npx vitest run', vitestBackendProjectRun],
  ]

  it.each(backendRootRuns)('names no file a runner prints relative to a configured backend root from the worktree: %s', (command, output) => {
    for (const extra of [[ROOT_HELPER], []]) {
      const worktree = integrationWorktree(extra)
      expect(paths(checkLog(worktree, output(realpathSync(worktree)), command), worktree)).toEqual([])
    }
  })
})

describe('the test, fixture and helper rule', () => {
  it.each([
    [FIXTURE, true],
    ['scripts/runner.test.ts', true],
    ['scripts/fixtures/mcp-server.mjs', true],
    ['scripts/test/comment-discipline.fixtures.json', true],
    ['scripts/fixtures.ts', false],
    ['scripts/package.json', false],
    ['src/__mocks__/client.ts', true],
    ['src/api/user.spec.tsx', true],
    ['src/db/seed.helper.ts', true],
    ['scripts/test', false],
    ['src/testing.ts', false],
    ['src/Tests/user.ts', false],
  ])('classifies %s as test support: %s', (path, expected) => expect(isTestSupportPath(path)).toBe(expected))
})

describe('a run whose failing integration gate check names files no stage owns', () => {
  const hostLockDirectory = mkdtempSync(join(tmpdir(), 'downbeat-grant-lock-'))
  afterAll(() => rmSync(hostLockDirectory, { recursive: true, force: true }))
  function setup(plan = fixturePlan(), files: Record<string, string> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'downbeat-run-'))
    roots.push(root)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
    git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
    writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\n')
    writeFileSync(join(root, 'plan.yaml'), stringify(plan))
    for (const [path, content] of Object.entries(files)) write(root, path, content)
    git('add', '.'); git('commit', '-m', 'initial')
    return { root, git, ...prepare(join(root, 'plan.yaml'), root) }
  }
  function host(action?: (request: Dispatch) => unknown): RunnerHost & { calls: Dispatch[] } {
    const calls: Dispatch[] = []
    return { calls, provision() {}, progress() {}, hostLock: { directory: hostLockDirectory, listProcesses: () => [], pollMs: 20 }, transport: { async dispatch(request): Promise<Receipt> {
      calls.push(request)
      let result = action?.(request)
      if (request.role === 'implementer' && !action) writeFileSync(join(request.worktree, 'value.txt'), '1\n')
      result ??= request.role === 'implementer' ? 'Implemented' : { complete: true, findings: [], resolved: [], summary: 'Verified' }
      if (request.role === 'implementer' && typeof result === 'string') result = { complete: true, summary: result }
      return { result, session: `session-${calls.length}`, costUsd: 0.1, usage: { input_tokens: 100, output_tokens: 50 }, durationMs: 1 }
    } } }
  }
  /** Marks where vitest's banner names its root, the directory the gate check prints the output from. */
  const VITEST_ROOT = '@ROOT@'
  /** vitest 3.2.7's non-TTY output, stdout then stderr: tests/a to g pass, and tests/value.test.ts fails. */
  const VITEST_VALUE_RUN = [
    '',
    ` RUN  v3.2.7 ${VITEST_ROOT}`,
    '',
    ' ❯ tests/value.test.ts (1 test | 1 failed) 3ms',
    '   × value 3ms',
    '     → expected 2 to be 1 // Object.is equality',
    ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(name => ` ✓ tests/${name}.test.ts (1 test) 1ms`),
    '',
    ' Test Files  1 failed | 7 passed (8)',
    '      Tests  1 failed | 7 passed (8)',
    '   Start at  05:34:10',
    '   Duration  723ms (transform 48ms, setup 0ms, collect 61ms, tests 8ms, environment 0ms, prepare 158ms)',
    '',
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  tests/value.test.ts > value',
    'AssertionError: expected 2 to be 1 // Object.is equality',
    '',
    '\x1b[32m- Expected\x1b[39m',
    '\x1b[31m+ Received\x1b[39m',
    '',
    '\x1b[32m- 1\x1b[39m',
    '\x1b[31m+ 2\x1b[39m',
    '',
    ' ❯ tests/value.test.ts:3:37',
    '      1| import { expect, test } from \'vitest\'',
    '      2| import { value } from \'../src/value\'',
    '      3| test(\'value\', () => { expect(value).toBe(1) })',
    '       |                                     ^',
    '      4| ',
    '',
    '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  ]
  /** pytest 9.1.1's default output with owned/test_c.py renamed to the stage-owned value.txt, by the count of tests/test_p files that pass. */
  const PYTEST_VALUE_RUNS: Record<number, string[]> = {
    6: [
      '============================= test session starts ==============================',
      'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
      'rootdir: /tmp/value-suite',
      'collected 8 items',
      '',
      'value.txt F                                                        [ 12%]',
      'tests/test_p1.py .                                                       [ 25%]',
      'tests/test_p2.py .                                                       [ 37%]',
      'tests/test_p3.py .                                                       [ 50%]',
      'tests/test_p4.py .                                                       [ 62%]',
      'tests/test_p5.py .                                                       [ 75%]',
      'tests/test_p6.py .                                                       [ 87%]',
      'tests/test_s.py s                                                        [100%]',
      '',
      '=================================== FAILURES ===================================',
      '__________________________________ test_fails __________________________________',
      '',
      '    def test_fails():',
      '>       assert 1 == 2',
      'E       assert 1 == 2',
      '',
      'value.txt:2: AssertionError',
      '=========================== short test summary info ============================',
      'FAILED value.txt::test_fails - assert 1 == 2',
      '==================== 1 failed, 6 passed, 1 skipped in 0.01s ====================',
    ],
    3: [
      '============================= test session starts ==============================',
      'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
      'rootdir: /tmp/value-suite',
      'collected 4 items',
      '',
      'value.txt F                                                        [ 25%]',
      'tests/test_p1.py .                                                       [ 50%]',
      'tests/test_p2.py .                                                       [ 75%]',
      'tests/test_p3.py .                                                       [100%]',
      '',
      '=================================== FAILURES ===================================',
      '__________________________________ test_fails __________________________________',
      '',
      '    def test_fails():',
      '>       assert 1 == 2',
      'E       assert 1 == 2',
      '',
      'value.txt:2: AssertionError',
      '=========================== short test summary info ============================',
      'FAILED value.txt::test_fails - assert 1 == 2',
      '========================= 1 failed, 3 passed in 0.01s ==========================',
    ],
  }
  /** pytest 9.1.1's default output: tests/test_a to g pass, and tests/test_value.py fails. */
  const PYTEST_VALUE_TEST_RUN = [
    '============================= test session starts ==============================',
    'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
    'rootdir: /tmp/value-suite',
    'collected 8 items',
    '',
    'tests/test_a.py .                                                        [ 12%]',
    'tests/test_b.py .                                                        [ 25%]',
    'tests/test_c.py .                                                        [ 37%]',
    'tests/test_d.py .                                                        [ 50%]',
    'tests/test_e.py .                                                        [ 62%]',
    'tests/test_f.py .                                                        [ 75%]',
    'tests/test_g.py .                                                        [ 87%]',
    'tests/test_value.py F                                                    [100%]',
    '',
    '=================================== FAILURES ===================================',
    '__________________________________ test_value __________________________________',
    '',
    '    def test_value():',
    '>       assert value == 1',
    'E       assert 2 == 1',
    '',
    'tests/test_value.py:5: AssertionError',
    '=========================== short test summary info ============================',
    'FAILED tests/test_value.py::test_value - assert 2 == 1',
    '========================= 1 failed, 7 passed in 0.01s ==========================',
  ]
  const VITEST_FAILURE_RULE = '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯'
  /** vitest 3.2.7's output from `cd backend && vitest run`: backend/test/db.test.js fails inside backend/test/helpers/db.js. */
  const VITEST_BACKEND_RUN = [
    '',
    ` RUN  v3.2.7 ${VITEST_ROOT}`,
    '',
    ' ✓ test/a.test.js (1 test) 1ms',
    ' ❯ test/db.test.js (1 test | 1 failed) 2ms',
    '   × loads 2ms',
    '     → prisma.executeRaw is not a function',
    '',
    ' Test Files  1 failed | 1 passed (2)',
    '      Tests  1 failed | 1 passed (2)',
    '   Start at  08:04:53',
    '   Duration  98ms (transform 8ms, setup 0ms, collect 7ms, tests 3ms, environment 0ms, prepare 53ms)',
    '',
    '',
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  test/db.test.js > loads',
    'TypeError: prisma.executeRaw is not a function',
    ' ❯ connect test/helpers/db.js:3:17',
    '      1| export function connect(prisma) {',
    '      2|   const value = 1',
    '      3|   return prisma.executeRaw(value)',
    '       |                 ^',
    '      4| }',
    '      5| ',
    ' ❯ test/db.test.js:2:30',
    '',
    VITEST_FAILURE_RULE,
  ]
  /**
   * vitest 3.2.7's output with tests/value.test.ts renamed to the stage-owned value.txt: tests/p1 and p2 pass, logging a
   * message with a blank line before a line that names tests/helpers/x.ts or db.ts.
   */
  const VITEST_BLANK_LINE_CONSOLE_RUN = [
    '',
    ` RUN  v3.2.7 ${VITEST_ROOT}`,
    '',
    'stdout | tests/p1.test.ts > logs',
    'Loading fixtures',
    '',
    'Error: Cannot open tests/helpers/x.ts, falling back',
    '',
    ' ✓ tests/p1.test.ts (1 test) 1ms',
    ' ✓ tests/p2.test.ts (1 test) 1ms',
    ' ❯ value.txt (1 test | 1 failed) 3ms',
    '   × value 2ms',
    '     → expected 2 to be 1 // Object.is equality',
    '',
    ' Test Files  1 failed | 2 passed (3)',
    '      Tests  1 failed | 2 passed (3)',
    '   Start at  08:05:01',
    '   Duration  193ms (transform 26ms, setup 0ms, collect 26ms, tests 5ms, environment 0ms, prepare 69ms)',
    '',
    '',
    'stderr | tests/p2.test.ts > warns',
    'deprecated helper',
    '',
    'Could not load tests/helpers/db.ts; using defaults',
    '',
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  value.txt > value',
    'AssertionError: expected 2 to be 1 // Object.is equality',
    '',
    ' ❯ value.txt:2:37',
    '      1| import { value } from \'../src/value\'',
    '      2| test(\'value\', () => { expect(value).toBe(1) })',
    '       |                                     ^',
    '      3| ',
    '',
    VITEST_FAILURE_RULE,
  ]
  /**
   * vitest 3.2.7's output, stdout then stderr, with tests/value.test.ts renamed to the stage-owned value.txt: tests/p1 and p2
   * pass, logging messages in which a blank line comes before a line starting ✓, ✔, √, ↓ or PASS and then an error naming
   * tests/helpers/x.ts or db.ts.
   */
  const VITEST_REPORT_LINE_CONSOLE_RUN = [
    '',
    ` RUN  v3.2.7 ${VITEST_ROOT}`,
    '',
    'stdout | tests/p1.test.ts > builds',
    'Build summary',
    '',
    '✓ compiled 3 modules',
    'Error: Cannot open tests/helpers/x.ts, falling back',
    'Steps',
    '',
    '√ step one',
    'TypeError: Could not load tests/helpers/x.ts',
    '',
    ' ✓ tests/p1.test.ts (1 test) 1ms',
    ' ✓ tests/p2.test.ts (1 test) 1ms',
    ' ❯ value.txt (1 test | 1 failed) 3ms',
    '   × value 3ms',
    '     → expected 2 to be 1 // Object.is equality',
    '',
    ' Test Files  1 failed | 2 passed (3)',
    '      Tests  1 failed | 2 passed (3)',
    '   Start at  09:25:15',
    '   Duration  226ms (transform 74ms, setup 0ms, collect 75ms, tests 5ms, environment 0ms, prepare 80ms)',
    '',
    '',
    'stderr | tests/p2.test.ts > warns',
    'Migration report',
    '',
    '✔ schema up to date',
    'Could not load tests/helpers/db.ts; using defaults',
    'Cleanup',
    '',
    '↓ skipped step',
    'Error: Unable to read tests/helpers/db.ts',
    'Suites',
    '',
    'PASS cleanup done',
    'Error: Unable to read tests/helpers/db.ts',
    '',
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  value.txt > value',
    'AssertionError: expected 2 to be 1 // Object.is equality',
    '',
    '\x1b[32m- Expected\x1b[39m',
    '\x1b[31m+ Received\x1b[39m',
    '',
    '\x1b[32m- 1\x1b[39m',
    '\x1b[31m+ 2\x1b[39m',
    '',
    ' ❯ value.txt:3:37',
    '      1| import { expect, test } from \'vitest\'',
    '      2| import { value } from \'../src/value\'',
    '      3| test(\'value\', () => { expect(value).toBe(1) })',
    '       |                                     ^',
    '      4| ',
    '',
    VITEST_FAILURE_RULE,
  ]
  /**
   * pytest 9.1.1's output with owned/test_c.py and owned/test_errors.py renamed to the stage-owned value.txt: one test fails,
   * two error at setup and teardown, and they and the passing tests/test_p1.py print through print_report. With `-rP` the
   * passing test's capture follows in a PASSES section.
   */
  const pytestPrintedRulesValueRun = (reportsPasses: boolean) => [
    '============================= test session starts ==============================',
    'platform darwin -- Python 3.14.8, pytest-9.1.1, pluggy-1.6.0',
    'rootdir: /tmp/value-suite',
    'collected 4 items',
    '',
    'value.txt F                                                              [ 25%]',
    'value.txt E.E                                                            [ 75%]',
    'tests/test_p1.py .                                                       [100%]',
    '',
    '==================================== ERRORS ====================================',
    '______________________ ERROR at setup of test_setup_error ______________________',
    '',
    '    @pytest.fixture',
    '    def broken_setup():',
    '        print_report("setup")',
    '>       raise RuntimeError("database unavailable")',
    'E       RuntimeError: database unavailable',
    '',
    'value.txt:9: RuntimeError',
    ...pytestPrintedReport('setup'),
    '___________________ ERROR at teardown of test_teardown_error ___________________',
    '',
    '    @pytest.fixture',
    '    def broken_teardown():',
    '        yield',
    '        print_report("teardown")',
    '>       raise RuntimeError("cleanup failed")',
    'E       RuntimeError: cleanup failed',
    '',
    'value.txt:16: RuntimeError',
    ...pytestPrintedReport('teardown'),
    '=================================== FAILURES ===================================',
    '__________________________________ test_fails __________________________________',
    '',
    'prepared = None',
    '',
    '    def test_fails(prepared):',
    '        print_report("call")',
    '>       assert 1 == 2',
    'E       assert 1 == 2',
    '',
    'value.txt:15: AssertionError',
    ...['setup', 'call', 'teardown'].flatMap(stage => pytestPrintedReport(stage)),
    ...reportsPasses ? [
      '==================================== PASSES ====================================',
      '___________________________________ test_p1 ____________________________________',
      ...pytestPrintedReport('call'),
    ] : [
      '=========================== short test summary info ============================',
      'FAILED value.txt::test_fails - assert 1 == 2',
      'ERROR value.txt::test_setup_error - RuntimeError: database unavail...',
      'ERROR value.txt::test_teardown_error - RuntimeError: cleanup failed',
    ],
    '==================== 1 failed, 2 passed, 2 errors in 0.01s =====================',
  ]
  /**
   * jest 30.5.1's output from the repository root whose jest.config.js sets `projects: ['<rootDir>/backend']`:
   * backend/test/db.test.js fails inside backend/test/helpers/db.js, whose frames jest prints relative to backend.
   */
  const JEST_BACKEND_PROJECT_RUN = [
    'FAIL backend/test/db.test.js',
    '  ● loads',
    '',
    '    TypeError: prisma.executeRaw is not a function',
    '',
    '      1 | exports.connect = function connect(prisma) {',
    '      2 |   const value = 1',
    '    > 3 |   return prisma.executeRaw(value)',
    '        |                 ^',
    '      4 | }',
    '      5 |',
    '',
    '      at executeRaw (test/helpers/db.js:3:17)',
    '      at Object.connect (test/db.test.js:2:23)',
    '',
    'Test Suites: 1 failed, 1 total',
    'Tests:       1 failed, 1 total',
    'Snapshots:   0 total',
    'Time:        0.165 s',
    'Ran all test suites.',
  ]
  /** vitest 3.2.7's output for the same layout configured with `test.projects: [{ test: { name: 'backend', root: './backend' } }]`. */
  const VITEST_BACKEND_PROJECT_RUN = [
    '',
    ` RUN  v3.2.7 ${VITEST_ROOT}`,
    '',
    ' ❯ |backend| test/db.test.js (1 test | 1 failed) 2ms',
    '   × loads 2ms',
    '     → prisma.executeRaw is not a function',
    '',
    ' Test Files  1 failed (1)',
    '      Tests  1 failed (1)',
    '   Start at  09:19:50',
    '   Duration  104ms (transform 9ms, setup 0ms, collect 4ms, tests 2ms, environment 0ms, prepare 29ms)',
    '',
    '',
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  |backend| test/db.test.js > loads',
    'TypeError: prisma.executeRaw is not a function',
    ' ❯ connect test/helpers/db.js:3:17',
    '      1| export function connect(prisma) {',
    '      2|   const value = 1',
    '      3|   return prisma.executeRaw(value)',
    '       |                 ^',
    '      4| }',
    '      5| ',
    ' ❯ test/db.test.js:2:30',
    '',
    VITEST_FAILURE_RULE,
  ]
  const BROKEN_FIXTURE = 'export const prisma = {}\n'
  const FIXED_FIXTURE = 'export const prisma = { executeRaw() {} }\n'
  const VITEST_FAILED_TESTS = '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯'
  /** Shell commands that print vitest 3.2.7's report of a failed test, for the frames that `frames` echoes below it. */
  const printsVitestFailure = (frames: string) => `echo '${VITEST_FAILED_TESTS}'; echo ' FAIL  tests/gate.test.ts > gate'; echo 'TypeError: prisma.$executeRaw is not a function'; ${frames}`
  const FAKE_PRISMA_CHECK = `grep -q executeRaw ${FIXTURE} || { ${printsVitestFailure(`echo " ❯ ${FIXTURE}:128:5"`)}; exit 1; }`

  function gatePlan(command: string): Plan {
    const plan = fixturePlan()
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
    plan.integration = { brief: 'Verify the combined value files; no specialist risk crosses stages.', risks: [], reviewers: [], checks: [{ name: 'integrated suite', command, timeoutSec: 5 }] }
    return plan
  }
  function gateHost(repair: (worktree: string) => void = () => {}) {
    return host(request => {
      if (request.role !== 'implementer') return
      if (request.controller?.stage === '_integration') repair(request.worktree)
      else writeFileSync(join(request.worktree, request.controller?.stage === '2' ? 'two.txt' : 'value.txt'), '1\n')
    })
  }
  const grants = (run: Run) => (run.events ?? []).filter(event => event.kind === 'integration-files')
  const integrationCalls = (transport: ReturnType<typeof host>) => transport.calls.filter(call => call.controller?.stage === '_integration')
  const failingHelpersCheck = (helpers: readonly string[]) => printsVitestFailure(`for helper in ${helpers.join(' ')}; do grep -q fixed $helper || { echo " ❯ $helper:1:1"; failed=1; }; done; exit \${failed:-0}`)
  function gateOutput(lines: readonly string[]): string {
    const directory = mkdtempSync(join(tmpdir(), 'downbeat-gate-output-'))
    roots.push(directory)
    writeFileSync(join(directory, 'output.txt'), `${lines.join('\n')}\n`)
    return join(directory, 'output.txt')
  }
  const printedFromCheckDirectory = (output: string) => `sed "s|${VITEST_ROOT}|$PWD|" ${output}`

  it('grants a tracked fixture the failing gate check names without spending a repair round, and repairs it in the same run', async () => {
    const task = setup(gatePlan(FAKE_PRISMA_CHECK), { [FIXTURE]: BROKEN_FIXTURE })
    const transport = gateHost(worktree => writeFileSync(join(worktree, FIXTURE), FIXED_FIXTURE))
    const progress: string[] = []
    transport.progress = message => progress.push(message)
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(grants(run)).toEqual([expect.objectContaining({ stage: '_integration', files: [FIXTURE], check: 'integrated suite', previousHash: task.run.planHash, planHash: run.planHash })])
    expect(grants(run)[0].reason).toContain('no repair round spent')
    expect(run.planHash).not.toBe(task.run.planHash)
    expect(run.planRevision).toBe(`plan-revision-${run.planHash}.yaml`)
    expect(parsePlan(readFileSync(join(task.runDir, run.planRevision ?? ''), 'utf8')).integration?.files).toEqual([FIXTURE])
    expect(readFileSync(join(task.runDir, 'plan.yaml'), 'utf8')).toBe(readFileSync(join(task.root, 'plan.yaml'), 'utf8'))
    expect(readFileSync(grants(run)[0].log ?? '', 'utf8')).toContain(`${FIXTURE}:128:5`)
    expect(run.stages._integration.contractPlanHash).toBe(run.planHash)
    expect([run.stages['1'].contractPlanHash, run.stages['2'].contractPlanHash]).toEqual([task.run.planHash, task.run.planHash])
    expect(progress).toContain(`_integration: Integration check "integrated suite" named ${FIXTURE}, which no stage owned; plan revision ${run.planHash} adds them to integration.files, and the integration repair runs under it`)
    const repairs = integrationCalls(transport).filter(call => call.role === 'implementer')
    expect(repairs).toHaveLength(1)
    expect(repairs[0].files).toContain(FIXTURE)
    expect(repairs[0].controller).toMatchObject({ planHash: run.planHash, round: 1 })
    expect(repairs[0].prompt).toContain(`OWNED FILES:\nvalue.txt\ntwo.txt\n${FIXTURE}`)
    expect(run.stages._integration.review.rounds).toBe(1)
    expect(readFileSync(join(run.worktree, FIXTURE), 'utf8')).toBe(FIXED_FIXTURE)
  })

  it('lets a repair that could not touch the newly named fixture try again once it is granted', async () => {
    const task = setup(gatePlan('true'), { [FIXTURE]: BROKEN_FIXTURE })
    const runs = join(task.root, 'gate-runs')
    const plan = gatePlan(`runs=$(cat ${runs} 2>/dev/null || echo 0); echo $((runs + 1)) > ${runs}; if [ "$runs" -gt 0 ]; then ${printsVitestFailure(`echo " ❯ ${FIXTURE}:128:5"`)}; fi; grep -q executeRaw ${FIXTURE}`)
    amendRun(task.runDir, stringify(plan), 'The gate names the fixture only once a repair has run')
    let integrationRepairs = 0
    const transport = gateHost(worktree => { if (++integrationRepairs > 1) writeFileSync(join(worktree, FIXTURE), FIXED_FIXTURE) })
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(grants(run)).toHaveLength(1)
    expect(run.stages._integration.review.rounds).toBe(2)
    expect(integrationCalls(transport).filter(call => call.role === 'implementer').map(call => [call.controller?.round, call.files?.includes(FIXTURE)])).toEqual([[1, false], [2, true]])
  })

  it('still rejects an integration repair edit to a file neither a stage owns nor the gate granted', async () => {
    const task = setup(gatePlan(FAKE_PRISMA_CHECK), { [FIXTURE]: BROKEN_FIXTURE })
    const transport = gateHost(worktree => { writeFileSync(join(worktree, FIXTURE), FIXED_FIXTURE); writeFileSync(join(worktree, 'notes.txt'), 'unowned') })
    const run = await execute(task.runDir, transport)
    expect(run.status).toBe('blocked')
    expect(run.error).toBe('Stage _integration modified undeclared files: notes.txt')
    expect(grants(run)).toEqual([expect.objectContaining({ files: [FIXTURE] })])
  })

  it('carries integration.files declared up front on every integration request, granting nothing', async () => {
    const plan = gatePlan('grep -q ready test/helpers/x.ts')
    plan.integration = { ...plan.integration ?? { brief: 'Verify', risks: [], reviewers: [] }, files: ['test/helpers/x.ts'] }
    const task = setup(plan)
    const transport = gateHost(worktree => { mkdirSync(join(worktree, 'test/helpers'), { recursive: true }); writeFileSync(join(worktree, 'test/helpers/x.ts'), 'ready\n') })
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(integrationCalls(transport).map(call => [call.role, call.files])).toEqual([['implementer', ['value.txt', 'two.txt', 'test/helpers/x.ts']], ['correctness', ['value.txt', 'two.txt', 'test/helpers/x.ts']]])
    expect(grants(run)).toEqual([])
  })

  it('refuses an amendment that removes an integration file, and takes one that adds it without reopening merged stages', async () => {
    const plan = gatePlan(`grep -q repaired package.json || { ${printsVitestFailure('echo " ❯ package.json:1:1"')}; exit 1; }`)
    const task = setup(plan, { 'package.json': '{}\n' })
    const transport = gateHost(worktree => writeFileSync(join(worktree, 'package.json'), '{"repaired": true}\n'))
    const blocked = await execute(task.runDir, transport)
    expect(blocked.status).toBe('blocked')
    expect(blocked.stages._integration.error).toContain('failed naming files no stage owns: package.json; package.json is not a test, fixture or helper file')
    expect(blocked.stages._integration.error).toContain('add them to integration.files in the plan and run `downbeat.ts amend <run-dir> <plan.yaml>`')
    expect(grants(blocked)).toEqual([])
    expect(blocked.planHash).toBe(task.run.planHash)
    expect(blocked.stages._integration.review.rounds).toBe(0)

    plan.integration = { ...plan.integration ?? { brief: 'Verify', risks: [], reviewers: [] }, files: ['package.json'] }
    const amended = amendRun(task.runDir, stringify(plan), 'The gate names package.json, which the integration repair must fix')
    expect([amended.stages['1'], amended.stages['2']]).toEqual([blocked.stages['1'], blocked.stages['2']])
    expect(amended.stages._integration).toMatchObject({ generation: 1, status: 'pending' })
    const removed = structuredClone(plan)
    delete removed.integration?.files
    expect(() => amendRun(task.runDir, stringify(removed), 'Drop the grant')).toThrow('cannot remove owned files')

    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(integrationCalls(transport).find(call => call.role === 'implementer')?.files).toContain('package.json')
  })

  it('grants all five test files one gate failure may grant in a single revision', async () => {
    const helpers = ['a', 'b', 'c', 'd', 'e'].map(name => `test/helpers/${name}.ts`)
    const task = setup(gatePlan(failingHelpersCheck(helpers)), Object.fromEntries(helpers.map(path => [path, 'helper\n'])))
    const transport = gateHost(worktree => { for (const path of helpers) writeFileSync(join(worktree, path), 'fixed\n') })
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(grants(run)).toEqual([expect.objectContaining({ files: helpers, previousHash: task.run.planHash, planHash: run.planHash })])
    expect(run.planHash).not.toBe(task.run.planHash)
    expect(run.stages._integration.review.rounds).toBe(1)
    expect(integrationCalls(transport).filter(call => call.role === 'implementer').map(call => call.files)).toEqual([['value.txt', 'two.txt', ...helpers]])
  })

  it('asks instead of granting when the check names more files than one gate failure may grant', async () => {
    const helpers = ['a', 'b', 'c', 'd', 'e', 'f'].map(name => `test/helpers/${name}.ts`)
    const task = setup(gatePlan(failingHelpersCheck(helpers)), Object.fromEntries(helpers.map(path => [path, 'helper\n'])))
    const run = await execute(task.runDir, gateHost())
    expect(run.status).toBe('blocked')
    expect(run.error).toContain(`failed naming files no stage owns: ${helpers.join(', ')}; 6 files exceed the 5 that one gate failure may grant`)
    expect(grants(run)).toEqual([])
    expect(run.planHash).toBe(task.run.planHash)
    expect(run.stages._integration.review.rounds).toBe(0)
  })

  it.each([6, 3])('repairs an owned file without granting the %i unowned test files a passing vitest run lists', async count => {
    const passing = Array.from({ length: count }, (_, index) => `src/unrelated${index + 1}.test.ts`)
    const output = gateOutput([...passing.map(path => ` ✓ ${path} (1 test) 1ms`), ' ❯ value.txt (1 test | 1 failed) 3ms', '', VITEST_FAILED_TESTS, '', ' FAIL  value.txt > holds 2', 'AssertionError: expected 1 to be 2', ' ❯ value.txt:1:1'])
    const task = setup(gatePlan(`grep -q 2 value.txt || { cat ${output}; exit 1; }`), Object.fromEntries(passing.map(path => [path, 'passing\n'])))
    const run = await execute(task.runDir, gateHost(worktree => writeFileSync(join(worktree, 'value.txt'), '2\n')))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(grants(run)).toEqual([])
    expect(run.planHash).toBe(task.run.planHash)
    expect(run.stages._integration.review.rounds).toBe(1)
  })

  it.each([6, 3])('repairs an owned file without granting the %i passing unowned test files a real pytest run lists', async count => {
    const listed = PYTEST_VALUE_RUNS[count].map(line => /^(tests\/\S+\.py) /.exec(line)?.[1]).filter(path => path !== undefined)
    const output = gateOutput(PYTEST_VALUE_RUNS[count])
    const task = setup(gatePlan(`grep -q 2 value.txt || { cat ${output}; exit 1; }`), Object.fromEntries(listed.map(path => [path, 'def test_passes():\n    assert True\n'])))
    const run = await execute(task.runDir, gateHost(worktree => writeFileSync(join(worktree, 'value.txt'), '2\n')))
    expect(listed.length).toBeGreaterThanOrEqual(count)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(grants(run)).toEqual([])
    expect(run.planHash).toBe(task.run.planHash)
    expect(run.stages._integration.review.rounds).toBe(1)
  })

  it('repairs a real vitest failure, granting the failing test file and none of the files the run lists as passed', async () => {
    const passing = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(name => `tests/${name}.test.ts`)
    const output = gateOutput(VITEST_VALUE_RUN)
    const task = setup(gatePlan(`grep -q 2 value.txt || { ${printedFromCheckDirectory(output)}; exit 1; }`), Object.fromEntries([...passing, 'tests/value.test.ts'].map(path => [path, 'test\n'])))
    const run = await execute(task.runDir, gateHost(worktree => writeFileSync(join(worktree, 'value.txt'), '2\n')))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages._integration.review.rounds).toBe(1)
    expect(grants(run).map(event => event.files)).toEqual([['tests/value.test.ts']])
  })

  it('grants the files a gate check that changes into backend names, counted from backend', async () => {
    const output = gateOutput(VITEST_BACKEND_RUN)
    const task = setup(gatePlan(`cd backend && grep -q fixed test/helpers/db.js || { ${printedFromCheckDirectory(output)}; exit 1; }`), {
      'backend/test/helpers/db.js': 'export function connect(prisma) { return prisma.executeRaw(1) }\n',
      'backend/test/db.test.js': 'test\n',
      'backend/test/a.test.js': 'test\n',
    })
    const transport = gateHost(worktree => writeFileSync(join(worktree, 'backend/test/helpers/db.js'), 'fixed\n'))
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(grants(run).map(event => event.files)).toEqual([['backend/test/db.test.js', 'backend/test/helpers/db.js']])
    expect(integrationCalls(transport).filter(call => call.role === 'implementer').map(call => call.files)).toEqual([['value.txt', 'two.txt', 'backend/test/db.test.js', 'backend/test/helpers/db.js']])
    expect(run.stages._integration.review.rounds).toBe(1)
  })

  it('repairs an owned file without granting the helpers passing vitest tests log after a blank line', async () => {
    const output = gateOutput(VITEST_BLANK_LINE_CONSOLE_RUN)
    const logged = ['tests/helpers/x.ts', 'tests/helpers/db.ts', 'tests/p1.test.ts', 'tests/p2.test.ts']
    const task = setup(gatePlan(`grep -q 2 value.txt || { ${printedFromCheckDirectory(output)}; exit 1; }`), Object.fromEntries(logged.map(path => [path, 'test\n'])))
    const run = await execute(task.runDir, gateHost(worktree => writeFileSync(join(worktree, 'value.txt'), '2\n')))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages._integration.review.rounds).toBe(1)
    expect(grants(run)).toEqual([])
    expect(run.planHash).toBe(task.run.planHash)
  })

  it('repairs an owned file without granting the helpers passing vitest tests log after a blank line and a ✓, ✔, √, ↓ or PASS line', async () => {
    const output = gateOutput(VITEST_REPORT_LINE_CONSOLE_RUN)
    const logged = ['tests/helpers/x.ts', 'tests/helpers/db.ts', 'tests/p1.test.ts', 'tests/p2.test.ts']
    const task = setup(gatePlan(`grep -q 2 value.txt || { ${printedFromCheckDirectory(output)}; exit 1; }`), Object.fromEntries(logged.map(path => [path, 'test\n'])))
    const run = await execute(task.runDir, gateHost(worktree => writeFileSync(join(worktree, 'value.txt'), '2\n')))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages._integration.review.rounds).toBe(1)
    expect(grants(run)).toEqual([])
    expect(run.planHash).toBe(task.run.planHash)
  })

  it.each([
    ['default', false],
    ['-rP', true],
  ])('repairs an owned file without granting the helper pytest\'s %s output names after captured full-width rules and banners', async (_, reportsPasses) => {
    const output = gateOutput(pytestPrintedRulesValueRun(reportsPasses))
    const task = setup(gatePlan(`grep -q 2 value.txt || { cat ${output}; exit 1; }`), { 'tests/helpers/db.py': 'def connect(prisma):\n    return prisma.execute_raw(1)\n', 'tests/test_p1.py': 'def test_p1():\n    pass\n' })
    const run = await execute(task.runDir, gateHost(worktree => writeFileSync(join(worktree, 'value.txt'), '2\n')))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages._integration.review.rounds).toBe(1)
    expect(grants(run)).toEqual([])
    expect(run.planHash).toBe(task.run.planHash)
  })

  it.each([
    ['jest', JEST_BACKEND_PROJECT_RUN],
    ['vitest', VITEST_BACKEND_PROJECT_RUN],
  ])('repairs an owned file without granting the root helper at the path %s prints relative to a configured backend root', async (_, lines) => {
    const output = gateOutput(lines)
    const task = setup(gatePlan(`grep -q 2 value.txt || { ${printedFromCheckDirectory(output)}; exit 1; }`), {
      'test/helpers/db.js': 'exports.connect = function connect(prisma) { return prisma.$executeRaw`select 1` }\n',
      'backend/test/helpers/db.js': 'exports.connect = function connect(prisma) { return prisma.executeRaw(1) }\n',
      'backend/test/db.test.js': 'test\n',
    })
    const run = await execute(task.runDir, gateHost(worktree => writeFileSync(join(worktree, 'value.txt'), '2\n')))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(grants(run).flatMap(event => event.files ?? [])).not.toContain('test/helpers/db.js')
    expect(grants(run)).toEqual([])
    expect(run.planHash).toBe(task.run.planHash)
    expect(run.stages._integration.review.rounds).toBe(1)
  })

  it('repairs a real pytest failure, granting the failing test file and none of the files the run lists as passed', async () => {
    const passing = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(name => `tests/test_${name}.py`)
    const output = gateOutput(PYTEST_VALUE_TEST_RUN)
    const task = setup(gatePlan(`grep -q 2 value.txt || { cat ${output}; exit 1; }`), Object.fromEntries([...passing, 'tests/test_value.py'].map(path => [path, 'def test_value():\n    assert True\n'])))
    const run = await execute(task.runDir, gateHost(worktree => writeFileSync(join(worktree, 'value.txt'), '2\n')))
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(run.stages._integration.review.rounds).toBe(1)
    expect(grants(run).map(event => event.files)).toEqual([['tests/test_value.py']])
  })

  it('asks instead of granting once the run would exceed the files it may grant itself', async () => {
    const task = setup(gatePlan(FAKE_PRISMA_CHECK), { [FIXTURE]: BROKEN_FIXTURE })
    const journal = JSON.parse(readFileSync(join(task.runDir, 'run.json'), 'utf8'))
    journal.events = [{ kind: 'integration-files', stage: '_integration', files: Array.from({ length: 50 }, (_, index) => `test/helpers/h${index}.ts`), check: 'earlier', log: 'earlier.log', reason: 'Earlier grants', at: new Date().toISOString(), previousHash: task.run.planHash, planHash: task.run.planHash }]
    writeFileSync(join(task.runDir, 'run.json'), JSON.stringify(journal))
    const run = await execute(task.runDir, gateHost())
    expect(run.status).toBe('blocked')
    expect(run.error).toContain(`failed naming files no stage owns: ${FIXTURE}; the run has already granted 50 of the 50 files it may grant itself`)
    expect(grants(run)).toHaveLength(1)
  })

  it('asks instead of granting a file the model policy keeps from a Sonnet core reviewer', async () => {
    const plan = gatePlan(`${printsVitestFailure('echo " ❯ test/helpers/x.ts:1:1"')}; exit 1`)
    plan.stages[0].files = ['value.md']; plan.stages[0].checks[0].command = 'test -f value.md'
    plan.stages[1].files = ['two.md']; plan.stages[1].checks[0].command = 'test -f two.md'
    plan.coreReviewer = { model: 'sonnet', effort: 'medium', modelReason: 'Prose-only plan' }
    const task = setup(plan, { 'test/helpers/x.ts': 'helper\n' })
    const run = await execute(task.runDir, host(request => {
      if (request.role === 'implementer' && request.controller?.stage !== '_integration') writeFileSync(join(request.worktree, request.controller?.stage === '2' ? 'two.md' : 'value.md'), '1\n')
    }))
    expect(run.status).toBe('blocked')
    expect(run.error).toContain('adding them to integration.files is refused: Model policy (runtime/plan-authoring.md):\nCore reviewer: Sonnet is limited to documentation-only prose; test/helpers/x.ts requires Opus')
    expect(grants(run)).toEqual([])
  })

  it('grants nothing for paths outside the worktree, under .downbeat, missing, or only in the command, and repairs in one round', async () => {
    const named = ['../x', '/etc/passwd', '.downbeat/runs/a', 'test/helpers/missing.ts']
    const task = setup(gatePlan(`cat test/helpers/x.ts >/dev/null; grep -q 2 value.txt || { ${printsVitestFailure(`for path in ${named.join(' ')}; do echo " ❯ $path:1:1"; done`)}; exit 1; }`), { 'test/helpers/x.ts': 'helper\n' })
    const transport = gateHost(worktree => writeFileSync(join(worktree, 'value.txt'), '2\n'))
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(grants(run)).toEqual([])
    expect(run.planHash).toBe(task.run.planHash)
    expect(run.stages._integration.review.rounds).toBe(1)
  })

  it('grants nothing for a failing stage check, which only the gate may widen', async () => {
    const plan = gatePlan('true')
    plan.stages[0].checks[0].command = `grep -q 2 value.txt || { ${printsVitestFailure('echo " ❯ test/helpers/x.ts:1:1"')}; exit 1; }`
    const task = setup(plan, { 'test/helpers/x.ts': 'helper\n' })
    let attempts = 0
    const transport = host(request => {
      if (request.role === 'implementer') writeFileSync(join(request.worktree, request.controller?.stage === '2' ? 'two.txt' : 'value.txt'), request.controller?.stage === '1' && ++attempts === 1 ? '1\n' : '2\n')
    })
    const run = await execute(task.runDir, transport)
    expect(run.status, run.error).toBe('awaiting-merge')
    expect(grants(run)).toEqual([])
    expect(run.stages['1'].review.rounds).toBe(1)
    expect(transport.calls.filter(call => call.controller?.stage === '1' && call.role === 'implementer').map(call => call.files)).toEqual([['value.txt'], ['value.txt']])
  })
})
