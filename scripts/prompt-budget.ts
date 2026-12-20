/**
 * The byte budget of the instruction files COMPONENTS lists, not of every file the plugin loads into a prompt: a file
 * it does not list has no cap. A component's cap is the size it landed at plus 128 B plus its recorded raises; a load
 * point names components loaded together, and its bound is the sum of their caps. Run it to print the table, one line
 * per component, then per load point, then per raise: it reads the files and writes nothing but its output.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const PLUGIN_ROOT = resolve(dirname(SCRIPT_PATH), '..')
const LANDING_HEADROOM_BYTES = 128
const USAGE = 'usage: prompt-budget.ts [--json]'
const OVER_CAP_EXIT = 1
const USAGE_EXIT = 2

/** Room a later plan added to one component: printed as `+N B: reason`. */
export interface BudgetRaise {
  readonly bytes: number
  readonly reason: string
}

export interface BudgetComponent {
  readonly path: string
  readonly base: number
  readonly raises: readonly BudgetRaise[]
}

export interface LoadPoint {
  readonly name: string
  readonly paths: readonly string[]
}

export interface MeasuredComponent {
  readonly path: string
  readonly used: number
  readonly cap: number
  readonly headroom: number
  readonly raises: readonly BudgetRaise[]
}

export interface MeasuredLoadPoint {
  readonly name: string
  readonly paths: readonly string[]
  readonly used: number
  readonly cap: number
  readonly headroom: number
}

export interface BudgetTable {
  readonly components: readonly MeasuredComponent[]
  readonly loadPoints: readonly MeasuredLoadPoint[]
}

export interface BudgetRunResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

type FileBytes = (path: string) => number

/** Paths are relative to the plugin root. */
export const COMPONENTS: readonly BudgetComponent[] = [
  { path: 'commands/orchestrate.md', base: 6294, raises: [] },
  { path: 'commands/plan-dev.md', base: 1544, raises: [] },
  { path: 'commands/plan-epic.md', base: 1987, raises: [] },
  { path: 'runtime/conventions/javascript-typescript.md', base: 251, raises: [] },
  { path: 'runtime/decisions.md', base: 2118, raises: [] },
  { path: 'runtime/engineering.md', base: 1276, raises: [] },
  { path: 'runtime/epic-authoring.md', base: 1247, raises: [] },
  { path: 'runtime/gap-hunt.md', base: 1010, raises: [] },
  { path: 'runtime/implementer-repair.md', base: 1223, raises: [] },
  { path: 'runtime/implementer.md', base: 2620, raises: [{ bytes: 438, reason: 'the tests the brief lists, and the core reviewer\'s test bar' }] },
  { path: 'runtime/integration-review.md', base: 4058, raises: [] },
  { path: 'runtime/parent-checkpoint.md', base: 2556, raises: [] },
  { path: 'runtime/plan-authoring.md', base: 6014, raises: [{ bytes: 428, reason: 'a contracts stage for shared signatures and value sets, and test lists in briefs' }] },
  { path: 'runtime/plan-readiness.md', base: 1528, raises: [] },
  { path: 'runtime/reviewer.md', base: 1900, raises: [] },
  { path: 'runtime/specialists/accessibility.md', base: 962, raises: [] },
  { path: 'runtime/specialists/api-contract.md', base: 1345, raises: [] },
  { path: 'runtime/specialists/architecture.md', base: 1340, raises: [] },
  { path: 'runtime/specialists/concurrency.md', base: 1338, raises: [] },
  { path: 'runtime/specialists/correctness.md', base: 1965, raises: [] },
  { path: 'runtime/specialists/data-migration.md', base: 1364, raises: [] },
  { path: 'runtime/specialists/documentation-contract.md', base: 1463, raises: [] },
  { path: 'runtime/specialists/failure-recovery.md', base: 1526, raises: [] },
  { path: 'runtime/specialists/operations.md', base: 1023, raises: [] },
  { path: 'runtime/specialists/performance.md', base: 1092, raises: [] },
  { path: 'runtime/specialists/security.md', base: 1785, raises: [] },
  { path: 'runtime/specialists/user-experience.md', base: 1660, raises: [] },
  { path: 'runtime/worker-discipline.md', base: 871, raises: [] },
]

/** The table's guides; the budget test holds them equal to `runtime/specialists/`. */
export const SPECIALIST_GUIDE_PATHS: readonly string[] = COMPONENTS.map(component => component.path).filter(path => path.startsWith('runtime/specialists/'))

const WORKER_BASE = ['runtime/worker-discipline.md', 'runtime/engineering.md', 'runtime/conventions/javascript-typescript.md']
const REVIEWER_BASE = [...WORKER_BASE, 'runtime/reviewer.md']

export const LOAD_POINTS: readonly LoadPoint[] = [
  { name: 'parent checkpoint', paths: ['runtime/parent-checkpoint.md'] },
  { name: 'orchestrate command', paths: ['commands/orchestrate.md'] },
  { name: 'planning', paths: ['commands/plan-dev.md', 'runtime/plan-authoring.md', 'runtime/plan-readiness.md'] },
  { name: 'integration review', paths: ['runtime/integration-review.md'] },
  { name: 'decisions', paths: ['runtime/decisions.md'] },
  { name: 'epic planning', paths: ['commands/plan-epic.md', 'runtime/epic-authoring.md'] },
  { name: 'implementer', paths: [...WORKER_BASE, 'runtime/implementer.md'] },
  { name: 'implementer repair', paths: ['runtime/implementer-repair.md'] },
  { name: 'reviewer', paths: REVIEWER_BASE },
  ...SPECIALIST_GUIDE_PATHS.map(path => ({ name: `${basename(path, '.md')} specialist`, paths: [...REVIEWER_BASE, path] })),
  { name: 'gap-hunt', paths: [...REVIEWER_BASE, 'runtime/gap-hunt.md'] },
]

/** A component's cap: its landed size, the landing headroom and every recorded raise. */
export function componentCap(component: BudgetComponent): number {
  return component.raises.reduce((cap, raise) => cap + raise.bytes, component.base + LANDING_HEADROOM_BYTES)
}

function bytesOnDisk(path: string): number {
  return readFileSync(resolve(PLUGIN_ROOT, path)).byteLength
}

function measureLoadPoint(loadPoint: LoadPoint, components: readonly MeasuredComponent[]): MeasuredLoadPoint {
  const members = loadPoint.paths.map(path => {
    const member = components.find(component => component.path === path)
    if (!member) throw new Error(`load point ${loadPoint.name} names ${path}, which is not a component`)
    return member
  })
  const used = members.reduce((sum, member) => sum + member.used, 0)
  const cap = members.reduce((sum, member) => sum + member.cap, 0)
  return { name: loadPoint.name, paths: loadPoint.paths, used, cap, headroom: cap - used }
}

/**
 * Measures every component and load point.
 * @throws when a file cannot be read or a load point names a path that is not a component.
 */
export function measureBudgets(fileBytes: FileBytes = bytesOnDisk, loadPoints: readonly LoadPoint[] = LOAD_POINTS): BudgetTable {
  const components = COMPONENTS.map(component => {
    const used = fileBytes(component.path)
    const cap = componentCap(component)
    return { path: component.path, used, cap, headroom: cap - used, raises: component.raises }
  })
  return { components, loadPoints: loadPoints.map(loadPoint => measureLoadPoint(loadPoint, components)) }
}

/** Renders the table: one line per component and load point, then every raise. */
export function renderBudgetTable(table: BudgetTable): string {
  const usageLine = (label: string, entry: { used: number; cap: number; headroom: number }) => `  ${label}: ${entry.used}/${entry.cap} B, headroom ${entry.headroom} B`
  const raiseLines = table.components.flatMap(component => component.raises.map(raise => `  ${component.path}: +${raise.bytes} B: ${raise.reason}`))
  return [
    'Components',
    ...table.components.map(component => usageLine(component.path, component)),
    'Load points',
    ...table.loadPoints.map(loadPoint => usageLine(loadPoint.name, loadPoint)),
    'Raises',
    ...(raiseLines.length ? raiseLines : ['  none']),
  ].join('\n')
}

/** Runs the command: exit 0 when every component fits its cap, 1 naming each one over it, 2 on a wrong argument. */
export function runPromptBudget(args: readonly string[], fileBytes: FileBytes = bytesOnDisk): BudgetRunResult {
  if (args.some(argument => argument !== '--json')) return { exitCode: USAGE_EXIT, stdout: '', stderr: `${USAGE}\n` }
  const table = measureBudgets(fileBytes)
  const stdout = `${args.length ? JSON.stringify(table, null, 2) : renderBudgetTable(table)}\n`
  const overCap = table.components.filter(component => component.used > component.cap)
  if (!overCap.length) return { exitCode: 0, stdout, stderr: '' }
  return { exitCode: OVER_CAP_EXIT, stdout, stderr: overCap.map(component => `over its cap: ${component.path}: ${component.used}/${component.cap} B\n`).join('') }
}

function isRunAsScript(): boolean {
  const entryPath = process.argv[1]
  return entryPath !== undefined && realpathSync(entryPath) === SCRIPT_PATH
}

if (isRunAsScript()) {
  const result = runPromptBudget(process.argv.slice(2))
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  process.exitCode = result.exitCode
}
