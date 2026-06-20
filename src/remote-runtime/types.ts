import type {
  GatewayChatRequest,
  GatewayModelRuntime,
  GatewayRequestContext,
  ModelInfo,
} from '../types'

export interface ModelRuntimeRpcClient {
  request<T = unknown>(message: ModelRuntimeRpcRequest, options?: { signal?: AbortSignal }): Promise<T>
  stream<T = unknown>(message: ModelRuntimeRpcRequest, options?: { signal?: AbortSignal }): AsyncIterable<T>
  close?(): Promise<void> | void
}

export interface ModelRuntimeRpcServer {
  serve(handler: ModelRuntimeRpcHandler): () => void
}

export interface ModelRuntimeRpcHandler {
  request(message: ModelRuntimeRpcRequest, options?: { signal?: AbortSignal }): Promise<unknown>
  stream(message: ModelRuntimeRpcRequest, options?: { signal?: AbortSignal }): AsyncIterable<unknown>
}

export type ModelRuntimeRpcRequest =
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

export interface ModelRuntimeMessagePort {
  postMessage(message: unknown): void
  start?(): void
  close?(): void
  on?(event: 'message', listener: (message: unknown) => void): unknown
  off?(event: 'message', listener: (message: unknown) => void): unknown
  removeListener?(event: 'message', listener: (message: unknown) => void): unknown
  addEventListener?(event: 'message', listener: (event: unknown) => void): unknown
  removeEventListener?(event: 'message', listener: (event: unknown) => void): unknown
}

export interface RemoteModelRuntimeClientOptions {
  rpc: ModelRuntimeRpcClient
}

export interface RemoteModelRuntimeOptions {
  transport: GatewayRuntimeTransport
}

interface RemoteBackendBaseOptions {
  modelId: string
  info?: ModelInfo
  disposeRpc?: boolean
  disposeTransport?: boolean
}

export type RemoteBackendOptions = RemoteBackendBaseOptions & (
  | { rpc: ModelRuntimeRpcClient; transport?: GatewayRuntimeTransport }
  | { transport: GatewayRuntimeTransport; rpc?: ModelRuntimeRpcClient }
)

export interface InProcessModelRuntimeBridge {
  runtime: GatewayModelRuntime
  rpc: ModelRuntimeRpcClient & ModelRuntimeRpcServer
  close(): Promise<void> | void
}

/** @deprecated Use ModelRuntimeRpcClient. */
export type GatewayRuntimeTransport = ModelRuntimeRpcClient

/** @deprecated Use ModelRuntimeRpcServer. */
export type GatewayRuntimeServerTransport = {
  expose(handler: GatewayRuntimeTransportHandler): () => void
}

/** @deprecated Use ModelRuntimeRpcHandler. */
export type GatewayRuntimeTransportHandler = ModelRuntimeRpcHandler

/** @deprecated Use ModelRuntimeRpcRequest. */
export type GatewayRuntimeRequest = ModelRuntimeRpcRequest

export function rpcClientFromOptions(
  options: RemoteModelRuntimeClientOptions | RemoteModelRuntimeOptions | RemoteBackendOptions,
): ModelRuntimeRpcClient {
  const rpc = 'rpc' in options ? options.rpc : undefined
  const transport = 'transport' in options ? options.transport : undefined
  if (rpc) {
    return rpc
  }
  if (transport) {
    return transport
  }
  throw new Error('A model runtime RPC client is required')
}

export function serializeRpcRequest(message: ModelRuntimeRpcRequest): ModelRuntimeRpcRequest {
  if (message.method !== 'completeChat' && message.method !== 'streamChat') {
    return message
  }

  return {
    ...message,
    request: withoutSignal(message.request),
    context: withoutSignal(message.context),
  }
}

function withoutSignal<T extends { signal?: AbortSignal }>(value: T): T {
  const { signal: _signal, ...rest } = value
  return rest as T
}
