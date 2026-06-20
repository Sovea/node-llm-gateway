import { createModelRegistry } from '../model-registry'
import type {
  GatewayModelRuntime,
  GatewayModelRuntimeStatus,
  ModelInfo,
  ModelRegistry,
  ResolvedModel,
} from '../types'
import { createRemoteBackend } from './remote-backend'
import type {
  RemoteModelRuntimeClientOptions,
  RemoteModelRuntimeOptions,
} from './types'
import { rpcClientFromOptions } from './types'

export function createRemoteModelRuntimeClient(
  options: RemoteModelRuntimeClientOptions | RemoteModelRuntimeOptions,
): GatewayModelRuntime {
  return new RemoteModelRuntime(options)
}

/** @deprecated Use createRemoteModelRuntimeClient. */
export function createRemoteModelRuntime(options: RemoteModelRuntimeOptions): GatewayModelRuntime {
  return createRemoteModelRuntimeClient(options)
}

export class RemoteModelRuntime implements GatewayModelRuntime {
  private readonly rpc: ReturnType<typeof rpcClientFromOptions>
  private registrySnapshot: ModelRegistry = createModelRegistry({ models: [] })
  private readonly modelInfoSnapshot = new Map<string, ModelInfo>()

  constructor(options: RemoteModelRuntimeClientOptions | RemoteModelRuntimeOptions) {
    this.rpc = rpcClientFromOptions(options)
  }

  get registry(): ModelRegistry {
    return this.registrySnapshot
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    const models = await this.rpc.request<ModelInfo[]>({ method: 'listModels' })
    this.replaceSnapshot(models)
    return models
  }

  async resolveModel(modelId: string): Promise<ResolvedModel | undefined> {
    const info = await this.rpc.request<ModelInfo | undefined>({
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
        rpc: this.rpc,
        modelId: info.id,
        info,
        disposeRpc: false,
      }),
      info,
    }
  }

  async load(modelId: string, options?: { signal?: AbortSignal }): Promise<ModelInfo> {
    const info = await this.rpc.request<ModelInfo>({ method: 'load', modelId }, options)
    this.updateSnapshot(info)
    return info
  }

  unload(modelId: string): Promise<void> {
    return this.rpc.request<void>({ method: 'unload', modelId })
  }

  async status(): Promise<readonly GatewayModelRuntimeStatus[]> {
    const statuses = await this.rpc.request<GatewayModelRuntimeStatus[]>({ method: 'status' })
    this.replaceSnapshot(statuses.map((status) => status.info))
    return statuses
  }

  async dispose(): Promise<void> {
    await this.rpc.request({ method: 'dispose' })
    await this.rpc.close?.()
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
          rpc: this.rpc,
          modelId: info.id,
          info,
          disposeRpc: false,
        }),
        backendModelId: info.id,
      })),
    })
  }
}
