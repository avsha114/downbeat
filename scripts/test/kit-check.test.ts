import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const ALPHA = 'mods/tests/alpha.test.ts'
const BETA = 'mods/tests/beta.test.tsx'
const GAMMA = 'mods/tests/gamma.test.ts'
const BACKTRACK = 'a long line built to make a pattern backtrack > '
const TIMED_OUT = 'Error: timed out after 5000 ms'
/** What the mod tests' timing kit starts the message of an assertion on elapsed time with, read from the kit itself. */
const ELAPSED_TIME = /^export const ELAPSED_TIME = '([^']+)'$/m.exec(readFileSync(join(PLUGIN, 'mods', 'tests', 'kit', 'timing.ts'), 'utf8'))?.[1] ?? 'mods/tests/kit/timing.ts exports no ELAPSED_TIME'
const LEFT_IN_TEMP = 'left-by-another-program'
const SHELLS = ['/bin/sh', '/bin/dash'].filter(shell => existsSync(shell))

interface KitResponse {
  readonly output: string
  readonly status: number
}

interface FileRun {
  readonly path: string
  readonly passed?: number
  readonly failures?: ReadonlyArray<{ readonly title: string; readonly error: string }>
}

const temporaryRoots: string[] = []
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A real temporary folder whose path holds a space, as a checkout's path may. */
function temporary(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `${prefix} `)))
  temporaryRoots.push(root)
  return root
}

function writeExecutable(path: string, script: string): void {
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
}

function fileBlock({ path, passed = 0, failures = [] }: FileRun): string {
  const passes = Array.from({ length: passed }, (_, index) => `(pass) passes number ${index} [1.5ms]\n`).join('')
  const fails = failures.map(({ title, error }) => `(fail) ${title} [5003.1ms]\n  ${error}\n  \n`).join('')
  return `${path}:\n${passes}${fails}\n`
}

function summary(passed: number, failed: number): string {
  return ` ${passed} pass\n ${failed} fail\nRan ${passed + failed} tests across 1 files. [12.5s]\n`
}

/** A kit log in the shape Claude Code writes, its summary counted from the file blocks. */
function kitLog(...files: readonly FileRun[]): string {
  const passed = files.reduce((total, file) => total + (file.passed ?? 0), 0)
  const failed = files.reduce((total, file) => total + (file.failures?.length ?? 0), 0)
  return `${files.map(fileBlock).join('')}${summary(passed, failed)}`
}

function greenRun(...files: readonly FileRun[]): KitResponse {
  return { output: kitLog(...files), status: 0 }
}

function redRun(...files: readonly FileRun[]): KitResponse {
  return { output: kitLog(...files), status: 1 }
}

const wallClockFailure = (title: string) => ({ title, error: TIMED_OUT })
const logicFailure = (title: string) => ({ title, error: 'AssertionError: expect(received).toBe()' })

/** A plugin holding the script and test-dir.sh, a stub `claude` replaying `responses` in order, and a private TMPDIR. */
function sandbox(responses: readonly KitResponse[]) {
  const root = temporary('downbeat-kit-check')
  const plugin = join(root, 'plugin', 'downbeat')
  const stub = join(root, 'stub')
  const bin = join(root, 'bin')
  const temp = join(root, 'temp')
  const home = join(root, 'home')
  const configuration = join(root, 'configuration')
  const elsewhere = join(root, 'elsewhere')
  for (const folder of [join(plugin, 'mods', 'tests'), join(plugin, 'mods', 'lib'), stub, bin, temp, home, configuration, elsewhere]) mkdirSync(folder, { recursive: true })
  copyFileSync(join(PLUGIN, 'mods', 'kit-check.sh'), join(plugin, 'mods', 'kit-check.sh'))
  copyFileSync(join(PLUGIN, 'mods', 'test-dir.sh'), join(plugin, 'mods', 'test-dir.sh'))
  writeFileSync(join(plugin, 'mods', 'lib', 'module.ts'), 'export const value = 1\n')
  for (const file of [ALPHA, BETA, GAMMA]) writeFileSync(join(plugin, file), 'test file\n')
  responses.forEach(({ output, status }, index) => {
    writeFileSync(join(stub, `response-${index + 1}.out`), output)
    writeFileSync(join(stub, `response-${index + 1}.status`), String(status))
  })
  writeFileSync(join(stub, 'count'), '0\n')
  writeFileSync(join(temp, LEFT_IN_TEMP), '')
  writeExecutable(join(bin, 'claude'), [
    'stub=$KIT_STUB_DIR',
    'count=$(($(cat "$stub/count") + 1))',
    'printf \'%s\\n\' "$count" >"$stub/count"',
    'printf \'%s\\n\' "$1 $2" >"$stub/call-$count.arguments"',
    '(cd "$3" && find . -name \'*.test.ts*\' | sort) >"$stub/call-$count.files"',
    'if [ ! -f "$stub/response-$count.out" ]; then exit 99; fi',
    'cat "$stub/response-$count.out"',
    'exit "$(cat "$stub/response-$count.status")"',
  ].join('\n'))
  const environment = {
    PATH: `${bin}:/usr/bin:/bin`,
    TMPDIR: temp,
    HOME: home,
    CLAUDE_CONFIG_DIR: configuration,
    KIT_STUB_DIR: stub,
  }
  const callCount = () => Number(readFileSync(join(stub, 'count'), 'utf8').trim())
  const filesOfCall = (call: number) => readFileSync(join(stub, `call-${call}.files`), 'utf8').trim().split('\n').map(line => line.replace(/^\.\//, ''))
  const argumentsOfCall = (call: number) => readFileSync(join(stub, `call-${call}.arguments`), 'utf8').trim()
  const tempContents = () => readdirSync(temp)
  return { plugin, stub, bin, elsewhere, environment, callCount, filesOfCall, argumentsOfCall, tempContents }
}

type Sandbox = ReturnType<typeof sandbox>

/** Runs the script from an unrelated folder and asserts it left nothing of its own in TMPDIR. */
function runIn(box: Sandbox, environment: NodeJS.ProcessEnv = box.environment) {
  const result = spawnSync('sh', [join(box.plugin, 'mods', 'kit-check.sh')], { cwd: box.elsewhere, env: environment, encoding: 'utf8', timeout: 60_000 })
  expect(result.error).toBeUndefined()
  expect(box.tempContents()).toEqual([LEFT_IN_TEMP])
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

function run(responses: readonly KitResponse[]) {
  const box = sandbox(responses)
  return { box, ...runIn(box) }
}

describe('a whole kit run with no failed test', () => {
  it('is green, printing the end of the log, after one call on a copy of the plugin', () => {
    const { box, status, output } = run([greenRun({ path: ALPHA, passed: 2 }, { path: BETA, passed: 3 })])
    expect(status).toBe(0)
    expect(output).toContain(' 5 pass\n 0 fail\nRan 5 tests')
    expect(box.callCount()).toBe(1)
    expect(box.argumentsOfCall(1)).toBe('plugin test')
    expect(box.filesOfCall(1)).toEqual([ALPHA, BETA, GAMMA])
  })

  it('prints only the last 30 lines of the log', () => {
    const { status, output } = run([greenRun({ path: ALPHA, passed: 40 })])
    expect(status).toBe(0)
    expect(output).toContain('passes number 39')
    expect(output).toContain('passes number 14 ')
    expect(output).not.toContain('passes number 13 ')
  })

  it('is refused when no test passed', () => {
    const { box, status, output } = run([greenRun({ path: ALPHA })])
    expect(status).toBe(1)
    expect(output).toContain('kit red: the kit ran no tests')
    expect(box.callCount()).toBe(1)
  })

  it('is refused when the summary reports a failure the exit status does not', () => {
    const { box, status } = run([{ output: `${ALPHA}:\n(fail) ${BACKTRACK}slow [9ms]\n  x\n\n${summary(1, 1)}`, status: 0 }])
    expect(status).toBe(1)
    expect(box.callCount()).toBe(1)
  })

  it('is refused when the summary counts more passes than the Ran line counts tests', () => {
    const { status } = run([{ output: `${ALPHA}:\n(pass) a [1ms]\n\n 5 pass\n 0 fail\nRan 1 tests across 1 files. [1.0s]\n`, status: 0 }])
    expect(status).toBe(1)
  })
})

describe('a whole run whose failures are all wall-clock tests', () => {
  it.each([
    ['a timeout with the Error prefix', 'slow press', TIMED_OUT],
    ['a timeout with no prefix', 'slow press', 'timed out after 750 ms'],
    ['a title under the backtrack group, whatever its error', `${BACKTRACK}takes at most twice the time`, 'AssertionError: 66.3 ms, then 222.3 ms'],
    ['an assertion on elapsed time', 'signs the larger run', `AssertionError: ${ELAPSED_TIME}: 126 columns`],
    ['an assertion on elapsed time under another error name', 'signs the larger run', `Error: ${ELAPSED_TIME}: 126 columns`],
    ['an assertion on elapsed time with no error name', 'signs the larger run', `${ELAPSED_TIME}: 126 columns`],
  ])('passes when the file then passes alone: %s', (_shape, title, error) => {
    const { box, status, output } = run([
      redRun({ path: ALPHA, passed: 1, failures: [{ title, error }] }, { path: BETA, passed: 2 }),
      greenRun({ path: ALPHA, passed: 2 }),
    ])
    expect(status).toBe(0)
    expect(output).toContain(`${ALPHA}:\n  (fail) ${title} [5003.1ms]\n    ${error}\n`)
    expect(output).toContain(`kit green after load: 1 wall-clock failure(s) in ${ALPHA} passed alone`)
    expect(box.callCount()).toBe(2)
    expect(box.filesOfCall(1)).toEqual([ALPHA, BETA, GAMMA])
    expect(box.filesOfCall(2)).toEqual([ALPHA])
  })

  it('reads a duration written with a space as it reads one without', () => {
    const output = `${ALPHA}:\n(fail) slow [5003 ms]\n  ${TIMED_OUT}\n\n${summary(0, 1)}`
    const { status } = run([{ output, status: 1 }, greenRun({ path: ALPHA, passed: 1 })])
    expect(status).toBe(0)
  })

  it('runs each red file alone in a fresh copy, in sequence, and names both', () => {
    const { box, status, output } = run([
      redRun({ path: ALPHA, failures: [wallClockFailure('slow one')] }, { path: BETA, passed: 1, failures: [wallClockFailure('slow two'), wallClockFailure('slow three')] }),
      greenRun({ path: ALPHA, passed: 1 }),
      greenRun({ path: BETA, passed: 3 }),
    ])
    expect(status).toBe(0)
    expect(box.filesOfCall(2)).toEqual([ALPHA])
    expect(box.filesOfCall(3)).toEqual([BETA])
    for (const title of ['slow one', 'slow two', 'slow three']) expect(output).toContain(`(fail) ${title}`)
    expect(output).toContain(`kit green after load: 3 wall-clock failure(s) in ${ALPHA}, ${BETA} passed alone`)
  })

  it('names a test that failed only in an alone attempt, and passes on the third attempt', () => {
    const whole = redRun({ path: ALPHA, passed: 1, failures: [wallClockFailure('slow beside others')] })
    const { box, status, output } = run([
      whole,
      redRun({ path: ALPHA, passed: 1, failures: [wallClockFailure('slow on attempt one')] }),
      redRun({ path: ALPHA, passed: 1, failures: [wallClockFailure('slow on attempt two')] }),
      greenRun({ path: ALPHA, passed: 2 }),
    ])
    expect(status).toBe(0)
    expect(box.callCount()).toBe(4)
    for (const title of ['slow beside others', 'slow on attempt one', 'slow on attempt two']) expect(output).toContain(`(fail) ${title}`)
  })

  it('is red when a file fails all three attempts, and runs no later file', () => {
    const whole = redRun({ path: ALPHA, failures: [wallClockFailure('slow')] }, { path: BETA, failures: [wallClockFailure('also slow')] })
    const alone = redRun({ path: ALPHA, failures: [wallClockFailure('slow')] })
    const { box, status, output } = run([whole, alone, alone, alone, greenRun({ path: BETA, passed: 1 })])
    expect(status).toBe(1)
    expect(box.callCount()).toBe(4)
    expect(output).toContain(`kit red: ${ALPHA} failed alone on all 3 attempts`)
    expect(output).toContain('(fail) also slow')
  })

  it('is red when the alone run reports fewer tests than the whole run did', () => {
    const { box, status, output } = run([
      redRun({ path: ALPHA, passed: 2, failures: [wallClockFailure('slow')] }),
      greenRun({ path: ALPHA, passed: 2 }),
    ])
    expect(status).toBe(1)
    expect(output).toContain('2 test(s) passed where the whole run reported 3')
    expect(box.callCount()).toBe(2)
  })

  it.each<[string, KitResponse]>([
    ['a logic failure', redRun({ path: ALPHA, failures: [logicFailure('wrong')] })],
    ['a file that did not load', { output: `${ALPHA}:\n(fail) the file did not load\n  gone\n\n${summary(0, 1)}`, status: 1 }],
    ['a kit crash', { output: 'crashed\n', status: 2 }],
    ['a truncated log', { output: `${ALPHA}:\n(pass) a [1ms]\n`, status: 1 }],
  ])('stops with no further attempt on %s in an alone run', (_name, alone) => {
    const { box, status } = run([redRun({ path: ALPHA, failures: [wallClockFailure('slow')] }), alone])
    expect(status).toBe(1)
    expect(box.callCount()).toBe(2)
  })

  it.each<[string, KitResponse, string]>([
    ['kit exit 1 under a clean summary and the expected test count', redRun({ path: ALPHA, passed: 1 }), 'the kit exited 1 with 0 failure(s)'],
    ['kit exit 0 under a summary with a failure and the expected test count', greenRun({ path: ALPHA, passed: 1, failures: [wallClockFailure('slow only alone')] }), 'the kit exited 0 with 1 failure(s)'],
    ['more tests passing than the whole run reported', greenRun({ path: ALPHA, passed: 2 }), '2 test(s) passed where the whole run reported 1'],
    ['a log cut after the pass count, on kit exit 0', { output: `${ALPHA}:\n(pass) slow [1ms]\n\n 1 pass\n`, status: 0 }, 'its log has no readable summary'],
    ['a log cut before the Ran line, on kit exit 0', { output: `${ALPHA}:\n(pass) slow [1ms]\n\n 1 pass\n 0 fail\n`, status: 0 }, 'its log has no readable summary'],
    ['a failure line above a clean summary, on kit exit 0', { output: `${ALPHA}:\n(fail) slow [5003.1ms]\n  ${TIMED_OUT}\n\n 1 pass\n 0 fail\nRan 1 tests across 1 files. [1.0s]\n`, status: 0 }, 'its log has no readable summary'],
  ])('does not count an alone run as passed on %s', (_name, alone, reason) => {
    const { box, status, output } = run([redRun({ path: ALPHA, failures: [wallClockFailure('slow')] }), alone])
    expect(status).toBe(1)
    expect(output).toContain(`kit red: ${ALPHA} alone: ${reason}`)
    expect(output).not.toContain('kit green after load')
    expect(box.callCount()).toBe(2)
  })

  it('is red when a heading names a file the copy does not hold, with no alone run', () => {
    const { box, status, output } = run([redRun({ path: 'mods/tests/missing.test.ts', failures: [wallClockFailure('slow')] })])
    expect(status).toBe(1)
    expect(output).toContain('mods/tests/missing.test.ts, which the copy cannot run alone')
    expect(box.callCount()).toBe(1)
  })
})

describe('a whole run that cannot be judged on load', () => {
  it('is red with no alone run on a logic failure beside a wall-clock one, and names both', () => {
    const { box, status, output } = run([
      redRun({ path: ALPHA, failures: [wallClockFailure('slow')] }, { path: BETA, failures: [logicFailure('wrong')] }),
      greenRun({ path: ALPHA, passed: 1 }),
    ])
    expect(status).toBe(1)
    expect(box.callCount()).toBe(1)
    expect(output).toContain('(fail) slow')
    expect(output).toContain('(fail) wrong')
    expect(output).toContain('kit red: 1 failure(s) are not wall-clock tests')
  })

  it.each([
    ['with an ordinary error', 'Unexpected end of file (line 2, column 22)'],
    ['even when its error reads as a timeout', TIMED_OUT],
  ])('is red with no alone run on a file that did not load, %s', (_name, error) => {
    const { box, status, output } = run([
      { output: `${ALPHA}:\n(fail) the file did not load\n  ${error}\n\n${summary(0, 1)}`, status: 1 },
      greenRun({ path: ALPHA, passed: 1 }),
    ])
    expect(status).toBe(1)
    expect(box.callCount()).toBe(1)
    expect(output).toContain(`${ALPHA}:\n  (fail) the file did not load\n`)
  })

  it('is red with no alone run on a timeout message with more on the line', () => {
    const { box, status } = run([redRun({ path: ALPHA, failures: [{ title: 'wrong', error: `${TIMED_OUT} waiting for the fixture` }] })])
    expect(status).toBe(1)
    expect(box.callCount()).toBe(1)
  })

  it.each([
    ['later on its first error line', `AssertionError: the rows, their ${ELAPSED_TIME}: 12 ms`],
    ['with no colon after them', `AssertionError: ${ELAPSED_TIME} of 12 ms`],
    ['in its title alone', 'AssertionError: expect(received).toBe()'],
  ])('is red with no alone run on a failure holding the words of an assertion on elapsed time %s', (_name, error) => {
    const { box, status, output } = run([redRun({ path: ALPHA, failures: [{ title: `${ELAPSED_TIME}: wrong`, error }] })])
    expect(status).toBe(1)
    expect(box.callCount()).toBe(1)
    expect(output).toContain('kit red: 1 failure(s) are not wall-clock tests')
  })

  it('is red with no alone run on a failure with no error line', () => {
    const { box, status } = run([{ output: `${ALPHA}:\n(fail) wrong [1ms]\n(pass) right [1ms]\n\n${summary(1, 1)}`, status: 1 }])
    expect(status).toBe(1)
    expect(box.callCount()).toBe(1)
  })

  it('is red on a kit exit other than 0 or 1, whatever the log says', () => {
    const { box, status, output } = run([{ output: kitLog({ path: ALPHA, passed: 1 }), status: 2 }])
    expect(status).toBe(1)
    expect(output).toContain('kit red: the kit exited 2')
    expect(box.callCount()).toBe(1)
  })

  it.each([
    ['with no summary at all', `${ALPHA}:\n(pass) a [1ms]\n`],
    ['with its summary cut before the Ran line', `${ALPHA}:\n(pass) a [1ms]\n\n 1 pass\n 0 fail\n`],
    ['with its summary above the last test', `${ALPHA}:\n(pass) a [1ms]\n\n 1 pass\n 0 fail\nRan 1 tests across 1 files. [1.0s]\n${BETA}:\n(pass) b [1ms]\n`],
    ['with nothing in it', ''],
  ])('is red on a log %s, even on exit 0', (_name, output) => {
    for (const kitStatus of [0, 1]) {
      const result = run([{ output, status: kitStatus }])
      expect(result.status).toBe(1)
      expect(result.output).toContain('kit red: the log has no readable summary')
      expect(result.box.callCount()).toBe(1)
    }
  })

  it('is red when the failures in the log differ from the summary', () => {
    const { box, status, output } = run([{ output: `${fileBlock({ path: ALPHA, failures: [wallClockFailure('slow')] })}${summary(0, 2)}`, status: 1 }])
    expect(status).toBe(1)
    expect(output).toContain('kit red: the log shows 1 failure(s), its summary 2')
    expect(box.callCount()).toBe(1)
  })

  it('is red when a clean summary follows a failure line', () => {
    const { status } = run([{ output: `${fileBlock({ path: ALPHA, passed: 1, failures: [wallClockFailure('slow')] })}${summary(2, 0)}`, status: 0 }])
    expect(status).toBe(1)
  })

  it('is red and names the test on a failure outside any file heading', () => {
    const { box, status, output } = run([{ output: `(fail) ${BACKTRACK}homeless [5ms]\n  ${TIMED_OUT}\n\n${summary(0, 1)}`, status: 1 }])
    expect(status).toBe(1)
    expect(output).toContain(`(fail) ${BACKTRACK}homeless`)
    expect(box.callCount()).toBe(1)
  })

  it('is red when the kit exits 1 and the log shows no failure', () => {
    const { box, status, output } = run([{ output: kitLog({ path: ALPHA, passed: 1 }), status: 1 }])
    expect(status).toBe(1)
    expect(output).toContain('kit red: the kit exited 1 with no failed test')
    expect(box.callCount()).toBe(1)
  })
})

describe('the environment around the kit', () => {
  it('exits 75 when claude is not on PATH, making no copy', () => {
    const box = sandbox([])
    const { status, output } = runIn(box, { ...box.environment, PATH: '/usr/bin:/bin' })
    expect(status).toBe(75)
    expect(output).toContain('claude is not on PATH')
    expect(box.callCount()).toBe(0)
  })

  it('exits 1 and does not call the kit when no copy can be made', () => {
    const box = sandbox([greenRun({ path: ALPHA, passed: 1 })])
    writeFileSync(join(box.plugin, 'mods', 'test-dir.sh'), 'exit 3\n')
    const { status, output } = runIn(box)
    expect(status).toBe(1)
    expect(output).toContain('kit red: could not copy')
    expect(box.callCount()).toBe(0)
  })

  it('keeps nothing in the plugin the kit ran from', () => {
    const { box, status } = run([greenRun({ path: ALPHA, passed: 1 })])
    expect(status).toBe(0)
    expect(readdirSync(join(box.plugin, 'mods')).sort()).toEqual(['kit-check.sh', 'lib', 'test-dir.sh', 'tests'])
    expect(readdirSync(join(box.plugin, 'mods', 'tests')).sort()).toEqual(['alpha.test.ts', 'beta.test.tsx', 'gamma.test.ts'])
  })

  it.each([
    ['SIGTERM', 143],
    ['SIGINT', 130],
    ['SIGHUP', 129],
  ] as const)('on %s removes its copy and log and stops the running kit', async (signal, expectedStatus) => {
    const box = sandbox([])
    const startedMarker = join(box.stub, 'started')
    const pidFile = join(box.stub, 'kit.pid')
    writeExecutable(join(box.bin, 'claude'), `printf '%s\\n' "$$" >"${pidFile}"\n: >"${startedMarker}"\nexec sleep 30`)
    const script = spawn('sh', [join(box.plugin, 'mods', 'kit-check.sh')], { cwd: box.elsewhere, env: box.environment, stdio: 'ignore' })
    const exit = new Promise<number | null>(settle => script.on('close', settle))
    await waitUntil(() => existsSync(startedMarker))
    expect(box.tempContents()).toHaveLength(2)
    script.kill(signal)
    expect(await exit).toBe(expectedStatus)
    expect(box.tempContents()).toEqual([LEFT_IN_TEMP])
    const kitPid = Number(readFileSync(pidFile, 'utf8').trim())
    await waitUntil(() => !isRunning(kitPid))
  })
})

describe.each(SHELLS)('interrupted under %s', shell => {
  it.each([
    ['SIGQUIT', 131],
    ['SIGALRM', 142],
    ['SIGUSR1', 1],
    ['SIGUSR2', 1],
    ['SIGVTALRM', 1],
    ['SIGXCPU', 1],
  ] as const)('on %s removes its copy and log and stops the running kit', async (signal, expectedStatus) => {
    const { box, script, exit, marker } = startWithKitStoppingIn(shell, 0)
    await waitUntil(() => existsSync(marker('kit.pid')))
    script.kill(signal)
    const exitStatus = await exit
    expect(box.tempContents()).toEqual([LEFT_IN_TEMP])
    expect(exitStatus).toBe(expectedStatus)
    expect(existsSync(marker('term-received'))).toBe(true)
    expect(isRunning(Number(readFileSync(marker('kit.pid'), 'utf8').trim()))).toBe(false)
  })

  it.each([
    ['SIGTERM', 'SIGTERM', 143],
    ['SIGQUIT', 'SIGUSR1', 131],
    ['SIGUSR1', 'SIGUSR2', 1],
    ['SIGUSR2', 'SIGALRM', 1],
    ['SIGALRM', 'SIGVTALRM', 142],
    ['SIGVTALRM', 'SIGXCPU', 1],
    ['SIGXCPU', 'SIGQUIT', 1],
  ] as const)('removes its copy and log when %s is followed by %s while the kit is still dying', async (firstSignal, secondSignal, expectedStatus) => {
    const { box, script, exit, marker } = startWithKitStoppingIn(shell, 2)
    await waitUntil(() => existsSync(marker('kit.pid')))
    script.kill(firstSignal)
    await waitUntil(() => existsSync(marker('term-received')))
    await new Promise(settle => setTimeout(settle, 500))
    script.kill(secondSignal)
    const exitStatus = await exit
    expect(box.tempContents()).toEqual([LEFT_IN_TEMP])
    expect(exitStatus).toBe(expectedStatus)
    expect(existsSync(marker('stopped'))).toBe(true)
    expect(isRunning(Number(readFileSync(marker('kit.pid'), 'utf8').trim()))).toBe(false)
  })

  it('removes its copy and log when the reader of its output has gone', async () => {
    const box = sandbox([greenRun({ path: ALPHA, passed: 40 })])
    writeExecutable(join(box.bin, 'claude'), [
      'stub=$KIT_STUB_DIR',
      'until [ -f "$stub/reader-gone" ]; do sleep 0.05; done',
      'cat "$stub/response-1.out"',
    ].join('\n'))
    const script = spawn(shell, [join(box.plugin, 'mods', 'kit-check.sh')], { cwd: box.elsewhere, env: box.environment, stdio: ['ignore', 'pipe', 'ignore'] })
    const exit = new Promise<number | null>(settle => script.on('close', settle))
    script.stdout.on('close', () => writeFileSync(join(box.stub, 'reader-gone'), ''))
    script.stdout.destroy()
    const exitStatus = await exit
    expect(box.tempContents()).toEqual([LEFT_IN_TEMP])
    expect(exitStatus).toBe(141)
  })
})

/** Starts the script under `shell` with a stub kit that runs until sent TERM, then takes `secondsToStop` to exit. */
function startWithKitStoppingIn(shell: string, secondsToStop: number) {
  const box = sandbox([])
  writeExecutable(join(box.bin, 'claude'), [
    'stub=$KIT_STUB_DIR',
    'sleep 30 &',
    'sleeper=$!',
    `stop_slowly() { : >"$stub/term-received"; kill "$sleeper"; sleep ${secondsToStop}; : >"$stub/stopped"; exit 143; }`,
    'trap stop_slowly TERM',
    'printf \'%s\\n\' "$$" >"$stub/kit.pid"',
    'wait "$sleeper"',
  ].join('\n'))
  const script = spawn(shell, [join(box.plugin, 'mods', 'kit-check.sh')], { cwd: box.elsewhere, env: box.environment, stdio: 'ignore' })
  const exit = new Promise<number | null>(settle => script.on('close', settle))
  return { box, script, exit, marker: (name: string) => join(box.stub, name) }
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met within 15 s')
    await new Promise(settle => setTimeout(settle, 25))
  }
}

function isRunning(processId: number): boolean {
  return spawnSync('kill', ['-0', String(processId)]).status === 0
}
