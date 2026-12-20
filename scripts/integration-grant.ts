import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { safeRelativePath } from './plan.js'

/** A file a failing gate check's log names that no stage owns, tracked as a regular file at the integration worktree's HEAD. */
export interface GrantCandidate {
  path: string
  /** Whether `isTestSupportPath` calls it a test, fixture or helper: the only kind the controller grants without an amendment. */
  isTestSupport: boolean
}

/** Follows one runner's report through the output a line at a time; returns the location of a failure's stack frame. */
type FrameReader = (line: string) => string | undefined

interface CheckLog {
  command: string
  output: string
}

interface IntegrationWorktree {
  path: string
  roots: readonly string[]
  tracked: ReadonlySet<string>
}

const TEST_SUPPORT_DIRECTORIES: ReadonlySet<string> = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'fixtures', '__fixtures__', '__mocks__', 'mocks', 'helpers', 'test-utils', 'testutils', 'testing'])
const TEST_SUPPORT_BASENAME = /\.(?:test|spec|fixture|fixtures|mock|mocks|helper|helpers)\.[^./]+$/
const NEVER_GRANTED_SEGMENTS: ReadonlySet<string> = new Set(['.git', '.downbeat', '.worktrees'])
// Git's modes for a regular and an executable file; a symlink is 120000 and a submodule 160000.
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755'])
const TREE_LISTING_LIMIT_BYTES = 256 * 1024 * 1024
const MANIFEST_LIMIT_BYTES = 16 * 1024 * 1024
const MAX_PACKAGE_SCRIPT_DEPTH = 3
const COMMAND_PREFIX = 'command: '
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

const SHELL_WORD_START = String.raw`(?:^|[\s;&|(){}'"\x60])`
const SHELL_WORD_END = String.raw`(?=$|[\s;&|(){}'"\x60])`
const UNQUOTED_WORD = String.raw`[^\s;&|(){}'"\x60]+`
const LEADING_DIRECTORY_CHANGE = /^\s*cd\s+('[^']*'|"[^"$`\\]*"|[^\s;&|()<>$`'"\\*?[\]{}~]+)\s*&&/
const LATER_DIRECTORY_CHANGE = new RegExp(String.raw`${SHELL_WORD_START}(?:cd|pushd|popd)${SHELL_WORD_END}`)
const SCRIPT_OR_TASK_RUNNER = new RegExp(String.raw`${SHELL_WORD_START}(?:source|sh|bash|zsh|dash|ksh|make|gmake|just|lerna|nx|turbo|${UNQUOTED_WORD}\.(?:sh|bash|zsh))${SHELL_WORD_END}`)
const SOURCED_SCRIPT = /(?:^|[;&|(){}\n])\s*\.\s/
const DIRECTORY_OPTION = new RegExp(String.raw`${SHELL_WORD_START}(?:-C|--chdir|--cwd|--dir|--directory|--prefix|--root|--rootDir|--root-dir|-execdir|--workspaces?|--filter)(?:=|${SHELL_WORD_END})`)
const RUNS_PROGRAMS_ELSEWHERE: readonly RegExp[] = [LATER_DIRECTORY_CHANGE, SCRIPT_OR_TASK_RUNNER, SOURCED_SCRIPT, DIRECTORY_OPTION]
const PACKAGE_MANAGER_CALL = new RegExp(String.raw`${SHELL_WORD_START}(npm|pnpm|yarn|bun)${SHELL_WORD_END}((?:[ \t]+${UNQUOTED_WORD})*)`, 'g')
const WORKSPACE_OPTION = /^(?:-w|-ws|-F|-r|--recursive|--workspaces?|--filter)(?:=|$)/
const VITEST_ROOT_BANNER = /^ (?:RUN|DEV) +v\d\S* (\/.*?)\s*$/

const PATH_CAPTURE = String.raw`(?:file://)?([^\s:()'"\x60<>|,;]+)`
const LINE_AND_COLUMN = String.raw`${PATH_CAPTURE}:\d+:\d+`
const VITEST_FAILURE_BANNER = /^⎯+ Failed (?:Tests|Suites) \d+ ⎯+$/
const VITEST_TITLED_BANNER = /^⎯+ \S.* ⎯+$/
const VITEST_SUMMARY = /^ Test Files {2}/
const VITEST_CAPTURE_HEADER = /^(?:stdout|stderr) \| /
const VITEST_FRAME = new RegExp(String.raw`^ ❯ (?:\S.* )?${LINE_AND_COLUMN}$`)
// jest and node --test print each frame of a failure's stack six spaces in.
const NODE_STYLE_FRAME = new RegExp(String.raw`^ {6}at (?:\S.* \()?${LINE_AND_COLUMN}\)?(?: \{)?$`)
const JEST_FAILED_FILE = /^FAIL\s+\S/
const JEST_SECTION = /^ {2}● (.+)$/
const JEST_CONSOLE_SECTION = 'Console'
const JEST_DETAIL_INDENTATION = 4
const NODE_FAILING_TESTS = /^✖ failing tests:$/
const NODE_FAILING_TEST_LINE = /^(?:test at |✖ )/
const TAP_FAILURE = /^(\s*)not ok \d/
const TAP_STACK = /^(\s*)stack: [|>]-?$/
const TAP_FRAME = new RegExp(String.raw`^\s+(?:\S.* \()?${LINE_AND_COLUMN}\)?$`)
// pytest draws every section, test and capture header as `<fill> <title> <fill>` across the terminal's full width.
const PYTEST_HEADER = /^([=_-])\1* (\S(?:.*\S)?) \1+$/
const PYTEST_FAILURE_SECTIONS: ReadonlySet<string> = new Set(['FAILURES', 'ERRORS'])
const PYTEST_REPORT_SECTIONS: ReadonlySet<string> = new Set(['FAILURES', 'ERRORS', 'PASSES', 'warnings summary', 'short test summary info'])
const PYTEST_COUNTS = /^(?:no tests ran|\d+ [a-z]+(?:, \d+ [a-z]+)*) in \d+(?:\.\d+)?s\b/
const PYTEST_TEST_TITLE = /^(?:(?:ERROR at (?:setup|teardown) of )?(?:\w+\.)*test\w*(?:\[.*\])?|ERROR collecting \S+)$/
const PYTEST_CAPTURE_TITLE = /^Captured (?:stdout|stderr|log) (?:setup|call|teardown)$/
const PYTEST_LOCATION = new RegExp(String.raw`^${PATH_CAPTURE}:\d+:(?: |$)`)

/**
 * A test, fixture or helper: a path with a directory named test, tests, __tests__, spec, specs, fixtures, __fixtures__,
 * __mocks__, mocks, helpers, test-utils, testutils or testing, or a basename ending `.<kind>.<ext>` for kind test, spec,
 * fixture, fixtures, mock, mocks, helper or helpers. Names match exactly, case included.
 */
export function isTestSupportPath(path: string): boolean {
  const segments = path.split('/')
  const basename = segments.pop() ?? ''
  return segments.some(segment => TEST_SUPPORT_DIRECTORIES.has(segment)) || TEST_SUPPORT_BASENAME.test(basename)
}

/**
 * The files a failing check's `log` locates a failure in that the integration repair could be granted: files tracked as
 * regular files at `worktree`'s HEAD that neither `owned` nor `refused` lists, each classified by `isTestSupportPath`,
 * sorted. Only the output below the log's header counts, so the check's own command never names a file, and in it only a
 * stack frame inside a runner's report of a failed test or file:
 * - vitest's `❯ [function] <file>:<line>:<col>` after its Failed Tests or Failed Suites banner, until its summary, another
 *   banner or a `stdout |`/`stderr |` capture;
 * - jest's `at [function (]<file>:<line>:<col>[)]` in a `FAIL` file's `●` failure, never in its `● Console` or past the
 *   blank line that closes the failure's frames;
 * - node --test's `at …` frame below `✖ failing tests:`, and the `stack:` lines of a TAP `not ok` result;
 * - pytest's traceback location `<file>:<line>: …` in its FAILURES or ERRORS section, outside a `Captured …` section.
 * A message, a summary or progress line, a passed or skipped report, a diff and a logged error's stack name nothing. A
 * pytest capture ends only at a header pytest itself draws as wide as the capture's own: a test, a capture, FAILURES,
 * ERRORS, PASSES, warnings summary, short test summary info or the final counts.
 *
 * An absolute path counts inside the worktree. A relative path counts only when one tracked file can be meant: it resolves
 * from the directory the command runs its programs in, and no other tracked file ends with it, since a runner may print
 * paths relative to a configured root. That directory is the worktree, or where a leading chain of literal `cd <dir> &&`
 * moves; there is none when the command could run a program elsewhere (a later `cd`, `pushd` or `popd`, a shell script,
 * `make` or another task runner, a directory or workspace option, a package-manager call other than a script that keeps to
 * its package's directory) or a vitest banner reports another root. No path counts with a `..` segment or under `.git`,
 * `.downbeat` or `.worktrees`.
 */
export function grantCandidates(log: string, worktree: string, owned: readonly string[], refused: readonly string[] = []): GrantCandidate[] {
  const check = parseCheckLog(log, worktree)
  if (!check) return []
  const integration: IntegrationWorktree = { path: worktree, roots: [worktree, realpathSync(worktree)], tracked: trackedRegularFiles(worktree) }
  const directory = outputDirectory(check, integration)
  const excluded = new Set([...owned, ...refused])
  const paths = new Set<string>()
  for (const location of failureFrameLocations(check.output)) {
    const path = trackedFileMeant(location, integration, directory)
    if (path !== undefined && !excluded.has(path)) paths.add(path)
  }
  return [...paths].sort().map(path => ({ path, isTestSupport: isTestSupportPath(path) }))
}

// The controller heads a check log with `command:`, `cwd: <worktree>` and timing lines, then a blank line. The command
// may span lines, so the header ends at the first blank line after the cwd line; a log without one names nothing.
function parseCheckLog(log: string, worktree: string): CheckLog | undefined {
  const cwdLine = `\ncwd: ${worktree}\n`
  const cwdAt = log.indexOf(cwdLine)
  if (!log.startsWith(COMMAND_PREFIX) || cwdAt < 0) return undefined
  const headerEnd = log.indexOf('\n\n', cwdAt + cwdLine.length - 1)
  if (headerEnd < 0) return undefined
  return { command: log.slice(COMMAND_PREFIX.length, cwdAt), output: log.slice(headerEnd + 2) }
}

function outputDirectory(check: CheckLog, integration: IntegrationWorktree): string | undefined {
  const directory = commandDirectory(check.command, '', integration, 0)
  if (directory === undefined) return undefined
  const isReportedRoot = (root: string) => integration.roots.some(path => resolve(path, directory) === resolve(root))
  return vitestRoots(check.output).every(isReportedRoot) ? directory : undefined
}

function commandDirectory(command: string, start: string, integration: IntegrationWorktree, depth: number): string | undefined {
  const leading = leadingDirectory(command, start, integration.roots)
  if (!leading || RUNS_PROGRAMS_ELSEWHERE.some(pattern => pattern.test(leading.rest))) return undefined
  const scripts = packageScriptCalls(leading.rest)
  if (!scripts) return undefined
  if (scripts.length && !packageScriptsStayIn(leading.directory, scripts, integration, depth)) return undefined
  return leading.directory
}

function leadingDirectory(command: string, start: string, roots: readonly string[]): { directory: string; rest: string } | undefined {
  let directory: string | undefined = start
  let rest = command
  for (let change = LEADING_DIRECTORY_CHANGE.exec(rest); change; change = LEADING_DIRECTORY_CHANGE.exec(rest)) {
    directory = changedDirectory(directory, unquoted(change[1]), roots)
    if (directory === undefined) return undefined
    rest = rest.slice(change[0].length)
  }
  return { directory, rest }
}

function unquoted(word: string): string {
  return /^(['"]).*\1$/s.test(word) ? word.slice(1, -1) : word
}

function changedDirectory(directory: string, target: string, roots: readonly string[]): string | undefined {
  if (target.startsWith('-')) return undefined
  if (!isAbsolute(target)) return normalizedDirectory(`${directory}/${target}`)
  for (const root of roots) {
    const local = relative(root, target)
    if (!local.startsWith('..') && !isAbsolute(local)) return normalizedDirectory(local.split(sep).join('/'))
  }
  return undefined
}

function normalizedDirectory(path: string): string | undefined {
  const segments = path.split('/').filter(segment => segment !== '' && segment !== '.')
  return segments.includes('..') ? undefined : segments.join('/')
}

function packageScriptCalls(command: string): string[] | undefined {
  const scripts: string[] = []
  for (const [, manager, argumentText] of command.matchAll(PACKAGE_MANAGER_CALL)) {
    const words = argumentText.trim().split(/\s+/)
    const separator = words.indexOf('--')
    if (words.slice(0, separator < 0 ? undefined : separator).some(word => WORKSPACE_OPTION.test(word))) return undefined
    const script = scriptName(manager, words)
    if (script === undefined) return undefined
    scripts.push(script)
  }
  return scripts
}

function scriptName(manager: string, words: readonly string[]): string | undefined {
  const [subcommand, name] = words
  if (subcommand === 'test' && manager !== 'bun') return 'test'
  if (manager === 'npm' && (subcommand === 't' || subcommand === 'tst')) return 'test'
  const isRun = subcommand === 'run' || (manager === 'npm' && subcommand === 'run-script')
  return isRun && name !== undefined && !name.startsWith('-') ? name : undefined
}

// A package manager runs a script, and npm its pre and post scripts too, in the directory of the package's manifest.
function packageScriptsStayIn(directory: string, scripts: readonly string[], integration: IntegrationWorktree, depth: number): boolean {
  const manifest = depth < MAX_PACKAGE_SCRIPT_DEPTH ? packageScripts(directory, integration) : undefined
  if (!manifest) return false
  const staysIn = (name: string) => {
    const body = manifest.get(name)
    return body === undefined || commandDirectory(body, directory, integration, depth + 1) === directory
  }
  return scripts.every(script => manifest.has(script) && [`pre${script}`, script, `post${script}`].every(staysIn))
}

function packageScripts(directory: string, integration: IntegrationWorktree): Map<string, string> | undefined {
  const manifestPath = directory ? `${directory}/package.json` : 'package.json'
  if (!integration.tracked.has(manifestPath)) return undefined
  const manifest = parseJsonIgnoringMalformed(execFileSync('git', ['cat-file', 'blob', `HEAD:${manifestPath}`], { cwd: integration.path, encoding: 'utf8', maxBuffer: MANIFEST_LIMIT_BYTES }))
  const scripts = isRecord(manifest) ? manifest.scripts : undefined
  if (!isRecord(scripts)) return undefined
  return new Map(Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

function parseJsonIgnoringMalformed(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function vitestRoots(output: string): string[] {
  return output.replace(ANSI_ESCAPE, '').split('\n').map(line => VITEST_ROOT_BANNER.exec(line)?.[1]).filter(root => root !== undefined)
}

// Every reader follows the whole output, since one check may run several runners.
function failureFrameLocations(output: string): string[] {
  const readers: FrameReader[] = [vitestFrames(), jestFrames(), nodeSpecFrames(), tapFrames(), pytestFrames()]
  const locations: string[] = []
  for (const line of output.replace(ANSI_ESCAPE, '').split('\n')) {
    for (const read of readers) {
      const location = read(line)
      if (location !== undefined) locations.push(location)
    }
  }
  return locations
}

function vitestFrames(): FrameReader {
  let isInFailureReport = false
  return line => {
    if (VITEST_TITLED_BANNER.test(line)) isInFailureReport = VITEST_FAILURE_BANNER.test(line)
    else if (VITEST_SUMMARY.test(line) || VITEST_CAPTURE_HEADER.test(line)) isInFailureReport = false
    else if (isInFailureReport) return VITEST_FRAME.exec(line)?.[1]
    return undefined
  }
}

// jest reports a file under a `FAIL` or `PASS` line, its console calls in `● Console` and each failure in `● <test>`,
// whose text it indents at least four spaces and ends with one run of frames. A test's own writes to stdout or stderr
// pass through between jest's reports, so whatever follows the frames' closing blank line is not the failure's.
function jestFrames(): FrameReader {
  let isInFailedFile = false
  let isInFailure = false
  let isInStack = false
  return line => {
    if (!line.trim()) {
      if (isInStack) isInFailure = isInStack = false
      return undefined
    }
    const section = JEST_SECTION.exec(line)
    if (indentation(line) === 0) {
      isInFailedFile = JEST_FAILED_FILE.test(line)
      isInFailure = isInStack = false
    } else if (section) {
      isInFailure = isInFailedFile && section[1] !== JEST_CONSOLE_SECTION
      isInStack = false
    } else if (indentation(line) < JEST_DETAIL_INDENTATION) {
      isInFailure = isInStack = false
    } else if (isInFailure) {
      const location = NODE_STYLE_FRAME.exec(line)?.[1]
      if (location !== undefined) isInStack = true
      return location
    }
    return undefined
  }
}

// The spec reporter repeats each failure below `✖ failing tests:` as `test at <file>`, `✖ <test>` and its indented error.
function nodeSpecFrames(): FrameReader {
  let isInFailingTests = false
  return line => {
    if (NODE_FAILING_TESTS.test(line)) isInFailingTests = true
    else if (line.trim() && indentation(line) === 0 && !NODE_FAILING_TEST_LINE.test(line)) isInFailingTests = false
    else if (isInFailingTests) return NODE_STYLE_FRAME.exec(line)?.[1]
    return undefined
  }
}

// A TAP result's details are a YAML block indented below it; a test's own output is a `#` comment.
function tapFrames(): FrameReader {
  let failureIndentation: number | undefined
  let stackIndentation: number | undefined
  return line => {
    const failure = TAP_FAILURE.exec(line)
    if (failure) {
      failureIndentation = failure[1].length
      stackIndentation = undefined
      return undefined
    }
    if (failureIndentation === undefined || !line.trim()) return undefined
    if (indentation(line) <= failureIndentation) {
      failureIndentation = undefined
      stackIndentation = undefined
      return undefined
    }
    if (stackIndentation !== undefined && indentation(line) <= stackIndentation) stackIndentation = undefined
    const stack = TAP_STACK.exec(line)
    if (stack) stackIndentation = stack[1].length
    else if (stackIndentation !== undefined) return TAP_FRAME.exec(line)?.[1]
    return undefined
  }
}

function pytestFrames(): FrameReader {
  let isInFailureSection = false
  let captureWidth: number | undefined
  return line => {
    const header = PYTEST_HEADER.exec(line)
    if (captureWidth !== undefined) {
      if (!header || line.length !== captureWidth || !endsPytestCapture(header[1], header[2])) return undefined
      captureWidth = undefined
    }
    if (header?.[1] === '=') isInFailureSection = PYTEST_FAILURE_SECTIONS.has(header[2])
    else if (header?.[1] === '-' && PYTEST_CAPTURE_TITLE.test(header[2])) captureWidth = line.length
    else if (PYTEST_COUNTS.test(line)) isInFailureSection = false
    else if (isInFailureSection) return PYTEST_LOCATION.exec(line)?.[1]
    return undefined
  }
}

function endsPytestCapture(fill: string, title: string): boolean {
  if (fill === '=') return PYTEST_REPORT_SECTIONS.has(title) || PYTEST_COUNTS.test(title)
  if (fill === '_') return PYTEST_TEST_TITLE.test(title)
  return PYTEST_CAPTURE_TITLE.test(title)
}

function indentation(line: string): number {
  return line.length - line.trimStart().length
}

function trackedFileMeant(location: string, integration: IntegrationWorktree, directory: string | undefined): string | undefined {
  const path = worktreePath(location, integration.roots, directory)
  if (path === undefined || !integration.tracked.has(path)) return undefined
  return isAbsolute(location) || isOnlyFileEndingWith(location, path, integration.tracked) ? path : undefined
}

function worktreePath(location: string, roots: readonly string[], directory: string | undefined): string | undefined {
  if (location.split('/').includes('..')) return undefined
  if (!isAbsolute(location) && directory === undefined) return undefined
  for (const root of roots) {
    const local = relative(root, resolve(root, directory ?? '', location))
    if (!local || local.startsWith('..') || isAbsolute(local)) continue
    const path = local.split(sep).join('/')
    return isGrantablePath(path) ? path : undefined
  }
  return undefined
}

function isOnlyFileEndingWith(location: string, path: string, tracked: ReadonlySet<string>): boolean {
  const printed = location.split('/').filter(segment => segment !== '' && segment !== '.').join('/')
  for (const file of tracked) {
    if (file !== path && (file === printed || file.endsWith(`/${printed}`))) return false
  }
  return true
}

function isGrantablePath(path: string): boolean {
  return safeRelativePath(path) && !path.split('/').some(segment => NEVER_GRANTED_SEGMENTS.has(segment.toLowerCase()))
}

function trackedRegularFiles(worktree: string): Set<string> {
  const listing = execFileSync('git', ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], { cwd: worktree, encoding: 'utf8', maxBuffer: TREE_LISTING_LIMIT_BYTES })
  const files = new Set<string>()
  for (const entry of listing.split('\0')) {
    const tab = entry.indexOf('\t')
    if (tab >= 0 && REGULAR_FILE_MODES.has(entry.slice(0, entry.indexOf(' ')))) files.add(entry.slice(tab + 1))
  }
  return files
}
