import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { nativeTransport } from './native.js'
import { execute, prepare, reconcileRun } from './runner.js'
import { DispatchPending, INSTRUCTIONS_END } from './transport.js'
import { checkoutNotice, bindInstructions, scratchLine, WorkerConnection } from './worker-connection.js'
import { fingerprint, readRequest, type Request } from './workflow.js'
import { CHECKS_AT_COMPLETE } from './hand-in.js'
import { bindSupervisedWorker, readSupervisor, stopSupervisedWorker } from './worker-owner.js'

const claim = vi.hoisted(() => ({ beforeStart: undefined as ((path: string) => void) | undefined }))
vi.mock('./workflow.js', async importOriginal => {
  const workflow = await importOriginal<typeof import('./workflow.js')>()
  return { ...workflow, startWorker: (path: string) => { claim.beforeStart?.(path); return workflow.startWorker(path) } }
})

const lease = vi.hoisted(() => ({ beforeRename: undefined as ((path: string) => void) | undefined }))
vi.mock('./atomic-file.js', async importOriginal => {
  const atomic = await importOriginal<typeof import('./atomic-file.js')>()
  const writeAtomicFile: typeof atomic.writeAtomicFile = (dest, content, opts) =>
    atomic.writeAtomicFile(dest, content, dest.endsWith('.lease') ? { ...opts, beforeRename: () => lease.beforeRename?.(dest) } : opts)
  return { ...atomic, writeAtomicFile }
})

const plugin = resolve('..')
const STAGE_BRANCH = 'downbeat/demo-0123456789ab/stage-1'
const CONFIG_FILE = 'orchestrate-plan.config.json'
const TEST_CATALOG = 'test-mcp-catalog.json'
const FIXTURE_SERVER = resolve('fixtures/mcp-server.mjs')
const CLAIM_TRACES = ['.started', '.lease', '.mcp-fixture', '.ended']
const roots: string[] = []
// Worker setup finds the Claude Code install and the profiles it protects from HOME and PATH, so neither is the real one.
beforeEach(() => {
  const home = temporaryDirectory('downbeat-worker-connection-home-')
  vi.stubEnv('HOME', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
  vi.stubEnv('PATH', '/usr/bin:/bin')
  vi.stubEnv('CLAUDE_CODE_EXECPATH', undefined)
  vi.stubEnv('DOWNBEAT_CLAUDE_EXECUTABLE', undefined)
})
afterEach(() => {
  claim.beforeStart = undefined
  lease.beforeRename = undefined
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  roots.push(directory)
  return directory
}

/** A repository on main with one commit, a stage worktree on its own branch and a worktree at a detached HEAD. */
function repositoryWithWorktrees() {
  const root = temporaryDirectory('downbeat-worker-connection-')
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.com')
  writeFileSync(join(root, 'a.txt'), 'base\n')
  git('add', '.')
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
  const stage = join(root, '.worktrees', 'downbeat', 'demo-0123456789ab', 'stage-01-1')
  git('worktree', 'add', '-q', '-b', STAGE_BRANCH, stage)
  const detached = join(root, '.worktrees', 'detached')
  git('worktree', 'add', '-q', '--detach', detached)
  return { root, stage, detached, head: git('rev-parse', 'HEAD') }
}

describe('the checkout notice', () => {
  it('names the worktree and its checked-out branch, not the branch of the process directory', () => {
    const { stage } = repositoryWithWorktrees()
    const notice = checkoutNotice(stage)
    expect(notice).toMatch(/^YOUR CHECKOUT: /)
    expect(notice).toContain(`worktree ${stage}, branch ${STAGE_BRANCH}.`)
    expect(notice).toContain(`\`git -C ${stage}\``)
    expect(notice).toContain('describes the checkout the parent session started in, not this worktree')
    expect(notice).not.toContain('branch main')
  })

  it('names the commit of a worktree at a detached HEAD', () => {
    const { detached, head } = repositoryWithWorktrees()
    expect(checkoutNotice(detached)).toContain(`worktree ${detached}, branch none (detached HEAD at ${head.slice(0, 12)}).`)
  })

  it('says why the branch is unknown for a directory outside any repository or a missing path, without throwing', () => {
    const outside = temporaryDirectory('downbeat-not-a-repository-')
    for (const worktree of [outside, join(outside, 'missing')]) {
      const notice = checkoutNotice(worktree)
      expect(notice, worktree).toContain(`worktree ${worktree}, branch unknown (`)
      expect(/branch unknown \(([^)]*)\)/.exec(notice)?.[1].length ?? 0, worktree).toBeGreaterThan(0)
    }
  })
})

describe('binding a worker', () => {
  it('opens the instructions with the checkout notice and still ends them with the end marker', async () => {
    const { root, stage } = repositoryWithWorktrees()
    const dispatch = { role: 'implementer', model: 'opus', effort: 'low', worktree: stage, prompt: 'STAGE: 1. demo', mcp: [] }
    const id = createHash('sha256').update(JSON.stringify(dispatch)).digest('hex').slice(0, 32)
    mkdirSync(join(root, 'requests'))
    const path = join(root, 'requests', `${id}.json`)
    writeFileSync(path, JSON.stringify({ id, dispatch, beforeHash: fingerprint(stage), agentType: 'downbeat-worker-000000000000-implementer-v2' }))
    const worker = new WorkerConnection(plugin, temporaryDirectory('downbeat-worker-profile-'), 'implementer')
    try {
      const bound = await worker.bind(path)
      expect(bound.instructions.startsWith(`${checkoutNotice(stage)}\n\n`)).toBe(true)
      expect(bound.instructions.endsWith(`\n${INSTRUCTIONS_END}`)).toBe(true)
      expect(bound.instructions).toContain('STAGE: 1. demo')
    } finally { await worker.close() }
  })
})

/** A plugin root that links every entry of this plugin but its configuration, whose `mcp` block the test sets. */
function configuredPlugin() {
  const root = temporaryDirectory('downbeat-configured-plugin-')
  for (const entry of readdirSync(plugin)) if (entry !== CONFIG_FILE) symlinkSync(join(plugin, entry), join(root, entry))
  const shipped = JSON.parse(readFileSync(join(plugin, CONFIG_FILE), 'utf8'))
  const configure = (catalog: Record<string, McpServerConfig>, grantable = Object.keys(catalog)) => {
    writeFileSync(join(root, TEST_CATALOG), JSON.stringify(catalog))
    writeFileSync(join(root, CONFIG_FILE), JSON.stringify({ ...shipped, mcp: { catalog: TEST_CATALOG, grantable } }))
  }
  return { root, configure }
}

/** A stdio entry for the fixture MCP server that first writes its process id to `marker`, so a start leaves a trace. */
function markedServer(marker: string): McpServerConfig {
  const script = join(temporaryDirectory('downbeat-marked-server-'), 'server.mjs')
  writeFileSync(script, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, String(process.pid))\nawait import(${JSON.stringify(pathToFileURL(FIXTURE_SERVER).href)})\n`)
  return { type: 'stdio', command: process.execPath, args: [script], env: {} }
}

/** A prepared run whose first pass wrote one implementer request granting `mcp`, its entries taken from `catalog`. */
async function runWithRequest(mcp: string[], catalog: Record<string, McpServerConfig>) {
  const root = temporaryDirectory('downbeat-bind-run-')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  const plan = fixturePlan()
  plan.stages[0].implementer.mcp = mcp
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'fixture')
  const profile = join(root, 'profile')
  const { runDir } = prepare(join(root, 'plan.yaml'), root)
  await pass(runDir, profile, catalog)
  return { runDir, profile, path: unstartedRequest(runDir) }
}

function pass(runDir: string, profile: string, catalog: Record<string, McpServerConfig>) {
  return execute(runDir, { transport: nativeTransport(runDir, plugin, profile, catalog, 'workflow'), provision() {}, progress() {} })
}

function unstartedRequest(runDir: string): string {
  const directory = join(runDir, 'requests')
  const unstarted = readdirSync(directory).filter(name => name.endsWith('.json') && !existsSync(join(directory, `${name}.cancelled`))).map(name => join(directory, name)).filter(path => !existsSync(`${path}.started`))
  expect(unstarted).toHaveLength(1)
  return unstarted[0]
}

function claimTraces(path: string): string[] {
  return CLAIM_TRACES.filter(suffix => existsSync(`${path}${suffix}`))
}

async function refusal(bind: Promise<unknown>): Promise<string> {
  const error = await bind.then(() => undefined, (reason: unknown) => reason)
  if (!(error instanceof Error)) throw new Error('The bind was not refused')
  return error.message
}

async function bindAndClose(pluginRoot: string, profile: string, path: string) {
  const worker = new WorkerConnection(pluginRoot, profile, 'implementer')
  try { return await worker.bind(path) } finally { await worker.close() }
}

/**
 * A pass's dispatch of the request at `path` with `catalog`. It rewrites an unstarted request whose entries differ before
 * it returns; the promise settles once the dispatch waits for the worker.
 */
function dispatchAgain(task: { runDir: string; profile: string }, path: string, catalog: Record<string, McpServerConfig>): Promise<void> {
  return nativeTransport(task.runDir, plugin, task.profile, catalog, 'workflow').dispatch(readRequest(path).dispatch).then(
    () => { throw new Error('The dispatch found a completion') },
    (error: unknown) => { if (!(error instanceof DispatchPending)) throw error },
  )
}

describe('the SCRATCH line', () => {
  it.each(['workflow', 'serial'] as const)('sits between the checkout notice and the end marker of a %s request, naming its own directory', async engine => {
    const { root, stage } = repositoryWithWorktrees()
    const dispatch = { role: 'implementer', model: 'opus', effort: 'low', worktree: stage, prompt: 'STAGE: 1. demo', mcp: [] }
    const id = createHash('sha256').update(JSON.stringify(dispatch)).digest('hex').slice(0, 32)
    mkdirSync(join(root, 'requests'))
    const path = join(root, 'requests', `${id}.json`)
    writeFileSync(path, JSON.stringify({ id, dispatch, beforeHash: fingerprint(stage), agentType: 'downbeat-worker-000000000000-implementer-v2', engine }))
    const worker = new WorkerConnection(plugin, temporaryDirectory('downbeat-worker-profile-'), 'implementer')
    try {
      const { instructions } = await worker.bind(path)
      const notice = instructions.indexOf(checkoutNotice(stage))
      const scratch = instructions.indexOf(`\n\n${scratchLine(id)}\n\n`)
      expect(notice).toBe(0)
      expect(scratch).toBeGreaterThan(notice)
      expect(scratch).toBeLessThan(instructions.indexOf(INSTRUCTIONS_END))
    } finally { await worker.close() }
  })

  it('names the request directory inside the session scratchpad, never its root, and mktemp without a scratchpad', () => {
    const line = scratchLine('0123456789abcdef0123456789abcdef')
    expect(line).toMatch(/^SCRATCH: /)
    expect(line).toContain('downbeat-0123456789abcdef0123456789abcdef/ inside the session scratchpad your system prompt names')
    expect(line).toContain('creating that directory on first use')
    expect(line).toContain("never writing in the scratchpad's root")
    expect(line).toContain('If your system prompt names no scratchpad, use a directory from `mktemp -d`.')
  })
})

const CHECKS_AT_COMPLETE_TEXT = 'CHECKS AT COMPLETE: complete runs every CHECKS command on your tree before it saves your result. Do not run a CHECKS command only to see all of it pass. Before you call complete, run the tests you add or change and the tests your edits can break, and every CHECKS command that runs no tests (a type check, a lint, a validator); when those tests are all a CHECKS command selects, run that command. When complete returns an error whose first line contains NOTHING SAVED, nothing was saved and the request is still yours: that error is not a reason to stop. If a check failed, fix the cause and call complete again; when the failing test passes if you run it alone and nothing you changed explains the failure, call complete again without a change. Call complete with complete:false and the conflict only when the failure also happens at DIFF BASE or needs a file you do not own. After the third return the next failing result is saved and charged as a repair round.'

/** A prepared fixture run whose first pass, under `engine`, wrote the stage's implementer request. */
async function stageRunWithImplementerRequest(engine: 'workflow' | 'serial') {
  const root = temporaryDirectory('downbeat-hand-in-bind-')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(fixturePlan())); git('add', '.'); git('commit', '-m', 'fixture')
  const profile = join(root, 'profile')
  const { runDir } = prepare(join(root, 'plan.yaml'), root)
  const advance = () => execute(runDir, { transport: nativeTransport(runDir, plugin, profile, {}, engine), provision() {}, progress() {} })
  await advance()
  return { runDir, profile, advance, path: unstartedRequest(runDir) }
}

function expectChecksAtCompleteAfterScratch(instructions: string, request: Request) {
  const line = `\n\n${scratchLine(request.id)}\n\n${CHECKS_AT_COMPLETE_TEXT}\n\nINSTRUCTION SOURCE: `
  expect(instructions).toContain(line)
  expect(instructions.indexOf(CHECKS_AT_COMPLETE_TEXT)).toBe(instructions.lastIndexOf(CHECKS_AT_COMPLETE_TEXT))
}

describe('the CHECKS AT COMPLETE line', () => {
  it('is the constant bind adds', () => {
    expect(CHECKS_AT_COMPLETE).toBe(CHECKS_AT_COMPLETE_TEXT)
  })

  it.each(['workflow', 'serial'] as const)('follows the SCRATCH line of a %s stage implementer, before the worker prompt, and reaches no reviewer of the stage', async engine => {
    const task = await stageRunWithImplementerRequest(engine)
    const implementer = new WorkerConnection(plugin, task.profile, 'implementer')
    try {
      const { instructions, worktree } = await implementer.bind(task.path)
      expectChecksAtCompleteAfterScratch(instructions, readRequest(task.path))
      writeFileSync(join(worktree, 'value.txt'), '1\n')
      implementer.complete({ complete: true, summary: 'Created value.txt' })
    } finally { await implementer.close() }
    await task.advance()
    const reviewerPath = unstartedRequest(task.runDir)
    expect(readRequest(reviewerPath).dispatch.role).toBe('correctness')
    const reviewer = new WorkerConnection(plugin, task.profile, 'reviewer')
    try {
      const { instructions } = await reviewer.bind(reviewerPath)
      expect(instructions).toContain(`\n\n${scratchLine(readRequest(reviewerPath).id)}\n\n`)
      expect(instructions).not.toContain('CHECKS AT COMPLETE:')
    } finally { await reviewer.close() }
  }, 60_000)

  it.each(['workflow', 'serial'] as const)('reaches the instructions file a %s worker falls back to', async engine => {
    const task = await stageRunWithImplementerRequest(engine)
    const bound = await bindSupervisedWorker(plugin, task.profile, 'implementer', task.path) as { handle: string; instructions: string }
    const owner = readSupervisor(task.profile, 'implementer', bound.handle)
    try {
      expectChecksAtCompleteAfterScratch(bound.instructions, readRequest(task.path))
      const saved = readFileSync(`${task.path}.instructions.md`, 'utf8')
      expect(saved.endsWith(`\n\n${bound.instructions}`)).toBe(true)
      expectChecksAtCompleteAfterScratch(saved, readRequest(task.path))
    } finally { await stopSupervisedWorker(owner, { kind: 'test-cleanup' }) }
  }, 60_000)

  it('is missing from the bind of a request without controller scope', async () => {
    const { root, stage } = repositoryWithWorktrees()
    const dispatch = { role: 'implementer', model: 'opus', effort: 'low', worktree: stage, prompt: 'STAGE: 1. demo', mcp: [] }
    const id = createHash('sha256').update(JSON.stringify(dispatch)).digest('hex').slice(0, 32)
    mkdirSync(join(root, 'requests'))
    const path = join(root, 'requests', `${id}.json`)
    writeFileSync(path, JSON.stringify({ id, dispatch, beforeHash: fingerprint(stage), agentType: 'downbeat-worker-000000000000-implementer-v2', engine: 'workflow' }))
    const { instructions } = await bindAndClose(plugin, temporaryDirectory('downbeat-worker-profile-'), path)
    expect(instructions).toContain(`\n\n${scratchLine(id)}\n\n`)
    expect(instructions).not.toContain('CHECKS AT COMPLETE:')
  })

  it('is missing from the instructions of an integration gate implementer and of a reviewer with controller scope', () => {
    const { stage } = repositoryWithWorktrees()
    const controller = (scope: string) => ({ runDir: '/runs/r', stage: scope, planHash: 'a'.repeat(64), generation: 0, round: 1 })
    const request = (dispatch: Request['dispatch']): Request => ({ id: 'b'.repeat(32), dispatch, beforeHash: 'tree', agentType: 'downbeat-worker-000000000000-implementer-v2', engine: 'workflow' })
    const profile = temporaryDirectory('downbeat-worker-profile-')
    const integration = request({ role: 'implementer', model: 'opus', effort: 'high', worktree: stage, prompt: 'STAGE: _integration', mcp: [], controller: controller('_integration') })
    const reviewer = request({ role: 'correctness', model: 'opus', effort: 'high', worktree: stage, prompt: 'STAGE: 1. demo', mcp: [], controller: controller('1') })
    const handIn = request({ ...integration.dispatch, controller: controller('1') })
    for (const unchecked of [integration, reviewer]) expect(bindInstructions(plugin, profile, unchecked)).not.toContain('CHECKS AT COMPLETE:')
    expectChecksAtCompleteAfterScratch(bindInstructions(plugin, profile, handIn), handIn)
  })
})

describe('binding a request that grants an MCP server', () => {
  it('starts the configured server when the recorded entry matches it, and a call leaves the server receipt', async () => {
    const marker = join(temporaryDirectory('downbeat-markers-'), 'fixture')
    const entry = markedServer(marker)
    const { root, configure } = configuredPlugin()
    configure({ fixture: entry })
    const task = await runWithRequest(['fixture'], { fixture: entry })
    const worker = new WorkerConnection(root, task.profile, 'implementer')
    try {
      const bound = await worker.bind(task.path)
      expect(bound.processes).toEqual([{ server: 'fixture', pid: Number(readFileSync(marker, 'utf8')) }])
      await worker.call('fixture/identity', {})
      expect(existsSync(`${task.path}.mcp-fixture`)).toBe(true)
    } finally { await worker.close() }
  }, 60_000)

  it('refuses an entry that differs from the configured one before claiming the request or starting either server, naming the server and the recovery', async () => {
    const markers = temporaryDirectory('downbeat-markers-')
    const recorded = markedServer(join(markers, 'recorded'))
    const { root, configure } = configuredPlugin()
    configure({ fixture: markedServer(join(markers, 'configured')) })
    const task = await runWithRequest(['fixture'], { fixture: recorded })
    const message = await refusal(bindAndClose(root, task.profile, task.path))
    expect(message).toContain(`Request ${readRequest(task.path).id} was not started: the entry it records for MCP server fixture differs from this configuration's.`)
    expect(message).toContain(`\`downbeat.ts reconcile ${task.runDir} 1\``)
    expect(claimTraces(task.path)).toEqual([])
    expect(readdirSync(markers)).toEqual([])

    configure({ fixture: recorded })
    expect((await bindAndClose(root, task.profile, task.path)).processes).toHaveLength(1)
  }, 60_000)

  it('starts the entry a pass rewrote the request with after bind read it, which the started request records', async () => {
    const markers = temporaryDirectory('downbeat-markers-')
    const first = markedServer(join(markers, 'first'))
    const second = markedServer(join(markers, 'second'))
    const { root, configure } = configuredPlugin()
    configure({ fixture: first })
    const task = await runWithRequest(['fixture'], { fixture: first })
    const rewrite: { dispatched?: Promise<void> } = {}
    claim.beforeStart = path => {
      configure({ fixture: second })
      rewrite.dispatched = dispatchAgain(task, path, { fixture: second })
      expect(readRequest(path).catalog).toEqual({ fixture: second })
    }
    const bound = await bindAndClose(root, task.profile, task.path)
    await rewrite.dispatched
    expect(readRequest(task.path).catalog).toEqual({ fixture: second })
    expect(readdirSync(markers)).toEqual(['second'])
    expect(bound.processes).toEqual([{ server: 'fixture', pid: Number(readFileSync(join(markers, 'second'), 'utf8')) }])
    expect(existsSync(`${task.path}.started`)).toBe(true)
  }, 60_000)

  it('starts no server when the entry a pass rewrote the request with after bind read it no longer matches the configuration', async () => {
    const markers = temporaryDirectory('downbeat-markers-')
    const first = markedServer(join(markers, 'first'))
    const second = markedServer(join(markers, 'second'))
    const { root, configure } = configuredPlugin()
    configure({ fixture: first })
    const task = await runWithRequest(['fixture'], { fixture: first })
    const rewrite: { dispatched?: Promise<void> } = {}
    claim.beforeStart = path => {
      configure({ fixture: second })
      rewrite.dispatched = dispatchAgain(task, path, { fixture: second })
      configure({ fixture: markedServer(join(markers, 'third')) })
    }
    const message = await refusal(bindAndClose(root, task.profile, task.path))
    await rewrite.dispatched
    expect(message).toContain(`Request ${readRequest(task.path).id} was claimed but started no server: a pass rewrote its MCP entries while it was binding, and the entry it records for MCP server fixture differs from this configuration's.`)
    expect(message).toContain(`\`downbeat.ts reconcile ${task.runDir} 1\``)
    expect(readRequest(task.path).catalog).toEqual({ fixture: second })
    expect(claimTraces(task.path)).toEqual(['.started', '.lease', '.ended'])
    expect(readdirSync(markers)).toEqual([])
  }, 60_000)

  it('refuses a server this configuration no longer grants before claiming the request or starting it', async () => {
    const markers = temporaryDirectory('downbeat-markers-')
    const entry = markedServer(join(markers, 'fixture'))
    const { root, configure } = configuredPlugin()
    configure({ fixture: entry }, [])
    const task = await runWithRequest(['fixture'], { fixture: entry })
    const message = await refusal(bindAndClose(root, task.profile, task.path))
    expect(message).toContain(`MCP server fixture (request ${readRequest(task.path).id}) is not granted by this configuration`)
    expect(message).toContain(`\`downbeat.ts reconcile ${task.runDir} 1\``)
    expect(claimTraces(task.path)).toEqual([])
    expect(readdirSync(markers)).toEqual([])
  }, 60_000)

  it('refuses a changed http entry without connecting to either address', async () => {
    let requests = 0
    const server = createServer((_request, response) => { requests++; response.statusCode = 500; response.end() })
    await new Promise<void>(listening => server.listen(0, '127.0.0.1', listening))
    try {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('The http fixture has no port')
      const at = (route: string): McpServerConfig => ({ type: 'http', url: `http://127.0.0.1:${address.port}/${route}` })
      const { root, configure } = configuredPlugin()
      configure({ design: at('configured') })
      const task = await runWithRequest(['design'], { design: at('recorded') })
      expect(await refusal(bindAndClose(root, task.profile, task.path))).toContain('the entry it records for MCP server design differs')
      expect(claimTraces(task.path)).toEqual([])
      expect(requests).toBe(0)
    } finally { await new Promise(closed => server.close(closed)) }
  }, 60_000)

  it('recovers as the refusal says: after reconcile, the next pass records the configured entry and bind starts it', async () => {
    const markers = temporaryDirectory('downbeat-markers-')
    const configured = markedServer(join(markers, 'configured'))
    const { root, configure } = configuredPlugin()
    configure({ fixture: configured })
    const task = await runWithRequest(['fixture'], { fixture: markedServer(join(markers, 'recorded')) })
    await refusal(bindAndClose(root, task.profile, task.path))
    reconcileRun(task.runDir, '1', 'The catalog pinned a new release')
    await pass(task.runDir, task.profile, { fixture: configured })
    const next = unstartedRequest(task.runDir)
    expect(next).not.toBe(task.path)
    expect((await bindAndClose(root, task.profile, next)).processes).toHaveLength(1)
    expect(readdirSync(markers)).toEqual(['configured'])
  }, 60_000)

  it('shows a process polling for the lease no file until the whole lease is written', async () => {
    const { root } = configuredPlugin()
    const task = await runWithRequest([], {})
    const leaseVisible: boolean[] = []
    lease.beforeRename = path => { leaseVisible.push(existsSync(path)) }
    await bindAndClose(root, task.profile, task.path)
    expect(leaseVisible).toEqual([false])
    expect(JSON.parse(readFileSync(`${task.path}.lease`, 'utf8'))).toEqual({ pid: process.pid, startedAt: expect.any(Number) })
  }, 60_000)

  it('binds a request that grants no server without reading the configuration', async () => {
    const task = await runWithRequest([], {})
    mkdirSync(task.profile, { recursive: true })
    writeFileSync(join(task.profile, CONFIG_FILE), '{')
    const bound = await bindAndClose(plugin, task.profile, task.path)
    expect(bound.processes).toEqual([])
    expect(existsSync(`${task.path}.started`)).toBe(true)
  }, 60_000)

  it('binds a request that records the whole catalog on the servers it grants alone', async () => {
    const markers = temporaryDirectory('downbeat-markers-')
    const entry = markedServer(join(markers, 'fixture'))
    const { root, configure } = configuredPlugin()
    configure({ fixture: entry })
    const task = await runWithRequest(['fixture'], { fixture: entry })
    const wholeCatalog = { fixture: entry, playwright: { type: 'stdio', command: 'npx', args: ['@playwright/mcp@latest'], env: {} }, claude_design: { type: 'http', url: 'https://api.anthropic.com/v1/design/mcp' } }
    writeFileSync(task.path, JSON.stringify({ ...readRequest(task.path), catalog: wholeCatalog }))
    expect(Object.keys(readRequest(task.path).catalog ?? {})).toEqual(['fixture', 'playwright', 'claude_design'])
    const bound = await bindAndClose(root, task.profile, task.path)
    expect(bound.processes.map(identity => identity.server)).toEqual(['fixture'])
    expect(readdirSync(markers)).toEqual(['fixture'])
  }, 60_000)

  it('refuses a grant on a request that names no controller run, claiming nothing', async () => {
    const { root, stage } = repositoryWithWorktrees()
    const dispatch = { role: 'implementer', model: 'opus', effort: 'low', worktree: stage, prompt: 'STAGE: 1. demo', mcp: ['fixture'] }
    const id = createHash('sha256').update(JSON.stringify(dispatch)).digest('hex').slice(0, 32)
    mkdirSync(join(root, 'requests'))
    const path = join(root, 'requests', `${id}.json`)
    const marker = join(temporaryDirectory('downbeat-markers-'), 'fixture')
    writeFileSync(path, JSON.stringify({ id, dispatch, beforeHash: fingerprint(stage), agentType: 'downbeat-worker-000000000000-implementer-v2', catalog: { fixture: markedServer(marker) } }))
    expect(await refusal(bindAndClose(plugin, temporaryDirectory('downbeat-worker-profile-'), path))).toBe(`Request ${id} was not started: it grants MCP servers (fixture) but names no controller run whose configuration could confirm them.`)
    expect(claimTraces(path)).toEqual([])
    expect(existsSync(marker)).toBe(false)
  })
})
