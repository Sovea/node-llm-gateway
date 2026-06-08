import type {
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayCore,
  GatewayModel,
} from './types'

export function createGatewayCore(model: GatewayModel): GatewayCore {
  return {
    completeChat(request) {
      return model.completeChat(request)
    },
    streamChat(request) {
      if (model.streamChat) {
        return model.streamChat(request)
      }

      return streamFromComplete(model.completeChat(request))
    },
  }
}

async function* streamFromComplete(resultPromise: Promise<GatewayChatResult>): AsyncIterable<GatewayChatStreamEvent> {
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
