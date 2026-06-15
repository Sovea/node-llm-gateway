import { defaultCapabilities } from './constants'
import { isObject, parseModalities, parseSseEvents } from './format'
import type { LlamaCppServerClientOptions, UpstreamChatOptions } from './types'
import { GatewayError } from '../../types'
import type {
  GatewayChatStreamEvent,
  GatewayBackendCapabilities,
  GatewayInputModality,
  JsonObject,
} from '../../types'

export class LlamaCppServerClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: LlamaCppServerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetch ?? fetch
  }

  async isReady(): Promise<boolean> {
    for (const path of ['/health', '/v1/models', '/props']) {
      try {
        const response = await this.fetchImpl(this.url(path), {
          headers: this.createHeaders(),
        })
        if (response.ok) {
          return true
        }
      } catch {}
    }

    return false
  }

  async probeCapabilities(): Promise<GatewayBackendCapabilities> {
    const props = await this.getJson('/props').catch(() => undefined)
    const modalities = parseModalities(props)
    if (modalities.length > 0) {
      return {
        inputModalities: uniqueModalities(['text', ...modalities]),
        outputModalities: ['text'],
        features: ['streaming'],
      }
    }

    await this.getJson('/v1/models').catch(() => undefined)
    return defaultCapabilities
  }

  async chat(body: JsonObject, options: UpstreamChatOptions): Promise<unknown> {
    const response = await this.fetchImpl(this.url('/v1/chat/completions'), {
      method: 'POST',
      headers: this.createHeaders({
        'content-type': 'application/json',
      }),
      body: JSON.stringify(body),
      signal: options.signal,
    })

    if (!response.ok) {
      throw await formatUpstreamError(response)
    }

    return response.json()
  }

  async *streamChat(body: JsonObject, options: UpstreamChatOptions): AsyncIterable<GatewayChatStreamEvent> {
    const response = await this.fetchImpl(this.url('/v1/chat/completions'), {
      method: 'POST',
      headers: this.createHeaders({
        'content-type': 'application/json',
      }),
      body: JSON.stringify(body),
      signal: options.signal,
    })

    if (!response.ok) {
      throw await formatUpstreamError(response)
    }

    yield* parseSseEvents(response)
  }

  private async getJson(path: string): Promise<unknown> {
    const response = await this.fetchImpl(this.url(path), {
      headers: this.createHeaders(),
    })
    if (!response.ok) {
      throw new Error(`Request failed with status ${response.status}`)
    }

    return response.json()
  }

  private createHeaders(extra?: ConstructorParameters<typeof Headers>[0]): Headers {
    const headers = new Headers(this.options.headers)
    if (this.options.apiKey && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${this.options.apiKey}`)
    }

    new Headers(extra).forEach((value, key) => headers.set(key, value))
    return headers
  }

  private url(path: string): string {
    return `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`
  }
}

async function formatUpstreamError(response: Response): Promise<GatewayError> {
  let message = `llama-server request failed with status ${response.status}`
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
    code: response.status >= 500 ? 'backend_error' : 'unsupported_request',
  })
}

function uniqueModalities(modalities: readonly GatewayInputModality[]): GatewayInputModality[] {
  return Array.from(new Set(modalities))
}
