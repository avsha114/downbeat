// Single resolution point for the shipped config + schema paths, resolved from this
// module's own location (never process.cwd()). Tests import these; never re-derive them.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DOWNBEAT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

export const SHIPPED_CONFIG_PATH = join(DOWNBEAT_DIR, 'orchestrate-plan.config.json')
export const SHIPPED_SCHEMA_PATH = join(DOWNBEAT_DIR, 'orchestrate-plan.config.schema.json')

// `T` is an unchecked assertion -- callers must validate (Ajv or exact-key asserts).
// No try/catch by design: a missing or malformed file must fail the calling test loudly.
export function readJsonFile<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}
