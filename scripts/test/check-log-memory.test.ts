import { dirname, join, resolve } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'

const MODULE = join(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), 'mods', 'progress', 'check-logs.ts')
const MEBIBYTE = 1024 * 1024
const LOGS = 32

type LogReading = { status: string; command?: string; message?: string }

/** What a run directory holds for a failed check: its command, a mebibyte of output and its result line. */
const failedLog = (index: number): string => Buffer.from(`command: npm test -- suite-${index}.test.ts\ncwd: /repo\n${'x'.repeat(MEBIBYTE)}\nerror: Check timed out after ${1_000 + index}s\n`).toString('utf8')

// The mod tests cannot read the heap, so this file does. The check-log index and the deck hold a log's command and
// message long after its text is read, and an engine may keep a string cut from a longer one as a view of the whole.
it('keeps a check log\'s command and message without the text they were cut from', async () => {
  const { classifyCheckLog } = await import(MODULE) as { classifyCheckLog: (text: string) => LogReading }
  setFlagsFromString('--expose-gc')
  const collectGarbage = runInNewContext('gc') as () => void
  /** What is held once a collection is through: a text's own memory is given back in the turn after it. */
  const held = async (): Promise<number> => {
    for (let pass = 0; pass < 2; pass += 1) {
      collectGarbage()
      await nextTurn()
    }
    const { heapUsed, external } = process.memoryUsage()
    return heapUsed + external
  }
  const before = await held()
  const readings = Array.from({ length: LOGS }, (_, index) => classifyCheckLog(failedLog(index)))
  const kept = await held() - before
  expect(readings.at(-1)).toEqual({ status: 'fail', command: `npm test -- suite-${LOGS - 1}.test.ts`, message: `Check timed out after ${1_000 + LOGS - 1}s` })
  expect(kept, `${LOGS} logs of a mebibyte left ${Math.round(kept / MEBIBYTE)} MiB held`).toBeLessThan(4 * MEBIBYTE)
})
