import type {
  ChatHistoryItem,
  ChatModelFunctionCall,
  LlamaChatSession,
} from 'node-llama-cpp'
import type {
  GatewayChatRequest,
  GatewayToolCall,
} from '../../types'
import { GatewayError } from '../../types'
import { isObject } from './utils'

interface SessionPromptInput {
  history: ChatHistoryItem[]
  prompt: string
}

export function prepareSessionPrompt(
  session: LlamaChatSession,
  request: GatewayChatRequest,
  options: {
    formatPrompt?: (request: GatewayChatRequest) => string
    resetHistoryPerRequest: boolean
  },
): string {
  if (!options.resetHistoryPerRequest || options.formatPrompt) {
    return (options.formatPrompt ?? formatOpenAIChatPrompt)(request)
  }

  const baseHistory = session.getChatHistory()
  const input = createSessionPromptInput(request)
  session.setChatHistory([...baseHistory, ...input.history])
  return input.prompt
}

export function assertTextOnlyRequest(request: GatewayChatRequest): void {
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) {
      continue
    }

    const unsupportedPart = message.content.find((part) => part.type !== 'text' && part.type !== 'refusal')
    if (unsupportedPart) {
      throw new GatewayError(
        `The node-llama-cpp adapter does not support ${unsupportedPart.type} input`,
        { status: 400, code: 'unsupported_request' },
      )
    }
  }
}

function createSessionPromptInput(request: GatewayChatRequest): SessionPromptInput {
  const lastMessage = request.messages.at(-1)
  const useLastUserMessageAsPrompt = lastMessage?.role === 'user'
  const historyMessages = useLastUserMessageAsPrompt ? request.messages.slice(0, -1) : request.messages
  const prompt = useLastUserMessageAsPrompt
    ? formatGenerationPrompt(request, formatMessageContent(lastMessage.content))
    : formatGenerationPrompt(request, '')

  return {
    history: mapMessagesToChatHistory(historyMessages),
    prompt,
  }
}

function mapMessagesToChatHistory(messages: readonly GatewayChatRequest['messages'][number][]): ChatHistoryItem[] {
  const history: ChatHistoryItem[] = []
  const consumedToolMessageIndexes = new Set<number>()

  for (const [index, message] of messages.entries()) {
    if (message.role === 'system' || message.role === 'developer') {
      history.push({
        type: 'system',
        text: formatMessageContent(message.content),
      })
      continue
    }

    if (message.role === 'user') {
      history.push({
        type: 'user',
        text: formatMessageContent(message.content),
      })
      continue
    }

    if (message.role === 'assistant') {
      const response = mapAssistantResponse(messages, index, consumedToolMessageIndexes)
      history.push({
        type: 'model',
        response: response.length > 0 ? response : [''],
      })
      continue
    }

    if (message.role === 'tool' && !consumedToolMessageIndexes.has(index)) {
      history.push({
        type: 'user',
        text: formatUnpairedToolMessage(message),
      })
      continue
    }

    if (message.role === 'function') {
      history.push({
        type: 'user',
        text: formatFunctionMessage(message),
      })
    }
  }

  return history
}

function mapAssistantResponse(
  messages: readonly GatewayChatRequest['messages'][number][],
  assistantIndex: number,
  consumedToolMessageIndexes: Set<number>,
): Array<string | ChatModelFunctionCall> {
  const message = messages[assistantIndex]
  const response: Array<string | ChatModelFunctionCall> = []
  const text = formatMessageContent(message.content)

  if (text.length > 0) {
    response.push(text)
  }

  for (const [toolCallIndex, toolCall] of (message.toolCalls ?? []).entries()) {
    const toolResult = findToolResult(messages, assistantIndex + 1, toolCall, toolCallIndex, consumedToolMessageIndexes)

    response.push({
      type: 'functionCall',
      name: toolCall.function.name,
      params: parseToolSerializedValue(toolCall.function.arguments),
      result: parseToolSerializedValue(toolResult?.message.content),
      ...(toolCallIndex === 0 ? { startsNewChunk: true } : {}),
    })
  }

  return response
}

function findToolResult(
  messages: readonly GatewayChatRequest['messages'][number][],
  startIndex: number,
  toolCall: GatewayToolCall,
  toolCallIndex: number,
  consumedToolMessageIndexes: Set<number>,
): { index: number, message: GatewayChatRequest['messages'][number] } | undefined {
  let matchedToolMessageIndex = 0

  for (let index = startIndex; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'user' || message.role === 'assistant' || message.role === 'system' || message.role === 'developer') {
      break
    }

    if (message.role !== 'tool' || consumedToolMessageIndexes.has(index)) {
      continue
    }

    const matchesById = toolCall.id !== undefined && message.toolCallId === toolCall.id
    const matchesByOrder = toolCall.id === undefined && matchedToolMessageIndex === toolCallIndex
    if (matchesById || matchesByOrder) {
      consumedToolMessageIndexes.add(index)
      return { index, message }
    }

    matchedToolMessageIndex += 1
  }

  return undefined
}

function formatGenerationPrompt(request: GatewayChatRequest, text: string): string {
  return [
    formatToolChoiceInstruction(request),
    text,
  ].filter((part) => part.length > 0).join('\n\n')
}

function formatOpenAIChatPrompt(request: GatewayChatRequest): string {
  const transcript = request.messages
    .map(formatMessage)
    .filter((message) => message.length > 0)
    .join('\n\n')

  return [
    'Use the following OpenAI-compatible chat transcript as context. Respond to the latest user request.',
    formatToolChoiceInstruction(request),
    '',
    transcript,
  ].filter((part) => part.length > 0).join('\n')
}

function formatToolChoiceInstruction(request: GatewayChatRequest): string {
  if (request.toolChoice === 'required') {
    return 'The caller requires a function call when a suitable function is available.'
  }

  if (typeof request.toolChoice === 'object') {
    return `The caller requires the function named "${request.toolChoice.function.name}" when a function call is needed.`
  }

  return ''
}

function parseToolSerializedValue(value: unknown): unknown {
  const text = formatMessageContent(value)
  if (text.length === 0) {
    return undefined
  }

  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function formatMessage(message: GatewayChatRequest['messages'][number]): string {
  const content = formatMessageContent(message.content)
  const parts = [`${message.role.toUpperCase()}: ${content}`]

  if (message.toolCallId) {
    parts.push(`tool_call_id: ${message.toolCallId}`)
  }

  if (message.toolCalls?.length) {
    parts.push(`tool_calls: ${JSON.stringify(message.toolCalls)}`)
  }

  return parts.join('\n')
}

function formatUnpairedToolMessage(message: GatewayChatRequest['messages'][number]): string {
  const label = message.toolCallId ? `Tool result for ${message.toolCallId}` : 'Tool result'
  return `${label}: ${formatMessageContent(message.content)}`
}

function formatFunctionMessage(message: GatewayChatRequest['messages'][number]): string {
  const label = message.name ? `Function result for ${message.name}` : 'Function result'
  return `${label}: ${formatMessageContent(message.content)}`
}

function formatMessageContent(content: unknown): string {
  if (content === undefined || content === null) {
    return ''
  }

  if (typeof content === 'string') {
    return content
  }

  if (Array.isArray(content)) {
    return content.map(formatContentPart).join('\n')
  }

  return JSON.stringify(content)
}

function formatContentPart(part: unknown): string {
  if (!isObject(part)) {
    return String(part)
  }

  if (typeof part.text === 'string') {
    return part.text
  }

  if (typeof part.refusal === 'string') {
    return part.refusal
  }

  return JSON.stringify(part)
}
