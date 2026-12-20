import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const hooks = join(plugin, 'hooks')
const guard = join(hooks, 'vitest-guard.mjs')

const roots: string[] = []
afterAll(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const temporary = (prefix: string) => { const root = realpathSync(mkdtempSync(join(tmpdir(), prefix))); roots.push(root); return root }

function write(root: string, files: Record<string, string | object>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return root
}

const scripts = (test?: string) => (test === undefined ? {} : { scripts: { test } })
const UNCAPPED_CONFIG = "import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { testTimeout: 30_000 } })\n"
const config = (setting: string) => `import { defineConfig } from 'vitest/config'\nexport default defineConfig({\n  test: {\n    ${setting},\n  },\n})\n`

// A downbeat-shaped checkout whose root test script delegates to scripts/, a monorepo whose packages cap in config, and
// a pnpm workspace with an uncapped package.
const tree = write(temporary('downbeat-vitest-guard-'), {
  'checkout/package.json': scripts('npm --prefix scripts test'),
  'checkout/scripts/package.json': scripts('vitest run --poolOptions.forks.maxForks=4'),
  'checkout/scripts/vitest.config.ts': UNCAPPED_CONFIG,
  'monorepo/package.json': scripts(),
  'monorepo/web/package.json': scripts('vitest run'),
  'monorepo/web/vitest.config.ts': config('// vitest 5 dropped `poolOptions`; the cap is the top-level `maxWorkers`.\n    maxWorkers: 4'),
  'monorepo/web/vite.config.ts': UNCAPPED_CONFIG,
  'monorepo/api/package.json': scripts('vitest run'),
  'monorepo/api/vitest.config.ts': config('fileParallelism: false'),
  'monorepo/worker/vitest.config.ts': config('fileParallelism: false'),
  'workspace/package.json': scripts('pnpm --filter @acme/server test'),
  'workspace/server/package.json': scripts('vitest run'),
})
const CHECKOUT = join(tree, 'checkout'); const SCRIPTS = join(CHECKOUT, 'scripts'); const MONOREPO = join(tree, 'monorepo'); const WORKSPACE = join(tree, 'workspace')
const DIRECTORIES: Record<string, string> = {
  'downbeat checkout': CHECKOUT, 'downbeat scripts': SCRIPTS, 'monorepo root': MONOREPO, 'config-serial package': join(MONOREPO, 'worker'),
  'pnpm workspace root': WORKSPACE, 'uncapped pnpm package': join(WORKSPACE, 'server'),
}
const profile = temporary('downbeat-vitest-guard-profile-')

function runGuard(command: string, cwd: string, env: NodeJS.ProcessEnv = {}, executable = [process.execPath, guard]) {
  const environment: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: profile, ...env }
  if (!('DOWNBEAT_GUARDS' in env)) delete environment.DOWNBEAT_GUARDS
  const input = { session_id: 'guard-test', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }
  const result = spawnSync(executable[0], executable.slice(1), { input: JSON.stringify(input), encoding: 'utf8', env: environment, timeout: 20_000 })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stderr).toBe('')
  return result.stdout
}

const decision = (stdout: string) => (stdout === '' ? 'allow' : JSON.parse(stdout).hookSpecificOutput.permissionDecision)
const reason = (stdout: string): string => JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason

describe('vitest worker-cap guard', () => {
  it.each([
    ['downbeat scripts', 'npx vitest run x.test.ts', 'deny'],
    ['downbeat scripts', 'npx vitest run x.test.ts --poolOptions.forks.maxForks=4', 'allow'],
    ['downbeat scripts', 'npx vitest run --maxWorkers=4', 'allow'],
    ['downbeat checkout', 'npm test', 'allow'],
    ['downbeat checkout', 'npm --prefix scripts test', 'allow'],
    ['downbeat checkout', 'cd scripts && npx vitest run test/a.test.ts 2>&1 | tail -20', 'deny'],
    ['config-serial package', './node_modules/.bin/vitest run src', 'allow'],
    ['monorepo root', 'cd api && npx vitest run', 'allow'],
    ['monorepo root', 'cd web && npm test', 'allow'],
    ['monorepo root', 'npx vitest run', 'deny'],
    ['uncapped pnpm package', 'pnpm test', 'deny'],
    ['pnpm workspace root', 'pnpm --filter @acme/server test', 'allow'],
    ['uncapped pnpm package', 'pnpm test -- --maxWorkers=2', 'allow'],
    ['uncapped pnpm package', 'node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run', 'deny'],
    ['uncapped pnpm package', 'VITEST_INTEGRATION=1 npx vitest run --maxWorkers 4', 'allow'],
    ['downbeat scripts', "grep -rn vitest package.json; ls node_modules/.bin/vitest; ps -Ao command | grep -c '[v]itest'", 'allow'],
    ['downbeat scripts', "python3 - <<'EOF'\nimport os\nos.system('npx vitest run')\nEOF\necho done", 'allow'],
    ['downbeat scripts', 'echo "npx vitest run"', 'allow'],
    ['downbeat scripts', "bash -c 'npx vitest run a.test.ts'", 'deny'],
    ['downbeat scripts', 'rtk vitest run a.test.ts', 'deny'],
    ['downbeat scripts', 'timeout 500 npx vitest run', 'deny'],
    ['downbeat scripts', 'npx vitest --version', 'deny'],
    ['downbeat scripts', 'npx vitest@3 run', 'deny'],
    ['uncapped pnpm package', 'pnpm dlx vitest@4 run', 'deny'],
    ['uncapped pnpm package', 'pnpm dlx vitest@4 run --maxWorkers=2', 'allow'],
  ])('in the %s, %j is %s', (directory, command, expected) => {
    expect(decision(runGuard(command, DIRECTORIES[directory]))).toBe(expected)
  })

  it.each([
    ['--no-file-parallelism', 'allow'],
    ['--fileParallelism=false', 'allow'],
    ['--fileParallelism false', 'allow'],
    ['--poolOptions.threads.singleThread', 'allow'],
    ['--max-workers=2', 'allow'],
    ['--fileParallelism', 'deny'],
    ['-- --maxWorkers=2', 'deny'],
    ['--poolOptions.forks.singleFork=false', 'deny'],
    ['--poolOptions.threads.singleThread false', 'deny'],
  ])('treats `npx vitest run %s` as %s', (flags, expected) => {
    expect(decision(runGuard(`npx vitest run ${flags}`, SCRIPTS))).toBe(expected)
  })

  it.each([
    ['a literal maxWorkers at the cap', 'allow', config('maxWorkers: 4')],
    ['fileParallelism: false', 'allow', config('fileParallelism: false')],
    ['a single fork', 'allow', config('poolOptions: { forks: { singleFork: true } }')],
    ['a computed limit', 'allow', config('maxWorkers: process.env.CI ? 2 : 4')],
    ['a literal limit above the cap', 'deny', config('maxWorkers: 8')],
    ['only a commented-out cap', 'deny', config('// maxWorkers: 2,\n    testTimeout: 30_000')],
    ['a cap between globs that look like comment markers', 'allow', config("include: ['**/*.test.ts'], maxWorkers: 4, exclude: ['**/node_modules/**']")],
    ['a commented-out serial setting after a glob', 'deny', config("include: ['src/**/*.test.ts'], /* fileParallelism: false, */ testTimeout: 30_000")],
    ['a percentage that resolves to at most the cap', 'allow', config("maxWorkers: '1%'")],
    ['a percentage of the cores', availableParallelism() > 4 ? 'deny' : 'allow', config("maxWorkers: '100%'")],
  ])('with %s in the vitest config, `npx vitest run` is %s', (_case, expected, source) => {
    const dir = write(temporary('downbeat-vitest-config-'), { 'vitest.config.mts': source })
    expect(decision(runGuard('npx vitest run', dir))).toBe(expected)
  })

  it('reads the config vitest would load: vitest.config before vite.config, else the nearest one above the root', () => {
    const repo = write(temporary('downbeat-vitest-lookup-'), { 'vitest.config.ts': config('maxWorkers: 2'), 'pkg/src/a.test.ts': '' })
    expect(decision(runGuard('cd pkg/src && npx vitest run', repo))).toBe('allow')
    write(repo, { 'pkg/vite.config.ts': config('maxWorkers: 2'), 'pkg/vitest.config.ts': UNCAPPED_CONFIG })
    expect(decision(runGuard('cd pkg/src && npx vitest run', repo))).toBe('deny')
    expect(decision(runGuard('npx vitest run --config ../vite.config.ts', join(repo, 'pkg', 'src')))).toBe('allow')
    expect(decision(runGuard('npx vitest run --root ..', join(repo, 'pkg', 'src')))).toBe('deny')
  })

  it('follows cd, assigned variables and subshells, and allows a directory it cannot resolve', () => {
    expect(decision(runGuard(`D=${SCRIPTS}; cd "$D" && npx vitest run`, tree))).toBe('deny')
    expect(decision(runGuard(`(cd ${SCRIPTS} && npx vitest run --maxWorkers=2); npx vitest run`, join(MONOREPO, 'api')))).toBe('allow')
    expect(decision(runGuard(`(cd ${join(MONOREPO, 'api')} && npx vitest run); npx vitest run`, SCRIPTS))).toBe('deny')
    expect(decision(runGuard('cd "$(mktemp -d)" && npx vitest run', SCRIPTS))).toBe('allow')
    expect(decision(runGuard('cd $UNSET_DIR && npx vitest run', SCRIPTS))).toBe('allow')
    expect(decision(runGuard('npx vitest run', join(tree, 'no-such-directory')))).toBe('allow')
  })

  it('follows package scripts through npm, pnpm, yarn and bun run, but not bun test, which is bun itself', () => {
    const pkg = write(temporary('downbeat-vitest-scripts-'), { 'package.json': { scripts: { test: 'vitest run', 'test:unit': 'npm test' } } })
    expect(decision(runGuard('npm run test:unit', pkg))).toBe('deny')
    expect(decision(runGuard('npm run test:unit -- --maxWorkers=2', pkg))).toBe('deny')
    expect(decision(runGuard('npm test -- --maxWorkers=2', pkg))).toBe('allow')
    expect(decision(runGuard('yarn test', pkg))).toBe('deny')
    expect(decision(runGuard('npm test --workspace api', pkg))).toBe('allow')
    expect(decision(runGuard('bun test', pkg))).toBe('allow')
    expect(decision(runGuard('bun run test', pkg))).toBe('deny')
  })

  it('passes the words after the script name to the script for pnpm, yarn and bun, and only those after `--` for npm', () => {
    const pkg = write(temporary('downbeat-vitest-forwarding-'), { 'package.json': { scripts: { test: 'vitest run' } } })
    expect(decision(runGuard('pnpm test --maxWorkers=2', pkg))).toBe('allow')
    expect(decision(runGuard('pnpm run test --maxWorkers=2', pkg))).toBe('allow')
    expect(decision(runGuard('yarn test --maxWorkers=2', pkg))).toBe('allow')
    expect(decision(runGuard('yarn test -- --maxWorkers=2', pkg))).toBe('allow')
    expect(decision(runGuard('bun run test --maxWorkers=2', pkg))).toBe('allow')
    expect(decision(runGuard('npm test --maxWorkers=2', pkg))).toBe('deny')
    expect(decision(runGuard('npm run test --maxWorkers=2', pkg))).toBe('deny')
  })

  it('denies a vitest limit variable above the cap, which overrides the command line and the config', () => {
    const serial = write(temporary('downbeat-vitest-variables-'), { 'vitest.config.ts': config('fileParallelism: false'), 'package.json': { scripts: { test: 'vitest run' } } })
    expect(decision(runGuard('VITEST_MAX_WORKERS=16 npx vitest run --maxWorkers=2', SCRIPTS))).toBe('deny')
    expect(decision(runGuard('export VITEST_MAX_WORKERS=16; npx vitest run --maxWorkers=2', SCRIPTS))).toBe('deny')
    expect(decision(runGuard('env VITEST_MAX_FORKS=8 npx vitest run --poolOptions.forks.maxForks=4', SCRIPTS))).toBe('deny')
    expect(decision(runGuard('VITEST_MAX_WORKERS=16 npx vitest run', serial))).toBe('deny')
    expect(decision(runGuard('VITEST_MAX_WORKERS=16 pnpm test', serial))).toBe('deny')
    expect(decision(runGuard("bash -c 'npx vitest run'", serial))).toBe('allow')
    expect(decision(runGuard("VITEST_MAX_THREADS=12 bash -c 'npx vitest run'", serial))).toBe('deny')
    expect(decision(runGuard('VITEST_MAX_WORKERS=2 npx vitest run --maxWorkers=2', SCRIPTS))).toBe('allow')
    expect(decision(runGuard('VITEST_MAX_WORKERS=$N npx vitest run --maxWorkers=2', SCRIPTS))).toBe('allow')
    const stdout = runGuard('VITEST_MAX_WORKERS=16 npx vitest run --maxWorkers=2', SCRIPTS)
    expect(reason(stdout)).toContain('with no worker cap (VITEST_MAX_WORKERS=16 overrides any cap on the command line or in the config), so it would start 16 workers')
    expect(reason(stdout)).toContain(`Run \`cd ${SCRIPTS} && npx vitest run --maxWorkers=2\` instead`)
  })

  it('suggests the capped command from the directory it was typed in when a runner flag moves vitest', () => {
    const top = write(temporary('downbeat-vitest-moved-'), { 'sub/package.json': scripts() })
    for (const command of ['pnpm -C sub vitest run', 'pnpm --dir sub exec vitest run', 'env -C sub npx vitest run']) {
      const stdout = runGuard(command, top)
      expect(reason(stdout)).toContain(`starts vitest in ${join(top, 'sub')} with no worker cap`)
      expect(reason(stdout)).toContain(`Run \`cd ${top} && ${command} --maxWorkers=4\` instead`)
    }
  })

  it('reads no FIFO it finds where a config or package manifest should be, and still decides', () => {
    const repo = temporary('downbeat-vitest-fifo-')
    execFileSync('git', ['init', '-q'], { cwd: repo })
    mkdirSync(join(repo, '.claude'))
    for (const path of ['.claude/orchestrate-plan.config.json', 'package.json']) execFileSync('mkfifo', [join(repo, path)])
    expect(decision(runGuard('npx vitest run', repo))).toBe('deny')
    expect(decision(runGuard('npm test', repo))).toBe('allow')
    execFileSync('mkfifo', [join(repo, 'vitest.config.ts')])
    expect(decision(runGuard('npx vitest run', repo))).toBe('allow')
  })

  it('denies with the PreToolUse decision shape and a reason naming the directory, the cores and the capped command', () => {
    const empty = temporary('downbeat-vitest-empty-')
    const stdout = runGuard('npx vitest run', empty)
    const output = JSON.parse(stdout)
    expect(Object.keys(output)).toEqual(['hookSpecificOutput'])
    expect(Object.keys(output.hookSpecificOutput).sort()).toEqual(['hookEventName', 'permissionDecision', 'permissionDecisionReason'])
    expect(output.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' })
    const cores = availableParallelism()
    expect(reason(stdout)).toContain(`downbeat guard: \`npx vitest run\` starts vitest in ${empty} with no worker cap`)
    expect(reason(stdout)).toContain(`it would start ${Math.max(cores - 1, 1)} workers on this ${cores}-core`)
    expect(reason(stdout)).toContain(`Run \`cd ${empty} && npx vitest run --maxWorkers=4\` instead`)
    expect(reason(stdout)).toContain('--poolOptions.forks.maxForks works only on vitest 3')
    expect(reason(stdout)).toContain('run one suite at a time')
    expect(reason(stdout)).toContain('set guards.vitest.enabled to false in an orchestrate-plan.config.json layer, or set DOWNBEAT_GUARDS=off')
    expect(runGuard('npx vitest run --maxWorkers=2', empty)).toBe('')
  })

  it('names the package script a start came through and spells the capped command through npx', () => {
    const stdout = runGuard('VITEST_INTEGRATION=1 pnpm test', join(WORKSPACE, 'server'))
    expect(reason(stdout)).toContain('`VITEST_INTEGRATION=1 pnpm test` runs `vitest run`, which starts vitest in')
    expect(reason(stdout)).toContain(`Run \`cd ${join(WORKSPACE, 'server')} && npx vitest run --maxWorkers=4\` instead`)
    expect(reason(runGuard('timeout 500 npx vitest run', SCRIPTS))).toContain('&& timeout 500 npx vitest run --maxWorkers=4` instead')
  })

  it('names a config limit above the cap and the workers it would start', () => {
    const dir = write(temporary('downbeat-vitest-over-'), { 'vitest.config.ts': config('maxWorkers: 12') })
    expect(reason(runGuard('npx vitest run', dir))).toContain(`with no worker cap (${dir}/vitest.config.ts allows 12 workers, above the cap of 4), so it would start 12 workers`)
  })

  it('is disabled by DOWNBEAT_GUARDS=off or guards.vitest.enabled false in any layer, and takes its cap from the layers', () => {
    const repo = write(temporary('downbeat-vitest-knobs-'), { 'vitest.config.ts': config('maxWorkers: 6'), 'src/a.test.ts': '' })
    execFileSync('git', ['init', '-q'], { cwd: repo })
    const user = temporary('downbeat-vitest-user-')
    expect(decision(runGuard('npx vitest run', repo, { CLAUDE_CONFIG_DIR: user }))).toBe('deny')
    expect(runGuard('npx vitest run', repo, { DOWNBEAT_GUARDS: 'off' })).toBe('')

    write(user, { 'orchestrate-plan.config.json': { guards: { vitest: { maxWorkers: 8 } } } })
    expect(decision(runGuard('npx vitest run', repo, { CLAUDE_CONFIG_DIR: user }))).toBe('allow')
    write(repo, { '.claude/orchestrate-plan.config.json': { guards: { vitest: { maxWorkers: 2 } } } })
    expect(reason(runGuard('cd src && npx vitest run', repo, { CLAUDE_CONFIG_DIR: user }))).toContain('npx vitest run --maxWorkers=2` instead')

    write(user, { 'orchestrate-plan.config.json': { guards: { vitest: { enabled: false } } } })
    expect(runGuard('npx vitest run', repo, { CLAUDE_CONFIG_DIR: user })).toBe('')
    write(user, { 'orchestrate-plan.config.json': {} })
    write(repo, { '.claude/orchestrate-plan.config.json': { guards: { vitest: { enabled: false } } } })
    expect(runGuard('cd src && npx vitest run', repo, { CLAUDE_CONFIG_DIR: user })).toBe('')
  })

  it('ignores a layer it cannot parse or whose settings have the wrong type', () => {
    const user = write(temporary('downbeat-vitest-user-'), { 'orchestrate-plan.config.json': '{ not json' })
    expect(decision(runGuard('npx vitest run', SCRIPTS, { CLAUDE_CONFIG_DIR: user }))).toBe('deny')
    write(user, { 'orchestrate-plan.config.json': { guards: { vitest: { enabled: 'no', maxWorkers: 0 } } } })
    expect(reason(runGuard('npx vitest run', SCRIPTS, { CLAUDE_CONFIG_DIR: user }))).toContain('--maxWorkers=4` instead')
  })

  it('stays silent for other tools and on input it cannot parse', () => {
    const input = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: '/tmp/x', content: 'npx vitest run' }, cwd: SCRIPTS })
    expect(spawnSync(process.execPath, [guard], { input, encoding: 'utf8' }).stdout).toBe('')
    const garbage = spawnSync(process.execPath, [guard], { input: 'not json', encoding: 'utf8' })
    expect([garbage.status, garbage.stdout, garbage.stderr]).toEqual([0, '', ''])
  })

  it('runs through the shell wrapper the manifest names, and succeeds silently where node is missing', () => {
    const wrapper = ['/bin/sh', join(hooks, 'run-node.sh'), 'vitest-guard.mjs']
    expect(decision(runGuard('npx vitest run', SCRIPTS, {}, wrapper))).toBe('deny')
    expect(runGuard('npx vitest run', SCRIPTS, { PATH: temporary('downbeat-no-node-') }, wrapper)).toBe('')
  })

  it('allows the test commands this repository ships, which cap vitest on the command line', () => {
    expect(runGuard('npm --prefix scripts test', plugin)).toBe('')
    expect(runGuard('npm test', join(plugin, 'scripts'))).toBe('')
    expect(decision(runGuard('npx vitest run', join(plugin, 'scripts')))).toBe('deny')
  })

  it('is registered as one exec-form PreToolUse Bash hook filtered to commands that mention test', () => {
    const manifest = JSON.parse(readFileSync(join(hooks, 'hooks.json'), 'utf8'))
    expect(manifest.hooks.PreToolUse).toEqual([{
      matcher: 'Bash',
      hooks: [{ type: 'command', if: 'Bash(*test*)', command: '/bin/sh', args: ['${CLAUDE_PLUGIN_ROOT}/hooks/run-node.sh', 'vitest-guard.mjs'], timeout: 5 }],
    }])
  })
})
