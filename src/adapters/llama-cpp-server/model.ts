import { resolveLlamaCppArtifacts } from '../../artifacts/llama-cpp'
import type { ModelRegistryLoadContext } from '../../model-registry'
import { GatewayError } from '../../types'
import type {
  GatewayChatRequest,
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayModel,
  GatewayModelCapabilities,
  JsonObject,
} from '../../types'
import { defaultCapabilities, defaultHost, defaultStartupTimeoutMs } from './constants'
import { LlamaCppServerClient } from './client'
import { formatChatResult, formatMessage, getRequestInputModalities, isObject } from './format'
import { LlamaCppServerProcess } from './process'
import type {
  LlamaCppServerManagedModelOptions,
  LlamaCppServerRemoteModelOptions,
} from './types'

export async function createManagedModel(
  options: LlamaCppServerManagedModelOptions,
  context: ModelRegistryLoadContext,
): Promise<LlamaCppServerGatewayModel> {
  const artifacts = await resolveLlamaCppArtifacts(options.artifacts, {
    cacheDir: context.cacheDir,
  })
  const apiKey = options.apiKey === 'auto'
    ? createInternalApiKey()
    : options.apiKey
  const process = new LlamaCppServerProcess({
    binaryPath: options.binaryPath,
    modelPath: artifacts.model.path,
    mmprojPath: artifacts.mmproj?.path,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    host: options.host ?? defaultHost,
    port: options.port ?? 'auto',
    startupTimeoutMs: options.startupTimeoutMs ?? defaultStartupTimeoutMs,
    apiKey,
  })
  const baseUrl = await process.start()

  return new LlamaCppServerGatewayModel({
    client: new LlamaCppServerClient({
      baseUrl,
      apiKey,
    }),
    process,
    capabilities: options.capabilities,
    extraBody: options.extraBody,
  })
}

export function createRemoteModel(options: LlamaCppServerRemoteModelOptions): LlamaCppServerGatewayModel {
  return new LlamaCppServerGatewayModel({
    client: new LlamaCppServerClient({
      baseUrl: options.baseUrl,
      headers: options.headers,
      apiKey: options.apiKey,
      fetch: options.fetch,
    }),
    capabilities: options.capabilities,
    extraBody: options.extraBody,
  })
}

export class LlamaCppServerGatewayModel implements GatewayModel {
  private capabilitiesPromise?: Promise<GatewayModelCapabilities>

  constructor(private readonly options: {
    client: LlamaCppServerClient
    process?: LlamaCppServerProcess
    capabilities?: 'auto' | GatewayModelCapabilities
    extraBody?: JsonObject | ((request: GatewayChatRequest) => JsonObject)
  }) {}

  get capabilities(): GatewayModelCapabilities | undefined {
    return typeof this.options.capabilities === 'object'
      ? this.options.capabilities
      : undefined
  }

  async completeChat(request: GatewayChatRequest): Promise<GatewayChatResult> {
    this.options.process?.assertRunning()
    await this.assertSupportedRequest(request)
    const body = this.createRequestBody(request, false)
    const response = await this.withProcessErrorMapping(() => this.options.client.chat(body, {
      stream: false,
      signal: request.signal,
    }))

    return formatChatResult(response)
  }

  async *streamChat(request: GatewayChatRequest): AsyncIterable<GatewayChatStreamEvent> {
    this.options.process?.assertRunning()
    await this.assertSupportedRequest(request)
    const body = this.createRequestBody(request, true)
    try {
      yield* this.options.client.streamChat(body, {
        stream: true,
        signal: request.signal,
      })
    } catch (error) {
      this.options.process?.assertRunning()
      throw error
    }
  }

  async dispose(): Promise<void> {
    await this.options.process?.dispose()
  }

  private async assertSupportedRequest(request: GatewayChatRequest): Promise<void> {
    const capabilities = await this.getCapabilities()
    const requestedModalities = getRequestInputModalities(request)
    for (const modality of requestedModalities) {
      if (!capabilities.inputModalities.includes(modality)) {
        throw new GatewayError(`The selected llama-server model does not support ${modality} input`, {
          status: 400,
          code: 'unsupported_request',
        })
      }
    }
  }

  private async withProcessErrorMapping<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      this.options.process?.assertRunning()
      throw error
    }
  }

  private getCapabilities(): Promise<GatewayModelCapabilities> {
    if (typeof this.options.capabilities === 'object') {
      return Promise.resolve(this.options.capabilities)
    }

    this.capabilitiesPromise ??= this.options.client.probeCapabilities().catch(() => defaultCapabilities)
    return this.capabilitiesPromise
  }

  private createRequestBody(request: GatewayChatRequest, stream: boolean): JsonObject {
    const body = isObject(request.raw) ? { ...request.raw } : {}
    body.model = request.model
    body.messages = request.messages.map(formatMessage)
    body.stream = stream

    if (request.temperature !== undefined) {
      body.temperature = request.temperature
    }
    if (request.maxTokens !== undefined && body.max_tokens === undefined && body.max_completion_tokens === undefined) {
      body.max_tokens = request.maxTokens
    }

    const extraBody = typeof this.options.extraBody === 'function'
      ? this.options.extraBody(request)
      : this.options.extraBody

    return {
      ...body,
      ...(extraBody ?? {}),
    }
  }
}

function createInternalApiKey(): string {
  return `llama_${crypto.randomUUID().replace(/-/g, '')}`
}
