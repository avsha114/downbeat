import { afterEach } from 'vitest'
import { setImmediate } from 'node:timers/promises'

afterEach(async () => { await setImmediate() })
