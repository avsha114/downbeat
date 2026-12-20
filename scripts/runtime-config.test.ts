import { describe, expect, it, afterAll } from 'vitest'
import { spawnSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultConfigLayers, loadConfig, resolveMcpBlock, resolvedConfig } from './runtime-config.js'
const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
const MADE: string[] = []
function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  MADE.push(d)
  return d
}
afterAll(() => {
  for (const d of MADE) rmSync(d, { recursive: true, force: true })
})

function fakeCatalogRoot(rawCatalogContent: string): { scriptDir: string; block: { catalog: string; grantable: string[] } } {
  const root = mkTmp('config-catalog-')
  writeFileSync(join(root, 'mcp-catalog.json'), rawCatalogContent)
  return { scriptDir: join(root, 'scripts'), block: { catalog: 'mcp-catalog.json', grantable: ['x'] } }
}

describe('runtime config — mcp block shape validation', () => {
  it('rejects an mcp block that is not an object', () => {
    expect(() => resolveMcpBlock(null, SCRIPTS_DIR)).toThrow(/"mcp" block must be an object/)
    expect(() => resolveMcpBlock(['catalog'], SCRIPTS_DIR)).toThrow(/"mcp" block must be an object/)
  })

  it('rejects a catalog value that is not a string path', () => {
    expect(() => resolveMcpBlock({ catalog: 42 }, SCRIPTS_DIR)).toThrow(/"mcp.catalog" must be a string path/)
    expect(() => resolveMcpBlock({}, SCRIPTS_DIR)).toThrow(/"mcp.catalog" must be a string path/)
  })

  it('rejects a grantable value that is not a string array', () => {
    const { scriptDir } = fakeCatalogRoot(JSON.stringify({ x: { type: 'http', url: 'https://example.test' } }))
    expect(() => resolveMcpBlock({ catalog: 'mcp-catalog.json', grantable: [1] }, scriptDir)).toThrow(
      /"mcp.grantable" must be an array of strings/,
    )
  })
})

describe('runtime config — catalog entry shape validation', () => {
  it('a null catalog entry is rejected', () => {
    const { scriptDir, block } = fakeCatalogRoot(JSON.stringify({ x: null }))
    expect(() => resolveMcpBlock(block, scriptDir)).toThrow(/not a recognized MCP server config/)
  })

  it('a bare-string catalog entry ("not-even-an-object") is rejected', () => {
    const { scriptDir, block } = fakeCatalogRoot(JSON.stringify({ x: 'not-even-an-object' }))
    expect(() => resolveMcpBlock(block, scriptDir)).toThrow(/not a recognized MCP server config/)
  })

  it('an http entry with a non-http(s) scheme (file://) is rejected', () => {
    const { scriptDir, block } = fakeCatalogRoot(JSON.stringify({ x: { type: 'http', url: 'file:///etc/passwd' } }))
    expect(() => resolveMcpBlock(block, scriptDir)).toThrow(/not a recognized MCP server config/)
  })

  it('an http entry whose url does not even parse is rejected', () => {
    const { scriptDir, block } = fakeCatalogRoot(JSON.stringify({ x: { type: 'http', url: 'not a url at all' } }))
    expect(() => resolveMcpBlock(block, scriptDir)).toThrow(/not a recognized MCP server config/)
  })

  it('a stdio entry missing "command" is rejected', () => {
    const { scriptDir, block } = fakeCatalogRoot(JSON.stringify({ x: { type: 'stdio', args: [], env: {} } }))
    expect(() => resolveMcpBlock(block, scriptDir)).toThrow(/not a recognized MCP server config/)
  })

  it('a well-formed stdio entry and a well-formed http entry both pass', () => {
    const { scriptDir, block } = fakeCatalogRoot(
      JSON.stringify({ a: { type: 'stdio', command: 'npx', args: ['x'], env: {} }, b: { type: 'http', url: 'https://example.test' } }),
    )
    expect(() => resolveMcpBlock(block, scriptDir)).not.toThrow()
  })
})

describe('runtime config — bounded, non-leaking catalog read', () => {
  it(
    'an oversized catalog file is refused rather than read in full',
    () => {
      const huge = JSON.stringify({ x: { type: 'http', url: 'https://example.test/' + 'a'.repeat(2_000_000) } })
      const { scriptDir, block } = fakeCatalogRoot(huge)
      expect(() => resolveMcpBlock(block, scriptDir)).toThrow(/exceeds the .* limit/)
    },
    3000,
  )

  it('a malformed catalog file never echoes its own content in the thrown error', () => {
    const secret = 'ANTHROPIC_SECRET_TOKEN_XYZ123 is not JSON at all'
    const { scriptDir, block } = fakeCatalogRoot(secret)
    let threw: Error | null = null
    try {
      resolveMcpBlock(block, scriptDir)
    } catch (e) {
      threw = e as Error
    }
    expect(threw).not.toBeNull()
    expect(threw?.message ?? '').not.toContain('ANTHROPIC_SECRET_TOKEN_XYZ123')
  })

  it(
    'a FIFO at the catalog path is refused promptly instead of blocking on open or read',
    () => {
      const root = mkTmp('config-catalog-')
      const fifoPath = join(root, 'mcp-catalog.json')
      const mk = spawnSync('mkfifo', [fifoPath])
      expect(mk.status).toBe(0)
      const scriptDir = join(root, 'scripts')
      const block = { catalog: 'mcp-catalog.json', grantable: ['x'] }
      const start = Date.now()
      expect(() => resolveMcpBlock(block, scriptDir)).toThrow(/not a regular file/)
      expect(Date.now() - start).toBeLessThan(2000)
    },
    3000,
  )
})

describe('runtime config — TOCTOU: the realpath verified at containment-check time is what actually gets read', () => {
  it('reading through an intermediate symlink still returns the correct, contained content (baseline correctness)', () => {
    const root = mkTmp('config-catalog-')
    writeFileSync(join(root, 'real-catalog.json'), JSON.stringify({ x: { type: 'stdio', command: 'npx', args: ['y'], env: {} } }))
    symlinkSync(join(root, 'real-catalog.json'), join(root, 'mcp-catalog.json'))
    const scriptDir = join(root, 'scripts')
    const block = { catalog: 'mcp-catalog.json', grantable: ['x'] }
    const resolved = resolveMcpBlock(block, scriptDir)
    expect(Object.keys(resolved.catalog)).toEqual(['x'])
  })

  it(
    'a symlink flipped between inside and outside targets never yields a successful read of the outside content',
    async () => {
      const root = mkTmp('config-catalog-')
      const inside = join(root, 'inside-catalog.json')
      writeFileSync(inside, JSON.stringify({ x: { type: 'stdio', command: 'npx', args: ['inside'], env: {} } }))
      const outsideDir = mkTmp('config-outside-')
      const outside = join(outsideDir, 'outside-catalog.json')
      writeFileSync(outside, JSON.stringify({ x: { type: 'stdio', command: 'npx', args: ['outside'], env: {} } }))
      const linkPath = join(root, 'mcp-catalog.json')
      symlinkSync(inside, linkPath)

      const flipper = spawn('sh', ['-c', `while true; do ln -sfn "${inside}" "${linkPath}"; ln -sfn "${outside}" "${linkPath}"; done`])
      try {
        const scriptDir = join(root, 'scripts')
        const block = { catalog: 'mcp-catalog.json', grantable: ['x'] }
        const deadline = Date.now() + 500
        let sawOutside = false
        let attempts = 0
        while (Date.now() < deadline) {
          attempts++
          try {
            const resolved = resolveMcpBlock(block, scriptDir)
            const entry = resolved.catalog.x as { args: string[] }
            if (entry.args[0] === 'outside') sawOutside = true
          } catch {
            // a containment refusal is a legitimate race outcome; only an outside SUCCESS is a bug
          }
        }
        expect(attempts).toBeGreaterThan(0)
        expect(sawOutside).toBe(false)
      } finally {
        flipper.kill()
      }
    },
    5000,
  )
})

describe('runtime config — layered resolution', () => {
  const CATALOG = { x: { type: 'http', url: 'https://example.test' } }
  function scopes(layers: { plugin: object; user?: object; project?: object }) {
    const pluginRoot = mkTmp('config-plugin-')
    writeFileSync(join(pluginRoot, 'orchestrate-plan.config.json'), JSON.stringify(layers.plugin))
    writeFileSync(join(pluginRoot, 'mcp-catalog.json'), JSON.stringify(CATALOG))
    const profileDir = mkTmp('config-profile-')
    if (layers.user) writeFileSync(join(profileDir, 'orchestrate-plan.config.json'), JSON.stringify(layers.user))
    const repository = mkTmp('config-repo-')
    if (layers.project) {
      mkdirSync(join(repository, '.claude'))
      writeFileSync(join(repository, '.claude', 'orchestrate-plan.config.json'), JSON.stringify(layers.project))
    }
    return { scriptDir: join(pluginRoot, 'scripts'), profileDir, repository }
  }
  const PLUGIN = {
    $schema: './orchestrate-plan.config.schema.json',
    baseBranch: 'main',
    docs: { researchDirPattern: 'docs/dev/research', learningsDirPattern: 'docs/dev/learnings' },
    qa: { reportDir: 'qa/reports', regressionDir: 'tests/regression' },
    parentCompaction: { enabled: true, minParentTokens: 350000 },
    guards: { vitest: { enabled: true, maxWorkers: 4 } },
  }

  it('merges plugin default, then user, then project, each later layer winning per key', () => {
    const { scriptDir, profileDir, repository } = scopes({
      plugin: PLUGIN,
      user: { baseBranch: 'develop', parentCompaction: { enabled: false }, guards: { vitest: { maxWorkers: 2 } } },
      project: { baseBranch: 'trunk', qa: { reportDir: 'reports/qa' }, guards: { vitest: { enabled: false } } },
    })
    expect(resolvedConfig(repository, scriptDir, profileDir)).toEqual({
      baseBranch: 'trunk',
      docs: { researchDirPattern: 'docs/dev/research', learningsDirPattern: 'docs/dev/learnings' },
      qa: { reportDir: 'reports/qa', regressionDir: 'tests/regression' },
      parentCompaction: { enabled: false, minParentTokens: 350000 },
      guards: { vitest: { enabled: false, maxWorkers: 2 } },
    })
  })

  it('drops notes and unknown keys that the plugin default does not declare, at every depth', () => {
    const { scriptDir, profileDir, repository } = scopes({
      plugin: PLUGIN,
      user: { _doc: 'a note', unknownBlock: { anything: {} }, anotherBlock: { x: {} } },
      project: { $comment: 'pins docs', docs: { unknownPattern: 'docs/unknown', researchDirPattern: 'notes/research' }, parentCompaction: { _doc: 'x' } },
    })
    const config = resolvedConfig(repository, scriptDir, profileDir)
    expect(Object.keys(config).sort()).toEqual(['baseBranch', 'docs', 'guards', 'parentCompaction', 'qa'])
    expect(config.docs).toEqual({ researchDirPattern: 'notes/research', learningsDirPattern: 'docs/dev/learnings' })
    expect(config.parentCompaction).toEqual({ enabled: true, minParentTokens: 350000 })
  })

  it('resolves to the plugin default alone when a layer sets only an unknown top-level key', () => {
    const { scriptDir, profileDir, repository } = scopes({ plugin: PLUGIN, project: { unknownBlock: { enabled: false } } })
    const { $schema, ...declared } = PLUGIN
    expect(resolvedConfig(repository, scriptDir, profileDir)).toEqual(declared)
  })

  it('finds the project layer from a subdirectory through the downbeat.ts config command', () => {
    const repository = mkTmp('config-cli-')
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repository })
    mkdirSync(join(repository, '.claude')); mkdirSync(join(repository, 'src', 'deep'), { recursive: true })
    writeFileSync(join(repository, '.claude', 'orchestrate-plan.config.json'), JSON.stringify({ baseBranch: 'trunk' }))
    const result = spawnSync(join(SCRIPTS_DIR, 'node_modules', '.bin', 'tsx'), [join(SCRIPTS_DIR, 'downbeat.ts'), 'config'], { cwd: join(repository, 'src', 'deep'), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: mkTmp('config-profile-') } })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ baseBranch: 'trunk', mcp: { catalog: 'mcp-catalog.json' } })
  })

  it('resolves a shipped block, a project override winning per key and an unknown key under it dropped', () => {
    expect(resolvedConfig(mkTmp('config-repo-'), SCRIPTS_DIR, mkTmp('config-profile-')).parentCompaction).toEqual({ enabled: true, minParentTokens: 350000 })
    const repository = mkTmp('config-repo-')
    mkdirSync(join(repository, '.claude'))
    writeFileSync(join(repository, '.claude', 'orchestrate-plan.config.json'), JSON.stringify({ parentCompaction: { enabled: false, minParentTokns: 1 } }))
    expect(resolvedConfig(repository, SCRIPTS_DIR, mkTmp('config-profile-')).parentCompaction).toEqual({ enabled: false, minParentTokens: 350000 })
  })

  it('keeps an override whose type differs from the default instead of hiding it', () => {
    const { scriptDir, profileDir, repository } = scopes({ plugin: PLUGIN, project: { parentCompaction: false } })
    expect(resolvedConfig(repository, scriptDir, profileDir).parentCompaction).toBe(false)
  })

  it('rewrites ~/.claude/ and $HOME/.claude/ values to the active profile directory', () => {
    const { scriptDir, profileDir, repository } = scopes({ plugin: PLUGIN, user: { docs: { learningsDirPattern: '~/.claude/learnings' }, qa: { reportDir: '$HOME/.claude/qa' } } })
    const config = resolvedConfig(repository, scriptDir, profileDir)
    expect((config.docs as Record<string, unknown>).learningsDirPattern).toBe(`${profileDir}/learnings`)
    expect((config.qa as Record<string, unknown>).reportDir).toBe(`${profileDir}/qa`)
  })

  it('refuses to resolve without the plugin default, even when other layers exist', () => {
    const { scriptDir, profileDir, repository } = scopes({ plugin: PLUGIN, user: { baseBranch: 'develop' } })
    rmSync(join(scriptDir, '..', 'orchestrate-plan.config.json'))
    expect(() => resolvedConfig(repository, scriptDir, profileDir)).toThrow(/No Downbeat configuration found at/)
  })

  it('names an unparseable layer without echoing its content', () => {
    const { scriptDir, profileDir, repository } = scopes({ plugin: PLUGIN })
    writeFileSync(join(profileDir, 'orchestrate-plan.config.json'), 'SECRET_VALUE_42 {')
    let message = ''
    try {
      resolvedConfig(repository, scriptDir, profileDir)
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toMatch(/cannot parse config scope .*orchestrate-plan\.config\.json: not valid JSON/)
    expect(message).not.toContain('SECRET_VALUE_42')
  })

  it('loadConfig resolves only the mcp block, honoring the project grantable override', () => {
    const { scriptDir, profileDir, repository } = scopes({
      plugin: { ...PLUGIN, mcp: { catalog: 'mcp-catalog.json', grantable: [] } },
      project: { mcp: { grantable: ['x'] } },
    })
    const config = loadConfig(defaultConfigLayers({ plan: '', configs: [], profileDir }, repository, scriptDir), profileDir, scriptDir)
    expect(config).toEqual({ mcp: { grantable: ['x'], catalog: CATALOG } })
  })
})
