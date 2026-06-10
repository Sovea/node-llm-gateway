import type {
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayModel,
  ModelRegistry,
} from './types'
import { GatewayError } from './types'

export async function getRequiredModel(modelRegistry: ModelRegistry, modelId: string): Promise<GatewayModel> {
  const model = await modelRegistry.getModel(modelId)
  if (!model) {
    throw new GatewayError(`Model not found: ${modelId}`, {
      status: 400,
      code: 'model_not_found',
    })
  }

  return model
}

export async function* streamFromComplete(
  resultPromise: Promise<GatewayChatResult>,
): AsyncIterable<GatewayChatStreamEvent> {
  const result = await resultPromise

  if (result.content) {
    yield {
      type: 'content_delta',
      delta: result.content,
    }
  }

  for (const [index, toolCall] of (result.toolCalls ?? []).entries()) {
    yield {
      type: 'tool_call',
      index,
      toolCall,
    }
  }

  yield {
    type: 'finish',
    finishReason: result.finishReason,
    usage: result.usage,
  }
}
