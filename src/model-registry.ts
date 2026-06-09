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

export type ModelRegistryModelConfig =
  | NodeLlamaCppModelRegistryConfig
  | ModelRegistryModelFactoryConfig

export interface NodeLlamaCppModelRegistryConfig {
  id: string
  source: string
  aliases?: readonly string[]
  resolve?: ModelFileResolveOptions
  modelOptions?: Omit<LlamaModelOptions, 'modelPath'>
  contextOptions?: LlamaContextOptions
  chatSessionOptions?: Omit<LlamaChatSessionOptions, 'contextSequence'>
}

export interface ModelRegistryModelFactoryConfig {
  kind: 'model-factory'
  info: ModelInfo
  preload?: boolean
  load(): GatewayModel | LoadedRegistryModel | Promise<GatewayModel | LoadedRegistryModel>
}

export interface LoadedRegistryModel {
  model: GatewayModel
  resources?: readonly unknown[]
}

interface PreparedModelRecord {
  readonly info: ModelInfo
  readonly preload: boolean
  readonly load: () => Promise<LoadedModel>
  loaded?: LoadedModel
  loadPromise?: Promise<LoadedModel>
}

interface LoadedModel {
  readonly model: GatewayModel
  readonly resources: readonly unknown[]
}

export function nodeLlamaCppModel(options: NodeLlamaCppModelRegistryConfig): NodeLlamaCppModelRegistryConfig {
  return options
}

export function modelRegistryEntry(options: ModelRegistryModelFactoryConfig): ModelRegistryModelFactoryConfig {
  return options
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
    records.push(await prepareModelRecord(definition, options))
  }

  const registry = new DefaultModelRegistry(records)
  await registry.preload(options.preload)
  await registry.preload(records
    .filter((record) => record.preload)
    .map((record) => record.info.id))
  return registry
}

function normalizeModelDefinitions(models: readonly ModelRegistryModelConfig[]): readonly ModelRegistryModelConfig[] {
  if (models.length === 0) {
    throw new GatewayConfigurationError('At least one model must be declared')
  }

  const seen = new Map<string, string>()
  for (const definition of models) {
    const info = getModelInfo(definition)
    assertModelKey(info.id, 'model id')
    addModelKey(seen, info.id, info.id)

    for (const alias of info.aliases ?? []) {
      assertModelKey(alias, `alias for model ${info.id}`)
      addModelKey(seen, alias, info.id)
    }
  }

  return models
}

async function prepareModelRecord(
  definition: ModelRegistryModelConfig,
  options: CreateModelRegistryOptions,
): Promise<PreparedModelRecord> {
  if (isModelFactoryConfig(definition)) {
    return {
      info: definition.info,
      preload: definition.preload === true,
      load: async () => normalizeLoadedModel(await definition.load()),
    }
  }

  const modelPath = await resolveModelFile({
    ...options.resolve,
    ...definition.resolve,
    source: definition.source,
    cacheDir: options.cacheDir,
  })

  return {
    info: {
      id: definition.id,
      ...(definition.aliases ? { aliases: definition.aliases } : {}),
    },
    preload: false,
    load: () => createLoadedNodeLlamaCppModel(definition, modelPath, options.llamaOptions),
  }
}

async function createLoadedNodeLlamaCppModel(
  definition: NodeLlamaCppModelRegistryConfig,
  modelPath: string,
  llamaOptions: LlamaOptions | undefined,
): Promise<LoadedModel> {
  const resources: unknown[] = []

  try {
    const { getLlama, LlamaChatSession } = await import('node-llama-cpp')
    const llama = await getLlama(llamaOptions)
    const llamaModel = await llama.loadModel({
      ...definition.modelOptions,
      modelPath,
    })
    resources.push(llamaModel)

    const context = await llamaModel.createContext(definition.contextOptions)
    resources.push(context)

    const contextSequence = context.getSequence()
    resources.push(contextSequence)

    const session = new LlamaChatSession({
      ...definition.chatSessionOptions,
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

function normalizeLoadedModel(value: GatewayModel | LoadedRegistryModel): LoadedModel {
  if (isLoadedRegistryModel(value)) {
    return {
      model: value.model,
      resources: value.resources ?? [],
    }
  }

  return {
    model: value,
    resources: [],
  }
}

function isLoadedRegistryModel(value: GatewayModel | LoadedRegistryModel): value is LoadedRegistryModel {
  return typeof value === 'object'
    && value !== null
    && 'model' in value
    && typeof value.model === 'object'
    && value.model !== null
}

function getModelInfo(definition: ModelRegistryModelConfig): ModelInfo {
  if (isModelFactoryConfig(definition)) {
    return definition.info
  }

  return {
    id: definition.id,
    ...(definition.aliases ? { aliases: definition.aliases } : {}),
  }
}

function isModelFactoryConfig(definition: ModelRegistryModelConfig): definition is ModelRegistryModelFactoryConfig {
  return 'kind' in definition && definition.kind === 'model-factory'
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

class DefaultModelRegistry implements ModelRegistry {
  private readonly records = new Map<string, PreparedModelRecord>()
  private readonly lookup = new Map<string, PreparedModelRecord>()

  constructor(records: readonly PreparedModelRecord[]) {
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

    record.loadPromise ??= record.load().then((loaded) => {
      record.loaded = loaded
      return loaded
    }, (error: unknown) => {
      record.loadPromise = undefined
      throw error
    })

    return record.loadPromise
  }
}

function serializeGatewayModel(model: GatewayModel): GatewayModel {
  const mutex = new AsyncMutex()

  return {
    ...(model.capabilities ? { capabilities: model.capabilities } : {}),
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
