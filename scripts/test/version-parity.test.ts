import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/** The plugin's folder, which is the repository root and holds the marketplace that lists it. */
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PLUGIN_MANIFEST = join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json')

const MARKETPLACE_ROOT = PLUGIN_ROOT
const MARKETPLACE_MANIFEST = join(MARKETPLACE_ROOT, '.claude-plugin', 'marketplace.json')

const TARGET_VERSION = '1.1.0'
const PREVIOUS_VERSION = '1.0.0'

interface PluginEntry {
  name: string
  version: string
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function stringField(doc: unknown, field: string, where: string): string {
  if (typeof doc !== 'object' || doc === null || !(field in doc)) throw new Error(`${where}: missing "${field}"`)
  const value = (doc as Record<string, unknown>)[field]
  if (typeof value !== 'string') throw new Error(`${where}: "${field}" is ${typeof value}, not a string`)
  return value
}

function rawPluginArray(marketplace: unknown): unknown[] {
  if (typeof marketplace !== 'object' || marketplace === null || !('plugins' in marketplace)) {
    throw new Error('marketplace.json: missing "plugins"')
  }
  const raw = (marketplace as Record<string, unknown>).plugins
  if (!Array.isArray(raw)) throw new Error('marketplace.json: "plugins" is not an array')
  return raw
}

function pluginEntries(marketplace: unknown): PluginEntry[] {
  return rawPluginArray(marketplace).map((entry, i) => ({
    name: stringField(entry, 'name', `marketplace.json plugins[${i}]`),
    version: stringField(entry, 'version', `marketplace.json plugins[${i}]`),
  }))
}

function versionOfPluginNamed(marketplace: unknown, name: string): string {
  const matches = pluginEntries(marketplace).filter((p) => p.name === name)
  if (matches.length !== 1) throw new Error(`marketplace.json: expected exactly one plugin named "${name}", found ${matches.length}`)
  return matches[0].version
}

function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v)
    if (m === null) throw new Error(`not a three-component version: "${v}"`)
    return [Number(m[1]), Number(m[2]), Number(m[3])]
  }
  const [x, y] = [parse(a), parse(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
  return 0
}

const PLUGIN_DOC = readJson(PLUGIN_MANIFEST)
const MARKETPLACE_DOC = readJson(MARKETPLACE_MANIFEST)

describe('version', () => {
  it('plugin.json and the downbeat entry of marketplace.json carry the same version', () => {
    const pluginVersion = stringField(PLUGIN_DOC, 'version', 'plugin.json')
    const marketplaceVersion = versionOfPluginNamed(MARKETPLACE_DOC, 'downbeat')

    expect(marketplaceVersion, 'the two manifests must move together').toBe(pluginVersion)
    expect(pluginVersion).toBe(TARGET_VERSION)
    expect(marketplaceVersion).toBe(TARGET_VERSION)
  })

  it('the version moves strictly forward', () => {
    const pluginVersion = stringField(PLUGIN_DOC, 'version', 'plugin.json')
    expect(compareVersions(pluginVersion, PREVIOUS_VERSION)).toBe(1)
  })

  it('the marketplace lists downbeat alone', () => {
    expect(pluginEntries(MARKETPLACE_DOC).map((p) => p.name)).toEqual(['downbeat'])
  })

  it('plugin.json names the plugin "downbeat", the key the marketplace lookup uses', () => {
    expect(stringField(PLUGIN_DOC, 'name', 'plugin.json')).toBe('downbeat')
  })

  it("the downbeat marketplace entry's source path resolves to the directory holding plugin.json", () => {
    const entry = rawPluginArray(MARKETPLACE_DOC).find(
      (e) => stringField(e, 'name', 'marketplace.json plugins[]') === 'downbeat',
    )
    const source = stringField(entry, 'source', 'marketplace.json downbeat entry')
    expect(resolve(MARKETPLACE_ROOT, source)).toBe(PLUGIN_ROOT)
  })

  it('marketplace plugin names are unique', () => {
    const names = pluginEntries(MARKETPLACE_DOC).map((p) => p.name)
    expect(new Set(names).size).toBe(names.length)
  })
})

describe('versionOfPluginNamed', () => {
  it('resolves by name, not by position, when entries are reordered', () => {
    const plugins = [
      { name: 'first', version: '1.1.1' },
      { name: 'downbeat', version: '2.2.2' },
      { name: 'last', version: '3.3.3' },
    ]
    expect(versionOfPluginNamed({ plugins }, 'downbeat')).toBe('2.2.2')
    expect(versionOfPluginNamed({ plugins: [...plugins].reverse() }, 'downbeat')).toBe('2.2.2')
  })

  it('throws when the named plugin is absent or listed more than once', () => {
    const doc = { plugins: [{ name: 'dup', version: '1.0.0' }, { name: 'dup', version: '2.0.0' }] }
    expect(() => versionOfPluginNamed(doc, 'ghost')).toThrow('expected exactly one plugin named "ghost", found 0')
    expect(() => versionOfPluginNamed(doc, 'dup')).toThrow('found 2')
  })
})

describe('compareVersions', () => {
  it('orders components numerically, so 0.10.0 sorts after 0.9.0', () => {
    expect(compareVersions('0.10.0', '0.9.0')).toBe(1)
    expect(compareVersions('0.9.0', '0.10.0')).toBe(-1)
    expect(compareVersions('0.9.0', '0.9.0')).toBe(0)
  })

  it('rejects anything but exactly three numeric components', () => {
    for (const bad of ['1.2', '1.2.3.4', 'v1.2.3', '1.2.3-rc.1', '', '1.2.x']) {
      expect(() => compareVersions(bad, '0.0.0')).toThrow(`not a three-component version: "${bad}"`)
    }
  })
})
