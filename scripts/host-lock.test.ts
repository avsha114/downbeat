import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { acquireHostLock, EXCLUSIVE_LIMIT_EXIT, EXCLUSIVE_WAIT_EXPIRED_EXIT, exclusiveLimitSeconds, exclusiveOwner, holderLiveness, hostLockDirectory, hostLockPath, parseExclusiveArguments, runExclusive, scanVitest, type ExclusiveRun, type HostLockOptions, type HostLockRecord, type HostLockWait } from './host-lock.js'
import { isProcessGroupRunning, parseProcessGroupMembers, parseProcessTable, processGroupEnded, processGroupMembers, processStartTime, type ProcessEntry } from './lib/process.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function lockDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'downbeat-host-lock-'))
  roots.push(directory)
  return directory
}

const owner = (runId: string) => ({ runId, runDir: `/runs/${runId}`, stage: '1', check: 'unit', repository: '/repository' })
const options = (directory: string, processes: () => ProcessEntry[] = () => []): HostLockOptions => ({ directory, listProcesses: processes, pollMs: 10 })
const deadPid = (): number => Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))
function lstart(at: number): string {
  const [weekday, month, day, year, time] = new Date(at).toString().split(' ')
  return `${weekday} ${month} ${String(Number(day)).padStart(2, ' ')} ${time} ${year}`
}

function readHostLock(directory: string): HostLockRecord | undefined {
  return existsSync(hostLockPath(directory)) ? JSON.parse(readFileSync(hostLockPath(directory), 'utf8')) : undefined
}

function heldRecord(directory: string): HostLockRecord {
  const record = readHostLock(directory)
  if (!record) throw new Error(`No lock record in ${directory}`)
  return record
}

function holder(directory: string, record: Partial<HostLockRecord>): HostLockRecord {
  const full: HostLockRecord = { ...owner('holder-run'), token: 'holder-token', pid: process.pid, since: new Date().toISOString(), ...record }
  writeFileSync(hostLockPath(directory), JSON.stringify(full))
  return full
}

function entry(pid: number, command: string, pgid = pid, startedAt = lstart(Date.now())): ProcessEntry {
  return { pid, pgid, startedAt, command }
}

const secondsFromNow = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString()

async function detachedGroup(): Promise<{ id: number; end(): Promise<void> }> {
  const leader = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })
  const id = leader.pid
  if (id === undefined) throw new Error('The process group leader did not start')
  const closed = new Promise(done => leader.once('close', done))
  return {
    id,
    async end() {
      try { process.kill(-id, 'SIGKILL') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      await closed
    },
  }
}

// A process group left with one zombie: the member's parent moved to a session of its own first and never reaps it.
async function zombieOnlyGroup(): Promise<{ id: number; end(): void }> {
  const leader = spawn('bash', ['-c', `perl -e 'use POSIX; if (fork() == 0) { sleep 60; exit 0 } POSIX::setsid(); $| = 1; print "$$\\n"; sleep 30' & wait`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const id = leader.pid
  if (id === undefined) throw new Error('The process group leader did not start')
  const escaped = await new Promise<number>(done => leader.stdout.once('data', chunk => done(Number(String(chunk).trim()))))
  const exited = new Promise(done => leader.once('exit', done))
  process.kill(-id, 'SIGKILL')
  await exited
  for (let polls = 0; processGroupMembers(id).some(member => !member.isZombie) && polls < 200; polls++) await delay(10)
  return {
    id,
    end() {
      try { process.kill(escaped, 'SIGKILL') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      leader.stdout.destroy()
    },
  }
}

function groupSignalProbe(pgid: number): string {
  try { process.kill(-pgid, 0); return 'delivered' }
  catch (error) { return String((error as NodeJS.ErrnoException).code) }
}

describe('the host vitest lock', () => {
  it('reads its directory from DOWNBEAT_HOST_LOCK_DIR, else a per-user directory outside every Claude profile', () => {
    expect(hostLockDirectory({ DOWNBEAT_HOST_LOCK_DIR: '/tmp/locks' })).toBe('/tmp/locks')
    expect(hostLockDirectory({ CLAUDE_CONFIG_DIR: '/profiles/work' })).toMatch(/\/\.downbeat\/locks$/)
    expect(hostLockDirectory({ CLAUDE_CONFIG_DIR: '/profiles/work' })).not.toContain('/profiles/work')
  })

  it('takes a free slot, records its owner and process group, and releases only its own record', async () => {
    const directory = lockDirectory()
    const waits: HostLockWait[] = []
    const lock = await acquireHostLock(owner('run-a'), wait => waits.push(wait), options(directory))
    expect(waits).toEqual([])
    expect(readHostLock(directory)).toMatchObject({ runId: 'run-a', stage: '1', check: 'unit', pid: process.pid, pidStart: processStartTime(process.pid) })
    const recordedAt = Date.now()
    lock.recordProcessGroup(process.pid, 5000)
    const recorded = heldRecord(directory)
    expect(recorded).toMatchObject({ runId: 'run-a', pgid: process.pid, pgidStart: processStartTime(process.pid) })
    expect(Date.parse(recorded.deadline ?? '') - recordedAt).toBeGreaterThanOrEqual(65_000)
    expect(Date.parse(recorded.deadline ?? '') - recordedAt).toBeLessThan(66_000)
    holder(directory, { token: 'someone-else' })
    lock.release()
    expect(readHostLock(directory)).toMatchObject({ token: 'someone-else' })
    unlinkSync(hostLockPath(directory))
    const again = await acquireHostLock(owner('run-a'), () => {}, options(directory))
    again.release()
    again.release()
    expect(existsSync(hostLockPath(directory))).toBe(false)
    expect(readdirSync(directory)).toEqual([])
  })

  it('takes over a record whose holder died, or whose pid now belongs to a process started at another time', async () => {
    for (const stale of [{ pid: deadPid() }, { pid: process.pid, pidStart: 'Tue Jan  1 00:00:00 2019' }]) {
      const directory = lockDirectory()
      holder(directory, stale)
      const waits: HostLockWait[] = []
      const lock = await acquireHostLock(owner('run-a'), wait => waits.push(wait), options(directory))
      expect(waits).toEqual([])
      expect(readHostLock(directory)).toMatchObject({ runId: 'run-a', token: lock.record.token })
      lock.release()
    }
  })

  it('waits for a live holder whose start time matches, naming it, and takes the slot once it is released', async () => {
    const directory = lockDirectory()
    holder(directory, { pidStart: processStartTime(process.pid) })
    const waits: HostLockWait[] = []
    let acquired = false
    const pending = acquireHostLock(owner('run-a'), wait => waits.push(wait), options(directory)).then(lock => { acquired = true; return lock })
    await delay(150)
    expect(acquired).toBe(false)
    expect(waits.length).toBeGreaterThan(1)
    expect(new Set(waits.map(wait => wait.since)).size).toBe(1)
    expect(waits[0]).toMatchObject({ reason: 'lock', holder: { runId: 'holder-run', token: 'holder-token' } })
    unlinkSync(hostLockPath(directory))
    const lock = await pending
    expect(readHostLock(directory)?.runId).toBe('run-a')
    lock.release()
  })

  it('treats a dead holder whose recorded process group still runs as live', async () => {
    const directory = lockDirectory()
    const group = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })
    const groupId = group.pid
    if (groupId === undefined) throw new Error('The process group leader did not start')
    try {
      const record = holder(directory, { pid: deadPid(), pgid: groupId })
      expect(holderLiveness(record)).toMatchObject({ alive: true, reason: expect.stringContaining('process group') })
    } finally {
      process.kill(-groupId, 'SIGKILL')
      await new Promise(done => group.once('close', done))
    }
    expect(holderLiveness(heldRecord(directory)).alive).toBe(false)
  })

  it.runIf(process.platform !== 'win32')('keeps waiting for a dead holder\'s check process group until the record\'s deadline, naming that group', async () => {
    const directory = lockDirectory()
    const group = await detachedGroup()
    try {
      holder(directory, { pid: deadPid(), pgid: group.id, pgidStart: processStartTime(group.id), deadline: secondsFromNow(60) })
      const waits: HostLockWait[] = []
      let acquired = false
      const pending = acquireHostLock(owner('run-a'), wait => waits.push(wait), options(directory)).then(lock => { acquired = true; return lock })
      await delay(300)
      expect(acquired).toBe(false)
      expect(isProcessGroupRunning(group.id)).toBe(true)
      expect(waits.at(-1)).toMatchObject({ reason: 'lock', holder: { runId: 'holder-run', pgid: group.id } })
      await group.end()
      const lock = await pending
      expect(readHostLock(directory)?.runId).toBe('run-a')
      lock.release()
    } finally { await group.end() }
  })

  it.runIf(process.platform !== 'win32')('kills a dead holder\'s check process group that runs past the record\'s deadline, and takes the slot', async () => {
    const directory = lockDirectory()
    const group = await detachedGroup()
    try {
      holder(directory, { pid: deadPid(), pgid: group.id, pgidStart: processStartTime(group.id), deadline: secondsFromNow(-1) })
      const began = Date.now()
      const lock = await acquireHostLock(owner('run-a'), () => {}, { ...options(directory), pollMs: 50 })
      expect(Date.now() - began).toBeLessThan(2000)
      expect(readHostLock(directory)).toMatchObject({ runId: 'run-a', token: lock.record.token })
      expect(isProcessGroupRunning(group.id)).toBe(false)
      lock.release()
    } finally { await group.end() }
  })

  it.runIf(process.platform !== 'win32')('takes the slot without signalling a leaderless group that took over a dead holder\'s group number once the deadline passed', async () => {
    const directory = lockDirectory()
    const leader = spawn('sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const groupId = leader.pid
    if (groupId === undefined) throw new Error('The process group leader did not start')
    const leaderExited = new Promise(done => leader.once('exit', done))
    const member = await new Promise<number>(done => leader.stdout.once('data', chunk => done(Number(String(chunk).trim()))))
    await leaderExited
    const kill = vi.spyOn(process, 'kill')
    try {
      const reused = { pid: deadPid(), pgid: groupId, pgidStart: lstart(Date.now() - 3_600_000) }
      expect(holderLiveness(holder(directory, { ...reused, deadline: secondsFromNow(60) })).alive, 'a leaderless group is waited for until the deadline').toBe(true)
      const record = holder(directory, { ...reused, deadline: secondsFromNow(-60) })
      expect(holderLiveness(record)).not.toHaveProperty('overrunGroup')
      const lock = await acquireHostLock(owner('run-a'), () => {}, options(directory))
      expect(readHostLock(directory)).toMatchObject({ runId: 'run-a', token: lock.record.token })
      lock.release()
      expect(kill.mock.calls.filter(([, signal]) => signal !== 0), 'signals sent while taking the slot').toEqual([])
      expect(isProcessGroupRunning(groupId), `the unrelated member ${member} of group ${groupId} still runs`).toBe(true)
    } finally {
      kill.mockRestore()
      try { process.kill(member, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
  })

  it.runIf(process.platform !== 'win32')('takes over, without killing it, a group whose leader\'s pid now belongs to a process started at another time', async () => {
    const directory = lockDirectory()
    const group = await detachedGroup()
    try {
      holder(directory, { pid: deadPid(), pgid: group.id, pgidStart: 'Tue Jan  1 00:00:00 2019', deadline: secondsFromNow(-1) })
      expect(holderLiveness(heldRecord(directory))).toMatchObject({ alive: false, reason: expect.stringContaining('now belongs to a process started at') })
      const lock = await acquireHostLock(owner('run-a'), () => {}, options(directory))
      expect(readHostLock(directory)?.runId).toBe('run-a')
      expect(isProcessGroupRunning(group.id)).toBe(true)
      lock.release()
    } finally { await group.end() }
  })

  it.runIf(process.platform !== 'win32')('gives the slot to exactly one of several processes that steal one stale record at once', async () => {
    const directory = lockDirectory()
    holder(directory, { pid: deadPid() })
    const signals = lockDirectory()
    const go = join(signals, 'go')
    const code = `
      import { existsSync, writeFileSync } from 'node:fs'
      import { setTimeout as delay } from 'node:timers/promises'
      import { acquireHostLock } from ${JSON.stringify(pathToFileURL(resolve('host-lock.ts')).href)}
      const [directory, go, name] = process.argv.slice(1)
      writeFileSync(go + '.' + name, '')
      while (!existsSync(go)) await delay(5)
      let waited = false
      const lock = await acquireHostLock({ runId: name, runDir: '/runs', stage: '1', check: 'unit', repository: '/repository' }, () => { waited = true }, { directory, listProcesses: () => [], pollMs: 10 })
      const start = Date.now()
      await delay(300)
      const end = Date.now()
      lock.release()
      process.stdout.write(JSON.stringify({ name, start, end, waited }))`
    const children = ['one', 'two', 'three'].map(name => spawn(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), '--input-type=module', '-e', code, directory, go, name], { stdio: ['ignore', 'pipe', 'inherit'] }))
    const outputs = children.map(child => new Promise<string>(done => { let text = ''; child.stdout.on('data', chunk => { text += chunk }); child.once('close', () => done(text)) }))
    const names = ['one', 'two', 'three']
    for (let waited = 0; names.some(name => !existsSync(`${go}.${name}`)) && waited < 15000; waited += 20) await delay(20)
    writeFileSync(go, '')
    const holds = (await Promise.all(outputs)).map(text => JSON.parse(text) as { name: string; start: number; end: number; waited: boolean }).sort((a, b) => a.start - b.start)
    expect(holds).toHaveLength(3)
    for (let index = 1; index < holds.length; index++) expect(holds[index].start).toBeGreaterThanOrEqual(holds[index - 1].end)
    expect(holds.filter(hold => !hold.waited)).toHaveLength(1)
    expect(existsSync(hostLockPath(directory))).toBe(false)
  }, 20000)

  it('waits until a foreign vitest run is gone for two polls, listing watch-mode vitest it does not wait for', async () => {
    const directory = lockDirectory()
    let table = [entry(4242, 'node /work/node_modules/vitest/vitest.mjs run --maxWorkers=2'), entry(4343, 'node /work/node_modules/vitest/vitest.mjs')]
    const waits: HostLockWait[] = []
    let acquired = false
    const pending = acquireHostLock(owner('run-a'), wait => waits.push(wait), options(directory, () => table)).then(lock => { acquired = true; return lock })
    await delay(100)
    expect(acquired).toBe(false)
    expect(waits.at(-1)).toMatchObject({ reason: 'foreign', foreign: [4242], ignored: [4343] })
    expect(readHostLock(directory)?.runId).toBe('run-a')
    table = [entry(4343, 'node /work/node_modules/vitest/vitest.mjs')]
    const lock = await pending
    expect(lock.ignored).toEqual([4343])
    lock.release()
  })

  it('does not wait for a watch-mode vitest, and lists it as ignored', async () => {
    const directory = lockDirectory()
    const waits: HostLockWait[] = []
    for (const command of ['node /work/node_modules/vitest/vitest.mjs', 'node /work/node_modules/vitest/vitest.mjs --watch run']) {
      const lock = await acquireHostLock(owner('run-a'), wait => waits.push(wait), options(directory, () => [entry(5151, command)]))
      expect(lock.ignored).toEqual([5151])
      lock.release()
    }
    expect(waits).toEqual([])
  })

  it('never waits for a vitest in its own process group, as the suite running a test is', async () => {
    const directory = lockDirectory()
    const table = [entry(process.pid, 'node (vitest 1)', 777), entry(778, 'node /work/node_modules/vitest/vitest.mjs run', 777)]
    const lock = await acquireHostLock(owner('run-a'), () => {}, options(directory, () => table))
    expect(lock.ignored).toEqual([])
    lock.release()
  })

  it('releases its record when the wait callback throws', async () => {
    const directory = lockDirectory()
    const table = [entry(4242, 'node /work/node_modules/vitest/vitest.mjs run')]
    await expect(acquireHostLock(owner('run-a'), () => { throw new Error('journal claim lost') }, options(directory, () => table))).rejects.toThrow('journal claim lost')
    expect(existsSync(hostLockPath(directory))).toBe(false)
  })
})

describe('finding foreign vitest runs in the process table', () => {
  const now = Date.parse('2026-10-14T12:00:00Z')
  const none = new Set<number>()

  it('reads vitest 4 starts from argv and judges a group by the command that started it', () => {
    const table = [
      entry(10, 'node ./node_modules/.bin/vitest run --maxWorkers=4 a.test.ts', 10),
      entry(11, 'node --experimental-import-meta-resolve /work/node_modules/vitest/dist/workers/forks.js', 10),
      entry(20, 'node /work/node_modules/vitest/vitest.mjs related src/a.ts', 20),
      entry(30, 'node /work/node_modules/vite/bin/vite.js', 30),
    ]
    expect(scanVitest(table, none, now)).toEqual({ foreign: [10, 11], ignored: [20] })
    expect(scanVitest(table, new Set([10]), now)).toEqual({ foreign: [], ignored: [20] })
  })

  it('reads a titled vitest 3 process\'s mode from the shell or package runner in its group', () => {
    const titled = (pid: number, pgid: number) => entry(pid, 'node (vitest)', pgid, lstart(now - 60 * 60_000))
    const table = [
      entry(100, 'bash -lc cd scripts && ./node_modules/.bin/vitest run --maxWorkers=2 runner.test.ts', 100), titled(101, 100), entry(102, 'node (vitest 1)', 100, lstart(now)),
      entry(200, 'npm exec vitest', 200), titled(201, 200),
      entry(300, "/bin/zsh -c source /tmp/snapshot && eval 'cd x && ./node_modules/.bin/vitest --watch run' && pwd -P", 300), titled(301, 300),
    ]
    expect(scanVitest(table, none, now)).toEqual({ foreign: [101, 102], ignored: [201, 301] })
  })

  it('waits for a titled vitest whose mode nothing shows only while it is young, then treats it as a watcher', () => {
    const young = [entry(400, 'node (vitest)', 400, lstart(now - 5 * 60_000))]
    const old = [entry(400, 'node (vitest)', 400, lstart(now - 20 * 60_000))]
    expect(scanVitest(young, none, now)).toEqual({ foreign: [400], ignored: [] })
    expect(scanVitest(old, none, now)).toEqual({ foreign: [], ignored: [400] })
  })

  it('parses ps rows, a space-padded day included, and skips rows it cannot read', () => {
    const output = '  501   501 Wed Oct 14 11:24:17 2026     node (vitest)\n 9    1 Thu Oct  1 09:04:07 2026 /sbin/launchd -s\ngarbage\n'
    expect(parseProcessTable(output)).toEqual([
      { pid: 501, pgid: 501, startedAt: 'Wed Oct 14 11:24:17 2026', command: 'node (vitest)' },
      { pid: 9, pgid: 1, startedAt: 'Thu Oct  1 09:04:07 2026', command: '/sbin/launchd -s' },
    ])
    expect(Number.isFinite(Date.parse(parseProcessTable(output)[1].startedAt))).toBe(true)
  })

  it.runIf(process.platform !== 'win32')('lists this process from the real process table', async () => {
    const { listProcesses } = await import('./lib/process.js')
    expect(listProcesses().find(row => row.pid === process.pid)).toMatchObject({ pid: process.pid, startedAt: expect.stringMatching(/\d{2}:\d{2}:\d{2} \d{4}$/) })
  })
})

describe('process group liveness', () => {
  it('parses ps state rows into one group\'s members, marking zombies', () => {
    const output = '  101   100 S+\n  102   100 Z\n  103   200 R\ngarbage\n'
    expect(parseProcessGroupMembers(output, 100)).toEqual([{ pid: 101, isZombie: false }, { pid: 102, isZombie: true }])
  })

  it.runIf(process.platform !== 'win32')('counts a group holding only a zombie as ended, though a signal probe still finds it', async () => {
    const group = await zombieOnlyGroup()
    try {
      expect(processGroupMembers(group.id)).toEqual([expect.objectContaining({ isZombie: true })])
      expect(['delivered', 'EPERM']).toContain(groupSignalProbe(group.id))
      expect(isProcessGroupRunning(group.id)).toBe(false)
      expect(await processGroupEnded(group.id, Date.now())).toBe(true)
    } finally { group.end() }
  }, 20000)

  it.runIf(process.platform !== 'win32')('takes over a dead holder\'s record before its deadline once the recorded group holds only a zombie', async () => {
    const directory = lockDirectory()
    const group = await zombieOnlyGroup()
    try {
      holder(directory, { pid: deadPid(), pgid: group.id, deadline: secondsFromNow(60) })
      expect(holderLiveness(heldRecord(directory))).toMatchObject({ alive: false, reason: expect.stringContaining(`process group ${group.id} has no running process`) })
      const lock = await acquireHostLock(owner('run-a'), () => {}, options(directory))
      expect(readHostLock(directory)?.runId).toBe('run-a')
      lock.release()
    } finally { group.end() }
  }, 20000)
})

describe('the lock directory setting', () => {
  it('takes the slot in DOWNBEAT_HOST_LOCK_DIR when an acquisition names no directory', async () => {
    const directory = lockDirectory()
    vi.stubEnv('DOWNBEAT_HOST_LOCK_DIR', directory)
    try {
      const lock = await acquireHostLock(owner('run-a'), () => {}, { listProcesses: () => [], pollMs: 10 })
      expect(JSON.parse(readFileSync(join(directory, 'vitest.lock'), 'utf8'))).toMatchObject({ runId: 'run-a' })
      lock.release()
    } finally { vi.unstubAllEnvs() }
  })
})

describe('the downbeat.ts exclusive limit setting', () => {
  it('reads DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS as whole seconds from 1 to 1800, and 540 when unset or empty', () => {
    expect(exclusiveLimitSeconds({})).toBe(540)
    expect(exclusiveLimitSeconds({ DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS: '' })).toBe(540)
    for (const [value, seconds] of [['1', 1], ['60', 60], ['900', 900], ['1800', 1800]] as const) expect(exclusiveLimitSeconds({ DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS: value })).toBe(seconds)
  })

  it.each(['0', '1801', '1.5', ' 60', '-5', 'abc', '00000'])('refuses %j, naming the variable, the value and the range', value => {
    expect(() => exclusiveLimitSeconds({ DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS: value })).toThrow(`DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS must be whole seconds from 1 to 1800, not '${value}'`)
  })
})

describe('the downbeat.ts exclusive wrapper', () => {
  const run = (directory: string, command: string[], overrides: Partial<ExclusiveRun> = {}): ExclusiveRun => ({
    command, cwd: directory, owner: owner('worker-run'), waitSeconds: 5, lock: options(directory), signals: new EventEmitter(), report: () => {}, ...overrides,
  })
  const lockOptions = (directory: string) => ({ ...options(directory), pollMs: 10 })

  async function waitFor(condition: () => boolean, limitMs = 10_000): Promise<void> {
    for (const start = Date.now(); !condition(); await delay(10)) if (Date.now() - start > limitMs) throw new Error('condition not met in time')
  }

  const hasExited = (pid: number) => {
    try { process.kill(pid, 0); return false }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
  }

  async function acquisitionTime(directory: string): Promise<number> {
    const start = Date.now()
    const lock = await acquireHostLock(owner('next-run'), () => { throw new Error('the slot was still held') }, lockOptions(directory))
    lock.release()
    return Date.now() - start
  }

  it('exits with the wrapped command\'s status and frees the slot afterwards', async () => {
    const directory = lockDirectory()
    for (const status of [0, 1, 2, 3]) expect(await runExclusive(run(directory, ['sh', '-c', `exit ${status}`]))).toBe(status)
    expect(await runExclusive(run(directory, ['sh', '-c', 'kill -TERM $$']))).toBe(143)
    expect(existsSync(hostLockPath(directory))).toBe(false)
  })

  it('holds the slot under the caller\'s identity while the command runs, in the caller\'s directory', async () => {
    const directory = lockDirectory()
    const workingDirectory = lockDirectory()
    const copy = join(directory, 'held.json')
    const ownerRecord = { runId: 'run-x', runDir: '', stage: '2', check: 'implementer', repository: '/repository' }
    expect(await runExclusive(run(directory, ['sh', '-c', 'cp "$0" "$1" && pwd > "$1.cwd"', hostLockPath(directory), copy], { owner: ownerRecord, cwd: workingDirectory }))).toBe(0)
    expect(JSON.parse(readFileSync(copy, 'utf8'))).toMatchObject({ ...ownerRecord, pid: process.pid })
    expect(readFileSync(`${copy}.cwd`, 'utf8').trim()).toBe(execFileSync('pwd', { cwd: workingDirectory, encoding: 'utf8' }).trim())
  })

  it('gives up with exit 75 and the holder line once a live holder outlasts --wait, leaving its record alone', async () => {
    const directory = lockDirectory()
    const held = holder(directory, { runId: 'run-h', stage: '4', check: 'unit', since: new Date(Date.now() - 30_000).toISOString() })
    const lines: string[] = []
    const start = Date.now()
    const status = await runExclusive(run(directory, ['sh', '-c', 'exit 0'], { waitSeconds: 1, report: line => lines.push(line) }))
    const elapsed = Date.now() - start
    expect(status).toBe(EXCLUSIVE_WAIT_EXPIRED_EXIT)
    expect(elapsed).toBeGreaterThanOrEqual(1000)
    expect(elapsed).toBeLessThan(2000)
    expect(lines).toEqual([expect.stringMatching(/^downbeat exclusive: vitest lock held by run-h\/4 \(unit\) for 3[01] s; retry in a minute or run a narrower test$/)])
    expect(readHostLock(directory)).toEqual(held)
  })

  it('names the foreign vitest run it waited for when the wait runs out', async () => {
    const directory = lockDirectory()
    const lines: string[] = []
    const table = () => [entry(4242, 'node /work/node_modules/vitest/vitest.mjs run')]
    expect(await runExclusive(run(directory, ['true'], { waitSeconds: 0, lock: options(directory, table), report: line => lines.push(line) }))).toBe(EXCLUSIVE_WAIT_EXPIRED_EXIT)
    expect(lines).toEqual([expect.stringMatching(/^downbeat exclusive: foreign vitest run \(pids 4242\) still running after 0 s; retry in a minute or run a narrower test$/)])
    expect(existsSync(hostLockPath(directory))).toBe(false)
  })

  it('takes a free slot even with no time to wait', async () => {
    expect(await runExclusive(run(lockDirectory(), ['true'], { waitSeconds: 0 }))).toBe(0)
  })

  it('takes over a dead holder\'s record and runs the command', async () => {
    const directory = lockDirectory()
    holder(directory, { pid: deadPid() })
    expect(await runExclusive(run(directory, ['sh', '-c', 'exit 3'], { waitSeconds: 1 }))).toBe(3)
    expect(existsSync(hostLockPath(directory))).toBe(false)
  })

  it('reports a command that cannot start with status 127 and frees the slot', async () => {
    const directory = lockDirectory()
    const lines: string[] = []
    expect(await runExclusive(run(directory, [join(directory, 'missing-binary')], { report: line => lines.push(line) }))).toBe(127)
    expect(lines).toEqual([expect.stringContaining('downbeat exclusive: cannot run')])
    expect(existsSync(hostLockPath(directory))).toBe(false)
  })

  it('stops waiting on SIGINT without taking the slot', async () => {
    const directory = lockDirectory()
    const held = holder(directory, {})
    const signals = new EventEmitter()
    const pending = runExclusive(run(directory, ['true'], { waitSeconds: 60, signals }))
    await delay(50)
    signals.emit('SIGINT', 'SIGINT')
    expect(await pending).toBe(130)
    expect(readHostLock(directory)).toEqual(held)
    expect(signals.listenerCount('SIGINT')).toBe(0)
  })

  it.runIf(process.platform !== 'win32')('passes SIGTERM to the command\'s whole process group and then frees the slot', async () => {
    const directory = lockDirectory()
    const marker = join(directory, 'sleeper')
    const signals = new EventEmitter()
    const pending = runExclusive(run(directory, ['sh', '-c', 'sleep 30 & echo $! > "$0"; wait', marker], { signals }))
    await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8').trim() !== '')
    signals.emit('SIGTERM', 'SIGTERM')
    expect(await pending).toBe(143)
    expect(existsSync(hostLockPath(directory))).toBe(false)
    await waitFor(() => hasExited(Number(readFileSync(marker, 'utf8').trim())))
    expect(await acquisitionTime(directory)).toBeLessThan(1000)
    expect(signals.listenerCount('SIGTERM')).toBe(0)
  }, 20000)

  it.runIf(process.platform !== 'win32')('frees the slot when the wrapper process itself is sent SIGTERM while its command runs', async () => {
    const directory = lockDirectory()
    const marker = join(directory, 'sleeper')
    const code = `
      import { runExclusive } from ${JSON.stringify(pathToFileURL(resolve('host-lock.ts')).href)}
      const [directory, marker] = process.argv.slice(1)
      process.exitCode = await runExclusive({ command: ['sh', '-c', 'sleep 30 & echo $! > "$0"; wait', marker], cwd: directory, owner: { runId: 'run-w', runDir: '', stage: '2', check: 'implementer', repository: directory }, waitSeconds: 5, lock: { directory, listProcesses: () => [], pollMs: 10 } })`
    const wrapper = spawn(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), '--input-type=module', '-e', code, directory, marker], { stdio: ['ignore', 'inherit', 'inherit'] })
    const closed = new Promise<number | null>(done => wrapper.once('close', status => done(status)))
    await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8').trim() !== '')
    expect(readHostLock(directory)).toMatchObject({ runId: 'run-w', pid: wrapper.pid })
    wrapper.kill('SIGTERM')
    expect(await closed).toBe(143)
    expect(existsSync(hostLockPath(directory))).toBe(false)
    expect(await acquisitionTime(directory)).toBeLessThan(1000)
    await waitFor(() => hasExited(Number(readFileSync(marker, 'utf8').trim())))
  }, 20000)

  const markedPid = (marker: string) => Number(readFileSync(marker, 'utf8').trim())
  const hasMarkedPid = (marker: string) => existsSync(marker) && readFileSync(marker, 'utf8').trim() !== ''
  const LIMIT_LINE = /^downbeat exclusive: the command was still running at the (\d+) s limit on waiting plus running \(DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS\), so its process group was ended; run a narrower test or set a longer limit$/

  it.runIf(process.platform !== 'win32')('ends a command still running at the limit, with its whole process group, and frees the slot', async () => {
    const directory = lockDirectory()
    const marker = join(directory, 'sleeper')
    const lines: string[] = []
    const start = Date.now()
    const status = await runExclusive(run(directory, ['sh', '-c', 'sleep 30 & echo $! > "$0"; wait', marker], { limitSeconds: 1, killGraceMs: 5000, report: line => lines.push(line) }))
    expect(status).toBe(EXCLUSIVE_LIMIT_EXIT)
    expect(Date.now() - start).toBeLessThan(3000)
    expect(lines).toEqual([expect.stringMatching(LIMIT_LINE)])
    expect(LIMIT_LINE.exec(lines[0])?.[1]).toBe('1')
    expect(existsSync(hostLockPath(directory))).toBe(false)
    await waitFor(() => hasExited(markedPid(marker)), 2000)
    expect(await acquisitionTime(directory)).toBeLessThan(1000)
  }, 20000)

  it.runIf(process.platform !== 'win32')('sends SIGKILL after the grace to a group member that ignores SIGTERM, even once the leader has exited', async () => {
    const directory = lockDirectory()
    const marker = join(directory, 'member')
    const start = Date.now()
    const status = await runExclusive(run(directory, ['sh', '-c', '(trap "" TERM; sleep 30) & echo $! > "$0"; wait', marker], { limitSeconds: 1, killGraceMs: 500 }))
    const returnedAt = Date.now()
    expect(status).toBe(EXCLUSIVE_LIMIT_EXIT)
    expect(returnedAt - start).toBeGreaterThanOrEqual(1400)
    expect(existsSync(hostLockPath(directory))).toBe(false)
    await waitFor(() => hasExited(markedPid(marker)), 5000)
    expect(Date.now() - returnedAt).toBeLessThan(1000)
  }, 20000)

  it.runIf(process.platform !== 'win32')('counts the limit from the wrapper\'s start, so time spent waiting for the slot shortens the run', async () => {
    const directory = lockDirectory()
    holder(directory, { pidStart: processStartTime(process.pid) })
    const release = setTimeout(() => unlinkSync(hostLockPath(directory)), 1500)
    try {
      const start = Date.now()
      expect(await runExclusive(run(directory, ['sleep', '30'], { waitSeconds: 5, limitSeconds: 3, killGraceMs: 500 }))).toBe(EXCLUSIVE_LIMIT_EXIT)
      const elapsed = Date.now() - start
      expect(elapsed).toBeGreaterThanOrEqual(2900)
      expect(elapsed).toBeLessThanOrEqual(3800)
    } finally { clearTimeout(release) }
  }, 20000)

  it('stops waiting at the limit when it comes before --wait runs out, naming the holder', async () => {
    const directory = lockDirectory()
    const held = holder(directory, { runId: 'run-h', stage: '4', check: 'unit', pidStart: processStartTime(process.pid) })
    const lines: string[] = []
    const start = Date.now()
    expect(await runExclusive(run(directory, ['true'], { waitSeconds: 5, limitSeconds: 1, report: line => lines.push(line) }))).toBe(EXCLUSIVE_WAIT_EXPIRED_EXIT)
    expect(Date.now() - start).toBeLessThan(2000)
    expect(lines).toEqual([expect.stringMatching(/^downbeat exclusive: vitest lock held by run-h\/4 \(unit\) for \d+ s; retry in a minute or run a narrower test$/)])
    expect(readHostLock(directory)).toEqual(held)
  })

  it('refuses an invalid limit variable at once while another run holds the slot, leaving its record alone', async () => {
    const directory = lockDirectory()
    holder(directory, { runId: 'run-h', stage: '4', check: 'unit', pidStart: processStartTime(process.pid) })
    const recordBefore = readFileSync(hostLockPath(directory), 'utf8')
    vi.stubEnv('DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS', '0')
    try {
      const start = Date.now()
      const outcome = await runExclusive(run(directory, ['true'], { waitSeconds: 5 })).then(status => `returned status ${status}`, (error: Error) => error.message)
      const elapsed = Date.now() - start
      expect(outcome).toBe("DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS must be whole seconds from 1 to 1800, not '0'")
      expect(elapsed, `refused after ${elapsed} ms`).toBeLessThan(1000)
    } finally { vi.unstubAllEnvs() }
    expect(readFileSync(hostLockPath(directory), 'utf8')).toBe(recordBefore)
  }, 20000)

  it('releases a slot taken with no time left in the limit without starting the command', async () => {
    const directory = lockDirectory()
    const marker = join(directory, 'ran')
    let tableReads = 0
    const slowSecondRead = () => {
      if (++tableReads === 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100)
      return []
    }
    const lines: string[] = []
    expect(await runExclusive(run(directory, ['sh', '-c', 'touch "$0"', marker], { limitSeconds: 1, lock: options(directory, slowSecondRead), report: line => lines.push(line) }))).toBe(EXCLUSIVE_WAIT_EXPIRED_EXIT)
    expect(tableReads).toBe(2)
    expect(lines).toEqual(['downbeat exclusive: the slot came free with no time left of the 1 s limit on waiting plus running (DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS), so the command did not run; retry in a minute or run a narrower test'])
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(hostLockPath(directory))).toBe(false)
  })

  it.runIf(process.platform !== 'win32')('records the command\'s process group with a deadline a grace after the limit ends', async () => {
    const directory = lockDirectory()
    const signals = new EventEmitter()
    const start = Date.now()
    const pending = runExclusive(run(directory, ['sleep', '5'], { limitSeconds: 30, signals }))
    await waitFor(() => readHostLock(directory)?.pgid !== undefined)
    const record = heldRecord(directory)
    expect(record.pgid).toBeGreaterThan(0)
    expect(typeof record.pgidStart).toBe('string')
    expect(Math.abs(Date.parse(record.deadline ?? '') - (start + 90_000))).toBeLessThanOrEqual(3000)
    signals.emit('SIGTERM', 'SIGTERM')
    expect(await pending).toBe(143)
  }, 20000)

  it.runIf(process.platform !== 'win32')('keeps the slot for a killed wrapper\'s command until the recorded deadline, then ends that command and runs its own', async () => {
    const directory = lockDirectory()
    const marker = join(directory, 'sleeper')
    const code = `
      import { runExclusive } from ${JSON.stringify(pathToFileURL(resolve('host-lock.ts')).href)}
      const [directory, marker] = process.argv.slice(1)
      process.exitCode = await runExclusive({ command: ['sh', '-c', 'sleep 60 & echo $! > "$0"; wait', marker], cwd: directory, owner: { runId: 'run-w', runDir: '', stage: '2', check: 'implementer', repository: directory }, waitSeconds: 5, limitSeconds: 30, lock: { directory, listProcesses: () => [], pollMs: 10 } })`
    const wrapper = spawn(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), '--input-type=module', '-e', code, directory, marker], { stdio: ['ignore', 'inherit', 'inherit'] })
    const closed = new Promise<number | null>(done => wrapper.once('close', status => done(status)))
    let group: number | undefined
    try {
      await waitFor(() => hasMarkedPid(marker) && readHostLock(directory)?.pgid !== undefined)
      group = heldRecord(directory).pgid
      wrapper.kill('SIGKILL')
      await closed
      const sleeper = markedPid(marker)
      const lines: string[] = []
      expect(await runExclusive(run(directory, ['true'], { waitSeconds: 1, report: line => lines.push(line) }))).toBe(EXCLUSIVE_WAIT_EXPIRED_EXIT)
      expect(lines).toEqual([expect.stringContaining('vitest lock held by run-w/2 (implementer)')])
      expect(hasExited(sleeper)).toBe(false)
      writeFileSync(hostLockPath(directory), JSON.stringify({ ...heldRecord(directory), deadline: secondsFromNow(-1) }))
      const start = Date.now()
      expect(await runExclusive(run(directory, ['sh', '-c', 'exit 0'], { waitSeconds: 5 }))).toBe(0)
      expect(Date.now() - start).toBeLessThan(3000)
      await waitFor(() => hasExited(sleeper), 2000)
      expect(existsSync(hostLockPath(directory))).toBe(false)
    } finally {
      if (group !== undefined) {
        try { process.kill(-group, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      }
      wrapper.kill('SIGKILL')
    }
  }, 30000)

  it('suggests waiting for the caller\'s own backgrounded call only when the holder has the caller\'s run, stage and role', async () => {
    const directory = lockDirectory()
    const lines: string[] = []
    const report = (line: string) => lines.push(line)
    const live = { pidStart: processStartTime(process.pid), since: new Date(Date.now() - 30_000).toISOString() }
    holder(directory, { ...owner('worker-run'), ...live })
    expect(await runExclusive(run(directory, ['true'], { waitSeconds: 0, report }))).toBe(EXCLUSIVE_WAIT_EXPIRED_EXIT)
    const fallback = { runId: 'worker', runDir: '', stage: 'worker', check: 'implementer', repository: '/repository' }
    holder(directory, { ...fallback, ...live })
    expect(await runExclusive(run(directory, ['true'], { waitSeconds: 0, owner: fallback, report }))).toBe(EXCLUSIVE_WAIT_EXPIRED_EXIT)
    holder(directory, { ...owner('worker-run'), check: 'correctness', ...live })
    expect(await runExclusive(run(directory, ['true'], { waitSeconds: 0, report }))).toBe(EXCLUSIVE_WAIT_EXPIRED_EXIT)
    expect(lines).toEqual([
      expect.stringMatching(/^downbeat exclusive: vitest lock held by worker-run\/1 \(unit\) for 3[01] s; retry in a minute or run a narrower test; if that holder is your own earlier call that Claude Code moved to the background, wait for it to finish instead$/),
      expect.stringMatching(/^downbeat exclusive: vitest lock held by worker\/worker \(implementer\) for 3[01] s; retry in a minute or run a narrower test$/),
      expect.stringMatching(/^downbeat exclusive: vitest lock held by worker-run\/1 \(correctness\) for 3[01] s; retry in a minute or run a narrower test$/),
    ])
  })

  it('reads --wait, --role and the command after --, and refuses anything else', () => {
    expect(parseExclusiveArguments(['--', 'npx', 'vitest', 'run'])).toEqual({ waitSeconds: 90, command: ['npx', 'vitest', 'run'] })
    expect(parseExclusiveArguments(['--wait', '540', '--role', 'correctness', '--', 'sh', '-c', 'exit 3', '--'])).toEqual({ waitSeconds: 540, role: 'correctness', command: ['sh', '-c', 'exit 3', '--'] })
    expect(parseExclusiveArguments(['--wait', '0', '--', 'true'])).toMatchObject({ waitSeconds: 0 })
    for (const args of [[], ['--'], ['true'], ['--wait', '541', '--', 'true'], ['--wait', '1.5', '--', 'true'], ['--wait', '--', 'true'], ['--role', '--', 'true'], ['--quiet', '--', 'true']]) {
      expect(() => parseExclusiveArguments(args), args.join(' ')).toThrow('usage: downbeat.ts exclusive')
    }
  })

  it('names a stage worktree\'s run and stage, and falls back to "worker"', () => {
    const home = lockDirectory()
    mkdirSync(join(home, '.downbeat', 'runs', 'plan-a-0123456789ab'), { recursive: true })
    const worktrees = join(home, '.worktrees', 'downbeat', 'plan-a-0123456789ab')
    expect(exclusiveOwner(join(worktrees, 'stage-02-2'), 'implementer')).toEqual({ runId: 'plan-a-0123456789ab', runDir: join(home, '.downbeat', 'runs', 'plan-a-0123456789ab'), stage: '2', check: 'implementer', repository: join(worktrees, 'stage-02-2') })
    expect(exclusiveOwner(join(worktrees, 'stage-09-_integration'), 'correctness')).toMatchObject({ stage: '_integration', check: 'correctness' })
    expect(exclusiveOwner(join(worktrees, 'stage-add-limiter'))).toMatchObject({ stage: 'add-limiter', check: 'worker' })
    expect(exclusiveOwner('/elsewhere/.worktrees/downbeat/plan-b-0123456789ab/plan')).toMatchObject({ runId: 'plan-b-0123456789ab', runDir: '', stage: 'plan' })
    expect(exclusiveOwner('/work/repository')).toEqual({ runId: 'worker', runDir: '', stage: 'worker', check: 'worker', repository: '/work/repository' })
  })
})

describe('the downbeat.ts exclusive command', () => {
  // The wrapper's wait must not depend on the vitest runs this machine happens to have.
  const EMPTY_PROCESS_TABLE = `import { createRequire, syncBuiltinESMExports } from 'node:module'
const childProcess = createRequire(import.meta.url)('node:child_process')
const realExecFileSync = childProcess.execFileSync
childProcess.execFileSync = (file, args, options) => file === 'ps' && args?.includes('-axww') ? '' : realExecFileSync(file, args, options)
syncBuiltinESMExports()
`

  function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, locks = lockDirectory()) {
    const profile = lockDirectory()
    const processTable = join(lockDirectory(), 'empty-process-table.mjs')
    writeFileSync(processTable, EMPTY_PROCESS_TABLE)
    const result = spawnSync(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), '--import', pathToFileURL(processTable).href, resolve('downbeat.ts'), 'exclusive', ...args], { cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: profile, DOWNBEAT_HOST_LOCK_DIR: locks, DOWNBEAT_GUARDS: '', ...env }, timeout: 20_000 })
    return { ...result, locks }
  }

  it('prints its usage and exits 1 without a command', () => {
    expect(cli(['--wait', '5'], lockDirectory())).toMatchObject({ status: 1, stderr: expect.stringContaining('usage: downbeat.ts exclusive [--wait <seconds>] [--role <role>] -- <command…>') })
  })

  it('ends a command at DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS with exit 124 and the limit line', () => {
    const result = cli(['--', 'sh', '-c', 'sleep 30'], lockDirectory(), { DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS: '3' })
    expect(result.status, result.stderr).toBe(124)
    expect(result.stderr).toContain('downbeat exclusive: the command was still running at the 3 s limit on waiting plus running (DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS)')
    expect(existsSync(hostLockPath(result.locks))).toBe(false)
  })

  it('refuses a limit outside 1 to 1800 seconds before taking the slot', () => {
    const result = cli(['--', 'true'], lockDirectory(), { DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS: '0' })
    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining("downbeat: DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS must be whole seconds from 1 to 1800, not '0'") })
    expect(existsSync(hostLockPath(result.locks))).toBe(false)
  })

  it('refuses an invalid limit with exit 1 instead of waiting out a busy slot', () => {
    const locks = lockDirectory()
    holder(locks, { runId: 'run-h', stage: '4', check: 'unit', pidStart: processStartTime(process.pid) })
    const recordBefore = readFileSync(hostLockPath(locks), 'utf8')
    const result = cli(['--wait', '5', '--', 'true'], lockDirectory(), { DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS: '0' }, locks)
    expect(result.status, result.stderr).toBe(1)
    expect(result.stderr).toContain("downbeat: DOWNBEAT_EXCLUSIVE_LIMIT_SECONDS must be whole seconds from 1 to 1800, not '0'")
    expect(readFileSync(hostLockPath(locks), 'utf8')).toBe(recordBefore)
  })

  it('refuses an uncapped vitest start before taking the slot', () => {
    const result = cli(['--', 'bash', '-c', './node_modules/.bin/vitest run a.test.ts'], lockDirectory())
    expect(result).toMatchObject({ status: 2, stderr: expect.stringContaining('starts vitest') })
    expect(result.stderr).toContain('--maxWorkers=4')
    expect(readdirSync(result.locks)).toEqual([])
  })

  const LOCK_COPYING_VITEST = '#!/bin/sh\ncp "$DOWNBEAT_HOST_LOCK_DIR/vitest.lock" "$DOWNBEAT_HOST_LOCK_DIR/held.json"\nexit 3\n'

  function packageWithLockCopyingVitest(directory: string): string {
    const packageDirectory = join(directory, 'packages', 'x')
    mkdirSync(join(packageDirectory, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(packageDirectory, 'node_modules', '.bin', 'vitest'), LOCK_COPYING_VITEST, { mode: 0o755 })
    return packageDirectory
  }

  function stageCheckout(runId: string): { runDir: string; packageDirectory: string } {
    const home = realpathSync(lockDirectory())
    const runDir = join(home, '.downbeat', 'runs', runId)
    mkdirSync(runDir, { recursive: true })
    const checkout = join(home, '.worktrees', 'downbeat', runId, 'stage-02-2')
    mkdirSync(checkout, { recursive: true })
    execFileSync('git', ['init', '-q', checkout])
    return { runDir, packageDirectory: packageWithLockCopyingVitest(checkout) }
  }

  const heldWhileRunning = (locks: string) => JSON.parse(readFileSync(join(locks, 'held.json'), 'utf8'))
  const workerVitestRun = (packageDirectory: string) => ['--role', 'implementer', '--', 'bash', '-c', `cd '${packageDirectory}' && ./node_modules/.bin/vitest run --maxWorkers=2 a.test.ts`]

  it('holds the slot as the run and stage of the stage worktree its command changes into, from a directory outside it', () => {
    const runId = 'plan-a-0123456789ab'
    const { runDir, packageDirectory } = stageCheckout(runId)
    const result = cli(workerVitestRun(packageDirectory), lockDirectory())
    expect(result.status, result.stderr).toBe(3)
    expect(heldWhileRunning(result.locks)).toMatchObject({ runId, runDir, stage: '2', check: 'implementer', pid: result.pid })
    expect(existsSync(hostLockPath(result.locks))).toBe(false)
  })

  it('holds the slot as "worker" when its command changes into no Downbeat worktree', () => {
    const packageDirectory = packageWithLockCopyingVitest(lockDirectory())
    const result = cli(workerVitestRun(packageDirectory), lockDirectory())
    expect(result.status, result.stderr).toBe(3)
    expect(heldWhileRunning(result.locks)).toMatchObject({ runId: 'worker', runDir: '', stage: 'worker', check: 'implementer' })
  })
})
