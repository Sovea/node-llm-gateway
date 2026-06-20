import { MessageChannel } from 'node:worker_threads'
import { beforeEach, expect, test, vi } from 'vitest'
import type {
  GatewayBackend,
  GatewayChatRequest,
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayRequestContext,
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

    constructor(readonly options: { contextSequence: { modelPath: string } }) {}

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
  createInProcessModelRuntimeBridge,
  createInMemoryRuntimeTransport,
  createMessagePortModelRuntimeRpcEndpoint,
  createModelRegistry,
  createModelRuntime,
  createRemoteModelRuntime,
  createRemoteModelRuntimeClient,
  defineModel,
  exposeModelRuntime,
  GatewayError,
  llamaCppArtifacts,
  llamaCppServerBackend,
  nodeLlamaCppBackend,
  openAICompatibleUpstream,
  openAIProtocol,
  serveModelRuntimeRpc,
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

test('routes public model ids and aliases to backend model ids', async () => {
  const seenModels: string[] = []
  const backend = mockBackend({
    id: 'shared',
    onComplete(request) {
      seenModels.push(request.model)
      return { content: 'hello', finishReason: 'stop' }
    },
  })
  const registry = createModelRegistry({
    models: [
      defineModel({
        id: 'public',
        aliases: ['alias'],
        backend,
        backendModelId: 'internal',
      }),
    ],
  })
  const gateway = createGateway({
    protocols: ['openai'],
    registry,
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'alias',
    messages: [{ role: 'user', content: 'hi' }],
  }))

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(seenModels).toEqual(['internal'])
  expect(body.model).toBe('public')
  expect(body.choices[0].message.content).toBe('hello')
})

test('lists OpenAI models separately from gateway model metadata', async () => {
  const backend = mockBackend({
    id: 'vision-backend',
    capabilities: {
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      features: ['streaming'],
    },
  })
  const gateway = createGateway({
    protocols: ['openai'],
    runtime: createModelRuntime({
      backends: [backend],
      models: [
        defineModel({
          id: 'vision',
          backend: 'vision-backend',
          backendModelId: 'upstream-vision',
          aliases: ['default'],
        }),
      ],
    }),
  })

  const openAIResponse = await gateway.fetch('/v1/models')
  const openAIBody = await openAIResponse.json()
  expect(openAIBody.data[0]).toMatchObject({
    id: 'vision',
    object: 'model',
  })
  expect(openAIBody.data[0].capabilities).toBeUndefined()

  const gatewayResponse = await gateway.fetch('/gateway/models')
  const gatewayBody = await gatewayResponse.json()
  expect(gatewayBody.data[0].capabilities.inputModalities).toEqual(['text', 'image'])
  expect(gatewayBody.data[0].metadata).toMatchObject({
    backendId: 'vision-backend',
    backendModelId: 'upstream-vision',
  })
})

test('rejects duplicate model ids and aliases and disposes shared backends once', async () => {
  await expect(() => createModelRegistry({
    models: [
      defineModel({ id: 'first', backend: mockBackend({ id: 'a' }) }),
      defineModel({ id: 'second', aliases: ['first'], backend: mockBackend({ id: 'b' }) }),
    ],
  })).toThrow('Duplicate model id or alias "first"')

  const backend = mockBackend({ id: 'shared' })
  const dispose = vi.fn()
  ;(backend as GatewayBackend).dispose = dispose
  const registry = createModelRegistry({
    models: [
      defineModel({ id: 'first', backend }),
      defineModel({ id: 'second', backend }),
    ],
  })

  await registry.dispose?.()
  expect(dispose).toHaveBeenCalledTimes(1)
})

test('central capability checks reject unsupported modalities and backend-specific failures', async () => {
  const gateway = createGateway({
    protocols: ['openai'],
    registry: createModelRegistry({
      models: [
        defineModel({
          id: 'text',
          backend: mockBackend({
            id: 'text',
            supports() {
              return {
                ok: false,
                code: 'unsupported_combination',
                message: 'custom rejection',
              }
            },
          }),
        }),
      ],
    }),
  })

  const imageResponse = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'text',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
        ],
      },
    ],
  }))
  expect(imageResponse.status).toBe(400)
  expect((await imageResponse.json()).error.code).toBe('unsupported_request')

  const customResponse = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'text',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  expect(customResponse.status).toBe(400)
  expect((await customResponse.json()).error.message).toBe('custom rejection')
})

test('OpenAI-compatible upstream forwards internal model ids, headers, extra body, metadata, and streams SSE', async () => {
  const seenBodies: unknown[] = []
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    seenBodies.push(JSON.parse(String(init?.body)))
    if (JSON.parse(String(init?.body)).stream) {
      return new Response([
        'data: {"choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}',
        '',
        'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n'), {
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    return Response.json({
      choices: [
        {
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
    })
  }) as typeof fetch
  const backend = openAICompatibleUpstream({
    id: 'remote',
    baseUrl: 'http://upstream',
    apiKey: 'secret',
    fetch: fetchImpl,
    extraBody: { cache_prompt: true },
    capabilities: {
      inputModalities: ['text'],
      outputModalities: ['text'],
      features: ['streaming'],
    },
  })
  const runtime = createModelRuntime({
    backends: [backend],
    models: [defineModel({ id: 'public', backend: 'remote', backendModelId: 'internal' })],
  })
  const gateway = createGateway({ protocols: ['openai'], runtime })

  const modelsResponse = await gateway.fetch('/gateway/models')
  const modelsBody = await modelsResponse.json()
  expect(modelsBody.data[0].metadata.backend).toBe('openai-compatible-upstream')

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'public',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  expect(response.status).toBe(200)
  expect(seenBodies[0]).toMatchObject({ model: 'internal', cache_prompt: true })
  expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer secret')

  const streamResponse = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'public',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  const events = await readSse(streamResponse)
  expect(events.some((event) => event.includes('"content":"Hel"'))).toBe(true)
  expect(events.filter((event) => event !== '[DONE]').every((event) => JSON.parse(event).model === 'public')).toBe(true)
})

test('remote llama-server backend can serve multiple public models through one backend', async () => {
  const bodies: unknown[] = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/v1/chat/completions')) {
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json({
        choices: [
          {
            message: { role: 'assistant', content: 'from remote llama-server' },
            finish_reason: 'stop',
          },
        ],
      })
    }
    return Response.json({ status: 'ok' })
  }) as typeof fetch
  const backend = llamaCppServerBackend({
    mode: 'remote',
    id: 'llama-remote',
    baseUrl: 'http://llama-server',
    fetch: fetchImpl,
    capabilities: {
      inputModalities: ['text'],
      outputModalities: ['text'],
      features: ['streaming'],
    },
  })
  const gateway = createGateway({
    protocols: ['openai'],
    runtime: createModelRuntime({
      backends: [backend],
      models: [
        defineModel({ id: 'small', backend: 'llama-remote', backendModelId: 'llama-small' }),
        defineModel({ id: 'large', backend: 'llama-remote', backendModelId: 'llama-large' }),
      ],
    }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'large',
    messages: [{ role: 'user', content: 'hi' }],
  }))

  expect(response.status).toBe(200)
  expect(bodies[0]).toMatchObject({ model: 'llama-large' })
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
  const backend = llamaCppServerBackend({
    id: 'managed',
    binaryPath: 'llama-server.exe',
    cacheDir: './models',
    artifacts: llamaCppArtifacts({
      model: { source: 'model.gguf' },
      mmproj: { source: 'mmproj.gguf' },
    }),
    args: ['--ctx-size', '8192'],
    port: 3456,
    startupTimeoutMs: 1_000,
    apiKey: 'secret',
  })
  const runtime = createModelRuntime({
    backends: [backend],
    models: [defineModel({ id: 'managed-public', backend: 'managed', backendModelId: 'managed' })],
  })

  await runtime.load('managed-public')
  expect(processMocks.execa).toHaveBeenCalledWith(
    'llama-server.exe',
    [
      '--host',
      '127.0.0.1',
      '--port',
      '3456',
      '-m',
      expect.stringMatching(/model-gguf.*model\.gguf$/),
      '--mmproj',
      expect.stringMatching(/mmproj-gguf.*mmproj\.gguf$/),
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

  await runtime.dispose()
  expect(child.kill).toHaveBeenCalled()
})

test('node-llama-cpp backend lazy-loads, serializes same-backend generation, and disposes resources', async () => {
  nodeLlamaCppMocks.promptDelayMs = 20
  const backend = nodeLlamaCppBackend({
    id: 'node',
    cacheDir: './models',
    artifacts: llamaCppArtifacts({
      model: { source: 'hf:user/model:Q4_K_M' },
    }),
  })
  const gateway = createGateway({
    protocols: ['openai'],
    runtime: createModelRuntime({
      backends: [backend],
      models: [defineModel({ id: 'node-public', backend: 'node', backendModelId: 'node-internal' })],
    }),
  })

  expect(nodeLlamaCppMocks.resolveModelFile).not.toHaveBeenCalled()

  await Promise.all([
    gateway.fetch('/v1/chat/completions', jsonRequest({
      model: 'node-public',
      messages: [{ role: 'user', content: 'hi' }],
    })),
    gateway.fetch('/v1/chat/completions', jsonRequest({
      model: 'node-public',
      messages: [{ role: 'user', content: 'again' }],
    })),
  ])

  expect(nodeLlamaCppMocks.getLlama).toHaveBeenCalledTimes(1)
  expect(nodeLlamaCppMocks.loadModel).toHaveBeenCalledTimes(1)
  expect(nodeLlamaCppMocks.maxActiveGenerations).toBe(1)

  await backend.dispose?.()
  expect(nodeLlamaCppMocks.sequenceDisposers[0]).toHaveBeenCalled()
  expect(nodeLlamaCppMocks.contextDisposers[0]).toHaveBeenCalled()
  expect(nodeLlamaCppMocks.modelDisposers[0]).toHaveBeenCalled()
})

test('in-process runtime bridge forwards generate and stream', async () => {
  const runtime = createModelRuntime({
    backends: [
      mockBackend({
        id: 'backend',
        text: 'bridge hello',
      }),
    ],
    models: [defineModel({ id: 'public', backend: 'backend', backendModelId: 'internal' })],
  })
  const bridge = createInProcessModelRuntimeBridge(runtime)
  const gateway = createGateway({
    protocols: ['openai'],
    runtime: bridge.runtime,
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'public',
    messages: [{ role: 'user', content: 'hi' }],
  }))

  expect(response.status).toBe(200)
  expect((await response.json()).choices[0].message.content).toBe('bridge hello')

  const streamResponse = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'public',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  const events = await readSse(streamResponse)
  expect(events.some((event) => event.includes('bridge hello'))).toBe(true)

  await bridge.close()
})

test('remote runtime forwards generate and stream through deprecated transport APIs', async () => {
  const transport = createInMemoryRuntimeTransport()
  const runtime = createModelRuntime({
    backends: [
      mockBackend({
        id: 'backend',
        text: 'remote hello',
      }),
    ],
    models: [defineModel({ id: 'public', backend: 'backend', backendModelId: 'internal' })],
  })
  exposeModelRuntime(runtime, transport)
  const gateway = createGateway({
    protocols: ['openai'],
    runtime: createRemoteModelRuntime({ transport }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'public',
    messages: [{ role: 'user', content: 'hi' }],
  }))

  expect(response.status).toBe(200)
  expect((await response.json()).choices[0].message.content).toBe('remote hello')

  const streamResponse = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'public',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  const events = await readSse(streamResponse)
  expect(events.some((event) => event.includes('remote hello'))).toBe(true)
})

test('message port runtime RPC endpoint forwards runtime and gateway calls', async () => {
  const { port1, port2 } = new MessageChannel()
  const serverRpc = createMessagePortModelRuntimeRpcEndpoint(port1)
  const clientRpc = createMessagePortModelRuntimeRpcEndpoint(port2)
  const runtime = createModelRuntime({
    backends: [
      mockBackend({
        id: 'backend',
        text: 'port hello',
      }),
    ],
    models: [defineModel({ id: 'public', backend: 'backend', backendModelId: 'internal' })],
  })
  serveModelRuntimeRpc(runtime, serverRpc)
  const remoteRuntime = createRemoteModelRuntimeClient({ rpc: clientRpc })

  expect((await remoteRuntime.listModels()).map((model) => model.id)).toEqual(['public'])
  expect((await remoteRuntime.load('public')).id).toBe('public')
  expect((await remoteRuntime.status())[0]).toMatchObject({
    id: 'public',
    backendId: 'backend',
    backendModelId: 'internal',
    loaded: true,
  })

  const gateway = createGateway({
    protocols: ['openai'],
    runtime: remoteRuntime,
  })
  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'public',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  expect(response.status).toBe(200)
  expect((await response.json()).choices[0].message.content).toBe('port hello')

  const streamResponse = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'public',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  expect((await readSse(streamResponse)).some((event) => event.includes('port hello'))).toBe(true)

  serverRpc.close?.()
  clientRpc.close?.()
})

test('message port runtime RPC preserves gateway errors', async () => {
  const { port1, port2 } = new MessageChannel()
  const serverRpc = createMessagePortModelRuntimeRpcEndpoint(port1)
  const clientRpc = createMessagePortModelRuntimeRpcEndpoint(port2)
  const runtime = createModelRuntime({
    backends: [
      mockBackend({
        id: 'backend',
        onComplete() {
          throw new GatewayError('remote unsupported', {
            status: 400,
            code: 'unsupported_request',
          })
        },
      }),
    ],
    models: [defineModel({ id: 'public', backend: 'backend', backendModelId: 'internal' })],
  })
  serveModelRuntimeRpc(runtime, serverRpc)
  const gateway = createGateway({
    protocols: ['openai'],
    runtime: createRemoteModelRuntimeClient({ rpc: clientRpc }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'public',
    messages: [{ role: 'user', content: 'hi' }],
  }))

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    error: {
      message: 'remote unsupported',
      code: 'unsupported_request',
    },
  })

  serverRpc.close?.()
  clientRpc.close?.()
})

test('remote runtime server checks backend supports before generation', async () => {
  const complete = vi.fn(() => ({ content: 'should not run', finishReason: 'stop' as const }))
  const transport = createInMemoryRuntimeTransport()
  const runtime = createModelRuntime({
    backends: [
      mockBackend({
        id: 'backend',
        onComplete: complete,
        supports: () => ({
          ok: false,
          code: 'unsupported_combination',
          message: 'not supported remotely',
        }),
      }),
    ],
    models: [defineModel({ id: 'public', backend: 'backend', backendModelId: 'internal' })],
  })
  exposeModelRuntime(runtime, transport)
  const gateway = createGateway({
    protocols: ['openai'],
    runtime: createRemoteModelRuntime({ transport }),
  })

  const response = await gateway.fetch('/v1/chat/completions', jsonRequest({
    model: 'public',
    messages: [{ role: 'user', content: 'hi' }],
  }))

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    error: {
      message: 'not supported remotely',
      code: 'unsupported_request',
    },
  })
  expect(complete).not.toHaveBeenCalled()
})

test('message port runtime RPC aborts in-flight requests', async () => {
  const { port1, port2 } = new MessageChannel()
  const serverRpc = createMessagePortModelRuntimeRpcEndpoint(port1)
  const clientRpc = createMessagePortModelRuntimeRpcEndpoint(port2)
  const started = deferred<AbortSignal | undefined>()
  const aborted = deferred<void>()
  const runtime = createModelRuntime({
    backends: [
      mockBackend({
        id: 'backend',
        async onComplete(request) {
          started.resolve(request.signal)
          request.signal?.addEventListener('abort', () => aborted.resolve(), { once: true })
          await aborted.promise
          return { content: null, finishReason: 'stop' }
        },
      }),
    ],
    models: [defineModel({ id: 'public', backend: 'backend', backendModelId: 'internal' })],
  })
  serveModelRuntimeRpc(runtime, serverRpc)
  const remoteRuntime = createRemoteModelRuntimeClient({ rpc: clientRpc })
  const resolved = await remoteRuntime.resolveModel('public')
  const controller = new AbortController()

  const result = resolved!.backend.completeChat(
    chatRequest({ signal: controller.signal }),
    requestContext({ signal: controller.signal }),
  )
  await started.promise
  controller.abort(new Error('stop request'))

  await expect(result).rejects.toThrow('stop request')
  await aborted.promise

  serverRpc.close?.()
  clientRpc.close?.()
})

test('message port runtime RPC cancels streams when the iterator closes', async () => {
  const { port1, port2 } = new MessageChannel()
  const serverRpc = createMessagePortModelRuntimeRpcEndpoint(port1)
  const clientRpc = createMessagePortModelRuntimeRpcEndpoint(port2)
  const aborted = deferred<void>()
  const runtime = createModelRuntime({
    backends: [
      mockBackend({
        id: 'backend',
        onStream: async function* (request) {
          yield { type: 'content_delta', delta: 'first' }
          request.signal?.addEventListener('abort', () => aborted.resolve(), { once: true })
          await aborted.promise
        },
      }),
    ],
    models: [defineModel({ id: 'public', backend: 'backend', backendModelId: 'internal' })],
  })
  serveModelRuntimeRpc(runtime, serverRpc)
  const remoteRuntime = createRemoteModelRuntimeClient({ rpc: clientRpc })
  const resolved = await remoteRuntime.resolveModel('public')
  const iterator = resolved!.backend.streamChat!(
    chatRequest(),
    requestContext(),
  )[Symbol.asyncIterator]()

  expect(await iterator.next()).toEqual({
    value: { type: 'content_delta', delta: 'first' },
    done: false,
  })
  await iterator.return?.()

  await aborted.promise

  serverRpc.close?.()
  clientRpc.close?.()
})

function mockBackend(options: {
  id?: string
  text?: string
  capabilities?: GatewayBackend['capabilities']
  onComplete?: (request: GatewayChatRequest) => GatewayChatResult | Promise<GatewayChatResult>
  onStream?: (request: GatewayChatRequest) => AsyncIterable<GatewayChatStreamEvent>
  supports?: GatewayBackend['supports']
} = {}): GatewayBackend {
  const capabilities = options.capabilities ?? {
    inputModalities: ['text'],
    outputModalities: ['text'],
    features: ['streaming', 'tool_calls', 'structured_outputs'],
  }
  return {
    id: options.id ?? 'mock',
    capabilities,
    getModelInfo(modelId) {
      return {
        id: modelId ?? options.id ?? 'mock',
        capabilities,
      }
    },
    supports: options.supports,
    async completeChat(request) {
      const result = options.onComplete ? await options.onComplete(request) : undefined
      return result ?? {
        content: options.text ?? 'ok',
        finishReason: 'stop',
      }
    },
    async *streamChat(request): AsyncIterable<GatewayChatStreamEvent> {
      if (options.onStream) {
        yield* options.onStream(request)
        return
      }
      yield {
        type: 'content_delta',
        delta: options.text ?? 'ok',
      }
      yield {
        type: 'finish',
        finishReason: 'stop',
      }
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

async function readSse(response: Response): Promise<string[]> {
  const text = await response.text()
  return text
    .split('\n\n')
    .map((event) => event.trim())
    .filter(Boolean)
    .map((event) => event.replace(/^data: /, ''))
}

function chatRequest(options: { signal?: AbortSignal } = {}): GatewayChatRequest {
  return {
    model: 'public',
    messages: [{ role: 'user', content: 'hi', raw: { role: 'user', content: 'hi' } }],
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
    signal: options.signal,
    raw: {
      model: 'public',
      messages: [{ role: 'user', content: 'hi' }],
    },
  }
}

function requestContext(options: { signal?: AbortSignal } = {}): GatewayRequestContext {
  return {
    requestId: 'test-request',
    model: 'internal',
    publicModelId: 'public',
    backendId: 'backend',
    backendModelId: 'internal',
    signal: options.signal,
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}
