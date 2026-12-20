import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { SPECIALISTS, type Plan } from './plan.js'
import { reviewScope, reviewScopeCli, runReview, type ReviewRecord } from './review-standalone.js'
import { READ_TOOLS, exclusivePrefix, sdkVitestLine } from './transport.js'
import { sessionsDirectory } from './checkpoint.js'
import { literal } from './report.js'

process.env.DOWNBEAT_CLAUDE_EXECUTABLE = 'bundled'
const userConfig = mkdtempSync(join(tmpdir(), 'downbeat-review-user-'))
process.env.CLAUDE_CONFIG_DIR = userConfig
afterAll(() => rmSync(userConfig, { recursive: true, force: true }))
const mock = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: mock.query }))

const plugin = resolve('..')
const roots: string[] = []
let active = 0
let peak = 0
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  mock.query.mockReset(); active = 0; peak = 0
})

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))
const write = (root: string, file: string, content: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), content) }
const commit = (root: string, message: string) => { git(root, 'add', '.'); git(root, 'commit', '-m', message); return git(root, 'rev-parse', 'HEAD') }

function repository(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-review-'))); roots.push(root)
  git(root, 'init', '-b', 'main'); git(root, 'config', 'user.email', 'test@example.com'); git(root, 'config', 'user.name', 'Test')
  write(root, 'a.ts', 'export const a = 1\n'); write(root, 'README.md', '# Readme\n')
  commit(root, 'initial')
  return root
}

function changed(): string {
  const root = repository()
  write(root, 'a.ts', 'export const a = 2\n')
  return root
}

function options(root: string) {
  const profile = mkdtempSync(join(tmpdir(), 'downbeat-review-profile-')); roots.push(profile)
  return { cwd: root, pluginRoot: plugin, profileDir: profile, progress() {} }
}

interface Call { prompt: string; options: any; role: string; refute: boolean }
function respond(answer: (call: Call) => unknown) {
  mock.query.mockImplementation(({ prompt, options: sdkOptions }) => ({ close() {}, async *[Symbol.asyncIterator]() {
    active++; peak = Math.max(peak, active)
    try {
      const role = [...prompt.matchAll(/^ROLE: ([a-z-]+)/gm)].at(-1)?.[1] ?? ''
      const output = await answer({ prompt, options: sdkOptions, role, refute: prompt.includes('FINDINGS TO TEST:') })
      yield { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', structured_output: output, session_id: `sdk-${role}`, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 1 }, duration_ms: 1 }
    } finally { active-- }
  } }))
}

const calls = (): Call[] => mock.query.mock.calls.map(([{ prompt, options: sdkOptions }]) => ({ prompt, options: sdkOptions, role: [...prompt.matchAll(/^ROLE: ([a-z-]+)/gm)].at(-1)?.[1] ?? '', refute: prompt.includes('FINDINGS TO TEST:') }))
const review = (findings: object[] = [], resolved: string[] = []) => ({ complete: true, findings, resolved, summary: 'Reviewed' })
const finding = (id: string, severity: string, file = 'a.ts') => ({ id, severity, file, description: `${id} defect`, evidence: `${id} path`, fixedWhen: `${id} fixed` })
const verdicts = (...entries: Array<[string, string]>) => ({ complete: true, verdicts: entries.map(([id, verdict]) => ({ id, verdict, evidence: `${id} ${verdict} because` })), summary: 'Tested' })
const record = (dir: string): ReviewRecord => JSON.parse(readFileSync(join(dir, 'review.json'), 'utf8'))
const section = (prompt: string, heading: string) => prompt.slice(prompt.indexOf(heading)).split('\n\n')[0]
// A dispatch's task as written to its instructions file, from its ROLE line on.
const task = (dir: string, label: string) => { const prompt = readFileSync(join(dir, `${label}.instructions.md`), 'utf8'); return prompt.slice(prompt.lastIndexOf('\nROLE: ') + 1) }

const correctness = { role: 'correctness', model: 'opus', effort: 'high', modelReason: 'Ordinary change with bounded callers' }
const security = { role: 'security', reason: 'The value gates access', model: 'opus', effort: 'xhigh', modelReason: 'Authorization boundary' }
const performance = { role: 'performance', reason: 'a.ts sits on the hot path', model: 'opus', effort: 'medium', modelReason: 'Bounded loop' }

function planRepository(): { root: string; path: string } {
  const root = repository()
  const plan: Plan = fixturePlan()
  plan.coreReviewer = { model: 'opus', effort: 'xhigh' }
  plan.stages[0] = { ...plan.stages[0], files: ['a.ts', 'a.test.ts'], acceptance: ['a exports 2'], risks: ['security'], implementer: { model: 'opus', effort: 'xhigh', mcp: [] }, reviewers: [{ role: 'security', reason: 'Token check at the boundary', model: 'opus', effort: 'xhigh' }] }
  plan.stages.push({ ...structuredClone(fixturePlan().stages[0]), id: '2', title: 'Second value', files: ['b.ts'], dependsOn: ['1'], risks: ['user-experience'],
    reviewers: [{ role: 'user-experience', reason: 'The value shows on the start page', model: 'opus', effort: 'medium', mcp: ['playwright'] }],
    journeys: [{ id: 'start-page', url: 'http://127.0.0.1:3000/', steps: ['Open the start page'], expected: ['The value is shown'] }] })
  plan.integration = { brief: 'Verify both values together.', risks: ['performance'], reviewers: [{ role: 'performance', reason: 'Both values load on startup', model: 'opus', effort: 'medium' }] }
  write(root, 'docs/plan.yaml', stringify(plan))
  commit(root, 'plan')
  return { root, path: join(root, 'docs/plan.yaml') }
}

describe('review scope', () => {
  it('diffs committed, uncommitted and untracked work from the base-branch merge-base, and only uncommitted work from --base HEAD', () => {
    const root = repository()
    const initial = git(root, 'rev-parse', 'HEAD')
    git(root, 'checkout', '-b', 'feature')
    write(root, 'a.ts', 'export const a = 2\n')
    const feature = commit(root, 'feature')
    expect(reviewScope(root)).toMatchObject({ repository: root, baseSha: initial, head: feature, files: ['a.ts'], lineCount: 2, proseOnly: false })
    write(root, 'notes/new.md', 'one\ntwo\n')
    expect(reviewScope(root)).toMatchObject({ baseSha: initial, files: ['a.ts', 'notes/new.md'], proseOnly: false })
    write(root, 'README.md', '# Readme\nMore\n')
    expect(reviewScope(root, { base: 'HEAD' })).toMatchObject({ baseSha: feature, files: ['README.md', 'notes/new.md'], lineCount: 3, proseOnly: true })
    expect(readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8').split('\n')).toContain('/.downbeat/reviews/')
  })

  it('resolves the configured base branch on origin, then locally, then origin\'s default branch, and refuses an empty diff', () => {
    const root = repository()
    expect(() => reviewScope(root)).toThrow(/Nothing to review/)
    git(root, 'checkout', '-b', 'feature')
    const [first, second] = ['a', 'b', 'c'].map(name => { write(root, `${name}.ts`, `export const ${name} = 2\n`); return commit(root, name) })
    git(root, 'update-ref', 'refs/remotes/origin/trunk', first)
    git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
    expect(reviewScope(root).files).toEqual(['a.ts', 'b.ts', 'c.ts'])
    git(root, 'update-ref', 'refs/remotes/origin/main', second)
    expect(reviewScope(root)).toMatchObject({ baseSha: second, files: ['c.ts'] })
    write(root, '.claude/orchestrate-plan.config.json', JSON.stringify({ baseBranch: 'develop' }))
    appendFileSync(join(root, '.git', 'info', 'exclude'), '/.claude/\n')
    expect(reviewScope(root)).toMatchObject({ baseSha: first, files: ['b.ts', 'c.ts'] })
    git(root, 'branch', 'develop', second)
    expect(reviewScope(root).baseSha).toBe(second)
  })

  it.each([[['--stage', '1']], [['--bogus']], [['--base']], [['--spec', 'x.md', '--base', 'main']]])('rejects the arguments %j', args => {
    expect(() => reviewScopeCli(args, repository())).toThrow(/usage: downbeat.ts review-scope/)
  })
})

describe('panel policy', () => {
  it.each([
    ['a model ID instead of a family alias', { panel: [{ ...correctness, model: 'claude-opus-5' }] }, /family alias/],
    ['security below xhigh', { panel: [correctness, { ...security, effort: 'high' }] }, /security work uses xhigh/],
    ['Sonnet on code', { panel: [{ ...correctness, model: 'sonnet', effort: 'low' }] }, /Sonnet is limited to documentation-only prose/],
    ['max effort', { panel: [{ ...correctness, effort: 'max' }] }, /max effort/],
    ['a panel without correctness', { panel: [security] }, /always includes correctness/],
    ['an unknown role', { panel: [correctness, { ...security, role: 'style' }] }, /Unknown reviewer role style/],
    ['a specialist without a FOCUS reason', { panel: [correctness, { role: 'security', model: 'opus', effort: 'xhigh', modelReason: 'Security' }] }, /FOCUS reason: security/],
    ['an entry without a modelReason', { panel: [{ role: 'correctness', model: 'opus', effort: 'high' }] }, /modelReason/],
    ['a full review that leaves a risk unconsidered', { mode: 'full', panel: [correctness, security], skipped: [{ role: 'performance', reason: 'No hot path' }] }, /unconsidered: concurrency/],
  ])('rejects %s before dispatching anything', async (_, request, error) => {
    const root = changed()
    const { baseSha, head } = reviewScope(root)
    await expect(runReview({ mode: 'code', scope: { baseSha, head }, ...request }, options(root))).rejects.toThrow(error)
    expect(mock.query).not.toHaveBeenCalled()
    expect(existsSync(join(root, '.downbeat', 'reviews'))).toBe(false)
  })

  it('refuses a scope without head or one that went stale after review-scope', async () => {
    const root = changed()
    const scope = reviewScope(root)
    await expect(runReview({ mode: 'code', scope: { baseSha: scope.baseSha }, panel: [correctness] }, options(root))).rejects.toThrow(/required property 'head'/)
    write(root, 'b.ts', 'export const b = 1\n')
    await expect(runReview({ mode: 'code', scope, panel: [correctness] }, options(root))).rejects.toThrow(/changed since review-scope/)
  })
})

describe('review run', () => {
  it('refutes blocking findings once per reviewer and merges a gap hunt after the panel', async () => {
    const root = changed()
    respond(async ({ role, refute }) => {
      await delay(10)
      if (refute) return role === 'correctness' ? verdicts(['C1', 'refuted']) : role === 'security' ? verdicts(['S1', 'confirmed']) : verdicts(['G1', 'downgraded'])
      if (role === 'correctness') return review([finding('C1', 'major'), finding('C2', 'minor')])
      if (role === 'security') return review([finding('S1', 'blocker')])
      if (role === 'gap-hunt') return review([finding('G1', 'major', 'README.md')])
      return review()
    })
    const skipped = Object.keys(SPECIALISTS).filter(role => !['security', 'performance'].includes(role)).map(role => ({ role, reason: `No ${role} path` }))
    const summary = await runReview({ mode: 'full', scope: reviewScope(root), panel: [correctness, security, performance], skipped }, options(root))
    expect(summary).toMatchObject({ verdict: 'CHANGES_REQUESTED', counts: { blocker: 1, major: 0, minor: 2, refuted: 1 }, recurring: [] })
    expect(summary.open).toEqual([{ id: 'S1', reviewer: 'security', severity: 'blocker', file: 'a.ts', description: 'S1 defect' }])
    const made = calls()
    expect(made.map(call => `${call.role}${call.refute ? '.refute' : ''}`).sort()).toEqual(['correctness', 'correctness.refute', 'gap-hunt', 'gap-hunt.refute', 'performance', 'security', 'security.refute'])
    expect(peak).toBe(2)
    const discipline = readFileSync(join(plugin, 'runtime', 'worker-discipline.md'), 'utf8')
    for (const call of made) {
      expect(call.options).toMatchObject({ cwd: root, strictMcpConfig: true, tools: READ_TOOLS, mcpServers: {}, systemPrompt: `${discipline}\n${sdkVitestLine(call.role === 'gap-hunt' ? 'correctness' : call.role)}\n` })
      expect(call.options.outputFormat.schema.required).toContain(call.refute ? 'verdicts' : 'findings')
    }
    const refuter = made.find(call => call.refute && call.role === 'correctness')!
    expect(refuter.prompt).toContain(`INSTRUCTION SOURCE: ${join(plugin, 'runtime', 'refute.md')}`)
    const guide = (role: string) => `INSTRUCTION SOURCE: ${join(plugin, 'runtime', 'specialists', `${role}.md`)}`
    expect(made.find(call => call.role === 'correctness' && !call.refute)!.prompt).toContain(guide('correctness'))
    for (const call of made.filter(entry => entry.refute || entry.role === 'gap-hunt')) expect(call.prompt).not.toContain(join(plugin, 'runtime', 'specialists'))
    expect(section(refuter.prompt, 'FINDINGS TO TEST:')).toContain('"id":"C1"')
    expect(section(refuter.prompt, 'FINDINGS TO TEST:')).not.toContain('"id":"C2"')
    expect(made.find(call => call.refute && call.role === 'security')!.options.effort).toBe('xhigh')
    const hunt = made.find(call => call.role === 'gap-hunt' && !call.refute)!
    expect(hunt.options).toMatchObject({ model: 'opus', effort: 'high' })
    expect(hunt.prompt).toContain(`INSTRUCTION SOURCE: ${join(plugin, 'runtime', 'gap-hunt.md')}`)
    for (const id of ['C1', 'C2', 'S1']) expect(section(hunt.prompt, 'PANEL FINDINGS (never re-report):')).toContain(`"id":"${id}"`)
    expect(section(hunt.prompt, 'UNSELECTED RISKS:')).toContain(`concurrency: ${SPECIALISTS.concurrency} Skipped: No concurrency path`)
    expect(made.indexOf(hunt)).toBeGreaterThan(Math.max(...['correctness', 'security', 'performance'].map(role => made.findIndex(call => call.role === role && !call.refute))))
    const report = readFileSync(summary.report, 'utf8')
    expect(report).toContain('- concurrency: No concurrency path')
    expect(report).not.toContain('Not selected')
    expect(report).toContain('## Refuted (1)')
    expect(report).toContain('C1 refuted because')
    expect(report).toContain('downgraded: G1 downgraded because')
    expect(record(summary.reviewDir).gap.notes).toEqual([expect.objectContaining({ id: 'G1', reviewer: 'gap-hunt', severity: 'minor' })])
  })

  it('ends a first gap hunt with the panel findings and every unselected risk, skipped or not selected', async () => {
    const root = changed()
    respond(({ role }) => review(role === 'correctness' ? [finding('C1', 'major'), finding('C2', 'minor')] : role === 'security' ? [finding('S1', 'blocker')] : []))
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security], skipped: [{ role: 'performance', reason: 'No hot path' }], gapHunt: true, refute: false }, options(root))
    const shown = (id: string, reviewer: string, severity: string) => ({ reviewer, id, severity, file: 'a.ts', description: `${id} defect` })
    const risks = Object.entries(SPECIALISTS).filter(([role]) => role !== 'security').map(([role, risk]) => `${role}: ${risk}${role === 'performance' ? ' Skipped: No hot path' : ' Not selected.'}`)
    expect(task(summary.reviewDir, 'gap-hunt')).toBe(['ROLE: gap-hunt', `PANEL FINDINGS (never re-report):\n${JSON.stringify([shown('C1', 'correctness', 'major'), shown('S1', 'security', 'blocker'), shown('C2', 'correctness', 'minor')])}`, `UNSELECTED RISKS:\n${risks.join('\n')}`].join('\n\n'))
  })

  it('keeps blocking findings open and dispatches no refuter when refutation is off, logging progress beside the record', async () => {
    const root = changed()
    respond(() => review([finding('C1', 'major')]))
    const lines: string[] = []
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness], refute: false }, { ...options(root), progress: (line: string) => { lines.push(line) } })
    expect(summary).toMatchObject({ verdict: 'CHANGES_REQUESTED', counts: { major: 1, refuted: 0 } })
    expect(summary.unrefuted).toBeUndefined()
    expect(mock.query).toHaveBeenCalledTimes(1)
    const id = basename(summary.reviewDir)
    expect(lines).toEqual([`review ${id}: ${summary.reviewDir}`, `review ${id}: CHANGES_REQUESTED`])
    expect(readFileSync(join(summary.reviewDir, 'progress.log'), 'utf8')).toContain(`review ${id}: correctness started (opus/high)`)
  })

  it('checkpoints the record after each settled dispatch, so a killed run resumes only its unfinished work', async () => {
    const root = changed()
    const killed = realpathSync(mkdtempSync(join(tmpdir(), 'downbeat-killed-'))); roots.push(killed)
    await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security] }, { ...options(root), dispatch: async job => {
      if (job.label === 'security') {
        await delay(10)
        const [dir] = readdirSync(join(root, '.downbeat', 'reviews'))
        copyFileSync(join(root, '.downbeat', 'reviews', dir, 'review.json'), join(killed, 'review.json'))
        throw new Error('killed')
      }
      return { result: job.label === 'correctness' ? review([finding('C1', 'major')]) : verdicts(['C1', 'confirmed']) }
    } })
    expect(record(killed)).toMatchObject({ verdict: 'INCOMPLETE', covered: ['correctness'], incomplete: [{ label: 'security', reason: 'not finished' }], unrefuted: ['correctness:C1'], state: { open: [{ id: 'C1' }] } })
    const labels: string[] = []
    const resumed = await runReview({ resume: killed }, { ...options(root), dispatch: async job => {
      labels.push(job.label)
      return { result: job.label === 'security' ? review() : verdicts(['C1', 'confirmed']) }
    } })
    expect(labels).toEqual(['security', 'correctness.refute'])
    expect(resumed).toMatchObject({ verdict: 'CHANGES_REQUESTED', open: [{ id: 'C1' }] })
    expect(resumed.unrefuted).toBeUndefined()
    expect(record(resumed.reviewDir)).toMatchObject({ state: { rounds: 0 }, covered: ['correctness', 'security'] })
  })

  it('keeps a blocker the refuter lowers to major open, requires the lower severity, and hunts gaps after a panel blocker', async () => {
    const root = changed()
    respond(({ role, refute }) => refute ? { complete: true, verdicts: [{ id: 'C1', verdict: 'downgraded', severity: 'major', evidence: 'real, but no data loss' }, { id: 'C2', verdict: 'downgraded', evidence: 'cosmetic' }], summary: 'Tested' }
      : review(role === 'correctness' ? [finding('C1', 'blocker'), finding('C2', 'major')] : []))
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness] }, options(root))
    expect(summary).toMatchObject({ verdict: 'CHANGES_REQUESTED', counts: { blocker: 0, major: 1, minor: 1 }, open: [{ id: 'C1', severity: 'major', description: 'C1 defect (downgraded: real, but no data loss)' }] })
    expect(calls().map(call => `${call.role}${call.refute ? '.refute' : ''}`).sort()).toEqual(['correctness', 'correctness.refute', 'gap-hunt'])
    expect(record(summary.reviewDir).gapHunt).toBe(true)
    mock.query.mockReset()
    respond(({ role, refute }) => refute ? verdicts(['C1', 'downgraded']) : review(role === 'correctness' ? [finding('C1', 'blocker')] : []))
    const unnamed = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness] }, options(root))
    expect(unnamed).toMatchObject({ open: [{ id: 'C1', severity: 'blocker' }], unrefuted: ['correctness:C1'] })
    expect(record(unnamed.reviewDir).refutations[0].error).toMatch(/Downgraded C1 needs a severity below blocker/)
  })

  it('discards results from a dispatch that changed the checkout and starts nothing after it', async () => {
    const root = changed()
    respond(async ({ role, options: sdkOptions }) => {
      if (role === 'security') { writeFileSync(join(sdkOptions.cwd, 'mutated.txt'), 'probe\n'); return review([finding('S1', 'major')]) }
      await delay(50)
      return review([finding('C1', 'major')])
    })
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security, performance] }, options(root))
    expect(summary.verdict).toBe('INCOMPLETE')
    expect(summary.open).toEqual([])
    expect(mock.query).toHaveBeenCalledTimes(2)
    expect(Object.fromEntries(summary.incomplete!.map(entry => [entry.label, entry.reason]))).toEqual({
      correctness: expect.stringContaining('changed while correctness ran; its result is discarded'),
      security: expect.stringContaining('changed while security ran; its result is discarded'),
      performance: 'not run: the checkout changed while security ran',
    })
    expect(summary.checkoutChanged).toEqual({ during: 'security', status: [' M a.ts', '?? mutated.txt'], diffstat: expect.stringContaining('1 file changed') })
    expect(existsSync(join(summary.reviewDir, 'performance.instructions.md'))).toBe(false)
  })

  it('treats a checkout it cannot fingerprint after a dispatch as changed instead of rejecting the review', async () => {
    const root = changed()
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness] }, { ...options(root), dispatch: async () => {
      writeFileSync(join(root, 'unreadable.txt'), 'probe\n', { mode: 0o000 })
      return { result: review() }
    } })
    expect(summary).toMatchObject({ verdict: 'INCOMPLETE', incomplete: [{ label: 'correctness', reason: expect.stringMatching(/changed while correctness ran \(fingerprint failed: .*EACCES.*\); its result is discarded/) }], checkoutChanged: { during: 'correctness', status: expect.arrayContaining(['?? unreadable.txt']) } })
    expect(record(summary.reviewDir).fingerprints.after).toMatch(/^unavailable: .*EACCES/)
  })

  it('marks the review incomplete when a refuter changes the checkout and leaves its findings unrefuted', async () => {
    const root = changed()
    respond(({ refute, options: sdkOptions }) => {
      if (!refute) return review([finding('C1', 'major')])
      writeFileSync(join(sdkOptions.cwd, 'a.ts'), 'export const a = 999\n')
      return verdicts(['C1', 'refuted'])
    })
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness] }, options(root))
    expect(summary).toMatchObject({ verdict: 'INCOMPLETE', open: [{ id: 'C1' }], unrefuted: ['correctness:C1'], incomplete: [{ label: 'correctness.refute', reason: expect.stringContaining('changed while correctness.refute ran') }], checkoutChanged: { during: 'correctness.refute', status: [' M a.ts'] } })
    expect(readFileSync(summary.report, 'utf8')).toContain('## Checkout changed while correctness.refute ran')
  })

  it.each([
    ['an invalid report', { complete: true, findings: [finding('C1', 'critical')], resolved: [], summary: 'Bad' }, /Invalid review/],
    ['an incomplete report', { complete: false, findings: [], resolved: [], summary: 'Could not run tests' }, /could not complete review: Could not run tests/],
    ['a first review that resolves an unknown finding', review([], ['X1']), /resolved an unknown finding/],
  ])('marks the review incomplete for %s and keeps the other reviewers\' findings', async (_, report, reason) => {
    const root = changed()
    respond(({ role, refute }) => refute ? verdicts(['S1', 'confirmed']) : role === 'correctness' ? report : review([finding('S1', 'major')]))
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security] }, options(root))
    expect(summary.verdict).toBe('INCOMPLETE')
    expect(summary.incomplete).toEqual([{ label: 'correctness', reason: expect.stringMatching(reason) }])
    expect(summary.open.map(open => open.id)).toEqual(['S1'])
  })

  it('validates what an injected dispatcher returns, so a malformed refutation keeps its findings open', async () => {
    const root = changed()
    const labels: string[] = []
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security] }, { ...options(root), dispatch: async job => {
      labels.push(job.label)
      return { result: job.label === 'security' ? { complete: true, findings: [{ id: 'S1' }], resolved: [], summary: 'Bad' } : review([finding('C1', 'major')]) }
    } })
    expect(labels).toEqual(['correctness', 'security', 'correctness.refute'])
    expect(summary).toMatchObject({ verdict: 'INCOMPLETE', incomplete: [{ label: 'security', reason: expect.stringContaining('Invalid review') }], open: [{ id: 'C1' }], unrefuted: ['correctness:C1'] })
    expect(record(summary.reviewDir).refutations).toEqual([expect.objectContaining({ reviewer: 'correctness', error: expect.stringContaining('Invalid refutation') })])
    expect(mock.query).not.toHaveBeenCalled()
    labels.length = 0
    const resumed = await runReview({ resume: summary.reviewDir }, { ...options(root), dispatch: async job => {
      labels.push(job.label)
      return { result: job.label === 'security' ? review() : verdicts(['C1', 'refuted']) }
    } })
    expect(labels).toEqual(['security', 'correctness.refute'])
    expect(resumed).toMatchObject({ verdict: 'PASS', counts: { refuted: 1 } })
  })

  it('grants every reviewer no MCP server and accepts its report without a tool receipt', async () => {
    const root = changed()
    respond(() => review())
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security] }, options(root))
    expect(summary.verdict).toBe('PASS')
    expect(summary).not.toHaveProperty('incomplete')
    expect(calls().map(call => call.role)).toEqual(['correctness', 'security'])
    for (const call of calls()) {
      expect(call.options.mcpServers).toEqual({})
      expect(call.options.allowedTools).toEqual(READ_TOOLS)
    }
  })

  it('gives every SDK reviewer the VITEST line with the wrapper its tool guard names, byte for byte, whatever plugin root the review reads', async () => {
    const root = changed()
    const pluginCopy = mkdtempSync(join(tmpdir(), 'downbeat-review-plugin-')); roots.push(pluginCopy)
    cpSync(join(plugin, 'runtime'), join(pluginCopy, 'runtime'), { recursive: true })
    for (const file of ['orchestrate-plan.config.json', 'orchestrate-plan.config.schema.json']) copyFileSync(join(plugin, file), join(pluginCopy, file))
    respond(() => review())
    await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security] }, { ...options(root), pluginRoot: pluginCopy })
    const vitest = './node_modules/.bin/vitest run a.test.ts'
    expect(calls()).toHaveLength(2)
    for (const call of calls()) {
      expect(call.options.systemPrompt.startsWith(readFileSync(join(pluginCopy, 'runtime', 'worker-discipline.md'), 'utf8'))).toBe(true)
      const lines = call.options.systemPrompt.split('\n').filter((line: string) => line.startsWith('VITEST: '))
      expect(lines, call.role).toHaveLength(1)
      const linePrefix = /^VITEST: from your first vitest call, run it as `(.+) bash -c '<command>'`, /.exec(lines[0])?.[1]
      const guard = call.options.hooks.PreToolUse[0].hooks[0]
      const denied = await guard({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: vitest }, tool_use_id: '1', session_id: 's', transcript_path: '/tmp/transcript', cwd: root }, '1', { signal: new AbortController().signal })
      const denyPrefix = /Run `(.+) bash -c '\.\/node_modules\/\.bin\/vitest run a\.test\.ts'` instead/.exec(denied.hookSpecificOutput.permissionDecisionReason)?.[1]
      expect(linePrefix, call.role).toBe(denyPrefix)
      expect(linePrefix, call.role).toBe(exclusivePrefix(process.execPath, plugin, call.role))
    }
  })

  it('persists the record, re-reviews only correctness and open-finding owners on resume, and flags recurrences', async () => {
    const root = changed()
    const scope = reviewScope(root)
    respond(({ role, refute }) => refute ? verdicts([role === 'security' ? 'S1' : 'C1', 'confirmed']) : review(role === 'security' ? [finding('S1', 'major')] : role === 'correctness' ? [finding('C1', 'major', 'README.md')] : []))
    const first = await runReview({ mode: 'code', scope, panel: [correctness, security, performance] }, options(root))
    expect(first.verdict).toBe('CHANGES_REQUESTED')
    expect(readdirSync(first.reviewDir).filter(name => name.endsWith('.md')).sort()).toEqual(['correctness.instructions.md', 'correctness.refute.instructions.md', 'performance.instructions.md', 'report.md', 'security.instructions.md', 'security.refute.instructions.md'])
    const report = readFileSync(first.report, 'utf8')
    for (const text of ['Advisory; not a stage-review receipt.', '| security | opus / xhigh | 1 finding |', 'Evidence: S1 path. Fixed when: S1 fixed.', '- Not selected: concurrency, data-migration, api-contract, accessibility,']) expect(report).toContain(text)
    const saved = record(first.reviewDir)
    expect(saved).toMatchObject({ mode: 'code', scope: { baseSha: scope.baseSha, files: ['a.ts'] }, state: { open: [{ id: 'C1', reviewer: 'correctness' }, { id: 'S1', reviewer: 'security' }] }, verdict: 'CHANGES_REQUESTED' })
    expect(saved.fingerprints.after).toBe(saved.fingerprints.before)
    expect(git(root, 'status', '--porcelain')).not.toContain('.downbeat')

    write(root, 'a.ts', 'export const a = 3\n')
    mock.query.mockReset()
    respond(({ role }) => role === 'security' ? review([], ['S1']) : review([finding('C1', 'major', 'README.md')]))
    const second = await runReview({ resume: first.reviewDir }, options(root))
    expect(second).toMatchObject({ verdict: 'CHANGES_REQUESTED', open: [{ id: 'C1', reviewer: 'correctness' }] })
    expect(calls().map(call => `${call.role}${call.refute ? '.refute' : ''}`)).toEqual(['correctness', 'security'])
    const resumed = calls().find(call => call.role === 'security')!.prompt
    expect(resumed).toContain('REVIEW ROUND: 1')
    expect(section(resumed, 'OPEN FINDINGS (')).toContain('"id":"S1"')
    expect(record(second.reviewDir)).toMatchObject({ resumedFrom: saved.id, resolved: [{ id: 'S1', reviewer: 'security' }], state: { rounds: 1, open: [{ id: 'C1' }] } })

    mock.query.mockReset()
    respond(({ role, refute }) => refute ? verdicts([role === 'security' ? 'S7' : 'C3', 'confirmed']) : review([finding(role === 'security' ? 'S7' : 'C3', 'major')]))
    const third = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security] }, options(root))
    expect(third.recurring).toEqual([{ id: 'S7', reviewer: 'security', file: 'a.ts', prior: `${record(second.reviewDir).id}/S1`, priorDescription: 'S1 defect' }])
  })

  it('gives a reviewer that never completed an initial brief, and a gap hunt that owns open findings a verify-only brief, on resume after a repair', async () => {
    const root = changed()
    respond(({ role }) => role === 'security' ? { complete: false, findings: [], resolved: [], summary: 'Server did not start' } : review(role === 'gap-hunt' ? [finding('G1', 'major')] : []))
    const first = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security, performance], gapHunt: true, refute: false }, options(root))
    expect(first).toMatchObject({ verdict: 'INCOMPLETE', open: [{ id: 'G1', reviewer: 'gap-hunt' }] })
    write(root, 'a.ts', 'export const a = 3\n')
    mock.query.mockReset()
    respond(({ role }) => review([], role === 'gap-hunt' ? ['G1'] : []))
    const second = await runReview({ resume: first.reviewDir }, options(root))
    const [core, retried, hunt] = calls()
    expect([core, retried, hunt].map(call => call.role)).toEqual(['correctness', 'security', 'gap-hunt'])
    expect(core.prompt).toContain('REVIEW ROUND: 1')
    expect(retried.prompt).toContain('INITIAL REVIEW for this role')
    expect(retried.prompt).not.toContain('REVIEW ROUND')
    expect(section(hunt.prompt, 'OPEN FINDINGS (')).toContain('"reviewer":"gap-hunt"')
    for (const text of ['UNSELECTED RISKS', 'PANEL FINDINGS', join(plugin, 'runtime', 'gap-hunt.md')]) expect(hunt.prompt).not.toContain(text)
    expect(task(second.reviewDir, 'gap-hunt')).toBe('ROLE: gap-hunt\n\nQUESTION: Do your open findings (reviewer gap-hunt) still hold? Verify only; search for no new gaps.')
    expect(second.verdict).toBe('PASS')
    expect(record(second.reviewDir)).toMatchObject({ resolved: [expect.objectContaining({ id: 'G1', reviewer: 'gap-hunt' })], covered: expect.arrayContaining(['correctness', 'performance', 'gap-hunt', 'security']) })
  })

  it('treats closing another owner\'s finding or a note as a cross-reference on resume, but still refuses an unknown ID', async () => {
    const root = changed()
    respond(({ role }) => review(role === 'gap-hunt' ? [finding('G1', 'major'), finding('G2', 'minor')] : role === 'correctness' ? [finding('C1', 'major'), finding('C2', 'minor')] : []))
    const first = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness], gapHunt: true, refute: false }, options(root))
    expect(first.open.map(item => item.id).sort()).toEqual(['C1', 'G1'])
    write(root, 'a.ts', 'export const a = 3\n')
    mock.query.mockReset()
    respond(({ role }) => review([], role === 'gap-hunt' ? ['G1', 'G2', 'C2'] : ['C1', 'G1', 'C2']))
    const second = await runReview({ resume: first.reviewDir }, options(root))
    expect(second).toMatchObject({ verdict: 'PASS' })
    expect(second.incomplete).toBeUndefined()
    expect(record(second.reviewDir).resolved.map(item => `${item.reviewer}:${item.id}`).sort()).toEqual(['correctness:C1', 'gap-hunt:G1'])
    mock.query.mockReset()
    respond(({ role }) => review([], role === 'gap-hunt' ? ['G1', 'X9'] : ['C1']))
    const third = await runReview({ resume: first.reviewDir }, options(root))
    expect(third.incomplete).toEqual([expect.objectContaining({ label: 'gap-hunt', reason: 'gap-hunt resolved an unknown finding: X9' })])
  })

  it('does not count a finding an earlier review refuted as a recurrence', async () => {
    const root = changed()
    respond(({ refute }) => refute ? verdicts(['C1', 'refuted']) : review([finding('C1', 'major')]))
    const first = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness] }, options(root))
    expect(first).toMatchObject({ verdict: 'PASS', counts: { refuted: 1 }, recurring: [] })
    respond(({ refute }) => refute ? verdicts(['C9', 'confirmed']) : review([finding('C9', 'major')]))
    const second = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness] }, options(root))
    expect(second).toMatchObject({ verdict: 'CHANGES_REQUESTED', open: [{ id: 'C9', file: 'a.ts' }], recurring: [] })
  })

  it('reviews a plan stage with its panel verbatim and reports changes outside its files', async () => {
    const { root, path } = planRepository()
    write(root, 'a.ts', 'export const a = 2\n'); write(root, 'z.ts', 'export const z = 1\n')
    const scope = reviewScope(root, { plan: path, stage: '1' })
    expect(scope.plan).toMatchObject({ stage: '1', outside: ['z.ts'], panel: [{ role: 'correctness', model: 'opus', effort: 'xhigh' }, { role: 'security', reason: 'Token check at the boundary', model: 'opus', effort: 'xhigh' }] })
    expect(reviewScope(root, { plan: path, integration: true }).plan!.panel.map(entry => entry.role)).toEqual(['correctness', 'performance'])
    expect(() => reviewScope(root, { plan: path })).toThrow(/--stage <id> \(1, 2\) or --integration/)
    await expect(runReview({ mode: 'code', scope, panel: [correctness] }, options(root))).rejects.toThrow(/verbatim/)
    respond(() => review())
    const summary = await runReview({ mode: 'code', scope: { baseSha: scope.baseSha, head: scope.head, plan: { path, stage: '1' } } }, options(root))
    expect(summary.verdict).toBe('PASS')
    const made = calls()
    expect(made.map(call => [call.role, call.options.effort])).toEqual([['correctness', 'xhigh'], ['security', 'xhigh']])
    const prompt = made[0].prompt
    for (const text of ['ACCEPTANCE:\na exports 2', 'CHANGES OUTSIDE OWNED FILES:\nz.ts', 'QUESTION: Does the implementation meet acceptance', `DIFF BASE: ${scope.baseSha} (include untracked files`]) expect(prompt).toContain(text)
    expect(made[1].prompt).toContain('FOCUS (the planner\'s pointer; answer the whole question): Token check at the boundary')
    expect(readFileSync(summary.report, 'utf8')).toContain('## Changes outside owned files\n\n- z.ts')
    mock.query.mockReset()
    respond(() => review())
    const journeys = await runReview({ mode: 'code', scope: { baseSha: scope.baseSha, head: scope.head, plan: { path, stage: '2' } } }, options(root))
    expect(calls().map(call => [call.role, call.options.mcpServers])).toEqual([['correctness', {}], ['user-experience', {}]])
    expect(calls()[1].prompt).not.toMatch(/^JOURNEYS/m)
    const report = readFileSync(journeys.report, 'utf8')
    expect(report).toContain('Browser journeys start-page were not run; the orchestrated user-experience review of this stage runs them.')
    expect(report).not.toContain('/qa --journeys')
  })

  it('runs a saved plan\'s panel with the model IDs and effort it recorded', async () => {
    const root = repository()
    const plan: Plan = fixturePlan()
    plan.coreReviewer = { model: 'claude-opus-5-5', effort: 'max' }
    plan.stages[0] = { ...plan.stages[0], files: ['a.ts'], risks: ['user-experience'], reviewers: [{ role: 'user-experience', reason: 'The value shows on the start page', model: 'claude-opus-5-5', effort: 'high', mcp: ['playwright'] }],
      journeys: [{ id: 'start-page', url: 'http://127.0.0.1:3000/', steps: ['Open the start page'], expected: ['The value is shown'] }] }
    write(root, 'docs/plan.yaml', stringify(plan))
    commit(root, 'plan')
    write(root, 'a.ts', 'export const a = 2\n')
    respond(() => review())
    const summary = await runReview({ mode: 'code', scope: reviewScope(root, { plan: join(root, 'docs/plan.yaml') }) }, options(root))
    expect(summary.verdict).toBe('PASS')
    expect(calls().map(call => [call.role, call.options.model, call.options.effort])).toEqual([['correctness', 'claude-opus-5-5', 'max'], ['user-experience', 'claude-opus-5-5', 'high']])
    const report = readFileSync(summary.report, 'utf8')
    expect(report).toContain('the model policy for new plans is not re-applied')
    expect(report).toContain(`\`/qa --journeys=${join(root, 'docs/plan.yaml')}\` runs them.`)
  })
})

describe('the quota guard on review jobs', () => {
  const HOUR = 3_600_000
  const at = (offset: number) => new Date(Date.now() + offset).toISOString()
  function heartbeat(profile: string, rateLimits: object[]) {
    mkdirSync(sessionsDirectory(profile), { recursive: true })
    writeFileSync(join(sessionsDirectory(profile), 'parent.downbeat.mod.json'), JSON.stringify({ protocol: 1, plugin: 'downbeat', interactive: true, at: new Date().toISOString(), rateLimits }))
  }
  const stopped = (kind: string, used: number, resetsAt: string, dir: string) => `Quota stop: ${kind} window at ${used}% (guards.quota.stopAt 95), resets ${resetsAt}. The job was not started; run /review --resume ${dir} after the reset.`

  it('starts no reviewer while a window is over stopAt, records each job incomplete with the stop, and runs them on --resume after the reset', async () => {
    const root = changed()
    const settings = options(root)
    const weekly = { kind: 'seven_day', percentUsed: 96, resetsAt: at(72 * HOUR) }
    heartbeat(settings.profileDir, [weekly])
    const labels: string[] = []
    const dispatch = async (job: { label: string }) => { labels.push(job.label); return { result: review() } }
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security] }, { ...settings, dispatch })
    expect(labels).toEqual([])
    const reason = stopped('seven_day', 96, weekly.resetsAt, summary.reviewDir)
    expect(summary).toMatchObject({ verdict: 'INCOMPLETE', incomplete: [{ label: 'correctness', reason }, { label: 'security', reason }] })
    expect(record(summary.reviewDir).dispatched).toEqual([])
    expect(existsSync(join(summary.reviewDir, 'correctness.instructions.md'))).toBe(false)
    expect(readFileSync(summary.report, 'utf8')).toContain(`- correctness: ${literal(reason)}`)
    heartbeat(settings.profileDir, [{ ...weekly, resetsAt: at(-HOUR) }])
    const resumed = await runReview({ resume: summary.reviewDir }, { ...settings, dispatch })
    expect(labels.sort()).toEqual(['correctness', 'security'])
    expect(resumed.verdict).toBe('PASS')
  })

  it('stops the jobs after a reviewer whose SDK session reported a window at stopAt, one Claude Code would otherwise wait out', async () => {
    const root = changed()
    const labels: string[] = []
    const resetsAt = Math.floor((Date.now() + 2 * HOUR) / 1000)
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security, performance] }, { ...options(root), dispatch: async (job, { onEvent }) => {
      labels.push(job.label)
      onEvent({ type: 'rate-limit', elapsedMs: 1, rateLimits: [{ kind: 'five_hour', percentUsed: 96, resetsAt: new Date(resetsAt * 1000).toISOString() }] })
      return { result: review() }
    } })
    expect(labels).toEqual(['correctness'])
    const reason = stopped('five_hour', 96, new Date(resetsAt * 1000).toISOString(), summary.reviewDir)
    expect(summary).toMatchObject({ verdict: 'INCOMPLETE', incomplete: [{ label: 'security', reason }, { label: 'performance', reason }] })
    expect(readFileSync(join(summary.reviewDir, 'correctness.sdk-events.jsonl'), 'utf8')).toContain('"type":"rate-limit"')
  })

  it('stops the next job on a window the session itself reported through the SDK dispatcher', async () => {
    const root = changed()
    const resetsAt = Math.floor((Date.now() + 2 * HOUR) / 1000)
    mock.query.mockImplementation(() => ({ close() {}, async *[Symbol.asyncIterator]() {
      yield { type: 'rate_limit_event', uuid: 'u1', session_id: 'sdk-correctness', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.97, resetsAt } }
      yield { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', structured_output: review([finding('C1', 'major')]), session_id: 'sdk-correctness', num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 1 }, duration_ms: 1 }
    } }))
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness] }, options(root))
    expect(mock.query).toHaveBeenCalledTimes(1)
    expect(summary).toMatchObject({ verdict: 'INCOMPLETE', open: [{ id: 'C1' }], incomplete: [{ label: 'correctness.refute', reason: stopped('five_hour', 97, new Date(resetsAt * 1000).toISOString(), summary.reviewDir) }] })
    const events = readFileSync(join(summary.reviewDir, 'correctness.sdk-events.jsonl'), 'utf8')
    expect(events).toContain('"type":"rate-limit"')
    expect(events).toContain('"type":"result"')
  })

  it('records a refuter the stop kept from starting as incomplete and leaves its findings for --resume to contest', async () => {
    const root = changed()
    const labels: string[] = []
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness] }, { ...options(root), dispatch: async (job, { onEvent }) => {
      labels.push(job.label)
      onEvent({ type: 'rate-limit', elapsedMs: 1, rateLimits: [{ kind: 'seven_day', percentUsed: 97, resetsAt: at(72 * HOUR) }] })
      return { result: review([finding('C1', 'major')]) }
    } })
    expect(labels).toEqual(['correctness'])
    expect(summary).toMatchObject({ verdict: 'INCOMPLETE', open: [{ id: 'C1' }], unrefuted: ['correctness:C1'], incomplete: [{ label: 'correctness.refute', reason: expect.stringContaining('Quota stop: seven_day window at 97%') }] })
  })

  it('dispatches when it cannot read the configuration or has no reading', async () => {
    const root = changed()
    const settings = options(root)
    heartbeat(settings.profileDir, [{ kind: 'seven_day', percentUsed: 99, resetsAt: at(72 * HOUR) }])
    writeFileSync(join(settings.profileDir, 'orchestrate-plan.config.json'), '{ "guards": ')
    const labels: string[] = []
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness] }, { ...settings, dispatch: async job => { labels.push(job.label); return { result: review() } } })
    expect(labels).toEqual(['correctness'])
    expect(summary.verdict).toBe('PASS')
    expect(readFileSync(join(summary.reviewDir, 'progress.log'), 'utf8')).toContain('quota unknown (the quota guard could not read its inputs')
  })

  it('relays a quota warning once and starts every job below stopAt', async () => {
    const root = changed()
    const settings = options(root)
    heartbeat(settings.profileDir, [{ kind: 'seven_day', percentUsed: 90, resetsAt: at(72 * HOUR) }])
    const lines: string[] = []
    const summary = await runReview({ mode: 'code', scope: reviewScope(root), panel: [correctness, security] }, { ...settings, progress: (line: string) => { lines.push(line) }, dispatch: async () => ({ result: review() }) })
    expect(summary.verdict).toBe('PASS')
    expect(lines.filter(line => line.includes('Quota warning: seven_day window at 90% (guards.quota.warnAt 85)'))).toHaveLength(1)
  })
})

describe('spec review', () => {
  it('stops at validation and dispatches nothing for a plan that fails validate', async () => {
    const root = repository()
    write(root, 'docs/bad.yaml', stringify({ ...fixturePlan(), coreReviewer: { model: 'claude-opus-5', effort: 'high' } }))
    const scope = reviewScope(root, { spec: 'docs/bad.yaml' })
    expect(scope.spec).toMatchObject({ kind: 'plan', validation: { valid: false, error: expect.stringContaining('family alias') } })
    const summary = await runReview({ mode: 'spec', scope, panel: [correctness] }, options(root))
    expect(summary).toMatchObject({ verdict: 'BLOCKED', error: expect.stringContaining('family alias') })
    expect(mock.query).not.toHaveBeenCalled()
    expect(record(summary.reviewDir).verdict).toBe('BLOCKED')
    await expect(runReview({ resume: summary.reviewDir }, options(root))).rejects.toThrow(/dispatched nothing[\s\S]*start a new review/)
    expect(mock.query).not.toHaveBeenCalled()
  })

  it('fails validation for a plan whose check runs vitest with no worker cap, as validate does', () => {
    const root = repository()
    const plan = fixturePlan()
    plan.stages[0].checks = [{ name: 'unit', command: 'npx vitest run', timeoutSec: 600 }]
    write(root, 'docs/uncapped.yaml', stringify(plan))
    const guards = process.env.DOWNBEAT_GUARDS
    delete process.env.DOWNBEAT_GUARDS
    try {
      expect(reviewScope(root, { spec: 'docs/uncapped.yaml' }).spec).toMatchObject({ kind: 'plan', validation: { valid: false, error: expect.stringContaining('Stage 1 check unit runs vitest with no worker cap') } })
    } finally { if (guards !== undefined) process.env.DOWNBEAT_GUARDS = guards }
  })

  it('fails validation for a plan naming an MCP server this configuration does not grant, as validate does', () => {
    const root = repository()
    const granting = (mcp: string[]) => ({ ...fixturePlan(), coreReviewer: { ...fixturePlan().coreReviewer, mcp } })
    write(root, 'docs/retired.yaml', stringify(granting(['retired-server'])))
    write(root, 'docs/playwright.yaml', stringify(granting(['playwright'])))
    expect(reviewScope(root, { spec: 'docs/retired.yaml' }).spec).toMatchObject({ kind: 'plan', validation: { valid: false, error: expect.stringContaining('MCP server retired-server (core reviewer) is not granted by this configuration') } })
    expect(reviewScope(root, { spec: 'docs/playwright.yaml' }).spec).toMatchObject({ kind: 'plan', validation: { valid: true } })
  })

  it.each([
    ['no finding', 'READY', []],
    ['a major finding', 'CONCERNS', [finding('R1', 'major', 'docs/plan.yaml')]],
    ['a blocker', 'BLOCKED', [finding('R1', 'blocker', 'docs/plan.yaml')]],
  ])('composes the readiness reviewer and declared-risk specialists and reports %s as %s', async (_, verdict, findings) => {
    const { root, path } = planRepository()
    const scope = reviewScope(root, { spec: path })
    expect(scope.spec).toMatchObject({ kind: 'plan', validation: { valid: true }, risks: ['security'] })
    await expect(runReview({ mode: 'spec', scope, panel: [correctness] }, options(root))).rejects.toThrow(/this plan declares: security/)
    await expect(runReview({ mode: 'spec', scope, panel: [correctness, security, performance] }, options(root))).rejects.toThrow(/declares: security/)
    respond(({ role }) => review(role === 'correctness' ? findings : []))
    const summary = await runReview({ mode: 'spec', scope: { baseSha: scope.baseSha, head: scope.head, spec: { path } }, panel: [correctness, security], refute: false }, options(root))
    expect(summary.verdict).toBe(verdict)
    const [readiness, specialist] = ['correctness', 'security'].map(role => calls().find(call => call.role === role)!.prompt)
    const source = (name: string) => `INSTRUCTION SOURCE: ${join(plugin, 'runtime', name)}`
    for (const name of ['plan-readiness.md', 'plan-authoring.md', 'plan-review.md']) expect(readiness).toContain(source(name))
    expect(readiness).not.toContain(source('specialists/correctness.md'))
    expect(specialist).toContain(source('plan-review.md'))
    expect(specialist).not.toContain(source('plan-readiness.md'))
    expect(readiness).toContain('VALIDATION: `downbeat.ts validate` passed')
    expect(readiness).toContain('QUESTION: Can every stage or requirement be implemented and verified')
  })
})

describe('review load budgets', () => {
  const bytes = (path: string) => readFileSync(join(plugin, path)).byteLength
  it('keeps the review entry point and its runtime modules small, with no config file name or question class inlined', () => {
    expect(bytes('commands/review.md')).toBeLessThanOrEqual(3072)
    for (const module of ['plan-review', 'gap-hunt', 'refute']) expect(bytes(`runtime/${module}.md`)).toBeLessThanOrEqual(1536)
    const command = readFileSync(join(plugin, 'commands', 'review.md'), 'utf8')
    for (const text of ['review-scope', 'review-run', 'runtime/decisions.md', 'runtime/learn.md', 'run_in_background']) expect(command).toContain(text)
    expect(command).not.toMatch(/orchestrate-plan\.config|CRITICAL/)
  })
})
