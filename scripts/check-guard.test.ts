import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { assertCappedChecks, needsHostLock, uncappedChecks } from './check-guard.js'
import { fixturePlan } from './fixtures.js'
import type { Check, Plan } from './plan.js'

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
const roots: string[] = []
afterAll(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function repository(files: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-check-guard-')))
  roots.push(root)
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

const check = (command: string, name = 'unit'): Check => ({ name, command, timeoutSec: 600 })
function planWith(stageChecks: Check[], integrationChecks?: Check[]): Plan {
  const plan = fixturePlan()
  plan.stages[0].checks = stageChecks
  if (integrationChecks) plan.integration = { ...plan.integration!, checks: integrationChecks }
  return plan
}

const profile = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-check-guard-profile-'))); roots.push(dir); return dir }
const CAPPED_CONFIG = "export default { test: { maxWorkers: 4 } }\n"

describe('plan checks that start vitest', () => {
  it('refuses a stage check that runs vitest with no worker cap, naming the stage, the check and the capped command', () => {
    const repo = repository()
    expect(uncappedChecks(planWith([check('test -f value.txt', 'value exists'), check('npx vitest run')]), repo, 4)).toEqual([
      `Stage 1 check unit runs vitest with no worker cap: \`npx vitest run\` in ${repo} (no --maxWorkers on the command and no worker limit in a vitest config); run \`npx vitest run --maxWorkers=4\` there instead`,
    ])
  })

  it('refuses an uncapped integration check and one reached through a package script', () => {
    const repo = repository({ 'web/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) })
    const refused = uncappedChecks(planWith([check('cd web && npm test')], [check('npx vitest run --reporter=dot', 'suite')]), repo, 4)
    expect(refused).toEqual([
      `Stage 1 check unit runs vitest with no worker cap: \`npm test\` runs \`vitest run\` in ${join(repo, 'web')} (no --maxWorkers on the command and no worker limit in a vitest config); run \`npx vitest run --maxWorkers=4\` there instead`,
      `Integration check suite runs vitest with no worker cap: \`npx vitest run --reporter=dot\` in ${repo} (no --maxWorkers on the command and no worker limit in a vitest config); run \`npx vitest run --reporter=dot --maxWorkers=4\` there instead`,
    ])
  })

  it('names the directory to run the capped command in when a runner flag moves vitest elsewhere', () => {
    const repo = repository({ 'web/package.json': '{}' })
    expect(uncappedChecks(planWith([check('pnpm -C web vitest run')]), repo, 4)).toEqual([
      `Stage 1 check unit runs vitest with no worker cap: \`pnpm -C web vitest run\` in ${join(repo, 'web')} (no --maxWorkers on the command and no worker limit in a vitest config); run \`pnpm -C web vitest run --maxWorkers=4\` in ${repo} instead`,
    ])
  })

  it('allows checks capped on the command line or in the vitest config of the directory they run in', () => {
    const repo = repository({ 'api/vitest.config.ts': CAPPED_CONFIG, 'api/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) })
    expect(uncappedChecks(planWith([check('npx vitest run --maxWorkers=2'), check('cd api && npx vitest run', 'api'), check('npm --prefix api test', 'api script')]), repo, 4)).toEqual([])
  })

  it('measures a config limit against the configured cap', () => {
    const repo = repository({ 'vitest.config.ts': "export default { test: { maxWorkers: 6 } }\n" })
    const plan = planWith([check('npx vitest run')])
    expect(uncappedChecks(plan, repo, 4)).toEqual([expect.stringContaining(`(${repo}/vitest.config.ts allows 6 workers, above the cap of 4)`)])
    expect(uncappedChecks(plan, repo, 8)).toEqual([])
  })

  it('allows a check whose directory the plan has yet to create', () => {
    expect(uncappedChecks(planWith([check('cd packages/new && npx vitest run')]), repository(), 4)).toEqual([])
  })

  it('throws every refusal at once, and skips the check when the guard is off', () => {
    const repo = repository()
    const plan = planWith([check('npx vitest run'), check('npx vitest run --dir src', 'src')])
    const environment = { CLAUDE_CONFIG_DIR: profile() }
    expect(() => assertCappedChecks(plan, repo, environment)).toThrow(/^Stage 1 check unit runs vitest with no worker cap: .*\nStage 1 check src runs vitest with no worker cap: /)
    expect(() => assertCappedChecks(plan, repo, { ...environment, DOWNBEAT_GUARDS: 'off' })).not.toThrow()
    mkdirSync(join(repo, '.claude'))
    writeFileSync(join(repo, '.claude', 'orchestrate-plan.config.json'), JSON.stringify({ guards: { vitest: { enabled: false } } }))
    expect(() => assertCappedChecks(plan, repo, environment)).not.toThrow()
  })

  it('makes downbeat.ts validate refuse an uncapped check and accept the capped one', () => {
    const repo = repository()
    const validate = (command: string) => {
      writeFileSync(join(repo, 'plan.yaml'), stringify(planWith([check(command)])))
      return spawnSync(join(SCRIPTS_DIR, 'node_modules', '.bin', 'tsx'), [join(SCRIPTS_DIR, 'downbeat.ts'), 'validate', 'plan.yaml'], {
        cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: profile(), DOWNBEAT_GUARDS: '' },
      })
    }
    const refused = validate('npx vitest run')
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('downbeat: Stage 1 check unit runs vitest with no worker cap: `npx vitest run`')
    const accepted = validate('npx vitest run --maxWorkers=4')
    expect(accepted.status, accepted.stderr).toBe(0)
    expect(JSON.parse(accepted.stdout)).toEqual({ valid: true, name: 'fixture', stages: 1 })
  })
})

describe('checks that take the host vitest slot', () => {
  it('takes it for every vitest start, however a plan check spells it, and for a check declared exclusive', () => {
    const repo = repository({ 'web/package.json': JSON.stringify({ scripts: { test: 'vitest run --maxWorkers=2' } }) })
    const takes = (command: string, exclusive?: boolean) => needsHostLock({ command, exclusive }, repo)
    for (const command of [
      'cd scripts && ./node_modules/.bin/vitest run --maxWorkers=2 host-lock.test.ts runner.test.ts',
      'cd scripts && ./node_modules/.bin/vitest run --maxWorkers=4',
      'npx vitest run',
      'cd web && npm test',
      'bash -c "cd web && npx vitest run --maxWorkers=2"',
      'true || npx vitest run',
    ]) expect(takes(command), command).toBe(true)
    expect(takes('docker compose ps', true)).toBe(true)
  })

  it('leaves type checks, mod tests and other probes without the slot', () => {
    const repo = repository()
    for (const command of [
      'cd scripts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json',
      'sh mods/typecheck.sh 2.1.296',
      `d=$(sh mods/test-dir.sh) && out=$(claude plugin test "$d") && printf '%s\\n' "$out" | grep -qE '^ *0 fail$'`,
      `test "$(wc -c < commands/orchestrate.md | tr -d ' ')" -le 6341`,
      'grep -rn vitest package.json',
    ]) expect(needsHostLock({ command }, repo), command).toBe(false)
  })
})
