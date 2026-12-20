import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parsePlan, type Plan } from './plan.js'
import { integrationStage } from './integration.js'
import { canonicalModel, isServingModel } from './served-model.js'
import { SESSION_ID } from './lib/checkpoint-protocol.js'
import type { Run } from './runner.js'

export const WORKFLOW_MODEL_VARIABLE = 'CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL'
export const FORCE_VARIABLE = 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE'
export const SUBAGENT_MODEL_VARIABLE = 'CLAUDE_CODE_SUBAGENT_MODEL'

const FAMILY_ALIASES: readonly string[] = ['opus', 'sonnet', 'haiku', 'fable']
const FORCE_ON_VALUES: readonly string[] = ['1', 'true', 'yes', 'on']
const FINISHED_STATUSES: readonly string[] = ['awaiting-merge', 'merged', 'abandoned']
const REQUEST_FILE = /^[a-f0-9]{32}\.json$/
const TRANSCRIPT_CHUNK_BYTES = 1024 * 1024
const NEWLINE = 0x0a

export type WorkerEngine = 'workflow' | 'serial'
export type Environment = Readonly<Record<string, string | undefined>>
export type ModelOverrideSource = 'workflow-variable' | 'subagent-model' | 'parent-model' | 'unknown-parent'
/** A variable that replaces the model every planned worker would run on; `model` is absent when it cannot be read. */
export interface ModelOverride { variable: string; setting: string; model?: string; source: ModelOverrideSource }
export interface PlannedRole { label: string; model: string }
export type StartedRunState = Pick<Run, 'receipts' | 'active' | 'status'>

/** The family a model name belongs to (`opus`, `sonnet`, ...), or undefined when the name does not reveal one. */
export function modelFamily(model: string): string | undefined {
  const canonical = canonicalModel(model.trim().toLowerCase())
  if (FAMILY_ALIASES.includes(canonical)) return canonical
  return /^claude-([a-z]+)-/.exec(canonical)?.[1]
}

function settingOf(env: Environment, variable: string): string | undefined {
  const value = env[variable]?.trim()
  return value ? value : undefined
}

function workflowModelOf(env: Environment): string | undefined {
  const model = settingOf(env, WORKFLOW_MODEL_VARIABLE)
  return model && model.toLowerCase() !== 'inherit' ? model : undefined
}

function isForceOn(env: Environment): boolean {
  return FORCE_ON_VALUES.includes((env[FORCE_VARIABLE] ?? '').trim().toLowerCase())
}

function subagentModelOf(env: Environment): string | undefined {
  const model = settingOf(env, SUBAGENT_MODEL_VARIABLE)
  return model && model !== 'inherit' ? model : undefined
}

function forcedOverride(env: Environment, parentModel: () => string | undefined): ModelOverride {
  const setting = settingOf(env, FORCE_VARIABLE) ?? ''
  const subagentModel = subagentModelOf(env)
  if (subagentModel) return { variable: FORCE_VARIABLE, setting, model: subagentModel, source: 'subagent-model' }
  const parent = parentModel()
  return parent ? { variable: FORCE_VARIABLE, setting, model: parent, source: 'parent-model' } : { variable: FORCE_VARIABLE, setting, source: 'unknown-parent' }
}

/**
 * The models Claude Code would run this engine's workers on instead of their planned ones. The parent's model is read
 * only when the force variable is on and no subagent model replaces it.
 */
export function modelOverrides(env: Environment, engine: WorkerEngine, parentModel: () => string | undefined): ModelOverride[] {
  const overrides: ModelOverride[] = []
  const workflowModel = engine === 'workflow' ? workflowModelOf(env) : undefined
  if (workflowModel) overrides.push({ variable: WORKFLOW_MODEL_VARIABLE, setting: workflowModel, model: workflowModel, source: 'workflow-variable' })
  if (isForceOn(env)) overrides.push(forcedOverride(env, parentModel))
  return overrides
}

/** Every worker role the plan names, with the model it plans for that role. */
export function plannedRoles(plan: Plan): PlannedRole[] {
  const roles: PlannedRole[] = [{ label: 'Core reviewer', model: plan.coreReviewer.model }]
  for (const stage of plan.stages) {
    roles.push({ label: `Stage ${stage.id} implementer`, model: stage.implementer.model })
    if (stage.implementer.repair) roles.push({ label: `Stage ${stage.id} repair`, model: stage.implementer.repair.model })
    for (const reviewer of stage.reviewers) roles.push({ label: `Stage ${stage.id} ${reviewer.role} reviewer`, model: reviewer.model })
  }
  if (plan.stages.length > 1) {
    for (const reviewer of integrationStage(plan).reviewers) roles.push({ label: `Integration ${reviewer.role} reviewer`, model: reviewer.model })
  }
  return roles
}

function leavesPlannedFamily(planned: string, effective: string | undefined): boolean {
  const plannedFamily = modelFamily(planned)
  const effectiveFamily = effective === undefined ? undefined : modelFamily(effective)
  return !plannedFamily || !effectiveFamily || plannedFamily !== effectiveFamily
}

function overrideOpening(override: ModelOverride): string {
  if (override.source === 'workflow-variable') return `${override.variable}=${override.setting} runs every Workflow worker on ${override.setting}`
  if (override.source === 'subagent-model') return `${override.variable}=${override.setting} with ${SUBAGENT_MODEL_VARIABLE}=${override.model} runs every worker on ${override.model}`
  if (override.source === 'parent-model') return `${override.variable}=${override.setting} runs every worker on the parent session's model ${override.model}`
  return `${override.variable}=${override.setting} runs every worker on the parent session's model, which downbeat could not read`
}

function overrideClause(override: ModelOverride, affected: readonly PlannedRole[]): string {
  const roles = affected.map(role => `${role.label} (${role.model})`).join(', ')
  if (!override.model) return `${overrideOpening(override)}, so it cannot keep the family planned for ${roles}`
  if (!modelFamily(override.model)) return `${overrideOpening(override)}, whose family downbeat cannot tell, so it cannot keep the family planned for ${roles}`
  return `${overrideOpening(override)}, outside the family planned for ${roles}`
}

function spokenList(items: readonly string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items.join('')
}

/** The message refusing a run whose overrides move a planned role out of its family, or undefined when none does. */
export function modelOverrideRefusal(roles: readonly PlannedRole[], overrides: readonly ModelOverride[], runDir: string): string | undefined {
  const clauses: string[] = []
  const variables: string[] = []
  for (const override of overrides) {
    const affected = roles.filter(role => leavesPlannedFamily(role.model, override.model))
    if (!affected.length) continue
    clauses.push(overrideClause(override, affected))
    variables.push(override.variable)
    if (override.source === 'subagent-model') variables.push(SUBAGENT_MODEL_VARIABLE)
  }
  if (!clauses.length) return undefined
  return `Model override refused before any worker started: ${clauses.join('; ')}. Unset ${spokenList(variables)} where Claude Code reads it (the shell that started Claude Code, or a settings env block) and restart Claude Code; unsetting it only for the downbeat.ts command changes nothing, because Claude Code gives workers the model from its own environment. Then continue with /orchestrate --resume ${runDir}.`
}

function isMissingEntry(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

// A requests directory that exists but cannot be listed may hold offered requests, so it counts as holding one.
function holdsRequestFile(runDir: string): boolean {
  try {
    return readdirSync(join(runDir, 'requests')).some(name => REQUEST_FILE.test(name))
  } catch (error) {
    return !isMissingEntry(error)
  }
}

/** Whether any worker of the run may already have been offered work, or the run has finished. */
export function hasStartedWork(runDir: string, run: StartedRunState): boolean {
  return run.receipts.length > 0 || Object.keys(run.active).length > 0 || FINISHED_STATUSES.includes(run.status) || holdsRequestFile(runDir)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsedLineOrUndefined(line: string): unknown {
  try { return JSON.parse(line) } catch { return undefined }
}

function mainLoopModel(record: unknown): string | undefined {
  if (!isRecord(record) || record.type !== 'assistant' || record.isSidechain === true) return undefined
  const { message, requestedModel } = record
  if (!isRecord(message) || !isServingModel(message.model)) return undefined
  return isServingModel(requestedModel) ? requestedModel : message.model
}

// Reads one chunk at a time from the end, holding back the bytes of a line that starts in an earlier chunk.
function* linesFromEnd(descriptor: number, size: number): Generator<string> {
  let position = size
  let partialLine = Buffer.alloc(0)
  while (position > 0) {
    const length = Math.min(TRANSCRIPT_CHUNK_BYTES, position)
    position -= length
    const chunk = Buffer.alloc(length)
    readSync(descriptor, chunk, 0, length, position)
    const data = Buffer.concat([chunk, partialLine])
    let end = data.length
    let newline = data.lastIndexOf(NEWLINE, end - 1)
    while (newline >= 0) {
      yield data.subarray(newline + 1, end).toString('utf8')
      end = newline
      newline = end > 0 ? data.lastIndexOf(NEWLINE, end - 1) : -1
    }
    partialLine = data.subarray(0, end)
  }
  if (partialLine.length) yield partialLine.toString('utf8')
}

function newestMainLoopModel(transcript: string): string | undefined {
  const descriptor = openSync(transcript, 'r')
  try {
    for (const line of linesFromEnd(descriptor, statSync(transcript).size)) {
      const model = mainLoopModel(parsedLineOrUndefined(line))
      if (model) return model
    }
    return undefined
  } finally {
    closeSync(descriptor)
  }
}

function newestTranscript(profileDir: string, sessionId: string): string | undefined {
  const projects = join(profileDir, 'projects')
  const transcripts = readdirSync(projects).map(slug => join(projects, slug, `${sessionId}.jsonl`)).filter(path => existsSync(path))
  return transcripts.map(path => ({ path, modified: statSync(path).mtimeMs })).sort((a, b) => b.modified - a.modified)[0]?.path
}

function undefinedWhenUnreadable<T>(read: () => T | undefined): T | undefined {
  try { return read() } catch { return undefined }
}

/** The model the parent session's newest main-loop turn asked for, read from its transcript; undefined when unknown. */
export function parentSessionModel(profileDir: string, sessionId: string | undefined): string | undefined {
  if (!sessionId || !SESSION_ID.test(sessionId)) return undefined
  return undefinedWhenUnreadable(() => {
    const transcript = newestTranscript(profileDir, sessionId)
    return transcript ? newestMainLoopModel(transcript) : undefined
  })
}

function engineOf(command: string): WorkerEngine {
  return command === 'serial-run' ? 'serial' : 'workflow'
}

export interface ModelOverrideCheck {
  command: string
  runDir: string
  run: StartedRunState & Pick<Run, 'planRevision'>
  env: Environment
  profileDir: string
  sessionId: string | undefined
}

/**
 * Throws the refusal when an environment override would run a planned role outside its model family. Only a run no
 * worker has started is checked, so a pass never stops a run midway.
 */
export function assertNoModelOverride({ command, runDir, run, env, profileDir, sessionId }: ModelOverrideCheck): void {
  const engine = engineOf(command)
  if (!(engine === 'workflow' && workflowModelOf(env)) && !isForceOn(env)) return
  if (hasStartedWork(runDir, run)) return
  const overrides = modelOverrides(env, engine, () => parentSessionModel(profileDir, sessionId))
  const plan = parsePlan(readFileSync(join(runDir, run.planRevision ?? 'plan.yaml'), 'utf8'))
  const refusal = modelOverrideRefusal(plannedRoles(plan), overrides, runDir)
  if (refusal) throw new Error(refusal)
}
