import type { GatewayCore, GatewayProtocol } from '../../types'
import { formatGenerationError, openAIError } from './errors'
import { parseChatCompletionRequest } from './request'
import { formatChatCompletion } from './response'
import { streamChatCompletion } from './stream'
import { normalizeBasePath } from './utils'

export interface OpenAIProtocolOptions {
  basePath?: string
}

export function openAIProtocol(options: OpenAIProtocolOptions = {}): GatewayProtocol {
  const basePath = normalizeBasePath(options.basePath ?? '/v1')

  return {
    name: 'openai',
    routes(context) {
      return [
        {
          method: 'POST',
          path: `${basePath}/chat/completions`,
          handle(request) {
            return handleChatCompletions(context.core, request)
          },
        },
      ]
    },
  }
}

async function handleChatCompletions(core: GatewayCore, request: Request): Promise<Response> {
  const parsed = await parseChatCompletionRequest(request)
  if (parsed.error) {
    return parsed.error
  }

  const chatRequest = parsed.request
  if (!chatRequest) {
    return openAIError('Invalid request', 400)
  }

  if (chatRequest.stream) {
    try {
      return await streamChatCompletion(core, chatRequest)
    } catch (error) {
      return formatGenerationError(error)
    }
  }

  try {
    const result = await core.completeChat(chatRequest)
    return Response.json(formatChatCompletion(chatRequest, result), {
      headers: {
        'cache-control': 'no-store',
      },
    })
  } catch (error) {
    return formatGenerationError(error)
  }
}
