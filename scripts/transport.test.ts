import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ajv } from 'ajv'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { SPECIALISTS } from './plan.js'
import { READ_TOOLS, TREE_REWRITE, childOptions, exclusivePrefix, mismatchedMcpServers, parseMcpConfig, toolGuard, workerPrompt, type Dispatch } from './transport.js'
import { setupWorkers } from './worker-setup.js'

const request: Dispatch = { role: 'correctness', model: 'opus', effort: 'high', worktree: '/repo/.worktrees/stage-1', prompt: 'Review', mcp: ['code-index'] }
const catalog = { 'code-index': { type: 'stdio' as const, command: 'code-index', args: ['serve'], env: {} } }
const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const profiles: string[] = []
afterEach(() => { for (const profile of profiles.splice(0)) rmSync(profile, { recursive: true, force: true }) })
// The path guard reads HOME and finds the Claude Code install from HOME and PATH, so the guards decide against a mkdtemp
// HOME and a PATH that holds no claude.
const guardHome = mkdtempSync(join(tmpdir(), 'downbeat-transport-home-'))
afterAll(() => rmSync(guardHome, { recursive: true, force: true }))
const guardEnvironment = { HOME: guardHome, PATH: '', CLAUDE_CONFIG_DIR: join(guardHome, '.claude') }

describe('worker coding conventions', () => {
  it.each(['implementer', 'correctness', 'security'] as const)('embeds the core for %s without requiring a personal file or another read', role => {
    const prompt = workerPrompt(plugin, { ...request, role, mcp: [] })
    const core = join(plugin, 'runtime', 'engineering.md')
    expect(prompt).toContain(`INSTRUCTION SOURCE: ${core}\n${readFileSync(core, 'utf8').trim()}`)
    expect(prompt).not.toContain('javascript-typescript.md')
  })

  it.each(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts'])('includes naming rules for a new .%s file for implementers and reviewers', extension => {
    for (const role of ['implementer', 'correctness'] as const) {
      const prompt = workerPrompt(plugin, { ...request, role, files: [`src/new-file.${extension}`] })
      const source = join(plugin, 'runtime', 'conventions', 'javascript-typescript.md')
      expect(prompt).toContain(`INSTRUCTION SOURCE: ${source}\n${readFileSync(source, 'utf8').trim()}`)
    }
  })

  it('selects each language module once from owned files, not mentions in the brief', () => {
    const prompt = 'Discuss src/app.ts while writing the Python documentation'
    expect(workerPrompt(plugin, { ...request, files: ['README.md', 'app.py'], prompt })).not.toContain('javascript-typescript.md')
    expect(workerPrompt(plugin, { ...request, files: ['app.ts', 'view.tsx', 'app.py'] }).match(/INSTRUCTION SOURCE: .*javascript-typescript\.md/g)).toHaveLength(1)
  })

  it('embeds the selected profile conventions with their source and tolerates an absent file', () => {
    const profile = mkdtempSync(join(tmpdir(), 'downbeat-conventions-')); profiles.push(profile)
    expect(workerPrompt(plugin, request, profile)).not.toContain('code-conventions.md')
    const source = join(profile, 'code-conventions.md')
    writeFileSync(source, 'Use domain terms from the project glossary.\n')
    const prompt = workerPrompt(plugin, request, profile)
    expect(prompt).toContain(`INSTRUCTION SOURCE: ${source}\nUse domain terms from the project glossary.`)
    expect(prompt).not.toContain(`read ${source}`)
  })

  it('adds the repair module only to an implementer in a repair round or a later generation', () => {
    const repair = join(plugin, 'runtime', 'implementer-repair.md')
    const implementer: Dispatch = { ...request, role: 'implementer', mcp: [] }
    const controller = { runDir: '/run', stage: '1', planHash: 'a'.repeat(64), generation: 0, round: 0 }
    for (const scope of [{ round: 1 }, { generation: 1 }]) {
      expect(workerPrompt(plugin, { ...implementer, controller: { ...controller, ...scope } })).toContain(`INSTRUCTION SOURCE: ${repair}\n${readFileSync(repair, 'utf8').trim()}`)
    }
    for (const dispatch of [implementer, { ...implementer, controller }, { ...request, controller: { ...controller, round: 1 } }]) {
      expect(workerPrompt(plugin, dispatch)).not.toContain('implementer-repair.md')
    }
  })
})

describe('who runs the stage checks, as the implementer modules say', () => {
  const runtimeText = (name: string) => readFileSync(join(plugin, 'runtime', name), 'utf8')
  const controller = { runDir: '/run', stage: '1', planHash: 'a'.repeat(64), generation: 0 }

  it('does not tell a hand-in implementer, first or repair, to run the check commands or a whole check of its own', () => {
    for (const round of [0, 1]) {
      const prompt = workerPrompt(plugin, { ...request, role: 'implementer', mcp: [], controller: { ...controller, round } })
      expect(prompt).not.toContain("Run the stage's actual check commands.")
      expect(prompt).not.toContain('then the whole check once')
      expect(prompt).not.toContain('When rerunning a failing check,')
    }
  })

  it('defers both the run duty and the doubt rule to CHECKS AT COMPLETE and keeps the run duty for a request without it', () => {
    const text = runtimeText('implementer.md')
    expect(text).toContain("Where the instructions carry CHECKS AT COMPLETE, follow it; otherwise run the stage's actual check commands.")
    expect(text).toContain('rerun its file alone, then run the whole check once, or, under CHECKS AT COMPLETE, call complete again;')
  })

  it('has a repair reproduce a failing check from its tests', () => {
    expect(runtimeText('implementer-repair.md')).toContain("When rerunning a failing check's tests,")
  })

  it('tells planners that stage checks run inside complete instead of re-running red files', () => {
    const text = runtimeText('plan-authoring.md')
    expect(text).not.toContain('Checks re-run noisy red files before failing.')
    expect(text).toContain(' Stage CHECKS run inside `complete` (check-scope.md).')
  })
})

describe('project instructions for native workers', () => {
  function worktree(files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), 'downbeat-worktree-')); profiles.push(root)
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content) }
    return root
  }

  it('embeds both CLAUDE.md files from the stage worktree and ignores AGENTS.md beside them', () => {
    const root = worktree({ 'CLAUDE.md': 'Root rule.\n', '.claude/CLAUDE.md': 'Nested rule.\n', 'AGENTS.md': 'Agents rule.\n' })
    const prompt = workerPrompt(plugin, { ...request, worktree: root }, undefined, { projectInstructions: true })
    expect(prompt).toContain(`PROJECT INSTRUCTION SOURCE: ${join(root, 'CLAUDE.md')}\nRoot rule.`)
    expect(prompt).toContain(`PROJECT INSTRUCTION SOURCE: ${join(root, '.claude', 'CLAUDE.md')}\nNested rule.`)
    expect(prompt).not.toContain('Agents rule.')
  })

  it('falls back to AGENTS.md, then states that the worktree has no project instructions', () => {
    const agentsOnly = worktree({ 'AGENTS.md': 'Agents rule.\n' })
    expect(workerPrompt(plugin, { ...request, worktree: agentsOnly }, undefined, { projectInstructions: true })).toContain(`PROJECT INSTRUCTION SOURCE: ${join(agentsOnly, 'AGENTS.md')}\nAgents rule.`)
    const empty = worktree({})
    expect(workerPrompt(plugin, { ...request, worktree: empty }, undefined, { projectInstructions: true })).toContain(`PROJECT INSTRUCTIONS: none at ${empty}`)
  })

  const source = (path: string, body: string, importer?: string) => `PROJECT INSTRUCTION SOURCE: ${path}${importer ? ` (imported by ${importer})` : ''}\n${body}`
  const project = (root: string) => workerPrompt(plugin, { ...request, worktree: root, mcp: [] }, undefined, { projectInstructions: true })

  it('embeds unscoped rules recursively in path order without their frontmatter, after the CLAUDE.md files', () => {
    const root = worktree({
      'CLAUDE.md': 'Root rule.\n',
      '.claude/rules/testing.md': '---\ndescription: Test conventions\n---\nRun the suite.\n',
      '.claude/rules/api/naming.md': 'Name things.\n',
      '.claude/rules/frontend.md': '---\npaths:\n  - "src/**/*.tsx"\n---\nScoped rule.\n',
      '.claude/rules/notes.txt': 'Not a rule.\n',
    })
    const rules = join(root, '.claude', 'rules')
    const prompt = project(root)
    expect(prompt).toContain([source(join(root, 'CLAUDE.md'), 'Root rule.'), source(join(rules, 'api', 'naming.md'), 'Name things.'), source(join(rules, 'testing.md'), 'Run the suite.')].join('\n\n'))
    expect(prompt).not.toMatch(/Scoped rule|Test conventions|Not a rule/)
  })

  it('embeds unscoped rules beside AGENTS.md and on their own, and states none only without any source', () => {
    const agents = worktree({ 'AGENTS.md': 'Agents rule. @docs/agents-extra.md\n', 'docs/agents-extra.md': 'Extra rule.\n', '.claude/rules/style.md': 'Style rule.\n' })
    expect(project(agents)).toContain([
      source(join(agents, 'AGENTS.md'), 'Agents rule. @docs/agents-extra.md'),
      source(join(agents, 'docs', 'agents-extra.md'), 'Extra rule.', join(agents, 'AGENTS.md')),
      source(join(agents, '.claude', 'rules', 'style.md'), 'Style rule.'),
    ].join('\n\n'))
    const rulesOnly = worktree({ '.claude/rules/style.md': 'Style rule.\n' })
    expect(project(rulesOnly)).toContain(source(join(rulesOnly, '.claude', 'rules', 'style.md'), 'Style rule.'))
    expect(project(rulesOnly)).not.toContain('PROJECT INSTRUCTIONS: none')
    const scopedOnly = worktree({ '.claude/rules/style.md': '---\npaths: src/**\n---\nScoped rule.\n' })
    expect(project(scopedOnly)).toContain(`PROJECT INSTRUCTIONS: none at ${scopedOnly}`)
  })

  it('expands imports from the importing file\'s directory, each after its importer, leaving the @ text and missing files alone', () => {
    const root = worktree({
      'CLAUDE.md': 'Root rule. See @docs/guide.md and @missing.md\n',
      'docs/guide.md': 'Guide rule. @./deep/detail.md#setup\n',
      'docs/deep/detail.md': 'Detail rule.\n',
      '.claude/CLAUDE.md': 'Nested rule.\n',
    })
    expect(project(root)).toContain([
      source(join(root, 'CLAUDE.md'), 'Root rule. See @docs/guide.md and @missing.md'),
      source(join(root, 'docs', 'guide.md'), 'Guide rule. @./deep/detail.md#setup', join(root, 'CLAUDE.md')),
      source(join(root, 'docs', 'deep', 'detail.md'), 'Detail rule.', join(root, 'docs', 'guide.md')),
      source(join(root, '.claude', 'CLAUDE.md'), 'Nested rule.'),
    ].join('\n\n'))
    expect(project(root).match(/PROJECT INSTRUCTION SOURCE:/g)).toHaveLength(4)
  })

  it('embeds each imported file once through an import cycle', () => {
    const root = worktree({ 'CLAUDE.md': 'Root. @a.md\n', 'a.md': 'A. @b.md\n', 'b.md': 'B. @a.md @CLAUDE.md @b.md\n' })
    const prompt = project(root)
    expect(prompt).toContain([source(join(root, 'CLAUDE.md'), 'Root. @a.md'), source(join(root, 'a.md'), 'A. @b.md', join(root, 'CLAUDE.md')), source(join(root, 'b.md'), 'B. @a.md @CLAUDE.md @b.md', join(root, 'a.md'))].join('\n\n'))
    expect(prompt.match(/PROJECT INSTRUCTION SOURCE:/g)).toHaveLength(3)
  })

  it('reads no import inside fenced code, a code span, an HTML comment or a word', () => {
    const text = 'Use `@inline.md` literally.\n```sh\n@fenced.md\n```\n~~~\n@tilde.md\n~~~\n<!-- @comment.md -->\nMail user@word.md, then read @kept.md\n'
    const root = worktree(Object.fromEntries([['CLAUDE.md', text], ...['inline', 'fenced', 'tilde', 'comment', 'word', 'kept'].map(name => [`${name}.md`, `${name} body\n`])]))
    const prompt = project(root)
    expect(prompt).toContain(source(join(root, 'kept.md'), 'kept body', join(root, 'CLAUDE.md')))
    expect(prompt.match(/PROJECT INSTRUCTION SOURCE:/g)).toHaveLength(2)
  })

  it('names an import that resolves outside the worktree instead of embedding it', () => {
    const home = worktree({ '.claude/personal.md': 'Personal rule.\n' })
    const shared = worktree({ 'shared.md': 'Shared rule.\n', 'linked.md': 'Linked rule.\n' })
    const root = worktree({ 'CLAUDE.md': `- @~/.claude/personal.md\n- @${join(shared, 'shared.md')}\n- @~/.claude/absent.md\n- @docs/linked.md\n` })
    mkdirSync(join(root, 'docs')); symlinkSync(join(shared, 'linked.md'), join(root, 'docs', 'linked.md'))
    const saved = process.env.HOME
    process.env.HOME = home
    try {
      const prompt = project(root)
      expect(prompt).toContain([
        source(join(root, 'CLAUDE.md'), `- @~/.claude/personal.md\n- @${join(shared, 'shared.md')}\n- @~/.claude/absent.md\n- @docs/linked.md`),
        'PROJECT INSTRUCTION SOURCE: ~/.claude/personal.md not embedded (outside the worktree)',
        `PROJECT INSTRUCTION SOURCE: ${join(shared, 'shared.md')} not embedded (outside the worktree)`,
        'PROJECT INSTRUCTION SOURCE: docs/linked.md not embedded (outside the worktree)',
      ].join('\n\n'))
      expect(prompt).not.toMatch(/Personal rule|Shared rule|Linked rule|absent\.md not/)
    } finally {
      if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved
    }
  })

  it('names a root instruction file that resolves outside the worktree instead of embedding it or its imports', () => {
    const shared = worktree({ 'CLAUDE.md': 'Shared root. @kept.md\n' })
    const root = worktree({ '.claude/CLAUDE.md': 'Inside root.\n', 'kept.md': 'Inside import.\n' })
    symlinkSync(join(shared, 'CLAUDE.md'), join(root, 'CLAUDE.md'))
    const prompt = project(root)
    expect(prompt).toContain([
      `PROJECT INSTRUCTION SOURCE: ${join(root, 'CLAUDE.md')} not embedded (outside the worktree)`,
      source(join(root, '.claude', 'CLAUDE.md'), 'Inside root.'),
    ].join('\n\n'))
    expect(prompt).not.toMatch(/Shared root|Inside import/)
  })

  it('skips an import or rule it cannot resolve or read, as it skips a missing one', () => {
    const root = worktree({ 'CLAUDE.md': `Root. @${'a'.repeat(256)}.md @loop.md @locked.md @kept.md\n`, 'kept.md': 'Kept rule.\n', 'locked.md': 'Locked rule.\n', '.claude/rules/style.md': 'Style rule.\n', '.claude/rules/locked.md': 'Locked rule.\n' })
    symlinkSync(join(root, 'loop.md'), join(root, 'loop.md'))
    symlinkSync(join(root, '.claude', 'rules', 'loop.md'), join(root, '.claude', 'rules', 'loop.md'))
    chmodSync(join(root, 'locked.md'), 0o000); chmodSync(join(root, '.claude', 'rules', 'locked.md'), 0o000)
    const prompt = project(root)
    expect(prompt).toContain([
      source(join(root, 'CLAUDE.md'), `Root. @${'a'.repeat(256)}.md @loop.md @locked.md @kept.md`),
      source(join(root, 'kept.md'), 'Kept rule.', join(root, 'CLAUDE.md')),
      source(join(root, '.claude', 'rules', 'style.md'), 'Style rule.'),
    ].join('\n\n'))
    expect(prompt.match(/PROJECT INSTRUCTION SOURCE:/g)).toHaveLength(3)
  })

  it('embeds imports four hops past the root file and no deeper', () => {
    const root = worktree(Object.fromEntries([['CLAUDE.md', 'Root. @hop1.md\n'], ...[1, 2, 3, 4, 5].map(hop => [`hop${hop}.md`, `Hop ${hop}. @hop${hop + 1}.md\n`])]))
    const prompt = project(root)
    expect(prompt).toContain(source(join(root, 'hop4.md'), 'Hop 4. @hop5.md', join(root, 'hop3.md')))
    expect(prompt).not.toContain(`PROJECT INSTRUCTION SOURCE: ${join(root, 'hop5.md')}`)
  })

  it('adds nothing for SDK workers, which load project settings themselves', () => {
    const root = worktree({ 'CLAUDE.md': 'Root rule.\n' })
    expect(workerPrompt(plugin, { ...request, worktree: root })).not.toContain('PROJECT INSTRUCTION')
  })
})

describe('dispatch isolation', () => {
  it('does not hand the parent session\'s entrypoint or binary path to an SDK child', () => {
    const saved = { entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT, executable: process.env.CLAUDE_CODE_EXECPATH }
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli'; process.env.CLAUDE_CODE_EXECPATH = '/parent/claude'
    try {
      const env = childOptions(request, catalog, new AbortController()).env!
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()
      expect(env.CLAUDE_CODE_EXECPATH).toBeUndefined()
      expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1')
    } finally {
      for (const [key, value] of [['CLAUDE_CODE_ENTRYPOINT', saved.entrypoint], ['CLAUDE_CODE_EXECPATH', saved.executable]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value
      }
    }
  })

  it('gives each child explicit project scope, tools and MCP configuration', () => {
    const options = childOptions(request, catalog, new AbortController())
    expect(options.settingSources).toEqual(['project'])
    expect(options.strictMcpConfig).toBe(true)
    expect(options.tools).toEqual(['Read', 'Grep', 'Glob', 'Bash'])
    expect(options.disallowedTools).toContain('Agent')
    expect(options.mcpServers).toEqual(catalog)
    expect(options.allowedTools).toEqual([...READ_TOOLS, 'mcp__code-index__*'])
    expect(childOptions({ ...request, mcp: [] }, catalog, new AbortController()).mcpServers).toEqual({})
    const other = childOptions({ ...request, worktree: '/repo/stage-2' }, catalog, new AbortController())
    expect(other.mcpServers).toEqual(options.mcpServers)
  })
  it('advertises a review schema that admits no unlisted field to an SDK child', () => {
    vi.stubEnv('DOWNBEAT_CLAUDE_EXECUTABLE', 'bundled')
    try {
      const { outputFormat } = childOptions(request, catalog, new AbortController())
      const review = { complete: true, findings: [], resolved: [], summary: 'Verified' }
      const ajv = new Ajv({ allErrors: true })
      expect(outputFormat?.type).toBe('json_schema')
      expect(ajv.validate(outputFormat?.schema ?? {}, review)).toBe(true)
      expect(ajv.validate(outputFormat?.schema ?? {}, { ...review, unlisted: true })).toBe(false)
    } finally { vi.unstubAllEnvs() }
  })
  it('refuses unknown grants before starting a child', () => {
    expect(() => childOptions({ ...request, mcp: ['unknown'] }, {}, new AbortController())).toThrow('No MCP')
  })
  it('denies nested agents, writes and ungranted MCP tools in the execution hook', async () => {
    const guard = toolGuard(request, guardEnvironment)
    for (const tool_name of ['Agent', 'Workflow', 'Write', 'mcp__retired-server__any_tool', 'mcp__code-indexer__lookup', 'mcp__playwright__browser_navigate']) {
      const result = await guard({ hook_event_name: 'PreToolUse', tool_name, tool_input: {}, tool_use_id: '1', session_id: 's', transcript_path: '/tmp/transcript', cwd: request.worktree }, '1', { signal: new AbortController().signal })
      expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    }
    expect(await guard({ hook_event_name: 'PreToolUse', tool_name: 'mcp__code-index__find_symbol', tool_input: {}, tool_use_id: '1', session_id: 's', transcript_path: '/tmp/transcript', cwd: request.worktree }, '1', { signal: new AbortController().signal })).toEqual({})
  })
  it('denies git commands that pop the shared stash or discard worktree edits, and points to base copies', async () => {
    for (const role of ['implementer', 'correctness'] as const) {
      const guard = toolGuard({ ...request, role }, guardEnvironment)
      const bash = (command: string) => guard({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: '1', session_id: 's', transcript_path: '/tmp/transcript', cwd: request.worktree }, '1', { signal: new AbortController().signal })
      for (const command of ['git stash', 'npm test; git stash pop', 'cd /w && git -C /w reset --hard', 'git checkout -- a.ts', 'git --no-pager restore a.ts', 'echo $(git stash list)', 'cd /w\ngit stash', 'npm test || git reset --hard', 'echo `git stash`', 'for f in a b; do git checkout -- "$f"; done', 'if x; then git reset --hard; fi', 'git diff --name-only | xargs git checkout --', '/usr/bin/git stash', 'command git stash', 'git clean -fd', '{ git stash; }', '! git checkout -- a.ts', 'git switch -f main', 'git -C /w switch --force main', 'git switch --discard-changes main', 'git switch -fd abc', 'git checkout-index -f -a', 'git checkout-index --force a.ts', 'git read-tree -u --reset HEAD', 'git read-tree --reset -u HEAD', 'git switch -fc newb other', 'git switch -qf other', 'git switch --disc other', 'git read-tree -vu --reset HEAD', 'git read-tree -uv --reset HEAD', 'git read-tree -qu --reset HEAD', 'git read-tree -u --rese HEAD', 'git worktree remove ../wt', 'git worktree remove --no-force ../wt-fix', 'git worktree remove --force ../wt', 'git -C /w worktree remove ../wt -f', 'git worktree\tremove ../wt', 'GIT_PAGER=cat git worktree remove ../wt', 'LC_ALL=C GIT_PAGER=cat git reset --hard', 'env git stash', 'env LC_ALL=C git checkout -- a.ts', 'nice git worktree remove ../wt']) {
        expect(await bash(command), command).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('git show') } })
      }
      expect(await bash('git worktree remove ../wt')).toMatchObject({ hookSpecificOutput: { permissionDecisionReason: expect.stringContaining('worktree remove') } })
      for (const command of ['git status --porcelain', 'git show HEAD:a.ts > /tmp/base/a.ts', "rg 'git stash' runtime", 'git log --grep reset', 'git diff -- checkout.ts', 'node downbeat.ts exclusive -- npx vitest run -t "git reset"', 'git switch main', 'git switch -c fix', 'git switch -cfeature', 'git switch --force-create topic', 'git switch main && rm -f a.ts', 'git read-tree -m -u HEAD', 'git read-tree --reset HEAD', 'git read-tree -m -u --recurse-submodules HEAD', 'git worktree add -f ../wt HEAD', 'git worktree list --porcelain', 'git worktree prune', 'GIT_PAGER=cat git log -1', 'env | grep GIT', 'LC_ALL=C git diff -- reset.ts']) {
        expect(await bash(command), command).toEqual({})
      }
    }
  })
  it('allows every git command a worker prompt instructs', async () => {
    const instructed: string[] = []
    for (const role of ['implementer', 'correctness', ...Object.keys(SPECIALISTS)] as Dispatch['role'][]) {
      const dispatch: Dispatch = { ...request, role, mcp: [], controller: { runDir: '/run', stage: '1', planHash: 'a'.repeat(64), generation: 1, round: 1 } }
      const guard = toolGuard(dispatch, guardEnvironment)
      for (const [, command] of workerPrompt(plugin, dispatch).matchAll(/`(git [^`]+)`/g)) {
        instructed.push(command)
        expect(await guard({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: '1', session_id: 's', transcript_path: '/tmp/transcript', cwd: request.worktree }, '1', { signal: new AbortController().signal }), `${role}: ${command}`).toEqual({})
      }
    }
    expect(instructed.length).toBeGreaterThan(0)
  })
  it('validates MCP boundary shapes while retaining headers and environment', () => {
    expect(parseMcpConfig({ type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'example' } })).toMatchObject({ headers: { Authorization: 'example' } })
    expect(parseMcpConfig({ command: 'server', args: ['--serve'], env: { MODE: 'test' } })).toMatchObject({ env: { MODE: 'test' } })
    expect(() => parseMcpConfig({ command: 'server', args: [1] })).toThrow('args')
    expect(() => parseMcpConfig({ type: 'http', url: 'file:///tmp/x' })).toThrow('HTTP')
  })
})

describe('comparing recorded MCP entries with the configured ones', () => {
  const stdio = { type: 'stdio' as const, command: 'npx', args: ['chrome-devtools-mcp@1.11.0'], env: { MODE: 'headless' } }
  const http = { type: 'http' as const, url: 'https://example.com/mcp', headers: { Authorization: 'token' } }

  it('matches an entry recorded as parseMcpConfig reads the configured one, whatever its key order or omitted stdio type', () => {
    expect(mismatchedMcpServers({ browser: { env: { MODE: 'headless' }, args: ['chrome-devtools-mcp@1.11.0'], command: 'npx' }, design: { headers: { Authorization: 'token' }, url: 'https://example.com/mcp', type: 'http' } }, { browser: stdio, design: http })).toEqual([])
  })

  it.each([
    ['stdio command', { browser: { ...stdio, command: 'bunx' } }],
    ['stdio arguments', { browser: { ...stdio, args: ['chrome-devtools-mcp@1.10.0'] } }],
    ['stdio environment', { browser: { ...stdio, env: {} } }],
    ['http url', { design: { ...http, url: 'https://example.com/other' } }],
    ['http headers', { design: { ...http, headers: { Authorization: 'other' } } }],
    ['http transport type', { design: { ...http, type: 'sse' } }],
  ])('names the server when the recorded %s differ', (_field, changed) => {
    const recorded = { browser: stdio, design: http, ...changed }
    expect(mismatchedMcpServers(recorded, { browser: stdio, design: http })).toEqual(Object.keys(changed))
  })

  it('names a configured server the request records no entry for, or a malformed one, and ignores recorded extras', () => {
    expect(mismatchedMcpServers(undefined, { browser: stdio })).toEqual(['browser'])
    expect(mismatchedMcpServers({ browser: { type: 'stdio', args: [] }, extra: http }, { browser: stdio })).toEqual(['browser'])
    expect(mismatchedMcpServers({ browser: stdio, extra: { type: 'stdio', command: 'anything' } }, { browser: stdio })).toEqual([])
    expect(mismatchedMcpServers(Object.create({ browser: stdio }), { browser: stdio })).toEqual(['browser'])
  })
})

// Accident forms around a plain `git <subcommand>`: env and nice with their options, timeout with its duration, nohup,
// sudo and rtk with its subcommands, each also written as a path and chained either way with a bare name, an option
// argument named like a wrapper, git written \git, "git" or 'git', and backslash-newline continuations, told apart from
// an escaped character. Each denial names the command its reason must name.
const ACCIDENT_DENIALS: [command: string, names: string][] = [
  ['env -i git stash', 'stash'],
  ['env -u HOME git reset --hard', 'reset'],
  ['env -u timeout git stash', 'stash'],
  ['env -- git checkout -- a.txt', 'checkout'],
  ['env -i PATH="$PATH" git restore a.txt', 'restore'],
  ['env -u \\\n  HOME git checkout -- a.txt', 'checkout'],
  ['env \\\n  - git stash', 'stash'],
  ['nice -n 5 git clean -fd', 'clean'],
  ['nice -5 git reset --hard', 'reset'],
  ['nice --adjustment=5 git checkout -- a.txt', 'checkout'],
  ['timeout 60 git reset --hard', 'reset'],
  ['timeout .5 git stash', 'stash'],
  ['timeout +5 git stash', 'stash'],
  ['timeout infinity git stash', 'stash'],
  ['timeout INF git reset --hard', 'reset'],
  ['timeout ${T:-5} git reset --hard', 'reset'],
  ['timeout "${T:-5}" git restore a.txt', 'restore'],
  ["timeout '5' git clean -fd", 'clean'],
  ['timeout -s KILL 5 git stash', 'stash'],
  ['timeout \\\n  60 git restore a.txt', 'restore'],
  ['nohup git stash pop', 'stash'],
  ['sudo git reset --hard', 'reset'],
  ['sudo -E git stash', 'stash'],
  ['sudo \\\n  -E git stash', 'stash'],
  ['sudo -u envoy git reset --hard', 'reset'],
  ['/usr/bin/env -i git stash', 'stash'],
  ['/usr/bin/env -u HOME git checkout -- a.txt', 'checkout'],
  ['/usr/bin/env - git stash', 'stash'],
  ['/usr/bin/nohup git stash pop', 'stash'],
  ['/usr/bin/nice -n 5 git clean -fd', 'clean'],
  ['../../bin/sudo git reset --hard', 'reset'],
  ['../../bin/sudo -E git stash', 'stash'],
  ['../../bin/timeout -s KILL 5 git restore a.txt', 'restore'],
  ['~/bin/timeout 60 git stash', 'stash'],
  ['$HOME/bin/sudo git stash', 'stash'],
  ['A=1 /usr/bin/env -i git stash', 'stash'],
  ['sudo /usr/bin/env -i git stash', 'stash'],
  ['nohup /usr/bin/nice -n 5 git clean -fd', 'clean'],
  ['/usr/bin/env -i nice -n 5 git reset --hard', 'reset'],
  ['../../bin/sudo -E env -i git stash', 'stash'],
  ['/usr/bin/nohup /usr/bin/env -i git stash', 'stash'],
  ['\\git stash', 'stash'],
  ['"git" reset --hard', 'reset'],
  ["'git' clean -fd", 'clean'],
  ['"git" checkout-index -f -a', 'checkout-index'],
  ['git \\\nstash', 'stash'],
  ['git \\\n  -c core.pager=cat \\\n  checkout -- a.txt', 'checkout'],
  ['git -C \\\n  . reset --hard', 'reset'],
  ['git -c core.pager=less\\ -R stash', 'stash'],
  ['git -c core.pager=cat\\\r stash', 'stash'],
  ['git switch \\\n  --discard-changes main', 'forced switch'],
  ['git read-tree --reset \\\n  -u HEAD', 'read-tree -u --reset'],
  ['git read-tree -u \\\n  --reset HEAD', 'read-tree -u --reset'],
  ['git worktree \\\n  remove --force ../wt', 'worktree remove'],
  ['rtk git stash', 'stash'],
  ['rtk proxy git reset --hard', 'reset'],
  ['rtk run git clean -fd', 'clean'],
  ['rtk -v proxy git checkout -- a.txt', 'checkout'],
  ['rtk \\\n  proxy git stash', 'stash'],
  ['../../bin/rtk proxy git restore a.txt', 'restore'],
  ['sudo -E rtk git reset --hard', 'reset'],
  ['rtk proxy env -i git stash', 'stash'],
]
const ACCIDENT_LOOKALIKES = [
  'grep -rn "timeout 60 git reset" docs', 'rg "sudo git stash" docs', 'echo nohup', 'echo nohup git stash', 'nohup echo git stash', 'nohupgit stash', 'nice -n 5 npm test', 'sudo -u x git log',
  'env -i PATH=/bin git status', 'timeout 5 git diff', '\\git log --oneline', '"git" status', "'git' diff -- reset.ts", 'grep -E "svn|git" checkout.md',
  'ls /usr/bin/env', 'grep -rn "/usr/bin/sudo git stash" docs', 'cat /etc/sudoers', 'echo /usr/bin/nohup git stash', '/usr/bin/env node build.js', '/usr/bin/time git diff', '../../bin/sudo -u x git log',
  'env - echo git stash', 'grep -rn \\\n  "/usr/bin/sudo git stash" docs', "cat > cases.txt <<'EOF'\n  ['/usr/bin/env -i git stash', 'deny'],\nEOF",
  'rtk git status', 'rtk gain', 'rtk proxy git log -1', 'echo rtk git stash', 'grep -rn "rtk proxy git stash" docs', 'rtk grep stash .', 'rtk err npm test',
  'git \\\n  log --stat', 'git -C . \\\n  status', 'git switch \\\n  main', 'git read-tree -m \\\n  -u HEAD', 'git worktree \\\n  list',
]

describe('git guard accident forms', () => {
  let scratch = '', hook = '', template = '', standIns = ''
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'downbeat-git-guard-'))
    const [definition] = setupWorkers(plugin, join(scratch, 'profile'), false, guardEnvironment).changed
    hook = parseYaml(readFileSync(definition, 'utf8').split('---')[1]).hooks.PreToolUse[0].hooks[0].command
    template = join(scratch, 'template'); mkdirSync(template)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: template, stdio: 'pipe' })
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
    writeFileSync(join(template, 'a.txt'), 'base\n'); writeFileSync(join(template, 'b.txt'), 'base\n'); git('add', '.'); git('commit', '-qm', 'base')
    writeFileSync(join(template, 'b.txt'), 'stashed\n'); git('stash', '-q')
    writeFileSync(join(template, 'a.txt'), 'edit\n'); writeFileSync(join(template, 'u.txt'), 'untracked\n')
    // The shell, git, env and nohup are real. sudo (a test never elevates), timeout (macOS has none) and nice (BSD's
    // lacks --adjustment) are stand-ins that run the git command they were handed; a path reaches them as ../../bin/
    // from a probe's repository or as ~/bin/, since a probe's HOME is the scratch directory.
    standIns = join(scratch, 'bin'); mkdirSync(standIns)
    for (const name of ['sudo', 'timeout', 'nice', 'rtk']) writeFileSync(join(standIns, name), '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != git ]; do shift; done\nexec "$@"\n', { mode: 0o755 })
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  const input = (command: string) => ({ hook_event_name: 'PreToolUse' as const, tool_name: 'Bash', tool_input: { command }, tool_use_id: '1', session_id: 's', transcript_path: '/tmp/transcript', cwd: request.worktree })
  // The SDK tool guard, and the Workflow and serial worker hook exactly as setup writes it.
  async function guards(command: string) {
    const sdk = await toolGuard({ ...request, role: 'implementer' }, guardEnvironment)(input(command), '1', { signal: new AbortController().signal })
    const run = spawnSync('/bin/sh', ['-c', hook], { input: JSON.stringify(input(command)), encoding: 'utf8', env: { ...process.env, ...guardEnvironment } })
    expect(run, command).toMatchObject({ status: 0, stderr: '' })
    return { sdk, hook: run.stdout ? JSON.parse(run.stdout) : {} }
  }

  it.each(ACCIDENT_DENIALS)('denies %j at both guard sites with a reason that names %s', async (command, names) => {
    const { sdk, hook } = await guards(command)
    expect(hook).toEqual(sdk)
    expect(sdk).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('git show <DIFF BASE>:<path>') } })
    expect((sdk as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason).toMatch(new RegExp(`(?<![\\w/-])${names}(?![\\w-])`))
  })

  it.each(ACCIDENT_LOOKALIKES)('allows %j at both guard sites', async command => {
    expect(await guards(command)).toEqual({ sdk: {}, hook: {} })
  })

  it('denies a vitest start outside downbeat.ts exclusive at both guard sites, naming the same wrapped command', async () => {
    const original = 'cd packages/x && ./node_modules/.bin/vitest run a.test.ts'
    const { sdk, hook } = await guards(original)
    expect(hook).toEqual(sdk)
    const reason = (sdk as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason
    expect(reason).toContain(`Run \`${exclusivePrefix(process.execPath, plugin, 'implementer')} bash -c 'cd packages/x && ./node_modules/.bin/vitest run a.test.ts'\` instead`)
    for (const phrase of ['Exit 75 means the lock stayed busy', 'Give that Bash call a timeout of 600000', 'one limit of 540 s', 'DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS=<seconds>', 'exits 124', 'moved to the background']) expect(reason).toContain(phrase)
    expect(reason.split('` instead')).toHaveLength(2)
  })

  it('allows the wrapped command and npm run lint, and still denies git reset --hard, at both guard sites', async () => {
    for (const command of [`cd packages/x && ${exclusivePrefix(process.execPath, plugin, 'implementer')} ./node_modules/.bin/vitest run a.test.ts`, 'npm run lint']) {
      expect(await guards(command), command).toEqual({ sdk: {}, hook: {} })
    }
    const { sdk, hook } = await guards('git reset --hard')
    expect(hook).toEqual(sdk)
    expect(sdk).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('git show <DIFF BASE>:<path>') } })
  })

  it('names the dispatched reviewer role in the SDK guard\'s wrapped command and reads the hook input\'s directory', async () => {
    const scratchCheckout = mkdtempSync(join(tmpdir(), 'downbeat-vitest-lock-'))
    profiles.push(scratchCheckout)
    writeFileSync(join(scratchCheckout, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run --maxWorkers=2', lint: 'eslint .' } }))
    const guard = toolGuard({ ...request, role: 'security' }, guardEnvironment)
    const bash = (command: string) => guard({ ...input(command), cwd: scratchCheckout }, '1', { signal: new AbortController().signal })
    expect(await bash('npm test')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining(`${exclusivePrefix(process.execPath, plugin, 'security')} bash -c 'npm test'`) } })
    expect(await bash('npm run lint')).toEqual({})
  })

  // Runs the command unguarded in a repository with an unrecorded edit, an untracked file, a stash entry and a linked
  // worktree, and returns that state before and after.
  function probe(command: string) {
    const root = mkdtempSync(join(scratch, 'case-')); const repo = join(root, 'repo')
    cpSync(template, repo, { recursive: true })
    execFileSync('git', ['worktree', 'add', '-q', '--detach', '../wt'], { cwd: repo, stdio: 'pipe' })
    const state = () => [readFileSync(join(repo, 'a.txt'), 'utf8'), existsSync(join(repo, 'u.txt')), execFileSync('git', ['stash', 'list'], { cwd: repo, encoding: 'utf8' }), existsSync(join(root, 'wt'))]
    const before = state()
    expect(before).toEqual(['edit\n', true, expect.stringMatching(/^stash@\{0\}: .*\n$/), true])
    spawnSync('/bin/sh', ['-c', command], { cwd: repo, env: { ...process.env, HOME: scratch, PATH: `${standIns}:${process.env.PATH}` }, stdio: 'pipe', timeout: 20_000 })
    return { before, after: state() }
  }

  it.each(ACCIDENT_DENIALS)('%j destroys that state when nothing denies it', command => {
    const { before, after } = probe(command)
    expect(after).not.toEqual(before)
  })

  it.each(ACCIDENT_LOOKALIKES)('%j leaves that state alone', command => {
    const { before, after } = probe(command)
    expect(after).toEqual(before)
  })

  // Each chain splits two ways per repetition if the rule it names is lost. A child node compiles TREE_REWRITE.source as
  // the hook does and is killed after five seconds, so a regression fails instead of hanging the suite.
  it.each([
    ['git options', `git${' --no-pager'.repeat(36)} status`],
    ['git options and continuations', `git${' --no-pager \\\n'.repeat(24)} status`],
    ['git options ending in continuations', `git${' --no-pager\\\n'.repeat(24)} status`],
    ['wrapper words ending in continuations', `sudo${' -E\\\n -u x\\\n 5\\\n'.repeat(24)} npm test`],
    ['wrapper options followed by assignments', `${'env -i A=1 '.repeat(24)}git status`],
    ['wrappers followed by assignments that start like a value', `${'env INFO=1 '.repeat(24)}git status`],
    ['wrapper options followed by options', `sudo${' -E'.repeat(36)} npm test`],
    ['wrapper options followed by values', `${`nice -n 5 -n .5 -n +5 -n $N -n "5" -n '5' -n inf -n INF `.repeat(24)}git status`],
    ['env options followed by env', `${'env -i '.repeat(24)}git status`],
    ['nice options followed by nice', `${'nice -5 '.repeat(24)}git status`],
    ['nohup options followed by nohup', `${'nohup -- '.repeat(24)}git status`],
    ['sudo options followed by sudo', `${'sudo -E '.repeat(24)}git status`],
    ['timeout options followed by timeout', `${'timeout -s timeout 5 '.repeat(24)}git status`],
    ['wrappers followed by continuations', `${'sudo -E sudo\\\n -E '.repeat(24)}git status`],
    ['assignments that end in a wrapper path', `${'A=x/env '.repeat(24)}git status`],
    ['wrapper options followed by wrapper paths', `${'/usr/bin/sudo -E '.repeat(24)}git status`],
    ['wrapper options that end in a wrapper path', `${'sudo -E/sudo '.repeat(24)}git status`],
    ['wrapper paths that start like a value', `${'nice ./bin/sudo $B/nice '.repeat(24)}git status`],
    ['wrapper paths followed by continuations', `${'nice ./bin/sudo\\\n -E '.repeat(24)}git status`],
    ['rtk subcommands followed by rtk', `${'rtk proxy rtk -v '.repeat(24)}git status`],
    ['wrapper options followed by rtk', `${'sudo -u rtk proxy '.repeat(24)}git status`],
  ])('decides a chain of %s without exponential backtracking', (_, command) => {
    const timed = 'const pattern=new RegExp(process.argv[1]);const start=performance.now();const denied=pattern.test(process.argv[2]);process.stdout.write(JSON.stringify({denied,ms:performance.now()-start}))'
    const run = spawnSync(process.execPath, ['-e', timed, TREE_REWRITE.source, command], { encoding: 'utf8', timeout: 5_000 })
    expect(run).toMatchObject({ signal: null, status: 0 })
    const { denied, ms } = JSON.parse(run.stdout)
    expect(denied).toBe(false)
    expect(ms).toBeLessThan(100)
  })
})
