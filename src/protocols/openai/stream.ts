import type {
  GatewayChatRequest,
  GatewayCore,
  GatewayFinishReason,
  JsonObject,
} from '../../types'
import { formatToolCall } from './response'
import { createId, nowSeconds } from './utils'

const encoder = new TextEncoder()

export async function streamChatCompletion(core: GatewayCore, request: GatewayChatRequest): Promise<Response> {
  const id = createId('chatcmpl')
  const created = nowSeconds()
  const events = await core.streamChat(request)
  let finished = false

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (value: unknown) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
      }

      try {
        send(formatChunk({ id, created, model: request.model, delta: { role: 'assistant' }, finishReason: null }))

        for await (const event of events) {
          if (request.signal?.aborted) {
            break
          }

          if (event.type === 'content_delta') {
            send(formatChunk({ id, created, model: request.model, delta: { content: event.delta }, finishReason: null }))
            continue
          }

          if (event.type === 'tool_call_delta') {
            const functionDelta: JsonObject = {}
            if (event.name) {
              functionDelta.name = event.name
            }
            if (event.argumentsDelta) {
              functionDelta.arguments = event.argumentsDelta
            }

            send(formatChunk({
              id,
              created,
              model: request.model,
              delta: {
                tool_calls: [
                  {
                    index: event.index,
                    ...(event.id ? { id: event.id } : {}),
                    ...(event.name ? { type: 'function' } : {}),
                    ...(Object.keys(functionDelta).length > 0 ? { function: functionDelta } : {}),
                  },
                ],
              },
              finishReason: null,
            }))
            continue
          }

          if (event.type === 'tool_call') {
            send(formatChunk({
              id,
              created,
              model: request.model,
              delta: {
                tool_calls: [
                  {
                    index: event.index,
                    ...formatToolCall(event.toolCall),
                  },
                ],
              },
              finishReason: null,
            }))
            continue
          }

          if (event.type === 'finish') {
            finished = true
            send(formatChunk({
              id,
              created,
              model: request.model,
              delta: {},
              finishReason: event.finishReason ?? 'stop',
            }))
          }
        }

        if (!finished && !request.signal?.aborted) {
          send(formatChunk({ id, created, model: request.model, delta: {}, finishReason: 'stop' }))
        }

        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      } catch (error) {
        controller.error(error)
      }
    },
  })

  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  })
}

function formatChunk(options: {
  id: string
  created: number
  model: string
  delta: JsonObject
  finishReason: GatewayFinishReason | null
}): JsonObject {
  return {
    id: options.id,
    object: 'chat.completion.chunk',
    created: options.created,
    model: options.model,
    choices: [
      {
        index: 0,
        delta: options.delta,
        finish_reason: options.finishReason,
      },
    ],
  }
}
