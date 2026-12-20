import { readFileSync } from 'node:fs'
import { stoppedWorkerHook } from './worker-lifecycle.js'

const [role, profileDir] = process.argv.slice(2)
if (!['implementer', 'reviewer'].includes(role) || !profileDir) throw new Error('Expected worker role and profile')
try { await stoppedWorkerHook(profileDir, role, JSON.parse(readFileSync(0, 'utf8'))) }
catch (error) { process.stderr.write(`Downbeat worker cleanup needs inspection: ${String(error)}\n`); process.exitCode = 1 }
