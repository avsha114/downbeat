import { Ajv2020 } from 'ajv/dist/2020.js'
import type { AnySchemaObject, ErrorObject } from 'ajv'
import { describe, expect, it } from 'vitest'
import { isAbsolute, join } from 'node:path'
import { readJsonFile, SHIPPED_CONFIG_PATH, SHIPPED_SCHEMA_PATH, DOWNBEAT_DIR } from './test-fixtures/shipped-config.js'

interface ConfigUnderTest extends Record<string, unknown> {
  docs: Record<string, unknown>
  qa: Record<string, unknown>
  mcp: Record<string, unknown>
}

// A schema `format` keyword needs ajv-formats added with it: strict mode rejects an unknown format.
const SCHEMA = readJsonFile<AnySchemaObject>(SHIPPED_SCHEMA_PATH)
const validate = new Ajv2020({ allErrors: true, strict: true }).compile(SCHEMA)

interface Validation {
  readonly valid: boolean
  readonly errors: readonly ErrorObject[]
}

function check(config: unknown): Validation {
  const outcome = validate(config)
  if (typeof outcome !== 'boolean') throw new TypeError('the config schema compiled to an async validator')
  return { valid: outcome, errors: [...(validate.errors ?? [])] }
}

const SHIPPED_CONFIG = readJsonFile<ConfigUnderTest>(SHIPPED_CONFIG_PATH)
deepFreeze(SHIPPED_CONFIG)

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== 'object') return
  for (const nested of Object.values(value)) deepFreeze(nested)
  Object.freeze(value)
}

function errorsText(errors: readonly ErrorObject[]): string {
  return JSON.stringify(errors, null, 2)
}

function leafPaths(value: unknown, prefix = ''): string[] {
  if (!isRecord(value)) return [prefix]
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key))
}

function declaredLeafPaths(node: unknown, prefix = ''): string[] {
  if (!isRecord(node) || !isRecord(node.properties)) return [prefix]
  return Object.entries(node.properties)
    .filter(([key]) => key !== '$schema')
    .flatMap(([key, child]) => declaredLeafPaths(child, prefix ? `${prefix}.${key}` : key))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const SCHEMA_VALUED_KEYWORDS = new Set([
  'additionalProperties',
  'items',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'allOf',
  'anyOf',
  'oneOf',
])

interface NodeSurvey {
  readonly open: string[]
  readonly map: string[]
}

function surveyObjectNodes(node: unknown, path: string, survey: NodeSurvey): void {
  if (Array.isArray(node)) {
    node.forEach((child, index) => surveyObjectNodes(child, `${path}[${index}]`, survey))
    return
  }
  if (!isRecord(node)) return
  if (node.type === 'object' || 'properties' in node) {
    const extra = node.additionalProperties
    if (isRecord(extra)) survey.map.push(path)
    else if (extra !== false) survey.open.push(path)
  }
  for (const [keyword, child] of Object.entries(node)) {
    if (keyword === 'properties' || keyword === '$defs' || keyword === 'patternProperties') {
      if (isRecord(child)) {
        for (const [name, sub] of Object.entries(child)) surveyObjectNodes(sub, `${path}/${name}`, survey)
      }
    } else if (SCHEMA_VALUED_KEYWORDS.has(keyword)) {
      surveyObjectNodes(child, `${path}/${keyword}`, survey)
    }
  }
}

const MAP_SHAPED_NODES: readonly string[] = []

describe('orchestrate-plan.config.json validates against its schema', () => {
  it('the shipped plugin default config validates with zero errors', () => {
    const result = check(SHIPPED_CONFIG)
    expect(result.valid, errorsText(result.errors)).toBe(true)
  })

  it('the shipped default sets every setting the schema declares, so the resolved config never drops one', () => {
    expect(leafPaths(SHIPPED_CONFIG).filter((path) => path !== '$schema').sort()).toEqual(declaredLeafPaths(SCHEMA).sort())
  })
})

interface RejectionArm {
  // Used verbatim as the test title. `it.each`'s `$name` interpolation truncates long values,
  // hence the plain loop over this table below.
  readonly name: string
  readonly instancePath: string
  readonly keyword: string
  readonly apply: (config: ConfigUnderTest) => void
}

const REJECTION_ARMS: readonly RejectionArm[] = [
  {
    name: 'an unknown top-level key is rejected at instancePath ""',
    instancePath: '',
    keyword: 'additionalProperties',
    apply: (config) => {
      config.notARealKey = true
    },
  },
  {
    name: 'baseBranch as a number is rejected at /baseBranch',
    instancePath: '/baseBranch',
    keyword: 'type',
    apply: (config) => {
      config.baseBranch = 5
    },
  },
  {
    name: 'a misspelled docs.* key is rejected at /docs',
    instancePath: '/docs',
    keyword: 'additionalProperties',
    apply: (config) => {
      config.docs.researchDirPatern = config.docs.researchDirPattern
      delete config.docs.researchDirPattern
    },
  },
  {
    name: 'an unknown key under qa is rejected at /qa',
    instancePath: '/qa',
    keyword: 'additionalProperties',
    apply: (config) => {
      config.qa.notARealKey = 80
    },
  },
  {
    name: 'a misspelled mcp.* key is rejected at /mcp',
    instancePath: '/mcp',
    keyword: 'additionalProperties',
    apply: (config) => {
      config.mcp.grantible = config.mcp.grantable
      delete config.mcp.grantable
    },
  },
  {
    name: 'an unknown key under parentCompaction is rejected at /parentCompaction',
    instancePath: '/parentCompaction',
    keyword: 'additionalProperties',
    apply: (config) => {
      const block = config.parentCompaction as Record<string, unknown>
      block.notARealKey = 120
    },
  },
  {
    name: 'an unknown key under guards.vitest is rejected at /guards/vitest',
    instancePath: '/guards/vitest',
    keyword: 'additionalProperties',
    apply: (config) => {
      const block = (config.guards as Record<string, Record<string, unknown>>).vitest
      block.maxForks = 4
    },
  },
  {
    name: 'a guards.vitest.maxWorkers below 1 is rejected at /guards/vitest/maxWorkers',
    instancePath: '/guards/vitest/maxWorkers',
    keyword: 'minimum',
    apply: (config) => {
      const block = (config.guards as Record<string, Record<string, unknown>>).vitest
      block.maxWorkers = 0
    },
  },
]

describe('the schema actually rejects', () => {
  it('REJECTION_ARMS is non-empty; the loop below would otherwise generate and verify nothing', () => {
    expect(REJECTION_ARMS.length).toBeGreaterThan(0)
  })

  for (const arm of REJECTION_ARMS) {
    it(arm.name, () => {
      const mutated = structuredClone(SHIPPED_CONFIG)
      arm.apply(mutated)
      const result = check(mutated)
      const context = `${arm.name}\n${errorsText(result.errors)}`
      expect(result.valid, context).toBe(false)
      expect(
        result.errors.some((e) => e.instancePath === arm.instancePath && e.keyword === arm.keyword),
        context,
      ).toBe(true)
    })
  }

  const survey: NodeSurvey = { open: [], map: [] }
  surveyObjectNodes(SCHEMA, '#', survey)

  it('no object-typed schema node is left open to unknown keys', () => {
    expect(
      survey.open,
      `object nodes with neither additionalProperties:false nor a map value schema:\n${survey.open.join('\n')}`,
    ).toEqual([])
  })

  it('every map-shaped node is one of the deliberate open registries', () => {
    expect(
      [...survey.map].sort(),
      'map-shaped nodes (additionalProperties as a value schema) disagree with MAP_SHAPED_NODES.\n' +
        'A node NOT on the list is either a real registry (add it, with the reason) or a fixed key\n' +
        'set that must be closed with additionalProperties:false + an explicit properties list.',
    ).toEqual([...MAP_SHAPED_NODES].sort())
  })
})

describe('mcp-catalog.json carries no machine-local absolute paths', () => {
  const SHIPPED_MCP_CATALOG_PATH = join(DOWNBEAT_DIR, 'mcp-catalog.json')

  function collectStrings(value: unknown, path: string, out: { path: string; value: string }[]): void {
    if (typeof value === 'string') {
      out.push({ path, value })
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => collectStrings(v, `${path}[${i}]`, out))
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) collectStrings(v, `${path}.${k}`, out)
    }
  }

  function looksNonPortable(value: string): boolean {
    if (isAbsolute(value)) return true
    if (/^[A-Za-z]:[\\/]/.test(value)) return true
    if (/^\\\\/.test(value)) return true
    if (/^file:\/\//i.test(value)) return true
    if (/^~(?:[\\/]|$)/.test(value)) return true
    if (/\$\{?HOME\}?/.test(value)) return true
    if (/%USERPROFILE%/i.test(value)) return true
    if (/(^|[\\/])\.\.(?=$|[\\/])/.test(value)) return true
    return false
  }

  it('looksNonPortable catches each non-portable path shape and accepts ordinary catalog values', () => {
    const nonPortable = [
      '~/mcp/example-server/dist/cli/index.js',
      '~',
      '$HOME/mcp/example-server/dist/cli/index.js',
      '${HOME}/mcp/example-server/dist/cli/index.js',
      '%USERPROFILE%\\mcp\\example-server\\dist\\cli\\index.js',
      '../../mcp/example-server/dist/cli/index.js',
      '..',
      'file:///Users/dev/mcp/example-server/dist/cli/index.js',
      '/Users/dev/mcp/example-server/dist/cli/index.js',
      'C:\\Users\\dev\\mcp\\example-server\\dist\\cli\\index.js',
      '\\\\fileserver\\mcp\\example-server\\dist\\cli\\index.js',
    ]
    for (const value of nonPortable) expect(looksNonPortable(value), value).toBe(true)

    const portable = ['npx', 'node', 'chrome-devtools-mcp@latest', '@playwright/mcp@latest', 'https://api.anthropic.com/v1/design/mcp', 'code-index', 'start-server', '--context', 'worker', '--root-from-cwd', 'stdio', 'http', './relative/entry.js', 'a..b']
    for (const value of portable) expect(looksNonPortable(value), value).toBe(false)
  })

  it('no string value anywhere in the catalog looks like a machine-local or non-portable filesystem reference', () => {
    const catalog = readJsonFile<Record<string, unknown>>(SHIPPED_MCP_CATALOG_PATH)
    const strings: { path: string; value: string }[] = []
    collectStrings(catalog, '#', strings)
    const offenders = strings.filter((s) => looksNonPortable(s.value))
    expect(offenders, `non-portable-looking catalog values:\n${JSON.stringify(offenders, null, 2)}`).toEqual([])
  })
})

describe('the shipped mcp block and mcp-catalog.json agree', () => {
  const config = readJsonFile<{ mcp: { grantable: string[] } }>(SHIPPED_CONFIG_PATH)
  const catalog = readJsonFile<Record<string, unknown>>(join(DOWNBEAT_DIR, 'mcp-catalog.json'))

  it('every grantable name is a key of the shipped catalog, or granting it halts the stage', () => {
    const missing = config.mcp.grantable.filter((name) => !Object.hasOwn(catalog, name))
    expect(missing, `grantable names with no catalog entry: ${JSON.stringify(missing)}`).toEqual([])
  })
})
