import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import config from '../vitest.config.js'

const SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

describe('vitest.config.ts shim', () => {
  it('pins testTimeout at the committed 30s', () => {
    expect(config.test?.testTimeout).toBe(30_000)
  })

  it('preserves default collection and yields I/O between synchronous tests', () => {
    expect(Object.keys(config.test ?? {}).sort()).toEqual(['setupFiles', 'testTimeout'])
    expect(config.test?.setupFiles).toEqual(['./test/yield-io.ts'])
    expect(Object.keys(config).sort()).toEqual(['test'])
  })
})

describe('nested package.json test script', () => {
  it('is exactly `vitest run --poolOptions.forks.maxForks=4`, carrying no other argv that could narrow the suite', () => {
    const pkg = JSON.parse(readFileSync(join(SCRIPTS_DIR, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>
    }
    expect(pkg.scripts?.test).toBe('vitest run --poolOptions.forks.maxForks=4')
  })
})
