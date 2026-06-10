import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { execa } from 'execa'
import type { ResultPromise } from 'execa'
import treeKill from 'tree-kill'
import { resolveLlamaCppArtifacts } from '../artifacts/llama-cpp'
import type { LlamaCppArtifacts } from '../artifacts/llama-cpp'
import type { LoadedRegistryModel, ModelRegistryLoadContext, ModelRegistryModelFactoryConfig } from '../model-registry'
import { GatewayError } from '../types'
import type {
  GatewayChatMessage,
  GatewayChatRequest,
  GatewayChatResult,
  GatewayChatStreamEvent,
  GatewayContentPart,
  GatewayFinishReason,
  GatewayInputModality,
  GatewayModel,
  GatewayModelCapabilities,
  GatewayToolCall,
  GatewayUsage,
  JsonObject,
} from '../types'

export type LlamaCppServerModelOptions =
  | LlamaCppServerManagedModelOptions
  | LlamaCppServerRemoteModelOptions

export interface LlamaCppServerManagedModelOptions extends LlamaCppServerBaseModelOptions {
  mode?: 'managed'
  binaryPath: string
  artifacts: LlamaCppArtifacts
  args?: readonly string[]
  cwd?: string
  env?: Record<string, string>
  host?: string
  port?: number | 'auto'
  startupTimeoutMs?: number
  preload?: boolean
  apiKey?: string | 'auto'
}

export interface LlamaCppServerRemoteModelOptions extends LlamaCppServerBaseModelOptions {
  mode: 'remote'
  baseUrl: string
  headers?: GatewayHeadersInit
  apiKey?: string
  fetch?: typeof fetch
}

interface LlamaCppServerBaseModelOptions {
  id: string
  aliases?: readonly string[]
  capabilities?: 'auto' | GatewayModelCapabilities
  extraBody?: JsonObject | ((request: GatewayChatRequest) => JsonObject)
}

interface LlamaCppServerProcessOptions {
  binaryPath: string
  modelPath: string
  mmprojPath?: string
  args?: readonly string[]
  cwd?: string
  env?: Record<string, string>
  host: string
  port: number | 'auto'
  startupTimeoutMs: number
  apiKey?: string
}

interface LlamaCppServerClientOptions {
  baseUrl: string
  headers?: GatewayHeadersInit
  apiKey?: string
  fetch?: typeof fetch
}

interface UpstreamChatOptions {
  stream: boolean
  signal?: AbortSignal
}

const defaultHost = '127.0.0.1'
const defaultStartupTimeoutMs = 120_000
const gracefulShutdownTimeoutMs = 2_000
type GatewayHeadersInit = ConstructorParameters<typeof Headers>[0]
const defaultCapabilities: GatewayModelCapabilities = {
  inputModalities: ['text'],
  outputModalities: ['text'],
  features: ['streaming'],
}

export function llamaCppServerModel(options: LlamaCppServerModelOptions): ModelRegistryModelFactoryConfig {
  const capabilities = options.capabilities === undefined || options.capabilities === 'auto'
    ? undefined
    : options.capabilities

  return {
    kind: 'model-factory',
    info: {
      id: options.id,
      ...(options.aliases ? { aliases: options.aliases } : {}),
      ...(capabilities ? { capabilities } : {}),
    },
    preload: options.mode !== 'remote' && options.preload === true,
    async load(context) {
      const model = options.mode === 'remote'
        ? createRemoteModel(options)
        : await createManagedModel(options, context)

      return {
        model,
        resources: [model],
      } satisfies LoadedRegistryModel
    },
  }
}

async function createManagedModel(
  options: LlamaCppServerManagedModelOptions,
  context: ModelRegistryLoadContext,
): Promise<LlamaCppServerGatewayModel> {
  const artifacts = await resolveLlamaCppArtifacts(options.artifacts, {
    cacheDir: context.cacheDir,
  })
  const apiKey = options.apiKey === 'auto'
    ? createInternalApiKey()
    : options.apiKey
  const process = new LlamaCppServerProcess({
    binaryPath: options.binaryPath,
    modelPath: artifacts.model.path,
    mmprojPath: artifacts.mmproj?.path,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    host: options.host ?? defaultHost,
    port: options.port ?? 'auto',
    startupTimeoutMs: options.startupTimeoutMs ?? defaultStartupTimeoutMs,
    apiKey,
  })
  const baseUrl = await process.start()

  return new LlamaCppServerGatewayModel({
    client: new LlamaCppServerClient({
      baseUrl,
      apiKey,
    }),
    process,
    capabilities: options.capabilities,
    extraBody: options.extraBody,
  })
}

function createRemoteModel(options: LlamaCppServerRemoteModelOptions): LlamaCppServerGatewayModel {
  return new LlamaCppServerGatewayModel({
    client: new LlamaCppServerClient({
      baseUrl: options.baseUrl,
      headers: options.headers,
      apiKey: options.apiKey,
      fetch: options.fetch,
    }),
    capabilities: options.capabilities,
    extraBody: options.extraBody,
  })
}

class LlamaCppServerGatewayModel implements GatewayModel {
  private capabilitiesPromise?: Promise<GatewayModelCapabilities>

  constructor(private readonly options: {
    client: LlamaCppServerClient
    process?: LlamaCppServerProcess
    capabilities?: 'auto' | GatewayModelCapabilities
    extraBody?: JsonObject | ((request: GatewayChatRequest) => JsonObject)
  }) {}

  get capabilities(): GatewayModelCapabilities | undefined {
    return typeof this.options.capabilities === 'object'
      ? this.options.capabilities
      : undefined
  }

  async completeChat(request: GatewayChatRequest): Promise<GatewayChatResult> {
    this.options.process?.assertRunning()
    await this.assertSupportedRequest(request)
    const body = this.createRequestBody(request, false)
    const response = await this.withProcessErrorMapping(() => this.options.client.chat(body, {
      stream: false,
      signal: request.signal,
    }))

    return formatChatResult(response)
  }

  async *streamChat(request: GatewayChatRequest): AsyncIterable<GatewayChatStreamEvent> {
    this.options.process?.assertRunning()
    await this.assertSupportedRequest(request)
    const body = this.createRequestBody(request, true)
    try {
      yield* this.options.client.streamChat(body, {
        stream: true,
        signal: request.signal,
      })
    } catch (error) {
      this.options.process?.assertRunning()
      throw error
    }
  }

  async dispose(): Promise<void> {
    await this.options.process?.dispose()
  }

  private async assertSupportedRequest(request: GatewayChatRequest): Promise<void> {
    const capabilities = await this.getCapabilities()
    const requestedModalities = getRequestInputModalities(request)
    for (const modality of requestedModalities) {
      if (!capabilities.inputModalities.includes(modality)) {
        throw new GatewayError(`The selected llama-server model does not support ${modality} input`, {
          status: 400,
          code: 'unsupported_request',
        })
      }
    }
  }

  private async withProcessErrorMapping<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      this.options.process?.assertRunning()
      throw error
    }
  }

  private getCapabilities(): Promise<GatewayModelCapabilities> {
    if (typeof this.options.capabilities === 'object') {
      return Promise.resolve(this.options.capabilities)
    }

    this.capabilitiesPromise ??= this.options.client.probeCapabilities().catch(() => defaultCapabilities)
    return this.capabilitiesPromise
  }

  private createRequestBody(request: GatewayChatRequest, stream: boolean): JsonObject {
    const body = isObject(request.raw) ? { ...request.raw } : {}
    body.model = request.model
    body.messages = request.messages.map(formatMessage)
    body.stream = stream

    if (request.temperature !== undefined) {
      body.temperature = request.temperature
    }
    if (request.maxTokens !== undefined && body.max_tokens === undefined && body.max_completion_tokens === undefined) {
      body.max_tokens = request.maxTokens
    }

    const extraBody = typeof this.options.extraBody === 'function'
      ? this.options.extraBody(request)
      : this.options.extraBody

    return {
      ...body,
      ...(extraBody ?? {}),
    }
  }
}

class LlamaCppServerProcess {
  private child?: ResultPromise
  private baseUrl?: string
  private exited = false
  private disposePromise?: Promise<void>
  private startError?: Error
  private readonly stderrChunks: string[] = []
  private readonly stdoutChunks: string[] = []

  constructor(private readonly options: LlamaCppServerProcessOptions) {}

  async start(): Promise<string> {
    if (this.baseUrl) {
      return this.baseUrl
    }

    const port = this.options.port === 'auto'
      ? await findAvailablePort(this.options.host)
      : this.options.port
    const args = this.createArgs(port)
    let child: ResultPromise
    try {
      child = execa(this.options.binaryPath, args, {
        shell: false,
        cleanup: true,
        forceKillAfterDelay: 5_000,
        reject: false,
        stdout: 'pipe',
        stderr: 'pipe',
        cwd: this.options.cwd,
        env: {
          ...process.env,
          ...this.options.env,
        },
      })
    } catch (error) {
      this.startError = toError(error)
      this.exited = true
      throw new GatewayError(`Failed to start llama-server: ${this.startError.message}${this.formatProcessOutput()}`, {
        status: 503,
        code: 'backend_unavailable',
      })
    }

    this.child = child
    this.baseUrl = `http://${this.options.host}:${port}`

    child.stdout?.on('data', (chunk) => this.pushProcessOutput(this.stdoutChunks, chunk))
    child.stderr?.on('data', (chunk) => this.pushProcessOutput(this.stderrChunks, chunk))
    child.once('exit', () => {
      this.exited = true
    })
    child.once('error', (error) => {
      this.startError = error
      this.exited = true
    })
    void child.catch((error) => {
      this.startError = toError(error)
      this.exited = true
    })

    try {
      await this.waitUntilReady()
    } catch (error) {
      await this.disposeIgnoringErrors()
      throw error
    }

    return this.baseUrl
  }

  async dispose(): Promise<void> {
    this.disposePromise ??= this.disposeInternal()
    return this.disposePromise
  }

  assertRunning(): void {
    if (this.exited) {
      throw new GatewayError(`llama-server process is not running${this.formatProcessOutput()}`, {
        status: 503,
        code: 'backend_unavailable',
      })
    }
  }

  private async disposeInternal(): Promise<void> {
    if (!this.child) {
      return
    }

    const child = this.child
    if (!this.exited) {
      child.kill()
      const gracefullyExited = await this.waitForExit(gracefulShutdownTimeoutMs)
      if (!gracefullyExited && child.pid !== undefined) {
        await killProcessTree(child.pid)
        this.exited = true
      }
    }

    this.exited = true
  }

  private async disposeIgnoringErrors(): Promise<void> {
    try {
      await this.dispose()
    } catch {}
  }

  private createArgs(port: number): string[] {
    const args = [
      '--host',
      this.options.host,
      '--port',
      String(port),
      '-m',
      this.options.modelPath,
    ]

    if (this.options.mmprojPath) {
      args.push('--mmproj', this.options.mmprojPath)
    }

    if (this.options.apiKey) {
      args.push('--api-key', this.options.apiKey)
    }

    args.push(...(this.options.args ?? []))
    return args
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + this.options.startupTimeoutMs
    const client = new LlamaCppServerClient({
      baseUrl: this.baseUrl ?? '',
      apiKey: this.options.apiKey,
    })

    while (Date.now() < deadline) {
      if (this.startError) {
        throw new GatewayError(`Failed to start llama-server: ${this.startError.message}${this.formatProcessOutput()}`, {
          status: 503,
          code: 'backend_unavailable',
        })
      }

      if (this.exited) {
        throw new GatewayError(`llama-server exited before becoming ready${this.formatProcessOutput()}`, {
          status: 503,
          code: 'backend_unavailable',
        })
      }

      if (await client.isReady()) {
        return
      }

      if (this.exited) {
        throw new GatewayError(`llama-server exited before becoming ready${this.formatProcessOutput()}`, {
          status: 503,
          code: 'backend_unavailable',
        })
      }

      await sleep(100)
    }

    throw new GatewayError(`Timed out waiting for llama-server to become ready${this.formatProcessOutput()}`, {
      status: 503,
      code: 'backend_unavailable',
    })
  }

  private pushProcessOutput(target: string[], chunk: unknown): void {
    target.push(String(chunk))
    if (target.length > 20) {
      target.shift()
    }
  }

  private formatProcessOutput(): string {
    const stderr = this.stderrChunks.join('').trim()
    const stdout = this.stdoutChunks.join('').trim()
    const parts = [
      stderr ? ` stderr: ${stderr.slice(-500)}` : '',
      stdout ? ` stdout: ${stdout.slice(-500)}` : '',
    ].filter((part) => part.length > 0)

    return parts.length > 0 ? `;${parts.join(';')}` : ''
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited || !this.child) {
      return true
    }

    const child = this.child
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        child.off('exit', onExit)
        child.off('error', onExit)
        resolve(false)
      }, timeoutMs)
      const onExit = () => {
        clearTimeout(timeout)
        this.exited = true
        resolve(true)
      }
      child.once('exit', onExit)
      child.once('error', onExit)
    })
  }
}

class LlamaCppServerClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: LlamaCppServerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetch ?? fetch
  }

  async isReady(): Promise<boolean> {
    for (const path of ['/health', '/v1/models', '/props']) {
      try {
        const response = await this.fetchImpl(this.url(path), {
          headers: this.createHeaders(),
        })
        if (response.ok) {
          return true
        }
      } catch {}
    }

    return false
  }

  async probeCapabilities(): Promise<GatewayModelCapabilities> {
    const props = await this.getJson('/props').catch(() => undefined)
    const modalities = parseModalities(props)
    if (modalities.length > 0) {
      return {
        inputModalities: uniqueModalities(['text', ...modalities]),
        outputModalities: ['text'],
        features: ['streaming'],
      }
    }

    await this.getJson('/v1/models').catch(() => undefined)
    return defaultCapabilities
  }

  async chat(body: JsonObject, options: UpstreamChatOptions): Promise<unknown> {
    const response = await this.fetchImpl(this.url('/v1/chat/completions'), {
      method: 'POST',
      headers: this.createHeaders({
        'content-type': 'application/json',
      }),
      body: JSON.stringify(body),
      signal: options.signal,
    })

    if (!response.ok) {
      throw await formatUpstreamError(response)
    }

    return response.json()
  }

  async *streamChat(body: JsonObject, options: UpstreamChatOptions): AsyncIterable<GatewayChatStreamEvent> {
    const response = await this.fetchImpl(this.url('/v1/chat/completions'), {
      method: 'POST',
      headers: this.createHeaders({
        'content-type': 'application/json',
      }),
      body: JSON.stringify(body),
      signal: options.signal,
    })

    if (!response.ok) {
      throw await formatUpstreamError(response)
    }

    yield* parseSseEvents(response)
  }

  private async getJson(path: string): Promise<unknown> {
    const response = await this.fetchImpl(this.url(path), {
      headers: this.createHeaders(),
    })
    if (!response.ok) {
      throw new Error(`Request failed with status ${response.status}`)
    }

    return response.json()
  }

  private createHeaders(extra?: GatewayHeadersInit): Headers {
    const headers = new Headers(this.options.headers)
    if (this.options.apiKey && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${this.options.apiKey}`)
    }

    new Headers(extra).forEach((value, key) => headers.set(key, value))
    return headers
  }

  private url(path: string): string {
    return `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`
  }
}

function formatMessage(message: GatewayChatMessage): JsonObject {
  return {
    role: message.role,
    ...(message.content !== undefined ? { content: formatMessageContent(message.content) } : {}),
    ...(message.name ? { name: message.name } : {}),
    ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
    ...(message.toolCalls ? { tool_calls: message.toolCalls.map(formatToolCall) } : {}),
  }
}

function formatMessageContent(content: GatewayChatMessage['content']): unknown {
  if (typeof content === 'string' || content === null || content === undefined) {
    return content
  }

  return content.map(formatContentPart)
}

function formatContentPart(part: GatewayContentPart): JsonObject {
  if (part.type === 'text') {
    return {
      type: 'text',
      text: part.text,
    }
  }

  if (part.type === 'image') {
    return {
      type: 'image_url',
      image_url: {
        url: part.image.url ?? toDataUrl(part.image.data, part.image.mimeType),
        ...(part.image.detail ? { detail: part.image.detail } : {}),
      },
    }
  }

  if (part.type === 'audio') {
    return {
      type: 'input_audio',
      input_audio: {
        ...(part.audio.data ? { data: part.audio.data } : {}),
        ...(part.audio.url ? { url: part.audio.url } : {}),
        ...(part.audio.format ? { format: part.audio.format } : {}),
      },
    }
  }

  return {
    type: 'input_video',
    input_video: {
      ...(part.video.data ? { data: part.video.data } : {}),
      ...(part.video.url ? { url: part.video.url } : {}),
      ...(part.video.mimeType ? { mime_type: part.video.mimeType } : {}),
    },
  }
}

function formatChatResult(value: unknown): GatewayChatResult {
  if (!isObject(value)) {
    throw new GatewayError('llama-server returned an invalid chat completion response', {
      status: 502,
      code: 'invalid_backend_response',
    })
  }

  const choice = getFirstChoice(value)
  const message = isObject(choice?.message) ? choice.message : {}
  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls.map(parseToolCall).filter((toolCall): toolCall is GatewayToolCall => Boolean(toolCall))
    : undefined

  return {
    content: typeof message.content === 'string' || message.content === null ? message.content : null,
    ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    finishReason: normalizeFinishReason(choice?.finish_reason, toolCalls),
    usage: parseUsage(value.usage),
  }
}

async function* parseSseEvents(response: Response): AsyncIterable<GatewayChatStreamEvent> {
  const reader = response.body?.getReader()
  if (!reader) {
    return
  }

  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }

      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split(/\r?\n\r?\n/)
      buffer = blocks.pop() ?? ''

      for (const block of blocks) {
        yield* parseSseBlock(block)
      }
    }

    if (buffer.trim().length > 0) {
      yield* parseSseBlock(buffer)
    }
  } finally {
    reader.releaseLock()
  }
}

function* parseSseBlock(block: string): Iterable<GatewayChatStreamEvent> {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')

  if (data.length === 0 || data === '[DONE]') {
    return
  }

  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return
  }

  if (!isObject(value)) {
    return
  }

  const choice = getFirstChoice(value)
  const delta = isObject(choice?.delta) ? choice.delta : {}
  if (typeof delta.content === 'string' && delta.content.length > 0) {
    yield {
      type: 'content_delta',
      delta: delta.content,
    }
  }

  if (Array.isArray(delta.tool_calls)) {
    for (const rawToolCall of delta.tool_calls) {
      if (!isObject(rawToolCall) || typeof rawToolCall.index !== 'number') {
        continue
      }

      const rawFunction = isObject(rawToolCall.function) ? rawToolCall.function : {}
      yield {
        type: 'tool_call_delta',
        index: rawToolCall.index,
        ...(typeof rawToolCall.id === 'string' ? { id: rawToolCall.id } : {}),
        ...(typeof rawFunction.name === 'string' ? { name: rawFunction.name } : {}),
        ...(typeof rawFunction.arguments === 'string' ? { argumentsDelta: rawFunction.arguments } : {}),
      }
    }
  }

  if (choice?.finish_reason) {
    yield {
      type: 'finish',
      finishReason: normalizeFinishReason(choice.finish_reason),
      usage: parseUsage(value.usage),
    }
  }
}

function parseToolCall(value: unknown): GatewayToolCall | undefined {
  if (!isObject(value) || value.type !== 'function' || !isObject(value.function)) {
    return undefined
  }

  if (typeof value.function.name !== 'string' || typeof value.function.arguments !== 'string') {
    return undefined
  }

  return {
    ...(typeof value.id === 'string' ? { id: value.id } : {}),
    type: 'function',
    function: {
      name: value.function.name,
      arguments: value.function.arguments,
    },
  }
}

function formatToolCall(toolCall: GatewayToolCall): JsonObject {
  return {
    ...(toolCall.id ? { id: toolCall.id } : {}),
    type: 'function',
    function: {
      name: toolCall.function.name,
      arguments: toolCall.function.arguments,
    },
  }
}

function normalizeFinishReason(value: unknown, toolCalls: readonly unknown[] | undefined = undefined): GatewayFinishReason {
  if ((toolCalls?.length ?? 0) > 0 || value === 'tool_calls') {
    return 'tool_calls'
  }

  if (value === 'length') {
    return 'length'
  }

  if (value === 'error') {
    return 'error'
  }

  return 'stop'
}

function parseUsage(value: unknown): GatewayUsage | undefined {
  if (!isObject(value)) {
    return undefined
  }

  return {
    promptTokens: typeof value.prompt_tokens === 'number' ? value.prompt_tokens : undefined,
    completionTokens: typeof value.completion_tokens === 'number' ? value.completion_tokens : undefined,
    totalTokens: typeof value.total_tokens === 'number' ? value.total_tokens : undefined,
  }
}

function getFirstChoice(value: JsonObject): JsonObject | undefined {
  if (!Array.isArray(value.choices)) {
    return undefined
  }

  const choice = value.choices[0]
  return isObject(choice) ? choice : undefined
}

function getRequestInputModalities(request: GatewayChatRequest): GatewayInputModality[] {
  const modalities = new Set<GatewayInputModality>()
  for (const message of request.messages) {
    if (typeof message.content === 'string') {
      modalities.add('text')
      continue
    }

    if (!Array.isArray(message.content)) {
      continue
    }

    for (const part of message.content) {
      modalities.add(part.type)
    }
  }

  return Array.from(modalities)
}

function parseModalities(value: unknown): GatewayInputModality[] {
  if (!isObject(value)) {
    return []
  }

  const rawModalities = value.modalities
  if (Array.isArray(rawModalities)) {
    return rawModalities.filter(isInputModality)
  }

  if (isObject(rawModalities)) {
    const input = rawModalities.input ?? rawModalities.inputs
    if (Array.isArray(input)) {
      return input.filter(isInputModality)
    }
  }

  return []
}

function uniqueModalities(modalities: readonly GatewayInputModality[]): GatewayInputModality[] {
  return Array.from(new Set(modalities))
}

function isInputModality(value: unknown): value is GatewayInputModality {
  return value === 'text' || value === 'image' || value === 'audio' || value === 'video'
}

async function formatUpstreamError(response: Response): Promise<GatewayError> {
  let message = `llama-server request failed with status ${response.status}`
  try {
    const body = await response.json()
    if (isObject(body)) {
      if (isObject(body.error) && typeof body.error.message === 'string') {
        message = body.error.message
      } else if (typeof body.error === 'string') {
        message = body.error
      }
    }
  } catch {}

  return new GatewayError(message, {
    status: response.status,
    code: response.status >= 500 ? 'backend_error' : 'unsupported_request',
  })
}

async function findAvailablePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, host, () => {
      const address = server.address() as AddressInfo
      server.close((error) => {
        if (error) {
          reject(error)
          return
        }

        resolve(address.port)
      })
    })
  })
}

async function killProcessTree(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    treeKill(pid, 'SIGKILL', (error) => {
      if (!error || isProcessAlreadyExitedError(error)) {
        resolve()
        return
      }

      reject(error)
    })
  })
}

function toDataUrl(data: string | undefined, mimeType: string | undefined): string | undefined {
  if (!data || data.startsWith('data:')) {
    return data
  }

  return `data:${mimeType ?? 'application/octet-stream'};base64,${data}`
}

function createInternalApiKey(): string {
  return `llama_${crypto.randomUUID().replace(/-/g, '')}`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function isProcessAlreadyExitedError(error: Error): boolean {
  const message = error.message.toLowerCase()
  return message.includes('no such process')
    || message.includes('not found')
    || message.includes('not running')
    || message.includes('does not exist')
    || message.includes('no instance')
    || message.includes('esrch')
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
