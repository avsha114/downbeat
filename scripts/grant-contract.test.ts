import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { acquireRunLock, parseJournal } from './journal.js'
import { nativeTransport } from './native.js'
import { advanceNativeRequest } from './native-continuation.js'
import type { Plan } from './plan.js'
import { reviewScope, runReview } from './review-standalone.js'
import { abandonRun, execute, prepare, status, type Run } from './runner.js'
import type { RuntimeConfig } from './runtime-config.js'
import { DispatchPending, McpGrantRefusal, READ_TOOLS, grantedMcpServers, planMcpGrants } from './transport.js'
import { WorkerConnection } from './worker-connection.js'
import { bindSupervisedWorker } from './worker-owner.js'
import { completeWorker, readRequest, startWorker } from './workflow.js'

process.env.DOWNBEAT_CLAUDE_EXECUTABLE = 'bundled'
const userProfile = mkdtempSync(join(tmpdir(), 'downbeat-grants-user-'))
process.env.CLAUDE_CONFIG_DIR = userProfile
const hostLockDirectory = mkdtempSync(join(tmpdir(), 'downbeat-grants-lock-'))
afterAll(() => { for (const directory of [userProfile, hostLockDirectory]) rmSync(directory, { recursive: true, force: true }) })
interface SdkCall { prompt: string; options: { mcpServers: Record<string, unknown>; allowedTools: string[] } }
const mock = vi.hoisted(() => ({ query: vi.fn<(call: SdkCall) => unknown>() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: mock.query }))

const scriptDir = dirname(fileURLToPath(import.meta.url))
const plugin = resolve(scriptDir, '..')
const fixtureServer = join(scriptDir, 'fixtures', 'mcp-server.mjs')
const RETIRED = 'retired-server'
const SESSION = 'grant-contract-session'
const CONFIG_FILE = 'orchestrate-plan.config.json'
const TEST_CATALOG = 'test-mcp-catalog.json'
const GRANT_RULE = 'an omitted or empty mcp grants no server; a named server needs an mcp.grantable entry and a catalog entry'
const DOWNBEAT_EXCLUDES = ['/.downbeat/runs/', '/.worktrees/downbeat/']
const implemented = { complete: true, summary: 'Created value.txt' }
const reviewed = { complete: true, findings: [], resolved: [], summary: 'Verified value.txt' }

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  mock.query.mockReset()
  vi.unstubAllEnvs()
})

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()

function temporaryDirectory(prefix: string): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(directory)
  return directory
}

function repository(files: Record<string, string>): { root: string; profile: string } {
  const root = temporaryDirectory('downbeat-grants-')
  git(root, 'init', '-b', 'main'); git(root, 'config', 'user.email', 'test@example.com'); git(root, 'config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\n')
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), content)
  }
  git(root, 'add', '.'); git(root, 'commit', '-m', 'initial')
  return { root, profile: temporaryDirectory('downbeat-grants-profile-') }
}

function downbeat(cwd: string, profile: string, args: string[], options: { input?: string; sessionId?: string } = {}) {
  return spawnSync(join(scriptDir, 'node_modules', '.bin', 'tsx'), [join(scriptDir, 'downbeat.ts'), ...args], {
    cwd, input: options.input ?? '', encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: profile, CLAUDE_CODE_SESSION_ID: options.sessionId ?? '', DOWNBEAT_HOST_LOCK_DIR: hostLockDirectory },
  })
}

function planWithoutMcp(): Plan {
  const plan = fixturePlan()
  delete plan.stages[0].implementer.mcp
  return plan
}

function planWithReviewer(mcp?: string[]): Plan {
  const plan = planWithoutMcp()
  plan.stages[0].risks = ['performance']
  plan.stages[0].reviewers = [{ role: 'performance', reason: 'value.txt is read on every request', model: 'opus', effort: 'high', ...(mcp ? { mcp } : {}) }]
  return plan
}

function requestPaths(runDir: string): string[] {
  const directory = join(runDir, 'requests')
  return existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith('.json')).sort().map(name => join(directory, name)) : []
}

function pendingRequest(runDir: string): string {
  const pending = requestPaths(runDir).filter(path => !existsSync(`${path}.complete`))
  expect(pending).toHaveLength(1)
  return pending[0]
}

function writeToolReceipts(path: string): void {
  for (const name of readRequest(path).dispatch.mcp) writeFileSync(`${path}.mcp-${name}`, JSON.stringify({ tool: `mcp__${name}__lookup` }), { mode: 0o600 })
}

function writeNextRequest(task: { profile: string; runDir: string }) {
  return execute(task.runDir, { transport: nativeTransport(task.runDir, plugin, task.profile, {}, 'workflow'), provision() {}, progress() {} })
}

function completeRequest(path: string): void {
  const { dispatch } = readRequest(path)
  startWorker(path)
  if (dispatch.role === 'implementer') writeFileSync(join(dispatch.worktree, 'value.txt'), '1\n')
  writeToolReceipts(path)
  completeWorker(path, JSON.stringify(dispatch.role === 'implementer' ? implemented : reviewed))
}

function contents(directory: string): Record<string, string> {
  const entries: Record<string, string> = {}
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      const key = relative(directory, path)
      if (lstatSync(path).isDirectory()) { entries[`${key}/`] = ''; walk(path) }
      else entries[key] = readFileSync(path).toString('base64')
    }
  }
  if (existsSync(directory)) walk(directory)
  return entries
}

function editJournal(runDir: string, change: (run: Run) => void): void {
  const release = acquireRunLock(runDir, 5000)
  try {
    const run = parseJournal(readFileSync(join(runDir, 'run.json'), 'utf8'))
    change(run)
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(run))
  } finally { release() }
}

const ABANDON_REASON = 'This configuration no longer grants an MCP server the run was written with'
const FINISH_ON_CONFIGURATION = 'once this configuration grants it again, with an mcp.grantable entry and a catalog entry, or on a downbeat install that still grants it'
const FINISH_ON_UNNAMED_INSTALL = 'on the downbeat install that prepared it'

function refusalOpening(run: Run, source: string): string {
  return `Run ${run.id} grants MCP server ${RETIRED} (${source}), which this configuration does not grant: an omitted or empty mcp grants no server, and a named server needs an mcp.grantable entry and a catalog entry.`
}

function abandonCommand(runDir: string): string {
  return `printf '%s' '${ABANDON_REASON}' | downbeat.ts abandon ${runDir}`
}

function recovery(run: Run, runDir: string, source: string, finish = FINISH_ON_CONFIGURATION): string {
  return `${refusalOpening(run, source)} Its requests and briefs were written with that grant, so it cannot continue without it. Finish it ${finish}, or abandon it with \`${abandonCommand(runDir)}\` and prepare its plan again without that grant.`
}

const retiredCatalog = { [RETIRED]: { type: 'stdio' as const, command: process.execPath, args: [fixtureServer], env: {} } }

/** A plugin root that links every entry of this plugin but its configuration, whose `mcp` block the test sets. */
function configuredPlugin() {
  const root = temporaryDirectory('downbeat-grants-plugin-')
  for (const entry of readdirSync(plugin)) if (entry !== CONFIG_FILE) symlinkSync(join(plugin, entry), join(root, entry))
  const shipped = JSON.parse(readFileSync(join(plugin, CONFIG_FILE), 'utf8'))
  const configure = (catalog: Record<string, McpServerConfig>) => {
    writeFileSync(join(root, TEST_CATALOG), JSON.stringify(catalog))
    writeFileSync(join(root, CONFIG_FILE), JSON.stringify({ ...shipped, mcp: { catalog: TEST_CATALOG, grantable: Object.keys(catalog) } }))
  }
  return { root, configure }
}

describe('the MCP grant function', () => {
  const fixtureEntry = { command: process.execPath, args: [fixtureServer] }

  it('returns no server for no grant without reading the configuration', () => {
    const unread = new Proxy<NonNullable<RuntimeConfig['mcp']>>({ grantable: [], catalog: {} }, { get() { throw new Error('the mcp block was read') } })
    expect(grantedMcpServers([], unread)).toEqual({})
    expect(grantedMcpServers([], undefined)).toEqual({})
  })

  it('loads a configuration it is handed as a function only when a grant needs it', () => {
    const load = vi.fn(() => ({ grantable: ['fixture'], catalog: { fixture: fixtureEntry } }))
    expect(grantedMcpServers([], load)).toEqual({})
    expect(load).not.toHaveBeenCalled()
    expect(grantedMcpServers([{ name: 'fixture', source: 'request abc' }], load)).toEqual({ fixture: { type: 'stdio', command: process.execPath, args: [fixtureServer], env: {} } })
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('returns the parsed catalog entry of each distinct granted server', () => {
    const grants = [{ name: 'fixture', source: 'stage 1 implementer' }, { name: 'fixture', source: 'core reviewer' }]
    expect(grantedMcpServers(grants, { grantable: ['fixture', 'unused'], catalog: { fixture: fixtureEntry, unused: fixtureEntry } })).toEqual({ fixture: { type: 'stdio', command: process.execPath, args: [fixtureServer], env: {} } })
  })

  it('refuses in one error every server without a grantable entry or a catalog entry, each with its first source', () => {
    const grants = [
      { name: 'unlisted', source: 'stage 1 implementer' }, { name: 'fixture', source: 'core reviewer' },
      { name: 'uncatalogued', source: 'request abc' }, { name: 'unlisted', source: 'integration reviewer operations' },
    ]
    const refusal = (() => { try { grantedMcpServers(grants, { grantable: ['fixture', 'uncatalogued'], catalog: { fixture: fixtureEntry, unlisted: fixtureEntry } }) } catch (error) { return error } })()
    expect(refusal).toBeInstanceOf(McpGrantRefusal)
    expect(refusal).toMatchObject({
      refused: [{ name: 'unlisted', source: 'stage 1 implementer' }, { name: 'uncatalogued', source: 'request abc' }],
      message: `MCP servers unlisted (stage 1 implementer), uncatalogued (request abc) are not granted by this configuration: ${GRANT_RULE}`,
    })
    expect(() => grantedMcpServers([{ name: 'fixture', source: 'core reviewer' }], undefined)).toThrow(`MCP server fixture (core reviewer) is not granted by this configuration: ${GRANT_RULE}`)
  })

  it('names each plan role that grants a server, and nothing for an omitted mcp', () => {
    expect(planMcpGrants(planWithoutMcp())).toEqual([])
    const plan = planWithReviewer(['browser'])
    plan.coreReviewer.mcp = ['symbols']
    plan.stages[0].implementer.mcp = ['symbols', 'docs']
    plan.integration = { brief: 'Verify the combined value files', risks: ['operations'], reviewers: [{ role: 'operations', reason: 'Deployment reads value.txt', model: 'opus', effort: 'high', mcp: ['browser'] }] }
    expect(planMcpGrants(plan)).toEqual([
      { name: 'symbols', source: 'core reviewer' }, { name: 'symbols', source: 'stage 1 implementer' }, { name: 'docs', source: 'stage 1 implementer' },
      { name: 'browser', source: 'stage 1 reviewer performance' }, { name: 'browser', source: 'integration reviewer operations' },
    ])
  })
})

describe('a plan that names no MCP server', () => {
  it('validates, prepares and runs one stage, recording no grant and starting no server', async () => {
    const plan = planWithoutMcp()
    expect(stringify(plan)).not.toContain('mcp')
    const { root, profile } = repository({ 'plan.yaml': stringify(plan) })
    const validated = downbeat(root, profile, ['validate', 'plan.yaml'])
    expect(validated.status, validated.stderr).toBe(0)
    expect(JSON.parse(validated.stdout)).toEqual({ valid: true, name: 'fixture', stages: 1 })
    const prepared = downbeat(root, profile, ['prepare', 'plan.yaml'])
    expect(prepared.status, prepared.stderr).toBe(0)
    const { runDir } = JSON.parse(prepared.stdout) as { runDir: string }
    expect(readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8').split('\n').filter(line => line.startsWith('/'))).toEqual(DOWNBEAT_EXCLUDES)
    const pass = () => {
      const run = downbeat(root, profile, ['run', runDir])
      expect(run.status, run.stderr).toBe(0)
      return JSON.parse(run.stdout) as { status: string }
    }
    expect(pass().status).toBe('running')
    for (const role of ['implementer', 'reviewer'] as const) {
      const path = pendingRequest(runDir)
      const worker = new WorkerConnection(plugin, profile, role)
      try {
        const bound = await worker.bind(path)
        expect(bound.processes).toEqual([])
        expect(bound.tools).toEqual([])
        if (role === 'implementer') writeFileSync(join(bound.worktree, 'value.txt'), '1\n')
        worker.complete(role === 'implementer' ? implemented : reviewed)
      } finally { await worker.close() }
      pass()
    }
    expect(status(runDir).status).toBe('awaiting-merge')
    const requests = requestPaths(runDir).map(path => readRequest(path))
    expect(requests.map(request => request.dispatch.role)).toEqual(expect.arrayContaining(['implementer', 'correctness']))
    for (const request of requests) {
      expect(request.dispatch.mcp).toEqual([])
      expect(request.catalog).toEqual({})
    }
    expect(readdirSync(join(runDir, 'requests')).filter(name => name.includes('.mcp-'))).toEqual([])
  }, 120_000)

  it('advances a completed request without reading configuration, so an unreadable layer holds nothing back', async () => {
    const { root, profile } = repository({ 'plan.yaml': stringify(planWithoutMcp()) })
    const { runDir } = prepare(join(root, 'plan.yaml'), root)
    await writeNextRequest({ profile, runDir })
    const path = pendingRequest(runDir)
    completeRequest(path)
    writeFileSync(join(profile, CONFIG_FILE), '{')
    expect(await advanceNativeRequest(path, plugin, profile, () => {})).toMatchObject({ status: 'next', next: { role: 'correctness' } })
  }, 60_000)
})

describe('a plan that names a server this configuration does not grant', () => {
  it('fails validate, prepare and amend naming the server and its role, before any worktree, branch or run exists', () => {
    const { root, profile } = repository({ 'granted.yaml': stringify(planWithReviewer([RETIRED])), 'base.yaml': stringify(planWithReviewer()) })
    const refusal = `downbeat: MCP server ${RETIRED} (stage 1 reviewer performance) is not granted by this configuration: ${GRANT_RULE}`
    for (const command of ['validate', 'prepare']) {
      const refused = downbeat(root, profile, [command, 'granted.yaml'])
      expect(refused.status, command).not.toBe(0)
      expect(refused.stdout, command).toBe('')
      expect(refused.stderr, command).toContain(refusal)
    }
    expect(git(root, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree '))).toHaveLength(1)
    expect(git(root, 'branch', '--list', 'downbeat/*')).toBe('')
    expect(existsSync(join(root, '.downbeat', 'runs')) ? readdirSync(join(root, '.downbeat', 'runs')) : []).toEqual([])

    const prepared = downbeat(root, profile, ['prepare', 'base.yaml'])
    expect(prepared.status, prepared.stderr).toBe(0)
    const { runDir } = JSON.parse(prepared.stdout) as { runDir: string }
    const before = contents(runDir)
    const amended = downbeat(root, profile, ['amend', runDir, 'granted.yaml'], { input: 'Grant a server to the reviewer' })
    expect(amended.status).not.toBe(0)
    expect(amended.stderr).toContain(refusal)
    expect(contents(runDir)).toEqual(before)
  }, 60_000)

  it('validates a plan naming a server the plugin grants, and binds a configured server the grant function returns', async () => {
    const { root, profile } = repository({ 'plan.yaml': stringify(planWithReviewer(['playwright'])) })
    const validated = downbeat(root, profile, ['validate', 'plan.yaml'])
    expect(validated.status, validated.stderr).toBe(0)
    expect(JSON.parse(validated.stdout)).toMatchObject({ valid: true })

    const plan = planWithoutMcp()
    plan.stages[0].implementer.mcp = ['fixture']
    const task = repository({ 'plan.yaml': stringify(plan) })
    const { runDir } = prepare(join(task.root, 'plan.yaml'), task.root)
    const configured = { fixture: { type: 'stdio' as const, command: process.execPath, args: [fixtureServer], env: {} } }
    const catalog = grantedMcpServers(planMcpGrants(plan), { grantable: ['fixture'], catalog: configured })
    await execute(runDir, { transport: nativeTransport(runDir, plugin, task.profile, catalog, 'workflow'), provision() {}, progress() {} })
    const path = pendingRequest(runDir)
    expect(readRequest(path).catalog).toEqual(catalog)
    const grantingPlugin = configuredPlugin()
    grantingPlugin.configure(configured)
    const worker = new WorkerConnection(grantingPlugin.root, task.profile, 'implementer')
    try {
      const bound = await worker.bind(path)
      expect(bound.processes).toHaveLength(1)
      const result = await worker.call('fixture/identity', {})
      expect(JSON.parse((result.content as Array<{ text: string }>)[0].text)).toEqual({ pid: bound.processes[0].pid, cwd: bound.worktree })
      expect(existsSync(`${path}.mcp-fixture`)).toBe(true)
    } finally { await worker.close() }
  }, 60_000)
})

describe('a run prepared with a grant this configuration lacks', () => {
  function runNamingServer() {
    const { root, profile } = repository({ 'plan.yaml': stringify(planWithReviewer([RETIRED])) })
    const { runDir } = prepare(join(root, 'plan.yaml'), root)
    return { root, profile, runDir, source: 'stage 1 reviewer performance' }
  }

  async function runRecordingServer() {
    const { root, profile } = repository({ 'plan.yaml': stringify(planWithoutMcp()) })
    const { runDir } = prepare(join(root, 'plan.yaml'), root)
    await execute(runDir, { transport: nativeTransport(runDir, plugin, profile, {}, 'workflow'), provision() {}, progress() {} })
    const stageRequest = pendingRequest(runDir)
    const recorded = nativeTransport(runDir, plugin, profile, retiredCatalog, 'workflow')
    await expect(recorded.dispatch({ ...readRequest(stageRequest).dispatch, mcp: [RETIRED] })).rejects.toBeInstanceOf(DispatchPending)
    const granting = requestPaths(runDir).find(path => path !== stageRequest)
    if (!granting) throw new Error('The transport wrote no request for the recorded grant')
    expect(readRequest(granting).dispatch.mcp).toEqual([RETIRED])
    return { root, profile, runDir, stageRequest, source: `request ${readRequest(granting).id}` }
  }

  function expectRefusedWithoutWrites(task: { root: string; profile: string; runDir: string }, expected: string): string[] {
    const before = { run: contents(task.runDir), profile: contents(task.profile) }
    return [['run', task.runDir], ['run-stage', task.runDir, '1'], ['serial-run', task.runDir]].map(args => {
      const refused = downbeat(task.root, task.profile, args, { sessionId: SESSION })
      expect(refused.status, args[0]).not.toBe(0)
      expect(refused.stdout, args[0]).toBe('')
      expect(refused.stderr, args[0]).toContain(`downbeat: ${expected}`)
      expect({ run: contents(task.runDir), profile: contents(task.profile) }, args[0]).toEqual(before)
      return refused.stderr
    })
  }

  async function runAwaitingMerge() {
    const plan = planWithoutMcp()
    plan.stages[0].implementer.mcp = [RETIRED]
    const { root, profile } = repository({ 'plan.yaml': stringify(plan) })
    const { runDir } = prepare(join(root, 'plan.yaml'), root)
    for (const role of ['implementer', 'correctness']) {
      await execute(runDir, { transport: nativeTransport(runDir, plugin, profile, retiredCatalog, 'workflow'), provision() {}, progress() {} })
      const path = pendingRequest(runDir)
      expect(readRequest(path).dispatch.role).toBe(role)
      completeRequest(path)
    }
    await execute(runDir, { transport: nativeTransport(runDir, plugin, profile, retiredCatalog, 'workflow'), provision() {}, progress() {} })
    expect(status(runDir).status).toBe('awaiting-merge')
    return { root, profile, runDir, source: 'stage 1 implementer' }
  }

  function runPrintedCommand(task: { root: string; profile: string }, command: string) {
    const bin = temporaryDirectory('downbeat-grants-bin-')
    writeFileSync(join(bin, 'downbeat.ts'), `#!/bin/sh\nexec '${join(scriptDir, 'node_modules', '.bin', 'tsx')}' '${join(scriptDir, 'downbeat.ts')}' "$@"\n`)
    chmodSync(join(bin, 'downbeat.ts'), 0o755)
    return spawnSync('sh', ['-c', command], {
      cwd: task.root, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, CLAUDE_CONFIG_DIR: task.profile, CLAUDE_CODE_SESSION_ID: '', DOWNBEAT_HOST_LOCK_DIR: hostLockDirectory },
    })
  }

  it('refuses every pass over a run whose plan names the server, writing nothing', () => {
    const task = runNamingServer()
    expectRefusedWithoutWrites(task, recovery(status(task.runDir), task.runDir, task.source))
  }, 60_000)

  it('names the install generically when the journal does not record it', () => {
    const task = runNamingServer()
    editJournal(task.runDir, run => { delete run.pluginRoot })
    expectRefusedWithoutWrites(task, recovery(status(task.runDir), task.runDir, task.source, FINISH_ON_UNNAMED_INSTALL))
  }, 60_000)

  it('offers the configuration instead of the install when the install that prepared the run is the one running', () => {
    const task = runNamingServer()
    expect(status(task.runDir).pluginRoot).toBe(realpathSync(plugin))
    for (const stderr of expectRefusedWithoutWrites(task, recovery(status(task.runDir), task.runDir, task.source))) {
      expect(stderr).not.toContain('the downbeat install that prepared it')
      expect(stderr).not.toContain(realpathSync(plugin))
    }
  }, 60_000)

  it('offers the install that prepared the run when another install is running', () => {
    const task = runNamingServer()
    const preparingInstall = temporaryDirectory('downbeat-grants-preparing-install-')
    editJournal(task.runDir, run => { run.pluginRoot = preparingInstall })
    const expected = recovery(status(task.runDir), task.runDir, task.source, `on the downbeat install that prepared it (${preparingInstall})`)
    for (const stderr of expectRefusedWithoutWrites(task, expected)) expect(stderr).not.toContain('once this configuration grants it again')
  }, 60_000)

  it('abandons the run when its abandon command is run exactly as the refusal prints it', () => {
    const task = runNamingServer()
    const [stderr] = expectRefusedWithoutWrites(task, recovery(status(task.runDir), task.runDir, task.source))
    const printed = /abandon it with `([^`]+)`/.exec(stderr)?.[1]
    expect(printed).toBe(abandonCommand(task.runDir))
    if (printed === undefined) throw new Error('The refusal printed no abandon command')
    const abandoned = runPrintedCommand(task, printed)
    expect(abandoned.status, abandoned.stderr).toBe(0)
    expect(JSON.parse(abandoned.stdout)).toMatchObject({ status: 'abandoned', abandonReason: ABANDON_REASON })
    expect(status(task.runDir).status).toBe('abandoned')
  }, 60_000)

  it('tells an awaiting-merge run that merge still works and a merged run that nothing is needed, offering neither abandon nor an install', async () => {
    const task = await runAwaitingMerge()
    const awaiting = `${refusalOpening(status(task.runDir), task.source)} Its work is finished and merging starts no worker, so \`downbeat.ts merge ${task.runDir}\` still merges it.`
    for (const stderr of expectRefusedWithoutWrites(task, awaiting)) {
      expect(stderr).not.toContain('abandon')
      expect(stderr).not.toContain('install')
    }
    const printed = /`(downbeat\.ts merge [^`]+)`/.exec(awaiting)?.[1]
    if (printed === undefined) throw new Error('The refusal printed no merge command')
    const merged = runPrintedCommand(task, printed)
    expect(merged.status, merged.stderr).toBe(0)
    expect(JSON.parse(merged.stdout)).toMatchObject({ status: 'merged' })

    const finished = `${refusalOpening(status(task.runDir), task.source)} It has already merged, so nothing further is needed.`
    for (const stderr of expectRefusedWithoutWrites(task, finished)) {
      expect(stderr).not.toContain('abandon')
      expect(stderr).not.toContain('install')
      expect(stderr).not.toContain('downbeat.ts merge')
    }
  }, 120_000)

  it('refuses every pass over a run whose requests alone record the server, writing nothing', async () => {
    const task = await runRecordingServer()
    expectRefusedWithoutWrites(task, recovery(status(task.runDir), task.runDir, task.source))
  }, 60_000)

  it('refuses a pass over a run with a request it cannot read, naming the file', async () => {
    const { root, profile } = repository({ 'plan.yaml': stringify(planWithoutMcp()) })
    const { runDir } = prepare(join(root, 'plan.yaml'), root)
    mkdirSync(join(runDir, 'requests'))
    const unreadable = join(runDir, 'requests', `${'0'.repeat(32)}.json`)
    writeFileSync(unreadable, '{')
    const before = { run: contents(runDir), profile: contents(profile) }
    const refused = downbeat(root, profile, ['run', runDir], { sessionId: SESSION })
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain(`downbeat: Request ${unreadable} cannot be read, so the MCP servers it grants are unknown`)
    expect({ run: contents(runDir), profile: contents(profile) }).toEqual(before)
  }, 60_000)

  it('passes over a temporary file a writer has not renamed into a request yet, and still refuses a truncated request', async () => {
    const { root, profile } = repository({ 'plan.yaml': stringify(planWithoutMcp()) })
    const { runDir } = prepare(join(root, 'plan.yaml'), root)
    mkdirSync(join(runDir, 'requests'))
    writeFileSync(join(runDir, 'requests', `.${'0'.repeat(32)}.json.abc123.tmp`), '{"id":')
    const passed = downbeat(root, profile, ['run', runDir], { sessionId: SESSION })
    expect(passed.status, passed.stderr).toBe(0)
    const request = pendingRequest(runDir)
    writeFileSync(request, readFileSync(request, 'utf8').slice(0, 40))
    const before = { run: contents(runDir), profile: contents(profile) }
    const refused = downbeat(root, profile, ['run', runDir], { sessionId: SESSION })
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain(`downbeat: Request ${request} cannot be read, so the MCP servers it grants are unknown`)
    expect({ run: contents(runDir), profile: contents(profile) }).toEqual(before)
  }, 60_000)

  async function expectContinuationBlockedWithoutWrites(task: { profile: string; runDir: string; source: string }, path: string) {
    completeRequest(path)
    const before = { requests: readdirSync(join(task.runDir, 'requests')).sort(), journal: readFileSync(join(task.runDir, 'run.json'), 'utf8') }
    const scope = readRequest(path).dispatch.controller
    if (!scope) throw new Error('A Workflow request carries controller scope')
    const continuation = await advanceNativeRequest(path, plugin, task.profile, () => {})
    expect(continuation).toEqual({ stage: '1', completed: readRequest(path).id, planHash: scope.planHash, generation: scope.generation, status: 'blocked', next: null, reason: recovery(status(task.runDir), task.runDir, task.source) })
    expect(await bindSupervisedWorker(plugin, task.profile, 'implementer', path)).toEqual(continuation)
    expect(existsSync(`${path}.advance`)).toBe(false)
    expect({ requests: readdirSync(join(task.runDir, 'requests')).sort(), journal: readFileSync(join(task.runDir, 'run.json'), 'utf8') }).toEqual(before)
  }

  it('blocks the continuation of a completed request when another request records the server, writing no successor, advance or journal event', async () => {
    const task = await runRecordingServer()
    await expectContinuationBlockedWithoutWrites(task, task.stageRequest)
  }, 60_000)

  it('blocks the continuation of a completed request when no amendment added the server its plan names, writing no successor, advance or journal event', async () => {
    const task = runNamingServer()
    await writeNextRequest(task)
    await expectContinuationBlockedWithoutWrites(task, pendingRequest(task.runDir))
  }, 60_000)

  it('blocks the continuation of the completed request that records the server itself, writing no successor, advance or journal event', async () => {
    const plan = planWithoutMcp()
    plan.stages[0].implementer.mcp = [RETIRED]
    const { root, profile } = repository({ 'plan.yaml': stringify(plan) })
    const task = { root, profile, runDir: prepare(join(root, 'plan.yaml'), root).runDir, source: 'stage 1 implementer' }
    await writeNextRequest(task)
    await expectContinuationBlockedWithoutWrites(task, pendingRequest(task.runDir))
  }, 60_000)

  describe('after its current request completed and no controller accepted it', () => {
    const REASON = 'The install that prepared it is gone'
    const namedOnAnotherRole = () => planWithReviewer([RETIRED])
    const recordedByImplementer = () => {
      const plan = planWithoutMcp()
      plan.stages[0].implementer.mcp = [RETIRED]
      return plan
    }
    const recordedByCoreReviewer = () => {
      const plan = planWithoutMcp()
      plan.coreReviewer.mcp = [RETIRED]
      return plan
    }

    async function runWithCompletedRequest(plan: Plan, role: 'implementer' | 'correctness', source: string) {
      const { root, profile } = repository({ 'plan.yaml': stringify(plan) })
      const task = { root, profile, runDir: prepare(join(root, 'plan.yaml'), root).runDir, source }
      await writeNextRequest(task)
      if (role === 'correctness') {
        completeRequest(pendingRequest(task.runDir))
        await writeNextRequest(task)
      }
      const path = pendingRequest(task.runDir)
      expect(readRequest(path).dispatch.role).toBe(role)
      completeRequest(path)
      expect(requestPaths(task.runDir).filter(candidate => !existsSync(`${candidate}.complete`))).toEqual([])
      expect(status(task.runDir)).toMatchObject({ status: 'running', active: { '1': role } })
      return { ...task, path }
    }

    it.each([
      ['implementer', 'another role names the server', namedOnAnotherRole, 'stage 1 reviewer performance'],
      ['implementer', 'the completed request records the server', recordedByImplementer, 'stage 1 implementer'],
      ['correctness', 'another role names the server', namedOnAnotherRole, 'stage 1 reviewer performance'],
      ['correctness', 'the completed request records the server', recordedByCoreReviewer, 'core reviewer'],
    ] as const)('abandons a run stopped on its completed %s request when %s, keeping the completion', async (role, _shape, plan, source) => {
      const task = await runWithCompletedRequest(plan(), role, source)
      const completion = readFileSync(`${task.path}.complete`)
      const refused = downbeat(task.root, task.profile, ['run', task.runDir])
      expect(refused.status).not.toBe(0)
      expect(refused.stderr).toContain(`downbeat: ${recovery(status(task.runDir), task.runDir, task.source)}`)

      const abandoned = downbeat(task.root, task.profile, ['abandon', task.runDir], { input: REASON })
      expect(abandoned.status, abandoned.stderr).toBe(0)
      const read = downbeat(task.root, task.profile, ['status', task.runDir])
      expect(read.status, read.stderr).toBe(0)
      expect(JSON.parse(read.stdout)).toMatchObject({ status: 'abandoned', abandonReason: REASON })
      expect(existsSync(task.path)).toBe(true)
      expect(readFileSync(`${task.path}.complete`)).toEqual(completion)
      expect(existsSync(`${task.path}.cancelled`)).toBe(false)
    }, 60_000)

    it('still refuses to abandon a stage recorded active whose current request holds no completion, whatever its earlier requests hold', async () => {
      const { root, profile } = repository({ 'plan.yaml': stringify(planWithoutMcp()) })
      const task = { root, profile, runDir: prepare(join(root, 'plan.yaml'), root).runDir }
      await writeNextRequest(task)
      completeRequest(pendingRequest(task.runDir))
      await writeNextRequest(task)
      const current = pendingRequest(task.runDir)
      const refusal = 'Stage 1 records an active correctness with no open request'

      writeFileSync(`${current}.cancelled`, JSON.stringify({ reason: 'Superseded by hand' }))
      expect(() => abandonRun(task.runDir, REASON)).toThrow(refusal)

      writeFileSync(`${current}.complete`, JSON.stringify({ result: reviewed, treeHash: readRequest(current).beforeHash, durationMs: 1 }))
      expect(() => abandonRun(task.runDir, REASON)).toThrow(refusal)

      editJournal(task.runDir, run => { run.stages['1'].requestId = 'f'.repeat(32) })
      expect(() => abandonRun(task.runDir, REASON)).toThrow(refusal)

      editJournal(task.runDir, run => { delete run.stages['1'].requestId })
      expect(() => abandonRun(task.runDir, REASON)).toThrow(refusal)
      expect(status(task.runDir).status).toBe('running')
    }, 60_000)
  })
})

describe('a configured server an amendment adds while a worker of an unchanged stage runs', () => {
  const playwrightEntry = { type: 'stdio' as const, command: process.execPath, args: [fixtureServer], env: {} }

  function twoStagePlan(): Plan {
    const plan = fixturePlan()
    plan.coreReviewer.mcp = []
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', dependsOn: ['1'], files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
    return plan
  }

  function planAddingBrowserReview(plan: Plan): Plan {
    const amended = structuredClone(plan)
    amended.stages[1].risks = ['user-experience']
    amended.stages[1].reviewers = [{ role: 'user-experience', reason: 'A reader opens two.txt in a browser', model: 'opus', effort: 'high', mcp: ['playwright'] }]
    return amended
  }

  async function amendedWhileRunning(onCompleted: (path: string, task: { runDir: string; profile: string }) => Promise<void>) {
    const plan = twoStagePlan()
    const { root, profile } = repository({ 'plan.yaml': stringify(plan), 'amended.yaml': stringify(planAddingBrowserReview(plan)) })
    const prepared = downbeat(root, profile, ['prepare', 'plan.yaml'])
    expect(prepared.status, prepared.stderr).toBe(0)
    const { runDir } = JSON.parse(prepared.stdout) as { runDir: string }
    const pass = downbeat(root, profile, ['run', runDir])
    expect(pass.status, pass.stderr).toBe(0)
    const path = pendingRequest(runDir)
    expect(readRequest(path).catalog).toEqual({})
    startWorker(path)
    writeFileSync(join(readRequest(path).dispatch.worktree, 'value.txt'), '1\n')
    const amended = downbeat(root, profile, ['amend', runDir, 'amended.yaml'], { input: 'Review the second stage in a browser' })
    expect(amended.status, amended.stderr).toBe(0)
    completeWorker(path, JSON.stringify(implemented))
    await onCompleted(path, { runDir, profile })
    return { root, profile, runDir, path, continuation: await advanceNativeRequest(path, plugin, profile, () => {}) }
  }

  function expectAdvanced(task: Awaited<ReturnType<typeof amendedWhileRunning>>) {
    const { continuation, path, runDir } = task
    expect(continuation).toMatchObject({ stage: '1', completed: readRequest(path).id, status: 'next', next: { role: 'correctness' } })
    expect(continuation.reason).not.toContain('does not grant')
    expect(JSON.parse(readFileSync(`${path}.advance`, 'utf8'))).toEqual(continuation)
    if (!continuation.next) throw new Error('The continuation named no successor')
    expect(readRequest(join(runDir, 'requests', `${continuation.next.id}.json`)).dispatch.role).toBe('correctness')
  }

  it('advances the completed request to its successor, as this configuration grants the amended server', async () => {
    const task = await amendedWhileRunning(async () => {})
    expectAdvanced(task)
    const next = downbeat(task.root, task.profile, ['run', task.runDir])
    expect(next.status, next.stderr).toBe(0)
  }, 60_000)

  it('advances the completed request when a later request already records the server', async () => {
    const task = await amendedWhileRunning(async (path, { runDir, profile }) => {
      const later = nativeTransport(runDir, plugin, profile, { playwright: playwrightEntry }, 'workflow')
      await expect(later.dispatch({ ...readRequest(path).dispatch, mcp: ['playwright'] })).rejects.toBeInstanceOf(DispatchPending)
    })
    expect(requestPaths(task.runDir).map(path => readRequest(path).dispatch.mcp)).toContainEqual(['playwright'])
    expectAdvanced(task)
  }, 60_000)

  it('blocks the continuation when this configuration no longer grants the amended server', async () => {
    const task = await amendedWhileRunning(async (_path, { profile }) => {
      writeFileSync(join(profile, CONFIG_FILE), JSON.stringify({ mcp: { catalog: 'mcp-catalog.json', grantable: [] } }))
    })
    expect(task.continuation).toMatchObject({ status: 'blocked', next: null, reason: expect.stringContaining('grants MCP server playwright (stage 2 reviewer user-experience), which this configuration does not grant') })
    expect(existsSync(`${task.path}.advance`)).toBe(false)
  }, 60_000)

  it('fails the continuation and writes nothing when the configuration that grant needs cannot be read', async () => {
    let completed = ''
    const continuing = amendedWhileRunning(async (path, { profile }) => {
      completed = path
      writeFileSync(join(profile, CONFIG_FILE), '{')
    })
    await expect(continuing).rejects.toThrow('cannot parse config scope')
    expect(existsSync(`${completed}.advance`)).toBe(false)
  }, 60_000)
})

describe('the MCP entries a request records', () => {
  const entry = (release: string): McpServerConfig => ({ type: 'stdio', command: process.execPath, args: [fixtureServer, release], env: {} })

  function runGrantingFixture() {
    const plan = planWithoutMcp()
    plan.stages[0].implementer.mcp = ['fixture']
    const { root, profile } = repository({ 'plan.yaml': stringify(plan) })
    return { root, profile, runDir: prepare(join(root, 'plan.yaml'), root).runDir }
  }

  function passWith(task: { profile: string; runDir: string }, catalog: Record<string, McpServerConfig>) {
    return execute(task.runDir, { transport: nativeTransport(task.runDir, plugin, task.profile, catalog, 'workflow'), provision() {}, progress() {} })
  }

  it('are only the servers its dispatch grants: one of a two-server catalog, and none for an empty grant', async () => {
    const task = runGrantingFixture()
    const catalog = { fixture: entry('1.0.0'), other: entry('2.0.0') }
    await passWith(task, catalog)
    const implementation = pendingRequest(task.runDir)
    expect(readRequest(implementation).catalog).toEqual({ fixture: catalog.fixture })
    completeRequest(implementation)
    await passWith(task, catalog)
    const review = readRequest(pendingRequest(task.runDir))
    expect(review.dispatch).toMatchObject({ role: 'correctness', mcp: [] })
    expect(review.catalog).toEqual({})
  }, 60_000)

  it('are rewritten on an unstarted request when the catalog changed, keeping its id and every other field, and never on a started one', async () => {
    const task = runGrantingFixture()
    await passWith(task, { fixture: entry('1.0.0') })
    const path = pendingRequest(task.runDir)
    const recorded = readRequest(path)
    await passWith(task, { fixture: entry('1.0.1') })
    expect(requestPaths(task.runDir)).toEqual([path])
    expect(readRequest(path)).toEqual({ ...recorded, catalog: { fixture: entry('1.0.1') } })

    startWorker(path)
    await passWith(task, { fixture: entry('1.0.2') })
    expect(readRequest(path)).toEqual({ ...recorded, catalog: { fixture: entry('1.0.1') } })
  }, 60_000)

  it('leave out a granted server the pass resolved no entry for, until a pass that resolves it rewrites the unstarted request', async () => {
    const task = runGrantingFixture()
    await passWith(task, {})
    const path = pendingRequest(task.runDir)
    expect(readRequest(path).catalog).toEqual({})
    await passWith(task, { fixture: entry('1.0.0') })
    expect(readRequest(path).catalog).toEqual({ fixture: entry('1.0.0') })
  }, 60_000)

  it('reach a repair-round successor from the configuration after a catalog change, not from the completed request', async () => {
    const task = runGrantingFixture()
    const configured = configuredPlugin()
    configured.configure({ fixture: entry('1.0.0') })
    await passWith(task, { fixture: entry('1.0.0') })
    const path = pendingRequest(task.runDir)
    startWorker(path)
    writeToolReceipts(path)
    completeWorker(path, JSON.stringify({ complete: true, summary: 'Left value.txt for the next round' }))
    configured.configure({ fixture: entry('1.1.0') })
    const continuation = await advanceNativeRequest(path, configured.root, task.profile, () => {})
    expect(continuation).toMatchObject({ status: 'next', next: { role: 'implementer', round: 1 } })
    if (!continuation.next) throw new Error('The continuation named no successor')
    expect(readRequest(join(task.runDir, 'requests', `${continuation.next.id}.json`)).catalog).toEqual({ fixture: entry('1.1.0') })
    expect(readRequest(path).catalog).toEqual({ fixture: entry('1.0.0') })
  }, 60_000)
})

describe('a finished run whose requests granted a server this configuration lacks', () => {
  async function finishedRun(plan: Plan) {
    const task = repository({ 'docs/epic/plans/plan.yaml': stringify(plan) })
    const { runDir } = prepare(join(task.root, 'docs/epic/plans/plan.yaml'), task.root)
    for (let pass = 0; pass < 6 && status(runDir).status !== 'awaiting-merge'; pass++) {
      const run = await execute(runDir, { transport: nativeTransport(runDir, plugin, task.profile, retiredCatalog, 'workflow'), provision() {}, progress() {} })
      expect(run.status, run.error).not.toBe('blocked')
      for (const path of requestPaths(runDir).filter(candidate => !existsSync(`${candidate}.complete`))) completeRequest(path)
    }
    expect(status(runDir).status).toBe('awaiting-merge')
    writeFileSync(join(runDir, 'resume-state.md'), '# Orchestrate resume state\n\n- engine: workflow\n- next action: merge\n\n## STANDING CONSTRAINTS\n\n- Never merge without asking.\n')
    return { ...task, runDir, run: status(runDir) }
  }

  function comparable(text: string, task: { root: string; profile: string; run: Run }): string {
    return text.replaceAll(task.root, '<root>').replaceAll(task.profile, '<profile>').replaceAll(task.run.id, '<run>')
      .replace(/\b[0-9a-f]{12,64}\b/g, '<hash>')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<time>')
  }

  function readings(task: Awaited<ReturnType<typeof finishedRun>>) {
    const read = (...args: string[]) => {
      const out = downbeat(task.root, task.profile, args)
      expect(out.status, `${args[0]}: ${out.stderr}`).toBe(0)
      return comparable(out.stdout, task)
    }
    const before = { status: read('status', task.runDir), checkpoint: read('checkpoint', task.runDir), sweep: read('sweep'), epic: read('epic-status', 'docs/epic') }
    const merged = read('merge', task.runDir)
    return { ...before, merged, report: comparable(readFileSync(join(task.runDir, 'report.md'), 'utf8'), task), after: read('status', task.runDir), sweepAfter: read('sweep') }
  }

  it('reads through status, merge, its report, checkpoint, the sweep preview and epic-status as the same run without that grant', async () => {
    const granted = planWithoutMcp()
    granted.stages[0].implementer.mcp = [RETIRED]
    granted.coreReviewer.mcp = [RETIRED]
    const grantedRun = await finishedRun(granted)
    expect(requestPaths(grantedRun.runDir).map(path => readRequest(path).dispatch.mcp)).toEqual([[RETIRED], [RETIRED]])
    const plainRun = await finishedRun(planWithoutMcp())
    const grantedReadings = readings(grantedRun)
    expect(JSON.parse(grantedReadings.merged)).toMatchObject({ status: 'merged' })
    expect(grantedReadings).toEqual(readings(plainRun))
  }, 180_000)
})

describe('/review', () => {
  const correctness = { role: 'correctness', model: 'opus', effort: 'high', modelReason: 'Ordinary change with bounded callers' }
  const performance = { role: 'performance', reason: 'a.ts sits on the hot path', model: 'opus', effort: 'medium', modelReason: 'Bounded loop' }

  function respond(answer: (role: string) => unknown) {
    mock.query.mockImplementation(({ prompt }) => ({ close() {}, async *[Symbol.asyncIterator]() {
      const role = [...prompt.matchAll(/^ROLE: ([a-z-]+)/gm)].at(-1)?.[1] ?? ''
      yield { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', structured_output: answer(role), session_id: `sdk-${role}`, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 1 }, duration_ms: 1 }
    } }))
  }

  it('dispatches every reviewer without an MCP server, whatever PATH holds and whatever a resumed panel recorded', async () => {
    const bin = temporaryDirectory('downbeat-grants-bin-')
    writeFileSync(join(bin, RETIRED), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, RETIRED), 0o755)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`)
    const { root, profile } = repository({ 'a.ts': 'export const a = 1\n' })
    writeFileSync(join(root, 'a.ts'), 'export const a = 2\n')
    const options = { cwd: root, pluginRoot: plugin, profileDir: profile, progress() {} }
    respond(role => role === 'performance' ? { complete: false, findings: [], resolved: [], summary: 'The profiler would not start' } : reviewed)
    const first = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, performance], refute: false }, options)
    expect(first.incomplete).toEqual([{ label: 'performance', reason: expect.stringContaining('could not complete review') }])
    const recordPath = join(first.reviewDir, 'review.json')
    const stored = JSON.parse(readFileSync(recordPath, 'utf8')) as { panel: object[] }
    writeFileSync(recordPath, JSON.stringify({ ...stored, panel: stored.panel.map(entry => ({ ...entry, mcp: [RETIRED] })) }))
    respond(() => reviewed)
    const resumed = await runReview({ resume: first.reviewDir }, options)
    expect(resumed.verdict).toBe('PASS')
    expect(resumed).not.toHaveProperty('incomplete')
    const dispatched = mock.query.mock.calls.map(([call]) => call.options)
    expect(dispatched).toHaveLength(3)
    for (const dispatch of dispatched) {
      expect(dispatch.mcpServers).toEqual({})
      expect(dispatch.allowedTools).toEqual(READ_TOOLS)
    }
    expect(readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8').split('\n').filter(line => line.startsWith('/'))).toEqual(['/.downbeat/reviews/'])
  }, 60_000)
})
