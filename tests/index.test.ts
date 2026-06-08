import { expect, test } from 'vitest'
import {
  createGateway,
  createGatewayApp,
  createNodeLlamaCppModel,
  GatewayError,
  serveGateway,
  type GatewayChatRequest,
  type GatewayModel,
} from '../src'

test('returns a non-streaming OpenAI-compatible chat completion', async () => {
  const seenRequests: GatewayChatRequest[] = []
  const gateway = createGateway({
    protocols: ['openai'],
    model: {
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
  })
  expect(body.choices[0].finish_reason).toBe('stop')
  expect(body.usage).toEqual({
    prompt_tokens: 3,
    completion_tokens: 4,
    total_tokens: 7,
  })
})

test('passes Structured Outputs response_format to the model', async () => {
  let seenRequest: GatewayChatRequest | undefined
  const gateway = createGateway({
    protocols: ['openai'],
    model: {
      async completeChat(request) {
        seenRequest = request
        return {
          content: '{"answer":"yes"}',
          finishReason: 'stop',
        }
      },
    },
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

test('rejects unsupported strict Structured Outputs schemas before model invocation', async () => {
  let invoked = false
  const gateway = createGateway({
    protocols: ['openai'],
    model: {
      async completeChat() {
        invoked = true
        return { content: null }
      },
    },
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
  expect(invoked).toBe(false)
  const body = await response.json()
  expect(body.error.message).toContain('additionalProperties must be false')
})

test('maps model GatewayError to OpenAI-compatible error responses', async () => {
  const gateway = createGateway({
    protocols: ['openai'],
    model: {
      async completeChat() {
        throw new GatewayError('Unsupported request shape', {
          status: 400,
          code: 'unsupported_request',
        })
      },
    },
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

test('returns parallel OpenAI-compatible tool calls without executing tools', async () => {
  let seenRequest: GatewayChatRequest | undefined
  const gateway = createGateway({
    protocols: ['openai'],
    model: {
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
    model,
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

test('binds the same protocol handlers through a Hono app', async () => {
  const app = createGatewayApp({
    protocols: ['openai'],
    model: {
      async completeChat() {
        return {
          content: 'from hono',
          finishReason: 'stop',
        }
      },
    },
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
    model: {
      async completeChat() {
        return {
          content: 'from localhost',
          finishReason: 'stop',
        }
      },
    },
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

test('adapts a node-llama-cpp chat session to GatewayModel', async () => {
  let resetCount = 0
  let seenPrompt = ''
  let seenMaxTokens: number | undefined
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
      async promptWithMeta(prompt: string, options: { maxTokens?: number }) {
        seenPrompt = prompt
        seenMaxTokens = options.maxTokens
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
  }))

  expect(resetCount).toBe(1)
  expect(seenHistory).toEqual([])
  expect(seenPrompt).toBe('Say hello')
  expect(seenMaxTokens).toBe(16)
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
