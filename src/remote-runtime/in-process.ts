import type { GatewayModelRuntime } from '../types'
import { createRemoteModelRuntimeClient } from './client'
import { serveModelRuntimeRpc } from './server'
import type {
  GatewayRuntimeServerTransport,
  InProcessModelRuntimeBridge,
  ModelRuntimeRpcClient,
  ModelRuntimeRpcHandler,
  ModelRuntimeRpcRequest,
  ModelRuntimeRpcServer,
} from './types'

export function createInProcessModelRuntimeBridge(runtime: GatewayModelRuntime): InProcessModelRuntimeBridge {
  const rpc = createInProcessModelRuntimeRpcEndpoint()
  const stopServing = serveModelRuntimeRpc(runtime, rpc)
  const remoteRuntime = createRemoteModelRuntimeClient({ rpc })
  let closed = false

  return {
    runtime: remoteRuntime,
    rpc,
    close() {
      if (closed) {
        return undefined
      }
      closed = true
      stopServing()
      return rpc.close?.()
    },
  }
}

export function createInProcessModelRuntimeRpcEndpoint(): ModelRuntimeRpcClient & ModelRuntimeRpcServer & GatewayRuntimeServerTransport {
  let activeHandler: ModelRuntimeRpcHandler | undefined
  const endpoint: ModelRuntimeRpcClient & ModelRuntimeRpcServer & GatewayRuntimeServerTransport = {
    serve(handler) {
      activeHandler = handler
      return () => {
        if (activeHandler === handler) {
          activeHandler = undefined
        }
      }
    },
    expose(handler) {
      return endpoint.serve(handler)
    },
    async request<T = unknown>(message: ModelRuntimeRpcRequest, options?: { signal?: AbortSignal }): Promise<T> {
      if (!activeHandler) {
        throw new Error('No model runtime RPC handler is serving')
      }
      return await activeHandler.request(message, options) as T
    },
    stream<T = unknown>(message: ModelRuntimeRpcRequest, options?: { signal?: AbortSignal }): AsyncIterable<T> {
      if (!activeHandler) {
        throw new Error('No model runtime RPC handler is serving')
      }
      return activeHandler.stream(message, options) as AsyncIterable<T>
    },
    close() {
      activeHandler = undefined
    },
  }
  return endpoint
}

/** @deprecated Use createInProcessModelRuntimeRpcEndpoint or createInProcessModelRuntimeBridge. */
export function createInMemoryRuntimeTransport(): ModelRuntimeRpcClient & ModelRuntimeRpcServer & GatewayRuntimeServerTransport {
  return createInProcessModelRuntimeRpcEndpoint()
}
