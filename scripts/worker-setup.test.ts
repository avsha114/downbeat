import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { shellWords } from './transport.js'
import { setupWorkers, WORKER_GUARD_UNREADABLE, WORKER_GUARDED_TOOLS, WORKER_VITEST_ANALYSIS_MS, workerAgentType, workerIdentity } from './worker-setup.js'

// Setting `interrupt.before` to a path makes the write of that path throw, as a pass killed just before it would stop.
const interrupt = vi.hoisted(() => ({ before: undefined as string | undefined }))
vi.mock('./atomic-file.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./atomic-file.js')>()
  const writeAtomicFile: typeof actual.writeAtomicFile = (path, content, opts) => {
    if (path === interrupt.before) throw new Error(`interrupted before writing ${path}`)
    actual.writeAtomicFile(path, content, opts)
  }
  return { ...actual, writeAtomicFile }
})

const plugin = resolve('..')
const roots: string[] = []
const agent = process.env.AI_AGENT
// The hook setup writes finds the Claude Code install and the profiles from HOME and PATH, so every test runs against a
// mkdtemp HOME and a PATH that holds no claude.
beforeEach(() => {
  process.env.AI_AGENT = 'claude-code_2-1-292_agent'
  const home = mkdtempSync(join(tmpdir(), 'downbeat-worker-home-')); roots.push(home)
  vi.stubEnv('HOME', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
  vi.stubEnv('PATH', '/usr/bin:/bin')
  vi.stubEnv('CLAUDE_CODE_EXECPATH', undefined)
  vi.stubEnv('DOWNBEAT_CLAUDE_EXECUTABLE', undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  interrupt.before = undefined
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  if (agent === undefined) delete process.env.AI_AGENT; else process.env.AI_AGENT = agent
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'downbeat-worker-setup-')); roots.push(root)
  const profile = join(root, 'profile')
  const { prefix, server } = workerIdentity(plugin, profile)
  return { root, profile, prefix, server, checkout: join(root, 'checkout') }
}
type Fixture = ReturnType<typeof fixture>

const receiptPath = (task: Fixture) => join(task.profile, 'downbeat', `${task.prefix}.json`)
const definitionPath = (task: Fixture, agentType: string) => join(task.profile, 'agents', `${agentType}.md`)
const frontmatter = (path: string) => parse(readFileSync(path, 'utf8').split('---')[1])
const pendingPath = (task: Fixture) => join(task.profile, 'downbeat', `${task.prefix}.pending.json`)

/** A copy of the plugin's identity and worker instructions at another root, as a reinstall or update leaves it. */
function movedInstall(task: Fixture, name = 'moved-install') {
  const moved = join(task.root, name)
  mkdirSync(join(moved, '.claude-plugin'), { recursive: true }); mkdirSync(join(moved, 'runtime'), { recursive: true })
  writeFileSync(join(moved, '.claude-plugin/plugin.json'), readFileSync(join(plugin, '.claude-plugin/plugin.json')))
  writeFileSync(join(moved, 'runtime/worker-discipline.md'), readFileSync(join(plugin, 'runtime/worker-discipline.md')))
  return moved
}

describe('per-role worker definitions', () => {
  it('installs exactly one definition per role at xhigh effort on a fresh profile', () => {
    const task = fixture()
    const setup = setupWorkers(plugin, task.profile)
    const implementer = `${task.prefix}-implementer-v2`
    const reviewer = `${task.prefix}-reviewer-v2`
    expect(setup.agents).toEqual([implementer, reviewer])
    expect(readdirSync(join(task.profile, 'agents')).sort()).toEqual([`${implementer}.md`, `${reviewer}.md`])
    for (const [kind, agentType] of [['implementer', implementer], ['reviewer', reviewer]]) {
      const definition = frontmatter(definitionPath(task, agentType))
      expect(definition).toMatchObject({ name: agentType, effort: 'xhigh', omitClaudeMd: true })
      expect(Object.keys(definition.mcpServers[0])).toEqual([`${task.server}_v2_${kind}`])
    }
    expect(['implementer', 'correctness', 'operations', 'gap-hunt'].map(role => workerAgentType(plugin, task.profile, role))).toEqual([implementer, reviewer, reviewer, reviewer])
  })

  it('removes a definition its receipt lists that this pass does not write, and refuses a receipt that lists a file outside the profile\'s set', () => {
    const task = fixture()
    const setup = setupWorkers(plugin, task.profile)
    const receipt: Record<string, string> = JSON.parse(readFileSync(receiptPath(task), 'utf8'))
    const other = definitionPath(task, `${task.prefix}-reviewer-other`)
    writeFileSync(other, 'another definition\n')
    writeFileSync(receiptPath(task), JSON.stringify({ ...receipt, [other]: 'another definition\n' }))
    expect(setupWorkers(plugin, task.profile).changed).toEqual([other])
    expect(readdirSync(join(task.profile, 'agents')).sort()).toEqual(setup.agents.map(agentType => `${agentType}.md`))
    expect(JSON.parse(readFileSync(receiptPath(task), 'utf8'))).toEqual(receipt)
    const outside = join(task.profile, 'agents', 'notes.md')
    writeFileSync(outside, 'notes\n')
    writeFileSync(receiptPath(task), JSON.stringify({ ...receipt, [outside]: 'notes\n' }))
    expect(() => setupWorkers(plugin, task.profile)).toThrow('Invalid worker ownership ledger')
    expect(readFileSync(outside, 'utf8')).toBe('notes\n')
  })

  it('adopts the definitions a pass wrote before it was interrupted ahead of its receipt write, never a user edit', () => {
    const task = fixture()
    setupWorkers(movedInstall(task), task.profile)
    const earlierReceipt = readFileSync(receiptPath(task))
    const setup = setupWorkers(plugin, task.profile)
    const installed = Object.fromEntries(setup.agents.map(agentType => [definitionPath(task, agentType), readFileSync(definitionPath(task, agentType), 'utf8')]))
    writeFileSync(receiptPath(task), earlierReceipt)
    expect(setupWorkers(plugin, task.profile).changed).toEqual([])
    expect(JSON.parse(readFileSync(receiptPath(task), 'utf8'))).toEqual(installed)
    for (const [path, content] of Object.entries(installed)) expect(readFileSync(path, 'utf8')).toBe(content)
    // An interrupted template refresh: the receipt still lists the content the earlier template wrote.
    const [implementer] = Object.keys(installed)
    writeFileSync(receiptPath(task), JSON.stringify({ ...installed, [implementer]: `${installed[implementer]}earlier template\n` }))
    expect(setupWorkers(plugin, task.profile).changed).toEqual([])
    writeFileSync(implementer, `${installed[implementer]}user edit\n`)
    writeFileSync(receiptPath(task), earlierReceipt)
    expect(() => setupWorkers(plugin, task.profile)).toThrow(`Worker definition has user edits: ${implementer}`)
  })

  it('takes over what an interrupted pass wrote when the next pass installs from another plugin root', () => {
    const task = fixture()
    interrupt.before = receiptPath(task)
    expect(() => setupWorkers(plugin, task.profile)).toThrow('interrupted')
    expect(existsSync(pendingPath(task))).toBe(true)
    interrupt.before = undefined
    const moved = movedInstall(task)
    const setup = setupWorkers(moved, task.profile)
    for (const agentType of setup.agents) expect(readFileSync(definitionPath(task, agentType), 'utf8')).toContain(join(moved, 'scripts/worker-mcp.ts'))
    expect(Object.keys(JSON.parse(readFileSync(receiptPath(task), 'utf8'))).sort()).toEqual(setup.agents.map(agentType => definitionPath(task, agentType)).sort())
    expect(existsSync(pendingPath(task))).toBe(false)
  })

  it('takes over the files of a pass interrupted again before it rewrote them', () => {
    const task = fixture()
    const implementer = definitionPath(task, `${task.prefix}-implementer-v2`)
    interrupt.before = receiptPath(task)
    expect(() => setupWorkers(plugin, task.profile)).toThrow('interrupted')
    // The second pass records its own contents, then stops before rewriting the first definition.
    interrupt.before = implementer
    expect(() => setupWorkers(movedInstall(task, 'second-install'), task.profile)).toThrow('interrupted')
    expect(readFileSync(implementer, 'utf8')).toContain(join(plugin, 'scripts/worker-mcp.ts'))
    interrupt.before = undefined
    const third = movedInstall(task, 'third-install')
    setupWorkers(third, task.profile)
    expect(readFileSync(implementer, 'utf8')).toContain(join(third, 'scripts/worker-mcp.ts'))
    expect(existsSync(pendingPath(task))).toBe(false)
  })

  it('removes a file only the record of an interrupted pass vouches for', () => {
    const task = fixture()
    interrupt.before = receiptPath(task)
    expect(() => setupWorkers(movedInstall(task), task.profile)).toThrow('interrupted')
    interrupt.before = undefined
    // No receipt lists the two files, and a pass from this plugin root would write other contents.
    expect(existsSync(receiptPath(task))).toBe(false)
    const written = ['implementer', 'reviewer'].map(kind => definitionPath(task, `${task.prefix}-${kind}-v2`))
    for (const path of written) expect(readFileSync(path, 'utf8')).not.toContain(join(plugin, 'scripts/worker-mcp.ts'))
    expect(setupWorkers(plugin, task.profile, true).changed).toEqual(written)
    expect(readdirSync(join(task.profile, 'agents'))).toEqual([])
    expect(existsSync(pendingPath(task))).toBe(false)
  })

  it('removes every owned definition and the receipt on remove', () => {
    const task = fixture()
    const installed = setupWorkers(plugin, task.profile)
    expect(existsSync(receiptPath(task))).toBe(true)
    const removed = setupWorkers(plugin, task.profile, true)
    expect(removed.changed.sort()).toEqual(installed.agents.map(agentType => definitionPath(task, agentType)).sort())
    expect(readdirSync(join(task.profile, 'agents'))).toEqual([])
    expect(existsSync(receiptPath(task))).toBe(false)
  })

  it('still refuses a user edit to a file an interrupted pass wrote', () => {
    const task = fixture()
    interrupt.before = receiptPath(task)
    expect(() => setupWorkers(plugin, task.profile)).toThrow('interrupted')
    interrupt.before = undefined
    const implementer = definitionPath(task, `${task.prefix}-implementer-v2`)
    writeFileSync(implementer, `${readFileSync(implementer, 'utf8')}user edit\n`)
    expect(() => setupWorkers(movedInstall(task), task.profile)).toThrow(`Worker definition has user edits: ${implementer}`)
    expect(() => setupWorkers(plugin, task.profile, true)).toThrow(`Worker definition has user edits: ${implementer}`)
  })
})

describe('the worker Bash hook and the vitest lock', () => {
  type HookDecision = { permissionDecision: string; permissionDecisionReason: string } | undefined

  function bashHook(task: Fixture, kind: 'implementer' | 'reviewer', pluginRoot = plugin) {
    setupWorkers(pluginRoot, task.profile)
    const definition = frontmatter(definitionPath(task, workerAgentType(pluginRoot, task.profile, kind)))
    return definition.hooks.PreToolUse[0].hooks[0] as { command: string; timeout: number }
  }

  const hookInput = (command: string, cwd?: string) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...(cwd ? { cwd } : {}) })
  const runHook = (hook: string, input: string, timeout?: number) => spawnSync('/bin/sh', ['-c', hook], { input, encoding: 'utf8', ...(timeout ? { timeout } : {}) })

  function decide(hook: string, command: string, cwd?: string): HookDecision {
    const result = runHook(hook, hookInput(command, cwd))
    expect(result, command).toMatchObject({ status: 0, stderr: '' })
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : undefined
  }

  /** A plugin copy whose vitest analysis module is `source` and whose path guard is the plugin's own. */
  function installWithVitestGuard(task: Fixture, source: string) {
    const moved = movedInstall(task)
    mkdirSync(join(moved, 'hooks'), { recursive: true })
    writeFileSync(join(moved, 'hooks', 'vitest-guard.mjs'), source)
    writeFileSync(join(moved, 'hooks', 'path-guard.mjs'), `export * from ${JSON.stringify(pathToFileURL(join(plugin, 'hooks', 'path-guard.mjs')).href)}\n`)
    return moved
  }

  /** A plugin copy with the plugin's own hook modules. */
  function installWithHooks(task: Fixture) {
    const moved = movedInstall(task)
    mkdirSync(join(moved, 'hooks'), { recursive: true })
    for (const module of ['path-guard.mjs', 'vitest-guard.mjs']) writeFileSync(join(moved, 'hooks', module), readFileSync(join(plugin, 'hooks', module)))
    return moved
  }

  const NEVER_SETTLING_GUARD = 'await new Promise(r => setTimeout(r, 60_000)); export function analyzeBash() { return { hits: [{}] } }\n'
  const IMMEDIATE_GUARD = 'export function analyzeBash() { return { hits: [{}] } }\n'

  /** A checkout whose package has a vitest test script and a lint script. */
  function checkout(task: Fixture) {
    mkdirSync(join(task.checkout, 'packages', 'x'), { recursive: true })
    writeFileSync(join(task.checkout, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run --maxWorkers=2', lint: 'eslint .' } }))
    return task.checkout
  }

  const wrapperPrefix = (role: string) => shellWords(process.execPath, '--import', join(plugin, 'scripts/node_modules/tsx/dist/loader.mjs'), join(plugin, 'scripts/downbeat.ts'), 'exclusive', '--role', role, '--')
  const suggestedCommand = (decision: HookDecision) => /Run `(.+)` instead/s.exec(decision?.permissionDecisionReason ?? '')?.[1]

  it('denies a vitest start outside the wrapper and names the wrapped command, which the same hook then allows', () => {
    const task = fixture()
    const cwd = checkout(task)
    const { command: hook } = bashHook(task, 'implementer')
    const original = 'cd packages/x && ./node_modules/.bin/vitest run a.test.ts'
    const denied = decide(hook, original, cwd)
    expect(denied).toMatchObject({ permissionDecision: 'deny' })
    const suggested = suggestedCommand(denied)
    expect(suggested).toBe(`${wrapperPrefix('implementer')} bash -c 'cd packages/x && ./node_modules/.bin/vitest run a.test.ts'`)
    expect(denied?.permissionDecisionReason).toContain('Exit 75 means the lock stayed busy')
    expect(decide(hook, suggested ?? '', cwd)).toBeUndefined()
  })

  it('allows a command wrapped in downbeat.ts exclusive and commands that start no vitest, and still denies git reset', () => {
    const task = fixture()
    const cwd = checkout(task)
    const { command: hook } = bashHook(task, 'implementer')
    for (const command of [`cd packages/x && ${wrapperPrefix('implementer')} ./node_modules/.bin/vitest run a.test.ts`, 'node ../../scripts/downbeat.ts exclusive -- npx vitest run a.test.ts', 'npm run lint', 'git status --porcelain']) {
      expect(decide(hook, command, cwd), command).toBeUndefined()
    }
    for (const command of ['npm test', 'npx vitest run a.test.ts', `${wrapperPrefix('implementer')} true && npx vitest run`, "bash -c 'npx vitest run'"]) {
      expect(decide(hook, command, cwd), command).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('downbeat.ts\' \'exclusive\'') })
    }
    expect(decide(hook, 'git reset --hard', cwd)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('git show <DIFF BASE>:<path>') })
  })

  it('names the reviewer role in a reviewer definition, and reads a call without a cwd from the hook\'s own directory', () => {
    const task = fixture()
    const { command: hook } = bashHook(task, 'reviewer')
    expect(suggestedCommand(decide(hook, './node_modules/.bin/vitest run a.test.ts'))).toBe(`${wrapperPrefix('reviewer')} bash -c './node_modules/.bin/vitest run a.test.ts'`)
  })

  it('decides a long command well inside the hook timeout', () => {
    const task = fixture()
    const cwd = checkout(task)
    const hook = bashHook(task, 'implementer')
    const long = `${'echo chunk && '.repeat(20_000)}npx vitest run a.test.ts`
    const start = Date.now()
    expect(decide(hook.command, long, cwd)).toMatchObject({ permissionDecision: 'deny' })
    expect(Date.now() - start).toBeLessThan(5_000)
    expect(hook.timeout).toBe(15)
  })

  it('writes one fail-closed hook for Bash, Write and Edit into every definition, and leaves the Stop hook fail-open', () => {
    const task = fixture()
    for (const agentType of setupWorkers(plugin, task.profile).agents) {
      const { hooks } = frontmatter(definitionPath(task, agentType))
      expect(hooks.PreToolUse, agentType).toEqual([{ matcher: 'Bash|Write|Edit', hooks: [{ type: 'command', command: expect.any(String), timeout: 15, onFailure: 'block' }] }])
      expect(hooks.Stop[0].hooks[0], agentType).not.toHaveProperty('onFailure')
    }
  })

  it('tells the worker to retry a Bash, Write or Edit call its hook failed to decide, to stop after three such refusals, and never to retry a protected-path denial', () => {
    const task = fixture()
    setupWorkers(plugin, task.profile)
    for (const kind of ['implementer', 'reviewer']) {
      const body = readFileSync(definitionPath(task, workerAgentType(plugin, task.profile, kind)), 'utf8').split('---')[2]
      expect(body).toContain('explicitly cd there in shell commands. If Claude Code refuses a Bash, Write or Edit call because this agent\'s hook timed out or failed, or the guard could not read the call, run it again; after three such refusals in a row, stop retrying and report it in your result. Never retry a denial that names a protected path. This session runs')
    }
  })

  it('keeps the frontmatter tools list to the role\'s built-in tools and its scoped worker server', () => {
    const task = fixture()
    setupWorkers(plugin, task.profile)
    for (const [kind, builtins] of [['implementer', ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit']], ['reviewer', ['Read', 'Grep', 'Glob', 'Bash']]] as const) {
      const scoped = `mcp__${task.server}_v2_${kind}`
      expect(frontmatter(definitionPath(task, workerAgentType(plugin, task.profile, kind))).tools).toEqual([...builtins, `${scoped}__bind`, `${scoped}__call`, `${scoped}__complete`])
    }
    expect(WORKER_GUARDED_TOOLS).toBe('Bash|Write|Edit')
  })

  it('builds the VITEST line from the wrapper prefix the hook\'s deny text names, byte for byte', () => {
    const task = fixture()
    const install = installWithHooks(task)
    const node = join(task.root, 'node')
    symlinkSync(process.execPath, node)
    // A receipt whose definitions ran another node makes setup keep that node, so the line cannot borrow this process's.
    mkdirSync(join(task.profile, 'downbeat'), { recursive: true })
    writeFileSync(receiptPath(task), JSON.stringify({ [definitionPath(task, `${task.prefix}-implementer-v2`)]: `---\nmcpServers:\n  - earlier:\n      command: ${node}\n---\n` }))
    setupWorkers(install, task.profile)
    for (const kind of ['implementer', 'reviewer'] as const) {
      const [, header, body] = readFileSync(definitionPath(task, workerAgentType(install, task.profile, kind)), 'utf8').split('---')
      const vitestLine = body.split('\n').filter(line => line.startsWith('VITEST: '))
      expect(vitestLine, kind).toHaveLength(1)
      const linePrefix = /^VITEST: from your first vitest call, run it as `(.+) bash -c '<command>'`, /.exec(vitestLine[0])?.[1]
      const hook = parse(header).hooks.PreToolUse[0].hooks[0].command
      const denyPrefix = /Run `(.+) bash -c '\.\/node_modules\/\.bin\/vitest run a\.test\.ts'` instead/.exec(decide(hook, './node_modules/.bin/vitest run a.test.ts', task.root)?.permissionDecisionReason ?? '')?.[1]
      expect(linePrefix, kind).toBe(denyPrefix)
      expect(linePrefix, kind).toBe(shellWords(node, '--import', join(install, 'scripts/node_modules/tsx/dist/loader.mjs'), join(install, 'scripts/downbeat.ts'), 'exclusive', '--role', kind, '--'))
    }
  })

  it('lets a Write or Edit call past the git check and the vitest analysis, which judge only Bash', () => {
    const task = fixture()
    const cwd = checkout(task)
    const { command: hook } = bashHook(task, 'implementer', installWithVitestGuard(task, IMMEDIATE_GUARD))
    for (const tool_name of ['Write', 'Edit']) {
      const tool_input = { file_path: join(cwd, 'notes.md'), content: 'git reset --hard', command: 'git reset --hard && npx vitest run', old_string: 'a', new_string: 'b' }
      expect(runHook(hook, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd })), tool_name).toMatchObject({ status: 0, stdout: '', stderr: '' })
    }
    expect(decide(hook, 'npm run lint', cwd)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('vitest runs only under the host\'s vitest lock') })
    expect(decide(hook, 'git reset --hard', cwd)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('git show <DIFF BASE>:<path>') })
  })

  it.each(['not json', 'null', '[1]'])('denies a call whose hook input %j it cannot read, exiting 0', input => {
    const task = fixture()
    const { command: hook } = bashHook(task, 'implementer')
    const result = runHook(hook, input)
    expect(result).toMatchObject({ status: 0, stderr: '' })
    const decision = JSON.parse(result.stdout).hookSpecificOutput
    expect(decision.permissionDecision).toBe('deny')
    expect(decision.permissionDecisionReason.startsWith(`${WORKER_GUARD_UNREADABLE} `)).toBe(true)
    expect(decide(hook, 'git status --porcelain')).toBeUndefined()
  })

  it('allows a call once the vitest analysis outlasts its deadline, and still denies git reset at once', () => {
    const task = fixture()
    const cwd = checkout(task)
    const { command: hook } = bashHook(task, 'implementer', installWithVitestGuard(task, NEVER_SETTLING_GUARD))
    const start = Date.now()
    const allowed = runHook(hook, hookInput('npm run lint', cwd), 14_000)
    const elapsed = Date.now() - start
    expect(allowed).toMatchObject({ status: 0, signal: null, stdout: '', stderr: '' })
    expect(elapsed).toBeGreaterThanOrEqual(WORKER_VITEST_ANALYSIS_MS - 500)
    expect(elapsed).toBeLessThanOrEqual(WORKER_VITEST_ANALYSIS_MS + 4000)
    const denyStart = Date.now()
    expect(decide(hook, 'git reset --hard', cwd)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('git show <DIFF BASE>:<path>') })
    expect(Date.now() - denyStart).toBeLessThan(2000)
  }, 30_000)

  it('denies a vitest start that an analysis answering at once reports', () => {
    const task = fixture()
    const cwd = checkout(task)
    const { command: hook } = bashHook(task, 'implementer', installWithVitestGuard(task, IMMEDIATE_GUARD))
    expect(decide(hook, 'npm run lint', cwd)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('vitest runs only under the host\'s vitest lock') })
  })

  it('tells the worker how long a wrapped run may take and allows a wrapped command that sets the limit', () => {
    const task = fixture()
    const cwd = checkout(task)
    const { command: hook } = bashHook(task, 'implementer')
    const reason = decide(hook, './node_modules/.bin/vitest run a.test.ts', cwd)?.permissionDecisionReason ?? ''
    for (const phrase of ['timeout of 600000', 'DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS', 'the wrapper ends the command\'s process group and exits 124', 'moved to the background']) expect(reason).toContain(phrase)
    expect(reason.split('` instead')).toHaveLength(2)
    expect(decide(hook, `DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS=900 ${wrapperPrefix('implementer')} ./node_modules/.bin/vitest run a.test.ts`, cwd)).toBeUndefined()
  })

  it('writes no frontmatter text that contains the definition delimiter', () => {
    const task = fixture()
    setupWorkers(plugin, task.profile)
    for (const kind of ['implementer', 'reviewer']) expect(readFileSync(definitionPath(task, workerAgentType(plugin, task.profile, kind)), 'utf8').split('---')).toHaveLength(3)
  })
})
