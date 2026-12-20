import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { assertRolePolicy, type ModelChoice } from '../plan.js'

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (path: string) => readFileSync(resolve(plugin, path), 'utf8')

function frontmatter(path: string): Record<string, unknown> {
  const block = /^---\n([\s\S]*?)\n---\n/.exec(read(path))
  if (!block) throw new Error(`${path} has no frontmatter`)
  return parse(block[1]) as Record<string, unknown>
}

const markdown = (directory: string): string[] => readdirSync(resolve(plugin, directory), { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? markdown(`${directory}/${entry.name}`) : entry.name.endsWith('.md') ? [`${directory}/${entry.name}`] : [])
const commands = markdown('commands')
const agents = markdown('agents')
const skills = readdirSync(resolve(plugin, 'skills')).map(name => `skills/${name}/SKILL.md`)
const prompts = [...commands, ...agents, ...markdown('skills'), ...markdown('runtime')]
const browserServers = ['chrome-devtools', 'plugin_chrome-devtools-mcp_chrome-devtools', 'playwright', 'plugin_playwright_playwright']
const browserTools = browserServers.map(server => `mcp__${server}__*`)
const toolList = (value: unknown) => String(value).split(/,\s*/)
const configRead = '`npx tsx "<PLUGIN_ROOT>/scripts/downbeat.ts" config` (if it cannot run, read `orchestrate-plan.config.json` in `<PLUGIN_ROOT>`, `${CLAUDE_CONFIG_DIR:-~/.claude}`, then `<repo>/.claude`; later wins)'

describe('command, agent and skill surfaces', () => {
  it('parses every frontmatter block and describes every entry point', () => {
    for (const path of [...commands, ...agents, ...skills]) expect(frontmatter(path).description, path).toEqual(expect.any(String))
  })

  it('references only modules the plugin ships', () => {
    for (const path of prompts) {
      const text = read(path)
      for (const [module] of text.matchAll(/(?:runtime|commands)\/[\w/-]+\.md/g)) expect(existsSync(resolve(plugin, module)), `${path} → ${module}`).toBe(true)
    }
  })

  it('dispatches every plugin agent within the model policy', () => {
    const analysisNotDocumentation = ['<analysis, not documentation prose>']
    assertRolePolicy(agents.map(path => {
      const { model, effort } = frontmatter(path) as { model: string; effort: ModelChoice['effort'] }
      return { label: path, choice: { model, effort }, files: analysisNotDocumentation, security: false }
    }))
  })

  it('keeps the QA driver audit-only and grants it every supported browser server', () => {
    const tools = toolList(frontmatter('agents/role-qa-driver.md').tools)
    expect(tools.filter(tool => ['Edit', 'NotebookEdit', 'Agent', 'SlashCommand'].includes(tool))).toEqual([])
    expect(tools.filter(tool => tool.startsWith('mcp__'))).toEqual(browserTools)
    for (const path of ['commands/qa.md', 'commands/debug.md']) expect(toolList(frontmatter(path)['allowed-tools']), path).toEqual(expect.arrayContaining(browserTools))
  })

  it('reads settings from the config layers when the helper cannot run, never by installing dependencies', () => {
    for (const path of ['debug', 'learn', 'qa', 'research', 'ship'].map(name => `commands/${name}.md`)) {
      expect(read(path), path).toContain(configRead)
      expect(read(path), path).not.toMatch(/npm (ci|i|install)\b/)
    }
  })

  it('ranges a release from existing release tags and leaves starting a tag scheme or promoting a baseline to the user', () => {
    expect(read('agents/role-qa-driver.md')).toContain('else propose the screenshot as its baseline in the report; never write BASELINE_DIR')
    expect(read('commands/ship.md')).toContain('Release tags are ancestors of HEAD matching `v<semver>` or `<name>-v<semver>`')
    expect(read('commands/ship.md')).toContain('Range: from the newest release tag, else')
    expect(read('commands/ship.md')).toContain('only when release tags exist, in their scheme; otherwise ask once whether to start `v<ver>` or `<name>-v<ver>` (`--auto`: do not tag)')
  })

  // rtk's PreToolUse hook rewrites a command to the spelling on the right (`rtk rewrite "<command>"` prints it), and a
  // grant matches the rewritten command. Every narrow Bash grant is classified here before it ships.
  const RTK_SPELLING: Record<string, string> = { git: 'rtk git', 'npx tsx': 'rtk npx tsx', ls: 'rtk ls' }
  const NOT_REWRITTEN = ['node']
  it('pairs every narrow Bash grant of a command rtk rewrites with its rtk spelling, and only those', () => {
    for (const path of [...commands, ...agents, ...skills]) {
      const { 'allowed-tools': allowed, tools } = frontmatter(path)
      const prefixes = [allowed, tools].filter(value => value !== undefined).flatMap(toolList).flatMap(grant => /^Bash\((.+?)(?::\*| \*)\)$/.exec(grant)?.[1] ?? [])
      for (const prefix of prefixes) {
        const plain = Object.keys(RTK_SPELLING).find(command => RTK_SPELLING[command] === prefix)
        if (plain !== undefined) expect(prefixes, `${path}: Bash(${prefix}) without Bash(${plain})`).toContain(plain)
        else if (prefix in RTK_SPELLING) expect(prefixes, `${path}: Bash(${prefix}) without its rtk spelling`).toContain(RTK_SPELLING[prefix])
        else expect(NOT_REWRITTEN, `${path}: classify Bash(${prefix}) with rtk rewrite`).toContain(prefix)
      }
    }
  })

  it('suggests a /learn from a recurring finding only against its resolved prior and has no unattended path', () => {
    const learn = read('runtime/learn.md')
    expect(learn).toContain('a `recurring` blocker or major whose defect class matches the resolved prior finding its entry describes')
    expect(learn).not.toMatch(/--auto|questions\.md|run-dir/)
  })
})
