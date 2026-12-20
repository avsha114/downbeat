import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { prepare } from './runner.js'

const CHILD_PROCESS_TIMEOUT_MS = 60_000
const AGENT_SDK_DIRECTORY = '/node_modules/@anthropic-ai/claude-agent-sdk/'
const SDK_SESSION_MODULE = '/scripts/sdk-session.ts'
const TRANSPORT_MODULE = '/scripts/transport.ts'
const LOAD_TRACE_HOOK = `
  import { appendFileSync } from 'node:fs'
  import { registerHooks } from 'node:module'
  registerHooks({
    load(url, context, nextLoad) {
      appendFileSync(process.env.LOAD_TRACE_FILE, url + '\\n')
      return nextLoad(url, context)
    },
  })
`

const scriptsDirectory = dirname(fileURLToPath(import.meta.url))
const temporaryDirectories: string[] = []
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporaryDirectory(prefix: string): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temporaryDirectories.push(directory)
  return directory
}

function gitRepository(): string {
  const root = temporaryDirectory('downbeat-sdk-load-')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(fixturePlan()))
  git('add', '.'); git('commit', '-m', 'initial')
  return root
}

/** A prepared run no worker has touched, in its own repository. */
function preparedRun(): { root: string; runDir: string } {
  const root = gitRepository()
  return { root, runDir: prepare(join(root, 'plan.yaml'), root).runDir }
}

/** Runs a scripts entry point in a fresh process and returns the path of every module it loaded beside its output. */
function runTracingLoads(entry: string, args: readonly string[], options: { cwd: string; input?: string }) {
  const traceDirectory = temporaryDirectory('downbeat-sdk-load-trace-')
  const traceFile = join(traceDirectory, 'loaded-urls.txt')
  const profile = join(traceDirectory, 'profile')
  mkdirSync(profile)
  writeFileSync(traceFile, '')
  const child = spawnSync(process.execPath, [
    '--import', join(scriptsDirectory, 'node_modules/tsx/dist/loader.mjs'),
    '--import', `data:text/javascript,${encodeURIComponent(LOAD_TRACE_HOOK)}`,
    join(scriptsDirectory, entry), ...args,
  ], {
    cwd: options.cwd, encoding: 'utf8', input: options.input ?? '',
    env: { ...process.env, CLAUDE_CONFIG_DIR: profile, CLAUDE_CODE_SESSION_ID: '', LOAD_TRACE_FILE: traceFile },
  })
  const loaded = readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).map(url => new URL(url).pathname)
  return { status: child.status, stdout: child.stdout, stderr: child.stderr, loaded }
}

const sdkModules = (loaded: readonly string[]): string[] => loaded.filter(path => path.endsWith(SDK_SESSION_MODULE) || path.includes(AGENT_SDK_DIRECTORY))
const hasLoaded = (loaded: readonly string[], module: string): boolean => loaded.some(path => path.endsWith(module))

describe('the modules each entry point loads', () => {
  it('reads a run\'s status without loading the SDK session or the Agent SDK', () => {
    const { root, runDir } = preparedRun()
    const { status, stdout, stderr, loaded } = runTracingLoads('downbeat.ts', ['status', runDir], { cwd: root })
    expect(status, stderr).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ status: 'ready' })
    expect(hasLoaded(loaded, TRANSPORT_MODULE)).toBe(true)
    expect(sdkModules(loaded)).toEqual([])
  }, CHILD_PROCESS_TIMEOUT_MS)

  it.each([
    ['worker-supervisor.ts', 'Expected worker role, profile and request path'],
    ['worker-mcp.ts', 'Expected worker role and profile directory'],
  ])('starts %s without loading the SDK session or the Agent SDK', (entry, missingArguments) => {
    const { status, stderr, loaded } = runTracingLoads(entry, [], { cwd: temporaryDirectory('downbeat-sdk-load-cwd-') })
    expect(status).not.toBe(0)
    expect(stderr).toContain(missingArguments)
    expect(hasLoaded(loaded, TRANSPORT_MODULE)).toBe(true)
    expect(sdkModules(loaded)).toEqual([])
  }, CHILD_PROCESS_TIMEOUT_MS)

  it('loads the SDK session and the Agent SDK for review-run, which reports the invalid request', () => {
    const { status, stderr, loaded } = runTracingLoads('downbeat.ts', ['review-run'], { cwd: gitRepository(), input: '{}' })
    expect(status).toBe(1)
    expect(stderr).toContain('downbeat: Invalid review request')
    expect(hasLoaded(loaded, SDK_SESSION_MODULE)).toBe(true)
    expect(loaded.some(path => path.includes(AGENT_SDK_DIRECTORY))).toBe(true)
  }, CHILD_PROCESS_TIMEOUT_MS)

  it('still answers review-scope through the module it loads on demand', () => {
    const root = gitRepository()
    writeFileSync(join(root, 'value.txt'), '1\n')
    const { status, stdout, stderr } = runTracingLoads('downbeat.ts', ['review-scope', '--base', 'HEAD'], { cwd: root })
    expect(status, stderr).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ files: ['value.txt'] })
  }, CHILD_PROCESS_TIMEOUT_MS)
})

describe('a command downbeat.ts does not know', () => {
  it('ends in the usage error and writes nothing to the run', () => {
    const { root, runDir } = preparedRun()
    const journal = readFileSync(join(runDir, 'run.json'))
    const { status, stdout, stderr } = runTracingLoads('downbeat.ts', ['no-such-command', runDir], { cwd: root })
    expect(status).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toMatch(/^downbeat: usage: downbeat\.ts roles \| /)
    expect(stderr).toContain('serial-run <run-dir>')
    expect(readFileSync(join(runDir, 'run.json')).equals(journal)).toBe(true)
    expect(existsSync(join(runDir, 'requests'))).toBe(false)
  }, CHILD_PROCESS_TIMEOUT_MS)
})
