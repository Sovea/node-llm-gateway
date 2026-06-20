import { assertBackendSupportsRequest } from '../capabilities'
import type {
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayModelRuntime,
  ResolvedModel,
} from '../types'
import { GatewayError } from '../types'
import type {
  GatewayRuntimeServerTransport,
  ModelRuntimeRpcHandler,
  ModelRuntimeRpcRequest,
  ModelRuntimeRpcServer,
} from './types'

export function serveModelRuntimeRpc(
  runtime: GatewayModelRuntime,
  rpc: ModelRuntimeRpcServer,
): () => void {
  return rpc.serve(createModelRuntimeRpcHandler(runtime))
}

/** @deprecated Use serveModelRuntimeRpc. */
export function exposeModelRuntime(
  runtime: GatewayModelRuntime,
  transport: GatewayRuntimeServerTransport,
): () => void {
  return transport.expose(createModelRuntimeRpcHandler(runtime))
}

export function createModelRuntimeRpcHandler(runtime: GatewayModelRuntime): ModelRuntimeRpcHandler {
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
          throw new Error('Use rpc.stream for streamChat messages')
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
  message: Extract<ModelRuntimeRpcRequest, { method: 'completeChat' }>,
  options?: { signal?: AbortSignal },
): Promise<GatewayChatResult> {
  const resolved = await requireRemoteResolvedModel(runtime, message.modelId)
  const request = { ...message.request, model: resolved.backendModelId, signal: options?.signal ?? message.request.signal }
  assertBackendSupportsRequest(resolved.backend, request)
  return resolved.backend.completeChat(
    request,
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
  message: Extract<ModelRuntimeRpcRequest, { method: 'streamChat' }>,
  options?: { signal?: AbortSignal },
): AsyncIterable<GatewayChatStreamEvent> {
  const resolved = await requireRemoteResolvedModel(runtime, message.modelId)
  const request = { ...message.request, model: resolved.backendModelId, signal: options?.signal ?? message.request.signal }
  assertBackendSupportsRequest(resolved.backend, request)
  if (!resolved.backend.streamChat) {
    throw new GatewayError(`Model does not support streaming: ${message.modelId}`, {
      status: 400,
      code: 'unsupported_request',
    })
  }

  yield* resolved.backend.streamChat(
    request,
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
