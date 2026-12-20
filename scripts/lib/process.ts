import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

export interface ClaimLiveness { alive: boolean; reason: string }

/** One row of the host's process table: `startedAt` is ps's `lstart`, `command` the argv or title ps shows. */
export interface ProcessEntry { pid: number; pgid: number; startedAt: string; command: string }

// Undefined whenever the start time cannot be read; callers treat that as "cannot disqualify",
// never as "recycled", so a platform without ps degrades to the old pid-only behaviour.
export function processStartTime(pid: number): string | undefined {
  if (process.platform === 'win32' || pid < 0) return undefined
  try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined }
  catch { return undefined }
}

const LSTART_FIELDS = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Parses ps's `lstart` printed in the C locale and UTC, such as `Wed Oct 14 16:41:39 2026`, into epoch ms; undefined when it does not match. */
export function parseUtcProcessStart(lstart: string): number | undefined {
  const match = LSTART_FIELDS.exec(lstart.trim())
  const month = match ? MONTHS.indexOf(match[1]) : -1
  if (!match || month < 0) return undefined
  const [day, hours, minutes, seconds, year] = match.slice(2).map(Number)
  return Date.UTC(year, month, day, hours, minutes, seconds)
}

/** When a process started, in epoch ms truncated to the second, or undefined whenever ps cannot tell. */
export function processStartedAt(pid: number): number | undefined {
  if (process.platform === 'win32' || pid < 1) return undefined
  try {
    const output = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' }, stdio: ['ignore', 'pipe', 'ignore'] })
    return parseUtcProcessStart(output)
  } catch { return undefined }
}

export function pidLiveness(pid: number, recordedStart: string | undefined, label: string): ClaimLiveness {
  try { process.kill(pid, 0) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return { alive: false, reason: `${label} ${pid} no longer exists` }
    // EPERM means the number is in use by another user. A downbeat controller always runs as the
    // invoking user, so this is a recycled pid and never this run's owner. Rethrowing here would
    // block the only sanctioned recovery route for as long as that foreign process lived.
    if (code === 'EPERM') return { alive: false, reason: `${label} ${pid} belongs to another user, so it is not this run's owner` }
    throw error
  }
  const current = processStartTime(pid)
  if (recordedStart && current && current !== recordedStart) return { alive: false, reason: `${label} ${pid} started at ${current}, not ${recordedStart}, so the number was recycled` }
  return { alive: true, reason: `${label} ${pid} is still alive` }
}

/** A stage's durable claim: its controller's pid and start time, and the process group of the check it is running. */
export interface ControllerClaim { token: string; pid: number; checkPid?: number; pidStart?: string }

/** A claim is in use while its controller (pid and start time) lives, or else while the process group of its check does. */
export function claimLiveness(claim: ControllerClaim): ClaimLiveness {
  const controller = pidLiveness(claim.pid, claim.pidStart, 'Controller process')
  if (controller.alive || claim.checkPid === undefined) return controller
  const checks = pidLiveness(process.platform === 'win32' ? claim.checkPid : -claim.checkPid, undefined, 'Check process group')
  return checks.alive ? checks : { alive: false, reason: `${controller.reason}; ${checks.reason}` }
}

const LSTART = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/

/** Parses `ps -o pid=,pgid=,lstart=,command=` output; a row that does not match is skipped. */
export function parseProcessTable(output: string): ProcessEntry[] {
  return output.split('\n').flatMap(line => {
    const match = LSTART.exec(line)
    return match ? [{ pid: Number(match[1]), pgid: Number(match[2]), startedAt: match[3], command: match[4].trimEnd() }] : []
  })
}

/** Every process on the host, read from `ps` in the C locale so `startedAt` parses as a date. Throws when ps cannot run. */
export function listProcesses(): ProcessEntry[] {
  if (process.platform === 'win32') return []
  const output = execFileSync('ps', ['-axww', '-o', 'pid=,pgid=,lstart=,command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 })
  return parseProcessTable(output)
}

/** A process group member as the process table shows it; a zombie has exited but its parent has not reaped it yet. */
export interface ProcessGroupMember { pid: number; isZombie: boolean }

const STATE_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)/

/** Parses `ps -o pid=,pgid=,stat=` output into the members of group `pgid`; a row that does not match is skipped. */
export function parseProcessGroupMembers(output: string, pgid: number): ProcessGroupMember[] {
  return output.split('\n').flatMap(line => {
    const match = STATE_ROW.exec(line)
    return match && Number(match[2]) === pgid ? [{ pid: Number(match[1]), isZombie: match[3].startsWith('Z') }] : []
  })
}

/** The members of a process group still in the process table, zombies included. Throws when ps cannot run. */
export function processGroupMembers(pgid: number): ProcessGroupMember[] {
  if (process.platform === 'win32') return []
  const output = execFileSync('ps', ['-ax', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 })
  return parseProcessGroupMembers(output, pgid)
}

/**
 * Whether a process group has a member that has not exited. Zombies do not count, and only the process table can tell
 * them apart: for a group of zombies, kill(-pgid, 0) answers EPERM on macOS and succeeds on Linux.
 */
export function isProcessGroupRunning(pgid: number): boolean {
  if (process.platform === 'win32') return false
  try { process.kill(-pgid, 0) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code !== 'EPERM') throw error
  }
  return processGroupMembers(pgid).some(member => !member.isZombie)
}

/** Waits, polling, until the process group has no running member or `deadline` (epoch ms) has passed; returns whether it ended. */
export async function processGroupEnded(pgid: number, deadline: number, pollMs = 20): Promise<boolean> {
  while (isProcessGroupRunning(pgid)) {
    if (Date.now() >= deadline) return false
    await delay(pollMs)
  }
  return true
}
