import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const GATE = join(PLUGIN, 'mods', 'typecheck.sh')
const WANTED = '2.1.292'
const header = (version: string) => `// Written by Claude Code ${version}.`

const temporaryRoots: string[] = []
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A temporary folder whose path holds a space, as a checkout's path may. */
function temporary(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), `${prefix} `))
  temporaryRoots.push(root)
  return root
}

function writeExecutable(path: string, script: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
}

/** A declarations folder as Claude Code writes it, its index starting with `firstLine`; empty when null. */
function declarations(folder: string, firstLine: string | null): string {
  mkdirSync(folder, { recursive: true })
  if (firstLine === null) return folder
  mkdirSync(join(folder, 'claude-code'), { recursive: true })
  writeFileSync(join(folder, 'claude-code', 'index.d.ts'), `${firstLine}\ndeclare module 'claude-code' {}\n`)
  writeFileSync(join(folder, 'tsconfig.json'), '{}\n')
  return folder
}

/** The environment without the declarations override or any git location inherited from the caller. */
function hermeticEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'DOWNBEAT_MOD_TYPES' || key.startsWith('GIT_')) continue
    environment[key] = value
  }
  return { ...environment, ...extra }
}

/** A folder holding a fake `claude` that prints `versionOutput` for `claude --version`. */
function fakeClaude(versionOutput: string): string {
  const bin = temporary('downbeat-fake-claude')
  writeExecutable(join(bin, 'claude'), versionOutput === '' ? 'exit 0' : `printf '%s\\n' '${versionOutput}'`)
  return bin
}

function runGate(gate: string, args: string[], environment: NodeJS.ProcessEnv) {
  const result = spawnSync('sh', [gate, ...args], { env: environment, encoding: 'utf8', timeout: 60_000 })
  expect(result.error).toBeUndefined()
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}\n${result.stderr}` }
}

describe('the mod type gate with a named declarations folder', () => {
  it('refuses declarations another release wrote before running tsc, naming their header and the refresh step', () => {
    const folder = declarations(join(temporary('downbeat-types'), 'types'), header('2.1.291'))
    const gate = runGate(GATE, [WANTED], hermeticEnvironment({ DOWNBEAT_MOD_TYPES: folder }))
    expect(gate.status, gate.output).toBe(3)
    expect(gate.stderr).toContain(`no declarations written by Claude Code ${WANTED}:`)
    expect(gate.stderr).toContain(`${folder}: ${header('2.1.291')}`)
    expect(gate.stderr).toContain('claude --plugin-dir')
    expect(gate.output).not.toContain('error TS')
  })

  it('reports an empty declarations folder as missing', () => {
    const folder = declarations(join(temporary('downbeat-types'), 'types'), null)
    const gate = runGate(GATE, [WANTED], hermeticEnvironment({ DOWNBEAT_MOD_TYPES: folder }))
    expect(gate.status, gate.output).toBe(3)
    expect(gate.stderr).toContain(`${folder}: missing`)
  })

  it('takes the wanted release from claude --version when none is named', () => {
    const folder = declarations(join(temporary('downbeat-types'), 'types'), header(WANTED))
    const bin = fakeClaude('9.9.9 (Claude Code)')
    const gate = runGate(GATE, [], hermeticEnvironment({ DOWNBEAT_MOD_TYPES: folder, PATH: `${bin}:${process.env.PATH}` }))
    expect(gate.status, gate.output).toBe(3)
    expect(gate.stderr).toContain('no declarations written by Claude Code 9.9.9:')
  })

  it('exits 4 asking for the version when claude --version prints none', () => {
    const folder = declarations(join(temporary('downbeat-types'), 'types'), header(WANTED))
    const bin = fakeClaude('')
    const gate = runGate(GATE, [], hermeticEnvironment({ DOWNBEAT_MOD_TYPES: folder, PATH: `${bin}:${process.env.PATH}` }))
    expect(gate.status, gate.output).toBe(4)
    expect(gate.stderr).toContain('name the Claude Code version')
  })
})

describe('the mod type gate in a linked worktree', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args], { cwd, env: hermeticEnvironment(), stdio: 'pipe', encoding: 'utf8' })

  /** A repository whose committed plugin holds the gate, with declarations from `mainHeader` in its main checkout only. */
  function linkedWorktree(mainHeader: string, rootPrefix = 'downbeat-typecheck') {
    const root = temporary(rootPrefix)
    const main = join(root, 'main checkout')
    const mainPlugin = join(main, 'tools', 'downbeat')
    mkdirSync(join(mainPlugin, 'mods'), { recursive: true })
    for (const file of ['mods/typecheck.sh', 'mods/test-dir.sh', 'tsconfig.json']) copyFileSync(join(PLUGIN, file), join(mainPlugin, file))
    writeFileSync(join(main, '.gitignore'), '**/.claude-plugin/types/\nnode_modules/\n')
    git(main, 'init', '-q', '-b', 'main')
    git(main, 'add', '.')
    git(main, 'commit', '-q', '-m', 'plugin')
    const mainTypes = declarations(join(mainPlugin, '.claude-plugin', 'types'), mainHeader)
    const linked = join(root, 'linked worktree')
    git(main, 'worktree', 'add', '-q', '-b', 'stage', linked)
    const linkedPlugin = join(linked, 'tools', 'downbeat')
    return {
      linked,
      linkedPlugin,
      mainTypes: realpathSync(mainTypes),
      gate: join(linkedPlugin, 'mods', 'typecheck.sh'),
      tsc: join(linkedPlugin, 'scripts', 'node_modules', '.bin', 'tsc'),
    }
  }

  const statusWithIgnored = (checkout: string) => git(checkout, 'status', '--porcelain', '--ignored')

  it('checks against the main checkout\'s declarations in a copy, writing nothing into the linked worktree', () => {
    const tree = linkedWorktree(header(WANTED))
    writeExecutable(tree.tsc, [
      'test -f .claude-plugin/types/claude-code/index.d.ts || { echo "fake tsc: no declarations in $PWD"; exit 2; }',
      'echo "fake tsc ran in $PWD with $*"',
    ].join('\n'))
    const before = statusWithIgnored(tree.linked)
    const gate = runGate(tree.gate, [WANTED], hermeticEnvironment())
    expect(gate.status, gate.output).toBe(0)
    expect(gate.stdout).toContain('fake tsc ran in')
    expect(gate.stdout).toContain('with --noEmit -p .')
    expect(gate.stdout).not.toContain(`fake tsc ran in ${tree.linked}`)
    expect(gate.stdout).toContain(`typecheck: mods pass against Claude Code ${WANTED} declarations (${tree.mainTypes})`)
    expect(existsSync(join(tree.linkedPlugin, '.claude-plugin', 'types'))).toBe(false)
    expect(statusWithIgnored(tree.linked)).toBe(before)
  })

  it('refuses the main checkout\'s declarations from another release, naming their header', () => {
    const tree = linkedWorktree(header('2.1.291'))
    writeExecutable(tree.tsc, 'echo "fake tsc ran"')
    const gate = runGate(tree.gate, [WANTED], hermeticEnvironment())
    expect(gate.status, gate.output).toBe(3)
    expect(gate.stderr).toContain(`${tree.mainTypes}: ${header('2.1.291')}`)
    expect(gate.stderr).toContain(`${join(tree.linkedPlugin, '.claude-plugin', 'types')}: missing`)
    expect(gate.output).not.toContain('fake tsc ran')
  })

  it('prints a refresh command that a shell passes the main checkout\'s plugin as one --plugin-dir argument', () => {
    const tree = linkedWorktree(header('2.1.291'), 'downbeat-typecheck it\'s "q" $HOME `x` a\\tb')
    writeExecutable(tree.tsc, 'echo "fake tsc ran"')
    const gate = runGate(tree.gate, [WANTED], hermeticEnvironment())
    expect(gate.status, gate.output).toBe(3)
    const command = /start `(claude --plugin-dir .+)` once with Claude Code/.exec(gate.stderr)?.[1]
    expect(command, gate.stderr).toBeDefined()
    const bin = temporary('downbeat-fake-claude')
    writeExecutable(join(bin, 'claude'), 'for argument in "$@"; do printf \'<%s>\\n\' "$argument"; done')
    const pasted = spawnSync('sh', ['-c', command!], { env: hermeticEnvironment({ PATH: `${bin}:${process.env.PATH}` }), encoding: 'utf8' })
    expect(pasted.stdout).toBe(`<--plugin-dir>\n<${dirname(dirname(tree.mainTypes))}>\n`)
  })

  it('exits with the status tsc failed with and prints its diagnostic', () => {
    const tree = linkedWorktree(header(WANTED))
    writeExecutable(tree.tsc, "echo 'mods/x.ts(1,1): error TS2322: fake'\nexit 2")
    const gate = runGate(tree.gate, [WANTED], hermeticEnvironment())
    expect(gate.status, gate.output).toBe(2)
    expect(gate.stdout).toContain('mods/x.ts(1,1): error TS2322: fake')
    expect(gate.output).not.toContain('mods pass')
  })

  it('exits 4 naming npm i when the plugin has no TypeScript compiler', () => {
    const tree = linkedWorktree(header(WANTED))
    const gate = runGate(tree.gate, [WANTED], hermeticEnvironment())
    expect(gate.status, gate.output).toBe(4)
    expect(gate.stderr).toContain('npm i ')
  })
})
