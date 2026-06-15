import type { LlamaCppArtifacts } from '../../artifacts/llama-cpp'
import type {
  GatewayChatRequest,
  GatewayBackendCapabilities,
  JsonObject,
} from '../../types'

export type LlamaCppServerBackendOptions =
  | LlamaCppServerManagedBackendOptions
  | LlamaCppServerRemoteBackendOptions

export interface LlamaCppServerManagedBackendOptions extends LlamaCppServerBaseBackendOptions {
  mode?: 'managed'
  binaryPath: string
  artifacts: LlamaCppArtifacts
  cacheDir?: string
  args?: readonly string[]
  cwd?: string
  env?: Record<string, string>
  host?: string
  port?: number | 'auto'
  startupTimeoutMs?: number
  preload?: boolean
  apiKey?: string | 'auto'
}

export interface LlamaCppServerRemoteBackendOptions extends LlamaCppServerBaseBackendOptions {
  mode: 'remote'
  baseUrl: string
  headers?: GatewayHeadersInit
  apiKey?: string
  fetch?: typeof fetch
}

interface LlamaCppServerBaseBackendOptions {
  id: string
  aliases?: readonly string[]
  capabilities?: 'auto' | GatewayBackendCapabilities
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
