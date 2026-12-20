import { execFileSync, spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { claimLiveness } from './runner.js'

const start = (pid: number): string => execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim()

describe('controller claim liveness', () => {
  it('treats this process as its own live owner', () => {
    expect(claimLiveness({ token: 'a', pid: process.pid })).toMatchObject({ alive: true })
    expect(claimLiveness({ token: 'a', pid: process.pid, pidStart: start(process.pid) })).toMatchObject({ alive: true })
  })

  it('disqualifies a recycled pid whose start time no longer matches the claim', () => {
    const liveness = claimLiveness({ token: 'a', pid: process.pid, pidStart: 'Tue Jan  1 00:00:00 2019' })
    expect(liveness.alive).toBe(false)
    expect(liveness.reason).toContain('recycled')
  })

  it.runIf(process.getuid?.() !== 0 && process.platform !== 'win32')('treats a pid owned by another user as not this run\'s owner instead of throwing EPERM', () => {
    // pid 1 exists and is root-owned, so process.kill(1, 0) raises EPERM. The old code rethrew
    // that, which blocked recovery for as long as the unrelated process lived.
    expect(() => process.kill(1, 0)).toThrow()
    expect(claimLiveness({ token: 'a', pid: 1 })).toMatchObject({ alive: false })
  })

  it('reports a dead owner whose check process group is also gone', () => {
    const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
    const liveness = claimLiveness({ token: 'a', pid: Number(dead), checkPid: Number(dead) })
    expect(liveness.alive).toBe(false)
    expect(liveness.reason).toContain('no longer exists')
  })

  it.runIf(process.platform !== 'win32')('keeps a claim alive while only its check process group survives', async () => {
    const dead = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }))
    const group = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })
    try {
      expect(claimLiveness({ token: 'a', pid: dead, checkPid: group.pid })).toMatchObject({ alive: true })
    } finally {
      process.kill(-group.pid!, 'SIGKILL')
      await new Promise(done => group.once('close', done))
    }
    expect(claimLiveness({ token: 'a', pid: dead, checkPid: group.pid }).alive).toBe(false)
  })
})
