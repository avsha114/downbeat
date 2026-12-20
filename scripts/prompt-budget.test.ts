import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SPECIALISTS } from './plan.js'
import { COMPONENTS, componentCap, LOAD_POINTS, measureBudgets, renderBudgetTable, runPromptBudget, SPECIALIST_GUIDE_PATHS, type BudgetTable } from './prompt-budget.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scriptsDirectory = resolve(root, 'scripts')
const tsx = resolve(scriptsDirectory, 'node_modules/.bin/tsx')
const componentPaths = COMPONENTS.map(component => component.path)

describe('active prompt load budgets', () => {
  it('routes settled execution through the checkpoint helper', () => {
    const command = readFileSync(resolve(root, 'commands/orchestrate.md'), 'utf8')
    const checkpoint = readFileSync(resolve(root, 'runtime/parent-checkpoint.md'), 'utf8')
    expect(command).toContain('runtime/parent-checkpoint.md')
    expect(command).toContain('After every Workflow or serial Agent completion, read `runtime/parent-checkpoint.md` and follow its steps before diagnosis, redispatch or integration.')
    expect(command).toContain('follow its steps before diagnosis')
    expect(command).toContain('The helper applies the resolved `parentCompaction` settings')
    expect(command).toContain('Defer while any sibling worker')
    expect(command).toContain('returns `endTurn: true`')
    expect(checkpoint).toContain('downbeat.ts" checkpoint "<runDir>"')
    expect(checkpoint).toContain('add `--resumed` when this turn began from its resume prompt')
    expect(checkpoint).toContain('STANDING CONSTRAINTS')
    expect(checkpoint).toContain('- session: <id>')
    expect(checkpoint).toContain('END TURN immediately')
    expect(checkpoint).toContain('do not request another compaction until another execution completes')
    expect(checkpoint).toContain('Controller passes (`run`) still merge and start stages while sibling Workflows run; only compaction waits for all.')
  })
  it('keeps the orchestration entry point on the Workflow batch protocol', () => {
    const command = readFileSync(resolve(root, 'commands/orchestrate.md'), 'utf8')
    expect(command).toContain('with each returned `workflow.agents` entry verbatim')
    expect(command).toContain('for every path in `workflow.scriptPaths`, one per stage lifecycle')
    expect(command).toContain('repeat step 2 to merge stages and start newly ready ones, even while others run; never relaunch a running Workflow')
    expect(command).toContain("Relay each `workflow.retrying` stage's `retry n/cap (cause)` every time; with no script, run Bash `sleep <seconds to the earliest retryAt, at most 600>` with `run_in_background`, end the turn and re-run step 2 when it completes.")
  })
  it('keeps every component within its cap', () => {
    for (const { path, used, cap } of measureBudgets().components) expect.soft(used, `${path}: ${used}/${cap} B`).toBeLessThanOrEqual(cap)
  })
  it('lists exactly the specialist guides the runtime ships and the roles name', () => {
    const guides = readdirSync(resolve(root, 'runtime/specialists'))
    const tableGuides = SPECIALIST_GUIDE_PATHS.map(path => path.replace('runtime/specialists/', ''))
    expect([...guides].sort()).toEqual(['correctness', ...Object.keys(SPECIALISTS)].map(role => `${role}.md`).sort())
    expect([...tableGuides].sort()).toEqual([...guides].sort())
  })
  it('names only components in every load point', () => {
    for (const { name, paths } of LOAD_POINTS) expect(paths.filter(path => !componentPaths.includes(path)), name).toEqual([])
  })
  it('loads every component at some load point', () => {
    const loadedPaths = LOAD_POINTS.flatMap(loadPoint => loadPoint.paths)
    expect(componentPaths.filter(path => !loadedPaths.includes(path))).toEqual([])
  })
  it('records every raise with a positive size and a reason', () => {
    for (const { path, raises } of COMPONENTS) {
      for (const raise of raises) {
        expect.soft(raise.bytes, path).toBeGreaterThan(0)
        expect.soft(raise.reason.trim(), path).not.toBe('')
      }
    }
  })
  it('loads the worker base under each worker role and the reviewer base under each guide', () => {
    const workerBase = ['runtime/worker-discipline.md', 'runtime/engineering.md', 'runtime/conventions/javascript-typescript.md']
    const reviewerBase = [...workerBase, 'runtime/reviewer.md']
    const pathsOf = (name: string) => LOAD_POINTS.find(loadPoint => loadPoint.name === name)?.paths
    expect(pathsOf('implementer')).toEqual([...workerBase, 'runtime/implementer.md'])
    expect(pathsOf('reviewer')).toEqual(reviewerBase)
    expect(pathsOf('gap-hunt')).toEqual([...reviewerBase, 'runtime/gap-hunt.md'])
    expect(pathsOf('correctness specialist')).toEqual([...reviewerBase, 'runtime/specialists/correctness.md'])
    expect(LOAD_POINTS.filter(loadPoint => loadPoint.name.endsWith(' specialist'))).toHaveLength(SPECIALIST_GUIDE_PATHS.length)
  })
  // Channel B: stage-contracts.md reaches planners (plan-authoring.md) and amendments (recovery.md → plan-review.md).
  it('points planners and amendments at the stage contracts', () => {
    for (const path of ['runtime/plan-authoring.md', 'runtime/plan-review.md']) expect(readFileSync(resolve(root, path), 'utf8'), path).toContain('`runtime/stage-contracts.md`')
    expect(readFileSync(resolve(root, 'runtime/recovery.md'), 'utf8')).toContain('check the changed stages against `runtime/plan-review.md`')
  })
  it('does not treat agent file changes as a mandatory reload gate', () => {
    const command = readFileSync(resolve(root, 'commands/orchestrate.md'), 'utf8')
    const setup = readFileSync(resolve(root, 'commands/setup.md'), 'utf8')
    expect(command).toContain('`registrationChanged: true` returns no script')
    expect(command).toContain('Only an actual pre-start failure')
    expect(command).toContain('a running turn keeps its agent definitions): re-run step 2 after `sleep 40` with Bash `run_in_background`, end the turn')
    expect(setup).toContain('hot-reloads existing user-agent directories')
    expect(setup).toContain('a turn that is already running keeps the agent definitions it started with')
    expect(setup).toContain('do not pause for `/reload-plugins` just because setup changed files')
    expect(setup).toContain('directory did not exist at session startup')
    expect(setup).toContain('file watching is disabled')
  })
})

describe('prompt budget table', () => {
  const sizesAtBase = (path: string) => COMPONENTS.find(component => component.path === path)?.base ?? 0
  const decisionsGrownBy = (bytes: number) => (path: string) => sizesAtBase(path) + (path === 'runtime/decisions.md' ? bytes : 0)

  it('caps a component at its base, the landing headroom and the sum of its raises', () => {
    const raises = [{ bytes: 5, reason: 'first' }, { bytes: 7, reason: 'second' }]
    expect(componentCap({ path: 'any.md', base: 100, raises: [] })).toBe(228)
    expect(componentCap({ path: 'any.md', base: 100, raises })).toBe(240)
  })

  it('bounds a load point by the sum of its components caps', () => {
    const planning = measureBudgets(sizesAtBase).loadPoints.find(loadPoint => loadPoint.name === 'planning')
    const raised = COMPONENTS.filter(component => planning?.paths.includes(component.path)).flatMap(component => component.raises).reduce((sum, raise) => sum + raise.bytes, 0)
    expect(raised, 'the planning components carry a recorded raise').toBe(428)
    expect(planning).toMatchObject({ used: 1544 + 6014 + 1528, cap: 1544 + 6014 + 1528 + 3 * 128 + raised, headroom: 3 * 128 + raised })
  })

  it('refuses to measure a load point naming a path that is not a component', () => {
    expect(() => measureBudgets(sizesAtBase, [{ name: 'broken', paths: ['runtime/absent.md'] }])).toThrow('load point broken names runtime/absent.md, which is not a component')
  })

  it('accepts a component exactly at its cap and names one a byte over it', () => {
    expect(runPromptBudget([], decisionsGrownBy(128))).toMatchObject({ exitCode: 0, stderr: '' })
    const overCap = runPromptBudget([], decisionsGrownBy(129))
    expect(overCap.exitCode).toBe(1)
    expect(overCap.stderr).toBe('over its cap: runtime/decisions.md: 2247/2246 B\n')
    expect(overCap.stdout).toContain('runtime/decisions.md: 2247/2246 B, headroom -1 B')
  })

  it('still prints the JSON table when a component is over its cap', () => {
    const overCap = runPromptBudget(['--json'], decisionsGrownBy(129))
    expect(overCap.exitCode).toBe(1)
    expect((JSON.parse(overCap.stdout) as BudgetTable).components.find(component => component.path === 'runtime/decisions.md')?.headroom).toBe(-1)
  })

  it('refuses an unknown argument with its usage', () => {
    expect(runPromptBudget(['--verbose'], sizesAtBase)).toEqual({ exitCode: 2, stdout: '', stderr: 'usage: prompt-budget.ts [--json]\n' })
  })

  it('prints each raise as its size and reason', () => {
    const table: BudgetTable = { components: [{ path: 'any.md', used: 10, cap: 143, headroom: 133, raises: [{ bytes: 5, reason: 'a longer rule' }] }], loadPoints: [{ name: 'any', paths: ['any.md'], used: 10, cap: 143, headroom: 133 }] }
    expect(renderBudgetTable(table)).toBe('Components\n  any.md: 10/143 B, headroom 133 B\nLoad points\n  any: 10/143 B, headroom 133 B\nRaises\n  any.md: +5 B: a longer rule')
  })

  describe('as a command run from outside the plugin', () => {
    const runFromElsewhere = (...args: string[]) => {
      const elsewhere = mkdtempSync(join(tmpdir(), 'prompt-budget-'))
      try {
        return execFileSync(tsx, [resolve(scriptsDirectory, 'prompt-budget.ts'), ...args], { cwd: elsewhere, encoding: 'utf8' })
      } finally {
        rmSync(elsewhere, { recursive: true, force: true })
      }
    }

    it('prints used, cap and headroom for every component and load point', () => {
      const output = runFromElsewhere()
      for (const { path, used, cap, headroom } of measureBudgets().components) expect(output).toContain(`${path}: ${used}/${cap} B, headroom ${headroom} B`)
      for (const { name, used, cap, headroom } of measureBudgets().loadPoints) expect(output).toContain(`${name}: ${used}/${cap} B, headroom ${headroom} B`)
    })

    it('prints the measured table as JSON', () => {
      expect(JSON.parse(runFromElsewhere('--json'))).toEqual(measureBudgets())
    })
  })
})
