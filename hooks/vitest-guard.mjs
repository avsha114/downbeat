// PreToolUse (Bash) hook. It denies a command that starts vitest with no worker cap: uncapped, vitest starts one
// worker per core but one, and parallel suites have exhausted machine memory. It never rewrites the command, because
// another hook may rewrite the same call and the last rewrite wins. A command it cannot follow (an unresolvable
// directory, a workspace filter, a computed config) is allowed, and so is everything on any internal error.
// downbeat.ts validate imports analyzeBash for plan checks, which downbeat spawns itself and no hook sees.
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { availableParallelism, homedir, totalmem } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_MAX_WORKERS = 4
const CONFIG_FILE = 'orchestrate-plan.config.json'
const MAX_DEPTH = 3
const MAX_READ_BYTES = 1_048_576
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

// Every file read here is named by the repository. The open never blocks on a FIFO, and only a regular file of at
// most 1 MiB is read, through the same descriptor that was checked.
function readText(path) {
  let fd
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK) } catch { return undefined }
  try {
    const stats = fstatSync(fd)
    if (!stats.isFile() || stats.size > MAX_READ_BYTES) return undefined
    const buffer = Buffer.alloc(stats.size)
    let total = 0
    while (total < stats.size) {
      const read = readSync(fd, buffer, total, stats.size - total, total)
      if (read <= 0) break
      total += read
    }
    return buffer.subarray(0, total).toString('utf8')
  } catch { return undefined } finally { closeSync(fd) }
}

function readJson(path) {
  const text = readText(path)
  try { return text === undefined ? undefined : JSON.parse(text) } catch { return undefined }
}

// Heredoc bodies are data for another program, never commands of this shell.
export function stripHeredocs(source) {
  return source.replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g, match => `${match.slice(0, match.indexOf('\n'))} `)
}

const OPERATORS = new Set([';', '|', '&', '(', ')', '\n'])
const DOUBLE_OPERATORS = new Set(['&&', '||', '|&', ';;'])

// A small POSIX shell tokenizer: words with quotes and escapes resolved, control operators and redirections.
export function tokenize(source) {
  const tokens = []
  let word = null
  const flush = () => { if (word !== null) { tokens.push({ word }); word = null } }
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (char === '\\' && index + 1 < source.length) {
      if (source[index + 1] !== '\n') word = (word ?? '') + source[index + 1]
      index += 2
      continue
    }
    if (char === "'") {
      const end = source.indexOf("'", index + 1)
      word = (word ?? '') + source.slice(index + 1, end < 0 ? source.length : end)
      index = end < 0 ? source.length : end + 1
      continue
    }
    if (char === '"') {
      let end = index + 1
      let text = ''
      while (end < source.length && source[end] !== '"') {
        if (source[end] === '\\' && end + 1 < source.length) { text += source[end + 1]; end += 2 } else text += source[end++]
      }
      word = (word ?? '') + text
      index = end + 1
      continue
    }
    if (char === '#' && word === null) {
      while (index < source.length && source[index] !== '\n') index++
      continue
    }
    if (char === ' ' || char === '\t') { flush(); index++; continue }
    const pair = source.slice(index, index + 2)
    if (DOUBLE_OPERATORS.has(pair)) { flush(); tokens.push({ operator: pair }); index += 2; continue }
    if (OPERATORS.has(char)) { flush(); tokens.push({ operator: char }); index++; continue }
    if (char === '>' || char === '<') {
      if (word !== null && /^\d+$/.test(word)) word = null
      flush()
      let end = index
      while (end < index + 3 && end < source.length && '<>&|0123456789'.includes(source[end])) end++
      tokens.push({ redirection: source.slice(index, end) })
      index = end
      continue
    }
    word = (word ?? '') + char
    index++
  }
  flush()
  return tokens
}

// Simple commands as word lists, with redirection targets dropped. Subshell parentheses are kept as `{ group }`
// entries so a `cd` inside one does not leak past it.
export function simpleCommands(tokens) {
  const commands = []
  let words = []
  let skipTarget = false
  const end = () => { if (words.length) commands.push({ words }); words = [] }
  for (const token of tokens) {
    if (token.operator) {
      end()
      if (token.operator === '(' || token.operator === ')') commands.push({ group: token.operator })
      continue
    }
    if (token.redirection) { skipTarget = !/&\d?$/.test(token.redirection); continue }
    if (skipTarget) { skipTarget = false; continue }
    words.push(token.word)
  }
  end()
  return commands
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
// Wrappers that run their remaining arguments as a command, with the flags of each that take a value.
const WRAPPERS = new Map([
  ['time', []], ['nohup', []], ['command', []], ['nice', ['-n', '--adjustment']], ['caffeinate', ['-t', '-w']], ['exec', ['-a']],
])
const ENV_VALUED_FLAGS = new Set(['-u', '--unset', '-S', '--split-string', '-P'])
const TIMEOUT_VALUED_FLAGS = new Set(['-k', '-s', '--kill-after', '--signal'])
const RTK_SUBCOMMANDS = new Set(['proxy', 'run', 'err', 'test', 'summary'])

function splitAssignment(word) {
  const separator = word.indexOf('=')
  return [word.slice(0, separator), word.slice(separator + 1)]
}

function skipFlags(words, valued) {
  while (words.length && words[0].startsWith('-') && words[0] !== '-') {
    const flag = words.shift()
    if (valued.includes(flag)) words.shift()
  }
}

// Peels leading assignments and wrappers off a simple command: `{ env, argv, chdir }`, where chdir is a directory
// `env -C` runs the command in.
export function peel(words) {
  const env = {}
  const rest = [...words]
  let chdir
  for (;;) {
    while (rest.length && ASSIGNMENT.test(rest[0])) { const [name, value] = splitAssignment(rest.shift()); env[name] = value }
    if (!rest.length) break
    const head = rest[0]
    if (WRAPPERS.has(head)) { rest.shift(); skipFlags(rest, WRAPPERS.get(head)); continue }
    if (head === 'env') {
      rest.shift()
      while (rest.length && (rest[0].startsWith('-') || ASSIGNMENT.test(rest[0]))) {
        const word = rest.shift()
        if (ASSIGNMENT.test(word)) { const [name, value] = splitAssignment(word); env[name] = value }
        else if (word === '-C' || word === '--chdir') chdir = rest.shift()
        else if (ENV_VALUED_FLAGS.has(word)) rest.shift()
      }
      continue
    }
    if (head === 'timeout' || head === 'gtimeout') {
      rest.shift()
      while (rest.length && rest[0].startsWith('-')) { if (TIMEOUT_VALUED_FLAGS.has(rest.shift())) rest.shift() }
      rest.shift()
      continue
    }
    if (head === 'rtk') { rest.shift(); if (RTK_SUBCOMMANDS.has(rest[0])) rest.shift(); continue }
    break
  }
  return { env, argv: rest, chdir }
}

const VITEST_BINARY = /(^|\/)vitest(@[^/\s]*)?(\.mjs)?$/
const RUNNER_DIRECTORY_FLAGS = new Set(['-C', '--dir', '--cwd', '--prefix'])
const SCRIPT_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const RUNNER_FILTER_FLAGS = new Set(['--filter', '-F', '-r', '--recursive', '-w', '--workspace', '--workspaces', '-ws'])
const NODE_VALUED_FLAGS = ['--import', '-r', '--require', '--loader', '--env-file', '--env-file-if-exists']

// Whether argv starts vitest, directly or through npx, npm exec, pnpm, yarn, bun or node: null, or `{ args, chdir }`
// with the arguments vitest receives and the directory a runner flag moves it to. A workspace fan-out is left to
// scriptTarget.
export function vitestArgs(argv) {
  if (!argv.length) return null
  const rest = [...argv]
  const runner = basename(rest[0])
  let chdir
  if (runner === 'npx' || runner === 'bunx' || runner === 'pnpx') {
    rest.shift()
    skipFlags(rest, ['-p', '--package'])
  } else if (SCRIPT_RUNNERS.has(runner)) {
    rest.shift()
    while (rest.length && rest[0].startsWith('-')) {
      const flag = rest.shift()
      const [name, inline] = flag.includes('=') ? splitAssignment(flag) : [flag, undefined]
      if (RUNNER_FILTER_FLAGS.has(name)) return null
      if (RUNNER_DIRECTORY_FLAGS.has(name)) chdir = inline ?? rest.shift()
    }
    const executes = ['exec', 'dlx', 'x'].includes(rest[0])
    if (runner === 'npm' && !executes) return null
    if (executes) rest.shift()
    if (rest[0] === '--') rest.shift()
  } else if (runner === 'node' || runner === 'tsx') {
    rest.shift()
    skipFlags(rest, NODE_VALUED_FLAGS)
  }
  if (!rest.length || !VITEST_BINARY.test(rest[0])) return null
  return { args: rest.slice(1), chdir }
}

const CAP_FLAG = /^--(maxWorkers|max-workers)(=|$)|^--poolOptions\.(forks|threads|vmForks|vmThreads)\.(maxForks|maxThreads|singleFork|singleThread)(=|$)|^--no-file-parallelism$|^--no-fileParallelism$|^--fileParallelism(=false)?$/

const SINGLE_FLAG = /^--poolOptions\.\w+\.single(?:Fork|Thread)(=|$)/

// Arguments after a bare `--` are not vitest options. A single-fork or single-thread flag set to false caps nothing.
export function cliCapped(args) {
  const separator = args.indexOf('--')
  const options = separator < 0 ? args : args.slice(0, separator)
  return options.some((arg, index) => CAP_FLAG.test(arg)
    && !(arg === '--fileParallelism' && options[index + 1] !== 'false')
    && !(SINGLE_FLAG.test(arg) && (arg.endsWith('=false') || (!arg.includes('=') && options[index + 1] === 'false'))))
}

// Where vitest takes its config from: `{ root }`, `{ config }` for an explicit --config file, or `{ unknown: true }`.
export function vitestRoot(args, dir) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--') break
    const root = /^--root(?:=(.*))?$/.exec(arg) ?? (arg === '-r' ? [arg, undefined] : null)
    if (root) {
      const value = root[1] ?? args[index + 1]
      if (!value || value.includes('$')) return { unknown: true }
      return { root: resolve(dir, value) }
    }
    const config = /^--config(?:=(.*))?$/.exec(arg) ?? (arg === '-c' ? [arg, undefined] : null)
    if (config) {
      const value = config[1] ?? args[index + 1]
      if (!value || value.includes('$')) return { unknown: true }
      const file = resolve(dir, value)
      return existsSync(file) ? { config: file } : { unknown: true }
    }
  }
  return { root: dir }
}

const EXTENSIONS = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs']
const CONFIG_NAMES = ['vitest.config', 'vite.config'].flatMap(name => EXTENSIONS.map(extension => `${name}.${extension}`))
const WORKSPACE_NAMES = ['vitest.workspace', 'vitest.projects'].flatMap(name => [...EXTENSIONS, 'json'].map(extension => `${name}.${extension}`))
const SERIAL_SETTING = /fileParallelism\s*:\s*false|single(?:Fork|Thread)\s*:\s*true/
const LIMIT_SETTING = /\b(?:maxWorkers|maxForks|maxThreads)\s*:\s*([^,}\n]+)/g

// vitest 3 and 4 search for their config upward from the root and vitest 5 only in the root; crediting a capped
// config above the root can only allow.
function effectiveConfig(root) {
  for (let dir = root; ; dir = dirname(dir)) {
    const found = CONFIG_NAMES.map(name => join(dir, name)).find(file => existsSync(file))
    if (found) return found
    if (dirname(dir) === dir) return undefined
  }
}

// String literals are matched first and kept, so a glob such as '**/*.test.ts' never opens a comment. A line comment
// must follow whitespace, so `//` inside a regular expression literal is left alone.
const COMMENT_OR_STRING = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|(?<!\S)\/\/[^\n]*/g

function withoutComments(text) {
  return text.replace(COMMENT_OR_STRING, match => (/^['"`]/.test(match) ? match : ' '))
}

// A literal number, or a quoted percentage of the cores resolved the way vitest resolves it; NaN for anything else.
function literalLimit(value) {
  const percentage = /^(['"`])\s*(\d+(?:\.\d+)?)\s*%\s*\1$/.exec(value)
  if (!percentage) return Number(value)
  const cores = availableParallelism()
  return Math.max(1, Math.min(cores, Math.round(Number.parseInt(percentage[2], 10) / 100 * cores)))
}

// 'capped', 'over' (a literal limit above the cap, with its value), 'uncapped' or 'unknown'. A computed limit is
// credited as a cap.
function configLimit(file, limit) {
  const text = readText(file)
  if (text === undefined) return { state: 'unknown' }
  const source = withoutComments(text)
  if (SERIAL_SETTING.test(source)) return { state: 'capped', file }
  const values = [...source.matchAll(LIMIT_SETTING)].map(match => literalLimit(match[1].trim()))
  if (!values.length) return { state: 'uncapped', file }
  const literal = values.filter(Number.isFinite)
  const largest = literal.length ? Math.max(...literal) : undefined
  return largest !== undefined && largest > limit ? { state: 'over', file, value: largest } : { state: 'capped', file }
}

export function configCap(target, limit) {
  if (target.unknown) return { state: 'unknown' }
  if (target.config) return configLimit(target.config, limit)
  if (!existsSync(target.root)) return { state: 'unknown' }
  const config = effectiveConfig(target.root)
  const verdict = config ? configLimit(config, limit) : { state: 'uncapped' }
  if (verdict.state !== 'uncapped') return verdict
  for (const name of WORKSPACE_NAMES) {
    const file = join(config ? dirname(config) : target.root, name)
    const found = existsSync(file) ? configLimit(file, limit) : verdict
    if (found.state !== 'uncapped') return found
  }
  return verdict
}

function packageScripts(dir) {
  const manifest = readJson(join(dir, 'package.json'))
  return isObject(manifest) && isObject(manifest.scripts) ? manifest.scripts : undefined
}

// A package-manager script call: `{ dir, name, extra }` for the script and the arguments passed to it, or
// `{ filtered: true }` for a workspace fan-out, or null. npm passes only the arguments after `--`; pnpm, yarn and bun
// pass everything after the script name, less a leading `--`. `bun test` is bun's own runner, not the script.
export function scriptTarget(argv, dir) {
  if (!argv.length || !SCRIPT_RUNNERS.has(basename(argv[0]))) return null
  const runner = basename(argv[0])
  const rest = argv.slice(1)
  let target = dir
  while (rest.length && rest[0].startsWith('-')) {
    const flag = rest.shift()
    const [name, inline] = flag.includes('=') ? splitAssignment(flag) : [flag, undefined]
    if (RUNNER_FILTER_FLAGS.has(name)) return { filtered: true }
    if (RUNNER_DIRECTORY_FLAGS.has(name)) {
      const value = inline ?? rest.shift()
      if (!value || value.includes('$')) return { filtered: true }
      target = resolve(target, value)
    }
  }
  let name
  let after = 1
  if (runner !== 'bun' && ['test', 't', 'tst'].includes(rest[0])) name = 'test'
  else if ((rest[0] === 'run' || rest[0] === 'run-script') && rest[1]) { name = rest[1]; after = 2 }
  else if (runner !== 'npm' && runner !== 'bun' && rest[0] && /^test(:|$)/.test(rest[0])) name = rest[0]
  if (!name) return null
  const separator = rest.indexOf('--')
  if (rest.slice(1, separator < 0 ? undefined : separator).some(word => RUNNER_FILTER_FLAGS.has(word.split('=')[0]))) return { filtered: true }
  if (runner !== 'npm') return { dir: target, name, extra: rest.slice(rest[after] === '--' ? after + 1 : after) }
  return { dir: target, name, extra: separator < 0 ? [] : rest.slice(separator + 1) }
}

function changeDirectory(dir, argv, vars) {
  const target = argv.slice(1).find(word => word !== '--' && !/^-[LPe@]+$/.test(word))
  if (!target || target === '-') return null
  const expanded = target.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (match, name) => (name in vars && !vars[name].includes('$') ? vars[name] : '\0'))
  if (expanded.includes('\0') || expanded.includes('$') || expanded.includes('`')) return null
  const home = expanded.replace(/^~(?=\/|$)/, homedir())
  if (isAbsolute(home)) return home
  return dir === null ? null : resolve(dir, home)
}

function shellCommandString(argv) {
  if (!['bash', 'sh', 'zsh'].includes(basename(argv[0]))) return undefined
  const rest = argv.slice(1)
  let runsString = false
  while (rest.length && rest[0].startsWith('-') && rest[0] !== '--') {
    const flag = rest.shift()
    if (!flag.startsWith('--') && flag.includes('c')) runsString = true
  }
  return runsString ? rest[0] : undefined
}

const LIMIT_VARIABLES = ['VITEST_MAX_WORKERS', 'VITEST_MAX_FORKS', 'VITEST_MAX_THREADS']

// vitest 4 and 5 apply VITEST_MAX_WORKERS after every other setting, fileParallelism: false included, and vitest 3
// applies VITEST_MAX_FORKS and VITEST_MAX_THREADS over its pool options, so one set above the cap undoes a cap on the
// command line or in the config. A value that is not a literal number is left to the other settings.
function limitOverride(variables, limit) {
  for (const variable of LIMIT_VARIABLES) {
    const raw = variables[variable]
    if (typeof raw !== 'string' || /[$`]/.test(raw)) continue
    const value = Number.parseInt(raw, 10)
    if (Number.isFinite(value) && value > limit) return { variable, value }
  }
  return undefined
}

// Every vitest start the command makes: `{ dir, shellDir, capped, words, argv }`, where dir is where vitest starts,
// shellDir the directory the simple command was typed in, words the simple command as typed and argv what is left
// once assignments and wrappers are peeled. A deny needs a start known to be uncapped (`capped: false`); `via` names
// the package-script call a start came through and `override` a limit variable above the cap.
export function analyzeBash(command, cwd, { limit = DEFAULT_MAX_WORKERS, depth = 0, variables = {} } = {}) {
  const hits = []
  const vars = { ...variables }
  const subshells = []
  const pushed = []
  let dir = cwd
  for (const entry of simpleCommands(tokenize(stripHeredocs(command)))) {
    if (entry.group === '(') { subshells.push(dir); continue }
    if (entry.group === ')') { if (subshells.length) dir = subshells.pop(); continue }
    const { words } = entry
    const { env, argv, chdir } = peel(words)
    if (!argv.length) { Object.assign(vars, env); continue }
    if (argv[0] === 'export') {
      for (const word of argv.slice(1)) if (ASSIGNMENT.test(word)) { const [name, value] = splitAssignment(word); vars[name] = value }
      continue
    }
    if (argv[0] === 'cd') { dir = changeDirectory(dir, argv, vars); continue }
    if (argv[0] === 'pushd') { pushed.push(dir); dir = changeDirectory(dir, argv, vars); continue }
    if (argv[0] === 'popd') { dir = pushed.length ? pushed.pop() : null; continue }
    const at = chdir === undefined ? dir : changeDirectory(dir, ['cd', chdir], vars)
    const environment = { ...vars, ...env }
    const inner = shellCommandString(argv)
    if (inner !== undefined) {
      if (at !== null && depth < MAX_DEPTH) hits.push(...analyzeBash(inner, at, { limit, depth: depth + 1, variables: environment }).hits)
      continue
    }
    const vitest = vitestArgs(argv)
    if (vitest) {
      const runDir = at === null || vitest.chdir === undefined ? at : changeDirectory(at, ['cd', vitest.chdir], vars)
      if (runDir === null) { hits.push({ dir: at, shellDir: dir, capped: 'unknown', words, argv }); continue }
      const override = limitOverride(environment, limit)
      if (override) { hits.push({ dir: runDir, shellDir: dir, capped: false, words, argv, override }); continue }
      if (cliCapped(vitest.args)) { hits.push({ dir: runDir, shellDir: dir, capped: 'cli', words, argv }); continue }
      const config = configCap(vitestRoot(vitest.args, runDir), limit)
      const capped = config.state === 'capped' ? 'config' : config.state === 'unknown' ? 'unknown' : false
      hits.push({ dir: runDir, shellDir: dir, capped, words, argv, config: config.file, configValue: config.value })
      continue
    }
    const script = scriptTarget(argv, at ?? '/')
    if (!script) continue
    if (at === null || script.filtered) { hits.push({ dir: at, shellDir: dir, capped: 'unknown', words, argv }); continue }
    const body = packageScripts(script.dir)?.[script.name]
    if (typeof body !== 'string' || depth >= MAX_DEPTH) continue
    const started = analyzeBash([body, ...script.extra].join(' '), script.dir, { limit, depth: depth + 1, variables: environment })
    for (const hit of started.hits) hits.push({ ...hit, via: words.join(' ') })
  }
  return { decision: hits.some(hit => hit.capped === false) ? 'deny' : 'allow', hits }
}

export function guardsDisabled(environment = process.env) {
  return environment.DOWNBEAT_GUARDS?.trim().toLowerCase() === 'off'
}

function projectRoot(cwd) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir
    if (dirname(dir) === dir) return cwd
  }
}

// The plugin default, then `${CLAUDE_CONFIG_DIR:-~/.claude}`, then the project, later winning per setting. A layer
// that cannot be read or sets a value of the wrong type is skipped.
export function guardSettings(cwd, environment = process.env) {
  const settings = { enabled: !guardsDisabled(environment), maxWorkers: DEFAULT_MAX_WORKERS }
  if (!settings.enabled) return settings
  const profileDir = environment.CLAUDE_CONFIG_DIR ?? resolve(environment.HOME ?? '', '.claude')
  for (const layer of [join(PLUGIN_ROOT, CONFIG_FILE), join(profileDir, CONFIG_FILE), join(projectRoot(cwd), '.claude', CONFIG_FILE)]) {
    const vitest = readJson(layer)?.guards?.vitest
    if (!isObject(vitest)) continue
    if (typeof vitest.enabled === 'boolean') settings.enabled = vitest.enabled
    if (Number.isInteger(vitest.maxWorkers) && vitest.maxWorkers >= 1) settings.maxWorkers = vitest.maxWorkers
  }
  return settings
}

const quoted = word => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)

// The vitest start as typed, to run from the directory it was typed in, with the cap added before any bare `--` unless
// the command line already caps it, and with a limit variable assigned on it dropped. A start that came from a
// package script is spelled through npx, because outside the script node_modules/.bin is not on PATH.
export function cappedCommand(hit, limit) {
  const prefix = hit.words.length - hit.argv.length
  const words = hit.words.filter((word, index) => index >= prefix || !LIMIT_VARIABLES.includes(word.split('=')[0]))
  if (hit.via && hit.argv[0] === 'vitest') words.splice(words.length - hit.argv.length, 0, 'npx')
  if (!cliCapped(vitestArgs(hit.argv)?.args ?? [])) {
    const separator = words.indexOf('--')
    words.splice(separator < 0 ? words.length : separator, 0, `--maxWorkers=${limit}`)
  }
  return words.map(quoted).join(' ')
}

export function uncappedReason(hit, limit) {
  if (hit.override) return `${hit.override.variable}=${hit.override.value} overrides any cap on the command line or in the config`
  return hit.configValue !== undefined
    ? `${hit.config} allows ${hit.configValue} workers, above the cap of ${limit}`
    : `no --maxWorkers on the command and no worker limit in ${hit.config ?? 'a vitest config'}`
}

export function denyReason(hit, limit) {
  const cores = availableParallelism()
  const workers = hit.override?.value ?? hit.configValue ?? Math.max(cores - 1, 1)
  const started = hit.via ? `\`${hit.via}\` runs \`${hit.words.join(' ')}\`, which starts` : `\`${hit.words.join(' ')}\` starts`
  return [
    `downbeat guard: ${started} vitest in ${hit.dir} with no worker cap (${uncappedReason(hit, limit)}), so it would start ${workers} workers on this ${cores}-core, ${Math.round(totalmem() / 2 ** 30)} GB machine.`,
    `Run \`cd ${quoted(hit.shellDir ?? hit.dir)} && ${cappedCommand(hit, limit)}\` instead: --maxWorkers works on vitest 3 to 5, while --poolOptions.forks.maxForks works only on vitest 3 and later versions reject it. Pass the cap to vitest itself rather than through \`npm test --\`, and run one suite at a time.`,
    'To turn this guard off, set guards.vitest.enabled to false in an orchestrate-plan.config.json layer, or set DOWNBEAT_GUARDS=off.',
  ].join(' ')
}

function main() {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  if (!isObject(input) || input.tool_name !== 'Bash' || guardsDisabled()) return
  const command = input.tool_input?.command
  if (typeof command !== 'string' || !command.includes('test')) return
  const cwd = typeof input.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : process.cwd()
  // The cap changes only config-based verdicts, so the settings are read only when one of those is in play.
  if (!analyzeBash(command, cwd).hits.some(hit => hit.capped === false || hit.capped === 'config')) return
  const settings = guardSettings(cwd)
  if (!settings.enabled) return
  const hit = analyzeBash(command, cwd, { limit: settings.maxWorkers }).hits.find(candidate => candidate.capped === false)
  if (!hit) return
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: denyReason(hit, settings.maxWorkers) } }))
}

const invokedDirectly = () => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (invokedDirectly()) {
  try { main() } catch { /* a hook failure must never block the command */ }
}
