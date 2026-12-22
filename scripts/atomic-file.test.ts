import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, closeSync: vi.fn(actual.closeSync), linkSync: vi.fn(actual.linkSync), renameSync: vi.fn(actual.renameSync), writeSync: vi.fn(actual.writeSync) }
})

import { closeSync, linkSync, renameSync, writeSync } from 'node:fs'
import { createAtomicFile, WriteFailure, writeAtomicFile } from './atomic-file.js'
const TEMP_DIRS: string[] = []
afterAll(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true })
})

function scaffold(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  TEMP_DIRS.push(root)
  return root
}

function assertWriteFailure(err: unknown): asserts err is WriteFailure {
  if (!(err instanceof WriteFailure)) throw new Error(`expected a WriteFailure, got ${String(err)}`)
}

describe('writeAtomicFile — concurrency & idempotency', () => {
  it('wx rejects a pre-created temp path rather than following or truncating it (CWE-377 class)', () => {
    const dir = scaffold('write-atomic-wx-')
    const dest = join(dir, 'target.json')
    const suffix = 'deadbeef1234'
    const tmpPath = join(dir, `.target.json.${suffix}.tmp`)
    writeFileSync(tmpPath, 'PRE-EXISTING')
    let thrown: unknown
    try {
      writeAtomicFile(dest, 'NEW CONTENT', { tempSuffix: suffix })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(WriteFailure)
    assertWriteFailure(thrown)
    expect(thrown.code).toBe('EEXIST')
    expect(readFileSync(tmpPath, 'utf8')).toBe('PRE-EXISTING')
    expect(existsSync(dest)).toBe(false)
  })

  it('two successive writes with no tempSuffix override pick different random temp suffixes', () => {
    const dir = scaffold('write-atomic-suffix-')
    const dest = join(dir, 'target.json')
    function captureTempName(): string {
      const entries = readdirSync(dir).filter((name) => name.startsWith('.target.json.') && name.endsWith('.tmp'))
      expect(entries.length).toBe(1)
      return entries[0]
    }
    const seen: string[] = []
    writeAtomicFile(dest, 'first', { beforeRename: () => seen.push(captureTempName()) })
    writeAtomicFile(dest, 'second', { beforeRename: () => seen.push(captureTempName()) })
    expect(seen.length).toBe(2)
    expect(seen[0]).not.toBe(seen[1])
  })

  it('a reader before the rename observes the old document in full; after the rename it observes the new document in full', () => {
    const dir = scaffold('write-atomic-reader-')
    const dest = join(dir, 'target.json')
    const oldContent = JSON.stringify({ v: 'old', pad: 'x'.repeat(2000) })
    writeFileSync(dest, oldContent)
    const newContent = JSON.stringify({ v: 'new', pad: 'y'.repeat(2000) })
    let observedDuringWrite: string | undefined
    writeAtomicFile(dest, newContent, {
      beforeRename: () => {
        observedDuringWrite = readFileSync(dest, 'utf8')
      },
    })
    expect(observedDuringWrite).toBe(oldContent)
    expect(readFileSync(dest, 'utf8')).toBe(newContent)
  })

  it('maps a cross-filesystem rename failure (EXDEV) to a WriteFailure carrying the errno only, removing the temp file', () => {
    const dir = scaffold('write-atomic-exdev-')
    const dest = join(dir, 'target.json')
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted, rename /a -> /b'), { code: 'EXDEV' })
    })
    let thrown: unknown
    try {
      writeAtomicFile(dest, 'content', { tempSuffix: 'exdevtest' })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(WriteFailure)
    assertWriteFailure(thrown)
    expect(thrown.code).toBe('EXDEV')
    expect(thrown.message).toBe('EXDEV')
    const tmpPath = join(dir, '.target.json.exdevtest.tmp')
    expect(existsSync(tmpPath), 'a failed rename left its temp file behind').toBe(false)
    expect(existsSync(dest)).toBe(false)
  })

  it('maps a disk-full write failure (ENOSPC) to a WriteFailure carrying the errno only, never the raw fs message', () => {
    const dir = scaffold('write-atomic-enospc-')
    const dest = join(dir, 'target.json')
    vi.mocked(writeSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    })
    let thrown: unknown
    try {
      writeAtomicFile(dest, 'content', { tempSuffix: 'enospctest' })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(WriteFailure)
    assertWriteFailure(thrown)
    expect(thrown.code).toBe('ENOSPC')
    expect(thrown.message).toBe('ENOSPC')
    expect(readdirSync(dir), 'a failed write left its temp file behind').toEqual([])
  })

  it('removes the temp file when closing it fails, and reports the write error over a close error', () => {
    const dir = scaffold('write-atomic-close-')
    const dest = join(dir, 'target.json')
    const ioError = () => { throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' }) }
    vi.mocked(closeSync).mockImplementationOnce(ioError)
    expect(() => writeAtomicFile(dest, 'content')).toThrow('EIO: i/o error, close')
    expect(readdirSync(dir), 'a failed close left its temp file behind').toEqual([])

    vi.mocked(writeSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    })
    vi.mocked(closeSync).mockImplementationOnce(ioError)
    let thrown: unknown
    try {
      writeAtomicFile(dest, 'content')
    } catch (err) {
      thrown = err
    }
    expect(thrown, 'a close error after a failed write hid the write error').toBeInstanceOf(WriteFailure)
    expect(readdirSync(dir), 'a failed write whose close failed left its temp file behind').toEqual([])
  })
})

describe('createAtomicFile', () => {
  it('shows a reader no file until the whole content is on disk, and leaves no temp file', () => {
    const dir = scaffold('create-atomic-whole-')
    const dest = join(dir, 'target.json')
    const content = JSON.stringify({ pad: 'x'.repeat(2000) })
    const link = vi.mocked(linkSync).getMockImplementation()!
    let observed: { visible: boolean; staged: string } | undefined
    vi.mocked(linkSync).mockImplementationOnce((from, to) => {
      observed = { visible: existsSync(dest), staged: readFileSync(from, 'utf8') }
      link(from, to)
    })
    createAtomicFile(dest, content)
    expect(observed).toEqual({ visible: false, staged: content })
    expect(readFileSync(dest, 'utf8')).toBe(content)
    expect(statSync(dest).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['target.json'])
  })

  it('refuses with EEXIST to replace a file or follow a symlink, leaving both and no temp file', () => {
    const dir = scaffold('create-atomic-exclusive-')
    const dest = join(dir, 'target.json')
    const dangling = join(dir, 'dangling.json')
    createAtomicFile(dest, 'first')
    symlinkSync(join(dir, 'elsewhere.json'), dangling)
    for (const path of [dest, dangling]) expect(() => createAtomicFile(path, 'second')).toThrow(expect.objectContaining({ code: 'EEXIST' }))
    expect(readFileSync(dest, 'utf8')).toBe('first')
    expect(readdirSync(dir).sort()).toEqual(['dangling.json', 'target.json'])
  })
})
