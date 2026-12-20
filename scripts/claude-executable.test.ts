import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeExecutable, claudeInstallRoots, compareVersions, probe, type ClaudeExecutable } from './claude-executable.js'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function machine() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-claude-'))); directories.push(root)
  const install = (directory: string) => { mkdirSync(join(root, directory), { recursive: true }); const path = join(root, directory, 'claude'); writeFileSync(path, ''); return path }
  return { root, install }
}
const versions = (known: Record<string, string>) => (path: string): ClaudeExecutable | undefined => known[path] ? { path, version: known[path] } : undefined

describe('Claude Code executable for SDK workers', () => {
  it('prefers the newest installed release that is at least as new as the bundled one', () => {
    const { root, install } = machine()
    const native = install('.local/bin'), npm = install('npm/bin'), older = install('old/bin')
    const env = { HOME: root, PATH: [join(root, 'old/bin'), join(root, 'npm/bin')].join(delimiter) }
    expect(claudeExecutable(env, '2.1.285', versions({ [native]: '2.1.285', [npm]: '2.1.286', [older]: '2.1.270' }))).toEqual({ path: npm, version: '2.1.286' })
    expect(claudeExecutable(env, '2.1.290', versions({ [native]: '2.1.285', [npm]: '2.1.286' }))).toBeUndefined()
  })

  it('never treats a version-manager shim as the installed release', () => {
    const { root, install } = machine()
    const shim = install('mise/shims')
    expect(claudeExecutable({ HOME: root, PATH: join(root, 'mise/shims') }, '2.1.285', versions({ [shim]: '2.1.300' }))).toBeUndefined()
  })

  it('uses an explicit override, and keeps the bundled release when asked', () => {
    const { root, install } = machine()
    const chosen = install('chosen')
    expect(claudeExecutable({ HOME: root, DOWNBEAT_CLAUDE_EXECUTABLE: 'bundled' }, '2.1.285', versions({ [join(root, '.local/bin/claude')]: '2.1.300' }))).toBeUndefined()
    expect(claudeExecutable({ HOME: root, DOWNBEAT_CLAUDE_EXECUTABLE: chosen }, '2.1.285', versions({ [chosen]: '2.1.200' }))).toEqual({ path: chosen, version: '2.1.200' })
    expect(() => claudeExecutable({ HOME: root, DOWNBEAT_CLAUDE_EXECUTABLE: join(root, 'missing') }, '2.1.285', versions({}))).toThrow('DOWNBEAT_CLAUDE_EXECUTABLE does not name a runnable Claude Code binary')
  })

  it('compares release numbers numerically', () => {
    expect(compareVersions('2.1.285', '2.1.270')).toBeGreaterThan(0)
    expect(compareVersions('2.1.9', '2.1.10')).toBeLessThan(0)
    expect(compareVersions('2.1.285', '2.1.285')).toBe(0)
  })

  it('accepts only a real executable that reports a Claude Code release', () => {
    const { root, install } = machine()
    const wrapper = install('wrapper')
    writeFileSync(wrapper, '#!/bin/sh\necho "9.9.9 (Claude Code)"\n'); chmodSync(wrapper, 0o755)
    expect(probe(wrapper)).toBeUndefined()
    const unrunnable = install('plain')
    chmodSync(unrunnable, 0o644)
    expect(probe(unrunnable)).toBeUndefined()
    mkdirSync(join(root, 'mise', 'shims'), { recursive: true })
    symlinkSync(process.execPath, join(root, 'mise', 'shims', 'claude'))
    expect(probe(join(root, 'mise', 'shims', 'claude'))).toBeUndefined()
    expect(probe(process.execPath)).toBeUndefined()
    expect(probe(join(root, 'missing'))).toBeUndefined()
  })
})

describe('Claude Code install roots for the worker path guard', () => {
  /** A release that leaves a marker beside itself if anything runs it. */
  function release(root: string, path: string) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), '#!/bin/sh\ntouch "$0.ran"\n', { mode: 0o755 })
    return join(root, path)
  }
  /** A compiled release, a sparse file as large as a real one rather than a few-line wrapper. */
  function binaryRelease(root: string, path: string) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), { mode: 0o755 })
    truncateSync(join(root, path), 64 * 1024 * 1024)
    return join(root, path)
  }
  function link(root: string, path: string, target: string) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    symlinkSync(target, join(root, path))
    return join(root, path)
  }
  const homeRoots = (home: string) => [join(home, '.local/bin/claude'), join(home, '.local/share/claude/versions')]

  it('names a native launcher and the versions directory its release lies in, without running the release', () => {
    const { root } = machine()
    const native = release(root, '.local/share/claude/versions/2.1.300')
    const launcher = link(root, '.local/bin/claude', native)
    expect(claudeInstallRoots({ HOME: root, PATH: '' })).toEqual([launcher, join(root, '.local/share/claude/versions')])
    expect(existsSync(`${native}.ran`)).toBe(false)
  })

  it('names the package root of an npm install whose package.json names @anthropic-ai/claude-code', () => {
    const { root } = machine()
    const packageRoot = join(root, 'npm/lib/node_modules/@anthropic-ai/claude-code')
    const cli = release(root, 'npm/lib/node_modules/@anthropic-ai/claude-code/bin/cli.js')
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.300' }))
    writeFileSync(join(root, 'npm/lib/node_modules/package.json'), JSON.stringify({ name: 'something-else' }))
    const bin = link(root, 'npm/bin/claude', cli)
    expect(claudeInstallRoots({ HOME: join(root, 'home'), PATH: join(root, 'npm/bin') })).toEqual([...homeRoots(join(root, 'home')), bin, packageRoot].sort())
    expect(existsSync(`${cli}.ran`)).toBe(false)
  })

  it('names the release file itself when it lies in no versions directory and no claude-code package', () => {
    const { root } = machine()
    const cask = binaryRelease(root, 'Caskroom/claude-code/2.1.309/claude')
    const bin = link(root, 'brew/bin/claude', cask)
    expect(claudeInstallRoots({ HOME: join(root, 'home'), PATH: join(root, 'brew/bin') })).toEqual([bin, cask, ...homeRoots(join(root, 'home'))].sort())
  })

  it('names the native versions directory under HOME with no launcher, PATH entry or CLAUDE_CODE_EXECPATH to find it from', () => {
    const { root } = machine()
    release(root, '.local/share/claude/versions/2.1.318')
    expect(claudeInstallRoots({ HOME: root, PATH: '' })).toEqual(homeRoots(root))
    expect(claudeInstallRoots({ PATH: '' })).toEqual([])
  })

  it('keeps its own path for a CLAUDE_CODE_EXECPATH that does not exist, and nothing for a PATH entry that holds no claude', () => {
    const { root } = machine()
    const missing = join(root, 'gone/claude')
    expect(claudeInstallRoots({ HOME: root, PATH: [join(root, 'missing'), join(root, 'also-missing')].join(delimiter), CLAUDE_CODE_EXECPATH: missing })).toEqual([...homeRoots(root), missing].sort())
  })

  it('names the same set whichever release in a versions directory CLAUDE_CODE_EXECPATH names', () => {
    const { root } = machine()
    const older = release(root, '.local/share/claude/versions/2.1.317')
    const newer = release(root, '.local/share/claude/versions/2.1.318')
    const roots = [older, newer, undefined].map(executing => claudeInstallRoots({ HOME: root, PATH: '', CLAUDE_CODE_EXECPATH: executing }))
    expect(roots).toEqual([homeRoots(root), homeRoots(root), homeRoots(root)])
  })

  it('names the release CLAUDE_CODE_EXECPATH names outside HOME and every PATH entry', () => {
    const { root } = machine()
    const bundled = release(root, 'AppSupport/Claude/claude-code/2.1.255/claude.app/Contents/MacOS/claude')
    expect(claudeInstallRoots({ HOME: join(root, 'home'), PATH: '', CLAUDE_CODE_EXECPATH: bundled })).toEqual([bundled, ...homeRoots(join(root, 'home'))].sort())
  })

  it('keeps every absolute install path found earlier, in the same sorted set whatever order it arrives in', () => {
    const { root } = machine()
    const bundled = release(root, 'AppSupport/Claude/claude-code/2.1.255/claude.app/Contents/MacOS/claude')
    const home = join(root, 'home')
    const recorded = [bundled, join(home, '.local/share/claude/versions/2.1.318'), 'relative/claude']
    expect(claudeInstallRoots({ HOME: home, PATH: '' }, recorded)).toEqual([bundled, ...homeRoots(home)].sort())
    expect(claudeInstallRoots({ HOME: home, PATH: '' }, [...recorded].reverse())).toEqual(claudeInstallRoots({ HOME: home, PATH: '', CLAUDE_CODE_EXECPATH: bundled }))
  })

  it('skips a claude wrapper script on PATH, which runs whichever release its own lookup finds', () => {
    const { root } = machine()
    release(root, 'terminal-cli-shims/A/claude')
    release(root, 'terminal-cli-shims/B/claude')
    for (const shims of ['A', 'B']) expect(claudeInstallRoots({ HOME: root, PATH: join(root, 'terminal-cli-shims', shims) })).toEqual(homeRoots(root))
  })

  it('adds CLAUDE_CODE_EXECPATH and an explicit override, and never a shim, a relative candidate or the bundled keyword', () => {
    const { root } = machine()
    const executing = release(root, 'exec/versions/2.1.301')
    const chosen = release(root, 'chosen/claude')
    release(root, 'mise/shims/claude')
    const env = { HOME: join(root, 'home'), PATH: [join(root, 'mise/shims'), 'relative/bin'].join(delimiter), CLAUDE_CODE_EXECPATH: executing }
    const fromHome = homeRoots(join(root, 'home'))
    expect(claudeInstallRoots({ ...env, DOWNBEAT_CLAUDE_EXECUTABLE: chosen })).toEqual([chosen, join(root, 'exec/versions'), ...fromHome].sort())
    expect(claudeInstallRoots({ ...env, DOWNBEAT_CLAUDE_EXECUTABLE: 'bundled' })).toEqual([join(root, 'exec/versions'), ...fromHome].sort())
  })
})
