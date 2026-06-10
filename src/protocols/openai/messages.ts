import type {
  GatewayChatRequest,
  GatewayContentPart,
  GatewayToolCall,
} from '../../types'
import { openAIError } from './errors'
import { functionNamePattern, isObject } from './utils'

type ParsedMessage = { value: GatewayChatRequest['messages'][number], error?: Response }
type ParsedContent = { value?: GatewayChatRequest['messages'][number]['content'], error?: Response }
type ContentMode = 'text_only' | 'user_parts' | 'assistant_parts'

export function parseMessage(message: unknown, index: number): ParsedMessage {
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

  const location = `messages[${index}]`
  if (message.role === 'developer' || message.role === 'system') {
    return parseSystemLikeMessage(message, message.role, location)
  }

  if (message.role === 'user') {
    return parseUserMessage(message, location)
  }

  if (message.role === 'assistant') {
    return parseAssistantMessage(message, location)
  }

  if (message.role === 'tool') {
    return parseToolMessage(message, location)
  }

  return parseFunctionMessage(message, location)
}

function parseSystemLikeMessage(message: Record<string, unknown>, role: 'developer' | 'system', location: string): ParsedMessage {
  const content = parseRequiredContent(message.content, `${location}.content`, 'text_only')
  if (content.error) {
    return { value: emptyMessage(message), error: content.error }
  }

  return {
    value: {
      role,
      content: content.value,
      name: parseOptionalName(message.name),
      raw: message,
    },
  }
}

function parseUserMessage(message: Record<string, unknown>, location: string): ParsedMessage {
  const content = parseRequiredContent(message.content, `${location}.content`, 'user_parts')
  if (content.error) {
    return { value: emptyMessage(message), error: content.error }
  }

  return {
    value: {
      role: 'user',
      content: content.value,
      name: parseOptionalName(message.name),
      raw: message,
    },
  }
}

function parseAssistantMessage(message: Record<string, unknown>, location: string): ParsedMessage {
  const toolCalls = parseToolCalls(message.tool_calls, `${location}.tool_calls`)
  if (toolCalls.error) {
    return { value: emptyMessage(message), error: toolCalls.error }
  }

  const legacyFunctionCall = parseLegacyFunctionCall(message.function_call, `${location}.function_call`)
  if (legacyFunctionCall.error) {
    return { value: emptyMessage(message), error: legacyFunctionCall.error }
  }

  const content = parseOptionalContent(message.content, `${location}.content`, 'assistant_parts')
  if (content.error) {
    return { value: emptyMessage(message), error: content.error }
  }

  if (content.value === undefined && toolCalls.value.length === 0 && !legacyFunctionCall.value) {
    return {
      value: emptyMessage(message),
      error: openAIError(`${location}.content is required unless tool_calls or function_call is specified`, 400),
    }
  }

  const parsedToolCalls = [...toolCalls.value, ...(legacyFunctionCall.value ? [legacyFunctionCall.value] : [])]

  return {
    value: {
      role: 'assistant',
      content: content.value,
      name: parseOptionalName(message.name),
      ...(parsedToolCalls.length > 0 ? { toolCalls: parsedToolCalls } : {}),
      raw: message,
    },
  }
}

function parseToolMessage(message: Record<string, unknown>, location: string): ParsedMessage {
  if (typeof message.tool_call_id !== 'string' || message.tool_call_id.length === 0) {
    return {
      value: emptyMessage(message),
      error: openAIError(`${location}.tool_call_id is required`, 400, 'invalid_request_error', `${location}.tool_call_id`),
    }
  }

  const content = parseRequiredContent(message.content, `${location}.content`, 'text_only')
  if (content.error) {
    return { value: emptyMessage(message), error: content.error }
  }

  return {
    value: {
      role: 'tool',
      content: content.value,
      toolCallId: message.tool_call_id,
      raw: message,
    },
  }
}

function parseFunctionMessage(message: Record<string, unknown>, location: string): ParsedMessage {
  if (typeof message.name !== 'string' || message.name.length === 0) {
    return {
      value: emptyMessage(message),
      error: openAIError(`${location}.name is required`, 400, 'invalid_request_error', `${location}.name`),
    }
  }

  const content = parseRequiredContent(message.content, `${location}.content`, 'text_only')
  if (content.error) {
    return { value: emptyMessage(message), error: content.error }
  }

  return {
    value: {
      role: 'function',
      content: content.value,
      name: message.name,
      raw: message,
    },
  }
}

function parseRequiredContent(value: unknown, location: string, mode: ContentMode): ParsedContent {
  if (value === undefined || value === null) {
    return { error: openAIError(`${location} is required`, 400, 'invalid_request_error', location) }
  }

  return parseContent(value, location, mode, false)
}

function parseOptionalContent(value: unknown, location: string, mode: ContentMode): ParsedContent {
  if (value === undefined) {
    return {}
  }

  return parseContent(value, location, mode, true)
}

function parseContent(value: unknown, location: string, mode: ContentMode, allowNull: boolean): ParsedContent {
  if (value === null) {
    return allowNull ? { value: null } : { error: openAIError(`${location} cannot be null`, 400, 'invalid_request_error', location) }
  }

  if (typeof value === 'string') {
    return { value }
  }

  if (!Array.isArray(value)) {
    return { error: openAIError(`${location} must be a string or an array of content parts`, 400) }
  }

  const parts: GatewayContentPart[] = []
  for (const [index, part] of value.entries()) {
    const parsed = parseContentPart(part, `${location}[${index}]`, mode)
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
  mode: ContentMode,
): { value: GatewayContentPart, error?: Response } {
  if (!isObject(value) || typeof value.type !== 'string') {
    return {
      value: { type: 'text', text: '', raw: value },
      error: openAIError(`${location} must be an object with a type`, 400),
    }
  }

  if (value.type === 'text') {
    return parseTextPart(value, location)
  }

  if (mode === 'text_only') {
    return {
      value: { type: 'text', text: '', raw: value },
      error: openAIError(`${location}.type must be "text" for this message role`, 400),
    }
  }

  if (value.type === 'refusal' && mode === 'assistant_parts') {
    if (typeof value.refusal !== 'string') {
      return {
        value: { type: 'refusal', refusal: '', raw: value },
        error: openAIError(`${location}.refusal must be a string`, 400),
      }
    }

    return {
      value: {
        type: 'refusal',
        refusal: value.refusal,
        raw: value,
      },
    }
  }

  if (mode !== 'user_parts') {
    return {
      value: { type: 'text', text: '', raw: value },
      error: openAIError(`${location}.type is unsupported for this message role`, 400),
    }
  }

  if (value.type === 'image_url') {
    return parseImagePart(value, location)
  }

  if (value.type === 'input_audio') {
    return parseAudioPart(value, location)
  }

  if (value.type === 'file') {
    return parseFilePart(value, location)
  }

  return {
    value: { type: 'text', text: '', raw: value },
    error: openAIError(`${location}.type is unsupported`, 400),
  }
}

function parseTextPart(value: Record<string, unknown>, location: string): { value: GatewayContentPart, error?: Response } {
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

function parseImagePart(value: Record<string, unknown>, location: string): { value: GatewayContentPart, error?: Response } {
  const imageUrl = value.image_url
  if (!isObject(imageUrl) || typeof imageUrl.url !== 'string') {
    return {
      value: { type: 'image', image: {}, raw: value },
      error: openAIError(`${location}.image_url.url must be a string`, 400),
    }
  }

  if (imageUrl.detail !== undefined && imageUrl.detail !== 'auto' && imageUrl.detail !== 'low' && imageUrl.detail !== 'high') {
    return {
      value: { type: 'image', image: {}, raw: value },
      error: openAIError(`${location}.image_url.detail must be "auto", "low", or "high"`, 400),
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

function parseAudioPart(value: Record<string, unknown>, location: string): { value: GatewayContentPart, error?: Response } {
  if (!isObject(value.input_audio)) {
    return {
      value: { type: 'audio', audio: {}, raw: value },
      error: openAIError(`${location}.input_audio must be an object`, 400),
    }
  }

  const inputAudio = value.input_audio
  if (typeof inputAudio.data !== 'string') {
    return {
      value: { type: 'audio', audio: {}, raw: value },
      error: openAIError(`${location}.input_audio.data must be a string`, 400),
    }
  }

  if (inputAudio.format !== 'wav' && inputAudio.format !== 'mp3') {
    return {
      value: { type: 'audio', audio: {}, raw: value },
      error: openAIError(`${location}.input_audio.format must be "wav" or "mp3"`, 400),
    }
  }

  return {
    value: {
      type: 'audio',
      audio: {
        data: inputAudio.data,
        format: inputAudio.format,
      },
      raw: value,
    },
  }
}

function parseFilePart(value: Record<string, unknown>, location: string): { value: GatewayContentPart, error?: Response } {
  if (!isObject(value.file)) {
    return {
      value: { type: 'file', file: {}, raw: value },
      error: openAIError(`${location}.file must be an object`, 400),
    }
  }

  const file = value.file
  const data = typeof file.file_data === 'string' ? file.file_data : undefined
  const id = typeof file.file_id === 'string' ? file.file_id : undefined
  const filename = typeof file.filename === 'string' ? file.filename : undefined
  if (!data && !id) {
    return {
      value: { type: 'file', file: {}, raw: value },
      error: openAIError(`${location}.file.file_data or file_id must be provided`, 400),
    }
  }

  return {
    value: {
      type: 'file',
      file: {
        data,
        id,
        filename,
      },
      raw: value,
    },
  }
}

function parseToolCalls(value: unknown, location: string): { value: GatewayToolCall[], error?: Response } {
  if (value === undefined) {
    return { value: [] }
  }

  if (!Array.isArray(value)) {
    return { value: [], error: openAIError(`${location} must be an array`, 400) }
  }

  const toolCalls: GatewayToolCall[] = []
  for (const [index, toolCall] of value.entries()) {
    const parsed = parseToolCall(toolCall, `${location}[${index}]`)
    if (parsed.error) {
      return { value: [], error: parsed.error }
    }
    toolCalls.push(parsed.value)
  }

  return { value: toolCalls }
}

function parseToolCall(value: unknown, location: string): { value: GatewayToolCall, error?: Response } {
  if (!isObject(value)) {
    return {
      value: emptyToolCall(),
      error: openAIError(`${location} must be an object`, 400),
    }
  }

  if (value.type !== 'function') {
    return {
      value: emptyToolCall(),
      error: openAIError(`${location}.type must be "function"; custom tool calls are not supported`, 400, 'invalid_request_error', `${location}.type`, 'unsupported_request'),
    }
  }

  if (typeof value.id !== 'string' || value.id.length === 0) {
    return {
      value: emptyToolCall(),
      error: openAIError(`${location}.id is required`, 400),
    }
  }

  if (!isObject(value.function)) {
    return {
      value: emptyToolCall(),
      error: openAIError(`${location}.function must be an object`, 400),
    }
  }

  const fn = value.function
  if (typeof fn.name !== 'string' || !functionNamePattern.test(fn.name)) {
    return {
      value: emptyToolCall(),
      error: openAIError(`${location}.function.name is invalid`, 400),
    }
  }

  if (typeof fn.arguments !== 'string') {
    return {
      value: emptyToolCall(),
      error: openAIError(`${location}.function.arguments must be a string`, 400),
    }
  }

  return {
    value: {
      id: value.id,
      type: 'function',
      function: {
        name: fn.name,
        arguments: fn.arguments,
      },
    },
  }
}

function parseLegacyFunctionCall(value: unknown, location: string): { value?: GatewayToolCall, error?: Response } {
  if (value === undefined || value === null) {
    return {}
  }

  if (!isObject(value)) {
    return { error: openAIError(`${location} must be an object`, 400) }
  }

  if (typeof value.name !== 'string' || !functionNamePattern.test(value.name)) {
    return { error: openAIError(`${location}.name is invalid`, 400) }
  }

  if (typeof value.arguments !== 'string') {
    return { error: openAIError(`${location}.arguments must be a string`, 400) }
  }

  return {
    value: {
      type: 'function',
      function: {
        name: value.name,
        arguments: value.arguments,
      },
    },
  }
}

function parseOptionalName(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function emptyMessage(raw: unknown): GatewayChatRequest['messages'][number] {
  return {
    role: 'user',
    raw,
  }
}

function emptyToolCall(): GatewayToolCall {
  return {
    type: 'function',
    function: {
      name: '',
      arguments: '{}',
    },
  }
}

function isMessageRole(value: unknown): value is GatewayChatRequest['messages'][number]['role'] {
  return value === 'system'
    || value === 'developer'
    || value === 'user'
    || value === 'assistant'
    || value === 'tool'
    || value === 'function'
}
