import { resolveLlamaCppArtifacts } from '../../artifacts/llama-cpp'
import type {
  GatewayBackend,
  GatewayBackendCapabilities,
  GatewayChatRequest,
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayRequestContext,
  ModelInfo,
} from '../../types'
import { defaultCapabilities, defaultHost, defaultStartupTimeoutMs } from './constants'
import { OpenAICompatibleUpstreamBackend } from '../upstreams/openai-compatible/index'
import { LlamaCppServerClient } from './client'
import { LlamaCppServerProcess } from './process'
import type {
  LlamaCppServerManagedBackendOptions,
  LlamaCppServerRemoteBackendOptions,
} from './types'

export function createManagedBackend(options: LlamaCppServerManagedBackendOptions): GatewayBackend {
  return new LlamaCppServerBackend(options)
}

export function createRemoteBackend(options: LlamaCppServerRemoteBackendOptions): GatewayBackend {
  return new LlamaCppServerRemoteBackend(options)
}

class LlamaCppServerRemoteBackend implements GatewayBackend {
  readonly id: string
  readonly capabilities: GatewayBackendCapabilities
  private readonly backend: OpenAICompatibleUpstreamBackend
  private capabilitiesPromise?: Promise<GatewayBackendCapabilities>

  constructor(private readonly options: LlamaCppServerRemoteBackendOptions) {
    this.id = options.id
    this.capabilities = typeof options.capabilities === 'object'
      ? options.capabilities
      : defaultCapabilities
    this.backend = new OpenAICompatibleUpstreamBackend({
      id: options.id,
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      headers: options.headers,
      fetch: options.fetch,
      capabilities: this.capabilities,
      extraBody: options.extraBody,
    })
  }

  getModelInfo(modelId?: string): ModelInfo {
    return {
      ...this.backend.getModelInfo(modelId),
      id: modelId ?? this.id,
      aliases: this.options.aliases,
      capabilities: this.capabilities,
    }
  }

  async load(): Promise<ModelInfo> {
    if (this.options.capabilities === undefined || this.options.capabilities === 'auto') {
      this.capabilitiesPromise ??= new LlamaCppServerClient({
        baseUrl: this.options.baseUrl,
        headers: this.options.headers,
        apiKey: this.options.apiKey,
        fetch: this.options.fetch,
      }).probeCapabilities().catch(() => defaultCapabilities)
      await this.capabilitiesPromise
    }
    return this.getModelInfo()
  }

  completeChat(request: GatewayChatRequest, context: GatewayRequestContext): Promise<GatewayChatResult> {
    return this.backend.completeChat(request, context)
  }

  streamChat(request: GatewayChatRequest, context: GatewayRequestContext): AsyncIterable<GatewayChatStreamEvent> {
    return this.backend.streamChat(request, context)
  }
}

class LlamaCppServerBackend implements GatewayBackend {
  readonly id: string
  readonly capabilities: GatewayBackendCapabilities
  private process?: LlamaCppServerProcess
  private backend?: OpenAICompatibleUpstreamBackend
  private loadPromise?: Promise<ModelInfo>

  constructor(private readonly options: LlamaCppServerManagedBackendOptions) {
    this.id = options.id
    this.capabilities = typeof options.capabilities === 'object'
      ? options.capabilities
      : defaultCapabilities
  }

  getModelInfo(modelId?: string): ModelInfo {
    return {
      id: modelId ?? this.id,
      name: modelId ?? this.id,
      ownedBy: 'local',
      aliases: this.options.aliases,
      capabilities: this.capabilities,
      metadata: {
        backend: 'llama-cpp-server',
      },
    }
  }

  async load(): Promise<ModelInfo> {
    this.loadPromise ??= this.start()
    return this.loadPromise
  }

  async unload(): Promise<void> {
    await this.dispose()
  }

  async completeChat(request: GatewayChatRequest, context: GatewayRequestContext): Promise<GatewayChatResult> {
    await this.load()
    this.process?.assertRunning()
    return this.backend!.completeChat(request, context)
  }

  async *streamChat(request: GatewayChatRequest, context: GatewayRequestContext): AsyncIterable<GatewayChatStreamEvent> {
    await this.load()
    this.process?.assertRunning()
    yield* this.backend!.streamChat(request, context)
  }

  async dispose(): Promise<void> {
    this.loadPromise = undefined
    const process = this.process
    this.process = undefined
    this.backend = undefined
    await process?.dispose()
  }

  private async start(): Promise<ModelInfo> {
    const artifacts = await resolveLlamaCppArtifacts(this.options.artifacts, {
      cacheDir: this.options.cacheDir,
    })
    const apiKey = this.options.apiKey === 'auto'
      ? createInternalApiKey()
      : this.options.apiKey
    const process = new LlamaCppServerProcess({
      binaryPath: this.options.binaryPath,
      modelPath: artifacts.model.path,
      mmprojPath: artifacts.mmproj?.path,
      args: this.options.args,
      cwd: this.options.cwd,
      env: this.options.env,
      host: this.options.host ?? defaultHost,
      port: this.options.port ?? 'auto',
      startupTimeoutMs: this.options.startupTimeoutMs ?? defaultStartupTimeoutMs,
      apiKey,
    })

    const baseUrl = await process.start()
    this.process = process
    this.backend = new OpenAICompatibleUpstreamBackend({
      id: this.id,
      baseUrl,
      apiKey,
      capabilities: this.capabilities,
      extraBody: this.options.extraBody,
    })
    return {
      ...this.getModelInfo(),
      path: artifacts.model.path,
      metadata: {
        ...this.getModelInfo().metadata,
        modelPath: artifacts.model.path,
        mmprojPath: artifacts.mmproj?.path,
      },
    }
  }
}

function createInternalApiKey(): string {
  return `llama_${crypto.randomUUID().replace(/-/g, '')}`
}
