import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export class WriteFailure extends Error {
  code: 'EXDEV' | 'ENOSPC' | 'EEXIST'
  constructor(code: 'EXDEV' | 'ENOSPC' | 'EEXIST', message: string) {
    super(message)
    this.code = code
  }
}

function errnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    return typeof err.code === 'string' ? err.code : undefined
  }
  return undefined
}

// `tempSuffix`/`beforeRename` are a test-only seam; production callers must never pass them
// (a predictable temp name is CWE-377, and the seam exists only to test the `wx`-collision path).
export interface WriteAtomicOpts {
  tempSuffix?: string
  beforeRename?: () => void
}

export function writeAtomicFile(dest: string, content: string, opts: WriteAtomicOpts = {}): void {
  const dir = dirname(dest)
  const suffix = opts.tempSuffix ?? randomBytes(6).toString('hex')
  const tmp = join(dir, `.${basename(dest)}.${suffix}.tmp`)

  let fd: number
  try {
    fd = openSync(tmp, 'wx', 0o600)
  } catch (err) {
    const code = errnoCode(err)
    if (code === 'ENOSPC') throw new WriteFailure('ENOSPC', 'ENOSPC')
    if (code === 'EEXIST') throw new WriteFailure('EEXIST', `temp file already exists, refusing to follow or truncate it: ${tmp}`)
    throw err
  }

  try {
    writeSync(fd, content)
    fsyncSync(fd)
  } catch (err) {
    closeQuietly(fd)
    removeTemp(tmp)
    const code = errnoCode(err)
    if (code === 'ENOSPC') throw new WriteFailure('ENOSPC', 'ENOSPC')
    throw err
  }

  try {
    closeSync(fd)
    opts.beforeRename?.()
    renameSync(tmp, dest)
  } catch (err) {
    removeTemp(tmp)
    const code = errnoCode(err)
    if (code === 'EXDEV') throw new WriteFailure('EXDEV', 'EXDEV')
    throw err
  }
}

// The temp file was created by this write (`wx`), so a failed write never leaves it behind. Closing and removing it
// on a failure are best effort: the write's own error is the one reported.
function removeTemp(tmp: string): void {
  try {
    unlinkSync(tmp)
  } catch {}
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd)
  } catch {}
}
