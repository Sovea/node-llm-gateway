import type {
  GatewayChatRequest,
  JsonObject,
} from '../../types'
import { openAIError } from './errors'
import { parseMessage } from './messages'
import { parseResponseFormat } from './response-format'
import { parseToolChoice, parseTools } from './tools'
import { isObject } from './utils'

interface ParseResult {
  request?: GatewayChatRequest
  error?: Response
}

export async function parseChatCompletionRequest(request: Request): Promise<ParseResult> {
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

function getMaxTokens(body: JsonObject): number | undefined {
  if (typeof body.max_completion_tokens === 'number') {
    return body.max_completion_tokens
  }

  if (typeof body.max_tokens === 'number') {
    return body.max_tokens
  }

  return undefined
}
