import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { bindSession, checkpoint, readHeartbeat, sessionsDirectory } from './checkpoint.js'
import { versionNotice } from './lib/checkpoint-protocol.js'
import { fixturePlan } from './fixtures.js'
import { prepare, status } from './runner.js'

const roots: string[] = []
const plugin = resolve('..')
const SESSION = '0b8f6c1e-3d2a-4f5b-9c7d-1e2f3a4b5c6d'
const NOW = Date.parse('2026-10-02T03:00:00.000Z')
const RESUME_STATE = '# Orchestrate resume state\n\n- engine: workflow\n- next action: integrate\n\n## STANDING CONSTRAINTS\n\n- Never merge without asking.\n'
const VERSION: string = JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')).version
const AGENT = process.env.AI_AGENT
const notice = (changes: string, sources: string) => `Versions changed: ${changes}. Before running any command recorded in resume-state.md, read the entries in between in ${sources}, then re-validate the command.`
// A version notice names the install's CHANGELOG.md when the install ships one.
const CHANGELOG = existsSync(join(plugin, 'CHANGELOG.md')) ? join(plugin, 'CHANGELOG.md') : "downbeat's CHANGELOG.md"
beforeEach(() => { process.env.AI_AGENT = 'claude-code_2-1-288_agent' })
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  if (AGENT === undefined) delete process.env.AI_AGENT; else process.env.AI_AGENT = AGENT
})

function fixture(resumeState: string | null = RESUME_STATE) {
  const root = mkdtempSync(join(tmpdir(), 'parent-checkpoint-')); roots.push(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(fixturePlan())); git('add', '.'); git('commit', '-m', 'initial')
  const profile = join(root, 'profile')
  mkdirSync(profile)
  const { runDir } = prepare(join(root, 'plan.yaml'), root)
  if (resumeState !== null) writeFileSync(join(runDir, 'resume-state.md'), resumeState)
  return { root, profile, runDir }
}
/** The heartbeat the mod of the install named `name` keeps; null, an install without a name, keys none. */
function heartbeat(profile: string, fields: Record<string, unknown> = {}, name: string | null = 'downbeat') {
  mkdirSync(sessionsDirectory(profile), { recursive: true })
  writeFileSync(join(sessionsDirectory(profile), name ? `${SESSION}.${name}.mod.json` : `${SESSION}.mod.json`), JSON.stringify({ protocol: 1, plugin: name ?? 'downbeat', interactive: true, at: new Date(NOW - 10_000).toISOString(), contextTokens: 400_000, ...fields }))
}
/** A plugin root installed under `name` at `version`, or with no manifest. */
function install(name: string | undefined, version = '0.0.0'): string {
  const pluginRoot = mkdtempSync(join(tmpdir(), 'downbeat-install-')); roots.push(pluginRoot)
  writeFileSync(join(pluginRoot, 'orchestrate-plan.config.json'), readFileSync(join(plugin, 'orchestrate-plan.config.json')))
  if (name) {
    mkdirSync(join(pluginRoot, '.claude-plugin'))
    writeFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version }))
  }
  return pluginRoot
}
function userLayer(profile: string, layer: object) {
  writeFileSync(join(profile, 'orchestrate-plan.config.json'), JSON.stringify(layer))
}
const requestPath = (profile: string) => join(sessionsDirectory(profile), `${SESSION}.compact.json`)
const run = (task: { profile: string; runDir: string }, options: { sessionId?: string; resumed?: boolean } = { sessionId: SESSION }) => checkpoint(task.runDir, { pluginRoot: plugin, profileDir: task.profile, now: NOW, ...options })

describe('parent checkpoint', () => {
  it('falls back without a heartbeat and records the mode in the journal and the resume state', () => {
    const task = fixture()
    const result = run(task)
    expect(result).toEqual({ mode: 'fallback', endTurn: false, reason: 'no checkpoint mod heartbeat', resumeState: join(task.runDir, 'resume-state.md') })
    expect(status(task.runDir).events).toEqual([{ kind: 'checkpoint', mode: 'fallback', reason: 'no checkpoint mod heartbeat', at: '2026-10-02T03:00:00.000Z' }])
    expect(readFileSync(join(task.runDir, 'resume-state.md'), 'utf8')).toBe(`# Orchestrate resume state\n\n- engine: workflow\n- next action: integrate\n- session: ${SESSION}\n\n## STANDING CONSTRAINTS\n\n- Never merge without asking.\n\n## Checkpoint records\n\n- 2026-10-02T03:00:00.000Z checkpoint fallback [downbeat ${VERSION}, Claude Code 2.1.288]: no checkpoint mod heartbeat\n`)
    expect(existsSync(requestPath(task.profile))).toBe(false)
  })

  it('keeps one session line and appends each record to its section', () => {
    const task = fixture()
    run(task)
    run(task, { sessionId: 'second-session' })
    const state = readFileSync(join(task.runDir, 'resume-state.md'), 'utf8')
    expect(state.match(/^- session: .*$/gm)).toEqual(['- session: second-session'])
    expect(state.split('## Checkpoint records\n\n')[1]).toBe(`- 2026-10-02T03:00:00.000Z checkpoint fallback [downbeat ${VERSION}, Claude Code 2.1.288]: no checkpoint mod heartbeat\n`.repeat(2))
  })

  it('spells the recorded plugin root as the helper resolves it when both name one directory, and leaves another install alone', () => {
    const real = realpathSync(install('downbeat-dev'))
    const alias = join(mkdtempSync(join(tmpdir(), 'downbeat-profile-')), 'downbeat-dev'); roots.push(dirname(alias))
    symlinkSync(real, alias)
    const other = realpathSync(install('downbeat-dev'))
    const header = (root: string) => RESUME_STATE.replace('- engine: workflow\n', `- engine: workflow\n- Plugin root: ${root}\n`)
    const same = fixture(header(alias))
    checkpoint(same.runDir, { pluginRoot: real, profileDir: same.profile, sessionId: SESSION, now: NOW })
    expect(readFileSync(join(same.runDir, 'resume-state.md'), 'utf8')).toContain(`\n- Plugin root: ${real}\n`)
    const elsewhere = fixture(header(other))
    checkpoint(elsewhere.runDir, { pluginRoot: real, profileDir: elsewhere.profile, sessionId: SESSION, now: NOW })
    expect(readFileSync(join(elsewhere.runDir, 'resume-state.md'), 'utf8')).toContain(`\n- Plugin root: ${other}\n`)
  })

  it('records the running install and Claude Code release, or as much of them as it can read', () => {
    const task = fixture()
    run(task)
    process.env.AI_AGENT = 'another-agent_1-2-3'
    run(task)
    delete process.env.AI_AGENT
    checkpoint(task.runDir, { pluginRoot: install('downbeat-dev', '9.9.9-dev.1'), profileDir: task.profile, sessionId: SESSION, now: NOW })
    checkpoint(task.runDir, { pluginRoot: install(undefined), profileDir: task.profile, sessionId: SESSION, now: NOW })
    expect(readFileSync(join(task.runDir, 'resume-state.md'), 'utf8').split('## Checkpoint records\n\n')[1].split('\n')).toEqual([
      `- 2026-10-02T03:00:00.000Z checkpoint fallback [downbeat ${VERSION}, Claude Code 2.1.288]: no checkpoint mod heartbeat`,
      `- 2026-10-02T03:00:00.000Z checkpoint fallback [downbeat ${VERSION}]: no checkpoint mod heartbeat`,
      '- 2026-10-02T03:00:00.000Z checkpoint fallback [downbeat-dev 9.9.9-dev.1]: no checkpoint mod heartbeat',
      '- 2026-10-02T03:00:00.000Z checkpoint fallback: no checkpoint mod heartbeat',
      '',
    ])
  })

  it('warns on resumption, and only then, when the install or Claude Code changed since the latest record', () => {
    const task = fixture()
    process.env.AI_AGENT = 'claude-code_2-1-287_agent'
    checkpoint(task.runDir, { pluginRoot: install('downbeat', '0.0.1'), profileDir: task.profile, sessionId: SESSION, now: NOW })
    process.env.AI_AGENT = 'claude-code_2-1-288_agent'
    expect(run(task, { sessionId: SESSION, resumed: true }).versionNotice).toBe(notice(`downbeat 0.0.1 → ${VERSION}, Claude Code 2.1.287 → 2.1.288`, `${CHANGELOG} and the Claude Code release notes`))
    process.env.AI_AGENT = 'claude-code_2-1-289_agent'
    expect(run(task, { sessionId: SESSION, resumed: true }).versionNotice).toBe(notice('Claude Code 2.1.288 → 2.1.289', 'the Claude Code release notes'))
    process.env.AI_AGENT = 'claude-code_2-1-288_agent'
    expect(run(task)).not.toHaveProperty('versionNotice')
  })

  it('warns on resumption against the install the session last loaded the rules under, and only once', () => {
    const task = fixture()
    const old = install('downbeat', '0.0.1')
    process.env.AI_AGENT = 'claude-code_2-1-287_agent'
    bindSession(task.profile, SESSION, task.runDir, old, NOW)
    checkpoint(task.runDir, { pluginRoot: old, profileDir: task.profile, sessionId: SESSION, now: NOW })
    // Updated in place: each dispatch rebinds, before and after the checkpoint that records the new install.
    process.env.AI_AGENT = 'claude-code_2-1-288_agent'
    bindSession(task.profile, SESSION, task.runDir, plugin, NOW)
    run(task)
    bindSession(task.profile, SESSION, task.runDir, plugin, NOW)
    expect(run(task, { sessionId: SESSION, resumed: true }).versionNotice).toBe(notice(`downbeat 0.0.1 → ${VERSION}, Claude Code 2.1.287 → 2.1.288`, `${CHANGELOG} and the Claude Code release notes`))
    run(task)
    expect(run(task, { sessionId: SESSION, resumed: true })).not.toHaveProperty('versionNotice')
  })

  it.each([
    ['another session', 'this install', 'earlier-session', 'downbeat', { plugin: 'downbeat', version: '0.0.1', claudeCode: '2.1.287' }, notice(`downbeat 0.0.1 → ${VERSION}, Claude Code 2.1.287 → 2.1.288`, `${CHANGELOG} and the Claude Code release notes`)],
    ['another session', 'another install', 'earlier-session', 'downbeat-dev', { plugin: 'downbeat', version: VERSION, claudeCode: '2.1.288' }, undefined],
    ['this session', 'this install', SESSION, 'downbeat', { plugin: 'downbeat', version: '0.0.1', claudeCode: '2.1.287' }, notice(`downbeat 0.0.1 → ${VERSION}, Claude Code 2.1.287 → 2.1.288`, `${CHANGELOG} and the Claude Code release notes`)],
  ])('binds a run %s checkpointed under %s to the versions it wrote the resume state under, and warns once', (_session, _install, writer, name, rules, expected) => {
    const task = fixture()
    process.env.AI_AGENT = 'claude-code_2-1-287_agent'
    checkpoint(task.runDir, { pluginRoot: install(name, '0.0.1'), profileDir: task.profile, sessionId: writer, now: NOW })
    // After the update this session resumes the run, holding no binding of it: it dispatches, then checkpoints and compacts.
    process.env.AI_AGENT = 'claude-code_2-1-288_agent'
    bindSession(task.profile, SESSION, task.runDir, plugin, NOW)
    expect(JSON.parse(readFileSync(join(sessionsDirectory(task.profile), `${SESSION}.run.json`), 'utf8')).rules).toEqual(rules)
    run(task)
    expect(run(task, { sessionId: SESSION, resumed: true }).versionNotice).toBe(expected)
    expect(run(task, { sessionId: SESSION, resumed: true })).not.toHaveProperty('versionNotice')
  })

  it.each([
    ['another install loaded them', { plugin: 'downbeat-dev', version: '0.0.1' }, undefined, { plugin: 'downbeat-dev', version: '0.0.1' }],
    ['they name no version', { plugin: 'downbeat' }, notice(`downbeat 0.0.1 → ${VERSION}`, CHANGELOG), { plugin: 'downbeat', version: VERSION, claudeCode: '2.1.288' }],
  ])('on resumption, takes a binding\'s rules only when they are this install\'s, when %s', (_case, rules, expected, after) => {
    const task = fixture()
    checkpoint(task.runDir, { pluginRoot: install('downbeat', '0.0.1'), profileDir: task.profile, sessionId: SESSION, now: NOW })
    const binding = join(sessionsDirectory(task.profile), `${SESSION}.run.json`)
    mkdirSync(sessionsDirectory(task.profile), { recursive: true })
    writeFileSync(binding, JSON.stringify({ runDir: task.runDir, pluginRoot: plugin, at: new Date(NOW).toISOString(), rules }))
    expect(run(task, { sessionId: SESSION, resumed: true }).versionNotice).toBe(expected)
    expect(JSON.parse(readFileSync(binding, 'utf8')).rules).toEqual(after)
  })

  it('names downbeat\'s CHANGELOG.md when the install has none of its own', () => {
    expect(versionNotice({ plugin: 'downbeat', version: '0.0.1' }, { plugin: 'downbeat', version: '0.0.2', claudeCode: '2.1.288' })).toBe(notice('downbeat 0.0.1 → 0.0.2', 'downbeat\'s CHANGELOG.md'))
  })

  it.each([
    ['the versions match', (task: ReturnType<typeof fixture>) => { run(task) }],
    ['the latest record names no versions', (task: ReturnType<typeof fixture>) => writeFileSync(join(task.runDir, 'resume-state.md'), `${RESUME_STATE}\n## Checkpoint records\n\n- 2026-10-01T00:00:00.000Z checkpoint mod: compaction requested\n`)],
    ['another install wrote the latest record', (task: ReturnType<typeof fixture>) => { checkpoint(task.runDir, { pluginRoot: install('downbeat-dev', '0.0.1'), profileDir: task.profile, sessionId: SESSION, now: NOW }) }],
    ['the running Claude Code release is unknown', (task: ReturnType<typeof fixture>) => { run(task); delete process.env.AI_AGENT }],
  ])('says nothing about versions on resumption when %s', (_case, prepare) => {
    const task = fixture()
    prepare(task)
    expect(run(task, { sessionId: SESSION, resumed: true })).not.toHaveProperty('versionNotice')
  })

  it('falls back when the session id is missing', () => {
    const task = fixture()
    heartbeat(task.profile)
    expect(run(task, {})).toMatchObject({ mode: 'fallback', endTurn: false, reason: 'CLAUDE_CODE_SESSION_ID is not set' })
    expect(readFileSync(join(task.runDir, 'resume-state.md'), 'utf8')).not.toContain('- session:')
  })

  it('asks the mod to compact at or above the floor and ends the turn', () => {
    const task = fixture()
    heartbeat(task.profile, { contextTokens: 350_000 })
    expect(run(task)).toMatchObject({ mode: 'mod', endTurn: true, reason: 'compaction requested at context 350000 tokens' })
    const request = JSON.parse(readFileSync(requestPath(task.profile), 'utf8'))
    expect(request).toMatchObject({ protocol: 1, plugin: 'downbeat', runDir: task.runDir, pluginRoot: plugin, requestedAt: '2026-10-02T03:00:00.000Z', minParentTokens: 350_000, boundary: 'after 0 dispatches; run ready' })
    expect(request.instructions).toBe(`Run state is authoritative in ${task.runDir}/resume-state.md and downbeat.ts status, so do not restate stage status, worker receipts or file contents. Keep owner instructions, decisions and open questions; drop tool output.`)
    expect(request.resumePrompt).toContain(`Resume orchestrate at ${task.runDir}. FIRST read ${task.runDir}/resume-state.md, especially STANDING CONSTRAINTS`)
    expect(request.resumePrompt).toContain(`Read ${plugin}/commands/orchestrate.md and ${plugin}/runtime/parent-checkpoint.md, then run its checkpoint step with --resumed`)
    expect(status(task.runDir).events?.at(-1)).toMatchObject({ kind: 'checkpoint', mode: 'mod' })
  })

  // Two downbeat installs in one session each load the mod; the request names the install that wrote it.
  it.each([
    ['the manifest name of the install it ran from', 'downbeat-dev'],
    ['no install when the plugin root has no manifest', undefined],
  ])('names %s in the compaction request', (_case, name) => {
    const task = fixture()
    heartbeat(task.profile, {}, name ?? null)
    const pluginRoot = install(name)
    expect(checkpoint(task.runDir, { pluginRoot, profileDir: task.profile, sessionId: SESSION, now: NOW })).toMatchObject({ mode: 'mod', endTurn: true })
    const request = JSON.parse(readFileSync(requestPath(task.profile), 'utf8'))
    expect(request).toMatchObject({ protocol: 1, pluginRoot })
    expect([Object.hasOwn(request, 'plugin'), request.plugin]).toEqual([name !== undefined, name])
  })

  it('trusts only its own install\'s heartbeat when two installs share the session', () => {
    const task = fixture()
    const dev = { pluginRoot: install('downbeat-dev'), profileDir: task.profile, sessionId: SESSION, now: NOW }
    heartbeat(task.profile, {}, 'downbeat')
    expect(checkpoint(task.runDir, dev)).toMatchObject({ mode: 'fallback', endTurn: false, reason: 'no checkpoint mod heartbeat' })
    heartbeat(task.profile, { ended: true }, 'downbeat-dev')
    expect(checkpoint(task.runDir, dev)).toMatchObject({ mode: 'fallback', endTurn: false, reason: 'stale or ended checkpoint mod heartbeat' })
    expect(existsSync(requestPath(task.profile))).toBe(false)
    expect(run(task)).toMatchObject({ mode: 'mod', endTurn: true })
  })

  it.each([
    ['a stale heartbeat', { at: new Date(NOW - 121_000).toISOString() }, 'fallback', 'stale or ended checkpoint mod heartbeat'],
    ['an ended heartbeat', { ended: true }, 'fallback', 'stale or ended checkpoint mod heartbeat'],
    ['another protocol', { protocol: 2 }, 'fallback', 'stale or ended checkpoint mod heartbeat'],
    ['a non-interactive session', { interactive: false }, 'fallback', 'the checkpoint mod heartbeat reports a non-interactive session'],
    ['a context below the floor', { contextTokens: 349_999 }, 'below-floor', 'context 349999 tokens is below parentCompaction.minParentTokens 350000'],
  ])('continues in the same turn for %s', (_case, fields, mode, reason) => {
    const task = fixture()
    heartbeat(task.profile, fields)
    expect(run(task)).toMatchObject({ mode, endTurn: false, reason })
    expect(existsSync(requestPath(task.profile))).toBe(false)
  })

  it('asks for no compaction at a quota stop and lets the parent go straight to the controller, which reports it', () => {
    const task = fixture()
    heartbeat(task.profile)
    let asked = 0
    const stop = { state: 'stop' as const, reason: 'Quota stop: seven_day window at 96% (guards.quota.stopAt 95), resets 2026-10-05T03:00:00.000Z, more than 24 h away.', window: { kind: 'seven_day', percentUsed: 96 }, stopAt: 95 }
    const result = checkpoint(task.runDir, { pluginRoot: plugin, profileDir: task.profile, now: NOW, sessionId: SESSION, quota: () => (asked++, stop) })
    expect(result).toEqual({ mode: 'below-floor', endTurn: false, reason: stop.reason, resumeState: join(task.runDir, 'resume-state.md') })
    expect(asked).toBe(1)
    expect(existsSync(requestPath(task.profile))).toBe(false)
    expect(status(task.runDir).events?.at(-1)).toMatchObject({ kind: 'checkpoint', mode: 'below-floor', reason: stop.reason })
    const warning = { ...stop, state: 'warn' as const, reason: 'Quota warning: seven_day window at 90% (guards.quota.warnAt 85).' }
    expect(checkpoint(task.runDir, { pluginRoot: plugin, profileDir: task.profile, now: NOW, sessionId: SESSION, quota: () => warning })).toMatchObject({ mode: 'mod', endTurn: true })
  })

  it('reads the rate-limit windows a heartbeat carries, and none from a heartbeat that carries none', () => {
    const task = fixture()
    heartbeat(task.profile, { rateLimits: [{ kind: 'seven_day', percentUsed: 91, resetsAt: '2026-10-05T03:00:00.000Z' }, { kind: 'five_hour', percentUsed: -1 }] })
    expect(readHeartbeat(task.profile, SESSION, NOW, 'downbeat')).toEqual({ interactive: true, contextTokens: 400_000, rateLimits: [{ kind: 'seven_day', percentUsed: 91, resetsAt: '2026-10-05T03:00:00.000Z' }] })
    heartbeat(task.profile)
    expect(readHeartbeat(task.profile, SESSION, NOW, 'downbeat')).toEqual({ interactive: true, contextTokens: 400_000 })
  })

  it('accepts a heartbeat time in epoch milliseconds and compacts an unmeasured context', () => {
    const task = fixture()
    heartbeat(task.profile, { at: NOW - 5_000, contextTokens: undefined })
    expect(readHeartbeat(task.profile, SESSION, NOW, 'downbeat')).toEqual({ interactive: true })
    expect(run(task)).toMatchObject({ mode: 'mod', endTurn: true, reason: 'compaction requested at an unmeasured context' })
  })

  it('records disabled when the owner turned parent compaction off', () => {
    const task = fixture()
    heartbeat(task.profile)
    userLayer(task.profile, { parentCompaction: { enabled: false } })
    expect(run(task)).toMatchObject({ mode: 'disabled', endTurn: false, reason: 'parentCompaction is disabled' })
    expect(existsSync(requestPath(task.profile))).toBe(false)
  })

  it('ignores a block the plugin default does not declare', () => {
    const task = fixture()
    heartbeat(task.profile)
    userLayer(task.profile, { unknownBlock: { enabled: false } })
    expect(run(task)).toEqual({ mode: 'mod', endTurn: true, reason: 'compaction requested at context 400000 tokens', resumeState: join(task.runDir, 'resume-state.md') })
    expect(existsSync(requestPath(task.profile))).toBe(true)
  })

  it.each([
    ['without STANDING CONSTRAINTS', '# Orchestrate resume state\n\n- next action: integrate\n', 'has no ## STANDING CONSTRAINTS section'],
    ['that does not exist', null, 'does not exist'],
  ])('refuses a resume state %s and writes nothing', (_case, resumeState, message) => {
    const task = fixture(resumeState)
    heartbeat(task.profile)
    expect(() => run(task)).toThrow(`checkpoint write failed: ${join(task.runDir, 'resume-state.md')} ${message}`)
    expect(existsSync(requestPath(task.profile))).toBe(false)
    expect(status(task.runDir).events).toBeUndefined()
  })

  it('leaves no request and no record behind when another process holds the run lock', () => {
    const task = fixture()
    heartbeat(task.profile)
    writeFileSync(join(task.runDir, 'runner.lock'), String(process.pid))
    expect(() => run(task)).toThrow(`Run is already owned by process ${process.pid}`)
    expect(existsSync(requestPath(task.profile))).toBe(false)
    expect(readFileSync(join(task.runDir, 'resume-state.md'), 'utf8')).toBe(RESUME_STATE)
    expect(status(task.runDir).events).toBeUndefined()
  }, 15_000)

  it('falls back for a session id it cannot use as a file name and stamps no session line', () => {
    const task = fixture()
    expect(run(task, { sessionId: '../escape' })).toMatchObject({ mode: 'fallback', endTurn: false, reason: 'CLAUDE_CODE_SESSION_ID is not a session id' })
    expect(readFileSync(join(task.runDir, 'resume-state.md'), 'utf8')).not.toContain('- session:')
    expect(existsSync(sessionsDirectory(task.profile))).toBe(false)
  })

  it('consumes the request on resumption, reports its outcome and never asks again', () => {
    const task = fixture()
    heartbeat(task.profile)
    run(task)
    const request = JSON.parse(readFileSync(requestPath(task.profile), 'utf8'))
    writeFileSync(requestPath(task.profile), JSON.stringify({ ...request, outcome: { takenAt: NOW + 1_000, compacted: true, tokensBefore: 400_000, tokensAfter: 41_000, submittedAt: NOW + 9_000 } }))
    const later = NOW + 60_000
    heartbeat(task.profile, { at: later - 1_000 })
    const result = checkpoint(task.runDir, { pluginRoot: plugin, profileDir: task.profile, sessionId: SESSION, resumed: true, now: later })
    expect(result).toMatchObject({ mode: 'resumed', endTurn: false, reason: 'resume consumed; compacted 400000->41000' })
    const consumed = JSON.parse(readFileSync(requestPath(task.profile), 'utf8'))
    expect(consumed).toMatchObject({ requestedAt: request.requestedAt, consumedAt: new Date(later).toISOString(), outcome: { compacted: true } })
    expect(status(task.runDir).events?.map(event => event.mode)).toEqual(['mod', 'resumed'])
  })

  it.each([
    [{ takenAt: NOW, compacted: false, skip: 'context 1000 tokens is below the floor', submittedAt: NOW }, 'resume consumed; skipped (context 1000 tokens is below the floor)'],
    [{ takenAt: NOW, compacted: false, error: 'compaction\nrefused', submitError: 'busy' }, 'resume consumed; compaction error: compaction refused; resume submit error: busy'],
    [undefined, 'resume consumed; the checkpoint mod recorded no outcome'],
  ])('folds the mod outcome %j into the resumed record', (outcome, reason) => {
    const task = fixture()
    heartbeat(task.profile)
    run(task)
    const request = JSON.parse(readFileSync(requestPath(task.profile), 'utf8'))
    writeFileSync(requestPath(task.profile), JSON.stringify({ ...request, outcome }))
    expect(run(task, { sessionId: SESSION, resumed: true })).toMatchObject({ mode: 'resumed', reason })
  })

  it('records a resumption with no request for this run', () => {
    const task = fixture()
    expect(run(task, { sessionId: SESSION, resumed: true })).toMatchObject({ mode: 'resumed', endTurn: false, reason: 'resume consumed; no compaction request recorded for this session and run' })
    expect(existsSync(requestPath(task.profile))).toBe(false)
  })

  it('binds a session to its run once and prunes session files older than two weeks', () => {
    const task = fixture()
    const directory = sessionsDirectory(task.profile)
    mkdirSync(directory, { recursive: true })
    const old = join(directory, 'expired.downbeat-dev.mod.json')
    writeFileSync(old, '{}')
    utimesSync(old, new Date(NOW - 15 * 86_400_000), new Date(NOW - 15 * 86_400_000))
    writeFileSync(join(directory, 'recent.run.json'), '{}')
    bindSession(task.profile, SESSION, task.runDir, plugin, NOW)
    bindSession(task.profile, SESSION, task.runDir, plugin, NOW)
    bindSession(task.profile, 'other-session', task.runDir, plugin, NOW)
    expect(JSON.parse(readFileSync(join(task.runDir, 'parent-sessions.json'), 'utf8'))).toEqual([SESSION, 'other-session'])
    // The session that last dispatched comes last: the quota guard asks it whether it is interactive.
    bindSession(task.profile, SESSION, task.runDir, plugin, NOW)
    expect(JSON.parse(readFileSync(join(task.runDir, 'parent-sessions.json'), 'utf8'))).toEqual(['other-session', SESSION])
    const binding = () => JSON.parse(readFileSync(join(directory, `${SESSION}.run.json`), 'utf8'))
    const rules = { plugin: 'downbeat', version: VERSION, claudeCode: '2.1.288' }
    expect(binding()).toEqual({ runDir: task.runDir, pluginRoot: plugin, at: '2026-10-02T03:00:00.000Z', rules })
    // A rebind keeps the rules the session loaded; binding another run, or the run to another install, means they were
    // loaded again, and a rebind of a binding that names no rules starts from the latest record as a fresh one does.
    const other = fixture()
    bindSession(task.profile, SESSION, other.runDir, install('downbeat', '0.0.1'), NOW)
    expect(binding().rules).toEqual({ ...rules, version: '0.0.1' })
    bindSession(task.profile, SESSION, other.runDir, plugin, NOW)
    expect(binding().rules).toEqual({ ...rules, version: '0.0.1' })
    bindSession(task.profile, SESSION, other.runDir, install('downbeat-dev', '0.0.2'), NOW)
    expect(binding().rules).toEqual({ ...rules, plugin: 'downbeat-dev', version: '0.0.2' })
    const { rules: _, ...unruled } = binding()
    writeFileSync(join(directory, `${SESSION}.run.json`), JSON.stringify(unruled))
    writeFileSync(join(other.runDir, 'resume-state.md'), `${RESUME_STATE}\n## Checkpoint records\n\n- 2026-10-02T02:00:00.000Z checkpoint fallback [downbeat 0.0.1, Claude Code 2.1.287]: no checkpoint mod heartbeat\n`)
    bindSession(task.profile, SESSION, other.runDir, plugin, NOW)
    expect(binding().rules).toEqual({ plugin: 'downbeat', version: '0.0.1', claudeCode: '2.1.287' })
    expect(existsSync(old)).toBe(false)
    expect(existsSync(join(directory, 'recent.run.json'))).toBe(true)
    expect(() => bindSession(task.profile, '../escape', task.runDir, plugin, NOW)).toThrow('Invalid session id')
  })

  it('rebinds over a binding that carries a field this release does not write', () => {
    const task = fixture()
    bindSession(task.profile, SESSION, task.runDir, plugin, NOW)
    const path = join(sessionsDirectory(task.profile), `${SESSION}.run.json`)
    const loaded = { ...JSON.parse(readFileSync(path, 'utf8')), rules: { plugin: 'downbeat', version: '0.0.1' } }
    writeFileSync(path, JSON.stringify({ ...loaded, other: ['value'] }))
    bindSession(task.profile, SESSION, task.runDir, plugin, NOW)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(loaded)
  })

  it('binds the session on run and checkpoints through downbeat.ts', () => {
    const task = fixture()
    const cli = (...args: string[]) => spawnSync(join(plugin, 'scripts', 'node_modules', '.bin', 'tsx'), [join(plugin, 'scripts', 'downbeat.ts'), ...args], { cwd: task.root, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile, CLAUDE_CODE_SESSION_ID: SESSION } })
    const dispatched = cli('run', task.runDir)
    expect(dispatched.status, dispatched.stderr).toBe(0)
    expect(JSON.parse(readFileSync(join(sessionsDirectory(task.profile), `${SESSION}.run.json`), 'utf8'))).toMatchObject({ runDir: task.runDir, pluginRoot: plugin })
    expect(JSON.parse(readFileSync(join(task.runDir, 'parent-sessions.json'), 'utf8'))).toEqual([SESSION])
    const settled = cli('checkpoint', task.runDir)
    expect(settled.status, settled.stderr).toBe(0)
    expect(JSON.parse(settled.stdout)).toEqual({ mode: 'fallback', endTurn: false, reason: 'no checkpoint mod heartbeat', resumeState: join(task.runDir, 'resume-state.md') })
    const resumed = cli('checkpoint', task.runDir, '--resumed')
    expect(resumed.status, resumed.stderr).toBe(0)
    expect(JSON.parse(resumed.stdout)).toMatchObject({ mode: 'resumed', endTurn: false })
    expect(cli('checkpoint', task.runDir, '--again').stderr).toContain('Unexpected arguments')
  })

  it('dispatches when the session cannot be bound, reporting the skipped binding', () => {
    const task = fixture()
    const dispatched = spawnSync(join(plugin, 'scripts', 'node_modules', '.bin', 'tsx'), [join(plugin, 'scripts', 'downbeat.ts'), 'run', task.runDir], {
      cwd: task.root, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: task.profile, CLAUDE_CODE_SESSION_ID: '../escape' },
    })
    expect(dispatched.status, dispatched.stderr).toBe(0)
    expect(dispatched.stderr).toContain('downbeat: session binding skipped: Invalid session id "../escape"')
    expect(existsSync(join(task.runDir, 'parent-sessions.json'))).toBe(false)
    expect(existsSync(sessionsDirectory(task.profile)) ? readdirSync(sessionsDirectory(task.profile)) : []).toEqual([])
  })
})
