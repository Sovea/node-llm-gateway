import type { LLamaChatPromptOptions } from 'node-llama-cpp'
import type { GatewayChatRequest } from '../../types'
import type { CompletionCallbacks } from './types'

export function createBasePromptOptions(
  request: GatewayChatRequest,
  callbacks: CompletionCallbacks,
): LLamaChatPromptOptions<undefined> {
  return {
    signal: request.signal,
    stopOnAbortSignal: true,
    ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.topP !== undefined ? { topP: request.topP } : {}),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
    ...(request.stop !== undefined ? { customStopTriggers: Array.isArray(request.stop) ? request.stop : [request.stop] } : {}),
    ...(request.frequencyPenalty !== undefined || request.presencePenalty !== undefined
      ? {
          repeatPenalty: {
            frequencyPenalty: request.frequencyPenalty,
            presencePenalty: request.presencePenalty,
          },
        }
      : {}),
    ...(callbacks.onTextChunk ? { onTextChunk: callbacks.onTextChunk } : {}),
  }
}
