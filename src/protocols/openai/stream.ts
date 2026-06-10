import type {
  GatewayChatRequest,
  GatewayCore,
  GatewayFinishReason,
  GatewayUsage,
  JsonObject,
} from '../../types'
import { formatUsage } from './response'
import { formatToolCall } from './response'
import { createId, nowSeconds } from './utils'

const encoder = new TextEncoder()

export async function streamChatCompletion(core: GatewayCore, request: GatewayChatRequest): Promise<Response> {
  const id = createId('chatcmpl')
  const created = nowSeconds()
  const events = await core.streamChat(request)
  let finished = false
  let finalUsage: GatewayUsage | undefined
  const includeUsage = request.streamOptions.includeUsage

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (value: unknown) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
      }

      try {
        send(formatChunk({ id, created, model: request.model, delta: { role: 'assistant' }, finishReason: null, usage: includeUsage ? null : undefined }))

        for await (const event of events) {
          if (request.signal?.aborted) {
            break
          }

          if (event.type === 'content_delta') {
            send(formatChunk({ id, created, model: request.model, delta: { content: event.delta }, finishReason: null, usage: includeUsage ? null : undefined }))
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
              usage: includeUsage ? null : undefined,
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
              usage: includeUsage ? null : undefined,
            }))
            continue
          }

          if (event.type === 'finish') {
            finished = true
            finalUsage = event.usage
            send(formatChunk({
              id,
              created,
              model: request.model,
              delta: {},
              finishReason: event.finishReason ?? 'stop',
              usage: includeUsage ? null : undefined,
            }))
            continue
          }

          if (event.type === 'usage') {
            finalUsage = event.usage
          }
        }

        if (!finished && !request.signal?.aborted) {
          send(formatChunk({ id, created, model: request.model, delta: {}, finishReason: 'stop', usage: includeUsage ? null : undefined }))
        }

        if (includeUsage) {
          send({
            id,
            object: 'chat.completion.chunk',
            created,
            model: request.model,
            choices: [],
            usage: finalUsage ? formatUsage(finalUsage) : null,
          })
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
  usage?: GatewayUsage | null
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
        logprobs: null,
        finish_reason: options.finishReason,
      },
    ],
    ...(options.usage !== undefined ? { usage: options.usage === null ? null : formatUsage(options.usage) } : {}),
  }
}
