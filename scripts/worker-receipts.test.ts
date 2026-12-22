import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { nativeTransport } from './native.js'
import { execute, prepare } from './runner.js'
import { acceptedCompletion, completeWorker, readRequest, startWorker } from './workflow.js'

const completion = vi.hoisted(() => ({ beforeLink: undefined as ((path: string) => void) | undefined }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const linkSync: typeof fs.linkSync = (from, to) => {
    if (String(to).endsWith('.complete')) completion.beforeLink?.(String(to))
    fs.linkSync(from, to)
  }
  return { ...fs, linkSync }
})

const roots: string[] = []
const plugin = resolve('..')
afterEach(() => { completion.beforeLink = undefined; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(edit?: (plan: ReturnType<typeof fixturePlan>) => void) {
  const plan = fixturePlan()
  plan.stages[0].implementer.mcp = ['code-index']
  plan.coreReviewer.mcp = ['code-index']
  edit?.(plan)
  const root = mkdtempSync(join(tmpdir(), 'downbeat-receipts-')); roots.push(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim()
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
  writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
  writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'initial')
  const prepared = prepare(join(root, 'plan.yaml'), root)
  const profile = join(root, 'profile')
  return { root, ...prepared, advance: () => execute(prepared.runDir, { transport: nativeTransport(prepared.runDir, plugin, profile, {}, 'workflow'), provision() {}, progress() {} }) }
}

function pending(runDir: string) {
  return readdirSync(join(runDir, 'requests')).filter(file => file.endsWith('.json')).map(file => join(runDir, 'requests', file)).filter(path => !existsSync(`${path}.complete`))
}

const receipt = (path: string, name: string) => writeFileSync(`${path}.mcp-${name}`, JSON.stringify({ tool: `mcp__${name}__lookup` }), { mode: 0o600 })
const implemented = { complete: true, summary: 'Implemented and checked' }
const reviewed = { complete: true, findings: [], resolved: [], summary: 'Verified contract' }

function finish(path: string) {
  const request = readRequest(path)
  startWorker(path)
  if (request.dispatch.role === 'implementer') writeFileSync(join(request.dispatch.worktree, 'value.txt'), '1\n')
  for (const name of request.dispatch.mcp) receipt(path, name)
  completeWorker(path, JSON.stringify(request.dispatch.role === 'implementer' ? implemented : reviewed))
}

describe('worker completion receipts', () => {
  it('requires a successful scoped MCP receipt from every granted server before accepting completion', async () => {
    const task = fixture()
    await task.advance()
    const path = pending(task.runDir)[0]
    const request = readRequest(path)
    startWorker(path)
    writeFileSync(join(request.dispatch.worktree, 'value.txt'), '1\n')
    expect(() => completeWorker(path, JSON.stringify(implemented))).toThrow('No successful tool receipt from the scoped code-index server')
    expect(existsSync(`${path}.complete`)).toBe(false)
    receipt(path, 'code-index')
    expect(completeWorker(path, JSON.stringify(implemented))).toEqual({ completed: request.id })
  })

  it('shows other processes no completion until all of it is written, and keeps the first of two', async () => {
    const task = fixture()
    await task.advance()
    const path = pending(task.runDir)[0]
    const completionVisible: boolean[] = []
    completion.beforeLink = saved => { completionVisible.push(existsSync(saved)) }
    finish(path)
    expect(completionVisible).toEqual([false])
    const saved = readFileSync(`${path}.complete`, 'utf8')
    expect(JSON.parse(saved)).toMatchObject({ result: implemented, treeHash: expect.any(String), durationMs: expect.any(Number) })
    expect(() => completeWorker(path, JSON.stringify({ ...implemented, summary: 'Another result' }))).toThrow(expect.objectContaining({ code: 'EEXIST' }))
    expect(readFileSync(`${path}.complete`, 'utf8')).toBe(saved)
  })

  it('refuses, writing nothing, what completeWorker refuses before it writes, and accepts what it saves without saving it', async () => {
    const task = fixture()
    await task.advance()
    const path = pending(task.runDir)[0]
    const request = readRequest(path)
    expect(() => acceptedCompletion(path, JSON.stringify(implemented))).toThrow()
    startWorker(path)
    writeFileSync(join(request.dispatch.worktree, 'value.txt'), '1\n')
    expect(() => acceptedCompletion(path, JSON.stringify(implemented))).toThrow('No successful tool receipt from the scoped code-index server')
    expect(() => acceptedCompletion(path, JSON.stringify({ complete: true }))).toThrow()
    receipt(path, 'code-index')
    expect(acceptedCompletion(path, JSON.stringify(implemented))).toMatchObject({ request: { id: request.id }, result: implemented })
    expect(existsSync(`${path}.complete`)).toBe(false)
    execFileSync('git', ['checkout', '-q', '-b', 'elsewhere'], { cwd: request.dispatch.worktree })
    expect(() => acceptedCompletion(path, JSON.stringify(implemented))).toThrow('Worker changed Git history or branch; only the controller may commit')
    expect(() => completeWorker(path, JSON.stringify(implemented))).toThrow('Worker changed Git history or branch; only the controller may commit')
    execFileSync('git', ['checkout', '-q', '-'], { cwd: request.dispatch.worktree })
    writeFileSync(`${path}.cancelled`, '{}')
    expect(() => acceptedCompletion(path, JSON.stringify(implemented))).toThrow('Worker request was superseded')
    expect(existsSync(`${path}.complete`)).toBe(false)
  })

  it('refuses a reviewer completion whose worktree changed and any source change after completion', async () => {
    const task = fixture()
    await task.advance()
    finish(pending(task.runDir)[0])
    await task.advance()
    const reviewer = pending(task.runDir)[0]
    const request = readRequest(reviewer)
    expect(request.dispatch.role).toBe('correctness')
    startWorker(reviewer)
    receipt(reviewer, 'code-index')
    writeFileSync(join(request.dispatch.worktree, 'value.txt'), '2\n')
    expect(() => completeWorker(reviewer, JSON.stringify(reviewed))).toThrow('Reviewer modified the worktree')
    expect(existsSync(`${reviewer}.complete`)).toBe(false)

    const changed = fixture()
    await changed.advance()
    const implementer = pending(changed.runDir)[0]
    finish(implementer)
    writeFileSync(join(readRequest(implementer).dispatch.worktree, 'value.txt'), '2\n')
    const run = await changed.advance()
    expect(run.status).toBe('blocked')
    expect(run.error).toContain('changed after worker completion')
  })

  it('rejects a modified request identity and an invalid reviewer report', async () => {
    const task = fixture()
    await task.advance()
    finish(pending(task.runDir)[0])
    await task.advance()
    const reviewer = pending(task.runDir)[0]
    startWorker(reviewer)
    expect(() => completeWorker(reviewer, '{"complete":true}')).toThrow()
    const request = readRequest(reviewer)
    request.dispatch.worktree = task.root
    writeFileSync(reviewer, JSON.stringify(request))
    expect(() => startWorker(reviewer)).toThrow('identity changed')
  })

  it('refuses at completion a review that resolves an ID outside its open findings or downgrades one, so the reviewer can retry', async () => {
    const task = fixture()
    await task.advance()
    finish(pending(task.runDir)[0])
    await task.advance()
    const major = { id: 'F1', severity: 'major', file: 'value.txt', description: 'value.txt holds the wrong numeral', evidence: 'cat value.txt prints 1', fixedWhen: 'value.txt contains 2' }
    const initial = pending(task.runDir)[0]
    startWorker(initial); receipt(initial, 'code-index')
    expect(() => completeWorker(initial, JSON.stringify({ ...reviewed, resolved: ['AC-1'] }))).toThrow('correctness resolved an unknown finding: AC-1')
    expect(existsSync(`${initial}.complete`)).toBe(false)
    completeWorker(initial, JSON.stringify({ ...reviewed, findings: [major, { ...major, id: 'M1', severity: 'minor' }] }))
    await task.advance()
    const repair = pending(task.runDir)[0]
    startWorker(repair); receipt(repair, 'code-index')
    writeFileSync(join(readRequest(repair).dispatch.worktree, 'value.txt'), '2\n')
    completeWorker(repair, JSON.stringify(implemented))
    await task.advance()
    const again = pending(task.runDir)[0]
    startWorker(again); receipt(again, 'code-index')
    expect(() => completeWorker(again, JSON.stringify({ ...reviewed, resolved: ['M1'] }))).toThrow('correctness resolved an unknown finding: M1')
    expect(() => completeWorker(again, JSON.stringify({ ...reviewed, findings: [{ ...major, severity: 'minor' }] }))).toThrow('Resolve F1 with evidence instead of downgrading it')
    expect(existsSync(`${again}.complete`)).toBe(false)
    completeWorker(again, JSON.stringify({ ...reviewed, resolved: ['F1'] }))
    const run = await task.advance()
    expect(run.stages['1']).toMatchObject({ status: 'merged', review: { status: 'passed', open: [] } })
  })

  it('applies the downgrade refusal at completion only to the finding\'s own reviewer', async () => {
    const task = fixture(plan => { plan.stages[0].risks = ['performance']; plan.stages[0].reviewers = [{ role: 'performance', reason: 'value.txt is read on every request', model: 'opus', effort: 'high', mcp: [] }] })
    // Reviewers run one at a time, correctness first, so each is pending alone.
    const next = (role: string) => { const [path] = pending(task.runDir); expect(readRequest(path).dispatch.role).toBe(role); startWorker(path); return path }
    const major = { id: 'F1', severity: 'major', file: 'value.txt', description: 'value.txt holds the wrong numeral', evidence: 'cat value.txt prints 1', fixedWhen: 'value.txt contains 2' }
    await task.advance()
    finish(pending(task.runDir)[0])
    await task.advance()
    finish(pending(task.runDir)[0])
    await task.advance()
    completeWorker(next('performance'), JSON.stringify({ ...reviewed, findings: [major] }))
    await task.advance()
    const repair = next('implementer'); receipt(repair, 'code-index')
    writeFileSync(join(readRequest(repair).dispatch.worktree, 'value.txt'), '2\n')
    completeWorker(repair, JSON.stringify(implemented))
    await task.advance()
    const core = next('correctness'); receipt(core, 'code-index')
    completeWorker(core, JSON.stringify({ ...reviewed, findings: [{ ...major, severity: 'minor' }] }))
    await task.advance()
    const owner = next('performance')
    expect(() => completeWorker(owner, JSON.stringify({ ...reviewed, findings: [{ ...major, severity: 'minor' }] }))).toThrow('Resolve F1 with evidence instead of downgrading it')
    completeWorker(owner, JSON.stringify({ ...reviewed, resolved: ['F1'] }))
    expect((await task.advance()).stages['1']).toMatchObject({ status: 'merged', review: { status: 'passed', open: [], notes: [{ id: 'F1', reviewer: 'correctness' }] } })
  })

  it('accepts a review that could not run whatever it resolves, so the stage blocks on its own reason', async () => {
    const task = fixture()
    await task.advance()
    finish(pending(task.runDir)[0])
    await task.advance()
    const reviewer = pending(task.runDir)[0]
    startWorker(reviewer)
    completeWorker(reviewer, JSON.stringify({ ...reviewed, complete: false, resolved: ['AC-1'], summary: 'The checkout would not build' }))
    expect((await task.advance()).stages['1']).toMatchObject({ status: 'blocked', error: 'correctness could not complete review: The checkout would not build' })
  })
})
