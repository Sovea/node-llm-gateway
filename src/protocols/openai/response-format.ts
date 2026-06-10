import { validateJsonSchemaSubset } from '../../schema'
import type { GatewayResponseFormat } from '../../types'
import { openAIError } from './errors'
import { functionNamePattern, isObject } from './utils'

export function parseResponseFormat(value: unknown): { value: GatewayResponseFormat, error?: Response } {
  if (value === undefined) {
    return { value: { type: 'text' } }
  }

  if (!isObject(value) || typeof value.type !== 'string') {
    return { value: { type: 'text' }, error: openAIError('response_format must be an object with a type', 400) }
  }

  if (value.type === 'text') {
    return { value: { type: 'text', raw: value } }
  }

  if (value.type !== 'json_schema') {
    return { value: { type: 'text' }, error: openAIError('Only response_format.type "json_schema" is supported by the MVP', 400) }
  }

  if (!isObject(value.json_schema)) {
    return { value: { type: 'text' }, error: openAIError('response_format.json_schema must be an object', 400) }
  }

  const jsonSchema = value.json_schema
  if (typeof jsonSchema.name !== 'string' || !functionNamePattern.test(jsonSchema.name)) {
    return { value: { type: 'text' }, error: openAIError('response_format.json_schema.name is invalid', 400) }
  }

  if (!isObject(jsonSchema.schema)) {
    return { value: { type: 'text' }, error: openAIError('response_format.json_schema.schema must be an object', 400) }
  }

  const strict = jsonSchema.strict === true
  const errors = validateJsonSchemaSubset(jsonSchema.schema, {
    strict,
    location: 'response_format.json_schema.schema',
  })
  if (errors.length > 0) {
    return { value: { type: 'text' }, error: openAIError(errors.join('; '), 400) }
  }

  return {
    value: {
      type: 'json_schema',
      jsonSchema: {
        name: jsonSchema.name,
        description: typeof jsonSchema.description === 'string' ? jsonSchema.description : undefined,
        schema: jsonSchema.schema,
        strict,
      },
      raw: value,
    },
  }
}
