import type {
  LlamaChatResponseFunctionCallParamsChunk,
  LlamaChatSession,
} from 'node-llama-cpp'
import type {
  GatewayChatRequest,
  GatewayToolCall,
} from '../../types'

export interface NodeLlamaCppModelOptions {
  session: LlamaChatSession
  resetHistoryPerRequest?: boolean
  documentFunctionParams?: boolean
  formatPrompt?: (request: GatewayChatRequest) => string
}

export interface CompletionCallbacks {
  onTextChunk?: (text: string) => void
  onToolCallParamsChunk?: (chunk: LlamaChatResponseFunctionCallParamsChunk, id: string) => void
}

export interface CompletionState {
  toolCalls: GatewayToolCall[]
  streamedToolCallIds: Map<number, string>
  nextCompletedToolCallIndex: number
}

export type PromptOptions = NonNullable<Parameters<LlamaChatSession['promptWithMeta']>[1]>
