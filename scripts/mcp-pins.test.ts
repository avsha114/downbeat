import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { unpinnedMcpServers } from './transport.js'

const SHIPPED_CATALOG = join(dirname(fileURLToPath(import.meta.url)), '..', 'mcp-catalog.json')

const npx = (...args: string[]) => ({ type: 'stdio', command: 'npx', args, env: {} })

describe('the shipped MCP catalog', () => {
  it('pins every server it runs through npx to an exact release', () => {
    const catalog: Record<string, unknown> = JSON.parse(readFileSync(SHIPPED_CATALOG, 'utf8'))
    expect(Object.keys(catalog).length).toBeGreaterThan(0)
    expect(unpinnedMcpServers(catalog)).toEqual([])
  })
})

describe('the MCP pin rule', () => {
  it('passes an exact name@x.y.z spec, scoped or not, behind npx options', () => {
    expect(unpinnedMcpServers({
      plain: npx('chrome-devtools-mcp@1.11.0'),
      scoped: npx('@playwright/mcp@0.0.83'),
      afterOptions: npx('-y', '@playwright/mcp@0.0.83', '--headless', '--isolated'),
      absoluteRunner: { type: 'stdio', command: '/usr/local/bin/npx', args: ['chrome-devtools-mcp@1.11.0'], env: {} },
    })).toEqual([])
  })

  it('passes an http or sse entry, which names no package', () => {
    expect(unpinnedMcpServers({
      design: { type: 'http', url: 'https://api.anthropic.com/v1/design/mcp' },
      events: { type: 'sse', url: 'https://example.com/sse', headers: { Authorization: 'token' } },
    })).toEqual([])
  })

  it.each([
    ['@latest', npx('chrome-devtools-mcp@latest')],
    ['a scoped @latest', npx('-y', '@playwright/mcp@latest')],
    ['an unversioned spec', npx('chrome-devtools-mcp')],
    ['an unversioned scoped spec', npx('@playwright/mcp')],
    ['a caret range', npx('chrome-devtools-mcp@^1.11.0')],
    ['a tilde range', npx('chrome-devtools-mcp@~1.11.0')],
    ['an x-range', npx('chrome-devtools-mcp@1.x')],
    ['a partial version', npx('chrome-devtools-mcp@1.11')],
    ['a comparator range', npx('chrome-devtools-mcp@>=1.11.0')],
    ['a dist-tag', npx('@playwright/mcp@next')],
    ['no package at all', npx('--yes')],
  ])('rejects %s', (_shape, entry) => {
    expect(unpinnedMcpServers({ browser: entry })).toEqual([{ server: 'browser', reason: expect.stringContaining('npx') }])
  })

  it.each([
    ['bunx', ['chrome-devtools-mcp@1.11.0']],
    ['pnpm', ['dlx', 'chrome-devtools-mcp@1.11.0']],
    ['uvx', ['mcp-server-fetch==1.0.0']],
    ['node', ['server.js']],
  ])('rejects a stdio entry run by %s, whose version it cannot read', (command, args) => {
    expect(unpinnedMcpServers({ browser: { type: 'stdio', command, args, env: {} } })).toEqual([{ server: 'browser', reason: expect.stringContaining('version cannot be read') }])
  })

  it('rejects an entry that is no MCP server configuration', () => {
    expect(unpinnedMcpServers({ broken: { type: 'stdio', args: ['chrome-devtools-mcp@1.11.0'] } })).toEqual([{ server: 'broken', reason: expect.stringContaining('not an MCP server configuration') }])
  })

  it('names every unpinned server and only those', () => {
    expect(unpinnedMcpServers({
      pinned: npx('chrome-devtools-mcp@1.11.0'),
      latest: npx('@playwright/mcp@latest'),
      design: { type: 'http', url: 'https://api.anthropic.com/v1/design/mcp' },
      unversioned: npx('chrome-devtools-mcp'),
    }).map(violation => violation.server)).toEqual(['latest', 'unversioned'])
  })
})
