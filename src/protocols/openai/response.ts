import type {
  GatewayChatRequest,
  GatewayChatResult,
  GatewayFinishReason,
  GatewayToolCall,
  GatewayUsage,
  JsonObject,
} from '../../types'
import { createId, nowSeconds } from './utils'

export function formatChatCompletion(request: GatewayChatRequest, result: GatewayChatResult): JsonObject {
  const toolCalls = normalizeToolCalls(result.toolCalls)
  const finishReason = normalizeFinishReason(result.finishReason, toolCalls)

  return {
    id: createId('chatcmpl'),
    object: 'chat.completion',
    created: nowSeconds(),
    model: request.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: result.content ?? null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    ...(result.usage ? { usage: formatUsage(result.usage) } : {}),
  }
}

export function formatToolCall(toolCall: GatewayToolCall): JsonObject {
  return {
    id: toolCall.id ?? createId('call'),
    type: 'function',
    function: {
      name: toolCall.function.name,
      arguments: toolCall.function.arguments,
    },
  }
}

function normalizeToolCalls(toolCalls: GatewayToolCall[] | undefined): JsonObject[] {
  return (toolCalls ?? []).map(formatToolCall)
}

function normalizeFinishReason(reason: GatewayFinishReason | undefined, toolCalls: readonly unknown[]): GatewayFinishReason {
  if (reason) {
    return reason
  }

  return toolCalls.length > 0 ? 'tool_calls' : 'stop'
}

function formatUsage(usage: GatewayUsage): JsonObject {
  return {
    prompt_tokens: usage.promptTokens ?? 0,
    completion_tokens: usage.completionTokens ?? 0,
    total_tokens: usage.totalTokens ?? ((usage.promptTokens ?? 0) + (usage.completionTokens ?? 0)),
  }
}
