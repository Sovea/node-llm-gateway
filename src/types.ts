export type GatewayProtocolName = 'openai'

export type GatewayProtocolInput = GatewayProtocolName | GatewayProtocol

export interface CreateGatewayOptions {
  modelRegistry: ModelRegistry
  protocols: GatewayProtocolInput[]
}

export interface CreateGatewayAppOptions extends CreateGatewayOptions {}

export interface ServeGatewayOptions extends CreateGatewayOptions {
  port?: number
  hostname?: string
}

export interface Gateway {
  readonly routes: readonly RegisteredGatewayRoute[]
  fetch(input: GatewayFetchInput, init?: RequestInit): Promise<Response>
}

export type GatewayFetchInput = Request | URL | string

export interface RegisteredGatewayRoute {
  method: HttpMethod
  path: string
  protocol: string
  handle(request: Request): Promise<Response>
}

export interface GatewayProtocol {
  name: string
  routes(context: GatewayProtocolContext): readonly GatewayProtocolRoute[]
}

export interface GatewayProtocolContext {
  core: GatewayCore
}

export interface GatewayProtocolRoute {
  method: HttpMethod
  path: string
  handle(request: Request): Promise<Response>
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'

export interface GatewayCore {
  completeChat(request: GatewayChatRequest): Promise<GatewayChatResult>
  streamChat(request: GatewayChatRequest): Promise<AsyncIterable<GatewayChatStreamEvent>>
}

export interface GatewayModel {
  completeChat(request: GatewayChatRequest): Promise<GatewayChatResult>
  streamChat?(request: GatewayChatRequest): AsyncIterable<GatewayChatStreamEvent>
}

export interface ModelRegistry {
  getModel(modelId: string): GatewayModel | undefined | Promise<GatewayModel | undefined>
  listModels(): readonly ModelInfo[] | Promise<readonly ModelInfo[]>
  dispose?(): void | Promise<void>
}

export interface ModelInfo {
  id: string
  aliases?: readonly string[]
}

export type GatewayMessageRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool'

export interface GatewayChatMessage {
  role: GatewayMessageRole
  content?: unknown
  name?: string
  toolCallId?: string
  toolCalls?: GatewayToolCall[]
  raw: unknown
}

export interface GatewayChatRequest {
  model: string
  messages: GatewayChatMessage[]
  stream: boolean
  temperature?: number
  maxTokens?: number
  tools: GatewayFunctionTool[]
  toolChoice?: GatewayToolChoice
  parallelToolCalls: boolean
  responseFormat: GatewayResponseFormat
  signal?: AbortSignal
  raw: unknown
}

export interface GatewayFunctionTool {
  type: 'function'
  function: {
    name: string
    description?: string
    parameters?: JsonObject
    strict?: boolean
  }
}

export type GatewayToolChoice =
  | 'none'
  | 'auto'
  | 'required'
  | {
    type: 'function'
    function: {
      name: string
    }
  }

export type GatewayResponseFormat =
  | {
    type: 'text'
    raw?: unknown
  }
  | {
    type: 'json_schema'
    jsonSchema: {
      name: string
      description?: string
      schema: JsonObject
      strict: boolean
    }
    raw: unknown
  }

export interface GatewayChatResult {
  content?: string | null
  toolCalls?: GatewayToolCall[]
  finishReason?: GatewayFinishReason
  usage?: GatewayUsage
}

export type GatewayChatStreamEvent =
  | {
    type: 'content_delta'
    delta: string
  }
  | {
    type: 'tool_call_delta'
    index: number
    id?: string
    name?: string
    argumentsDelta?: string
  }
  | {
    type: 'tool_call'
    index: number
    toolCall: GatewayToolCall
  }
  | {
    type: 'finish'
    finishReason?: GatewayFinishReason
    usage?: GatewayUsage
  }

export interface GatewayToolCall {
  id?: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export type GatewayFinishReason = 'stop' | 'length' | 'tool_calls' | 'error'

export interface GatewayUsage {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
}

export type JsonObject = Record<string, unknown>

export class GatewayError extends Error {
  readonly status: number
  readonly code?: string

  constructor(message: string, options: { status?: number, code?: string } = {}) {
    super(message)
    this.name = 'GatewayError'
    this.status = options.status ?? 500
    this.code = options.code
  }
}

export class GatewayConfigurationError extends GatewayError {
  constructor(message: string) {
    super(message, { status: 500, code: 'configuration_error' })
    this.name = 'GatewayConfigurationError'
  }
}
