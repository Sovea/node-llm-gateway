import { createModelRegistry } from './model-registry'
import type {
  GatewayBackend,
  GatewayChatRequest,
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayModelRuntime,
  GatewayModelRuntimeStatus,
  GatewayRequestContext,
  ModelInfo,
  ModelRegistry,
  ResolvedModel,
} from './types'
import { GatewayError } from './types'

export interface GatewayRuntimeTransport {
  request<T = unknown>(message: GatewayRuntimeRequest, options?: { signal?: AbortSignal }): Promise<T>
  stream<T = unknown>(message: GatewayRuntimeRequest, options?: { signal?: AbortSignal }): AsyncIterable<T>
  close?(): Promise<void> | void
}

export interface GatewayRuntimeServerTransport {
  expose(handler: GatewayRuntimeTransportHandler): () => void
}

export interface GatewayRuntimeTransportHandler {
  request(message: GatewayRuntimeRequest, options?: { signal?: AbortSignal }): Promise<unknown>
  stream(message: GatewayRuntimeRequest, options?: { signal?: AbortSignal }): AsyncIterable<unknown>
}

export type GatewayRuntimeRequest =
  | { method: 'listModels' }
  | { method: 'getModelInfo'; modelId: string }
  | { method: 'load'; modelId: string }
  | { method: 'unload'; modelId: string }
  | { method: 'status' }
  | {
    method: 'completeChat'
    modelId: string
    request: GatewayChatRequest
    context: GatewayRequestContext
  }
  | {
    method: 'streamChat'
    modelId: string
    request: GatewayChatRequest
    context: GatewayRequestContext
  }
  | { method: 'dispose' }

export interface RemoteModelRuntimeOptions {
  transport: GatewayRuntimeTransport
}

export function createRemoteModelRuntime(options: RemoteModelRuntimeOptions): GatewayModelRuntime {
  return new RemoteModelRuntime(options)
}

export class RemoteModelRuntime implements GatewayModelRuntime {
  private registrySnapshot: ModelRegistry = createModelRegistry({ models: [] })
  private readonly modelInfoSnapshot = new Map<string, ModelInfo>()

  constructor(private readonly options: RemoteModelRuntimeOptions) {}

  get registry(): ModelRegistry {
    return this.registrySnapshot
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    const models = await this.options.transport.request<ModelInfo[]>({ method: 'listModels' })
    this.replaceSnapshot(models)
    return models
  }

  async resolveModel(modelId: string): Promise<ResolvedModel | undefined> {
    const info = await this.options.transport.request<ModelInfo | undefined>({
      method: 'getModelInfo',
      modelId,
    })
    if (!info) {
      return undefined
    }

    this.updateSnapshot(info)
    return {
      id: info.id,
      requestedId: modelId,
      backendId: 'remote',
      backendModelId: info.id,
      backend: createRemoteBackend({
        transport: this.options.transport,
        modelId: info.id,
        info,
        disposeTransport: false,
      }),
      info,
    }
  }

  async load(modelId: string, options?: { signal?: AbortSignal }): Promise<ModelInfo> {
    const info = await this.options.transport.request<ModelInfo>({ method: 'load', modelId }, options)
    this.updateSnapshot(info)
    return info
  }

  unload(modelId: string): Promise<void> {
    return this.options.transport.request<void>({ method: 'unload', modelId })
  }

  async status(): Promise<readonly GatewayModelRuntimeStatus[]> {
    const statuses = await this.options.transport.request<GatewayModelRuntimeStatus[]>({ method: 'status' })
    this.replaceSnapshot(statuses.map((status) => status.info))
    return statuses
  }

  async dispose(): Promise<void> {
    await this.options.transport.request({ method: 'dispose' })
    await this.options.transport.close?.()
  }

  private replaceSnapshot(models: readonly ModelInfo[]): void {
    this.modelInfoSnapshot.clear()
    for (const info of models) {
      this.modelInfoSnapshot.set(info.id, info)
    }
    this.rebuildRegistrySnapshot()
  }

  private updateSnapshot(info: ModelInfo): void {
    this.modelInfoSnapshot.set(info.id, info)
    this.rebuildRegistrySnapshot()
  }

  private rebuildRegistrySnapshot(): void {
    this.registrySnapshot = createModelRegistry({
      models: Array.from(this.modelInfoSnapshot.values()).map((info) => ({
        id: info.id,
        backend: createRemoteBackend({
          transport: this.options.transport,
          modelId: info.id,
          info,
          disposeTransport: false,
        }),
        backendModelId: info.id,
      })),
    })
  }
}

export interface RemoteBackendOptions {
  transport: GatewayRuntimeTransport
  modelId: string
  info?: ModelInfo
  disposeTransport?: boolean
}

export function createRemoteBackend(options: RemoteBackendOptions): GatewayBackend {
  const info = options.info ?? { id: options.modelId, ownedBy: 'remote' }
  return {
    id: options.modelId,
    capabilities: info.capabilities ?? {
      inputModalities: ['text', 'image', 'audio', 'file'],
      outputModalities: ['text'],
      features: ['streaming', 'tool_calls', 'structured_outputs'],
    },
    getModelInfo() {
      return info
    },
    load(loadOptions) {
      return options.transport.request<ModelInfo>(
        { method: 'load', modelId: options.modelId },
        { signal: loadOptions?.signal },
      )
    },
    unload() {
      return options.transport.request<void>({ method: 'unload', modelId: options.modelId })
    },
    completeChat(request, context) {
      return options.transport.request<GatewayChatResult>(
        {
          method: 'completeChat',
          modelId: options.modelId,
          request,
          context,
        },
        { signal: context.signal },
      )
    },
    streamChat(request, context) {
      return options.transport.stream<GatewayChatStreamEvent>(
        {
          method: 'streamChat',
          modelId: options.modelId,
          request,
          context,
        },
        { signal: context.signal },
      )
    },
    dispose() {
      if (options.disposeTransport === false) {
        return undefined
      }
      return options.transport.close?.()
    },
  }
}

export function exposeModelRuntime(
  runtime: GatewayModelRuntime,
  transport: GatewayRuntimeServerTransport,
): () => void {
  return transport.expose(createRuntimeTransportHandler(runtime))
}

export function createInMemoryRuntimeTransport(): GatewayRuntimeTransport & GatewayRuntimeServerTransport {
  let activeHandler: GatewayRuntimeTransportHandler | undefined
  return {
    expose(handler) {
      activeHandler = handler
      return () => {
        if (activeHandler === handler) {
          activeHandler = undefined
        }
      }
    },
    async request<T = unknown>(message: GatewayRuntimeRequest, options?: { signal?: AbortSignal }): Promise<T> {
      if (!activeHandler) {
        throw new Error('No runtime transport handler exposed')
      }
      return await activeHandler.request(message, options) as T
    },
    stream<T = unknown>(message: GatewayRuntimeRequest, options?: { signal?: AbortSignal }): AsyncIterable<T> {
      if (!activeHandler) {
        throw new Error('No runtime transport handler exposed')
      }
      return activeHandler.stream(message, options) as AsyncIterable<T>
    },
    close() {
      activeHandler = undefined
    },
  }
}

function createRuntimeTransportHandler(runtime: GatewayModelRuntime): GatewayRuntimeTransportHandler {
  return {
    async request(message, options) {
      switch (message.method) {
        case 'listModels':
          return await runtime.listModels()
        case 'getModelInfo': {
          const resolved = await runtime.resolveModel(message.modelId)
          return resolved?.info
        }
        case 'load':
          return await runtime.load(message.modelId, options)
        case 'unload':
          await runtime.unload(message.modelId)
          return undefined
        case 'status':
          return await runtime.status()
        case 'completeChat':
          return await completeWithRuntime(runtime, message, options)
        case 'dispose':
          await runtime.dispose()
          return undefined
        case 'streamChat':
          throw new Error('Use transport.stream for streamChat messages')
      }
    },
    stream(message, options) {
      if (message.method !== 'streamChat') {
        throw new Error(`Message "${message.method}" does not produce a stream`)
      }
      return streamWithRuntime(runtime, message, options)
    },
  }
}

async function completeWithRuntime(
  runtime: GatewayModelRuntime,
  message: Extract<GatewayRuntimeRequest, { method: 'completeChat' }>,
  options?: { signal?: AbortSignal },
): Promise<GatewayChatResult> {
  const resolved = await requireRemoteResolvedModel(runtime, message.modelId)
  return resolved.backend.completeChat(
    { ...message.request, model: resolved.backendModelId, signal: options?.signal ?? message.request.signal },
    {
      ...message.context,
      model: resolved.backendModelId,
      publicModelId: resolved.id,
      backendId: resolved.backendId,
      backendModelId: resolved.backendModelId,
      signal: options?.signal ?? message.context.signal,
    },
  )
}

async function* streamWithRuntime(
  runtime: GatewayModelRuntime,
  message: Extract<GatewayRuntimeRequest, { method: 'streamChat' }>,
  options?: { signal?: AbortSignal },
): AsyncIterable<GatewayChatStreamEvent> {
  const resolved = await requireRemoteResolvedModel(runtime, message.modelId)
  if (!resolved.backend.streamChat) {
    throw new GatewayError(`Model does not support streaming: ${message.modelId}`, {
      status: 400,
      code: 'unsupported_request',
    })
  }

  yield* resolved.backend.streamChat(
    { ...message.request, model: resolved.backendModelId, signal: options?.signal ?? message.request.signal },
    {
      ...message.context,
      model: resolved.backendModelId,
      publicModelId: resolved.id,
      backendId: resolved.backendId,
      backendModelId: resolved.backendModelId,
      signal: options?.signal ?? message.context.signal,
    },
  )
}

async function requireRemoteResolvedModel(
  runtime: GatewayModelRuntime,
  modelId: string,
): Promise<ResolvedModel> {
  const resolved = await runtime.resolveModel(modelId)
  if (!resolved) {
    throw new GatewayError(`Model not found: ${modelId}`, {
      status: 400,
      code: 'model_not_found',
    })
  }
  return resolved
}
