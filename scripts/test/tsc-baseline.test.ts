import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const scripts = resolve(__dirname, '..')
const compiler = join(scripts, 'node_modules', '.bin', 'tsc')

describe('typecheck', () => {
  it('compiles production code and tests without diagnostics', () => {
    const result = spawnSync(compiler, ['--noEmit', '-p', 'tsconfig.baseline-pin.json'], {
      cwd: scripts, encoding: 'utf8', timeout: 60_000,
    })
    expect(result.error).toBeUndefined()
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  })
})
