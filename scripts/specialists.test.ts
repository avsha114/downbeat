import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { assertExecutablePlan, parsePlan, SPECIALISTS, type Journey, type ReviewChoice, type Reviewer } from './plan.js'
import { fixturePlan } from './fixtures.js'
import { integrationStage } from './integration.js'
import { pipelineItem } from './pipeline.js'
import { MAX_REPAIR_ROUNDS, parseReview, REVIEW_SCHEMA, validateJourneyReview, type Review } from './review.js'
import { childOptions, planMcpGrants, workerPrompt, type Dispatch } from './transport.js'
import type { Request } from './workflow.js'

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const choice = (role: ReviewChoice['role']): ReviewChoice => ({ role, reason: `Verify ${role}`, model: 'opus', effort: 'high', mcp: [] })
const journey: Journey = { id: 'workspace-switch', url: 'http://127.0.0.1:3000/items', steps: ['Switch workspaces'], expected: ['Only selected workspace items are visible'] }
const clean: Review = { complete: true, findings: [], resolved: [], summary: 'Verified' }

describe('specialist and integration contracts', () => {
  it('parses a multi-stage plan without an integration contract, and executes it only with one', () => {
    const plan = fixturePlan()
    delete plan.integration
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'] })
    expect(parsePlan(stringify(plan))).toEqual(plan)
    expect(() => assertExecutablePlan(plan)).toThrow('explicit integration')
    plan.integration = { brief: 'Only correctness crosses these boundaries', risks: [], reviewers: [] }
    expect(() => assertExecutablePlan(parsePlan(stringify(plan)))).not.toThrow()
  })
  it.each(['failure-recovery', 'documentation-contract'] as const)('selects %s only with its declared risk', role => {
    const plan = fixturePlan()
    plan.stages[0].risks = [role]
    expect(() => parsePlan(stringify(plan))).toThrow('requires its specialist')
    plan.stages[0].reviewers = [choice(role)]
    expect(parsePlan(stringify(plan)).stages[0].reviewers[0].role).toBe(role)
  })
  it('refuses single-stage final checks or specialists that would otherwise never run', () => {
    const plan = fixturePlan()
    expect(() => assertExecutablePlan(plan)).not.toThrow()
    plan.integration = { brief: 'Final check', risks: ['operations'], reviewers: [choice('operations')] }
    expect(() => assertExecutablePlan(parsePlan(stringify(plan)))).toThrow('sole stage')
    plan.integration = { brief: 'Final check', risks: [], reviewers: [], checks: [{ name: 'required', command: 'true', timeoutSec: 1 }] }
    expect(() => assertExecutablePlan(parsePlan(stringify(plan)))).toThrow('sole stage')
    delete plan.integration
    plan.stages[0].risks = ['user-experience']; plan.stages[0].reviewers = [choice('user-experience')]; plan.stages[0].journeys = [journey]
    expect(() => assertExecutablePlan(parsePlan(stringify(plan)))).not.toThrow()
  })
  it('enforces integration risk coverage, unique reviewers and known check dependencies', () => {
    const plan = fixturePlan()
    plan.integration!.risks = ['operations']
    expect(() => parsePlan(stringify(plan))).toThrow('requires its specialist')
    plan.integration!.reviewers = [choice('operations')]
    expect(parsePlan(stringify(plan)).integration).toEqual(plan.integration)
    plan.integration!.reviewers.push(choice('operations'))
    expect(() => parsePlan(stringify(plan))).toThrow('duplicate reviewer')
    plan.integration!.reviewers = [choice('security')]
    plan.integration!.risks = []
    expect(() => parsePlan(stringify(plan))).toThrow('declared risk')
    plan.integration!.reviewers = []
    plan.integration!.checks = [{ name: 'combined', command: 'true', timeoutSec: 1, requires: ['missing'] }]
    expect(() => parsePlan(stringify(plan))).toThrow('unknown stage')
  })
  it('uses the explicit final panel in Workflow routes, preserving independent model and MCP choices', () => {
    const plan = fixturePlan()
    plan.stages[0].risks = ['security']
    plan.stages[0].reviewers = [choice('security')]
    plan.integration = { brief: 'Verify runtime recovery and operations', risks: ['operations', 'failure-recovery'], reviewers: [
      { ...choice('operations'), model: 'sonnet', effort: 'medium', mcp: ['browser'] }, choice('failure-recovery'),
    ], checks: [{ name: 'combined', command: 'test -f combined', timeoutSec: 3 }] }
    const stage = integrationStage(plan)
    expect(stage.reviewers).toEqual(plan.integration.reviewers)
    expect(stage.checks.map(check => check.command)).toEqual(['test -f value.txt', 'test -f combined'])
    const request = { id: 'a'.repeat(32), dispatch: { role: 'correctness', controller: { stage: '_integration', runDir: '/tmp/run', planHash: 'b'.repeat(64), generation: 0, round: 0 } } } as Request
    const item = pipelineItem(request, plan, plugin, '/tmp/profile')
    expect(item.routes['operations:initial']).toMatchObject({ model: 'sonnet', effort: 'medium', phase: 'Verify' })
    expect(item.routes['failure-recovery:initial']).toBeDefined()
    expect(item.routes['security:initial']).toBeUndefined()
    // One dispatch budget per round (initial + repairs) across the implementer, correctness and the two planned integration reviewers.
    expect(item.limit).toBe((MAX_REPAIR_ROUNDS + 1) * 4)
    expect(planMcpGrants(plan)).toContainEqual({ name: 'browser', source: 'integration reviewer operations' })
    const dispatch: Dispatch = { ...plan.integration.reviewers[0], worktree: '/tmp/worktree', prompt: 'Verify', mcp: ['browser'] }
    const options = childOptions(dispatch, { browser: { command: 'fixture-browser' } }, new AbortController())
    expect(options.mcpServers).toEqual({ browser: { command: 'fixture-browser' } })
    expect(options.tools).not.toContain('Edit')
  })
  it('gives the integration pass of a plan without an integration contract no specialist', () => {
    const plan = fixturePlan(); delete plan.integration
    plan.stages[0].risks = ['security']; plan.stages[0].reviewers = [choice('security')]
    expect(() => assertExecutablePlan(parsePlan(stringify(plan)))).not.toThrow()
    expect(integrationStage(plan).reviewers).toEqual([])
  })
  it('validates browser journey ownership, identity and isolated URLs', () => {
    const plan = fixturePlan()
    plan.integration!.journeys = [journey]
    expect(() => parsePlan(stringify(plan))).toThrow('user-experience')
    plan.integration!.risks = ['user-experience']; plan.integration!.reviewers = [choice('user-experience')]
    expect(parsePlan(stringify(plan)).integration?.journeys).toEqual([journey])
    for (const url of ['https://production.example/', 'file:///tmp/page', 'http://user:secret@localhost/']) {
      plan.integration!.journeys = [{ ...journey, url }]
      expect(() => parsePlan(stringify(plan))).toThrow('loopback')
    }
    plan.integration!.journeys = [journey, structuredClone(journey)]
    expect(() => parsePlan(stringify(plan))).toThrow('duplicate journey')
  })
})

describe('journey evidence acceptance', () => {
  it('accepts executed success and explicit incomplete evidence without fabricating a pass', () => {
    const report = { ...clean, journeys: [{ id: journey.id, status: 'passed' as const, evidence: 'Executed workspace switch; observed only B items; trace /tmp/switch.zip' }] }
    expect(() => validateJourneyReview([journey], 'user-experience', parseReview(report))).not.toThrow()
    expect(() => validateJourneyReview([journey], 'user-experience', { ...clean, complete: false, summary: 'Browser unavailable' })).not.toThrow()
  })
  it.each([undefined, [], [{ id: 'other', status: 'passed' as const, evidence: 'Wrong journey' }]])('refuses missing or mismatched journey evidence', journeys => {
    expect(() => validateJourneyReview([journey], 'user-experience', { ...clean, journeys })).toThrow('every planned journey')
  })
  it('refuses duplicate, blocked, skipped and failed-as-clean evidence', () => {
    const result = { id: journey.id, status: 'passed' as const, evidence: 'Observed' }
    expect(() => validateJourneyReview([journey], 'user-experience', { ...clean, journeys: [result, result] })).toThrow()
    expect(() => validateJourneyReview([journey], 'user-experience', { ...clean, journeys: [{ ...result, status: 'blocked' }] })).toThrow('cannot be reported as complete')
    expect(() => parseReview({ ...clean, journeys: [{ ...result, status: 'skipped' }] })).toThrow('Invalid review')
    expect(() => validateJourneyReview([journey], 'user-experience', { ...clean, journeys: [{ ...result, status: 'failed' }] })).toThrow('blocking finding')
  })
  it('accepts a reproduced failed journey for repair when its report carries a blocking finding', () => {
    const report: Review = { ...clean, journeys: [{ id: journey.id, status: 'failed', evidence: 'Switching to B still displays workspace A items' }], findings: [
      { id: 'workspace-scope', severity: 'major', file: 'items.ts', description: 'Workspace switch retains wrong items', evidence: 'B displays A fixture after switch', fixedWhen: 'Only B fixture items remain after switching to B' },
    ] }
    expect(() => validateJourneyReview([journey], 'user-experience', parseReview(report))).not.toThrow()
  })
})

describe('scoped prompt composition', () => {
  const request: Dispatch = { role: 'architecture', model: 'opus', effort: 'high', worktree: '/tmp/stage', prompt: 'Inspect the changed types', mcp: [] }
  const methods: Record<Reviewer, string> = {
    correctness: 'concrete regression',
    architecture: 'Type-design analysis',
    security: 'an unlisted surviving sibling is a new finding citing the original',
    concurrency: 'deterministic reproduction',
    'data-migration': 'expand, migrate and contract',
    'api-contract': 'VALUE: every occurrence matches',
    performance: 'order-of-growth regression',
    accessibility: 'WCAG AA',
    'user-experience': 'one {id, status, evidence}',
    operations: 'Never deploy, restart shared services',
    'failure-recovery': 'persisted status',
    'documentation-contract': 'claim → authoritative evidence',
  }
  it('keeps generic reviewer restrictions beside the role method', () => {
    const prompt = workerPrompt(plugin, request)
    expect(SPECIALISTS.architecture).toContain('invariants')
    expect(prompt).toContain('Do not edit source')
    expect(prompt).not.toContain('Audit the changed documentation')
  })
  it.each(Object.keys(methods) as Reviewer[])('loads only the %s method guide', role => {
    const prompt = workerPrompt(plugin, { ...request, role })
    expect(prompt).toContain(`INSTRUCTION SOURCE: ${resolve(plugin, 'runtime/specialists', `${role}.md`)}\n`)
    expect(prompt.match(/INSTRUCTION SOURCE: [^\n]*\/runtime\/specialists\//g)).toHaveLength(1)
    for (const [other, phrase] of Object.entries(methods)) expect(prompt.includes(phrase), `${other} method`).toBe(other === role)
  })
  it('gives core correctness the registration-free mirror mutation recipe', () => {
    const prompt = workerPrompt(plugin, { ...request, role: 'correctness' })
    expect(prompt).toContain('a mirror <tmp> from `mktemp -d`: `git clone -sn <worktree> <tmp>`, `git -C <tmp> switch --detach <HEAD sha>`')
    expect(prompt).toContain('`git -C <worktree> diff --binary HEAD | git -C <tmp> apply --binary`')
    expect(prompt).toContain('dependency and generated directories like node_modules; never symlink or install')
    expect(prompt).toContain('use temporary files outside the worktree for scratch fixtures')
    expect(prompt).toContain('report the guard unverified for an environment reason, not a major')
    expect(prompt).not.toContain('worktree add')
    expect(prompt).not.toContain('archive HEAD')
  })
  it.each([
    ['correctness', 'A case an acceptance item names is covered only by that literal case, not a near-miss'],
    ['correctness', 'a binary classifier, a positive fixture per side; a threshold, fixtures just inside and outside it'],
    ['security', 'every attacker-controlled field of the data model, to every sink, including any that bypasses it'],
    ['concurrency', 'vary one factor at a time (the failing subset, one file without parallelism, the full suite with a raised timeout)'],
    ['concurrency', 'or, when execution is infeasible, a precise schedule through reachable code'],
    ['documentation-contract', 'names the step, in the document\'s own run order, that makes the reader run it'],
    ['performance', 'a regression claim reports one probe\'s output before and after the change'],
  ] as const)('keeps the restored %s lesson: %s', (role, phrase) => {
    expect(workerPrompt(plugin, { ...request, role })).toContain(phrase)
  })
  it('leaves closures to the result schema reviewer.md defers to', () => {
    expect(REVIEW_SCHEMA.properties.resolved.description).toMatch(/own.*this re-review verified fixed/)
  })
  it('makes a test that cannot fail on an acceptance guard a major without a behavioral failure', () => {
    expect(workerPrompt(plugin, { ...request, role: 'correctness' })).toContain('guarding an acceptance item no other check covers, it is a major even without a behavioral failure')
  })
  it('exposes diagnosis and on-demand analysts without granting implementation authority', () => {
    for (const name of ['root-cause-investigator', 'dependency-analyst', 'spec-miner', 'harness-evaluator']) {
      const role = readFileSync(resolve(plugin, `agents/role-${name}.md`), 'utf8')
      const frontmatter = role.split('---')[1]
      expect(frontmatter).not.toMatch(/tools:.*(?:Write|Edit|Agent)/)
    }
    expect(readFileSync(resolve(plugin, 'commands/debug.md'), 'utf8')).toContain('Then STOP')
  })
})
