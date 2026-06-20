import { randomBytes } from 'node:crypto'
import { deserializeError, serializeError } from './errors'
import type { SerializedError } from './errors'
import type {
  ModelRuntimeMessagePort,
  ModelRuntimeRpcClient,
  ModelRuntimeRpcHandler,
  ModelRuntimeRpcRequest,
  ModelRuntimeRpcServer,
} from './types'
import { serializeRpcRequest } from './types'

type RpcWireMessage =
  | { type: 'request'; id: string; request: ModelRuntimeRpcRequest }
  | { type: 'response'; id: string; ok: true; value: unknown }
  | { type: 'response'; id: string; ok: false; error: SerializedError }
  | { type: 'stream:start'; id: string; request: ModelRuntimeRpcRequest }
  | { type: 'stream:chunk'; id: string; value: unknown }
  | { type: 'stream:end'; id: string }
  | { type: 'stream:error'; id: string; error: SerializedError }
  | { type: 'cancel'; id: string; reason?: string }

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: unknown): void
  cleanup(): void
}

interface PendingStream {
  queue: PushQueue<unknown>
  cleanup(): void
  terminalReceived: boolean
}

interface ActiveServerRequest {
  controller: AbortController
}

export function createMessagePortModelRuntimeRpcEndpoint(
  port: ModelRuntimeMessagePort,
): ModelRuntimeRpcClient & ModelRuntimeRpcServer {
  return new MessagePortModelRuntimeRpcEndpoint(port)
}

class MessagePortModelRuntimeRpcEndpoint implements ModelRuntimeRpcClient, ModelRuntimeRpcServer {
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly pendingStreams = new Map<string, PendingStream>()
  private readonly activeServerRequests = new Map<string, ActiveServerRequest>()
  private readonly removeMessageListener: () => void
  private handler?: ModelRuntimeRpcHandler
  private closed = false

  constructor(private readonly port: ModelRuntimeMessagePort) {
    this.removeMessageListener = addPortMessageListener(port, (message) => this.handleMessage(message))
    port.start?.()
  }

  serve(handler: ModelRuntimeRpcHandler): () => void {
    this.handler = handler
    return () => {
      if (this.handler === handler) {
        this.handler = undefined
      }
    }
  }

  request<T = unknown>(message: ModelRuntimeRpcRequest, options?: { signal?: AbortSignal }): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('Model runtime RPC endpoint is closed'))
    }
    if (options?.signal?.aborted) {
      return Promise.reject(abortReason(options.signal))
    }

    const id = createRpcId()
    return new Promise<T>((resolve, reject) => {
      const cleanupAbort = addAbortListener(options?.signal, () => {
        this.post({ type: 'cancel', id, reason: 'aborted' })
        this.pendingRequests.delete(id)
        cleanupAbort()
        reject(abortReason(options?.signal))
      })
      this.pendingRequests.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        cleanup: cleanupAbort,
      })
      this.post({
        type: 'request',
        id,
        request: serializeRpcRequest(message),
      })
    })
  }

  stream<T = unknown>(message: ModelRuntimeRpcRequest, options?: { signal?: AbortSignal }): AsyncIterable<T> {
    if (this.closed) {
      return failedAsyncIterable(new Error('Model runtime RPC endpoint is closed'))
    }
    if (options?.signal?.aborted) {
      return failedAsyncIterable(abortReason(options.signal))
    }

    const id = createRpcId()
    const queue = new PushQueue<unknown>()
    const cleanupAbort = addAbortListener(options?.signal, () => {
      this.post({ type: 'cancel', id, reason: 'aborted' })
      this.pendingStreams.delete(id)
      cleanupAbort()
      queue.fail(abortReason(options?.signal))
    })
    const pending: PendingStream = {
      queue,
      cleanup: cleanupAbort,
      terminalReceived: false,
    }
    this.pendingStreams.set(id, pending)
    this.post({
      type: 'stream:start',
      id,
      request: serializeRpcRequest(message),
    })

    return this.iterateRemoteStream<T>(id, pending)
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    const error = new Error('Model runtime RPC endpoint was closed')
    for (const [id, pending] of this.pendingRequests) {
      pending.cleanup()
      pending.reject(error)
      this.pendingRequests.delete(id)
    }
    for (const [id, pending] of this.pendingStreams) {
      pending.cleanup()
      pending.queue.fail(error)
      this.pendingStreams.delete(id)
    }
    for (const active of this.activeServerRequests.values()) {
      active.controller.abort(error)
    }
    this.activeServerRequests.clear()
    this.removeMessageListener()
    this.port.close?.()
  }

  private async *iterateRemoteStream<T>(id: string, pending: PendingStream): AsyncIterable<T> {
    let completed = false
    try {
      for await (const value of pending.queue) {
        yield value as T
      }
      completed = true
    } finally {
      pending.cleanup()
      this.pendingStreams.delete(id)
      if (!completed && !pending.terminalReceived) {
        this.post({ type: 'cancel', id, reason: 'stream closed' })
      }
    }
  }

  private handleMessage(message: unknown): void {
    const wire = parseWireMessage(message)
    if (!wire) {
      return
    }

    switch (wire.type) {
      case 'request':
        this.handleRequest(wire)
        return
      case 'response':
        this.handleResponse(wire)
        return
      case 'stream:start':
        this.handleStreamStart(wire)
        return
      case 'stream:chunk':
        this.pendingStreams.get(wire.id)?.queue.push(wire.value)
        return
      case 'stream:end': {
        const pending = this.pendingStreams.get(wire.id)
        if (pending) {
          pending.terminalReceived = true
          pending.queue.complete()
        }
        return
      }
      case 'stream:error': {
        const pending = this.pendingStreams.get(wire.id)
        if (pending) {
          pending.terminalReceived = true
          pending.queue.fail(deserializeError(wire.error))
        }
        return
      }
      case 'cancel':
        this.activeServerRequests.get(wire.id)?.controller.abort(new Error(wire.reason ?? 'RPC request canceled'))
        return
    }
  }

  private handleRequest(message: Extract<RpcWireMessage, { type: 'request' }>): void {
    const handler = this.handler
    if (!handler) {
      this.post({
        type: 'response',
        id: message.id,
        ok: false,
        error: serializeError(new Error('No model runtime RPC handler is serving')),
      })
      return
    }

    const controller = new AbortController()
    this.activeServerRequests.set(message.id, { controller })
    void (async () => {
      try {
        const value = await handler.request(message.request, { signal: controller.signal })
        if (!controller.signal.aborted) {
          this.post({ type: 'response', id: message.id, ok: true, value })
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          this.post({ type: 'response', id: message.id, ok: false, error: serializeError(error) })
        }
      } finally {
        this.activeServerRequests.delete(message.id)
      }
    })()
  }

  private handleResponse(message: Extract<RpcWireMessage, { type: 'response' }>): void {
    const pending = this.pendingRequests.get(message.id)
    if (!pending) {
      return
    }
    pending.cleanup()
    this.pendingRequests.delete(message.id)
    if (message.ok) {
      pending.resolve(message.value)
      return
    }
    pending.reject(deserializeError(message.error))
  }

  private handleStreamStart(message: Extract<RpcWireMessage, { type: 'stream:start' }>): void {
    const handler = this.handler
    if (!handler) {
      this.post({
        type: 'stream:error',
        id: message.id,
        error: serializeError(new Error('No model runtime RPC handler is serving')),
      })
      return
    }

    const controller = new AbortController()
    this.activeServerRequests.set(message.id, { controller })
    void (async () => {
      try {
        for await (const value of handler.stream(message.request, { signal: controller.signal })) {
          if (controller.signal.aborted) {
            break
          }
          this.post({ type: 'stream:chunk', id: message.id, value })
        }
        if (!controller.signal.aborted) {
          this.post({ type: 'stream:end', id: message.id })
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          this.post({ type: 'stream:error', id: message.id, error: serializeError(error) })
        }
      } finally {
        this.activeServerRequests.delete(message.id)
      }
    })()
  }

  private post(message: RpcWireMessage): void {
    if (!this.closed) {
      this.port.postMessage(message)
    }
  }
}

class PushQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = []
  private readonly waiters: Array<{
    resolve(result: IteratorResult<T>): void
    reject(error: unknown): void
  }> = []
  private done = false
  private error: unknown

  push(value: T): void {
    if (this.done) {
      return
    }
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter.resolve({ value, done: false })
      return
    }
    this.values.push(value)
  }

  complete(): void {
    if (this.done) {
      return
    }
    this.done = true
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ value: undefined, done: true })
    }
  }

  fail(error: unknown): void {
    if (this.done) {
      return
    }
    this.done = true
    this.error = error
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error)
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      const next = await this.next()
      if (next.done) {
        return
      }
      yield next.value
    }
  }

  private next(): Promise<IteratorResult<T>> {
    if (this.values.length > 0) {
      return Promise.resolve({ value: this.values.shift()!, done: false })
    }
    if (this.error) {
      return Promise.reject(this.error)
    }
    if (this.done) {
      return Promise.resolve({ value: undefined, done: true })
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }
}

function addPortMessageListener(port: ModelRuntimeMessagePort, listener: (message: unknown) => void): () => void {
  if (port.on) {
    const eventListener = (event: unknown) => listener(unwrapPortMessage(event))
    port.on('message', eventListener)
    return () => {
      if (port.off) {
        port.off('message', eventListener)
        return
      }
      port.removeListener?.('message', eventListener)
    }
  }

  if (port.addEventListener) {
    const eventListener = (event: unknown) => listener(unwrapPortMessage(event))
    port.addEventListener('message', eventListener)
    return () => {
      port.removeEventListener?.('message', eventListener)
    }
  }

  throw new Error('MessagePort must provide on/off or addEventListener/removeEventListener')
}

function unwrapPortMessage(event: unknown): unknown {
  return isObject(event) && 'data' in event ? event.data : event
}

function addAbortListener(signal: AbortSignal | undefined, listener: () => void): () => void {
  if (!signal) {
    return () => {}
  }
  signal.addEventListener('abort', listener, { once: true })
  return () => signal.removeEventListener('abort', listener)
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason instanceof Error ? signal.reason : new Error('Model runtime RPC request was aborted')
}

function failedAsyncIterable<T>(error: unknown): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      throw error
    },
  }
}

function parseWireMessage(message: unknown): RpcWireMessage | undefined {
  if (!isObject(message) || typeof message.type !== 'string' || typeof message.id !== 'string') {
    return undefined
  }

  switch (message.type) {
    case 'request':
    case 'stream:start':
      return isObject(message.request) ? message as RpcWireMessage : undefined
    case 'response':
      if (message.ok === true) {
        return message as RpcWireMessage
      }
      return message.ok === false && isObject(message.error) ? message as RpcWireMessage : undefined
    case 'stream:chunk':
    case 'stream:end':
      return message as RpcWireMessage
    case 'stream:error':
      return isObject(message.error) ? message as RpcWireMessage : undefined
    case 'cancel':
      return message as RpcWireMessage
    default:
      return undefined
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createRpcId(): string {
  return `rpc_${randomBytes(12).toString('base64url')}`
}
