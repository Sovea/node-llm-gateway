import type { JsonObject } from './types'

const supportedTypes = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
])

const supportedKeys = new Set([
  'type',
  'description',
  'title',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'anyOf',
])

const unsupportedKeys = new Set([
  '$defs',
  '$ref',
  'definitions',
  'allOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'dependentRequired',
  'dependentSchemas',
  'patternProperties',
])

export interface SchemaValidationOptions {
  strict: boolean
  location: string
}

export function validateJsonSchemaSubset(schema: unknown, options: SchemaValidationOptions): string[] {
  const errors: string[] = []
  visitSchema(schema, options.location, options.strict, errors)
  return errors
}

function visitSchema(schema: unknown, path: string, strict: boolean, errors: string[]): void {
  if (!isObject(schema)) {
    errors.push(`${path} must be a JSON Schema object`)
    return
  }

  for (const key of Object.keys(schema)) {
    if (unsupportedKeys.has(key) || !supportedKeys.has(key)) {
      errors.push(`${path}.${key} is not supported by the MVP JSON Schema subset`)
    }
  }

  const typeValue = schema.type
  const types = normalizeTypes(typeValue, path, errors)

  if ('enum' in schema && !Array.isArray(schema.enum)) {
    errors.push(`${path}.enum must be an array`)
  }

  if ('anyOf' in schema) {
    if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0) {
      errors.push(`${path}.anyOf must be a non-empty array`)
    } else {
      schema.anyOf.forEach((item, index) => visitSchema(item, `${path}.anyOf[${index}]`, strict, errors))
    }
  }

  if (types.includes('object') || 'properties' in schema) {
    validateObjectSchema(schema, path, strict, errors)
  }

  if (types.includes('array') || 'items' in schema) {
    if (!('items' in schema)) {
      errors.push(`${path}.items is required for array schemas`)
    } else {
      visitSchema(schema.items, `${path}.items`, strict, errors)
    }
  }
}

function validateObjectSchema(schema: JsonObject, path: string, strict: boolean, errors: string[]): void {
  const properties = schema.properties
  if (properties !== undefined && !isObject(properties)) {
    errors.push(`${path}.properties must be an object`)
    return
  }

  const propertyNames = Object.keys(properties ?? {})
  for (const name of propertyNames) {
    visitSchema((properties as JsonObject)[name], `${path}.properties.${name}`, strict, errors)
  }

  if ('required' in schema && !isStringArray(schema.required)) {
    errors.push(`${path}.required must be an array of property names`)
  }

  if ('additionalProperties' in schema && schema.additionalProperties !== false) {
    errors.push(`${path}.additionalProperties must be false in the MVP JSON Schema subset`)
  }

  if (!strict) {
    return
  }

  if (schema.additionalProperties !== false) {
    errors.push(`${path}.additionalProperties must be false when strict is true`)
  }

  if (!isStringArray(schema.required)) {
    errors.push(`${path}.required must list every property when strict is true`)
    return
  }

  const missing = propertyNames.filter((name) => !(schema.required as string[]).includes(name))
  if (missing.length > 0) {
    errors.push(`${path}.required is missing strict properties: ${missing.join(', ')}`)
  }
}

function normalizeTypes(value: unknown, path: string, errors: string[]): string[] {
  if (value === undefined) {
    return []
  }

  const types = Array.isArray(value) ? value : [value]
  for (const item of types) {
    if (typeof item !== 'string' || !supportedTypes.has(item)) {
      errors.push(`${path}.type contains unsupported type ${JSON.stringify(item)}`)
    }
  }

  return types.filter((item): item is string => typeof item === 'string')
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}
