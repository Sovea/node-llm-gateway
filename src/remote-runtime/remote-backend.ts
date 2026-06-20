import type {
  GatewayBackend,
  GatewayChatResult,
  GatewayChatStreamEvent,
  ModelInfo,
} from '../types'
import type { RemoteBackendOptions } from './types'
import { rpcClientFromOptions } from './types'

export function createRemoteBackend(options: RemoteBackendOptions): GatewayBackend {
  const rpc = rpcClientFromOptions(options)
  const info = options.info ?? { id: options.modelId, ownedBy: 'remote' }
  return {
    id: options.modelId,
    capabilities: info.capabilities ?? {
      inputModalities: ['text', 'image', 'audio', 'file'],
      outputModalities: ['text'],
      features: ['streaming', 'tool_calls', 'structured_outputs'],
    },
    getModelInfo(): ModelInfo {
      return info
    },
    load(loadOptions) {
      return rpc.request<ModelInfo>(
        { method: 'load', modelId: options.modelId },
        { signal: loadOptions?.signal },
      )
    },
    unload() {
      return rpc.request<void>({ method: 'unload', modelId: options.modelId })
    },
    completeChat(request, context) {
      return rpc.request<GatewayChatResult>(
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
      return rpc.stream<GatewayChatStreamEvent>(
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
      if (options.disposeRpc === false || options.disposeTransport === false) {
        return undefined
      }
      return rpc.close?.()
    },
  }
}
