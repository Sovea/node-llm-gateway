import { createModelRegistry } from './model-registry'
import type {
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayModelRuntime,
  GatewayModelRuntimeStatus,
  ModelBinding,
  ModelInfo,
  ModelRegistry,
  ResolvedModel,
  GatewayBackend,
} from './types'
import { GatewayError } from './types'

export interface CreateModelRuntimeOptions {
  backends: readonly GatewayBackend[] | Record<string, GatewayBackend>
  models: readonly ModelBinding[]
  hooks?: GatewayModelRuntimeHooks
}

export interface GatewayModelRuntimeHooks {
  onEvent?: (event: GatewayModelRuntimeEvent) => void
}

export type GatewayModelRuntimeEvent =
  | {
    type: 'model_loading'
    modelId: string
    backendId: string
    backendModelId: string
  }
  | {
    type: 'model_loaded'
    modelId: string
    backendId: string
    backendModelId: string
    info: ModelInfo
  }
  | {
    type: 'model_unloaded'
    modelId: string
    backendId: string
    backendModelId: string
  }
  | {
    type: 'error'
    modelId?: string
    backendId?: string
    error: Error
  }

export function createModelRuntime(options: CreateModelRuntimeOptions): GatewayModelRuntime {
  return new DefaultModelRuntime(options)
}

export function createRuntimeFromRegistry(registry: ModelRegistry): GatewayModelRuntime {
  return new RegistryModelRuntime(registry)
}

export async function requireResolvedModel(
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

export async function* streamFromComplete(
  resultPromise: Promise<GatewayChatResult>,
): AsyncIterable<GatewayChatStreamEvent> {
  const result = await resultPromise

  if (result.content) {
    yield {
      type: 'content_delta',
      delta: result.content,
    }
  }

  for (const [index, toolCall] of (result.toolCalls ?? []).entries()) {
    yield {
      type: 'tool_call',
      index,
      toolCall,
    }
  }

  yield {
    type: 'finish',
    finishReason: result.finishReason,
    usage: result.usage,
  }
}

class DefaultModelRuntime implements GatewayModelRuntime {
  readonly registry: ModelRegistry
  private readonly loadedModels = new Set<string>()

  constructor(private readonly options: CreateModelRuntimeOptions) {
    this.registry = createModelRegistry({
      backends: options.backends,
      models: options.models,
    })
  }

  listModels(): readonly ModelInfo[] | Promise<readonly ModelInfo[]> {
    return this.registry.listModels()
  }

  resolveModel(modelId: string): ResolvedModel | undefined | Promise<ResolvedModel | undefined> {
    return this.registry.resolveModel(modelId)
  }

  async load(modelId: string, options: { signal?: AbortSignal } = {}): Promise<ModelInfo> {
    const resolved = await requireResolvedModel(this, modelId)
    this.options.hooks?.onEvent?.({
      type: 'model_loading',
      modelId: resolved.id,
      backendId: resolved.backendId,
      backendModelId: resolved.backendModelId,
    })

    try {
      const info = resolved.backend.load
        ? await resolved.backend.load({
            modelId: resolved.backendModelId,
            signal: options.signal,
          })
        : resolved.info
      this.loadedModels.add(resolved.id)
      const publicInfo = {
        ...resolved.info,
        ...info,
        id: resolved.id,
        metadata: {
          ...info.metadata,
          ...resolved.info.metadata,
          backendId: resolved.backendId,
          backendModelId: resolved.backendModelId,
        },
      }
      this.options.hooks?.onEvent?.({
        type: 'model_loaded',
        modelId: resolved.id,
        backendId: resolved.backendId,
        backendModelId: resolved.backendModelId,
        info: publicInfo,
      })
      return publicInfo
    } catch (error) {
      this.options.hooks?.onEvent?.({
        type: 'error',
        modelId: resolved.id,
        backendId: resolved.backendId,
        error: toError(error),
      })
      throw error
    }
  }

  async unload(modelId: string): Promise<void> {
    const resolved = await requireResolvedModel(this, modelId)
    await resolved.backend.unload?.({ modelId: resolved.backendModelId })
    this.loadedModels.delete(resolved.id)
    this.options.hooks?.onEvent?.({
      type: 'model_unloaded',
      modelId: resolved.id,
      backendId: resolved.backendId,
      backendModelId: resolved.backendModelId,
    })
  }

  async status(): Promise<readonly GatewayModelRuntimeStatus[]> {
    const models = await this.registry.listModels()
    return Promise.all(models.map(async (info) => {
      const resolved = await requireResolvedModel(this, info.id)
      return {
        id: resolved.id,
        backendId: resolved.backendId,
        backendModelId: resolved.backendModelId,
        loaded: this.loadedModels.has(resolved.id)
          ? true
          : resolved.backend.load
            ? false
            : null,
        info,
      }
    }))
  }

  async dispose(): Promise<void> {
    await this.registry.dispose?.()
  }
}

class RegistryModelRuntime implements GatewayModelRuntime {
  constructor(readonly registry: ModelRegistry) {}

  listModels(): readonly ModelInfo[] | Promise<readonly ModelInfo[]> {
    return this.registry.listModels()
  }

  resolveModel(modelId: string): ResolvedModel | undefined | Promise<ResolvedModel | undefined> {
    return this.registry.resolveModel(modelId)
  }

  async load(modelId: string, options: { signal?: AbortSignal } = {}): Promise<ModelInfo> {
    const resolved = await requireResolvedModel(this, modelId)
    return resolved.backend.load
      ? await resolved.backend.load({
          modelId: resolved.backendModelId,
          signal: options.signal,
        })
      : resolved.info
  }

  async unload(modelId: string): Promise<void> {
    const resolved = await requireResolvedModel(this, modelId)
    await resolved.backend.unload?.({ modelId: resolved.backendModelId })
  }

  async status(): Promise<readonly GatewayModelRuntimeStatus[]> {
    const models = await this.registry.listModels()
    return Promise.all(models.map(async (info) => {
      const resolved = await requireResolvedModel(this, info.id)
      return {
        id: resolved.id,
        backendId: resolved.backendId,
        backendModelId: resolved.backendModelId,
        loaded: resolved.backend.load ? false : null,
        info,
      }
    }))
  }

  async dispose(): Promise<void> {
    await this.registry.dispose?.()
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}
