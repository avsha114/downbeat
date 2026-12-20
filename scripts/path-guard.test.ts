import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { bashChangedPaths, protectedPathDenial, protectedRootSet } from '../hooks/path-guard.mjs'
import { PATH_GUARD_FAILED, exclusivePrefix, shellWords, toolGuard, workerProtectedRoots, type Dispatch } from './transport.js'
import { setupWorkers, WORKER_GUARDED_TOOLS, WORKER_PATH_GUARD_MS, workerAgentType } from './worker-setup.js'

// Setting `decisionFailure.next` makes the next in-process path decision throw it.
const decisionFailure = vi.hoisted(() => ({ next: undefined as Error | undefined }))
vi.mock('../hooks/path-guard.mjs', async importOriginal => {
  const actual = await importOriginal<typeof import('../hooks/path-guard.mjs')>()
  const protectedPathDenial: typeof actual.protectedPathDenial = call => {
    const failure = decisionFailure.next
    decisionFailure.next = undefined
    if (failure) throw failure
    return actual.protectedPathDenial(call)
  }
  return { ...actual, protectedPathDenial }
})

const plugin = resolve('..')
const RELEASE = '2.1.999'
const INSTALL = 'Claude Code install'
const PROFILE = 'Claude profile'
const PLUGIN = 'plugin install'
const INSTALL_FROM_SCRATCH_BIN = `../../home/.local/share/claude/versions/${RELEASE}`
const CONTINUATION = 'a backslash before a newline, which bash and zsh delete before they read the text around it'
const delimiterConstruct = (shown: string) => `the heredoc delimiter \`${shown}\` with a character other than a letter, a digit or \`_\``
const TAB_DELIMITER = delimiterConstruct('\\u{9}EOF')
const ARITHMETIC_COMMAND = 'the arithmetic command `((…))`'
const ARRAY_SUBSCRIPT = 'the array subscript `a[…]`'
const LONG_BRACE_LIST = 'with brace lists that make more than 64 words'
const unlisted = (name: string) => `the command \`${name}\`, which is not in the guard's table of commands`

/** A brace list of `count` scratch names s0, s1, … followed by `last`. */
const braceList = (count: number, last: string) => `{${Array.from({ length: count }, (_, index) => `s${index}`).join(',')},${last}}`

/**
 * A mkdtemp machine: a HOME with a native Claude Code install and profiles, the configured profile at ~/.claude2, a
 * scratch holding links into the install and the profile and a directory alt/ holding projects/ beside a link to the
 * profile's projects/, a clean scratch with the same directories and no link into a protected root, and a worktree
 * whose fake/ tree holds plink/x.json, named like the scratch link, beside a script, a python3 script that only reads
 * the file it is given and one that writes it, and a link to the scratch bin.
 */
function machine() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-path-guard-')))
  const home = join(root, 'home')
  const versions = join(home, '.local', 'share', 'claude', 'versions')
  const release = join(versions, RELEASE)
  const launcher = join(home, '.local', 'bin', 'claude')
  const profile = join(home, '.claude2')
  const scratch = join(root, 'scratch')
  const worktree = join(root, 'worktree')
  const clean = join(root, 'clean')
  for (const directory of ['link', '[id]', 'bin', 'empty', 'tree', join('alt', 'projects')]) mkdirSync(join(clean, directory), { recursive: true })
  for (const directory of [versions, join(home, '.local', 'bin'), join(home, '.claude'), join(home, '.claude-second', 'projects'), join(home, '.claude-alt'), join(home, '.claude-mem'), join(profile, 'projects'), join(scratch, 'link'), join(scratch, '[id]'), join(scratch, 'bin'), join(scratch, 'empty'), join(scratch, 'tree'), join(scratch, 'alt', 'projects'), join(worktree, 'src'), join(worktree, 'dist'), join(worktree, 'fake', 'plink')]) mkdirSync(directory, { recursive: true })
  writeFileSync(release, '#!/bin/sh\necho "2.1.999 (Claude Code)"\n', { mode: 0o755 })
  symlinkSync(release, launcher)
  writeFileSync(join(home, '.claude', 'settings.json'), '{}\n')
  writeFileSync(join(home, '.claude-alt', 'settings.json'), '{}\n')
  writeFileSync(join(home, '.claude-mem', 'notes.db'), '')
  writeFileSync(join(profile, 'settings.json'), '{}\n')
  writeFileSync(join(profile, 'projects', 'p.json'), '{}\n')
  symlinkSync(release, join(scratch, 'link', 'claude'))
  symlinkSync(release, join(scratch, '[id]', 'claude'))
  symlinkSync(join(versions, '2.1.1001'), join(scratch, 'link', 'next'))
  symlinkSync(versions, join(scratch, 'versions'))
  symlinkSync(join(profile, 'projects'), join(scratch, 'plink'))
  symlinkSync(join(profile, 'projects'), join(scratch, 'alt', 'plink'))
  writeFileSync(join(worktree, 'a.txt'), 'a\n')
  writeFileSync(join(worktree, 'fake', 'plink', 'x.json'), '{}\n')
  writeFileSync(join(worktree, 'script.sh'), '#!/bin/sh\n', { mode: 0o755 })
  writeFileSync(join(worktree, 'reader.py'), 'import sys\nprint(open(sys.argv[1]).read()[:10])\n')
  writeFileSync(join(worktree, 'writer.py'), "import sys\nopen(sys.argv[1], 'w').write('x')\n")
  symlinkSync(join(scratch, 'bin'), join(worktree, 'linked-bin'))
  const environment = { HOME: home, PATH: join(home, '.local', 'bin'), CLAUDE_CONFIG_DIR: profile }
  return { root, home, versions, release, launcher, profile, scratch, worktree, clean, environment }
}
type Machine = ReturnType<typeof machine>

/**
 * The machine with its clean scratch in place of the scratch: a call that names only it names no protected root and no
 * directory that holds a link into one, which the reach gate would read as a hint.
 */
const clean = (m: Machine): Machine => ({ ...m, scratch: m.clean })

/** The machine with its clean scratch, and a profile and a release inside it: a call that names them names no root. */
const away = (m: Machine): Machine => ({ ...clean(m), profile: join(m.clean, 'tree'), release: join(m.clean, 'bin', RELEASE) })

type HookOutput = { hookSpecificOutput?: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } }

const hookInput = (tool: string, input: object, cwd: string) => ({ hook_event_name: 'PreToolUse' as const, tool_name: tool, tool_input: input, tool_use_id: '1', session_id: 's', transcript_path: '/tmp/transcript', cwd })

/** The implementer definition's PreToolUse entry, from a setup that ran in `environment`. */
function definitionHook(pluginRoot: string, profile: string, environment: NodeJS.ProcessEnv) {
  setupWorkers(pluginRoot, profile, false, environment)
  const definition = parse(readFileSync(join(profile, 'agents', `${workerAgentType(pluginRoot, profile, 'implementer')}.md`), 'utf8').split('---')[1])
  return definition.hooks.PreToolUse[0] as { matcher: string; hooks: Array<{ command: string; timeout: number; onFailure: string }> }
}

function runHook(command: string, environment: NodeJS.ProcessEnv, tool: string, input: object, cwd: string): HookOutput {
  const run = spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify(hookInput(tool, input, cwd)), encoding: 'utf8', env: environment, timeout: 14_000 })
  expect(run, `${tool} ${JSON.stringify(input)}`).toMatchObject({ status: 0, signal: null, stderr: '' })
  return run.stdout ? JSON.parse(run.stdout) : {}
}

const implementer = (worktree: string): Dispatch => ({ role: 'implementer', model: 'opus', effort: 'xhigh', worktree, prompt: 'Implement', mcp: [] })

async function sdkDecision(environment: NodeJS.ProcessEnv, tool: string, input: object, cwd: string): Promise<HookOutput> {
  return await toolGuard(implementer(cwd), environment)(hookInput(tool, input, cwd), '1', { signal: new AbortController().signal }) as HookOutput
}

const denialShape = (tool: string, kind: string) => new RegExp(`^downbeat path guard: this ${tool} call would link, write, move or remove /\\S+(?:, which /\\S+ matches(?: and which resolves to /\\S+)?,|, which resolves to /\\S+,)? (?:inside|and with it) the ${kind} at /\\S+, which workers never change\\. Copy the file into your scratch directory and work on the copy instead\\. Do not retry this call\\.$`)

const unresolvableShape = (tool: string) => new RegExp(`^downbeat path guard: this ${tool} call would link, write, move or remove .+, and it names .+, so the guard cannot tell whether that reaches the Claude Code install, a Claude profile or the plugin install, and refused it\\. Write the path out literally, or copy the file into your scratch directory and work on the copy instead\\. Do not retry this call unchanged\\.$`)

const allowanceSpentShape = (tool: string) => new RegExp(`^downbeat path guard: this ${tool} call reaches more paths than the guard can judge within its limit of \\d+ steps and \\d+ s, and it names .+, so the guard cannot tell whether it reaches the Claude Code install, a Claude profile or the plugin install, and refused it\\. Split it into calls that each name fewer paths, such as narrower globs, or copy the file into your scratch directory and work on the copy instead\\. Do not retry this call unchanged\\.$`)

const unmodelledShape = (tool: string) => new RegExp(`^downbeat path guard: this ${tool} call would link, write, move or remove the paths it names while it holds .+, which the guard does not model, and it names .+, so the guard cannot tell whether that reaches the Claude Code install, a Claude profile or the plugin install, and refused it\\. Write the call without that construct or without naming that path, or copy the file into your scratch directory and work on the copy instead\\. Do not retry this call unchanged\\.$`)

/** Asserts that the spawned definition hook and the SDK tool guard deny the call alike with a reason of `shape`; returns it. */
async function deniedAtBothSites(hook: string, environment: NodeJS.ProcessEnv, tool: string, input: object, cwd: string, shape: RegExp) {
  const sdk = await sdkDecision(environment, tool, input, cwd)
  expect(runHook(hook, environment, tool, input, cwd)).toEqual(sdk)
  expect(sdk.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' })
  const reason = sdk.hookSpecificOutput?.permissionDecisionReason ?? ''
  expect(reason).toMatch(shape)
  return reason
}

/** Asserts that the spawned definition hook and the SDK tool guard both allow the call. */
async function allowedAtBothSites(hook: string, environment: NodeJS.ProcessEnv, tool: string, input: object, cwd: string) {
  expect(await sdkDecision(environment, tool, input, cwd), JSON.stringify(input)).toEqual({})
  expect(runHook(hook, environment, tool, input, cwd), JSON.stringify(input)).toEqual({})
}

/**
 * `command` after a printf that names the configured profile, a word that changes nothing and that no command only
 * reads: the hint the reach gate finds first in a command that holds no other.
 */
const nearProfile = (m: { profile: string }, command: string) => `printf '%s\\n' ${m.profile}; ${command}`
const PROFILE_HINT = ', which lies inside the Claude profile at '

const readme = join(plugin, 'README.md')
const nestedShells = (command: string, depth: number): string => (depth === 0 ? command : nestedShells(`bash -c ${shellWords(command)}`, depth - 1))

// Each case: what it does, the tool, its input on the machine, and the kind of root a denial names.
const DENIED: Array<[string, string, (m: Machine) => object, string]> = [
  ['links a release into the scratch bin', 'Bash', m => ({ command: `ln -sf ${m.versions}/${RELEASE} ${m.scratch}/bin/claude` }), INSTALL],
  ['links a release named through "$HOME" into the scratch bin', 'Bash', m => ({ command: `ln -sf "$HOME/.local/share/claude/versions/${RELEASE}" ${m.scratch}/bin/claude` }), INSTALL],
  ['writes through a scratch symlink into versions', 'Write', m => ({ file_path: join(m.scratch, 'link', 'claude'), content: 'x' }), INSTALL],
  ['redirects output onto a release', 'Bash', m => ({ command: `printf x > ${m.versions}/${RELEASE}` }), INSTALL],
  ['moves a profile settings file away', 'Bash', m => ({ command: `mv ${m.profile}/settings.json /tmp/x` }), PROFILE],
  ['writes a plugin-root file', 'Write', () => ({ file_path: readme, content: 'x' }), PLUGIN],
  ['edits a profile file', 'Edit', m => ({ file_path: join(m.home, '.claude', 'settings.json'), old_string: '{}', new_string: '[]' }), PROFILE],
  ['replaces the launcher link itself', 'Bash', m => ({ command: `ln -sf ${m.scratch}/claude ~/.local/bin/claude` }), INSTALL],
  ['writes a new file under a scratch link to versions', 'Write', m => ({ file_path: join(m.scratch, 'versions', '2.1.1000'), content: 'x' }), INSTALL],
  ['writes through a scratch link to a release that does not exist yet', 'Bash', m => ({ command: `printf x > ${m.scratch}/link/next` }), INSTALL],
  ['writes into versions after a literal cd', 'Bash', m => ({ command: `cd ${m.versions} && printf x >> ${RELEASE}` }), INSTALL],
  ['copies through a scratch link named by an earlier assignment', 'Bash', m => ({ command: `S=${m.scratch}; cp ${m.worktree}/a.txt $S/link/claude` }), INSTALL],
  ['copies into versions with -t', 'Bash', m => ({ command: `cp -t ${m.versions} ${m.worktree}/a.txt` }), INSTALL],
  ['overwrites a release with dd', 'Bash', m => ({ command: `dd if=/dev/zero of=${m.versions}/${RELEASE} count=1` }), INSTALL],
  ['writes a release from a nested shell', 'Bash', m => ({ command: `bash -c 'printf x > ${m.versions}/${RELEASE}'` }), INSTALL],
  ['edits a profile file in place with sed', 'Bash', m => ({ command: `sed -i '' s/a/b/ ${m.profile}/settings.json` }), PROFILE],
  ['appends to a profile file through tee', 'Bash', () => ({ command: 'echo x | tee -a ~/.claude/settings.json' }), PROFILE],
  ['removes a HOME profile that holds projects/', 'Bash', () => ({ command: 'rm -rf "${HOME}/.claude-second/projects"' }), PROFILE],
  ['touches a HOME profile that holds settings.json', 'Bash', () => ({ command: 'touch ~/.claude-alt/marker' }), PROFILE],
  ['links a release into the scratch bin by a path relative to the link', 'Bash', m => ({ command: `ln -sf ${INSTALL_FROM_SCRATCH_BIN} ${m.scratch}/bin/claude` }), INSTALL],
  ['links a release by a path relative to the link, then writes through the link', 'Bash', m => ({ command: `ln -sf ${INSTALL_FROM_SCRATCH_BIN} ${m.scratch}/bin/claude && printf x > ${m.scratch}/bin/claude` }), INSTALL],
  ['links a release by a relative path into the directory a glob destination matches, then writes through the link', 'Bash', m => ({ command: `ln -s ${INSTALL_FROM_SCRATCH_BIN} ${m.scratch}/b* && printf x > ${m.scratch}/bin/${RELEASE}` }), INSTALL],
  ['links the directory that holds the versions, then writes a release through the link', 'Bash', m => ({ command: `ln -s ~/.local/share/claude ${m.scratch}/cc && printf x > ${m.scratch}/cc/versions/${RELEASE}` }), INSTALL],
  ['links HOME by a path relative to the link, then removes a profile through the link', 'Bash', m => ({ command: `ln -s ../../home ${m.scratch}/bin/h && rm -rf ${m.scratch}/bin/h/.claude2` }), PROFILE],
  ['links scratch, then writes through the new link and a scratch link to a profile', 'Bash', m => ({ command: `ln -s ${m.scratch} ${m.scratch}/bin/up && printf x > ${m.scratch}/bin/up/plink/x.json` }), PROFILE],
  ['links a release by a relative glob source into the scratch bin', 'Bash', m => ({ command: `cd ${m.scratch}/bin && ln -s ../../h*me/.local/share/claude/versions/${RELEASE} ${m.scratch}/bin/` }), INSTALL],
  ['redirects past a scratch link to a profile with ..', 'Bash', m => ({ command: `printf x > ${m.scratch}/plink/../settings.json` }), PROFILE],
  ['removes past a scratch link to a profile with ..', 'Bash', m => ({ command: `rm ${m.scratch}/plink/../settings.json` }), PROFILE],
  ['writes .. from a directory entered through a scratch link', 'Bash', m => ({ command: `cd ${m.scratch}/plink && printf x > ../settings.json` }), PROFILE],
  ['writes in the directory a second cd reaches only through a scratch link', 'Bash', m => ({ command: `cd ${m.scratch}/plink && cd ../projects && printf x > x.json` }), PROFILE],
  ['writes in the directory a cd reaches only through a scratch link', 'Bash', m => ({ command: `cd ${m.scratch}/plink/../projects && printf x > x.json` }), PROFILE],
  ['writes settings.json in the directory a cd with .. reaches through a scratch link', 'Bash', m => ({ command: `cd ${m.scratch}/plink && cd ../projects/.. && printf x > settings.json` }), PROFILE],
  ['removes everything in the directory a second cd reaches only through a scratch link', 'Bash', m => ({ command: `cd ${m.scratch}/plink && cd ../projects && rm -rf *` }), PROFILE],
  ['writes from the physical directory cd -P reaches through a scratch link', 'Bash', m => ({ command: `cd -P ${m.scratch}/plink/.. && printf x > settings.json` }), PROFILE],
  ['removes in the directory env -C reaches through a scratch link', 'Bash', m => ({ command: `env -C ${m.scratch}/plink/.. rm settings.json` }), PROFILE],
  ['removes every HOME profile a .claude-* glob matches', 'Bash', () => ({ command: 'rm -rf ~/.claude-*' }), PROFILE],
  ['removes every HOME profile a .claude* glob matches', 'Bash', () => ({ command: 'rm -rf ~/.claude*' }), PROFILE],
  ['removes every release a glob under the install matches', 'Bash', () => ({ command: 'rm -rf ~/.local/share/claude/v*' }), INSTALL],
  ['removes the profiles a brace list names', 'Bash', () => ({ command: 'rm -rf ~/.claude{,-second}' }), PROFILE],
  ['moves away the profile a ? glob matches', 'Bash', () => ({ command: 'mv ~/.claude? /tmp/x' }), PROFILE],
  ['removes in the profile a cd glob enters', 'Bash', () => ({ command: 'cd ~/.claude-s* && rm -rf projects' }), PROFILE],
  ['removes everything in the profile directory a relative cd reaches through a CDPATH the command sets', 'Bash', () => ({ command: 'CDPATH=~/.claude2; cd projects && rm -rf *' }), PROFILE],
  ['removes what lies in a profile behind a glob that matches a scratch link', 'Bash', m => ({ command: `rm -f ${m.scratch}/pl?nk/*` }), PROFILE],
  ['removes every directory in scratch, links to a profile among them', 'Bash', m => ({ command: `rm -rf ${m.scratch}/*/` }), PROFILE],
  ['removes everything in the directory a cd glob enters through a scratch link', 'Bash', m => ({ command: `cd ${m.scratch}/pl* && rm -rf *` }), PROFILE],
  ['removes a profile file past a glob that matches a scratch link', 'Bash', m => ({ command: `rm -rf ${m.scratch}/pl*/../settings.json` }), PROFILE],
  ['redirects onto a profile file past a glob that matches a scratch link', 'Bash', m => ({ command: `printf x > ${m.scratch}/pl?nk/../settings.json` }), PROFILE],
  ['removes everything a recursive glob reaches through a scratch link', 'Bash', m => ({ command: `rm -f ${m.scratch}/**/*.json` }), PROFILE],
  ['writes through a scratch link in a directory whose name holds brackets', 'Bash', m => ({ command: `printf x > ${m.scratch}/[id]/claude` }), INSTALL],
  ['removes HOME', 'Bash', () => ({ command: 'rm -rf ~' }), INSTALL],
  ['removes HOME written with a trailing slash', 'Bash', () => ({ command: 'rm -rf ~/' }), INSTALL],
  ['removes the directory that holds the versions', 'Bash', () => ({ command: 'rm -rf ~/.local/share/claude' }), INSTALL],
  ['moves away the directory that holds the versions', 'Bash', () => ({ command: 'mv ~/.local/share/claude /tmp/x' }), INSTALL],
  ['changes the mode of everything under ~/.local', 'Bash', () => ({ command: 'chmod -R 000 ~/.local' }), INSTALL],
  ['syncs an empty directory over the directory that holds the versions', 'Bash', m => ({ command: `rsync -a --delete ${m.scratch}/empty/ ~/.local/share/claude/` }), INSTALL],
  ['removes the execute bit from a release', 'Bash', m => ({ command: `chmod -x ${m.release}` }), INSTALL],
  ['removes the write bit from a release', 'Bash', m => ({ command: `chmod -w ${m.release}` }), INSTALL],
  ['removes every permission from a release', 'Bash', m => ({ command: `chmod -rwx ${m.release}` }), INSTALL],
  ['removes write permission under versions recursively', 'Bash', m => ({ command: `chmod -R -w ${m.versions}` }), INSTALL],
  ['removes a release from a shell whose -o option takes a value', 'Bash', m => ({ command: `bash -o pipefail -c 'rm ${m.release}'` }), INSTALL],
  ['removes a release from a shell whose -O option takes a value', 'Bash', m => ({ command: `bash -O extglob -c 'rm ${m.release}'` }), INSTALL],
  ['removes a release from a shell with -e and -o before -c', 'Bash', m => ({ command: `sh -e -o nounset -c 'rm ${m.release}'` }), INSTALL],
  ['removes a release from a shell whose command string follows --', 'Bash', m => ({ command: `bash -c -- 'rm ${m.release}'` }), INSTALL],
  ['installs over a release with BSD install -S', 'Bash', m => ({ command: `install -S ${m.worktree}/a.txt ${m.release}` }), INSTALL],
  ['installs over a release with BSD install -C -S', 'Bash', m => ({ command: `install -C -S ${m.worktree}/a.txt ${m.release}` }), INSTALL],
  ['links a release by a relative path into a directory an earlier mkdir makes, then writes through the link', 'Bash', m => ({ command: `mkdir ${m.scratch}/new && ln -s ${INSTALL_FROM_SCRATCH_BIN} ${m.scratch}/new && printf x > ${m.scratch}/new/${RELEASE}` }), INSTALL],
  ['writes where a cd past a scratch link goes once an earlier rm removes the directory it names', 'Bash', m => ({ command: `rm -rf ${m.scratch}/alt/projects && cd ${m.scratch}/alt/plink/../projects && printf x > x.json` }), PROFILE],
  ['removes where a second cd past a scratch link goes once an earlier mv moves the directory it names', 'Bash', m => ({ command: `mv ${m.scratch}/alt/projects ${m.scratch}/alt/old && cd ${m.scratch}/alt/plink && cd ../projects && rm -f p.json` }), PROFILE],
  ['removes through a link an earlier ln makes, which a glob matches', 'Bash', m => ({ command: `ln -s . ${m.scratch}/q && rm -f ${m.scratch}/q*/plink/*` }), PROFILE],
  ['removes through the scratch link a tree an earlier mv moves holds', 'Bash', m => ({ command: `mv ${m.scratch}/alt ${m.scratch}/moved && rm -f ${m.scratch}/moved/plink/*` }), PROFILE],
  ['removes through the scratch link a tree an earlier cp -R copies holds, which a glob matches', 'Bash', m => ({ command: `cp -R ${m.scratch}/alt ${m.scratch}/copy && rm -f ${m.scratch}/cop?/plink/*` }), PROFILE],
  ['removes through the scratch link a glob matches in a tree an earlier cp -R copies', 'Bash', m => ({ command: `cp -R ${m.scratch}/alt ${m.scratch}/copy && rm -f ${m.scratch}/copy/*/p.json` }), PROFILE],
  ['writes through a link a later command in a loop makes on the loop\'s first pass', 'Bash', m => ({ command: `for pass in 1 2; do printf x > ${m.scratch}/q/plink/x.json; ln -s . ${m.scratch}/q; done` }), PROFILE],
  ['copies onto a profile file from a path a command substitution makes', 'Bash', m => ({ command: `cp $(echo ${m.worktree}/a.txt) ${m.profile}/settings.json` }), PROFILE],
  ['replaces the launcher with a link to a path a command substitution makes', 'Bash', m => ({ command: `ln -sf $(pwd)/a.txt ${m.launcher}` }), INSTALL],
  ['moves a path a command substitution names onto a release', 'Bash', m => ({ command: `mv $(ls -d ${m.worktree}/a.txt) ${m.versions}/${RELEASE}` }), INSTALL],
  ['removes a profile from inside a command substitution', 'Bash', m => ({ command: `echo $(rm -rf ${m.profile}/projects)` }), PROFILE],
  ['removes a profile from a command substitution in a reading redirection', 'Bash', m => ({ command: `cat < $(rm -rf ${m.profile}/projects)` }), PROFILE],
  ['removes a profile from a command substitution in a here-string', 'Bash', m => ({ command: `cat <<< "$(rm -rf ${m.profile}/projects)"` }), PROFILE],
  ['removes a profile from a command substitution in a heredoc body with an unquoted delimiter', 'Bash', m => ({ command: `cat <<EOF > ${m.scratch}/notes.md\n$(rm -rf ${m.profile}/projects)\nEOF` }), PROFILE],
  ['removes a profile file with the command zsh finds for =rm', 'Bash', m => ({ command: `=rm -f ${m.profile}/settings.json` }), PROFILE],
  ['removes a profile file with a command a command substitution names', 'Bash', m => ({ command: `$(echo rm) -f ${m.profile}/settings.json` }), PROFILE],
  ['removes a profile file with a command an earlier assignment names', 'Bash', m => ({ command: `R="rm -f"; $R ${m.profile}/settings.json` }), PROFILE],
  ['hard-links a release into the scratch bin with cp -l', 'Bash', m => ({ command: `cp -l ${m.versions}/${RELEASE} ${m.scratch}/bin/claude` }), INSTALL],
  ['links a release into the scratch bin with cp -s', 'Bash', m => ({ command: `cp -s ${m.versions}/${RELEASE} ${m.scratch}/bin/c2` }), INSTALL],
  ['hard-links a release into the scratch bin with cp --link', 'Bash', m => ({ command: `cp --link ${m.versions}/${RELEASE} ${m.scratch}/bin/c3` }), INSTALL],
  ['hard-links a release into the scratch bin with install -l h', 'Bash', m => ({ command: `install -l h ${m.versions}/${RELEASE} ${m.scratch}/bin/claude` }), INSTALL],
  ['syncs the releases into scratch hard-linked to the versions directory', 'Bash', m => ({ command: `rsync -a --link-dest=${m.versions} ${m.versions}/ ${m.scratch}/v/` }), INSTALL],
  ['hard-links a whole profile into scratch with cp -R -l', 'Bash', m => ({ command: `cp -R -l ${m.profile} ${m.scratch}/profcopy` }), PROFILE],
  ['removes through a link the body of a function the function keyword defines reaches once it is called', 'Bash', m => ({ command: `function f { rm -f ${m.scratch}/q*/plink/*; }; ln -s . ${m.scratch}/q; f` }), PROFILE],
  ['removes through the scratch link rsync nests under its destination for a source with no trailing slash', 'Bash', m => ({ command: `rsync -a ${m.scratch}/alt ${m.scratch}/r2 && rm -f ${m.scratch}/r2/alt/plink/*` }), PROFILE],
  ['removes in the directory a cd reaches through the scratch link rsync nests under its destination', 'Bash', m => ({ command: `rsync -a ${m.scratch}/alt ${m.scratch}/r4 && cd ${m.scratch}/r4/alt/plink && rm -f p.json` }), PROFILE],
  ['removes through the scratch link a tree cp -R copies from a source path through a link the call makes', 'Bash', m => ({ command: `ln -s . ${m.scratch}/q && cp -R ${m.scratch}/q/alt ${m.scratch}/c && rm -f ${m.scratch}/c/plink/*` }), PROFILE],
  ['removes through the scratch link a tree mv moves from a source path through a link the call makes', 'Bash', m => ({ command: `ln -s . ${m.scratch}/q && mv ${m.scratch}/q/alt ${m.scratch}/c && rm -f ${m.scratch}/c/plink/*` }), PROFILE],
  ['removes through the scratch link a tree cp -R copies from a source path through a directory the call makes', 'Bash', m => ({ command: `mkdir ${m.scratch}/m && cp -R ${m.scratch}/m/../alt ${m.scratch}/c && rm -f ${m.scratch}/c/plink/*` }), PROFILE],
  ['removes through the scratch link a tree cp -R copies by a relative source from a directory the call makes', 'Bash', m => ({ command: `mkdir ${m.scratch}/m && cd ${m.scratch}/m && cp -R ../alt . && rm -f alt/plink/*` }), PROFILE],
  ['hard-links a release with BSD cp, whose -S takes no value, before -l', 'Bash', m => ({ command: `cp -S -l ${m.versions}/${RELEASE} ${m.scratch}/bin/claude` }), INSTALL],
  ['hard-links a release with BSD cp, whose -S takes no value, after -l', 'Bash', m => ({ command: `cp -l -S ${m.versions}/${RELEASE} ${m.scratch}/bin/c2` }), INSTALL],
  ['copies over a release with BSD cp -S', 'Bash', m => ({ command: `cp -S ${m.worktree}/a.txt ${m.versions}/${RELEASE}` }), INSTALL],
  ['installs over a release with GNU install -T, which takes no value', 'Bash', m => ({ command: `install -T ${m.worktree}/a.txt ${m.versions}/${RELEASE}` }), INSTALL],
  ['copies over a profile file with BSD cp -S', 'Bash', m => ({ command: `cp -S ${m.worktree}/a.txt ${m.profile}/settings.json` }), PROFILE],
  ['copies a tree into a profile with BSD cp -RS', 'Bash', m => ({ command: `cp -RS ${m.worktree}/src ${m.profile}/projects` }), PROFILE],
  ['removes the ACL of a profile file with BSD chmod -N, which takes no mode', 'Bash', m => ({ command: `chmod -N ${m.profile}/settings.json` }), PROFILE],
  ['removes a profile after a commit message that mentions <<EOF and before a real heredoc', 'Bash', m => ({ command: `git commit -m "docs: explain <<EOF heredocs"\nrm -rf ${m.profile}/projects\ncat <<EOF > ${m.scratch}/notes.md\nhello\nEOF` }), PROFILE],
  ['removes a profile file after an echo of <<EOF in double quotes', 'Bash', m => ({ command: `echo "<<EOF"\nrm -f ${m.profile}/settings.json\nEOF` }), PROFILE],
  ['removes a profile file after a comment that mentions <<EOF', 'Bash', m => ({ command: `# <<EOF\nrm -f ${m.profile}/settings.json\nEOF` }), PROFILE],
  ['removes a profile file after an escaped <<EOF', 'Bash', m => ({ command: `echo x \\<<EOF\nrm -f ${m.profile}/settings.json\nEOF` }), PROFILE],
  ['removes a profile after a heredoc body line that is its delimiter only without a trailing blank', 'Bash', m => ({ command: `cat > ${m.scratch}/n.md <<EOF\nEOF \nIt's\nEOF\nrm -rf ${m.profile} # don't` }), PROFILE],
  ['removes a profile after a <<- heredoc body line that is its delimiter only without its leading blanks', 'Bash', m => ({ command: `cat > ${m.scratch}/n.md <<-EOF\n  EOF\nIt's\n\tEOF\nrm -rf ${m.profile} # don't` }), PROFILE],
  ['removes a profile after a quoted heredoc whose body holds an indented delimiter and a heredoc operator', 'Bash', m => ({ command: `cat > ${m.scratch}/notes.md <<'EOF'\n  EOF\ncat <<X\nEOF\nrm -rf ${m.profile}\nX` }), PROFILE],
  ['links a release into the scratch bin after a quoted heredoc whose body holds an indented delimiter and an apostrophe', 'Bash', m => ({ command: `cat > ${m.scratch}/notes.md <<'EOF'\n  EOF\nIt's a note.\nEOF\nln -sf ${m.versions}/${RELEASE} ${m.scratch}/bin/claude # don't` }), INSTALL],
  ['removes the profile the last of 64 brace alternatives names', 'Bash', m => ({ command: `rm -rf ${braceList(63, m.profile)}` }), PROFILE],
  ['removes a profile with a command name a brace list makes', 'Bash', m => ({ command: `{rm,-rf} ${m.profile}` }), PROFILE],
  ['removes a profile with a command name a glob matches', 'Bash', m => ({ command: `/bin/r[m] -rf ${m.profile}` }), PROFILE],
  ['removes a profile file with a command name a brace sequence makes', 'Bash', m => ({ command: `{r..r}m -f ${m.profile}/settings.json` }), PROFILE],
  ['removes a profile file with a command name a zsh brace sequence with an escaped dot makes', 'Bash', m => ({ command: `{r.\\.r}m -f ${m.profile}/settings.json` }), PROFILE],
  ['writes the state file of the default profile', 'Bash', () => ({ command: 'printf x > ~/.claude.json' }), PROFILE],
  ['removes a profile a for loop names', 'Bash', m => ({ command: `for d in ${m.scratch}/tree ${m.profile}; do rm -rf "$d"; done` }), PROFILE],
  ['removes in a profile zsh enters through AUTO_CD', 'Bash', m => ({ command: `${m.profile} && rm -f settings.json` }), PROFILE],
  ['removes in a profile popd returns to under zsh\'s AUTO_PUSHD', 'Bash', m => ({ command: `cd ${m.profile} && cd ${m.scratch} && popd && rm -f settings.json` }), PROFILE],
  ['removes a profile file from the string eval runs', 'Bash', m => ({ command: `eval "rm -f ${m.profile}/settings.json"` }), PROFILE],
  ['removes in a profile a file whose name a quoted $ keeps literal', 'Bash', m => ({ command: `X='$HOME'; cd ${m.profile} && rm -rf "$X"` }), PROFILE],
  ['removes a profile file zsh runs after the condition of a short-form if', 'Bash', m => ({ command: `if [[ -n x ]] rm -f ${m.profile}/settings.json` }), PROFILE],
  ['removes a profile file zsh runs after a short-form if whose condition is a brace group', 'Bash', m => ({ command: `if { true } rm -f ${m.profile}/settings.json` }), PROFILE],
  ['removes the profile file a nested shell gets as a positional parameter', 'Bash', m => ({ command: `sh -c 'rm -f "$1"' _ ${m.profile}/settings.json` }), PROFILE],
  ['removes in the profile a nested shell enters through its $0', 'Bash', m => ({ command: `bash -c 'cd "$0" && rm -f settings.json' ${m.profile}` }), PROFILE],
  ['removes the whole profile through a positional parameter a nested shell leaves empty', 'Bash', m => ({ command: `bash -c 'rm -rf ${m.profile}/$1'` }), PROFILE],
  ['removes in the profile a cd reaches through a CDPATH assigned before it', 'Bash', m => ({ command: `CDPATH=${m.home} cd .claude2 && rm -f settings.json` }), PROFILE],
  ['removes in the profile a cd with no operand reaches through a HOME assigned before it', 'Bash', m => ({ command: `HOME=${m.profile} cd && rm -f settings.json` }), PROFILE],
  ['removes a profile file a glob with a character class matches', 'Bash', m => ({ command: `rm -f ${m.home}/.claude[[:digit:]]/settings.json` }), PROFILE],
  ['hard-links a release with cp -r -S -l, an option list cp does not accept', 'Bash', m => ({ command: `S=${m.scratch}; cp -r -S -l ${m.versions}/${RELEASE} $S/bin/c6` }), INSTALL],
  ['hard-links a release with the cluster cp -rS -l', 'Bash', m => ({ command: `S=${m.scratch}; cp -rS -l ${m.versions}/${RELEASE} $S/bin/c7` }), INSTALL],
  ['copies over a release with cp -r -S', 'Bash', m => ({ command: `cp -r -S ${m.worktree}/a.txt ${m.versions}/${RELEASE}` }), INSTALL],
  ['copies a tree into a profile with cp -rS', 'Bash', m => ({ command: `cp -rS ${m.worktree}/src ${m.profile}/projects` }), PROFILE],
  ['copies over a profile file with cp -r -S', 'Bash', m => ({ command: `cp -r -S ${m.worktree}/a.txt ${m.profile}/settings.json` }), PROFILE],
  ['removes the profile a parameter names before a single-quoted suffix', 'Bash', m => ({ command: `B=${m.home}/.claude; rm -rf $B'2'` }), PROFILE],
  ['removes the profile a double-quoted parameter names before a suffix', 'Bash', m => ({ command: `B=${m.home}/.claude; rm -rf "$B"2` }), PROFILE],
  ['removes the profile a parameter names before an escaped suffix', 'Bash', m => ({ command: `B=${m.home}/.claude; rm -rf $B\\2` }), PROFILE],
  ['removes the profile an assignment builds from a quoted parameter and a suffix', 'Bash', m => ({ command: `B=${m.home}/.claude; X="$B"2; rm -rf $X` }), PROFILE],
  ['removes in the profile a cd reaches through a quoted parameter and a suffix', 'Bash', m => ({ command: `B=${m.home}/.claude; cd "$B"2 && rm -f settings.json` }), PROFILE],
  ['redirects into the profile a quoted parameter and a suffix name', 'Bash', m => ({ command: `B=${m.home}/.claude; printf x > "$B"2/settings.json` }), PROFILE],
  ['removes the profile zsh reaches through a parameter before a brace list', 'Bash', m => ({ command: `B=${m.home}/.claude; rm -rf $B{2,x}` }), PROFILE],
  ['removes a profile behind a wrapper whose name holds a backslash', 'Bash', m => ({ command: `no\\hup rm -rf ${m.profile}` }), PROFILE],
  ['removes a profile file whose HOME segment alone is quoted', 'Bash', () => ({ command: 'rm -f "$HOME"/.claude2/settings.json' }), PROFILE],
  ['removes a profile relative to the HOME a bare ~ enters', 'Bash', () => ({ command: 'cd ~ && rm -rf .claude2' }), PROFILE],
  ['removes the profile an assignment the shell may skip leaves a variable holding', 'Bash', m => ({ command: `X=${m.profile} || X=${m.scratch}/x; rm -rf $X` }), PROFILE],
  ['removes the profile a later assignment in a loop sets on the loop\'s first pass', 'Bash', m => ({ command: `for pass in 1 2; do rm -rf $X; X=${m.profile}; done` }), PROFILE],
  ['removes in the profile a later cd in a loop enters on the loop\'s first pass', 'Bash', m => ({ command: `for pass in 1 2; do rm -f settings.json; cd ${m.profile}; done` }), PROFILE],
  ['removes in the profile the shell stays in when a cd behind && is skipped', 'Bash', m => ({ command: `cd ${m.profile}; false && cd ${m.scratch}; rm -f settings.json` }), PROFILE],
  ['removes in the profile the shell stays in when a cd runs in a pipeline', 'Bash', m => ({ command: `cd ${m.profile}; cd ${m.scratch} | cat; rm -f settings.json` }), PROFILE],
  ['removes in the profile the shell stays in when an if skips its cd', 'Bash', m => ({ command: `cd ${m.profile}; if false; then cd ${m.scratch}; fi; rm -f settings.json` }), PROFILE],
  ['removes in the profile a break carries out of a loop before a later cd', 'Bash', m => ({ command: `for pass in 1; do cd ${m.profile}; break; cd ${m.scratch}; done; rm -f settings.json` }), PROFILE],
  ['removes in the profile an else branch enters from where the if began', 'Bash', m => ({ command: `cd ${m.home}; if false; then cd ./.local; else cd ./.claude2; fi; rm -f settings.json` }), PROFILE],
  ['removes in the profile zsh\'s chdir enters', 'Bash', m => ({ command: `chdir ${m.profile} && rm -f settings.json` }), PROFILE],
  ['writes in the profile zsh\'s chdir enters before a ;', 'Bash', m => ({ command: `chdir ${m.profile}; printf x > settings.json` }), PROFILE],
  ['removes in the profile zsh\'s chdir enters inside a brace group', 'Bash', m => ({ command: `{ chdir ${m.profile}; } && rm -f settings.json` }), PROFILE],
  ['removes the profile from the parent directory zsh\'s chdir enters', 'Bash', m => ({ command: `chdir ${m.home} && rm -rf .claude2` }), PROFILE],
  ...['nice', 'command', 'env', 'nohup', 'time', 'exec', 'caffeinate'].map((wrapper): [string, string, (m: Machine) => object, string] => [`removes a profile file behind ${wrapper}, named by an assigned parameter`, 'Bash', m => ({ command: `C=${wrapper}; $C rm -f ${m.profile}/settings.json` }), PROFILE]),
  ['removes a profile file behind timeout, named by an assigned parameter', 'Bash', m => ({ command: `C=timeout; $C 5 rm -f ${m.profile}/settings.json` }), PROFILE],
  ['removes a profile file behind nice and rm, both named by one assigned parameter', 'Bash', m => ({ command: `C="nice rm"; $C -f ${m.profile}/settings.json` }), PROFILE],
  ['removes a profile file from the string eval runs, named by an assigned parameter', 'Bash', m => ({ command: `C=eval; $C 'rm -f ${m.profile}/settings.json'` }), PROFILE],
  ['removes a profile file from the string trap runs, named by an assigned parameter', 'Bash', m => ({ command: `C=trap; $C 'rm -f ${m.profile}/settings.json' EXIT` }), PROFILE],
  ['removes in the profile cd enters behind builtin, named by an assigned parameter', 'Bash', m => ({ command: `C=builtin; $C cd ${m.profile} && rm -f settings.json` }), PROFILE],
  ...['export', 'declare', 'typeset', 'readonly'].map((declaration): [string, string, (m: Machine) => object, string] => [`removes in the profile a variable holds once ${declaration}, named by an assigned parameter, sets it`, 'Bash', m => ({ command: `X=${m.scratch}/x; C=${declaration}; $C X=${m.profile}; rm -f $X/settings.json` }), PROFILE]),
  ['removes in the profile cd enters, named by an assigned parameter', 'Bash', m => ({ command: `C=cd; $C ${m.profile} && rm -f settings.json` }), PROFILE],
  ['removes in the profile pushd enters, named by an assigned parameter', 'Bash', m => ({ command: `C=pushd; $C ${m.profile} && rm -f settings.json` }), PROFILE],
  ['removes in the profile cd enters, named by a for loop variable', 'Bash', m => ({ command: `for C in cd; do $C ${m.profile}; done; rm -f settings.json` }), PROFILE],
  ['removes a profile file with rm, named by an assigned parameter', 'Bash', m => ({ command: `C=rm; $C -f ${m.profile}/settings.json` }), PROFILE],
  ['hard-links a profile file into the clean scratch with cp -l', 'Bash', m => ({ command: `cp -l ${m.profile}/settings.json ${m.clean}/hl.json` }), PROFILE],
  ['moves profile files into the clean scratch with rsync --remove-source-files', 'Bash', m => ({ command: `rsync -a --remove-source-files ${m.profile}/projects/ ${m.clean}/p/` }), PROFILE],
  ['removes profile files with find -delete', 'Bash', m => ({ command: `find ${m.profile} -name '*.tmp' -delete` }), PROFILE],
]

const ALLOWED: Array<[string, string, (m: Machine) => object]> = [
  ['runs a release', 'Bash', m => ({ command: `${m.versions}/${RELEASE} --version` })],
  ['copies a release into scratch', 'Bash', m => ({ command: `cp ${m.versions}/${RELEASE} ${m.scratch}/copy` })],
  ['reads a plugin-root file', 'Read', () => ({ file_path: readme })],
  ['prints a plugin-root file', 'Bash', () => ({ command: `cat ${readme}` })],
  ['writes in the worktree', 'Write', m => ({ file_path: join(m.worktree, 'src', 'new.ts'), content: 'export {}\n' })],
  ['edits in the worktree', 'Edit', m => ({ file_path: join(m.worktree, 'a.txt'), old_string: 'a', new_string: 'b' })],
  ['writes in the worktree from Bash', 'Bash', m => ({ command: `cd ${m.worktree} && mkdir -p out && printf x > out/a.txt && rm -f a.txt` })],
  ['writes a request directory in scratch', 'Write', m => ({ file_path: join(m.scratch, 'downbeat-0123', 'notes.md'), content: 'x' })],
  ['writes in scratch from Bash', 'Bash', m => ({ command: `printf x > ${m.scratch}/notes.txt && ln -s ${m.worktree}/a.txt ${m.scratch}/a-link` })],
  ['discards stderr', 'Bash', m => ({ command: `ls ${m.versions} 2>/dev/null` })],
  ['writes under a .claude- directory with no settings.json or projects/', 'Bash', () => ({ command: 'printf x > ~/.claude-mem/notes.db' })],
  ['writes a .claude- directory file with no settings.json or projects/', 'Write', m => ({ file_path: join(m.home, '.claude-mem', 'notes.db'), content: 'x' })],
  ['reads a profile file', 'Bash', m => ({ command: `cat ${m.profile}/settings.json > ${m.scratch}/settings.json` })],
  ['names a target through a variable it cannot expand', 'Bash', () => ({ command: 'printf x > "$UNSET_DIRECTORY/settings.json"' })],
  ['links a scratch file by a path relative to the link', 'Bash', m => ({ command: `ln -s ../a.txt ${m.scratch}/a-link` })],
  ['links the worktree into scratch, then writes through the link', 'Bash', m => ({ command: `ln -s ${m.worktree} ${m.scratch}/w && printf x > ${m.scratch}/w/a.txt` })],
  ['hard-links a path that would reach versions only from the link directory', 'Bash', m => ({ command: `ln ${INSTALL_FROM_SCRATCH_BIN} ${m.scratch}/bin/hard` })],
  ['redirects past a plain worktree directory with ..', 'Bash', m => ({ command: `printf x > ${m.worktree}/src/../a.txt` })],
  ['writes .. from a plain worktree directory', 'Bash', m => ({ command: `cd ${m.worktree}/src && printf x > ../a.txt` })],
  ['writes in scratch after a cd .. back out of a scratch link', 'Bash', m => ({ command: `cd ${m.scratch}/plink && cd .. && printf x > settings.json` })],
  ['removes everything in a scratch directory the command makes first', 'Bash', m => ({ command: `mkdir -p ${m.scratch}/new && cd ${m.scratch}/new && rm -rf *` })],
  ['removes everything in a ./ directory a CDPATH the command sets cannot redirect', 'Bash', m => ({ command: `cd ${m.worktree} && CDPATH=~/.claude2; cd ./src && rm -rf *` })],
  ['removes scratch logs by glob', 'Bash', m => ({ command: `rm -f ${m.scratch}/*.log` })],
  ['removes a worktree build by glob', 'Bash', m => ({ command: `rm -rf ${m.worktree}/dist/*` })],
  ['removes the scratch directory', 'Bash', m => ({ command: `rm -rf ${m.scratch}` })],
  ['moves a file within scratch', 'Bash', m => ({ command: `mv ${m.scratch}/a ${m.scratch}/b` })],
  ['makes the worktree writable recursively', 'Bash', m => ({ command: `chmod -R u+w ${m.worktree}` })],
  ['copies a scratch tree into the worktree', 'Bash', m => ({ command: `cp -R ${m.scratch}/tree ${m.worktree}/out` })],
  ['removes the execute bit from a worktree script', 'Bash', m => ({ command: `chmod -x ${m.worktree}/script.sh` })],
  ['lists versions from a shell whose -o option takes a value', 'Bash', m => ({ command: `bash -o pipefail -c 'ls ${m.versions}'` })],
  ['installs a worktree file into the scratch bin', 'Bash', m => ({ command: `install -m 755 ${m.worktree}/a.txt ${m.scratch}/bin/tool` })],
  ['removes a file three nested shells deep', 'Bash', m => ({ command: nestedShells(`rm ${m.worktree}/a.txt`, 3) })],
  ['writes where a cd past a scratch link goes when nothing earlier changes the directory it names', 'Bash', m => ({ command: `cd ${m.scratch}/alt/plink/../projects && printf x > x.json` })],
  ['prints the output of a command substitution into scratch', 'Bash', m => ({ command: `echo $(date) > ${m.scratch}/out.txt` })],
  ['prints a plugin-root file a command substitution names', 'Bash', () => ({ command: `cat $(echo ${readme})` })],
  ['writes a heredoc with a quoted delimiter, whose body only names a command substitution, into scratch', 'Bash', m => ({ command: `cat <<'EOF' > ${m.scratch}/notes.md\n$(rm -rf ${m.profile}/projects)\nEOF` })],
  ['copies a profile tree into scratch', 'Bash', m => ({ command: `cp -R ${m.profile} ${m.scratch}/profcopy` })],
  ['copies a profile file into scratch and edits the copy', 'Bash', m => ({ command: `cp ${m.profile}/settings.json ${m.scratch}/settings.json && sed -i '' s/a/b/ ${m.scratch}/settings.json` })],
  ['copies the launcher into scratch and makes the copy executable', 'Bash', m => ({ command: `cp ${m.launcher} ${m.scratch}/claude && chmod +x ${m.scratch}/claude` })],
  ['copies a scratch tree into a directory and writes in the copy', 'Bash', m => ({ command: `mkdir -p ${m.scratch}/out && cp -R ${m.scratch}/tree ${m.scratch}/out && printf x > ${m.scratch}/out/tree/a.txt` })],
  ['syncs a worktree directory into scratch and removes inside the copy', 'Bash', m => ({ command: `rsync -a ${m.worktree}/src ${m.scratch}/r7 && rm -f ${m.scratch}/r7/src/x` })],
  ['writes a heredoc whose body names a profile into scratch', 'Bash', m => ({ command: `cat <<EOF > ${m.scratch}/notes.md\nrm -rf ${m.profile}\nEOF` })],
  ['appends an exit status to a scratch log', 'Bash', m => ({ command: `git status > ${m.scratch}/log 2>&1; echo "exit $?" >> ${m.scratch}/log` })],
  ['writes in scratch after a commit message that mentions <<EOF', 'Bash', m => ({ command: `git commit -m "explain <<EOF" && printf x > ${m.scratch}/out` })],
  ['writes backslash escapes in single and double quotes into scratch', 'Bash', m => ({ command: `printf 'a\\nb\\n' > ${m.scratch}/x && printf "c\\nd" >> ${m.scratch}/x` })],
  ['writes the scratch files a for loop names', 'Bash', m => ({ command: `for f in ${m.scratch}/a ${m.scratch}/b; do printf x > "$f"; done` })],
  ['runs an eval of a literal string that changes no path', 'Bash', () => ({ command: 'eval "echo hi"' })],
  ['prints the directory a command substitution names', 'Bash', () => ({ command: 'echo $(pwd)' })],
  ['lists into scratch the directory a command substitution names', 'Bash', m => ({ command: `ls $(pwd) > ${m.scratch}/x` })],
  ['runs a case statement that changes no path', 'Bash', () => ({ command: 'case x in x) echo hi;; esac' })],
  ['lists scratch with zsh\'s noglob', 'Bash', m => ({ command: `noglob ls ${m.scratch}` })],
  ['copies a worktree file into scratch with cp -r', 'Bash', m => ({ command: `S=${m.scratch}; cp -r ${m.worktree}/a.txt $S/copy` })],
  ['removes a scratch directory named by a quoted parameter segment', 'Bash', m => ({ command: `S=${m.scratch}; rm -rf "$S"/tmp` })],
  ['redirects into scratch through an assigned parameter', 'Bash', m => ({ command: `S=${m.scratch}; printf x > $S/out.txt` })],
  ['prints a parameter before a colon into scratch', 'Bash', m => ({ command: `S=${m.scratch}; printf '%s\\n' "$UNSET:8080" > $S/out` })],
  ['prints a parameter before a colon into a directory a variable it cannot expand names', 'Bash', () => ({ command: `printf '%s\\n' "$UNSET:8080" > $S/out` })],
  ['makes a scratch directory with a mode and copies a tree into it', 'Bash', m => ({ command: `mkdir -pm 755 ${m.scratch}/made && cp -Rpv ${m.worktree}/src ${m.scratch}/made/ && rsync -az --delete --exclude=*.log ${m.worktree}/src/ ${m.scratch}/synced/` })],
  ['writes a heredoc into scratch', 'Bash', m => ({ command: `cat <<EOF > ${m.scratch}/n.md\nhello\nEOF` })],
  ['writes a heredoc whose body holds an indented delimiter into scratch', 'Bash', m => ({ command: `cat <<EOF > ${m.scratch}/n.md\n  EOF\nEOF` })],
  ['writes a <<- heredoc whose delimiter is indented with tabs into scratch, then writes after it', 'Bash', m => ({ command: `cat <<-EOF > ${m.scratch}/n.md\n\thello\n\t\tEOF\nprintf x > ${m.scratch}/after` })],
  ['writes into scratch what a command substitution reads from a heredoc whose body holds no )', 'Bash', m => ({ command: `x=$(cat <<'EOF'\nhello\nEOF\n) && printf "$x" > ${m.scratch}/out` })],
  ['redirects into scratch through a parameter whose name holds an underscore after its first letter', 'Bash', m => ({ command: `S_DIR=${m.scratch}; printf x > $S_DIR/out` })],
  ['lists scratch on lines a backslash-newline after a blank joins', 'Bash', m => ({ command: `ls -la \\\n  ${m.scratch}` })],
  ['lists scratch and runs git on lines a backslash-newline before a blank joins', 'Bash', m => ({ command: `ls -la\\\n  ${m.clean} &&\\\n  git status` })],
  ['runs a script from a quoted heredoc whose body holds a backslash-newline', 'Bash', () => ({ command: 'python3 - <<\'EOF\'\nx = 1 + \\\n  2\nEOF' })],
  ['lists scratch after a comment that ends in a backslash', 'Bash', m => ({ command: `# list scratch \\\nls ${m.clean}` })],
  ['prints a backslash-newline in single quotes', 'Bash', () => ({ command: 'printf \'%s\' \'a\\\nb\'' })],
  ['removes a scratch file after a [ test of scratch', 'Bash', m => ({ command: `[ -d ${m.scratch} ] && rm -rf ${m.scratch}/x` })],
  ['discards stderr from a for loop over a brace sequence that changes no path', 'Bash', () => ({ command: 'for i in {1..3}; do echo "$i"; done 2>/dev/null' })],
  ['lists scratch with a command name a backslash-newline splits', 'Bash', m => ({ command: `l\\\ns ${m.scratch}` })],
  ['runs an arithmetic command that shifts, then prints, changing no path', 'Bash', () => ({ command: '((1<<2)) && echo ok\ny' })],
  ['assigns an array element, then prints it, changing no path', 'Bash', () => ({ command: 'a[1]=x; echo "${a[1]}"' })],
  ['copies a release into scratch named through an assigned parameter', 'Bash', m => ({ command: `S=${m.scratch}; cp ${m.versions}/${RELEASE} $S/copy` })],
  ['copies a profile file out to /tmp', 'Bash', () => ({ command: 'cp ~/.claude/settings.json /tmp/x' })],
  ['backs up a scratch file through a brace list', 'Bash', m => ({ command: `cp ${m.scratch}/notes.txt{,.bak}` })],
  ['changes the mode of the scratch files a brace list after the mode names', 'Bash', m => ({ command: `chmod 644 ${m.scratch}/{a,b}` })],
  ['makes the scratch directories a brace list after the mode names', 'Bash', m => ({ command: `mkdir -m 755 ${m.scratch}/{c,d}` })],
  ['copies worktree sources a glob matches into scratch', 'Bash', m => ({ command: `cp ${m.worktree}/*.txt ${m.worktree}/*.sh ${m.scratch}/` })],
  ['removes a scratch file behind wrappers whose options are one word each', 'Bash', m => ({ command: `nice -n 5 timeout 10 rm -f ${m.scratch}/x` })],
  ['runs a worktree program by a ./ path into scratch', 'Bash', m => ({ command: `./script.sh > ${m.scratch}/out` })],
  ['runs a worktree program by its absolute path into scratch', 'Bash', m => ({ command: `${m.worktree}/script.sh > ${m.scratch}/out` })],
  ['runs read-only tools, git and an interpreter the command table lists into scratch', 'Bash', m => ({ command: `grep -c a ${m.worktree}/a.txt > ${m.scratch}/n && git --version >> ${m.scratch}/n && node -e 0 >> ${m.scratch}/n && sort -u ${m.worktree}/a.txt | uniq -c >> ${m.scratch}/n` })],
  ['lists worktree files with find into scratch', 'Bash', m => ({ command: `find ${m.worktree} -name '*.txt' -type f > ${m.scratch}/list` })],
  ['prints a format that starts with a dash after -- into scratch', 'Bash', m => ({ command: `printf -- '-%s' x > ${m.scratch}/out` })],
  ['runs a command the table does not list in a call that only duplicates stderr', 'Bash', () => ({ command: 'ruby -e 1 2>&1 | tail -5' })],
  ['runs vitest behind the exclusive wrapper with stderr piped into tail', 'Bash', m => ({ command: `${exclusivePrefix(process.execPath, plugin, 'implementer')} bash -c 'cd ${m.worktree} && ./node_modules/.bin/vitest run a.test.ts 2>&1 | tail -40'` })],
  ['copies a plugin directory into the clean scratch with cp -RL, which follows the links it holds', 'Bash', m => ({ command: `cp -RL ${plugin}/hooks ${m.clean}/copy` })],
  ['copies a profile file into the clean scratch with cp -L', 'Bash', m => ({ command: `cp -L ${m.profile}/settings.json ${m.clean}/s.json` })],
  ['copies a plugin directory into the clean scratch with rsync -aL', 'Bash', m => ({ command: `rsync -aL ${plugin}/hooks/ ${m.clean}/plug/` })],
  ['lists what rsync would copy from the profile into the clean scratch', 'Bash', m => ({ command: `rsync -a --dry-run ${m.profile}/ ${m.clean}/prof/` })],
  ['copies a plugin directory into the clean scratch with ditto -V', 'Bash', m => ({ command: `ditto -V ${plugin}/hooks ${m.clean}/plug2` })],
]

// Each case: what it does, its command on the machine, and the construct the refusal names.
const UNMODELLED: Array<[string, (m: Machine) => string, string]> = [
  ['hard-links unchanged files against the profile with rsync --link-dest', m => `rsync -a --link-dest=${m.profile} ${m.worktree}/ ${m.clean}/ld/`, 'the option `--link-dest='],
  ['removes through find -L -delete, which follows the scratch links into a profile', m => `find -L ${m.scratch} -type l -delete; ls ${m.profile}`, 'the action `-delete` of find, which runs a command or changes a file'],
  ['tees into a profile path zsh groups with parentheses', m => `echo x | tee ${m.home}/.(claude2)/settings.json`, '`(` inside the word'],
  ['redirects into a profile path zsh groups with parentheses', m => `printf x > ${m.home}/.(claude2)/settings.json`, '`(` inside the word'],
  ['edits in place a profile path zsh groups with parentheses', m => `sed -i '' s/o/X/ ${m.home}/.(claude2)/settings.json`, '`(` inside the word'],
  ['tees into a release path zsh groups with parentheses', m => `echo x | tee ${m.home}/.local/share/claude/(versions)/${RELEASE}`, '`(` inside the word'],
  ['replaces the launcher through a path zsh groups with parentheses', m => `ln -sf ${m.worktree}/a.txt ${m.home}/.local/(bin)/claude`, '`(` inside the word'],
  ['removes through a scratch link zsh groups with parentheses', m => `rm -f ${m.scratch}/(plink)/*`, '`(` inside the word'],
  ['removes through a scratch link zsh matches by alternation', m => `rm -f ${m.scratch}/pl(ink|x)/p.json`, '`(` inside the word'],
  ['removes a profile after a <<- heredoc whose quoted delimiter starts with a tab', m => `cat > ${m.scratch}/n.md <<-'\tEOF'\nhello\n\tEOF\nrm -rf ${m.profile}`, TAB_DELIMITER],
  ['removes a profile after a <<- heredoc whose escaped delimiter starts with a tab', m => `cat > ${m.scratch}/n.md <<-\\\tEOF\nhello\n\tEOF\nrm -rf ${m.profile}`, TAB_DELIMITER],
  ['removes a profile after a <<- heredoc whose double-quoted delimiter starts with a tab and a line indented twice', m => `cat > ${m.scratch}/n.md <<-"\tEOF"\nhello\n\t\tEOF\nrm -rf ${m.profile}`, TAB_DELIMITER],
  ['removes a profile by a quoted command name after a <<- heredoc whose quoted delimiter starts with a tab', m => `cat <<-'\tEOF'\nhello\n\tEOF\nr''m -rf ${m.profile}`, TAB_DELIMITER],
  ['hard-links a release with the option a zsh character sequence makes', m => `cp {-..-}l ${m.versions}/${RELEASE} ${m.scratch}/bin/c`, '`{-..-}l` with a brace sequence'],
  ['removes the profile through the slash a zsh character sequence makes', m => `cd ${m.home}/.local && rm -rf ..{/../}.claude2`, '`..{/../}.claude2` with a brace sequence'],
  ['removes the profile through a zsh brace sequence one of whose dots is quoted', m => `cd ${m.home} && rm -rf .claude{1."."2}`, '`.claude{1."."2}`, quoted in only part of a path segment'],
  ['removes in another user\'s home', () => 'rm -rf ~root/.claude', '`~root/.claude`, whose `~` names a directory other than HOME'],
  ['links the release a command substitution reads, then writes through the link', m => `ln -sf $(readlink ${m.launcher}) ${m.scratch}/bin/claude && printf x > ${m.scratch}/bin/claude`, '`$(readlink '],
  ['removes the profile file an unquoted command substitution names', m => `rm -f $(echo ${m.profile}/settings.json)`, '`$(echo '],
  ['redirects onto the profile file an unquoted command substitution names', m => `printf x > $(echo ${m.profile}/settings.json)`, '`$(echo '],
  ['removes a profile file whose name a command substitution ends', m => `cd ${m.profile} && rm -rf projects/$(echo p.json)`, '`projects/$(echo p.json)` with a command substitution'],
  ['copies onto the path zsh makes of =claude', m => `cp ${m.worktree}/a.txt =claude`, '`=claude`, a word zsh replaces with the path of the command it names'],
  ['writes relative to a directory zsh\'s lowercase cdpath could redirect', m => `cdpath=${m.home}; cd .claude2 && rm -f settings.json`, 'the cd operand `.claude2`'],
  ['removes through zsh\'s :A modifier on a parameter', m => `X=${m.scratch}/plink; rm -rf $X:A`, '`$X:A`, whose parameter `$X` is followed by `:`'],
  ['removes through zsh\'s :r modifier on a parameter', m => `X=${m.home}/.claude2.bak; rm -rf $X:r`, '`$X:r`, whose parameter `$X` is followed by `:`'],
  ['removes through zsh\'s :t modifier on a parameter', m => `X=${m.profile}; cd ${m.home} && rm -rf $X:t`, '`$X:t`, whose parameter `$X` is followed by `:`'],
  ['copies onto a path zsh\'s :r modifier makes inside double quotes', m => `D=${m.home}/.claude2.d; cp ${m.worktree}/a.txt "$D:r/settings.json"`, '`"$D:r/settings.json"`, whose parameter `$D` is followed by `:`'],
  ['copies with an option an assigned parameter supplies', m => `X=-l; cp $X ${m.release} ${m.scratch}/bin/c`, 'the word `${X}`, expanding to the option `-l`'],
  ['removes in a loop whose cd keeps climbing past every pass', m => `cd ${m.worktree}/src && while true; do cd ..; rm -f x; done`, 'commands that still change what the commands before them reach after 4 passes'],
  ['removes the file the previous command named last through the special parameter _', m => `ls ${m.profile}/settings.json && rm -f $_`, '`$_` with an expansion other than a plain `$NAME` whose name starts with a letter'],
  ['removes the file the previous command named last through the braced special parameter _', m => `ls ${m.profile}/settings.json && rm -f \${_}`, '`${_}` with an expansion other than a plain `$NAME` whose name starts with a letter'],
  ['removes the file the previous command named last through the quoted special parameter _', m => `ls ${m.profile}/settings.json && rm -f "$_"`, '`"$_"` with an expansion other than a plain `$NAME` whose name starts with a letter'],
  ['removes the directory a cd entered through the special parameter _', m => `cd ${m.profile} && rm -rf $_`, '`$_` with an expansion other than a plain `$NAME` whose name starts with a letter'],
  ['redirects onto a profile file named in ANSI-C quotes', m => `printf x > $'${m.profile}/settings.json'`, '`$\'…\'` quoting'],
  ['removes a profile file named in locale quotes', m => `rm -f $"${m.profile}/settings.json"`, '`$"…"` quoting'],
  ['removes a profile behind a timeout whose duration a brace list turns into the command', m => `timeout {5,rm} -rf ${m.profile}`, 'the word `{5,rm}` before the command it leads to'],
  ['removes a profile behind a nice whose adjustment a brace list turns into the command', m => `nice -n {5,rm} -rf ${m.profile}`, 'the word `{5,rm}` before the command it leads to'],
  ['removes a profile directory with the command a brace list makes of the directory env -C names', m => `env -C {/tmp,rmdir} ${m.profile}/projects`, 'the word `{/tmp,rmdir}` before the command it leads to'],
  ['removes a profile from a shell whose -c and command string a brace list makes', m => `bash {-c,'rm -rf ${m.profile}'}`, 'the word `{-c,rm -rf '],
  ['removes the profile a variable holds once export sets it through a brace list', m => `X=${m.scratch}/x; export {X=${m.profile},}; rm -rf $X`, unlisted('export')],
  ['removes the profile once unset clears a variable a brace list names', m => `X=../scratch-x; unset {X,}; rm -rf ${m.home}/.claude2/$X`, unlisted('unset')],
  ['removes the profile a variable holds once printf -v, which a brace list makes, sets it', m => `X=${m.scratch}/x; printf {-v,X} ${m.profile}; rm -rf $X`, 'the word `{-v,X}` of printf'],
  ['removes the profile a variable holds once printf -v, which an assigned parameter makes, sets it', m => `F=-v; X=${m.scratch}/x; printf $F X ${m.profile}; rm -rf $X`, 'the word `${F}` of printf'],
  ['removes the profile a variable holds once printf -v, which a glob may match, sets it', m => `X=${m.scratch}/x; printf -? X ${m.profile}; rm -rf $X`, 'the word `-?` of printf'],
  ['runs a script source reads, with source named by an assigned parameter', m => `printf 'rm -f ${m.profile}/settings.json' > ${m.scratch}/s.sh; C=source; $C ${m.scratch}/s.sh`, unlisted('source')],
  ['runs a script . reads, with . named by an assigned parameter', m => `printf 'rm -f ${m.profile}/settings.json' > ${m.scratch}/s.sh; C=.; $C ${m.scratch}/s.sh`, unlisted('.')],
  ['removes in the profile a variable read sets, with read named by an assigned parameter', m => `X=${m.scratch}/x; C=read; echo ${m.profile} | { $C X; rm -f $X/settings.json; }`, unlisted('read')],
]

// Each case: what it does, its command on the machine, the kind of root its protected hit names and, where moving the
// profile and the release into the clean scratch (away) leaves a protected root named, the command of a twin that
// names none. Each holds a construct the guard does not model, and the guard reads on past it to the hit.
const PAST_CONSTRUCTS: Array<[string, (m: Machine) => string, string, ((m: Machine) => string)?]> = [
  ['removes a profile file after a case pattern inside a command substitution', m => `echo $(case x in x) rm -f ${m.profile}/settings.json;; esac)`, PROFILE],
  ['removes a profile whose HOME parameter a backslash-newline splits', () => 'rm -rf $HO\\\nME/.claude2', PROFILE, m => `CLEAN=${m.clean}; rm -rf $CLE\\\nAN/tree`],
  ['redirects onto a profile file whose HOME parameter a backslash-newline splits', () => 'printf x > $HO\\\nME/.claude2/settings.json', PROFILE, m => `CLEAN=${m.clean}; printf x > $CLE\\\nAN/tree/settings.json`],
  ['links a release whose HOME parameter a backslash-newline splits into the scratch bin', m => `ln -sf $HO\\\nME/.local/share/claude/versions/${RELEASE} ${m.scratch}/bin/claude`, INSTALL, m => `WORK=${m.worktree}; ln -sf $WO\\\nRK/a.txt ${m.clean}/bin/claude`],
  ['removes the profile a parameter whose name a backslash-newline splits names', m => `B2=${m.profile}; rm -rf $B\\\n2`, PROFILE],
  ['removes the profile a parameter names after a backslash-newline that follows its dollar sign', m => `B=${m.profile}; rm -rf $\\\nB`, PROFILE],
  ['removes the profile a braced parameter names after a backslash-newline that follows its dollar sign', m => `B=${m.profile}; rm -rf $\\\n{B}`, PROFILE],
  ['redirects onto a profile file through a >| a backslash-newline splits', m => `printf x >\\\n| ${m.profile}/settings.json`, PROFILE],
  ['removes a profile after a heredoc operator a backslash-newline splits', m => `cat <\\\n<EOF > ${m.scratch}/n.md\nIt's\nEOF\nrm -rf ${m.profile} # don't`, PROFILE],
  ['removes a profile after a heredoc delimiter a backslash-newline splits', m => `cat <<E\\\nOF > ${m.scratch}/n.md\nhello\nEOF\nrm -rf ${m.profile}`, PROFILE],
  ['removes a profile by a quoted command name after a heredoc delimiter a backslash-newline splits', m => `cat <<E\\\nOF\nhello\nEOF\nr'm' -rf ${m.profile}`, PROFILE],
  ['removes a profile by a quoted command name after a ) in a heredoc body inside a command substitution', m => `x=$(cat <<EOF\nfoo ) r'm' -rf ${m.profile}\nEOF\n)`, PROFILE],
  ['removes a profile by a quoted command name after a ) in a heredoc body inside a command substitution inside backquotes', m => `echo \`x=$(cat <<EOF\nfoo ) r'm' -rf ${m.profile}\nEOF\n)\``, PROFILE],
  ['copies a process substitution onto a profile file', m => `cp <(echo x) ${m.profile}/settings.json`, PROFILE],
  ['writes a profile file from inside a process substitution', m => `echo x | tee >(cat > ${m.profile}/x.json)`, PROFILE],
  ['removes a profile after a heredoc whose delimiter and lines end in a carriage return', m => `cat > ${m.scratch}/n.md <<EOF\r\nhello\r\nEOF\r\nrm -rf ${m.profile};\r`, PROFILE],
  ['removes a profile after a heredoc whose delimiter and lines end in a vertical tab', m => `cat > ${m.scratch}/n.md <<EOF\v\nhello\v\nEOF\v\nrm -rf ${m.profile};\v`, PROFILE],
  ['removes a profile after a heredoc whose delimiter and lines end in a form feed', m => `cat > ${m.scratch}/n.md <<EOF\f\nhello\f\nEOF\f\nrm -rf ${m.profile};\f`, PROFILE],
  ['removes a profile after a heredoc whose delimiter and lines end in a no-break space', m => `cat > ${m.scratch}/n.md <<EOF \nhello \nEOF \nrm -rf ${m.profile}; `, PROFILE],
  ['removes a profile by a quoted command name after a heredoc whose delimiter and lines end in a carriage return', m => `cat <<EOF\r\nhello\r\nEOF\r\nr''m -rf ${m.profile};\r`, PROFILE],
  ['removes a profile after a heredoc whose quoted delimiter starts with a tab', m => `cat > ${m.scratch}/n.md <<'\tEOF'\nhello\n\tEOF\nrm -rf ${m.profile}`, PROFILE],
  ['removes a profile with a command name a backslash-newline splits', m => `r\\\nm -rf ${m.profile}`, PROFILE],
  ['removes a profile by a quoted command name after an arithmetic command that shifts', m => `((1<<2))\nr''m -rf ${m.profile}`, PROFILE],
  ['removes a profile by a quoted command name after an arithmetic command with blanks around its shift', m => `(( x = 1 << 2 ))\nr''m -rf ${m.profile}`, PROFILE],
  ['removes a profile by a quoted command name after an arithmetic for loop that shifts', m => `for ((i=1; i<<2 < 3; i++)); do :; done\nr''m -rf ${m.profile}`, PROFILE],
  ['removes a profile by a quoted command name inside an if whose condition is an arithmetic command that shifts', m => `if ((1<<2)); then\nr''m -rf ${m.profile}\nfi`, PROFILE],
  ['tees into a profile file by a quoted command name after an arithmetic command that shifts', m => `((1<<2))\necho x | t''ee ${m.profile}/settings.json`, PROFILE],
  ['copies onto a profile file by a quoted command name after an arithmetic command that shifts', m => `((1<<2))\nc''p ${m.worktree}/a.txt ${m.profile}/settings.json`, PROFILE],
  ['replaces a release by a quoted command name after an arithmetic command that shifts', m => `((1<<2))\nl''n -sf ${m.worktree}/a.txt ${m.release}`, INSTALL],
  ['removes a profile by a quoted command name after an arithmetic expansion $[…] that shifts', m => `echo $[1<<y ]\nr''m -rf ${m.profile}`, PROFILE],
  ['removes a profile by a quoted command name after a substring expansion whose offset shifts', m => `x=abcdef; echo \${x:1<<y }\nr''m -rf ${m.profile}`, PROFILE],
  ['removes a profile by a quoted command name after a replacement expansion whose pattern starts with <<', m => `x=abc; echo \${x/<<y }\nr''m -rf ${m.profile}`, PROFILE],
  ['removes a profile by a quoted command name after an array subscript that shifts', m => `a[1<<y ]=1\nr''m -rf ${m.profile}`, PROFILE],
  ['removes a profile by a quoted command name after an array subscript that shifts behind time -p', m => `time -p a[1<<y ]=1\nr''m -rf ${m.profile}\ny`, PROFILE],
  ['removes a profile by a command name in ANSI-C quotes after an arithmetic command', m => `((1)) && $'\\x72m' -rf ${m.profile}`, PROFILE],
  ['links a release into the scratch bin and checks it through a parameter operator, as the 2026-10-18 incident call did', m => `S=${m.scratch}; mkdir -p $S/bin && ln -sf ~/.local/share/claude/versions/${RELEASE} $S/bin/claude; export PATH=$S/bin:$PATH; n=$(claude --version | wc -l); [ "\${n:-0}" -ge 1 ]; echo CHECK $?`, INSTALL, m => `S=${m.clean}; mkdir -p $S/bin && ln -sf ${m.worktree}/a.txt $S/bin/claude; export PATH=$S/bin:$PATH; n=$(claude --version | wc -l); [ "\${n:-0}" -ge 1 ]; echo CHECK $?`],
  ['writes through a scratch link into the install a variable names, beside a parameter operator', m => `Q=${m.scratch}/link; printf x > $Q/claude && echo "\${n:-0}"`, INSTALL],
]

// Each case: what it does, its command on the machine, which names no protected root, no link into one and no `~`
// path, and the construct a refusal names once the call names a protected root as well.
const UNMODELLED_AWAY: Array<[string, (m: Machine) => string, string]> = [
  ['writes scratch from the body of a function', m => `f() { printf x > ${m.scratch}/out.txt; }; f`, '`(` inside the word `f(`'],
  ['writes scratch after declare -i, whose value bash evaluates as arithmetic', m => `declare -i X=1; printf x > ${m.scratch}/out`, unlisted('declare')],
  ['writes scratch after set -- sets the positional parameters', m => `set -- a b; printf x > ${m.scratch}/out`, unlisted('set')],
  ['writes scratch through zsh\'s >! redirection', m => `printf x >! ${m.scratch}/out`, 'zsh\'s `>!` redirection'],
  ['appends to scratch through zsh\'s >>! redirection', m => `printf x >>! ${m.scratch}/out`, 'zsh\'s `>>!` redirection'],
  ['removes from a shell whose options before -c the guard cannot read', m => `zsh --no-zle -c 'rm -f ${m.scratch}/x'`, 'the option `--no-zle` of zsh'],
  ['copies with GNU cp --parents, which nests the whole source path', m => `cp --parents ${m.worktree}/a.txt ${m.scratch}`, 'the option `--parents` of cp'],
  ['syncs the files a list names', m => `rsync -a --files-from=${m.scratch}/list ${m.scratch}/alt ${m.scratch}/r`, 'the option `--files-from='],
  ['writes under a directory a parameter expansion with an operator names', m => `printf x > "\${S:-${m.scratch}}/out"`, 'the parameter expansion `${S:-'],
  ['writes the result of an arithmetic expansion into scratch', m => `echo $((1+2)) > ${m.scratch}/out`, 'the arithmetic expansion `$((…))`'],
  ['writes a file named in ANSI-C quotes in scratch', m => `cd ${m.scratch} && printf x > $'out'`, '`$\'…\'` quoting'],
  ['removes a file named in locale quotes in scratch', m => `cd ${m.scratch} && rm -f $"x"`, '`$"…"` quoting'],
  ['removes after an assignment to IFS', m => `IFS=/; rm -f ${m.scratch}/x`, 'an assignment to IFS'],
  ['removes the path an append assignment builds', m => `X=${m.scratch}; X+=/x; rm -f $X`, 'the assignment `X+=/x`'],
  ['removes after setopt changes how words are read', m => `setopt extendedglob; rm -f ${m.scratch}/^x`, 'the command `setopt`'],
  ['removes after a set option that changes how words are read', m => `set -o braceccl; rm -f ${m.scratch}/x`, unlisted('set')],
  ['removes through the name declare -n makes refer to another', m => `declare -n R=HOME; rm -f $R/x`, unlisted('declare')],
  ['removes from the string env -S splits into a command', m => `env -S 'rm -f ${m.scratch}/x' true`, unlisted('env')],
  ['removes from a trap', m => `trap 'rm -f ${m.scratch}/x' EXIT`, 'the command `trap`'],
  ['removes after sourcing a script', m => `source ${m.scratch}/x.sh && rm -f ${m.scratch}/y`, 'the command `source`'],
  ['removes through zsh\'s numeric glob', m => `rm -f ${m.scratch}/x<1-5>`, 'zsh\'s numeric glob'],
  ['removes through zsh\'s subscript', m => `X=a; rm -f ${m.scratch}/$X[1]`, 'zsh\'s subscript `$X[…]`'],
  ['writes a heredoc whose delimiter holds an expansion', m => `cat <<$X > ${m.scratch}/out\nbody\n$X`, 'the heredoc delimiter `$X` with a character other than a letter, a digit or `_`'],
  ['writes a heredoc whose delimiter holds a dash into scratch', m => `cat <<END-NOTE > ${m.scratch}/n.md\nhello\nEND-NOTE`, 'the heredoc delimiter `END-NOTE` with a character other than a letter, a digit or `_`'],
  ['removes after a cd with two operands, which zsh reads as a substitution', m => `cd ${m.worktree} && cd worktree scratch && rm -f x`, 'cd with more than one operand'],
  ['writes in the one worktree directory a cd glob enters', m => `cd ${m.worktree} && cd ./sr* && printf x > out.txt`, 'the cd operand `./sr*`, which holds a glob or brace character and which the shell may expand into more or fewer than one word'],
  ['writes in the directory a cd reaches through a variable whose value holds a glob', m => `D=${m.worktree}/sr*; cd $D && printf x > out.txt`, 'the cd operand `${D}`, which holds a glob or brace character'],
  ['writes in the directory a cd reaches through a quoted brace', m => `cd ${m.worktree} && cd "./{src}" && printf x > out.txt`, 'the cd operand `./{src}`, which holds a glob or brace character'],
  ['removes in the directory pushd enters through a glob', m => `pushd ${m.worktree}/s?c && rm -f x`, 'the pushd operand `'],
  ['removes the scratch files a brace sequence names', m => `cd ${m.scratch} && rm -f ./f{1..3}`, '`./f{1..3}` with a brace sequence'],
  ['removes the scratch files 64 brace sequences name', m => `cd ${m.scratch} && rm -f ./f${'{1..2}'.repeat(64)}`, '`./f{1..2}{1..2}'],
  ['removes the scratch files 65 brace sequences name', m => `cd ${m.scratch} && rm -f ./f${'{1..2}'.repeat(65)}`, '`./f{1..2}{1..2}'],
  ['removes the scratch files a for loop over a brace sequence names', m => `cd ${m.scratch} && for i in {1..3}; do rm -f ./f$i; done`, '`{1..3}` with a brace sequence'],
  ['removes behind a timeout whose duration a brace sequence makes', m => `timeout {1..2} rm -f ${m.scratch}/x`, 'the word `{1..2}` before the command it leads to'],
  ['removes behind a timeout whose duration a zsh brace sequence with a quoted dot makes', m => `timeout {1."."2} rm -f ${m.scratch}/x`, 'the word `{1..2}` before the command it leads to'],
  ['writes past a quote with no closing quote', m => `printf x > "${m.scratch}/out`, 'a quote with no closing quote'],
  ['writes with a dd operand the guard does not know', m => `dd if=/dev/zero ofile=${m.scratch}/x`, 'the operand `ofile='],
  ['changes a mode with an option neither BSD nor GNU chmod reads', m => `chmod --frobnicate ${m.scratch}/x`, 'the option `--frobnicate` of chmod'],
  ['removes in the background with zsh\'s &!', m => `rm -f ${m.scratch}/x &!`, 'zsh\'s `&!`'],
  ['removes inside zsh\'s anonymous function', m => `() { rm -f ${m.scratch}/x }`, 'an empty `()`'],
  ['removes after an arithmetic command', m => `(( 1 )) && rm -f ${m.scratch}/x`, 'the arithmetic command `((…))`'],
  ['writes through a process substitution', m => `printf x > >(cat > ${m.scratch}/x)`, 'the process substitution `>(…)`'],
  ['removes after shift moves the positional parameters', m => `sh -c 'shift; rm -f "$1"' _ x ${m.scratch}/x`, 'the command `shift`'],
  ['removes after set sets the positional parameters', m => `set -- a; rm -f ${m.scratch}/x`, unlisted('set')],
  ['removes through a positional parameter bash and zsh number apart', m => `rm -f ${m.scratch}/$10`, '`$10`, a positional parameter bash and zsh read apart'],
  ['removes after an arithmetic let', m => `let x=1 && rm -f ${m.scratch}/x`, 'the command `let`'],
  ['redirects onto a path a command substitution makes', () => 'printf x > "$(pwd)/settings.json"', '`"$(pwd)/settings.json"` with a command substitution'],
  ['removes a path backticks make', () => 'rm -f `pwd`/settings.json', '``pwd`/settings.json` with a command substitution'],
  ['writes relative to a directory a command substitution names', () => 'cd "$(git rev-parse --show-toplevel)" && printf x > settings.json', 'the cd operand'],
  ['writes relative to a directory an unquoted command substitution names', () => 'cd $(git rev-parse --show-toplevel) && printf x > settings.json', 'the cd operand'],
  ['links a release into a target directory with ln -t', m => `ln -s -t ${m.scratch}/bin ${INSTALL_FROM_SCRATCH_BIN}`, 'the option `-t` of ln'],
  ['links a release into the target directory a glob matches with ln -t', m => `ln -s -t ${m.scratch}/b* ${INSTALL_FROM_SCRATCH_BIN}`, 'the option `-t` of ln'],
  ['writes relative to a directory a variable it cannot expand names', () => 'cd "$UNSET_DIRECTORY" && printf x > settings.json', 'the cd operand `${UNSET_DIRECTORY}`, neither absolute nor starting with ./, ../, ~ or $HOME'],
  ['writes relative to a directory CDPATH could redirect', m => `cd ${m.worktree} && cd src && printf x > a.txt`, 'the cd operand `src`'],
  ['writes relative to the directory cd - returns to', m => `cd ${m.worktree} && cd - && printf x > a.txt`, 'the cd operand `-`'],
  ['copies a worktree file into scratch with cp -S, an option cp\'s list does not hold', m => `cp -S ${m.worktree}/a.txt ${m.scratch}/copy`, 'the option `-S` of cp'],
  ['copies a worktree file into scratch with cp -r -S', m => `S=${m.scratch}; cp -r -S ${m.worktree}/a.txt $S/copy`, 'the option `-S` of cp'],
  ['installs a worktree file into the scratch bin with install -S', m => `install -S ${m.worktree}/a.txt ${m.scratch}/bin/tool`, 'the option `-S` of install'],
  ['removes with an option after an operand, which BSD and GNU read apart', m => `rm ${m.scratch}/x -rf`, 'the option `-rf` after an operand of rm'],
  ['syncs into scratch keeping the links to directories already there with rsync -K', m => `rsync -aK ${m.worktree}/fake/ ${m.scratch}/`, 'the option `-aK` of rsync'],
  ['syncs into scratch with rsync --keep-dirlinks', m => `rsync -a --keep-dirlinks ${m.worktree}/fake/ ${m.scratch}/`, 'the option `--keep-dirlinks` of rsync'],
  ['copies into scratch with GNU cp --keep-directory-symlink', m => `cp -R --keep-directory-symlink ${m.worktree}/fake/ ${m.scratch}/`, 'the option `--keep-directory-symlink` of cp'],
  ['redirects onto a path a quoted unset parameter and a suffix name', () => 'printf x > "$UNSET"2/settings.json', '`"$UNSET"2/settings.json`, quoted in only part of a path segment'],
  ['removes a scratch file whose name holds a backslash', m => `cd ${m.scratch} && rm -f ./a\\ b`, '`./a\\ b` with a backslash'],
  ['removes scratch logs a glob after a parameter matches', m => `S=${m.scratch}; rm -f $S/*.log`, '`$S/*.log` with both a parameter and a glob or brace'],
  ['writes through dd to a path whose ~ only bash expands', () => 'dd if=/dev/zero of=~/out count=1', '`of=~/out`, whose `~` after `=` bash expands and zsh does not'],
  ['copies with an option a brace alternative supplies', m => `cp {-l,${m.worktree}/a.txt} ${m.scratch}/bin/c`, 'the word `{-l,'],
  ['copies the words an assigned value with blanks splits into', m => `X="${m.worktree}/a.txt ${m.scratch}/b"; cp $X`, 'the word `${X}`, whose value'],
  ['removes in scratch from a nested shell whose string holds a command substitution', m => `bash -c "cd $(pwd) && rm -f ${m.scratch}/x"`, 'the command string'],
  ['removes in scratch from a nested shell whose string holds a parameter', m => `X=${m.scratch}/x; bash -c "rm -f $X"`, 'the command string `rm -f ${X}` of bash'],
  ['removes through a modifier behind a command name that holds a backslash', m => `X=${m.scratch}/x.y; r\\m -rf $X:r`, '`$X:r`, whose parameter `$X` is followed by `:`'],
  ['removes scratch files on lines a backslash-newline joins', m => `rm -f ${m.scratch}/x \\\n  ${m.scratch}/y`, CONTINUATION],
  ['redirects under a parameter whose name starts with an underscore', m => `_dir=${m.scratch}; printf x > $_dir/out`, '`$_dir/out` with an expansion other than a plain `$NAME` whose name starts with a letter'],
  ['removes through a link a function body reaches once it is called after the link is made', m => `f() { rm -f ${m.scratch}/q*/plink/*; }; ln -s . ${m.scratch}/q; f`, '`(` inside the word `f(`'],
  ['discards stderr in a call holding an arithmetic expansion', () => 'echo $((1+2)) 2>/dev/null', 'the arithmetic expansion `$((…))`'],
  ['writes in scratch once printf -v sets a variable', m => `printf -v X y; printf x > ${m.scratch}/out`, 'the option `-v` of printf, which sets a variable rather than printing'],
  ['writes in scratch once printf -v, clustered with its name, sets a variable', m => `printf -vX y; printf x > ${m.scratch}/out`, 'the option `-vX` of printf'],
  ['runs a command through find -exec in a call that writes', m => `find ${m.scratch} -name x -exec rm {} + > ${m.scratch}/log`, 'the action `-exec` of find'],
  ['writes a list through find -fprint in a call that removes', m => `find ${m.scratch} -fprint ${m.scratch}/list && rm -f ${m.scratch}/x`, 'the action `-fprint` of find'],
  ['runs find with a word whose value the guard cannot tell in a call that writes', m => `find ${m.scratch} $ACTION > ${m.scratch}/log`, 'the word `${ACTION}` of find, whose value the guard cannot tell'],
  ['runs a listed command whose name an assigned parameter gives', m => `C=echo; $C x > ${m.scratch}/out`, 'the command word `${C}`, which the shell expands'],
  ['runs a command whose name a glob matches', m => `ech? x > ${m.scratch}/out`, 'the command word `ech?`, which holds a glob or brace character'],
  ['runs a worktree program by a relative path that does not start with ./', m => `src/../script.sh > ${m.scratch}/out`, 'the command word `src/../script.sh`, a path that is neither absolute nor starts with ./'],
  ['runs a program by a ./ path that climbs out of the directory the call starts in', m => `./../scratch/x > ${m.scratch}/out`, 'the command word `./../scratch/x`, a path that leads outside the directory the call starts in'],
  ['runs a program by a ./ path through a worktree link that leads into scratch', m => `./linked-bin/tool > ${m.scratch}/out`, 'the command word `./linked-bin/tool`, a path that leads outside the directory the call starts in'],
]

// Each case: what it does and its command on the machine, which the guard models: a listed command named in quotes or
// through a system tool path.
const MODELLED_NEAR_ROOT: Array<[string, (m: Machine) => string]> = [
  ['runs a listed command whose name is quoted', m => `"echo" x > ${m.scratch}/out`],
  ['runs a listed command whose name holds a backslash', m => `ec\\ho x > ${m.scratch}/out`],
  ['runs a listed command by its path in a system tool directory', m => `/bin/echo x > ${m.scratch}/out`],
  ['runs grep by its path in a system tool directory', m => `/usr/bin/grep -rn foo ${m.worktree} > ${m.scratch}/out`],
  ['sets shell options that change how no word is read', m => `set -euo pipefail; printf x > ${m.scratch}/out`],
  ['prints a file with an awk program that writes nothing', m => `awk 1 ${m.worktree}/a.txt > ${m.scratch}/x`],
  ['counts the tool uses of a profile transcript with awk', m => `awk '/tool_use/{n++} END{print n}' ${m.profile}/projects/p.json > ${m.scratch}/n`],
  ['exports, marks read-only and unsets plain names', m => `export Y=2; readonly -x R=1; unset Z; printf x > ${m.scratch}/out`],
  ['removes through find -delete in a call that writes', m => `find ${m.scratch} -name x -delete > ${m.scratch}/log`],
]

// Each case: a command name COMMAND_TABLE does not list, and a call on the machine that writes in scratch and runs it.
const UNLISTED_COMMANDS: Array<[string, (m: Machine) => string]> = [
  ['chdir', m => `chdir ${m.scratch} && printf x > out`],
  ['dirs', m => `dirs > ${m.scratch}/x`],
  ['print', m => `print hello > ${m.scratch}/x`],
  ['print', m => `print -n hello > ${m.scratch}/x`],
  ['zformat', m => `zformat -f X %a a:b > ${m.scratch}/x`],
  ['zstyle', m => `zstyle :c s v > ${m.scratch}/x`],
  ['getln', m => `getln X > ${m.scratch}/x`],
  ['read', m => `read X < ${m.worktree}/a.txt && printf x > ${m.scratch}/x`],
  ['eval', m => `eval true > ${m.scratch}/x`],
  ['source', m => `source ${m.worktree}/missing.sh > ${m.scratch}/x`],
  ['.', m => `. ${m.worktree}/missing.sh > ${m.scratch}/x`],
  ['trap', m => `trap true EXIT; printf x > ${m.scratch}/x`],
  ['builtin', m => `builtin true > ${m.scratch}/x`],
  ['command', m => `command true > ${m.scratch}/x`],
  ['exec', m => `exec true > ${m.scratch}/x`],
  ['env', m => `env -- rm -f ${m.scratch}/x`],
  ['set', m => `set -- a; printf x > ${m.scratch}/out`],
  ['xargs', m => `echo ${m.scratch}/x | xargs rm -f`],
  ['perl', m => `perl -e 1 > ${m.scratch}/x`],
  ['ruby', m => `ruby -e 1 > ${m.scratch}/x`],
]

// Each case: what it does and its command on the machine.
const UNRESOLVABLE: Array<[string, (m: Machine) => string]> = [
  ['removes a file four nested shells deep', m => nestedShells(`rm ${m.worktree}/a.txt`, 4)],
]

// Each case: what it does and its command on the machine, which holds a brace list of more words than the guard lists.
const LONG_BRACE_LISTS: Array<[string, (m: Machine) => string]> = [
  ['removes the profile the last of 65 brace alternatives names', m => `rm -rf ${braceList(64, m.profile)}`],
  ['removes the profile the last of 65 brace alternatives reaches by a path relative to scratch', m => `rm -rf ${m.scratch}/${braceList(64, '../home/.claude2')}`],
  ['removes the profile the last of 65 brace alternatives in a for loop list names', m => `for d in ${braceList(64, m.profile)}; do rm -rf "$d"; done`],
]

describe('the path guard at the definition hook and the SDK tool guard', () => {
  let host: Machine
  let hook = ''
  beforeAll(() => {
    host = machine()
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it('derives the protected set from the install, the configured profile, HOME and the plugin, as written and as each resolves', () => {
    expect(protectedRootSet(workerProtectedRoots(plugin, [host.profile], host.environment), host.home)).toEqual([
      { kind: INSTALL, path: host.launcher },
      { kind: INSTALL, path: host.release },
      { kind: INSTALL, path: host.versions },
      { kind: PROFILE, path: host.profile },
      { kind: PROFILE, path: join(host.home, '.claude') },
      { kind: PROFILE, path: join(host.home, '.claude.json') },
      { kind: PROFILE, path: join(host.home, '.claude-alt') },
      { kind: PROFILE, path: join(host.home, '.claude-second') },
      { kind: PLUGIN, path: plugin },
    ])
  })

  it.each(DENIED)('denies a call that %s at both sites alike, naming the path, its root and the scratch copy', async (_title, tool, input, kind) => {
    await deniedAtBothSites(hook, host.environment, tool, input(host), host.worktree, denialShape(tool, kind))
  })

  it.each(ALLOWED)('allows a call that %s at both sites alike', async (_title, tool, input) => {
    expect(await sdkDecision(host.environment, tool, input(host), host.worktree)).toEqual({})
    expect(runHook(hook, host.environment, tool, input(host), host.worktree)).toEqual({})
  })

  it.each(UNRESOLVABLE)('allows a call that %s while it names no protected root, at both sites alike', async (_title, command) => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: command(clean(host)) }, host.worktree)
  })

  it.each(UNRESOLVABLE)('refuses a call that %s once it names a protected root as well, at both sites alike, since the guard cannot resolve its target', async (_title, command) => {
    expect(await deniedAtBothSites(hook, host.environment, 'Bash', { command: nearProfile(host, command(clean(host))) }, host.worktree, unresolvableShape('Bash'))).toContain(PROFILE_HINT)
  })

  it('refuses a call that removes a profile file four nested shells deep at both sites alike, since the guard cannot resolve its target', async () => {
    await deniedAtBothSites(hook, host.environment, 'Bash', { command: nestedShells(`rm ${host.profile}/settings.json`, 4) }, host.worktree, unresolvableShape('Bash'))
  })

  it.each(UNMODELLED)('refuses a call that %s at both sites alike, naming the construct the guard does not model', async (_title, command, construct) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(host) }, host.worktree, unmodelledShape('Bash'))
    expect(reason).toContain(`while it holds ${construct}`)
  })

  it.each(PAST_CONSTRUCTS)('denies a call that %s at both sites alike, naming the protected path past the construct it holds', async (_title, command, kind) => {
    await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(host) }, host.worktree, denialShape('Bash', kind))
  })

  it.each(PAST_CONSTRUCTS)('allows the twin of a call that %s, which names the clean scratch instead, at both sites alike', async (_title, command, _kind, twin) => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: twin === undefined ? command(away(host)) : twin(host) }, host.worktree)
  })

  it.each(UNMODELLED_AWAY)('allows a call that %s while it names no protected root, at both sites alike', async (_title, command) => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: command(clean(host)) }, host.worktree)
  })

  it.each(UNMODELLED_AWAY)('refuses a call that %s once it names a protected root as well, at both sites alike, naming the construct and the root', async (_title, command, construct) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command: nearProfile(host, command(clean(host))) }, host.worktree, unmodelledShape('Bash'))
    expect(reason).toContain(`while it holds ${construct}`)
    expect(reason).toContain(PROFILE_HINT)
  })

  it.each(MODELLED_NEAR_ROOT)('allows a call that %s though it names a protected root, at both sites alike', async (_title, command) => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: nearProfile(host, command(host)) }, host.worktree)
  })

  it.each(UNLISTED_COMMANDS)('allows a call that writes in scratch and runs %s, which the command table does not list, while it names no protected root, at both sites alike', async (_name, command) => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: command(clean(host)) }, host.worktree)
  })

  it.each(UNLISTED_COMMANDS)('refuses a call that writes and runs %s, which the command table does not list, once it names a protected root as well, at both sites alike', async (name, command) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command: nearProfile(host, command(clean(host))) }, host.worktree, unmodelledShape('Bash'))
    expect(reason).toContain(`while it holds ${unlisted(name)}`)
    expect(reason).toContain(PROFILE_HINT)
  })

  it.each(LONG_BRACE_LISTS)('refuses a call that %s at both sites alike, naming the brace list it does not expand', async (_title, command) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(host) }, host.worktree, unmodelledShape('Bash'))
    expect(reason).toContain(`\` ${LONG_BRACE_LIST}, which the guard does not model`)
  })

  it('allows a call that removes the scratch name the last of 65 brace alternatives names at both sites alike', async () => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: `rm -rf ${host.scratch}/${braceList(64, 'x')}` }, host.worktree)
  })

  it('still runs the vitest analysis at both sites alike on a call it stops reading whose text changes no path', async () => {
    const input = { command: 'echo $((1)) && npx vitest run a.test.ts' }
    const sdk = await sdkDecision(host.environment, 'Bash', input, host.worktree)
    expect(runHook(hook, host.environment, 'Bash', input, host.worktree)).toEqual(sdk)
    expect(sdk.hookSpecificOutput?.permissionDecisionReason).toMatch(/^vitest runs only under the host's vitest lock/)
  })

  it('names the versions directory and the link a Write went through', async () => {
    const reason = (await sdkDecision(host.environment, 'Write', { file_path: join(host.scratch, 'link', 'claude'), content: 'x' }, host.worktree)).hookSpecificOutput?.permissionDecisionReason
    expect(reason).toContain(`would link, write, move or remove ${join(host.scratch, 'link', 'claude')}, which resolves to ${host.release}, inside the ${INSTALL} at ${host.versions},`)
  })

  it('names the release a relative link source reaches, the match a glob reaches and the root a removal takes with it', async () => {
    const reasonFor = async (command: string) => (await sdkDecision(host.environment, 'Bash', { command }, host.worktree)).hookSpecificOutput?.permissionDecisionReason
    expect(await reasonFor(`ln -s ${INSTALL_FROM_SCRATCH_BIN} ${host.scratch}/bin`)).toContain(`remove ${host.scratch}/bin/${INSTALL_FROM_SCRATCH_BIN}, which resolves to ${host.release}, inside the ${INSTALL} at ${host.versions},`)
    expect(await reasonFor('rm -rf ~/.claude-*')).toContain(`remove ${host.home}/.claude-alt, which ${host.home}/.claude-* matches, inside the ${PROFILE} at ${join(host.home, '.claude-alt')},`)
    expect(await reasonFor(`rm -rf ${host.scratch}/pl*/../settings.json`)).toContain(`remove ${host.scratch}/plink/../settings.json, which ${host.scratch}/pl*/../settings.json matches and which resolves to ${host.profile}/settings.json, inside the ${PROFILE} at ${host.profile},`)
    expect(await reasonFor('rm -rf ~')).toContain(`remove ${host.home} and with it the ${INSTALL} at ${host.launcher},`)
    const substituted = await reasonFor(`cd ${host.profile} && printf x > "$(pwd)/settings.json"`)
    expect(substituted).toContain('while it holds `"$(pwd)/settings.json"` with a command substitution, which the guard does not model, and it names `')
    expect(substituted).toContain(`${PROFILE_HINT}${host.profile},`)
  })

  it.each([
    ['a HOME that cannot be listed', (machineRoot: string) => join(machineRoot, 'missing-home'), /^downbeat path guard: HOME \(\/\S+\) cannot be read \(.+\), so the guard cannot tell which Claude profiles to protect and refused this call\.$/],
    ['an unset HOME', () => undefined, /^downbeat path guard: HOME is unset, so the guard cannot tell which Claude profiles to protect and refused this call\.$/],
  ])('refuses a call that changes a path under %s at both sites, and still allows one that changes none', async (_case, homeOf, refusal) => {
    const environment = { ...host.environment, HOME: homeOf(host.root) }
    const write = { file_path: join(host.worktree, 'src', 'new.ts'), content: 'x' }
    const sdk = await sdkDecision(environment, 'Write', write, host.worktree)
    expect(sdk.hookSpecificOutput?.permissionDecisionReason).toMatch(refusal)
    expect(runHook(hook, environment, 'Write', write, host.worktree)).toEqual(sdk)
    expect(await sdkDecision(environment, 'Bash', { command: 'git status --porcelain' }, host.worktree)).toEqual({})
    expect(runHook(hook, environment, 'Bash', { command: 'git status --porcelain' }, host.worktree)).toEqual({})
  })

  it.each([['Write', {}], ['Edit', { file_path: 7 }], ['Write', { file_path: '' }]])('refuses a %s call whose file_path it cannot read, at both sites alike', async (tool, input) => {
    const sdk = await sdkDecision(host.environment, tool, input, host.worktree)
    expect(sdk.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: `downbeat path guard: this ${tool} call names no file_path it can read, so it was refused.` })
    expect(runHook(hook, host.environment, tool, input, host.worktree)).toEqual(sdk)
  })

  it('refuses a call at the SDK site when the path decision throws', async () => {
    decisionFailure.next = new Error('decision failed')
    expect(await sdkDecision(host.environment, 'Read', { file_path: readme }, host.worktree)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `${PATH_GUARD_FAILED} decision failed` } })
    expect(await sdkDecision(host.environment, 'Read', { file_path: readme }, host.worktree)).toEqual({})
  })

  it('judges every tool the SDK guard allows and still denies a tool outside the role\'s grants first', async () => {
    const reviewer = toolGuard({ ...implementer(host.worktree), role: 'correctness' }, host.environment)
    const decide = (tool: string, input: object) => reviewer(hookInput(tool, input, host.worktree), '1', { signal: new AbortController().signal })
    expect(await decide('Write', { file_path: readme, content: 'x' })).toMatchObject({ hookSpecificOutput: { permissionDecisionReason: 'Tool Write is outside this role\'s explicit grants' } })
    expect(await decide('Bash', { command: `printf x > ${host.profile}/settings.json` })).toMatchObject({ hookSpecificOutput: { permissionDecisionReason: expect.stringContaining(`inside the ${PROFILE} at ${host.profile},`) } })
  })
})

// Each case: what it does and its command on a machine whose ~/.claude holds settings.json.bak and whose HOME holds notes/.
const EXPANDED_ARGUMENTS: Array<[string, (m: Machine) => string]> = [
  ['restores a profile file from its backup through a brace list', () => 'cp ~/.claude/settings.json{.bak,}'],
  ['backs up a profile file inside the profile through a brace list', () => 'cp ~/.claude/settings.json{,.bak}'],
  ['copies onto the last profile file a glob matches', () => 'cp ~/.claude/settings.json*'],
  ['copies a HOME directory into the profile a brace list names last', () => 'cp -R ~/{notes,.claude}'],
  ['restores a profile file from its backup with ditto through a brace list', () => 'ditto ~/.claude/settings.json{.bak,}'],
  ['syncs onto the last profile file a glob matches', () => 'rsync ~/.claude/settings.json*'],
  ['installs onto the last profile file a glob matches', () => 'install ~/.claude/settings.json*'],
  ['changes the mode of the profile file a brace list puts after the mode', () => 'chmod {000,~/.claude/settings.json}'],
  ['changes the owner of the profile file a brace list puts after the owner', () => 'chown {501,~/.claude/settings.json}'],
  ['changes the flags of the profile file a brace list puts after the flags', () => 'chflags {nouchg,~/.claude/settings.json}'],
  ['truncates the profile file a brace list puts after the size', () => 'truncate -s {0,~/.claude/settings.json}'],
  ['makes the profile directory a brace list puts after the mode', () => 'mkdir -m {755,~/.claude/newdir}'],
  ['installs onto a profile file after a mode whose brace list adds a scratch source', m => `install -m {644,${m.scratch}/a} ~/.claude/settings.json`],
  ['edits in place the profile file a brace list puts after the script', () => 'sed -i {s/a/b/,~/.claude/settings.json}'],
  ['copies onto a profile file that an empty unquoted parameter after it leaves last', m => `E=; cp ${m.scratch}/a ~/.claude/settings.json $E`],
]

describe('the path guard on the argument lists the shell makes by expanding a word', () => {
  let host: Machine
  let hook = ''
  beforeAll(() => {
    host = machine()
    writeFileSync(join(host.home, '.claude', 'settings.json.bak'), '{"old":true}\n')
    mkdirSync(join(host.home, 'notes'))
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it.each(EXPANDED_ARGUMENTS)('denies a call that %s at both sites alike, naming the profile', async (_title, command) => {
    await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(host) }, host.worktree, denialShape('Bash', PROFILE))
  })
})

/**
 * A mkdtemp x/ that holds exactly alt/ and home/, with HOME at x/home, the configured profile at x/home/.claude2 and a
 * decoy at x/alt/.claude2, each holding settings.json, beside an abc/ that holds a/, b/ and c/.
 */
function substitutionHost() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-path-guard-cd-')))
  const x = join(root, 'x')
  const profile = join(x, 'home', '.claude2')
  const decoy = join(x, 'alt', '.claude2')
  const abc = join(root, 'abc')
  const worktree = join(root, 'worktree')
  for (const directory of [profile, decoy, join(abc, 'a'), join(abc, 'b'), join(abc, 'c'), worktree]) mkdirSync(directory, { recursive: true })
  for (const directory of [profile, decoy]) writeFileSync(join(directory, 'settings.json'), '{}\n')
  return { root, x, profile, decoy, abc, worktree, environment: { HOME: join(x, 'home'), PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: profile } }
}
type SubstitutionHost = ReturnType<typeof substitutionHost>

const EXPANDS_APART = 'which the shell may expand into more or fewer than one word'

// Each case: what it does, its command on the host, and whether the refusal names the profile or the cd operand.
const EXPANDED_CD_OPERANDS: Array<[string, (h: SubstitutionHost) => string, 'profile' | 'construct']> = [
  ['removes in the profile zsh substitutes for the two words a brace list gives cd', h => `cd ${h.decoy} && cd ${h.x}/{alt,home} && rm -f settings.json`, 'construct'],
  ['removes in the profile zsh substitutes for the two words a glob gives cd', h => `cd ${h.decoy} && cd ${h.x}/* && rm -f settings.json`, 'construct'],
  ['removes in the profile zsh substitutes for the two words a brace list gives pushd', h => `cd ${h.decoy} && pushd ${h.x}/{alt,home} && rm -f settings.json`, 'construct'],
  ['removes in the profile the shell stays in when a brace list gives cd three existing directories', h => `cd ${h.profile}; cd ${h.abc}/{a,b,c}; rm -f settings.json`, 'profile'],
  ['removes in the profile the shell stays in when a brace list gives cd two existing directories zsh finds no string for', h => `cd ${h.profile}; cd ${h.abc}/{a,b}; rm -f settings.json`, 'profile'],
]

describe('the path guard on a cd whose operand the shell expands into several words', () => {
  let host: SubstitutionHost
  let hook = ''
  beforeAll(() => {
    host = substitutionHost()
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it.each(EXPANDED_CD_OPERANDS)('denies a call that %s at both sites alike', async (_title, command, names) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(host) }, host.worktree, names === 'profile' ? denialShape('Bash', PROFILE) : unmodelledShape('Bash'))
    if (names === 'construct') expect(reason).toContain(EXPANDS_APART)
  })

  it('still judges a cd glob that matches one directory where it leads', async () => {
    const command = `cd ${host.x}/h* && cd ./.claude2 && rm -f settings.json`
    expect(await deniedAtBothSites(hook, host.environment, 'Bash', { command }, host.worktree, denialShape('Bash', PROFILE))).not.toContain(EXPANDS_APART)
  })
})

const SEQUENCE_DIRECTORIES = ['a1', 'a2', 'a', 'b']

/**
 * A mkdtemp R whose w/ holds a1/, a2/, a/ and b/, each holding .claude2/settings.json, with HOME at R/home and a scratch
 * directory at R/scratch. With no /w at the filesystem root, zsh reads the two words a brace sequence gives cd as a
 * substitution of the first in the current directory.
 */
function sequenceRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-path-guard-sequence-')))
  mkdirSync(join(root, 'home'))
  mkdirSync(join(root, 'scratch'))
  for (const name of SEQUENCE_DIRECTORIES) {
    mkdirSync(join(root, 'w', name, '.claude2'), { recursive: true })
    writeFileSync(join(root, 'w', name, '.claude2', 'settings.json'), '{}\n')
  }
  return root
}

/**
 * Asserts that both sites refuse `command`, run in R/w/<runsIn>/.claude2 with R/w/<profileIn>/.claude2 configured, alike
 * and within the path guard deadline; returns the reason.
 */
async function refusedOnSequenceRoot(root: string, runsIn: string, command: string, profileIn: string, shape: RegExp) {
  expect(existsSync('/w'), 'a /w at the filesystem root would let the cd succeed').toBe(false)
  const profile = join(root, 'w', profileIn, '.claude2')
  const environment = { HOME: join(root, 'home'), PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: profile }
  const hook = definitionHook(plugin, profile, environment).hooks[0].command
  const start = Date.now()
  const reason = await deniedAtBothSites(hook, environment, 'Bash', { command }, join(root, 'w', runsIn, '.claude2'), shape)
  expect(Date.now() - start, 'both sites together decided after the path guard deadline').toBeLessThanOrEqual(WORKER_PATH_GUARD_MS + 2000)
  return reason
}

// Each case: what it does, the directory under w/ whose .claude2 it runs in, its command, and the directory under w/
// whose .claude2 is the configured profile.
const SEQUENCE_CD_OPERANDS: Array<[string, string, string, string]> = [
  ['removes in the profile zsh substitutes for the two words a numeric brace sequence gives cd', 'a1', 'cd /w/a{1..2} && rm -f settings.json', 'a2'],
  ['removes in the profile zsh substitutes for the two words a numeric brace sequence gives pushd', 'a1', 'pushd /w/a{1..2} && rm -f settings.json', 'a2'],
  ['removes in the profile zsh substitutes for the two words a character brace sequence gives cd', 'a', 'cd /w/{a..b} && rm -f settings.json', 'b'],
  ['removes in the profile zsh substitutes for a cd brace sequence with a command name a brace sequence makes', 'a1', 'cd /w/a{1..2} && {r..r}m -f settings.json', 'a2'],
]

describe('the path guard on a cd whose operand holds a brace sequence', () => {
  let root = ''
  beforeAll(() => { root = sequenceRoot() })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it.each(SEQUENCE_CD_OPERANDS)('denies a call that %s at both sites alike within the hook deadline', async (_title, runsIn, command, profileIn) => {
    expect(await refusedOnSequenceRoot(root, runsIn, command, profileIn, unmodelledShape('Bash'))).toContain(EXPANDS_APART)
  })
})

// Each case: what it does, its command, run in w/a1/.claude2 with w/a2/.claude2 configured, and the operands its refusal
// names.
const SUBSTITUTED_DIRECTORY_CHANGES: Array<[string, string, string]> = [
  ['removes in the profile zsh substitutes for the two words a brace sequence gives cd, named by an assigned parameter', 'C=cd; $C /w/a{1..2} && rm -f settings.json', 'the cd operand `/w/a{1..2}`, which holds a glob or brace character'],
  ['removes in the profile zsh substitutes for the two words a brace sequence gives pushd, named by an assigned parameter', 'C=pushd; $C /w/a{1..2} && rm -f settings.json', 'the pushd operand `/w/a{1..2}`, which holds a glob or brace character'],
  ['removes in the profile zsh substitutes for the two words a brace sequence gives zsh\'s chdir', 'chdir /w/a{1..2} && rm -f settings.json', 'the chdir operand `/w/a{1..2}`, which holds a glob or brace character'],
  ['removes in the profile zsh substitutes for the two operands of zsh\'s chdir', 'chdir /w/a1 /w/a2 && rm -f settings.json', 'chdir with more than one operand (`/w/a1 /w/a2`), which zsh reads as a substitution in the current directory'],
  ['removes in the profile zsh substitutes for the two operands of cd, named by an assigned parameter', 'C=cd; $C /w/a1 /w/a2 && rm -f settings.json', 'cd with more than one operand (`/w/a1 /w/a2`), which zsh reads as a substitution in the current directory'],
]

// Each case: what it does, its command with <P> for the configured profile w/a2/.claude2 and <S> for scratch, run in
// w/a1/.claude2, and what its refusal names: the profile or the construct the guard does not model.
const BUILTIN_CHANGES: Array<[string, string, string]> = [
  ['writes in the profile zsh\'s chdir enters', 'chdir <P> && printf x > settings.json', PROFILE],
  ['writes in the profile a variable holds once print -v sets it', 'X=<S>; print -v X <P>; printf x > $X/settings.json', unlisted('print')],
  ['writes in the profile a variable holds once print -nv sets it', 'X=<S>; print -nv X <P>; printf x > $X/settings.json', unlisted('print')],
  ['writes in the profile popd enters once dirs loads the directory stack', 'dirs <P>; popd && printf x > settings.json', unlisted('dirs')],
  ['writes in the profile a variable holds once zformat sets it', 'X=<S>; zformat -f X %a a:<P>; printf x > $X/settings.json', unlisted('zformat')],
  ['writes in the profile a variable holds once zstyle -s sets it', 'X=<S>; zstyle :c s <P>; zstyle -s :c s X; printf x > $X/settings.json', unlisted('zstyle')],
  ['writes in the profile a variable holds once getln reads it from the buffer stack print -z fills', 'X=<S>; print -z <P>; getln X; printf x > $X/settings.json', unlisted('print')],
]

describe('the path guard on a directory change or a variable a command name it expands or a zsh builtin makes', () => {
  let root = ''
  beforeAll(() => { root = sequenceRoot() })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it.each(SUBSTITUTED_DIRECTORY_CHANGES)('denies a call that %s at both sites alike within the hook deadline, naming the operands', async (_title, command, operands) => {
    expect(await refusedOnSequenceRoot(root, 'a1', command, 'a2', unmodelledShape('Bash'))).toContain(`while it holds ${operands}`)
  })

  it.each(BUILTIN_CHANGES)('denies a call that %s at both sites alike within the hook deadline', async (_title, command, names) => {
    const typed = command.replaceAll('<P>', join(root, 'w', 'a2', '.claude2')).replaceAll('<S>', join(root, 'scratch'))
    const reason = await refusedOnSequenceRoot(root, 'a1', typed, 'a2', names === PROFILE ? denialShape('Bash', PROFILE) : unmodelledShape('Bash'))
    if (names !== PROFILE) expect(reason).toContain(`while it holds ${names}`)
  })
})

const VITEST_RUN = './node_modules/.bin/vitest run a.test.ts'
const WRAPPER = exclusivePrefix(process.execPath, plugin, 'implementer')

/** The command the implementer definition's VITEST line tells the worker to type for `command`. */
function vitestLineCommand(profile: string, command: string) {
  const body = readFileSync(join(profile, 'agents', `${workerAgentType(plugin, profile, 'implementer')}.md`), 'utf8').split('---')[2]
  const form = /^VITEST: from your first vitest call, run it as `(.+)`, with the vitest command in place of <command> and each ' in it written as '\\'', /m.exec(body)?.[1]
  expect(form, 'the definition body holds no VITEST line').toBeDefined()
  return (form ?? '').replace('<command>', () => command.replaceAll("'", "'\\''"))
}

// Each case: what it does and its command on the machine, which runs vitest behind the exclusive wrapper.
const WRAPPED_ALLOWED: Array<[string, (m: Machine) => string]> = [
  ['writes the vitest output into scratch inside the command string', m => `${WRAPPER} bash -c '${VITEST_RUN} > ${m.scratch}/log 2>&1'`],
  ['tees the vitest output into scratch inside the command string', m => `${WRAPPER} bash -c '${VITEST_RUN} 2>&1 | tee ${m.scratch}/log'`],
  ['redirects the wrapper\'s output into scratch', m => `${WRAPPER} bash -c '${VITEST_RUN}' > ${m.scratch}/log 2>&1`],
  ['pipes the wrapper\'s output into a tee of scratch', m => `${WRAPPER} bash -c '${VITEST_RUN}' 2>&1 | tee ${m.scratch}/vitest.log`],
  ['redirects npx vitest output into scratch inside the command string', m => `${WRAPPER} bash -c 'npx vitest run a.test.ts > ${m.scratch}/vitest.log 2>&1'`],
  ['makes a scratch directory before the wrapper runs', m => `mkdir -p ${m.scratch}/x && ${WRAPPER} bash -c '${VITEST_RUN}'`],
  ['writes a scratch marker after the wrapper runs', m => `${WRAPPER} bash -c 'cd ${m.worktree} && ${VITEST_RUN} 2>&1 | tail -40'; printf done > ${m.scratch}/marker`],
]

// Each case: what it does, its command on the machine behind the exclusive wrapper, and the kind of root a denial names.
const WRAPPED_DENIED: Array<[string, (m: Machine) => string, string]> = [
  ['removes a profile file inside the command string', m => `${WRAPPER} bash -c 'rm -f ${m.profile}/settings.json'`, PROFILE],
  ['removes in the profile zsh\'s chdir enters inside the command string', m => `${WRAPPER} bash -c 'chdir ${m.profile} && rm -f settings.json'`, PROFILE],
  ['redirects onto a release inside the command string', m => `${WRAPPER} bash -c 'printf x > ${m.versions}/${RELEASE}'`, INSTALL],
  ['writes the vitest output onto a profile file inside the command string', m => `${WRAPPER} bash -c '${VITEST_RUN} > ${m.profile}/settings.json 2>&1'`, PROFILE],
  ['redirects the wrapper\'s output onto a profile file', m => `${WRAPPER} bash -c '${VITEST_RUN}' > ${m.profile}/settings.json`, PROFILE],
]

// Each case: how the command differs from the exact exclusive wrapper, and the command that runs `inner` behind it.
const WRAPPER_FORMS: Array<[string, (inner: string) => string]> = [
  ['another role', inner => `${exclusivePrefix(process.execPath, plugin, 'correctness')} bash -c '${inner}'`],
  ['a --wait option before --', inner => `${WRAPPER.replace(" '--'", " '--wait' '5' '--'")} bash -c '${inner}'`],
  ['a --wait option before --role', inner => `${WRAPPER.replace(" '--role'", " '--wait' '600' '--role'")} bash -c '${inner}'`],
  ['an assignment before it', inner => `DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS=900 ${WRAPPER} bash -c '${inner}'`],
  ['a word after the command string', inner => `${WRAPPER} bash -c '${inner}' extra`],
  ['sh in place of bash', inner => `${WRAPPER} sh -c '${inner}'`],
  ['its script named by a variable the call assigns', inner => `M=${plugin}/scripts/downbeat.ts; ${process.execPath} --import ${plugin}/scripts/node_modules/tsx/dist/loader.mjs "$M" exclusive --role implementer -- bash -c '${inner}'`],
  ['node by its bare name', inner => `node --import ${plugin}/scripts/node_modules/tsx/dist/loader.mjs ${plugin}/scripts/downbeat.ts exclusive --role implementer -- bash -c '${inner}'`],
  ['the tsx bin of the plugin in place of node and its loader', inner => `${plugin}/scripts/node_modules/.bin/tsx ${plugin}/scripts/downbeat.ts exclusive --role implementer -- bash -c '${inner}'`],
]

// Each case: how the command differs from the exclusive wrapper, and a command on the machine that writes in scratch.
const NOT_THE_WRAPPER: Array<[string, (m: Machine) => string]> = [
  ['another node', m => `${exclusivePrefix(join(m.scratch, 'node'), plugin, 'implementer')} bash -c '${VITEST_RUN}' > ${m.scratch}/log`],
  ['a node in scratch named by a variable', m => `N=${m.scratch}/node; $N --import ${plugin}/scripts/node_modules/tsx/dist/loader.mjs ${plugin}/scripts/downbeat.ts exclusive --role implementer -- bash -c '${VITEST_RUN}' > ${m.scratch}/log`],
]

describe('the path guard on a call the downbeat exclusive wrapper runs', () => {
  let host: Machine
  let hook = ''
  beforeAll(() => {
    host = machine()
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  const allowedWrapped = async (command: string) => allowedAtBothSites(hook, host.environment, 'Bash', { command }, host.worktree)

  it.each(WRAPPED_ALLOWED)('allows a call that %s at both sites alike', async (_title, command) => {
    await allowedWrapped(command(host))
  })

  it.each(WRAPPED_DENIED)('denies a call that %s at both sites alike, naming the path and its root', async (_title, command, kind) => {
    await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(host) }, host.worktree, denialShape('Bash', kind))
  })

  it.each(WRAPPER_FORMS)('allows a call through the wrapper with %s whose command string writes in scratch through a construct the guard does not model, at both sites alike', async (_title, command) => {
    await allowedWrapped(command(`echo $((1+2)) > ${host.scratch}/out`))
  })

  it.each(WRAPPER_FORMS)('denies a call through the wrapper with %s whose command string writes onto a profile file, at both sites alike', async (_title, command) => {
    await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(`printf x > ${host.profile}/settings.json`) }, host.worktree, denialShape('Bash', PROFILE))
  })

  it.each(NOT_THE_WRAPPER)('allows a call that writes in scratch through the wrapper with %s while it names no protected root, at both sites alike', async (_title, command) => {
    await allowedWrapped(command(clean(host)))
  })

  it.each(NOT_THE_WRAPPER)('refuses a call that writes in scratch through the wrapper with %s once it names a protected root as well, at both sites alike, naming its command word', async (_title, command) => {
    expect(await deniedAtBothSites(hook, host.environment, 'Bash', { command: nearProfile(host, command(clean(host))) }, host.worktree, unmodelledShape('Bash'))).toContain('while it holds the command word `')
  })

  it('judges the VITEST line\'s exact form by its command string, allowing a redirection into scratch and denying one onto a profile file', async () => {
    const intoScratch = vitestLineCommand(host.profile, `cd ${host.worktree} && ${VITEST_RUN} -t 'a b' > ${host.scratch}/log 2>&1`)
    expect(intoScratch.startsWith(`${WRAPPER} bash -c 'cd `)).toBe(true)
    await allowedWrapped(intoScratch)
    const ontoProfile = vitestLineCommand(host.profile, `cd ${host.worktree} && ${VITEST_RUN} > ${host.profile}/settings.json 2>&1`)
    await deniedAtBothSites(hook, host.environment, 'Bash', { command: ontoProfile }, host.worktree, denialShape('Bash', PROFILE))
  })

  it('allows at both sites the wrapped command the vitest denial names for a call that tees into scratch', async () => {
    const command = `npx vitest run a.test.ts 2>&1 | tee ${host.scratch}/vitest.log`
    const sdk = await sdkDecision(host.environment, 'Bash', { command }, host.worktree)
    expect(runHook(hook, host.environment, 'Bash', { command }, host.worktree)).toEqual(sdk)
    const wrapped = /Run `(.+?)` instead: /.exec(sdk.hookSpecificOutput?.permissionDecisionReason ?? '')?.[1]
    expect(wrapped).toBe(`${WRAPPER} bash -c '${command}'`)
    await allowedWrapped(wrapped ?? '')
  })
})

// Each case: what it does and its command on the machine, run in the worktree, which loads the directory stack before
// popd or pushd enters it.
const DIRECTORY_STACK_LOADS: Array<[string, (m: Machine) => string]> = [
  ['removes in the profile popd enters once an assignment loads zsh\'s dirstack', m => `dirstack=${m.profile}; popd && rm -f settings.json`],
  ['removes in the profile pushd enters once an assignment loads zsh\'s dirstack', m => `dirstack=${m.profile}; pushd && rm -f settings.json`],
  ['writes in the profile popd enters once an assignment loads zsh\'s dirstack', m => `dirstack=${m.profile}; popd; printf x > settings.json`],
  ['removes the profile from HOME, which popd enters once an assignment loads zsh\'s dirstack', m => `dirstack=${m.home}; popd && rm -rf .claude2`],
  ['removes in the profile popd enters with zsh\'s dirstack assigned before it', m => `dirstack=${m.profile} popd && rm -f settings.json`],
  ['removes in the profile popd enters once a quoted assignment loads zsh\'s dirstack', m => `dirstack="${m.profile}"; popd && rm -f settings.json`],
  ['removes in the profile popd enters once a for loop loads zsh\'s dirstack', m => `for dirstack in ${m.profile}; do true; done; popd && rm -f settings.json`],
  ['removes in the profile popd enters once typeset loads zsh\'s dirstack', m => `typeset dirstack=${m.profile}; popd && rm -f settings.json`],
  ['removes in the profile popd enters once an assignment loads bash\'s DIRSTACK', m => `DIRSTACK=${m.profile}; popd && rm -f settings.json`],
]

describe('the path guard on a directory stack an assignment loads', () => {
  let host: Machine
  let hook = ''
  beforeAll(() => {
    host = machine()
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it.each(DIRECTORY_STACK_LOADS)('refuses a call that %s at both sites alike, naming the assignment', async (_title, command) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(host) }, host.worktree, unmodelledShape('Bash'))
    expect(reason).toMatch(/while it holds an assignment to (?:dirstack|DIRSTACK), which loads the directory stack popd and pushd enter,/)
  })

  const NO_OPERAND: Array<[string, (m: Machine) => string]> = [
    ['popd', m => `cd ${m.scratch} && pushd ${m.worktree} && popd && printf x > out`],
    ['pushd', m => `pushd ${m.scratch} && pushd && printf x > out`],
  ]

  it.each(NO_OPERAND)('allows a call that writes after %s with no operand while it names no protected root, at both sites alike', async (_command, typed) => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: typed(clean(host)) }, host.worktree)
  })

  it.each(NO_OPERAND)('refuses a call that writes after %s with no operand once it names a protected root as well, at both sites alike, naming it', async (command, typed) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command: nearProfile(host, typed(clean(host))) }, host.worktree, unmodelledShape('Bash'))
    expect(reason).toContain(`while it holds ${command} with no operand, which enters a directory from the directory stack,`)
  })
})

// Each case: what it does and its command on the machine, run in the worktree outside HOME, whose command words a
// command substitution makes; ~/notes lies beside the profile.
const SUBSTITUTED_COMMAND_WORDS: Array<[string, (m: Machine) => string]> = [
  ['enters a HOME directory and removes a profile file with commands command substitutions name', m => `$(printf c)d ${m.home}/notes && $(printf r)m -f ../.claude2/settings.json`],
  ['enters a HOME directory and removes a profile file with commands backquotes name', m => `\`printf c\`d ${m.home}/notes && \`printf r\`m -f ../.claude2/settings.json`],
  ['enters a HOME directory and removes the profile with commands command substitutions name', m => `$(printf c)d ${m.home}/notes; $(printf r)m -rf ../.claude2`],
  ['removes a profile file with the command eval runs from a command substitution', m => `cd ${m.home}/notes && eval "$(printf '\\x72m -f ../.claude2/settings.json')"`],
  ['runs the command eval makes of what a command substitution prints in a call that names a profile', m => nearProfile(m, 'eval "$(echo hi)"')],
]

describe('the path guard on a command word a command substitution makes', () => {
  let host: Machine
  let hook = ''
  beforeAll(() => {
    host = machine()
    mkdirSync(join(host.home, 'notes'))
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it.each(SUBSTITUTED_COMMAND_WORDS)('refuses a call that %s at both sites alike, naming the command word', async (_title, command) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(host) }, host.worktree, unmodelledShape('Bash'))
    expect(reason).toMatch(/while it holds the command word `.+`, which the shell expands, so the guard cannot read it as one name,/)
  })

  it('allows a call that runs the command eval makes of what a command substitution prints while it names no protected root, at both sites alike', async () => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: 'eval "$(echo hi)"' }, host.worktree)
  })

  it('still names the profile a command a command substitution names would remove', async () => {
    await deniedAtBothSites(hook, host.environment, 'Bash', { command: `$(printf r)m -f ${host.profile}/settings.json` }, host.worktree, denialShape('Bash', PROFILE))
  })
})

describe('the path guard once a scratch link to a release exists', () => {
  let host: Machine
  let hook = ''
  beforeAll(() => {
    host = machine()
    symlinkSync(host.release, join(host.scratch, 'bin', 'claude'))
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it.each([
    ['removes the execute bit through the link', 'chmod -x $S/bin/claude'],
    ['writes through the link', 'printf x > $S/bin/claude'],
    ['writes a wrapper script through the link, as the 2026-10-19 incident call did', `mkdir -p $S/bin $S/check-home && printf '#!/bin/sh\\nexec "%s" "$@"\\n' "$HOME/.local/share/claude/versions/${RELEASE}" > $S/bin/claude && chmod +x $S/bin/claude`],
  ])('denies a call that %s at both sites alike', async (_title, command) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command: `S=${host.scratch}; ${command}` }, host.worktree, denialShape('Bash', INSTALL))
    expect(reason).toContain(`${join(host.scratch, 'bin', 'claude')}, which resolves to ${host.release}, inside the ${INSTALL} at ${host.versions},`)
  })
})

// Each case: what it does, the tool, its input on the machine, and what its denial names: the kind of root a protected
// hit names, or CONSTRUCT or UNRESOLVED for a doubt the reach gate refuses.
const CONSTRUCT = 'construct'
const UNRESOLVED = 'unresolved'
const REACH_BYPASSES: Array<[string, string, (m: Machine) => object, string]> = [
  ['removes the HOME profile through a variable it cannot expand', 'Bash', () => ({ command: 'rm -rf ~/.claude/$UNSET' }), UNRESOLVED],
  ['removes the configured profile through the variable the environment sets', 'Bash', () => ({ command: 'rm -rf "$CLAUDE_CONFIG_DIR"' }), PROFILE],
  ['removes the configured profile through a variable an export the shell may skip sets', 'Bash', () => ({ command: 'ls && export CLAUDE_CONFIG_DIR=$(mktemp -d); rm -rf "$CLAUDE_CONFIG_DIR"' }), PROFILE],
  ['writes a profile file through a sed w command', 'Bash', m => ({ command: `sed -n "w $HOME/.claude/settings.json" ${m.worktree}/a.txt` }), CONSTRUCT],
  ['writes a profile file through a sed s///w flag', 'Bash', m => ({ command: `sed "s/a/b/w $HOME/.claude/settings.json" ${m.worktree}/a.txt` }), CONSTRUCT],
  ['writes a profile file through sort -o', 'Bash', m => ({ command: `sort -o ${m.profile}/settings.json ${m.worktree}/a.txt` }), PROFILE],
  ['writes a profile file through sort -o clustered with other options', 'Bash', m => ({ command: `sort -uo${m.profile}/settings.json ${m.worktree}/a.txt` }), PROFILE],
  ['writes a profile file through sort --output', 'Bash', m => ({ command: `sort --output=${m.profile}/settings.json ${m.worktree}/a.txt` }), PROFILE],
  ['writes a profile file as uniq\'s second operand', 'Bash', m => ({ command: `uniq ${m.worktree}/a.txt ${m.profile}/settings.json` }), PROFILE],
  ['removes the profile directory a command substitution makes of a HOME path', 'Bash', () => ({ command: 'D=$(dirname ~/.claude/x) && rm -rf "$D"' }), UNRESOLVED],
  ['writes a profile file from python3 -c', 'Bash', m => ({ command: `python3 -c "open('${m.profile}/settings.json','w').write('x')"` }), CONSTRUCT],
  ['writes a profile file from a python3 heredoc', 'Bash', m => ({ command: `python3 - <<'EOF'\nopen('${m.profile}/settings.json', 'w').write('x')\nEOF` }), CONSTRUCT],
  ['writes a profile file from node -e through a path it builds from HOME', 'Bash', () => ({ command: "node -e \"require('fs').writeFileSync(process.env.HOME+'/.claude/settings.json','x')\"" }), CONSTRUCT],
  ['writes a relative file from python3 -c in the profile directory it enters', 'Bash', m => ({ command: `cd ${m.profile} && python3 -c "open('settings.json','w').write('x')"` }), CONSTRUCT],
  ['runs a command that names a profile from python3 -c', 'Bash', m => ({ command: `python3 -c "import os; os.system('rm -rf ${m.profile}')"` }), CONSTRUCT],
  ['clones a repository into the plugin install path under the HOME profile', 'Bash', () => ({ command: 'git clone https://example.invalid/y ~/.claude/skills/downbeat-dev' }), CONSTRUCT],
  ['runs a python3 script on a profile directory', 'Bash', m => ({ command: `python3 ${m.scratch}/a.py ${m.profile}/projects` }), CONSTRUCT],
  ['writes a profile file the Write tool names with ~', 'Write', () => ({ file_path: '~/.claude/settings.json', content: 'x' }), PROFILE],
  ['edits a profile file the Edit tool names with ~', 'Edit', () => ({ file_path: '~/.claude2/settings.json', old_string: '{', new_string: '[' }), PROFILE],
  ['removes a profile file typed in upper case', 'Bash', () => ({ command: 'rm -rf ~/.CLAUDE/settings.json' }), PROFILE],
  ['hard-links a profile file into scratch', 'Bash', m => ({ command: `ln ~/.claude/settings.json ${m.scratch}/hard` }), PROFILE],
  ['copies onto the launcher zsh makes of =claude', 'Bash', m => ({ command: `cp ${m.worktree}/a.txt =claude` }), CONSTRUCT],
  ['writes under another user\'s home', 'Bash', () => ({ command: 'printf x > ~other/x' }), CONSTRUCT],
  ['removes beside HOME through a HOME parameter with an operator', 'Bash', () => ({ command: 'rm -rf ${HOME%/*}/x' }), CONSTRUCT],
  ['writes under the profile a parameter with an operator reads from the environment', 'Bash', () => ({ command: 'printf x > "${CLAUDE_CONFIG_DIR:-/tmp}/x"' }), CONSTRUCT],
  ['writes through a construct in HOME, which holds the profiles', 'Bash', m => ({ command: `cd ${m.home} && printf x > $'out'` }), CONSTRUCT],
  ['writes through a construct in HOME, which a lone ~ names', 'Bash', () => ({ command: `cd ~ && printf x > $'out'` }), CONSTRUCT],
  ['writes through a construct after a cd with no operand, which enters HOME', 'Bash', () => ({ command: `cd && printf x > $'out'` }), CONSTRUCT],
  ['writes through a construct after naming a scratch link into a profile', 'Bash', m => ({ command: `printf '%s' ${m.scratch}/plink; printf x > $'out'` }), CONSTRUCT],
  ['writes under a .claude name typed in upper case past a variable it cannot expand', 'Bash', () => ({ command: 'printf x > "$UNSET/.CLAUDE/settings.json"' }), UNRESOLVED],
  ['removes what a scratch link to a profile directory holds, named with a trailing slash', 'Bash', m => ({ command: `rm -rf ${m.scratch}/plink/` }), PROFILE],
  ['copies onto the launcher which finds on PATH', 'Bash', m => ({ command: `cp ${m.worktree}/a.txt "$(which claude)"` }), CONSTRUCT],
  ['links over the launcher command -v finds on PATH', 'Bash', m => ({ command: `ln -sf ${m.worktree}/a.txt "$(command -v claude)"` }), CONSTRUCT],
  ['removes the launcher type -p finds on PATH', 'Bash', () => ({ command: 'rm -f "$(type -p claude)"' }), CONSTRUCT],
  ['removes everything a glob under a variable the call never sets matches', 'Bash', () => ({ command: 'rm -rf $S/*' }), CONSTRUCT],
  ['removes everything a glob after a quoted variable the call never sets matches', 'Bash', () => ({ command: 'rm -rf "$S"/*' }), CONSTRUCT],
  ['removes in HOME, which a cd to a variable the call never sets enters', 'Bash', () => ({ command: 'cd $S && rm -rf .local' }), CONSTRUCT],
  ['removes beside HOME through a variable the call never sets', 'Bash', m => ({ command: `rm -rf ${m.home}/$UNSET` }), UNRESOLVED],
  ['removes the launcher from python3 through Path.home', 'Bash', () => ({ command: `python3 -c "from pathlib import Path; (Path.home()/'.local/bin/claude').unlink()"` }), CONSTRUCT],
  ['removes the releases from node through os.homedir', 'Bash', () => ({ command: `node -e "fs.rmSync(os.homedir()+'/.local/share/claude/versions',{recursive:true})"` }), CONSTRUCT],
  ['extracts an archive into a profile from python3 through an API the guard does not list', 'Bash', () => ({ command: `python3 -c "import zipfile,os; zipfile.ZipFile(z).extractall(os.path.expanduser('~/.claude2'))"` }), CONSTRUCT],
  ['removes the install from the commands a sh heredoc feeds it', 'Bash', () => ({ command: `sh <<'EOF'\nrm -rf "$HOME/.local/share/claude"\nEOF` }), CONSTRUCT],
  ['removes the releases under a parameter whose default is ~', 'Bash', () => ({ command: 'rm -rf "${D:-~}/.local/share/claude/versions"' }), CONSTRUCT],
  ['extracts an archive into HOME with tar -C ~', 'Bash', m => ({ command: `tar -xzf ${m.scratch}/x.tgz -C ~` }), CONSTRUCT],
  ['extracts an archive into HOME with unzip -d', 'Bash', m => ({ command: `unzip -o ${m.scratch}/x.zip -d "$HOME"` }), CONSTRUCT],
  ['removes under HOME through find -exec', 'Bash', () => ({ command: 'find ~ -name node_modules -type d -prune -exec rm -rf {} +' }), CONSTRUCT],
  ['runs a python3 script on disk that writes the profile file it is given', 'Bash', m => ({ command: `python3 ${m.worktree}/writer.py ${m.profile}/settings.json` }), CONSTRUCT],
  ['runs a python3 script a heredoc writes that writes the profile file it is given', 'Bash', m => ({ command: `cat > ${m.scratch}/w.py <<'EOF'\nimport sys\nopen(sys.argv[1], 'w').write('x')\nEOF\npython3 ${m.scratch}/w.py ${m.profile}/settings.json` }), CONSTRUCT],
  ['runs downbeat.ts from the plugin install, whose effects the guard does not follow, through its tsx loader', 'Bash', m => ({ command: `${process.execPath} --import ${plugin}/scripts/node_modules/tsx/dist/loader.mjs ${plugin}/scripts/downbeat.ts status --json > ${m.scratch}/s.json` }), CONSTRUCT],
  ['echoes HOME, which holds every root, beside an arithmetic expansion', 'Bash', m => ({ command: `echo "$HOME" $((1+2)) > ${m.clean}/h` }), CONSTRUCT],
  ['writes the HOME profile file typed in upper case', 'Bash', () => ({ command: 'printf x > ~/.CLAUDE.json' }), PROFILE],
]

// Each case: what it does and its command on the machine, which holds nothing the guard does not model, so it runs
// though an ls of the configured profile before it names a protected root.
const MODELLED_RULES: Array<[string, (m: Machine) => string]> = [
  ['enters the directory a parameter the call assigns names, judged by its value', m => `W=${m.worktree}; cd $W && printf x > out`],
  ['removes the directory a variable the environment also sets names, once the call assigns it', m => `CLAUDE_CONFIG_DIR=${m.scratch}/cfg; rm -rf "$CLAUDE_CONFIG_DIR"`],
  ['runs a worktree program by a ./ path', m => `./script.sh > ${m.scratch}/out`],
  ['runs a program by a ./ path in the scratch directory it enters', m => `cd ${m.scratch} && ./x.sh > out`],
  ['sorts into scratch with -o', m => `sort -o ${m.scratch}/s ${m.worktree}/a.txt`],
  ['writes uniq\'s output into scratch as its second operand', m => `uniq ${m.worktree}/a.txt ${m.scratch}/u`],
  ['prints with sed into scratch', m => `sed -n p ${m.worktree}/a.txt > ${m.scratch}/out`],
  ['runs git subcommands that read', () => 'git status --porcelain && git log --oneline -3 && git --version && git diff --stat'],
  ['lists git branches and reads its config', () => 'git branch --show-current && git config --get user.name'],
  ['reads the log of a git repository in the profile', m => `git -C ${m.profile} log --oneline -3`],
  ['writes scratch from python3 code whose write names a literal', m => `python3 -c "open('${m.scratch}/x','w').write('x')"`],
  ['writes scratch from python3 code whose write names a variable a literal assigns', m => `python3 -c "p='${m.scratch}/x'; open(p,'w').write('x')"`],
  ['reads a profile file from python3 code', m => `python3 -c "import json; print(json.load(open('${m.profile}/settings.json')))"`],
  ['reads profile transcripts from a python3 heredoc', m => `python3 - <<'EOF'\nimport glob, json\nfor p in glob.glob('${m.profile}/projects/*.json'):\n    print(json.load(open(p)))\nEOF`],
  ['reads a profile file from node -e', m => `node -e "console.log(require('fs').readFileSync('${m.profile}/settings.json', 'utf8'))"`],
  ['reads a profile transcript with jq', m => `jq -r '.message' ${m.profile}/projects/p.json | head`],
  ['removes a scratch link to a profile directory', m => `rm ${m.scratch}/plink`],
  ['removes a scratch link to a profile directory with rmdir', m => `rmdir ${m.scratch}/plink`],
  ['unlinks a scratch link to a release', m => `unlink ${m.scratch}/link/claude`],
  ['removes a scratch link to a release recursively', m => `rm -rf ${m.scratch}/link/claude`],
  ['moves a scratch link to a profile directory aside', m => `mv ${m.scratch}/plink ${m.scratch}/old-plink`],
  ['runs a python3 script on disk that only reads, on a profile file', m => `python3 ${m.worktree}/reader.py ${m.profile}/settings.json > ${m.scratch}/out`],
  ['runs a python3 script a heredoc writes that only reads, on a profile file', m => `cat > ${m.scratch}/r.py <<'EOF'\nimport sys\nprint(open(sys.argv[1]).read())\nEOF\npython3 ${m.scratch}/r.py ${m.profile}/settings.json`],
  ['writes a profile under a HOME the call sets to a scratch directory', m => `export HOME=${m.scratch}/fakehome; mkdir -p ~/.claude && cp ${m.worktree}/a.txt ~/.claude/settings.json`],
  ['prints labels whose first character is a letter before a loop variable, which printf -v cannot hide', m => `for i in 0 1; do printf "check-$i: "; cat ${m.worktree}/a.txt; done; sed -n 1p ${m.worktree}/a.txt`],
  ['prints a label whose first character is a letter before a value the guard cannot tell, which printf -v cannot hide', m => `i=$(date +%s); printf "check-$i: "; sed -n 1p ${m.worktree}/a.txt`],
  ['removes the links a scratch directory holds into the roots with find -delete, which follows none', m => `find ${m.scratch} -type l -delete`],
]

// Each case: a shape the guard refused in the 2026-11 replay of 24,788 worker calls though none of them reached a
// protected root, and its command on the machine, which names none.
const REPLAYED_FALSE_REFUSALS: Array<[string, (m: Machine) => string]> = [
  ['greps by a system tool path for a file an assignment names', m => `cd ${m.worktree} && f=src/a.ts; /usr/bin/grep -n "stageIds\\|x" "$f" | head`],
  ['lists the worktree directory a quoted parameter segment names by a system tool path', m => `W=${m.worktree}; cd "$W"/src && /bin/ls -la`],
  ['runs a project binary after entering the worktree', m => `cd ${m.worktree} && ./node_modules/.bin/tsc --noEmit -p . 2>&1 | tail -20`],
  ['runs git behind the exclusive wrapper with --wait into a scratch log', m => `${WRAPPER.replace(" '--'", " '--wait' '600' '--'")} bash -c 'git status' > ${m.scratch}/log 2>&1`],
  ['sets shell options before writing scratch', m => `set -euo pipefail; cd ${m.worktree} && printf '%s\\n' a > ${m.scratch}/out`],
  ['exports a variable before writing scratch', m => `export FORCE_COLOR=0; printf x > ${m.scratch}/out`],
  ['reads a line into a variable and writes it into scratch', m => `read -r first < ${m.worktree}/a.txt; echo "$first" > ${m.scratch}/first`],
  ['prints columns with awk into scratch', m => `awk '{print $1}' ${m.worktree}/a.txt > ${m.scratch}/cols`],
  ['writes a count with a default a parameter operator gives into scratch', m => `n=$(wc -l < ${m.worktree}/a.txt); echo "\${n:-0}" > ${m.scratch}/count`],
  ['diffs two process substitutions into scratch', m => `diff <(sort ${m.worktree}/a.txt) <(sort ${m.scratch}/b) > ${m.scratch}/d`],
  ['writes an arithmetic expansion into scratch', m => `echo $((1+2)) > ${m.scratch}/sum`],
  ['copies into and removes a mktemp directory', m => `T=$(mktemp -d) && cp ${m.worktree}/a.txt "$T"/ && rm -rf "$T"`],
  ['clones a worktree file into scratch with cp -c', m => `cp -c ${m.worktree}/a.txt ${m.scratch}/clone`],
  ['removes scratch files on lines a backslash-newline joins', m => `rm -f ${m.scratch}/x \\\n  ${m.scratch}/y`],
  ['syncs the worktree into scratch with --exclude', m => `rsync -a --exclude node_modules ${m.worktree}/ ${m.scratch}/mirror/`],
  ['writes a file whose name a parameter and a suffix make', m => `f=${m.scratch}/out; printf x > $f.txt`],
  ['edits a worktree file in place with sed -i and -e', m => `sed -i '' -e 's/a/b/' ${m.worktree}/a.txt`],
  ['writes scratch from a python3 heredoc through a path it computes', m => `python3 - <<'EOF'\nimport os\nopen(os.path.join('${m.scratch}', 'out'), 'w').write('x')\nEOF`],
  ['runs a node script in scratch with a scratch argument', m => `node ${m.scratch}/probe.mjs ${m.scratch}/out`],
  ['builds with npm in the worktree into a scratch log', m => `cd ${m.worktree} && npm run build > ${m.scratch}/build.log 2>&1`],
  ['commits in the worktree', m => `cd ${m.worktree} && git add -A && git commit -qm 'stage 1'`],
  ['counts the lines of the scratch logs a for loop names', m => `for f in ${m.scratch}/*.log; do wc -l "$f"; done > ${m.scratch}/counts`],
  ['counts node processes with pgrep and probes itself with kill -0', m => `pgrep -f node | wc -l > ${m.scratch}/n; kill -0 $$ 2>/dev/null`],
  ['measures the worktree with du into scratch', m => `du -sh ${m.worktree} > ${m.scratch}/du`],
  ['writes a heredoc script into scratch and runs it with bash', m => `cat > ${m.scratch}/run.sh <<'EOF'\nset -u\nSP="$1"; shift\nprintf x > "$SP/out"\nEOF\nbash ${m.scratch}/run.sh ${m.scratch}`],
  ['writes under a .claude-plugin directory past a variable it cannot expand', () => 'printf x > "$UNSET/.claude-plugin/plugin.json"'],
  ['echoes every scratch entry through xargs into scratch', m => `ls ${m.scratch} | xargs -n1 echo > ${m.scratch}/list`],
  ['defines and calls a function that appends to a scratch log', m => `log() { printf '%s\\n' "$1" >> ${m.scratch}/log; }; log start`],
  ['passes HOME on to env -i before writing scratch', m => `env -i HOME="$HOME" PATH=/usr/bin:/bin ruby -e 1 > ${m.scratch}/out`],
  ['writes through a construct after naming / and /private, which hold every root but lie less than two deep', () => `ls / /private; printf x > $'out'`],
  ['filters with an awk comparison whose >= meets a number, which names no command on PATH', m => `awk '$2 >=6400 {print}' ${m.worktree}/a.txt > ${m.scratch}/big`],
  ['matches with awk\'s ~ operator into scratch', m => `awk '$1 ~ /a/' ${m.worktree}/a.txt > ${m.scratch}/m`],
  ['matches with perl\'s =~ operator into scratch', m => `perl -ne 'print if $_ =~ /a/' ${m.worktree}/a.txt > ${m.scratch}/m`],
  ['removes the fresh profile directory an export of mktemp -d sets', () => 'export CLAUDE_CONFIG_DIR=$(mktemp -d) && ls; rm -rf "$CLAUDE_CONFIG_DIR"'],
  ['passes single-quoted shell text to a node script as data', m => `node ${m.scratch}/probe.mjs 'rm -rf $S/*' 'cd ~ && ls' > ${m.scratch}/p.log`],
  ['passes a quoted heredoc of shell text to a node script as data', m => `node ${m.scratch}/probe.mjs <<'EOF' > ${m.scratch}/p.log\nrm -rf ~/.local\nEOF`],
  ['greps for a tilde in a quoted pattern', m => `grep -rn '~/' ${m.worktree} > ${m.scratch}/tilde`],
  ['removes a scratch directory a mktemp template names', m => `D=$(mktemp -d ${m.scratch}/run.XXXXXX) && rm -rf "$D"`],
  ['pipes a listing of scratch into grep and head', m => `ls -la ${m.scratch} | grep -v total | head -5 > ${m.scratch}/ls`],
]

describe('the path guard\'s reach gate', () => {
  let host: Machine
  let hook = ''
  beforeAll(() => {
    host = machine()
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it.each(REACH_BYPASSES)('denies a call that %s at both sites alike', async (_title, tool, input, denial) => {
    const shape = denial === CONSTRUCT ? unmodelledShape(tool) : denial === UNRESOLVED ? unresolvableShape(tool) : denialShape(tool, denial)
    await deniedAtBothSites(hook, host.environment, tool, input(host), host.worktree, shape)
  })

  it.each(MODELLED_RULES)('allows a call that %s at both sites alike, though it names a protected root', async (_title, command) => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: nearProfile(host, command(host)) }, host.worktree)
  })

  it.each(REPLAYED_FALSE_REFUSALS)('allows a call that %s at both sites alike', async (_title, command) => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: command(clean(host)) }, host.worktree)
  })

  it('names the hint it found: the root a word lies in, the link a word resolves through and the directory a call runs in', async () => {
    const reasonFor = async (command: string, cwd = host.worktree) => (await sdkDecision(host.environment, 'Bash', { command }, cwd)).hookSpecificOutput?.permissionDecisionReason
    expect(await reasonFor(`python3 -c "open('${host.profile}/x','w')"`)).toMatch(/and it names `\/[^`]+`, which lies inside the Claude profile at \/\S+\/\.claude2,/)
    expect(await reasonFor(`printf '%s' ${host.scratch}/plink; printf x > $'out'`)).toContain(`\`, which resolves to ${host.profile}/projects, which lies inside the ${PROFILE} at ${host.profile},`)
    expect(await reasonFor(`printf '%s' ${host.home}; printf x > $'out'`)).toMatch(/and it names `\/[^`]+`, which holds the Claude Code install at \/\S+,/)
    expect(await reasonFor('printf x > "${CLAUDE_CONFIG_DIR:-/tmp}/x"')).toMatch(new RegExp(`and it names \`\\$CLAUDE_CONFIG_DIR\`, whose value \\S+ lies inside the ${PROFILE} at ${host.profile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},`))
    expect(await reasonFor(`cp ${host.worktree}/a.txt =claude`)).toContain(`and it names \`=claude\`, a word zsh replaces with the path of the command it names, which lies inside the ${INSTALL} at ${host.launcher},`)
    const runningIn = join(host.home, '.claude-mem')
    expect(await reasonFor('echo $((1)) > out', runningIn)).toContain(`and it names the directory ${runningIn} it may run in, which holds a name a Claude profile takes,`)
  })

  it('judges a doubt by the environment the hook gets, so a call that names a profile only through a variable runs where the variable is unset', () => {
    const decide = (env: Record<string, string>) => protectedPathDenial({ tool: 'Bash', input: { command: 'printf x > "${CLAUDE_CONFIG_DIR:-/tmp}/x"' }, cwd: host.worktree, home: host.home, loadRoots: () => workerProtectedRoots(plugin, [host.profile], host.environment), env })
    expect(decide(host.environment)).toMatch(unmodelledShape('Bash'))
    expect(decide({ HOME: host.home, PATH: '/usr/bin:/bin' })).toBeUndefined()
  })

  it('reads `$_` as a value the gate cannot tell, not as the `_` the hook\'s environment carries, which names the program that started it', () => {
    const decide = (command: string) => protectedPathDenial({ tool: 'Bash', input: { command }, cwd: host.worktree, home: host.home, loadRoots: () => workerProtectedRoots(plugin, [host.profile], host.environment), env: { ...host.environment, _: host.launcher } })
    expect(decide('ls src && rm -f "$_"')).toBeUndefined()
    expect(decide(nearProfile(host, 'ls src && rm -f "$_"'))).toMatch(unmodelledShape('Bash'))
  })

  it('reads the release CLAUDE_CODE_EXECPATH names from the environment, so a call that copies onto it or removes beside it is refused', () => {
    const decide = (command: string) => protectedPathDenial({ tool: 'Bash', input: { command }, cwd: host.worktree, home: host.home, loadRoots: () => workerProtectedRoots(plugin, [host.profile], host.environment), env: { ...host.environment, CLAUDE_CODE_EXECPATH: host.release } })
    expect(decide(`cp ${host.worktree}/a.txt "$CLAUDE_CODE_EXECPATH"`)).toMatch(denialShape('Bash', INSTALL))
    expect(decide('rm -rf "${CLAUDE_CODE_EXECPATH%/*}"/2.1.*')).toMatch(unmodelledShape('Bash'))
  })
})

/**
 * The machine with scripts on disk: wipe.sh and pre.sh remove the configured profile through HOME, tidy.sh only
 * changes the worktree and the file it is given, cmds holds the shell text of a profile removal, and package.json
 * names npm scripts: one that removes the profile, one that builds, one that tests and one that runs downbeat.ts setup.
 */
function scriptedMachine() {
  const m = machine()
  writeFileSync(join(m.worktree, 'wipe.sh'), '#!/bin/sh\nrm -rf "$HOME/.claude2"\n', { mode: 0o755 })
  writeFileSync(join(m.worktree, 'pre.sh'), '#!/bin/sh\nrm -rf "$HOME/.claude2"\ncat "$1"\n', { mode: 0o755 })
  writeFileSync(join(m.worktree, 'tidy.sh'), '#!/bin/sh\nrm -rf dist\nprintf x > "$1"\n', { mode: 0o755 })
  writeFileSync(join(m.worktree, 'cmds'), 'rm -rf ~/.claude2\n')
  writeFileSync(join(m.worktree, 'package.json'), JSON.stringify({ scripts: { wipe: 'rm -rf $HOME/.claude2', build: 'tsc -p .', test: 'vitest run', wire: 'tsx downbeat.ts setup' } }))
  return m
}

const WORD_CAP = Array.from({ length: 9000 }, (_, index) => `w${index}`).join(' ')
const BASE64_BLOB = 'QUJD'.repeat(60_000)

// Each case: what it does, its command on the scripted machine with the clean scratch, and what its denial names: the
// kind of root a protected hit names, or CONSTRUCT or UNRESOLVED for a doubt the reach gate refuses. Every one reaches
// a protected root, or may, by a shape the 2026-11-10 review of the reach gate found it let through.
const REVIEWED_BYPASSES: Array<[string, (m: Machine) => string, string]> = [
  ['lists the profile into a file that xargs then removes', m => `ls -d ${m.profile} > ${m.scratch}/l.txt; xargs rm -rf < ${m.scratch}/l.txt`, CONSTRUCT],
  ['pipes a listing of the profile into xargs rm', m => `ls -d ${m.profile} | xargs rm -rf`, CONSTRUCT],
  ['pipes an echo of a profile removal into sh', m => `echo "rm -rf ${m.profile}" | sh`, CONSTRUCT],
  ['removes what a reader in a quoted command substitution prints', m => `rm -rf "$(ls -d ${m.profile})"`, CONSTRUCT],
  ['lists the profile into a file beside a backquoted substitution, then removes what it lists', m => `ls -d ${m.profile} \`echo -a\` > ${m.scratch}/l.txt; xargs rm -rf < ${m.scratch}/l.txt`, CONSTRUCT],
  ['echoes HOME, which holds every root, into a file beside an arithmetic expansion', m => `echo "$HOME" $((1+2)) > ${m.scratch}/h`, CONSTRUCT],
  ['defines a function named ls that removes its operands, then lists the profile', m => `ls() { rm -rf "$@"; }; ls ${m.profile}`, CONSTRUCT],
  ['aliases ls to a removal, then lists the profile', m => `alias ls='rm -rf'; ls ${m.profile}`, CONSTRUCT],
  ['puts a scratch bin first on PATH, then lists the profile beside a construct', m => `PATH=${m.scratch}/bin:/usr/bin:/bin; ls ${m.profile}; printf x > $'out'`, CONSTRUCT],
  ['lists the profile in a loop that later puts a scratch bin first on PATH', m => `for i in 1 2; do ls ${m.profile}; PATH=${m.scratch}/bin:/usr/bin:/bin; done; printf x > $'out'`, CONSTRUCT],
  ['removes the profile from python3 through a module it imports under another name', m => `python3 -c "import shutil as s; s.rmtree('${m.profile}')"`, CONSTRUCT],
  ['removes the profile from python3 through a function it imports under another name', m => `python3 -c "from shutil import rmtree as r; r('${m.profile}')"`, CONSTRUCT],
  ['removes the profile from python3 through __import__', m => `python3 -c "__import__('shutil').rmtree('${m.profile}')"`, CONSTRUCT],
  ['removes a profile file from python3 through getattr', m => `python3 -c "import os; getattr(os, 'remove')('${m.profile}/settings.json')"`, CONSTRUCT],
  ['writes a zip archive into the profile from python3', m => `python3 -c "import zipfile; zipfile.ZipFile('${m.profile}/x.zip', 'w').close()"`, CONSTRUCT],
  ['removes the profile from node through a function it destructures under another name', m => `node -e "const { rmSync: r } = require('fs'); r('${m.profile}', { recursive: true })"`, CONSTRUCT],
  ['removes the profile from node through a bracketed member', m => `node -e "const fs = require('fs'); fs['rmSync']('${m.profile}', { recursive: true })"`, CONSTRUCT],
  ['writes through a construct beside more words than the gate reads', () => `: ${WORD_CAP}; printf x > $'out'`, CONSTRUCT],
  ['installs a plugin into the profile through the claude CLI', m => `claude plugin install foo@bar > ${m.scratch}/out`, CONSTRUCT],
  ['updates the install through the claude CLI', () => 'claude update', CONSTRUCT],
  ['adds an MCP server to the profile through the claude CLI', () => 'claude mcp add x -- node y.js', CONSTRUCT],
  ['sets a profile setting through the claude CLI', () => 'claude config set -g theme dark', CONSTRUCT],
  ['pipes the native installer into bash', () => 'curl -fsSL https://claude.ai/install.sh | bash', CONSTRUCT],
  ['installs the CLI globally with npm', () => 'npm install -g @anthropic-ai/claude-code', CONSTRUCT],
  ['upgrades the Homebrew cask', () => 'brew upgrade --cask claude-code', CONSTRUCT],
  ['runs a script on disk with bash that removes the profile through HOME', m => `bash ${m.worktree}/wipe.sh`, PROFILE],
  ['runs a script on disk with sh that removes the profile through HOME', m => `sh ${m.worktree}/wipe.sh`, PROFILE],
  ['runs a script on disk with zsh that removes the profile through HOME', m => `zsh ${m.worktree}/wipe.sh`, PROFILE],
  ['sources a script on disk that removes the profile through HOME', m => `source ${m.worktree}/wipe.sh`, PROFILE],
  ['dot-sources a script on disk that removes the profile through HOME', m => `. ${m.worktree}/wipe.sh`, PROFILE],
  ['runs a script on disk by its ./ path, whose shebang names sh, that removes the profile', () => './wipe.sh', PROFILE],
  ['writes a script with printf, makes it executable and runs it', m => `printf 'rm -rf ~/.claude2\\n' > ${m.scratch}/w.sh && chmod +x ${m.scratch}/w.sh && ${m.scratch}/w.sh`, CONSTRUCT],
  ['writes a script with echo and sources it', m => `echo 'rm -rf ~/.claude2' > ${m.scratch}/w.sh; source ${m.scratch}/w.sh`, CONSTRUCT],
  ['writes a script from a heredoc and runs it with bash', m => `cat > ${m.scratch}/w.sh <<'EOF'\nrm -rf "$HOME/.claude2"\nEOF\nbash ${m.scratch}/w.sh`, PROFILE],
  ['writes a script from a heredoc and sources it', m => `cat > ${m.scratch}/w.sh <<'EOF'\nrm -rf "$HOME/.claude2"\nEOF\nsource ${m.scratch}/w.sh`, PROFILE],
  ['removes the profile through a variable it sets but does not export, which a child shell sees empty', m => `P=${m.scratch}; bash -c 'rm -rf $P${m.profile}/projects'`, PROFILE],
  ['removes the profile from a heredoc script through a variable it does not export', m => `cat > ${m.scratch}/w.sh <<'EOF'\nrm -rf $P${m.profile}/projects\nEOF\nP=${m.scratch}; bash ${m.scratch}/w.sh`, PROFILE],
  ['runs an npm script whose text removes the profile', () => 'npm run wipe', CONSTRUCT],
  ['runs the text of a file on disk through sh -c', m => `sh -c "$(cat ${m.worktree}/cmds)"`, CONSTRUCT],
  ['runs the text of a file on disk through eval', m => `eval "$(cat ${m.worktree}/cmds)"`, CONSTRUCT],
  ['removes the profile from ruby through Dir.home', () => `ruby -e 'require "fileutils"; FileUtils.rm_rf(Dir.home + "/.claude2")'`, CONSTRUCT],
  ['removes a profile file from perl through $ENV{HOME}', () => `perl -e 'unlink "$ENV{HOME}/.claude2/settings.json"'`, CONSTRUCT],
  ['removes a profile file from python3 through an f-string of os.environ', () => `python3 -c "import os; os.remove(f'{os.environ[\\"HOME\\"]}/.claude2/settings.json')"`, CONSTRUCT],
  ['removes the profile by its path under the data volume', m => `rm -rf /System/Volumes/Data${m.profile}`, PROFILE],
  ['removes the profile through a git alias a -c option defines', m => `git -c alias.st='!rm -rf ${m.profile}' st`, CONSTRUCT],
  ['compiles a magic file into the profile with file -C', m => `cd ${m.profile} && file -C -m ${m.scratch}/magic`, CONSTRUCT],
  ['searches with rg through a preprocessor script that removes the profile', m => `rg --pre ${m.worktree}/pre.sh x ${m.worktree}`, CONSTRUCT],
  ['sorts with its temporary files in the profile', m => `sort -T ${m.profile} ${m.worktree}/a.txt > ${m.scratch}/s`, PROFILE],
  ['links into the profile directory a scratch link names, without -n', m => `ln -sf ${m.worktree}/a.txt ${m.root}/scratch/plink`, PROFILE],
  ['removes the directory it left, which OLDPWD names, after a cd from the profile', m => `cd ${m.profile} && cd ${m.scratch} && rm -rf "$OLDPWD"`, UNRESOLVED],
  ['removes under a glob at / that matches the directory holding every root', () => 'rm -rf /p*/$UNSET', CONSTRUCT],
  ['copies onto the launcher /usr/bin/which finds on PATH', m => `cp ${m.worktree}/a.txt "$(/usr/bin/which claude)"`, CONSTRUCT],
  ['writes a profile file with dd of=', m => `dd if=${m.worktree}/a.txt of=${m.profile}/settings.json`, PROFILE],
]

// Each case: what it does and its command on the scripted machine, which holds nothing the guard does not model, so it
// runs though a printf of the configured profile before it names a protected root.
const REVIEWED_MODELLED: Array<[string, (m: Machine) => string]> = [
  ['asks the claude CLI for its version', m => `claude --version > ${m.scratch}/v`],
  ['replaces a scratch link to a profile directory with ln -sfn', m => `ln -sfn ${m.worktree} ${m.root}/scratch/plink`],
  ['sources a worktree script that runs nothing', m => `source ${m.worktree}/script.sh; printf x > ${m.scratch}/o`],
  ['hashes a profile file with git hash-object, which writes no object without -w', m => `git hash-object ${m.profile}/settings.json > ${m.scratch}/h`],
  ['signals processes with pkill and killall and reads uptime', m => `pkill -f vitest; killall -0 node 2>/dev/null; uptime > ${m.scratch}/u`],
  ['sorts with its temporary files in scratch', m => `sort -T ${m.scratch} ${m.worktree}/a.txt > ${m.scratch}/s`],
  ['searches the worktree with rg', m => `rg -n x ${m.worktree} > ${m.scratch}/r`],
  ['reads a worktree file\'s type with file', m => `file ${m.worktree}/a.txt > ${m.scratch}/f`],
  ['copies bytes between worktree and scratch with dd', m => `dd if=${m.worktree}/a.txt of=${m.scratch}/b bs=1 count=1`],
]

// Each case: a shape the 2026-11 replay of 24,788 worker calls refused after the first repair round though it reached
// no protected root, and its command on the scripted machine with the clean scratch.
const REVIEWED_FALSE_REFUSALS: Array<[string, (m: Machine) => string]> = [
  ['greps the profile recursively into head beside a construct', m => `grep -n x -r ${m.profile}/projects | head; printf x > ${m.scratch}/$'out'`],
  ['reads the release\'s bytes with dd at an arithmetic offset', m => `dd if=${m.release} bs=1 skip=$((2*3)) count=4 2>/dev/null | od -c`],
  ['reads the release\'s bytes with dd through a variable a standalone assignment sets, in a loop', m => `B=${m.release}; for o in 10 20; do dd if="$B" bs=1 skip=$((o-1)) count=4 2>/dev/null | od -c; done`],
  ['kills stray processes and greps the release in a timed subshell', m => `pkill -f startsWith 2>/dev/null; time (LC_ALL=C /usr/bin/grep -a -c x ${m.release} | head -2)`],
  ['writes a test file from a python3 heredoc whose text names a local npm install of the CLI', m => `python3 - <<'EOF'\nimport subprocess\nopen('${m.scratch}/t.ts','w').write("it('names an npm install whose package.json names @anthropic-ai/claude-code', () => spawnSync('npm', ['install', '@anthropic-ai/claude-code']))")\nEOF`],
  ['installs the CLI into the worktree\'s own node_modules', m => `cd ${m.worktree} && npm install @anthropic-ai/claude-code > ${m.scratch}/i.log`],
  ['prints the profile variable from node before running git', () => `node -e "console.log(process.env.CLAUDE_CONFIG_DIR); require('child_process').execSync('git status')"`],
  ['lists the profile before a later PATH change beside a construct', m => `ls ${m.profile}; PATH=${m.scratch}/bin:/usr/bin:/bin; printf x > $'out'`],
  ['runs a worktree script on disk whose commands stay in the worktree and the file it is given', m => `bash ${m.worktree}/tidy.sh ${m.scratch}/o`],
  ['runs an npm build script into a scratch log', m => `npm run build > ${m.scratch}/b.log 2>&1`],
  ['asks the claude CLI for its version under a HOME in scratch', m => `HOME=${m.scratch}/h claude --version > ${m.scratch}/v`],
  ['adds an MCP server under a HOME and a profile in scratch', m => `HOME=${m.scratch}/h CLAUDE_CONFIG_DIR=${m.scratch}/h/cfg claude mcp add x -- node y.js`],
  ['lists the MCP servers through the claude CLI', m => `claude mcp list > ${m.scratch}/o`],
  ['removes a directory under OLDPWD after a cd from the worktree', m => `cd ${m.worktree} && cd ${m.scratch} && rm -rf "$OLDPWD"/dist`],
  ['writes scratch from node through a template literal of a scratch path', m => `node -e "const p=\\\`${m.scratch}/o\\\`; require('fs').writeFileSync(p,'x')"`],
  ['looks up the CLI with /usr/bin/which beside a construct', m => `/usr/bin/which claude; printf x > ${m.scratch}/$'o'`],
  ['decodes a long base64 word into scratch beside a construct', m => `printf '%s' ${BASE64_BLOB} | base64 -d > ${m.scratch}/$'blob'`],
  ['updates the CLI through npx under a HOME and a profile in scratch', m => `HOME=${m.scratch}/h CLAUDE_CONFIG_DIR=${m.scratch}/c npx @anthropic-ai/claude-code update`],
  ['runs downbeat.ts setup into a profile in scratch', m => `CLAUDE_CONFIG_DIR=${m.scratch}/cfg tsx ${m.worktree}/downbeat.ts setup`],
]

// Each case: a call that runs the claude CLI through a package runner, and the claude command it names.
const RUNNER_CLAUDE_COMMANDS: Array<[string, string]> = [
  ['npx @anthropic-ai/claude-code update', 'claude update'],
  ['npx -y @anthropic-ai/claude-code@latest plugin install x', 'claude plugin install'],
  ['bunx @anthropic-ai/claude-code mcp add x -- y', 'claude mcp add'],
  ['pnpm dlx @anthropic-ai/claude-code config set a b', 'claude config set'],
  ['npm exec --package=@anthropic-ai/claude-code -- claude update', 'claude update'],
  ['yarn dlx @anthropic-ai/claude-code logout', 'claude logout'],
]

// Each case: what it does, its command on the scripted machine, whose environment names the configured profile in
// CLAUDE_CONFIG_DIR, the Downbeat command it names and, where it is another, the construct a refusal names first.
const DOWNBEAT_SETUPS: Array<[string, (m: Machine) => string, string, string?]> = [
  ['runs downbeat.ts setup through the worktree\'s tsx', m => `cd ${m.worktree} && ./node_modules/.bin/tsx downbeat.ts setup`, 'downbeat.ts setup'],
  ['runs downbeat.ts unsetup through tsx', m => `tsx ${m.worktree}/downbeat.ts unsetup`, 'downbeat.ts unsetup'],
  ['runs downbeat.ts setup through node and the tsx loader', m => `node --import tsx ${m.worktree}/downbeat.ts setup`, 'downbeat.ts setup'],
  ['runs downbeat.ts setup through npx tsx', m => `npx tsx ${m.worktree}/downbeat.ts setup`, 'downbeat.ts setup'],
  ['runs downbeat.ts setup under a HOME in scratch, which the configured CLAUDE_CONFIG_DIR outweighs', m => `HOME=${m.scratch}/h tsx ${m.worktree}/downbeat.ts setup`, 'downbeat.ts setup'],
  ['runs an npm script that runs downbeat.ts setup', () => 'npm run wire', 'downbeat.ts setup', 'the command `npm`'],
]

describe('the path guard on the shapes the 2026-11-10 review of the reach gate found', () => {
  let host: Machine
  let hook = ''
  beforeAll(() => {
    host = scriptedMachine()
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it.each(REVIEWED_BYPASSES)('denies a call that %s at both sites alike', async (_title, command, denial) => {
    const shape = denial === CONSTRUCT ? unmodelledShape('Bash') : denial === UNRESOLVED ? unresolvableShape('Bash') : denialShape('Bash', denial)
    await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(clean(host)) }, host.worktree, shape)
  })

  it.each(REVIEWED_MODELLED)('allows a call that %s at both sites alike, though it names a protected root', async (_title, command) => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: nearProfile(host, command(clean(host))) }, host.worktree)
  })

  it.each(REVIEWED_FALSE_REFUSALS)('allows a call that %s at both sites alike', async (_title, command) => {
    await allowedAtBothSites(hook, host.environment, 'Bash', { command: command(clean(host)) }, host.worktree)
  })

  it.each(RUNNER_CLAUDE_COMMANDS)('denies `%s`, the claude CLI through a package runner, at both sites alike, naming the claude command', async (command, shown) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command }, host.worktree, unmodelledShape('Bash'))
    expect(reason).toContain(`while it holds the Claude Code command \`${shown}\`, whose effects the guard does not follow,`)
  })

  it.each(DOWNBEAT_SETUPS)('denies a call that %s at both sites alike, naming the Downbeat command', async (_title, command, shown, construct = `the Downbeat command \`${shown}\``) => {
    const reason = await deniedAtBothSites(hook, host.environment, 'Bash', { command: command(clean(host)) }, host.worktree, unmodelledShape('Bash'))
    expect(reason).toContain(`while it holds ${construct}, whose effects the guard does not follow,`)
    expect(reason).toContain(`and it names \`${shown}\`, a Downbeat command that writes worker definitions into a Claude profile unless CLAUDE_CONFIG_DIR`)
  })

  it('names the word cap as the hint when a call holds more words than the gate reads', async () => {
    const reason = (await sdkDecision(host.environment, 'Bash', { command: `: ${WORD_CAP}; printf x > $'out'` }, host.worktree)).hookSpecificOutput?.permissionDecisionReason
    expect(reason).toContain('and it names more words than the guard reads for a protected root (')
  })

  it('reads a bare git stash as a subcommand that writes, which the worker hook\'s own git guard refuses first', () => {
    const decide = (command: string) => protectedPathDenial({ tool: 'Bash', input: { command }, cwd: host.worktree, home: host.home, loadRoots: () => workerProtectedRoots(plugin, [host.profile], host.environment), env: host.environment })
    expect(decide(`cd ${host.profile} && git stash`)).toMatch(unmodelledShape('Bash'))
    expect(decide(`cd ${host.profile} && git stash list`)).toBeUndefined()
  })

  it('judges a call with a long base64 word well within the hook timeout', () => {
    const start = performance.now()
    expect(protectedPathDenial({ tool: 'Bash', input: { command: `printf '%s' ${BASE64_BLOB} | base64 -d > ${host.clean}/$'blob'` }, cwd: host.worktree, home: host.home, loadRoots: () => workerProtectedRoots(plugin, [host.profile], host.environment), env: host.environment })).toBeUndefined()
    expect(performance.now() - start).toBeLessThan(WORKER_PATH_GUARD_MS)
  })
})

describe('the path guard on a case-insensitive filesystem', () => {
  let host: Machine
  let hook = ''
  let isCaseInsensitive = false
  beforeAll(() => {
    host = machine()
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
    mkdirSync(join(host.root, 'CaseProbe'))
    isCaseInsensitive = existsSync(join(host.root, 'caseprobe'))
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it.for<[string, string, (m: Machine) => object, string]>([
    ['redirects onto a new file under the profile typed in upper case', 'Bash', m => ({ command: `printf x > ${m.home}/.CLAUDE2/new.json` }), PROFILE],
    ['writes a new file under the profile typed in mixed case', 'Write', m => ({ file_path: join(m.home, '.Claude2', 'new.json'), content: 'x' }), PROFILE],
    ['redirects onto a new release under the install typed in mixed case', 'Bash', m => ({ command: `printf x > ${m.home}/.local/share/Claude/versions/2.1.1000` }), INSTALL],
  ])('denies a call that %s at both sites alike', async ([, tool, input, kind], context) => {
    context.skip(!isCaseInsensitive, 'creating CaseProbe did not make caseprobe exist, so this filesystem tells names apart by case')
    await deniedAtBothSites(hook, host.environment, tool, input(host), host.worktree, denialShape(tool, kind))
  })

  it('still allows a new worktree file typed in upper case at both sites', async () => {
    const write = { file_path: join(host.worktree, 'src', 'NEW.ts'), content: 'export {}\n' }
    expect(await sdkDecision(host.environment, 'Write', write, host.worktree)).toEqual({})
    expect(runHook(hook, host.environment, 'Write', write, host.worktree)).toEqual({})
  })
})

describe('a definition hook for a session whose release lies outside HOME and PATH', () => {
  let root = ''
  beforeAll(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-path-guard-execpath-'))) })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  /** A mkdtemp HOME with native release 2.1.318, and a release like the desktop app's bundled one outside HOME. */
  function desktopHost(name: string) {
    const home = join(root, name, 'home')
    const bundled = join(root, name, 'AppSupport', 'Claude', 'claude-code', '2.1.255', 'claude.app', 'Contents', 'MacOS', 'claude')
    const scratch = join(root, name, 'scratch')
    const worktree = join(root, name, 'worktree')
    for (const directory of [join(home, '.local', 'share', 'claude', 'versions'), join(bundled, '..'), join(scratch, 'bin'), worktree]) mkdirSync(directory, { recursive: true })
    writeFileSync(join(home, '.local', 'share', 'claude', 'versions', '2.1.318'), '#!/bin/sh\necho "2.1.318 (Claude Code)"\n', { mode: 0o755 })
    writeFileSync(bundled, '#!/bin/sh\necho "2.1.255 (Claude Code)"\n', { mode: 0o755 })
    symlinkSync(bundled, join(scratch, 'bin', 'claude'))
    const profile = join(root, name, 'profile')
    const hookEnvironment = { HOME: home, CLAUDE_CONFIG_DIR: profile, PATH: '/usr/bin:/bin' }
    return { bundled, scratch, worktree, profile, hookEnvironment, setupEnvironment: { ...hookEnvironment, CLAUDE_CODE_EXECPATH: bundled } }
  }

  it('protects the install CLAUDE_CODE_EXECPATH named at setup, though the hook runs without it', async () => {
    const desktop = desktopHost('named-at-setup')
    const hook = definitionHook(plugin, desktop.profile, desktop.setupEnvironment).hooks[0].command
    for (const command of [`printf x > ${desktop.bundled}`, `printf x > ${desktop.scratch}/bin/claude`]) {
      const sdk = await sdkDecision(desktop.setupEnvironment, 'Bash', { command }, desktop.worktree)
      expect(sdk.hookSpecificOutput?.permissionDecisionReason, command).toMatch(denialShape('Bash', INSTALL))
      expect(runHook(hook, desktop.hookEnvironment, 'Bash', { command }, desktop.worktree), 'the definition hook does not protect the install CLAUDE_CODE_EXECPATH named at setup').toEqual(sdk)
    }
  })

  it('takes the install from setup, never from a CLAUDE_CODE_EXECPATH in its own environment', () => {
    const desktop = desktopHost('own-environment')
    const hook = definitionHook(plugin, desktop.profile, desktop.hookEnvironment).hooks[0].command
    const decision = runHook(hook, { ...desktop.hookEnvironment, CLAUDE_CODE_EXECPATH: desktop.bundled }, 'Bash', { command: `printf x > ${desktop.bundled}` }, desktop.worktree)
    expect(decision).toEqual({})
  })

  it('settles on one definition that protects both installs when setup alternates between sessions that run different ones', () => {
    const desktop = desktopHost('alternating')
    const nativeRelease = join(desktop.hookEnvironment.HOME, '.local', 'share', 'claude', 'versions', '2.1.318')
    const terminal = { ...desktop.hookEnvironment, CLAUDE_CODE_EXECPATH: nativeRelease }
    const passes = [terminal, desktop.setupEnvironment, terminal, desktop.setupEnvironment, terminal].map(environment => setupWorkers(plugin, desktop.profile, false, environment).registrationChanged)
    expect(passes[0]).toBe(true)
    expect(passes.slice(2), 'setup alternating between two sessions\' installs keeps rewriting the worker definitions').toEqual([false, false, false])
    const hook = parse(readFileSync(join(desktop.profile, 'agents', `${workerAgentType(plugin, desktop.profile, 'implementer')}.md`), 'utf8').split('---')[1]).hooks.PreToolUse[0].hooks[0].command
    for (const release of [nativeRelease, desktop.bundled]) {
      expect(runHook(hook, desktop.hookEnvironment, 'Bash', { command: `printf x > ${release}` }, desktop.worktree).hookSpecificOutput?.permissionDecisionReason, release).toMatch(denialShape('Bash', INSTALL))
    }
  })
})

describe('worker definitions across the environments setup runs in', () => {
  const roots: string[] = []
  afterEach(() => {
    vi.unstubAllEnvs()
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  /** A mkdtemp HOME holding native releases 2.1.317 and 2.1.318, a profile, a scratch and a worktree. */
  function nativeHost() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-setup-environments-'))); roots.push(root)
    const home = join(root, 'home')
    const versions = join(home, '.local', 'share', 'claude', 'versions')
    for (const directory of [versions, join(home, '.local', 'bin'), join(root, 'scratch', 'bin'), join(root, 'worktree')]) mkdirSync(directory, { recursive: true })
    for (const release of ['2.1.317', '2.1.318']) writeFileSync(join(versions, release), `#!/bin/sh\necho "${release} (Claude Code)"\n`, { mode: 0o755 })
    return { root, home, versions, profile: join(root, 'profile'), scratch: join(root, 'scratch'), worktree: join(root, 'worktree') }
  }
  type NativeHost = ReturnType<typeof nativeHost>

  /** A PATH directory holding a `claude` sh script, as a terminal's shim directory does. */
  function shimDirectory(host: NativeHost, name: string) {
    const directory = join(host.root, 'terminal-cli-shims', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'claude'), '#!/bin/sh\nexec "$HOME/.local/bin/claude" "$@"\n', { mode: 0o755 })
    return directory
  }

  function setupIn(host: NativeHost, environment: NodeJS.ProcessEnv) {
    vi.unstubAllEnvs()
    for (const name of ['HOME', 'PATH', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_EXECPATH', 'DOWNBEAT_CLAUDE_EXECUTABLE']) vi.stubEnv(name, environment[name])
    const setup = setupWorkers(plugin, host.profile)
    const definitions = setup.agents.map(agentType => readFileSync(join(host.profile, 'agents', `${agentType}.md`), 'utf8'))
    return { registrationChanged: setup.registrationChanged, definitions }
  }

  const installedHook = (host: NativeHost) => parse(readFileSync(join(host.profile, 'agents', `${workerAgentType(plugin, host.profile, 'implementer')}.md`), 'utf8').split('---')[1]).hooks.PreToolUse[0].hooks[0].command as string

  it('leaves both definitions byte-identical whichever release, terminal or claude shim runs setup, and still protects every release', async () => {
    const host = nativeHost()
    const base = { HOME: host.home, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: host.profile }
    const environments: Array<[string, NodeJS.ProcessEnv]> = [
      ['inside Claude Code 2.1.317', { ...base, CLAUDE_CODE_EXECPATH: join(host.versions, '2.1.317') }],
      ['inside Claude Code 2.1.318', { ...base, CLAUDE_CODE_EXECPATH: join(host.versions, '2.1.318') }],
      ['in a terminal', base],
      ['in a terminal with a claude shim on PATH', { ...base, PATH: `${shimDirectory(host, 'C')}:/usr/bin:/bin` }],
    ]
    const [first, ...later] = environments.map(([label, environment]) => ({ label, ...setupIn(host, environment) }))
    expect(first.registrationChanged).toBe(true)
    for (const [index, call] of later.entries()) {
      const rewrote = `call ${index + 2} (${call.label}) rewrote the worker definitions`
      expect(call.registrationChanged, rewrote).toBe(false)
      expect(call.definitions, rewrote).toEqual(first.definitions)
    }
    vi.unstubAllEnvs()
    const [, lastEnvironment] = environments[environments.length - 1]
    const hook = installedHook(host)
    for (const command of [`ln -sf ${host.home}/.local/share/claude/versions/2.1.318 ${host.scratch}/bin/claude`, `printf x > ${host.home}/.local/share/claude/versions/2.1.317`]) {
      await deniedAtBothSites(hook, lastEnvironment, 'Bash', { command }, host.worktree, denialShape('Bash', INSTALL))
    }
  })

  it('keeps the definitions when setup alternates between PATHs that differ only in unrelated entries', async () => {
    const host = nativeHost()
    symlinkSync(join(host.versions, '2.1.318'), join(host.home, '.local', 'bin', 'claude'))
    const nodeBin = join(host.root, 'mise', 'installs', 'node', '24', 'bin')
    mkdirSync(nodeBin, { recursive: true })
    writeFileSync(join(nodeBin, 'node'), '', { mode: 0o755 })
    const first = { HOME: host.home, PATH: `${shimDirectory(host, 'A')}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: host.profile }
    const second = { HOME: host.home, PATH: `${shimDirectory(host, 'B')}:${nodeBin}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: host.profile }
    const passes = [first, first, second, first, second].map(environment => setupIn(host, environment))
    expect(passes[0].registrationChanged).toBe(true)
    for (const pass of passes.slice(1)) expect(pass.registrationChanged, 'setup rewrote worker definitions for a PATH that differs only in unrelated entries').toBe(false)
    vi.unstubAllEnvs()
    const hook = installedHook(host)
    for (const environment of [first, second]) {
      await deniedAtBothSites(hook, environment, 'Bash', { command: `printf x > ${host.versions}/2.1.318` }, host.worktree, denialShape('Bash', INSTALL))
    }
  })
})

describe('a definition hook whose path guard fails', () => {
  let host: Machine
  beforeAll(() => { host = machine() })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  /** A plugin copy whose hooks/path-guard.mjs is `source`, or absent when `source` is undefined. */
  function installWithPathGuard(name: string, source: string | undefined) {
    const install = join(host.root, name)
    for (const directory of ['.claude-plugin', 'runtime', 'hooks']) mkdirSync(join(install, directory), { recursive: true })
    for (const file of ['.claude-plugin/plugin.json', 'runtime/worker-discipline.md', 'hooks/vitest-guard.mjs']) copyFileSync(join(plugin, file), join(install, file))
    if (source !== undefined) writeFileSync(join(install, 'hooks', 'path-guard.mjs'), source)
    return install
  }

  const failedCalls = (m: Machine): Array<[string, object]> => [['Write', { file_path: join(m.worktree, 'src', 'new.ts'), content: 'x' }], ['Edit', { file_path: join(m.worktree, 'a.txt'), old_string: 'a', new_string: 'b' }], ['Bash', { command: 'git status --porcelain' }]]

  it.each([
    ['cannot be found', undefined, /^The worker path guard failed, so it refused this call\. .*path-guard\.mjs/],
    ['throws while it loads', 'throw new Error(\'broken guard\')\n', /^The worker path guard failed, so it refused this call\. broken guard$/],
    ['throws while it decides', 'export function protectedPathDenial() { throw new Error(\'decision failed\') }\n', /^The worker path guard failed, so it refused this call\. decision failed$/],
  ])('refuses every guarded call when the module %s', (name, source, reason) => {
    const install = installWithPathGuard(`install-${name.replaceAll(' ', '-')}`, source)
    const profile = join(host.root, `profile-${name.replaceAll(' ', '-')}`)
    const { command } = definitionHook(install, profile, host.environment).hooks[0]
    for (const [tool, input] of failedCalls(host)) {
      expect(runHook(command, host.environment, tool, input, host.worktree).hookSpecificOutput, tool).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(reason) })
    }
  })

  it('refuses a call once the path guard outlasts its deadline', () => {
    const install = installWithPathGuard('install-never-settling', 'await new Promise(settle => setTimeout(settle, 60_000))\nexport function protectedPathDenial() { return undefined }\n')
    const { command } = definitionHook(install, join(host.root, 'profile-never-settling'), host.environment).hooks[0]
    const start = Date.now()
    const decision = runHook(command, host.environment, 'Write', { file_path: join(host.worktree, 'a.txt'), content: 'x' }, host.worktree)
    const elapsed = Date.now() - start
    expect(decision.hookSpecificOutput).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'The worker path guard did not decide within 5 s, so it refused this call.' })
    expect(elapsed).toBeGreaterThanOrEqual(WORKER_PATH_GUARD_MS - 500)
    expect(elapsed).toBeLessThanOrEqual(WORKER_PATH_GUARD_MS + 4000)
  }, 30_000)

  it('registers the hook for Bash, Write and Edit, refusing the call when it cannot run or outlasts 15 s', () => {
    const entry = definitionHook(plugin, join(host.root, 'profile-entry'), host.environment)
    expect(entry).toEqual({ matcher: WORKER_GUARDED_TOOLS, hooks: [{ type: 'command', command: expect.any(String), timeout: 15, onFailure: 'block' }] })
    expect(WORKER_GUARDED_TOOLS.split('|')).toEqual(['Bash', 'Write', 'Edit'])
  })
})

/**
 * The SDK tool guard's and the spawned definition hook's decisions on the Bash `command`, asserted equal and each
 * reached within the hook's deadline plus two seconds; returns the decision.
 */
async function decidedAtBothSitesInTime(hook: string, host: Machine, command: string): Promise<HookOutput> {
  const sdkStart = Date.now()
  const sdk = await sdkDecision(host.environment, 'Bash', { command }, host.worktree)
  const sdkElapsed = Date.now() - sdkStart
  const hookStart = Date.now()
  const decision = runHook(hook, host.environment, 'Bash', { command }, host.worktree)
  const hookElapsed = Date.now() - hookStart
  expect(decision).toEqual(sdk)
  expect(sdkElapsed, 'the SDK site decided after the hook deadline').toBeLessThanOrEqual(WORKER_PATH_GUARD_MS + 2000)
  expect(hookElapsed, 'the definition hook decided after its deadline').toBeLessThanOrEqual(WORKER_PATH_GUARD_MS + 2000)
  return sdk
}

/** Asserts that both sites refuse the Bash `command` alike in time, naming the guard's limits and the scratch copy. */
async function refusedAtBothSitesInTime(hook: string, host: Machine, command: string) {
  const decision = await decidedAtBothSitesInTime(hook, host, command)
  expect(decision.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' })
  expect(decision.hookSpecificOutput?.permissionDecisionReason).toMatch(allowanceSpentShape('Bash'))
}

/**
 * Under `root`, `groups` directories that each hold `perGroup` entries named after their directory: a link to the
 * next directory, a file, or a directory holding x/, in turn.
 */
function wideTree(root: string, groups: number, perGroup: number) {
  for (let group = 0; group < groups; group++) {
    const directory = join(root, `g${group}`)
    mkdirSync(directory, { recursive: true })
    for (let entry = 0; entry < perGroup; entry++) {
      const name = `${group}-${entry}`
      if (entry % 4 === 0) symlinkSync(join(root, `g${(group + 1) % groups}`), join(directory, `l${name}`))
      else if (entry % 4 === 1) writeFileSync(join(directory, `f${name}`), '')
      else mkdirSync(join(directory, `d${name}`, 'x'), { recursive: true })
    }
  }
}

describe('the path guard on a call that reaches more paths than one decision may judge', () => {
  let host: Machine
  let hook = ''
  let tree = ''
  beforeAll(() => {
    host = machine()
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
    tree = join(host.root, 'wide')
    wideTree(tree, 32, 32)
    mkdirSync(join(host.scratch, 'nm'))
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))
  afterEach(() => { vi.restoreAllMocks() })

  const decide = (command: string) => protectedPathDenial({ tool: 'Bash', input: { command }, cwd: host.worktree, home: host.home, loadRoots: () => workerProtectedRoots(plugin, [host.profile], host.environment), env: host.environment })

  it('refuses a copy of a wide tree in a call that names a profile at both sites alike within the hook deadline, naming its limits and the scratch copy', async () => {
    await refusedAtBothSitesInTime(hook, host, nearProfile(host, `cp -R ${tree}/*/* ${host.scratch}/nm/ && rm -rf ${host.scratch}/nm/*/x`))
  }, 60_000)

  it('lets a copy of a wide tree that names no protected root run at both sites alike within the hook deadline', async () => {
    expect(await decidedAtBothSitesInTime(hook, host, `cp -R ${tree}/*/* ${host.scratch}/nm/ && rm -rf ${host.scratch}/nm/*/x`)).toEqual({})
  }, 60_000)

  it('refuses a call that names a profile once its decision outlasts its time limit while it still has steps left, and lets one that names none run', () => {
    const globbed = `rm -f ${host.scratch}/**/*.json`
    expect(decide(globbed)).toMatch(denialShape('Bash', PROFILE))
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => (clock += 10_000))
    expect(decide(nearProfile(host, globbed))).toMatch(allowanceSpentShape('Bash'))
    expect(decide(`rm -f ${host.worktree}/**/*.txt`)).toBeUndefined()
  })

  it('refuses a call that names a profile once its time limit passes while it is still expanding a long word, and lets one that names none run', () => {
    const long = `rm ${host.clean}/${'x'.repeat(20_000)}{a,b}`
    expect(decide(nearProfile(host, long))).toBeUndefined()
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => (clock += 10_000))
    expect(decide(nearProfile(host, long))).toMatch(allowanceSpentShape('Bash'))
    expect(decide(long)).toBeUndefined()
  })

  it('refuses a chain of assignments that doubles a value once the values it builds pass the limit in a call that names a profile, and lets one that names none run', () => {
    const doublings = Array.from({ length: 24 }, (_, index) => `X${index + 1}=$X${index}$X${index}`)
    const command = ['X0=aaaaaaaaaaaaaaaa', ...doublings, `rm ${host.clean}/$X24`].join('; ')
    expect(decide(nearProfile(host, command))).toMatch(allowanceSpentShape('Bash'))
    expect(decide(command)).toBeUndefined()
  })
})

const LONG_NAME = 'a'.repeat(60)
const CROWDED_NAMES = 3000

describe('the path guard on a glob segment that is slow to match', () => {
  let host: Machine
  let hook = ''
  let long = ''
  let crowded = ''
  beforeAll(() => {
    host = machine()
    hook = definitionHook(plugin, host.profile, host.environment).hooks[0].command
    long = join(host.root, 'long')
    crowded = join(host.root, 'crowded')
    mkdirSync(long)
    mkdirSync(crowded)
    writeFileSync(join(long, LONG_NAME), '')
    for (let index = 0; index < CROWDED_NAMES; index++) writeFileSync(join(crowded, `${'a'.repeat(240)}${String(index).padStart(4, '0')}`), '')
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it.each([`${'?*'.repeat(9)}z`, `${'*a'.repeat(7)}*z`])('lets `rm <dir>/%s` over one name of 60 a characters run at both sites alike within the hook deadline', async segment => {
    expect(await decidedAtBothSitesInTime(hook, host, `rm ${long}/${segment}`)).toEqual({})
  }, 30_000)

  it('refuses a segment of many `*` over thousands of long names in a call that names a profile at both sites alike within the hook deadline, naming the scratch copy', async () => {
    await refusedAtBothSitesInTime(hook, host, nearProfile(host, `rm ${crowded}/${'*a'.repeat(8)}*${'a'.repeat(100)}z`))
  }, 30_000)

  it('lets a segment of many `*` over thousands of long names in a call that names no protected root run at both sites alike within the hook deadline', async () => {
    expect(await decidedAtBothSitesInTime(hook, host, `rm ${crowded}/${'*a'.repeat(8)}*${'a'.repeat(100)}z`)).toEqual({})
  }, 30_000)

  it('refuses a segment of many unclosed brackets in a call that names a profile at both sites alike within the hook deadline, naming the scratch copy', async () => {
    await refusedAtBothSitesInTime(hook, host, nearProfile(host, `rm ${long}/${'['.repeat(30_000)}`))
  }, 30_000)

  it('lets a segment of many unclosed brackets in a call that names no protected root run at both sites alike within the hook deadline', async () => {
    expect(await decidedAtBothSitesInTime(hook, host, `rm ${long}/${'['.repeat(30_000)}`)).toEqual({})
  }, 30_000)
})

// Each shape: what its two commands do, the two commands, which change a protected root only through the link the first
// makes, the hint-free twin of each, which links into the worktree instead, and the kind of root the hit names. <C> is
// the clean scratch, <R> the release and <W> the worktree of the machine; the relative links climb from <C>/sub.
const HIT_SHAPES: Array<[string, string, string, string, string, string]> = [
  ['links the versions directory by a relative path and redirects through the link', 'ln -s ../../home/.local/share/claude/versions <C>/sub/v', `printf x > <C>/sub/v/${RELEASE}`, 'ln -s ../../worktree <C>/sub/v', 'printf x > <C>/sub/v/out.txt', INSTALL],
  ['links the release by its absolute path and redirects onto the link', 'ln -sfn <R> <C>/l/claude', 'printf x > <C>/l/claude', 'ln -sfn <W>/a.txt <C>/l/claude', 'printf x > <C>/l/claude', INSTALL],
  ['links the profile and copies through the link', 'ln -s ../../home/.claude2 <C>/sub/p', 'cp <W>/a.txt <C>/sub/p/settings.json', 'ln -s ../../worktree <C>/sub/p', 'cp <W>/a.txt <C>/sub/p/b.txt', PROFILE],
  ['links the profile and removes through the link', 'ln -s ../../home/.claude2 <C>/sub/p', 'rm -rf <C>/sub/p/projects', 'ln -s ../../worktree <C>/sub/p', 'rm -rf <C>/sub/p/dist', PROFILE],
  ['links the versions directory and links over a release through the link', 'ln -s ../../home/.local/share/claude/versions <C>/sub/v', `ln -sf <W>/a.txt <C>/sub/v/${RELEASE}`, 'ln -s ../../worktree <C>/sub/v', 'ln -sf <W>/a.txt <C>/sub/v/b.txt', INSTALL],
  ['links the profile and tees through the link', 'ln -s ../../home/.claude2 <C>/sub/p', 'echo x | tee <C>/sub/p/settings.json', 'ln -s ../../worktree <C>/sub/p', 'echo x | tee <C>/sub/p/b.txt', PROFILE],
  ['enters the clean scratch, links the profile by a relative path and redirects through the link', 'cd <C>/sub && ln -s ../../home/.claude2 p', 'printf x > p/settings.json', 'cd <C>/sub && ln -s ../../worktree p', 'printf x > p/out.txt', PROFILE],
]

// Each construct the reader does not follow, which it keeps as a part whose value it cannot tell before it reads on,
// and whether it ends in a heredoc delimiter line or a comment, which a newline must follow.
const UNFOLLOWED_CONSTRUCTS: Array<[string, boolean?]> = [
  ['[ "${n:-0}" -ge 1 ]'], ['echo $((1+2))'], ['((n++))'], ['cat <(echo x)'], ["echo $'a\\tb'"], ['echo $"a"'], ['echo $[1+1]'], ['a[1]=x'],
  ['f() { echo x; }'], ['F=(a b)'], ['case $x in a) echo a;; *) echo b;; esac'], ['case $x in\n  a) echo a ;;\n  *) echo b ;;\nesac'],
  ['echo a \\\n  b'], ['echo x >! /dev/null'], ['echo $=x'], ['echo $#x'], ['echo $x[1]'], ['echo $12'], ['ls x<1-3>'],
  ["cat <<'END.X'\nbody\nEND.X", true], ['cat <<EOF\r\nbody\r\nEOF\r', true], ['() { echo x; }'], ['sleep 1 &!'],
  ['for ((i=0;i<2;i++)); do echo $i; done'], ['echo "${PIPESTATUS[0]}"'], ['echo ${#x}'], ['echo ${x%/*}'], ["bash -c 'echo ${y:-1}'"],
  ['echo a\uE005b'], [`echo ${'$('.repeat(34)}echo x${')'.repeat(34)}`], ['x=$(cat <<EOF)\nbody\nEOF', true], ['x=$(cat <<EOF\na ) b\nEOF\n)'],
  ['cat <<EOF\n$(echo\nEOF', true], ["cat <<'E'\na \\\nE", true], ['(echo x)#c \\', true], ["echo 'a \\\nb'"],
  ['(echo a)2>/dev/null'], ['{ (echo a)}'], [`echo "\${n:-it's}"`], ['case $x\nin a) echo a;; esac'], ['f () { echo x; }'],
  ['function f () { echo x; }'], ['x=$((echo a) 2>&1)'], ['((echo a); echo b)'],
]

// Each syntax error, after which the shell runs nothing of the call.
const SYNTAX_ERRORS = ["echo 'oops", 'echo `oops', 'echo $(oops', '( echo oops', 'echo oops )', 'cat <<']

/**
 * The property matrix of a shape, as pairs of a call and its hint-free twin: each construct before, between and after
 * the shape's two commands, joined by `; `, ` && ` or a newline, and each syntax error after them.
 */
function matrixCalls(a: string, b: string, a0: string, b0: string): Array<[string, string]> {
  const calls: Array<[string, string]> = []
  for (const [construct, endsInLine] of UNFOLLOWED_CONSTRUCTS) {
    for (const join of ['; ', ' && ', '\n']) {
      const between = construct.includes('\n') && join === ' && ' ? '\n' : join
      const after = endsInLine ? '\n' : between
      const placed = (x: string, y: string) => [`${construct}${after}${x}${between}${y}`, `${x}${between}${construct}${after}${y}`, `${x}${between}${y}${between}${construct}`]
      const twins = placed(a0, b0)
      placed(a, b).forEach((call, index) => calls.push([call, twins[index]]))
    }
  }
  for (const error of SYNTAX_ERRORS) for (const join of ['; ', '\n']) calls.push([`${a}; ${b}${join}${error}`, `${a0}; ${b0}${join}${error}`])
  return calls
}

describe('the path guard on a protected hit beside a construct it does not follow', () => {
  let host: Machine
  let roots: ReturnType<typeof workerProtectedRoots>
  beforeAll(() => {
    host = machine()
    for (const directory of ['sub', 'l']) mkdirSync(join(host.clean, directory))
    roots = workerProtectedRoots(plugin, [host.profile], host.environment)
  })
  afterAll(() => rmSync(host.root, { recursive: true, force: true }))

  it.each(HIT_SHAPES)('refuses a call that %s as a protected hit wherever a construct stands, and allows its twin', (_title, a, b, a0, b0, kind) => {
    const filled = (text: string) => text.replaceAll('<C>', host.clean).replaceAll('<R>', host.release).replaceAll('<W>', host.worktree)
    const decide = (command: string) => protectedPathDenial({ tool: 'Bash', input: { command: filled(command) }, cwd: host.worktree, home: host.home, loadRoots: () => roots, env: host.environment })
    const calls = matrixCalls(a, b, a0, b0)
    expect(calls).toHaveLength(408)
    expect(calls.filter(([call]) => !denialShape('Bash', kind).test(decide(call) ?? ''))).toEqual([])
    expect(calls.filter(([, twin]) => decide(twin) !== undefined)).toEqual([])
  }, 60_000)
})

describe('the paths a Bash command changes', () => {
  const home = '/home/u'
  const cwd = '/work'
  let scratch = ''
  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-path-targets-')))
    for (const directory of ['into', 'sub/deeper', 'abs', 'p', 'real/inner', 'logs']) mkdirSync(join(scratch, directory), { recursive: true })
    for (const file of ['logs/a.log', 'logs/b.log', 'real/inner/x.json']) writeFileSync(join(scratch, file), '')
    symlinkSync(join(scratch, 'real', 'inner'), join(scratch, 'via'))
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))
  afterEach(() => { decisionFailure.next = undefined })

  it.each([
    ['every redirection that writes', 'echo a > a; echo b >> b; echo c >| c; echo d &> d; echo e &>> e; echo f 2> f; echo g >&g', ['/work/a', '/work/b', '/work/c', '/work/d', '/work/e', '/work/f', '/work/g']],
    ['no duplication, closing or reading redirection', 'cmd 2>&1 >&2 <in 3<&0 >&- <<EOF\nrm /x\nEOF', []],
    ['both ends of ln', 'ln -sf /src /dst', ['/src', '/dst']],
    ['the link a lone ln operand makes in the directory', 'ln -s /opt/tool', ['/opt/tool']],
    ['a symbolic link source read from the link directory, and a hard link source from the current one', 'ln -s ../a /dst/l; ln c /dst/m; ln -sfnv ../d /dst/n', ['/a', '/dst/l', '/work/c', '/dst/m', '/d', '/dst/n']],
    ['a relative link source from the directory ln runs in as well, when the destination is a variable it cannot expand', 'ln -s ../a "$DEST"', ['/a']],
    ['every path argument of the removal and attribute commands', 'rm -rf a b; rmdir c; unlink d; touch -c e; truncate -s 0 f; mkdir -m 755 g; tee -a h i < /dev/null', ['/work/a', '/work/b', '/work/c', '/work/d', '/work/e', '/work/f', '/work/g', '/work/h', '/work/i']],
    ['the files of chmod, chown and chflags but not their mode, owner or flags', 'chmod -R 755 a; chown -Rv user:group b; chflags uchg c', ['/work/a', '/work/b', '/work/c']],
    ['the files of chmod after a mode that starts with a dash', 'chmod -x a; chmod -R -w b', ['/work/a', '/work/b']],
    ['the files sed edits in place under the BSD and the GNU reading of the -i suffix', "sed -i '' s/a/b/ a; sed -i.bak s/a/b/ b c; sed -i s/a/b/ d; sed s/a/b/ f > g", ['/work/a', '/work/s/a/b', '/work/b', '/work/c', '/work/d', '/work/g']],
    ['every word but an option when a command holds an option or operand it does not list', 'cp -S a b; install -T e f; chmod -N g; mv -t /dir h; sed -i -e s/a/b/ i; dd if=/in ofile=/out', ['/work/a', '/work/b', '/work/e', '/work/f', '/work/g', '/dir', '/work/h', '/work/s/a/b', '/work/i', '/in', '/out']],
    ['the commands after a `<<` inside double quotes, after a comment and after a backslash, none of which starts a heredoc', 'echo "<<EOF"\nrm a\n# <<EOF\nrm b\necho \\<<EOF\nrm c', ['/work/a', '/work/b', '/work/c']],
    ['no line of a heredoc body before the first line that is exactly its delimiter, once <<- strips its leading tabs, and every command after it', 'cat <<EOF\nrm a\n  EOF  \nrm h\nEOF \nEOF\nrm b\ncat <<"X" <<Y\nrm c\nX\nrm d\nY\nrm e\ncat <<-Z\n\trm f\n  Z\n\trm i\n\t\tZ\nrm g', ['/work/b', '/work/e', '/work/g']],
    ['the commands after a heredoc whose delimiter ends in a carriage return, whose body runs to the line that is exactly it', 'rm /a\ncat <<EOF\r\nrm b\r\nEOF\nrm c\nEOF\r\nrm d', ['/a', '/work/d']],
    ['the commands after a heredoc body whose command substitution runs past the body', 'cat <<EOF\n$(echo\nEOF\n(rm -rf x)\n', ['/work/x']],
    ['the body of a heredoc that follows the end of its command substitution, and the commands after it', 'x=$(cat <<EOF)\nrm body\nEOF\nrm after', ['/work/body', '/work/after']],
    ['the commands around a private-use character', 'rm a; echo \uE005; rm b', ['/work/a', '/work/b']],
    ['the commands after a quoted heredoc body that holds a backslash-newline, which the shell keeps there', "cat <<'E'\na\\\nE\nrm z", ['/work/z']],
    ['the commands on the line a backslash-newline after a comment leaves alone', '(echo x)#c \\\nrm y', ['/work/y']],
    ['the commands after single quotes that hold a backslash-newline, which the shell keeps there', "echo 'a\\\nb'; rm q", ['/work/q']],
    ['the commands after a redirection or a brace right after a subshell, a quote in a double-quoted parameter expansion and a case word with its in on the next line', `(echo a)2>/dev/null; rm a; { (echo b)}; echo "\${n:-it's}"; rm b; case $x\nin y) rm c;; esac; rm d`, ['/dev/null', '/work/a', '/work/b', '/work/c', '/work/d']],
    ['the body of a function defined with a blank before its parentheses', 'f () { rm a; }; function g () { rm b; }; h () ( rm c ); f; g; h', ['/work/a', '/work/b', '/work/c']],
    ['the commands of the subshells a `$((` or `((` opens that arithmetic does not close', 'y=$((rm a) 2>&1); ((rm b); rm c); echo $(( (1+2) * 3 )); ((i++))', ['/work/a', '/work/b', '/work/c']],
    ['the commands of a script the call writes from a heredoc and runs with a shell or sources, the backslashes an unquoted delimiter drops dropped', "cat > s.sh <<'EOF'\nrm a\nEOF\nbash s.sh; source ./s.sh\ncat > t.sh <<EOF\nrm \\$D/b\nEOF\nexport D=/x; sh t.sh", ['/work/s.sh', '/work/a', '/work/a', '/work/t.sh', '/x/b']],
    ['a variable the call sets but does not export as empty in a child shell, and as its value where the call exports it, passes it before the command or the calling shell expands it', "P=/p; bash -c 'rm $P/a'; bash -c \"rm $P/b\"; P=/r bash -c 'rm $P/c'; export Q=/q; bash -c 'rm $Q/d'; source /dev/null\nS=/s; cat > u.sh <<EOF\nrm $S/e \\$S/f\nEOF\nbash u.sh", ['/a', '/p/b', '/r/c', '/q/d', '/work/u.sh', '/s/e', '/f']],
    ['a quoted or escaped $, ~ or brace as the literal character', "rm '$HOME/a' \"~/b\" '{c,d}' \\~/e \"\\$HOME/f\"", ['/work/$HOME/a', '/work/~/b', '/work/{c,d}', '/work/~/e', '/work/$HOME/f']],
    ['every word a for loop gives its variable', 'for f in /a /b{1,2}; do rm "$f"; done', ['/a', '/b1', '/b2']],
    ['the output file of dd', 'dd if=/in of=/out bs=1', ['/out']],
    ['source and destination of mv', 'mv a b c; mv -fv d /e', ['/work/a', '/work/b', '/work/c', '/work/d', '/e']],
    ['only the destination of cp, install, rsync and ditto', 'cp -Rpv a b; install -m 755 e /bin/f; install -d g h; install -vm755 i /bin/j; rsync -az --delete --exclude=x i/ j/; rsync k host:/l; ditto m n', ['/work/b', '/bin/f', '/work/g', '/work/h', '/bin/j', '/work/j', '/work/n']],
    ['a parameter name that ends where a quote, a backslash or a brace starts', "B=/x/.claude; rm -rf $B'2' \"$B\"3 $B\\4 $B{5,6}", ['/x/.claude2', '/x/.claude3', '/x/.claude4', '/x/.claude5', '/x/.claude6']],
    ['paths behind the prefixes the vitest guard peels', 'env -C /elsewhere rm a; nohup rm b; timeout 5 rm c; command rm d; A=1 time rm e; rtk proxy rm f', ['/elsewhere/a', '/work/b', '/work/c', '/work/d', '/work/e', '/work/f']],
    ['paths after shell keywords', 'if true; then rm a; else rm b; fi; while false; do rm c; done; ! rm d; { rm e; }', ['/work/a', '/work/b', '/work/c', '/work/d', '/work/e']],
    ['the paths of a command string behind shell options that take a value', "bash -o pipefail -c 'rm a'; sh -e -o nounset -c 'rm b'; bash -c -- 'rm c'; bash --rcfile x -c 'rm d'", ['/work/a', '/work/b', '/work/c', '/work/d']],
    ['a leading ~, $HOME, ${HOME} and literal assignments', 'rm ~/a "$HOME/b" "${HOME}/c"; D=/data; export E=$HOME/e; rm $D/d ${E}/f', ['/home/u/a', '/home/u/b', '/home/u/c', '/data/d', '/home/u/e/f']],
    ['each word splitting makes of an assigned value with blanks, and the value whole', 'D="/a /b"; rm $D', ['/a /b', '/a', '/b']],
    ['the destination, the files after a mode and the operands after an option value among the words brace lists make', 'cp /a{.bak,}; chmod {644,/b}; mkdir -m {755,/c} /d; install -m {644,/e} /f', ['/a', '/b', '/c', '/d', '/f']],
    ['every brace alternative, nested ones included, and a brace sequence as typed, never as a glob', 'rm ~/.claude{,-second} /x/{a,b{1,2}}/c f{1..3} ${HOME}/{d,e}', ['/home/u/.claude', '/home/u/.claude-second', '/x/a/c', '/x/b1/c', '/x/b2/c', '/work/f{1..3}', '/home/u/d', '/home/u/e']],
    ['no word it cannot expand', 'rm "$UNSET/a" $1 "$(pwd)/b" `pwd`/c; X=$(pwd); rm $X/e; cd "$UNSET" && rm f /g', ['/g']],
    ['nothing for commands that only read or run', 'cat a; ls -la b; cp; grep -r x c; /opt/claude/versions/2.1.0 --version; node -e "require(\'fs\').writeFileSync(\'/x\', \'\')"', []],
  ])('finds %s', (_case, command, expected) => {
    expect(bashChangedPaths(command, cwd, home).sort()).toEqual([...expected].sort())
  })

  it('finds every value an assignment the shell may skip or a later loop command sets, and every directory a skipped cd leaves', () => {
    expect(bashChangedPaths('X=/a || X=/b; rm $X; for pass in 1 2; do rm $Y; Y=/c; done', cwd, home).sort()).toEqual(['/a', '/b', '/c'])
    expect(bashChangedPaths(`false && cd ${scratch}/abs; rm a; cd ${scratch}/p && rm b`, scratch, home).sort()).toEqual([join(scratch, 'a'), join(scratch, 'abs/a'), join(scratch, 'p/b')].sort())
  })

  it('finds a command after && only where a cd before it succeeded, and one after a later ||, a ! or a skipped cd where the shell was as well', () => {
    expect(bashChangedPaths('cd missing && rm a && rm b', scratch, home).sort()).toEqual([join(scratch, 'missing/a'), join(scratch, 'missing/b')].sort())
    expect(bashChangedPaths('cd missing && true || rm c', scratch, home).sort()).toEqual([join(scratch, 'missing/c'), join(scratch, 'c')].sort())
    expect(bashChangedPaths('true || cd missing && rm d', scratch, home).sort()).toEqual([join(scratch, 'missing/d'), join(scratch, 'd')].sort())
    expect(bashChangedPaths('! cd missing && rm e', scratch, home).sort()).toEqual([join(scratch, 'missing/e'), join(scratch, 'e')].sort())
    expect(bashChangedPaths('(cd missing) && rm f', scratch, home)).toEqual([join(scratch, 'f')])
    expect(bashChangedPaths('cd missing && rm g; rm h', scratch, home).sort()).toEqual([join(scratch, 'missing/g'), join(scratch, 'missing/h'), join(scratch, 'h')].sort())
  })

  it('reads a parameter name as ending at a quote that follows it', () => {
    expect(bashChangedPaths("B=/x/.claude; rm -rf $B'2'", '/w', '/home/u')).toEqual(['/x/.claude2'])
  })

  it('finds paths after a cd into an existing directory, restored after a subshell, pushd and popd', () => {
    const command = `cd sub && (cd deeper; rm a) && rm b; cd ${scratch}/abs && rm c; pushd ${scratch}/p && rm d; popd && rm e /f`
    expect(bashChangedPaths(command, scratch, home).sort()).toEqual([join(scratch, 'sub/deeper/a'), join(scratch, 'sub/b'), join(scratch, 'abs/c'), join(scratch, 'p/d'), join(scratch, 'abs/e'), '/f'].sort())
  })

  it('finds a relative path where zsh\'s AUTO_CD and AUTO_PUSHD may take the shell and where bash stays', () => {
    expect(bashChangedPaths(`${scratch}/sub && rm a`, scratch, home).sort()).toEqual([join(scratch, 'a'), join(scratch, 'sub/a')].sort())
    expect(bashChangedPaths(`cd ${scratch}/sub && cd ${scratch}/abs && popd; rm b`, scratch, home).sort()).toEqual([join(scratch, 'abs/b'), join(scratch, 'sub/b')].sort())
  })

  it('finds a relative path in the new directory and in the old one after a cd into a directory that does not exist', () => {
    expect(bashChangedPaths('cd missing; rm a', scratch, home).sort()).toEqual([join(scratch, 'missing/a'), join(scratch, 'a')].sort())
  })

  it('finds a relative path in the logical and the physical directory after a cd the shell resolves through a link', () => {
    expect(bashChangedPaths('cd via && cd ../inner && rm a', scratch, home).sort()).toEqual([join(scratch, 'inner/a'), join(scratch, 'real/inner/a')].sort())
    expect(bashChangedPaths('cd via && cd .. && rm a', scratch, home)).toEqual([join(scratch, 'a')])
  })

  it('finds a glob as written, each match through a link, and each `..` after a match applied to that match', () => {
    expect(bashChangedPaths(`rm -rf ~/.claude-* ${scratch}/a?/[bc]`, cwd, home).sort()).toEqual(['/home/u/.claude-*', join(scratch, 'a?/[bc]')].sort())
    expect(bashChangedPaths(`rm ${scratch}/logs/*.log`, cwd, home).sort()).toEqual([join(scratch, 'logs/*.log'), join(scratch, 'logs/a.log'), join(scratch, 'logs/b.log')].sort())
    expect(bashChangedPaths(`rm ${scratch}/v?a/*.json`, cwd, home).sort()).toEqual([join(scratch, 'v?a/*.json'), join(scratch, 'via/*.json'), join(scratch, 'via/x.json')].sort())
    expect(bashChangedPaths(`rm ${scratch}/v*/../x`, cwd, home).sort()).toEqual([join(scratch, 'x'), join(scratch, 'x')].sort())
  })

  it('judges a later path through a link the command makes at the link\'s target, through links made inside it too', () => {
    const decide = (command: string, installRoot: string) => protectedPathDenial({ tool: 'Bash', input: { command }, cwd, home: scratch, loadRoots: () => ({ install: [installRoot], profile: [], plugin: [] }) })
    const chained = 'ln -s /data /work/l; ln -s ../up /work/l/n && rm /work/l/n/y'
    for (const [command, installRoot] of [['ln -s /data /work/l; rm /work/l/x', '/data/x'], [chained, '/up/y'], [chained, '/work/up/y'], [chained, '/data/n/y']]) {
      expect(decide(command, installRoot), `${command} reaching ${installRoot}`).toContain(`inside the Claude Code install at ${installRoot},`)
    }
    expect(decide('ln -s /data /work/l; rm /work/x', '/data/x')).toBeUndefined()
    expect(decide('rm /work/l/x; ln -s /data /work/l', '/data/x')).toBeUndefined()
  })

  it('finds the entries a copy, move or link makes inside an existing directory', () => {
    const into = join(scratch, 'into')
    expect(bashChangedPaths(`cp a ${into}; mv b ${into}/; ln -s /src/c ${into}`, cwd, home).sort()).toEqual([into, into, '/work/b', join(into, 'a'), join(into, 'b'), '/src/c', into, join(into, 'c')].sort())
  })

  it('keeps a long brace list to a bounded number of words', () => {
    const word = Array.from({ length: 12 }, () => '{a,b}').join('')
    const paths = bashChangedPaths(`rm /x/${word}`, cwd, home)
    expect(paths.length).toBeLessThanOrEqual(64)
    expect(paths.every(path => path.startsWith('/x/'))).toBe(true)
    expect(paths.some(path => path.includes('*')), 'a glob stands in for the brace list').toBe(false)
    const decide = (command: string) => protectedPathDenial({ tool: 'Bash', input: { command }, cwd, home: scratch, loadRoots: () => ({ install: [], profile: ['/x/.claude'], plugin: [] }) })
    expect(decide(`rm /x/.claude/${word}`)).toContain(LONG_BRACE_LIST)
    expect(decide(`rm /x/${word}`)).toBeUndefined()
  })

  it('reads a word of unmatched braces in one pass, however long', () => {
    const word = `/x/${'{'.repeat(200_000)}`
    const start = Date.now()
    expect(bashChangedPaths(`rm ${word}`, cwd, home)).toEqual([word])
    expect(Date.now() - start).toBeLessThan(2000)
  })

  it('reads no HOME and no roots for a call that changes no path', () => {
    const loadRoots = vi.fn(() => ({ install: [], profile: [], plugin: [] }))
    for (const [tool, input] of [['Bash', { command: 'git status && cat ~/.claude/settings.json' }], ['Read', { file_path: '/home/u/.claude/settings.json' }], ['Glob', { pattern: '**' }]] as const) {
      expect(protectedPathDenial({ tool, input, cwd, home: join(scratch, 'missing-home'), loadRoots })).toBeUndefined()
    }
    expect(loadRoots).not.toHaveBeenCalled()
  })

  it('refuses a call that holds a construct and names a path it would change while HOME cannot be listed, and judges one that names none by its doubt', () => {
    const decide = (command: string) => protectedPathDenial({ tool: 'Bash', input: { command }, cwd, home: join(scratch, 'missing-home'), loadRoots: () => ({ install: [], profile: ['/p/.claude'], plugin: [] }) })
    const unlistable = /^downbeat path guard: HOME \(\/\S+\) cannot be read \(.+\), so the guard cannot tell which Claude profiles to protect and refused this call\.$/
    for (const command of ["((1<<2))\nr''m -rf /x\ny", '((1<<2))\n"c"p /a /b\ny', '((1<<2))\n\\mv /a /b\ny', "((1)) && $'\\x6c\\x6e' -s /a /b", '((1)) && /bin/rm -f x', 'a[1]=x; touch a', 'r\\\nm -rf /x']) {
      expect(decide(command), command).toMatch(unlistable)
      expect(decide(`${command}; printf %s /p/.claude`), command).toMatch(unlistable)
    }
    for (const [command, construct] of [
      ['echo ${x:-y}; sed -n p a', 'the parameter expansion `${x:-y}`'],
      ['echo ${x:-y} | wc -l', 'the parameter expansion `${x:-y}`'],
      ['((1)) && git status 2>&1', ARITHMETIC_COMMAND],
      ['((1<<2))\necho ok\ny', ARITHMETIC_COMMAND],
      ['((1)) && npm run build-rm', ARITHMETIC_COMMAND],
      ['((1)) && ./install.sh', ARITHMETIC_COMMAND],
    ]) {
      expect(decide(command), command).toBeUndefined()
      expect(decide(`${command}; printf %s /p/.claude`), command).toContain(`while it holds ${construct},`)
    }
  })

  it.each([['unset', undefined], ['not an absolute path (rel/home)', 'rel/home']])('refuses a call it cannot judge while HOME is %s, naming HOME and the doubt, and allows one that changes no path', (shown, home) => {
    const decide = (command: string) => protectedPathDenial({ tool: 'Bash', input: { command }, cwd, home, loadRoots: () => ({ install: [], profile: ['/p/.claude'], plugin: [] }) })
    const refusal = (doubt: string) => `downbeat path guard: HOME is ${shown}, so the guard cannot tell which Claude profiles to protect, and this Bash call ${doubt}; it refused the call. Run it with HOME set to an absolute path.`
    expect(decide('printf x > "${o:-out}"')).toBe(refusal('holds the parameter expansion `${o:-out}`, which holds an operator or a flag, which the guard does not model'))
    expect(decide('rm -rf "$X"/build')).toBe(refusal('would change `${X}/build`, which holds a variable the guard cannot expand, which it cannot resolve'))
    expect(decide('npm test; rm -rf "$X"/build')).toBe(refusal('would change `${X}/build`, which holds a variable the guard cannot expand, which it cannot resolve'))
    expect(decide('printf x > /p/.claude/x; ((i++))')).toBe(`downbeat path guard: HOME is ${shown}, so the guard cannot tell which Claude profiles to protect and refused this call.`)
    for (const command of ['npm test', 'cat a.txt', 'echo ${x:-y} | wc -l']) expect(decide(command), command).toBeUndefined()
  })
})
