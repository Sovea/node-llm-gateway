import type {
  GatewayChatRequest,
  GatewayChatResult,
  GatewayModel,
} from '../../types'
import { GatewayError } from '../../types'
import { assertTextOnlyRequest, prepareSessionPrompt } from './history'
import { createBasePromptOptions } from './prompt-options'
import { createResponseGrammar } from './structured-output'
import { streamCompletion } from './stream'
import type {
  CompletionCallbacks,
  CompletionState,
  NodeLlamaCppModelOptions,
  PromptOptions,
} from './types'
import {
  createFunctions,
  extractToolCallsFromResponse,
  getStreamedToolCallId,
  isToolCallInterception,
  normalizeStopReason,
  selectCallableTools,
} from './tools'

export type { NodeLlamaCppModelOptions } from './types'

const defaultResetHistoryPerRequest = true
const defaultDocumentFunctionParams = true

export function createNodeLlamaCppModel(options: NodeLlamaCppModelOptions): GatewayModel {
  const resetHistoryPerRequest = options.resetHistoryPerRequest ?? defaultResetHistoryPerRequest
  const documentFunctionParams = options.documentFunctionParams ?? defaultDocumentFunctionParams

  async function complete(request: GatewayChatRequest, callbacks: CompletionCallbacks = {}): Promise<GatewayChatResult> {
    if (resetHistoryPerRequest) {
      options.session.resetChatHistory()
    }

    assertTextOnlyRequest(request)

    const state: CompletionState = {
      toolCalls: [],
      streamedToolCallIds: new Map(),
      nextCompletedToolCallIndex: 0,
    }

    const prompt = prepareSessionPrompt(options.session, request, {
      formatPrompt: options.formatPrompt,
      resetHistoryPerRequest,
    })
    const grammar = await createResponseGrammar(options.session, request)
    const callableTools = selectCallableTools(request)
    const functions = createFunctions(callableTools, state)

    if (grammar && functions) {
      throw new GatewayError(
        'The node-llama-cpp adapter cannot apply Structured Outputs grammar and tool calling in the same generation',
        { status: 400, code: 'unsupported_request' },
      )
    }

    const basePromptOptions = createBasePromptOptions(request, callbacks)

    try {
      const result = await options.session.promptWithMeta(prompt, {
        ...basePromptOptions,
        ...(grammar ? { grammar } : {}),
        ...(functions
          ? {
              functions,
              documentFunctionParams,
              maxParallelFunctionCalls: request.parallelToolCalls ? callableTools.length : 1,
              onFunctionCallParamsChunk(chunk) {
                const id = getStreamedToolCallId(state, chunk.callIndex)
                callbacks.onToolCallParamsChunk?.(chunk, id)
              },
            }
          : {}),
      } as PromptOptions)

      if (grammar) {
        grammar.parse(result.responseText)
      }

      const responseToolCalls = extractToolCallsFromResponse(result.response)
      const toolCalls = state.toolCalls.length > 0 ? state.toolCalls : responseToolCalls
      return {
        content: toolCalls.length > 0 ? null : result.responseText,
        finishReason: normalizeStopReason(result.stopReason, toolCalls),
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      }
    } catch (error) {
      if (isToolCallInterception(error) && state.toolCalls.length > 0) {
        return {
          content: null,
          finishReason: 'tool_calls',
          toolCalls: state.toolCalls,
        }
      }

      throw error
    }
  }

  return {
    completeChat(request) {
      return complete(request)
    },
    streamChat(request) {
      return streamCompletion(request, complete)
    },
  }
}
