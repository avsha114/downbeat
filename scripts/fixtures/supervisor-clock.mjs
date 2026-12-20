import { basename } from 'node:path'
import { writeFileSync } from 'node:fs'

// Shortens every timer of an hour or more 3600-fold in a real owner process, so an hour-long one fires after a second.
if (basename(process.argv[1] ?? '') === 'worker-supervisor.ts') {
  const schedule = globalThis.setTimeout
  globalThis.setTimeout = (callback, milliseconds, ...args) => schedule(callback,
    milliseconds >= 60 * 60 * 1000 ? milliseconds / 3600 : milliseconds, ...args)
  setTimeout(() => writeFileSync(`${process.argv[4]}.test-hour-elapsed`, ''), 60 * 60 * 1000)
}
