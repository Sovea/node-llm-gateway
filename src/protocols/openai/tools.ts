import { validateJsonSchemaSubset } from '../../schema'
import type {
  GatewayFunctionTool,
  GatewayToolChoice,
} from '../../types'
import { openAIError } from './errors'
import { functionNamePattern, isObject } from './utils'

export function parseTools(value: unknown): { value: GatewayFunctionTool[], error?: Response } {
  if (value === undefined) {
    return { value: [] }
  }

  if (!Array.isArray(value)) {
    return { value: [], error: openAIError('tools must be an array', 400, 'invalid_request_error', 'tools') }
  }

  const tools: GatewayFunctionTool[] = []
  for (const [index, tool] of value.entries()) {
    if (!isObject(tool) || tool.type !== 'function' || !isObject(tool.function)) {
      return { value: [], error: openAIError(`tools[${index}] must be a function tool`, 400) }
    }

    if (typeof tool.function.name !== 'string' || !functionNamePattern.test(tool.function.name)) {
      return { value: [], error: openAIError(`tools[${index}].function.name is invalid`, 400) }
    }

    const strict = tool.function.strict === true
    const parameters = tool.function.parameters

    if (parameters !== undefined) {
      if (!isObject(parameters)) {
        return { value: [], error: openAIError(`tools[${index}].function.parameters must be an object`, 400) }
      }

      const errors = validateJsonSchemaSubset(parameters, {
        strict,
        location: `tools[${index}].function.parameters`,
      })
      if (errors.length > 0) {
        return { value: [], error: openAIError(errors.join('; '), 400) }
      }
    }

    tools.push({
      type: 'function',
      function: {
        name: tool.function.name,
        description: typeof tool.function.description === 'string' ? tool.function.description : undefined,
        parameters,
        strict,
      },
    })
  }

  return { value: tools }
}

export function parseToolChoice(value: unknown): { value?: GatewayToolChoice, error?: Response } {
  if (value === undefined) {
    return {}
  }

  if (value === 'none' || value === 'auto' || value === 'required') {
    return { value }
  }

  if (!isObject(value) || value.type !== 'function' || !isObject(value.function) || typeof value.function.name !== 'string') {
    return { error: openAIError('tool_choice must be "none", "auto", "required", or a function choice', 400) }
  }

  return {
    value: {
      type: 'function',
      function: {
        name: value.function.name,
      },
    },
  }
}
