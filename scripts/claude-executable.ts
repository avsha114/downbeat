import { spawnSync } from 'node:child_process'
import { accessSync, constants, closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'

export interface ClaudeExecutable { path: string; version: string }

// The Agent SDK bundles the Claude Code release it was built with, and that release resolves `opus` and `sonnet` to
// the models of its day. The installed Claude Code updates itself, so SDK workers run on it when it is at least as new
// as the bundled one; family aliases then reach the latest release without a plugin update. DOWNBEAT_CLAUDE_EXECUTABLE
// names a binary to use instead, or `bundled` to keep the SDK's own.
export function claudeExecutable(env: NodeJS.ProcessEnv = process.env, bundled?: string, inspect: (path: string) => ClaudeExecutable | undefined = probe): ClaudeExecutable | undefined {
  const override = env.DOWNBEAT_CLAUDE_EXECUTABLE
  if (override === 'bundled') return undefined
  if (override) {
    const chosen = inspect(override)
    if (!chosen) throw new Error(`DOWNBEAT_CLAUDE_EXECUTABLE does not name a runnable Claude Code binary: ${override}`)
    return chosen
  }
  const bundledVersion = bundled ?? bundledClaudeCodeVersion()
  if (!bundledVersion) return undefined
  const found = [...new Set(installedCandidates(env).map(resolved).filter((path): path is string => Boolean(path)))]
    .map(inspect).filter((candidate): candidate is ClaudeExecutable => Boolean(candidate))
  const newest = found.sort((a, b) => compareVersions(b.version, a.version))[0]
  return newest && compareVersions(newest.version, bundledVersion) >= 0 ? newest : undefined
}

function installedCandidates(env: NodeJS.ProcessEnv): string[] {
  const candidates = [join(env.HOME ?? '', '.local', 'bin', 'claude'), env.CLAUDE_CODE_EXECPATH, ...pathCandidates(env)]
  return candidates.filter((path): path is string => typeof path === 'string' && !isShim(path))
}

const pathCandidates = (env: NodeJS.ProcessEnv) => (env.PATH ?? '').split(delimiter).filter(Boolean).map(directory => join(directory, 'claude'))

const CLAUDE_CODE_PACKAGE = '@anthropic-ai/claude-code'
const VERSIONS_DIRECTORY = 'versions'

/**
 * The paths of the Claude Code install found in `env`, without running any binary. HOME contributes the native
 * installer's launcher and versions directory. The launcher, CLAUDE_CODE_EXECPATH, a DOWNBEAT_CLAUDE_EXECUTABLE override
 * and each PATH entry's claude contribute their own path and where their realpath lies: its parent directory when that
 * is named versions, else the nearest ancestor whose package.json names @anthropic-ai/claude-code, else the realpath
 * itself. A named candidate that does not exist keeps its own path. A PATH entry counts only when its claude exists and
 * is neither a version-manager shim nor a wrapper script, so PATH entries that hold no release leave the set unchanged.
 * No release is read or run: only paths, links, file sizes and package.json manifests are inspected.
 * `recorded` holds install paths found earlier, such as in another session, and each absolute one stays in the set.
 * A path inside another one adds nothing, so the release CLAUDE_CODE_EXECPATH names in a versions directory does not
 * change the set. The set is sorted, so the same paths always give the same list.
 */
export function claudeInstallRoots(env: NodeJS.ProcessEnv = process.env, recorded: readonly string[] = []): string[] {
  const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : undefined
  const override = env.DOWNBEAT_CLAUDE_EXECUTABLE === 'bundled' ? undefined : env.DOWNBEAT_CLAUDE_EXECUTABLE
  const named = [home && join(home, '.local', 'bin', 'claude'), env.CLAUDE_CODE_EXECPATH, override].filter(isAbsolutePath)
  const found = [...named, ...pathCandidates(env).filter(isInstalledRelease)].flatMap(candidate => {
    const real = resolved(candidate)
    return real === undefined ? [candidate] : [candidate, installRootOf(real)]
  })
  return outermostPaths([...(home ? [join(home, '.local', 'share', 'claude', VERSIONS_DIRECTORY)] : []), ...found, ...recorded.filter(isAbsolutePath)])
}

const isAbsolutePath = (path: string | undefined): path is string => typeof path === 'string' && isAbsolute(path)

// A wrapper script is a few lines long and a Claude Code release tens of megabytes, so the size tells them apart without
// reading either.
const LARGEST_WRAPPER_BYTES = 1024 * 1024

// A wrapper script or a version-manager shim re-dispatches to whichever claude its own lookup finds.
function isInstalledRelease(candidate: string): boolean {
  if (!isAbsolute(candidate) || isShim(candidate)) return false
  const real = resolved(candidate)
  if (real === undefined || isShim(real)) return false
  const size = regularFileSizeOrUndefined(real)
  if (size === undefined) return false
  return installRootOf(real) !== real || size > LARGEST_WRAPPER_BYTES
}

function regularFileSizeOrUndefined(path: string): number | undefined {
  try {
    const stats = statSync(path)
    return stats.isFile() ? stats.size : undefined
  } catch { return undefined }
}

function outermostPaths(paths: readonly string[]): string[] {
  const unique = [...new Set(paths.map(path => resolve(path)))].sort()
  return unique.filter(path => !unique.some(other => path.startsWith(other.endsWith(sep) ? other : `${other}${sep}`)))
}

function installRootOf(realPath: string): string {
  const directory = dirname(realPath)
  if (basename(directory) === VERSIONS_DIRECTORY) return directory
  return claudeCodePackageRoot(directory) ?? realPath
}

function claudeCodePackageRoot(start: string): string | undefined {
  for (let directory = start; ; directory = dirname(directory)) {
    if (packageNameOrUndefined(join(directory, 'package.json')) === CLAUDE_CODE_PACKAGE) return directory
    if (dirname(directory) === directory) return undefined
  }
}

// A missing, unreadable or malformed manifest names no package; only a regular file is read, so a FIFO never blocks.
function packageNameOrUndefined(manifest: string): unknown {
  try { return statSync(manifest).isFile() ? JSON.parse(readFileSync(manifest, 'utf8')).name : undefined } catch { return undefined }
}

// Without a recorded bundled release there is nothing to compare against, so the SDK keeps its own binary.
export function bundledClaudeCodeVersion(): string | undefined {
  try {
    const manifest = join(dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')), 'package.json')
    const version = JSON.parse(readFileSync(manifest, 'utf8')).claudeCodeVersion
    return typeof version === 'string' ? version : undefined
  } catch { return undefined }
}

export function compareVersions(a: string, b: string): number {
  const parts = (version: string) => version.split('.').map(Number)
  const [left, right] = [parts(a), parts(b)]
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference) return difference
  }
  return 0
}

function resolved(path: string): string | undefined {
  try { return realpathSync(path) } catch { return undefined }
}

// Wrapper scripts and version-manager shims re-dispatch to whichever claude their own lookup finds, and some add
// settings of their own, so only a real binary is accepted.
// An unreadable or unrunnable candidate is skipped rather than failing the whole lookup.
export function probe(path: string): ClaudeExecutable | undefined {
  try {
    const real = resolved(path)
    if (!real || isShim(path) || isShim(real) || !statSync(real).isFile() || isScript(real)) return undefined
    accessSync(real, constants.X_OK)
    const result = spawnSync(real, ['--version'], { encoding: 'utf8', timeout: 10_000 })
    const version = /^(\d+\.\d+\.\d+) \(Claude Code\)/.exec(result.stdout ?? '')?.[1]
    return result.status === 0 && version ? { path: real, version } : undefined
  } catch { return undefined }
}

function isShim(path: string): boolean {
  return /[\\/]mise[\\/]shims[\\/]/.test(path)
}

function isScript(path: string): boolean {
  const descriptor = openSync(path, 'r')
  try {
    const head = Buffer.alloc(2)
    readSync(descriptor, head, 0, 2, 0)
    return head.toString('latin1') === '#!'
  } finally { closeSync(descriptor) }
}
