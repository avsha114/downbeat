// The decision the worker definition hook and /review's SDK tool guard share. It is an accident guard, not a sandbox:
// it denies a Bash, Write or Edit call that would link, write, move or remove anything in the Claude Code install, a
// Claude profile or the plugin install, and lets through what it cannot read unless the call names or runs near one.
//
// Protected hits. Where the shell could reach more than one path from a target word, through a glob, a brace list, a
// link a `cd` went through, the directory a symbolic link is made in or what an earlier command in the call changes,
// every path it could reach is judged, each as written and as the kernel resolves it, and paths compare as a
// case-insensitive volume compares them. A path inside a protected root, or a root a removal, move or recursive change
// takes with what holds it, is refused in every case. rm, rmdir and unlink of a symbolic link without a trailing slash,
// and mv of one, are judged where the link is, not where it points. The variables the shell starts with come from the
// hook's own environment, so `rm -rf "$CLAUDE_CONFIG_DIR"` is judged at the profile that names.
//
// Doubts. The reader does not stop at a construct it does not follow, such as a backslash before a newline, an
// arithmetic command, an array subscript or a heredoc delimiter of anything but letters, digits and `_`: it keeps the
// construct as a part whose value it cannot tell and reads every command around it, so a protected hit anywhere in the
// call is refused. The call is still a doubt when its text holds a `>` or names a target command, as it is when a
// target is one the guard cannot resolve or holds a variable it cannot expand, and when the call outruns its allowance,
// which leaves it judged by the readings found first. Near a protected root it is stricter: git with a subcommand that
// writes (any after -c, --config-env or --exec-path, and a bare stash), an interpreter running a script or npx, npm,
// pnpm and bun, claude by any path or package runner (npx, bunx, pnpx, bun x, pnpm or yarn dlx or exec, npm exec or x)
// with a subcommand that writes unless HOME and CLAUDE_CONFIG_DIR name scratch, downbeat.ts setup or unsetup unless each
// profile it may write lies in scratch, interpreter code in the call (`python3 -c`, `node -e`, a heredoc) that writes,
// removes, moves or links a path or runs a command, a command outside COMMAND_TABLE but for a shell builtin that
// changes no file, a sed script that writes through w, W, s///w or e, and an option of uniq it does not know are doubts
// too. A script an interpreter runs is no doubt where its code, read from the file (up to MAX_SCRIPT_BYTES) or from the
// heredoc the call writes it with, writes, removes, moves or links nothing, runs nothing and loads no module of its own
// directory. A shell script that bash, sh, zsh, dash or ksh runs, that source or `.` reads, or that runs by its path
// with a shell shebang is read as shell code, from the file or from the heredoc the call writes it with, and judged as
// the call's own commands are; one it cannot read, or one an earlier command of the call changes otherwise, is a doubt.
// A doubt is refused only when the reach gate (reachHint) finds a hint that the call names or runs near a protected
// root, in its own text or in the text of a script it runs; the refusal names the hint. Otherwise the call runs, unless
// HOME is unset or not absolute: the guard then cannot tell which profiles to protect, and refuses a call with a path
// it would change or a doubt that counts away from a root too. Paths under /System/Volumes/Data are read as the
// firmlinked paths they are.
//
// Limits. Not judged: targets read from file contents (xargs input, `$(cat list)` values, rsync --files-from); code of
// interpreters other than python3, node, tsx and bun, and Makefile recipes; hard links to a protected file made before
// the call; interpreter code beyond the literals its writes name; a HOME computed at run time; scripts run by path with
// a node or python shebang; the CLI through `xargs claude`, `node …/cli.js` or `npx -c '…'`; and the text of a
// construct the guard does not follow, but for the command substitutions in it. A command named by such a construct is
// judged as changing its operands, never as linking. A cd operand CDPATH could redirect and a variable it cannot tell
// before a protected tail (`"$UNSET"/.local/share/claude`) are doubts only near a root. `cp -R src dst/` is read as BSD
// merges. The commands bash 3.2 may run from a heredoc body in a command substitution are read after the call. ln -sf
// onto a link to a release file is refused as a hit, though ln replaces the link. The reach gate deletes every
// backslash-newline, so a hint on the line after a comment that ends in `\` reads as comment. Decisions near the
// allowance depend on machine load. A package script that sets its own CLAUDE_CONFIG_DIR before downbeat.ts setup is
// refused; other downbeat.ts subcommands are judged as any runner. The reader still reads `{(…)}`, zsh's `=(…)` and an
// array literal whose comment holds `)` or `'` apart from the shell. The claude CLI through a package runner is caught
// only with the runner's subcommand first (not `pnpm -r exec claude`, `yarn claude` or a spec in a variable), and
// downbeat.ts setup only with its script and subcommand typed (not through a variable, `bun run` or `tsx watch`). A
// variable the call exports after the shell that reads it runs is read as exported.
//
// What it models. In a call that may change a path, a target word, a cd operand and a target command's options are
// modelled only in a small subset: literal text, `~/`, `$NAME` and `${NAME}` with a name that starts with a letter
// before a `/` or the end of the word, quotes around a whole word or path segment, globs and comma brace lists in a
// word without `$`, never a brace sequence, cd operands that hold no glob or brace character and that CDPATH cannot
// redirect, judged by their values, and the options TARGET_COMMANDS lists; sort's -o and --output and uniq's second
// operand are destinations. A brace group is never read as a glob. Which operand is a destination, a mode or an
// option's value is read from every argument list the shell may make of the words once it expands them, and a cd
// operand, a word before the command such as a wrapper's option, a shell's options and command string and printf's
// first word are modelled only where the shell passes each as the one word it shows. Every command word, once the
// prefixes the guard reads are peeled, is modelled only as a literal name COMMAND_TABLE lists, with arguments its entry
// accepts, an absolute path to such a name in a system tool directory, or an absolute or ./ path to a program inside
// the directory the call starts in or one it may run in that neither lies in nor holds a protected root; a name the shell
// expands is read as each command it may expand to, and a name a command substitution makes may be any command at all.
// The downbeat exclusive wrapper is modelled as the prefix the guard is given up to `exclusive`, any `--wait <seconds>`
// and `--role <role>` pairs and `--`, followed by the command it runs, which is judged as the command; the prefix may
// also be spelled as a node or tsx the shell finds on PATH, the prefix's own or a node_modules/.bin/tsx, loading only
// tsx, with the script the prefix names, literally or through a variable the call assigns it to. set is modelled with
// options that change how no word is read (-e, -u, -x, -o pipefail and the like), and export, declare, typeset, local,
// readonly and unset with plain names. An assignment to the directory stack and a popd or pushd with no operand are not
// modelled.
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { peel, tokenize } from './vitest-guard.mjs'

const INSTALL = 'Claude Code install'
const PROFILE = 'Claude profile'
const PLUGIN = 'plugin install'
const DEFAULT_PROFILE = '.claude'
const DEFAULT_PROFILE_STATE = '.claude.json'
const PROFILE_PREFIX = '.claude-'
const MAX_LINK_HOPS = 40
const MAX_SHELL_DEPTH = 3
const MAX_NESTING = 32
const MAX_BRACE_ALTERNATIVES = 64
const MAX_VARIABLE_VALUES = 1024
const MAX_GLOB_ENTRIES = 20_000
const MAX_GLOB_DEPTH = 32
const MAX_DIRECTORY_READINGS = 64
const MAX_PHYSICAL_READINGS = 256
const MAX_WALK_STEPS = 20_000
const MAX_COPY_DEPTH = 4
const MAX_PASSES = 4
const MAX_EXCERPT = 60
const MAX_DECISION_STEPS = 400_000
const MAX_DECISION_MS = 2_000
const STEPS_BETWEEN_CLOCK_READINGS = 256
// The reach gate reads the clock less often: most of its steps scan text, which is quick.
const HINT_STEPS_BETWEEN_CLOCK_READINGS = 2048
const CHARACTERS_PER_STEP = 64
const MAX_HINT_TOKENS = 4096
const MAX_HINT_BARE_TOKENS = 8192
const MAX_HINT_BASES = 16
const MAX_HINT_STEPS = 50_000
const MAX_HINT_MS = 500
const MAX_PLACES = 64
const MAX_ENVIRONMENT_VALUE = 4096
const COPY_INSTEAD = 'Copy the file into your scratch directory and work on the copy instead.'

// Why the guard cannot tell the path a word names: a variable it cannot expand, which it lets pass, or any other shape,
// which it refuses.
const VARIABLE = 'variable'
const UNRESOLVABLE = 'unresolvable'

class Refusal extends Error {}
class TooManyEntries extends Error {}
class AllowanceSpent extends Error {}

// What one decision may still spend: its steps, each a filesystem read, a component a path walk or a glob passes, a
// listed name, a recorded change, a copied tree followed back to its source or CHARACTERS_PER_STEP characters a glob
// compares or scans or an expansion reads, and the time by which it must end. Nothing outside the decision can
// interrupt it while it runs, so it ends itself once either runs out, inside a match or an expansion as well. The
// reach gate, which runs after a decision that may have spent its own, has a smaller allowance of its own.
function createAllowance(steps = MAX_DECISION_STEPS, milliseconds = MAX_DECISION_MS, between = STEPS_BETWEEN_CLOCK_READINGS) {
  return { steps, deadline: Date.now() + milliseconds, between, nextClockReading: steps - between }
}

function spend(allowance, steps = 1) {
  allowance.steps -= steps
  if (allowance.steps < 0) throw new AllowanceSpent()
  if (allowance.steps > allowance.nextClockReading) return
  allowance.nextClockReading = allowance.steps - allowance.between
  if (Date.now() > allowance.deadline) throw new AllowanceSpent()
}

const spendOnCharacters = (allowance, characters) => spend(allowance, 1 + Math.floor(characters / CHARACTERS_PER_STEP))

// Thrown where the reader meets a syntax error, after which the shell runs nothing; readShell catches it.
class StoppedReading extends Error {
  constructor(construct) {
    super(construct)
    this.construct = construct
  }
}

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const describeError = error => (error instanceof Error ? error.message : String(error))

/**
 * The reason to deny `tool` with `input`, typed in `cwd`, or undefined to let it run. `loadRoots` returns the install,
 * profile and plugin roots; it and HOME are read only for a call that may change some path. A path the call reaches
 * inside a protected root, or a root the call changes with what holds it, is always refused, and so are a Write or Edit
 * without a readable file_path, a call with path readings while HOME is unset or cannot be listed and, while HOME is
 * unset or not absolute, any doubt but one that counts only near a protected root. A doubt (a
 * construct the guard does not model in a call that may change a path, a target it cannot resolve, a target holding a
 * variable it cannot expand, or a call it cannot judge within MAX_DECISION_STEPS steps and MAX_DECISION_MS
 * milliseconds) is refused only when the reach gate finds a hint that the call names or runs near a protected root;
 * otherwise the call runs. Near a protected root the guard is strict: git with a subcommand that writes, an interpreter
 * running a script whose code may write, interpreter code in the call that writes, a command outside its table, a sed
 * script that writes and shell syntax it does not follow count as doubts even when its text holds no `>` and names no target
 * command, and code whose every write names a string literal is judged by those literals alone. `env` holds the
 * environment the shell starts with (the hook's own), whose variables a target may name; HOME comes from `home`, never
 * from it. `exclusivePrefix` is the downbeat exclusive wrapper's prefix the worker's VITEST line names: a command whose
 * words are its words up to `exclusive`, any `--wait <seconds>` and `--role <role>` pairs, `--` and a command is judged
 * by that command, and so is one that spells the prefix with a node or tsx on PATH, the prefix's own or a
 * node_modules/.bin/tsx, loading only tsx, and its script, literally or through a variable the call assigns.
 */
export function protectedPathDenial({ tool, input, cwd, home, loadRoots, exclusivePrefix, env = {} }) {
  const allowance = createAllowance()
  const wrapper = exclusiveWrapper(exclusivePrefix)
  const roots = lazyRootSets(loadRoots, home)
  // Every reading the analysis finds, so a call that outruns its allowance is still judged by those it found first.
  const sink = []
  let found
  try {
    found = changedReadings(tool, input, cwd, home, allowance, wrapper, environmentOf(env), roots, sink)
    const hit = hitAmong(found.readings, roots, allowance)
    if (hit) return shownText(denialReason(tool, hit))
  } catch (error) {
    if (error instanceof Refusal) return error.message
    if (!(error instanceof AllowanceSpent)) throw error
    try {
      const hit = hitAmong(sink, roots, createAllowance(MAX_HINT_STEPS, MAX_HINT_MS))
      if (hit) return shownText(denialReason(tool, hit))
    } catch (spent) {
      if (spent instanceof Refusal) return spent.message
      if (!(spent instanceof AllowanceSpent)) throw spent
    }
    found = { isSpent: true, readings: [], places: [pathReading(cwd)] }
  }
  const text = tool === 'Bash' ? withoutWrapperPrefix(commandOf(input), wrapper) : ''
  const doubt = doubtOf(found, text)
  if (doubt === undefined) return undefined
  // Without an absolute HOME, a doubt that counts away from a protected root is refused, even behind one that does not.
  const counted = typeof home === 'string' && isAbsolute(home) ? undefined : doubt.isNearRootOnly ? doubtOf({ ...found, strict: undefined, inlineRunner: undefined }, text) : doubt
  if (counted !== undefined) return shownText(homeDoubtReason(tool, home, counted))
  const hint = reachHint({ tool, input, cwd, home, env: environmentOf(env), places: found.places, wrapper, roots, literals: doubt.literals, codeWords: found.codeWords, programWords: found.programWords, scriptTexts: found.scriptTexts, claudeWrites: found.claudeWrites })
  return hint === undefined ? undefined : shownText(doubtReason(tool, doubt, hint))
}

function hitAmong(readings, roots, allowance) {
  const paths = readings.filter(isPath)
  return paths.length ? firstProtectedHit(paths, roots.strict(allowance)) : undefined
}

// The first reason the guard cannot tell what a call reaches: a construct it does not model in a call that may change
// a path, one near a protected root only, a target it cannot resolve, one holding a variable it cannot expand, or an
// allowance spent before the call was judged.
function doubtOf({ isSpent, readings, unmodelled, strict, inlineRunner }, text) {
  if (isSpent) return { kind: 'spent' }
  if (unmodelled !== undefined) return { kind: 'construct', construct: unmodelled }
  if (strict !== undefined) return { kind: 'construct', construct: strict, isNearRootOnly: true }
  const unresolved = readings.find(reading => reading.unresolved === UNRESOLVABLE) ?? readings.find(reading => reading.unresolved === VARIABLE)
  if (unresolved) return { kind: 'unresolved', reading: unresolved }
  const writes = inlineRunner === undefined ? undefined : codeWrites(text)
  return writes && { kind: 'construct', construct: `${inlineRunner.replace(/, whose effects .*$/, '')} with code that writes, removes, moves or links a path or runs a command`, literals: writes.literals, isNearRootOnly: true }
}

function doubtReason(tool, doubt, hint) {
  if (doubt.kind === 'spent') return allowanceSpentReason(tool, hint)
  if (doubt.kind === 'construct') return unmodelledReason(tool, doubt.construct, hint)
  return unresolvableReason(tool, doubt.reading, hint)
}

function homeDoubtReason(tool, home, doubt) {
  const cause = doubt.kind === 'spent'
    ? `reaches more paths than the guard can judge within its limit of ${MAX_DECISION_STEPS} steps and ${MAX_DECISION_MS / 1000} s`
    : doubt.kind === 'construct'
      ? `holds ${doubt.construct}, which the guard does not model`
      : `would change ${doubt.reading.subject}${doubt.reading.unresolved === VARIABLE ? ', which holds a variable the guard cannot expand' : ''}, which it cannot resolve`
  return `downbeat path guard: HOME is ${home ? `not an absolute path (${home})` : 'unset'}, so the guard cannot tell which Claude profiles to protect, and this ${tool} call ${cause}; it refused the call. Run it with HOME set to an absolute path.`
}

// The protected roots as the decision judges paths against them, read once: `strict` refuses the call when HOME is
// unset or cannot be listed; `tolerant`, which the reach gate and the placing of a program use, then leaves HOME's own
// profiles out.
function lazyRootSets(loadRoots, home) {
  let strict
  let tolerant
  let loaded
  const configured = () => (loaded ??= loadRoots())
  return {
    strict: allowance => (strict ??= rootSetWithin(configured(), home, allowance)),
    tolerant: allowance => {
      if (strict !== undefined) return strict
      if (tolerant !== undefined) return tolerant
      try { return (tolerant = strict = rootSetWithin(configured(), home, allowance)) } catch (error) {
        if (!(error instanceof Refusal)) throw error
        return (tolerant = rootSetWithin(configured(), undefined, allowance, false))
      }
    },
  }
}

const NO_ROOTS = { strict: () => [], tolerant: () => undefined }

// The variables the shell starts with: each of `env` whose name a parameter may have, but HOME, which `home` gives,
// IFS, which would change how words split, PWD and OLDPWD, which the call's own directory decides, and the names bash
// and zsh set for each command, such as `_`. A value too long or holding a private-use character is left out, and a
// value's `$`, quotes and braces stay literal.
function environmentOf(env) {
  if (!isObject(env)) return []
  return Object.entries(env).filter(([name, value]) => isVariableName(name) && !IGNORED_ENVIRONMENT.has(name) && !/^(?:BASH|ZSH)_/.test(name) && typeof value === 'string' && value.length <= MAX_ENVIRONMENT_VALUE && !PRIVATE_USE.test(value))
}

const IGNORED_ENVIRONMENT = new Set(['HOME', 'IFS', 'PWD', 'OLDPWD', '_', 'SHLVL', 'RANDOM', 'SRANDOM', 'SECONDS', 'LINENO', 'PPID', 'BASHPID', 'EPOCHSECONDS', 'EPOCHREALTIME', 'DIRSTACK', 'dirstack'])

// A reading is one path the shell could hand a command for a word: `{ path, changesContents, pattern, forms }`, an
// absolute path as typed with its `..` kept, whether the command also changes what a directory there holds, the glob it
// came from, and the paths it is judged at, as written and as the kernel may resolve it. Where the guard cannot tell the
// path it is `{ unresolved, subject }`, with VARIABLE or UNRESOLVABLE as the cause and the words a denial names it by.
// The directories a command may run in are readings too.
const pathReading = (path, changesContents = false, pattern = undefined) => ({ path, changesContents, pattern })
const unresolvedReading = (unresolved, subject) => ({ unresolved, subject })
const isPath = reading => reading.unresolved === undefined

// The readings of a call, the directories it may run in, the first construct it holds that the guard does not model
// when the call may change a path, and the first one that counts only near a protected root.
function changedReadings(tool, input, cwd, home, allowance, wrapper, env, roots, sink) {
  const start = [pathReading(cwd)]
  if (tool === 'Write' || tool === 'Edit') return { readings: [withForms(pathReading(fileTarget(cwd, home, filePathOf(tool, input))), createOverlay(allowance))], places: start }
  if (tool !== 'Bash') return { readings: [], places: start }
  return bashReadings(commandOf(input), cwd, home, allowance, wrapper, env, roots, sink)
}

const commandOf = input => (isObject(input) && typeof input.command === 'string' ? input.command : '')

// A command that holds a construct the reader does not follow is read on past it, so every other part keeps its
// readings; whether its text may change a path decides whether the construct is a doubt, and near a protected root it
// is one whenever its text runs a command other than one that only reads.
function bashReadings(command, cwd, home, allowance, wrapper = undefined, env = [], roots = NO_ROOTS, sink = undefined) {
  const { readings, constructs, strictConstructs, inlineRunners, codeWords, programWords, scriptTexts, claudeWrites, runsTargetCommand, places, stops } = commandReadings(command, cwd, home, allowance, wrapper, env, roots, sink)
  const found = { readings, places, codeWords, programWords, scriptTexts, claudeWrites }
  if (stops.length) {
    const isWriting = mayChangePaths(command)
    return { ...found, unmodelled: isWriting ? stops[0] : undefined, strict: isWriting || runsMoreThanReaders(command) ? stops[0] : undefined }
  }
  const isWriting = runsTargetCommand || mayChangePathsWhenRead(command)
  return { ...found, unmodelled: constructs.length && isWriting ? constructs[0] : undefined, strict: strictConstructs[0], inlineRunner: inlineRunners[0] }
}

function filePathOf(tool, input) {
  const path = isObject(input) ? input.file_path : undefined
  if (typeof path === 'string' && path !== '') return path
  throw new Refusal(`downbeat path guard: this ${tool} call names no file_path it can read, so it was refused.`)
}

// A file_path of `~` or one that starts with `~/` is judged under HOME, whether or not the tool expands it.
function fileTarget(cwd, home, path) {
  if (!LEADING_HOME.test(path)) return absolutePath(cwd, path)
  if (typeof home !== 'string' || !isAbsolute(home)) throw new Refusal(homeRefusal(home))
  return join(home, path.slice(1))
}

const homeRefusal = home => `downbeat path guard: HOME is ${home ? `not an absolute path (${home})` : 'unset'}, so the guard cannot tell which Claude profiles to protect and refused this call.`

/**
 * Every protected root as written and as it resolves, with its kind. HOME adds `$HOME/.claude`, the `$HOME/.claude.json`
 * state file of that default profile and each `$HOME/.claude-*` directory that holds settings.json or projects/.
 * @throws a refusal when HOME is not an absolute path or cannot be listed.
 */
export function protectedRootSet(roots, home) {
  return rootSetWithin(roots, home, createAllowance())
}

function rootSetWithin(roots, home, allowance, withHome = true) {
  const named = [
    ...roots.install.map(path => [INSTALL, path]),
    ...[...roots.profile, ...(withHome ? homeProfiles(home) : [])].map(path => [PROFILE, path]),
    ...roots.plugin.map(path => [PLUGIN, path]),
  ]
  const set = []
  for (const [kind, path] of named) {
    for (const form of readingForms(path, createOverlay(allowance)) ?? [resolve(path)]) if (!set.some(root => root.path === form)) set.push({ kind, path: form })
  }
  return set
}

function homeProfiles(home) {
  if (typeof home !== 'string' || !isAbsolute(home)) throw new Refusal(homeRefusal(home))
  const profiles = homeEntries(home).filter(name => name.startsWith(PROFILE_PREFIX)).sort().map(name => join(home, name)).filter(holdsProfileMarker)
  return [join(home, DEFAULT_PROFILE), join(home, DEFAULT_PROFILE_STATE), ...profiles]
}

function homeEntries(home) {
  try { return readdirSync(home) } catch (error) {
    throw new Refusal(`downbeat path guard: HOME (${home}) cannot be read (${describeError(error)}), so the guard cannot tell which Claude profiles to protect and refused this call.`)
  }
}

const UNREADABLE = Symbol('unreadable')

function statOrUnreadable(path) {
  try { return statSync(path, { throwIfNoEntry: false }) } catch { return UNREADABLE }
}

// A marker the guard cannot inspect counts as present, so an unreadable profile stays protected.
function holdsProfileMarker(directory) {
  const settings = statOrUnreadable(join(directory, 'settings.json'))
  const projects = statOrUnreadable(join(directory, 'projects'))
  return settings !== undefined || projects === UNREADABLE || projects?.isDirectory() === true
}

const realPathOrUndefined = path => {
  try { return withoutDataVolume(realpathSync.native(path)) } catch { return undefined }
}

// macOS reaches /Users, /private, /opt and the other directories /usr/share/firmlinks lists also through
// /System/Volumes/Data, where realpath leaves them: such a path is read as the firmlink's own.
const DATA_VOLUME = '/System/Volumes/Data'
let firmlinks
function withoutDataVolume(path) {
  if (!path.startsWith(`${DATA_VOLUME}/`)) return path
  if (firmlinks === undefined) {
    try {
      firmlinks = readFileSync('/usr/share/firmlinks', 'utf8').split('\n').map(line => line.split('\t')[0]).filter(entry => entry.startsWith('/'))
    } catch {
      firmlinks = []
    }
  }
  const rest = path.slice(DATA_VOLUME.length)
  return firmlinks.some(entry => isWithin(rest, entry)) ? rest : path
}

const linkTargetOrUndefined = path => {
  try { return readlinkSync(path) } catch { return undefined }
}

const readdirOrUndefined = directory => {
  try { return readdirSync(directory) } catch { return undefined }
}

const isWithin = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)

// Paths compared as a case-insensitive volume such as APFS compares them, wherever they lie: a name typed in another
// case reaches the same entry there, so the guard never tells two spellings apart.
const folded = path => path.normalize('NFC').toLowerCase()
const isWithinFolded = (path, root) => isWithin(folded(path), folded(root))

const isDirectory = path => {
  const stats = statOrUnreadable(path)
  return stats !== UNREADABLE && stats?.isDirectory() === true
}

const isSymbolicLink = path => {
  try { return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true } catch { return false }
}

const entryExists = path => {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined } catch { return false }
}

// What the commands of one call may change for the commands after them, indexed by path: `changedAt` holds each path a
// command may have made, removed or replaced, or only written inside when `isContentsOnly`, `changedBelow` and
// `createdIn` the directories above such a path and the name on the way to it, `linksAt` the text of each symbolic link
// a command may have made, and `copiesAt` the source of each tree a copy or move that keeps links may have made. Every
// entry names the command that made it, `by`; `current` is the command being judged, which never weighs its own
// changes. `disk` remembers what the call has read, since nothing the guard judges runs before it decides, and
// `allowance` is what the decision may still spend.
function createOverlay(allowance) {
  return { keys: new Set(), recorders: new Set(), changedAt: new Map(), changedBelow: new Map(), createdIn: new Map(), linksAt: new Map(), copiesAt: new Map(), disk: new Map(), current: undefined, commands: 0, allowance }
}

const overlaySize = overlay => overlay.keys.size

const isVisible = (entry, overlay) => entry.by !== overlay.current

const hasVisibleRecorder = (recorders, overlay) => recorders !== undefined && (recorders.size > 1 || (recorders.size === 1 && !recorders.has(overlay.current)))

const hasVisibleChanges = overlay => hasVisibleRecorder(overlay.recorders, overlay)

function remembered(overlay, kind, path, read) {
  spend(overlay.allowance)
  const key = `${kind}\0${path}`
  if (!overlay.disk.has(key)) overlay.disk.set(key, read(path))
  return overlay.disk.get(key)
}

const entriesAt = (index, key) => index.get(key) ?? index.set(key, []).get(key)
const recordersAt = (index, key) => index.get(key) ?? index.set(key, new Set()).get(key)

function selfAndAncestors(path) {
  const places = [path]
  while (dirname(places.at(-1)) !== places.at(-1)) places.push(dirname(places.at(-1)))
  return places
}

function beginCommand(overlay) {
  overlay.current = overlay.commands++
}

// Whether `key` names an entry the overlay has not recorded yet, which it then counts as recorded.
function isNewEntry(key, overlay) {
  if (overlay.keys.has(key)) return false
  overlay.keys.add(key)
  overlay.recorders.add(overlay.current)
  return true
}

function recordChanged(path, overlay, isContentsOnly = false) {
  spend(overlay.allowance)
  if (!isNewEntry(`changed\0${overlay.current}\0${isContentsOnly}\0${path}`, overlay)) return
  entriesAt(overlay.changedAt, path).push({ by: overlay.current, isContentsOnly })
  for (let child = path, parent = dirname(path); parent !== child; child = parent, parent = dirname(parent)) {
    recordersAt(overlay.changedBelow, parent).add(overlay.current)
    recordersAt(overlay.createdIn.get(parent) ?? overlay.createdIn.set(parent, new Map()).get(parent), basename(child)).add(overlay.current)
  }
}

// A directory a command does not remove stays a directory, whatever the command writes inside it.
function recordChange(reading, overlay, isRemoved) {
  if (!isPath(reading) || (!isRemoved && directoryState(reading.path, overlay) === YES)) return
  for (const form of reading.forms) recordChanged(form, overlay)
}

function recordLink(location, text, overlay) {
  for (const form of entryLocations(location, overlay)) {
    if (isNewEntry(`link\0${overlay.current}\0${form}\0${text}`, overlay)) entriesAt(overlay.linksAt, form).push({ by: overlay.current, text })
    recordChanged(form, overlay)
  }
}

// A copy onto a directory that is there merges into it.
function recordCopy(location, source, overlay) {
  const isContentsOnly = directoryState(location, overlay) === YES
  for (const form of entryLocations(location, overlay)) {
    if (isNewEntry(`copy\0${overlay.current}\0${form}\0${source}`, overlay)) entriesAt(overlay.copiesAt, form).push({ by: overlay.current, source })
    recordChanged(form, overlay, isContentsOnly)
  }
}

// A command makes an entry at its path as written and in each directory the kernel may reach for its parent.
function entryLocations(path, overlay) {
  const parents = physicalPaths(dirname(path), overlay) ?? []
  return [...new Set([resolve(path), ...parents.map(parent => appendPath(parent, basename(path)))])]
}

const rebasedPath = (path, from, to) => (path === from ? to : appendPath(to, path.slice(appendPath(from, '').length)))

// The places a copied or moved tree at `path` came from, the sources of copies of copies among them.
function copyOrigins(path, overlay, depth = 0) {
  if (depth >= MAX_COPY_DEPTH || !overlay.copiesAt.size) return []
  const origins = []
  for (const place of selfAndAncestors(path)) {
    for (const copy of overlay.copiesAt.get(place) ?? []) {
      if (!isVisible(copy, overlay)) continue
      spend(overlay.allowance)
      const origin = rebasedPath(path, place, copy.source)
      origins.push(origin, ...copyOrigins(origin, overlay, depth + 1))
    }
  }
  return origins
}

function isChangedAt(path, overlay) {
  if (!overlay.changedAt.size) return false
  return selfAndAncestors(path).some(place => (overlay.changedAt.get(place) ?? []).some(entry => isVisible(entry, overlay) && !(entry.isContentsOnly && place === path)))
}

const hasChangeBelow = (path, overlay) => hasVisibleRecorder(overlay.changedBelow.get(path), overlay)

// The names an earlier command may have made directly inside any of `directories`, which a glob there may match.
function createdNamesIn(directories, overlay) {
  const names = new Set()
  for (const directory of directories) {
    for (const [name, recorders] of overlay.createdIn.get(directory) ?? []) if (hasVisibleRecorder(recorders, overlay)) names.add(name)
  }
  return names
}

function readingForms(path, overlay) {
  const physical = physicalPaths(path, overlay)
  return physical && [...new Set([resolve(path), ...physical])]
}

function withForms(reading, overlay) {
  if (!isPath(reading)) return reading
  const forms = readingForms(reading.path, overlay)
  return forms ? { ...reading, forms } : unresolvedReading(UNRESOLVABLE, `whatever \`${reading.path}\` reaches, which resolves more than ${MAX_PHYSICAL_READINGS} ways`)
}

const withEachForms = (readings, overlay) => readings.map(reading => withForms(reading, overlay))

// Every path the kernel may reach for the absolute `path`, component by component, so a link is followed before a
// later `..` applies to it and a link that points at something not there yet is followed as a write through it would
// be. A name that exists is spelled as the filesystem spells it, so a path typed in another case on a case-insensitive
// volume is judged at the entry it reaches. Undefined when the paths pass MAX_PHYSICAL_READINGS.
function physicalPaths(path, overlay) {
  if (!hasVisibleChanges(overlay)) {
    const real = remembered(overlay, 'real', path, realPathOrUndefined)
    if (real !== undefined) return [real]
  }
  const reached = new Set()
  const pending = [{ at: sep, names: path.split(sep).filter(Boolean), hops: 0 }]
  for (let steps = 0; pending.length; steps++) {
    if (steps > MAX_WALK_STEPS || pending.length + reached.size > MAX_PHYSICAL_READINGS) return undefined
    spend(overlay.allowance)
    const { at, names, hops } = pending.pop()
    const [name, ...rest] = names
    if (name === undefined) reached.add(at)
    else if (name === '.') pending.push({ at, names: rest, hops })
    else if (name === '..') pending.push({ at: dirname(at), names: rest, hops })
    else pending.push(...walkSteps(join(at, name), rest, hops, overlay))
  }
  return [...reached]
}

// How the walk goes on from `entry`: through each link that is or may be there, and past it as a plain name when it is
// no link now or an earlier command may have replaced it. Past the hop limit a link is taken as a plain name.
function walkSteps(entry, rest, hops, overlay) {
  const diskLink = remembered(overlay, 'link', entry, linkTargetOrUndefined)
  const texts = hops < MAX_LINK_HOPS ? linkTextsAt(entry, diskLink, overlay) : []
  const steps = texts.map(text => ({ at: isAbsolute(text) ? sep : dirname(entry), names: [...text.split(sep).filter(Boolean), ...rest], hops: hops + 1 }))
  if (diskLink === undefined || hops >= MAX_LINK_HOPS || isChangedAt(entry, overlay)) steps.push({ at: diskLink === undefined ? remembered(overlay, 'real', entry, realPathOrUndefined) ?? entry : entry, names: rest, hops })
  return steps
}

// The text of every link that is or may be at `entry`: the one there now, each an earlier command may have made there
// and each a copied or moved tree holds there, which is the link at the same place in its source.
function linkTextsAt(entry, diskLink, overlay) {
  const texts = new Set(diskLink === undefined ? [] : [diskLink])
  const origins = copyOrigins(entry, overlay)
  for (const origin of origins) {
    const copied = remembered(overlay, 'link', origin, linkTargetOrUndefined)
    if (copied !== undefined) texts.add(copied)
  }
  for (const place of [entry, ...origins]) for (const link of overlay.linksAt.get(place) ?? []) if (isVisible(link, overlay)) texts.add(link.text)
  return [...texts]
}

const YES = 'yes'
const NO = 'no'
const MAYBE = 'maybe'

// Whether `path` is a directory when the command runs: MAYBE when an earlier command may have made, removed or replaced
// it or a directory above it, when it resolves to a directory one way and not another, or when an earlier command may
// have made something inside it where nothing is now.
function directoryState(path, overlay) {
  const physical = physicalPaths(path, overlay)
  if (physical === undefined) return MAYBE
  const forms = [resolve(path), ...physical]
  if (forms.some(form => isChangedAt(form, overlay))) return MAYBE
  const directories = physical.filter(form => remembered(overlay, 'directory', form, isDirectory)).length
  if (directories && directories === physical.length) return YES
  if (directories) return MAYBE
  return forms.some(form => hasChangeBelow(form, overlay)) ? MAYBE : NO
}

const INSIDE = 'inside'
const HOLDING = 'holding'

// A denial names the widest root that holds the path, such as the versions directory rather than one release in it.
function widestHolding(path, roots) {
  const holding = roots.filter(root => isWithinFolded(path, root.path))
  return holding.length ? holding.reduce((widest, root) => (root.path.length < widest.path.length ? root : widest)) : undefined
}

function firstProtectedHit(readings, roots) {
  for (const reading of readings) {
    const hit = protectedHit(reading, roots)
    if (hit) return hit
  }
  return undefined
}

// A call that changes what a path holds, such as a removal, a move or a recursive mode change, also changes every root
// inside it.
function protectedHit({ path, changesContents, pattern, forms }, roots) {
  for (const form of forms) {
    const root = widestHolding(form, roots)
    if (root) return { relation: INSIDE, path, pattern, form, root }
  }
  if (!changesContents) return undefined
  for (const form of forms) {
    const root = roots.find(candidate => isWithinFolded(candidate.path, form))
    if (root) return { relation: HOLDING, path, pattern, form, root }
  }
  return undefined
}

function denialReason(tool, { relation, path, pattern, form, root }) {
  const notes = [...(pattern ? [`which ${pattern} matches`] : []), ...(form === path ? [] : [`which resolves to ${form}`])]
  const subject = notes.length ? `${path}, ${notes.join(' and ')},` : path
  const reach = relation === HOLDING ? 'and with it' : 'inside'
  return `downbeat path guard: this ${tool} call would link, write, move or remove ${subject} ${reach} the ${root.kind} at ${root.path}, which workers never change. ${COPY_INSTEAD} Do not retry this call.`
}

// Each refusal of a doubt names the hint the reach gate found, so a worker knows what to change.
function unresolvableReason(tool, { unresolved, subject }, hint) {
  const cause = unresolved === VARIABLE ? ', which holds a variable the guard cannot expand' : ''
  return `downbeat path guard: this ${tool} call would link, write, move or remove ${subject}${cause}, and it names ${hint}, so the guard cannot tell whether that reaches the ${INSTALL}, a ${PROFILE} or the ${PLUGIN}, and refused it. Write the path out literally, or copy the file into your scratch directory and work on the copy instead. Do not retry this call unchanged.`
}

function unmodelledReason(tool, construct, hint) {
  return `downbeat path guard: this ${tool} call would link, write, move or remove the paths it names while it holds ${construct}, which the guard does not model, and it names ${hint}, so the guard cannot tell whether that reaches the ${INSTALL}, a ${PROFILE} or the ${PLUGIN}, and refused it. Write the call without that construct or without naming that path, or copy the file into your scratch directory and work on the copy instead. Do not retry this call unchanged.`
}

function allowanceSpentReason(tool, hint) {
  return `downbeat path guard: this ${tool} call reaches more paths than the guard can judge within its limit of ${MAX_DECISION_STEPS} steps and ${MAX_DECISION_MS / 1000} s, and it names ${hint}, so the guard cannot tell whether it reaches the ${INSTALL}, a ${PROFILE} or the ${PLUGIN}, and refused it. Split it into calls that each name fewer paths, such as narrower globs, or copy the file into your scratch directory and work on the copy instead. Do not retry this call unchanged.`
}

const excerpt = text => (text.length > MAX_EXCERPT ? `${text.slice(0, MAX_EXCERPT - 1)}…` : text)

/**
 * The absolute paths `command`, typed in `cwd`, could change, each normalised as written, with every glob match and
 * every directory a `cd` may have entered, read from every command in it. A word the guard cannot resolve is left out,
 * and so is the text of a construct the reader does not follow.
 * @throws once finding them takes more than one decision's steps or time.
 */
export function bashChangedPaths(command, cwd, home) {
  return bashReadings(command, cwd, home, createAllowance()).readings.filter(isPath).map(reading => resolve(reading.path))
}

/**
 * The reach gate: a short description of the first hint that a call names or runs near a protected root, or undefined
 * when it holds none. It reads the call's text with each backslash-newline deleted, the exact exclusive wrapper prefix
 * taken out where a command starts with it and the wrapper's own words taken out wherever they stand in a row (the
 * command the wrapper runs is still read), and the path of each program the call runs taken out where it stands as a
 * command word, unless it lies in a profile or the plugin or names a lookup tool. A claude CLI subcommand that writes
 * the profile or the install (install, update, mcp add, plugin install, config set and the like), run with a HOME or a
 * CLAUDE_CONFIG_DIR that is not a directory apart from every root, is the first hint. Quoting counts only where it keeps the shell from expanding: a `$` or `~` in single quotes or a
 * quoted heredoc's body is literal unless the call runs shell code (a shell, eval, xargs, ssh, find -exec, system() and
 * the like), and a `~` expands only where a word or an assignment's value starts with it. It reads the call's shape too:
 * its heredoc bodies and comments, its if, loop, case, function, group and subshell segments, and its command and
 * process substitutions. It expands what the analysis would: `~`, `~user`, each parameter to every value the environment
 * the shell starts with and an assignment earlier in the text give it (an assignment the shell runs whenever the
 * segment it stands in runs, outside a list that tests first or a `||`, replaces the environment's value until that
 * segment ends; a name neither the environment nor the call sets is empty or a value it cannot tell, since the shell may
 * set it from a profile; one a `for`, `read`, a brace-list declaration, unset or the shell sets stays unknown; and
 * `$(mktemp …)` is a new entry in TMPDIR or in the directory its -p or template names), `${NAME:-word}` to both, and
 * brace lists, a list too long to expand split at its commas; and it reads each word against the directories a literal
 * cd before it leads to, where a cd in a loop that only climbs reaches every directory above, and a command word the
 * shell expands, such as $(printf c)d, leaves a directory it cannot tell. It finds, in turn: a cd into HOME while HOME
 * holds a protected root; OLDPWD where the directories before the last cd lie near a protected root, or cannot be told;
 * an installer the shell runs (claude.ai/install.sh, a global npm, pnpm, yarn or bun install of @anthropic-ai/claude-code,
 * a brew verb on claude-code), outside comments, quotes and data heredoc bodies; a zsh `=name` word or, at a command's start, a `which`, `command -v`, `type`, `whence` or
 * `where` lookup whose command, in any PATH directory that holds it, lies at, inside or above a protected root; HOME
 * read with an operator; CLAUDE_CODE_EXECPATH, which the hook's environment does not carry; a parameter, or an
 * environment variable interpreter code reads, whose value lies at, inside or above a protected root; and a word (split
 * at blanks, operators and quotes, after an `=` that names a variable or an option, and at `:`, with a word zsh groups
 * with parentheses read as the glob it may match) that lies at or inside a protected root, holds one at depth 2 or more
 * (a glob through a variable at any depth), resolves through a link, or through its longest part that exists, to
 * either, is a directory at depth 3 or more holding a symbolic link into one within two levels, or names an entry of
 * HOME named as a profile is, such as ~/.claude.bak; whose part before what the gate cannot expand does; whose part
 * after it, or the word itself in a directory the gate cannot tell, names `.claude`, `.claude.json`, `.claude-*`, a
 * profile-like name such as `.claude2`, or a glob of them in any case; or a `~name` with no home of that name, which
 * zsh may have named anything. A word is passed over where isReadOnlyUse finds it an operand of a reader whose output
 * reaches only the terminal, /dev/null or another reader, and so is the value of a standalone assignment whose every use
 * is such an operand (isQuietAssignment), and an awk `~` match. Interpreter code that reads HOME through Path.home(),
 * expanduser, homedir(), Dir.home, $ENV{HOME}, os.UserHomeDir and the like has its words read against HOME too, and a
 * `{…}` interpolation of such a read before a path is read as that path in HOME. A glob at / is read as every top
 * directory it matches, which holds each root at some depth. A call with more words than MAX_HINT_TOKENS path-like and
 * MAX_HINT_BARE_TOKENS others counts as a hint. After the call's own text come the scripts it runs whose code the
 * analysis read (a shell script on disk or from a heredoc, an npm script, rg's --pre program, a program an earlier
 * command writes, as the text the call writes it with) and, where the call runs shell code, the file a `$(cat FILE)` or
 * `$(<FILE)` names. Last comes a directory the call may run in that
 * lies at, inside or above a protected root, or whose path names a profile-like name. Paths compare as a
 * case-insensitive volume compares them. It spends an allowance of its own, reading the clock every
 * HINT_STEPS_BETWEEN_CLOCK_READINGS steps and charging a text it reads again one step a pass, and a gate that runs out
 * of it counts as a hint.
 */
function reachHint({ tool, input, cwd, home, env, places, wrapper, roots, literals, codeWords, programWords, scriptTexts = [], claudeWrites = [] }) {
  const allowance = createAllowance(MAX_HINT_STEPS, MAX_HINT_MS, HINT_STEPS_BETWEEN_CLOCK_READINGS)
  try {
    const gate = { home: typeof home === 'string' && isAbsolute(home) ? home : undefined, env: new Map(env), roots: roots.tolerant(allowance), overlay: createOverlay(allowance), seen: new Map(), scanned: 0, scannedTexts: new Set(), wrapper }
    const fallback = uniqueReadings([pathReading(cwd), ...(places ?? [])]).filter(isPath).slice(0, MAX_HINT_BASES).map(place => place.path)
    if (tool === 'Write' || tool === 'Edit') return wordHint(filePathOf(tool, input), 0, gateScope('', cwd, fallback, gate), gate) ?? placeHint(fallback, gate)
    if (tool !== 'Bash') return undefined
    if (claudeWrites.length) return claudeWrites[0]
    const text = gateText(commandOf(input), wrapper, codeWords, programWords, gate)
    const scope = gateScope(text, cwd, fallback, gate)
    const own = literals !== undefined ? literalsHint(literals, scope, gate) : textHint(text, scope, gate) ?? wordsHint(text, scope, gate) ?? placeHint([...fallback, ...scope.directories], gate)
    return own ?? scriptsHint([...scriptTexts, ...substitutedFileTexts(scope, gate)], cwd, fallback, gate)
  } catch (error) {
    if (error instanceof AllowanceSpent) return `more paths than the guard could check for a protected root within ${MAX_HINT_STEPS} steps and ${MAX_HINT_MS} ms`
    throw error
  }
}

// A pass over `text`: its characters the first time, a step on each pass after, since a regular expression pass over
// text the gate has read once is quick next to the reads and walks the allowance bounds.
function scanned(gate, text) {
  const first = !gate.scannedTexts.has(text)
  if (first) gate.scannedTexts.add(text)
  spendOnCharacters(gate.overlay.allowance, first ? text.length : 0)
}

// The scripts the call runs whose code the analysis read and found may write: a shell script judged as a command string,
// or interpreter code that writes, read as the call's text is, or by the literals its every write names.
function scriptsHint(scriptTexts, cwd, fallback, gate) {
  for (const { text: written, literals } of scriptTexts) {
    const text = written.replace(HOME_PASSED_ON, '$1')
    const scope = gateScope(text, cwd, fallback, gate)
    const hint = literals !== undefined ? literalsHint(literals, scope, gate) : textHint(text, scope, gate) ?? wordsHint(text, scope, gate)
    if (hint !== undefined) return `${hint}, in a script the call runs`
  }
  return undefined
}

// A file's text a call that runs shell code substitutes, as in bash -c "$(cat FILE)", runs as a script: the text of each
// such literal file the gate can read.
const FILE_SUBSTITUTION = /\$\([ \t]*(?:cat[ \t]+|<[ \t]*)(["']?)([^\s"'`;&|()<>$]+)\1[ \t]*\)/g
function substitutedFileTexts(scope, gate) {
  if (!scope.runsShell) return []
  const texts = []
  for (const match of scope.text.matchAll(FILE_SUBSTITUTION)) {
    for (const path of placedPaths(match[2], match.index, scope).slice(0, MAX_HINT_BASES)) {
      const text = scriptText(path, gate.overlay.allowance)
      if (text !== undefined) texts.push({ text })
    }
  }
  return texts
}

// `HOME="$HOME"`, which passes HOME on to a command such as env -i, names no path of its own.
const HOME_PASSED_ON = /(^|[\s;&|(])HOME=(["']?)(?:\$HOME|\$\{HOME\}|~)\2(?=[\s;&|)]|$)/g

/**
 * The text the gate reads, without the wrapper's prefix rows, the modules an interpreter loads and each program the
 * call runs from outside a profile and the plugin where it stands as a command's word (after the assignments and the
 * words that lead into a command), so the same path as another command's operand is still read.
 */
function gateText(command, wrapper, codeWords, programWords, gate) {
  let text = withoutWrapperPrefix(command, wrapper).replaceAll(LINE_CONTINUATION, '').replace(HOME_PASSED_ON, '$1')
  scanned(gate, text)
  if (wrapper !== undefined) text = text.replace(wrapper.words, ' ')
  for (const word of codeWords ?? []) {
    if (word === '') continue
    scanned(gate, text)
    text = text.replace(new RegExp(`(^|[\\s'"=:;&|()<>])${escapedPattern(word)}(?=$|[\\s'"\`;&|()<>])`, 'g'), '$1')
  }
  // A lookup of a command on PATH, such as /usr/bin/which, stays: the gate reads what it looks up.
  for (const word of [...(programWords ?? [])].filter(program => !liesInProfileOrPlugin(program, gate) && !/^(?:which|where|whereis|type|whence|command)$/.test(basename(program)))) {
    if (word === '') continue
    scanned(gate, text)
    text = text.replace(new RegExp(String.raw`(${COMMAND_START}(?:[ \t]*(?:${LEADING_COMMAND_WORD})[ \t]+)*[ \t]*)(["']?)${escapedPattern(word)}\2(?=$|[\s;&|()<>])`, 'g'), '$1')
  }
  return text
}

// Where a command starts in the text, and the assignments and words that may stand before its command word.
const COMMAND_START = String.raw`(?:^|[;&|(){}\n\x60]|\$\(|\b(?:then|do|else|elif|if|while|until|time|!)[ \t])`
const LEADING_COMMAND_WORD = String.raw`[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|()<>'"]*)|env|command|exec|nohup|nice|builtin|noglob|-[A-Za-z]+`

// Running a program in the install changes nothing the guard protects; running one a profile or the plugin holds may.
function liesInProfileOrPlugin(word, gate) {
  if (!isAbsolute(word)) return false
  spend(gate.overlay.allowance)
  const forms = [word, realPathOrUndefined(word) ?? word]
  return gate.roots.some(root => root.kind !== INSTALL && forms.some(form => isWithinFolded(form, root.path)))
}

// A part of a value the gate cannot tell, such as a command substitution's output.
const UNKNOWN_PART = '\0'
const MAX_HINT_VALUES = 16
const MAX_VALUE_NESTING = 4
const MAX_GATE_VALUE = 4096

const ASSIGNMENT_WORD = /(^|[\s;&|(){}`'"])((?:export|local|declare|typeset|readonly)(?:[ \t]+[-+][A-Za-z]+)*[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=/g
const STANDALONE_AFTER = /^(?:[ \t]+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|()<>]*))*[ \t]*(?:$|[;&|)}\n])/
// A command in an `&&` list before an assignment that is there to test, so that the assignment holds only within it.
const TESTING_LIST = /(?:^|[\s;&|(!])(?:\[\[?|test|!|grep|command|which|type|false)(?=[ \t]|$)/
// A command that runs a string as shell code, which expands what a single quote or a quoted heredoc keeps literal.
const SHELL_STRING_RUNNER = /(?:^|[\s;&|(`'"=/])(?:ba|z|da|k|c|tc|fi)?sh(?=[\s'"]|$)|(?:^|[\s;&|(`'"])(?:eval|xargs|ssh|su|sudo|doas|watch|parallel|script|trap|source|\.|-exec|-execdir|-ok)(?=[\s'"]|$)/
// A keyword in the assignment's own list that makes it part of a test or a loop's head.
const CONDITIONAL_LIST = /(?:^|[\s;&|(){}])(?:if|elif|while|until|for|select|case)(?=[\s;&|(){}]|$)/
const LIST_SEPARATOR = /[;\n]|(?<![&>|])&(?![&>])|(?<!\|)\|(?!\|)/g
const UNKNOWN_SETTER = /(?:^|[\s;&|(){}])(?:(?:for|select)[ \t]+([A-Za-z_][A-Za-z0-9_]*)|(?:read|getopts|mapfile|readarray)(?:[ \t]+-[A-Za-z]+(?:[ \t]+(?!-)[^\s;&|]+)?)*((?:[ \t]+[A-Za-z_][A-Za-z0-9_]*)+)|printf[ \t]+-v[ \t]+([A-Za-z_][A-Za-z0-9_]*))/g
const DECLARING_COMMAND = /(?:^|[\s;&|(){}])(unset|export|declare|typeset|local|readonly)((?:[ \t]+[^\s;&|()<>]+)*)/g
const MKTEMP_VALUE = /^["']?(?:\$\(|`)\s*(?:command\s+)?(?:\/usr\/bin\/)?mktemp(?=[\s)`])/
// Names bash and zsh set themselves, whose value the guard cannot tell.
const SHELL_SET_NAMES = new Set(['PWD', 'OLDPWD', 'IFS', 'RANDOM', 'SRANDOM', 'SECONDS', 'LINENO', 'PPID', 'BASHPID', 'SHLVL', '_', 'UID', 'EUID', 'HOSTNAME', 'OSTYPE', 'MACHTYPE', 'HOSTTYPE', 'PIPESTATUS', 'pipestatus', 'status', 'REPLY', 'OPTARG', 'OPTIND', 'COLUMNS', 'LINES', 'EPOCHSECONDS', 'EPOCHREALTIME', 'argv', 'CDPATH', 'cdpath', 'DIRSTACK', 'dirstack'])
const isShellSetName = name => SHELL_SET_NAMES.has(name) || /^(?:BASH|ZSH)_/.test(name)
// Code that reads HOME: Python, Node, Bun, Deno, Ruby, Perl, awk and Go spellings, and the `~` a glob or expand_path
// takes.
const HOME_API = new RegExp([
  String.raw`\bPath\.home\(\)|\bhomedir\(\)|\bexpanduser\(|\bos\.environ(?:\.get\(|\s*\[)\s*['"]HOME['"]|\bos\.getenv\(\s*['"]HOME['"]`,
  String.raw`\b(?:process|Bun)\.env(?:\.HOME\b|\[\s*['"\x60]HOME['"\x60])|\bDeno\.env\.get\(\s*['"\x60]HOME|\bimport\.meta\.env\.HOME\b`,
  String.raw`\$ENV\{\s*['"]?HOME['"]?\s*\}|\bENV\s*(?:\[\s*['"]HOME['"]|\.fetch\(\s*['"]HOME)|\bENVIRON\s*\[\s*"HOME"|\bDir\.home\b|\bFile\.expand_path\(|\bglob\(\s*['"]~`,
  String.raw`\buserInfo\(\s*\)\.homedir\b|\bpw_dir\b|\bgetpwuid\b|\bUserHomeDir\(|\bhome_dir\(|\bgetenv\(\s*['"]HOME['"]`,
].join('|'))

/**
 * What the gate knows of the shell's state along the text: each assignment and where it stands, the names whose values
 * it cannot tell, and `events`, the directories a cd leaves the shell in from each place on (undefined once one is not
 * known), with a subshell's or a command substitution's cd undone at its `)`.
 */
function gateScope(text, cwd, fallback, gate) {
  const scope = { text, fallback, gate, assignments: new Map(), unknownNames: new Set(), events: [{ at: 0, state: [cwd] }], directories: [], homeApi: false }
  scanned(gate, text)
  scope.homeApi = HOME_API.test(text.replaceAll("\\", ""))
  scope.structure = shellStructure(text, gate)
  // A shell, eval, xargs and the like count where the shell reads them as a command, outside quotes and heredoc bodies
  // or in a command substitution; code that runs a command counts wherever it stands.
  scope.runsShell = [scope.structure.masked, ...scope.structure.quotedSubstitutionTexts].some(each => SHELL_STRING_RUNNER.test(each)) || CODE_RUNS.test(text) || /\bsystem\s*\(|\bdo shell script\b|\bqx\s*[{(/|'"]|%x\s*[{(\[]/.test(text)
  scope.reusesWords = REUSED_WORDS.test(text) || /(?:^|[\s;&|(){}])exec(?=[ \t]*(?:\d*[<>]|$|[;&|\n]))/m.test(scope.structure.masked)
  scope.isLiteral = at => !scope.runsShell && scope.structure.isLiteral(at)
  for (const match of text.matchAll(ASSIGNMENT_WORD)) noteGateAssignment(scope, match)
  for (const assignment of [...scope.assignments.values()].flat()) assignment.until = Math.min(assignment.until, assignment.segment?.end ?? Infinity)
  scanned(gate, text)
  for (const [, loop, read, printed] of text.matchAll(UNKNOWN_SETTER)) for (const name of (loop ?? read ?? printed).trim().split(/\s+/)) scope.unknownNames.add(name)
  for (const [, command, operands] of text.matchAll(DECLARING_COMMAND)) {
    for (const word of operands.trim().split(/\s+/)) {
      if (word.startsWith('-') || (command !== 'unset' && !word.includes('{'))) continue
      for (const part of word.replace(/[{}'"]/g, '').split(',')) if (/^[A-Za-z_]\w*/.test(part)) scope.unknownNames.add(/^[A-Za-z_]\w*/.exec(part)[0])
    }
  }
  noteDirectoryChanges(scope, cwd)
  return scope
}

/**
 * One assignment as the gate reads it. It is definite, replacing what the shell started with, when it stands as a
 * command of its own outside a heredoc's body and no `||` comes before it in its list; it holds until its `&&` list ends
 * where `&&` leads to it, and until the branch, loop body, function body or subshell that holds it ends.
 */
function noteGateAssignment(scope, match) {
  const { text, gate, structure } = scope
  const at = match.index + match[1].length
  const { raw, end } = gateValueAt(text, match.index + match[0].length)
  const isStandalone = match[2] !== undefined || STANDALONE_AFTER.test(text.slice(end, end + 1024))
  if (structure.isComment(at)) return
  // In a heredoc's body, which a shell may run as a script, an assignment holds for the rest of that body only.
  const body = structure.heredocs.find(heredoc => heredoc.start <= at && at < heredoc.end)
  const lines = body === undefined ? structure.masked : text
  const lineStart = Math.max(...['\n', ';'].map(separator => lines.lastIndexOf(separator, at - 1)))
  scanned(gate, text.slice(lineStart + 1, at))
  const before = lines.slice(lineStart + 1, at)
  const listStart = Math.max(-1, ...[...before.matchAll(LIST_SEPARATOR)].map(separator => separator.index))
  const list = before.slice(listStart + 1)
  const isChained = list.includes('&&') && TESTING_LIST.test(list)
  const listEnd = [...lines.slice(end, end + MAX_GATE_VALUE).matchAll(/[;\n]|\|\||(?<![&>|])&(?![&>])|(?<!\|)\|(?!\|)/g)][0]?.index
  const isDefinite = isStandalone && !list.includes('||') && !CONDITIONAL_LIST.test(list) && (body !== undefined || !structure.isInBody(at))
  const until = Math.min(isChained ? (listEnd === undefined ? Infinity : end + listEnd) : Infinity, body?.end ?? Infinity)
  const assignment = { at, raw, isDefinite, until, segment: body === undefined ? structure.segmentAt(at) : undefined }
  const name = match[3]
  ;(scope.assignments.get(name) ?? scope.assignments.set(name, []).get(name)).push(assignment)
}

/**
 * The shell structure the gate needs of a text: `masked`, the text with each heredoc's body, each comment and the inside
 * of each quote blanked, `isInBody(at)`, whether `at` lies in a heredoc's body or a comment, and `segmentAt(at)`, the
 * innermost branch of an if or case, loop body, function body or subshell that holds `at`, whose `end` is where it ends.
 */
function shellStructure(text, gate) {
  scanned(gate, text)
  const characters = text.split('')
  const bodies = []
  const comments = []
  const heredocs = []
  const literals = []
  const pending = []
  const substitutions = []
  let quote
  let quoteStart
  for (let index = 0; index < text.length; index++) {
    const character = text[index]
    if (quote !== undefined) {
      if (character === '\\' && quote === '"') {
        characters[index] = '_'
        if (index + 1 < text.length) characters[++index] = '_'
      } else if (character === quote) {
        if (quote === "'") literals.push([quoteStart, index + 1])
        quote = undefined
      } else if (quote === '"' && character === '$' && text[index + 1] === '(') {
        // A command substitution inside double quotes runs as one outside them does, and its own quotes nest.
        const end = rawSubstitutionEnd(text, index + 2)
        substitutions.push([index + 2, end])
        for (; index <= end && index < text.length; index++) if (text[index] !== '\n') characters[index] = '_'
        index--
      } else if (character !== '\n') characters[index] = '_'
      continue
    }
    if (character === '\\') index++
    else if (character === "'" || character === '"') {
      quote = character
      quoteStart = index
    }
    else if (character === '#' && (index === 0 || /[\s;&|(]/.test(text[index - 1]))) {
      const close = text.indexOf('\n', index)
      const end = close < 0 ? text.length : close
      bodies.push([index, end])
      comments.push([index, end])
      index = end - 1
    } else if (character === '<' && text[index + 1] === '<' && text[index + 2] !== '<' && text[index - 1] !== '<') {
      const operator = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|([A-Za-z_\\](?:\\.|[^\s;&|<>()'"])*))/.exec(text.slice(index, index + 256))
      if (operator) {
        pending.push({ delimiter: operator[2] ?? operator[3] ?? operator[4].replace(/\\(.)/g, '$1').replace(/['"]/g, ''), strip: operator[1] === '-', isQuoted: operator[4] === undefined || /\\/.test(operator[4]), operatorAt: index })
        index += operator[0].length - 1
      }
    } else if (character === '\n' && pending.length) {
      let at = index + 1
      for (const { delimiter, strip, isQuoted, operatorAt } of pending.splice(0)) {
        const start = at
        let closed = false
        while (at < text.length) {
          const close = text.indexOf('\n', at)
          const end = close < 0 ? text.length : close
          const line = text.slice(at, end)
          at = end + 1
          if ((strip ? line.replace(/^\t+/, '') : line) === delimiter) {
            closed = true
            break
          }
        }
        bodies.push([start, Math.min(at, text.length)])
        heredocs.push({ start, end: Math.min(at, text.length), operatorAt, isQuoted, closed, isPlain: !strip && /^[A-Za-z0-9_.-]+$/.test(delimiter) })
        if (isQuoted) literals.push([start, Math.min(at, text.length)])
      }
      index = at - 1
    }
  }
  for (const [start, end] of bodies) for (let index = start; index < end; index++) if (text[index] !== '\n') characters[index] = ' '
  const masked = characters.join('')
  const isInBody = at => bodies.some(([start, end]) => start <= at && at < end)
  const marks = []
  const stack = []
  const top = () => stack.at(-1)
  const compounds = []
  const open = (kind, at) => {
    const entry = { kind, start: at, segment: { end: Infinity, kind } }
    stack.push(entry)
    marks.push({ at, segment: innermost() })
  }
  const nextSegment = at => {
    const entry = top()
    entry.segment.end = at
    entry.segment = { end: Infinity, kind: entry.kind }
    marks.push({ at, segment: entry.segment })
  }
  const close = (kinds, at, after = at + 1) => {
    if (!kinds.includes(top()?.kind)) return
    const entry = stack.pop()
    entry.segment.end = at
    if (entry.kind === 'substitution') substitutions.push([entry.start, at])
    else compounds.push({ kind: entry.kind, start: entry.start, end: at, after })
    marks.push({ at, segment: innermost() })
  }
  const innermost = () => stack.findLast(entry => entry.kind !== 'group')?.segment
  let commandPosition = true
  scanned(gate, masked)
  for (const match of masked.matchAll(STRUCTURE_TOKEN)) {
    const [token, separator, caseEnd, functionStart, parenthesis, closing, word] = match
    const at = match.index
    if (separator !== undefined) commandPosition = true
    else if (caseEnd !== undefined) {
      if (top()?.kind === 'case') nextSegment(at)
      commandPosition = true
    } else if (functionStart !== undefined) {
      open('function', at + token.length)
      commandPosition = true
    } else if (parenthesis !== undefined) {
      open(token.length > 1 ? 'substitution' : 'subshell', at + token.length)
      commandPosition = true
    } else if (closing !== undefined) {
      close(['subshell', 'substitution'], at)
      commandPosition = true
    } else if (commandPosition && STRUCTURE_KEYWORDS.has(word)) {
      if (word === 'if' || word === 'while' || word === 'until') open(word === 'if' ? 'if' : 'loop', at)
      else if (word === 'for' || word === 'select') {
        open('loop', at)
        commandPosition = false
        continue
      } else if (word === 'case') {
        open('case', at)
        commandPosition = false
        continue
      } else if (word === 'then' || word === 'else' || word === 'elif' || word === 'do') {
        if (top()?.kind === 'if' || top()?.kind === 'loop') nextSegment(at + word.length)
      } else if (word === 'fi') close(['if'], at, at + word.length)
      else if (word === 'done') close(['loop'], at, at + word.length)
      else if (word === 'esac') close(['case'], at, at + word.length)
      else if (word === '{') open('group', at)
      else if (word === '}') close(['group', 'function'], at)
      commandPosition = true
    } else if (word !== undefined) {
      if (top()?.kind === 'case' && /^\(?[^\s]*$/.test(word) && masked[at + word.length] === ')') continue
      commandPosition = commandPosition && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)
      if (word === 'in' && top()?.kind === 'case') commandPosition = true
    }
  }
  const segmentAt = at => marks.findLast(mark => mark.at <= at)?.segment
  // A structure left open at the end runs to the end, and what follows it is nothing.
  for (const entry of stack) {
    if (entry.kind === 'substitution') substitutions.push([entry.start, Infinity])
    else compounds.push({ kind: entry.kind, start: entry.start, end: Infinity, after: text.length })
  }
  literals.sort((one, other) => one[0] - other[0])
  const backquotes = [...text.matchAll(/`/g)].map(match => match.index)
  const backquotesBefore = at => {
    let low = 0
    let high = backquotes.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (backquotes[middle] < at) low = middle + 1
      else high = middle
    }
    return low
  }
  const isSubstituted = at => substitutions.some(([start, end]) => start <= at && at < end) || backquotesBefore(at) % 2 === 1
  const isComment = at => comments.some(([start, end]) => start <= at && at < end)
  // The text of each command substitution inside double quotes, which the mask blanks.
  const quotedSubstitutionTexts = substitutions.filter(([start]) => masked[start - 1] === '_').map(([start, end]) => text.slice(start, end))
  return { masked, isInBody, isComment, heredocs, compounds, segmentAt, isSubstituted, quotedSubstitutionTexts, isLiteral: at => isWithinRanges(literals, at) }
}

// Where the command substitution whose text starts at `start` inside double quotes ends: at the parenthesis that
// closes it, past any quoted text inside it, or at the end of the text.
function rawSubstitutionEnd(text, start) {
  let depth = 1
  let quote
  for (let index = start; index < text.length; index++) {
    const character = text[index]
    if (quote !== undefined) {
      if (character === '\\' && quote === '"') index++
      else if (character === quote) quote = undefined
      continue
    }
    if (character === '\\') index++
    else if (character === "'" || character === '"' || character === '`') quote = character
    else if (character === '(') depth++
    else if (character === ')' && --depth === 0) return index
  }
  return text.length
}

// Whether `at` lies in one of `ranges`, sorted by start and none inside another.
function isWithinRanges(ranges, at) {
  let low = 0
  let high = ranges.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (ranges[middle][0] > at) high = middle - 1
    else if (ranges[middle][1] <= at) low = middle + 1
    else return true
  }
  return false
}

const STRUCTURE_TOKEN = /(\n|&&|\|\||[;&|](?!;))|(;;&?|;&)|((?:function[ \t]+[^\s;&|(){}<>]+(?:[ \t]*\([ \t]*\))?|[A-Za-z_][\w.:-]*[ \t]*\([ \t]*\))[ \t\n]*\{)|([$<>]?\()|(\))|((?:[^\s;&|()<>$]|\$(?!\())+)/g
const STRUCTURE_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'case', 'esac', 'for', 'select', 'while', 'until', 'do', 'done', '{', '}'])

// The raw text of the word that starts at `start`: up to a blank or an operator outside quotes and parentheses.
function gateValueAt(text, start) {
  let depth = 0
  let quote
  let index = start
  for (; index < text.length && index < start + MAX_GATE_VALUE; index++) {
    const character = text[index]
    if (quote !== undefined) {
      if (character === '\\' && quote !== "'") index++
      else if (character === quote) quote = undefined
      continue
    }
    if (character === '\\') index++
    else if (character === "'" || character === '"' || character === '`') quote = character
    else if (character === '(') depth++
    else if (character === ')') {
      if (depth === 0) break
      depth--
    } else if (depth === 0 && /[\s;&|<>]/.test(character)) break
  }
  return { raw: text.slice(start, index), end: index }
}

// Every value `name` may hold at `at`: what an assignment the shell cannot skip before it gives, or else what the shell
// started with as well as what each earlier assignment gives.
function gateValues(scope, name, at, depth = 0) {
  if (depth > MAX_VALUE_NESTING || scope.unknownNames.has(name) || !isVariableName(name)) return [UNKNOWN_PART]
  const assigned = (scope.assignments.get(name) ?? []).filter(entry => entry.at < at)
  // A name neither the environment nor the call sets is empty, or one the shell the call runs in sets, such as from a
  // shell profile, to a value the gate cannot tell.
  const inherited = inheritedValue(scope, name)
  const isUnset = inherited === '' && !scope.gate.env.has(name) && !scope.assignments.has(name)
  const values = assigned.some(entry => entry.isDefinite && at < entry.until) ? [] : isUnset ? ['', UNKNOWN_PART] : [inherited]
  for (const entry of assigned) values.push(...(MKTEMP_VALUE.test(entry.raw) ? mktempValues(scope, entry, depth) : gateResolve(scope, entry.raw, entry.at, depth + 1)))
  return [...new Set(values)].slice(0, MAX_HINT_VALUES)
}

function inheritedValue(scope, name) {
  if (name === 'HOME') return scope.gate.home ?? UNKNOWN_PART
  if (scope.gate.env.has(name)) return scope.gate.env.get(name)
  return isShellSetName(name) ? UNKNOWN_PART : ''
}

const temporaryDirectory = gate => (isAbsolute(gate.env.get('TMPDIR') ?? '') ? gate.env.get('TMPDIR') : '/tmp')

// What `$(mktemp …)` gives: its template where that names a directory (`-p DIR` or a template with `/`), otherwise a new
// entry in TMPDIR.
function mktempValues(scope, entry, depth) {
  const words = entry.raw.replace(/^["']?(?:\$\(|`)/, '').replace(/[)`]["']?$/, '').trim().split(/\s+/)
  let parent
  let template
  let inTemporary = false
  for (let index = words.findIndex(word => /(?:^|\/)mktemp$/.test(word)) + 1; index > 0 && index < words.length; index++) {
    const word = words[index]
    if (word === '-p' || word === '--tmpdir') parent = words[++index]
    else if (word.startsWith('--tmpdir=')) parent = word.slice('--tmpdir='.length)
    else if (word === '-t') inTemporary = true
    else if (!word.startsWith('-')) template = word
  }
  if (parent !== undefined) return gateResolve(scope, `${parent}/downbeat-guard-mktemp`, entry.at, depth + 1)
  if (template !== undefined && !inTemporary) return gateResolve(scope, template, entry.at, depth + 1)
  return [join(temporaryDirectory(scope.gate), 'downbeat-guard-mktemp')]
}

/**
 * Every value the shell may give `word` at `at`, read with no regard to quoting: a leading `~` or `~user`, each
 * parameter and `${NAME:-word}`, with UNKNOWN_PART for what the gate cannot tell, a command substitution among it.
 */
function gateResolve(scope, word, at, depth = 0) {
  spendOnCharacters(scope.gate.overlay.allowance, word.length)
  let results = ['']
  let literal = ''
  const append = parts => {
    const joined = results.flatMap(result => parts.map(part => `${result}${literal}${part}`))
    results = [...new Set(joined)].slice(0, MAX_HINT_VALUES)
    literal = ''
  }
  let index = 0
  const tilde = /^~([A-Za-z_][\w.-]*|[+-])?(?=\/|$)/.exec(word)
  if (tilde) {
    append(tildeValues(scope, tilde[1], at, depth))
    index = tilde[0].length
  }
  while (index < word.length) {
    const character = word[index]
    const next = word[index + 1]
    if (character === "'" || character === '"') index++
    else if (character === '\\') {
      literal += next ?? ''
      index += 2
    } else if (character === '`' || (character === '$' && next === '(')) {
      append([UNKNOWN_PART])
      index = character === '`' ? closingBackquote(word, index) : closingParenthesis(word, index + 1)
    } else if (character === '$' && next === '{') {
      const close = word.indexOf('}', index + 2)
      const inner = word.slice(index + 2, close < 0 ? undefined : close)
      index = close < 0 ? word.length : close + 1
      const simple = /^[A-Za-z_][A-Za-z0-9_]*$/.exec(inner)
      const defaulted = /^([A-Za-z_][A-Za-z0-9_]*):?[-=](.*)$/s.exec(inner)
      if (simple) append(gateValues(scope, inner, at, depth))
      else if (defaulted) append([...gateValues(scope, defaulted[1], at, depth), ...gateResolve(scope, defaulted[2], at, depth + 1)])
      else append([UNKNOWN_PART])
    } else if (character === '$' && /[A-Za-z_0-9@*#?$!-]/.test(next ?? '')) {
      const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(word.slice(index + 1))[0]
      append(gateValues(scope, name, at, depth))
      index += 1 + name.length
    } else {
      literal += character
      index++
    }
  }
  append([''])
  return results
}

const closingBackquote = (word, start) => {
  const close = word.indexOf('`', start + 1)
  return close < 0 ? word.length : close + 1
}

function closingParenthesis(word, open) {
  let depth = 0
  for (let index = open; index < word.length; index++) {
    if (word[index] === '(') depth++
    else if (word[index] === ')' && --depth === 0) return index + 1
  }
  return word.length
}

// `~` is HOME, `~user` that user's home where it is there, and `~+` and `~-` directories the guard reads elsewhere.
function tildeValues(scope, user, at, depth) {
  if (user === undefined) return gateValues(scope, 'HOME', at, depth)
  if (user === '+' || user === '-') return [UNKNOWN_PART]
  const { home } = scope.gate
  if (home === undefined) return [UNKNOWN_PART]
  if (user === basename(home)) return [home]
  spend(scope.gate.overlay.allowance)
  const other = join(dirname(home), user)
  return isDirectory(other) ? [other] : [UNKNOWN_PART]
}

const GATE_STRUCTURE = /(?<=^|[;&|{}\n]|(?:^|[\s;&|(){}])(?:then|do|else|time|if|while|until|!)[ \t])[ \t]*("?(?:\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|\$\{?[A-Za-z_]\w*\}?)[^\s;&|<>()]*)|(\$?\()|(\))|(?<=^|[;&|{}\n`('"]|(?:^|[\s;&|(){}])(?:then|do|else|time|if|while|until|!)[ \t])[ \t]*(cd|chdir|pushd|popd)(?=[\s;&|()]|$)/g

// The directories each literal cd, chdir or pushd leaves the shell in, from the end of its operand on.
const BODY_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh'])

function noteDirectoryChanges(scope, cwd) {
  const { text, gate } = scope
  const stack = []
  let state = [cwd]
  let unknown = false
  scanned(gate, text)
  // The body of a heredoc a shell reads as its script runs as commands, its cd among them.
  const shellBodies = scope.structure.heredocs.filter(heredoc => BODY_SHELLS.has(commandAround(scope, heredoc.operatorAt)?.name))
  const isSkipped = at => (scope.structure.isInBody(at) && !shellBodies.some(heredoc => heredoc.start <= at && at < heredoc.end)) || scope.isLiteral(at)
  for (const match of text.matchAll(GATE_STRUCTURE)) {
    if (isSkipped(match.index + match[0].length - 1)) continue
    if (match[1] !== undefined) {
      // A command word the shell expands, such as $(printf c)d, may be a cd: past it the shell runs where it did or in a
      // directory the gate cannot tell, but where the word is the wrapper's.
      const end = match.index + match[0].length
      if (isWrapperWord(match[1].replace(/^"|"$/g, ''), text.slice(end), gate, scope, match.index)) continue
      unknown = true
      scope.events.push({ at: end, state, unknown })
    } else if (match[2] !== undefined) stack.push({ state, unknown })
    else if (match[3] !== undefined) {
      if (!stack.length) continue
      ;({ state, unknown } = stack.pop())
      scope.events.push({ at: match.index, state, unknown })
    } else {
      const entered = enteredDirectories(scope, match[4], match.index + match[0].length, state)
      state = entered.state
      unknown ||= entered.unknown === true
      scope.events.push({ at: entered.end, state, unknown })
      if (state !== undefined) scope.directories.push(...state)
    }
  }
  scope.directories = [...new Set(scope.directories)].slice(0, MAX_HINT_BASES * 4)
}

function enteredDirectories(scope, command, start, state) {
  const { text } = scope
  if (command === 'popd') return { state: undefined, end: start }
  const options = /^(?:[ \t]+-[LPe@qs]+)*(?:[ \t]+--)?/.exec(text.slice(start))[0]
  const blanks = /^[ \t]+/.exec(text.slice(start + options.length))?.[0]
  const operandStart = start + options.length + (blanks?.length ?? 0)
  const homes = () => {
    const values = gateValues(scope, 'HOME', start)
    return values.every(value => isAbsolute(value) && !value.includes(UNKNOWN_PART)) ? values : undefined
  }
  if (blanks === undefined || /^(?:$|[;&|)}\n])/.test(text.slice(operandStart))) return { state: command === 'pushd' ? undefined : homes(), end: operandStart }
  const { raw, end } = gateValueAt(text, operandStart)
  if (raw === '-' || /^[+-]\d/.test(raw)) return { state: undefined, end }
  // A relative cd in a loop's body may run once per pass: one that only climbs reaches every directory above, and any
  // other one a directory the gate cannot tell.
  if (scope.structure.segmentAt(start)?.kind === 'loop' && !/^["']?(?:\/|~|\$\{?HOME\b)/.test(raw)) {
    if (state === undefined || !/^\.\.(?:\/\.\.)*\/?$/.test(raw)) return { state: undefined, end }
    const above = state.flatMap(directory => { const all = []; for (let at = directory; ; at = dirname(at)) { all.push(at); if (dirname(at) === at) break } return all })
    return { state: [...new Set(above)].slice(0, MAX_HINT_BASES * 4), end }
  }
  const isQuoted = /['"]/.test(raw)
  const directories = []
  let unknown = false
  for (const value of gateResolve(scope, raw, start)) {
    // A value the gate cannot tell leaves a directory it cannot tell beside the ones the other values enter.
    if (value.includes(UNKNOWN_PART)) unknown = true
    else if (value === '') {
      const stays = isQuoted ? state : homes()
      if (stays === undefined) return { state: undefined, end }
      directories.push(...stays)
    } else if (isAbsolute(value)) directories.push(resolve(value))
    else if (state === undefined) return { state: undefined, end }
    else directories.push(...state.map(base => resolve(base, value)))
  }
  if (!directories.length) return { state: undefined, end }
  return { state: [...new Set(directories)].slice(0, MAX_HINT_BASES), end, unknown }
}

// The directories a word at `at` is read against: those the cd before it leaves the shell in, or the start directory and
// every directory the analysis says the shell may be in once one is not known, and HOME for code that reads it.
// The directories the shell was in before the last directory change the gate follows before `at`, or undefined.
function previousDirectories(scope, at) {
  const index = scope.events.findLastIndex(candidate => candidate.at <= at)
  const before = index >= 1 ? scope.events[index - 1] : undefined
  return before?.state === undefined || before.unknown === true || scope.events[index].unknown === true ? undefined : before.state
}

function basesAt(scope, at) {
  return scope.events.findLast(candidate => candidate.at <= at)?.state ?? scope.fallback
}

// For code that reads HOME, a relative word, or one that starts with `/.`, as Path.home() / '.local' gives it, read
// against HOME: undefined for any other, and for one that names HOME itself or leads out of it.
function homeRelative(value, scope) {
  const { home } = scope.gate
  if (!scope.homeApi || home === undefined) return undefined
  const relative = /^\/\./.test(value) ? value.replace(/^\/+/, '') : isAbsolute(value) ? undefined : value
  const first = relative === undefined ? undefined : relative.split(sep).find(segment => segment !== '' && segment !== '.')
  return first === undefined || first === '..' ? undefined : join(home, relative)
}

// The hints the text gives without its words being read as paths.
const HOME_ENTERED = /(?:^|[;&|(){}\n]|\b(?:then|do|else))\s*((?:cd|chdir)(?:\s+-[LPe@]+)*(?:\s+["']?(?:~|\$HOME|\$\{HOME\})["']?\/?)?|pushd(?:\s+-[A-Za-z]+)*\s+["']?(?:~|\$HOME|\$\{HOME\})["']?\/?)\s*(?=$|[;&|)}\n])/g
const COMMAND_PATH_WORD = /(?:^|[\s;&|(<>])=([A-Za-z0-9_.+-]+)(?=$|[\s;&|)<>/])/g
// A lookup of a command on PATH by which, where, whereis, command -v or -V, type or whence, by any path, with any
// options and `--`, of a literal name or one a parameter holds.
const COMMAND_LOOKUP = /(?:^|[;&|(`'"\n]|\b(?:if|then|do|else|elif|while|until|time|!)[ \t])[ \t]*((?:[^\s;&|()<>'"`]*\/)?(which|where|whereis|command|type|whence)((?:[ \t]+(?:-[A-Za-z-]*|--))*)[ \t]+["']?(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|[A-Za-z0-9_.+][A-Za-z0-9_.+-]*))/g
// A lookup interpreter code makes, such as Python's shutil.which or node's which.
const CODE_LOOKUP = /\b(?:shutil\.)?which(?:\.sync)?\s*\(\s*['"`]([A-Za-z0-9_.+][A-Za-z0-9_.+-]*)['"`]/g
const PARAMETER_REFERENCE = /\$(\{?)(!?)([A-Za-z_][A-Za-z0-9_]*)(.?)/g
const CODE_ENVIRONMENT = /\bos\.environ\s*\[\s*['"]([A-Za-z_]\w*)['"]|\bos\.environ\.get\(\s*['"]([A-Za-z_]\w*)['"]|\bos\.getenv\(\s*['"]([A-Za-z_]\w*)['"]|\bprocess\.env\.([A-Za-z_]\w*)|\bprocess\.env\[\s*['"]([A-Za-z_]\w*)['"]\s*\]/g
// The variable Claude Code sets in its Bash tool's environment to the release the session runs, which a definition
// hook's environment does not carry.
const EXECPATH_NAME = /EXECPATH$/
// Names whose value read with an operator may be an ancestor of the directory the call runs in, as HOME's is.
const DIRECTORY_NAMES = new Set(['HOME', 'PWD', 'OLDPWD'])
// printenv of a name, which prints its value.
const PRINTED_NAME = /(?:^|[\s;&|(`]|\$\()printenv[ \t]+([A-Za-z_][A-Za-z0-9_]*)/g

function textHint(text, scope, gate) {
  scanned(gate, text)
  const isQuiet = at => scope.structure.isComment(at) || isReadOnlyUse(scope, at)
  for (const match of text.matchAll(HOME_ENTERED)) {
    if (scope.isLiteral(match.index + match[0].indexOf(match[1])) || scope.structure.isComment(match.index + match[0].indexOf(match[1]))) continue
    const homes = gateValues(scope, 'HOME', match.index).filter(value => isAbsolute(value))
    const near = nearRoot(homes, gate, { scans: false })
    if (near) return `\`${excerpt(match[1].trim())}\`, which enters HOME, which ${near}`
  }
  const commands = commandOnPath(gate)
  scanned(gate, text)
  for (const { 1: name, index } of text.matchAll(COMMAND_PATH_WORD)) {
    if (scope.isLiteral(index + 1) || isQuiet(index + 1)) continue
    const near = commands(name)
    if (near) return `\`=${excerpt(name)}\`, a word zsh replaces with the path of the command it names, which ${near}`
  }
  scanned(gate, text)
  for (const match of text.matchAll(COMMAND_LOOKUP)) {
    const [, lookup, tool, options, name] = match
    const nameAt = match.index + match[0].length - name.length
    if (tool === 'command' && !/(?:^|\s)-[A-Za-z]*[vV]/.test(options)) continue
    if (scope.isLiteral(nameAt) || isQuiet(nameAt)) continue
    const names = name.startsWith('$') ? gateValues(scope, name.replace(/[${}]/g, ''), nameAt).filter(value => /^[A-Za-z0-9_.+][A-Za-z0-9_.+-]*$/.test(value)) : [name]
    for (const each of names) {
      const near = commands(each)
      if (near) return `\`${excerpt(lookup)}\`, a lookup of a command on PATH, which ${near}`
    }
  }
  scanned(gate, text)
  for (const { 0: lookup, 1: name, index } of text.matchAll(CODE_LOOKUP)) {
    if (scope.structure.isComment(index)) continue
    const near = commands(name)
    if (near) return `\`${excerpt(lookup)}\`, a lookup of a command on PATH, which ${near}`
  }
  scanned(gate, text)
  for (const match of text.matchAll(PARAMETER_REFERENCE)) {
    const [, brace, indirect, name, next] = match
    if (text[match.index - 1] === '\\' || scope.isLiteral(match.index) || isQuiet(match.index)) continue
    if (indirect) {
      const hint = indirectHint(`\${!${name}}`, gateValues(scope, name, match.index), gate)
      if (hint) return hint
      continue
    }
    if (DIRECTORY_NAMES.has(name)) {
      // HOME with any operator, and PWD or OLDPWD with one that may cut its end off, may leave a directory above a root.
      if (brace && next !== '}' && (name === 'HOME' || next !== '#')) return `\`\${${name}${next}…\`, ${name} read with an operator, which may leave HOME or a directory above the one the call runs in`
      if (name === 'OLDPWD') {
        // After a cd the call makes, OLDPWD is the directory the shell was in before it; before any, the guard cannot
        // tell it.
        const previous = previousDirectories(scope, match.index)
        if (previous === undefined) return '`$OLDPWD`, the directory the shell was in before, which the guard cannot tell'
        const near = nearRoot(previous, gate)
        if (near) return `\`$OLDPWD\`, as ${excerpt(previous[0])}, which ${near}`
        continue
      }
      if (name === 'HOME') continue
    }
    const after = text.slice(match.index + 1 + brace.length + name.length + (brace ? 1 : 0), match.index + MAX_GATE_VALUE)
    if (isInWrapperWord(text, match.index, scope, gate)) continue
    const hint = variableHint(`$${name}`, name, gateValues(scope, name, match.index).filter(value => !isWrapperWord(value, after, gate)), gate)
    if (hint) return hint
  }
  scanned(gate, text)
  for (const { 1: name, index } of text.matchAll(PRINTED_NAME)) {
    if (isQuiet(index + 1)) continue
    const hint = indirectHint(`printenv ${name}`, [name], gate)
    if (hint) return hint
  }
  scanned(gate, text)
  for (const match of text.matchAll(CODE_ENVIRONMENT)) {
    const name = match.slice(1).find(group => group !== undefined)
    // An assignment to the variable, or its removal, reads no value from it; a value only printed reaches no path.
    if (name === 'HOME' || scope.structure.isComment(match.index) || /^\s*(?:=(?!=)|\?\?=|\|\|=)/.test(text.slice(match.index + match[0].length, match.index + match[0].length + 8)) || /\bdelete\s+$/.test(text.slice(Math.max(0, match.index - 8), match.index))) continue
    if (PRINT_CALL_BEFORE.test(text.slice(Math.max(0, match.index - 160), match.index)) && /^[^()\n]*\)/.test(text.slice(match.index + match[0].length, match.index + match[0].length + 160))) continue
    const hint = variableHint(match[0], name, gate.env.has(name) ? [gate.env.get(name)] : [], gate)
    if (hint) return hint
  }
  scanned(gate, text)
  // A path in code after an interpolation of HOME, as in f"{Path.home()}/.claude" or `${os.homedir()}/.claude`.
  for (const match of text.matchAll(HOME_INTERPOLATION)) {
    if (scope.structure.isComment(match.index) || !HOME_API.test(match[1].replaceAll('\\', ''))) continue
    const near = gate.home === undefined ? undefined : nearRoot([join(gate.home, match[2])], gate)
    if (near) return `\`${excerpt(match[0])}\`, a path in HOME, which ${near}`
  }
  // An installer counts where the shell runs it: not in a comment, nor as text a quote or a heredoc's body keeps. A
  // package manager reaches the install only globally; a project's own node_modules is no protected root.
  for (const installer of text.matchAll(new RegExp(CLAUDE_INSTALLER.source, 'g'))) {
    const at = installer.index + installer[0].search(/\S/)
    if (scope.structure.isComment(at) || scope.isLiteral(at) || (scope.structure.isInBody(at) && !scope.runsShell)) continue
    if (/^\s*(?:npm|pnpm|yarn|bun)\b/.test(installer[0]) && !/[ \t](?:-g|--global|global|--location[= ]global)(?=[ \t]|$)/.test(installer[0])) continue
    return `\`${excerpt(installer[0].trim())}\`, which installs or changes the ${INSTALL}`
  }
  return undefined
}

// The open call before a value that only prints it: console.log, print, puts and the like, with no other call between.
const PRINT_CALL_BEFORE = /\b(?:console\.(?:log|error|warn|info|debug)|print|puts|pp|p|process\.std(?:out|err)\.write|sys\.std(?:out|err)\.write)\s*\([^()\n]*$/

const HOME_INTERPOLATION = /((?:\$ENV)?\{[^{}\n]{1,120}\})(\/[^\s'"`;,){}]*)/g

// A parameter holding the name of a variable whose value lies at, inside or above a protected root, which `${!name}`
// or printenv reads.
function indirectHint(shown, names, gate) {
  for (const name of names) {
    if (!isVariableName(name)) continue
    const hint = variableHint(shown, name, name === 'HOME' ? [gate.home ?? ''] : gate.env.has(name) ? [gate.env.get(name)] : [], gate)
    if (hint) return hint
  }
  return undefined
}

// A command that installs or upgrades Claude Code: its install script, a package manager installing, updating or
// removing its npm package (globally or anywhere else), or a brew command on its cask. A mention of the package, as in
// code that imports it, is none.
const CLAUDE_INSTALLER = /claude\.ai\/install\.sh|(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun)[ \t]+(?:[^\n;&|]*[ \t])?(?:i|install|add|update|upgrade|up|uninstall|remove|rm|un|link|ci)[ \t][^\n;&|]*@anthropic-ai\/claude-code\b|(?:^|[\s;&|(])brew[ \t]+(?:[^\n;&|]*[ \t])?(?:install|upgrade|reinstall|uninstall|remove|rm|link|unlink|cleanup)[ \t][^\n;&|]*\bclaude-code\b/

function variableHint(shown, name, values, gate) {
  if (EXECPATH_NAME.test(name) && !gate.env.has(name)) return `\`${excerpt(shown)}\`, which names the Claude Code release the session runs`
  for (const value of values) {
    if (!isAbsolute(value) || value.includes(UNKNOWN_PART) || /[:\n]/.test(value)) continue
    const near = nearRoot([value], gate, { scans: false })
    if (near) return `\`${excerpt(shown)}\`, whose value ${excerpt(value)} ${near}`
  }
  return undefined
}

// Where a command name leads on PATH, through any of its matches, since a shim or wrapper earlier on PATH may run the
// one after it: a phrase from nearRoot, or undefined.
function commandOnPath(gate) {
  const directories = [...new Set((gate.env.get('PATH') ?? '').split(':').filter(directory => isAbsolute(directory)))].slice(0, MAX_HINT_BASES * 4)
  return name => {
    const commands = directories.map(directory => join(directory, name)).filter(path => (spend(gate.overlay.allowance), entryExists(path)))
    return nearRoot(commands, gate, { scans: false })
  }
}

// Interpreter code whose every write names a string literal reaches only those paths, each read as a word.
function literalsHint(literals, scope, gate) {
  for (const literal of literals) {
    const hint = wordHint(literal, Infinity, scope, gate)
    if (hint !== undefined) return hint
  }
  return undefined
}

const GATE_WORD = /[^\s;&|<>()]+/g
// A `~` the shell expands: one that starts a word unquoted, or the value of an assignment or an option, or follows a `:`
// there.
const EXPANDED_TILDE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*|--?[A-Za-z0-9][\w-]*)=(?:[^'"\s]*:)?)?~/
const LEADING_ASSIGNMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*|--?[A-Za-z0-9][\w-]*)=/
const PATH_LIKE = /^[/~.$]|\//
const unquotedWord = raw => raw.replace(/\\(.)/g, '$1').replace(/['"]/g, '')

/**
 * The words of the text the gate reads as paths, each with where it stands: the ones that hold `/` or start with `/`,
 * `~`, `.` or `$` first, then the bare ones. A word that only feeds what a command that reads prints (isReadOnlyUse),
 * a comment, the body of a heredoc cat or tee writes to a file the call names nowhere else, and an awk `~` match are
 * passed over. A literal bare word is read only where the directory it is read in holds an entry of that name. More
 * words than MAX_HINT_TOKENS path-like or MAX_HINT_BARE_TOKENS bare ones count as a hint.
 */
function wordsHint(text, scope, gate) {
  scanned(gate, text)
  const pathLike = []
  const bare = []
  const seen = new Set()
  const dataBodies = scope.structure.heredocs.filter(heredoc => isDataBody(scope, heredoc))
  for (const match of text.matchAll(GATE_WORD)) {
    const word = { raw: match[0], at: match.index, key: unquotedWord(match[0]) }
    spend(gate.overlay.allowance)
    if (scope.structure.isComment(word.at) || dataBodies.some(body => body.start <= word.at && word.at < body.end) || isReadOnlyUse(scope, word.at) || isQuietAssignment(scope, word.at, word.raw)) continue
    if (isWrapperWord(word.key, text.slice(word.at + word.raw.length, word.at + word.raw.length + MAX_GATE_VALUE), gate, scope, word.at) || isWrapperAssignment(word.key, text, gate, scope)) continue
    if (word.raw === '~' && /^[ \t]+["'$/]/.test(text.slice(word.at + 1, word.at + 8))) continue
    for (const token of wordTokens(markedWord(word.raw, word.at, scope))) {
      const key = `${token}\0${scope.events.findLastIndex(event => event.at <= word.at)}`
      if (seen.has(key)) continue
      seen.add(key)
      if (PATH_LIKE.test(token)) pathLike.push({ token, at: word.at })
      // A bare word is read only where it may name an entry of a directory the call runs in, or expands: a word of
      // code, such as foo(bar) or a=b, names none.
      else if (/[$`~*?[{]/.test(token) || /^[\w.+@%-]+$/.test(token)) bare.push({ token, at: word.at })
      if (pathLike.length > MAX_HINT_TOKENS || bare.length > MAX_HINT_BARE_TOKENS) return `more words than the guard reads for a protected root (${MAX_HINT_TOKENS} that look like paths and ${MAX_HINT_BARE_TOKENS} others)`
    }
  }
  // A word zsh groups with parentheses, such as pl(ink|x), which GATE_WORD splits, read as the glob it may match.
  for (const { token, at } of groupedWords(text, gate)) {
    if (!token.includes(sep) || scope.structure.isInBody(at) || scope.isLiteral(at)) continue
    pathLike.push({ token: unquotedWord(token).replace(/\([^()]*\)/g, '*'), at })
  }
  for (const { token, at } of pathLike) {
    const hint = wordHint(token, at, scope, gate)
    if (hint !== undefined) return hint
  }
  for (const { token, at } of bare) {
    if (!/[$`~*?[{]/.test(token) && !basesAt(scope, at).some(base => (spend(gate.overlay.allowance), lstatOrUndefined(join(base, token)) !== undefined))) continue
    const hint = wordHint(token, at, scope, gate)
    if (hint !== undefined) return hint
  }
  return undefined
}

const lstatOrUndefined = path => {
  try { return lstatSync(path) } catch { return undefined }
}

/**
 * The words zsh groups with parentheses, such as pl(ink|x): a run of characters other than blanks, operators and
 * parentheses, then one parenthesized group without parentheses inside, then such a run, found in one pass over each
 * run of the text that holds a `(`, so a long word costs no more than its length.
 */
function groupedWords(text, gate) {
  const found = []
  for (const chunk of text.matchAll(/[^\s;&<>`]+/g)) {
    const word = chunk[0]
    if (!word.includes('(')) continue
    spendOnCharacters(gate.overlay.allowance, word.length)
    let runStart = 0
    for (let index = 0; index < word.length; index++) {
      const character = word[index]
      if (character === '|' || character === ')') runStart = index + 1
      else if (character === '(') {
        const close = word.indexOf(')', index + 1)
        const inner = close < 0 ? '' : word.slice(index + 1, close)
        const before = word.slice(runStart, index)
        const precededByOperator = runStart > 0 ? /[$<>=]/.test(word[runStart - 1]) : chunk.index > 0 && /[$<>=]/.test(text[chunk.index - 1])
        if (close < 0 || inner.includes('(') || before === '' || /[$<>=]$/.test(before) || precededByOperator) {
          runStart = index + 1
          continue
        }
        const after = /^[^|()]*/.exec(word.slice(close + 1))[0]
        found.push({ token: `${before}(${inner})${after}`, at: chunk.index + runStart })
        index = close + after.length
        runStart = index + 1
      }
    }
  }
  return found
}

// Whether the body of `heredoc` is data the call writes to a file and runs nowhere: cat or tee writing it only to files
// whose names the call holds nowhere outside the body and that command, and piping it into nothing.
function isDataBody(scope, heredoc) {
  // Only a body whose end the shells agree on: a plain delimiter the gate found closing it, outside a substitution.
  if (!heredoc.closed || !heredoc.isPlain || scope.structure.isSubstituted(heredoc.operatorAt) || /[\r\v\f\u00a0]/.test(scope.text.slice(heredoc.start, heredoc.end))) return false
  const command = commandAround(scope, heredoc.operatorAt)
  if (command === undefined || (command.name !== 'cat' && command.name !== 'tee')) return false
  const separators = separatorsOf(scope)
  const after = separators[separatorIndexFrom(separators, heredoc.operatorAt)]
  if (after !== undefined && (after.token === '|' || after.token === '|&')) return false
  const words = scope.text.slice(command.operandsStart, command.end)
  const redirected = [...scope.structure.masked.slice(command.operandsStart, command.end).matchAll(OUTPUT_REDIRECTION)].map(match => unquotedWord(gateValueAt(scope.text, command.operandsStart + match.index + match[0].length).raw))
  const operands = command.name === 'tee' ? words.split(/\s+/).filter(word => word !== '' && !/^(?:-|\d*[<>]|&)/.test(word)).map(unquotedWord).filter(word => !/^<</.test(word)) : []
  const files = [...redirected, ...operands].filter(file => !QUIET_TARGET.test(file))
  return files.every(file => {
    const name = basename(file)
    if (name === '' || /[$`*?[{]/.test(name)) return false
    let count = 0
    for (let at = scope.text.indexOf(name); at >= 0; at = scope.text.indexOf(name, at + 1)) {
      if ((at < heredoc.start || at >= heredoc.end) && (at < command.start || at >= command.end)) count++
    }
    return count === 0
  })
}

// What lets a later command take up the words of an earlier one: `$_`, history expansion and fc.
const REUSED_WORDS = /\$\{?_(?![A-Za-z0-9_])|!\$|!!|(?:^|[\s;&|(])(?:fc|history)(?=[\s;&|)]|$)/

/**
 * Whether the word at `at` only feeds what a command that reads prints, which reaches nothing but the terminal,
 * /dev/null or another such command: an operand (not the command word and not a redirection's target) of a literal
 * READING_COMMANDS name whose rule its words meet, outside a heredoc's body, a command or process substitution
 * (inside double quotes as well) and a function's body, whose output, and that of every if, loop, case, group or
 * subshell around it, is redirected to no file and piped only into such commands. Never after the call may have
 * made a reader's name run something else (a function, an alias, a PATH it changes; COMMAND_REDEFINITION, anywhere in
 * a call that loops), nor in a call that takes up earlier words (`$_`, history, fc) or redirects with exec. A shell,
 * eval or xargs reading the output counts as passing it on.
 */
function isReadOnlyUse(scope, at) {
  const { structure } = scope
  if (scope.reusesWords || redefinesCommands(scope, at) || structure.isInBody(at) || structure.isSubstituted(at)) return false
  spend(scope.gate.overlay.allowance)
  const command = commandAround(scope, at)
  if (command === undefined || at < command.operandsStart || !isReadingCommand(scope, command)) return false
  if (/(?:<>|>[|>]?|&>>?)[ \t]*$/.test(structure.masked.slice(Math.max(command.start, at - 8), at))) return false
  if (isOutputPassedOn(scope, command.wordStart)) return false
  for (const compound of structure.compounds) {
    if (compound.start > at || at >= compound.end) continue
    if (compound.kind === 'function' || isOutputPassedOn(scope, compound.after)) return false
  }
  return true
}

// What may hand a variable's value to a program other than through the words the shell makes of it: an export, a
// declaration that may export, set -a, text the shell runs as code, an indirect read.
// The variables a shell reads itself, whose assignment changes what it runs, enters or expands with no use in the text.
const SHELL_READS = /^(?:PATH|path|CDPATH|cdpath|HOME|PWD|OLDPWD|DIRSTACK|dirstack|IFS|FPATH|fpath|MODULE_PATH|module_path|MANPATH|manpath|MAILPATH|mailpath|HISTFILE|ZDOTDIR|BASH_ENV|ENV|PROMPT_COMMAND|GLOBIGNORE|FIGNORE|TMPDIR|TMPPREFIX|SHELLOPTS|BASHOPTS|BASH_\w+|ZSH_\w+|aliases|galiases|saliases|functions|commands|builtins|options|nameddirs|userdirs|reswords|parameters)$/
const EXPORTING = /(?:^|[\s;&|(){}])(?:export|declare|typeset|local|readonly|integer|float|eval|source|\.|setopt|let|env|read)(?=[\s;&|(){}]|$)|(?:^|[\s;&|(){}])set[ \t]+(?:[-+]\S*a|-o[ \t]+allexport)|\$\{!|\$\{\(P\)/

/**
 * Whether the word at `at` is an assignment NAME=value that is a command of its own (with only keywords and other such
 * assignments beside it), outside a heredoc's body and a substitution, of a name neither the environment carries nor
 * the shell reads itself (SHELL_READS), in a call that never exports a variable or runs text as code, and whose every use, `$NAME`, `${NAME…}` or `${#NAME}` anywhere in the call's text, is a read-only use:
 * its value then feeds nothing but what readers print, as `B=release; dd if="$B" | od` does.
 */
function isQuietAssignment(scope, at, raw) {
  const name = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(raw)?.[1]
  const { structure } = scope
  // A name the environment already carries is exported, so its assignment reaches every program the call runs after it.
  if (name === undefined || SHELL_READS.test(name) || scope.gate.env.has(name) || scope.reusesWords || structure.isInBody(at) || structure.isSubstituted(at)) return false
  scope.exportsVariables ??= EXPORTING.test(structure.masked)
  if (scope.exportsVariables) return false
  spend(scope.gate.overlay.allowance)
  const separators = separatorsOf(scope)
  const next = separatorIndexFrom(separators, at)
  const before = separators[next - 1]
  const segment = structure.masked.slice(before === undefined ? 0 : before.at + before.token.length, separators[next]?.at ?? scope.text.length).trimEnd()
  if (COMMAND_PREFIX.exec(segment)[0].length !== segment.length) return false
  for (const use of scope.text.matchAll(new RegExp(`\\$(?:${name}|\\{[#]?${name})(?![A-Za-z0-9_])`, 'g'))) {
    if (!isReadOnlyUse(scope, use.index)) return false
  }
  return true
}

// The commands READING_COMMANDS lists only read their operands and print, each but where the words after it hold an
// option or a program that makes it write, run a command or load code.
const READING_RULES = new Map([
  ['find', words => !/(?:^|\s)-(?:exec|execdir|ok|okdir|delete|fls|fprint\w*)(?=\s|$)/.test(words)],
  ['awk', words => !AWK_WRITES.test(words) && !/(?:^|\s)(?:-[fiEl]|--(?:include|inplace|file|load|exec|source))/.test(words)],
  ['rg', words => !/(?:^|\s)--pre(?:-glob)?(?:[=\s]|$)/.test(words)],
  ['file', words => !/(?:^|\s)(?:-[A-Za-z]*C|--compile)(?=\s|$)/.test(words)],
  ['sort', words => !/(?:^|\s)(?:-[A-Za-z]*[oT]|--(?:output|temporary-directory|compress-program|files0-from))/.test(words)],
  ['uniq', words => words.trim().split(/\s+/).filter(word => word !== '' && !word.startsWith('-')).length === 0],
  ['command', words => /^\s*-[vV]\b/.test(words)],
  ['dd', words => !/(?:^|\s)of=/.test(words)],
])

// A call that defines a function or an alias, or changes where the shell finds its programs, may run something else by
// a reader's name, so no reader passes over a word there.
const COMMAND_REDEFINITION = /(?:^|[\s;&|(){}])(?:function[ \t]+[\w.:-]+|[\w.:-]+[ \t]*\([ \t]*\)[ \t]*[{(]|alias[ \t]|hash[ \t]+-p|enable[ \t]|PATH\+?=|path\+?=|BASH_ENV=|ENV=|ZDOTDIR=)/
// Whether a redefinition may reach the command at `at`: one before it, or one later in a loop around it, which runs
// again after it, or in a function, which an earlier line may not yet call.
function redefinesCommands(scope, at) {
  const { masked, compounds } = scope.structure
  scope.redefinitions ??= [...masked.matchAll(new RegExp(COMMAND_REDEFINITION.source, 'g'))].map(match => match.index)
  return scope.redefinitions.some(position => position < at || compounds.some(compound => (compound.kind === 'loop' || compound.kind === 'function') && compound.start <= at && position < compound.end) || /(?:^|[\s;&|(){}])(?:repeat|foreach)(?=[\s;&|(){}]|$)/.test(masked))
}

function isReadingCommand(scope, command) {
  const name = command.name
  if (!READING_COMMANDS.has(name)) return false
  const rule = READING_RULES.get(AWKS.includes(name) ? 'awk' : name)
  return rule === undefined || rule(scope.text.slice(command.operandsStart, command.end))
}

// The separators that end a command in the masked text: a list or pipe operator, a newline, a parenthesis, a backquote
// and a `{` or `}` that stands as a word.
const COMMAND_SEPARATOR = /&&|\|\||\|&|[;\n|`()]|(?<![<>&])&(?![>&])|(?<=^|[\s;&|(])[{}](?=[\s;&|)]|$)/g
const COMMAND_PREFIX = /^(?:[ \t]*(?:(?:if|then|else|elif|do|while|until|time|!|[{}])(?=[ \t]|$)|[A-Za-z_][A-Za-z0-9_]*=[^\s;&|()<>]*))*[ \t]*/

// The separators between the commands of the text, but those inside a command, process or arithmetic substitution,
// whose words a reader never passes over, so the command around one runs on to its redirections.
function separatorsOf(scope) {
  const { masked, isSubstituted } = scope.structure
  scope.separators ??= [...masked.matchAll(COMMAND_SEPARATOR)].filter(match => match[0] !== '`' && !isSubstituted(match.index) && !(match[0] === ')' && isSubstituted(match.index - 1)) && !(match[0] === '(' && /[$<>=]/.test(masked[match.index - 1] ?? ''))).map(match => ({ at: match.index, token: match[0] }))
  return scope.separators
}

// The first separator at or after `at`, by its index in separatorsOf.
function separatorIndexFrom(separators, at) {
  let low = 0
  let high = separators.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (separators[middle].at < at) low = middle + 1
    else high = middle
  }
  return low
}

// The simple command around `at`: where it starts, where its command word starts and its operands start, its literal
// name and where it ends; undefined where its command word is not a literal name.
function commandAround(scope, at) {
  const separators = separatorsOf(scope)
  const next = separatorIndexFrom(separators, at)
  const before = separators[next - 1]
  return commandFrom(scope, before === undefined ? 0 : before.at + before.token.length, separators[next]?.at ?? scope.text.length)
}

function commandFrom(scope, start, end) {
  const { masked } = scope.structure
  const prefix = COMMAND_PREFIX.exec(masked.slice(start, end))[0]
  const wordStart = start + prefix.length
  const word = /^[^\s;&|()<>]+/.exec(scope.text.slice(wordStart, end))?.[0]
  if (word === undefined || /['"\\$`]/.test(word)) return undefined
  return { start, wordStart, operandsStart: wordStart + word.length, name: basename(word), end }
}

/**
 * Whether what the command or compound command whose text runs on from `from` prints may become another command's
 * words or a file: a redirection of its output to a file other than /dev/null, or a pipe into anything but a command
 * that reads, whose own output is judged the same way.
 */
function isOutputPassedOn(scope, from) {
  const separators = separatorsOf(scope)
  let position = from
  for (let hops = 0; hops < 64; hops++) {
    spend(scope.gate.overlay.allowance)
    const index = separatorIndexFrom(separators, position)
    const end = separators[index]?.at ?? scope.text.length
    if (redirectsOutput(scope, position, end)) return true
    const separator = separators[index]
    if (separator === undefined || (separator.token !== '|' && separator.token !== '|&')) return false
    const command = commandFrom(scope, separator.at + separator.token.length, separators[index + 1]?.at ?? scope.text.length)
    if (command === undefined || !isReadingCommand(scope, command)) return true
    position = command.wordStart
  }
  return true
}

const OUTPUT_REDIRECTION = /(\d*)(&>>|&>|>>|>\||>&|>)[ \t]*/g
const QUIET_TARGET = /^(?:\/dev\/(?:null|stderr|stdout|tty|fd\/[12]))$/

function redirectsOutput(scope, start, end) {
  const { masked } = scope.structure
  for (const match of masked.slice(start, end).matchAll(OUTPUT_REDIRECTION)) {
    const at = start + match.index + match[0].length
    const target = unquotedWord(gateValueAt(scope.text, at).raw)
    if (match[2] === '>&' && /^(?:\d+|-)$/.test(target)) continue
    if (!QUIET_TARGET.test(target)) return true
  }
  return false
}

// A `$` or `~` the shell leaves as it is, in a single quote or a quoted heredoc's body of a call that runs no shell code
// of its own, or a `~` that starts neither the word, an assignment's value nor a `${NAME:-word}` word: marked so the gate
// reads it as a character. Code that reads HOME keeps each `~`, as expanduser reads it.
const LITERAL_DOLLAR = '\uE001'
const LITERAL_TILDE = '\uE002'

function markedWord(raw, at, scope) {
  const expandedTilde = EXPANDED_TILDE.exec(raw)?.[0].length - 1
  let marked = ''
  for (let index = 0; index < raw.length; index++) {
    const character = raw[index]
    const isLiteral = (character === '$' || character === '~') && scope.isLiteral(at + index)
    if (character === '$' && isLiteral) marked += LITERAL_DOLLAR
    else if (character === '~' && !scope.homeApi && (isLiteral || (index !== expandedTilde && !DEFAULT_WORD_BEFORE.test(raw.slice(0, index))))) marked += LITERAL_TILDE
    else marked += character
  }
  return marked
}

// The start of a `${NAME:-word}` (or `-`, `=`, `+`, `?` with or without `:`) whose word the shell expands a `~` in.
const DEFAULT_WORD_BEFORE = /\$\{[A-Za-z_][A-Za-z0-9_]*:?[-=+?]$/
const unmarked = token => token.replaceAll(LITERAL_DOLLAR, '$').replaceAll(LITERAL_TILDE, '~')

// The tokens of one word: the word with its quotes dropped, and each piece between its quotes, also split at `:` and,
// outside a brace list, at `,`, each without an `=` that names a variable or an option before it.
function wordTokens(raw) {
  const tokens = new Set()
  const add = text => {
    const token = text.replace(LEADING_ASSIGNMENT, '')
    if (token !== '' && !token.startsWith('-')) tokens.add(token)
  }
  add(unquotedWord(raw))
  for (const piece of raw.split(/['"`]+/)) {
    add(piece)
    for (const part of piece.split(piece.includes('{') ? ':' : /[:,]/)) add(part)
  }
  return tokens
}

/**
 * Whether `word`, followed by `after`, is one of the words of the exclusive wrapper's prefix (by any spelling that
 * resolves to it, through a variable among them): the program the guard itself tells a worker to run, which names the
 * plugin. The script is one only where `exclusive` comes next, and a module it loads only where the script and
 * `exclusive` follow it.
 */
function isWrapperWord(word, after, gate, scope = undefined, at = 0) {
  const { wrapper } = gate
  if (wrapper === undefined) return false
  const values = (scope === undefined ? [word] : gateResolve(scope, word, at)).filter(value => value !== '')
  const words = wrapper.head.map(wrapperLiteral)
  const script = words.at(-2)
  // A module the wrapper loads is one of its words only where the script and `exclusive` follow it.
  const isModule = value => words.slice(1, -2).includes(value) && (value.startsWith('-') || runsWrapperScript(after, script, scope, at))
  return values.length > 0 && values.every(value => (value === script ? EXCLUSIVE_NEXT.test(after) : isModule(value) || (isTrustedRunner(value, gate.env.get('PATH'), words[0]) && runsWrapperScript(after, script, scope, at))))
}

/**
 * Whether `value` names a node or tsx the wrapper may run under: a bare name the shell looks up on PATH, the wrapper's
 * own program, a tsx a node_modules/.bin holds, or a node or tsx in a PATH directory; not one in a directory a worker
 * made, such as its scratch.
 */
function isTrustedRunner(value, path, head) {
  if (typeof value !== 'string' || !WRAPPER_RUNNER.test(value)) return false
  if (!value.includes(sep) || value === head || /(?:^|\/)node_modules\/\.bin\/tsx$/.test(value)) return true
  return isAbsolute(value) && (typeof path === 'string' ? path : '').split(':').includes(dirname(value))
}

const EXCLUSIVE_NEXT = /^['"\]]*[\s,]+['"]?exclusive(?=['"\s,]|$)/

// Whether the words after a node or tsx word load only tsx and then run the wrapper's script with `exclusive`.
function runsWrapperScript(after, script, scope, at) {
  const words = after.trimStart().split(/\s+/, 8)
  for (let index = 0; index < words.length; index++) {
    const word = words[index].replace(/^['"]|['"]$/g, '')
    if (CODE_LOADING_OPTIONS.has(word)) {
      if (!TSX_MODULE.test((words[index + 1] ?? '').replace(/^['"]|['"]$/g, ''))) return false
      index++
      continue
    }
    const values = scope === undefined ? [word] : gateResolve(scope, words[index], at)
    return values.length > 0 && values.every(value => value === script) && EXCLUSIVE_NEXT.test(` ${words.slice(index + 1).join(' ')}`)
  }
  return false
}

// Whether the word of the text that holds `at` is a wrapper word, such as `$M/downbeat.ts` before `exclusive`.
function isInWrapperWord(text, at, scope, gate) {
  if (gate.wrapper === undefined) return false
  const start = Math.max(...[' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>'].map(separator => text.lastIndexOf(separator, at))) + 1
  const end = GATE_WORD_END.exec(text.slice(at))?.index ?? text.length - at
  const word = text.slice(start, at + end)
  return isWrapperWord(unquotedWord(word), text.slice(at + end), gate, scope, start)
}

const GATE_WORD_END = /[\s;&|<>()]/

// An assignment of a wrapper word whose every use stands where the wrapper puts it, such as `M=<script>` with each `$M`
// followed by `exclusive`.
function isWrapperAssignment(key, text, gate, scope) {
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/s.exec(key)
  if (!assignment || gate.wrapper === undefined) return false
  const name = assignment[1]
  scope.uses ??= new Map()
  if (!scope.uses.has(name)) {
    scanned(gate, text)
    scope.uses.set(name, [...text.matchAll(new RegExp(String.raw`\$(?:\{${name}\}|${name}(?![A-Za-z0-9_]))`, 'g'))].map(use => ({ index: use.index, end: use.index + use[0].length })))
  }
  const uses = scope.uses.get(name)
  // Each use stands where the wrapper puts that word, alone or as the start of a word, such as $M/downbeat.ts.
  return uses.length > 0 && uses.every(use => isWrapperWord(assignment[2], text.slice(use.end, use.end + MAX_GATE_VALUE), gate, scope, use.index) || isInWrapperWord(text, use.index, scope, gate))
}

// One word as the gate reads it: each brace alternative, each value the shell may give it, made absolute against the
// directories it is read in. A glob reached through a variable counts when its literal part holds a protected root at any
// depth, since a name the call never set may leave `/*`.
function wordHint(token, at, scope, gate) {
  const alternatives = braceAlternatives(token, gate.overlay.allowance) ?? commaParts(token)
  for (const alternative of [...new Set(alternatives.map(each => each.replace(LEADING_ASSIGNMENT, '')))]) {
    // ~name where no home of that name is there: a directory zsh may name by anything, such as the profile.
    const named = /^~([A-Za-z_][\w.-]*)(?=\/|$)/.exec(alternative)
    if (named !== null && tildeValues(scope, named[1], at, 0).includes(UNKNOWN_PART)) return `\`${excerpt(unmarked(token))}\`, whose \`~${excerpt(named[1])}\` names a directory the guard cannot tell, as zsh's named directories do`
    for (const value of gateResolve(scope, alternative, at)) {
      const near = valueHint(value, at, scope, gate, /\$\{?[A-Za-z_]/.test(alternative))
      if (near === undefined) continue
      const shown = value === token || value.includes(UNKNOWN_PART) ? '' : ` as ${excerpt(unmarked(value))}`
      return `\`${excerpt(unmarked(token))}\`,${shown ? `${shown},` : ''} which ${near}`
    }
  }
  return undefined
}

// The words a brace list too long to expand makes, each of its comma-separated parts in place of the list, or the word
// itself where it holds none.
function commaParts(token) {
  const list = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(token)
  return list === null ? [token] : list[2].split(',').slice(0, MAX_HINT_TOKENS).map(part => `${list[1]}${part}${list[3]}`)
}

// A Claude profile's names: `.claude`, `.claude.json`, `.claude-*` but `.claude-plugin`, and a glob of them, in any case.
const CLAUDE_NAME = /(?:^|[/\0])\.claude(?:$|\/|\.json(?:$|\/)|-(?!plugin(?:$|\/))|[*?[])/i

function valueHint(value, at, scope, gate, isExpanded = false) {
  const unknown = value.indexOf(UNKNOWN_PART)
  if (unknown >= 0) {
    if (namesProfile(value.slice(unknown), gate)) return 'names a Claude profile in a directory the guard cannot tell'
    const known = value.slice(0, unknown)
    return known === '' ? undefined : nearRoot(placedPaths(known, at, scope), gate)
  }
  if (value === '') return undefined
  if (!isAbsolute(value) && isUnknownPlace(scope, at) && namesProfile(value, gate)) return 'names a Claude profile in a directory the guard cannot tell'
  if (GATE_GLOB.test(value)) {
    const prefix = literalPrefix(value)
    if (prefix === sep && !isExpanded) return undefined
    // A glob right below / is read by the entries it matches there, such as /bin for /b*, not as / itself.
    if (prefix === sep) return nearRoot(rootGlobMatches(value, gate), gate, { holdsAtAnyDepth: true })
    const paths = placedPaths(prefix || '.', at, scope)
    const fromHome = homeRelative(prefix || (/^\.[^./]/.test(value) ? value : ''), scope)
    if (fromHome !== undefined) paths.push(prefix ? fromHome : scope.gate.home)
    return nearRoot(paths, gate, { holdsAtAnyDepth: isExpanded })
  }
  const paths = placedPaths(value, at, scope)
  const fromHome = homeRelative(value, scope)
  if (fromHome !== undefined) paths.push(fromHome)
  return nearRoot(paths, gate) ?? profileNameInHome(paths, gate)
}

// A path right in HOME named as a Claude profile is, such as ~/.claude.bak, which a modifier or a computed path may turn
// into one.
function profileNameInHome(paths, gate) {
  if (gate.home === undefined) return undefined
  const path = paths.map(each => resolve(each)).find(each => folded(dirname(each)) === folded(gate.home) && isProfileName(basename(each)))
  return path === undefined ? undefined : `names \`${excerpt(basename(path))}\` in HOME, a name a Claude profile takes`
}

const namesProfile = (value, gate) => CLAUDE_NAME.test(value) || value.split(sep).some(segment => isProfileLike(segment, gate))

// A name a Claude profile goes by anywhere: `.claude.json`, `.claude-*` but `.claude-plugin`, `.claude` miscased, or the
// name of a protected profile, such as a configured `.claude2`; but `.claude` itself, under which a project keeps its
// Claude settings.
function isProfileLike(segment, gate) {
  if (segment === '.claude') return false
  if (/^\.claude(?:\.json|-(?!plugin$).+)?$/i.test(segment)) return true
  gate.profileNames ??= new Set((gate.roots ?? []).filter(root => root.kind === PROFILE).map(root => basename(root.path).toLowerCase()))
  return gate.profileNames.has(segment.toLowerCase())
}
const isUnknownPlace = (scope, at) => {
  const event = scope.events.findLast(candidate => candidate.at <= at)
  return event?.state === undefined || event.unknown === true
}

// An entry of HOME whose name starts as a Claude profile's does, such as `.claude2`, `.claude.bak` or `.CLAUDE`; but
// `.claude` itself, a protected root already, and `.claude-plugin`.
const isProfileName = segment => /^\.claude/i.test(segment) && segment !== '.claude' && !/^\.claude-plugin$/i.test(segment)

const placedPaths = (value, at, scope) => (isAbsolute(value) ? [value] : basesAt(scope, at).map(base => appendPath(base, value)))

// A glob as the gate reads one: `*`, `?` or a bracket expression, but `[0]` or `['key']`, which index code.
const GATE_GLOB = /[*?]|\[(?!\d*\]|['"])[^\]/]*\]/

// The entries of / the first segment of the glob `value` matches, each with the literal segments after it.
function rootGlobMatches(value, gate) {
  const [, first, ...rest] = value.split(sep)
  const tokens = globSegmentTokens(first, gate.overlay.allowance)
  const tail = literalPrefix(rest.join(sep))
  return (readdirOrUndefined(sep) ?? []).filter(name => matchesGlobSegment(tokens, name, gate.overlay.allowance)).slice(0, MAX_HINT_BASES * 4).map(name => join(sep, name, tail))
}

// The segments of a path before the first one that holds a glob.
function literalPrefix(path) {
  const segments = path.split(sep)
  const cut = segments.findIndex(segment => GATE_GLOB.test(segment))
  if (cut < 0) return path
  return cut === 0 ? '' : segments.slice(0, cut).join(sep) || sep
}

const MIN_SCAN_DEPTH = 3
const MAX_SCAN_LEVELS = 2
const MAX_SCAN_ENTRIES = 1024
const MAX_SCAN_PER_DIRECTORY = 128

/**
 * Whether any of `paths`, as written, as it resolves or as its longest part that exists resolves, lies at or inside a
 * protected root or holds one at depth 2 or more (at any depth with `holdsAtAnyDepth`), or, with `scans`, is a
 * directory at depth MIN_SCAN_DEPTH or more holding a symbolic link into one within MAX_SCAN_LEVELS levels: a phrase
 * saying so, or undefined.
 */
function nearRoot(paths, gate, { holdsAtAnyDepth = false, scans = true } = {}) {
  for (const path of new Set(paths.map(each => resolve(each)))) {
    const key = `${holdsAtAnyDepth}\0${scans}\0${path}`
    if (!gate.seen.has(key)) gate.seen.set(key, pathNearRoot(path, gate, holdsAtAnyDepth, scans))
    const near = gate.seen.get(key)
    if (near !== undefined) return near
  }
  return undefined
}

function pathNearRoot(path, gate, holdsAtAnyDepth, scans) {
  spend(gate.overlay.allowance)
  const real = realPathOrUndefined(path) ?? realPathThroughAncestor(path, gate)
  for (const form of real === undefined || real === path ? [path] : [path, real]) {
    const lead = form === path ? '' : `resolves to ${form}, which `
    const inside = gate.roots.find(root => isWithinFolded(form, root.path))
    if (inside) return `${lead}lies inside the ${inside.kind} at ${inside.path}`
    const held = holdsAtAnyDepth || depthOf(form) >= 2 ? gate.roots.find(root => isWithinFolded(root.path, form)) : undefined
    if (held) return `${lead}holds the ${held.kind} at ${held.path}`
  }
  return scans && real !== undefined ? linkHolderHint(real, gate) : undefined
}

const depthOf = path => path.split(sep).filter(Boolean).length

// The path the kernel reaches for `path` whose last parts are not there yet: its longest part that is, resolved, with
// the rest after it.
function realPathThroughAncestor(path, gate) {
  const rest = []
  for (let at = path; dirname(at) !== at; at = dirname(at)) {
    spend(gate.overlay.allowance)
    rest.unshift(basename(at))
    const real = realPathOrUndefined(dirname(at))
    if (real !== undefined) return join(real, ...rest)
  }
  return undefined
}

// A directory that holds a symbolic link into a protected root, or above one, within MAX_SCAN_LEVELS levels, which a
// glob, find, xargs or a computed path may reach: a phrase naming it. The scan of one gate stops after MAX_SCAN_ENTRIES
// entries.
function linkHolderHint(directory, gate) {
  if (depthOf(directory) < MIN_SCAN_DEPTH) return undefined
  const pending = [[directory, 1]]
  while (pending.length) {
    const [at, level] = pending.shift()
    spend(gate.overlay.allowance)
    let entries
    try { entries = readdirSync(at, { withFileTypes: true }) } catch { continue }
    for (const entry of entries.slice(0, MAX_SCAN_PER_DIRECTORY)) {
      if (++gate.scanned > MAX_SCAN_ENTRIES) return undefined
      const path = join(at, entry.name)
      if (entry.isSymbolicLink()) {
        spend(gate.overlay.allowance)
        const text = linkTargetOrUndefined(path)
        const target = realPathOrUndefined(path) ?? (text === undefined ? undefined : resolve(at, text))
        const root = target === undefined ? undefined : gate.roots.find(candidate => isWithinFolded(target, candidate.path) || (depthOf(target) >= 2 && isWithinFolded(candidate.path, target)))
        if (root) return `holds ${path}, a symbolic link to ${target}, which reaches the ${root.kind} at ${root.path}`
      } else if (entry.isDirectory() && level < MAX_SCAN_LEVELS) pending.push([path, level + 1])
    }
  }
  return undefined
}

// A directory the call may run in that lies at, inside or above a protected root.
function placeHint(bases, gate) {
  for (const base of new Set(bases)) {
    const near = nearRoot([base], gate, { scans: false }) ?? (base.split(sep).some(segment => isProfileLike(segment, gate)) ? 'holds a name a Claude profile takes' : undefined)
    if (near) return `the directory ${base} it may run in, which ${near}`
  }
  return undefined
}

/**
 * The downbeat exclusive wrapper the guard models, from the prefix the worker's VITEST line names: `head`, its words up
 * to `exclusive` as the reader writes a typed word, and `text`, the prefix as a command's text may hold it, each word
 * quoted or not, with any `--wait <seconds>` and `--role <role>` pairs before `--`. Undefined when there is no prefix or
 * the reader does not read it as plain words ending in such options and `--`.
 */
function exclusiveWrapper(exclusivePrefix) {
  if (typeof exclusivePrefix !== 'string') return undefined
  const stops = []
  const tokens = tokenize(readShell(exclusivePrefix, 0, stops))
  if (stops.length || !tokens.length || !tokens.every(token => token.word !== undefined)) return undefined
  const words = tokens.map(token => token.word)
  const plain = words.map(plainWord)
  const end = plain.findIndex((word, index) => index > 0 && WRAPPER_OPTIONS.has(word))
  if (end < 1 || plain.at(-1) !== '--') return undefined
  const head = words.slice(0, end)
  const headText = plain.slice(0, end).map(wordText).join(String.raw`\s+`)
  const options = String.raw`(?:\s+${wordText('--wait')}\s+${wordPattern(String.raw`\d+`)}|\s+${wordText('--role')}\s+${wordPattern(String.raw`[A-Za-z0-9_-]+`)})*\s+${wordText('--')}(?=\s|$)`
  const sequence = plain.slice(1, end).map(word => String.raw`['"]?${escapedPattern(literalText(withoutShapeMarks(word)))}['"]?`).join(String.raw`[\s,[\]]+`)
  return { head, text: new RegExp(String.raw`(^|[;&|(\n{]|\b(?:then|do|else|time)\b)(\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)${headText}${options}`, 'g'), words: new RegExp(sequence, 'g') }
}

const WRAPPER_OPTIONS = new Set(['--wait', '--role', '--'])
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/
const plainWord = word => withoutQuotedMarks(word)
const escapedPattern = text => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
const wordPattern = pattern => `(?:'${pattern}'|"${pattern}"|${pattern})`

// A literal word as a command's text may spell it: in single quotes as shellWords writes it, and in double quotes or
// bare where that spells the same word.
function wordText(word) {
  const literal = literalText(withoutShapeMarks(word))
  const spellings = [`'${literal.replace(/'/g, `'\\''`)}'`]
  if (!/["$`\\!]/.test(literal)) spellings.push(`"${literal}"`)
  if (PLAIN_WORD.test(literal)) spellings.push(literal)
  return `(?:${spellings.map(escapedPattern).join('|')})`
}

// The text the reach gate reads: the call with every exact exclusive wrapper prefix taken out where a command starts.
function withoutWrapperPrefix(command, wrapper) {
  return wrapper === undefined ? command : command.replace(wrapper.text, (_match, before, assignments) => `${before}${assignments} `)
}

// The words after the exclusive wrapper's prefix: the command it runs where the typed words are its head words, any
// `--wait <seconds>` and `--role <role>` pairs, `--` and at least one word; undefined for any other command.
function wrappedCommand(typed, wrapper) {
  if (wrapper === undefined || typed.length <= wrapper.head.length) return undefined
  if (!wrapper.head.every((word, index) => sameWord(typed[index], word))) return undefined
  return wrapperCommand(typed, wrapper.head.length)
}

// The command after the wrapper's options, from `start`: any `--wait <seconds>` and `--role <role>` pairs, then `--`.
function wrapperCommand(typed, start) {
  for (let index = start; index < typed.length;) {
    const word = plainWord(typed[index])
    if (word === '--') return index + 1 < typed.length ? typed.slice(index + 1) : undefined
    const value = plainWord(typed[index + 1] ?? '')
    if (word === '--wait' && /^\d+$/.test(value)) index += 2
    else if (word === '--role' && /^[A-Za-z0-9_-]+$/.test(value)) index += 2
    else return undefined
  }
  return undefined
}

/**
 * The wrapper spelled another way: node or tsx, by any path, loading only tsx through --import, -r, --require, --loader
 * or --experimental-loader, running the wrapper's script, then `exclusive`, its options, `--` and a command, each word as
 * typed or as the one value the variables an assignment earlier in the call set give it. The command it runs, or
 * undefined.
 */
function looselyWrappedCommand(typed, wrapper, shell, context) {
  if (wrapper === undefined) return undefined
  const script = wrapperLiteral(wrapper.head.at(-2))
  const literal = word => (word === undefined ? undefined : singleLiteral(word, shell, context))
  const paths = valuesOf(shell.variables.get('PATH')).map(value => (typeof value === 'string' ? withoutShapeMarks(literalText(value)) : undefined))
  if (!isTrustedRunner(literal(typed[0]), paths.length === 1 ? paths[0] : undefined, wrapperLiteral(wrapper.head[0]))) return undefined
  let index = 1
  for (; index < typed.length; index += 2) {
    const word = literal(typed[index])
    if (word === script) break
    if (!CODE_LOADING_OPTIONS.has(word) || !TSX_MODULE.test(literal(typed[index + 1]) ?? '')) return undefined
  }
  if (index >= typed.length || literal(typed[index + 1]) !== 'exclusive') return undefined
  return wrapperCommand(typed, index + 2)
}

const WRAPPER_RUNNER = /(?:^|\/)(?:node|tsx)$/
const TSX_MODULE = /^(?:tsx|(?:.*\/)?node_modules\/tsx(?:\/dist\/(?:loader|esm\/index|cjs\/index)\.[cm]?js)?)$/
const wrapperLiteral = word => literalText(withoutShapeMarks(withoutQuotedMarks(word)))

// The one literal value a typed word gives: as typed where it expands nothing, or through the variables an assignment
// earlier in the call set; undefined where it may give more than one or one the guard cannot tell.
function singleLiteral(word, shell, context) {
  if (!EXPANDING_COMMAND_WORD.test(withoutShapeMarks(withoutQuotedMarks(word)))) return wrapperLiteral(word)
  const values = substitutedValues(word, shell.variables, context)
  return values.length === 1 && isPath(values[0]) ? withoutShapeMarks(literalText(values[0].value)) : undefined
}

// A typed word is a wrapper word when the shell passes the same bytes: as typed, or quoted another way where the word
// holds nothing the shell expands.
const sameWord = (typed, word) => typed === word || (plainWord(typed) === plainWord(word) && PLAIN_WORD.test(plainWord(word)))

// A loop runs its body again after the later commands in it, a function body runs where the function is called, and a
// pipeline or a background job runs beside the commands after it, so a call that may hold one is judged again, each
// pass starting from every variable value and directory the one before reached, until every command has weighed every
// other command's changes. A call that still changes them after MAX_PASSES passes is not modelled.
const REORDERING = /(?<!\|)\|(?!\|)|(?<![&<>|])&(?![&>])|(?:^|[\s;&|(){}])(?:do|while|until|for|select|function)(?=[\s;&|(){}]|$)|\(\s*\)/

// The readings of `command`, every construct in it the guard does not model, the ones that count only near a
// protected root, whether it runs a target command, the directories it may run in and the constructs the reader keeps
// as parts it cannot tell, in `command` or in a string it runs (`stops`). `wrapper` is the downbeat
// exclusive wrapper, if any, `env` the variables the shell starts with and `roots` the protected roots, which placing a
// program reads.
function commandReadings(command, cwd, home, allowance, wrapper, env, roots, sink) {
  const overlay = createOverlay(allowance)
  const isReordering = REORDERING.test(command)
  const loopEnds = new Map()
  const initial = [...env.map(([name, value]) => [name, standingIn(value, SINGLE_QUOTED_LITERALS)]), ['PWD', standingIn(cwd, SINGLE_QUOTED_LITERALS)], ...NO_POSITIONAL_PARAMETERS]
  const envNames = new Set(env.map(([name]) => name))
  let start = { places: [pathReading(cwd)], variables: new Map(initial) }
  let found = { readings: [], constructs: [], strictConstructs: [], inlineRunners: [], codeWords: new Set(), programWords: new Set(), scriptTexts: [], claudeWrites: [], runsTargetCommand: false, places: start.places, stops: [] }
  let places
  const codeWords = new Set()
  const programWords = new Set()
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const recorded = overlaySize(overlay)
    const loopEndsBefore = loopEndsKey(loopEnds)
    overlay.commands = 0
    const context = { home, startDirectory: cwd, text: command, envNames, keptNames: new Set(), wrapper, roots, budget: { entries: MAX_GLOB_ENTRIES }, overlay, loopEnds, constructs: [], strictConstructs: [], inlineRunners: [], codeWords, programWords, scriptTexts: [], claudeWrites: [], places: [...start.places], runsTargetCommand: false, stops: [], sink }
    const { readings, shell } = runShell(command, start.places, context, start.variables, 0)
    places ??= uniqueReadings(context.places).slice(0, MAX_PLACES)
    found = { readings, constructs: context.constructs, strictConstructs: context.strictConstructs, inlineRunners: context.inlineRunners, codeWords, programWords, scriptTexts: context.scriptTexts, claudeWrites: context.claudeWrites, runsTargetCommand: context.runsTargetCommand, places, stops: context.stops }
    if (!isReordering) return found
    const next = nextPassStart(start, shell)
    if (overlaySize(overlay) === recorded && startKey(next) === startKey(start) && loopEndsKey(loopEnds) === loopEndsBefore) return found
    start = next
  }
  return { ...found, constructs: [...found.constructs, `commands that still change what the commands before them reach after ${MAX_PASSES} passes`] }
}

// Every directory a command of the call may run in on the first pass, which reads the commands in the order they are
// typed, and which the reach gate reads relative words against. A later pass, which starts from every directory the one
// before reached, would climb again at each `cd ..`.
function notePlaces(context, places) {
  if (context.places.length < MAX_PLACES * 4) context.places.push(...places)
}

function nextPassStart(start, shell) {
  const variables = new Map(start.variables)
  for (const [name, value] of shell.variables) variables.set(name, heldValue([...(variables.has(name) ? valuesOf(variables.get(name)) : []), ...valuesOf(value)]))
  return { places: uniqueReadings([...start.places, ...shell.places]), variables }
}

const placesKey = places => places.map(readingKey).sort()
const loopEndsKey = loopEnds => JSON.stringify([...loopEnds].map(([key, places]) => [key, placesKey(places)]).sort())
const startKey = ({ places, variables }) => JSON.stringify([placesKey(places), [...variables].map(([name, value]) => [name, valuesOf(value).map(String).sort()]).sort()])

function shellReadings(command, places, context, variables, depth) {
  return runShell(command, places, context, variables, depth).readings
}

// The shell state the targets of one command string depend on: the variables a literal assignment or a loop set, the
// directories the shell may be in, the ones `cd -` returns to, the directory stacks pushd and zsh's AUTO_PUSHD keep,
// every directory it entered and the state each open subshell restores. `listPlaces` holds the directories each
// command of the and-or list being run left the shell in, and `compounds` one frame for each open if, while, until,
// for, select or case: the directories the shell was in where it began and each command in it left the shell in.
// `loops` counts the loops begun, which names each in `context.loopEnds`, where a pass leaves the directories a loop
// ended in for its next iteration on the pass after it. `context` holds HOME, the directory the call starts in, the
// exclusive wrapper, the directory entries glob matching may still list, what the call's commands may change, the
// constructs found that the guard does not model, the places the shell may be in and the words programs run as code.
// The commands an expansion in a simple command or its redirections runs are judged before it, in their own subshell.
function runShell(command, places, context, variables, depth) {
  const shell = { command, variables: new Map(variables), places, previous: undefined, pushed: [], autoPushed: [], visited: [places], subshells: [], listPlaces: [], compounds: [], loops: 0 }
  const enclosing = context.overlay.current
  const readings = []
  const tokens = tokenize(readShell(command, 0, context.stops))
  noteLongBraceLists(tokens, context)
  let operatorBefore
  for (const entry of commandsWithWrites(tokens)) {
    if (entry.group === '(') {
      shell.subshells.push({ state: savedState(shell), operatorBefore })
      shell.listPlaces = []
      operatorBefore = undefined
      continue
    }
    const before = entry.group === ')' ? shell.subshells.at(-1)?.state.places ?? shell.places : shell.places
    if (entry.group === ')') {
      const subshell = shell.subshells.pop()
      restoreState(shell, subshell?.state)
      operatorBefore = subshell?.operatorBefore
    } else {
      shell.mayBeSkipped = SKIPPING_OPERATORS.has(operatorBefore) || PIPELINE_OPERATORS.has(entry.operator) || entry.operator === '&' || shell.compounds.length > 0
      readings.push(...commandEntryReadings(entry, shell, context, depth))
    }
    endCommand(shell, before, operatorBefore, entry.operator)
    operatorBefore = entry.operator
  }
  context.overlay.current = enclosing
  return { readings, shell }
}

// A brace list in any word, a command name or a loop list as much as a target, may make more words than the guard
// lists.
function noteLongBraceLists(tokens, context) {
  for (const { word } of tokens) if (word !== undefined && holdsLongBraceList(word, context.overlay.allowance)) unmodelled(context, longBraceListConstruct(word))
}

function commandEntryReadings(entry, shell, context, depth) {
  const keyword = withoutShapeMarks(entry.words[0] ?? '')
  const frame = shell.compounds.at(-1)
  if (COMPOUND_OPENERS.has(keyword)) openCompound(shell, keyword, context)
  else if (frame && BRANCH_KEYWORDS.has(keyword)) shell.places = uniqueReadings([...frame.start, ...shell.places])
  const readings = expansionReadings([...entry.words, ...entry.writes, ...entry.reads], shell, context, depth)
  beginCommand(context.overlay)
  const writes = withEachForms(entry.writes.flatMap(word => wordReadings(word, shell, context)), context.overlay)
  for (const reading of writes) recordChange(reading, context.overlay, false)
  readings.push(...writes, ...simpleCommandReadings(entry.words, shell, context, depth))
  // `!` makes a directory change that fails succeed.
  if (keyword === '!') shell.entered = undefined
  if (frame && COMPOUND_CLOSERS.has(keyword)) closeCompound(shell, frame, context)
  context.sink?.push(...readings)
  return readings
}

function openCompound(shell, keyword, context) {
  const loop = LOOP_OPENERS.has(keyword) ? `${shell.command}\0${shell.loops++}` : undefined
  if (loop !== undefined) shell.places = uniqueReadings([...shell.places, ...(context.loopEnds.get(loop) ?? [])])
  shell.compounds.push({ start: shell.places, seen: [], loop })
}

function closeCompound(shell, frame, context) {
  shell.compounds.pop()
  shell.places = uniqueReadings([...frame.start, ...frame.seen.flat(), ...shell.places])
  if (frame.loop !== undefined) context.loopEnds.set(frame.loop, uniqueReadings([...(context.loopEnds.get(frame.loop) ?? []), ...shell.places]))
}

const LOOP_OPENERS = new Set(['while', 'until', 'for', 'select'])
const COMPOUND_OPENERS = new Set([...LOOP_OPENERS, 'if', 'case'])
const BRANCH_KEYWORDS = new Set(['elif', 'else'])
const COMPOUND_CLOSERS = new Set(['fi', 'done', 'esac'])
// bash runs every command of a pipeline, and a command in the background, in a subshell of its own.
const PIPELINE_OPERATORS = new Set(['|', '|&'])
// A command after one of these, one in a pipeline or the background, and one in a compound command's body may not run
// or may not change the shell the commands after it run in.
const SKIPPING_OPERATORS = new Set(['&&', '||', ...PIPELINE_OPERATORS, '&'])

// A command after `&&` or `||` runs where the one before it left the shell, which may have failed or been skipped, and
// the commands after the list run where any of its commands left it. A command after `&&` runs only where a directory
// change just before it succeeded, unless a `||` before the change may have skipped it with the list still true; one
// after a later `||` then runs where any command of the list before it may have failed. A pipeline or background
// command may leave the shell where it began, and every directory a command in a compound command's body leaves the
// shell in, which `break` or `continue` may carry out of it, may be where the compound command ends.
function endCommand(shell, before, operatorBefore, operator) {
  const { entered } = shell
  shell.entered = undefined
  if (PIPELINE_OPERATORS.has(operatorBefore) || PIPELINE_OPERATORS.has(operator) || operator === '&') shell.places = uniqueReadings([...before, ...shell.places])
  shell.listPlaces.push(shell.places)
  for (const frame of shell.compounds) frame.seen.push(shell.places)
  if (operator === '&&' && operatorBefore !== '||' && !PIPELINE_OPERATORS.has(operatorBefore) && entered?.length) {
    shell.places = entered
    shell.isListNarrowed = true
  }
  if (operator === '||' && shell.isListNarrowed) shell.places = uniqueReadings(shell.listPlaces.flat())
  if (operator === '&&' || operator === '||') return
  shell.places = uniqueReadings(shell.listPlaces.flat())
  shell.listPlaces = []
  shell.isListNarrowed = false
}

const savedState = shell => ({ variables: new Map(shell.variables), places: shell.places, previous: shell.previous, pushed: [...shell.pushed], autoPushed: [...shell.autoPushed], listPlaces: shell.listPlaces, compounds: [...shell.compounds], entered: undefined, isListNarrowed: shell.isListNarrowed })

function restoreState(shell, saved) {
  if (saved !== undefined) Object.assign(shell, saved)
}

const EXPANSION_START = '\uE000'
const EXPANSION_END = '\uE001'
const EXPANSION = /\uE000([0-9a-f]*)\uE001/g
const PRIVATE_USE = /[\uE000-\uF8FF]/

// The characters the shell takes literally where they are quoted or escaped, each kept as a private-use stand-in until
// its word's value is known, so no later step expands it.
const STAND_INS = new Map([['$', '\uE010'], ['`', '\uE011'], ['~', '\uE012'], ['{', '\uE013'], ['}', '\uE014'], [',', '\uE015']])
const STOOD_IN = new Map([...STAND_INS].map(([character, standIn]) => [standIn, character]))
const STAND_IN = /[\uE010-\uE015]/g
const SINGLE_QUOTED_LITERALS = /[$`~{},]/g
const DOUBLE_QUOTED_LITERALS = /[~{},]/g
const ASSIGNED_LITERALS = /[{},]/g

const standingIn = (text, literals) => text.replace(literals, character => STAND_INS.get(character))
const literalText = text => text.replace(STAND_IN, standIn => STOOD_IN.get(standIn))
const hexText = text => Buffer.from(text, 'utf8').toString('hex')
const expansionPlaceholder = source => `${EXPANSION_START}${hexText(source)}${EXPANSION_END}`
const expansionSource = hex => Buffer.from(hex, 'hex').toString('utf8')

// A word outside the subset the guard models in a target word carries a mark naming why, which stays with the word
// and with every value it gives a variable until a target word, a cd operand or a target command's argument uses it.
const SHAPE_START = ''
const SHAPE_END = ''
const SHAPE_MARK = /([0-9a-f]*)/g
const shapeMark = problem => `${SHAPE_START}${hexText(problem)}${SHAPE_END}`
const withoutShapeMarks = text => text.replace(SHAPE_MARK, '')
const shownText = text => withoutShapeMarks(literalText(text.replace(EXPANSION, (_placeholder, hex) => expansionSource(hex)).replace(OPAQUE, (_part, hex) => expansionSource(hex))))
// A construct the reader does not follow, kept in its word as a part whose value and command the guard cannot tell.
const OPAQUE = /\uE000o([0-9a-f]*)\uE001/g
const opaquePart = source => `${EXPANSION_START}o${hexText(source)}${EXPANSION_END}`

// A mark that names no problem only records that its word held a quote or a backslash, which a command word may not.
const QUOTED_MARK = `${SHAPE_START}${SHAPE_END}`
const QUOTING_CHARACTER = /['"\\]/
const withoutQuotedMarks = text => text.replaceAll(QUOTED_MARK, '')

function noteShapes(text, context) {
  for (const [, hex] of text.matchAll(SHAPE_MARK)) if (hex !== '') unmodelled(context, expansionSource(hex))
}

function expansionReadings(words, shell, context, depth) {
  return words.flatMap(word => [...word.matchAll(EXPANSION)]).flatMap(([, hex]) => {
    const inner = expansionCommand(expansionSource(hex))
    if (depth >= MAX_SHELL_DEPTH) return [unresolvedReading(UNRESOLVABLE, `the paths \`${inner}\` changes, a command nested more than ${MAX_SHELL_DEPTH} deep`)]
    return shellReadings(inner, shell.places, context, shell.variables, depth + 1)
  })
}

// The command an expansion runs. `$((…))` is judged as the subshell bash and zsh run when it is no arithmetic.
function expansionCommand(source) {
  if (source.startsWith('`')) return source.slice(1, source.length > 1 && source.endsWith('`') ? -1 : undefined).replace(/\\([`$\\])/g, '$1')
  return source.slice(2, source.endsWith(')') ? -1 : undefined)
}

const BLANK = /[ \t]/
// bash and zsh end a word only at a blank, a newline or an operator character, never at a carriage return, a vertical
// tab, a form feed or a no-break space.
const ENDS_WORD = /[ \t\n;&|()<>]/
const COMMAND_PREFIXES = new Set(['!', '{', 'then', 'else', 'elif', 'do', 'if', 'while', 'until', 'time'])
const VARIABLE_NAME = /[A-Za-z_][A-Za-z0-9_]*|[0-9?$!@*-]/y
const SIMPLE_PARAMETER = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[?$!@*#-])$/
const REDIRECTION_OPERATOR = /&>>|&>|<<<|<<-|<<|<>|<&|<|>>|>&|>\||>/y
const CONTROL_OPERATOR = /;;&|;;|;&|&&|\|\||\|&|&\||&!|[;&|]/y
const FILE_DESCRIPTOR_WORD = /^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})$/
const ZSH_NUMERIC_GLOB = /<\d*-\d*>/y
const LINE_CONTINUATION = '\\\n'
const CONTINUATION = 'a backslash before a newline, which bash and zsh delete before they read the text around it'

/**
 * What the guard reads of one shell string, as bash and zsh both read it: the text the tokenizer gets, with each
 * heredoc body dropped, each expansion a placeholder inside its word, the expansions of a body the shell expands kept
 * as placeholders after its delimiter, each quoted character the shell takes literally a stand-in and each construct
 * the reader does not follow an opaque part whose value the guard cannot tell. Quotes, comments and backslashes are read
 * as the shell reads them before any heredoc is looked for, and a backslash-newline is deleted wherever the shell
 * deletes it. It never throws: each construct it does not follow is pushed to `stops`, and at a syntax error, after
 * which the shell runs nothing, it keeps the text up to the last command boundary before it. The commands bash 3.2 may
 * run from a heredoc body inside a command substitution follow the text, as further commands of the same call.
 */
function readShell(source, nesting = 0, stops = []) {
  if (source.includes(LINE_CONTINUATION)) stops.push(CONTINUATION)
  const kept = new Set()
  for (;;) {
    const { text, joins } = joinedContinuations(source, kept)
    const shared = { stops: [], alternates: [], joins, kept: new Set() }
    const reader = createReader(text, 0, false, nesting, shared)
    let out
    try {
      readCommands(reader)
      out = reader.out.join('')
    } catch (error) {
      if (!(error instanceof StoppedReading)) throw error
      shared.stops.push(error.construct)
      out = reader.out.slice(0, reader.boundary).join('')
    }
    // The first backslash-newline the shell keeps, as in a comment, is kept on the next reading, which reads the text
    // before it as this one did; there are at most as many readings as backslash-newlines.
    const added = [...shared.kept].filter(offset => !kept.has(offset))
    if (added.length) {
      kept.add(Math.min(...added))
      continue
    }
    stops.push(...shared.stops)
    return [out, ...shared.alternates.map(alternate => readShell(alternate, nesting + 1, stops))].join('\n')
  }
}

// `source` with each backslash-newline whose backslash no other backslash escapes deleted, but those at a `kept`
// offset, and where each deletion lies in the text that is left, with its offset in `source`.
const CONTINUATION_AT = /(?<!\\)((?:\\\\)*)\\\n/g
function joinedContinuations(source, kept) {
  const joins = []
  const text = source.replace(CONTINUATION_AT, (match, before, offset) => {
    const raw = offset + before.length
    if (kept.has(raw)) return match
    joins.push({ at: raw - 2 * joins.length, raw })
    return before
  })
  return { text, joins }
}

// The shell keeps each backslash-newline in a comment, in single quotes, in `$'…'` and in the body of a heredoc whose
// delimiter is quoted: one the reader deleted after `from` and up to `to` in such text is kept on the next reading.
function keepContinuations(reader, from, to) {
  for (const { at, raw } of reader.shared.joins) {
    if (at > to) return
    if (at > from) reader.shared.kept.add(raw)
  }
}

const noteStop = (reader, construct) => reader.shared.stops.push(construct)

/**
 * The construct whose `open` stands at `from`, read up to the `close` that matches it past escapes and quotes, as an
 * opaque part from `at`, followed by the placeholder of each command substitution in it, which it reads unless `reads`
 * is false; undefined when nothing closes it.
 */
function bracketedPiece(reader, at, from, open, close, depth = 0, reads = true, singleQuotes = true) {
  const { source } = reader
  const placeholders = []
  let isDoubleQuoted = false
  for (let index = from; index < source.length;) {
    const char = source[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === '"') isDoubleQuoted = !isDoubleQuoted
    else if (char === "'" && !isDoubleQuoted && singleQuotes) {
      index = source.indexOf("'", index + 1)
      if (index < 0) return undefined
    } else if (reads && (char === '`' || (char === '$' && source[index + 1] === '(' && source[index + 2] !== '('))) {
      const piece = expansionPiece(reader, index, true)
      placeholders.push(piece.text)
      index = piece.end
      continue
    } else if (!isDoubleQuoted && char === open) depth++
    else if (!isDoubleQuoted && char === close && --depth === 0) return { text: `${opaquePart(source.slice(at, index + 1))}${placeholders.join('')}`, end: index + 1 }
    index++
  }
  return undefined
}

// A construct the reader does not follow, kept as an opaque part; one nothing closes is a syntax error. Inside double
// quotes zsh takes a `'` in a parameter expansion literally, where bash 3.2 rejects the call, so a `'` there that no
// other closes is read as zsh reads it.
function opaquePiece(reader, at, from, open, close, construct, depth = 0, isDoubleQuoted = false) {
  noteStop(reader, construct)
  const piece = bracketedPiece(reader, at, from, open, close, depth) ?? (isDoubleQuoted ? bracketedPiece(reader, at, from, open, close, depth, true, false) : undefined)
  return piece ?? stopReading(construct)
}

// Whether the `((` whose second `(` stands at `from` is arithmetic: bash and zsh read it as two subshells, or `$((` as
// a command substitution, when the `)` that closes that `(` is not followed at once by another.
function isArithmetic(reader, from) {
  const inner = bracketedPiece(reader, from, from, '(', ')', 0, false)
  return inner === undefined || reader.source[inner.end] === ')'
}

// `word` is the raw text of the word being read and `wordText` what the reader wrote of it, `isCommandStart` whether a
// command may start where the reader is and `assignmentsMayFollow` whether the words read since then were all
// assignments, so the next word may be one too. `head` is the first word of the command being read and `words` how many
// it has, so a case pattern is found after `case WORD in`, and `boundary` how much of `out` ends at a command boundary
// outside any subshell or command substitution. Readers of one source share `shared`: the constructs they note, the
// texts bash 3.2 may run, and the backslash-newlines deleted and to keep.
function createReader(source, start, isSubstitution, nesting, shared) {
  return { source, index: start, out: [], heredocs: [], word: undefined, wordText: '', wordStartsCommand: false, wordMayAssign: false, isCommandStart: true, assignmentsMayFollow: false, subshells: 0, isSubstitution, isClosed: false, nesting, shared, boundary: 0, head: undefined, words: 0, casePattern: false }
}

function stopReading(construct) {
  throw new StoppedReading(construct)
}

function unmodelled(context, construct) {
  context.constructs.push(construct)
}

// A construct that counts only near a protected root, whatever else the call's text holds: a command whose effects the
// guard does not follow may write without a `>` and without naming a target command.
function unfollowed(context, construct) {
  context.strictConstructs.push(construct)
}

// A command substitution ends at the first `)` that closes no subshell of its own. bash and zsh read the body of a
// heredoc whose command substitution has ended from the lines after it; the reader reads those lines as commands.
function readCommands(reader) {
  while (reader.index < reader.source.length && !reader.isClosed) readPiece(reader)
  endWord(reader)
  if (reader.isSubstitution && !reader.isClosed) stopReading('an expansion with no `)` to close it')
  if (reader.subshells > 0) stopReading('a `(` with no `)` to close it')
  if (reader.heredocs.length && reader.isClosed) {
    noteStop(reader, 'a heredoc whose body follows the end of its command substitution')
    reader.heredocs = []
  }
}

function readPiece(reader) {
  const { source, index } = reader
  const char = source[index]
  if (reader.casePattern && !/[ \t\n#]/.test(char)) return skipCasePattern(reader)
  if (char === '\n') return readNewline(reader)
  if (BLANK.test(char)) {
    endWord(reader)
    return emit(reader, char, index + 1)
  }
  if (char === '#' && reader.word === undefined) return readComment(reader)
  if (char === '\\') return readEscape(reader)
  if (char === "'") return readSingleQuoted(reader)
  if (char === '"') return readDoubleQuoted(reader)
  if (char === '`' || char === '$') return appendWord(reader, expansionPiece(reader, index, false))
  if (char === '(') return readOpenParenthesis(reader)
  if (char === ')') return readCloseParenthesis(reader)
  if (char === '<' || char === '>' || source.startsWith('&>', index)) return readRedirection(reader)
  if (char === ';' || char === '&' || char === '|') return readControlOperator(reader)
  if (char === '[' && isVariableName(reader.word ?? '')) {
    // bash reads a subscript to its `]`; an unclosed one is a literal `[`.
    noteStop(reader, `the array subscript \`${reader.word}[…]\`, which bash reads to its \`]\` wherever a command may start`)
    const piece = bracketedPiece(reader, index, index, '[', ']')
    if (piece !== undefined) return appendWord(reader, piece)
  }
  return appendWord(reader, plainPiece(reader, index))
}

// A case pattern, after `case WORD in` or a `;;`, up to the `)` that ends it: skipped, so the commands of its branch are
// read, and kept as the argument of `:`, so the command substitutions in it are judged.
function skipCasePattern(reader) {
  reader.casePattern = false
  if (/^esac(?=[\s;&|)]|$)/.test(reader.source.slice(reader.index, reader.index + 5))) return
  const start = reader.index
  const piece = opaquePiece(reader, start, start, '(', ')', 'a `)` with no `(` before it, as a `case` pattern has', reader.source[start] === '(' ? 0 : 1)
  emit(reader, `: ${piece.text};`, piece.end)
  reader.isCommandStart = true
}

// A placeholder or an opaque part an outer reading made, as in the command string of `bash -c "… $(…)"`, stays one;
// any other private-use character could pass for one, so it is an opaque part of its own.
function plainPiece(reader, at) {
  const { source } = reader
  if (source[at] === EXPANSION_START) {
    const close = source.indexOf(EXPANSION_END, at)
    if (close >= 0 && /^o?[0-9a-f]*$/.test(source.slice(at + 1, close))) return { text: source.slice(at, close + 1), end: close + 1 }
  }
  if (!PRIVATE_USE.test(source[at])) return { text: source[at], end: at + 1 }
  noteStop(reader, 'a private-use character')
  return { text: opaquePart(source[at]), end: at + 1 }
}

function emit(reader, text, end) {
  reader.out.push(text)
  reader.index = end
}

function appendWord(reader, { text, end }) {
  if (reader.word === undefined) {
    reader.word = ''
    reader.wordText = ''
    reader.wordStartsCommand = reader.isCommandStart
    reader.wordMayAssign = reader.isCommandStart || reader.assignmentsMayFollow
  }
  reader.word += reader.source.slice(reader.index, end)
  reader.wordText += text
  emit(reader, text, end)
}

// After a reserved word such as `then` or `!` that starts a command, another command may start, and after the `in` of
// `case WORD in` a case pattern.
function endWord(reader) {
  if (reader.word === undefined) return
  const problem = subsetShapeProblem(reader.word, reader.wordMayAssign) ?? braceSequenceProblem(reader.word, reader.wordText)
  if (problem !== undefined) reader.out.push(shapeMark(problem))
  if (QUOTING_CHARACTER.test(reader.word)) reader.out.push(QUOTED_MARK)
  if (reader.wordStartsCommand) reader.head = reader.word
  reader.words = reader.wordStartsCommand ? 1 : reader.words + 1
  if (reader.head === 'case' && reader.words === 3 && reader.word === 'in') reader.casePattern = true
  reader.isCommandStart = reader.wordStartsCommand && COMMAND_PREFIXES.has(reader.word)
  reader.assignmentsMayFollow = reader.wordMayAssign && ASSIGNMENT.test(reader.word)
  reader.word = undefined
}

// A parameter name in the subset starts with a letter: bash and zsh expand `$_` to the last word of the command before.
const MODELLED_NAME = /^[A-Za-z][A-Za-z0-9_]*$/
const MODELLED_NAME_AT = /[A-Za-z][A-Za-z0-9_]*/y
const GLOB_OR_BRACE = /[*?[{]/

/**
 * Why the raw word `word`, typed where an assignment may stand when `isAssignmentPosition`, lies outside the subset the
 * guard models in a target word, or undefined when it lies inside. An assignment is judged by its value, which bash and
 * zsh expand alike only in an assignment: an argument such as `of=~/x` has its `~` expanded by bash alone.
 */
function subsetShapeProblem(word, isAssignmentPosition) {
  const name = ASSIGNMENT.exec(word)?.[0]
  if (name === undefined) return pathShapeProblem(word)
  const value = word.slice(name.length)
  if (!isAssignmentPosition && value.startsWith('~')) return `\`${excerpt(word)}\`, whose \`~\` after \`=\` bash expands and zsh does not`
  if (/^=|:[~=]/.test(value)) return `\`${excerpt(word)}\`, whose \`=\` or \`~\` after \`:\` or \`=\` the guard does not expand as bash and zsh may`
  return pathShapeProblem(value)
}

// bash and zsh make the words of a brace sequence apart, so a word that holds one lies outside the subset wherever it
// stands; `text` is what the reader wrote of the raw `word`, with its quoted braces as stand-ins.
const braceSequenceProblem = (word, text) => (holdsBraceSequence(text) ? `\`${excerpt(word)}\` with a brace sequence` : undefined)

function pathShapeProblem(word) {
  if (/^~(?!\/|$)/.test(word)) return `\`${excerpt(word)}\`, whose \`~\` names a directory other than HOME`
  if (/^=./.test(word)) return `\`${excerpt(word)}\`, a word zsh replaces with the path of the command it names`
  let isSegmentStart = true
  let holdsGlob = false
  for (let at = 0; at < word.length;) {
    const char = word[at]
    if (char === "'" || char === '"') {
      const close = char === "'" ? word.indexOf("'", at + 1) : doubleQuoteClose(word, at + 1)
      if (!isSegmentStart || close < 0 || (close + 1 < word.length && word[close + 1] !== '/')) return `\`${excerpt(word)}\`, quoted in only part of a path segment`
      const problem = char === '"' ? doubleQuotedShapeProblem(word, at + 1, close) : undefined
      if (problem !== undefined) return problem
      at = close + 1
      isSegmentStart = false
      continue
    }
    isSegmentStart = char === '/'
    if (char === '\\') return `\`${excerpt(word)}\` with a backslash`
    if (char === '`' || char === EXPANSION_START) return `\`${excerpt(word)}\` with a command substitution`
    if (char === '$') {
      const parameter = parameterShape(word, at, word.length)
      if (parameter.problem !== undefined) return parameter.problem
      at = parameter.end
      continue
    }
    if (GLOB_OR_BRACE.test(char)) holdsGlob = true
    at++
  }
  return holdsGlob && word.includes('$') ? `\`${excerpt(word)}\` with both a parameter and a glob or brace` : undefined
}

function doubleQuoteClose(word, start) {
  for (let at = start; at < word.length; at += word[at] === '\\' ? 2 : 1) if (word[at] === '"') return at
  return -1
}

function doubleQuotedShapeProblem(word, start, end) {
  for (let at = start; at < end;) {
    const char = word[at]
    if (char === '\\') return `\`${excerpt(word)}\` with a backslash`
    if (char === '`' || char === EXPANSION_START) return `\`${excerpt(word)}\` with a command substitution`
    if (char !== '$') { at++; continue }
    const parameter = parameterShape(word, at, end)
    if (parameter.problem !== undefined) return parameter.problem
    at = parameter.end
  }
  return undefined
}

// `{ end }`, where the parameter `$NAME` or `${NAME}` at `at` ends, or `{ problem }` for any other expansion, a name
// that starts with anything but a letter, as `$_`, `$_x` and `$1` do, and a name followed by anything but `/` or
// `limit`, the end of its word or quotes, as in `$X:h`, `$X{a,b}` or `$B'2'`.
function parameterShape(word, at, limit) {
  if (word[at + 1] === '(') return { problem: `\`${excerpt(word)}\` with a command substitution` }
  const braced = word[at + 1] === '{'
  const close = braced ? word.indexOf('}', at + 2) : -1
  MODELLED_NAME_AT.lastIndex = at + 1
  const name = braced ? (close > 0 && close < limit ? word.slice(at + 2, close) : '') : MODELLED_NAME_AT.exec(word)?.[0] ?? ''
  if (!MODELLED_NAME.test(name)) return { problem: `\`${excerpt(word)}\` with an expansion other than a plain \`$NAME\` whose name starts with a letter` }
  const end = braced ? close + 1 : at + 1 + name.length
  if (end === limit || word[end] === '/') return { end }
  return { problem: `\`${excerpt(word)}\`, whose parameter \`$${name}\` is followed by \`${word[end]}\` rather than \`/\` or the end of the word` }
}

// bash and zsh read a newline between `case WORD` and its `in` as a blank.
function readNewline(reader) {
  endWord(reader)
  const awaitsIn = reader.head === 'case' && reader.words === 2
  emit(reader, awaitsIn ? ' ' : '\n', reader.index + 1)
  reader.isCommandStart = !awaitsIn
  for (const heredoc of reader.heredocs.splice(0)) readHeredocBody(reader, heredoc)
  if (!awaitsIn && !reader.isSubstitution && reader.subshells === 0) reader.boundary = reader.out.length
}

// A backslash makes the character after it literal. readShell has deleted each backslash-newline the shell deletes.
function readEscape(reader) {
  const { source, index } = reader
  const next = source[index + 1]
  if (next === undefined) return appendWord(reader, { text: '\\', end: index + 1 })
  return appendWord(reader, { text: STAND_INS.get(next) ?? `\\${next}`, end: index + 2 })
}

function readComment(reader) {
  const end = lineEnd(reader.source, reader.index)
  keepContinuations(reader, reader.index, end)
  emit(reader, reader.source.slice(reader.index, end), end)
}

function readSingleQuoted(reader) {
  const { source, index } = reader
  const close = source.indexOf("'", index + 1)
  if (close < 0) stopReading('a quote with no closing quote')
  keepContinuations(reader, index, close)
  return appendWord(reader, { text: `'${standingIn(source.slice(index + 1, close), SINGLE_QUOTED_LITERALS)}'`, end: close + 1 })
}

function readDoubleQuoted(reader) {
  const { source, index } = reader
  let text = '"'
  let at = index + 1
  while (at < source.length && source[at] !== '"') {
    const piece = doubleQuotedPiece(reader, at)
    text += piece.text
    at = piece.end
  }
  if (at >= source.length) stopReading('a quote with no closing quote')
  return appendWord(reader, { text: `${text}"`, end: at + 1 })
}

function doubleQuotedPiece(reader, at) {
  const char = reader.source[at]
  if (char === '\\') return { text: doubleQuotedEscape(reader.source[at + 1]), end: Math.min(at + 2, reader.source.length) }
  if (char === '$' || char === '`') return expansionPiece(reader, at, true)
  const piece = plainPiece(reader, at)
  return { text: standingIn(piece.text, DOUBLE_QUOTED_LITERALS), end: piece.end }
}

// Inside double quotes a backslash escapes only `$`, a backquote, `"`, `\` and a newline. The tokenizer drops every
// backslash there, so one before any other character is written doubled to stay in the word.
function doubleQuotedEscape(next) {
  if (next === undefined) return '\\\\'
  if (next === '$' || next === '`') return STAND_INS.get(next)
  if (next === '"' || next === '\\') return `\\${next}`
  return `\\\\${standingIn(next, DOUBLE_QUOTED_LITERALS)}`
}

// The text a `$` or a backquote at `at` stands for: a placeholder for a command substitution, the expansion itself for
// a parameter the guard can name, and a stand-in for a `$` that starts no expansion. A bare `$NAME` is written braced,
// so a quote or backslash the tokenizer drops after it cannot join the next characters to the name.
function expansionPiece(reader, at, isDoubleQuoted) {
  const { source } = reader
  if (source[at] === '`') return backquotePiece(reader, at)
  const next = source[at + 1]
  if (next === '(') {
    if (source[at + 2] === '(' && isArithmetic(reader, at + 2)) return opaquePiece(reader, at, at + 1, '(', ')', 'the arithmetic expansion `$((…))`')
    return substitutionPiece(reader, at, at + 2)
  }
  if (next === '{') return parameterPiece(reader, at, isDoubleQuoted)
  if (next === "'" && !isDoubleQuoted) {
    noteStop(reader, "`$'…'` quoting")
    const close = /^'(?:[^'\\]|\\[\s\S])*'/.exec(source.slice(at + 1))
    if (close === null) stopReading('a quote with no closing quote')
    const end = at + 1 + close[0].length
    keepContinuations(reader, at, end - 1)
    return { text: opaquePart(source.slice(at, end)), end }
  }
  if (next === '"' && !isDoubleQuoted) {
    noteStop(reader, '`$"…"` quoting, which bash and zsh read apart')
    let end = at + 2
    const placeholders = []
    while (end < source.length && source[end] !== '"') {
      const piece = doubleQuotedPiece(reader, end)
      if (piece.text.includes(EXPANSION_START)) placeholders.push(piece.text)
      end = piece.end
    }
    if (end >= source.length) stopReading('a quote with no closing quote')
    return { text: `${opaquePart(source.slice(at, end + 1))}${placeholders.join('')}`, end: end + 1 }
  }
  if (next === '[') return opaquePiece(reader, at, at + 1, '[', ']', 'the arithmetic expansion `$[…]`')
  if (next !== undefined && '+=~^'.includes(next)) return zshExpansionPiece(reader, at, at + 2, `zsh's \`$${next}\` expansion flag`, isDoubleQuoted)
  if (next === '#') {
    if (/[A-Za-z_{]/.test(source[at + 2] ?? '')) return zshExpansionPiece(reader, at, at + 2, "zsh's `$#` length expansion", isDoubleQuoted)
    return { text: '$#', end: at + 2 }
  }
  VARIABLE_NAME.lastIndex = at + 1
  const name = VARIABLE_NAME.exec(source)?.[0]
  if (name === undefined) return { text: STAND_INS.get('$'), end: at + 1 }
  if (source[at + 1 + name.length] === '[') return opaquePiece(reader, at, at + 1 + name.length, '[', ']', `zsh's subscript \`$${name}[…]\``)
  if (/^\d$/.test(name) && /\d/.test(source[at + 2] ?? '')) {
    noteStop(reader, `\`$${name}${source[at + 2]}\`, a positional parameter bash and zsh read apart`)
    const digits = /^\d+/.exec(source.slice(at + 1))[0]
    return { text: opaquePart(source.slice(at, at + 1 + digits.length)), end: at + 1 + digits.length }
  }
  return { text: `\${${name}}`, end: at + 1 + name.length }
}

function zshExpansionPiece(reader, at, from, construct, isDoubleQuoted) {
  const { source } = reader
  let start = from
  while ('+=~^#'.includes(source[start] ?? 'x')) start++
  if (source[start] === '{') return opaquePiece(reader, at, start, '{', '}', construct, 0, isDoubleQuoted)
  noteStop(reader, construct)
  VARIABLE_NAME.lastIndex = start
  const name = VARIABLE_NAME.exec(source)?.[0] ?? ''
  return { text: opaquePart(source.slice(at, start + name.length)), end: start + name.length }
}

// bash and zsh read an operator or a flag in a parameter expansion as arithmetic, a pattern or a word, none of which
// the reader follows.
function parameterPiece(reader, at, isDoubleQuoted) {
  const close = reader.source.indexOf('}', at + 2)
  if (close < 0 || !SIMPLE_PARAMETER.test(reader.source.slice(at + 2, close))) {
    return opaquePiece(reader, at, at + 1, '{', '}', `the parameter expansion \`${excerpt(reader.source.slice(at, close < 0 ? undefined : close + 1))}\`, which holds an operator or a flag`, 0, isDoubleQuoted)
  }
  return { text: reader.source.slice(at, close + 1), end: close + 1 }
}

// A backquote ends at the next one no backslash escapes; the commands inside are read so each construct among them is
// noted. One nested more than MAX_NESTING deep is an opaque part whose commands are not read.
function backquotePiece(reader, at) {
  const { source } = reader
  const close = backquoteClose(source, at + 1)
  if (close < 0) stopReading('a backquote with no closing backquote')
  const expansion = source.slice(at, close + 1)
  if (reader.nesting >= MAX_NESTING) {
    noteStop(reader, NESTING)
    return { text: opaquePart(expansion), end: close + 1 }
  }
  readShell(expansionCommand(expansion), reader.nesting + 1, reader.shared.stops)
  return { text: expansionPlaceholder(expansion), end: close + 1 }
}

// `$(…)`, `<(…)` and `>(…)`: the commands inside are read in full to find the `)` that closes them; one nested more
// than MAX_NESTING deep is an opaque part found by counting parentheses.
function substitutionPiece(reader, at, contentStart, construct) {
  if (construct !== undefined) noteStop(reader, construct)
  if (reader.nesting >= MAX_NESTING) {
    noteStop(reader, NESTING)
    return bracketedPiece(reader, at, contentStart - 1, '(', ')', 0, false) ?? stopReading('an expansion with no `)` to close it')
  }
  const inner = createReader(reader.source, contentStart, true, reader.nesting + 1, reader.shared)
  readCommands(inner)
  return { text: expansionPlaceholder(reader.source.slice(at, inner.index)), end: inner.index }
}

const NESTING = `expansions nested more than ${MAX_NESTING} deep`

// A `(` starts a subshell only where a command may start. zsh reads one inside a word as glob grouping, which bash
// rejects, and `()` and `((` are a function, an anonymous function or arithmetic.
function readOpenParenthesis(reader) {
  const { source, index } = reader
  const empty = /^\([ \t]*\)/.exec(source.slice(index, index + MAX_EXCERPT))
  if (reader.word !== undefined) {
    const construct = `\`(\` inside the word \`${excerpt(reader.word)}(\``
    // A function definition `name()`: its body is read as a brace group the call runs.
    if (empty === null || !FUNCTION_NAME.test(reader.word)) return appendWord(reader, opaquePiece(reader, index, index, '(', ')', construct))
    noteStop(reader, construct)
    endWord(reader)
    return readFunctionBody(reader, index + empty[0].length)
  }
  if (!reader.isCommandStart) {
    // The same with a blank before its `()`, and `function name ()`.
    if (empty !== null && ((reader.words === 1 && FUNCTION_NAME.test(reader.head ?? '')) || (reader.words === 2 && reader.head === 'function'))) {
      noteStop(reader, `the function definition \`${excerpt(reader.head)} ()\``)
      return readFunctionBody(reader, index + empty[0].length)
    }
    return appendWord(reader, opaquePiece(reader, index, index, '(', ')', '`(` where no command starts'))
  }
  if (source[index + 1] === '(' && isArithmetic(reader, index + 1)) {
    const piece = opaquePiece(reader, index, index, '(', ')', 'the arithmetic command `((…))`')
    emit(reader, `: ${piece.text}`, piece.end)
    reader.isCommandStart = false
    return
  }
  if (empty !== null) {
    noteStop(reader, 'an empty `()`, which zsh runs as an anonymous function')
    reader.index = index + empty[0].length
    return
  }
  reader.subshells++
  emit(reader, '(', index + 1)
  reader.isCommandStart = true
}

const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/

// The body after a function definition's `()` is read as a group the call runs.
function readFunctionBody(reader, end) {
  emit(reader, ';', end)
  reader.isCommandStart = true
}

// A `)` that ends a subshell ends a word as well, and a `#` right after it starts a comment. A redirection whose file
// descriptor or `{name}` comes first, or the `}` of a brace group, may follow it with no blank.
const AFTER_SUBSHELL = /^(?:(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})[<>]|\})/
function readCloseParenthesis(reader) {
  const { source, index } = reader
  endWord(reader)
  if (reader.subshells > 0) {
    const isJoined = index + 1 < source.length && !ENDS_WORD.test(source[index + 1]) && source[index + 1] !== '#'
    if (isJoined && !AFTER_SUBSHELL.test(source.slice(index + 1, index + 1 + MAX_EXCERPT))) stopReading('`)` inside a word')
    reader.subshells--
    emit(reader, isJoined ? ') ' : ')', index + 1)
    reader.isCommandStart = false
    return
  }
  if (!reader.isSubstitution) stopReading('a `)` with no `(` before it, as a `case` pattern has')
  reader.index = index + 1
  reader.isClosed = true
}

// A file descriptor number before an operator belongs to it. A digit right after an operator that does not end in `&`
// starts its target, so the operator is written with a blank after it, which keeps the tokenizer from taking the digit
// into the operator. zsh's `!` or `|` after an operator that writes only forces the write.
function readRedirection(reader) {
  const { source, index } = reader
  ZSH_NUMERIC_GLOB.lastIndex = index
  const glob = ZSH_NUMERIC_GLOB.exec(source)
  if (glob !== null) {
    noteStop(reader, "zsh's numeric glob `<…>`")
    return appendWord(reader, { text: opaquePart(glob[0]), end: index + glob[0].length })
  }
  if (reader.word !== undefined && FILE_DESCRIPTOR_WORD.test(reader.word)) reader.word = undefined
  else endWord(reader)
  if ((source[index] === '<' || source[index] === '>') && source[index + 1] === '(') {
    return appendWord(reader, substitutionPiece(reader, index, index + 2, `the process substitution \`${source[index]}(…)\``))
  }
  REDIRECTION_OPERATOR.lastIndex = index
  const operator = REDIRECTION_OPERATOR.exec(source)[0]
  let end = index + operator.length
  const forcing = (/^(?:>|>>|&>|&>>|>&)$/.test(operator) && source[end] === '!') || (/^(?:>>|&>|&>>)$/.test(operator) && source[end] === '|') ? source[end] : undefined
  if (forcing !== undefined) {
    noteStop(reader, `zsh's \`${operator}${forcing}\` redirection`)
    end++
  }
  if (operator === '<<' || operator === '<<-') {
    emit(reader, operator, end)
    return readHeredocDelimiter(reader, operator === '<<-')
  }
  emit(reader, /\d/.test(source[end] ?? '') && !operator.endsWith('&') ? `${operator} ` : operator, end)
}

// The delimiter as the shell matches it, its quotes removed, whether any quote or backslash in it keeps the body from
// being expanded, and whether `<<-` strips the leading tabs of each body line. Where a delimiter holds anything but
// letters, digits and `_`, bash and zsh may end the body on lines the guard does not, so the lines after it may run;
// the body is still read against the delimiter as typed, which is what both compare.
function readHeredocDelimiter(reader, stripsTabs) {
  const { source } = reader
  let at = reader.index
  while (at < source.length && BLANK.test(source[at])) at++
  emit(reader, source.slice(reader.index, at), at)
  let delimiter = ''
  let isQuoted = false
  while (at < source.length && !ENDS_WORD.test(source[at])) {
    const char = source[at]
    if (char === "'" || char === '"') {
      const close = source.indexOf(char, at + 1)
      if (close < 0) stopReading('a quote with no closing quote')
      delimiter += source.slice(at + 1, close)
      isQuoted = true
      at = close + 1
    } else if (char === '\\') {
      delimiter += source[at + 1] ?? ''
      isQuoted = true
      at += 2
    } else {
      delimiter += char
      at++
    }
  }
  const problem = heredocDelimiterProblem(delimiter)
  if (delimiter === '') stopReading(problem)
  if (problem !== undefined) noteStop(reader, problem)
  const end = Math.min(at, source.length)
  emit(reader, source.slice(reader.index, end), end)
  reader.heredocs.push({ delimiter, isQuoted, stripsTabs, chunk: reader.out.length - 1 })
}

const MODELLED_DELIMITER = /^[A-Za-z0-9_]+$/

function heredocDelimiterProblem(delimiter) {
  if (delimiter === '') return 'a `<<` with no delimiter after it'
  if (MODELLED_DELIMITER.test(delimiter)) return undefined
  return `the heredoc delimiter \`${excerpt(visibleText(delimiter))}\` with a character other than a letter, a digit or \`_\``
}

// `text` with every character outside printable ASCII written as its code point, so a tab or a carriage return shows.
const visibleText = text => text.replace(/[^ -~]/gu, character => `\\u{${character.codePointAt(0).toString(16)}}`)

const LEADING_TABS = /^\t+/

// A body ends at the first line that is exactly the delimiter once `<<-` strips its leading tabs, where bash and zsh end
// it. The expansions of a body whose delimiter is unquoted run, so each is kept as a placeholder after the delimiter; a
// body whose delimiter is quoted keeps its backslash-newlines.
function readHeredocBody(reader, { delimiter, isQuoted, stripsTabs, chunk }) {
  const { source } = reader
  const start = reader.index
  let end = source.length
  let next = source.length
  for (let at = start; at < source.length;) {
    const newline = source.indexOf('\n', at)
    const lineStop = newline < 0 ? source.length : newline
    const line = source.slice(at, lineStop)
    if ((stripsTabs ? line.replace(LEADING_TABS, '') : line) === delimiter) {
      end = at
      next = newline < 0 ? source.length : newline + 1
      break
    }
    at = lineStop + 1
  }
  if (isQuoted) keepContinuations(reader, start - 1, next - 1)
  else reader.out[chunk] += bodyExpansions(reader, start, end).join('')
  noteParenthesisInSubstitutionHeredoc(reader, source.slice(start, next))
  reader.index = next
}

// bash 3.2 finds the end of a command substitution without reading the heredocs in it, so a `)` in a body may end the
// substitution there and leave the rest of the body to run as commands: that rest is read as further commands too.
function noteParenthesisInSubstitutionHeredoc(reader, body) {
  if (!reader.isSubstitution || !body.includes(')')) return
  noteStop(reader, 'a heredoc inside a command substitution whose body holds `)`, where bash 3.2 may end the substitution')
  reader.shared.alternates.push(body.slice(body.indexOf(')') + 1))
}

// The placeholders of the expansions in a body from `start` to `end`, each read from the body alone. One that does not
// end inside the body is a syntax error only once the shell expands the body, so it is an opaque part up to the
// body's end and the commands after the body are read as usual.
function bodyExpansions(reader, start, end) {
  const { source, shared } = reader
  const body = { ...reader, source: source.slice(0, end) }
  const pieces = []
  for (let at = start; at < end;) {
    if (source[at] === '\\') {
      at += 2
      continue
    }
    if (source[at] !== '`' && !source.startsWith('$(', at)) {
      at++
      continue
    }
    const known = { stops: shared.stops.length, alternates: shared.alternates.length }
    try {
      const piece = expansionPiece(body, at, true)
      pieces.push(piece.text)
      at = piece.end
    } catch (error) {
      if (!(error instanceof StoppedReading)) throw error
      shared.stops.length = known.stops
      shared.alternates.length = known.alternates
      noteStop(reader, 'an expansion in a heredoc body that runs past the body')
      pieces.push(opaquePart(source.slice(at, end)))
      break
    }
  }
  return pieces
}

function readControlOperator(reader) {
  const { source, index } = reader
  endWord(reader)
  CONTROL_OPERATOR.lastIndex = index
  const operator = CONTROL_OPERATOR.exec(source)[0]
  const isCaseTerminator = operator.length > 1 && operator.startsWith(';')
  const isZshBackground = operator === '&|' || operator === '&!'
  if (isCaseTerminator) noteStop(reader, `the \`case\` terminator \`${operator}\``)
  if (isZshBackground) noteStop(reader, `zsh's \`${operator}\``)
  // A case terminator ends a branch, after which a pattern follows; zsh's `&|` and `&!` run the command in the background.
  emit(reader, isCaseTerminator ? ';' : isZshBackground ? '&' : operator, index + operator.length)
  reader.casePattern = isCaseTerminator
  reader.isCommandStart = true
  if (!reader.isSubstitution && reader.subshells === 0) reader.boundary = reader.out.length
}

function backquoteClose(source, start) {
  for (let index = start; index < source.length; index += source[index] === '\\' ? 2 : 1) if (source[index] === '`') return index
  return -1
}

function lineEnd(command, start) {
  const newline = command.indexOf('\n', start)
  return newline < 0 ? command.length : newline
}

const ANSI_ESCAPE = /\\(?:([abeEfnrtv\\'"?])|([0-7]{1,3})|x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|c(.))/gs
const ANSI_CHARACTERS = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }

// The text a `$'…'` string stands for, cut at a NUL as every argument is.
function decodedAnsiQuote(body) {
  const decoded = body.replace(ANSI_ESCAPE, (_escape, named, octal, hex, unicode, wide, control) => {
    if (named !== undefined) return ANSI_CHARACTERS[named]
    if (control !== undefined) return String.fromCharCode(control.charCodeAt(0) & 0x1f)
    const code = Number.parseInt(octal ?? hex ?? unicode ?? wide, octal === undefined ? 16 : 8)
    return code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })
  return decoded.split('\0')[0]
}

// zsh's chdir changes the directory as cd does.
const DIRECTORY_COMMANDS = new Set(['cd', 'pushd', 'popd', 'chdir'])

const DECLARATIONS = new Set(['export', 'declare', 'typeset', 'local', 'readonly', 'integer', 'float'])
const KEEPS_VALUE = new Set(['export', 'readonly'])
const MODIFIED_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[|\+=)/
const UNKNOWN_VALUE_SETTERS = new Set(['read', 'getopts', 'mapfile', 'readarray'])

// A word that decides what a command runs or where, such as a wrapper's option or value, the directory env -C names or
// a shell's option or command string, is modelled only where the shell passes it as exactly one word.
function noteWordsMadeApart(words, where, places, shell, context) {
  const apart = words.find(word => !makesOneWord(word, places, shell, context))
  if (apart !== undefined) unmodelled(context, `the word \`${excerpt(withoutShapeMarks(apart))}\` ${where}, which the shell may expand into more or fewer than one word`)
}

function simpleCommandReadings(words, shell, context, depth) {
  return [...commandWordReadings(words, shell, context, depth), ...shortFormReadings(words, shell, context, depth)]
}

// zsh runs the words after the `]]` or `}` that ends the condition of a short-form if, while or until as a command of
// their own, which bash rejects, so they are judged as one as well.
function shortFormReadings(words, shell, context, depth) {
  const command = withoutKeywords(words)
  const end = command.findIndex((word, index) => index > 0 && (word === ']]' || word === '}'))
  return end >= 0 && end < command.length - 1 ? simpleCommandReadings(command.slice(end + 1), shell, context, depth) : []
}

// What the words before a command leave the command its name expands to: the assignments, the directories env -C runs
// it in, or undefined where it runs where the shell is, and how many times its name has expanded.
const NO_PREFIX = { env: {}, places: undefined, nameExpansions: 0 }
const MAX_NAME_EXPANSIONS = 4

// The vitest guard's peel also takes command, exec and env, which COMMAND_TABLE does not list.
const UNLISTED_WRAPPERS = new Set(['command', 'exec', 'env'])

// The peel reads words without their shape marks; the assignments, the directory env -C names and the command it leaves
// keep theirs, and only the command word keeps the mark of a quote. The command word is noted once the command itself
// is read, so a construct inside it is the one a refusal names first. The exclusive wrapper runs its command where the
// shell is, with the assignments before it.
function commandWordReadings(words, shell, context, depth, inherited = NO_PREFIX) {
  const shaped = withoutKeywords(words)
  const peeled = peel(shaped.map(withoutShapeMarks))
  const typed = shaped.slice(shaped.length - peeled.argv.length)
  const prefix = shaped.slice(0, shaped.length - typed.length).map(withoutQuotedMarks)
  const assignments = prefix.filter(word => ASSIGNMENT.test(word)).map(splitAssignment)
  const env = { ...inherited.env, ...Object.fromEntries(assignments) }
  const chdir = peeled.chdir === undefined ? undefined : prefix[prefix.findLastIndex(word => ['-C', '--chdir'].includes(withoutShapeMarks(word))) + 1]
  noteWordsMadeApart(prefix.filter(word => !ASSIGNMENT.test(word)), 'before the command it leads to', shell.places, shell, context)
  noteUnlistedWrapper(prefix, context)
  noteDirectoryStackAssignment(assignments.map(([name]) => name), context)
  if ('IFS' in env) unmodelled(context, 'an assignment to IFS, which changes how words split')
  if (!typed.length) {
    assignInShell(shell, Object.entries(env), context)
    return []
  }
  const places = chdir === undefined ? inherited.places : physicalPlaces(chdir, shell, context)
  if (places !== undefined) notePlaces(context, places)
  const wrapped = wrappedCommand(typed, context.wrapper) ?? looselyWrappedCommand(typed, context.wrapper, shell, context)
  if (wrapped !== undefined) return commandWordReadings(wrapped, shell, context, depth, { env, places, nameExpansions: inherited.nameExpansions })
  const command = { argv: typed.map(withoutQuotedMarks), env, places, nameExpansions: inherited.nameExpansions }
  const runsIn = places ?? shell.places
  if (!EXPANDING_COMMAND_WORD.test(withoutShapeMarks(command.argv[0]))) {
    noteClaudeCommand(command.argv, env, shell, context)
    noteDownbeatSetup(command.argv, env, runsIn, shell, context)
  }
  const readings = expandedCommandReadings(command, shell, context, depth)
  noteCommandWord(typed[0], command.argv.slice(1), runsIn, shell, context, env)
  return readings
}

// The subcommands of the Claude Code CLI that change its install or a profile: each with true, or a pattern its next
// word must match.
const CLAUDE_WRITING = new Map([
  ['update', true], ['upgrade', true], ['install', true], ['migrate-installer', true], ['uninstall', true], ['setup-token', true], ['logout', true], ['login', true],
  ['mcp', /^(?:add|add-json|add-from-claude-desktop|remove|rm|reset-project-choices)$/],
  ['config', /^(?:set|add|remove|rm|unset)$/],
  ['plugin', /^(?:install|i|uninstall|remove|rm|enable|disable|update|marketplace)$/],
  ['plugins', /^(?:install|i|uninstall|remove|rm|enable|disable|update|marketplace)$/],
])

/**
 * A run of the Claude Code CLI, by name or by any path or through a package runner (packageRunnerWords), with a
 * subcommand CLAUDE_WRITING lists, unless HOME and CLAUDE_CONFIG_DIR both hold, for that run, only absolute paths that
 * lie at, inside and above no protected root, as a fake HOME in scratch does: a command whose effects the guard does not
 * follow, and a hint the reach gate names.
 */
function noteClaudeCommand(argv, env, shell, context) {
  const typed = argv.map(word => withoutShapeMarks(literalText(word)))
  const [spec, ...rest] = packageRunnerWords(typed) ?? []
  const words = spec === 'claude' || CLAUDE_PACKAGE.test(spec ?? '') ? ['claude', ...rest] : typed
  if (basename(words[0]) !== 'claude') return
  let index = 1
  while (index < words.length && words[index].startsWith('-')) index++
  const [subcommand, next] = [words[index], words[index + 1]]
  const writing = CLAUDE_WRITING.get(subcommand)
  if (writing === undefined || (writing !== true && !writing.test(next ?? ''))) return
  const variables = withAssignments(shell.variables, Object.entries(env), context)
  const isolated = ['$HOME', '$CLAUDE_CONFIG_DIR'].every(word => substitutedValues(word, variables, context).every(expansion => {
    if (!isPath(expansion)) return false
    const value = withoutShapeMarks(literalText(expansion.value))
    return isAbsolute(value) && !nearProtectedRoot(value, context)
  }))
  if (isolated) return
  const shown = `claude ${subcommand}${writing === true ? '' : ` ${next}`}`
  context.claudeWrites.push(`\`${excerpt(shown)}\`, a Claude Code command that changes the ${INSTALL} or a ${PROFILE} unless HOME and CLAUDE_CONFIG_DIR name scratch directories`)
  unfollowed(context, `the Claude Code command \`${excerpt(shown)}\`, whose effects the guard does not follow`)
}

// The package runners that run a package's command, with the subcommand each needs, and their options that take a value.
const PACKAGE_EXECUTORS = new Map([['npx', []], ['bunx', []], ['pnpx', []], ['bun', ['x']], ['pnpm', ['dlx', 'exec']], ['yarn', ['dlx', 'exec']], ['npm', ['exec', 'x']]])
const EXECUTOR_VALUED_OPTIONS = new Set(['-p', '--package', '-c', '--call', '--registry', '--cache', '--userconfig', '-w', '--workspace'])
const CLAUDE_PACKAGE = /^@anthropic-ai\/claude-code(?:@.*)?$/
const TSX_PACKAGE = /^tsx(?:@.*)?$/

// The words a package runner such as npx, bun x, pnpm dlx or npm exec runs, its package or command first, past the
// runner's own options up to an optional `--`; undefined where `words` run none. A -c or --call string is not read.
function packageRunnerWords(words) {
  const subcommands = PACKAGE_EXECUTORS.get(basename(words[0] ?? ''))
  if (subcommands === undefined || (subcommands.length && !subcommands.includes(words[1]))) return undefined
  let index = subcommands.length ? 2 : 1
  for (; index < words.length && words[index].startsWith('-'); index++) {
    if (words[index] === '--') return words.slice(index + 1)
    if (EXECUTOR_VALUED_OPTIONS.has(words[index])) index++
  }
  return words.slice(index)
}

/**
 * A run of Downbeat's `downbeat.ts setup` or `unsetup`, which writes worker definitions into the profile CLAUDE_CONFIG_DIR
 * names, as it is, even empty, or into $HOME/.claude while it is unset: by tsx, node or bun with the script, through a
 * package runner of tsx, or by the script's own path. Unless every directory that may be, for that run, lies at, inside
 * and above no protected root, it is a command whose effects the guard does not follow and a hint the reach gate names.
 */
function noteDownbeatSetup(argv, env, places, shell, context) {
  const typed = argv.map(word => withoutShapeMarks(literalText(word)))
  const [spec, ...rest] = packageRunnerWords(typed) ?? []
  const words = TSX_PACKAGE.test(spec ?? '') ? ['tsx', ...rest] : typed
  const script = ['tsx', 'node', 'bun'].includes(basename(words[0])) ? 1 + scriptIndex(words.slice(1)) : 0
  if (script > 0 || basename(words[0]) === 'downbeat.ts') noteSetupScript(words.slice(script), env, places, shell, context)
}

const DOWNBEAT_SETUP = /\bdownbeat\.ts['"]?\s+((?:un)?setup)\b/

// The words from the downbeat.ts script on: a setup or unsetup that may write into a protected profile is noted.
function noteSetupScript([script, subcommand], env, places, shell, context) {
  if (basename(script ?? '') !== 'downbeat.ts' || (subcommand !== 'setup' && subcommand !== 'unsetup')) return
  if (setupProfiles(env, places, shell, context)?.every(path => !nearProtectedRoot(path, context))) return
  const shown = `downbeat.ts ${subcommand}`
  context.claudeWrites.push(`\`${shown}\`, a Downbeat command that writes worker definitions into a Claude profile unless CLAUDE_CONFIG_DIR, or HOME while CLAUDE_CONFIG_DIR is unset, names a scratch directory`)
  unfollowed(context, `the Downbeat command \`${shown}\`, whose effects the guard does not follow`)
}

const nearProtectedRoot = (path, context) => (context.roots.tolerant(context.overlay.allowance) ?? []).some(root => isWithinFolded(path, root.path) || isWithinFolded(root.path, path))

// The directories `downbeat.ts setup` may write into, run with the assignments `env` in `places`: each value
// CLAUDE_CONFIG_DIR may hold, from each place, and where it may be empty or unset each place and $HOME/.claude from
// each place; undefined where the guard cannot tell one.
function setupProfiles(env, places, shell, context) {
  const variables = withAssignments(shell.variables, Object.entries(env), context)
  const directories = places.filter(isPath).map(place => place.path)
  if (directories.length < places.length) return undefined
  const values = name => substitutedValues(`$${name}`, variables, context).map(expansion => (isPath(expansion) ? withoutShapeMarks(literalText(expansion.value)) : undefined))
  const configured = variables.has('CLAUDE_CONFIG_DIR') ? values('CLAUDE_CONFIG_DIR') : ['']
  const homes = configured.includes('') ? values('HOME') : []
  if ([...configured, ...homes].includes(undefined)) return undefined
  return directories.flatMap(directory => [...configured.map(value => resolve(directory, value)), ...homes.map(home => resolve(directory, home, DEFAULT_PROFILE))])
}

function noteUnlistedWrapper(prefix, context) {
  const wrapper = prefix.map(withoutShapeMarks).find(word => UNLISTED_WRAPPERS.has(word))
  if (wrapper !== undefined) unmodelled(context, unlistedCommandConstruct(wrapper))
}

// A command whose name expands is read as each command the name may expand to, with every rule a typed name meets, and
// as typed where the name may keep a value the guard cannot tell. A name the guard cannot tell at all, as from a
// command substitution, or one that still expands after MAX_NAME_EXPANSIONS, may run any command on its arguments, a
// target command or cd among them, so the call is one that may change a path.
function expandedCommandReadings(command, shell, context, depth) {
  const expansion = commandNameExpansion(command.argv, shell, context)
  if (expansion === undefined) return typedCommandReadings(command, shell, context, depth)
  if (expansion.isUnknown || command.nameExpansions >= MAX_NAME_EXPANSIONS) {
    context.runsTargetCommand = true
    return unknownCommandReadings(command.argv.slice(1), command.places ?? shell.places, shell, context)
  }
  const inherited = { env: command.env, places: command.places, nameExpansions: command.nameExpansions + 1 }
  const expanded = expansion.argvs.flatMap(argv => commandWordReadings(argv, shell, context, depth, inherited))
  return expansion.keepsTyped ? [...expanded, ...typedCommandReadings(command, shell, context, depth)] : expanded
}

/**
 * How the name of the command `argv` expands: `{ argvs, keepsTyped }`, the argument lists it runs, one for each value
 * the variables a literal assignment or a loop set may give it, and whether it may also keep a value the guard cannot
 * tell; `{ isUnknown: true }` when the name cannot be told, as from a command substitution; or undefined when the name
 * substitutes nothing, so it runs as typed.
 */
function commandNameExpansion(argv, shell, context) {
  const [name, ...args] = argv
  if (!/^=|[$~`\uE000]/.test(name)) return undefined
  const expansions = substitutedValues(name, shell.variables, context)
  if (expansions.some(expansion => !isPath(expansion) && expansion.unresolved === UNRESOLVABLE)) return { isUnknown: true }
  const substituted = expansions.filter(expansion => isPath(expansion) && expansion.substitutes)
  if (!substituted.length) return undefined
  return { argvs: substituted.map(({ value }) => [...value.split(BLANKS).filter(Boolean), ...args]), keepsTyped: substituted.length < expansions.length }
}

// The readings of a command run by the name it is typed with.
function typedCommandReadings({ argv, env, places, nameExpansions }, shell, context, depth) {
  const name = withoutShapeMarks(literalText(argv[0]))
  const args = argv.slice(1)
  if (MODIFIED_ASSIGNMENT.test(name)) unmodelled(context, `the assignment \`${excerpt(name)}\``)
  if (PREFIX_WORDS.has(name)) return commandWordReadings(argv.slice(PREFIX_WORDS.get(name)), shell, context, depth, { env, places, nameExpansions })
  if (CODE_RUNNERS.has(name)) return codeStringReadings(CODE_RUNNERS.get(name)(args), shell, context, depth)
  if (DECLARATIONS.has(name)) return declare(shell, name, args, context)
  if (name === 'for') return bindLoopVariable(shell, args, context)
  if (name === 'unset') return addValues(shell, args.filter(isVariableName), [''])
  if (UNKNOWN_VALUE_SETTERS.has(name)) return addValues(shell, args.filter(isVariableName), [undefined])
  if (name === 'printf') addValues(shell, printedVariables(args), [undefined])
  if (DIRECTORY_COMMANDS.has(name)) return changeDirectory(shell, [name, ...args], context, env)
  const entersAutomatically = !args.length && !Object.keys(env).length && mayEnterAutomatically(argv[0], shell, context)
  if (entersAutomatically && isDefiniteDirectory(argv[0], shell, context)) return enterAutomatically(shell, argv[0], context)
  const runsIn = places ?? shell.places
  // A word that may be a directory or a program, such as a script an earlier command made executable, is read both
  // ways: as the program, run where the shell stands, and then as the directory zsh enters.
  if (entersAutomatically) return [...commandArgumentReadings(argv, runsIn, shell, { context, env, depth }), ...enterAutomatically(shell, argv[0], context)]
  if (SOURCING_COMMANDS.has(name)) {
    const sourced = sourcedReadings(args, runsIn, shell, context, depth)
    if (sourced !== undefined) return sourced
  }
  if (isExpandedCommandName(argv[0])) {
    context.runsTargetCommand = true
    return unknownCommandReadings(argv, runsIn, shell, context)
  }
  return commandArgumentReadings(argv, runsIn, shell, { context, env, depth })
}

// The words that only lead into the command after them, such as a function's name or zsh's noglob, with how many
// words they take; and the commands whose arguments hold code, with the code each runs. COMMAND_TABLE lists none of
// these, but the commands they lead to are judged as well, so a denial can name the path one reaches.
const PREFIX_WORDS = new Map([['function', 2], ['coproc', 1], ['nocorrect', 1], ['noglob', 1], ['builtin', 1], ['-', 1], ['repeat', 2]])
const CODE_RUNNERS = new Map([['eval', args => args.join(' ')], ['trap', args => args[0] ?? '']])

function codeStringReadings(code, shell, context, depth) {
  if (depth >= MAX_SHELL_DEPTH) return [unresolvedReading(UNRESOLVABLE, `the paths \`${code}\` changes, a command nested more than ${MAX_SHELL_DEPTH} deep`)]
  return shellReadings(withoutShapeMarks(literalText(code)), shell.places, context, shell.variables, depth + 1)
}

// `for` is the reserved word that opens a loop, whose variable the guard follows; a quoted one is a command name.
const LOOP_KEYWORD = 'for'
const EXPANDING_COMMAND_WORD = /^[~=]|[$`\uE000]/
const GLOB_OR_BRACE_CHARACTER = /[*?[\]{}]/

/**
 * Notes the command word `word`, typed with its marks, as not modelled unless it is a literal name COMMAND_TABLE lists
 * and the words after it, `args`, meet its entry's rule, an absolute path to such a name in a system tool directory, or
 * an absolute or ./ path to a program inside the directory the call starts in or one the shell may be in that is not
 * inside and does not hold a protected root. `places` are the directories the command runs in. A command whose effects
 * the guard does not follow, git and the interpreters among them, counts near a protected root even in a call whose
 * text holds no `>` and names no target command; so does any other construct a command word holds, but for a shell
 * builtin that changes no file.
 */
function noteCommandWord(word, args, places, shell, context, env = {}) {
  const problem = commandWordProblem(word, places, context)
  const name = tableName(word)
  const ruleProblem = problem === undefined ? COMMAND_TABLE.get(name)?.(args, places, shell, context) : undefined
  for (const construct of [problem, ruleProblem]) if (construct !== undefined) unmodelled(context, construct)
  if (word === LOOP_KEYWORD) return
  if (isProgramPath(word)) context.programWords.add(literalText(withoutShapeMarks(withoutQuotedMarks(word))))
  if (SCRIPT_RUNNERS.has(commandName(name))) noteUnlistedScript(commandName(name), args, places, shell, context)
  const runner = [name, commandName(name)].find(candidate => OUT_OF_SCOPE_RUNNERS.includes(candidate))
  if (runner !== undefined) noteRunner(runner, args, places, shell, context, env)
  else if (ruleProblem !== undefined) unfollowed(context, ruleProblem)
  else if (problem !== undefined && !FILELESS_BUILTINS.has(name) && !isProgramPath(word)) unfollowed(context, problem)
}

/**
 * A command whose effects the guard does not follow counts near a protected root, but for one that only reads: git with
 * a subcommand that reads, and an interpreter running code from the call's own text, such as `python3 -c` or
 * `node -e`, or a script that only reads (readsOnlyScript), whose code the decision then reads as the call's own.
 * Any other interpreter running a script file, and npx, npm, pnpm and bun, always count.
 */
function noteRunner(runner, typedArgs, places, shell, context, env) {
  const args = typedArgs.map(arg => withoutShapeMarks(literalText(arg)))
  const construct = `the command \`${runner}\`, whose effects the guard does not follow`
  if (INLINE_CODE_RUNNERS.has(runner)) noteCodeWords(typedArgs, shell, context)
  if (runner === 'git') {
    const subcommand = gitSubcommand(args)
    if (!isReadingGitCall(subcommand, args)) unfollowed(context, subcommand === undefined ? construct : `the command \`git ${excerpt(subcommand)}\`, whose effects the guard does not follow`)
    return
  }
  if (INLINE_CODE_RUNNERS.has(runner) && (runsInlineCode(args) || readsOnlyScript(typedArgs[scriptIndex(args)], places, shell, context))) context.inlineRunners.push(construct)
  else unfollowed(context, construct)
  if (PACKAGE_RUNNERS.has(runner)) notePackageScripts(runner, args, places, shell, context, env)
}

const PACKAGE_RUNNERS = new Set(['npm', 'pnpm', 'bun', 'yarn'])
const LIFECYCLE_COMMANDS = new Set(['test', 't', 'tst', 'start', 'stop', 'restart'])
const INSTALLING_COMMANDS = new Set(['install', 'i', 'ci', 'add', 'rebuild'])

/**
 * The package.json scripts a package manager runs, read from each directory the command runs in, whose command
 * strings the reach gate reads as shell text: `run NAME` (and its pre and post scripts), test, start, stop and restart,
 * any other first word of pnpm and yarn, and the install scripts of an install. A script that runs `downbeat.ts setup`
 * is judged as that command, run with the package manager's own assignments `env`.
 */
function notePackageScripts(runner, args, places, shell, context, env) {
  const words = args.filter(word => !word.startsWith('-'))
  const [first, second] = words
  let names = []
  if (first === 'run' || first === 'run-script' || first === 'rum' || first === 'urn') names = second === undefined ? [] : [second]
  else if (LIFECYCLE_COMMANDS.has(first)) names = [first === 't' || first === 'tst' ? 'test' : first]
  else if (INSTALLING_COMMANDS.has(first) || (first === undefined && runner !== 'npm')) names = ['preinstall', 'install', 'postinstall', 'prepare']
  else if (first !== undefined && (runner === 'pnpm' || runner === 'yarn')) names = [first]
  if (!names.length) return
  names = names.flatMap(name => [`pre${name}`, name, `post${name}`])
  for (const place of (places ?? []).filter(isPath)) {
    const text = scriptText(join(place.path, 'package.json'), context.overlay.allowance)
    if (text === undefined) continue
    let scripts
    try { scripts = JSON.parse(text)?.scripts } catch { continue }
    if (scripts === null || typeof scripts !== 'object') continue
    for (const name of names.filter(candidate => typeof scripts[candidate] === 'string')) {
      context.scriptTexts.push({ text: scripts[name] })
      const setup = DOWNBEAT_SETUP.exec(scripts[name])
      if (setup !== null) noteSetupScript(['downbeat.ts', setup[1]], env, [place], shell, context)
    }
  }
}

// Where an interpreter's script operand stands among its words, after its options; -1 where there is none.
function scriptIndex(args) {
  for (let index = 0; index < args.length; index++) {
    const word = args[index]
    if (word === '--') return index + 1 < args.length ? index + 1 : -1
    if (!word.startsWith('-')) return index
    if (INTERPRETER_VALUED_OPTIONS.has(word)) index++
  }
  return -1
}

const MAX_SCRIPT_BYTES = 256 * 1024

/**
 * Whether an interpreter running the script `typed` in `places` runs code that only reads: a file no earlier command of
 * the call changes, of at most MAX_SCRIPT_BYTES, whose code holds no write codeWrites reads, or one an earlier command
 * writes from a heredoc in the call's text, whose code is then that text; and in either case code that loads no module
 * by a path, beside the script or computed, and runs no code it builds. The code of a script on disk that writes but
 * loads no such module goes to the reach gate, with the literals its every write names where codeWrites finds them.
 */
function readsOnlyScript(typed, places, shell, context) {
  const value = typed === undefined ? undefined : singleLiteral(typed, shell, context)
  if (value === undefined || value === '' || hasGlob(value)) return false
  const paths = isAbsolute(value) ? [resolve(value)] : (places ?? []).filter(isPath).map(place => resolve(place.path, value))
  let readsOnly = paths.length > 0
  const roots = context.roots.tolerant(context.overlay.allowance) ?? []
  for (const path of paths) {
    // A script inside a protected root, such as the plugin's own, is that root's code, which may change it.
    if (roots.some(root => isWithinFolded(path, root.path) || isWithinFolded(realPathOrUndefined(path) ?? path, root.path))) {
      readsOnly = false
      continue
    }
    if (isChangedAt(path, context.overlay)) {
      readsOnly &&= isHeredocScript(path, context.text) && !loadsLocalCode(context.text, dirname(path), context.overlay.allowance)
      continue
    }
    const code = scriptText(path, context.overlay.allowance)
    if (code === undefined || loadsLocalCode(code, dirname(path), context.overlay.allowance)) {
      readsOnly = false
      continue
    }
    const writes = codeWrites(code)
    if (writes === undefined) continue
    readsOnly = false
    context.scriptTexts.push({ text: code, literals: writes.literals })
  }
  return readsOnly
}

// The script operand of an interpreter the command table does not list, such as ruby or perl, whose code the reach
// gate reads where the guard can read it: its first operand after its options, unless code its -e option gives runs.
const SCRIPT_RUNNERS = new Set(['ruby', 'perl', 'php', 'python', 'python2', 'deno', 'lua', 'Rscript'])
// source and `.` run a script in the shell itself.
const SOURCING_COMMANDS = new Set(['source', '.'])

function noteUnlistedScript(name, args, places, shell, context) {
  const words = args.map(arg => withoutShapeMarks(literalText(arg)))
  if (words.some(word => /^-[A-Za-z]*[eE]$|^--eval/.test(word))) return
  const index = words.findIndex(word => !word.startsWith('-') && !(name === 'deno' && word === 'run'))
  const texts = index < 0 ? undefined : scriptTexts(args[index], places, shell, context)
  for (const text of texts ?? []) context.scriptTexts.push({ text })
}

function scriptText(path, allowance) {
  spend(allowance)
  try {
    const stats = statSync(path)
    if (!stats.isFile() || stats.size > MAX_SCRIPT_BYTES) return undefined
    const text = readFileSync(path, 'utf8')
    spendOnCharacters(allowance, text.length)
    return text
  } catch {
    return undefined
  }
}

// The body of the heredoc a command of the call writes `path` from, or undefined: as typed when its delimiter is
// quoted, and otherwise as the shell writes it, each `$NAME` or `${NAME}` whose value `variables` gives as one plain
// word replaced by that value (the name of any other added to `kept`) and the backslashes the shell drops dropped.
const BODY_PARAMETER = /(?<!\\)((?:\\\\)*)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g
function heredocBodyFor(path, text, variables, kept) {
  const name = escapedPattern(basename(path))
  const target = String.raw`(?:>|\btee(?:[ \t]+-a)?)[ \t]*["']?[^\s;&|<>'"]*(?:^|\/|["'])?${name}(?=["'\s;&|)]|$)`
  const line = new RegExp(String.raw`(?:^|\n)([^\n]*${target}[^\n]*<<[^\n]*|[^\n]*<<[^\n]*${target}[^\n]*)\n`).exec(text)
  const delimiter = line === null ? null : /<<(-?)[ \t]*(["']?)([A-Za-z0-9_.-]+)\2/.exec(line[1])
  if (delimiter === null) return undefined
  const start = line.index + line[0].length
  const lines = text.slice(start).split('\n')
  const end = lines.findIndex(each => (delimiter[1] ? each.replace(/^\t+/, '') : each) === delimiter[3])
  if (end < 0) return undefined
  const body = lines.slice(0, end).join('\n')
  if (delimiter[2]) return body
  return writtenParameters(body, BODY_PARAMETER, variables, kept).replace(/\\([$`\\\n])/g, (_match, next) => (next === '\n' ? '' : next))
}

// Whether the text writes the script at `path` from a heredoc: a `>` or tee to a word ending in its name on the line
// that opens the heredoc.
function isHeredocScript(path, text) {
  const name = escapedPattern(basename(path))
  const target = String.raw`(?:>|\btee(?:[ \t]+-a)?)[ \t]*["']?[^\s;&|<>'"]*(?:^|\/|["'])?${name}(?=["'\s;&|)]|$)`
  return new RegExp(String.raw`(?:^|\n)[^\n]*${target}[^\n]*<<|(?:^|\n)[^\n]*<<[^\n]*${target}`).test(text)
}

// Code that loads a module by a path or computes what it loads, or runs code it builds: a JavaScript import or require
// of a relative or absolute path or of an expression, eval, new Function or vm, Python's relative imports, importlib,
// runpy, exec or compile, sys.path, and a Python import of a module beside the script.
const LOCAL_CODE = /\bfrom\s*['"`](?:\.{1,2}\/|\/)|(?<![\w.$])import\s*['"`](?:\.{1,2}\/|\/)|(?<![\w.$])(?:require|import)\s*\(\s*(?!['"`][^'"`$\n]*['"`]\s*[,)])|(?<![\w.$])(?:require|import)\s*\(\s*['"`](?:\.{1,2}\/|\/)|(?<![\w.$])(?:eval|exec|compile|__import__)\s*\(|\bnew\s+Function\b|\bvm\.\w|\b(?:importlib|runpy)\b|\bsys\.path\b|^[ \t]*from[ \t]+\./m
const PYTHON_IMPORT = /^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import\b|import[ \t]+([\w.]+(?:[ \t]*,[ \t]*[\w.]+)*))/gm

function loadsLocalCode(code, directory, allowance) {
  spendOnCharacters(allowance, code.length)
  if (LOCAL_CODE.test(code)) return true
  for (const [, from, list] of code.matchAll(PYTHON_IMPORT)) {
    for (const module of (from ?? list).split(',')) {
      const top = module.trim().split('.')[0]
      spend(allowance)
      if (top !== '' && (entryExists(join(directory, `${top}.py`)) || isDirectory(join(directory, top)))) return true
    }
  }
  return false
}

const INLINE_CODE_RUNNERS = new Set(['python3', 'node', 'tsx', 'bun'])
const INLINE_CODE_OPTIONS = new Set(['-c', '-e', '--eval', '-p', '--print', '-'])
const INTERPRETER_VALUED_OPTIONS = new Set(['-W', '-X', '--import', '-r', '--require', '--loader', '--experimental-loader', '--conditions', '-C', '--input-type', '--env-file'])

// The modules --import, --require or --loader name, as typed and as each value their variables may hold, which the
// interpreter loads rather than writes, so the reach gate does not read them as hints. The script it runs stays a word
// the gate reads: a script in a profile or the plugin may write where it lies.
function noteCodeWords(typedArgs, shell, context) {
  const note = typed => {
    context.codeWords.add(withoutShapeMarks(literalText(typed)))
    for (const value of substitutedValues(typed, shell.variables, context)) if (isPath(value)) context.codeWords.add(withoutShapeMarks(literalText(value.value)))
  }
  for (let index = 0; index < typedArgs.length; index++) {
    const word = withoutShapeMarks(literalText(typedArgs[index]))
    if (INLINE_CODE_OPTIONS.has(word) || /^-[A-Za-z]*c$/.test(word) || word === '--' || !word.startsWith('-')) return
    if (INTERPRETER_VALUED_OPTIONS.has(word)) {
      if (CODE_LOADING_OPTIONS.has(word) && typedArgs[index + 1] !== undefined) note(typedArgs[index + 1])
      index++
    }
  }
}

const CODE_LOADING_OPTIONS = new Set(['--import', '-r', '--require', '--loader', '--experimental-loader'])

// Whether the interpreter runs code its words or the call's text hold: a -c, -e, --eval, -p or --print, a `-` that
// reads standard input, or no script operand at all, as with a heredoc.
function runsInlineCode(args) {
  for (let index = 0; index < args.length; index++) {
    const word = args[index]
    if (INLINE_CODE_OPTIONS.has(word) || word.startsWith('--eval=') || word.startsWith('--print=') || /^-[A-Za-z]*c$/.test(word)) return true
    if (word === '--') return index + 1 >= args.length
    if (!word.startsWith('-')) return false
    if (INTERPRETER_VALUED_OPTIONS.has(word)) index++
  }
  return true
}

const GIT_VALUED_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'])
const GIT_FLAGS = new Set(['--no-pager', '-P', '--paginate', '-p', '--bare', '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--no-advice'])

// git's subcommand, after its global options, with --version and --help read as the subcommands they stand for;
// undefined when an option the guard does not know comes first.
function gitSubcommand(args) {
  for (let index = 0; index < args.length; index++) {
    const word = args[index]
    if (word === '--version') return 'version'
    if (word === '--help' || word === '-h') return 'help'
    if (!word.startsWith('-')) return word
    if (GIT_VALUED_OPTIONS.has(word)) index++
    else if (!GIT_FLAGS.has(word) && ![...GIT_VALUED_OPTIONS].some(option => option.startsWith('--') && word.startsWith(`${option}=`))) return undefined
  }
  return undefined
}

const GIT_READING = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'ls-remote', 'blame', 'grep', 'describe', 'cat-file', 'merge-base', 'shortlog', 'for-each-ref', 'rev-list', 'name-rev', 'show-ref', 'check-ignore', 'check-attr', 'var', 'version', 'help', 'whatchanged', 'count-objects', 'diff-tree', 'diff-files', 'diff-index', 'range-diff', 'cherry', 'show-branch', 'verify-commit', 'verify-tag'])
const GIT_LISTING = new Map([
  ['branch', /^(?:--list|-l|-a|--all|-r|--remotes|-v|-vv|--verbose|--show-current|--contains|--no-contains|--merged|--no-merged|--points-at|--format(?:=.*)?|--sort(?:=.*)?|--color(?:=.*)?|--no-color|--column(?:=.*)?|--no-column)$/],
  ['tag', /^(?:--list|-l|-n\d*|--contains|--no-contains|--merged|--no-merged|--points-at|--format(?:=.*)?|--sort(?:=.*)?)$/],
  ['remote', /^(?:-v|--verbose|show|get-url)$/],
  ['stash', /^(?:list|show)$/],
  ['worktree', /^list$/],
  ['reflog', /^show$/],
  ['config', /^(?:--get|--get-all|--get-regexp|--get-urlmatch|-l|--list|--show-origin|--show-scope|--global|--local|--system|--name-only|-z|--null|--type(?:=.*)?|--bool|--int|--path)$/],
])

// A git call that changes no file: a subcommand that only reads with no --output option, or one that lists, such as
// git branch --show-current or git config --get.
function isReadingGitCall(subcommand, args) {
  // A configuration given on the command line, such as -c core.pager=CMD or an alias, may run a command.
  const before = args.slice(0, Math.max(0, args.indexOf(subcommand)))
  if (subcommand === undefined || args.some(word => /^--output(?:=|$)/.test(word)) || before.some(word => /^(?:-c|--config-env(?:=.*)?|--exec-path(?:=.*)?)$/.test(word))) return false
  if (GIT_READING.has(subcommand)) return true
  // hash-object prints an object's id and writes it to the repository only with -w.
  if (subcommand === 'hash-object') return !args.slice(args.indexOf(subcommand) + 1).some(word => /^-[A-Za-z]*w|^--stdin-paths$/.test(word))
  const listing = GIT_LISTING.get(subcommand)
  if (listing === undefined) return false
  const rest = args.slice(args.indexOf(subcommand) + 1)
  if (subcommand === 'config') return rest.some(word => /^(?:--get|--get-all|--get-regexp|--get-urlmatch|-l|--list)$/.test(word)) && rest.every(word => !word.startsWith('-') || listing.test(word))
  if (subcommand === 'branch' || subcommand === 'tag') return rest.every(word => listing.test(word)) && (subcommand === 'branch' || rest.some(word => /^(?:--list|-l)$/.test(word)) || !rest.length)
  // git stash with no subcommand pushes a stash, which changes the working tree.
  return (!rest.length && subcommand !== 'stash') || listing.test(rest[0])
}

/**
 * The paths interpreter code in `text` may write, remove, move, link or make: `{ literals }`, each a string literal a
 * call such as open(…, 'w'), writeFileSync(…), os.remove(…) or shutil.copy(…) takes as a path, or `{ unknown: true }`
 * once such a call takes an expression or the code runs a command or a write the scan does not read; undefined when
 * the code holds none. The text is read with no regard to the shell's quoting.
 */
function codeWrites(text) {
  const literals = []
  if (CODE_RUNS.test(text) || PATH_METHOD_WRITES.test(text) || CODE_UNKNOWN_WRITES.test(text) || CODE_HIDDEN_WRITES.test(text) || methodWritesPath(text)) return { unknown: true }
  for (const match of text.matchAll(CODE_WRITES)) {
    const args = callArguments(text, match.index + match[0].length)
    const isOpen = /^(?:open|io\.open|codecs\.open)\s*\($/.test(match[0])
    if (isOpen) {
      const mode = args[1] ?? args.find(arg => /^mode\s*=/.test(arg))?.replace(/^mode\s*=\s*/, '')
      if (mode === undefined) continue
      const literalMode = stringLiteral(mode)
      if (literalMode !== undefined && !/[wax+]/.test(literalMode)) continue
    }
    const paths = isOpen || ONE_PATH_WRITES.test(match[0]) ? args.slice(0, 1) : args.slice(0, 2)
    for (const arg of paths) {
      const values = argumentLiterals(text, arg)
      if (values === undefined) return { unknown: true }
      literals.push(...values)
    }
  }
  return literals.length ? { literals } : undefined
}

const CODE_WRITES = /(?<![\w.])(?:(?:io|codecs)\.)?open\s*\(|\bos\.(?:remove|unlink|rename|renames|replace|makedirs|mkdir|rmdir|removedirs|symlink|link|chmod|lchmod|chown|lchown|truncate|utime|mkfifo|mknod)\s*\(|\bshutil\.(?:copy|copy2|copyfile|copytree|copymode|copystat|move|rmtree|chown)\s*\(|\b(?:writeFile|appendFile|createWriteStream|rm|unlink|rename|mkdir|rmdir|symlink|link|copyFile|cp|truncate|chmod|chown|lchown|utimes|lutimes|outputFile|outputJson|writeJson|remove|ensureDir|ensureFile|emptyDir|move|copy|rmtree|copyfile|copytree|copy2|makedirs|removedirs|renames)(?:Sync)?\s*\(|\bBun\.write\s*\(/g
const ONE_PATH_WRITES = /^(?:os\.(?:remove|unlink|makedirs|mkdir|rmdir|removedirs|chmod|lchmod|chown|lchown|truncate|utime|mkfifo|mknod)|shutil\.(?:rmtree|chown)|(?:writeFile|appendFile|createWriteStream|rm|unlink|mkdir|rmdir|truncate|chmod|chown|lchown|utimes|lutimes|outputFile|outputJson|writeJson|remove|ensureDir|ensureFile|emptyDir|rmtree|makedirs|removedirs)(?:Sync)?|Bun\.write)\s*\($/
const CODE_RUNS = /\b(?:child_process|subprocess|execSync|execFileSync|spawnSync|execa|os\.system|os\.popen|os\.exec\w*|os\.spawn\w*|pty\.spawn|Popen|Bun\.spawn\w*|Bun\.\$)\b|(?<![\w.])(?:spawn|exec|execFile|fork)\s*\(/
// Writes the scan does not follow to a literal: a descriptor or handle opened for writing, a directory change, an archive
// unpacked, a file rewritten in place or a database opened, which make the code's effects unknown.
// Writes the scan cannot follow to a literal because the code reaches a function that writes by another name: a module
// that writes imported under another name or a writing function imported from it, a dynamic lookup such as
// __import__, getattr or fs[...], a renamed destructuring of fs or child_process, a writing function taken without a
// call, or an archive or compressed file opened.
const CODE_HIDDEN_WRITES = new RegExp([
  String.raw`\bimport[ \t]+(?:os|shutil|subprocess|pathlib|zipfile|tarfile|tempfile|io|gzip|bz2|lzma)\b[\w.]*[ \t]+as\b`,
  String.raw`\bfrom[ \t]+(?:os|shutil|subprocess|pathlib|zipfile|tarfile|tempfile|io|gzip|bz2|lzma)[ \t]+import[ \t]+(?:\(?[ \t]*\*|[^\n;]*\b(?:rmtree|copy\w*|move|remove\w*|unlink|rename\w*|replace|makedirs|mkdir|rmdir|symlink|link|chmod|lchmod|chown|lchown|truncate|utime|system|popen|run|call|check_call|check_output|Popen|ZipFile|TarFile|open|fdopen|mkstemp|mkdtemp|NamedTemporaryFile|spawn\w*|exec\w*|chdir)\b)`,
  String.raw`\b__import__\b|\bgetattr\s*\(|\bimportlib\b|\bglobals\s*\(\s*\)|\bvars\s*\(\s*\w`,
  String.raw`(?:\b(?:fs|fsp|fse|os|shutil|promises)|\brequire\s*\(\s*['"\x60](?:node:)?(?:fs|fs\/promises|fs-extra|child_process)['"\x60]\s*\))\s*\[`,
  String.raw`\{[^{}]*\b\w+\s*:\s*\w+[^{}]*\}\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*['"\x60](?:node:)?(?:fs|fs\/promises|fs-extra|child_process)['"\x60]`,
  String.raw`\bimport\s*\{[^}]*\bas\b[^}]*\}\s*from\s*['"\x60](?:node:)?(?:fs|fs\/promises|fs-extra|child_process)['"\x60]`,
  String.raw`\b(?:os|shutil|fs|fsp|fse|subprocess|child_process)\.(?:remove|unlink|rename|renames|replace|makedirs|mkdir|rmdir|removedirs|symlink|link|chmod|chown|truncate|utime|rmtree|copy\w*|move|writeFile\w*|appendFile\w*|createWriteStream|rm\w*|cp\w*|system|popen|run|call|check_call|check_output|Popen|exec\w*|spawn\w*)\b(?!\s*\()`,
  String.raw`\b(?:ZipFile|TarFile|tarfile\.open|gzip\.open|bz2\.open|lzma\.open)\s*\(`,
].join('|'))
const CODE_UNKNOWN_WRITES = /\bos\.(?:open|fdopen|chdir|fchdir|replace)\s*\(|\b(?:openSync|writeSync|writevSync|ftruncateSync|fchmodSync|fchownSync|futimesSync|opendirSync)\b|\bfs\.(?:open|write|writev|ftruncate)\b|\bpromises\b|\b(?:chdir|extractall|extract|unpack_archive|make_archive|copyfileobj|savefig|to_csv|to_json|to_parquet|to_excel)\s*\(|\bfileinput\b|\bsqlite3\b|\b(?:dbm|shelve)\.open\b|\bcwd\s*[=:]/

// A method that opens a file for writing, such as Path.open('w'), or moves one, such as Path.replace(target) or
// Path.rename(target), which takes one argument where str.replace takes two.
function methodWritesPath(text) {
  for (const match of text.matchAll(/\.(open|replace|rename)\s*\(/g)) {
    const args = callArguments(text, match.index + match[0].length)
    if (match[1] !== 'open') {
      if (args.length === 1) return true
      continue
    }
    for (const arg of args) {
      const mode = stringLiteral(arg.replace(/^mode\s*=\s*/, ''))
      if (mode === undefined ? /^mode\s*=/.test(arg) : /^[rwabtxU+]{1,4}$/.test(mode) && /[wax+]/.test(mode)) return true
    }
  }
  return false
}

const PATH_METHOD_WRITES = /\.(?:write_text|write_bytes|touch|unlink|rmdir|symlink_to|hardlink_to|lchmod|link_to)\s*\(|(?<!os)\.(?:mkdir|chmod|rename)\s*\(\s*(?:\)|[a-z_]+\s*=|0o)/

// The literals an argument may be: its own, or for a plain name, the literal of every assignment to that name the text
// holds, such as `p = 'src/a.ts'` before `open(p, 'w')`; undefined for anything else.
function argumentLiterals(text, arg, depth = 0) {
  const literal = stringLiteral(arg)
  if (literal !== undefined) return [literal]
  if (depth >= MAX_VALUE_NESTING) return undefined
  // os.path.join or path.join of arguments that are each such literals joins them, as the call would.
  const joined = /^(?:os\.path\.join|posixpath\.join|path\.join|join)\s*\(/.exec(arg)
  if (joined !== null && arg.endsWith(')')) {
    const parts = callArguments(arg, joined[0].length).map(part => argumentLiterals(text, part, depth + 1))
    if (!parts.length || parts.some(part => part === undefined || part.length !== 1)) return undefined
    return [parts.reduce((path, [part]) => (part.startsWith('/') ? part : path === '' ? part : `${path.replace(/\/+$/, '')}/${part}`), '')]
  }
  if (!/^[A-Za-z_$][\w$]*$/.test(arg) || isBoundElsewhere(text, arg)) return undefined
  const assigned = [...text.matchAll(new RegExp(`(?:^|[\\s;(,{"'])(?:const\\s+|let\\s+|var\\s+)?${escapedPattern(arg)}\\s*(?:\\+=|=(?!=))\\s*([^;\\n]*)`, 'g'))]
  if (!assigned.length || assigned.some(([whole]) => whole.includes('+='))) return undefined
  const values = assigned.map(([, value]) => argumentLiterals(text, value.trim(), depth + 1))
  return values.every(value => value !== undefined) ? values.flat() : undefined
}

// Whether `name` is also a function's parameter or a loop's or a with statement's variable, which takes other values
// than the literals assigned to it.
function isBoundElsewhere(text, name) {
  const word = escapedPattern(name)
  return new RegExp(String.raw`\b(?:def|function)\s*[\w$]*\s*\([^)]*\b${word}\b|\(([^()]*[\s,])?${word}(\s*[,=][^()]*)?\)\s*=>|(?:^|[^\w$.])${word}\s*=>|\blambda\b[^:]*\b${word}\b|\bfor\s*\(?\s*(?:const\s+|let\s+|var\s+)?(?:[\w$]+\s*,\s*)*${word}\b|\bas\s+${word}\b|\bglobal\s+[^\n]*\b${word}\b`).test(text)
}

// The arguments of the call whose parenthesis ends at `start`, split at top-level commas, each trimmed.
function callArguments(text, start) {
  const args = []
  let depth = 0
  let quote
  let current = ''
  for (let index = start; index < text.length && index < start + 4096; index++) {
    const character = text[index]
    if (quote !== undefined) {
      current += character
      if (character === '\\') current += text[++index] ?? ''
      else if (character === quote) quote = undefined
      continue
    }
    if (character === '"' || character === "'" || character === '`') { quote = character; current += character; continue }
    if ('([{'.includes(character)) depth++
    if (')]}'.includes(character)) {
      if (depth === 0) break
      depth--
    }
    if (character === ',' && depth === 0) { args.push(current.trim()); current = ''; continue }
    current += character
  }
  if (current.trim() !== '') args.push(current.trim())
  return args
}

// The text a plain string literal holds, or undefined for any other expression, a template with a substitution or an
// f-string among them.
function stringLiteral(arg) {
  const match = /^(?:[rRbB]{0,2})(['"`])((?:(?!\1)[^\\]|\\.)*)\1$/.exec(arg)
  if (!match || (match[1] === '`' && match[2].includes('${'))) return undefined
  return match[2].replace(/\\(.)/g, '$1')
}

// A literal path to a program, which the guard does not follow wherever it lies, as it does not follow one in the
// worktree; running one is no write the guard would see.
const isProgramPath = word => {
  const literal = literalText(withoutShapeMarks(withoutQuotedMarks(word)))
  return PLAIN_WORD.test(literal) && literal.includes(sep) && (!word.includes(QUOTED_MARK) || !EXPANDING_COMMAND_WORD.test(withoutShapeMarks(withoutQuotedMarks(word))))
}

function commandWordProblem(word, places, context) {
  if (word === LOOP_KEYWORD) return undefined
  const text = withoutShapeMarks(word)
  const shown = `the command word \`${excerpt(shownText(word))}\``
  if (EXPANDING_COMMAND_WORD.test(text)) return `${shown}, which the shell expands, so the guard cannot read it as one name`
  const name = literalText(withoutQuotedMarks(text))
  if (word.includes(QUOTED_MARK) && !PLAIN_WORD.test(name)) return `${shown}, which holds a quote or a backslash`
  if (COMMAND_TABLE.has(name) || systemToolName(name) !== undefined) return undefined
  if (GLOB_OR_BRACE_CHARACTER.test(name)) return `${shown}, which holds a glob or brace character`
  if (!name.includes(sep)) return unlistedCommandConstruct(name)
  if (!isAbsolute(name) && !name.startsWith(`.${sep}`)) return `${shown}, a path that is neither absolute nor starts with ./`
  return isPlacedProgram(name, places, context) ? undefined : `${shown}, a path that leads outside the directory the call starts in and every directory it may run in`
}

// set with only options that change neither how words are read nor what a name holds, such as -euo pipefail; any other
// set is the construct an unlisted builtin is.
function setOptionProblem(args) {
  const words = args.map(arg => withoutShapeMarks(literalText(withoutQuotedMarks(arg))))
  for (let index = 0; index < words.length; index++) {
    if (/^[-+]o$/.test(words[index]) && INERT_SET_OPTIONS.has(words[index + 1] ?? '')) index++
    else if (!/^[-+][euxvETCh]*o?$/.test(words[index]) || (words[index].endsWith('o') && !INERT_SET_OPTIONS.has(words[++index] ?? ''))) return unlistedCommandConstruct('set')
  }
  return undefined
}

// A declaration or unset whose words are plain names, each with a value for a declaration, after options that make no
// name refer to another and evaluate nothing, such as export NAME=value or local -r NAME; any other, such as declare -n,
// declare -i, whose value bash evaluates as arithmetic that may run a command substitution, zsh's integer and float, or
// a brace list of names, is the construct an unlisted builtin is.
const PLAIN_DECLARATIONS = ['export', 'declare', 'typeset', 'local', 'readonly', 'unset']

function declarationProblem(name, args) {
  for (const arg of args) {
    const word = withoutShapeMarks(literalText(withoutQuotedMarks(arg)))
    if (/^-[rxg]+$/.test(word) && name !== 'unset' && name !== 'export') continue
    if ((word === '-v' && name === 'unset') || word === '--') continue
    if (!(name === 'unset' ? /^[A-Za-z_]\w*$/ : /^[A-Za-z_]\w*(?:=|$)/).test(word)) return unlistedCommandConstruct(name)
  }
  return undefined
}

const INERT_SET_OPTIONS = new Set(['errexit', 'nounset', 'pipefail', 'xtrace', 'verbose', 'errtrace', 'functrace', 'noclobber'])

const unlistedCommandConstruct = name => `the command \`${excerpt(name)}\`, which is not in the guard's table of commands`

// The name COMMAND_TABLE knows a command word by: the literal word, or the name of a tool an absolute path names in a
// system tool directory.
const tableName = word => {
  const name = literalText(withoutShapeMarks(withoutQuotedMarks(word)))
  return systemToolName(name) ?? name
}

const SYSTEM_TOOL_DIRECTORIES = new Set(['/bin', '/usr/bin', '/usr/sbin', '/sbin', '/usr/local/bin', '/opt/homebrew/bin'])

// /usr/bin/grep and /bin/ls run the tools COMMAND_TABLE names grep and ls, where that file is there.
function systemToolName(path) {
  if (!isAbsolute(path) || !SYSTEM_TOOL_DIRECTORIES.has(dirname(path))) return undefined
  const name = basename(path)
  return COMMAND_TABLE.has(name) && statOrUnreadable(path)?.isFile?.() === true ? name : undefined
}

// Shell builtins that change no file themselves, and the words whose command or code the guard reads in turn; near a
// protected root the guard still lets them by unnamed in its table, as long as the call's text holds no `>` and names
// no target command.
const FILELESS_BUILTINS = new Set([
  'chdir', '[[', ':', 'set', 'unset', 'shift', 'let', 'wait', 'type', 'hash', 'umask', 'ulimit', 'setopt', 'unsetopt', 'shopt', 'dirs', 'print',
  'jobs', 'return', 'exit', 'break', 'continue', 'alias', 'unalias',
  ...DECLARATIONS, ...UNKNOWN_VALUE_SETTERS, ...PREFIX_WORDS.keys(), ...CODE_RUNNERS.keys(),
])

// The builtins that run no other command, which a call that runs only them and readers may hold near a protected root.
const RUNLESS_BUILTINS = new Set([...FILELESS_BUILTINS].filter(name => !CODE_RUNNERS.has(name) && !PREFIX_WORDS.has(name) && name !== 'alias' && name !== 'unalias'))

// The kernel runs a program named by an absolute or ./ path from where the shell is, through any link. The guard reads
// one as a program it does not follow, as it reads an interpreter, only when every way the path resolves stays inside
// the directory the call starts in, which stands for the worktree, or inside a directory the shell may be in when the
// command runs that is neither inside nor above a protected root.
function isPlacedProgram(path, places, context) {
  const starts = readingForms(context.startDirectory, context.overlay)
  const roots = context.roots.tolerant(context.overlay.allowance)
  const safePlaces = roots === undefined ? [] : places.filter(isPath).map(place => readingForms(place.path, context.overlay)).filter(forms => forms !== undefined && forms.every(form => !roots.some(root => isWithinFolded(form, root.path) || isWithinFolded(root.path, form))))
  const bases = [...(starts === undefined ? [] : [starts]), ...safePlaces].flat()
  if (!bases.length) return false
  const locations = isAbsolute(path) ? [pathReading(path)] : places.map(place => (isPath(place) ? pathReading(appendPath(place.path, path)) : place))
  return locations.every(location => {
    const forms = isPath(location) ? readingForms(location.path, context.overlay) : undefined
    return forms !== undefined && forms.every(form => bases.some(base => isWithin(form, base)))
  })
}

const commandName = word => basename(withoutShapeMarks(literalText(word)))

// The call's text as the program it writes may hold it: quotes gone, so a ~ a quote keeps literal in the call reads as
// the HOME the program expands, and printf's \n escapes made line breaks.
const writtenText = text => text.replaceAll('\\n', '\n').replace(/['"]/g, ' ')

// A parameter or command substitution the calling shell expands in a command string gives the inner shell code to
// parse, which the guard reads as a word instead.
const OUTER_EXPANSION = /\$\{[^}]*\}|/

function commandArgumentReadings(argv, places, shell, { context, env, depth }) {
  if (!SHELLS.has(commandName(argv[0]))) {
    // A program by path whose first line names a shell is a shell script, but one a node_modules holds.
    const isScript = isProgramPath(argv[0]) && !/(?:^|\/)node_modules\//.test(withoutShapeMarks(literalText(argv[0])))
    const paths = isScript ? scriptPaths(argv[0], places, shell, context) : undefined
    let read
    if (paths !== undefined && paths.some(path => isChangedAt(path, context.overlay))) {
      // A program an earlier command of the call changes: a shell script the call writes from a heredoc is read from
      // that heredoc; any other is one whose effects the guard does not follow, whose text on disk the reach gate reads.
      const bodies = paths.map(path => heredocBodyFor(path, context.text, shell.variables, context.keptNames))
      if (bodies.every(body => body !== undefined && (!body.startsWith('#!') || SHEBANG_SHELL.test(body)))) read = shellTextReadings([...new Set(bodies)], argv[0], argv.slice(1), places, shell, { context, env, depth })
      else {
        unfollowed(context, `the program \`${excerpt(shownText(argv[0]))}\`, which an earlier command of the call changes`)
        for (const text of [...bodies.filter(body => body !== undefined), ...(diskTexts(paths, context) ?? []), writtenText(context.text)]) context.scriptTexts.push({ text })
      }
    } else {
      const texts = paths === undefined ? undefined : diskTexts(paths, context)
      if (texts !== undefined && texts.every(text => SHEBANG_SHELL.test(text))) read = shellScriptReadings(argv[0], argv.slice(1), places, shell, { context, env, depth })
    }
    return [...(read ?? []), ...argumentReadings(argv, places, shell, context)]
  }
  const { at, end } = shellCommandString(argv, context)
  if (at !== undefined && OUTER_EXPANSION.test(argv[at])) unmodelled(context, `the command string \`${excerpt(argv[at])}\` of ${commandName(argv[0])}, whose expansion the shell runs as code`)
  noteWordsMadeApart(argv.slice(1, end), `among the options and the command string of ${commandName(argv[0])}`, places, shell, context)
  if (at === undefined) {
    const script = scriptOperand(argv.slice(1))
    const read = script === undefined ? undefined : shellScriptReadings(argv[1 + script], argv.slice(2 + script), places, shell, { context, env, depth })
    if (read !== undefined) return [...read, ...argumentReadings(argv, places, shell, context)]
    noteShellInput(argv, context)
    return argumentReadings(argv, places, shell, context)
  }
  const kept = new Set()
  const inner = withoutShapeMarks(literalText(writtenParameters(argv[at], OUTER_PARAMETER, shell.variables, kept)))
  if (depth >= MAX_SHELL_DEPTH) return [unresolvedReading(UNRESOLVABLE, `the paths \`${inner}\` changes, a shell command nested more than ${MAX_SHELL_DEPTH} deep`)]
  const variables = withAssignments(childVariables(shell.variables, context, kept), Object.entries(env), context)
  return shellReadings(inner, places, context, withPositionalParameters(variables, positionalValues(argv.slice(at + 1), shell, context)), depth + 1)
}

// Where a shell's script operand stands among the words after its name, past its options, or undefined where it reads
// standard input: a -s, no operand, or an option the guard does not know.
function scriptOperand(words) {
  for (let index = 0; index < words.length; index++) {
    const word = withoutShapeMarks(literalText(words[index]))
    if (word === '--') return index + 1 < words.length ? index + 1 : undefined
    if (/^[-+]o$/.test(word) || SHELL_LONG_VALUED.has(word)) { index++; continue }
    if (/^-[A-Za-z]*s/.test(word)) return undefined
    if (SHELL_OPTION_CLUSTER.test(word) || SHELL_LONG_FLAGS.has(word)) continue
    if (word.startsWith('-') || word.startsWith('+')) return undefined
    return index
  }
  return undefined
}

/**
 * The readings of the shell script `typed`, run with `args` as its positional parameters in `places`, judged as a
 * command string is: a file no earlier command of the call changes, of at most MAX_SCRIPT_BYTES, read from disk, whose
 * text the reach gate then reads too. A script the reader stops in is a command whose effects the guard does not
 * follow. Undefined where the guard cannot read it, which leaves it a doubt.
 */
function shellScriptReadings(typed, args, places, shell, options) {
  const texts = scriptTexts(typed, places, shell, options.context)
  return texts === undefined ? undefined : shellTextReadings(texts, typed, args, places, shell, options)
}

// The readings of the shell scripts `texts` the word `typed` runs: a script that may change a path makes the call one
// that runs a target command, so a construct in it counts.
function shellTextReadings(texts, typed, args, places, shell, { context, env, depth, isSourced = false }) {
  if (depth >= MAX_SHELL_DEPTH) return [unresolvedReading(UNRESOLVABLE, `the paths the script \`${excerpt(shownText(typed))}\` changes, nested more than ${MAX_SHELL_DEPTH} deep`)]
  const inherited = isSourced ? shell.variables : childVariables(shell.variables, context)
  const variables = withPositionalParameters(withAssignments(inherited, Object.entries(env), context), positionalValues([typed, ...args], shell, context))
  const readings = []
  for (const text of texts) {
    context.scriptTexts.push({ text })
    if (mayChangePaths(text)) context.runsTargetCommand = true
    const known = context.stops.length
    readings.push(...shellReadings(text, places.filter(isPath), context, variables, depth + 1))
    const stops = context.stops.splice(known)
    if (stops.length) {
      unfollowed(context, `the script \`${excerpt(shownText(typed))}\`, which holds ${stops[0]}`)
      if (mayChangePaths(text)) unmodelled(context, stops[0])
    }
  }
  return readings
}

// The text of the script `typed` names in each directory it may be read in: a script an earlier command of the call
// writes from a heredoc is read from that heredoc, as one run by its path is. Undefined where any is not a regular file
// of at most MAX_SCRIPT_BYTES that the call has not changed, nor a heredoc the call writes it from.
function scriptTexts(typed, places, shell, context) {
  const paths = scriptPaths(typed, places, shell, context)
  if (paths === undefined) return undefined
  if (!paths.some(path => isChangedAt(path, context.overlay))) return diskTexts(paths, context)
  const bodies = paths.map(path => heredocBodyFor(path, context.text, shell.variables, context.keptNames))
  return bodies.every(body => body !== undefined) ? [...new Set(bodies)] : undefined
}

// The paths a script operand names in each directory it may be read in, or undefined where it is not one literal.
function scriptPaths(typed, places, shell, context) {
  const value = typed === undefined ? undefined : singleLiteral(typed, shell, context)
  if (value === undefined || value === '' || hasGlob(value)) return undefined
  const paths = isAbsolute(value) ? [resolve(value)] : (places ?? []).filter(isPath).map(place => resolve(place.path, value))
  return paths.length ? paths : undefined
}

function diskTexts(paths, context) {
  const texts = paths.map(path => scriptText(path, context.overlay.allowance))
  return texts.some(text => text === undefined) ? undefined : [...new Set(texts)]
}

// source and `.` run a script in the shell itself: judged as a shell script is, where the guard can read it.
function sourcedReadings(args, places, shell, context, depth) {
  if (scriptOperand(args) !== 0) return undefined
  const known = context.scriptTexts.length
  const readings = shellScriptReadings(args[0], args.slice(1), places, shell, { context, env: {}, depth, isSourced: true })
  if (readings !== undefined && context.scriptTexts.slice(known).some(({ text }) => /(?:^|[\s;&|(])(?:cd|chdir|pushd|popd)(?=[\s;&|)]|$)/.test(text))) unmodelled(context, `the script \`${excerpt(shownText(args[0]))}\` sourced into the shell, which may change the directory it runs in`)
  return readings
}

// The shells a script's first line may name, directly or through env.
const SHEBANG_SHELL = /^#![ \t]*(?:\S*\/)?(?:env[ \t]+(?:-\S+[ \t]+)*)?(?:ba|z|da|k)?sh(?=\s|$)/

// A shell that runs no command string reads its commands from a script or from standard input, such as a heredoc, which
// the guard does not read: near a protected root that counts as a command whose effects it does not follow.
function noteShellInput(argv, context) {
  const name = commandName(argv[0])
  const words = argv.slice(1).map(word => withoutShapeMarks(literalText(word)))
  const script = words.find(word => !/^[-+]/.test(word))
  if (script === undefined || words.some(word => /^-[A-Za-z]*s/.test(word))) unfollowed(context, `the command \`${name}\` reading the commands it runs from standard input, which the guard does not read`)
  else unfollowed(context, `the command \`${name}\` running the script \`${excerpt(script)}\`, whose effects the guard does not follow`)
}

// Claude Code's Bash tool runs each call with no positional parameters, so each expands to nothing.
const POSITIONAL_NAMES = [...'123456789']
const NO_POSITIONAL_PARAMETERS = [...POSITIONAL_NAMES.map(name => [name, '']), ['@', ''], ['*', ''], ['#', '0']]

// The values of the words after a shell's command string, `$0` first, as far as each is one word the guard can tell.
// Once a word may make more or fewer words, through a glob, a brace list or sequence or a variable, the positions
// after it are values the guard cannot tell.
function positionalValues(words, shell, context) {
  const values = []
  for (const word of words) {
    const expanded = expandedValues(word, shell.variables, context)
    if (holdsBraceSequence(word) || expanded.length !== 1 || typeof expanded[0] !== 'string' || hasGlob(literalText(expanded[0]))) return { values, isComplete: false }
    values.push(expanded[0])
  }
  return { values, isComplete: true }
}

// A shell another runs, by `bash -c`, a script it runs or one run by its path, sees only the variables the environment
// carries and those the call exports (export, a declaration with -x, set -a or zsh's ALL_EXPORT): any other the call
// sets is empty there. A name in `kept`, or in the call's `keptNames`, keeps its value: the calling shell expanded it
// in the text the inner shell reads, to a value the guard could not write in. A script source or `.` reads runs in the
// shell itself.
const EXPORTS_ALL = /(?:^|[\s;&|(){}])(?:set[ \t]+(?:[-+]\S*a|-o[ \t]+allexport)|setopt[ \t]+(?:\S+[ \t]+)*all_?export)(?=[\s;&|)]|$)/i
function childVariables(variables, context, kept = new Set()) {
  if (EXPORTS_ALL.test(context.text)) return variables
  const child = new Map(variables)
  for (const name of variables.keys()) {
    if (!isVariableName(name) || name === 'PWD' || context.envNames.has(name) || kept.has(name) || context.keptNames.has(name)) continue
    if (!exportsName(context.text, name)) child.set(name, '')
  }
  return child
}

const exportsName = (text, name) => new RegExp(String.raw`(?:^|[\s;&|(){}])(?:export|(?:declare|typeset|readonly|local)(?:[ \t]+-\w+)*?[ \t]+-\w*x\w*)(?:[ \t]+[^\s;&|]+)*?[ \t]+${name}(?![A-Za-z0-9_])`).test(text)

// `text` with each parameter the calling shell expands in it, `${NAME}` as the reader writes one outside single quotes,
// written as its value where `variables` gives that as one plain word; the name of any other is added to `kept`.
const WRITTEN_VALUE = /^[A-Za-z0-9_.\/:@%+,=-]+$/
function writtenParameters(text, pattern, variables, kept) {
  return text.replace(pattern, (match, before, braced, bare) => {
    const name = braced ?? bare
    const values = valuesOf(variables.get(name))
    const value = values.length === 1 && typeof values[0] === 'string' ? literalText(values[0]) : undefined
    if (value !== undefined && WRITTEN_VALUE.test(value)) return `${before}${value}`
    kept.add(name)
    return match
  })
}
const OUTER_PARAMETER = /()\$\{([A-Za-z_][A-Za-z0-9_]*)\}()/g

function withPositionalParameters(variables, { values: [zero, ...rest], isComplete }) {
  const positional = new Map(variables)
  positional.set('0', zero)
  for (const [index, name] of POSITIONAL_NAMES.entries()) positional.set(name, index < rest.length ? rest[index] : isComplete ? '' : undefined)
  for (const name of ['@', '*']) positional.set(name, isComplete ? rest.join(' ') : undefined)
  positional.set('#', isComplete ? String(rest.length) : undefined)
  return positional
}

const isVariableName = word => /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)

// export, declare, typeset, local, readonly, integer and float assign as an assignment does. Every one but export and
// readonly may also leave a name it lists without a value empty.
function declare(shell, name, args, context) {
  const assignments = args.filter(word => ASSIGNMENT.test(word)).map(splitAssignment)
  noteDirectoryStackAssignment([...assignments.map(([assigned]) => assigned), ...args.filter(isVariableName)], context)
  assignInShell(shell, assignments, context)
  if (!KEEPS_VALUE.has(name)) addValues(shell, args.filter(isVariableName), [''])
  return []
}

// zsh's dirstack and bash's DIRSTACK hold the directory stack, so a value given to either decides where popd and pushd
// go, which the guard does not follow.
const DIRECTORY_STACK_VARIABLES = new Set(['dirstack', 'DIRSTACK'])

function noteDirectoryStackAssignment(names, context) {
  const name = names.find(candidate => DIRECTORY_STACK_VARIABLES.has(candidate))
  if (name !== undefined) unmodelled(context, `an assignment to ${name}, which loads the directory stack popd and pushd enter`)
}

function printedVariables(args) {
  const option = args.findIndex(word => word === '-v')
  return option >= 0 && isVariableName(args[option + 1] ?? '') ? [args[option + 1]] : []
}

// A variable holds one value, undefined when the guard cannot tell it, or a list of every value it may hold.
const valuesOf = value => (Array.isArray(value) ? value : [value])

function heldValue(values) {
  const distinct = [...new Set(values)]
  return distinct.length === 1 ? distinct[0] : distinct
}

// `values` join what each of `names` may already hold, which is a value the guard cannot tell when no command set it.
function addValues(shell, names, values) {
  const variables = new Map(shell.variables)
  for (const name of names) variables.set(name, heldValue([...(variables.has(name) ? valuesOf(variables.get(name)) : [undefined]), ...values]))
  shell.variables = variables
  return []
}

// A for loop runs its body once for each word of its list, so its variable may hold any of them, and keeps the value
// it held when the list is empty. Without `in` it takes the positional parameters, which the guard cannot tell.
function bindLoopVariable(shell, [name, keyword, ...list], context) {
  if (!isVariableName(name ?? '')) {
    unmodelled(context, 'a `for` loop whose variable the guard cannot read')
    return []
  }
  noteDirectoryStackAssignment([name], context)
  if (keyword !== 'in') return addValues(shell, [name], [undefined])
  const values = list.flatMap(word => loopValues(word, shell, context))
  if (values.length > MAX_VARIABLE_VALUES) {
    unmodelled(context, `a \`for\` loop over more than ${MAX_VARIABLE_VALUES} words`)
    return []
  }
  if (values.length) shell.variables = new Map(shell.variables).set(name, heldValue(values))
  return []
}

function loopValues(word, shell, context) {
  return expandedValues(word, shell.variables, context).flatMap(value => {
    if (typeof value !== 'string') return [undefined]
    const literal = literalText(value)
    if (!hasGlob(literal)) return [value]
    const directories = isAbsolute(literal) ? [sep] : shell.places.filter(isPath).map(place => place.path)
    return [value, ...directories.flatMap(directory => globMatches(directory, literal, context) ?? []).map(match => standingIn(match, SINGLE_QUOTED_LITERALS))]
  })
}

const BRACKET_COMMANDS = new Set(['[', '[['])

// A glob, a brace list or a brace sequence in a command name may make any command of it, a target command among them,
// and the words a brace list or sequence makes after the first become its arguments, so every word is judged as an
// argument of a command the guard cannot tell.
function isExpandedCommandName(word) {
  const name = withoutShapeMarks(word)
  return !BRACKET_COMMANDS.has(name) && (hasGlob(name) || braceGroup(name) !== undefined || holdsBraceSequence(name))
}

// A command whose name the guard cannot tell may change or remove any of its arguments and whatever they hold.
function unknownCommandReadings(args, places, shell, context) {
  const changed = withEachForms(args.flatMap(word => wordReadings(word, shell, context, { places, changesContents: true })), context.overlay)
  for (const reading of changed) recordChange(reading, context.overlay, true)
  return changed
}

const DUPLICATION = /&\d$/

const writesTo = (redirection, word) => redirection.includes('>') && !(redirection.endsWith('&') && /^(?:\d+|-)$/.test(word))

// Simple commands as word lists, each with the targets of its redirections that write and of those that read, whose
// expansions run as well, and the operator that follows it. Subshell parentheses are kept as `{ group }` entries so a
// `cd` inside one does not leak past it. Only the words keep the marks of their quotes, for the command word among them.
function commandsWithWrites(tokens) {
  const commands = []
  let words = []
  let writes = []
  let reads = []
  let redirection
  const end = () => {
    if (words.length || writes.length || reads.length) commands.push({ words, writes, reads })
    words = []
    writes = []
    reads = []
  }
  for (const token of tokens) {
    if (token.operator) {
      end()
      redirection = undefined
      if (token.operator === '(' || token.operator === ')') commands.push({ group: token.operator })
      else if (commands.length && commands.at(-1).operator === undefined) commands.at(-1).operator = token.operator
    } else if (token.redirection) {
      redirection = DUPLICATION.test(token.redirection) ? undefined : token.redirection
    } else if (redirection !== undefined) {
      const target = withoutQuotedMarks(token.word)
      if (writesTo(redirection, target)) writes.push(target)
      else reads.push(target)
      redirection = undefined
    } else words.push(token.word)
  }
  end()
  return commands
}

const SHELL_KEYWORDS = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until'])

function withoutKeywords(words) {
  let start = 0
  while (start < words.length && SHELL_KEYWORDS.has(words[start])) start++
  return words.slice(start)
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const VARIABLE_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*|[0-9]|[@*#])\}|\$([A-Za-z_][A-Za-z0-9_]*|[0-9@*#])/g
const COMMAND_SUBSTITUTION = /`|\$\(|\uE000/
const OTHER_HOME = /^~[^/]/
const COMMAND_PATH = /^=./
const BLANKS = /[ \t\n]+/
const LEADING_HOME = /^~(?=\/|$)/

function splitAssignment(word) {
  const separator = word.indexOf('=')
  return [word.slice(0, separator), word.slice(separator + 1)]
}

// A variable whose value the guard cannot tell is kept as undefined, so a later use of it stays unresolved. A value
// is never brace-expanded, so its braces are kept as stand-ins.
function withAssignments(variables, assignments, context) {
  const assigned = new Map(variables)
  for (const [name, raw] of assignments) {
    const values = substitutedValues(raw, assigned, context).map(expansion => (isPath(expansion) ? standingIn(expansion.value, ASSIGNED_LITERALS) : undefined))
    assigned.set(name, heldValue(values))
  }
  return assigned
}

const shellHome = (variables, home) => (variables.has('HOME') ? variables.get('HOME') : home)

// The shell may skip an assignment, behind `&&`, `||`, in a pipeline or in a compound command's body, or a loop may
// run it before an earlier command, so a variable it sets there keeps every value it may already hold. Any other
// assignment, such as the first command of a call or one after `;`, replaces it; a call whose commands may run in
// another order is judged again from every value a pass reached.
function assignInShell(shell, assignments, context) {
  const assigned = withAssignments(shell.variables, assignments, context)
  if (!shell.mayBeSkipped) {
    shell.variables = assigned
    return
  }
  for (const [name] of assignments) {
    const held = name === 'HOME' ? shellHome(shell.variables, context.home) : shell.variables.get(name)
    assigned.set(name, heldValue([...valuesOf(held), ...valuesOf(assigned.get(name))]))
  }
  shell.variables = assigned
}

const referencedNames = word => [...new Set([...(LEADING_HOME.test(word) ? ['HOME'] : []), ...[...word.matchAll(VARIABLE_REFERENCE)].map(([, braced, bare]) => braced ?? bare)])]

// `word` substituted once for each combination of values the variables it names may hold together.
function substitutedValues(word, variables, { home, overlay }) {
  const multiple = referencedNames(word).filter(name => Array.isArray(name === 'HOME' ? shellHome(variables, home) : variables.get(name)))
  const substitutedWith = held => {
    const expansion = substituted(word, held, home)
    spendOnCharacters(overlay.allowance, word.length + (isPath(expansion) ? expansion.value.length : 0))
    return expansion
  }
  if (!multiple.length) return [substitutedWith(variables)]
  const combinations = everyCombination(multiple.map(name => valuesOf(variables.get(name)).map(value => [name, value])))
  if (combinations === undefined) return [unresolvedReading(UNRESOLVABLE, `\`${word}\`, whose variables may hold more than ${MAX_VARIABLE_VALUES} values together`)]
  return combinations.map(combination => substitutedWith(new Map([...variables, ...combination])))
}

function everyCombination(choices) {
  let combinations = [[]]
  for (const choice of choices) {
    combinations = combinations.flatMap(combination => choice.map(item => [...combination, item]))
    if (combinations.length > MAX_VARIABLE_VALUES) return undefined
  }
  return combinations
}

// `word` with a leading `~`, `$HOME`, `${HOME}` and the variables a literal assignment earlier in the command set put
// in: `{ value, substitutes }`, or an unresolved reading for any other expansion.
function substituted(word, variables, home) {
  if (COMMAND_SUBSTITUTION.test(word)) return unresolvedReading(UNRESOLVABLE, `\`${word}\`, whose command substitution the guard cannot follow`)
  if (OTHER_HOME.test(word)) return unresolvedReading(UNRESOLVABLE, `\`${word}\`, whose \`~\` names a directory other than HOME`)
  if (COMMAND_PATH.test(word)) return unresolvedReading(UNRESOLVABLE, `\`${word}\`, which zsh replaces with the path of the command it names`)
  let isExpandable = true
  let substitutes = false
  const variable = name => {
    const found = name === 'HOME' ? shellHome(variables, home) : variables.get(name)
    substitutes = true
    if (typeof found !== 'string') isExpandable = false
    return typeof found === 'string' ? found : ''
  }
  const value = word.replace(LEADING_HOME, () => variable('HOME')).replace(VARIABLE_REFERENCE, (_match, braced, bare) => variable(braced ?? bare))
  return isExpandable && !value.includes('$') ? { value, substitutes } : unresolvedReading(VARIABLE, `\`${word}\``)
}

// Every word the shell can make of `word`: one per brace alternative and per value its variables may hold, and where a
// substitution put blanks in one, each word splitting makes of it as well. Each is a string, quoted characters still
// stand-ins, or an unresolved reading.
function expandedValues(word, variables, context) {
  const alternatives = braceAlternatives(word, context.overlay.allowance)
  if (alternatives === undefined) return [longBraceListReading(word)]
  return alternatives.flatMap(alternative => substitutedValues(alternative, variables, context).flatMap(expansion => {
    if (!isPath(expansion)) return [expansion]
    if (withoutShapeMarks(expansion.value) === '') return []
    const pieces = expansion.substitutes ? expansion.value.split(BLANKS).filter(Boolean) : []
    return pieces.length > 1 ? [expansion.value, ...pieces] : [expansion.value]
  }))
}

// Brace expansion of comma lists: one word per alternative, in the order the shell passes them, nested lists included.
// A brace sequence such as {1..9} stays as typed, since the guard never stands a glob in for one. Undefined when the
// lists make more than MAX_BRACE_ALTERNATIVES words.
function braceAlternatives(word, allowance) {
  const alternatives = []
  const pending = [word]
  while (pending.length) {
    const current = pending.pop()
    spendOnCharacters(allowance, current.length)
    const group = braceGroup(current)
    if (group === undefined) { alternatives.push(current); continue }
    if (alternatives.length + pending.length + group.parts.length > MAX_BRACE_ALTERNATIVES) return undefined
    const before = current.slice(0, group.start)
    const after = current.slice(group.end + 1)
    pending.push(...group.parts.map(part => `${before}${part}${after}`).reverse())
  }
  return alternatives
}

const QUOTE_OR_BACKSLASH = /['"\\]/g

/**
 * Whether bash or zsh may read a brace sequence in `text`, a word as the reader wrote it, with its quoted braces as
 * stand-ins. Both expand {1..3} and {a..e}; zsh also expands a sequence between any two characters, such as {-..0},
 * which makes `-`, `.`, `/` and `0`, and finds one with the quotes and backslashes inside it removed. So any `{` other
 * than the `{` of `${` that a `..` and then a `}` follow may open one.
 */
function holdsBraceSequence(text) {
  const bare = text.replace(QUOTE_OR_BACKSLASH, '')
  for (let open = bare.indexOf('{'); open >= 0; open = bare.indexOf('{', open + 1)) {
    if (bare[open - 1] === '$') continue
    const dots = bare.indexOf('..', open + 1)
    return dots >= 0 && bare.indexOf('}', dots + 2) >= 0
  }
  return false
}

const holdsLongBraceList = (word, allowance) => braceAlternatives(word, allowance) === undefined

const longBraceListConstruct = word => `\`${excerpt(word)}\` with brace lists that make more than ${MAX_BRACE_ALTERNATIVES} words`

const longBraceListReading = word => unresolvedReading(UNRESOLVABLE, `\`${excerpt(word)}\`, whose brace lists make more than ${MAX_BRACE_ALTERNATIVES} words`)

// The first `{` that opens a comma list, other than the `{` of `${`, with the `}` that closes it. Every `{` counts
// toward which `}` closes which, and a `,` separates the alternatives of the innermost `{` open around it.
function braceGroup(word) {
  for (const [start, { end, commas }] of braceSpans(word)) {
    if (end === undefined || word[start - 1] === '$' || !commas.length) continue
    return { start, end, parts: [start, ...commas].map((bound, index) => word.slice(bound + 1, commas[index] ?? end)) }
  }
  return undefined
}

// Each `{` in `word`, in order, with the `}` that closes it and the commas directly inside it, found in one pass.
function braceSpans(word) {
  const spans = new Map()
  const open = []
  for (let index = 0; index < word.length; index++) {
    const char = word[index]
    if (char === '{') {
      open.push(index)
      spans.set(index, { end: undefined, commas: [] })
    } else if (char === ',' && open.length) spans.get(open.at(-1)).commas.push(index)
    else if (char === '}' && open.length) spans.get(open.pop()).end = index
  }
  return spans
}

const appendPath = (directory, name) => (directory.endsWith(sep) ? `${directory}${name}` : `${directory}${sep}${name}`)

const absolutePath = (directory, path) => (isAbsolute(path) ? path : appendPath(directory, path))

const relativeToUnresolved = (word, place) => unresolvedReading(place.unresolved, `\`${word}\` relative to ${place.subject}`)

// The readings of a target word: each value it expands to, made absolute against every directory the command may run
// in, and each glob among them expanded. Unless `notesShapes` is false, a shape outside the subset the guard models,
// in the word or in a value a variable gives it, is noted as unmodelled.
function wordReadings(word, shell, context, { places = shell.places, changesContents = false, notesShapes = true } = {}) {
  if (notesShapes) noteShapes(word, context)
  return expandedValues(word, shell.variables, context).flatMap(expanded => (typeof expanded === 'string' ? valueReadings(expanded, context, { places, changesContents, notesShapes }) : [expanded]))
}

function valueReadings(expanded, context, { places, changesContents = false, notesShapes = true }) {
  if (notesShapes) noteShapes(expanded, context)
  const value = withoutShapeMarks(literalText(expanded))
  if (isAbsolute(value)) return patternReadings(sep, value, changesContents, context)
  return places.flatMap(place => (isPath(place) ? patternReadings(place.path, value, changesContents, context) : [relativeToUnresolved(value, place)]))
}

// One word the shell passes a command: `{ value }`, its text with quoted characters still stand-ins, or `{ reading }`
// for a word the guard cannot tell. Each item is an object of its own, so a word the shell may pass twice is two items;
// `readings` keeps what the item reaches once judged, shared by the items that stand for the same glob.
const valueItem = (value, readings = new Map()) => ({ value, readings })
const readingItem = reading => ({ reading })

// The words the shell may make of a run of typed words: `items`, every word it may make, in order; `fewest` and `most`,
// how many it may make; `first` and `last`, the item that comes first or last however the shell makes them, when one
// does; and `lasts`, every item that may come last.
const EMPTY_SPAN = { items: [], fewest: 0, most: 0, first: undefined, last: undefined, lasts: [] }
const oneWordSpan = item => ({ items: [item], fewest: 1, most: 1, first: item, last: item, lasts: [item] })
const optionalWordSpan = item => ({ items: [item], fewest: 0, most: 1, first: undefined, last: undefined, lasts: [item] })

// A glob or a brace sequence makes its first word and any number of words after it, which its second item stands for.
function openEndedSpan(first, later) {
  return { items: [first, later], fewest: 1, most: Infinity, first, last: undefined, lasts: [first, later] }
}

function openEndedValueSpan(value) {
  const readings = new Map()
  return openEndedSpan(valueItem(value, readings), valueItem(value, readings))
}

// The guard counts none of the words the shells make of a brace sequence, nor the matches of a glob among them.
const sequenceSpan = expansion => (isPath(expansion) ? openEndedValueSpan(expansion.value) : openEndedSpan(readingItem(expansion), readingItem(expansion)))

function followedBy(before, after) {
  return {
    items: [...before.items, ...after.items],
    fewest: before.fewest + after.fewest,
    most: before.most + after.most,
    first: before.most === 0 ? after.first : before.first,
    last: after.most === 0 ? before.last : after.last,
    lasts: after.fewest > 0 ? after.lasts : [...before.lasts, ...after.lasts],
  }
}

function eitherSpan(spans) {
  if (spans.length === 1) return spans[0]
  const shared = key => (spans.every(span => span[key] === spans[0][key]) ? spans[0][key] : undefined)
  return { items: spans.flatMap(span => span.items), fewest: Math.min(...spans.map(span => span.fewest)), most: Math.max(...spans.map(span => span.most)), first: shared('first'), last: shared('last'), lasts: spans.flatMap(span => span.lasts) }
}

// The words of `span` after its first, which a command takes as an option's value.
function afterFirst(span) {
  return { items: span.items.filter(item => item !== span.first), fewest: span.fewest - 1, most: span.most - 1, first: undefined, last: span.fewest > 1 ? span.last : undefined, lasts: span.lasts.filter(item => item !== span.first) }
}

const isOneWord = span => span.fewest === 1 && span.most === 1

/**
 * What the shell may make of `word`, typed where the command runs in `places`: a word for each brace alternative and
 * for each value its variables may hold, none or one for an empty value, which bash drops from a brace list and both
 * shells drop when unquoted, each word bash splits a value with blanks into, and any number of words for a glob or a
 * brace sequence. With `countsMatches`, a glob that matches at most one name, counting hidden names and those an
 * earlier command may make, makes one word.
 */
function wordSpan(word, places, shell, context, countsMatches = false) {
  const alternatives = braceAlternatives(word, context.overlay.allowance)
  if (alternatives === undefined) return oneWordSpan(readingItem(longBraceListReading(word)))
  const isBraced = alternatives.length !== 1 || alternatives[0] !== word
  const textSpan = value => (hasGlob(withoutShapeMarks(literalText(value))) && (!countsMatches || mayMatchSeveral(value, places, context)) ? openEndedValueSpan(value) : oneWordSpan(valueItem(value)))
  const alternativeSpan = alternative => {
    const spanOf = holdsBraceSequence(alternative) ? sequenceSpan : expansion => expansionSpan(expansion, isBraced, textSpan)
    return eitherSpan(substitutedValues(alternative, shell.variables, context).map(spanOf))
  }
  return alternatives.map(alternativeSpan).reduce(followedBy, EMPTY_SPAN)
}

function expansionSpan(expansion, isBraced, textSpan) {
  if (!isPath(expansion)) return oneWordSpan(readingItem(expansion))
  const { value, substitutes } = expansion
  const text = withoutShapeMarks(value)
  if (text === '') return isBraced || substitutes ? optionalWordSpan(valueItem(value)) : oneWordSpan(valueItem(value))
  if (!substitutes || !BLANKS.test(text)) return textSpan(value)
  return eitherSpan([textSpan(value), value.split(BLANKS).filter(Boolean).map(textSpan).reduce(followedBy, EMPTY_SPAN)])
}

const makesOneWord = (word, places, shell, context) => isOneWord(wordSpan(word, places, shell, context, true))

// Whether the glob `value` may match more than one name where the shell runs, or matches the guard cannot count.
function mayMatchSeveral(value, places, context) {
  const pattern = withoutShapeMarks(literalText(value))
  const directories = isAbsolute(pattern) ? [sep] : places.map(place => (isPath(place) ? place.path : undefined))
  return directories.some(directory => directory === undefined || (globWalk(directory, pattern, { ...context, budget: { entries: MAX_GLOB_ENTRIES } })?.matches.size ?? Infinity) > 1)
}

// What an item reaches, judged once for each `changesContents` and kept, since `places` stays the same for every item
// one command's words make.
function itemReadings(item, context, { places, changesContents = false }) {
  if (item.reading !== undefined) return [item.reading]
  if (!item.readings.has(changesContents)) item.readings.set(changesContents, withoutShapeMarks(item.value) === '' ? [] : valueReadings(item.value, context, { places, changesContents }))
  return item.readings.get(changesContents)
}

const hasGlob = text => /[*?[]/.test(text)

const tooManyEntries = path => unresolvedReading(UNRESOLVABLE, `whatever \`${path}\` matches, which reaches past ${MAX_GLOB_ENTRIES} directory entries, ${MAX_GLOB_DEPTH} directories deep or ${MAX_PHYSICAL_READINGS} ways a directory resolves`)

// The readings of `value` typed in `directory`: the path itself, which the shell passes on when a glob in it matches
// nothing, and every path a glob in it matches now. Only the value is a pattern; the directory is taken literally.
function patternReadings(directory, value, changesContents, context) {
  const path = absolutePath(directory, value)
  if (!hasGlob(value)) return [pathReading(path, changesContents)]
  const matches = globMatches(directory, value, context)
  if (matches === undefined) return [tooManyEntries(path)]
  return [pathReading(path, changesContents), ...matches.filter(match => match !== path).map(match => pathReading(match, changesContents, path))]
}

/** The paths the glob `pattern` may reach from `directory`, or undefined when listing them would pass the budget. */
function globMatches(directory, pattern, context) {
  const walk = globWalk(directory, pattern, context)
  return walk && [...walk.found]
}

// The walk of the glob `pattern` from `directory`: `found`, every path it may reach, and `matches`, the paths it may
// make whole; undefined once listing them would pass the budget.
function globWalk(directory, pattern, context) {
  const walk = { found: new Set(), matches: new Set(), budget: context.budget, overlay: context.overlay, visited: new Set() }
  try {
    walkPattern(isAbsolute(pattern) ? sep : directory, patternSegments(pattern), walk, 0)
  } catch (error) {
    if (error instanceof TooManyEntries) return undefined
    throw error
  }
  return walk
}

// The segments of a path, with a trailing slash kept as a last empty segment.
function patternSegments(path) {
  const segments = path.split(sep)
  return segments.filter((segment, index) => segment !== '' || (index > 0 && index === segments.length - 1))
}

const isRecursiveSegment = segment => segment === '**' || segment === '***'

// The shell lists a directory through any link to it and keeps `..` after a match as written, so the kernel applies it
// to the match. A glob segment here matches hidden names too, and one that starts with a dot also matches `.` and `..`,
// as bash 3.2 does. Under each directory a glob segment is matched in, the rest of the pattern as written is a reading
// as well, since whatever it matches there lies inside that directory.
function walkPattern(prefix, segments, walk, depth) {
  spend(walk.overlay.allowance)
  if (!segments.length) {
    walk.found.add(prefix)
    walk.matches.add(prefix)
    return
  }
  const [segment, ...rest] = segments
  if (!hasGlob(segment)) { walkPattern(appendPath(prefix, segment), rest, walk, depth); return }
  if (isRecursiveSegment(segment)) { walkRecursive(prefix, segments, walk, depth); return }
  const entries = directoryEntriesOrUndefined(prefix, segment.startsWith('.'), walk)
  if (entries === undefined) return
  walk.found.add(appendPath(prefix, segments.join(sep)))
  const { allowance } = walk.overlay
  const tokens = globSegmentTokens(segment, allowance)
  for (const entry of entries) if (matchesGlobSegment(tokens, entry, allowance)) walkPattern(appendPath(prefix, entry), rest, walk, depth)
}

// `**` matches any number of path components, as zsh and bash's globstar read it, here through links to directories
// as zsh's `***` does. A directory already walked for the same rest of the pattern is not walked again.
function walkRecursive(prefix, segments, walk, depth) {
  if (depth > MAX_GLOB_DEPTH) throw new TooManyEntries()
  walkPattern(prefix, segments.slice(1), walk, depth)
  const physical = physicalPaths(prefix, walk.overlay)
  if (physical === undefined) throw new TooManyEntries()
  const key = `${[...physical].sort().join('\0')}\0\0${segments.join(sep)}`
  if (walk.visited.has(key)) return
  walk.visited.add(key)
  const entries = directoryEntriesOrUndefined(prefix, false, walk)
  if (entries === undefined) return
  walk.found.add(appendPath(prefix, segments.join(sep)))
  for (const entry of entries) walkPattern(appendPath(prefix, entry), segments, walk, depth + 1)
}

// What a glob may match in `directory`: the entries of each directory the kernel may reach for it and each name an
// earlier command may have made there. A path the shell cannot list matches nothing there.
function directoryEntriesOrUndefined(directory, includesDotEntries, walk) {
  const physical = physicalPaths(directory, walk.overlay)
  if (physical === undefined) throw new TooManyEntries()
  const forms = [...new Set([resolve(directory), ...physical])]
  const listings = [...physical, ...forms.flatMap(form => copyOrigins(form, walk.overlay))].map(listed => remembered(walk.overlay, 'list', listed, readdirOrUndefined)).filter(names => names !== undefined)
  const created = createdNamesIn(forms, walk.overlay)
  if (!listings.length && !created.size) return undefined
  const names = new Set([...listings.flat(), ...created])
  spend(walk.overlay.allowance, names.size)
  walk.budget.entries -= names.size
  if (walk.budget.entries < 0) throw new TooManyEntries()
  return [...(includesDotEntries ? ['.', '..'] : []), ...[...names].sort()]
}

const ANY_TEXT = Symbol('any text')
const ANY_CHARACTER = Symbol('any character')

// A glob segment as tokens: ANY_TEXT for a run of `*`, ANY_CHARACTER for `?` and for a bracket expression, which may
// match more than the shell would but never less, and each other character as itself.
function globSegmentTokens(segment, allowance) {
  spendOnCharacters(allowance, segment.length)
  const tokens = []
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index]
    if (char === '*') {
      if (tokens.at(-1) !== ANY_TEXT) tokens.push(ANY_TEXT)
    } else if (char === '?') tokens.push(ANY_CHARACTER)
    else if (char !== '[') tokens.push(char)
    else {
      const close = bracketClose(segment, index, allowance)
      if (close < 0) tokens.push(char)
      else {
        tokens.push(ANY_CHARACTER)
        index = close
      }
    }
  }
  return tokens
}

// Whether `name` matches the segment `tokens`. On a mismatch the match resumes one character further after the last
// ANY_TEXT it passed and never returns to an earlier one, so it makes about as many comparisons as the product of the
// two lengths at most; every CHARACTERS_PER_STEP comparisons spend a step of `allowance`.
function matchesGlobSegment(tokens, name, allowance) {
  let tokenIndex = 0
  let nameIndex = 0
  let resumeToken = -1
  let resumeName = 0
  for (let comparisons = 1; nameIndex < name.length; comparisons++) {
    if (comparisons % CHARACTERS_PER_STEP === 0) spend(allowance)
    const token = tokens[tokenIndex]
    if (token === ANY_TEXT) {
      resumeToken = ++tokenIndex
      resumeName = nameIndex
    } else if (token === ANY_CHARACTER || token === name[nameIndex]) {
      tokenIndex++
      nameIndex++
    } else if (resumeToken >= 0) {
      tokenIndex = resumeToken
      nameIndex = ++resumeName
    } else return false
  }
  if (tokens[tokenIndex] === ANY_TEXT) tokenIndex++
  return tokenIndex === tokens.length
}

// Each `[` of a segment may scan to its end, so every scan is paid for from `allowance`.
function bracketClose(segment, start, allowance) {
  const close = bracketExpressionEnd(segment, start)
  spendOnCharacters(allowance, (close < 0 ? segment.length : close) - start)
  return close
}

// Where the bracket expression that opens at `start` closes, or -1 when none does. A `]` right after `[`, `[!` or `[^`
// is a member, and so is every character of a `[:class:]`, `[=c=]` or `[.c.]` inside it.
function bracketExpressionEnd(segment, start) {
  let index = start + 1
  if (segment[index] === '!' || segment[index] === '^') index++
  if (segment[index] === ']') index++
  while (index < segment.length) {
    if (segment[index] === '[' && /[:=.]/.test(segment[index + 1] ?? '')) {
      const close = segment.indexOf(`${segment[index + 1]}]`, index + 2)
      if (close < 0) return -1
      index = close + 2
    } else if (segment[index] === ']') return index
    else index++
  }
  return -1
}

const DIRECTORY_FLAGS = /^-[LPe@qs]+$/
const STACK_ENTRY = /^[+-]\d+$/
const STACK_COMMANDS = new Set(['popd', 'pushd'])

const choosesPhysicalDirectory = flags => flags.join('').replace(/[^LP]/g, '').endsWith('P')

// bash and zsh look a directory up in CDPATH, or zsh's cdpath, unless it is absolute or starts with `.` or `..`; `~`
// and `$HOME` expand to the absolute HOME.
const UNREDIRECTED_DIRECTORY = /^(?:\/|\.\.?(?:\/|$)|~(?:\/|$)|\$\{HOME\}(?:\/|$))/

// An operand judged by its value: one every value of whose variables makes it absolute or start with ./ or ../, such
// as `$W` after `W=/abs`, is not looked up either.
function noteRedirectableDirectory(command, word, variables, context) {
  if (UNREDIRECTED_DIRECTORY.test(withoutShapeMarks(word))) return
  const values = referencedNames(word).length ? substitutedValues(word, variables, context) : []
  if (values.length && values.every(value => isPath(value) && UNREDIRECTED_VALUE.test(withoutShapeMarks(literalText(value.value))))) return
  unmodelled(context, `the ${command} operand \`${excerpt(word)}\`, neither absolute nor starting with ./, ../, ~ or $HOME, so CDPATH could decide where it goes`)
}

const UNREDIRECTED_VALUE = /^(?:\/|\.\.?(?:\/|$))/

// An assignment before cd, such as HOME or CDPATH, holds while cd runs.
function changeDirectory(shell, argv, context, env) {
  const variables = withAssignments(shell.variables, Object.entries(env), context)
  enter(shell, directoriesChangedTo(shell, argv, context, variables), context)
  return []
}

// popd, pushd with no operand, which swaps the top of the stack with where the shell is, and a stack entry such as
// `+1` return to a directory the shell was in before. Under zsh's AUTO_PUSHD every cd pushes onto the stack as well, so
// both stacks are kept and both readings judged; a stack entry may name any directory the shell entered. An assignment
// to zsh's dirstack or bash's DIRSTACK may load the stack with any directory, so a popd or pushd with no operand is
// followed but not modelled.
function directoriesChangedTo(shell, argv, context, variables) {
  const words = argv.slice(1)
  const operands = words.filter(word => word !== '--' && !DIRECTORY_FLAGS.test(word))
  const unknown = operands.find(word => /^-./.test(word) && !STACK_ENTRY.test(word))
  if (unknown !== undefined) unmodelled(context, `the option \`${excerpt(unknown)}\` of ${argv[0]}`)
  if (!operands.length && STACK_COMMANDS.has(argv[0])) unmodelled(context, `${argv[0]} with no operand, which enters a directory from the directory stack`)
  if (operands.length > 1) unmodelled(context, `${argv[0]} with more than one operand (\`${excerpt(operands.map(shownText).join(' '))}\`), which zsh reads as a substitution in the current directory`)
  const expandsApart = noteOperandsExpandingApart(argv[0], operands, { ...shell, variables }, context)
  for (const operand of operands) noteRedirectableDirectory(argv[0], operand, variables, context)
  if (operands.some(word => STACK_ENTRY.test(word))) return uniqueReadings(shell.visited.flat())
  if (argv[0] === 'popd') return poppedPlaces(shell)
  if (argv[0] === 'pushd' && !operands.length) {
    const stays = shell.places
    const swapped = poppedPlaces(shell)
    shell.pushed.push(stays)
    shell.autoPushed.push(stays)
    return swapped
  }
  pushPlaces(shell, argv[0] === 'pushd')
  return enteredPlaces({ ...shell, variables }, operands, choosesPhysicalDirectory(words.filter(word => DIRECTORY_FLAGS.test(word))), context, expandsApart)
}

/**
 * Whether a directory operand among `operands` may make more or fewer than one word, which zsh reads as a substitution
 * in the current directory, or leave the shell where it is; each is noted as not modelled. An operand is modelled only
 * as a plain word: one that holds no glob or brace character, as typed or in a value a variable gives it, and that the
 * shell passes as exactly one word. A glob is judged where it leads all the same.
 */
function noteOperandsExpandingApart(command, operands, shell, context) {
  const shaped = operands.find(word => holdsGlobOrBraceCharacter(word, shell, context))
  if (shaped !== undefined) {
    unmodelled(context, expandingOperandConstruct(command, shaped, 'which holds a glob or brace character and '))
    return true
  }
  if (operands.length !== 1 || makesOneWord(operands[0], shell.places, shell, context)) return false
  unmodelled(context, expandingOperandConstruct(command, operands[0], ''))
  return true
}

const expandingOperandConstruct = (command, operand, holding) => `the ${command} operand \`${excerpt(withoutShapeMarks(operand))}\`, ${holding}which the shell may expand into more or fewer than one word, so zsh may substitute in the current directory or the shell may stay`

// A quoted glob or brace character counts as well; the braces of `${NAME}` do not.
function holdsGlobOrBraceCharacter(word, shell, context) {
  if (GLOB_OR_BRACE.test(literalText(withoutShapeMarks(word).replace(VARIABLE_REFERENCE, '')))) return true
  return substitutedValues(word, shell.variables, context).some(expansion => isPath(expansion) && GLOB_OR_BRACE.test(literalText(withoutShapeMarks(expansion.value))))
}

function pushPlaces(shell, isPushd) {
  if (isPushd) shell.pushed.push(shell.places)
  shell.autoPushed.push(shell.places)
}

// The places the top of either stack holds, each stack popped. A stack that is empty fails the command, which leaves
// the shell where it is.
function poppedPlaces(shell) {
  return uniqueReadings([shell.pushed, shell.autoPushed].flatMap(stack => stack.pop() ?? shell.places))
}

// A directory change sets PWD to where the shell may be, as bash and zsh do.
function enter(shell, places, context) {
  shell.previous = shell.places
  shell.entered = places.length > MAX_DIRECTORY_READINGS ? undefined : places.entered
  shell.places = places.length > MAX_DIRECTORY_READINGS ? [unresolvedReading(UNRESOLVABLE, `a directory with more than ${MAX_DIRECTORY_READINGS} possible readings`)] : places
  shell.visited.push(shell.places)
  shell.variables = new Map(shell.variables).set('PWD', shell.places.every(isPath) ? heldValue(shell.places.map(place => standingIn(place.path, SINGLE_QUOTED_LITERALS))) : undefined)
  notePlaces(context, shell.places)
}

// zsh's AUTO_CD runs a command that is only a directory as a cd into it, while bash fails to run it and stays.
function mayEnterAutomatically(word, shell, context) {
  return wordReadings(word, shell, context, { notesShapes: false }).some(reading => isPath(reading) && directoryState(reading.path, context.overlay) !== NO)
}
function isDefiniteDirectory(word, shell, context) {
  return wordReadings(word, shell, context, { notesShapes: false }).every(reading => isPath(reading) && directoryState(reading.path, context.overlay) === YES)
}

function enterAutomatically(shell, word, context) {
  noteRedirectableDirectory('cd', word, shell.variables, context)
  noteOperandsExpandingApart('cd', [word], shell, context)
  const stays = shell.places
  pushPlaces(shell, false)
  enter(shell, uniqueReadings([...enteredPlaces(shell, [word], false, context), ...stays]), context)
  return []
}

// A `cd` with more than one operand, one whose operand may expand into another number of words, or one the shell may
// fail to enter, can leave the shell where it was. Where only a failure leaves it there, `entered` holds where it is
// when the change succeeds.
function enteredPlaces(shell, operands, isPhysical, context, expandsApart = false) {
  if (operands.length === 1 && operands[0] === '-') return shell.previous ?? [unresolvedReading(VARIABLE, 'the directory OLDPWD names')]
  const targets = (operands.length ? operands : ['~']).flatMap(operand => [operand, ...cdpathWords(operand, shell)]).flatMap(word => wordReadings(word, shell, context))
  const reached = targets.map(target => (isPath(target) ? directoryReached(target.path, isPhysical, context.overlay) : { places: [target], mayStay: false }))
  const mayStay = expandsApart || operands.length > 1 || reached.some(entry => entry.mayStay)
  const places = uniqueReadings([...reached.flatMap(entry => entry.places), ...(mayStay ? shell.places : [])])
  if (!expandsApart && operands.length <= 1) places.entered = uniqueReadings(reached.flatMap(entry => entry.places))
  return places
}

// bash and zsh look a relative directory that starts with neither `.` nor `..` up in each CDPATH entry, an empty entry
// standing for the directory the shell is in. A CDPATH the command does not set is a variable the guard cannot expand.
function cdpathWords(operand, shell) {
  if (isAbsolute(operand) || /^\.\.?(?:\/|$)/.test(operand)) return []
  const cdpaths = valuesOf(shell.variables.get('CDPATH')).filter(cdpath => typeof cdpath === 'string')
  return cdpaths.flatMap(cdpath => cdpath.split(':').filter(Boolean).map(entry => appendPath(entry, operand)))
}

// bash and zsh enter the logical directory, each `..` removing the name before it, when they can build it; otherwise
// they enter what the kernel resolves, and when that fails too they stay where they were.
function directoryReached(path, isPhysical, overlay) {
  const physical = physicalPaths(path, overlay)
  if (physical === undefined) return { places: [unresolvedReading(UNRESOLVABLE, `the directory \`${path}\`, which resolves more than ${MAX_PHYSICAL_READINGS} ways`)], mayStay: false }
  const physicalReadings = physical.map(form => pathReading(form))
  if (isPhysical) return { places: physicalReadings, mayStay: physical.some(form => directoryState(form, overlay) !== YES) }
  if (logicalDirectoryState(path, overlay) === YES) return { places: [pathReading(resolve(path))], mayStay: false }
  return { places: uniqueReadings([pathReading(resolve(path)), ...physicalReadings]), mayStay: true }
}

// bash builds a logical directory only when the name before each `..` is a directory and the result is one too.
function logicalDirectoryState(path, overlay) {
  let built = sep
  let state = YES
  for (const segment of path.split(sep)) {
    if (segment === '' || segment === '.') continue
    if (segment !== '..') { built = join(built, segment); continue }
    state = weakerState(state, directoryState(built, overlay))
    if (state === NO) return NO
    built = dirname(built)
  }
  return weakerState(state, directoryState(built, overlay))
}

const weakerState = (first, second) => ([first, second].includes(NO) ? NO : [first, second].includes(MAYBE) ? MAYBE : YES)

// `env -C` runs its command in the directory the kernel resolves, and runs nothing when it cannot enter it.
function physicalPlaces(word, shell, context) {
  return wordReadings(word, shell, context).flatMap(target => {
    if (!isPath(target)) return [target]
    const physical = physicalPaths(target.path, context.overlay)
    return physical ? physical.map(path => pathReading(path)) : [unresolvedReading(UNRESOLVABLE, `the directory \`${target.path}\`, which resolves more than ${MAX_PHYSICAL_READINGS} ways`)]
  })
}

const readingKey = reading => (isPath(reading) ? `path\0${reading.path}\0${reading.changesContents}\0${reading.pattern}` : `${reading.unresolved}\0${reading.subject}`)

// The readings that differ in `keyOf`, the first of each kept.
function distinctReadings(readings, keyOf) {
  const seen = new Set()
  return readings.filter(reading => {
    const key = keyOf(reading)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const uniqueReadings = readings => distinctReadings(readings, reading => (isPath(reading) ? `path\0${reading.path}` : readingKey(reading)))

const SHELLS = new Set(['bash', 'sh', 'zsh'])
const SHELL_OPTION_CLUSTER = /^[-+][A-Za-z]+$/
const SHELL_LONG_FLAGS = new Set(['--norc', '--noprofile', '--login', '--posix', '--restricted', '--verbose', '--noediting', '--no-rcs', '--no-globalrcs'])
const SHELL_LONG_VALUED = new Set(['--rcfile', '--init-file', '--emulate'])

// Where the command string a shell runs with -c is among its words, `at`: the first word after its options, or
// undefined when it runs none; and `end`, the index after the words its options, their values and that string or the
// script it runs take. A cluster that ends in o or O takes the next word as an option name; an option the guard cannot
// read leaves where the string starts unknown.
function shellCommandString(argv, context) {
  const name = commandName(argv[0])
  let runsString = false
  for (let index = 1; index < argv.length; index++) {
    const word = argv[index]
    if (word === '--' || word === '-') return { at: runsString && index + 1 < argv.length ? index + 1 : undefined, end: index + 2 }
    if (!/^[-+]/.test(word)) return { at: runsString ? index : undefined, end: index + 1 }
    if (SHELL_LONG_VALUED.has(word)) index++
    else if (SHELL_LONG_FLAGS.has(word)) continue
    else if (!SHELL_OPTION_CLUSTER.test(word) || /[oO]./.test(word)) {
      unmodelled(context, `the option \`${excerpt(word)}\` of ${name}, which leaves unclear where its command string starts`)
      return { at: undefined, end: index + 1 }
    } else {
      if (word.startsWith('-') && word.includes('c')) runsString = true
      if (/[oO]$/.test(word)) index++
    }
  }
  return { at: undefined, end: argv.length }
}

// The readings a command's own words give: the paths it changes and the entries it makes inside a destination
// directory, which it records as changed for the commands after it, and the sources a link it makes points at, which it
// only reads. A copy or move that keeps links records the trees it makes. Each word of a target command must lie in the
// subset the guard models, and none may reach the command as an option or as more than one word unseen. Which operand
// is a destination, a mode or an option's value is read from the words the shell passes once it expands them.
function argumentReadings(argv, places, shell, context) {
  const args = argv.slice(1)
  const plan = commandPlan(commandName(argv[0]), args, word => wordSpan(word, places, shell, context))
  if (plan.isTarget) {
    context.runsTargetCommand = true
    for (const word of args) noteShapes(word, context)
    const expanded = expandedOptionProblem(args, places, shell, context)
    if (expanded !== undefined) unmodelled(context, expanded)
  }
  if (plan.unmodelled !== undefined) unmodelled(context, plan.unmodelled)
  if (plan.unfollowed !== undefined) unfollowed(context, plan.unfollowed)
  return distinctReadings(plan.targets.flatMap(targets => targetReadings(targets, places, context)), readingKey)
}

// Why a word before `--` that does not start with `-` may still reach the command as an option, through a brace
// alternative, a value a variable gives it or a glob match that starts with `-`, or as several words, through a value
// with blanks that bash splits and zsh does not.
function expandedOptionProblem(args, places, shell, context) {
  for (const word of args) {
    const plain = withoutShapeMarks(word)
    if (plain === '--') return undefined
    if (plain.startsWith('-')) continue
    const problem = wordOptionProblem(word, places, shell, context)
    if (problem !== undefined) return problem
  }
  return undefined
}

function wordOptionProblem(word, places, shell, context) {
  const alternatives = braceAlternatives(word, context.overlay.allowance)
  if (alternatives === undefined) return longBraceListConstruct(word)
  for (const alternative of alternatives) {
    for (const expansion of substitutedValues(alternative, shell.variables, context)) {
      if (!isPath(expansion)) continue
      const value = withoutShapeMarks(literalText(expansion.value))
      if (value.startsWith('-')) return `the word \`${excerpt(word)}\`, expanding to the option \`${excerpt(value)}\``
      if (expansion.substitutes && BLANKS.test(value)) return `the word \`${excerpt(word)}\`, whose value \`${excerpt(value)}\` bash splits into several words and zsh does not`
      if (globMatchesOption(value, places, context)) return `the word \`${excerpt(word)}\`, a glob that matches a name starting with \`-\``
    }
  }
  return undefined
}

// Whether the first segment of the relative glob `value` matches a name starting with `-` where the command runs; a
// directory too large to list counts as one that holds such a name.
function globMatchesOption(value, places, context) {
  const [first] = value.split(sep)
  if (isAbsolute(value) || !hasGlob(first)) return false
  const { allowance } = context.overlay
  const tokens = globSegmentTokens(first, allowance)
  const walk = { budget: context.budget, overlay: context.overlay }
  return places.filter(isPath).some(place => {
    try {
      return (directoryEntriesOrUndefined(place.path, false, walk) ?? []).some(name => name.startsWith('-') && matchesGlobSegment(tokens, name, allowance))
    } catch (error) {
      if (error instanceof TooManyEntries) return true
      throw error
    }
  })
}

// Every word a plan names is an item; only a destination that comes last however the shell passes the operands is
// `kept` from a removal its sources undergo.
function targetReadings({ paths, destinations, kept = [], link, changesContents, copiesTrees, nestsSources, removes, unlinksLinks, movesLinks }, places, context) {
  const destinationItems = new Set(destinations.map(destination => destination.directory))
  const changed = paths.flatMap(item => {
    const isRemoved = removes === OPERANDS || (removes === SOURCES && !kept.includes(item))
    const isLinkItself = unlinksLinks || (movesLinks && !destinationItems.has(item)) || link?.isNoDereference === true
    return itemReadings(item, context, { places, changesContents }).map(reading => (isLinkItself ? withLinkForms(reading, context.overlay) : withForms(reading, context.overlay))).map(reading => ({ reading, isRemoved }))
  })
  const entries = withEachForms(destinations.flatMap(destination => entryReadings(destination, places, context, changesContents, link?.isNoDereference === true)), context.overlay)
  const linked = link ? withEachForms(linkSourceReadings(link, places, context), context.overlay) : []
  for (const { reading, isRemoved } of changed) recordChange(reading, context.overlay, isRemoved)
  for (const reading of entries) recordChange(reading, context.overlay, false)
  if (copiesTrees) for (const destination of destinations) recordCopies(destination, places, context, nestsSources)
  return [...changed.map(({ reading }) => reading), ...entries, ...linked]
}

// A copy, move or link into an existing directory changes the entry named after each source there, which may be a
// link of its own.
function entryReadings({ directory, sources }, places, context, changesContents, isNoDereference = false) {
  // ln -n replaces a symbolic link it is given as its destination instead of linking inside the directory it reaches.
  const directories = itemReadings(directory, context, { places }).filter(target => isPath(target) && directoryState(target.path, context.overlay) !== NO && !(isNoDereference && sources.length === 1 && isSymbolicLink(target.path)))
  if (!directories.length) return []
  return sources.flatMap(source => itemReadings(source, context, { places })).flatMap(name => (isPath(name)
    ? directories.map(target => pathReading(appendPath(target.path, basename(name.path)), changesContents))
    : [name]))
}

// rm, rmdir and unlink remove a symbolic link itself, not what it points at, and mv moves a source that is one, never
// one that may be its destination: a path whose last component is a link on
// disk at every place its parent resolves to, which no earlier command changed, is judged where the link is. A trailing
// slash, or a last component of `.` or `..`, makes the kernel follow the link, so that path is judged where it leads.
function withLinkForms(reading, overlay) {
  if (!isPath(reading) || reading.path.endsWith(sep) || /^\.\.?$/.test(basename(reading.path))) return withForms(reading, overlay)
  const locations = entryLocations(reading.path, overlay)
  const isLink = location => !isChangedAt(location, overlay) && remembered(overlay, 'link', location, linkTargetOrUndefined) !== undefined
  return locations.every(isLink) ? { ...reading, forms: locations } : withForms(reading, overlay)
}

// A copy or move that keeps links makes a tree that holds the links its source holds: at its destination, and at the
// entry named after each source inside it where the destination is or may be a directory or, for rsync, where the
// source has no trailing slash. A source is taken at every path it reaches, as typed and as the kernel resolves it.
function recordCopies({ directory, sources }, places, context, nestsSources) {
  const originals = withEachForms(sources.flatMap(source => itemReadings(source, context, { places })), context.overlay).filter(isPath)
  for (const destination of itemReadings(directory, context, { places }).filter(isPath)) {
    const isPlainDestination = directoryState(destination.path, context.overlay) === NO
    for (const original of originals) {
      const nests = nestsSources ? !original.path.endsWith(sep) : !isPlainDestination
      const copies = nests ? [destination.path, appendPath(destination.path, basename(original.path))] : [destination.path]
      for (const copy of copies) for (const form of original.forms) recordCopy(copy, form, context.overlay)
    }
  }
}

// The kernel resolves a relative symbolic link from the directory that holds the link, so each relative source is
// judged from every directory the link may be made in. Each link is recorded for the commands after it.
function linkSourceReadings(link, places, context) {
  const placements = linkPlacements(link, places, context)
  return link.sources.flatMap(source => {
    if (source.reading !== undefined) return [source.reading]
    noteShapes(source.value, context)
    const value = withoutShapeMarks(literalText(source.value))
    if (value === '') return []
    const texts = storedLinkTexts(value, places, context)
    if (texts === undefined) return [tooManyEntries(value)]
    return placements.flatMap(placement => texts.map(text => linkTargetReading(text, value, placement, context)))
  })
}

function linkTargetReading(text, value, { directory, linkPath }, context) {
  const pattern = base => (text === value ? undefined : absolutePath(base, value))
  if (!isPath(directory)) return isAbsolute(text) ? pathReading(text, false, pattern(sep)) : relativeToUnresolved(text, directory)
  recordLink(linkPath ?? appendPath(directory.path, basename(text)), text, context.overlay)
  return pathReading(absolutePath(directory.path, text), false, pattern(directory.path))
}

// The texts ln stores for a source: the word as written and, for a glob, each match the shell makes of it, relative to
// the directory ln runs in when the word is relative.
function storedLinkTexts(value, places, context) {
  if (!hasGlob(value)) return [value]
  if (isAbsolute(value)) {
    const matches = globMatches(sep, value, context)
    return matches && [...new Set([value, ...matches])]
  }
  const texts = [value]
  for (const place of places.filter(isPath)) {
    const base = appendPath(place.path, '')
    const matches = globMatches(place.path, value, context)
    if (matches === undefined) return undefined
    texts.push(...matches.map(match => match.slice(base.length)))
  }
  return [...new Set(texts)]
}

// Where a link is made: `{ directory, linkPath }`, with linkPath the destination itself for a link made beside it, or
// undefined for a link named after its source inside the directory: each destination that is or may be a directory,
// or, where ln may get one operand, where it runs. Where a destination cannot be resolved, the directories ln runs in
// are judged as well.
function linkPlacements({ destinations, isLone, isNoDereference }, places, context) {
  const inside = directory => ({ directory, linkPath: undefined })
  const readings = destinations.flatMap(destination => itemReadings(destination, context, { places }))
  const placements = readings.flatMap(reading => {
    if (!isPath(reading)) return [inside(reading)]
    const beside = { directory: pathReading(dirname(reading.path)), linkPath: reading.path }
    const state = directoryState(reading.path, context.overlay)
    if (state === NO || (state === YES && isNoDereference && isSymbolicLink(reading.path))) return [beside]
    return state === YES ? [inside(reading)] : [inside(reading), beside]
  })
  return isLone || !readings.every(isPath) ? [...placements, ...places.map(inside)] : placements
}

const never = () => false

// The only options a target command accepts: short flags, short options that take a value from the rest of their word
// or from the next word, long flags, and long options that take a value only after `=`.
function optionList(flags, { valued = '', long = [], longValued = [] } = {}) {
  return { flags, valued, long, longValued }
}

// The option names and the operands, everything after a bare `--` among them and, before any other operand, every
// word `isOperand` claims, with each word an option takes as its value from the next word in `values`; or
// `{ unknown, isAfterOperand }` with the first word the list does not accept. An option after an operand is not
// accepted: GNU tools read it as an option and BSD tools as an operand.
function parseArguments(args, list, isOperand = never) {
  const operands = []
  const options = []
  const values = []
  for (let index = 0; index < args.length; index++) {
    const word = args[index]
    if (word === '--') { operands.push(...args.slice(index + 1)); break }
    if (word === '-' || !word.startsWith('-') || (!operands.length && isOperand(word))) { operands.push(word); continue }
    if (operands.length) return { unknown: word, isAfterOperand: true }
    const parsed = word.startsWith('--') ? longOption(word, list) : shortOptions(word, args[index + 1], list)
    if (parsed === undefined) return { unknown: word, isAfterOperand: false }
    options.push(...parsed.options)
    if (parsed.takesNext) values.push(args[++index])
  }
  return { operands, options, values }
}

function longOption(word, { long, longValued }) {
  const separator = word.indexOf('=')
  if (separator < 0) {
    if (long.includes(word)) return { options: [{ name: word }], takesNext: false }
    // A long option that takes a value and is not one whose value is optional takes the next word as it.
    return longValued.includes(word) ? { options: [{ name: word }], takesNext: true } : undefined
  }
  const name = word.slice(0, separator)
  return longValued.includes(name) ? { options: [{ name }], takesNext: false } : undefined
}

// A cluster such as -rf is split into its letters; a letter that takes a value takes the rest of the word, or the next
// word when it ends the cluster.
function shortOptions(word, next, { flags, valued }) {
  const options = []
  for (let at = 1; at < word.length; at++) {
    const name = `-${word[at]}`
    const rest = word.slice(at + 1)
    if (valued.includes(word[at])) {
      if (rest === '' && next === undefined) return undefined
      options.push({ name })
      return { options, takesNext: rest === '' }
    }
    if (!flags.includes(word[at])) return undefined
    options.push({ name })
  }
  return { options, takesNext: false }
}

/**
 * The words a command gets as operands, as the shell passes them: what each option value typed as a word of its own
 * leaves after the value, then each operand. A value word that may not make its value first leaves unknown which word
 * is the value, so no word is first for certain and one fewer may be an operand.
 */
function operandSpan({ operands, values }, spanOf) {
  let span = EMPTY_SPAN
  let unknownValues = 0
  for (const word of values) {
    const value = spanOf(word)
    if (value.first === undefined) unknownValues++
    span = followedBy(span, value.first === undefined ? value : afterFirst(value))
  }
  span = operands.map(spanOf).reduce(followedBy, span)
  if (!unknownValues) return span
  const fewest = Math.max(0, span.fewest - unknownValues)
  return { ...span, fewest, first: undefined, last: fewest > 0 ? span.last : undefined }
}

// No chmod option letter is a mode letter, so a word such as -x or -rwx is a mode that removes permissions.
const isSymbolicMode = word => /^-[rwxXstugoa,+=-]+$/.test(word)

const NO_DESTINATIONS = []
const hasOption = (options, ...names) => options.some(option => names.includes(option.name))
const LONE_LINK_DIRECTORY = '.'

const changesEveryOperand = ({ span }) => ({ paths: span.items, destinations: NO_DESTINATIONS })

// chmod's mode, chown's owner and chflags' flags come before the files they change, so only an operand that is first
// however the shell passes the operands is passed over.
const changesOperandsAfterFirst = ({ span }) => ({ paths: span.items.filter(item => item !== span.first), destinations: NO_DESTINATIONS })

// Each operand that may come last is the destination of the others where the shell may pass two or more; a command
// that may get one operand makes its entry in `loneOperandDirectory`.
function sourcesAndDestination(span, loneOperandDirectory) {
  const destinations = lastOperands(span).map(directory => ({ directory, sources: span.items.filter(item => item !== directory) }))
  const lone = loneOperandDirectory !== undefined && mayBeLoneOperand(span) ? [{ directory: valueItem(loneOperandDirectory), sources: span.items }] : NO_DESTINATIONS
  return { paths: span.items, destinations: [...destinations, ...lone], kept: keptDestinations(span) }
}

const lastOperands = span => (span.most < 2 ? [] : span.lasts)
const mayBeLoneOperand = span => span.fewest <= 1 && span.most >= 1
const keptDestinations = span => (span.fewest >= 2 && span.last !== undefined ? [span.last] : [])

// A hard link's source is read from where ln runs, and a symbolic link's from the directory the link is made in: at
// or inside the last operand or, with one operand, where ln runs.
function changesLinkEnds({ span, options }) {
  const ends = sourcesAndDestination(span, LONE_LINK_DIRECTORY)
  if (!hasOption(options, '-s')) return ends
  const destinations = lastOperands(span)
  const isLone = mayBeLoneOperand(span)
  const kept = isLone ? [] : keptDestinations(span)
  const link = { sources: span.items.filter(item => !kept.includes(item)), destinations, isLone, isNoDereference: hasOption(options, '-n') }
  return { paths: destinations, destinations: ends.destinations, link }
}

const changesMoveEnds = ({ span }) => sourcesAndDestination(span, undefined)

function changesDestination({ span }) {
  const destinations = lastOperands(span)
  return { paths: destinations, destinations: destinations.map(directory => ({ directory, sources: span.items.filter(item => item !== directory) })) }
}

const changesInstallTargets = parsed => (hasOption(parsed.options, '-d') ? changesEveryOperand(parsed) : changesDestination(parsed))

const isRemote = word => /^[^/]*:/.test(word)
const isRemoteItem = item => item.value !== undefined && isRemote(withoutShapeMarks(literalText(item.value)))

function changesLocalLastOperand({ span }) {
  const destinations = lastOperands(span).filter(item => !isRemoteItem(item))
  return { paths: destinations, destinations: destinations.map(directory => ({ directory, sources: span.items.filter(item => item !== directory && !isRemoteItem(item)) })) }
}

const always = () => true
const keepsLinksWith = (...names) => options => hasOption(options, ...names)

// Which of a command's words it may remove: every operand, or every one but its destination.
const OPERANDS = 'operands'
const SOURCES = 'sources'

// Each command that changes paths: the only options it accepts, which words it changes and which it may remove,
// whether it also changes what a directory among them holds, whether the trees it copies or moves keep the links they
// hold, and whether it nests a source without a trailing slash inside its destination. None of these options makes a
// link or follows a link already beneath the destination; any other option is not modelled. cp's -L and rsync's -L and
// --copy-links follow the links a source holds, which only reads more, so a tree they copy is still taken to keep them.
const TARGET_COMMANDS = new Map([
  ['rm', { options: optionList('rRfidv'), changes: changesEveryOperand, changesContents: true, removes: OPERANDS, unlinksLinks: true }],
  ['rmdir', { options: optionList('p'), changes: changesEveryOperand, changesContents: true, removes: OPERANDS, unlinksLinks: true }],
  ['unlink', { options: optionList(''), changes: changesEveryOperand, changesContents: true, removes: OPERANDS, unlinksLinks: true }],
  ['tee', { options: optionList('a'), changes: changesEveryOperand }],
  ['touch', { options: optionList('c'), changes: changesEveryOperand }],
  ['truncate', { options: optionList('', { valued: 's' }), changes: changesEveryOperand }],
  ['mkdir', { options: optionList('pv', { valued: 'm' }), changes: changesEveryOperand }],
  ['chmod', { options: optionList('Rv'), isOperand: isSymbolicMode, changes: changesOperandsAfterFirst, changesContents: true }],
  ['chown', { options: optionList('Rv'), changes: changesOperandsAfterFirst, changesContents: true }],
  ['chflags', { options: optionList(''), changes: changesOperandsAfterFirst, changesContents: true }],
  ['ln', { options: optionList('sfnv'), changes: changesLinkEnds }],
  ['mv', { options: optionList('finv'), changes: changesMoveEnds, changesContents: true, copiesTrees: always, removes: SOURCES, movesLinks: true }],
  ['cp', { options: optionList('RrafinpvcLHPXxN'), changes: changesDestination, changesContents: true, copiesTrees: keepsLinksWith('-R', '-r', '-a') }],
  ['install', { options: optionList('dv', { valued: 'm' }), changes: changesInstallTargets }],
  ['rsync', { options: optionList('arvzlLchinqtpogDuP', { long: ['--delete', '--links', '--copy-links', '--checksum', '--dry-run', '--human-readable', '--itemize-changes', '--progress', '--stats', '--times', '--perms', '--update', '--partial'], longValued: ['--exclude', '--include', '--info'] }), changes: changesLocalLastOperand, changesContents: true, copiesTrees: keepsLinksWith('-a', '-l', '--links'), nestsSources: true }],
  ['ditto', { options: optionList('Vvckx', { long: ['--keepParent', '--norsrc', '--noextattr', '--noqtn', '--noacl', '--nocache'] }), changes: changesDestination, changesContents: true, copiesTrees: always }],
])

const DD_OPERANDS = new Set(['if', 'of', 'ibs', 'obs', 'bs', 'cbs', 'count', 'skip', 'iseek', 'seek', 'oseek', 'conv', 'iflag', 'oflag', 'status', 'files', 'fillchar', 'speed'])

const READS_ONLY = { paths: [], destinations: NO_DESTINATIONS, kept: [], changesContents: false, copiesTrees: false, nestsSources: false }

/**
 * What a command's arguments change: `{ targets, unmodelled, isTarget }`, with one plan per reading the guard judges,
 * the option or operand it does not model, and whether the command is one the guard judges at all. Each plan names
 * items of the spans `spanOf` gives for the words, so its roles hold for every argument list the shell may pass.
 */
function commandPlan(name, args, spanOf) {
  if (name === 'find') return findPlan(args, spanOf)
  if (name === 'sed') return sedPlan(args, spanOf)
  if (name === 'dd') return ddPlan(args, spanOf)
  if (name === 'sort') return sortPlan(args, spanOf)
  if (name === 'mktemp') return mktempPlan(args, spanOf)
  if (name === 'uniq') return uniqPlan(args, spanOf)
  const rule = TARGET_COMMANDS.get(name)
  if (!rule) return { targets: [READS_ONLY], isTarget: false }
  const parsed = parseArguments(args, rule.options, rule.isOperand)
  if (parsed.unknown !== undefined) return unmodelledPlan(optionConstruct(name, parsed), args, spanOf)
  return {
    targets: [{
      ...READS_ONLY,
      ...rule.changes({ span: operandSpan(parsed, spanOf), options: parsed.options }),
      changesContents: rule.changesContents === true,
      copiesTrees: rule.copiesTrees?.(parsed.options) === true,
      nestsSources: rule.nestsSources === true,
      removes: rule.removes,
      unlinksLinks: rule.unlinksLinks === true,
      movesLinks: rule.movesLinks === true,
    }],
    isTarget: true,
  }
}

function optionConstruct(name, { unknown, isAfterOperand }) {
  if (isAfterOperand) return `the option \`${excerpt(unknown)}\` after an operand of ${name}, read as an operand by BSD ${name} and as an option by GNU ${name}`
  return `the option \`${excerpt(unknown)}\` of ${name}`
}

// A command with an option or operand the guard does not model may change any of `words` and whatever it holds, so a
// denial can name a protected path one of them reaches.
function unmodelledPlan(construct, words, spanOf) {
  return { targets: [{ ...READS_ONLY, paths: words.filter(word => !word.startsWith('-')).flatMap(word => spanOf(word).items), changesContents: true, removes: OPERANDS }], unmodelled: construct, isTarget: true }
}

const IN_PLACE_OPTION = /^-[^-]*[iI]|^--in-place/

// sed changes the files it names in place, and the file a w or W command or an s///w flag names, which the guard does
// not model: such a script, and one read from a file, counts near a protected root. BSD sed takes the backup suffix of
// a detached -i from the next word and GNU sed only an attached one, so each reading names its own files; the first
// operand is the script.
function sedPlan(args, spanOf) {
  const writes = sedScriptConstruct(args, spanOf)
  if (!args.some(word => IN_PLACE_OPTION.test(withoutShapeMarks(word)))) return { targets: [READS_ONLY], isTarget: false, unfollowed: writes }
  const readings = [true, false].map(isSuffixNextWord => inPlaceArguments(args, isSuffixNextWord))
  const failed = readings.find(reading => reading.unknown !== undefined)
  if (failed) return { ...unmodelledPlan(optionConstruct('sed', failed), args, spanOf), unfollowed: writes }
  return { targets: readings.map(parsed => ({ ...READS_ONLY, ...changesOperandsAfterFirst({ span: operandSpan(parsed, spanOf) }) })), isTarget: true, unfollowed: writes }
}

// Why sed's script, under either reading of a detached -i, may write a file or run a command the guard does not model.
function sedScriptConstruct(args, spanOf) {
  for (const isSuffixNextWord of [true, false]) {
    const { scripts, readsFile } = sedScripts(args, isSuffixNextWord)
    if (readsFile) return 'a sed script read from a file, which may write files the guard does not model'
    for (const item of scripts.flatMap(script => spanOf(script).items)) {
      if (item.reading !== undefined) return 'a sed script whose text the guard cannot tell, which may write files the guard does not model'
      const script = withoutShapeMarks(literalText(item.value))
      if (sedScriptWrites(script)) return `the sed script \`${excerpt(script)}\`, which may write a file through a w or W command, an s///w flag or e`
    }
  }
  return undefined
}

// The script words of a sed command: each -e or --expression value, or else its first operand, and whether a -f or
// --file names a script file.
function sedScripts(args, isSuffixNextWord) {
  const scripts = []
  let operand
  let readsFile = false
  for (let index = 0; index < args.length; index++) {
    const word = withoutShapeMarks(args[index])
    if (word === '--') { operand ??= args[index + 1]; break }
    if (word === '-' || !word.startsWith('-')) { operand ??= args[index]; continue }
    if (word.startsWith('--')) {
      const separator = word.indexOf('=')
      const name = separator < 0 ? word : word.slice(0, separator)
      const value = () => (separator < 0 ? args[++index] : args[index].slice(separator + 1))
      if (name === '--expression') scripts.push(value())
      else if (name === '--file') { readsFile = true; value() } else if (name === '--line-length' && separator < 0) index++
      continue
    }
    for (let at = 1; at < word.length; at++) {
      const letter = word[at]
      const rest = args[index].slice(at + 1)
      if (letter === 'e' || letter === 'f') {
        const value = rest !== '' ? rest : args[++index]
        if (letter === 'f') readsFile = true
        else if (value !== undefined) scripts.push(value)
        break
      }
      if (letter === 'i' || letter === 'I' || letter === 'l') {
        if (rest === '' && (letter === 'l' || isSuffixNextWord)) index++
        break
      }
    }
  }
  return { scripts: scripts.length || readsFile || operand === undefined ? scripts : [operand], readsFile }
}

/**
 * Whether the sed script `script` may write a file or run a command: a w or W command, an s command whose flags hold
 * w or e, an e command, or anything the scan does not read, such as an unknown command or an unclosed expression.
 * Addresses, regular expressions, replacements, labels and text are passed over, so a w inside one does not count.
 */
function sedScriptWrites(script) {
  const scan = { script, at: 0 }
  const peek = () => script[scan.at]
  const skip = pattern => { while (scan.at < script.length && pattern.test(script[scan.at])) scan.at++ }
  const toLineEnd = () => { while (scan.at < script.length && script[scan.at] !== '\n') scan.at += script[scan.at] === '\\' ? 2 : 1 }
  for (;;) {
    skip(/[\s;{}]/)
    if (scan.at >= script.length) return false
    if (peek() === '#') { toLineEnd(); continue }
    if (!sedAddress(scan)) return true
    skip(/[ \t]/)
    if (peek() === ',') {
      scan.at++
      skip(/[ \t]/)
      if (peek() === '+' || peek() === '~') { scan.at++; skip(/\d/) } else if (!sedAddress(scan)) return true
    }
    skip(/[ \t!]/)
    const command = script[scan.at++]
    if (command === undefined) return false
    if (command === '{' || command === '}' || command === ';') continue
    if ('wWe'.includes(command)) return true
    if (command === 's' || command === 'y') {
      if (!sedDelimited(scan, 2)) return true
      if (command === 's') {
        const flags = /^[^;\n}]*/.exec(script.slice(scan.at))[0]
        if (/[we]/.test(flags.split('#')[0])) return true
        scan.at += flags.length
      }
      continue
    }
    if ('aicrRbtTv:'.includes(command)) { toLineEnd(); continue }
    if ('qQlL'.includes(command)) { skip(/[ \t\d]/); continue }
    if (!'=dDgGhHnNpPxzF'.includes(command)) return true
  }
}

// Passes over one sed address: a line number with an optional ~step, `$`, or a regular expression in slashes or after
// a backslash and its delimiter, with I and M flags. False when an expression does not close.
function sedAddress(scan) {
  const { script } = scan
  if (/\d/.test(script[scan.at] ?? '')) {
    while (/\d/.test(script[scan.at] ?? '')) scan.at++
    if (script[scan.at] === '~') { scan.at++; while (/\d/.test(script[scan.at] ?? '')) scan.at++ }
    return true
  }
  if (script[scan.at] === '$') { scan.at++; return true }
  if (script[scan.at] !== '/' && script[scan.at] !== '\\') return true
  if (script[scan.at] === '\\') scan.at++
  const delimiter = script[scan.at]
  if (delimiter === undefined || delimiter === '\n') return false
  scan.at++
  if (!sedThrough(scan, delimiter)) return false
  while (/[IM]/.test(script[scan.at] ?? '')) scan.at++
  return true
}

// Passes over the `parts` delimited parts of an s or y command, from its delimiter. False when one does not close.
function sedDelimited(scan, parts) {
  const delimiter = scan.script[scan.at]
  if (delimiter === undefined || delimiter === '\n' || delimiter === '\\') return false
  scan.at++
  for (let part = 0; part < parts; part++) if (!sedThrough(scan, delimiter)) return false
  return true
}

function sedThrough(scan, delimiter) {
  const { script } = scan
  while (scan.at < script.length && script[scan.at] !== delimiter) scan.at += script[scan.at] === '\\' ? 2 : 1
  if (scan.at >= script.length) return false
  scan.at++
  return true
}

const SORT_VALUED_LETTERS = 'kotST'
const SORT_LONG_VALUED = ['--batch-size', '--compress-program', '--files0-from', '--key', '--output', '--random-source', '--buffer-size', '--field-separator', '--temporary-directory', '--parallel', '--sort']

// sort writes the file its -o, -oFILE, --output FILE or --output=FILE names, and its temporary files in the directory -T
// or --temporary-directory names, a long option abbreviated as GNU allows.
function sortPlan(args, spanOf) {
  const outputs = []
  for (let index = 0; index < args.length; index++) {
    const word = withoutShapeMarks(args[index])
    if (word === '--') break
    if (word.startsWith('--')) {
      const separator = word.indexOf('=')
      const name = separator < 0 ? word : word.slice(0, separator)
      const matches = SORT_LONG_VALUED.filter(option => option.startsWith(name))
      if (!matches.length) continue
      const value = separator < 0 ? args[++index] : args[index].slice(separator + 1)
      if (matches.includes('--output') || matches.includes('--temporary-directory')) outputs.push(value)
      continue
    }
    if (!word.startsWith('-') || word === '-') continue
    for (let at = 1; at < word.length; at++) {
      if (!SORT_VALUED_LETTERS.includes(word[at])) continue
      const rest = args[index].slice(at + 1)
      const value = rest !== '' ? rest : args[++index]
      if (word[at] === 'o' || word[at] === 'T') outputs.push(value)
      break
    }
  }
  const words = outputs.filter(word => word !== undefined)
  if (!words.length) return { targets: [READS_ONLY], isTarget: false }
  return { targets: [{ ...READS_ONLY, paths: words.flatMap(word => spanOf(word).items) }], isTarget: true }
}

// mktemp makes a file or directory from its template, where it lies or in the directory -p, --tmpdir or TMPDIR names,
// so the template and the directory a -p or --tmpdir names are judged, each as a path it makes an entry at or in.
function mktempPlan(args, spanOf) {
  const words = []
  for (let index = 0; index < args.length; index++) {
    const word = withoutShapeMarks(args[index])
    if (word === '--') { words.push(...args.slice(index + 1)); break }
    if (word.startsWith('--tmpdir=') || word.startsWith('--suffix=')) { if (word.startsWith('--tmpdir=')) words.push(args[index].slice(args[index].indexOf('=') + 1)); continue }
    if (word.startsWith('--') || word === '-') continue
    if (!word.startsWith('-')) { words.push(args[index]); continue }
    for (let at = 1; at < word.length; at++) {
      if (word[at] !== 'p' && word[at] !== 't') continue
      const rest = args[index].slice(at + 1)
      const value = rest !== '' ? rest : args[++index]
      if (word[at] === 'p' && value !== undefined) words.push(value)
      break
    }
  }
  return { targets: [{ ...READS_ONLY, paths: words.flatMap(word => spanOf(word).items) }], isTarget: true }
}

const UNIQ_OPTIONS = optionList('cdDiuz', { valued: 'fsw', long: ['--count', '--repeated', '--all-repeated', '--ignore-case', '--unique', '--zero-terminated', '--group'], longValued: ['--skip-fields', '--skip-chars', '--check-chars', '--all-repeated', '--group'] })

// uniq writes its second operand. With an option it does not list, which operand is the second is not modelled.
function uniqPlan(args, spanOf) {
  const parsed = parseArguments(args, UNIQ_OPTIONS)
  if (parsed.unknown !== undefined) return { targets: [READS_ONLY], isTarget: false, unfollowed: optionConstruct('uniq', parsed) }
  const span = operandSpan(parsed, spanOf)
  if (span.most < 2) return { targets: [READS_ONLY], isTarget: false }
  return { targets: [{ ...READS_ONLY, paths: span.items.filter(item => item !== span.first) }], isTarget: true }
}

function inPlaceArguments(args, isSuffixNextWord) {
  const operands = []
  const values = []
  for (let index = 0; index < args.length; index++) {
    const word = args[index]
    if (word === '--') { operands.push(...args.slice(index + 1)); break }
    if (word === '-' || !word.startsWith('-')) { operands.push(word); continue }
    if (operands.length) return { unknown: word, isAfterOperand: true }
    if (!word.startsWith('-i')) return { unknown: word, isAfterOperand: false }
    if (word === '-i' && isSuffixNextWord && index + 1 < args.length) values.push(args[++index])
  }
  return { operands, values }
}

const operandValue = word => word.slice(word.indexOf('=') + 1)

// find whose only writing action is -delete removes what lies at and under its start points, as rm -r does; any other
// find only reads, and findActionProblem judges its actions.
function findPlan(args, spanOf) {
  const starts = deletingFindStarts(args, spanOf)
  if (starts === undefined) return { targets: [READS_ONLY], isTarget: false }
  return { targets: [{ ...READS_ONLY, paths: starts.flatMap(word => spanOf(word).items), changesContents: true, removes: OPERANDS, unlinksLinks: true }], isTarget: true }
}

const FIND_GLOBAL_FLAGS = /^-(?:[PEXdsx]+|O\d+)$/
const FIND_FOLLOWS_LINKS = new Set(['-L', '-H', '-follow'])

/**
 * The start points of a find whose only writing action is -delete, which follows no link and whose every word the guard
 * can tell: the words before its first expression word (one that starts with `-`, `(`, `!` or `,`) past its global
 * options, each BSD -f path, or `.` where it names none. Undefined for any other find.
 */
function deletingFindStarts(args, spanOf) {
  const values = args.flatMap(word => spanOf(word).items).map(item => (item.value === undefined ? undefined : withoutShapeMarks(literalText(item.value))))
  if (values.includes(undefined) || !values.includes('-delete') || values.some(value => FIND_FOLLOWS_LINKS.has(value) || (value !== '-delete' && FIND_WRITING_ACTION.test(value)))) return undefined
  const starts = []
  let index = 0
  while (index < args.length) {
    const word = withoutShapeMarks(literalText(args[index]))
    if (word === '-f' && index + 1 < args.length) starts.push(args[index + 1])
    if (word === '-f' || word === '-D') index += 2
    else if (FIND_GLOBAL_FLAGS.test(word)) index++
    else break
  }
  for (; index < args.length && !/^[-(!,]/.test(withoutShapeMarks(literalText(args[index]))); index++) starts.push(args[index])
  return starts.length ? starts : ['.']
}

function ddPlan(args, spanOf) {
  const unknown = args.find(word => !word.includes('=') || !DD_OPERANDS.has(word.slice(0, word.indexOf('='))))
  if (unknown !== undefined) return unmodelledPlan(`the operand \`${excerpt(unknown)}\` of dd`, args.map(operandValue), spanOf)
  return { targets: [{ ...READS_ONLY, paths: args.filter(word => word.startsWith('of=')).flatMap(word => spanOf(operandValue(word)).items) }], isTarget: true }
}

const TARGET_NAMES = [...TARGET_COMMANDS.keys(), 'sed', 'dd']

// Whether a call may change a path: its text, read with no regard to quoting, holds a `>` or names a target command as
// a whole word. The text is read rather than what the guard parsed of it, so no construct the guard does not model
// hides either.
// dd counts only with an of= operand, which it writes; dd if=FILE only reads. find counts only with -delete.
const TARGET_NAME = new RegExp(`(?<![A-Za-z0-9_.-])(?:${TARGET_NAMES.filter(name => name !== 'dd').join('|')}|dd(?=[^\\n;&|]*\\bof=)|find(?=[^\\n;&|]*\\s-delete\\b))(?![A-Za-z0-9_.-])`)
const QUOTING = /\$(?=['"])|['"\\]/g
const ANSI_QUOTE = /\$'((?:[^'\\]|\\[\s\S])*)'/g

function mayChangePaths(command) {
  return unquotedTexts(command).some(text => text.includes('>') || TARGET_NAME.test(text))
}

// A `>&` that duplicates or closes a descriptor, as in 2>&1, writes no path, so the text of a call the guard reads
// whole is weighed without one; the text of a call cut at a syntax error is weighed as typed.
const DESCRIPTOR_DUPLICATION = />&(?:\d+|-)(?=$|[\s;&|()<>])/g

// Whether the text of a call the reader stopped in runs a command other than one that only reads, cd, a builtin the
// guard models or a keyword: each word at a command's start, read with no regard to quoting, so a word inside a quoted
// string may count too.
const COMMAND_START_WORD = /(?:^|[;&|(){}\n`]|\$\(|\b(?:then|do|else|elif|if|while|until|time|!)[ \t])[ \t]*(?:[A-Za-z_][A-Za-z0-9_]*=\S*[ \t]+)*([^\s;&|(){}<>`]+)/g
const STARTING_READERS = new Set(['cd', 'pushd', 'popd', 'echo', 'printf', 'fi', 'done', 'esac', 'then', 'do', 'else', 'in', ']]', ']'])

function runsMoreThanReaders(command) {
  for (const [, word] of command.replaceAll(LINE_CONTINUATION, '').matchAll(COMMAND_START_WORD)) {
    const name = basename(word.replace(/['"\\]/g, ''))
    if (!((READING_COMMANDS.has(name) && name !== 'command') || RUNLESS_BUILTINS.has(name) || STARTING_READERS.has(name) || ASSIGNMENT.test(word))) return true
  }
  return false
}

function mayChangePathsWhenRead(command) {
  return mayChangePaths(command.replace(DESCRIPTOR_DUPLICATION, ''))
}

// `command` as typed and with its backslash-newlines joined, each also with every `$'…'` decoded, and each of those
// also with every quote and backslash taken out, so neither quoting nor an escape splits a name.
function unquotedTexts(command) {
  return [command, command.replaceAll(LINE_CONTINUATION, '')]
    .flatMap(text => [text, text.replace(ANSI_QUOTE, (_quote, body) => decodedAnsiQuote(body))])
    .flatMap(text => [text, text.replace(QUOTING, '')])
}

const acceptsAnyArguments = () => undefined

// printf -v sets a variable rather than printing, and a first word the shell expands may hide the option, as a brace
// list, a value or a glob whose one match may be named -v does. A first word whose first character, once its quotes are
// gone, the shell takes literally and is not `-` is never an option, whatever follows.
const LITERAL_START = /^["']*[^-"'\\$`{~*?[\uE000-\uF8FF]/

function printfOptionProblem([first], places, shell, context) {
  if (first === undefined || LITERAL_START.test(withoutShapeMarks(first))) return undefined
  const option = withoutShapeMarks(literalText(first))
  const span = wordSpan(first, places, shell, context)
  const startsOption = item => item.value !== undefined && withoutShapeMarks(literalText(item.value)).startsWith('-')
  if (!isOneWord(span) || (!option.startsWith('-') && span.items.some(startsOption))) return `the word \`${excerpt(withoutShapeMarks(first))}\` of printf, which may hide which variable printf -v sets`
  if (option.startsWith('-') && option !== '-' && option !== '--') return `the option \`${excerpt(option)}\` of printf, which sets a variable rather than printing`
  return undefined
}

const FIND_WRITING_ACTION = /^-(?:exec|execdir|ok|okdir|delete|fls|fprint\w*)$/

// find runs a command or removes or writes a file only through an action. A word the shell expands may be one, and so
// may a value the guard cannot tell or a glob that may match a name starting with `-`. A -delete findPlan judges is none.
function findActionProblem(args, places, shell, context) {
  const deletes = deletingFindStarts(args, word => wordSpan(word, places, shell, context)) !== undefined
  for (const word of args) {
    for (const value of expandedValues(word, shell.variables, context)) {
      const shown = `the word \`${excerpt(shownText(word))}\` of find`
      if (typeof value !== 'string') return `${shown}, whose value the guard cannot tell`
      const text = withoutShapeMarks(literalText(value))
      if (FIND_WRITING_ACTION.test(text) && !(deletes && text === '-delete')) return `the action \`${excerpt(text)}\` of find, which runs a command or changes a file`
      if (globMatchesOption(text, places, context)) return `${shown}, a glob that may match a name starting with \`-\``
    }
  }
  return undefined
}

const AWKS = ['awk', 'gawk', 'nawk', 'mawk']
const AWK_VALUED_OPTIONS = new Set(['-F', '-v'])
// An awk program writes or runs a command through system(), a print or printf it sends on with `>` or `|`, or a
// command it reads with getline; the scan reads the program's text with no regard to awk's own syntax, so a comparison
// after print counts too.
const AWK_WRITES = /\bsystem\s*\(|\|\s*&?\s*getline\b|\bprintf?\b[^;}\n]*[>|]/

// awk only reads its operands unless its program writes, it reads its program from a file or it loads code, as gawk's
// -f, -i, -l, -E and --include and --inplace do; a program the shell expands is not modelled.
function awkProgramProblem(args) {
  for (let index = 0; index < args.length; index++) {
    const word = withoutShapeMarks(literalText(args[index]))
    if (word === '--') return awkScriptProblem(args[index + 1])
    if (AWK_VALUED_OPTIONS.has(word)) { index++; continue }
    if (/^-[Fv]./.test(word)) continue
    if (word.startsWith('-')) return `the option \`${excerpt(word)}\` of awk, which may load a program or write a file`
    return awkScriptProblem(args[index])
  }
  return undefined
}

function awkScriptProblem(word) {
  if (word === undefined) return undefined
  const program = withoutShapeMarks(word)
  if (/[\uE000$`]/.test(program.replace(/\$\{?[0-9NF]/g, ''))) return `the awk program \`${excerpt(shownText(word))}\`, whose text the shell expands`
  const text = literalText(program)
  return AWK_WRITES.test(text) ? `the awk program \`${excerpt(text)}\`, which may write a file or run a command` : undefined
}

const READ_ONLY_TOOLS = [
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'diff', 'cmp', 'sort', 'uniq', 'cut', 'tr', 'stat', 'file', 'basename', 'dirname', 'realpath', 'readlink', 'pwd', 'date', 'test', '[', 'true', 'false', 'sleep', 'which', 'echo',
  'jq', 'fold', 'strings', 'nl', 'rev', 'tac', 'comm', 'paste', 'column', 'seq', 'expr', 'od', 'hexdump', 'cksum', 'shasum', 'sha256sum', 'md5sum', 'md5', 'printenv', 'id', 'whoami', 'uname', 'du', 'df', 'ps', 'pgrep', 'pg_isready', 'expand', 'unexpand', 'fmt', 'nproc', 'getconf', 'sw_vers', 'tty', 'locale', 'uptime',
]
// The commands that signal processes, which change no path.
const SIGNAL_TOOLS = ['kill', 'pkill', 'killall']
const OUT_OF_SCOPE_RUNNERS = ['git', 'node', 'python3', 'tsx', 'npx', 'npm', 'pnpm', 'bun']

/**
 * Every command a call that may change a path may run, by name, with the rule the words after it must meet, which
 * returns why they are not modelled: the target commands, whose options TARGET_COMMANDS lists; cd, pushd and popd, which
 * the guard follows; the shells, whose command string it reads; commands that change no path; and git and the
 * interpreters, whose effects stay out of scope. It is the guard's only source of what a command may do, and adding a
 * name to it is a reviewed change.
 */
const COMMAND_TABLE = new Map([
  ...[...TARGET_NAMES, 'mktemp', 'cd', 'pushd', 'popd', ...SHELLS, ...READ_ONLY_TOOLS, ...SIGNAL_TOOLS, ...OUT_OF_SCOPE_RUNNERS].map(name => [name, acceptsAnyArguments]),
  ['printf', printfOptionProblem],
  ['set', setOptionProblem],
  ...PLAIN_DECLARATIONS.map(name => [name, args => declarationProblem(name, args)]),
  ['find', findActionProblem],
  ...AWKS.map(name => [name, awkProgramProblem]),
  ['file', args => (args.some(arg => /^-[A-Za-z]*C$|^--compile$/.test(withoutShapeMarks(literalText(arg)))) ? 'the option -C of file, which writes a compiled magic file' : undefined)],
  ['rg', preprocessorProblem],
  // claude asked only for its version or its help reads; any other run is a command the guard does not follow.
  ['claude', args => (args.length && args.every(arg => /^(?:--version|-v|--help|-h)$/.test(withoutShapeMarks(literalText(arg)))) ? undefined : unlistedCommandConstruct('claude'))],
  ...[...SOURCING_COMMANDS].map(name => [name, (args, places, shell, context) => (scriptOperand(args) === 0 && scriptTexts(args[0], places, shell, context) !== undefined ? undefined : unlistedCommandConstruct(name))]),
])

// rg --pre runs a command on every file it searches, whose code the reach gate reads where the guard can read it.
function preprocessorProblem(args, places, shell, context) {
  const index = args.findIndex(arg => /^--pre(?:-glob)?(?:=|$)/.test(withoutShapeMarks(literalText(arg))))
  if (index < 0) return undefined
  const word = withoutShapeMarks(literalText(args[index]))
  const program = word.includes('=') ? undefined : args[index + 1]
  for (const text of (program !== undefined && word === '--pre' ? scriptTexts(program, places, shell, context) : undefined) ?? []) context.scriptTexts.push({ text })
  return 'the option --pre of rg, which runs a command on each file it searches'
}

// The commands whose operands are only read and whose output only prints where READING_RULES lets them, which the
// reach gate passes over (isReadOnlyUse): the read-only tools, find, awk, and the lookups of a command on PATH.
const READING_COMMANDS = new Set([...READ_ONLY_TOOLS, 'find', ...AWKS, '[[', 'type', 'whence', 'where', 'whereis', 'command', 'dd'])

