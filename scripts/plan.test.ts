import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { assertExecutablePlan, assertModelPolicy, assertPlanWideSonnetScope, gateChecks, orderedStages, parsePlan, safeRelativePath, withIntegrationFiles, type Plan } from './plan.js'
import { integrationStage } from './integration.js'

import { fixturePlan } from './fixtures.js'

function validate(plan: Plan): { status: number | null; stdout: string; stderr: string } {
  const directory = mkdtempSync(join(tmpdir(), 'downbeat-plan-validate-'))
  try {
    writeFileSync(join(directory, 'plan.yaml'), stringify(plan))
    return spawnSync(resolve('node_modules/.bin/tsx'), [resolve('downbeat.ts'), 'validate', join(directory, 'plan.yaml')], { cwd: directory, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: directory } })
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

function twoStagePlan(): Plan {
  const plan = fixturePlan()
  plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], checks: [{ name: 'two', command: 'test -f two.txt', timeoutSec: 5 }] })
  return plan
}

function integrationOf(plan: Plan): NonNullable<Plan['integration']> {
  if (!plan.integration) throw new Error('The fixture plan has no integration brief')
  return plan.integration
}

describe('plan contract', () => {
  it('accepts a complete explicit plan', () => expect(parsePlan(stringify(fixturePlan()))).toEqual(fixturePlan()))
  it('refuses missing risk coverage and duplicate panel entries', () => {
    const plan = fixturePlan()
    plan.stages[0].risks = ['security']
    expect(() => parsePlan(stringify(plan))).toThrow('requires its specialist')
    plan.stages[0].reviewers = [{ role: 'security', reason: 'Authorization changes', model: 'opus', effort: 'high' }]
    expect(parsePlan(stringify(plan)).stages[0].reviewers).toHaveLength(1)
    plan.stages[0].reviewers.push(plan.stages[0].reviewers[0])
    expect(() => parsePlan(stringify(plan))).toThrow()
  })
  it('refuses duplicate YAML keys, aliases and unknown fields', () => {
    expect(() => parsePlan('downbeat: 2\ndownbeat: 2')).toThrow()
    expect(() => parsePlan('a: &a [1]\nb: *a')).toThrow()
    expect(() => parsePlan(stringify({ ...fixturePlan(), tiers: [] }))).toThrow('Invalid Downbeat plan')
  })
  it('refuses invalid dependencies, duplicate stage IDs and cycles', () => {
    const plan = fixturePlan()
    plan.stages[0].dependsOn = ['missing']
    expect(() => parsePlan(stringify(plan))).toThrow('invalid dependency')
    plan.stages[0].dependsOn = ['2']
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', dependsOn: ['1'] })
    expect(() => orderedStages(plan)).toThrow('cycle')
    plan.stages[1].id = '1'
    expect(() => parsePlan(stringify(plan))).toThrow('unique')
  })
  it('refuses a file owned by two stages that do not depend on each other', () => {
    const plan = fixturePlan()
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2' })
    expect(() => parsePlan(stringify(plan))).toThrow('Stages 1 and 2 both own value.txt without a dependency between them: ambiguous ownership')
    plan.stages[1].dependsOn = ['1']
    expect(parsePlan(stringify(plan)).stages).toHaveLength(2)
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '3', dependsOn: ['1'] })
    expect(() => parsePlan(stringify(plan))).toThrow('Stages 2 and 3 both own value.txt')
  })
  it.each(['../escape', '/absolute', '.git/config', 'a/.GIT/x', 'a\\b', 'src/*.ts', 'src//x'])('refuses unsafe or ambiguous owned path %s', path => expect(safeRelativePath(path)).toBe(false))

  it('keeps a stage-only check out of the gate unless another stage asks for the same command there', () => {
    const plan = fixturePlan()
    plan.stages[0].checks.push({ name: 'fence', command: 'test ! -e two.txt', timeoutSec: 5, stageOnly: true })
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'] })
    expect(gateChecks(parsePlan(stringify(plan))).map(check => check.command)).toEqual(['test -f value.txt'])
    delete plan.stages[1].checks[1].stageOnly
    expect(gateChecks(plan).map(check => check.command)).toEqual(['test -f value.txt', 'test ! -e two.txt'])
  })
  it('refuses a check that measures its own stage unless it is stage-only, and a gate left with nothing to run', () => {
    const plan = fixturePlan()
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'] })
    for (const command of ['test -z "$(git diff --name-only $(git merge-base HEAD main) HEAD -- src)"', 'test -z "$(git diff --name-only "$DOWNBEAT_STAGE_BASE" -- src)"']) {
      plan.stages[0].checks[1] = { name: 'fence', command, timeoutSec: 5 }
      expect(() => assertExecutablePlan(plan)).toThrow('must set stageOnly: true')
      plan.stages[0].checks[1].stageOnly = true
      expect(() => assertExecutablePlan(plan)).not.toThrow()
    }
    for (const stage of plan.stages) for (const check of stage.checks) check.stageOnly = true
    expect(() => assertExecutablePlan(plan)).toThrow('would verify nothing')
    plan.integration!.checks = [{ name: 'whole plan', command: 'test "$DOWNBEAT_STAGE_BASE"', timeoutSec: 5 }]
    expect(() => assertExecutablePlan(plan)).not.toThrow()
    plan.integration!.checks[0].stageOnly = false
    expect(() => parsePlan(stringify(plan))).toThrow('stageOnly belongs to stage checks')
  })
})

describe('check timeouts and the environment exit', () => {
  it('allows up to 1800 s, and above 600 s only with a stated reason, on stage and integration checks', () => {
    const plan = fixturePlan()
    plan.stages[0].checks[0].timeoutSec = 900
    expect(() => parsePlan(stringify(plan))).toThrow('Stage 1: check value exists sets timeoutSec 900, above 600; state why it needs that long in timeoutReason')
    plan.stages[0].checks[0].timeoutReason = '   '
    expect(() => parsePlan(stringify(plan))).toThrow('state why it needs that long in timeoutReason')
    plan.stages[0].checks[0].timeoutReason = 'The full browser suite runs about 12 minutes on this host'
    expect(parsePlan(stringify(plan)).stages[0].checks[0]).toMatchObject({ timeoutSec: 900, timeoutReason: 'The full browser suite runs about 12 minutes on this host' })
    plan.stages[0].checks[0].timeoutSec = 1800
    expect(() => parsePlan(stringify(plan))).not.toThrow()
    plan.stages[0].checks[0].timeoutSec = 1801
    expect(() => parsePlan(stringify(plan))).toThrow('Invalid Downbeat plan')
    plan.stages[0].checks[0] = { name: 'value exists', command: 'test -f value.txt', timeoutSec: 600 }
    integrationOf(plan).checks = [{ name: 'suite', command: 'npm run e2e', timeoutSec: 601 }]
    expect(() => parsePlan(stringify(plan))).toThrow('Integration: check suite sets timeoutSec 601')
  })

  it('refuses a check that turns a test failure into exit 75, and allows exit 75 from an environment probe', () => {
    const plan = fixturePlan()
    for (const command of ['npx vitest run --maxWorkers=2 || exit 75', 'npm test ||exit   75', 'pytest -q || exit 75;']) {
      plan.stages[0].checks[0].command = command
      expect(() => assertExecutablePlan(plan), command).toThrow('Stage 1: check value exists turns a failure into exit 75 (`|| exit 75`). Exit 75 means the environment, not the code, failed')
    }
    plan.stages[0].checks[0].command = 'if [ ! -S /var/run/docker.sock ]; then echo "docker is not running"; exit 75; fi; docker compose ps'
    expect(() => assertExecutablePlan(plan)).not.toThrow()
    integrationOf(plan).checks = [{ name: 'suite', command: 'npm run e2e || exit 75', timeoutSec: 600 }]
    expect(() => assertExecutablePlan(plan)).toThrow('Integration: check suite turns a failure into exit 75')
  })

  it('applies both rules through `downbeat.ts validate`, and keeps exclusive on a check', () => {
    const plan = fixturePlan()
    plan.stages[0].checks[0] = { name: 'unit', command: 'npx vitest run --maxWorkers=2 || exit 75', timeoutSec: 900, timeoutReason: 'The suite runs about 12 minutes', exclusive: true }
    const refused = validate(plan)
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('Exit 75 means the environment, not the code, failed')
    plan.stages[0].checks[0].command = 'npx vitest run --maxWorkers=2'
    expect(validate(plan)).toMatchObject({ status: 0, stdout: expect.stringContaining('"valid":true') })
    delete plan.stages[0].checks[0].timeoutReason
    expect(validate(plan).stderr).toContain('state why it needs that long in timeoutReason')
    expect(parsePlan(stringify({ ...plan, stages: [{ ...plan.stages[0], checks: [{ name: 'db', command: 'true', timeoutSec: 5, exclusive: true }] }] })).stages[0].checks[0].exclusive).toBe(true)
  })
})

describe('model policy', () => {
  it.each(['claude-opus-5-5', 'claude-sonnet-5', 'haiku', 'fable'])('refuses %s so every role runs its family\'s latest release', model => {
    const plan = fixturePlan()
    plan.stages[0].implementer.model = model
    expect(() => assertModelPolicy(plan)).toThrow(`Stage 1 implementer: use the family alias opus (or sonnet for documentation-only prose), not ${model}`)
  })
  it('refuses max effort and accepts every other Opus effort', () => {
    const plan = fixturePlan()
    for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
      plan.coreReviewer.effort = effort
      expect(() => assertModelPolicy(plan)).not.toThrow()
    }
    plan.coreReviewer.effort = 'max'
    expect(() => assertModelPolicy(plan)).toThrow('Core reviewer: choose low, medium, high or xhigh')
  })
  it('limits Sonnet to justified low or medium effort on documentation-only files', () => {
    const plan = fixturePlan()
    plan.stages[0].files = ['docs/guide.md']
    plan.stages[0].implementer = { model: 'sonnet', effort: 'medium', modelReason: 'Prose-only guide update' }
    expect(() => assertModelPolicy(plan)).not.toThrow()
    plan.stages[0].files.push('a.ts', 'b.ts', 'c.ts')
    expect(() => assertModelPolicy(plan)).toThrow('Stage 1 implementer: Sonnet is limited to documentation-only prose; a.ts and 2 other non-prose files require Opus')
    plan.stages[0].files.splice(1)
    for (const file of ['docs/example.ts', 'requirements.txt', 'docs/Tabs.mdx']) {
      plan.stages[0].files.push(file)
      expect(() => assertModelPolicy(plan)).toThrow(`Stage 1 implementer: Sonnet is limited to documentation-only prose; ${file} requires Opus`)
      plan.stages[0].files.pop()
    }
    plan.stages[0].implementer.effort = 'high'
    delete plan.stages[0].implementer.modelReason
    expect(() => assertModelPolicy(plan)).toThrow(/Sonnet runs at low or medium effort\n.*record a modelReason/)
  })
  it('requires xhigh for security implementation, repair, review and the core reviewer', () => {
    const plan = fixturePlan()
    plan.stages[0].risks = ['security']
    plan.stages[0].implementer.repair = { model: 'opus', effort: 'high' }
    plan.stages[0].reviewers = [{ role: 'security', reason: 'Authorization changes', model: 'opus', effort: 'high' }]
    const labels = ['Core reviewer', 'Stage 1 implementer', 'Stage 1 repair', 'Stage 1 security reviewer']
    expect(() => assertModelPolicy(plan)).toThrow(labels.map(label => `${label}: security work uses xhigh effort`).join('\n'))
    for (const choice of [plan.coreReviewer, plan.stages[0].implementer, plan.stages[0].implementer.repair, plan.stages[0].reviewers[0]]) choice.effort = 'xhigh'
    expect(() => assertModelPolicy(plan)).not.toThrow()
  })
  it('checks only the stages an amendment changes, leaving saved choices alone', () => {
    const plan = fixturePlan()
    plan.coreReviewer.model = 'claude-opus-5'
    plan.stages.push({ ...structuredClone(plan.stages[0]), id: '2', files: ['two.txt'], implementer: { model: 'claude-sonnet-5', effort: 'high' } })
    expect(() => assertModelPolicy(plan, new Set(['1']))).not.toThrow()
    expect(() => assertModelPolicy(plan, new Set(['2']))).toThrow('Stage 2 implementer')
    expect(() => assertModelPolicy(plan)).toThrow('Core reviewer')
  })
})

describe('files the integration repair owns', () => {
  it('validates a multi-stage plan declaring integration.files and gives the integration stage those files', () => {
    const plan = twoStagePlan()
    integrationOf(plan).files = ['test/helpers/x.ts']
    expect(validate(plan)).toMatchObject({ status: 0, stdout: expect.stringContaining('"valid":true') })
    expect(integrationStage(parsePlan(stringify(plan))).files).toEqual(['value.txt', 'two.txt', 'test/helpers/x.ts'])
  })

  it('refuses integration.files on a single-stage plan', () => {
    const plan = fixturePlan()
    integrationOf(plan).files = ['test/helpers/x.ts']
    expect(() => parsePlan(stringify(plan))).toThrow('Integration: files belong on the sole stage of a single-stage plan')
    expect(validate(plan).stderr).toContain('files belong on the sole stage of a single-stage plan')
  })

  it.each(['../escape', '/absolute', '.git/config', 'src/*.ts'])('refuses the unsafe integration file %s, and an empty list', path => {
    const plan = twoStagePlan()
    integrationOf(plan).files = [path]
    expect(() => parsePlan(stringify(plan))).toThrow('Integration: files must be literal repository-relative paths')
    integrationOf(plan).files = []
    expect(() => parsePlan(stringify(plan))).toThrow('Invalid Downbeat plan')
  })

  it('counts integration.files among the files the core reviewer and the integration panel cover', () => {
    const plan = twoStagePlan()
    for (const stage of plan.stages) stage.files = [`${stage.id}.md`]
    plan.coreReviewer = { model: 'sonnet', effort: 'medium', modelReason: 'Prose-only plan' }
    expect(() => assertModelPolicy(plan)).not.toThrow()
    integrationOf(plan).files = ['test/helpers/x.ts']
    expect(() => assertModelPolicy(plan)).toThrow('Core reviewer: Sonnet is limited to documentation-only prose; test/helpers/x.ts requires Opus')
    expect(() => assertPlanWideSonnetScope(plan)).toThrow('Core reviewer: Sonnet is limited to documentation-only prose; test/helpers/x.ts requires Opus')
  })

  it('adds integration files to a plan source keeping its comments and every other value', () => {
    const plan = twoStagePlan()
    const source = `# The owner's plan\n${stringify(plan)}`
    const revised = withIntegrationFiles(source, ['test/helpers/x.ts'])
    expect(revised.startsWith("# The owner's plan\n")).toBe(true)
    expect(parsePlan(revised)).toEqual({ ...plan, integration: { ...integrationOf(plan), files: ['test/helpers/x.ts'] } })
    expect(parsePlan(withIntegrationFiles(revised, ['test/fixtures/y.json'])).integration?.files).toEqual(['test/helpers/x.ts', 'test/fixtures/y.json'])
    expect(() => withIntegrationFiles(revised, ['test/helpers/x.ts'])).toThrow('Invalid Downbeat plan')
    expect(() => withIntegrationFiles(stringify({ ...plan, integration: undefined }), ['test/helpers/x.ts'])).toThrow('The plan has no integration contract to own files')
  })
})
