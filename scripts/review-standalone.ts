import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ajv } from 'ajv'
import { writeAtomicFile } from './atomic-file.js'
import { assertCappedChecks } from './check-guard.js'
import { integrationStage } from './integration.js'
import { assertExecutablePlan, assertModelPolicy, assertRolePolicy, CORRECTNESS_QUESTION, isProseOnly, parsePlan, SPECIALISTS, type ModelChoice, type Plan, type Reviewer, type Specialist, type Stage } from './plan.js'
import { literal } from './report.js'
import { GAP_HUNT_RECHECK, beginRepair, collectReviews, huntSections, initialReview, parseReview, type Finding, type Owner, type OwnedFinding, type Review, type ReviewState } from './review.js'
import { defaultConfigLayers, loadConfig, resolvedConfig } from './runtime-config.js'
import { runSdkSession, SdkRateLimits, type SdkEvent } from './sdk-session.js'
import { sdkQuotaGate } from './quota.js'
import { childOptions, grantedMcpServers, planMcpGrants, sdkExecutable, sdkVitestLine, workerDiscipline, workerPrompt, type Dispatch } from './transport.js'
import { fingerprint } from './workflow.js'

export type Mode = 'code' | 'spec' | 'full'
export type Verdict = 'PASS' | 'CHANGES_REQUESTED' | 'INCOMPLETE' | 'READY' | 'CONCERNS' | 'BLOCKED'
export interface PanelEntry extends ModelChoice { role: Reviewer; reason?: string }
export interface Skip { role: Specialist; reason: string }
interface OwnedBy extends Finding { reviewer: Owner }
interface Refuted extends OwnedBy { reason: string }
interface GapState { open: OwnedBy[]; notes: OwnedBy[] }
interface ScopeArgs { baseSha: string; plan?: { path: string; stage: string }; spec?: { path: string } }
type Validation = { valid: true; name: string; stages: number } | { valid: false; error: string }
export interface ReviewScope {
  repository: string
  baseSha: string
  head: string
  files: string[]
  lineCount: number
  proseOnly: boolean
  plan?: { path: string; stage: string; title: string; brief: string; outside: string[]; panel: PanelEntry[]; journeys?: string[] }
  spec?: { path: string; kind: 'plan' | 'document'; validation?: Validation; risks: Specialist[] }
}
interface Target { scope: ReviewScope; contract?: { plan: Plan; stage: Stage } }
interface Verdicts { complete: boolean; verdicts: Array<{ id: string; verdict: 'confirmed' | 'refuted' | 'downgraded'; severity?: 'major' | 'minor'; evidence: string }>; summary: string }
interface Refutation { reviewer: Owner; findings: string[]; result?: Verdicts; error?: string }
interface DispatchRecord { label: string; model: string; effort: string; session?: string; costUsd: number | null; durationMs?: number; served?: unknown }
interface CheckoutChange { during: string; status: string[]; diffstat: string }
interface Outcome { result?: unknown; error?: string; changed?: boolean; quota?: boolean }
export interface ReviewRecord {
  version: 1
  id: string
  createdAt: string
  mode: Mode
  target: string
  scope: ReviewScope
  panel: PanelEntry[]
  skipped: Skip[]
  gapHunt: boolean
  refute: boolean
  resumedFrom?: string
  dispatched: string[]
  covered: Owner[]
  state: ReviewState
  gap: GapState
  resolved: OwnedBy[]
  refuted: Refuted[]
  unrefuted: string[]
  incomplete: Array<{ label: string; reason: string }>
  reports: Record<string, Review>
  refutations: Refutation[]
  dispatches: DispatchRecord[]
  fingerprints: { before: string; after: string }
  checkoutChanged?: CheckoutChange
  verdict: Verdict
  error?: string
}
export interface ReviewSummary {
  reviewDir: string
  report: string
  verdict: Verdict
  counts: { blocker: number; major: number; minor: number; refuted: number }
  open: Array<Pick<OwnedBy, 'id' | 'reviewer' | 'severity' | 'file' | 'description'>>
  recurring: Array<{ id: string; reviewer: Owner; file: string; prior: string; priorDescription: string }>
  unrefuted?: string[]
  incomplete?: Array<{ label: string; reason: string }>
  checkoutChanged?: CheckoutChange
  error?: string
}
export interface ReviewJob { label: string; dispatch: Dispatch; prompt: string; schema?: object; validate: (value: unknown) => unknown }
export interface ReviewReceipt { result: unknown; session?: string; costUsd?: number | null; durationMs?: number; served?: unknown }
export type ReviewDispatcher = (job: ReviewJob, hooks: { onEvent: (event: SdkEvent) => void }) => Promise<ReviewReceipt>
export interface ReviewOptions { cwd?: string; pluginRoot?: string; profileDir?: string; dispatch?: ReviewDispatcher; progress?: (message: string) => void }
interface Session {
  mode: Mode
  target: Target
  panel: PanelEntry[]
  skipped: Skip[]
  gapHunt: boolean
  refute: boolean
  prior?: ReviewRecord
  round: ReviewState
  gap: GapState
  runGapHunt: boolean
  covered: Set<Owner>
  recontest: Set<string>
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(SCRIPT_DIR, '..')
const CONCURRENCY = 2
const OPEN_LIMIT = 20
const SPEC_RISKS: readonly string[] = ['security', 'data-migration', 'api-contract']
const EXCLUDED = ['/.downbeat/reviews/']
const GAP_HUNTER: ModelChoice = { model: 'opus', effort: 'high' }
const PROGRESS_EVENTS = ['heartbeat', 'continuation', 'waiting', 'fallback', 'error']
const QUESTIONS = {
  change: 'Does the change work as intended, with meaningful tests and working integration with its callers?',
  stage: CORRECTNESS_QUESTION,
  readiness: 'Can every stage or requirement be implemented and verified without inventing unrecorded product or interface decisions?',
}
const SCOPE_USAGE = 'usage: downbeat.ts review-scope [--base <ref>] [--plan <plan.yaml> [--stage <id>|--integration]] [--spec <plan.yaml|spec.md>]'

const text = { type: 'string', minLength: 1 }
const object = (properties: object, required: string[]) => ({ type: 'object', additionalProperties: false, properties, required })
const ajv = new Ajv({ allErrors: true })
const validateRun = ajv.compile<{ mode: Mode; scope: ScopeArgs & { repository?: string; head: string; files?: string[] }; panel?: PanelEntry[]; skipped?: Skip[]; gapHunt?: boolean; refute?: boolean }>(object({
  mode: { enum: ['code', 'spec', 'full'] },
  scope: { type: 'object', required: ['baseSha', 'head'], properties: {
    baseSha: { type: 'string', pattern: '^[0-9a-f]{40}(?:[0-9a-f]{24})?$' }, repository: text, head: text, files: { type: 'array', items: text },
    plan: { type: 'object', required: ['path', 'stage'], properties: { path: text, stage: text } },
    spec: { type: 'object', required: ['path'], properties: { path: text } },
  } },
  panel: { type: 'array', items: object({ role: text, reason: text, model: text, effort: { enum: ['low', 'medium', 'high', 'xhigh', 'max'] }, modelReason: text }, ['role', 'model', 'effort', 'modelReason']) },
  skipped: { type: 'array', items: object({ role: text, reason: text }, ['role', 'reason']) },
  gapHunt: { type: 'boolean' }, refute: { type: 'boolean' },
}, ['mode', 'scope']))
const validateResume = ajv.compile<{ resume: string; refute?: boolean }>(object({ resume: text, refute: { type: 'boolean' } }, ['resume']))
const REFUTE_SCHEMA = object({
  complete: { type: 'boolean' }, summary: { type: 'string' },
  verdicts: { type: 'array', items: object({ id: text, verdict: { enum: ['confirmed', 'refuted', 'downgraded'] }, severity: { enum: ['major', 'minor'] }, evidence: text }, ['id', 'verdict', 'evidence']) },
}, ['complete', 'verdicts', 'summary'])
const validateVerdicts = ajv.compile<Verdicts>(REFUTE_SCHEMA)

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
const gitLine = (cwd: string, ...args: string[]) => git(cwd, ...args).trim()
const gitList = (cwd: string, ...args: string[]) => git(cwd, ...args).split('\0').filter(Boolean)
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const key = (finding: OwnedBy) => `${finding.reviewer}\0${finding.id}`
const tag = (finding: OwnedBy) => `${finding.reviewer}:${finding.id}`
const clip = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit - 1)}…` : text
const defaultProfile = () => process.env.CLAUDE_CONFIG_DIR ?? resolve(process.env.HOME ?? '', '.claude')

function attempt(cwd: string, ...args: string[]): string | undefined {
  try { return gitLine(cwd, ...args) } catch { return undefined }
}

function ensureExcluded(repository: string): void {
  const exclude = resolve(repository, gitLine(repository, 'rev-parse', '--git-path', 'info/exclude'))
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
  const missing = EXCLUDED.filter(pattern => !current.split('\n').includes(pattern))
  if (!missing.length) return
  mkdirSync(dirname(exclude), { recursive: true })
  writeFileSync(exclude, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`)
}

function defaultBase(repository: string): string {
  const { baseBranch } = resolvedConfig(repository, SCRIPT_DIR, defaultProfile())
  const exists = (ref: string) => attempt(repository, 'rev-parse', '--verify', '--quiet', ref) ? ref : undefined
  const configured = typeof baseBranch === 'string' && baseBranch ? exists(`refs/remotes/origin/${baseBranch}`) ?? exists(`refs/heads/${baseBranch}`) : undefined
  const branch = configured ?? attempt(repository, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD') ?? exists('refs/heads/main')
  if (!branch) throw new Error('No configured baseBranch, origin default branch or main to diff against; pass --base <ref>')
  return gitLine(repository, 'merge-base', 'HEAD', branch)
}

function checkoutState(repository: string, head: string): Omit<CheckoutChange, 'during'> {
  const read = (...args: string[]) => { try { return git(repository, ...args) } catch (error) { return message(error) } }
  return { status: read('status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean), diffstat: read('diff', '--shortstat', head, '--').trim() }
}

function changes(repository: string, base: string): { files: string[]; lineCount: number } {
  const untracked = gitList(repository, 'ls-files', '--others', '--exclude-standard', '-z')
  const files = [...new Set([...gitList(repository, 'diff', '--name-only', '--no-renames', '-z', base, '--'), ...untracked])].sort()
  const tracked = git(repository, 'diff', '--numstat', '--no-renames', base, '--').split('\n').filter(Boolean)
    .reduce((sum, line) => sum + line.split('\t').slice(0, 2).reduce((lines, count) => lines + (Number(count) || 0), 0), 0)
  return { files, lineCount: tracked + untracked.reduce((sum, file) => sum + lineCount(join(repository, file)), 0) }
}

function lineCount(path: string): number {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return 0
  const source = readFileSync(path, 'utf8')
  return source ? source.split('\n').length - (source.endsWith('\n') ? 1 : 0) : 0
}

// Sonnet is permitted exactly when every file is documentation-only prose, so the policy itself answers.
function planPanel(plan: Plan, stage: Stage): PanelEntry[] {
  const choice = ({ model, effort, modelReason }: ModelChoice) => ({ model, effort, ...(modelReason ? { modelReason } : {}) })
  return [{ role: 'correctness', ...choice(plan.coreReviewer) }, ...stage.reviewers.map(reviewer => ({ role: reviewer.role, reason: reviewer.reason, ...choice(reviewer) }))]
}

function contractStage(plan: Plan, stageId: string | undefined, integration: boolean): Stage {
  if (integration) {
    if (plan.stages.length < 2) throw new Error('A single-stage plan has no integration pass; review its stage')
    return integrationStage(plan)
  }
  const id = stageId ?? (plan.stages.length === 1 ? plan.stages[0].id : undefined)
  const stage = plan.stages.find(candidate => candidate.id === id)
  if (!stage) throw new Error(`Choose --stage <id> (${plan.stages.map(candidate => candidate.id).join(', ')}) or --integration`)
  return stage
}

// The check `downbeat.ts validate` runs, so a spec review's validation line holds only when validate passes.
function assertPlanMcpGrants(plan: Plan, planPath: string, repository: string): void {
  const profileDir = defaultProfile()
  const { mcp } = loadConfig(defaultConfigLayers({ plan: planPath, configs: [], profileDir }, repository, SCRIPT_DIR), profileDir, SCRIPT_DIR)
  grantedMcpServers(planMcpGrants(plan), mcp)
}

function specScope(repository: string, head: string, cwd: string, path: string): ReviewScope {
  const absolute = realpathSync(resolve(cwd, path))
  const inside = relative(repository, absolute)
  const file = inside.startsWith('..') ? absolute : inside
  const kind = /\.ya?ml$/i.test(absolute) ? 'plan' : 'document'
  let validation: Validation | undefined
  let risks: Specialist[] = []
  if (kind === 'plan') {
    try {
      const plan = parsePlan(readFileSync(absolute, 'utf8'))
      assertExecutablePlan(plan)
      assertModelPolicy(plan)
      assertCappedChecks(plan, repository)
      assertPlanMcpGrants(plan, absolute, repository)
      validation = { valid: true, name: plan.name, stages: plan.stages.length }
      const declared = new Set([...plan.stages.flatMap(stage => stage.risks), ...(plan.integration?.risks ?? [])])
      risks = [...declared].filter(risk => SPEC_RISKS.includes(risk))
    } catch (error) { validation = { valid: false, error: message(error) } }
  }
  return { repository, baseSha: head, head, files: [file], lineCount: lineCount(absolute), proseOnly: isProseOnly([file]), spec: { path: absolute, kind, ...(validation ? { validation } : {}), risks } }
}

function resolveTarget(cwd: string, options: { base?: string; plan?: string; stage?: string; integration?: boolean; spec?: string }): Target {
  const repository = realpathSync(gitLine(cwd, 'rev-parse', '--show-toplevel'))
  ensureExcluded(repository)
  const head = gitLine(repository, 'rev-parse', 'HEAD')
  if (options.spec) {
    if (options.plan || options.base || options.stage || options.integration) throw new Error(SCOPE_USAGE)
    return { scope: specScope(repository, head, cwd, options.spec) }
  }
  if ((options.stage || options.integration) && !options.plan) throw new Error(SCOPE_USAGE)
  if (options.stage && options.integration) throw new Error(SCOPE_USAGE)
  const baseSha = options.base ? gitLine(repository, 'rev-parse', '--verify', `${options.base}^{commit}`) : defaultBase(repository)
  const { files, lineCount } = changes(repository, baseSha)
  if (!files.length) throw new Error(`Nothing to review: the checkout matches ${baseSha}; pass --base <ref>`)
  const scope: ReviewScope = { repository, baseSha, head, files, lineCount, proseOnly: isProseOnly(files) }
  if (!options.plan) return { scope }
  const path = resolve(cwd, options.plan)
  const plan = parsePlan(readFileSync(path, 'utf8'))
  const stage = contractStage(plan, options.stage, Boolean(options.integration))
  scope.plan = { path, stage: stage.id, title: stage.title, brief: stage.brief, outside: files.filter(file => !stage.files.includes(file)), panel: planPanel(plan, stage), ...(stage.journeys?.length ? { journeys: stage.journeys.map(journey => journey.id) } : {}) }
  return { scope, contract: { plan, stage } }
}

export function reviewScope(cwd: string, options: { base?: string; plan?: string; stage?: string; integration?: boolean; spec?: string } = {}): ReviewScope {
  return resolveTarget(cwd, options).scope
}

export function reviewScopeCli(args: string[], cwd = process.cwd()): ReviewScope {
  const options: Parameters<typeof reviewScope>[1] = {}
  for (let index = 0; index < args.length; index++) {
    const value = () => {
      const next = args[++index]
      if (!next || next.startsWith('--')) throw new Error(SCOPE_USAGE)
      return next
    }
    const flag = args[index]
    if (flag === '--base') options.base = value()
    else if (flag === '--plan') options.plan = value()
    else if (flag === '--stage') options.stage = value()
    else if (flag === '--spec') options.spec = value()
    else if (flag === '--integration') options.integration = true
    else throw new Error(SCOPE_USAGE)
  }
  return reviewScope(cwd, options)
}

function targetOf(repository: string, scope: ScopeArgs): Target {
  const stage = scope.plan?.stage
  return resolveTarget(repository, { base: scope.spec ? undefined : scope.baseSha, plan: scope.plan?.path, stage: stage === '_integration' ? undefined : stage, integration: stage === '_integration', spec: scope.spec?.path })
}

function assertPanel(mode: Mode, scope: ReviewScope, panel: PanelEntry[], skipped: Skip[]): void {
  const roles: string[] = panel.map(entry => entry.role)
  const unknown = roles.filter(role => role !== 'correctness' && !Object.hasOwn(SPECIALISTS, role))
  if (unknown.length) throw new Error(`Unknown reviewer role ${unknown.join(', ')}; choose from downbeat.ts roles`)
  if (new Set(roles).size !== roles.length) throw new Error('Each reviewer role appears once in the panel')
  if (!roles.includes('correctness')) throw new Error('The panel always includes correctness')
  const unfocused = panel.filter(entry => entry.role !== 'correctness' && !entry.reason)
  if (unfocused.length) throw new Error(`Give each specialist a FOCUS reason: ${unfocused.map(entry => entry.role).join(', ')}`)
  const misplaced = skipped.filter(skip => !Object.hasOwn(SPECIALISTS, skip.role) || roles.includes(skip.role))
  if (misplaced.length) throw new Error(`A skipped risk must be an unselected specialist: ${misplaced.map(skip => skip.role).join(', ')}`)
  const unconsidered = Object.keys(SPECIALISTS).filter(role => !roles.includes(role) && !skipped.some(skip => skip.role === role))
  if (mode === 'full' && unconsidered.length) throw new Error(`A full review selects or skips every risk with a reason; unconsidered: ${unconsidered.join(', ')}`)
  if (scope.spec) {
    const specialists = roles.filter(role => role !== 'correctness')
    const declared = scope.spec.risks as string[]
    const wrong = scope.spec.kind === 'plan' ? specialists.length !== declared.length || specialists.some(role => !declared.includes(role)) : specialists.some(role => !SPEC_RISKS.includes(role))
    if (wrong) throw new Error(`A spec review adds a specialist only for a declared ${SPEC_RISKS.join(', ')} risk${scope.spec.kind === 'plan' ? `; this plan declares: ${declared.join(', ') || 'none'}` : ''}`)
  }
  if (!scope.plan) assertRolePolicy(panel.map(entry => ({ label: `${entry.role} reviewer`, choice: entry, files: scope.files, security: entry.role === 'security' })))
}

function readRecord(dir: string): ReviewRecord {
  const record: ReviewRecord = JSON.parse(readFileSync(join(dir, 'review.json'), 'utf8'))
  if (record.version !== 1 || !record.state || !Array.isArray(record.panel)) throw new Error(`${dir} is not a review record`)
  return record
}

function startSession(input: unknown, cwd: string): Session {
  if (validateResume(input)) {
    const prior = readRecord(resolve(cwd, input.resume))
    if (prior.error && !prior.dispatched.length) throw new Error(`Review ${prior.id} dispatched nothing (${prior.error}); start a new review`)
    const scope: ScopeArgs = { baseSha: prior.scope.baseSha, ...(prior.scope.plan ? { plan: { path: prior.scope.plan.path, stage: prior.scope.plan.stage } } : {}), ...(prior.scope.spec ? { spec: { path: prior.scope.spec.path } } : {}) }
    const target = targetOf(prior.scope.repository, scope)
    const covered = new Set<Owner>(prior.covered ?? [])
    const roles = prior.panel.map(entry => entry.role)
    const retry = new Set<string>([...prior.incomplete.map(entry => entry.label), ...roles.filter(role => !covered.has(role))])
    const repaired = covered.size > 0 && !unchanged(prior)
    let round: ReviewState = { ...prior.state, status: 'review' }
    if (repaired) {
      try { round = beginRepair({ ...prior.state, status: 'repair' }) } catch { throw new Error(`Re-review budget exhausted after ${prior.state.rounds} rounds; start a new review`) }
      for (const role of round.reviewers) retry.add(role)
    }
    const runGapHunt = prior.gapHunt && (retry.has('gap-hunt') || !covered.has('gap-hunt') || (repaired && prior.gap.open.length > 0))
    return { mode: prior.mode, target, panel: prior.panel, skipped: prior.skipped, gapHunt: prior.gapHunt, refute: input.refute ?? prior.refute, prior, round: { ...round, reviewers: roles.filter(role => retry.has(role)) }, gap: prior.gap, runGapHunt, covered, recontest: new Set(prior.unrefuted ?? []) }
  }
  if (!validateRun(input)) throw new Error(`Invalid review request: ${ajv.errorsText(validateRun.errors)}`)
  const target = targetOf(input.scope.repository ?? cwd, input.scope)
  const { scope } = target
  if (input.scope.head !== scope.head || (input.scope.files && JSON.stringify([...input.scope.files].sort()) !== JSON.stringify(scope.files))) throw new Error('The checkout changed since review-scope; run review-scope again')
  if ((input.mode === 'spec') !== Boolean(scope.spec)) throw new Error('Spec mode reviews exactly the scope from review-scope --spec')
  if (input.mode === 'full' && scope.plan) throw new Error('A --plan review uses the plan panel; add --gap-hunt instead of full')
  if (scope.plan && input.panel?.length) throw new Error('A --plan review uses its stage or integration panel verbatim; send no panel')
  const panel = scope.plan ? scope.plan.panel : input.panel ?? []
  return { mode: input.mode, target, panel, skipped: input.skipped ?? [], gapHunt: Boolean(input.gapHunt) || input.mode === 'full', refute: input.refute ?? true, round: initialReview(panel.map(entry => entry.role)), gap: { open: [], notes: [] }, runGapHunt: Boolean(input.gapHunt) || input.mode === 'full', covered: new Set(), recontest: new Set() }
}

function unchanged(prior: ReviewRecord): boolean {
  try { return fingerprint(prior.scope.repository) === prior.fingerprints.before } catch { return false }
}

function targetLabel(target: Target): string {
  const { scope, contract } = target
  if (scope.spec) return `${scope.spec.kind === 'plan' ? 'plan' : 'specification'} ${scope.spec.path}`
  if (contract) return `${contract.stage.id === '_integration' ? 'integration' : `stage ${contract.stage.id}`} of ${scope.plan!.path}`
  return `changes since ${scope.baseSha}`
}

function question(target: Target, role: Reviewer): string {
  if (role !== 'correctness') return SPECIALISTS[role]
  return target.scope.spec ? QUESTIONS.readiness : target.contract ? QUESTIONS.stage : QUESTIONS.change
}

function renderBrief(session: Session, owner?: Owner): string {
  const { scope, contract } = session.target
  const lines = [`TARGET: ${targetLabel(session.target)}`, `REPOSITORY: ${scope.repository}`]
  if (scope.spec) {
    lines.push(`HEAD: ${scope.head}`)
    if (scope.spec.validation?.valid) lines.push('VALIDATION: `downbeat.ts validate` passed; it enforces schema, ownership, dependencies, risk coverage, model policy, stageOnly checks and vitest worker caps on checks.')
  } else lines.push(`DIFF BASE: ${scope.baseSha} (include untracked files; ranges ending in HEAD miss uncommitted work)`, `CHANGED FILES:\n${scope.files.join('\n')}`)
  if (contract) {
    const { plan, stage } = contract
    lines.push(`STAGE: ${stage.id} — ${stage.title}`, `PLAN OBJECTIVE (context; the task is this stage): ${plan.objective}`, `PLAN CONSTRAINTS:\n${plan.constraints.join('\n') || 'none'}`,
      `OWNED FILES:\n${stage.files.join('\n')}`, `BRIEF:\n${stage.brief}`, `ACCEPTANCE:\n${stage.acceptance.join('\n')}`, `CHECKS:\n${stage.checks.map(check => check.command).join('\n')}`)
    if (scope.plan?.outside.length) lines.push(`CHANGES OUTSIDE OWNED FILES:\n${scope.plan.outside.join('\n')}`)
  }
  lines.push(`REVIEW PANEL:\n${session.panel.map(entry => `${entry.role}: ${entry.role === 'correctness' ? question(session.target, 'correctness') : entry.reason}`).join('\n')}`)
  if (owner && session.round.rounds > 0) lines.push(session.covered.has(owner) ? `REVIEW ROUND: ${session.round.rounds}` : 'INITIAL REVIEW for this role: cover your whole dimension; OPEN FINDINGS are context.',
    `OPEN FINDINGS (review record; cite finding IDs only in reports):\n${JSON.stringify([...session.round.open, ...session.gap.open])}`)
  return lines.join('\n\n')
}

function roleLines(target: Target, role: Reviewer, reason?: string): string {
  return [`ROLE: ${role}`, `QUESTION: ${question(target, role)}`, ...(reason ? [`FOCUS (the planner's pointer; answer the whole question): ${reason}`] : [])].join('\n')
}

function sources(pluginRoot: string, names: string[]): string[] {
  return names.map(name => {
    const path = join(pluginRoot, 'runtime', name)
    return `INSTRUCTION SOURCE: ${path}\n${readFileSync(path, 'utf8').trim()}`
  })
}

function refutationParser(findings: OwnedBy[]): (value: unknown) => Verdicts {
  const ids = findings.map(finding => finding.id)
  return value => {
    if (!validateVerdicts(value)) throw new Error(`Invalid refutation: ${ajv.errorsText(validateVerdicts.errors)}`)
    const given = value.verdicts.map(verdict => verdict.id)
    if (new Set(given).size !== given.length || given.some(id => !ids.includes(id)) || (value.complete && given.length !== ids.length)) throw new Error('A refutation gives exactly one verdict per finding ID')
    for (const { id, verdict, severity } of value.verdicts) {
      const from = findings.find(finding => finding.id === id)!.severity
      if (verdict === 'downgraded' && (from === 'blocker' ? !severity : severity === 'major')) throw new Error(`Downgraded ${id} needs a severity below ${from}: major or minor`)
    }
    return value
  }
}

function collectGapHunt(prior: GapState, rounds: number, report: Review): GapState {
  const state = collectReviews<Owner>({ rounds, open: prior.open, notes: prior.notes, reviewers: ['gap-hunt'], status: 'review', reason: '' }, new Map([['gap-hunt', report]]))
  return { open: state.open, notes: state.notes }
}

async function pool<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await run(items[index])
    }
  }))
  return results
}

export function sdkDispatcher(pluginRoot: string): ReviewDispatcher {
  return (job, { onEvent }) => {
    const executable = sdkExecutable()
    return runSdkSession(job.prompt, {
      ...childOptions(job.dispatch, {}, new AbortController()),
      systemPrompt: `${workerDiscipline(pluginRoot)}\n${sdkVitestLine(job.dispatch.role)}\n`,
      ...(job.schema ? { outputFormat: { type: 'json_schema' as const, schema: job.schema as Record<string, unknown> } } : {}),
      ...(executable ? { pathToClaudeCodeExecutable: executable.path } : {}),
    }, job.validate, onEvent)
  }
}

function sentence(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`
}

function verdictOf(mode: Mode, open: OwnedBy[], incomplete: unknown[]): Verdict {
  if (incomplete.length) return 'INCOMPLETE'
  const spec = mode === 'spec'
  if (open.some(finding => finding.severity === 'blocker')) return spec ? 'BLOCKED' : 'CHANGES_REQUESTED'
  if (open.length) return spec ? 'CONCERNS' : 'CHANGES_REQUESTED'
  return spec ? 'READY' : 'PASS'
}

export async function runReview(input: unknown, options: ReviewOptions = {}): Promise<ReviewSummary> {
  const pluginRoot = options.pluginRoot ?? PLUGIN_ROOT
  const profileDir = options.profileDir ?? defaultProfile()
  const progress = options.progress ?? ((line: string) => { process.stderr.write(`${line}\n`) })
  const session = startSession(input, options.cwd ?? process.cwd())
  const { scope } = session.target
  const invalid = scope.spec?.validation?.valid === false ? scope.spec.validation.error : undefined
  if (!invalid) assertPanel(session.mode, scope, session.panel, session.skipped)
  const dispatcher = options.dispatch ?? sdkDispatcher(pluginRoot)
  const repository = scope.repository
  const id = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${randomBytes(3).toString('hex')}`
  const root = join(repository, '.downbeat', 'reviews')
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const log = (line: string, loud = false) => {
    appendFileSync(join(dir, 'progress.log'), `${line}\n`, { mode: 0o600 })
    if (loud) progress(line)
  }
  log(`review ${id}: ${dir}`, true)
  let baseline = ''
  let stop = invalid
  try { baseline = fingerprint(repository) } catch (error) { stop ??= `Cannot fingerprint the checkout: ${message(error)}` }
  const record: ReviewRecord = {
    version: 1, id, createdAt: new Date().toISOString(), mode: session.mode, target: targetLabel(session.target), scope, panel: session.panel, skipped: session.skipped,
    gapHunt: session.gapHunt, refute: session.refute, ...(session.prior ? { resumedFrom: session.prior.id } : {}), dispatched: [], covered: [...session.covered],
    state: session.round, gap: session.gap, resolved: [], refuted: [], unrefuted: [], incomplete: [], reports: {}, refutations: [], dispatches: [],
    fingerprints: { before: baseline, after: baseline }, verdict: 'INCOMPLETE', ...(stop ? { error: stop } : {}),
  }
  const pending = new Set<string>(stop ? [] : [...session.round.reviewers, ...(session.runGapHunt ? ['gap-hunt'] : [])])
  const tested = new Set<string>()
  const known = new Set([...session.round.open, ...session.gap.open].map(key))
  const candidate = (finding: OwnedBy) => !known.has(key(finding)) || session.recontest.has(tag(finding))
  const openFindings = () => [...record.state.open, ...record.gap.open]
  const save = () => {
    record.unrefuted = openFindings().filter(finding => (session.refute ? candidate(finding) : session.recontest.has(tag(finding))) && !tested.has(tag(finding))).map(tag)
    const unfinished = [...pending].map(task => ({ label: task, reason: 'not finished' }))
    writeAtomicFile(join(dir, 'review.json'), `${JSON.stringify({ ...record, incomplete: [...record.incomplete, ...unfinished] }, null, 2)}\n`)
  }
  // Every job asks the quota gate before it starts, with the windows the review's own SDK sessions reported: the
  // parent's heartbeat never sees their traffic. A stopped job is recorded incomplete, so --resume runs it.
  const readings = new SdkRateLimits()
  const noted = new Set<string>()
  const quotaStop = (): string | undefined => {
    const decision = sdkQuotaGate({ pluginRoot, profileDir, repository, readings: readings.windows() })
    if ((decision.state === 'warn' || decision.state === 'unknown') && !noted.has(decision.state)) {
      noted.add(decision.state)
      log(`review ${id}: ${decision.state === 'warn' ? decision.reason : `quota unknown (${decision.reason}); jobs are not gated`}`, decision.state === 'warn')
    }
    if (decision.state !== 'stop') return undefined
    const { window, stopAt } = decision
    return `Quota stop: ${window.kind} window at ${Number(window.percentUsed.toFixed(1))}% (guards.quota.stopAt ${stopAt}), ${window.resetsAt ? `resets ${window.resetsAt}` : 'resets at an unknown time'}. The job was not started; run /review --resume ${dir} after the reset.`
  }
  save()
  if (!stop) await conduct()
  try { record.fingerprints.after = fingerprint(repository) } catch (error) { record.fingerprints.after = `unavailable: ${message(error)}` }
  const open = openFindings().sort((a, b) => Number(b.severity === 'blocker') - Number(a.severity === 'blocker'))
  record.verdict = invalid ? 'BLOCKED' : stop ? 'INCOMPLETE' : verdictOf(session.mode, open, record.incomplete)
  save()
  writeAtomicFile(join(dir, 'report.md'), renderReport(record, session.target.contract))
  log(`review ${id}: ${record.verdict}`, true)
  return {
    reviewDir: dir, report: join(dir, 'report.md'), verdict: record.verdict,
    counts: { blocker: open.filter(finding => finding.severity === 'blocker').length, major: open.filter(finding => finding.severity === 'major').length, minor: record.state.notes.length + record.gap.notes.length, refuted: record.refuted.length },
    open: open.slice(0, OPEN_LIMIT).map(({ id: findingId, reviewer, severity, file, description }) => ({ id: findingId, reviewer, severity, file, description: clip(description, 240) })),
    recurring: recurring(root, record, open),
    ...(record.unrefuted.length ? { unrefuted: record.unrefuted } : {}),
    ...(record.incomplete.length ? { incomplete: record.incomplete } : {}),
    ...(record.checkoutChanged ? { checkoutChanged: { ...record.checkoutChanged, status: record.checkoutChanged.status.slice(0, OPEN_LIMIT) } } : {}),
    ...(record.error ? { error: record.error } : {}),
  }

  async function conduct(): Promise<void> {
    let mutated: string | undefined
    const entryOf = (role: Reviewer) => session.panel.find(entry => entry.role === role)!
    const dispatchFor = (role: Reviewer, choice: ModelChoice, prompt: string, roleGuide = true): Dispatch => ({
      role, model: choice.model, effort: choice.effort, ...(choice.modelReason ? { modelReason: choice.modelReason } : {}), ...(roleGuide ? {} : { roleGuide: false as const }),
      worktree: repository, files: scope.files, prompt, mcp: [],
    })
    const job = (label: string, dispatch: Dispatch, validate: (value: unknown) => unknown, schema?: object): ReviewJob => ({ label, dispatch, prompt: workerPrompt(pluginRoot, dispatch, profileDir), validate, ...(schema ? { schema } : {}) })
    const drift = (): string | undefined => {
      try { return fingerprint(repository) === baseline ? undefined : '' } catch (error) { return ` (fingerprint failed: ${message(error)})` }
    }
    const noteChange = (during: string) => { record.checkoutChanged ??= { during, ...checkoutState(repository, scope.head) } }
    const perform = async (task: ReviewJob): Promise<Outcome> => {
      if (!mutated && drift() !== undefined) {
        mutated = 'another process'
        noteChange(mutated)
      }
      if (mutated) return { error: `not run: the checkout changed while ${mutated} ran`, changed: true }
      const quota = quotaStop()
      if (quota) {
        log(`review ${id}: ${task.label} not started: ${quota}`, true)
        return { error: quota, quota: true }
      }
      writeFileSync(join(dir, `${task.label}.instructions.md`), task.prompt, { mode: 0o600 })
      record.dispatched.push(task.label)
      log(`review ${id}: ${task.label} started (${task.dispatch.model}/${task.dispatch.effort})`)
      const onEvent = (event: SdkEvent) => {
        readings.record(event)
        appendFileSync(join(dir, `${task.label}.sdk-events.jsonl`), `${JSON.stringify(event)}\n`, { mode: 0o600 })
        if (PROGRESS_EVENTS.includes(event.type) && event.text) log(`review ${id}: ${task.label}: ${event.text}`)
      }
      let outcome: Outcome
      try {
        const receipt = await dispatcher(task, { onEvent })
        record.dispatches.push({ label: task.label, model: task.dispatch.model, effort: task.dispatch.effort, ...(receipt.session ? { session: receipt.session } : {}), costUsd: receipt.costUsd ?? null, ...(receipt.durationMs === undefined ? {} : { durationMs: receipt.durationMs }), ...(receipt.served ? { served: receipt.served } : {}) })
        task.validate(receipt.result)
        outcome = { result: receipt.result }
      } catch (error) { outcome = { error: message(error) } }
      const change = drift()
      if (change !== undefined) {
        mutated ??= task.label
        noteChange(task.label)
        outcome = { error: `the checkout changed while ${task.label} ran${change}; its result is discarded`, changed: true }
      }
      log(`review ${id}: ${task.label} ${outcome.error ? `failed: ${outcome.error}` : 'done'}`, Boolean(outcome.error))
      return outcome
    }
    const refuteJob = (owner: Owner, findings: OwnedBy[]): ReviewJob => {
      const role: Reviewer = owner === 'gap-hunt' ? 'correctness' : owner
      const choice = owner === 'gap-hunt' ? GAP_HUNTER : entryOf(owner)
      const prompt = [...sources(pluginRoot, ['refute.md']), renderBrief(session), `ROLE: ${owner} (refuter)`, `QUESTION: ${owner === 'gap-hunt' ? 'What did the review panel miss?' : question(session.target, role)}`,
        `FINDINGS TO TEST:\n${JSON.stringify(findings.map(({ id: findingId, severity, file, description, evidence, fixedWhen }) => ({ id: findingId, severity, file, description, evidence, fixedWhen })))}`].join('\n\n')
      return job(`${owner}.refute`, dispatchFor(role, choice, prompt, false), refutationParser(findings), REFUTE_SCHEMA)
    }
    const applyVerdicts = <F extends OwnedBy>(owner: Owner, findings: F[], outcome: Outcome, lists: { open: F[]; notes: F[] }): { open: F[]; notes: F[] } => {
      const result = outcome.result as Verdicts | undefined
      record.refutations.push({ reviewer: owner, findings: findings.map(finding => finding.id), ...(result ? { result } : { error: outcome.error }) })
      if (outcome.changed || outcome.quota) record.incomplete.push({ label: `${owner}.refute`, reason: outcome.error! })
      if (!result?.complete) return lists
      let { open, notes } = lists
      for (const { id: findingId, verdict, severity, evidence } of result.verdicts) {
        const finding = findings.find(candidate => candidate.id === findingId)!
        tested.add(tag(finding))
        if (verdict === 'confirmed') continue
        const lowered = { ...finding, severity: severity ?? 'minor', description: `${finding.description} (downgraded: ${evidence})` }
        open = verdict === 'downgraded' && severity === 'major' ? open.map(item => key(item) === key(finding) ? lowered : item) : open.filter(item => key(item) !== key(finding))
        if (verdict === 'refuted') record.refuted.push({ ...finding, reason: evidence })
        else if (severity !== 'major') notes = [...notes, lowered]
      }
      return { open, notes }
    }

    const round = session.round
    const priorOpen = [...round.open, ...session.gap.open]
    // A reviewer may name a finding it does not own, a minor note or a refuted finding as closed, for example after
    // reading an earlier record. Only its own open findings can be resolved; other known IDs are cross-references.
    // An ID absent from the record still fails the report.
    const recorded = [...priorOpen, ...round.notes, ...session.gap.notes, ...(session.prior?.refuted ?? [])]
    const ownResolutions = (owner: Owner, report: Review): Review => ({
      ...report,
      resolved: report.resolved.filter(findingId => priorOpen.some(finding => finding.id === findingId && finding.reviewer === owner) || !recorded.some(finding => finding.id === findingId)),
    })
    const accept = (owner: Owner, outcome: Outcome): Review | undefined => {
      pending.delete(owner)
      if (outcome.error !== undefined) return void record.incomplete.push({ label: owner, reason: outcome.error })
      const report = ownResolutions(owner, outcome.result as Review)
      record.reports[owner] = outcome.result as Review
      if (!report.complete) return void record.incomplete.push({ label: owner, reason: `could not complete review: ${report.summary}` })
      return report
    }
    const cover = (owner: Owner) => { record.covered = [...new Set([...record.covered, owner])] }
    const valid = new Map<Reviewer, Review>()
    const fold = () => {
      const reports = new Map(round.reviewers.filter(role => valid.has(role)).map(role => [role, valid.get(role)!]))
      record.state = collectReviews({ ...round, reviewers: [...reports.keys()] }, reports)
      record.resolved = round.open.filter(finding => valid.get(finding.reviewer)?.resolved.includes(finding.id))
    }
    await pool(round.reviewers, async role => {
      const entry = entryOf(role)
      const guides = scope.spec ? (role === 'correctness' ? ['plan-readiness.md', ...(scope.spec.kind === 'plan' ? ['plan-authoring.md'] : []), 'plan-review.md'] : ['plan-review.md']) : []
      const prompt = [...sources(pluginRoot, guides), renderBrief(session, role), roleLines(session.target, role, entry.reason)].join('\n\n')
      const report = accept(role, await perform(job(role, dispatchFor(role, entry, prompt, !(scope.spec && role === 'correctness')), parseReview)))
      if (report) try {
        collectReviews({ ...round, reviewers: [role] }, new Map([[role, report]]))
        valid.set(role, report)
        cover(role)
      } catch (failure) { record.incomplete.push({ label: role, reason: message(failure) }) }
      fold()
      save()
    })
    fold()
    const contested = new Map<Reviewer, OwnedFinding[]>()
    if (session.refute) for (const finding of record.state.open.filter(candidate)) contested.set(finding.reviewer, [...contested.get(finding.reviewer) ?? [], finding])
    const panelFindings = [...record.state.open, ...record.state.notes].map(({ reviewer, id: findingId, severity, file, description }) => ({ reviewer, id: findingId, severity, file, description }))
    const second: Array<{ owner: Owner; task: ReviewJob; findings: OwnedFinding[] }> = [...contested].map(([owner, findings]) => ({ owner, task: refuteJob(owner, findings), findings }))
    if (session.runGapHunt || (round.rounds === 0 && !session.covered.has('gap-hunt') && record.state.open.some(finding => finding.severity === 'blocker'))) {
      record.gapHunt = true
      const prompt = round.rounds > 0 && session.covered.has('gap-hunt')
        ? [renderBrief(session, 'gap-hunt'), 'ROLE: gap-hunt', `QUESTION: ${GAP_HUNT_RECHECK}`].join('\n\n')
        : [...sources(pluginRoot, ['gap-hunt.md']), renderBrief(session, 'gap-hunt'), 'ROLE: gap-hunt', ...huntSections(panelFindings, session.panel.map(entry => entry.role), session.skipped)].join('\n\n')
      second.push({ owner: 'gap-hunt', task: job('gap-hunt', dispatchFor('correctness', GAP_HUNTER, prompt, false), parseReview), findings: [] })
    }
    for (const entry of second) pending.add(entry.task.label)
    save()
    await pool(second, async entry => {
      const outcome = await perform(entry.task)
      pending.delete(entry.task.label)
      if (entry.task.label !== 'gap-hunt') record.state = { ...record.state, ...applyVerdicts(entry.owner, entry.findings, outcome, record.state) }
      else {
        const report = accept('gap-hunt', outcome)
        if (report) try {
          record.gap = collectGapHunt(session.gap, round.rounds, report)
          record.resolved.push(...session.gap.open.filter(finding => report.resolved.includes(finding.id)))
          cover('gap-hunt')
        } catch (failure) { record.incomplete.push({ label: 'gap-hunt', reason: message(failure) }) }
      }
      save()
    })
    const hunted = record.gap.open.filter(candidate)
    if (session.refute && hunted.length) {
      const task = refuteJob('gap-hunt', hunted)
      pending.add(task.label)
      save()
      const outcome = await perform(task)
      pending.delete(task.label)
      record.gap = applyVerdicts('gap-hunt', hunted, outcome, record.gap)
    }
    if (!record.state.open.length && record.state.status === 'repair') record.state = { ...record.state, status: 'passed' }
  }
}

function recurring(root: string, record: ReviewRecord, open: OwnedBy[]): ReviewSummary['recurring'] {
  const chain = new Set([record.id])
  for (let prior = record.resumedFrom; prior && !chain.has(prior);) {
    chain.add(prior)
    try { prior = readRecord(join(root, prior)).resumedFrom } catch { prior = undefined }
  }
  const resolved: Array<{ finding: OwnedBy; review: string }> = []
  for (const name of existsSync(root) ? readdirSync(root) : []) {
    if (chain.has(name)) continue
    try { resolved.push(...readRecord(join(root, name)).resolved.map(finding => ({ finding, review: name }))) } catch { continue }
  }
  return open.flatMap(finding => {
    const match = resolved.find(entry => entry.finding.reviewer === finding.reviewer && entry.finding.file === finding.file)
    return match ? [{ id: finding.id, reviewer: finding.reviewer, file: finding.file, prior: `${match.review}/${match.finding.id}`, priorDescription: clip(match.finding.description, 160) }] : []
  })
}

function renderReport(record: ReviewRecord, contract?: Target['contract']): string {
  const { scope } = record
  const lines = [`# Review ${record.id}`, '', 'Advisory; not a stage-review receipt.', '', `Verdict: **${record.verdict}**`, `Mode: ${record.mode}; target: ${literal(record.target)}`, `Repository: ${literal(scope.repository)} at ${scope.head}`]
  if (!scope.spec) lines.push(`Diff base: ${scope.baseSha}; ${scope.files.length} file${scope.files.length === 1 ? '' : 's'}, ${scope.lineCount} changed lines`)
  if (scope.plan) lines.push('Panel: as the saved plan records it; the model policy for new plans is not re-applied')
  if (record.resumedFrom) lines.push(`Resumes ${literal(record.resumedFrom)} at review round ${record.state.rounds}`)
  if (scope.spec?.validation) lines.push(`Validation: ${scope.spec.validation.valid ? 'passed' : literal(scope.spec.validation.error)}`)
  const cost = record.dispatches.some(entry => entry.costUsd === null) ? 'unavailable' : `$${record.dispatches.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0).toFixed(4)}`
  lines.push(`Dispatches: ${record.dispatches.length}; recorded cost: ${cost}`, '', '## Panel', '', '| Reviewer | Model / effort | Outcome | Focus |', '|---|---|---|---|')
  const outcome = (label: string) => {
    const failure = record.incomplete.find(entry => entry.label === label)
    if (failure) return `incomplete: ${literal(failure.reason)}`
    if (!record.dispatched.includes(label)) return record.resumedFrom ? `carried from ${literal(record.resumedFrom)}` : 'not run'
    const report = record.reports[label]
    const count = report?.findings.length ?? 0
    return count ? `${count} finding${count === 1 ? '' : 's'}` : 'no findings'
  }
  for (const entry of record.panel) lines.push(`| ${entry.role} | ${literal(entry.model)} / ${entry.effort} | ${outcome(entry.role)} | ${literal(entry.reason ?? '—')} |`)
  if (record.gapHunt) lines.push(`| gap-hunt | ${GAP_HUNTER.model} / ${GAP_HUNTER.effort} | ${outcome('gap-hunt')} | unselected risks and panel blind spots |`)
  for (const refutation of record.refutations) {
    const counts = ['confirmed', 'refuted', 'downgraded'].map(verdict => `${refutation.result?.verdicts.filter(entry => entry.verdict === verdict).length ?? 0} ${verdict}`).join(', ')
    lines.push(`| ${refutation.reviewer} refuter | same as ${refutation.reviewer} | ${refutation.result?.complete ? counts : `findings kept: ${literal(refutation.error ?? refutation.result?.summary ?? 'incomplete')}`} | ${refutation.findings.map(literal).join(', ')} |`)
  }
  const unselected = record.mode === 'spec' ? [] : (Object.keys(SPECIALISTS) as Specialist[]).filter(role => !record.panel.some(entry => entry.role === role) && !record.skipped.some(skip => skip.role === role))
  if (record.skipped.length || unselected.length) lines.push('', '## Risks not selected', '', ...record.skipped.map(skip => `- ${skip.role}: ${literal(skip.reason)}`), ...(unselected.length ? [`- Not selected: ${unselected.join(', ')}`] : []))
  if (scope.plan?.outside.length) lines.push('', '## Changes outside owned files', '', ...scope.plan.outside.map(file => `- ${literal(file)}`))
  const qa = contract && (contract.stage.id === '_integration' || contract.plan.stages.length === 1)
  if (scope.plan?.journeys) lines.push('', `Browser journeys ${scope.plan.journeys.map(literal).join(', ')} were not run; ${qa ? `\`/qa --journeys=${literal(scope.plan.path)}\` runs them` : 'the orchestrated user-experience review of this stage runs them'}.`)
  if (record.error) lines.push('', `## ${scope.spec?.validation?.valid === false ? 'Validation error' : 'Error'}`, '', literal(record.error))
  if (record.checkoutChanged) lines.push('', `## Checkout changed while ${literal(record.checkoutChanged.during)} ran`, '', literal(record.checkoutChanged.diffstat || 'no tracked diff'), '', ...record.checkoutChanged.status.map(entry => `- ${literal(entry)}`))
  if (record.incomplete.length) lines.push('', '## Incomplete', '', ...record.incomplete.map(entry => `- ${entry.label}: ${literal(entry.reason)}`))
  if (record.unrefuted.length) lines.push('', `Not yet refuted: ${record.unrefuted.map(literal).join(', ')}; \`--resume\` contests them.`)
  const open = [...record.state.open, ...record.gap.open]
  lines.push('', `## Open findings (${open.length})`)
  for (const file of [...new Set(open.map(finding => finding.file))]) {
    const group = open.filter(finding => finding.file === file)
    const owners = new Set(group.map(finding => finding.reviewer))
    lines.push('', `### ${literal(file)}${owners.size > 1 ? ` (${owners.size} reviewers; check for one shared cause)` : ''}`, '')
    for (const finding of group) lines.push(`- ${finding.severity}, ${finding.reviewer} ${literal(finding.id)}: ${literal(finding.description)}`, `  Evidence: ${literal(sentence(finding.evidence))} Fixed when: ${literal(sentence(finding.fixedWhen))}`)
  }
  const list = <T extends OwnedBy>(title: string, findings: T[], detail: (finding: T) => string = () => '') => {
    if (findings.length) lines.push('', `## ${title} (${findings.length})`, '', ...findings.map(finding => `- ${finding.severity}, ${finding.reviewer} ${literal(finding.id)} — ${literal(finding.file)}: ${literal(finding.description)}${detail(finding)}`))
  }
  list('Notes', [...record.state.notes, ...record.gap.notes])
  list('Refuted', record.refuted, finding => ` Refuted: ${literal(finding.reason)}`)
  list('Resolved', record.resolved)
  return `${lines.join('\n')}\n`
}
