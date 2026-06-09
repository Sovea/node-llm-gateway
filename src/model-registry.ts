import type {
  LlamaChatSessionOptions,
  LlamaContextOptions,
  LlamaModelOptions,
  LlamaOptions,
  ResolveModelFileOptions as NodeResolveModelFileOptions,
} from 'node-llama-cpp'
import { createNodeLlamaCppModel } from './adapters/node-llama-cpp'
import { GatewayConfigurationError } from './types'
import type {
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayModel,
  ModelInfo,
  ModelRegistry,
} from './types'

export interface ResolveModelFileOptions extends Omit<NodeResolveModelFileOptions, 'directory'> {
  source: string
  cacheDir?: string
}

export type ModelFileResolveOptions = Omit<ResolveModelFileOptions, 'source' | 'cacheDir'>

export interface CreateModelRegistryOptions {
  cacheDir?: string
  models: readonly ModelRegistryModelConfig[]
  preload?: true | readonly string[]
  resolve?: ModelFileResolveOptions
  llamaOptions?: LlamaOptions
}

export interface ModelRegistryModelConfig {
  id: string
  source: string
  aliases?: readonly string[]
  resolve?: ModelFileResolveOptions
  modelOptions?: Omit<LlamaModelOptions, 'modelPath'>
  contextOptions?: LlamaContextOptions
  chatSessionOptions?: Omit<LlamaChatSessionOptions, 'contextSequence'>
}

interface PreparedModelRecord {
  readonly info: ModelInfo
  readonly definition: ModelRegistryModelConfig
  readonly modelPath: string
  loaded?: LoadedModel
  loadPromise?: Promise<LoadedModel>
}

interface LoadedModel {
  readonly model: GatewayModel
  readonly resources: readonly unknown[]
}

export async function resolveModelFile(options: ResolveModelFileOptions): Promise<string> {
  const { source, cacheDir, ...resolveOptions } = options
  const { resolveModelFile: resolveNodeLlamaCppModelFile } = await import('node-llama-cpp')

  return resolveNodeLlamaCppModelFile(source, {
    ...resolveOptions,
    directory: cacheDir,
    cli: resolveOptions.cli ?? false,
  })
}

export async function createModelRegistry(options: CreateModelRegistryOptions): Promise<ModelRegistry> {
  const definitions = normalizeModelDefinitions(options.models)
  const records: PreparedModelRecord[] = []

  for (const definition of definitions) {
    records.push({
      info: {
        id: definition.id,
        ...(definition.aliases ? { aliases: definition.aliases } : {}),
      },
      definition,
      modelPath: await resolveModelFile({
        ...options.resolve,
        ...definition.resolve,
        source: definition.source,
        cacheDir: options.cacheDir,
      }),
    })
  }

  const registry = new NodeLlamaCppModelRegistry(records, options.llamaOptions)
  await registry.preload(options.preload)
  return registry
}

function normalizeModelDefinitions(models: readonly ModelRegistryModelConfig[]): readonly ModelRegistryModelConfig[] {
  if (models.length === 0) {
    throw new GatewayConfigurationError('At least one model must be declared')
  }

  const seen = new Map<string, string>()
  for (const definition of models) {
    assertModelKey(definition.id, 'model id')
    addModelKey(seen, definition.id, definition.id)

    for (const alias of definition.aliases ?? []) {
      assertModelKey(alias, `alias for model ${definition.id}`)
      addModelKey(seen, alias, definition.id)
    }
  }

  return models
}

function assertModelKey(value: string, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new GatewayConfigurationError(`${label} must be a non-empty string`)
  }
}

function addModelKey(seen: Map<string, string>, key: string, modelId: string): void {
  const existing = seen.get(key)
  if (existing) {
    throw new GatewayConfigurationError(`Duplicate model id or alias "${key}" for models "${existing}" and "${modelId}"`)
  }

  seen.set(key, modelId)
}

class NodeLlamaCppModelRegistry implements ModelRegistry {
  private readonly records = new Map<string, PreparedModelRecord>()
  private readonly lookup = new Map<string, PreparedModelRecord>()

  constructor(records: readonly PreparedModelRecord[], private readonly llamaOptions?: LlamaOptions) {
    for (const record of records) {
      this.records.set(record.info.id, record)
      this.lookup.set(record.info.id, record)

      for (const alias of record.info.aliases ?? []) {
        this.lookup.set(alias, record)
      }
    }
  }

  async preload(preload: true | readonly string[] | undefined): Promise<void> {
    if (preload === undefined) {
      return
    }

    const modelIds = preload === true
      ? Array.from(this.records.keys())
      : preload

    await Promise.all(modelIds.map(async (modelId) => {
      const model = await this.getModel(modelId)
      if (!model) {
        throw new GatewayConfigurationError(`Cannot preload unknown model: ${modelId}`)
      }
    }))
  }

  async getModel(modelId: string): Promise<GatewayModel | undefined> {
    const record = this.lookup.get(modelId)
    if (!record) {
      return undefined
    }

    return (await this.loadRecord(record)).model
  }

  listModels(): readonly ModelInfo[] {
    return Array.from(this.records.values()).map((record) => record.info)
  }

  async dispose(): Promise<void> {
    const loadedModels = Array.from(this.records.values()).flatMap((record) => record.loaded ? [record.loaded] : [])
    await disposeResources(loadedModels.flatMap((loaded) => loaded.resources))
  }

  private loadRecord(record: PreparedModelRecord): Promise<LoadedModel> {
    if (record.loaded) {
      return Promise.resolve(record.loaded)
    }

    record.loadPromise ??= this.createLoadedModel(record).then((loaded) => {
      record.loaded = loaded
      return loaded
    }, (error: unknown) => {
      record.loadPromise = undefined
      throw error
    })

    return record.loadPromise
  }

  private async createLoadedModel(record: PreparedModelRecord): Promise<LoadedModel> {
    const resources: unknown[] = []

    try {
      const { getLlama, LlamaChatSession } = await import('node-llama-cpp')
      const llama = await getLlama(this.llamaOptions)
      const llamaModel = await llama.loadModel({
        ...record.definition.modelOptions,
        modelPath: record.modelPath,
      })
      resources.push(llamaModel)

      const context = await llamaModel.createContext(record.definition.contextOptions)
      resources.push(context)

      const contextSequence = context.getSequence()
      resources.push(contextSequence)

      const session = new LlamaChatSession({
        ...record.definition.chatSessionOptions,
        contextSequence,
      })
      resources.push(session)

      return {
        model: serializeGatewayModel(createNodeLlamaCppModel({ session })),
        resources,
      }
    } catch (error) {
      await disposeResourcesIgnoringErrors(resources)
      throw error
    }
  }
}

function serializeGatewayModel(model: GatewayModel): GatewayModel {
  const mutex = new AsyncMutex()

  return {
    completeChat(request) {
      return mutex.run(() => model.completeChat(request))
    },
    streamChat(request) {
      return mutex.iterate(() => {
        if (model.streamChat) {
          return model.streamChat(request)
        }

        return streamFromComplete(model.completeChat(request))
      })
    },
  }
}

async function* streamFromComplete(resultPromise: Promise<GatewayChatResult>): AsyncIterable<GatewayChatStreamEvent> {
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

class AsyncMutex {
  private queue = Promise.resolve()

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.queue
    let release!: () => void
    this.queue = new Promise<void>((resolve) => {
      release = resolve
    })

    await previous.catch(() => undefined)
    try {
      return await operation()
    } finally {
      release()
    }
  }

  async *iterate<T>(operation: () => AsyncIterable<T>): AsyncIterable<T> {
    const previous = this.queue
    let release!: () => void
    this.queue = new Promise<void>((resolve) => {
      release = resolve
    })

    await previous.catch(() => undefined)
    try {
      yield* operation()
    } finally {
      release()
    }
  }
}

async function disposeResourcesIgnoringErrors(resources: readonly unknown[]): Promise<void> {
  try {
    await disposeResources(resources)
  } catch {}
}

async function disposeResources(resources: readonly unknown[]): Promise<void> {
  let firstError: unknown

  for (const resource of resources.slice().reverse()) {
    if (!isDisposable(resource)) {
      continue
    }

    try {
      await resource.dispose()
    } catch (error) {
      firstError ??= error
    }
  }

  if (firstError) {
    throw firstError
  }
}

function isDisposable(value: unknown): value is { dispose(): unknown } {
  return typeof value === 'object'
    && value !== null
    && 'dispose' in value
    && typeof value.dispose === 'function'
}
