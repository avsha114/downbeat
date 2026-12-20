import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { bindSession, checkpoint } from '../checkpoint.js'
import { fixturePlan } from '../fixtures.js'
import { prepare } from '../runner.js'

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const hooks = join(plugin, 'hooks')
const SESSION = '0b8f6c1e-3d2a-4f5b-9c7d-1e2f3a4b5c6d'
const NOW = Date.parse('2026-10-02T03:00:00.000Z')
const CONSTRAINTS = '## STANDING CONSTRAINTS\n\n- Never merge without asking.\n- Keep **billing** names; quote `as written`.'
const resumeState = (header = '- engine: workflow\n- next action: integrate', constraints = CONSTRAINTS) => `# Orchestrate resume state\n\n${header}\n\n${constraints}\n`
const COMPACTED = { session_id: SESSION, transcript_path: '/tmp/session.jsonl', cwd: '/tmp', hook_event_name: 'SessionStart', source: 'compact' }

const VERSION: string = JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')).version
const AGENT = process.env.AI_AGENT

const roots: string[] = []
beforeEach(() => { process.env.AI_AGENT = 'claude-code_2-1-288_harness' })
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  if (AGENT === undefined) delete process.env.AI_AGENT; else process.env.AI_AGENT = AGENT
})
const temporary = (prefix: string) => { const root = mkdtempSync(join(tmpdir(), prefix)); roots.push(root); return root }

function fixture(state: string | null = resumeState(), pluginRoot = plugin, sessionId = SESSION) {
  const root = temporary('downbeat-resume-hook-')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(fixturePlan())); git('add', '.'); git('commit', '-m', 'initial')
  const profile = join(root, 'profile')
  mkdirSync(profile)
  const { runDir } = prepare(join(root, 'plan.yaml'), root)
  if (state !== null) writeFileSync(join(runDir, 'resume-state.md'), state)
  bindSession(profile, sessionId, runDir, pluginRoot, NOW)
  return { profile, runDir }
}

const bindingPath = (profile: string) => join(profile, 'downbeat', 'sessions', `${SESSION}.run.json`)
const binding = (profile: string) => JSON.parse(readFileSync(bindingPath(profile), 'utf8'))
/** A binding that names no rules. */
function withoutRules(profile: string) {
  const { rules, ...unruled } = binding(profile)
  writeFileSync(bindingPath(profile), JSON.stringify(unruled))
}

/** A plugin root that installs downbeat at `version`. */
function install(version: string): string {
  const root = temporary('downbeat-install-')
  writeFileSync(join(root, 'orchestrate-plan.config.json'), readFileSync(join(plugin, 'orchestrate-plan.config.json')))
  mkdirSync(join(root, '.claude-plugin'))
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'downbeat', version }))
  return root
}

function runHook(profile: string, input: object, command = [process.execPath, join(hooks, 'resume-context.mjs')], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(command[0], command.slice(1), { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: profile, ...env } })
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

function injected(stdout: string): string {
  const output = JSON.parse(stdout)
  expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart')
  return output.hookSpecificOutput.additionalContext
}

const opening = (runDir: string) => `DOWNBEAT RESUME STATE (session ${SESSION}, run ${runDir})`
const statusCommand = (runDir: string, root = plugin) => `\`npx tsx "${root}/scripts/downbeat.ts" status "${runDir}"\``
const rules = (root = plugin) => `re-read with the Read tool ${root}/commands/orchestrate.md, ${root}/runtime/parent-checkpoint.md and any runtime module you were following, before dispatch.`
const pointer = (runDir: string, root = plugin) => `Run state is authoritative in ${runDir}/resume-state.md and ${statusCommand(runDir, root)}; read both, and ${rules(root)}`
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString()
const record = (minutes: number) => `- ${at(minutes)} checkpoint fallback [downbeat ${VERSION}, Claude Code 2.1.288]: no checkpoint mod heartbeat`
const notice = (changes: string, sources: string) => `Versions changed: ${changes}. Before running any command recorded in resume-state.md, read the entries in between in ${sources}, then re-validate the command.`
// A version notice names the install's CHANGELOG.md when the install ships one.
const CHANGELOG = existsSync(join(plugin, 'CHANGELOG.md')) ? join(plugin, 'CHANGELOG.md') : "downbeat's CHANGELOG.md"

describe('SessionStart compact hook', () => {
  it('re-injects the header, the standing constraints verbatim and the latest three checkpoint records of the bound run', () => {
    const task = fixture()
    for (const minutes of [1, 2, 3, 4]) checkpoint(task.runDir, { pluginRoot: plugin, profileDir: task.profile, sessionId: SESSION, now: NOW + minutes * 60_000 })
    expect(injected(runHook(task.profile, COMPACTED))).toBe([
      opening(task.runDir),
      `# Orchestrate resume state\n\n- engine: workflow\n- next action: integrate\n- session: ${SESSION}`,
      CONSTRAINTS,
      `## Checkpoint records (latest 3)\n\n${record(2)}\n${record(3)}\n${record(4)}`,
      pointer(task.runDir),
    ].join('\n\n'))
  })

  it.each([
    ['in a subagent', { agent_id: 'agent-1', agent_type: 'Explore' }],
    ['when the session starts fresh', { source: 'startup' }],
    ['when the session resumes', { source: 'resume' }],
    ['in a session bound to no run', { session_id: 'another-session' }],
  ])('stays silent %s', (_case, fields) => {
    const task = fixture()
    expect(runHook(task.profile, { ...COMPACTED, ...fields })).toBe('')
  })

  it('reads no binding through a session id that is not a plain file name', () => {
    const task = fixture()
    bindSession(task.profile, 'other', task.runDir, plugin, NOW)
    expect(runHook(task.profile, { ...COMPACTED, session_id: '../sessions/other' })).toBe('')
  })

  it('stays silent once the bound run is merged', () => {
    const task = fixture()
    const journal = join(task.runDir, 'run.json')
    writeFileSync(journal, JSON.stringify({ ...JSON.parse(readFileSync(journal, 'utf8')), status: 'merged' }))
    expect(runHook(task.profile, COMPACTED)).toBe('')
  })

  it('stays silent for a bound run whose journal is not version 2', () => {
    const task = fixture()
    expect(injected(runHook(task.profile, COMPACTED))).toContain(opening(task.runDir))
    const journal = join(task.runDir, 'run.json')
    writeFileSync(journal, JSON.stringify({ ...JSON.parse(readFileSync(journal, 'utf8')), version: 1 }))
    expect(runHook(task.profile, COMPACTED)).toBe('')
  })

  it('stays silent when the binding names a relative run directory', () => {
    const task = fixture()
    const binding = join(task.profile, 'downbeat', 'sessions', `${SESSION}.run.json`)
    // Relative to the directory the hook runs in, so only the absolute-path rule keeps it out.
    writeFileSync(binding, JSON.stringify({ ...JSON.parse(readFileSync(binding, 'utf8')), runDir: relative(process.cwd(), task.runDir) }))
    expect(runHook(task.profile, COMPACTED)).toBe('')
  })

  it('stays silent on input it cannot parse', () => {
    const task = fixture()
    const result = spawnSync(process.execPath, [join(hooks, 'resume-context.mjs')], { input: 'not json', encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile } })
    expect([result.status, result.stdout, result.stderr]).toEqual([0, '', ''])
  })

  it('injects only the file path and the read instruction when the constraints alone exceed the context limit', () => {
    const constraints = `## STANDING CONSTRAINTS\n\n${Array.from({ length: 90 }, (_, index) => `- Constraint ${index}: ${'x'.repeat(100)}`).join('\n')}`
    const task = fixture(resumeState(undefined, constraints))
    const stdout = runHook(task.profile, COMPACTED)
    expect(stdout.length).toBeLessThan(9000)
    expect(injected(stdout)).toBe(`${opening(task.runDir)}\n\n${pointer(task.runDir)}`)
  })

  it('drops long checkpoint records before the header and the constraints', () => {
    const records = [1, 2, 3].map(minutes => `- ${at(minutes)} checkpoint fallback: ${'r'.repeat(2500)}`).join('\n')
    const task = fixture(`${resumeState()}\n## Checkpoint records\n\n${records}\n`)
    const context = injected(runHook(task.profile, COMPACTED))
    expect(context).toBe([opening(task.runDir), '# Orchestrate resume state\n\n- engine: workflow\n- next action: integrate', CONSTRAINTS, pointer(task.runDir)].join('\n\n'))
  })

  it('drops a long header before the constraints, keeping them whole', () => {
    const task = fixture(resumeState(`- notes: ${'h'.repeat(6000)}`, `${CONSTRAINTS}\n${'- Keep this whole.\n'.repeat(150).trimEnd()}`))
    const context = injected(runHook(task.profile, COMPACTED))
    expect(context).toBe([opening(task.runDir), `${CONSTRAINTS}\n${'- Keep this whole.\n'.repeat(150).trimEnd()}`, pointer(task.runDir)].join('\n\n'))
    expect(context.length).toBeLessThanOrEqual(8000)
  })

  it('leads with a version notice when the bound install or Claude Code changed since the session loaded the rules, as the resumed checkpoint does', () => {
    process.env.AI_AGENT = 'claude-code_2-1-287_agent'
    const old = install('0.0.1')
    const task = fixture(resumeState(), old)
    checkpoint(task.runDir, { pluginRoot: old, profileDir: task.profile, sessionId: SESSION, now: NOW })
    process.env.AI_AGENT = 'claude-code_2-1-288_harness'
    // This plugin runs the hook; the install it judges is the bound one its pointer names.
    expect(injected(runHook(task.profile, COMPACTED))).toBe([
      notice('Claude Code 2.1.287 → 2.1.288', 'the Claude Code release notes'),
      opening(task.runDir),
      `# Orchestrate resume state\n\n- engine: workflow\n- next action: integrate\n- session: ${SESSION}`,
      CONSTRAINTS,
      `## Checkpoint records (latest 1)\n\n- ${at(0)} checkpoint fallback [downbeat 0.0.1, Claude Code 2.1.287]: no checkpoint mod heartbeat`,
      pointer(task.runDir, old),
    ].join('\n\n'))
    writeFileSync(join(old, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'downbeat', version: '0.0.2' }))
    writeFileSync(join(old, 'CHANGELOG.md'), '# Changelog\n')
    expect(injected(runHook(task.profile, COMPACTED)).split('\n\n')[0]).toBe(notice('downbeat 0.0.1 → 0.0.2', join(old, 'CHANGELOG.md')))
    expect(checkpoint(task.runDir, { pluginRoot: old, profileDir: task.profile, sessionId: SESSION, resumed: true, now: NOW + 60_000 })).not.toHaveProperty('versionNotice')
  })

  it('leads with a version notice when another session wrote the resume state under an older install or Claude Code, and says it once', () => {
    process.env.AI_AGENT = 'claude-code_2-1-287_agent'
    const old = install('0.0.1')
    const task = fixture(resumeState(), old, 'earlier-session')
    checkpoint(task.runDir, { pluginRoot: old, profileDir: task.profile, sessionId: 'earlier-session', now: NOW })
    // After the update this session resumes the run and dispatches, then compacts before its own first checkpoint.
    process.env.AI_AGENT = 'claude-code_2-1-288_agent'
    bindSession(task.profile, SESSION, task.runDir, plugin, NOW + 60_000)
    expect(injected(runHook(task.profile, COMPACTED))).toBe([
      notice(`downbeat 0.0.1 → ${VERSION}, Claude Code 2.1.287 → 2.1.288`, `${CHANGELOG} and the Claude Code release notes`),
      opening(task.runDir),
      '# Orchestrate resume state\n\n- engine: workflow\n- next action: integrate\n- session: earlier-session',
      CONSTRAINTS,
      `## Checkpoint records (latest 1)\n\n- ${at(0)} checkpoint fallback [downbeat 0.0.1, Claude Code 2.1.287]: no checkpoint mod heartbeat`,
      pointer(task.runDir),
    ].join('\n\n'))
    expect(injected(runHook(task.profile, COMPACTED))).toMatch(/^DOWNBEAT RESUME STATE/)
  })

  it('names the install the rules were loaded under though a checkpoint after an in-place update records the new one, and says it once', () => {
    const old = install('0.0.1')
    const task = fixture(resumeState(), old)
    checkpoint(task.runDir, { pluginRoot: old, profileDir: task.profile, sessionId: SESSION, now: NOW })
    // Updated in place: the next dispatch rebinds, and the checkpoint before compaction records the new install.
    bindSession(task.profile, SESSION, task.runDir, plugin, NOW)
    checkpoint(task.runDir, { pluginRoot: plugin, profileDir: task.profile, sessionId: SESSION, now: NOW + 60_000 })
    expect(injected(runHook(task.profile, COMPACTED)).split('\n\n')[0]).toBe(notice(`downbeat 0.0.1 → ${VERSION}`, CHANGELOG))
    // The parent re-reads the rules after every compaction, so neither the next one nor a resumed checkpoint repeats it.
    checkpoint(task.runDir, { pluginRoot: plugin, profileDir: task.profile, sessionId: SESSION, now: NOW + 120_000 })
    expect(injected(runHook(task.profile, COMPACTED))).toMatch(/^DOWNBEAT RESUME STATE/)
    expect(checkpoint(task.runDir, { pluginRoot: plugin, profileDir: task.profile, sessionId: SESSION, resumed: true, now: NOW + 180_000 })).not.toHaveProperty('versionNotice')
  })

  it('names the older install after an in-place update rebinds a binding that names no rules and checkpoints before compaction', () => {
    const root = install('0.0.1')
    const task = fixture(resumeState(), root)
    checkpoint(task.runDir, { pluginRoot: root, profileDir: task.profile, sessionId: SESSION, now: NOW })
    withoutRules(task.profile)
    writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'downbeat', version: '0.0.2' }))
    bindSession(task.profile, SESSION, task.runDir, root, NOW + 60_000)
    checkpoint(task.runDir, { pluginRoot: root, profileDir: task.profile, sessionId: SESSION, now: NOW + 120_000 })
    expect(injected(runHook(task.profile, COMPACTED)).split('\n\n')[0]).toBe(notice('downbeat 0.0.1 → 0.0.2', "downbeat's CHANGELOG.md"))
  })

  it.each([
    ['nothing changed', `[downbeat ${VERSION}, Claude Code 2.1.288]`, { plugin: 'downbeat', version: VERSION, claudeCode: '2.1.288' }],
    ['the record names no versions', undefined, undefined],
    ['another install wrote the record', '[downbeat-dev 0.0.1, Claude Code 2.1.287]', undefined],
  ])('adds no version notice from a binding that names no rules when %s', (_case, versions, rules) => {
    const task = fixture(`${resumeState()}\n## Checkpoint records\n\n- ${at(1)} checkpoint mod${versions ? ` ${versions}` : ''}: compaction requested\n`)
    withoutRules(task.profile)
    expect(injected(runHook(task.profile, COMPACTED))).toMatch(/^DOWNBEAT RESUME STATE/)
    expect(binding(task.profile).rules).toEqual(rules)
  })

  it.each([
    ['names no rules', withoutRules],
    ['names rules without a version', (profile: string) => writeFileSync(bindingPath(profile), JSON.stringify({ ...binding(profile), rules: { plugin: 'downbeat' } }))],
  ])('reads a binding that %s against the latest record, then records the rules the parent re-reads', (_case, rewrite) => {
    const task = fixture(`${resumeState()}\n## Checkpoint records\n\n- ${at(1)} checkpoint fallback [downbeat 0.0.1, Claude Code 2.1.288]: no checkpoint mod heartbeat\n`)
    rewrite(task.profile)
    expect(injected(runHook(task.profile, COMPACTED)).split('\n\n')[0]).toBe(notice(`downbeat 0.0.1 → ${VERSION}`, CHANGELOG))
    expect(binding(task.profile).rules).toEqual({ plugin: 'downbeat', version: VERSION, claudeCode: '2.1.288' })
    expect(injected(runHook(task.profile, COMPACTED))).toMatch(/^DOWNBEAT RESUME STATE/)
  })

  it('adds no version notice for rules another install loaded, and leaves them', () => {
    const task = fixture()
    const rules = { plugin: 'downbeat-dev', version: '0.0.1', claudeCode: '2.1.287' }
    writeFileSync(bindingPath(task.profile), JSON.stringify({ ...binding(task.profile), rules }))
    expect(injected(runHook(task.profile, COMPACTED))).toMatch(/^DOWNBEAT RESUME STATE/)
    expect(binding(task.profile).rules).toEqual(rules)
  })

  it('keeps the version notice first and the context within the limit when the notice tips the excerpt over it', () => {
    const task = fixture(null)
    withoutRules(task.profile)
    const header = '# Orchestrate resume state\n\n- engine: workflow'
    const last = `- ${at(1)} checkpoint mod [downbeat 0.0.1]: compaction requested`
    const fitted = [opening(task.runDir), header, CONSTRAINTS, `## Checkpoint records (latest 1)\n\n${last}`, pointer(task.runDir)].join('\n\n')
    const constraints = `${CONSTRAINTS}\n- ${'p'.repeat(7999 - fitted.length - 3)}`
    writeFileSync(join(task.runDir, 'resume-state.md'), `${header}\n\n${constraints}\n\n## Checkpoint records\n\n${last}\n`)
    const context = injected(runHook(task.profile, COMPACTED))
    expect(context).toBe([notice(`downbeat 0.0.1 → ${VERSION}`, CHANGELOG), opening(task.runDir), pointer(task.runDir)].join('\n\n'))
    expect(context.length).toBeLessThanOrEqual(8000)
  })

  it('says to read the run status and re-read the bound install\'s rule files before dispatch when the run has no resume state yet, and records them', () => {
    const task = fixture(null, install('0.0.1'))
    const root = install(VERSION)
    bindSession(task.profile, SESSION, task.runDir, root, NOW)
    expect(injected(runHook(task.profile, COMPACTED))).toBe(`${opening(task.runDir)}\n\nRun state is authoritative in ${statusCommand(task.runDir, root)}; read it, and ${rules(root)}`)
    expect(binding(task.profile).rules).toEqual({ plugin: 'downbeat', version: VERSION, claudeCode: '2.1.288' })
  })

  it('runs through the shell wrapper the manifest names, and succeeds silently where node is missing', () => {
    const task = fixture()
    const wrapper = ['/bin/sh', join(hooks, 'run-node.sh'), 'resume-context.mjs']
    expect(injected(runHook(task.profile, COMPACTED, wrapper))).toContain(opening(task.runDir))
    expect(runHook(task.profile, COMPACTED, wrapper, { PATH: temporary('downbeat-no-node-') })).toBe('')
  })

  it('is registered as an exec-form compact command hook beside the mods module', () => {
    const manifest = JSON.parse(readFileSync(join(hooks, 'hooks.json'), 'utf8'))
    expect(manifest.modules).toEqual(['./mods.ts'])
    expect(manifest.hooks.SessionStart).toEqual([{
      matcher: 'compact',
      hooks: [{ type: 'command', command: '/bin/sh', args: ['${CLAUDE_PLUGIN_ROOT}/hooks/run-node.sh', 'resume-context.mjs'], timeout: 10 }],
    }])
  })
})
