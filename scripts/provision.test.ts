import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { provisionDependencies } from './provision.js'
import { fingerprint } from './workflow.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const write = (path: string, value: string | object) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)) }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'downbeat-dependencies-')); roots.push(root)
  const source = join(root, 'repo'); mkdirSync(source)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com')
  write(join(source, '.gitignore'), 'node_modules/\n')
  for (const directory of ['', 'backend', 'admin', 'web']) {
    const name = directory || 'root'
    write(join(source, directory, 'package.json'), { name, dependencies: { [`${name}-lib`]: '1.0.0' } })
    write(join(source, directory, 'package-lock.json'), { lockfileVersion: 3, name })
    write(join(source, directory, 'node_modules', `${name}-lib`, 'package.json'), { name: `${name}-lib`, version: '1.0.0' })
    write(join(source, directory, 'node_modules', `${name}-lib`, 'index.js'), 'module.exports = 1\n')
  }
  write(join(source, 'backend/package.json'), { name: 'backend', dependencies: { 'backend-lib': '1.0.0', '@prisma/client': '1.0.0' }, devDependencies: { prisma: '1.0.0' } })
  write(join(source, 'backend/prisma/schema.prisma'), 'MAIN SCHEMA')
  write(join(source, 'backend/node_modules/@prisma/client/package.json'), { name: '@prisma/client', version: '1.0.0' })
  write(join(source, 'backend/node_modules/prisma/package.json'), { name: 'prisma', version: '1.0.0', bin: { prisma: 'build/index.js' } })
  write(join(source, 'backend/node_modules/prisma/build/index.js'), `const fs = require('node:fs');
if (process.env.PRISMA_GENERATE_SKIP_AUTOINSTALL !== '1') throw new Error('Auto-install must be disabled');
fs.mkdirSync('node_modules/.prisma/client', {recursive: true});
fs.writeFileSync('node_modules/.prisma/client/schema.prisma', fs.readFileSync('prisma/schema.prisma'));
fs.appendFileSync('node_modules/generated-count', '1');
`)
  git('add', '.'); git('commit', '-m', 'fixture')
  const target = join(root, 'worktree'); git('worktree', 'add', '-b', 'stage', target)
  return { root, source, target, git }
}

it('provisions independent package installs and regenerates Prisma from the branch schema without modifying the source install', async () => {
  const { source, target } = fixture()
  write(join(target, 'backend/prisma/schema.prisma'), 'BRANCH SCHEMA')
  const before = fingerprint(target)
  await provisionDependencies(target, source)
  expect(fingerprint(target)).toBe(before)
  for (const directory of ['', 'backend', 'admin', 'web']) expect(existsSync(join(target, directory, 'node_modules', `${directory || 'root'}-lib`, 'package.json'))).toBe(true)
  expect(readFileSync(join(target, 'backend/node_modules/.prisma/client/schema.prisma'), 'utf8')).toBe('BRANCH SCHEMA')
  expect(existsSync(join(source, 'backend/node_modules/.prisma/client/schema.prisma'))).toBe(false)
  write(join(target, 'admin/node_modules/admin-lib/index.js'), 'isolated edit')
  expect(readFileSync(join(source, 'admin/node_modules/admin-lib/index.js'), 'utf8')).toContain('module.exports = 1')
  await provisionDependencies(target, source)
  expect(readFileSync(join(target, 'backend/node_modules/generated-count'), 'utf8')).toBe('1')
  write(join(target, 'backend/prisma/schema.prisma'), 'NEXT SCHEMA')
  await provisionDependencies(target, source)
  expect(readFileSync(join(target, 'backend/node_modules/generated-count'), 'utf8')).toBe('11')
})

it('ignores script-only manifest edits but refuses changed dependency or lock contracts', async () => {
  const { source, target } = fixture()
  const path = join(target, 'backend/package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  write(path, { ...manifest, scripts: { typecheck: 'tsc --noEmit' } })
  await provisionDependencies(target, source)
  write(path, { ...manifest, dependencies: { ...manifest.dependencies, newDependency: '2' } })
  await expect(provisionDependencies(target, source)).rejects.toThrow('Dependency contract changed')
  write(path, manifest)
  write(join(target, 'backend/package-lock.json'), { lockfileVersion: 3, changed: true })
  await expect(provisionDependencies(target, source)).rejects.toThrow('Dependency contract changed')
})

it('fails setup for a required missing installation instead of launching checks', async () => {
  const { source, target } = fixture()
  rmSync(join(source, 'backend/node_modules'), { recursive: true })
  await expect(provisionDependencies(target, source, ['backend/src/app.ts'])).rejects.toThrow('Missing dependency backend-lib')
})

it('preserves a manually provisioned worktree install', async () => {
  const { source, target } = fixture()
  write(join(target, 'admin/node_modules/admin-lib/package.json'), { name: 'admin-lib', version: '1.0.0' })
  write(join(target, 'admin/node_modules/retained'), 'keep')
  await provisionDependencies(target, source)
  expect(readFileSync(join(target, 'admin/node_modules/retained'), 'utf8')).toBe('keep')
})

it('can provision a run launched from another worktree using the registered main checkout install', async () => {
  const { root, source, target, git } = fixture()
  const next = join(root, 'next')
  git('worktree', 'add', '-b', 'next', next)
  await provisionDependencies(next, target)
  expect(existsSync(join(next, 'backend/node_modules/@prisma/client/package.json'))).toBe(true)
  expect(existsSync(join(source, 'backend/node_modules/.downbeat-prisma.json'))).toBe(false)
})

it('does not reuse a Prisma cache marker copied from another worktree', async () => {
  const { root, source, target, git } = fixture()
  await provisionDependencies(target, source)
  const receipt = 'backend/node_modules/.downbeat-prisma.json'
  write(join(source, receipt), readFileSync(join(target, receipt), 'utf8'))
  const next = join(root, 'next'); git('worktree', 'add', '-b', 'next', next)
  await provisionDependencies(next, source)
  expect(existsSync(join(next, 'backend/node_modules/.prisma/client/schema.prisma'))).toBe(true)
  expect(readFileSync(join(next, receipt), 'utf8')).not.toBe(readFileSync(join(target, receipt), 'utf8'))
})

it('preserves a dangling target dependency symlink instead of replacing it', async () => {
  const { root, source, target } = fixture()
  const path = join(target, 'node_modules')
  symlinkSync(join(root, 'missing-install'), path, 'dir')
  await expect(provisionDependencies(target, source)).rejects.toThrow('symlink')
  expect(lstatSync(path).isSymbolicLink()).toBe(true)
})

it('rejects foreign worktrees and symlinked target installs without writing into the source', async () => {
  const { source, target, root } = fixture()
  const other = join(root, 'other'); mkdirSync(other)
  execFileSync('git', ['init'], { cwd: other, stdio: 'pipe' })
  await expect(provisionDependencies(other, source)).rejects.toThrow('not a registered worktree')
  symlinkSync(join(source, 'node_modules'), join(target, 'node_modules'), 'dir')
  await expect(provisionDependencies(target, source)).rejects.toThrow('symlink')
  expect(existsSync(join(source, 'node_modules/.downbeat-dependencies.json'))).toBe(false)
})

it('keeps workspace symlinks local and refuses external dependency links', async () => {
  const { source, target } = fixture()
  write(join(source, 'packages/shared/package.json'), { name: 'shared' })
  write(join(target, 'packages/shared/package.json'), { name: 'shared' })
  symlinkSync(join(source, 'packages/shared'), join(source, 'node_modules/shared'), 'dir')
  await provisionDependencies(target, source)
  expect(realpathSync(join(target, 'node_modules/shared'))).toBe(realpathSync(join(target, 'packages/shared')))
  const next = fixture()
  symlinkSync(tmpdir(), join(next.source, 'node_modules/external'), 'dir')
  await expect(provisionDependencies(next.target, next.source)).rejects.toThrow('symlink escapes')
  expect(existsSync(join(next.target, 'node_modules'))).toBe(false)
})

it('reports failed generation as environment setup and can retry without replacing dependencies', async () => {
  const { source, target } = fixture()
  const cli = 'backend/node_modules/prisma/build/index.js'
  write(join(source, cli), 'console.error("generator failure"); process.exit(1)')
  await expect(provisionDependencies(target, source)).rejects.toThrow('Environment setup failed: Prisma generation failed')
  expect(readFileSync(join(target, 'backend/node_modules/.downbeat-prisma.log'), 'utf8')).toContain('generator failure')
  expect(existsSync(join(target, 'backend/node_modules/.downbeat-prisma.json'))).toBe(false)
  write(join(target, cli), 'process.exit(0)')
  await provisionDependencies(target, source)
  expect(existsSync(join(target, 'backend/node_modules/.downbeat-prisma.json'))).toBe(true)
})

it('provisions past a registered worktree whose directory was deleted without pruning', async () => {
  const { root, source, target, git } = fixture()
  const abandoned = join(root, 'abandoned'); git('worktree', 'add', '-b', 'abandoned', abandoned)
  rmSync(abandoned, { recursive: true, force: true })
  await provisionDependencies(target, source)
  expect(existsSync(join(target, 'node_modules', 'root-lib', 'package.json'))).toBe(true)
})
