import { Ajv } from 'ajv'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument } from 'yaml'

export const SPECIALISTS = {
  security: 'Does this change cross a trust boundary, expose data, or alter authorization?',
  concurrency: 'Can interleaving, cancellation, retries, or multiple processes violate an invariant?',
  'data-migration': 'Can schema evolution, backfills, or partial failure lose or corrupt persisted data?',
  'api-contract': 'Can callers observe an incompatible request, response, error, or protocol change?',
  performance: 'Can this change worsen a stated latency, memory, throughput, or scaling constraint?',
  accessibility: 'Can keyboard, screen-reader, focus, or contrast behavior exclude a user?',
  'user-experience': 'Can a user misunderstand the flow, lose progress, or fail to recover from an error?',
  operations: 'Can deployment, configuration, observability, or rollback fail in the target environment?',
  architecture: 'Does this change alter module boundaries, dependency direction, shared abstractions, or the types that express and enforce domain invariants?',
  'failure-recovery': 'Can a runtime failure be hidden, reported as success, leave inconsistent state, or prevent recovery?',
  'documentation-contract': 'Can documentation misstate shipped behavior, contradict a normative contract, or give instructions that fail?',
} as const

export const CORRECTNESS_QUESTION = 'Does the implementation meet acceptance with meaningful tests and working integration?'

export type Specialist = keyof typeof SPECIALISTS
export type Reviewer = 'correctness' | Specialist
export interface ModelChoice { model: string; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; modelReason?: string }
export interface ReviewChoice extends ModelChoice { role: Specialist; reason: string; mcp?: string[] }
export interface Check {
  name: string; command: string; timeoutSec: number; requires?: string[]
  /** Runs in its own stage and is left out of the integration gate, which otherwise re-runs every stage check. */
  stageOnly?: boolean
  /** Takes the host's vitest slot although its command starts no vitest the controller can see. */
  exclusive?: boolean
  /** Why the check needs more than 600 s; required above it, and timeoutSec stops at 1800. */
  timeoutReason?: string
}

/** A check may run this long without stating why. */
const STANDARD_CHECK_TIMEOUT_SEC = 600
const MAX_CHECK_TIMEOUT_SEC = 1800
export interface Journey { id: string; url: string; steps: string[]; expected: string[] }
export interface Integration {
  brief: string
  risks: Specialist[]
  reviewers: ReviewChoice[]
  checks?: Check[]
  journeys?: Journey[]
  /** Files the integration repair may edit beyond every stage's own: declared up front, or granted when a failing gate check names a test, fixture or helper. */
  files?: string[]
}
export interface Stage {
  id: string
  title: string
  dependsOn: string[]
  files: string[]
  brief: string
  acceptance: string[]
  risks: Specialist[]
  implementer: ModelChoice & { mcp?: string[]; repair?: ModelChoice }
  reviewers: ReviewChoice[]
  checks: Check[]
  journeys?: Journey[]
}
export interface Plan {
  downbeat: 2
  name: string
  objective: string
  constraints: string[]
  coreReviewer: ModelChoice & { mcp?: string[] }
  stages: Stage[]
  integration?: Integration
}

const text = { type: 'string', minLength: 1 }
const model = { model: text, effort: { enum: ['low', 'medium', 'high', 'xhigh', 'max'] }, modelReason: text }
const strings = { type: 'array', items: text, uniqueItems: true }
const mcp = { type: 'array', items: { type: 'string', pattern: '^[a-z][a-z0-9_-]*$' }, uniqueItems: true }
const object = (properties: object, required: string[]) => ({ type: 'object', additionalProperties: false, properties, required })
const risks = { type: 'array', uniqueItems: true, items: { enum: Object.keys(SPECIALISTS) } }
const reviewers = { type: 'array', items: object({ ...model, role: { enum: Object.keys(SPECIALISTS) }, reason: text, mcp }, ['model', 'effort', 'role', 'reason']) }
const checks = { type: 'array', minItems: 1, items: object({ name: text, command: text, timeoutSec: { type: 'integer', minimum: 1, maximum: MAX_CHECK_TIMEOUT_SEC }, timeoutReason: text, requires: strings, stageOnly: { type: 'boolean' }, exclusive: { type: 'boolean' } }, ['name', 'command', 'timeoutSec']) }
const journeys = { type: 'array', minItems: 1, items: object({ id: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' }, url: text, steps: { ...strings, minItems: 1 }, expected: { ...strings, minItems: 1 } }, ['id', 'url', 'steps', 'expected']) }
const schema = object({
  downbeat: { const: 2 }, name: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' }, objective: text,
  constraints: strings, coreReviewer: object({ ...model, mcp }, ['model', 'effort']),
  integration: object({ brief: text, risks, reviewers, checks, journeys, files: { ...strings, minItems: 1 } }, ['brief', 'risks', 'reviewers']),
  stages: { type: 'array', minItems: 1, items: object({
    id: { type: 'string', pattern: '^[a-z0-9][a-z0-9.-]{0,63}$' }, title: text,
    dependsOn: strings, files: { ...strings, minItems: 1 }, brief: text,
    acceptance: { ...strings, minItems: 1 },
    risks,
    implementer: object({ ...model, mcp, repair: object(model, ['model', 'effort']) }, ['model', 'effort']),
    reviewers, checks, journeys,
  }, ['id', 'title', 'dependsOn', 'files', 'brief', 'acceptance', 'risks', 'implementer', 'reviewers', 'checks']) },
}, ['downbeat', 'name', 'objective', 'constraints', 'coreReviewer', 'stages'])

const validator = new Ajv({ allErrors: true }).compile<Plan>(schema)

export function safeRelativePath(path: string): boolean {
  return path.length > 0 && !path.startsWith('/') && !path.includes('\\') && !/[\x00-\x1f:*?\[\]]/.test(path)
    && path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
}

export function parsePlan(source: string): Plan {
  const document = parseDocument(source, { uniqueKeys: true })
  if (document.errors.length) throw new Error(document.errors.map(error => error.message).join('\n'))
  const value: unknown = document.toJS({ maxAliasCount: 0 })
  if (!validator(value)) throw new Error(`Invalid Downbeat plan: ${new Ajv().errorsText(validator.errors)}`)
  const ids = new Set(value.stages.map(stage => stage.id))
  if (ids.size !== value.stages.length) throw new Error('Stage IDs must be unique')
  for (const stage of value.stages) {
    if (stage.dependsOn.some(id => !ids.has(id) || id === stage.id)) throw new Error(`Stage ${stage.id}: invalid dependency`)
    for (const check of stage.checks) {
      if (check.requires?.some(id => !stage.dependsOn.includes(id))) throw new Error(`Stage ${stage.id}: check ${check.name} requires an explicit stage dependency`)
      assertTimeoutReason(check, `Stage ${stage.id}`)
    }
    if (stage.files.some(path => !safeRelativePath(path))) throw new Error(`Stage ${stage.id}: files must be literal repository-relative paths`)
    validatePanel(stage, `Stage ${stage.id}`)
  }
  if (value.integration) {
    validatePanel(value.integration, 'Integration')
    for (const check of value.integration.checks ?? []) {
      if (check.requires?.some(id => !ids.has(id))) throw new Error('Integration check requires an unknown stage')
      if (check.stageOnly !== undefined) throw new Error(`Integration check ${check.name}: stageOnly belongs to stage checks; an integration check runs only at the gate`)
      assertTimeoutReason(check, 'Integration')
    }
    assertIntegrationFiles(value.integration, value.stages.length)
  }
  assertUnambiguousOwnership(value, orderedStages(value))
  return value
}

function assertIntegrationFiles(integration: Integration, stageCount: number): void {
  if (!integration.files) return
  if (stageCount === 1) throw new Error('Integration: files belong on the sole stage of a single-stage plan; integration.files grants files to the integration repair of a multi-stage plan')
  if (integration.files.some(path => !safeRelativePath(path))) throw new Error('Integration: files must be literal repository-relative paths')
}

/** Every file a worker of the plan may edit: each stage's files, then the integration repair's own. */
export function planFiles(plan: Plan): string[] {
  return [...new Set([...plan.stages.flatMap(stage => stage.files), ...plan.integration?.files ?? []])]
}

/**
 * The plan `source` with `files` appended to its `integration.files` and nothing else changed, comments and layout kept.
 * Throws when the plan has no integration contract or the revised plan is invalid or differs in anything else.
 */
export function withIntegrationFiles(source: string, files: readonly string[]): string {
  const plan = parsePlan(source)
  if (!plan.integration) throw new Error('The plan has no integration contract to own files')
  const integrationFiles = [...plan.integration.files ?? [], ...files]
  const document = parseDocument(source, { uniqueKeys: true })
  document.setIn(['integration', 'files'], integrationFiles)
  const revised = document.toString()
  if (!isDeepStrictEqual(parsePlan(revised), { ...plan, integration: { ...plan.integration, files: integrationFiles } })) throw new Error('Adding integration.files would change more of the plan than that list')
  return revised
}

function assertTimeoutReason(check: Check, owner: string): void {
  if (check.timeoutSec > STANDARD_CHECK_TIMEOUT_SEC && !check.timeoutReason?.trim()) throw new Error(`${owner}: check ${check.name} sets timeoutSec ${check.timeoutSec}, above ${STANDARD_CHECK_TIMEOUT_SEC}; state why it needs that long in timeoutReason`)
}

function assertUnambiguousOwnership(plan: Plan, ordered: Stage[]): void {
  const ancestors = new Map<string, Set<string>>()
  for (const stage of ordered) {
    ancestors.set(stage.id, new Set(stage.dependsOn.flatMap(id => [id, ...ancestors.get(id) ?? []])))
  }
  const related = (a: string, b: string) => ancestors.get(a)!.has(b) || ancestors.get(b)!.has(a)
  const owners = new Map<string, string[]>()
  for (const stage of plan.stages) for (const file of stage.files) {
    const others = owners.get(file) ?? []
    const independent = others.find(other => !related(other, stage.id))
    if (independent !== undefined) throw new Error(`Stages ${independent} and ${stage.id} both own ${file} without a dependency between them: ambiguous ownership`)
    owners.set(file, [...others, stage.id])
  }
}

function validatePanel(stage: Pick<Stage, 'reviewers' | 'risks' | 'journeys'>, label: string): void {
  const roles = new Set(stage.reviewers.map(reviewer => reviewer.role))
  if (roles.size !== stage.reviewers.length) throw new Error(`${label}: duplicate reviewer`)
  for (const risk of stage.risks) {
    if (!roles.has(risk)) throw new Error(`${label}: ${risk} risk requires its specialist`)
  }
  if (stage.reviewers.some(reviewer => !stage.risks.includes(reviewer.role))) throw new Error(`${label}: reviewer must address a declared risk`)
  if (stage.journeys) {
    if (!roles.has('user-experience')) throw new Error(`${label}: journeys require a user-experience reviewer`)
    if (new Set(stage.journeys.map(journey => journey.id)).size !== stage.journeys.length) throw new Error(`${label}: duplicate journey ID`)
    for (const journey of stage.journeys) {
      const url = new URL(journey.url)
      if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) throw new Error(`${label}: journey URL must target a loopback test environment without credentials`)
    }
  }
}

// Every stage check runs twice: in its stage's worktree, against that stage's change alone, and again at the
// integration gate against every stage merged together. A check that measures "what this stage changed" means
// something different in each place -- at the gate its range is the whole plan, which no repair can shrink -- so
// it must say it is stage-only rather than become a gate nothing but reverting the run can pass.
export function gateChecks(plan: Plan): Check[] {
  const checks = [...plan.stages.flatMap(stage => stage.checks.filter(check => !check.stageOnly)), ...(plan.integration?.checks ?? [])]
  return [...new Map(checks.map(check => [check.command, check])).values()]
}

const DIFF_RELATIVE = /\bDOWNBEAT_STAGE_BASE\b|\bgit\s+merge-base\b/
const FAILURE_TO_ENVIRONMENT_EXIT = /\|\|\s*exit\s+75\b/

export function assertExecutablePlan(plan: Plan): void {
  for (const stage of plan.stages) for (const check of stage.checks) {
    if (!check.stageOnly && DIFF_RELATIVE.test(check.command)) throw new Error(`Stage ${stage.id}: check ${check.name} measures the stage's own change, so it must set stageOnly: true; the integration gate re-runs every other stage check against the whole plan`)
  }
  const owned = [...plan.stages.flatMap(stage => stage.checks.map(check => ({ owner: `Stage ${stage.id}`, check }))), ...(plan.integration?.checks ?? []).map(check => ({ owner: 'Integration', check }))]
  for (const { owner, check } of owned) {
    if (FAILURE_TO_ENVIRONMENT_EXIT.test(check.command)) throw new Error(`${owner}: check ${check.name} turns a failure into exit 75 (\`|| exit 75\`). Exit 75 means the environment, not the code, failed, so the controller would retry a real failure instead of repairing it; let the command's own status stand, and exit 75 only from a probe of an environment precondition`)
  }
  if (plan.stages.length > 1 && !gateChecks(plan).length) throw new Error('Every check is stageOnly, so the integration gate would verify nothing; keep or add a check that holds for the integrated plan')
  if (plan.stages.length > 1 && !plan.integration) throw new Error('Multi-stage plans require an explicit integration brief, risks and reviewers (an empty panel is allowed with a reason in the brief)')
  if (plan.stages.length === 1 && plan.integration && (plan.integration.reviewers.length || plan.integration.checks?.length || plan.integration.journeys?.length)) throw new Error('Single-stage plans must declare reviewers, checks and journeys on their sole stage; a separate integration pass runs only for multi-stage plans')
}

// A family alias runs the installed Claude Code's latest release of that family, so a plan never pins a model
// version that a later release supersedes. Opus is the default; Sonnet is the documentation-only exception.
export const MODEL_FAMILIES = ['opus', 'sonnet'] as const
// Plain text and MDX are excluded: build and dependency files use .txt, and MDX is executable JSX.
const PROSE_DOCUMENT = /\.(?:md|markdown|rst|adoc)$/i

// Names the first offending file and counts the rest, so a message stays short for a stage that owns many files.
function nonProseRequire(files: string[]): string {
  return files.length === 1 ? `${files[0]} requires` : `${files[0]} and ${files.length - 1} other non-prose files require`
}

export function isProseOnly(files: readonly string[]): boolean {
  return files.length > 0 && files.every(file => PROSE_DOCUMENT.test(file))
}

export interface RoleChoice { label: string; choice: ModelChoice; files: string[]; security: boolean }

// Applies the authoring policy to new contracts. Saved runs keep their recorded choices, so this runs when a plan is
// validated, prepared or amended, never when a run is loaded. An amendment checks only the stages it changes.
export function assertModelPolicy(plan: Plan, changed?: ReadonlySet<string>): void {
  const everyFile = planFiles(plan)
  const roles: RoleChoice[] = []
  if (!changed) roles.push({ label: 'Core reviewer', choice: plan.coreReviewer, files: everyFile, security: hasSecurityRisk(plan) })
  for (const stage of plan.stages) {
    if (changed && !changed.has(stage.id)) continue
    const security = stage.risks.includes('security')
    roles.push({ label: `Stage ${stage.id} implementer`, choice: stage.implementer, files: stage.files, security })
    if (stage.implementer.repair) roles.push({ label: `Stage ${stage.id} repair`, choice: stage.implementer.repair, files: stage.files, security })
    for (const reviewer of stage.reviewers) roles.push({ label: `Stage ${stage.id} ${reviewer.role} reviewer`, choice: reviewer, files: stage.files, security: reviewer.role === 'security' })
  }
  if (plan.integration && (!changed || changed.has('_integration'))) {
    for (const reviewer of plan.integration.reviewers) roles.push({ label: `Integration ${reviewer.role} reviewer`, choice: reviewer, files: everyFile, security: reviewer.role === 'security' })
  }
  const violations = roles.flatMap(policyViolations)
  if (violations.length) throw new Error(`Model policy (runtime/plan-authoring.md):\n${violations.join('\n')}`)
}

// A stage edit can widen the files a plan-wide role covers without editing that role, so an amendment re-applies the
// documentation-only rule to the core reviewer and the integration panel over the amended plan's files.
export function assertPlanWideSonnetScope(plan: Plan): void {
  const code = planFiles(plan).filter(file => !PROSE_DOCUMENT.test(file))
  const roles: Array<[string, ModelChoice]> = [['Core reviewer', plan.coreReviewer], ...(plan.integration?.reviewers ?? []).map((reviewer): [string, ModelChoice] => [`Integration ${reviewer.role} reviewer`, reviewer])]
  const violations = code.length ? roles.filter(([, choice]) => choice.model === 'sonnet').map(([label]) => `${label}: Sonnet is limited to documentation-only prose; ${nonProseRequire(code)} Opus`) : []
  if (violations.length) throw new Error(`Model policy (runtime/plan-authoring.md):\n${violations.join('\n')}`)
}

export function hasSecurityRisk(plan: Plan): boolean {
  return plan.stages.some(stage => stage.risks.includes('security')) || Boolean(plan.integration?.risks.includes('security'))
}

// The same rules for choices made outside a plan, such as a standalone review panel.
export function assertRolePolicy(roles: RoleChoice[]): void {
  const violations = roles.flatMap(policyViolations)
  if (violations.length) throw new Error(`Model policy (runtime/plan-authoring.md):\n${violations.join('\n')}`)
}

function policyViolations({ label, choice, files, security }: RoleChoice): string[] {
  if (!(MODEL_FAMILIES as readonly string[]).includes(choice.model)) return [`${label}: use the family alias opus (or sonnet for documentation-only prose), not ${choice.model}; Claude Code resolves the alias to that family's latest release`]
  const violations: string[] = []
  if (choice.effort === 'max') violations.push(`${label}: choose low, medium, high or xhigh; plans do not use max effort`)
  if (security && choice.effort !== 'xhigh') violations.push(`${label}: security work uses xhigh effort`)
  if (choice.model === 'sonnet') {
    const code = files.filter(file => !PROSE_DOCUMENT.test(file))
    if (security || code.length) violations.push(`${label}: Sonnet is limited to documentation-only prose; ${security ? 'security work requires' : nonProseRequire(code)} Opus`)
    if (!['low', 'medium'].includes(choice.effort)) violations.push(`${label}: Sonnet runs at low or medium effort`)
    if (!choice.modelReason) violations.push(`${label}: record a modelReason justifying the documentation-only Sonnet exception`)
  }
  return violations
}

export function orderedStages(plan: Plan): Stage[] {
  const remaining = [...plan.stages]
  const ordered: Stage[] = []
  const done = new Set<string>()
  while (remaining.length) {
    const index = remaining.findIndex(stage => stage.dependsOn.every(id => done.has(id)))
    if (index < 0) throw new Error('Stage dependencies contain a cycle')
    const [stage] = remaining.splice(index, 1)
    ordered.push(stage)
    done.add(stage.id)
  }
  return ordered
}
