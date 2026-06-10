import { beforeEach, expect, test, vi } from 'vitest'
import type {
  GatewayChatRequest,
  GatewayModel,
  ModelRegistry,
} from '../src'

const nodeLlamaCppMocks = vi.hoisted(() => ({
  activeGenerations: 0,
  contextDisposers: [] as Array<() => unknown>,
  getLlama: vi.fn(),
  loadModel: vi.fn(),
  maxActiveGenerations: 0,
  modelDisposers: [] as Array<() => unknown>,
  promptDelayMs: 0,
  resolveModelFile: vi.fn(),
  sequenceDisposers: [] as Array<() => unknown>,
  sessions: [] as unknown[],
}))

const processMocks = vi.hoisted(() => {
  class FakeEmitter {
    private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>()

    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler])
      return this
    }

    once(event: string, handler: (...args: unknown[]) => void) {
      const onceHandler = (...args: unknown[]) => {
        this.off(event, onceHandler)
        handler(...args)
      }
      return this.on(event, onceHandler)
    }

    off(event: string, handler: (...args: unknown[]) => void) {
      const handlers = this.handlers.get(event) ?? []
      this.handlers.set(event, handlers.filter((candidate) => candidate !== handler))
      return this
    }

    emit(event: string, ...args: unknown[]) {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(...args)
      }
    }
  }

  let nextPid = 10_000

  function createProcess(options: { exitOnKill?: boolean } = {}) {
    const emitter = new FakeEmitter()
    let resolvePromise!: (value: unknown) => void
    let rejectPromise!: (error: unknown) => void
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    }) as Promise<unknown> & Record<string, unknown>
    const processObject = promise as Promise<unknown> & {
      stdout: FakeEmitter
      stderr: FakeEmitter
      pid: number
      killed: boolean
      kill: ReturnType<typeof vi.fn>
      on: FakeEmitter['on']
      once: FakeEmitter['once']
      off: FakeEmitter['off']
      emit: (event: string, ...args: unknown[]) => void
    }

    processObject.stdout = new FakeEmitter()
    processObject.stderr = new FakeEmitter()
    processObject.pid = nextPid++
    processObject.killed = false
    processObject.kill = vi.fn(function kill(this: { killed: boolean }) {
      this.killed = true
      if (options.exitOnKill !== false) {
        processObject.emit('exit', 0, null)
      }
      return true
    })
    processObject.on = emitter.on.bind(emitter)
    processObject.once = emitter.once.bind(emitter)
    processObject.off = emitter.off.bind(emitter)
    processObject.emit = (event, ...args) => {
      emitter.emit(event, ...args)
      if (event === 'exit') {
        resolvePromise({ exitCode: args[0], signal: args[1], failed: args[0] !== 0 })
      }
      if (event === 'error') {
        rejectPromise(args[0])
      }
    }

    return processObject
  }

  return {
    createProcess,
    execa: vi.fn(),
    treeKill: vi.fn((_pid: number, _signal: string | number, callback?: (error?: Error) => void) => {
      callback?.()
    }),
  }
})

vi.mock('execa', () => ({
  execa: processMocks.execa,
}))

vi.mock('tree-kill', () => ({
  default: processMocks.treeKill,
}))

vi.mock('node-llama-cpp', () => {
  class LlamaChatSession {
    readonly model = {
      llama: {
        async createGrammarForJsonSchema() {
          throw new Error('grammar should not be created')
        },
      },
    }

    constructor(readonly options: { contextSequence: { modelPath: string } }) {
      nodeLlamaCppMocks.sessions.push(this)
    }

    resetChatHistory() {}

    getChatHistory() {
      return []
    }

    setChatHistory() {}

    async promptWithMeta() {
      nodeLlamaCppMocks.activeGenerations += 1
      nodeLlamaCppMocks.maxActiveGenerations = Math.max(
        nodeLlamaCppMocks.maxActiveGenerations,
        nodeLlamaCppMocks.activeGenerations,
      )

      try {
        if (nodeLlamaCppMocks.promptDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, nodeLlamaCppMocks.promptDelayMs))
        }

        const responseText = `response from ${this.options.contextSequence.modelPath}`
        return {
          response: [responseText],
          responseText,
          stopReason: 'eogToken',
          remainingGenerationAfterStop: undefined,
        }
      } finally {
        nodeLlamaCppMocks.activeGenerations -= 1
      }
    }
  }

  return {
    getLlama: nodeLlamaCppMocks.getLlama,
    LlamaChatSession,
    resolveModelFile: nodeLlamaCppMocks.resolveModelFile,
  }
})

const {
  createGateway,
  createGatewayApp,
  createModelRegistry,
  createNodeLlamaCppModel,
  GatewayError,
  llamaCppArtifacts,
  llamaCppServerModel,
  nodeLlamaCppModel,
  resolveLlamaCppArtifacts,
  serveGateway,
} = await import('../src')

beforeEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  processMocks.execa.mockReset()
  processMocks.treeKill.mockReset()
  processMocks.treeKill.mockImplementation((_pid: number, _signal: string | number, callback?: (error?: Error) => void) => {
    callback?.()
  })
  nodeLlamaCppMocks.activeGenerations = 0
  nodeLlamaCppMocks.contextDisposers = []
  nodeLlamaCppMocks.maxActiveGenerations = 0
  nodeLlamaCppMocks.modelDisposers = []
  nodeLlamaCppMocks.promptDelayMs = 0
  nodeLlamaCppMocks.sequenceDisposers = []
  nodeLlamaCppMocks.sessions = []
  nodeLlamaCppMocks.resolveModelFile.mockReset()
  nodeLlamaCppMocks.resolveModelFile.mockImplementation(async (source: string, options: { directory?: string } = {}) => {
    return `${options.directory ?? 'cache'}/${source}`
  })
  nodeLlamaCppMocks.loadModel.mockReset()
  nodeLlamaCppMocks.loadModel.mockImplementation(async ({ modelPath }: { modelPath: string }) => {
    const modelDispose = vi.fn()
    const contextDispose = vi.fn()
    const sequenceDispose = vi.fn()

    nodeLlamaCppMocks.modelDisposers.push(modelDispose)
    nodeLlamaCppMocks.contextDisposers.push(contextDispose)
    nodeLlamaCppMocks.sequenceDisposers.push(sequenceDispose)

    return {
      dispose: modelDispose,
      async createContext() {
        return {
          dispose: contextDispose,
          getSequence() {
            return {
              dispose: sequenceDispose,
              modelPath,
            }
          },
        }
      },
    }
  })
  nodeLlamaCppMocks.getLlama.mockReset()
  nodeLlamaCppMocks.getLlama.mockResolvedValue({
    loadModel: nodeLlamaCppMocks.loadModel,
  })
})

test('returns a non-streaming OpenAI-compatible chat completion', async () => {
  const seenRequests: GatewayChatRequest[] = []
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': {
        async completeChat(request) {
          seenRequests.push(request)
          return {
            content: 'Hello from local model',
            finishReason: 'stop',
            usage: {
              promptTokens: 3,
              completionTokens: 4,
              totalTokens: 7,
            },
          }
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local-llama',
    messages: [{ role: 'user', content: 'Say hello' }],
    max_tokens: 32,
  }))

  expect(response.status).toBe(200)
  const body = await response.json()

  expect(seenRequests[0]?.model).toBe('local-llama')
  expect(seenRequests[0]?.maxTokens).toBe(32)
  expect(body.object).toBe('chat.completion')
  expect(body.choices[0].message).toMatchObject({
    role: 'assistant',
    content: 'Hello from local model',
    refusal: null,
    annotations: [],
  })
  expect(body.choices[0].logprobs).toBeNull()
  expect(body.choices[0].finish_reason).toBe('stop')
  expect(body.usage).toEqual({
    prompt_tokens: 3,
    completion_tokens: 4,
    total_tokens: 7,
  })
})

test('passes supported OpenAI sampling options to the model request', async () => {
  let seenRequest: GatewayChatRequest | undefined
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': {
        async completeChat(request) {
          seenRequest = request
          return { content: 'ok' }
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local-llama',
    messages: [{ role: 'user', content: 'Say hello' }],
    temperature: 0.7,
    top_p: 0.9,
    stop: ['END'],
    presence_penalty: 0.2,
    frequency_penalty: 0.3,
    seed: 123,
  }))

  expect(response.status).toBe(200)
  expect(seenRequest).toMatchObject({
    temperature: 0.7,
    topP: 0.9,
    stop: ['END'],
    presencePenalty: 0.2,
    frequencyPenalty: 0.3,
    seed: 123,
  })
})

test('passes Structured Outputs response_format to the model', async () => {
  let seenRequest: GatewayChatRequest | undefined
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': {
        async completeChat(request) {
          seenRequest = request
          return {
            content: '{"answer":"yes"}',
            finishReason: 'stop',
          }
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local-llama',
    messages: [{ role: 'user', content: 'Return JSON' }],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'answer_schema',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            answer: { type: 'string' },
          },
          required: ['answer'],
        },
      },
    },
  }))

  expect(response.status).toBe(200)
  expect(seenRequest?.responseFormat).toMatchObject({
    type: 'json_schema',
    jsonSchema: {
      name: 'answer_schema',
      strict: true,
    },
  })
})

test('passes JSON object response_format to the model', async () => {
  let seenRequest: GatewayChatRequest | undefined
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': {
        async completeChat(request) {
          seenRequest = request
          return {
            content: '{"answer":"yes"}',
            finishReason: 'stop',
          }
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local-llama',
    messages: [{ role: 'user', content: 'Return JSON' }],
    response_format: { type: 'json_object' },
  }))

  expect(response.status).toBe(200)
  expect(seenRequest?.responseFormat).toMatchObject({
    type: 'json_object',
  })
})

test('rejects unsupported strict Structured Outputs schemas before model invocation', async () => {
  const promptWithMeta = vi.fn()
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': createNodeLlamaCppModel({
        session: {
          resetChatHistory() {},
          getChatHistory() {
            return []
          },
          setChatHistory() {},
          promptWithMeta,
          model: {
            llama: {
              async createGrammarForJsonSchema() {
                throw new Error('grammar should not be created')
              },
            },
          },
        } as never,
      }),
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local-llama',
    messages: [{ role: 'user', content: 'Return JSON' }],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'bad_schema',
        strict: true,
        schema: {
          type: 'object',
          properties: {
            answer: { type: 'string' },
          },
          required: ['answer'],
        },
      },
    },
  }))

  expect(response.status).toBe(400)
  expect(promptWithMeta).not.toHaveBeenCalled()
  const body = await response.json()
  expect(body.error.message).toContain('additionalProperties must be false')
})

test('maps model GatewayError to OpenAI-compatible error responses', async () => {
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': {
        async completeChat() {
          throw new GatewayError('Unsupported request shape', {
            status: 400,
            code: 'unsupported_request',
          })
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local-llama',
    messages: [{ role: 'user', content: 'hello' }],
  }))

  expect(response.status).toBe(400)
  const body = await response.json()
  expect(body.error).toMatchObject({
    message: 'Unsupported request shape',
    type: 'invalid_request_error',
    code: 'unsupported_request',
  })
})

test('rejects unsupported OpenAI options instead of silently ignoring them', async () => {
  let invoked = false
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      local: {
        async completeChat() {
          invoked = true
          return { content: 'not called' }
        },
      },
    }),
  })

  const cases = [
    { logprobs: true },
    { top_logprobs: 2 },
    { modalities: ['text', 'audio'] },
    { audio: { format: 'mp3', voice: 'alloy' } },
    { web_search_options: { search_context_size: 'low' } },
    { prediction: { type: 'content', content: 'hello' } },
    { tools: [{ type: 'custom', custom: { name: 'raw' } }] },
    { tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'auto', tools: [] } } },
  ]

  for (const item of cases) {
    const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
      model: 'local',
      messages: [{ role: 'user', content: 'hello' }],
      ...item,
    }))
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error.code).toBe('unsupported_request')
  }

  expect(invoked).toBe(false)
})

test('accepts local no-op OpenAI platform fields', async () => {
  let seenRequest: GatewayChatRequest | undefined
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      local: {
        async completeChat(request) {
          seenRequest = request
          return { content: 'ok' }
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    metadata: { trace: 'abc' },
    store: false,
    user: 'user-1',
    safety_identifier: 'safe-user-1',
    prompt_cache_key: 'prompt-key',
    prompt_cache_retention: '24h',
    service_tier: 'default',
  }))

  expect(response.status).toBe(200)
  expect(seenRequest?.noopOptions).toMatchObject({
    metadata: { trace: 'abc' },
    store: false,
    user: 'user-1',
    safetyIdentifier: 'safe-user-1',
    promptCacheKey: 'prompt-key',
    promptCacheRetention: '24h',
    serviceTier: 'default',
  })
})

test('returns parallel OpenAI-compatible tool calls without executing tools', async () => {
  let seenRequest: GatewayChatRequest | undefined
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': {
        async completeChat(request) {
          seenRequest = request
          return {
            content: null,
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'call_weather',
                type: 'function',
                function: {
                  name: 'get_weather',
                  arguments: '{"city":"Paris"}',
                },
              },
              {
                id: 'call_time',
                type: 'function',
                function: {
                  name: 'get_time',
                  arguments: '{"city":"Paris"}',
                },
              },
            ],
          }
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local-llama',
    messages: [{ role: 'user', content: 'Weather and time in Paris' }],
    parallel_tool_calls: true,
    tools: [
      functionTool('get_weather'),
      functionTool('get_time'),
    ],
    tool_choice: 'auto',
  }))

  expect(response.status).toBe(200)
  expect(seenRequest?.parallelToolCalls).toBe(true)
  expect(seenRequest?.tools.map((tool) => tool.function.name)).toEqual(['get_weather', 'get_time'])

  const body = await response.json()
  expect(body.choices[0].finish_reason).toBe('tool_calls')
  expect(body.choices[0].message.content).toBeNull()
  expect(body.choices[0].message.tool_calls).toHaveLength(2)
  expect(body.choices[0].message.tool_calls[0]).toMatchObject({
    id: 'call_weather',
    type: 'function',
    function: {
      name: 'get_weather',
      arguments: '{"city":"Paris"}',
    },
  })
})

test('streams OpenAI-compatible content and tool call chunks', async () => {
  const model: GatewayModel = {
    async completeChat() {
      throw new Error('streaming path should use streamChat')
    },
    async *streamChat() {
      yield { type: 'content_delta', delta: 'Thinking' }
      yield {
        type: 'tool_call',
        index: 0,
        toolCall: {
          id: 'call_weather',
          type: 'function',
          function: {
            name: 'get_weather',
            arguments: '{"city":"Paris"}',
          },
        },
      }
      yield {
        type: 'tool_call_delta',
        index: 1,
        id: 'call_time',
        name: 'get_time',
        argumentsDelta: '{"city":"Paris"}',
      }
      yield { type: 'finish', finishReason: 'tool_calls' }
    },
  }

  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': model,
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local-llama',
    stream: true,
    messages: [{ role: 'user', content: 'Weather and time in Paris' }],
    tools: [
      functionTool('get_weather'),
      functionTool('get_time'),
    ],
  }))

  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/event-stream')

  const text = await response.text()
  const events = parseSseEvents(text)

  expect(events.at(-1)).toBe('[DONE]')

  const chunks = events.slice(0, -1).map((event) => JSON.parse(event))
  expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant' })
  expect(chunks.some((chunk) => chunk.choices[0].delta.content === 'Thinking')).toBe(true)
  expect(chunks.some((chunk) => chunk.choices[0].delta.tool_calls?.[0]?.id === 'call_weather')).toBe(true)
  expect(chunks.some((chunk) => chunk.choices[0].delta.tool_calls?.[0]?.id === 'call_time')).toBe(true)
  expect(chunks.at(-1).choices[0].finish_reason).toBe('tool_calls')
})

test('streams OpenAI-compatible usage chunks when requested', async () => {
  const model: GatewayModel = {
    async completeChat() {
      throw new Error('streaming path should use streamChat')
    },
    async *streamChat() {
      yield { type: 'content_delta', delta: 'Hello' }
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: {
          promptTokens: 2,
          completionTokens: 1,
          totalTokens: 3,
        },
      }
    },
  }

  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': model,
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local-llama',
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'hello' }],
  }))

  expect(response.status).toBe(200)
  const events = parseSseEvents(await response.text())
  const chunks = events.slice(0, -1).map((event) => JSON.parse(event))
  expect(chunks.slice(0, -1).every((chunk) => chunk.usage === null)).toBe(true)
  expect(chunks.at(-1)).toMatchObject({
    choices: [],
    usage: {
      prompt_tokens: 2,
      completion_tokens: 1,
      total_tokens: 3,
    },
  })
})

test('routes OpenAI requests by registry model id and alias', async () => {
  const seenModels: string[] = []
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      primary: {
        async completeChat(request) {
          seenModels.push(request.model)
          return { content: 'from primary' }
        },
      },
      secondary: {
        async completeChat(request) {
          seenModels.push(request.model)
          return { content: 'from secondary' }
        },
      },
    }, {
      local: 'primary',
    }),
  })

  const primary = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
  }))
  const secondary = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'secondary',
    messages: [{ role: 'user', content: 'hello' }],
  }))

  expect((await primary.json()).choices[0].message.content).toBe('from primary')
  expect((await secondary.json()).choices[0].message.content).toBe('from secondary')
  expect(seenModels).toEqual(['local', 'secondary'])
})

test('returns OpenAI-compatible model_not_found errors before streaming starts', async () => {
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      known: {
        async completeChat() {
          return { content: 'known' }
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'missing',
    stream: true,
    messages: [{ role: 'user', content: 'hello' }],
  }))

  expect(response.status).toBe(400)
  expect(response.headers.get('content-type')).toContain('application/json')
  const body = await response.json()
  expect(body.error).toMatchObject({
    code: 'model_not_found',
    type: 'invalid_request_error',
  })
})

test('parses OpenAI multimodal content parts into gateway content parts', async () => {
  let seenRequest: GatewayChatRequest | undefined
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      vision: {
        async completeChat(request) {
          seenRequest = request
          return { content: 'seen' }
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'vision',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,abc', detail: 'low' } },
          { type: 'input_audio', input_audio: { data: 'audiobytes', format: 'wav' } },
          { type: 'file', file: { file_data: 'filebytes', filename: 'note.txt' } },
        ],
      },
    ],
  }))

  expect(response.status).toBe(200)
  const content = seenRequest?.messages[0]?.content
  expect(Array.isArray(content)).toBe(true)
  expect(content?.[0]).toMatchObject({ type: 'text', text: 'Describe this' })
  expect(content?.[1]).toMatchObject({
    type: 'image',
    image: {
      url: 'data:image/png;base64,abc',
      detail: 'low',
    },
  })
  expect(content?.[2]).toMatchObject({
    type: 'audio',
    audio: {
      data: 'audiobytes',
      format: 'wav',
    },
  })
  expect(content?.[3]).toMatchObject({
    type: 'file',
    file: {
      data: 'filebytes',
      filename: 'note.txt',
    },
  })
})

test('validates OpenAI message roles and content part shapes', async () => {
  let invoked = false
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      local: {
        async completeChat() {
          invoked = true
          return { content: 'not called' }
        },
      },
    }),
  })

  const cases = [
    {
      messages: [{ role: 'system', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }] }],
      message: 'type must be "text"',
    },
    {
      messages: [{ role: 'tool', content: 'tool output' }],
      message: 'tool_call_id is required',
    },
    {
      messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'abc', format: 'flac' } }] }],
      message: 'input_audio.format',
    },
    {
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc', detail: 'medium' } }] }],
      message: 'image_url.detail',
    },
    {
      messages: [{
        role: 'assistant',
        tool_calls: [{ id: 'call_bad', type: 'custom', custom: { name: 'x', input: 'y' } }],
      }],
      message: 'custom tool calls are not supported',
    },
  ]

  for (const item of cases) {
    const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
      model: 'local',
      messages: item.messages,
    }))
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error.message).toContain(item.message)
  }

  expect(invoked).toBe(false)
})

test('accepts deprecated OpenAI function role messages', async () => {
  let seenRequest: GatewayChatRequest | undefined
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      local: {
        async completeChat(request) {
          seenRequest = request
          return { content: 'ok' }
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'local',
    messages: [
      { role: 'user', content: 'call a function' },
      { role: 'function', name: 'get_weather', content: '{"forecast":"sunny"}' },
    ],
  }))

  expect(response.status).toBe(200)
  expect(seenRequest?.messages[1]).toMatchObject({
    role: 'function',
    name: 'get_weather',
    content: '{"forecast":"sunny"}',
  })
})

test('rejects malformed OpenAI multimodal content before model invocation', async () => {
  let invoked = false
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      vision: {
        async completeChat() {
          invoked = true
          return { content: 'not called' }
        },
      },
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'vision',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: {} },
        ],
      },
    ],
  }))

  expect(response.status).toBe(400)
  expect(invoked).toBe(false)
  const body = await response.json()
  expect(body.error.message).toContain('image_url.url')
})

test('node-llama-cpp adapter rejects non-text multimodal inputs explicitly', async () => {
  const promptWithMeta = vi.fn()
  const model = createNodeLlamaCppModel({
    session: {
      resetChatHistory() {},
      getChatHistory() {
        return []
      },
      setChatHistory() {},
      promptWithMeta,
      model: {
        llama: {
          async createGrammarForJsonSchema() {
            throw new Error('grammar should not be created')
          },
        },
      },
    } as never,
  })
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({ vision: model }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'vision',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
        ],
      },
    ],
  }))

  expect(response.status).toBe(400)
  expect(promptWithMeta).not.toHaveBeenCalled()
  const body = await response.json()
  expect(body.error).toMatchObject({
    code: 'unsupported_request',
    type: 'invalid_request_error',
  })
})

test('resolves llama.cpp model artifacts through node-llama-cpp with cache defaults', async () => {
  const onProgress = vi.fn()

  const artifacts = await resolveLlamaCppArtifacts(llamaCppArtifacts({
    model: {
      source: 'hf:user/model:Q4_K_M',
      resolve: {
        verify: true,
        download: 'auto',
        parallel: 2,
        tokens: { huggingFace: 'token' },
        onProgress,
      },
    },
  }), {
    cacheDir: './models',
  })

  expect(artifacts).toEqual({
    kind: 'llama.cpp-artifacts',
    model: {
      source: 'hf:user/model:Q4_K_M',
      path: expect.stringMatching(modelArtifactPathPattern('model-q4-k-m', 'hf:user/model:Q4_K_M')),
    },
  })
  expect(nodeLlamaCppMocks.resolveModelFile).toHaveBeenCalledWith('hf:user/model:Q4_K_M', expect.objectContaining({
    cli: false,
    directory: expect.stringMatching(artifactDirectoryPattern('model-q4-k-m')),
    download: 'auto',
    onProgress,
    parallel: 2,
    tokens: { huggingFace: 'token' },
    verify: true,
  }))
})

test('resolves llama.cpp model and mmproj artifacts as a set', async () => {
  const artifacts = await resolveLlamaCppArtifacts(llamaCppArtifacts({
    model: { source: 'vision.gguf' },
    mmproj: {
      source: 'mmproj.gguf',
      resolve: { download: 'auto' },
    },
  }), {
    cacheDir: './models',
  })

  expect(artifacts).toEqual({
    kind: 'llama.cpp-artifacts',
    model: {
      source: 'vision.gguf',
      path: expect.stringMatching(modelArtifactPathPattern('vision-gguf', 'vision.gguf')),
    },
    mmproj: {
      source: 'mmproj.gguf',
      path: expect.stringMatching(modelArtifactPathPattern('mmproj-gguf', 'mmproj.gguf')),
    },
  })
  expect(nodeLlamaCppMocks.resolveModelFile).toHaveBeenNthCalledWith(1, 'vision.gguf', expect.objectContaining({
    directory: expect.stringMatching(artifactDirectoryPattern('vision-gguf')),
  }))
  expect(nodeLlamaCppMocks.resolveModelFile).toHaveBeenNthCalledWith(2, 'mmproj.gguf', expect.objectContaining({
    directory: expect.stringMatching(artifactDirectoryPattern('mmproj-gguf')),
    download: 'auto',
  }))
})

test('uses one cache directory for sources that only differ by query string', async () => {
  await resolveLlamaCppArtifacts(llamaCppArtifacts({
    model: { source: 'https://example.com/shared.gguf?download=true' },
    mmproj: { source: 'https://example.com/shared.gguf?token=secret' },
  }), {
    cacheDir: './models',
  })

  const firstDirectory = nodeLlamaCppMocks.resolveModelFile.mock.calls[0]?.[1]?.directory
  const secondDirectory = nodeLlamaCppMocks.resolveModelFile.mock.calls[1]?.[1]?.directory

  expect(firstDirectory).toEqual(expect.stringMatching(artifactDirectoryPattern('shared-gguf')))
  expect(secondDirectory).toBe(firstDirectory)
})

test('uses artifact cacheId as an explicit cache namespace', async () => {
  await resolveLlamaCppArtifacts(llamaCppArtifacts({
    model: {
      source: 'https://example.com/download?file=model-a.gguf',
      cacheId: 'model-a',
    },
  }), {
    cacheDir: './models',
  })

  expect(nodeLlamaCppMocks.resolveModelFile).toHaveBeenCalledWith(
    'https://example.com/download?file=model-a.gguf',
    expect.objectContaining({
      directory: expect.stringMatching(artifactDirectoryPattern('model-a')),
    }),
  )
})

test('normalizes explicit Hugging Face file artifacts before resolving', async () => {
  await resolveLlamaCppArtifacts(llamaCppArtifacts({
    model: {
      source: 'hf:unsloth/gemma-4-E4B-it-GGUF/mmproj-BF16.gguf?download=true',
      resolve: {
        endpoints: { huggingFace: 'https://hf-mirror.example/' },
      },
    },
  }), {
    cacheDir: './models',
  })

  expect(nodeLlamaCppMocks.resolveModelFile).toHaveBeenCalledWith(
    'hf:unsloth/gemma-4-E4B-it-GGUF/mmproj-BF16.gguf',
    expect.objectContaining({
      directory: expect.stringMatching(artifactDirectoryPattern('mmproj-bf16-gguf')),
      endpoints: { huggingFace: 'https://hf-mirror.example/' },
    }),
  )
})

test('normalizes Windows separators in explicit Hugging Face file artifacts', async () => {
  await resolveLlamaCppArtifacts(llamaCppArtifacts({
    model: {
      source: String.raw`hf:unsloth\gemma-4-E4B-it-GGUF\mmproj-BF16.gguf`,
    },
  }), {
    cacheDir: './models',
  })

  expect(nodeLlamaCppMocks.resolveModelFile).toHaveBeenCalledWith(
    'hf:unsloth/gemma-4-E4B-it-GGUF/mmproj-BF16.gguf',
    expect.objectContaining({
      directory: expect.stringMatching(artifactDirectoryPattern('mmproj-bf16-gguf')),
    }),
  )
})

test('recovers explicit Hugging Face file artifacts that were resolved as Windows paths', async () => {
  await resolveLlamaCppArtifacts(llamaCppArtifacts({
    model: {
      source: String.raw`D:\Dev\AI\agent-playground\hf:unsloth\gemma-4-E4B-it-GGUF\mmproj-BF16.gguf`,
    },
    mmproj: {
      source: 'hf:unsloth/gemma-4-E4B-it-GGUF/mmproj-BF16.gguf',
    },
  }), {
    cacheDir: './models',
  })

  const firstDirectory = nodeLlamaCppMocks.resolveModelFile.mock.calls[0]?.[1]?.directory
  const secondDirectory = nodeLlamaCppMocks.resolveModelFile.mock.calls[1]?.[1]?.directory

  expect(firstDirectory).toEqual(expect.stringMatching(artifactDirectoryPattern('mmproj-bf16-gguf')))
  expect(secondDirectory).toBe(firstDirectory)
  expect(nodeLlamaCppMocks.resolveModelFile).toHaveBeenNthCalledWith(
    1,
    'hf:unsloth/gemma-4-E4B-it-GGUF/mmproj-BF16.gguf',
    expect.objectContaining({
      directory: firstDirectory,
    }),
  )
})

test('propagates llama.cpp artifact resolution failures', async () => {
  nodeLlamaCppMocks.resolveModelFile.mockRejectedValueOnce(new Error('download failed'))

  await expect(resolveLlamaCppArtifacts(llamaCppArtifacts({
    model: { source: 'broken.gguf' },
  }))).rejects.toThrow('download failed')
})

test('createModelRegistry rejects duplicate ids and aliases', async () => {
  await expect(createModelRegistry({
    models: [
      nodeLlamaCppModel({ id: 'local', artifacts: testArtifacts('a.gguf') }),
      nodeLlamaCppModel({ id: 'other', aliases: ['local'], artifacts: testArtifacts('b.gguf') }),
    ],
  })).rejects.toThrow('Duplicate model id or alias "local"')
})

test('createModelRegistry resolves artifacts and lazy-loads node-llama-cpp models by alias', async () => {
  const registry = await createModelRegistry({
    cacheDir: './models',
    models: [
      nodeLlamaCppModel({
        id: 'local',
        aliases: ['alias'],
        artifacts: testArtifacts('hf:user/model:Q4_K_M'),
      }),
    ],
  })

  expect(nodeLlamaCppMocks.resolveModelFile).not.toHaveBeenCalled()
  expect(nodeLlamaCppMocks.getLlama).not.toHaveBeenCalled()

  const model = await registry.getModel('alias')
  expect(model).toBeDefined()
  expect(nodeLlamaCppMocks.resolveModelFile).toHaveBeenCalledTimes(1)
  expect(nodeLlamaCppMocks.getLlama).toHaveBeenCalledTimes(1)
  expect(nodeLlamaCppMocks.loadModel).toHaveBeenCalledWith({
    modelPath: expect.stringMatching(modelArtifactPathPattern('model-q4-k-m', 'hf:user/model:Q4_K_M')),
  })

  const result = await model?.completeChat(gatewayChatRequest({ model: 'alias' }))
  expect(result?.content).toEqual(expect.stringMatching(/^response from .*hf:user\/model:Q4_K_M$/))
})

test('node-llama-cpp model options own llama runtime options', async () => {
  const llamaOptions = { gpu: false }
  const registry = await createModelRegistry({
    models: [
      nodeLlamaCppModel({
        id: 'local',
        artifacts: testArtifacts('model.gguf'),
        llamaOptions,
      }),
    ],
  })

  await registry.getModel('local')

  expect(nodeLlamaCppMocks.getLlama).toHaveBeenCalledWith(llamaOptions)
})

test('createModelRegistry supports mixed node-llama-cpp and backend factory entries', async () => {
  const registry = await createModelRegistry({
    cacheDir: './models',
    models: [
      nodeLlamaCppModel({
        id: 'text',
        artifacts: testArtifacts('text.gguf'),
      }),
      llamaCppServerModel({
        mode: 'remote',
        id: 'vision',
        aliases: ['vision-alias'],
        baseUrl: 'http://llama-server',
        capabilities: {
          inputModalities: ['text', 'image'],
          outputModalities: ['text'],
          features: ['streaming'],
        },
        fetch: vi.fn() as never,
      }),
    ],
  })

  expect(registry.listModels()).toEqual([
    { id: 'text' },
    {
      id: 'vision',
      aliases: ['vision-alias'],
      capabilities: {
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        features: ['streaming'],
      },
    },
  ])
  expect(nodeLlamaCppMocks.resolveModelFile).not.toHaveBeenCalled()
  expect(await registry.getModel('vision-alias')).toBeDefined()
  expect(nodeLlamaCppMocks.resolveModelFile).not.toHaveBeenCalled()

  expect(await registry.getModel('text')).toBeDefined()
  expect(nodeLlamaCppMocks.resolveModelFile).toHaveBeenCalledWith('text.gguf', expect.objectContaining({
    directory: expect.stringMatching(artifactDirectoryPattern('text-gguf')),
  }))
})

test('createModelRegistry combines concurrent first loads for the same model', async () => {
  const registry = await createModelRegistry({
    models: [nodeLlamaCppModel({ id: 'local', artifacts: testArtifacts('model.gguf') })],
  })

  const [first, second] = await Promise.all([
    registry.getModel('local'),
    registry.getModel('local'),
  ])

  expect(first).toBe(second)
  expect(nodeLlamaCppMocks.getLlama).toHaveBeenCalledTimes(1)
  expect(nodeLlamaCppMocks.loadModel).toHaveBeenCalledTimes(1)
})

test('registry-loaded models serialize same-model generation and allow different models concurrently', async () => {
  nodeLlamaCppMocks.promptDelayMs = 20
  const registry = await createModelRegistry({
    models: [
      nodeLlamaCppModel({ id: 'first', artifacts: testArtifacts('hf:user/first:Q4_K_M') }),
      nodeLlamaCppModel({ id: 'second', artifacts: testArtifacts('hf:user/second:Q4_K_M') }),
    ],
  })

  const first = await registry.getModel('first')
  await Promise.all([
    first?.completeChat(gatewayChatRequest({ model: 'first' })),
    first?.completeChat(gatewayChatRequest({ model: 'first' })),
  ])
  expect(nodeLlamaCppMocks.maxActiveGenerations).toBe(1)

  nodeLlamaCppMocks.maxActiveGenerations = 0
  const second = await registry.getModel('second')
  await Promise.all([
    first?.completeChat(gatewayChatRequest({ model: 'first' })),
    second?.completeChat(gatewayChatRequest({ model: 'second' })),
  ])
  expect(nodeLlamaCppMocks.maxActiveGenerations).toBe(2)
})

test('model registry dispose releases loaded model resources', async () => {
  const registry = await createModelRegistry({
    models: [nodeLlamaCppModel({ id: 'local', artifacts: testArtifacts('model.gguf') })],
  })

  await registry.getModel('local')
  await registry.dispose?.()

  expect(nodeLlamaCppMocks.sequenceDisposers[0]).toHaveBeenCalled()
  expect(nodeLlamaCppMocks.contextDisposers[0]).toHaveBeenCalled()
  expect(nodeLlamaCppMocks.modelDisposers[0]).toHaveBeenCalled()
})

test('remote llama-server backend maps non-streaming requests and responses', async () => {
  const seenRequests: Array<{ input: string, init: RequestInit }> = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    seenRequests.push({ input: String(input), init: init ?? {} })
    return Response.json({
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            refusal: null,
            annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com' } }],
            tool_calls: [
              {
                id: 'call_weather',
                type: 'function',
                function: {
                  name: 'get_weather',
                  arguments: '{"city":"Paris"}',
                },
              },
            ],
          },
          logprobs: null,
          finish_reason: 'tool_calls',
        },
      ],
      system_fingerprint: 'fp_test',
      service_tier: 'default',
      usage: {
        prompt_tokens: 5,
        completion_tokens: 2,
        total_tokens: 7,
        prompt_tokens_details: {
          cached_tokens: 1,
        },
        completion_tokens_details: {
          reasoning_tokens: 0,
        },
      },
    })
  }) as typeof fetch
  const registry = await createModelRegistry({
    models: [
      llamaCppServerModel({
        mode: 'remote',
        id: 'vision',
        baseUrl: 'http://llama-server/',
        apiKey: 'secret',
        fetch: fetchImpl,
        capabilities: {
          inputModalities: ['text', 'image'],
          outputModalities: ['text'],
          features: ['streaming', 'tool_calls'],
        },
        extraBody: { cache_prompt: true },
      }),
    ],
  })
  const gateway = createGateway({
    protocols: ['openai'],
    modelRegistry: registry,
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'vision',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Weather from image' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
        ],
      },
    ],
    tools: [functionTool('get_weather')],
  }))

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.choices[0].finish_reason).toBe('tool_calls')
  expect(body.choices[0].message.tool_calls[0].id).toBe('call_weather')
  expect(body.choices[0].message.annotations).toEqual([{ type: 'url_citation', url_citation: { url: 'https://example.com' } }])
  expect(body.choices[0].logprobs).toBeNull()
  expect(body.system_fingerprint).toBe('fp_test')
  expect(body.service_tier).toBe('default')
  expect(body.usage.total_tokens).toBe(7)
  expect(body.usage.prompt_tokens_details.cached_tokens).toBe(1)
  expect(body.usage.completion_tokens_details.reasoning_tokens).toBe(0)

  expect(seenRequests[0]?.input).toBe('http://llama-server/v1/chat/completions')
  expect(new Headers(seenRequests[0]?.init.headers).get('authorization')).toBe('Bearer secret')
  const upstreamBody = JSON.parse(String(seenRequests[0]?.init.body))
  expect(upstreamBody.cache_prompt).toBe(true)
  expect(upstreamBody.messages[0].content).toEqual([
    { type: 'text', text: 'Weather from image' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
  ])
})

test('remote llama-server backend streams SSE chunks as gateway stream events', async () => {
  const encoder = new TextEncoder()
  const fetchImpl = vi.fn(async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}\n\n'))
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"lo"},"finish_reason":null}]}\n\n'))
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'))
        controller.enqueue(encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\n'))
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    })
    return new Response(body, {
      headers: {
        'content-type': 'text/event-stream',
      },
    })
  }) as typeof fetch
  const registry = await createModelRegistry({
    models: [
      llamaCppServerModel({
        mode: 'remote',
        id: 'remote',
        baseUrl: 'http://llama-server',
        fetch: fetchImpl,
        capabilities: {
          inputModalities: ['text'],
          outputModalities: ['text'],
          features: ['streaming'],
        },
      }),
    ],
  })

  const model = await registry.getModel('remote')
  const events = await collectAsync(model?.streamChat?.(gatewayChatRequest({ model: 'remote' })) ?? emptyAsync())

  expect(events).toEqual([
    { type: 'content_delta', delta: 'Hel' },
    { type: 'content_delta', delta: 'lo' },
    { type: 'finish', finishReason: 'stop', usage: undefined },
    {
      type: 'usage',
      usage: {
        promptTokens: 2,
        completionTokens: 1,
        totalTokens: 3,
      },
    },
  ])
  const upstreamBody = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))
  expect(upstreamBody.stream).toBe(true)
})

test('managed llama-server backend starts a private process and disposes it', async () => {
  const child = processMocks.createProcess()
  processMocks.execa.mockReturnValue(child)
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/health')) {
      return Response.json({ status: 'ok' })
    }

    return Response.json({
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'from managed server',
          },
          finish_reason: 'stop',
        },
      ],
    })
  })
  vi.stubGlobal('fetch', fetchImpl)

  const registry = await createModelRegistry({
    cacheDir: './models',
    models: [
      llamaCppServerModel({
        id: 'managed',
        binaryPath: 'llama-server.exe',
        artifacts: llamaCppArtifacts({
          model: { source: 'model.gguf' },
          mmproj: { source: 'mmproj.gguf' },
        }),
        args: ['--ctx-size', '8192'],
        port: 3456,
        startupTimeoutMs: 1_000,
        apiKey: 'secret',
        preload: true,
      }),
    ],
  })

  expect(processMocks.execa).toHaveBeenCalledWith(
    'llama-server.exe',
    [
      '--host',
      '127.0.0.1',
      '--port',
      '3456',
      '-m',
      expect.stringMatching(modelArtifactPathPattern('model-gguf', 'model.gguf')),
      '--mmproj',
      expect.stringMatching(modelArtifactPathPattern('mmproj-gguf', 'mmproj.gguf')),
      '--api-key',
      'secret',
      '--ctx-size',
      '8192',
    ],
    expect.objectContaining({
      shell: false,
      cleanup: true,
      forceKillAfterDelay: 5_000,
      reject: false,
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  )

  const model = await registry.getModel('managed')
  const result = await model?.completeChat(gatewayChatRequest({ model: 'managed' }))
  expect(result?.content).toBe('from managed server')
  expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer secret')

  await registry.dispose?.()
  expect(child.kill).toHaveBeenCalled()
  expect(processMocks.treeKill).not.toHaveBeenCalled()
})

test('managed llama-server backend omits mmproj when no mmproj artifact is declared', async () => {
  const child = processMocks.createProcess()
  processMocks.execa.mockReturnValue(child)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ok' })))

  const registry = await createModelRegistry({
    cacheDir: './models',
    models: [
      llamaCppServerModel({
        id: 'managed',
        binaryPath: 'llama-server.exe',
        artifacts: testArtifacts('model.gguf'),
        port: 3456,
        startupTimeoutMs: 1_000,
        preload: true,
      }),
    ],
  })

  expect(processMocks.execa).toHaveBeenCalledWith(
    'llama-server.exe',
    [
      '--host',
      '127.0.0.1',
      '--port',
      '3456',
      '-m',
      expect.stringMatching(modelArtifactPathPattern('model-gguf', 'model.gguf')),
    ],
    expect.objectContaining({
      shell: false,
      cleanup: true,
      forceKillAfterDelay: 5_000,
      reject: false,
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  )

  await registry.dispose?.()
})

test('managed llama-server backend force-kills the process tree when graceful dispose does not exit', async () => {
  vi.useFakeTimers()
  const child = processMocks.createProcess({ exitOnKill: false })
  processMocks.execa.mockReturnValue(child)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ok' })))

  const registry = await createModelRegistry({
    cacheDir: './models',
    models: [
      llamaCppServerModel({
        id: 'managed',
        binaryPath: 'llama-server.exe',
        artifacts: testArtifacts('model.gguf'),
        port: 3456,
        startupTimeoutMs: 1_000,
        preload: true,
      }),
    ],
  })

  const disposePromise = registry.dispose?.()
  await vi.advanceTimersByTimeAsync(2_000)
  await disposePromise

  expect(child.kill).toHaveBeenCalled()
  expect(processMocks.treeKill).toHaveBeenCalledWith(child.pid, 'SIGKILL', expect.any(Function))
})

test('managed llama-server backend disposes the process when readiness times out', async () => {
  const child = processMocks.createProcess()
  processMocks.execa.mockReturnValue(child)
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })))

  await expect(createModelRegistry({
    cacheDir: './models',
    models: [
      llamaCppServerModel({
        id: 'managed',
        binaryPath: 'llama-server.exe',
        artifacts: testArtifacts('model.gguf'),
        port: 3456,
        startupTimeoutMs: 0,
        preload: true,
      }),
    ],
  })).rejects.toMatchObject({
    status: 503,
    code: 'backend_unavailable',
  })

  expect(child.kill).toHaveBeenCalled()
})

test('managed llama-server backend reports backend_unavailable when spawning fails', async () => {
  processMocks.execa.mockImplementation(() => {
    throw new Error('spawn failed')
  })

  await expect(createModelRegistry({
    cacheDir: './models',
    models: [
      llamaCppServerModel({
        id: 'managed',
        binaryPath: 'missing-llama-server.exe',
        artifacts: testArtifacts('model.gguf'),
        port: 3456,
        startupTimeoutMs: 1_000,
        preload: true,
      }),
    ],
  })).rejects.toMatchObject({
    status: 503,
    code: 'backend_unavailable',
  })

  expect(processMocks.treeKill).not.toHaveBeenCalled()
})

test('managed llama-server backend reports backend_unavailable when the process exits before readiness', async () => {
  const child = processMocks.createProcess()
  processMocks.execa.mockReturnValue(child)
  vi.stubGlobal('fetch', vi.fn(async () => {
    child.emit('exit', 1, null)
    return new Response(null, { status: 503 })
  }))

  await expect(createModelRegistry({
    cacheDir: './models',
    models: [
      llamaCppServerModel({
        id: 'managed',
        binaryPath: 'llama-server.exe',
        artifacts: testArtifacts('model.gguf'),
        port: 3456,
        startupTimeoutMs: 1_000,
        preload: true,
      }),
    ],
  })).rejects.toMatchObject({
    status: 503,
    code: 'backend_unavailable',
  })
})

test('managed llama-server backend reports backend_unavailable when a ready process later exits', async () => {
  const child = processMocks.createProcess()
  processMocks.execa.mockReturnValue(child)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ok' })))

  const registry = await createModelRegistry({
    cacheDir: './models',
    models: [
      llamaCppServerModel({
        id: 'managed',
        binaryPath: 'llama-server.exe',
        artifacts: testArtifacts('model.gguf'),
        port: 3456,
        startupTimeoutMs: 1_000,
        preload: true,
      }),
    ],
  })

  const model = await registry.getModel('managed')
  child.emit('exit', 1, null)

  await expect(model?.completeChat(gatewayChatRequest({ model: 'managed' }))).rejects.toMatchObject({
    status: 503,
    code: 'backend_unavailable',
  })
})

test('binds the same protocol handlers through a Hono app', async () => {
  const app = createGatewayApp({
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': {
        async completeChat() {
          return {
            content: 'from hono',
            finishReason: 'stop',
          }
        },
      },
    }),
  })

  const response = await app.request('/v1/chat/completions', jsonRequest({
    model: 'local-llama',
    messages: [{ role: 'user', content: 'hello' }],
  }))

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.choices[0].message.content).toBe('from hono')
})

test('serves the OpenAI-compatible route over a localhost HTTP server', async () => {
  const served = serveGateway({
    port: 0,
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': {
        async completeChat() {
          return {
            content: 'from localhost',
            finishReason: 'stop',
          }
        },
      },
    }),
  })

  try {
    await served.ready
    const response = await fetch(`${served.url}/v1/chat/completions`, jsonRequest({
      model: 'local-llama',
      messages: [{ role: 'user', content: 'hello' }],
    }))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.choices[0].message.content).toBe('from localhost')
  } finally {
    await served.close()
  }
})

test('served gateway close keeps model registry ownership by default', async () => {
  const registryDispose = vi.fn()
  const served = serveGateway({
    port: 0,
    protocols: ['openai'],
    modelRegistry: {
      ...testModelRegistry({
        'local-llama': {
          async completeChat() {
            return {
              content: 'from localhost',
              finishReason: 'stop',
            }
          },
        },
      }),
      dispose: registryDispose,
    },
  })

  await served.ready
  await served.close()

  expect(registryDispose).not.toHaveBeenCalled()
})

test('served gateway close disposes the model registry when configured', async () => {
  const registryDispose = vi.fn()
  const served = serveGateway({
    port: 0,
    protocols: ['openai'],
    disposeModelRegistryOnClose: true,
    modelRegistry: {
      ...testModelRegistry({
        'local-llama': {
          async completeChat() {
            return {
              content: 'from localhost',
              finishReason: 'stop',
            }
          },
        },
      }),
      dispose: registryDispose,
    },
  })

  await served.ready
  await served.close()

  expect(registryDispose).toHaveBeenCalledTimes(1)
})

test('served gateway dispose is idempotent and disposes the model registry', async () => {
  const registryDispose = vi.fn()
  const served = serveGateway({
    port: 0,
    protocols: ['openai'],
    modelRegistry: {
      ...testModelRegistry({
        'local-llama': {
          async completeChat() {
            return {
              content: 'from localhost',
              finishReason: 'stop',
            }
          },
        },
      }),
      dispose: registryDispose,
    },
  })

  await served.ready
  await served.dispose()
  await served.dispose()

  expect(registryDispose).toHaveBeenCalledTimes(1)
})

test('served gateway registers shutdown hooks only when configured', async () => {
  const onceSpy = vi.spyOn(process, 'once')
  const served = serveGateway({
    port: 0,
    protocols: ['openai'],
    modelRegistry: testModelRegistry({
      'local-llama': {
        async completeChat() {
          return {
            content: 'from localhost',
            finishReason: 'stop',
          }
        },
      },
    }),
  })

  try {
    await served.ready
    expect(onceSpy.mock.calls.filter(([event]) => event === 'SIGINT' || event === 'SIGTERM')).toHaveLength(0)
  } finally {
    onceSpy.mockRestore()
    await served.close()
  }
})

test('served gateway shutdown hook disposes resources and exits with the signal code', async () => {
  const handlers = new Map<string | symbol, () => void>()
  const registryDispose = vi.fn()
  let resolveExit!: (code: string | number | null | undefined) => void
  const exitCalled = new Promise<string | number | null | undefined>((resolve) => {
    resolveExit = resolve
  })
  const onceSpy = vi.spyOn(process, 'once').mockImplementation(((event: string | symbol, listener: (...args: unknown[]) => void) => {
    if (event === 'SIGINT' || event === 'SIGTERM') {
      handlers.set(event, listener)
    }
    return process
  }) as typeof process.once)
  const offSpy = vi.spyOn(process, 'off').mockImplementation((() => process) as typeof process.off)
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
    resolveExit(code)
    return undefined as never
  }) as typeof process.exit)
  const served = serveGateway({
    port: 0,
    protocols: ['openai'],
    shutdownHooks: true,
    modelRegistry: {
      ...testModelRegistry({
        'local-llama': {
          async completeChat() {
            return {
              content: 'from localhost',
              finishReason: 'stop',
            }
          },
        },
      }),
      dispose: registryDispose,
    },
  })

  try {
    await served.ready
    handlers.get('SIGTERM')?.()
    await expect(exitCalled).resolves.toBe(143)
    expect(registryDispose).toHaveBeenCalledTimes(1)
    expect(exitSpy).toHaveBeenCalledWith(143)
    expect(offSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function))
    expect(offSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function))
  } finally {
    onceSpy.mockRestore()
    offSpy.mockRestore()
    exitSpy.mockRestore()
    if (registryDispose.mock.calls.length === 0) {
      await served.dispose()
    }
  }
})

test('adapts a node-llama-cpp chat session to GatewayModel', async () => {
  let resetCount = 0
  let seenPrompt = ''
  let seenOptions: {
    maxTokens?: number
    topP?: number
    customStopTriggers?: string[]
    repeatPenalty?: {
      frequencyPenalty?: number
      presencePenalty?: number
    }
  } | undefined
  let seenHistory: unknown
  const model = createNodeLlamaCppModel({
    session: {
      resetChatHistory() {
        resetCount += 1
      },
      getChatHistory() {
        return []
      },
      setChatHistory(history: unknown) {
        seenHistory = history
      },
      async promptWithMeta(prompt: string, options: {
        maxTokens?: number
        topP?: number
        customStopTriggers?: string[]
        repeatPenalty?: {
          frequencyPenalty?: number
          presencePenalty?: number
        }
      }) {
        seenPrompt = prompt
        seenOptions = options
        return {
          response: ['Hello from llama'],
          responseText: 'Hello from llama',
          stopReason: 'eogToken',
          remainingGenerationAfterStop: undefined,
        }
      },
      model: {
        llama: {
          async createGrammarForJsonSchema() {
            throw new Error('grammar should not be created')
          },
        },
      },
    } as never,
  })

  const result = await model.completeChat(gatewayChatRequest({
    messages: [{ role: 'user', content: 'Say hello', raw: {} }],
    maxTokens: 16,
    topP: 0.9,
    stop: ['END'],
    frequencyPenalty: 0.2,
    presencePenalty: 0.3,
  }))

  expect(resetCount).toBe(1)
  expect(seenHistory).toEqual([])
  expect(seenPrompt).toBe('Say hello')
  expect(seenOptions).toMatchObject({
    maxTokens: 16,
    topP: 0.9,
    customStopTriggers: ['END'],
    repeatPenalty: {
      frequencyPenalty: 0.2,
      presencePenalty: 0.3,
    },
  })
  expect(result).toMatchObject({
    content: 'Hello from llama',
    finishReason: 'stop',
  })
})

test('maps OpenAI chat messages to node-llama-cpp chat history', async () => {
  let seenHistory: unknown
  let seenPrompt = ''
  const model = createNodeLlamaCppModel({
    session: {
      resetChatHistory() {},
      getChatHistory() {
        return [{ type: 'system', text: 'Base session system prompt' }]
      },
      setChatHistory(history: unknown) {
        seenHistory = history
      },
      async promptWithMeta(prompt: string) {
        seenPrompt = prompt
        return {
          response: ['Second answer'],
          responseText: 'Second answer',
          stopReason: 'eogToken',
          remainingGenerationAfterStop: undefined,
        }
      },
      model: {
        llama: {
          async createGrammarForJsonSchema() {
            throw new Error('grammar should not be created')
          },
        },
      },
    } as never,
  })

  await model.completeChat(gatewayChatRequest({
    messages: [
      { role: 'system', content: 'Follow the request.', raw: {} },
      { role: 'user', content: 'First question', raw: {} },
      { role: 'assistant', content: 'First answer', raw: {} },
      { role: 'user', content: 'Second question', raw: {} },
    ],
  }))

  expect(seenHistory).toEqual([
    { type: 'system', text: 'Base session system prompt' },
    { type: 'system', text: 'Follow the request.' },
    { type: 'user', text: 'First question' },
    { type: 'model', response: ['First answer'] },
  ])
  expect(seenPrompt).toBe('Second question')
})

test('maps OpenAI tool results into node-llama-cpp function call history', async () => {
  let seenHistory: unknown
  let seenPrompt = 'not-called'
  const model = createNodeLlamaCppModel({
    session: {
      resetChatHistory() {},
      getChatHistory() {
        return []
      },
      setChatHistory(history: unknown) {
        seenHistory = history
      },
      async promptWithMeta(prompt: string) {
        seenPrompt = prompt
        return {
          response: ['It is sunny.'],
          responseText: 'It is sunny.',
          stopReason: 'eogToken',
          remainingGenerationAfterStop: undefined,
        }
      },
      model: {
        llama: {
          async createGrammarForJsonSchema() {
            throw new Error('grammar should not be created')
          },
        },
      },
    } as never,
  })

  await model.completeChat(gatewayChatRequest({
    messages: [
      { role: 'user', content: 'Weather in Paris?', raw: {} },
      {
        role: 'assistant',
        content: null,
        toolCalls: [
          {
            id: 'call_weather',
            type: 'function',
            function: {
              name: 'get_weather',
              arguments: '{"city":"Paris"}',
            },
          },
        ],
        raw: {},
      },
      {
        role: 'tool',
        toolCallId: 'call_weather',
        content: '{"forecast":"sunny"}',
        raw: {},
      },
    ],
  }))

  expect(seenHistory).toEqual([
    { type: 'user', text: 'Weather in Paris?' },
    {
      type: 'model',
      response: [
        {
          type: 'functionCall',
          name: 'get_weather',
          params: { city: 'Paris' },
          result: { forecast: 'sunny' },
          startsNewChunk: true,
        },
      ],
    },
  ])
  expect(seenPrompt).toBe('')
})

test('uses node-llama-cpp JSON Schema grammar for Structured Outputs', async () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      answer: { type: 'string' },
    },
    required: ['answer'],
  }
  let seenSchema: unknown
  let parsedText = ''
  const grammar = {
    parse(text: string) {
      parsedText = text
      return JSON.parse(text)
    },
  }
  const model = createNodeLlamaCppModel({
    session: {
      resetChatHistory() {},
      getChatHistory() {
        return []
      },
      setChatHistory() {},
      async promptWithMeta(_prompt: string, options: { grammar?: unknown }) {
        expect(options.grammar).toBe(grammar)
        return {
          response: ['{"answer":"yes"}'],
          responseText: '{"answer":"yes"}',
          stopReason: 'eogToken',
          remainingGenerationAfterStop: undefined,
        }
      },
      model: {
        llama: {
          async createGrammarForJsonSchema(value: unknown) {
            seenSchema = value
            return grammar
          },
        },
      },
    } as never,
  })

  const result = await model.completeChat(gatewayChatRequest({
    responseFormat: {
      type: 'json_schema',
      jsonSchema: {
        name: 'answer_schema',
        strict: true,
        schema,
      },
      raw: {},
    },
  }))

  expect(seenSchema).toBe(schema)
  expect(parsedText).toBe('{"answer":"yes"}')
  expect(result.content).toBe('{"answer":"yes"}')
})

test('intercepts node-llama-cpp function calls without gateway-side tool execution', async () => {
  const model = createNodeLlamaCppModel({
    session: {
      resetChatHistory() {},
      getChatHistory() {
        return []
      },
      setChatHistory() {},
      async promptWithMeta(_prompt: string, options: {
        functions?: Record<string, { handler(params: unknown): unknown }>
        maxParallelFunctionCalls?: number
      }) {
        expect(options.maxParallelFunctionCalls).toBe(2)
        options.functions?.get_weather?.handler({ city: 'Paris' })
        throw new Error('function handler should stop generation')
      },
      model: {
        llama: {
          async createGrammarForJsonSchema() {
            throw new Error('grammar should not be created')
          },
        },
      },
    } as never,
  })

  const result = await model.completeChat(gatewayChatRequest({
    tools: [
      functionTool('get_weather'),
      functionTool('get_time'),
    ],
    parallelToolCalls: true,
  }))

  expect(result.finishReason).toBe('tool_calls')
  expect(result.content).toBeNull()
  expect(result.toolCalls).toHaveLength(1)
  expect(result.toolCalls?.[0]).toMatchObject({
    type: 'function',
    function: {
      name: 'get_weather',
      arguments: '{"city":"Paris"}',
    },
  })
})

test('streams node-llama-cpp adapter results even without text callbacks', async () => {
  const model = createNodeLlamaCppModel({
    session: {
      resetChatHistory() {},
      getChatHistory() {
        return []
      },
      setChatHistory() {},
      async promptWithMeta() {
        return {
          response: ['stream fallback'],
          responseText: 'stream fallback',
          stopReason: 'eogToken',
          remainingGenerationAfterStop: undefined,
        }
      },
      model: {
        llama: {
          async createGrammarForJsonSchema() {
            throw new Error('grammar should not be created')
          },
        },
      },
    } as never,
  })

  const events = await collectAsync(model.streamChat(gatewayChatRequest()))

  expect(events).toEqual([
    { type: 'content_delta', delta: 'stream fallback' },
    { type: 'finish', finishReason: 'stop', usage: undefined },
  ])
})

function testModelRegistry(models: Record<string, GatewayModel>, aliases: Record<string, string> = {}): ModelRegistry {
  return {
    getModel(modelId) {
      return models[aliases[modelId] ?? modelId]
    },
    listModels() {
      return Object.keys(models).map((id) => ({
        id,
        aliases: Object.entries(aliases)
          .filter(([, target]) => target === id)
          .map(([alias]) => alias),
      }))
    },
  }
}

function jsonRequest(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  }
}

function functionTool(name: string) {
  return {
    type: 'function',
    function: {
      name,
      strict: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          city: { type: 'string' },
        },
        required: ['city'],
      },
    },
  }
}

function testArtifacts(source: string) {
  return llamaCppArtifacts({
    model: { source },
  })
}

function artifactDirectoryPattern(readablePrefix: string): RegExp {
  const separator = String.raw`[\\/]`
  return new RegExp(`^(?:\\.${separator})?models${separator}artifacts${separator}${escapeRegex(readablePrefix)}-[a-f0-9]{16}$`)
}

function modelArtifactPathPattern(readablePrefix: string, source: string): RegExp {
  const separator = String.raw`[\\/]`
  return new RegExp(
    `^(?:\\.${separator})?models${separator}artifacts${separator}${escapeRegex(readablePrefix)}-[a-f0-9]{16}${separator}${escapeRegex(source)}$`,
  )
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseSseEvents(text: string): string[] {
  return text.trim().split('\n\n').map((block) => block.replace(/^data: /, ''))
}

function gatewayChatRequest(overrides: Partial<GatewayChatRequest> = {}): GatewayChatRequest {
  return {
    model: 'local-llama',
    messages: [{ role: 'user', content: 'hello', raw: {} }],
    stream: false,
    tools: [],
    parallelToolCalls: true,
    responseFormat: { type: 'text' },
    streamOptions: {
      includeUsage: false,
      includeObfuscation: false,
    },
    unsupportedOptions: {},
    noopOptions: {},
    raw: {},
    ...overrides,
  }
}

async function collectAsync<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of iterable) {
    values.push(value)
  }

  return values
}

async function* emptyAsync<T>(): AsyncIterable<T> {}
