import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { sdkDispatcher, type ReviewJob } from './review-standalone.js'
import { parseReview } from './review.js'
import type { Dispatch } from './transport.js'

const mock = vi.hoisted(() => ({ query: vi.fn(), resolve: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: mock.query }))
vi.mock('./claude-executable.js', () => ({ claudeExecutable: mock.resolve }))

const request: Dispatch = { role: 'correctness', model: 'opus', effort: 'high', worktree: '/tmp/worker', prompt: 'Review.', mcp: [] }
const job: ReviewJob = { label: 'correctness', dispatch: request, prompt: request.prompt, validate: parseReview }
const finished = () => ({ close() {}, async *[Symbol.asyncIterator]() {
  yield { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', terminal_reason: 'completed', session_id: 's', num_turns: 1, total_cost_usd: 0, duration_ms: 1, usage: {}, modelUsage: {}, structured_output: { complete: true, findings: [], resolved: [], summary: 'Done' } }
} })

it('runs each reviewer of a review on the resolved installed Claude Code and resolves again once that release is gone', async () => {
  mock.query.mockImplementation(finished)
  mock.resolve.mockReturnValueOnce({ path: '/removed/by/update/claude', version: '9.9.8' }).mockReturnValueOnce({ path: process.execPath, version: '9.9.9' })
  const dispatch = sdkDispatcher(resolve('..'))
  await dispatch(job, { onEvent() {} })
  await dispatch(job, { onEvent() {} })
  expect(mock.query.mock.calls.map(([input]) => input.options.pathToClaudeCodeExecutable)).toEqual(['/removed/by/update/claude', process.execPath])
  await dispatch(job, { onEvent() {} })
  expect(mock.resolve).toHaveBeenCalledTimes(2)
})
