import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const ENTRY = join(PLUGIN, 'hooks', 'mods.ts')
const SPECIFIER = /^\s*(?:import|export)\s[^'"]*?\sfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm

const name = (path: string): string => relative(PLUGIN, path)

function specifiers(path: string): string[] {
  return [...readFileSync(path, 'utf8').matchAll(SPECIFIER)].map(match => match[1] ?? match[2] ?? '')
}

/** Every file the hooks module loads, entry first: what it imports by relative path, followed through each file. */
function moduleFiles(): string[] {
  const seen = [ENTRY]
  for (let index = 0; index < seen.length; index++) {
    if (!existsSync(seen[index]!)) continue
    for (const specifier of specifiers(seen[index]!)) {
      if (!specifier.startsWith('.')) continue
      const path = resolve(dirname(seen[index]!), specifier)
      if (!seen.includes(path)) seen.push(path)
    }
  }
  return seen
}

// The hooks module runs with no Node: it, and every file it imports, may import only the plugin's own files by
// relative path and 'claude-code'. The controller files it shares import nothing, so a Node import added to one
// fails here instead of leaving the mods unloaded in every session.
describe('the hooks module', () => {
  it('is the one module hooks.json names, beside the command hooks', () => {
    const manifest = JSON.parse(readFileSync(join(PLUGIN, 'hooks', 'hooks.json'), 'utf8'))
    expect(manifest.modules).toEqual(['./mods.ts'])
    expect(Object.keys(manifest.hooks).sort()).toEqual(['PreToolUse', 'SessionStart'])
  })

  it('imports only its own existing files and claude-code, never with import()', () => {
    const files = moduleFiles()
    expect(files.map(name)).toEqual(expect.arrayContaining(['hooks/mods.ts', 'mods/checkpoint/checkpoint.ts', 'mods/progress/progress.tsx']))
    for (const path of files) {
      expect(existsSync(path), name(path)).toBe(true)
      expect(name(path).startsWith('..'), name(path)).toBe(false)
      for (const specifier of specifiers(path)) expect(specifier.startsWith('.') || specifier === 'claude-code', `${name(path)} imports ${specifier}`).toBe(true)
      expect(readFileSync(path, 'utf8'), name(path)).not.toMatch(/\bimport\s*\(/)
    }
  })

  it('reaches the controller only through scripts/lib files that import nothing', () => {
    const shared = moduleFiles().filter(path => name(path).startsWith('scripts/'))
    expect(shared.map(name).sort()).toEqual(['scripts/lib/checkpoint-protocol.ts', 'scripts/lib/topology.ts'])
    for (const path of shared) expect(specifiers(path), name(path)).toEqual([])
  })
})
