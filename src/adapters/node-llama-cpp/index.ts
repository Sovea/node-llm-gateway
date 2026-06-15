import type {
  LlamaChatSessionOptions,
  LlamaContextOptions,
  LlamaModelOptions,
  LlamaOptions,
} from 'node-llama-cpp'
import { resolveLlamaCppArtifacts } from '../../artifacts/llama-cpp'
import type { LlamaCppArtifacts } from '../../artifacts/llama-cpp'
import { streamFromComplete } from '../../model-runtime'
import type {
  GatewayBackend,
  GatewayBackendCapabilities,
  GatewayChatRequest,
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayRequestContext,
  ModelInfo,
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

const nodeLlamaCppCapabilities: GatewayBackendCapabilities = {
  inputModalities: ['text'],
  outputModalities: ['text'],
  features: ['streaming', 'tool_calls', 'structured_outputs'],
}

export interface NodeLlamaCppBackendOptions {
  id: string
  aliases?: readonly string[]
  artifacts: LlamaCppArtifacts
  cacheDir?: string
  preload?: boolean
  llamaOptions?: LlamaOptions
  modelOptions?: Omit<LlamaModelOptions, 'modelPath'>
  contextOptions?: LlamaContextOptions
  chatSessionOptions?: Omit<LlamaChatSessionOptions, 'contextSequence'>
  resetHistoryPerRequest?: boolean
  documentFunctionParams?: boolean
}

interface LoadedNodeLlamaCppBackend {
  readonly model: NodeLlamaCppChatModel
  readonly resources: readonly unknown[]
  readonly modelPath: string
}

export function nodeLlamaCppBackend(options: NodeLlamaCppBackendOptions): GatewayBackend {
  return new NodeLlamaCppBackend(options)
}

export function defineNodeLlamaCppBackend(options: NodeLlamaCppBackendOptions): GatewayBackend {
  return nodeLlamaCppBackend(options)
}

class NodeLlamaCppBackend implements GatewayBackend {
  readonly id: string
  readonly capabilities = nodeLlamaCppCapabilities
  private loaded?: LoadedNodeLlamaCppBackend
  private loadPromise?: Promise<LoadedNodeLlamaCppBackend>
  private readonly mutex = new AsyncMutex()

  constructor(private readonly options: NodeLlamaCppBackendOptions) {
    this.id = options.id
  }

  getModelInfo(modelId?: string): ModelInfo {
    return {
      id: modelId ?? this.id,
      name: modelId ?? this.id,
      path: this.loaded?.modelPath,
      aliases: this.options.aliases,
      ownedBy: 'local',
      capabilities: this.capabilities,
      metadata: {
        backend: 'node-llama-cpp',
      },
    }
  }

  async load(options: { signal?: AbortSignal } = {}): Promise<ModelInfo> {
    this.loaded = await this.loadModel(options.signal)
    return {
      ...this.getModelInfo(),
      path: this.loaded.modelPath,
    }
  }

  async unload(): Promise<void> {
    await this.dispose()
  }

  async completeChat(request: GatewayChatRequest, _context: GatewayRequestContext): Promise<GatewayChatResult> {
    const loaded = await this.loadModel(request.signal)
    return this.mutex.run(() => loaded.model.completeChat(request))
  }

  async *streamChat(request: GatewayChatRequest, _context: GatewayRequestContext): AsyncIterable<GatewayChatStreamEvent> {
    const loaded = await this.loadModel(request.signal)
    yield* this.mutex.iterate(() => loaded.model.streamChat
      ? loaded.model.streamChat(request)
      : streamFromComplete(loaded.model.completeChat(request)))
  }

  async dispose(): Promise<void> {
    const loaded = this.loaded
    this.loaded = undefined
    this.loadPromise = undefined
    if (loaded) {
      await disposeResources(loaded.resources)
    }
  }

  private loadModel(signal?: AbortSignal): Promise<LoadedNodeLlamaCppBackend> {
    if (this.loaded) {
      return Promise.resolve(this.loaded)
    }

    this.loadPromise ??= this.loadModelInternal(signal).then((loaded) => {
      this.loaded = loaded
      return loaded
    }, (error: unknown) => {
      this.loadPromise = undefined
      throw error
    })

    return this.loadPromise
  }

  private async loadModelInternal(signal?: AbortSignal): Promise<LoadedNodeLlamaCppBackend> {
    const resources: unknown[] = []
    try {
      throwIfAborted(signal)
      const artifacts = await resolveLlamaCppArtifacts(this.options.artifacts, {
        cacheDir: this.options.cacheDir,
      })
      throwIfAborted(signal)
      const { getLlama, LlamaChatSession } = await import('node-llama-cpp')
      const llama = await getLlama(this.options.llamaOptions)
      throwIfAborted(signal)
      const llamaModel = await llama.loadModel({
        ...this.options.modelOptions,
        modelPath: artifacts.model.path,
      })
      resources.push(llamaModel)

      const context = await llamaModel.createContext(this.options.contextOptions)
      resources.push(context)

      const contextSequence = context.getSequence()
      resources.push(contextSequence)

      const session = new LlamaChatSession({
        ...this.options.chatSessionOptions,
        contextSequence,
      })
      resources.push(session)

      return {
        model: createNodeLlamaCppModel({
          session,
          resetHistoryPerRequest: this.options.resetHistoryPerRequest,
          documentFunctionParams: this.options.documentFunctionParams,
        }),
        resources,
        modelPath: artifacts.model.path,
      }
    } catch (error) {
      await disposeResourcesIgnoringErrors(resources)
      throw error
    }
  }
}

export interface NodeLlamaCppChatModel {
  completeChat(request: GatewayChatRequest): Promise<GatewayChatResult>
  streamChat(request: GatewayChatRequest): AsyncIterable<GatewayChatStreamEvent>
}

export function createNodeLlamaCppModel(options: NodeLlamaCppModelOptions): NodeLlamaCppChatModel {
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

class AsyncMutex {
  private queue = Promise.resolve()

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.queue
    let release!: () => void
    this.queue = new Promise<void>((resolve) => {
      release = resolve
    })

    await previous.catch(() => undefined)
    try {
      return await operation()
    } finally {
      release()
    }
  }

  async *iterate<T>(operation: () => AsyncIterable<T>): AsyncIterable<T> {
    const previous = this.queue
    let release!: () => void
    this.queue = new Promise<void>((resolve) => {
      release = resolve
    })

    await previous.catch(() => undefined)
    try {
      yield* operation()
    } finally {
      release()
    }
  }
}

async function disposeResourcesIgnoringErrors(resources: readonly unknown[]): Promise<void> {
  try {
    await disposeResources(resources)
  } catch {}
}

async function disposeResources(resources: readonly unknown[]): Promise<void> {
  let firstError: unknown

  for (const resource of resources.slice().reverse()) {
    if (!isDisposable(resource)) {
      continue
    }

    try {
      await resource.dispose()
    } catch (error) {
      firstError ??= error
    }
  }

  if (firstError) {
    throw firstError
  }
}

function isDisposable(value: unknown): value is { dispose(): unknown } {
  return typeof value === 'object'
    && value !== null
    && 'dispose' in value
    && typeof value.dispose === 'function'
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Model load was canceled')
  }
}
