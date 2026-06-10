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
    ...(callbacks.onTextChunk ? { onTextChunk: callbacks.onTextChunk } : {}),
  }
}
