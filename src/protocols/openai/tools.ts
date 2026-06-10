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
    if (!isObject(tool) || typeof tool.type !== 'string') {
      return { value: [], error: openAIError(`tools[${index}] must be an object with a type`, 400) }
    }

    if (tool.type !== 'function') {
      return { value: [], error: openAIError(`tools[${index}].type must be "function"; custom tools are not supported`, 400, 'invalid_request_error', `tools[${index}].type`, 'unsupported_request') }
    }

    if (!isObject(tool.function)) {
      return { value: [], error: openAIError(`tools[${index}].function must be an object`, 400) }
    }

    if (typeof tool.function.name !== 'string' || !functionNamePattern.test(tool.function.name)) {
      return { value: [], error: openAIError(`tools[${index}].function.name is invalid`, 400) }
    }

    const strict = tool.function.strict === true
    const parameters = tool.function.parameters

    if (parameters !== undefined && !isObject(parameters)) {
      return { value: [], error: openAIError(`tools[${index}].function.parameters must be an object`, 400) }
    }

    if (tool.function.strict !== undefined && typeof tool.function.strict !== 'boolean') {
      return { value: [], error: openAIError(`tools[${index}].function.strict must be a boolean`, 400) }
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

  if (!isObject(value) || typeof value.type !== 'string') {
    return { error: openAIError('tool_choice must be "none", "auto", "required", or a function choice', 400) }
  }

  if (value.type === 'allowed_tools') {
    return { error: openAIError('tool_choice.type "allowed_tools" is not supported', 400, 'invalid_request_error', 'tool_choice', 'unsupported_request') }
  }

  if (value.type === 'custom') {
    return { error: openAIError('custom tool_choice is not supported', 400, 'invalid_request_error', 'tool_choice', 'unsupported_request') }
  }

  if (value.type !== 'function' || !isObject(value.function) || typeof value.function.name !== 'string') {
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
