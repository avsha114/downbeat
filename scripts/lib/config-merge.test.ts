import { describe, it, expect } from 'vitest'
import { deepMerge, mergeConfigLayers, normalizeProfilePaths } from './config-merge.js'

const PLUGIN_DEFAULT_CONFIG = {
  baseBranch: 'main',
  mcp: { catalog: 'mcp-catalog.json', grantable: ['code-index'] },
  docs: { firstPattern: 'docs/first', secondPattern: 'docs/second' },
}
const PROJECT_OVERRIDE_CONFIG = {
  $comment: 'Project override of the doc paths.',
  docs: { firstPattern: 'project-docs/first', secondPattern: 'project-docs/second' },
}

describe('deepMerge', () => {
  it('merges nested objects key-by-key', () => {
    const base = { a: { x: 1, y: 2 } }
    const overlay = { a: { y: 3, z: 4 } }
    expect(deepMerge(base, overlay)).toEqual({ a: { x: 1, y: 3, z: 4 } })
  })

  it('replaces arrays wholesale -- never concatenates', () => {
    const base = { arr: [1, 2, 3] }
    const overlay = { arr: [9] }
    expect(deepMerge(base, overlay)).toEqual({ arr: [9] })
  })

  it('replaces scalars -- later wins', () => {
    expect(deepMerge({ a: 1 }, { a: 2 })).toEqual({ a: 2 })
  })

  it('a key absent from the overlay passes the base value through unchanged', () => {
    expect(deepMerge({ a: 1, b: 2 }, { a: 9 })).toEqual({ a: 9, b: 2 })
  })

  it('a non-object overlay (scalar) replaces the base wholesale, never merges field-by-field', () => {
    expect(deepMerge({ a: 1, b: 2 }, 5)).toBe(5)
  })

  it('a non-object overlay (array) replaces an object base wholesale', () => {
    expect(deepMerge({ a: 1 }, [1, 2])).toEqual([1, 2])
  })

  it('a non-object BASE with an object overlay merges as if the base were {}', () => {
    expect(deepMerge(5, { a: 1 })).toEqual({ a: 1 })
  })

  it('a null overlay value replaces the base value wholesale rather than merging into it', () => {
    expect(deepMerge({ a: { x: 1 } }, { a: null })).toEqual({ a: null })
  })

  it('leaves both input objects unmodified', () => {
    const base = { a: { x: 1 }, arr: [1, 2] }
    const overlay = { a: { y: 2 }, arr: [9] }
    deepMerge(base, overlay)
    expect(base).toEqual({ a: { x: 1 }, arr: [1, 2] })
    expect(overlay).toEqual({ a: { y: 2 }, arr: [9] })
  })
})

describe('mergeConfigLayers — three-layer later-wins (plugin < user < project)', () => {
  interface ThreeLayerCfg {
    docs: { firstPattern: string }
    baseBranch: string
    keep: string
    userOnly: boolean
  }

  it('project-scope wins over user-scope which wins over plugin defaults, per key', () => {
    const plugin = { docs: { firstPattern: 'plugin-docs' }, baseBranch: 'main', keep: 'plugin-only' }
    const user = { docs: { firstPattern: 'user-docs' }, userOnly: true }
    const project = { docs: { firstPattern: 'project-docs' } }
    const merged = mergeConfigLayers([plugin, user, project]) as ThreeLayerCfg
    expect(merged.docs.firstPattern).toBe('project-docs')
    expect(merged.userOnly).toBe(true)
    expect(merged.keep).toBe('plugin-only')
    expect(merged.baseBranch).toBe('main')
  })

  it('degenerate: zero layers merges to an empty object', () => {
    expect(mergeConfigLayers([])).toEqual({})
  })

  interface DocsShapedCfg {
    docs: { firstPattern: string; secondPattern: string }
    mcp: unknown
  }

  it('a project override wins its overridden doc-path keys and inherits the other plugin defaults', () => {
    const merged = mergeConfigLayers([PLUGIN_DEFAULT_CONFIG, PROJECT_OVERRIDE_CONFIG]) as DocsShapedCfg
    expect(merged.docs.firstPattern).toBe(PROJECT_OVERRIDE_CONFIG.docs.firstPattern)
    expect(merged.docs.secondPattern).toBe(PROJECT_OVERRIDE_CONFIG.docs.secondPattern)
    expect(merged.mcp).toEqual(PLUGIN_DEFAULT_CONFIG.mcp)
  })
})

describe('normalizeProfilePaths', () => {
  it('rewrites a value starting "~/.claude/" to "<profileDir>/..."', () => {
    const cfg = { section: { notesPath: '~/.claude/notes.md' } }
    expect(normalizeProfilePaths(cfg, '/custom/profile')).toEqual({
      section: { notesPath: '/custom/profile/notes.md' },
    })
  })

  it('rewrites a value starting "$HOME/.claude/" the same way', () => {
    const cfg = { section: { rulesPath: '$HOME/.claude/rules.md' } }
    expect(normalizeProfilePaths(cfg, '/custom/profile')).toEqual({
      section: { rulesPath: '/custom/profile/rules.md' },
    })
  })

  it('does NOT rewrite a value that merely contains "~/.claude/" without starting with it', () => {
    const cfg = { some: { path: 'docs/notes-about-~/.claude/are-not-a-profile-path.md' } }
    expect(normalizeProfilePaths(cfg, '/custom/profile')).toEqual(cfg)
  })

  it('does NOT rewrite bare "~/.claude" or a sibling profile dir such as "~/.claude-other/"', () => {
    const cfg = {
      bare: '~/.claude',
      sibling: '~/.claude-other/rules.md',
      home: '$HOME/.claude-alt/notes.md',
    }
    expect(normalizeProfilePaths(cfg, '/custom/profile')).toEqual(cfg)
  })

  it('is a no-op over a project override that pins no profile path', () => {
    expect(normalizeProfilePaths(PROJECT_OVERRIDE_CONFIG, '/custom/profile')).toEqual(PROJECT_OVERRIDE_CONFIG)
  })

  it('leaves non-string values (numbers, booleans) untouched while still recursing into nested objects', () => {
    const cfg = { section: { enabled: true, count: 30, nested: { limit: 5000 } } }
    expect(normalizeProfilePaths(cfg, '/custom/profile')).toEqual(cfg)
  })

  it('recurses into an array of profile-path strings, normalizing each element independently', () => {
    const cfg = {
      paths: [
        '~/.claude/notes/first.md',
        'docs/notes/local.md',
        '~/.claude/notes/second.md',
      ],
    }
    expect(normalizeProfilePaths(cfg, '/custom/profile')).toEqual({
      paths: [
        '/custom/profile/notes/first.md',
        'docs/notes/local.md',
        '/custom/profile/notes/second.md',
      ],
    })
  })

  it('recurses into objects nested inside arrays, normalizing their string values', () => {
    const cfg = { refs: [{ path: '~/.claude/a.md' }, { path: 'docs/b.md', depth: 2 }] }
    expect(normalizeProfilePaths(cfg, '/custom/profile')).toEqual({
      refs: [{ path: '/custom/profile/a.md' }, { path: 'docs/b.md', depth: 2 }],
    })
  })
})

describe('deepMerge / normalizeProfilePaths — "__proto__" hardening', () => {
  it('a JSON-sourced "__proto__" key merges as a real own property, never as a prototype-chain mutation', () => {
    const overlay = JSON.parse('{"__proto__": {"polluted": true}}')
    const merged = deepMerge({}, overlay) as Record<string, unknown>
    expect(Object.hasOwn(merged, '__proto__')).toBe(true)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('normalizeProfilePaths preserves a "__proto__" key as an own property and still normalizes paths inside its value', () => {
    const cfg = JSON.parse('{"__proto__": {"path": "~/.claude/x.md"}}')
    const out = normalizeProfilePaths(cfg, '/custom/profile') as Record<string, unknown>
    expect(Object.hasOwn(out, '__proto__')).toBe(true)
    const protoValue = (out as { __proto__: unknown }).__proto__ as Record<string, unknown>
    expect(protoValue).toEqual({ path: '/custom/profile/x.md' })
  })
})

describe('deepMerge / normalizeProfilePaths — a "__proto__" key is never re-armable via Object.assign', () => {
  it('Object.assign(freshObject, deepMerge result) does not repoint freshObject\'s own prototype', () => {
    const overlay = JSON.parse('{"a": 1, "__proto__": {"polluted": true}}')
    const merged = deepMerge({}, overlay) as Record<string, unknown>
    const consumer = Object.assign({}, merged)
    expect(Object.getPrototypeOf(consumer)).toBe(Object.prototype)
    expect((consumer as Record<string, unknown>).polluted).toBeUndefined()
    expect(consumer.a).toBe(1)
  })

  it('merges "__proto__" as a non-enumerable own key -- found by Object.hasOwn, absent from Object.keys and JSON.stringify', () => {
    const merged = deepMerge({}, JSON.parse('{"__proto__": {"x": 1}}')) as Record<string, unknown>
    expect(Object.hasOwn(merged, '__proto__')).toBe(true)
    expect(Object.keys(merged)).not.toContain('__proto__')
    expect(JSON.parse(JSON.stringify(merged))).not.toHaveProperty('__proto__')
  })

  it('a "__proto__" key introduced by the first of three layers survives to the final merged result', () => {
    const layer1 = JSON.parse('{"__proto__": {"tag": "from-layer-1"}}')
    const layer2 = { unrelated: 'layer-2-value' }
    const layer3 = { unrelated: 'layer-3-wins' }
    const merged = mergeConfigLayers([layer1, layer2, layer3]) as Record<string, unknown>
    expect(Object.hasOwn(merged, '__proto__')).toBe(true)
    expect(merged.unrelated).toBe('layer-3-wins')
    const consumer = Object.assign({}, merged)
    expect(Object.getPrototypeOf(consumer)).toBe(Object.prototype)
  })

  it('normalizeProfilePaths preserves the non-enumerable "__proto__" posture after merge-then-normalize', () => {
    const merged = mergeConfigLayers([JSON.parse('{"__proto__": {"path": "~/.claude/x.md"}}')]) as Record<string, unknown>
    const normalized = normalizeProfilePaths(merged, '/custom/profile') as Record<string, unknown>
    expect(Object.hasOwn(normalized, '__proto__')).toBe(true)
    const consumer = Object.assign({}, normalized)
    expect(Object.getPrototypeOf(consumer)).toBe(Object.prototype)
  })
})

describe('deepMerge / normalizeProfilePaths — an overlay "__proto__" key never re-arms via prototype-chain lookup on the base', () => {
  it('a "__proto__" overlay value merges with only the literal overlay\'s own keys, never Object.prototype\'s builtins', () => {
    const base = { section: { keep: 1 } }
    const overlay = JSON.parse('{"section":{"__proto__":{"child":{"value":"x"}}}}')
    const merged = mergeConfigLayers([base, overlay]) as Record<string, unknown>
    const mergedSection = merged.section as Record<string, unknown>
    expect(Object.hasOwn(mergedSection, '__proto__')).toBe(true)
    const protoValue = (mergedSection as { __proto__: unknown }).__proto__ as Record<string, unknown>
    expect(Object.getOwnPropertyNames(protoValue)).toEqual(['child'])
    expect(Object.hasOwn(protoValue, 'toString')).toBe(false)
    expect(Object.hasOwn(protoValue, 'hasOwnProperty')).toBe(false)
  })

  it('a top-level "__proto__" overlay against an empty base does not leak Object.prototype into the merged result', () => {
    const merged = deepMerge({}, JSON.parse('{"__proto__": {"polluted": true}}')) as Record<string, unknown>
    const protoValue = (merged as { __proto__: unknown }).__proto__ as Record<string, unknown>
    expect(Object.getOwnPropertyNames(protoValue)).toEqual(['polluted'])
  })
})
