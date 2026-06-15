import type { GatewayCore, GatewayProtocol } from '../../types'
import { GatewayError } from '../../types'
import { formatGenerationError, openAIError } from './errors'
import { parseChatCompletionRequest } from './request'
import { formatChatCompletion, formatGatewayModelObject, formatModelObject, formatModelsList } from './response'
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
          method: 'GET',
          path: `${basePath}/models`,
          handle() {
            return handleModelsList(context.core)
          },
        },
        {
          method: 'GET',
          path: `${basePath}/models/:id`,
          handle(request) {
            return handleModel(context.core, request, false)
          },
        },
        {
          method: 'GET',
          path: '/gateway/models',
          handle() {
            return handleGatewayModelsList(context.core)
          },
        },
        {
          method: 'GET',
          path: '/gateway/models/:id',
          handle(request) {
            return handleModel(context.core, request, true)
          },
        },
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

async function handleModelsList(core: GatewayCore): Promise<Response> {
  return Response.json(formatModelsList(await core.listModels()), {
    headers: {
      'cache-control': 'no-store',
    },
  })
}

async function handleGatewayModelsList(core: GatewayCore): Promise<Response> {
  return Response.json({
    object: 'list',
    data: (await core.listModels()).map(formatGatewayModelObject),
  }, {
    headers: {
      'cache-control': 'no-store',
    },
  })
}

async function handleModel(core: GatewayCore, request: Request, gatewayShape: boolean): Promise<Response> {
  try {
    const id = decodeURIComponent(new URL(request.url).pathname.split('/').at(-1) ?? '')
    const resolved = await core.resolveModel(id)
    if (!resolved) {
      throw new GatewayError(`Model not found: ${id}`, {
        status: 404,
        code: 'model_not_found',
      })
    }

    return Response.json(gatewayShape
      ? formatGatewayModelObject(resolved.info)
      : formatModelObject(resolved.info), {
      headers: {
        'cache-control': 'no-store',
      },
    })
  } catch (error) {
    return formatGenerationError(error)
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
