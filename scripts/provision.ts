import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { cp, mkdir, readdir, readlink, rename, rm, symlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { writeAtomicFile } from './atomic-file.js'

export class EnvironmentFailure extends Error {}
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trimEnd()
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const inside = (root: string, path: string) => path === root || path.startsWith(`${root}${sep}`)
const lockfiles = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'resolutions', 'workspaces', 'packageManager']
type Manifest = Record<string, any>
function canonical(value: any): any {
  return Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
}
function plain(root: string, path: string): void {
  if (!inside(root, path)) throw new Error(`Dependency path escapes worktree: ${path}`)
  let cursor = root
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    cursor = join(cursor, part)
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Refusing dependency setup through symlink: ${cursor}`)
  }
}
function signature(root: string, directory: string): string {
  const locks: Record<string, string | null> = {}
  const manifests: Record<string, unknown> = {}
  for (let cursor = directory; inside(root, cursor); cursor = dirname(cursor)) {
    const path = join(cursor, 'package.json')
    plain(root, path)
    if (existsSync(path)) {
      const manifest = JSON.parse(readFileSync(path, 'utf8'))
      manifests[relative(root, path)] = Object.fromEntries(dependencyFields.map(key => [key, manifest[key] ?? null]))
    }
    for (const file of lockfiles) {
      const path = join(cursor, file)
      plain(root, path)
      locks[join(relative(root, cursor), file)] = existsSync(path) ? readFileSync(path).toString('base64') : null
    }
    if (cursor === root) break
  }
  return digest([canonical(manifests), locks])
}
async function isolateLinks(path: string, sourceRoot: string, worktree: string, destination = path): Promise<void> {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    const finalPath = join(destination, entry.name)
    if (entry.isDirectory()) await isolateLinks(child, sourceRoot, worktree, finalPath)
    else if (entry.isSymbolicLink()) {
      const link = await readlink(child)
      let target = resolve(dirname(finalPath), link)
      if (isAbsolute(link) && existsSync(target)) target = realpathSync(target)
      if (isAbsolute(link) && inside(sourceRoot, target)) {
        target = resolve(worktree, relative(sourceRoot, target))
        await rm(child); await symlink(relative(dirname(finalPath), target), child)
      }
      if (!inside(worktree, target)) throw new Error(`Dependency symlink escapes the isolated worktree: ${child}`)
    }
  }
}
function dependencyPath(root: string, directory: string, name: string): string | undefined {
  if (!/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/.test(name) || name === '.' || name === '..') throw new Error(`Invalid dependency name: ${name}`)
  for (let cursor = directory; inside(root, cursor); cursor = dirname(cursor)) {
    const path = join(cursor, 'node_modules', name, 'package.json')
    if (existsSync(path)) {
      if (!inside(root, realpathSync(path))) throw new Error(`Dependency resolves outside worktree: ${path}`)
      return dirname(path)
    }
    if (cursor === root) break
  }
}

async function generatePrisma(root: string, directory: string, manifest: Manifest, files: string[], onProcess?: (pid?: number) => void): Promise<void> {
  if (!manifest.dependencies?.['@prisma/client'] && !manifest.devDependencies?.['@prisma/client']) return
  const inputs = files.filter(file => inside(directory, join(root, file)) && (/\.prisma$/.test(file) || /(?:^|\/)prisma\.config\.[cm]?[jt]s$/.test(file)))
  if (!inputs.length) return
  const prisma = dependencyPath(root, directory, 'prisma')
  if (!prisma) throw new Error(`Missing local Prisma CLI in ${directory}; install its locked dependencies`)
  const receipt = join(directory, 'node_modules', '.downbeat-prisma.json')
  plain(root, receipt)
  const hash = digest([directory, signature(root, directory), manifest.prisma, inputs.sort().map(file => [file, readFileSync(join(root, file), 'utf8')])])
  if (existsSync(receipt) && JSON.parse(readFileSync(receipt, 'utf8')).hash === hash) return
  const binary = JSON.parse(readFileSync(join(prisma, 'package.json'), 'utf8')).bin
  const executable = typeof binary === 'string' ? binary : binary?.prisma
  if (typeof executable !== 'string') throw new Error(`Prisma package has no CLI executable: ${prisma}`)
  const cli = resolve(prisma, executable)
  if (!inside(prisma, cli) || (existsSync(cli) && !inside(root, realpathSync(cli)))) throw new Error(`Prisma CLI escapes worktree: ${cli}`)
  if (!existsSync(cli)) throw new Error(`Missing Prisma CLI entry point: ${cli}`)
  const log = join(directory, 'node_modules', '.downbeat-prisma.log')
  await mkdir(dirname(log), { recursive: true })
  let output = ''
  await new Promise<void>((resolveResult, reject) => {
    const child = spawn(process.execPath, [cli, 'generate'], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', env: { ...process.env, PRISMA_GENERATE_SKIP_AUTOINSTALL: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1' } })
    const stop = () => { if (child.pid) { try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL') } catch {} } }
    const collect = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-1024 * 1024) }
    child.stdout.on('data', collect); child.stderr.on('data', collect)
    const timer = setTimeout(stop, 120000)
    let failure: unknown
    let registered = false
    child.once('spawn', () => { try { onProcess?.(child.pid); registered = true } catch (error) { failure = error; stop() } })
    child.once('error', error => { failure = error; clearTimeout(timer) })
    child.once('close', code => {
      clearTimeout(timer)
      try {
        stop(); if (registered) onProcess?.()
        writeAtomicFile(log, output)
        if (failure) reject(failure)
        else if (code === 0) resolveResult()
        else reject(new Error(`Prisma generation failed in ${directory}; evidence: ${log}`))
      } catch (error) { reject(error) }
    })
  })
  await mkdir(dirname(receipt), { recursive: true })
  writeAtomicFile(receipt, JSON.stringify({ hash }))
}

export async function provisionDependencies(worktree: string, repository: string, ownedFiles?: string[], onProcess?: (pid?: number) => void): Promise<void> {
  try {
    const root = realpathSync(worktree)
    const source = realpathSync(repository)
    const common = (path: string) => realpathSync(resolve(path, git(path, 'rev-parse', '--git-common-dir')))
    const registered = git(source, 'worktree', 'list', '--porcelain', '-z').split('\0').filter(line => line.startsWith('worktree ')).map(line => line.slice(9)).filter(path => existsSync(path)).map(path => realpathSync(path))
    if (common(root) !== common(source) || !registered.includes(root)) throw new Error('Dependency target is not a registered worktree of this repository')
    if (root === source) return
    const files = [...new Set(git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean))]
    const packages = files.filter(file => /(^|\/)package\.json$/.test(file) && !file.split('/').some(part => ['node_modules', '.git', '.worktrees', '.downbeat'].includes(part)))
    const selected: Array<{ directory: string; manifest: Manifest }> = []
    for (const file of packages) {
      const directory = dirname(join(root, file))
      const installedRoot = !existsSync(join(dirname(join(source, file)), 'node_modules')) && registered[0] !== root ? registered[0] : source
      plain(root, join(root, file)); plain(installedRoot, join(installedRoot, file))
      const manifest: Manifest = JSON.parse(readFileSync(join(root, file), 'utf8'))
      const from = join(dirname(join(installedRoot, file)), 'node_modules')
      const to = join(directory, 'node_modules')
      plain(root, to); plain(installedRoot, from)
      const relevant = !ownedFiles || directory === root || ownedFiles.some(file => inside(directory, join(root, file)))
      if (!relevant && !existsSync(from) && !existsSync(to)) continue
      selected.push({ directory, manifest })
      const receipt = join(to, '.downbeat-dependencies.json')
      if (existsSync(to)) {
        if (!lstatSync(to).isDirectory()) throw new Error(`Dependency install is not a directory: ${to}`)
        if (existsSync(receipt) && JSON.parse(readFileSync(receipt, 'utf8')).hash !== signature(root, directory)) throw new Error(`Dependency contract changed in ${directory}; install its locked dependencies locally and remove ${receipt} after verifying the install`)
        continue
      }
      if (!existsSync(from)) continue
      if (!existsSync(join(installedRoot, file)) || signature(root, directory) !== signature(installedRoot, dirname(join(installedRoot, file)))) throw new Error(`Dependency manifests or lockfiles differ for ${file}; install locked dependencies in ${directory}`)
      if (git(root, 'check-ignore', '--', `${relative(root, to)}/`) === '') throw new Error(`Dependency directory must be git-ignored: ${to}`)
      const staging = join(root, '.downbeat', 'runs', 'provision')
      plain(root, staging)
      await mkdir(staging, { recursive: true })
      const temporary = join(staging, `${process.pid}-${createHash('sha256').update(to).digest('hex').slice(0, 8)}`)
      if (lstatSync(temporary, { throwIfNoEntry: false })) throw new Error(`Interrupted dependency copy needs inspection: ${temporary}`)
      await mkdir(temporary, { mode: 0o700 })
      const payload = join(temporary, 'node_modules')
      try {
        await cp(from, payload, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE, force: false, errorOnExist: true })
        await isolateLinks(payload, installedRoot, root, to)
        writeAtomicFile(join(payload, '.downbeat-dependencies.json'), JSON.stringify({ hash: signature(root, directory) }))
        await rename(payload, to)
      } finally { await rm(temporary, { recursive: true, force: true }) }
    }
    for (const { directory, manifest } of selected) {
      for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
        if (Object.hasOwn(manifest.optionalDependencies ?? {}, name)) continue
        if (!dependencyPath(root, directory, name)) throw new Error(`Missing dependency ${name} in ${directory}; install its locked dependencies before resuming`)
      }
      await generatePrisma(root, directory, manifest, files, onProcess)
    }
  } catch (error) { throw new EnvironmentFailure(`Environment setup failed: ${error instanceof Error ? error.message : String(error)}`) }
}
