import { Ajv } from 'ajv'

export interface Implementation { complete: boolean; summary: string; status?: 'complete' | 'partial' | 'scope-change' | 'blocked'; suggestions?: string[] }
export const IMPLEMENTATION_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['complete', 'summary'],
  properties: { complete: { type: 'boolean' }, summary: { type: 'string', minLength: 1 }, status: { enum: ['complete', 'partial', 'scope-change', 'blocked'] }, suggestions: { type: 'array', items: { type: 'string', minLength: 1 } } },
}
const validate = new Ajv().compile<Implementation>(IMPLEMENTATION_SCHEMA)
export function parseImplementation(value: unknown): Implementation {
  if (!validate(value)) throw new Error('Invalid implementation result: expected complete and a non-empty summary')
  if (value.status && value.complete !== (value.status === 'complete')) throw new Error('Implementation status contradicts complete')
  return value
}
