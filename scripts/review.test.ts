import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { fixturePlan } from './fixtures.js'
import { nativeTransport } from './native.js'
import { MAX_REPAIR_ROUNDS, REVIEW_SCHEMA, beginRepair, collectReviews, huntSections, initialReview, parseReview, type Review } from './review.js'
import { SPECIALISTS, type Reviewer, type Specialist } from './plan.js'
import { execute, prepare } from './runner.js'
import { childOptions } from './transport.js'
import { WorkerConnection } from './worker-connection.js'
import { readSupervisor, stopSupervisedWorker, type Supervisor } from './worker-owner.js'

const finding = { id: 'missing-auth', severity: 'major' as const, file: 'auth.ts', description: 'Unauthenticated requests reach protected data', evidence: 'GET /private without a token returns 200', fixedWhen: 'Requests without credentials return 401' }
const report = (findings: Review['findings'] = [], resolved: string[] = []): Review => ({ complete: true, findings, resolved, summary: 'Reviewed' })
const panel = (value: Review) => new Map<Reviewer, Review>([['correctness', value]])

describe('bounded review', () => {
  it('passes a complete clean review without repair dispatches', () => {
    expect(collectReviews(initialReview(['correctness']), panel(report())).status).toBe('passed')
  })
  it('requires every selected reviewer and a usable report', () => {
    expect(() => collectReviews(initialReview(['correctness', 'security']), panel(report()))).toThrow('incomplete')
    expect(collectReviews(initialReview(['correctness']), panel({ ...report(), complete: false })).status).toBe('blocked')
    expect(() => parseReview({ complete: true })).toThrow('Invalid review')
  })
  it('records minor observations without forcing fixes', () => {
    const result = collectReviews(initialReview(['correctness']), panel(report([{ ...finding, severity: 'minor' }])))
    expect(result.status).toBe('passed')
    expect(result.notes).toHaveLength(1)
  })
  it('routes a fix only to core and the owner of an open finding', () => {
    const discovered = collectReviews(initialReview(['correctness', 'security', 'performance']), new Map([
      ['correctness', report()], ['security', report([finding])], ['performance', report()],
    ]))
    expect(beginRepair(discovered).reviewers).toEqual(['correctness', 'security'])
  })
  it('requires explicit verified closure from the finding owner', () => {
    const fix = beginRepair(collectReviews(initialReview(['correctness']), panel(report([finding]))))
    expect(collectReviews(fix, panel(report([], [finding.id]))).status).toBe('passed')
    expect(collectReviews(fix, panel(report())).status).toBe('blocked')
    expect(() => collectReviews(fix, panel(report([{ ...finding, severity: 'minor' }])))).toThrow('downgrading')
  })
  it('allows a repair per newly discovered regression up to the budget, then no more', () => {
    let state = collectReviews(initialReview(['correctness']), panel(report([finding])))
    let previous = finding.id
    for (let round = 1; round <= MAX_REPAIR_ROUNDS; round += 1) {
      state = beginRepair(state)
      expect(state.rounds).toBe(round)
      const next = `regression-${round}`
      state = collectReviews(state, panel(report([{ ...finding, id: next }], [previous])))
      previous = next
    }
    expect(state.rounds).toBe(MAX_REPAIR_ROUNDS)
    expect(state.status).toBe('blocked')
    expect(state.reason).toBe('Repair budget exhausted')
    expect(() => beginRepair(state)).toThrow('No repair')
    // The round guard alone refuses a pending repair at the cap, which a caller may raise.
    const pending = { ...state, status: 'repair' as const }
    expect(() => beginRepair(pending)).toThrow('No repair')
    expect(beginRepair(pending, MAX_REPAIR_ROUNDS + 1).rounds).toBe(MAX_REPAIR_ROUNDS + 1)
    expect(() => beginRepair({ ...pending, rounds: MAX_REPAIR_ROUNDS + 1 }, MAX_REPAIR_ROUNDS + 1)).toThrow('No repair')
  })
  for (const ownerFirst of [false, true]) it(`accepts owner resolutions despite correctness cross-references, owner first: ${ownerFirst}`, () => {
    const findings = [1, 2, 3].map(index => ({ ...finding, id: `ux-${index}` }))
    const state = beginRepair(collectReviews(initialReview(['correctness', 'user-experience']), new Map([
      ['correctness', report()], ['user-experience', report(findings)],
    ])))
    const reports: Array<[Reviewer, Review]> = [['correctness', report([], findings.map(finding => finding.id))], ['user-experience', report([], findings.map(finding => finding.id))]]
    const result = collectReviews(state, new Map(ownerFirst ? reports.reverse() : reports))
    expect(result.status).toBe('passed'); expect(result.open).toEqual([]); expect(result.rounds).toBe(1)
  })
  it('does not let a cross-reference resolve another reviewer\'s finding', () => {
    const state = beginRepair(collectReviews(initialReview(['correctness', 'user-experience']), new Map([
      ['correctness', report()], ['user-experience', report([finding])],
    ])))
    const result = collectReviews(state, new Map([['correctness', report([], [finding.id])], ['user-experience', report()]]))
    expect(result.status).toBe('blocked')
    expect(result.open).toMatchObject([{ id: finding.id, reviewer: 'user-experience' }])
  })
  it('keeps equal IDs owned independently by different reviewers', () => {
    const state = beginRepair(collectReviews(initialReview(['correctness', 'user-experience']), new Map([
      ['correctness', report([finding])], ['user-experience', report([finding])],
    ])))
    const result = collectReviews(state, new Map([['correctness', report([], [finding.id])], ['user-experience', report()]]))
    expect(result.status).toBe('blocked')
    expect(result.open).toMatchObject([{ id: finding.id, reviewer: 'user-experience' }])
  })
  it('rejects duplicate IDs, unknown closures and contradictory findings', () => {
    expect(() => parseReview(report([finding, finding]))).toThrow('Duplicate')
    expect(() => parseReview(report([finding], [finding.id]))).toThrow('both open and resolved')
    expect(() => collectReviews(initialReview(['correctness']), panel(report([], ['invented'])))).toThrow('unknown')
  })
})

describe('the sections a first gap-hunt reads beside its guide and brief', () => {
  it('hands the hunt the panel findings it must not re-report and each risk off the panel, skipped with its reason or not selected', () => {
    const panel = (Object.keys(SPECIALISTS) as Specialist[]).filter(role => role !== 'security' && role !== 'concurrency')
    expect(huntSections([{ reviewer: 'correctness', id: 'C1' }], panel, [{ role: 'concurrency', reason: 'No concurrency path' }])).toEqual([
      'PANEL FINDINGS (never re-report):\n[{"reviewer":"correctness","id":"C1"}]',
      `UNSELECTED RISKS:\nsecurity: ${SPECIALISTS.security} Not selected.\nconcurrency: ${SPECIALISTS.concurrency} Skipped: No concurrency path`,
    ])
    expect(huntSections([], Object.keys(SPECIALISTS) as Specialist[])[1]).toBe('UNSELECTED RISKS:\nnone')
  })
})

// runtime/reviewer.md has no byte headroom, so result rules travel in the result schema every reviewer receives.
describe('closure rule in the review result schema', () => {
  const rule = REVIEW_SCHEMA.properties.resolved.description
  it('admits only IDs from the reviewer\'s own open findings, none on an initial review', () => {
    expect(rule).toMatch(/^IDs from OPEN FINDINGS that you own and this re-review verified fixed; empty on an initial review\. /)
  })
  // Documentation and spec reviewers get this schema too, and their findings are about declarations.
  it('makes fixedWhen a contract on the artifact actually observed, with runtime terms only for runtime behavior', () => {
    const contract = REVIEW_SCHEMA.properties.findings.items.properties.fixedWhen.description
    const sentences = contract.split(/(?<=\.) /)
    expect(sentences[0]).toBe('Measured on the artifact actually loaded or observed.')
    const runtime = sentences.find(sentence => sentence.startsWith('For runtime behavior: '))
    for (const clause of ['never a declaration or manifest name', 'forbids resolver search (npx, PATH)', 'names the failing test, with the diagnostic as its own assertion message, within a stated time']) expect(runtime).toContain(clause)
    for (const clause of ['States the invariant and what must stay true', 'requires that the work still happen, so deletion cannot satisfy it', 'No placeholders']) expect(contract).toContain(clause)
  })
  it('resolves a finding only after one sibling-shape probe per repaired rule', () => {
    expect(rule).toContain('Resolve one only after probing one sibling shape per repaired rule')
    for (const shape of ['the rest of an enumerated class', 'a cap plus one', 'extra tokens between anchors', 'inputs that normalise into a list member']) expect(rule).toContain(shape)
    expect(rule).toContain('when a sibling fails, keep the finding open under its ID with that probe as evidence')
  })
  it('is in the input schema of the worker server\'s complete tool', async () => {
    const scripts = dirname(fileURLToPath(import.meta.url))
    const profile = mkdtempSync(join(tmpdir(), 'downbeat-review-schema-'))
    const client = new Client({ name: 'review-schema', version: '1' })
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', join(scripts, 'node_modules/tsx/dist/loader.mjs'), join(scripts, 'worker-mcp.ts'), 'reviewer', profile], stderr: 'pipe' }))
      const complete = (await client.listTools()).tools.find(tool => tool.name === 'complete')
      expect(complete?.inputSchema.properties?.result).toEqual(REVIEW_SCHEMA)
      expect(JSON.stringify(complete?.inputSchema)).toContain(JSON.stringify(rule))
    } finally {
      await client.close()
      rmSync(profile, { recursive: true, force: true })
    }
  })
  // Worker tools are deferred, so a native reviewer may load complete's schema only when it submits. The text of its
  // bind result is the copy it reads before reviewing.
  it('reaches a native reviewer in the text of its bind result', async () => {
    const scripts = dirname(fileURLToPath(import.meta.url))
    const plugin = resolve(scripts, '..')
    const root = mkdtempSync(join(tmpdir(), 'downbeat-review-bind-'))
    const client = new Client({ name: 'review-bind', version: '1' })
    let owner: Supervisor | undefined
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
      git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
      const plan = fixturePlan(); plan.coreReviewer.mcp = []
      writeFileSync(join(root, '.gitignore'), '.downbeat/\n.worktrees/\nprofile/\n')
      writeFileSync(join(root, 'plan.yaml'), stringify(plan)); git('add', '.'); git('commit', '-m', 'fixture')
      const profile = join(root, 'profile')
      const { runDir } = prepare(join(root, 'plan.yaml'), root)
      const advance = () => execute(runDir, { transport: nativeTransport(runDir, plugin, profile, {}, 'workflow'), provision() {}, progress() {} })
      const pending = () => readdirSync(join(runDir, 'requests')).filter(file => file.endsWith('.json')).map(file => join(runDir, 'requests', file)).find(path => !existsSync(`${path}.complete`))!
      await advance()
      const implementer = new WorkerConnection(plugin, profile, 'implementer')
      try {
        writeFileSync(join((await implementer.bind(pending())).worktree, 'value.txt'), '1\n')
        implementer.complete({ complete: true, summary: 'Created value.txt' })
      } finally { await implementer.close() }
      await advance()
      await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', join(scripts, 'node_modules/tsx/dist/loader.mjs'), join(scripts, 'worker-mcp.ts'), 'reviewer', profile], stderr: 'pipe' }))
      const result = await client.callTool({ name: 'bind', arguments: { requestPath: pending() } }) as CallToolResult
      const [block] = result.content
      const text = block?.type === 'text' ? block.text : ''
      if (result.isError) throw new Error(text)
      const bound = JSON.parse(text)
      owner = readSupervisor(profile, 'reviewer', bound.handle)
      expect(bound.resultSchema).toEqual(REVIEW_SCHEMA)
      expect(text).toContain(JSON.stringify(rule))
    } finally {
      if (owner) await stopSupervisedWorker(owner, { kind: 'test-cleanup' })
      await client.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 30000)
  it('reaches an SDK reviewer as its structured output format', () => {
    const options = childOptions({ role: 'correctness', worktree: tmpdir(), prompt: '', mcp: [], model: 'opus', effort: 'high' }, {}, new AbortController())
    expect(options.outputFormat).toEqual({ type: 'json_schema', schema: REVIEW_SCHEMA })
  })
})
