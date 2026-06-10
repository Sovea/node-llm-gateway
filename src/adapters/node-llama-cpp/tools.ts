import type {
  ChatSessionModelFunctions,
  GbnfJsonSchema,
} from 'node-llama-cpp'
import { validateJsonSchemaSubset } from '../../schema'
import type {
  GatewayChatRequest,
  GatewayChatResult,
  GatewayFunctionTool,
  GatewayToolCall,
} from '../../types'
import { GatewayError } from '../../types'
import type { CompletionState } from './types'
import { createId, isObject } from './utils'

export function createFunctions(
  tools: GatewayFunctionTool[],
  state: CompletionState,
): ChatSessionModelFunctions | undefined {
  if (tools.length === 0) {
    return undefined
  }

  return Object.fromEntries(tools.map((tool) => [
    tool.function.name,
    {
      description: tool.function.description,
      params: (tool.function.parameters ?? {
        type: 'object',
        additionalProperties: false,
        properties: {},
      }) as GbnfJsonSchema,
      handler(params: unknown) {
        const index = state.nextCompletedToolCallIndex
        state.nextCompletedToolCallIndex += 1
        state.toolCalls.push({
          id: getStreamedToolCallId(state, index),
          type: 'function',
          function: {
            name: tool.function.name,
            arguments: stringifyToolArguments(params),
          },
        })

        throw new ToolCallInterception()
      },
    },
  ]))
}

export function selectCallableTools(request: GatewayChatRequest): GatewayFunctionTool[] {
  if (request.toolChoice === 'none') {
    return []
  }

  const toolChoice = request.toolChoice
  if (typeof toolChoice === 'object') {
    const tool = request.tools.find((candidate) => candidate.function.name === toolChoice.function.name)
    if (!tool) {
      throw new GatewayError(`tool_choice references unknown tool: ${toolChoice.function.name}`, {
        status: 400,
        code: 'invalid_request_error',
      })
    }

    return [validateToolSchema(tool)]
  }

  return request.tools.map(validateToolSchema)
}

function validateToolSchema(tool: GatewayFunctionTool): GatewayFunctionTool {
  if (!tool.function.parameters) {
    return tool
  }

  const errors = validateJsonSchemaSubset(tool.function.parameters, {
    strict: tool.function.strict === true,
    location: `tools.${tool.function.name}.function.parameters`,
  })
  if (errors.length > 0) {
    throw new GatewayError(errors.join('; '), {
      status: 400,
      code: 'unsupported_request',
    })
  }

  return tool
}

export function getStreamedToolCallId(state: CompletionState, index: number): string {
  const existing = state.streamedToolCallIds.get(index)
  if (existing) {
    return existing
  }

  const id = createId('call')
  state.streamedToolCallIds.set(index, id)
  return id
}

export function extractToolCallsFromResponse(response: readonly unknown[]): GatewayToolCall[] {
  return response.flatMap((item) => {
    if (!isNodeFunctionCall(item)) {
      return []
    }

    return {
      id: createId('call'),
      type: 'function' as const,
      function: {
        name: item.name,
        arguments: stringifyToolArguments(item.params),
      },
    }
  })
}

export function normalizeStopReason(
  stopReason: string,
  toolCalls: readonly GatewayToolCall[],
): GatewayChatResult['finishReason'] {
  if (toolCalls.length > 0 || stopReason === 'functionCalls') {
    return 'tool_calls'
  }

  if (stopReason === 'maxTokens') {
    return 'length'
  }

  return 'stop'
}

export function isToolCallInterception(error: unknown): error is ToolCallInterception {
  return error instanceof ToolCallInterception
}

function stringifyToolArguments(params: unknown): string {
  if (params === undefined || params === null) {
    return '{}'
  }

  return JSON.stringify(params)
}

function isNodeFunctionCall(item: unknown): item is { type: 'functionCall', name: string, params: unknown } {
  return isObject(item) && item.type === 'functionCall' && typeof item.name === 'string'
}

class ToolCallInterception extends Error {
  constructor() {
    super('Tool call intercepted')
    this.name = 'ToolCallInterception'
  }
}
