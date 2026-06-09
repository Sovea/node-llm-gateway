import type {
  ChatHistoryItem,
  ChatModelFunctionCall,
  ChatSessionModelFunctions,
  GbnfJsonSchema,
  LLamaChatPromptOptions,
  LlamaChatResponseFunctionCallParamsChunk,
  LlamaChatSession,
  LlamaJsonSchemaGrammar,
} from 'node-llama-cpp'
import type {
  GatewayChatRequest,
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayFunctionTool,
  GatewayModel,
  GatewayToolCall,
  JsonObject,
} from '../types'
import { GatewayError } from '../types'

export interface NodeLlamaCppModelOptions {
  session: LlamaChatSession
  resetHistoryPerRequest?: boolean
  documentFunctionParams?: boolean
  formatPrompt?: (request: GatewayChatRequest) => string
}

interface CompletionCallbacks {
  onTextChunk?: (text: string) => void
  onToolCallParamsChunk?: (chunk: LlamaChatResponseFunctionCallParamsChunk, id: string) => void
}

interface CompletionState {
  toolCalls: GatewayToolCall[]
  streamedToolCallIds: Map<number, string>
  nextCompletedToolCallIndex: number
}

interface SessionPromptInput {
  history: ChatHistoryItem[]
  prompt: string
}

type PromptOptions = NonNullable<Parameters<LlamaChatSession['promptWithMeta']>[1]>

const defaultResetHistoryPerRequest = true
const defaultDocumentFunctionParams = true

export function createNodeLlamaCppModel(options: NodeLlamaCppModelOptions): GatewayModel {
  const resetHistoryPerRequest = options.resetHistoryPerRequest ?? defaultResetHistoryPerRequest
  const documentFunctionParams = options.documentFunctionParams ?? defaultDocumentFunctionParams

  async function complete(request: GatewayChatRequest, callbacks: CompletionCallbacks = {}): Promise<GatewayChatResult> {
    if (resetHistoryPerRequest) {
      options.session.resetChatHistory()
    }

    assertTextOnlyRequest(request)

    const state: CompletionState = {
      toolCalls: [],
      streamedToolCallIds: new Map(),
      nextCompletedToolCallIndex: 0,
    }

    const prompt = prepareSessionPrompt(options.session, request, {
      formatPrompt: options.formatPrompt,
      resetHistoryPerRequest,
    })
    const grammar = await createResponseGrammar(options.session, request)
    const callableTools = selectCallableTools(request)
    const functions = createFunctions(callableTools, state)

    if (grammar && functions) {
      throw new GatewayError(
        'The node-llama-cpp adapter cannot apply Structured Outputs grammar and tool calling in the same generation',
        { status: 400, code: 'unsupported_request' },
      )
    }

    const basePromptOptions = createBasePromptOptions(request, callbacks)

    try {
      const result = await options.session.promptWithMeta(prompt, {
        ...basePromptOptions,
        ...(grammar ? { grammar } : {}),
        ...(functions
          ? {
              functions,
              documentFunctionParams,
              maxParallelFunctionCalls: request.parallelToolCalls ? callableTools.length : 1,
              onFunctionCallParamsChunk(chunk) {
                const id = getStreamedToolCallId(state, chunk.callIndex)
                callbacks.onToolCallParamsChunk?.(chunk, id)
              },
            }
          : {}),
      } as PromptOptions)

      if (grammar) {
        grammar.parse(result.responseText)
      }

      const responseToolCalls = extractToolCallsFromResponse(result.response)
      const toolCalls = state.toolCalls.length > 0 ? state.toolCalls : responseToolCalls
      return {
        content: toolCalls.length > 0 ? null : result.responseText,
        finishReason: normalizeStopReason(result.stopReason, toolCalls),
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      }
    } catch (error) {
      if (isToolCallInterception(error) && state.toolCalls.length > 0) {
        return {
          content: null,
          finishReason: 'tool_calls',
          toolCalls: state.toolCalls,
        }
      }

      throw error
    }
  }

  return {
    completeChat(request) {
      return complete(request)
    },
    streamChat(request) {
      return streamCompletion(request, complete)
    },
  }
}

function prepareSessionPrompt(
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

function createBasePromptOptions(
  request: GatewayChatRequest,
  callbacks: CompletionCallbacks,
): LLamaChatPromptOptions<undefined> {
  return {
    signal: request.signal,
    stopOnAbortSignal: true,
    ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(callbacks.onTextChunk ? { onTextChunk: callbacks.onTextChunk } : {}),
  }
}

async function createResponseGrammar(
  session: LlamaChatSession,
  request: GatewayChatRequest,
): Promise<LlamaJsonSchemaGrammar<GbnfJsonSchema> | undefined> {
  if (request.responseFormat.type !== 'json_schema') {
    return undefined
  }

  const schema = request.responseFormat.jsonSchema.schema as Readonly<GbnfJsonSchema> & GbnfJsonSchema
  return session.model.llama.createGrammarForJsonSchema<GbnfJsonSchema>(schema)
}

function createFunctions(
  tools: GatewayFunctionTool[],
  state: CompletionState,
): ChatSessionModelFunctions | undefined {
  if (tools.length === 0) {
    return undefined
  }

  return Object.fromEntries(tools.map((tool) => [
    tool.function.name,
    {
      description: tool.function.description,
      params: (tool.function.parameters ?? {
        type: 'object',
        additionalProperties: false,
        properties: {},
      }) as GbnfJsonSchema,
      handler(params: unknown) {
        const index = state.nextCompletedToolCallIndex
        state.nextCompletedToolCallIndex += 1
        state.toolCalls.push({
          id: getStreamedToolCallId(state, index),
          type: 'function',
          function: {
            name: tool.function.name,
            arguments: stringifyToolArguments(params),
          },
        })

        throw new ToolCallInterception()
      },
    },
  ]))
}

function selectCallableTools(request: GatewayChatRequest): GatewayFunctionTool[] {
  if (request.toolChoice === 'none') {
    return []
  }

  const toolChoice = request.toolChoice
  if (typeof toolChoice === 'object') {
    const tool = request.tools.find((candidate) => candidate.function.name === toolChoice.function.name)
    if (!tool) {
      throw new GatewayError(`tool_choice references unknown tool: ${toolChoice.function.name}`, {
        status: 400,
        code: 'invalid_request_error',
      })
    }

    return [tool]
  }

  return request.tools
}

function stringifyToolArguments(params: unknown): string {
  if (params === undefined || params === null) {
    return '{}'
  }

  return JSON.stringify(params)
}

async function* streamCompletion(
  request: GatewayChatRequest,
  complete: (request: GatewayChatRequest, callbacks?: CompletionCallbacks) => Promise<GatewayChatResult>,
): AsyncIterable<GatewayChatStreamEvent> {
  const queue = new AsyncQueue<GatewayChatStreamEvent>()
  let emittedContentDelta = false
  let emittedToolCallDelta = false

  void complete(request, {
    onTextChunk(text) {
      emittedContentDelta = true
      queue.enqueue({ type: 'content_delta', delta: text })
    },
    onToolCallParamsChunk(chunk, id) {
      emittedToolCallDelta = true
      queue.enqueue({
        type: 'tool_call_delta',
        index: chunk.callIndex,
        id,
        name: chunk.functionName,
        argumentsDelta: chunk.paramsChunk,
      })
    },
  }).then((result) => {
    if (!emittedContentDelta && result.content) {
      queue.enqueue({ type: 'content_delta', delta: result.content })
    }

    if (!emittedToolCallDelta) {
      for (const [index, toolCall] of (result.toolCalls ?? []).entries()) {
        queue.enqueue({ type: 'tool_call', index, toolCall })
      }
    }

    queue.enqueue({
      type: 'finish',
      finishReason: result.finishReason,
      usage: result.usage,
    })
    queue.close()
  }, (error: unknown) => {
    queue.fail(error)
  })

  yield* queue
}

function getStreamedToolCallId(state: CompletionState, index: number): string {
  const existing = state.streamedToolCallIds.get(index)
  if (existing) {
    return existing
  }

  const id = createId('call')
  state.streamedToolCallIds.set(index, id)
  return id
}

function extractToolCallsFromResponse(response: readonly unknown[]): GatewayToolCall[] {
  return response.flatMap((item) => {
    if (!isNodeFunctionCall(item)) {
      return []
    }

    return {
      id: createId('call'),
      type: 'function' as const,
      function: {
        name: item.name,
        arguments: stringifyToolArguments(item.params),
      },
    }
  })
}

function normalizeStopReason(
  stopReason: string,
  toolCalls: readonly GatewayToolCall[],
): GatewayChatResult['finishReason'] {
  if (toolCalls.length > 0 || stopReason === 'functionCalls') {
    return 'tool_calls'
  }

  if (stopReason === 'maxTokens') {
    return 'length'
  }

  return 'stop'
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

  return JSON.stringify(part)
}

function assertTextOnlyRequest(request: GatewayChatRequest): void {
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) {
      continue
    }

    const unsupportedPart = message.content.find((part) => part.type !== 'text')
    if (unsupportedPart) {
      throw new GatewayError(
        `The node-llama-cpp adapter does not support ${unsupportedPart.type} input`,
        { status: 400, code: 'unsupported_request' },
      )
    }
  }
}

function isNodeFunctionCall(item: unknown): item is { type: 'functionCall', name: string, params: unknown } {
  return isObject(item) && item.type === 'functionCall' && typeof item.name === 'string'
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`
}

class ToolCallInterception extends Error {
  constructor() {
    super('Tool call intercepted')
    this.name = 'ToolCallInterception'
  }
}

function isToolCallInterception(error: unknown): error is ToolCallInterception {
  return error instanceof ToolCallInterception
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = []
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void
    reject: (error: unknown) => void
  }> = []
  private closed = false
  private error: unknown

  enqueue(value: T): void {
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter.resolve({ done: false, value })
      return
    }

    this.values.push(value)
  }

  close(): void {
    this.closed = true
    this.flush()
  }

  fail(error: unknown): void {
    this.error = error
    this.closed = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(error)
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      const next = await this.next()
      if (next.done) {
        return
      }

      yield next.value
    }
  }

  private next(): Promise<IteratorResult<T>> {
    if (this.values.length > 0) {
      return Promise.resolve({ done: false, value: this.values.shift() as T })
    }

    if (this.error) {
      return Promise.reject(this.error)
    }

    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined })
    }

    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }

  private flush(): void {
    while (this.waiters.length > 0 && this.values.length > 0) {
      const waiter = this.waiters.shift()
      waiter?.resolve({ done: false, value: this.values.shift() as T })
    }

    if (this.values.length > 0) {
      return
    }

    while (this.waiters.length > 0) {
      this.waiters.shift()?.resolve({ done: true, value: undefined })
    }
  }
}
