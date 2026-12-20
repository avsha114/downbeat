import { existsSync, realpathSync, openSync, fstatSync, readSync, closeSync, constants as fsConstants } from 'node:fs'
import { resolve, join, relative, isAbsolute } from 'node:path'
import { mergeConfigLayers, normalizeProfilePaths } from './lib/config-merge.js'

interface Args { plan: string; configs: readonly string[]; profileDir: string }
export interface RuntimeConfig { mcp?: { grantable: string[]; catalog: Record<string, unknown> } }
class UsageError extends Error {}

const CONFIG_FILE = 'orchestrate-plan.config.json'

export function defaultConfigLayers(args: Args, cwd: string, scriptDir: string): string[] {
  return configLayers(args.profileDir, cwd, scriptDir)
}

function configLayers(profileDir: string, cwd: string, scriptDir: string): string[] {
  const layers = [resolve(scriptDir, '..', CONFIG_FILE)]
  const userScope = join(profileDir, CONFIG_FILE)
  if (existsSync(userScope) && !sameFile(userScope, layers[0])) layers.push(userScope)
  const projectScope = resolve(cwd, '.claude', CONFIG_FILE)
  if (existsSync(projectScope) && !layers.some((l) => sameFile(projectScope, l))) layers.push(projectScope)
  return layers.filter((l) => existsSync(l))
}

function sameFile(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

const MAX_CONFIG_SCOPE_BYTES = 1_048_576

// stat and read through the SAME fd (a statSync-then-readFileSync pair leaves a TOCTOU gap); O_NONBLOCK keeps the open from
// hanging on a FIFO so fstat can refuse anything that is not a regular file before a byte is read.
function readBoundedFile(path: string, maxBytes: number): string {
  let fd: number
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
  } catch (e) {
    throw new UsageError(`cannot read config scope ${path}: ${(e as Error).message}`)
  }
  try {
    const stats = fstatSync(fd)
    if (!stats.isFile()) {
      throw new UsageError(`config scope ${path} is not a regular file`)
    }
    if (stats.size > maxBytes) {
      throw new UsageError(`config scope ${path} exceeds the ${maxBytes}-byte limit`)
    }
    const buf = Buffer.alloc(stats.size)
    let readTotal = 0
    while (readTotal < stats.size) {
      const n = readSync(fd, buf, readTotal, stats.size - readTotal, readTotal)
      if (n <= 0) break
      readTotal += n
    }
    return buf.subarray(0, readTotal).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function readScope(path: string): object {
  const raw = readBoundedFile(path, MAX_CONFIG_SCOPE_BYTES)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Never echo the SyntaxError message: V8 quotes the offending file bytes, turning a parse failure into a content oracle.
    throw new UsageError(`cannot parse config scope ${path}: not valid JSON`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new UsageError(`config scope ${path} is not a JSON object`)
  }
  return parsed as object
}

function assertCatalogPathContained(resolvedPath: string, pluginRoot: string): string {
  let realRoot: string
  try {
    realRoot = realpathSync(pluginRoot)
  } catch (e) {
    throw new UsageError(`cannot resolve plugin root ${pluginRoot}: ${(e as Error).message}`)
  }
  let realPath: string
  try {
    realPath = realpathSync(resolvedPath)
  } catch (e) {
    throw new UsageError(`cannot read mcp catalog: ${(e as Error).message}`)
  }
  const rel = relative(realRoot, realPath)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new UsageError(`config "mcp.catalog" must resolve inside the plugin install -- refusing to read a catalog outside ${pluginRoot}`)
  }
  return realPath
}

interface McpStdioServerConfig {
  type: 'stdio'
  command: string
  args: string[]
  env: Record<string, string>
}
interface McpHttpServerConfig {
  type: 'http'
  url: string
}
type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig

function isMcpServerConfig(value: unknown): value is McpServerConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (v.type === 'stdio') {
    return (
      typeof v.command === 'string' &&
      v.command.length > 0 &&
      Array.isArray(v.args) &&
      v.args.every((a) => typeof a === 'string') &&
      typeof v.env === 'object' &&
      v.env !== null &&
      !Array.isArray(v.env) &&
      Object.values(v.env as Record<string, unknown>).every((e) => typeof e === 'string')
    )
  }
  if (v.type === 'http') {
    if (typeof v.url !== 'string') return false
    try {
      const parsedUrl = new URL(v.url)
      return parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:'
    } catch {
      return false
    }
  }
  return false
}

function assertValidCatalogShape(catalog: Record<string, unknown>): void {
  for (const [name, entry] of Object.entries(catalog)) {
    if (!isMcpServerConfig(entry)) {
      throw new UsageError(
        `mcp catalog entry "${name}" is not a recognized MCP server config -- must be {type:"stdio", command, args, env} or {type:"http", url} with an http(s) scheme`,
      )
    }
  }
}

export function resolveMcpBlock(raw: unknown, scriptDir: string): NonNullable<RuntimeConfig['mcp']> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new UsageError('config "mcp" block must be an object')
  }
  const block = raw as Record<string, unknown>
  if (typeof block.catalog !== 'string') {
    throw new UsageError('config "mcp.catalog" must be a string path to the catalog JSON file')
  }
  const pluginRoot = resolve(scriptDir, '..')
  const catalogPath = resolve(pluginRoot, block.catalog)
  const realCatalogPath = assertCatalogPathContained(catalogPath, pluginRoot)
  const catalog = readScope(realCatalogPath) as Record<string, unknown>
  assertValidCatalogShape(catalog)

  const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string')
  if (block.grantable !== undefined && !isStringArray(block.grantable)) {
    throw new UsageError('config "mcp.grantable" must be an array of strings')
  }
  return {
    grantable: isStringArray(block.grantable) ? block.grantable : [],
    catalog,
  }
}

export function loadConfig(layers: readonly string[], profileDir: string, scriptDir: string): RuntimeConfig {
  if (!layers.length) throw new UsageError('No Downbeat configuration found')
  const merged = normalizeProfilePaths(mergeConfigLayers(layers.map(readScope)), profileDir) as Record<string, unknown>
  return merged.mcp === undefined ? {} : { mcp: resolveMcpBlock(merged.mcp, scriptDir) }
}

export function resolvedConfig(repository: string, scriptDir: string, profileDir: string): Record<string, unknown> {
  const pluginDefault = resolve(scriptDir, '..', CONFIG_FILE)
  const layers = configLayers(profileDir, repository, scriptDir)
  if (layers[0] !== pluginDefault) throw new UsageError(`No Downbeat configuration found at ${pluginDefault}`)
  const scopes = layers.map(readScope)
  return shapedLike(normalizeProfilePaths(mergeConfigLayers(scopes), profileDir), scopes[0]) as Record<string, unknown>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Only settings the plugin default declares survive: layers may carry notes or unknown keys, which no consumer reads.
function shapedLike(value: unknown, shape: unknown): unknown {
  if (!isPlainObject(value) || !isPlainObject(shape)) return value
  const keys = Object.keys(shape).filter((key) => !key.startsWith('$') && Object.hasOwn(value, key))
  return Object.fromEntries(keys.map((key) => [key, shapedLike(value[key], shape[key])]))
}
