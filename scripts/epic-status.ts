import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { parse } from 'yaml'
import { registeredWorktrees, scanRunDirectories, type RecordedRunFields, type UnparseableRunDirectory } from './lib/checkouts.js'
import { gateChecks, parsePlan } from './plan.js'
import { implementerSuggestions } from './report.js'
import type { Run } from './runner.js'
import { servedEffortWarnings, servedModelWarnings } from './served-model.js'

export interface EpicRun {
  runDir: string
  id: string
  status: Run['status']
  parentBranch: string
  parentHead: string
  integratedHead?: string
  /** integratedHead is an ancestor of parentBranch's current tip. */
  landed: boolean
  /** Why Git could not decide landed, such as a deleted parent branch. */
  landedError?: string
  /** The plan YAML on disk is none of the contract revisions this run executed. */
  planChanged?: true
  reviewers: string[]
  /** The integration gate's checks from the run's own plan snapshot; merged runs only. A check above 600 s carries the plan's reason. */
  checks?: Array<{ name: string; command: string; timeoutSec: number; timeoutReason?: string }>
  /** Non-blocking findings per reviewer; report.md holds each one in full. */
  notes?: Record<string, number>
  /** Security notes in brief, since each needs the user's disposition before an epic can pass. */
  securityNotes?: Array<{ stage: string; file: string; description: string }>
  servedModelWarnings?: string[]
  servedEffortWarnings?: string[]
  /** Implementer suggestions in brief, merged runs only; report.md lists every one in full. */
  suggestions?: Array<{ stage: string; suggestion: string }>
  suggestionsOmitted?: number
  /** Recovery events per kind; report.md's recovery history holds their reasons. */
  events?: Record<string, number>
  retained?: Array<{ target: string; reason: string }>
  error?: string
}
export interface EpicPlan { path: string; name?: string; runs: EpicRun[] }
export interface UnmatchedRun { runDir: string; id?: string; status?: string; planPath?: string; reason: string }
export interface EpicStatus { epicDir: string; plans: EpicPlan[]; unmatchedRuns: UnmatchedRun[] }

interface PlanFile { path: string; name?: string; hash: string }

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 }).trimEnd()
}
function realpath(path: string): string | undefined {
  try { return realpathSync(path) } catch { return undefined }
}
function text(value: unknown, key: string): string | undefined {
  const found = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
  return typeof found === 'string' ? found : undefined
}
const JOURNAL_VERSION = 2
const sha256 = (source: string) => createHash('sha256').update(source).digest('hex')
const planName = (id: string) => id.replace(/-[0-9a-f]{12}$/, '')
const brief = (value: string) => value.length > 300 ? `${value.slice(0, 300)}…` : value
const SUGGESTIONS = 10
function tally(keys: string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const key of keys) counts[key] = (counts[key] ?? 0) + 1
  return counts
}

function planFiles(epicDir: string): PlanFile[] {
  const dir = join(epicDir, 'plans')
  return (existsSync(dir) ? readdirSync(dir) : []).filter(file => /\.ya?ml$/.test(file)).sort().map(file => {
    const path = realpathSync(join(dir, file))
    const source = readFileSync(path, 'utf8')
    let declared: string | undefined
    try { declared = text(parse(source), 'name') } catch { declared = undefined }
    return { path, hash: sha256(source), ...(declared ? { name: declared } : {}) }
  })
}

// Every revision a run executed: an amendment moves planHash and records the hash it replaced.
function contractHashes(run: Run): Set<string> {
  return new Set([run.planHash, ...(run.events ?? []).flatMap(event => event.previousHash ? [event.previousHash] : [])])
}

// merge-base --is-ancestor exits 1 for "not an ancestor"; any other failure means Git could not compare the two. An
// abandoned run never lands, even when a later run carried its reviewed revision into the parent branch.
function landed(repository: string, run: Run): Pick<EpicRun, 'landed' | 'landedError'> {
  if (!run.integratedHead || run.status === 'abandoned') return { landed: false }
  try { git(repository, 'merge-base', '--is-ancestor', run.integratedHead, `refs/heads/${run.parentBranch}`); return { landed: true } }
  catch (error) {
    const status = (error as { status?: number }).status
    const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim().split('\n').pop()
    return status === 1 ? { landed: false } : { landed: false, landedError: stderr || (error instanceof Error ? error.message : String(error)) }
  }
}

function epicRun(repository: string, runDir: string, run: Run, plan: PlanFile): EpicRun {
  const notes = Object.entries(run.stages).flatMap(([stage, entry]) => entry.review.notes.map(note => ({ stage, ...note })))
  const securityNotes = notes.filter(note => note.reviewer === 'security').map(({ stage, file, description }) => ({ stage, file, description: brief(description) }))
  const warnings = servedModelWarnings(run.receipts)
  const effortWarnings = servedEffortWarnings(run.receipts)
  const suggestions = run.status === 'merged' ? implementerSuggestions(run) : []
  const events = (run.events ?? []).filter(event => event.kind !== 'checkpoint')
  const retained = run.released?.retained ?? []
  let checks: EpicRun['checks']
  let error = run.error
  if (run.status === 'merged') {
    try { checks = gateChecks(parsePlan(readFileSync(join(runDir, run.planRevision ?? 'plan.yaml'), 'utf8'))).map(({ name, command, timeoutSec, timeoutReason }) => ({ name, command, timeoutSec, ...(timeoutReason ? { timeoutReason } : {}) })) }
    catch (cause) { error = `Plan snapshot unreadable: ${cause instanceof Error ? cause.message : String(cause)}` }
  }
  return {
    runDir, id: run.id, status: run.status, parentBranch: run.parentBranch, parentHead: run.parentHead,
    ...(run.integratedHead ? { integratedHead: run.integratedHead } : {}), ...landed(repository, run),
    ...(contractHashes(run).has(plan.hash) ? {} : { planChanged: true as const }),
    reviewers: [...new Set(run.receipts.flatMap(receipt => receipt.role === 'implementer' ? [] : [receipt.role]))],
    ...(checks ? { checks } : {}),
    ...(notes.length ? { notes: tally(notes.map(note => note.reviewer)) } : {}), ...(securityNotes.length ? { securityNotes } : {}),
    ...(warnings.length ? { servedModelWarnings: warnings } : {}), ...(effortWarnings.length ? { servedEffortWarnings: effortWarnings } : {}), ...(suggestions.length ? { suggestions: suggestions.slice(0, SUGGESTIONS).map(({ stage, suggestion }) => ({ stage, suggestion: brief(suggestion) })) } : {}),
    ...(suggestions.length > SUGGESTIONS ? { suggestionsOmitted: suggestions.length - SUGGESTIONS } : {}),
    ...(events.length ? { events: tally(events.map(event => event.kind)) } : {}), ...(retained.length ? { retained } : {}), ...(error ? { error } : {}),
  }
}

// A journal may live in any checkout of the repository, so the listing searches every one. Nothing here writes, locks
// or prunes.
export function epicStatus(epicDir: string, cwd: string): EpicStatus {
  const epic = realpathSync(epicDir)
  const plans = planFiles(epic)
  const repository = realpathSync(git(cwd, 'rev-parse', '--show-toplevel'))
  const checkouts = registeredWorktrees(repository).flatMap(entry => realpath(entry.worktree) ?? [])
  const plansRelative = join(relative(realpathSync(git(epic, 'rev-parse', '--show-toplevel')), epic), 'plans') + sep
  // A plan prepared from another checkout of the repository sits at the same path relative to that checkout.
  const inEpic = (planPath: string) => {
    const path = realpath(planPath) ?? planPath
    const checkout = checkouts.filter(root => path.startsWith(`${root}${sep}`)).sort((a, b) => b.length - a.length)[0]
    return Boolean(checkout && relative(checkout, path).startsWith(plansRelative))
  }
  const result: EpicStatus = { epicDir: epic, plans: plans.map(({ path, name }) => ({ path, ...(name ? { name } : {}), runs: [] })), unmatchedRuns: [] }
  const samePlanName = (id: string | undefined) => id ? plans.find(plan => plan.name === planName(id)) : undefined
  const isRelated = (id: string | undefined, planPath: string | undefined) => Boolean(samePlanName(id) || (planPath && inEpic(planPath)))
  const scan = scanRunDirectories(repository)
  for (const { runDir, journal: run } of scan.runs) {
    const hashes = contractHashes(run)
    const planReal = realpath(run.planPath)
    const plan = plans.find(candidate => candidate.path === planReal) ?? plans.find(candidate => candidate.name === planName(run.id) && hashes.has(candidate.hash))
    if (plan) { result.plans[plans.indexOf(plan)].runs.push(epicRun(repository, runDir, run, plan)); continue }
    if (!isRelated(run.id, run.planPath)) continue
    const sameName = samePlanName(run.id)
    const reason = sameName ? `${sameName.path} has this run's plan name but none of its contract revisions` : planReal ? 'Plan YAML matches no plan of this epic by path, or by name and contract' : 'Plan YAML no longer exists'
    result.unmatchedRuns.push({ runDir, id: run.id, status: run.status, planPath: run.planPath, reason })
  }
  for (const entry of scan.unparseable) {
    // A storage directory, run directory or run.json that cannot be read fails the status loudly rather than drop a
    // run the epic may own; only contents that do not parse are skipped or reported.
    if (entry.unreadable) throw new Error(unreadableError(entry))
    if (!isInvalidCurrentJournal(entry) || !isRelated(entry.recorded.id, entry.recorded.planPath)) continue
    const { id, status, planPath } = entry.recorded
    result.unmatchedRuns.push({ runDir: entry.runDir, ...(id ? { id } : {}), ...(status ? { status } : {}), ...(planPath ? { planPath } : {}), reason: entry.error })
  }
  return result
}

function unreadableError(entry: UnparseableRunDirectory): string {
  return dirname(entry.runDir) === join(entry.checkout, '.downbeat')
    ? `Cannot list run directories in ${entry.runDir}: ${entry.error}`
    : `Cannot read ${join(entry.runDir, 'run.json')}: ${entry.error}`
}

function isInvalidCurrentJournal(entry: UnparseableRunDirectory): entry is UnparseableRunDirectory & { recorded: RecordedRunFields } {
  return entry.recorded?.version === JOURNAL_VERSION
}
