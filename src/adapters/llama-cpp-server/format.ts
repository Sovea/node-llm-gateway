import { GatewayError } from '../../types'
import type {
  GatewayChatMessage,
  GatewayChatRequest,
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayContentPart,
  GatewayFinishReason,
  GatewayInputModality,
  GatewayToolCall,
  GatewayUsage,
  JsonObject,
} from '../../types'

export function formatMessage(message: GatewayChatMessage): JsonObject {
  return {
    role: message.role,
    ...(message.content !== undefined ? { content: formatMessageContent(message.content) } : {}),
    ...(message.name ? { name: message.name } : {}),
    ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
    ...(message.toolCalls ? { tool_calls: message.toolCalls.map(formatToolCall) } : {}),
  }
}

export function formatChatResult(value: unknown): GatewayChatResult {
  if (!isObject(value)) {
    throw new GatewayError('llama-server returned an invalid chat completion response', {
      status: 502,
      code: 'invalid_backend_response',
    })
  }

  const choice = getFirstChoice(value)
  const message = isObject(choice?.message) ? choice.message : {}
  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls.map(parseToolCall).filter((toolCall): toolCall is GatewayToolCall => Boolean(toolCall))
    : undefined

  return {
    content: typeof message.content === 'string' || message.content === null ? message.content : null,
    ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    finishReason: normalizeFinishReason(choice?.finish_reason, toolCalls),
    usage: parseUsage(value.usage),
  }
}

export async function* parseSseEvents(response: Response): AsyncIterable<GatewayChatStreamEvent> {
  const reader = response.body?.getReader()
  if (!reader) {
    return
  }

  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }

      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split(/\r?\n\r?\n/)
      buffer = blocks.pop() ?? ''

      for (const block of blocks) {
        yield* parseSseBlock(block)
      }
    }

    if (buffer.trim().length > 0) {
      yield* parseSseBlock(buffer)
    }
  } finally {
    reader.releaseLock()
  }
}

export function getRequestInputModalities(request: GatewayChatRequest): GatewayInputModality[] {
  const modalities = new Set<GatewayInputModality>()
  for (const message of request.messages) {
    if (typeof message.content === 'string') {
      modalities.add('text')
      continue
    }

    if (!Array.isArray(message.content)) {
      continue
    }

    for (const part of message.content) {
      modalities.add(part.type)
    }
  }

  return Array.from(modalities)
}

export function parseModalities(value: unknown): GatewayInputModality[] {
  if (!isObject(value)) {
    return []
  }

  const rawModalities = value.modalities
  if (Array.isArray(rawModalities)) {
    return rawModalities.filter(isInputModality)
  }

  if (isObject(rawModalities)) {
    const input = rawModalities.input ?? rawModalities.inputs
    if (Array.isArray(input)) {
      return input.filter(isInputModality)
    }
  }

  return []
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatMessageContent(content: GatewayChatMessage['content']): unknown {
  if (typeof content === 'string' || content === null || content === undefined) {
    return content
  }

  return content.map(formatContentPart)
}

function formatContentPart(part: GatewayContentPart): JsonObject {
  if (part.type === 'text') {
    return {
      type: 'text',
      text: part.text,
    }
  }

  if (part.type === 'image') {
    return {
      type: 'image_url',
      image_url: {
        url: part.image.url ?? toDataUrl(part.image.data, part.image.mimeType),
        ...(part.image.detail ? { detail: part.image.detail } : {}),
      },
    }
  }

  if (part.type === 'audio') {
    return {
      type: 'input_audio',
      input_audio: {
        ...(part.audio.data ? { data: part.audio.data } : {}),
        ...(part.audio.url ? { url: part.audio.url } : {}),
        ...(part.audio.format ? { format: part.audio.format } : {}),
      },
    }
  }

  return {
    type: 'input_video',
    input_video: {
      ...(part.video.data ? { data: part.video.data } : {}),
      ...(part.video.url ? { url: part.video.url } : {}),
      ...(part.video.mimeType ? { mime_type: part.video.mimeType } : {}),
    },
  }
}

function* parseSseBlock(block: string): Iterable<GatewayChatStreamEvent> {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')

  if (data.length === 0 || data === '[DONE]') {
    return
  }

  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return
  }

  if (!isObject(value)) {
    return
  }

  const choice = getFirstChoice(value)
  const delta = isObject(choice?.delta) ? choice.delta : {}
  if (typeof delta.content === 'string' && delta.content.length > 0) {
    yield {
      type: 'content_delta',
      delta: delta.content,
    }
  }

  if (Array.isArray(delta.tool_calls)) {
    for (const rawToolCall of delta.tool_calls) {
      if (!isObject(rawToolCall) || typeof rawToolCall.index !== 'number') {
        continue
      }

      const rawFunction = isObject(rawToolCall.function) ? rawToolCall.function : {}
      yield {
        type: 'tool_call_delta',
        index: rawToolCall.index,
        ...(typeof rawToolCall.id === 'string' ? { id: rawToolCall.id } : {}),
        ...(typeof rawFunction.name === 'string' ? { name: rawFunction.name } : {}),
        ...(typeof rawFunction.arguments === 'string' ? { argumentsDelta: rawFunction.arguments } : {}),
      }
    }
  }

  if (choice?.finish_reason) {
    yield {
      type: 'finish',
      finishReason: normalizeFinishReason(choice.finish_reason),
      usage: parseUsage(value.usage),
    }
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
    ...(typeof value.id === 'string' ? { id: value.id } : {}),
    type: 'function',
    function: {
      name: value.function.name,
      arguments: value.function.arguments,
    },
  }
}

function formatToolCall(toolCall: GatewayToolCall): JsonObject {
  return {
    ...(toolCall.id ? { id: toolCall.id } : {}),
    type: 'function',
    function: {
      name: toolCall.function.name,
      arguments: toolCall.function.arguments,
    },
  }
}

function normalizeFinishReason(value: unknown, toolCalls: readonly unknown[] | undefined = undefined): GatewayFinishReason {
  if ((toolCalls?.length ?? 0) > 0 || value === 'tool_calls') {
    return 'tool_calls'
  }

  if (value === 'length') {
    return 'length'
  }

  if (value === 'error') {
    return 'error'
  }

  return 'stop'
}

function parseUsage(value: unknown): GatewayUsage | undefined {
  if (!isObject(value)) {
    return undefined
  }

  return {
    promptTokens: typeof value.prompt_tokens === 'number' ? value.prompt_tokens : undefined,
    completionTokens: typeof value.completion_tokens === 'number' ? value.completion_tokens : undefined,
    totalTokens: typeof value.total_tokens === 'number' ? value.total_tokens : undefined,
  }
}

function getFirstChoice(value: JsonObject): JsonObject | undefined {
  if (!Array.isArray(value.choices)) {
    return undefined
  }

  const choice = value.choices[0]
  return isObject(choice) ? choice : undefined
}

function isInputModality(value: unknown): value is GatewayInputModality {
  return value === 'text' || value === 'image' || value === 'audio' || value === 'video'
}

function toDataUrl(data: string | undefined, mimeType: string | undefined): string | undefined {
  if (!data || data.startsWith('data:')) {
    return data
  }

  return `data:${mimeType ?? 'application/octet-stream'};base64,${data}`
}
