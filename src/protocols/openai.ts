import { validateJsonSchemaSubset } from '../schema'
import { GatewayError } from '../types'
import type {
  GatewayChatRequest,
  GatewayChatResult,
  GatewayContentPart,
  GatewayCore,
  GatewayFinishReason,
  GatewayFunctionTool,
  GatewayProtocol,
  GatewayResponseFormat,
  GatewayToolCall,
  GatewayToolChoice,
  GatewayUsage,
  JsonObject,
} from '../types'

const encoder = new TextEncoder()
const functionNamePattern = /^[a-zA-Z0-9_-]{1,64}$/

export interface OpenAIProtocolOptions {
  basePath?: string
}

interface ParseResult {
  request?: GatewayChatRequest
  error?: Response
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

async function parseChatCompletionRequest(request: Request): Promise<ParseResult> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return { error: openAIError('Request body must be valid JSON', 400) }
  }

  if (!isObject(body)) {
    return { error: openAIError('Request body must be a JSON object', 400) }
  }

  if ('functions' in body || 'function_call' in body) {
    return { error: openAIError('Legacy functions/function_call are not supported; use tools/tool_choice', 400) }
  }

  if (body.n !== undefined && body.n !== 1) {
    return { error: openAIError('n > 1 is not supported by the MVP', 400) }
  }

  if (typeof body.model !== 'string' || !body.model) {
    return { error: openAIError('model is required', 400, 'invalid_request_error', 'model') }
  }

  if (!Array.isArray(body.messages)) {
    return { error: openAIError('messages must be an array', 400, 'invalid_request_error', 'messages') }
  }

  const messages = body.messages.map((message, index) => parseMessage(message, index))
  const invalidMessage = messages.find((message) => message.error)
  if (invalidMessage?.error) {
    return { error: invalidMessage.error }
  }

  const tools = parseTools(body.tools)
  if (tools.error) {
    return { error: tools.error }
  }

  const toolChoice = parseToolChoice(body.tool_choice)
  if (toolChoice.error) {
    return { error: toolChoice.error }
  }

  const responseFormat = parseResponseFormat(body.response_format)
  if (responseFormat.error) {
    return { error: responseFormat.error }
  }

  return {
    request: {
      model: body.model,
      messages: messages.map((message) => message.value),
      stream: body.stream === true,
      temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
      maxTokens: getMaxTokens(body),
      tools: tools.value,
      toolChoice: toolChoice.value,
      parallelToolCalls: body.parallel_tool_calls === undefined ? true : body.parallel_tool_calls === true,
      responseFormat: responseFormat.value,
      signal: request.signal,
      raw: body,
    },
  }
}

function parseMessage(message: unknown, index: number): { value: GatewayChatRequest['messages'][number], error?: Response } {
  if (!isObject(message)) {
    return {
      value: emptyMessage(message),
      error: openAIError(`messages[${index}] must be an object`, 400),
    }
  }

  if (!isMessageRole(message.role)) {
    return {
      value: emptyMessage(message),
      error: openAIError(`messages[${index}].role is invalid`, 400),
    }
  }

  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls.map((toolCall) => parseToolCall(toolCall)).filter((toolCall): toolCall is GatewayToolCall => Boolean(toolCall))
    : undefined
  const content = parseMessageContent(message.content, `messages[${index}].content`)
  if (content.error) {
    return {
      value: emptyMessage(message),
      error: content.error,
    }
  }

  return {
    value: {
      role: message.role,
      content: content.value,
      name: typeof message.name === 'string' ? message.name : undefined,
      toolCallId: typeof message.tool_call_id === 'string' ? message.tool_call_id : undefined,
      toolCalls,
      raw: message,
    },
  }
}

function parseMessageContent(
  value: unknown,
  location: string,
): { value?: GatewayChatRequest['messages'][number]['content'], error?: Response } {
  if (value === undefined) {
    return {}
  }

  if (value === null || typeof value === 'string') {
    return { value }
  }

  if (!Array.isArray(value)) {
    return { error: openAIError(`${location} must be a string, null, or an array of content parts`, 400) }
  }

  const parts: GatewayContentPart[] = []
  for (const [index, part] of value.entries()) {
    const parsed = parseContentPart(part, `${location}[${index}]`)
    if (parsed.error) {
      return { error: parsed.error }
    }
    parts.push(parsed.value)
  }

  return { value: parts }
}

function parseContentPart(
  value: unknown,
  location: string,
): { value: GatewayContentPart, error?: Response } {
  if (!isObject(value) || typeof value.type !== 'string') {
    return {
      value: { type: 'text', text: '', raw: value },
      error: openAIError(`${location} must be an object with a type`, 400),
    }
  }

  if (value.type === 'text') {
    if (typeof value.text !== 'string') {
      return {
        value: { type: 'text', text: '', raw: value },
        error: openAIError(`${location}.text must be a string`, 400),
      }
    }

    return {
      value: {
        type: 'text',
        text: value.text,
        raw: value,
      },
    }
  }

  if (value.type === 'image_url') {
    const imageUrl = value.image_url
    if (typeof imageUrl === 'string') {
      return {
        value: {
          type: 'image',
          image: { url: imageUrl },
          raw: value,
        },
      }
    }

    if (!isObject(imageUrl) || typeof imageUrl.url !== 'string') {
      return {
        value: { type: 'image', image: {}, raw: value },
        error: openAIError(`${location}.image_url.url must be a string`, 400),
      }
    }

    return {
      value: {
        type: 'image',
        image: {
          url: imageUrl.url,
          detail: typeof imageUrl.detail === 'string' ? imageUrl.detail : undefined,
        },
        raw: value,
      },
    }
  }

  if (value.type === 'input_audio') {
    if (!isObject(value.input_audio)) {
      return {
        value: { type: 'audio', audio: {}, raw: value },
        error: openAIError(`${location}.input_audio must be an object`, 400),
      }
    }

    const inputAudio = value.input_audio
    const data = typeof inputAudio.data === 'string' ? inputAudio.data : undefined
    const url = typeof inputAudio.url === 'string' ? inputAudio.url : undefined
    if (!data && !url) {
      return {
        value: { type: 'audio', audio: {}, raw: value },
        error: openAIError(`${location}.input_audio.data or url must be provided`, 400),
      }
    }

    return {
      value: {
        type: 'audio',
        audio: {
          data,
          url,
          format: typeof inputAudio.format === 'string' ? inputAudio.format : undefined,
          mimeType: typeof inputAudio.mime_type === 'string' ? inputAudio.mime_type : undefined,
        },
        raw: value,
      },
    }
  }

  if (value.type === 'input_video') {
    if (!isObject(value.input_video)) {
      return {
        value: { type: 'video', video: {}, raw: value },
        error: openAIError(`${location}.input_video must be an object`, 400),
      }
    }

    const inputVideo = value.input_video
    const data = typeof inputVideo.data === 'string' ? inputVideo.data : undefined
    const url = typeof inputVideo.url === 'string' ? inputVideo.url : undefined
    if (!data && !url) {
      return {
        value: { type: 'video', video: {}, raw: value },
        error: openAIError(`${location}.input_video.data or url must be provided`, 400),
      }
    }

    return {
      value: {
        type: 'video',
        video: {
          data,
          url,
          mimeType: typeof inputVideo.mime_type === 'string' ? inputVideo.mime_type : undefined,
        },
        raw: value,
      },
    }
  }

  return {
    value: { type: 'text', text: '', raw: value },
    error: openAIError(`${location}.type is unsupported`, 400),
  }
}

function emptyMessage(raw: unknown): GatewayChatRequest['messages'][number] {
  return {
    role: 'user',
    raw,
  }
}

function parseToolCall(value: unknown): GatewayToolCall | undefined {
  if (!isObject(value) || value.type !== 'function' || !isObject(value.function)) {
    return undefined
  }

  if (typeof value.function.name !== 'string' || typeof value.function.arguments !== 'string') {
    return undefined
  }

  return {
    id: typeof value.id === 'string' ? value.id : undefined,
    type: 'function',
    function: {
      name: value.function.name,
      arguments: value.function.arguments,
    },
  }
}

function parseTools(value: unknown): { value: GatewayFunctionTool[], error?: Response } {
  if (value === undefined) {
    return { value: [] }
  }

  if (!Array.isArray(value)) {
    return { value: [], error: openAIError('tools must be an array', 400, 'invalid_request_error', 'tools') }
  }

  const tools: GatewayFunctionTool[] = []
  for (const [index, tool] of value.entries()) {
    if (!isObject(tool) || tool.type !== 'function' || !isObject(tool.function)) {
      return { value: [], error: openAIError(`tools[${index}] must be a function tool`, 400) }
    }

    if (typeof tool.function.name !== 'string' || !functionNamePattern.test(tool.function.name)) {
      return { value: [], error: openAIError(`tools[${index}].function.name is invalid`, 400) }
    }

    const strict = tool.function.strict === true
    const parameters = tool.function.parameters

    if (parameters !== undefined) {
      if (!isObject(parameters)) {
        return { value: [], error: openAIError(`tools[${index}].function.parameters must be an object`, 400) }
      }

      const errors = validateJsonSchemaSubset(parameters, {
        strict,
        location: `tools[${index}].function.parameters`,
      })
      if (errors.length > 0) {
        return { value: [], error: openAIError(errors.join('; '), 400) }
      }
    }

    tools.push({
      type: 'function',
      function: {
        name: tool.function.name,
        description: typeof tool.function.description === 'string' ? tool.function.description : undefined,
        parameters,
        strict,
      },
    })
  }

  return { value: tools }
}

function parseToolChoice(value: unknown): { value?: GatewayToolChoice, error?: Response } {
  if (value === undefined) {
    return {}
  }

  if (value === 'none' || value === 'auto' || value === 'required') {
    return { value }
  }

  if (!isObject(value) || value.type !== 'function' || !isObject(value.function) || typeof value.function.name !== 'string') {
    return { error: openAIError('tool_choice must be "none", "auto", "required", or a function choice', 400) }
  }

  return {
    value: {
      type: 'function',
      function: {
        name: value.function.name,
      },
    },
  }
}

function parseResponseFormat(value: unknown): { value: GatewayResponseFormat, error?: Response } {
  if (value === undefined) {
    return { value: { type: 'text' } }
  }

  if (!isObject(value) || typeof value.type !== 'string') {
    return { value: { type: 'text' }, error: openAIError('response_format must be an object with a type', 400) }
  }

  if (value.type === 'text') {
    return { value: { type: 'text', raw: value } }
  }

  if (value.type !== 'json_schema') {
    return { value: { type: 'text' }, error: openAIError('Only response_format.type "json_schema" is supported by the MVP', 400) }
  }

  if (!isObject(value.json_schema)) {
    return { value: { type: 'text' }, error: openAIError('response_format.json_schema must be an object', 400) }
  }

  const jsonSchema = value.json_schema
  if (typeof jsonSchema.name !== 'string' || !functionNamePattern.test(jsonSchema.name)) {
    return { value: { type: 'text' }, error: openAIError('response_format.json_schema.name is invalid', 400) }
  }

  if (!isObject(jsonSchema.schema)) {
    return { value: { type: 'text' }, error: openAIError('response_format.json_schema.schema must be an object', 400) }
  }

  const strict = jsonSchema.strict === true
  const errors = validateJsonSchemaSubset(jsonSchema.schema, {
    strict,
    location: 'response_format.json_schema.schema',
  })
  if (errors.length > 0) {
    return { value: { type: 'text' }, error: openAIError(errors.join('; '), 400) }
  }

  return {
    value: {
      type: 'json_schema',
      jsonSchema: {
        name: jsonSchema.name,
        description: typeof jsonSchema.description === 'string' ? jsonSchema.description : undefined,
        schema: jsonSchema.schema,
        strict,
      },
      raw: value,
    },
  }
}

function getMaxTokens(body: JsonObject): number | undefined {
  if (typeof body.max_completion_tokens === 'number') {
    return body.max_completion_tokens
  }

  if (typeof body.max_tokens === 'number') {
    return body.max_tokens
  }

  return undefined
}

function formatChatCompletion(request: GatewayChatRequest, result: GatewayChatResult): JsonObject {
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

async function streamChatCompletion(core: GatewayCore, request: GatewayChatRequest): Promise<Response> {
  const id = createId('chatcmpl')
  const created = nowSeconds()
  const events = await core.streamChat(request)
  let finished = false

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (value: unknown) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
      }

      try {
        send(formatChunk({ id, created, model: request.model, delta: { role: 'assistant' }, finishReason: null }))

        for await (const event of events) {
          if (request.signal?.aborted) {
            break
          }

          if (event.type === 'content_delta') {
            send(formatChunk({ id, created, model: request.model, delta: { content: event.delta }, finishReason: null }))
            continue
          }

          if (event.type === 'tool_call_delta') {
            const functionDelta: JsonObject = {}
            if (event.name) {
              functionDelta.name = event.name
            }
            if (event.argumentsDelta) {
              functionDelta.arguments = event.argumentsDelta
            }

            send(formatChunk({
              id,
              created,
              model: request.model,
              delta: {
                tool_calls: [
                  {
                    index: event.index,
                    ...(event.id ? { id: event.id } : {}),
                    ...(event.name ? { type: 'function' } : {}),
                    ...(Object.keys(functionDelta).length > 0 ? { function: functionDelta } : {}),
                  },
                ],
              },
              finishReason: null,
            }))
            continue
          }

          if (event.type === 'tool_call') {
            send(formatChunk({
              id,
              created,
              model: request.model,
              delta: {
                tool_calls: [
                  {
                    index: event.index,
                    ...formatToolCall(event.toolCall),
                  },
                ],
              },
              finishReason: null,
            }))
            continue
          }

          if (event.type === 'finish') {
            finished = true
            send(formatChunk({
              id,
              created,
              model: request.model,
              delta: {},
              finishReason: event.finishReason ?? 'stop',
            }))
          }
        }

        if (!finished && !request.signal?.aborted) {
          send(formatChunk({ id, created, model: request.model, delta: {}, finishReason: 'stop' }))
        }

        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      } catch (error) {
        controller.error(error)
      }
    },
  })

  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  })
}

function formatGenerationError(error: unknown): Response {
  if (error instanceof GatewayError) {
    return openAIError(
      error.message,
      error.status,
      error.status >= 500 ? 'server_error' : 'invalid_request_error',
      undefined,
      error.code,
    )
  }

  return openAIError(error instanceof Error ? error.message : 'Model generation failed', 500, 'server_error')
}

function formatChunk(options: {
  id: string
  created: number
  model: string
  delta: JsonObject
  finishReason: GatewayFinishReason | null
}): JsonObject {
  return {
    id: options.id,
    object: 'chat.completion.chunk',
    created: options.created,
    model: options.model,
    choices: [
      {
        index: 0,
        delta: options.delta,
        finish_reason: options.finishReason,
      },
    ],
  }
}

function normalizeToolCalls(toolCalls: GatewayToolCall[] | undefined): JsonObject[] {
  return (toolCalls ?? []).map(formatToolCall)
}

function formatToolCall(toolCall: GatewayToolCall): JsonObject {
  return {
    id: toolCall.id ?? createId('call'),
    type: 'function',
    function: {
      name: toolCall.function.name,
      arguments: toolCall.function.arguments,
    },
  }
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

function openAIError(
  message: string,
  status: number,
  type = 'invalid_request_error',
  param?: string,
  code?: string,
): Response {
  return Response.json({
    error: {
      message,
      type,
      param: param ?? null,
      code: code ?? null,
    },
  }, { status })
}

function normalizeBasePath(basePath: string): string {
  const withSlash = basePath.startsWith('/') ? basePath : `/${basePath}`
  return withSlash.replace(/\/+$/, '')
}

function isMessageRole(value: unknown): value is GatewayChatRequest['messages'][number]['role'] {
  return value === 'system'
    || value === 'developer'
    || value === 'user'
    || value === 'assistant'
    || value === 'tool'
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}
