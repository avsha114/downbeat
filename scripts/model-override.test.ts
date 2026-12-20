import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import {
  assertNoModelOverride, FORCE_VARIABLE, hasStartedWork, modelFamily, modelOverrideRefusal, modelOverrides, parentSessionModel, plannedRoles,
  SUBAGENT_MODEL_VARIABLE, WORKFLOW_MODEL_VARIABLE, type Environment, type StartedRunState,
} from './model-override.js'
import { pipelineItem } from './pipeline.js'
import type { Plan } from './plan.js'
import { prepare, status, type Run } from './runner.js'
import type { Request } from './workflow.js'

const roots: string[] = []
const plugin = resolve('..')
const SESSION = '0b8f6c1e-3d2a-4f5b-9c7d-1e2f3a4b5c6d'
const MIB = 1024 * 1024
const REQUEST_FILE = /^[a-f0-9]{32}\.json$/
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix)); roots.push(directory)
  return directory
}

function fixture() {
  const root = temporaryDirectory('model-override-')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(fixturePlan())); git('add', '.'); git('commit', '-m', 'initial')
  const profile = join(root, 'profile')
  mkdirSync(profile)
  const { runDir } = prepare(join(root, 'plan.yaml'), root)
  return { root, profile, runDir }
}

function cliEnvironment(profile: string, sessionId: string, variables: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const variable of [WORKFLOW_MODEL_VARIABLE, FORCE_VARIABLE, SUBAGENT_MODEL_VARIABLE]) delete env[variable]
  return { ...env, CLAUDE_CONFIG_DIR: profile, CLAUDE_CODE_SESSION_ID: sessionId, ...variables }
}

function downbeat(task: { root: string; profile: string }, sessionId: string, variables: Record<string, string>, ...args: string[]) {
  return spawnSync(join(plugin, 'scripts', 'node_modules', '.bin', 'tsx'), [join(plugin, 'scripts', 'downbeat.ts'), ...args], { cwd: task.root, encoding: 'utf8', env: cliEnvironment(task.profile, sessionId, variables) })
}

function requestFiles(runDir: string): string[] {
  const directory = join(runDir, 'requests')
  return existsSync(directory) ? readdirSync(directory).filter(name => REQUEST_FILE.test(name)) : []
}

const assistant = (model: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'assistant', isSidechain: false, message: { model, content: [] }, ...extra })
const userLine = (length = 10) => JSON.stringify({ type: 'user', isSidechain: false, message: { content: 'x'.repeat(length) } })

function writeTranscript(profile: string, lines: string[], slug = '-tmp-project', sessionId = SESSION): string {
  const directory = join(profile, 'projects', slug)
  mkdirSync(directory, { recursive: true })
  const path = join(directory, `${sessionId}.jsonl`)
  writeFileSync(path, lines.join('\n'))
  return path
}

const NEWEST_MAIN_LOOP_RECORD = assistant('claude-sonnet-5-5', { requestedModel: 'claude-opus-5-5' })
const RECORDS_AFTER_NEWEST = [
  assistant('<synthetic>', { requestedModel: 'claude-haiku-4-5' }),
  assistant('claude-haiku-4-5', { isSidechain: true }),
  userLine(),
]
const TRUNCATED_LINE = '{"type":"assistant","isSidechain":false,"message":{"model":"claude-haiku'

function emptyRun(fields: Partial<StartedRunState> = {}): StartedRunState {
  return { receipts: [], active: {}, status: 'ready', ...fields }
}

const opusOnly = (): Plan => fixturePlan()

function mixedStagePlan(): Plan {
  const plan = fixturePlan()
  plan.stages[0].implementer = { model: 'opus', effort: 'high', mcp: [], repair: { model: 'opus', effort: 'high' } }
  plan.stages[0].reviewers = [{ role: 'documentation-contract', model: 'sonnet', effort: 'low', reason: 'Docs', modelReason: 'Prose only', mcp: [] }]
  return plan
}

function distinctModelPlan(): Plan {
  const plan = fixturePlan()
  const [stage] = plan.stages
  plan.coreReviewer = { model: 'model-core', effort: 'high' }
  plan.stages = [
    { ...stage, id: '1', implementer: { model: 'model-1-implementer', effort: 'high', mcp: [], repair: { model: 'model-1-repair', effort: 'high' } }, reviewers: [{ role: 'security', model: 'model-1-security', effort: 'xhigh', reason: 'Trust boundary', mcp: [] }] },
    { ...stage, id: '2', dependsOn: ['1'], implementer: { model: 'model-2-implementer', effort: 'high', mcp: [] }, reviewers: [{ role: 'documentation-contract', model: 'model-2-documentation', effort: 'low', reason: 'Docs', mcp: [] }] },
  ]
  plan.integration = { brief: 'Verify both stages', risks: ['operations'], reviewers: [{ role: 'operations', model: 'model-integration-operations', effort: 'high', reason: 'Deploy', mcp: [] }] }
  return plan
}

const refusalFor = (plan: Plan, env: Environment, parent?: string) => modelOverrideRefusal(plannedRoles(plan), modelOverrides(env, 'workflow', () => parent), '/runs/fixture')

describe('modelFamily', () => {
  it.each([
    ['opus', 'opus'], ['claude-opus-5-5', 'opus'], ['claude-opus-5-5[1m]', 'opus'], [' Opus ', 'opus'], ['sonnet[1m]', 'sonnet'],
    ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'sonnet'], ['claude-haiku-4-5', 'haiku'], ['fable', 'fable'],
  ])('names the family of %j as %s', (model, family) => {
    expect(modelFamily(model)).toBe(family)
  })

  it.each(['opusplan', 'best', 'default', 'inherit', 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc', 'gpt-5', ''])('names no family for %j', model => {
    expect(modelFamily(model)).toBeUndefined()
  })
})

describe('modelOverrides', () => {
  const unreadParent = () => vi.fn<() => string | undefined>(() => { throw new Error('the parent model is not needed') })

  it('finds nothing without an override variable', () => {
    expect(modelOverrides({}, 'workflow', unreadParent())).toEqual([])
  })

  it('applies the trimmed Workflow model to Workflow workers only', () => {
    const env = { [WORKFLOW_MODEL_VARIABLE]: ' sonnet ' }
    expect(modelOverrides(env, 'workflow', unreadParent())).toEqual([{ variable: WORKFLOW_MODEL_VARIABLE, setting: 'sonnet', model: 'sonnet', source: 'workflow-variable' }])
    expect(modelOverrides(env, 'serial', unreadParent())).toEqual([])
  })

  it.each(['inherit', 'INHERIT', '  ', ''])('ignores a Workflow model of %j', setting => {
    expect(modelOverrides({ [WORKFLOW_MODEL_VARIABLE]: setting }, 'workflow', unreadParent())).toEqual([])
  })

  it.each(['1', 'TRUE', ' yes ', 'on'])('turns the force variable on for %j', setting => {
    expect(modelOverrides({ [FORCE_VARIABLE]: setting, [SUBAGENT_MODEL_VARIABLE]: 'haiku' }, 'serial', unreadParent())).toEqual([{ variable: FORCE_VARIABLE, setting: setting.trim(), model: 'haiku', source: 'subagent-model' }])
  })

  it.each(['0', 'false', 'off', 'no', '2', ''])('leaves the force variable off for %j', setting => {
    expect(modelOverrides({ [FORCE_VARIABLE]: setting, [SUBAGENT_MODEL_VARIABLE]: 'haiku' }, 'workflow', unreadParent())).toEqual([])
  })

  it('ignores the subagent model while the force variable is off', () => {
    expect(modelOverrides({ [SUBAGENT_MODEL_VARIABLE]: 'sonnet' }, 'workflow', unreadParent())).toEqual([])
  })

  it('takes the forced model from the subagent model without reading the parent model', () => {
    const parentModel = unreadParent()
    expect(modelOverrides({ [FORCE_VARIABLE]: '1', [SUBAGENT_MODEL_VARIABLE]: 'haiku' }, 'workflow', parentModel)).toEqual([{ variable: FORCE_VARIABLE, setting: '1', model: 'haiku', source: 'subagent-model' }])
    expect(parentModel).not.toHaveBeenCalled()
  })

  it.each([{}, { [SUBAGENT_MODEL_VARIABLE]: 'inherit' }])('takes the forced model from the parent session when the subagent model is %j', subagent => {
    const parentModel = vi.fn<() => string | undefined>(() => 'claude-sonnet-5-5')
    expect(modelOverrides({ [FORCE_VARIABLE]: '1', ...subagent }, 'workflow', parentModel)).toEqual([{ variable: FORCE_VARIABLE, setting: '1', model: 'claude-sonnet-5-5', source: 'parent-model' }])
    expect(parentModel).toHaveBeenCalledTimes(1)
    const unknownParent = vi.fn<() => string | undefined>(() => undefined)
    expect(modelOverrides({ [FORCE_VARIABLE]: '1', ...subagent }, 'serial', unknownParent)).toEqual([{ variable: FORCE_VARIABLE, setting: '1', source: 'unknown-parent' }])
    expect(unknownParent).toHaveBeenCalledTimes(1)
  })

  it('returns both overrides when the Workflow and force variables both apply', () => {
    const env = { [WORKFLOW_MODEL_VARIABLE]: 'sonnet', [FORCE_VARIABLE]: '1', [SUBAGENT_MODEL_VARIABLE]: 'opus' }
    expect(modelOverrides(env, 'workflow', unreadParent()).map(override => override.variable)).toEqual([WORKFLOW_MODEL_VARIABLE, FORCE_VARIABLE])
    expect(modelOverrides(env, 'serial', unreadParent()).map(override => override.variable)).toEqual([FORCE_VARIABLE])
  })
})

describe('modelOverrideRefusal', () => {
  it('names the variable, its model and every role planned on another family', () => {
    const refusal = refusalFor(opusOnly(), { [WORKFLOW_MODEL_VARIABLE]: 'sonnet' })
    expect(refusal).toBe('Model override refused before any worker started: CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL=sonnet runs every Workflow worker on sonnet, outside the family planned for Core reviewer (opus), Stage 1 implementer (opus). Unset CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL where Claude Code reads it (the shell that started Claude Code, or a settings env block) and restart Claude Code; unsetting it only for the downbeat.ts command changes nothing, because Claude Code gives workers the model from its own environment. Then continue with /orchestrate --resume /runs/fixture.')
  })

  it('lets another release of the planned family pass', () => {
    expect(refusalFor(opusOnly(), { [WORKFLOW_MODEL_VARIABLE]: 'claude-opus-4-8' })).toBeUndefined()
  })

  it('names only the roles of a mixed stage whose family the parent model leaves', () => {
    const force = { [FORCE_VARIABLE]: '1' }
    const onSonnet = refusalFor(mixedStagePlan(), force, 'claude-sonnet-5-5')
    expect(onSonnet).toContain(`${FORCE_VARIABLE}=1 runs every worker on the parent session's model claude-sonnet-5-5, outside the family planned for Core reviewer (opus), Stage 1 implementer (opus), Stage 1 repair (opus). Unset ${FORCE_VARIABLE} where`)
    expect(onSonnet).not.toContain('documentation-contract')
    const onOpus = refusalFor(mixedStagePlan(), force, 'claude-opus-5-5')
    expect(onOpus).toContain('outside the family planned for Stage 1 documentation-contract reviewer (sonnet).')
    expect(onOpus).not.toContain('Core reviewer')
    expect(onOpus).not.toContain('implementer')
  })

  it('names every role when the parent model cannot be read', () => {
    const refusal = refusalFor(mixedStagePlan(), { [FORCE_VARIABLE]: '1' }, undefined)
    expect(refusal).toContain(`${FORCE_VARIABLE}=1 runs every worker on the parent session's model, which downbeat could not read, so it cannot keep the family planned for Core reviewer (opus), Stage 1 implementer (opus), Stage 1 repair (opus), Stage 1 documentation-contract reviewer (sonnet).`)
  })

  it('names every role when the override model has no family', () => {
    const refusal = refusalFor(mixedStagePlan(), { [WORKFLOW_MODEL_VARIABLE]: 'best' })
    expect(refusal).toContain(`${WORKFLOW_MODEL_VARIABLE}=best runs every Workflow worker on best, whose family downbeat cannot tell, so it cannot keep the family planned for Core reviewer (opus), Stage 1 implementer (opus), Stage 1 repair (opus), Stage 1 documentation-contract reviewer (sonnet).`)
  })

  it('checks the forced outcome even when the Workflow model keeps the family', () => {
    const forced = { [FORCE_VARIABLE]: '1', [SUBAGENT_MODEL_VARIABLE]: 'sonnet' }
    const refusal = refusalFor(opusOnly(), { [WORKFLOW_MODEL_VARIABLE]: 'opus', ...forced })
    expect(refusal).toContain(`refused before any worker started: ${FORCE_VARIABLE}=1 with ${SUBAGENT_MODEL_VARIABLE}=sonnet runs every worker on sonnet, outside the family planned for Core reviewer (opus), Stage 1 implementer (opus). Unset ${FORCE_VARIABLE} and ${SUBAGENT_MODEL_VARIABLE} where`)
    expect(refusal).not.toContain(WORKFLOW_MODEL_VARIABLE)
    const both = refusalFor(opusOnly(), { [WORKFLOW_MODEL_VARIABLE]: 'haiku', ...forced })
    expect(both).toContain(`${WORKFLOW_MODEL_VARIABLE}=haiku runs every Workflow worker on haiku, outside the family planned for Core reviewer (opus), Stage 1 implementer (opus); ${FORCE_VARIABLE}=1 with`)
    expect(both).toContain(`Unset ${WORKFLOW_MODEL_VARIABLE}, ${FORCE_VARIABLE} and ${SUBAGENT_MODEL_VARIABLE} where`)
  })
})

describe('plannedRoles', () => {
  it('covers the model of every route the pipeline gives a stage or the integration pass', () => {
    const plan = distinctModelPlan()
    const profile = temporaryDirectory('model-override-profile-')
    const request = (stage: string): Request => ({ id: 'a'.repeat(32), beforeHash: '', agentType: '', dispatch: { role: 'correctness', model: 'opus', effort: 'high', worktree: tmpdir(), prompt: '', mcp: [], controller: { runDir: tmpdir(), stage, planHash: 'b'.repeat(64), generation: 0, round: 0 } } })
    const routeModels = new Set(['1', '2', '_integration'].flatMap(stage => Object.values(pipelineItem(request(stage), plan, plugin, profile, true).routes).map(route => 'model' in route ? route.model : undefined)))
    const roles = plannedRoles(plan)
    expect(roles.map(role => role.label)).toEqual([
      'Core reviewer', 'Stage 1 implementer', 'Stage 1 repair', 'Stage 1 security reviewer', 'Stage 2 implementer', 'Stage 2 documentation-contract reviewer', 'Integration operations reviewer',
    ])
    expect(new Set(roles.map(role => role.model))).toEqual(routeModels)
  })
})

describe('hasStartedWork', () => {
  it('treats a freshly prepared run as not started', () => {
    const { runDir } = fixture()
    expect(hasStartedWork(runDir, status(runDir))).toBe(false)
  })

  it('treats a request file as started even with no active dispatch or receipt', () => {
    const runDir = temporaryDirectory('model-override-run-')
    mkdirSync(join(runDir, 'requests'))
    writeFileSync(join(runDir, 'requests', 'notes.txt'), '')
    expect(hasStartedWork(runDir, emptyRun())).toBe(false)
    writeFileSync(join(runDir, 'requests', `${'c'.repeat(32)}.json`), '{}')
    expect(hasStartedWork(runDir, emptyRun())).toBe(true)
  })

  it('treats a requests directory it cannot list as started', () => {
    const runDir = temporaryDirectory('model-override-run-')
    writeFileSync(join(runDir, 'requests'), '')
    expect(hasStartedWork(runDir, emptyRun())).toBe(true)
  })

  it('treats a receipt as started', () => {
    const receipt: Run['receipts'][number] = { result: {}, session: 'worker', costUsd: null, usage: {}, durationMs: 1, stage: '1', role: 'implementer', round: 0, treeHash: 'tree' }
    expect(hasStartedWork(temporaryDirectory('model-override-run-'), emptyRun({ receipts: [receipt] }))).toBe(true)
  })

  it('treats an active dispatch as started', () => {
    expect(hasStartedWork(temporaryDirectory('model-override-run-'), emptyRun({ active: { 1: 'c'.repeat(32) } }))).toBe(true)
  })

  it.each(['awaiting-merge', 'merged', 'abandoned'] as const)('treats a run with status %s as started', runStatus => {
    expect(hasStartedWork(temporaryDirectory('model-override-run-'), emptyRun({ status: runStatus }))).toBe(true)
  })
})

describe('parentSessionModel', () => {
  const transcriptLines = (...newer: string[]) => [assistant('claude-sonnet-5-5'), NEWEST_MAIN_LOOP_RECORD, ...newer, ...RECORDS_AFTER_NEWEST, TRUNCATED_LINE]

  it('reads the requested model of the newest main-loop assistant record', () => {
    const profile = temporaryDirectory('model-override-profile-')
    writeTranscript(profile, transcriptLines())
    expect(parentSessionModel(profile, SESSION)).toBe('claude-opus-5-5')
  })

  it('falls back to the served model when the record names no requested model', () => {
    const profile = temporaryDirectory('model-override-profile-')
    writeTranscript(profile, [assistant('claude-sonnet-5-5'), userLine()])
    expect(parentSessionModel(profile, SESSION)).toBe('claude-sonnet-5-5')
  })

  it('finds the record behind a line longer than two chunks', () => {
    const profile = temporaryDirectory('model-override-profile-')
    writeTranscript(profile, transcriptLines(userLine(2.5 * MIB)))
    expect(parentSessionModel(profile, SESSION)).toBe('claude-opus-5-5')
  })

  it('keeps the record whole when it straddles a chunk boundary', () => {
    const profile = temporaryDirectory('model-override-profile-')
    const tailWithoutFiller = Buffer.byteLength(['', ...RECORDS_AFTER_NEWEST, TRUNCATED_LINE].join('\n')) + 1
    const fillerLength = MIB - Math.floor(Buffer.byteLength(NEWEST_MAIN_LOOP_RECORD) / 2) - tailWithoutFiller - Buffer.byteLength(userLine(0))
    const lines = transcriptLines(userLine(fillerLength))
    const path = writeTranscript(profile, lines)
    const recordStart = Buffer.byteLength(lines.slice(0, 1).join('\n')) + 1
    const boundary = readFileSync(path).length - MIB
    expect(boundary).toBeGreaterThan(recordStart)
    expect(boundary).toBeLessThan(recordStart + Buffer.byteLength(NEWEST_MAIN_LOOP_RECORD))
    expect(parentSessionModel(profile, SESSION)).toBe('claude-opus-5-5')
  })

  it('answers nothing for a missing or unsafe session id or transcript', () => {
    const profile = temporaryDirectory('model-override-profile-')
    expect(parentSessionModel(profile, SESSION)).toBeUndefined()
    mkdirSync(join(profile, 'projects', '-tmp-project'), { recursive: true })
    expect(parentSessionModel(profile, SESSION)).toBeUndefined()
    writeTranscript(profile, transcriptLines())
    expect(parentSessionModel(profile, undefined)).toBeUndefined()
    expect(parentSessionModel(profile, '../x')).toBeUndefined()
    expect(parentSessionModel(profile, 'another-session')).toBeUndefined()
  })

  it('reads only the session transcript, and the newest one when several projects hold it', () => {
    const profile = temporaryDirectory('model-override-profile-')
    writeTranscript(profile, [assistant('claude-haiku-4-5')], '-tmp-other', 'another-session')
    const older = writeTranscript(profile, [assistant('claude-sonnet-5-5')], '-tmp-older')
    writeTranscript(profile, [assistant('claude-opus-5-5')], '-tmp-project')
    expect(parentSessionModel(profile, SESSION)).toBe('claude-opus-5-5')
    const future = new Date(Date.now() + 60_000)
    utimesSync(older, future, future)
    expect(parentSessionModel(profile, SESSION)).toBe('claude-sonnet-5-5')
  })
})

describe('assertNoModelOverride', () => {
  const missingRun = join(tmpdir(), 'model-override-missing-run-dir')

  it.each([
    ['run', {}],
    ['run', { [SUBAGENT_MODEL_VARIABLE]: 'sonnet' }],
    ['serial-run', { [WORKFLOW_MODEL_VARIABLE]: 'sonnet' }],
  ])('leaves a %s pass alone under %j without reading the run', (command, env) => {
    expect(() => assertNoModelOverride({ command, runDir: missingRun, run: emptyRun(), env, profileDir: missingRun, sessionId: undefined })).not.toThrow()
  })

  it('reads the plan of an unstarted run once an override applies', () => {
    expect(() => assertNoModelOverride({ command: 'run', runDir: missingRun, run: emptyRun(), env: { [WORKFLOW_MODEL_VARIABLE]: 'sonnet' }, profileDir: missingRun, sessionId: undefined })).toThrow(/ENOENT/)
  })
})

describe('downbeat.ts model override preflight', () => {
  it('refuses Workflow passes under a Workflow model and lets the serial engine dispatch', () => {
    const task = fixture()
    const journal = readFileSync(join(task.runDir, 'run.json'))
    const workflowModel = { [WORKFLOW_MODEL_VARIABLE]: 'sonnet' }
    for (const args of [['run', task.runDir], ['run-stage', task.runDir, '1']]) {
      const refused = downbeat(task, '', workflowModel, ...args)
      expect(refused.status, refused.stderr).toBe(1)
      for (const text of ['downbeat: Model override refused before any worker started', 'CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL=sonnet', 'Stage 1 implementer (opus)', 'only for the downbeat.ts command changes nothing', `/orchestrate --resume ${task.runDir}`]) expect(refused.stderr).toContain(text)
    }
    expect(readFileSync(join(task.runDir, 'run.json')).equals(journal)).toBe(true)
    expect(requestFiles(task.runDir)).toEqual([])
    expect(existsSync(join(task.profile, 'agents'))).toBe(false)
    expect(existsSync(join(task.profile, 'downbeat'))).toBe(false)
    const serial = downbeat(task, '', workflowModel, 'serial-run', task.runDir)
    expect(serial.status, serial.stderr).toBe(0)
    expect(requestFiles(task.runDir).length).toBeGreaterThan(0)
    expect(existsSync(join(task.profile, 'agents'))).toBe(true)
  })

  it('refuses a forced parent model it cannot read or that leaves the plan family, then runs once it matches', () => {
    const task = fixture()
    const journal = readFileSync(join(task.runDir, 'run.json'))
    const force = { [FORCE_VARIABLE]: '1' }
    const binding = join(task.profile, 'downbeat', 'sessions', `${SESSION}.run.json`)
    const parentSessions = join(task.runDir, 'parent-sessions.json')
    const unread = downbeat(task, SESSION, force, 'run', task.runDir)
    expect(unread.status, unread.stderr).toBe(1)
    expect(unread.stderr).toContain("the parent session's model, which downbeat could not read")
    writeTranscript(task.profile, [assistant('claude-sonnet-5-5')])
    const mismatched = downbeat(task, SESSION, force, 'run', task.runDir)
    expect(mismatched.status, mismatched.stderr).toBe(1)
    expect(mismatched.stderr).toContain("runs every worker on the parent session's model claude-sonnet-5-5, outside the family planned for Core reviewer (opus)")
    expect(existsSync(binding)).toBe(false)
    expect(existsSync(parentSessions)).toBe(false)
    expect(readFileSync(join(task.runDir, 'run.json')).equals(journal)).toBe(true)
    expect(requestFiles(task.runDir)).toEqual([])
    writeTranscript(task.profile, [assistant('claude-sonnet-5-5'), assistant('claude-opus-5-5')])
    const matched = downbeat(task, SESSION, force, 'run', task.runDir)
    expect(matched.status, matched.stderr).toBe(0)
    expect(requestFiles(task.runDir).length).toBeGreaterThan(0)
    expect(existsSync(binding)).toBe(true)
    expect(JSON.parse(readFileSync(parentSessions, 'utf8'))).toEqual([SESSION])
  })

  it('refuses a serial pass whose forced subagent model leaves the plan family', () => {
    const task = fixture()
    const refused = downbeat(task, '', { [FORCE_VARIABLE]: '1', [SUBAGENT_MODEL_VARIABLE]: 'sonnet' }, 'serial-run', task.runDir)
    expect(refused.status, refused.stderr).toBe(1)
    expect(refused.stderr).toContain(`downbeat: Model override refused before any worker started: ${FORCE_VARIABLE}=1 with ${SUBAGENT_MODEL_VARIABLE}=sonnet runs every worker on sonnet`)
    expect(requestFiles(task.runDir)).toEqual([])
  })

  it('never refuses a run that has already offered work', () => {
    const task = fixture()
    const first = downbeat(task, '', {}, 'run', task.runDir)
    expect(first.status, first.stderr).toBe(0)
    expect(requestFiles(task.runDir).length).toBeGreaterThan(0)
    const resumed = downbeat(task, '', { [WORKFLOW_MODEL_VARIABLE]: 'sonnet' }, 'run', task.runDir)
    expect(resumed.status, resumed.stderr).toBe(0)
    expect(JSON.parse(resumed.stdout)).toMatchObject({ status: 'running' })
    expect(resumed.stderr).not.toContain('Model override refused')
  })
})
