import type {
  GatewayChatRequest,
  GatewayContentPart,
  GatewayToolCall,
} from '../../types'
import { openAIError } from './errors'
import { isObject } from './utils'

export function parseMessage(message: unknown, index: number): { value: GatewayChatRequest['messages'][number], error?: Response } {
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

function isMessageRole(value: unknown): value is GatewayChatRequest['messages'][number]['role'] {
  return value === 'system'
    || value === 'developer'
    || value === 'user'
    || value === 'assistant'
    || value === 'tool'
}
