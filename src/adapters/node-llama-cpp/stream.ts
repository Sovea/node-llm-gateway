import type {
  GatewayChatRequest,
  GatewayChatResult,
  GatewayChatStreamEvent,
} from '../../types'
import type { CompletionCallbacks } from './types'

export async function* streamCompletion(
  request: GatewayChatRequest,
  complete: (request: GatewayChatRequest, callbacks?: CompletionCallbacks) => Promise<GatewayChatResult>,
): AsyncIterable<GatewayChatStreamEvent> {
  const queue = new AsyncQueue<GatewayChatStreamEvent>()
  let emittedContentDelta = false
  let emittedToolCallDelta = false

  void complete(request, {
    onTextChunk(text) {
      emittedContentDelta = true
      queue.enqueue({ type: 'content_delta', delta: text })
    },
    onToolCallParamsChunk(chunk, id) {
      emittedToolCallDelta = true
      queue.enqueue({
        type: 'tool_call_delta',
        index: chunk.callIndex,
        id,
        name: chunk.functionName,
        argumentsDelta: chunk.paramsChunk,
      })
    },
  }).then((result) => {
    if (!emittedContentDelta && result.content) {
      queue.enqueue({ type: 'content_delta', delta: result.content })
    }

    if (!emittedToolCallDelta) {
      for (const [index, toolCall] of (result.toolCalls ?? []).entries()) {
        queue.enqueue({ type: 'tool_call', index, toolCall })
      }
    }

    queue.enqueue({
      type: 'finish',
      finishReason: result.finishReason,
      usage: result.usage,
    })
    queue.close()
  }, (error: unknown) => {
    queue.fail(error)
  })

  yield* queue
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = []
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void
    reject: (error: unknown) => void
  }> = []
  private closed = false
  private error: unknown

  enqueue(value: T): void {
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter.resolve({ done: false, value })
      return
    }

    this.values.push(value)
  }

  close(): void {
    this.closed = true
    this.flush()
  }

  fail(error: unknown): void {
    this.error = error
    this.closed = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(error)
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
      return Promise.resolve({ done: false, value: this.values.shift() as T })
    }

    if (this.error) {
      return Promise.reject(this.error)
    }

    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined })
    }

    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }

  private flush(): void {
    while (this.waiters.length > 0 && this.values.length > 0) {
      const waiter = this.waiters.shift()
      waiter?.resolve({ done: false, value: this.values.shift() as T })
    }

    if (this.values.length > 0) {
      return
    }

    while (this.waiters.length > 0) {
      this.waiters.shift()?.resolve({ done: true, value: undefined })
    }
  }
}
