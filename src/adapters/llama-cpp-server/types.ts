import type { LlamaCppArtifacts } from '../../artifacts/llama-cpp'
import type {
  GatewayChatRequest,
  GatewayModelCapabilities,
  JsonObject,
} from '../../types'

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

export interface LlamaCppServerProcessOptions {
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

export interface LlamaCppServerClientOptions {
  baseUrl: string
  headers?: GatewayHeadersInit
  apiKey?: string
  fetch?: typeof fetch
}

export interface UpstreamChatOptions {
  stream: boolean
  signal?: AbortSignal
}

export type GatewayHeadersInit = ConstructorParameters<typeof Headers>[0]
