import type {
  GatewayChatRequest,
  GatewayChatResult,
  GatewayFinishReason,
  GatewayToolCall,
  GatewayUsage,
  JsonObject,
  ModelInfo,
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
          refusal: result.refusal ?? null,
          annotations: result.annotations ?? [],
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        logprobs: result.logprobs ?? null,
        finish_reason: finishReason,
      },
    ],
    ...(result.systemFingerprint ? { system_fingerprint: result.systemFingerprint } : {}),
    ...(result.serviceTier ? { service_tier: result.serviceTier } : {}),
    ...(result.moderation ? { moderation: result.moderation } : {}),
    ...(result.usage ? { usage: formatUsage(result.usage) } : {}),
  }
}

export function formatModelObject(info: ModelInfo): JsonObject {
  return {
    id: info.id,
    object: 'model',
    created: info.created ?? nowSeconds(),
    owned_by: info.ownedBy ?? 'local',
  }
}

export function formatModelsList(models: readonly ModelInfo[]): JsonObject {
  return {
    object: 'list',
    data: models.map(formatModelObject),
  }
}

export function formatGatewayModelObject(info: ModelInfo): JsonObject {
  return {
    id: info.id,
    object: 'gateway.model',
    name: info.name ?? info.id,
    path: info.path,
    aliases: info.aliases ?? [],
    owned_by: info.ownedBy ?? 'local',
    created: info.created,
    capabilities: info.capabilities,
    metadata: info.metadata ?? {},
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

export function normalizeFinishReason(reason: GatewayFinishReason | undefined, toolCalls: readonly unknown[]): GatewayFinishReason {
  if (reason && isOpenAIFinishReason(reason)) {
    return reason
  }

  return toolCalls.length > 0 ? 'tool_calls' : 'stop'
}

export function formatUsage(usage: GatewayUsage): JsonObject {
  return {
    prompt_tokens: usage.promptTokens ?? 0,
    completion_tokens: usage.completionTokens ?? 0,
    total_tokens: usage.totalTokens ?? ((usage.promptTokens ?? 0) + (usage.completionTokens ?? 0)),
    ...(usage.promptTokensDetails ? { prompt_tokens_details: usage.promptTokensDetails } : {}),
    ...(usage.completionTokensDetails ? { completion_tokens_details: usage.completionTokensDetails } : {}),
  }
}

function isOpenAIFinishReason(value: string): value is GatewayFinishReason {
  return value === 'stop'
    || value === 'length'
    || value === 'tool_calls'
    || value === 'content_filter'
    || value === 'function_call'
}
