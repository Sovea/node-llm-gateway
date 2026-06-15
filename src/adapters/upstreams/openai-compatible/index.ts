import type {
  GatewayBackend,
  GatewayBackendCapabilities,
  GatewayChatRequest,
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayRequestContext,
  JsonObject,
  ModelInfo,
} from '../../../types'
import { GatewayError } from '../../../types'
import { defaultCapabilities } from '../../llama-cpp-server/constants'
import { formatChatResult, formatMessage, isObject, parseSseEvents } from '../../llama-cpp-server/format'

export interface OpenAICompatibleUpstreamOptions {
  id: string
  baseUrl: string
  model?: string
  headers?: ConstructorParameters<typeof Headers>[0]
  apiKey?: string
  fetch?: typeof fetch
  capabilities?: GatewayBackendCapabilities
  extraBody?: JsonObject | ((request: GatewayChatRequest) => JsonObject)
}

export interface OpenAICompatibleUpstreamDefinition extends OpenAICompatibleUpstreamOptions {
  kind: 'openai-compatible-upstream'
}

export function openAICompatibleUpstream(options: OpenAICompatibleUpstreamOptions): GatewayBackend {
  return new OpenAICompatibleUpstreamBackend(options)
}

export function defineOpenAICompatibleUpstream(
  options: OpenAICompatibleUpstreamOptions,
): GatewayBackend {
  return openAICompatibleUpstream(options)
}

export class OpenAICompatibleUpstreamBackend implements GatewayBackend {
  readonly id: string
  readonly capabilities: GatewayBackendCapabilities
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: OpenAICompatibleUpstreamOptions) {
    this.id = options.id
    this.capabilities = options.capabilities ?? defaultCapabilities
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetch ?? fetch
  }

  getModelInfo(modelId?: string): ModelInfo {
    return {
      id: modelId ?? this.options.model ?? this.id,
      name: this.options.model ?? modelId ?? this.id,
      ownedBy: 'local',
      capabilities: this.capabilities,
      metadata: {
        backend: 'openai-compatible-upstream',
        baseUrl: this.baseUrl,
      },
    }
  }

  async completeChat(request: GatewayChatRequest, context: GatewayRequestContext): Promise<GatewayChatResult> {
    const response = await this.chat(request, context, false)
    return formatChatResult(await response.json())
  }

  async *streamChat(request: GatewayChatRequest, context: GatewayRequestContext): AsyncIterable<GatewayChatStreamEvent> {
    const response = await this.chat(request, context, true)
    yield* parseSseEvents(response)
  }

  private async chat(
    request: GatewayChatRequest,
    context: GatewayRequestContext,
    stream: boolean,
  ): Promise<Response> {
    const body = this.createRequestBody(request, stream)
    const response = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: this.createHeaders({
        'content-type': 'application/json',
      }),
      body: JSON.stringify(body),
      signal: context.signal,
    })

    if (!response.ok) {
      throw await formatUpstreamError(response)
    }

    return response
  }

  private createRequestBody(request: GatewayChatRequest, stream: boolean): JsonObject {
    const body = isObject(request.raw) ? { ...request.raw } : {}
    body.model = this.options.model ?? request.model
    body.messages = request.messages.map(formatMessage)
    body.stream = stream

    if (request.temperature !== undefined) {
      body.temperature = request.temperature
    }
    if (request.maxTokens !== undefined && body.max_tokens === undefined && body.max_completion_tokens === undefined) {
      body.max_tokens = request.maxTokens
    }

    const extraBody = typeof this.options.extraBody === 'function'
      ? this.options.extraBody(request)
      : this.options.extraBody

    return {
      ...body,
      ...(extraBody ?? {}),
    }
  }

  private createHeaders(extra?: ConstructorParameters<typeof Headers>[0]): Headers {
    const headers = new Headers(this.options.headers)
    if (this.options.apiKey && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${this.options.apiKey}`)
    }

    new Headers(extra).forEach((value, key) => headers.set(key, value))
    return headers
  }
}

async function formatUpstreamError(response: Response): Promise<GatewayError> {
  let message = `OpenAI-compatible upstream request failed with status ${response.status}`
  try {
    const body = await response.json()
    if (isObject(body)) {
      if (isObject(body.error) && typeof body.error.message === 'string') {
        message = body.error.message
      } else if (typeof body.error === 'string') {
        message = body.error
      }
    }
  } catch {}

  return new GatewayError(message, {
    status: response.status,
    code: response.status === 404 ? 'model_not_found' : response.status >= 500 ? 'backend_error' : 'unsupported_request',
  })
}
