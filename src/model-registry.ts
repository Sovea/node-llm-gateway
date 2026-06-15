import { GatewayConfigurationError } from './types'
import type {
  GatewayBackend,
  ModelBinding,
  ModelInfo,
  ModelRegistry,
  ResolvedModel,
} from './types'

export interface CreateModelRegistryOptions {
  backends?: readonly GatewayBackend[] | Record<string, GatewayBackend>
  models: readonly ModelBinding[]
}

interface NormalizedModelBinding {
  readonly id: string
  readonly backend: GatewayBackend
  readonly backendId: string
  readonly backendModelId: string
  readonly aliases: readonly string[]
  readonly ownedBy?: string
  readonly created?: number
  readonly metadata?: Record<string, unknown>
}

export function defineModel(binding: ModelBinding): ModelBinding {
  return binding
}

export function createModelRegistry(options: CreateModelRegistryOptions): ModelRegistry {
  return new DefaultModelRegistry(normalizeBindings(options))
}

function normalizeBindings(options: CreateModelRegistryOptions): NormalizedModelBinding[] {
  const backendLookup = normalizeBackends(options.backends)
  if (options.models.length === 0) {
    return []
  }

  const seen = new Map<string, string>()
  return options.models.map((binding) => {
    assertModelKey(binding.id, 'model id')
    addModelKey(seen, binding.id, binding.id)

    const backend = resolveBackend(binding.backend, backendLookup, binding.id)
    const aliases = binding.aliases ?? []
    for (const alias of aliases) {
      assertModelKey(alias, `alias for model ${binding.id}`)
      addModelKey(seen, alias, binding.id)
    }

    return {
      id: binding.id,
      backend,
      backendId: typeof binding.backend === 'string' ? binding.backend : backend.id,
      backendModelId: binding.backendModelId ?? binding.id,
      aliases,
      ownedBy: binding.ownedBy,
      created: binding.created,
      metadata: binding.metadata,
    }
  })
}

function normalizeBackends(
  backends: readonly GatewayBackend[] | Record<string, GatewayBackend> | undefined,
): Map<string, GatewayBackend> {
  const lookup = new Map<string, GatewayBackend>()
  if (!backends) {
    return lookup
  }

  const entries = Array.isArray(backends)
    ? backends.map((backend) => [backend.id, backend] as const)
    : Object.entries(backends)
  for (const [id, backend] of entries) {
    assertModelKey(id, 'backend id')
    if (lookup.has(id)) {
      throw new GatewayConfigurationError(`Duplicate backend id "${id}"`)
    }
    lookup.set(id, backend)
  }

  return lookup
}

function resolveBackend(
  backend: string | GatewayBackend,
  lookup: Map<string, GatewayBackend>,
  modelId: string,
): GatewayBackend {
  if (typeof backend !== 'string') {
    return backend
  }

  const resolved = lookup.get(backend)
  if (!resolved) {
    throw new GatewayConfigurationError(`Model "${modelId}" references unknown backend "${backend}"`)
  }

  return resolved
}

function assertModelKey(value: string, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new GatewayConfigurationError(`${label} must be a non-empty string`)
  }
}

function addModelKey(seen: Map<string, string>, key: string, modelId: string): void {
  const existing = seen.get(key)
  if (existing) {
    throw new GatewayConfigurationError(`Duplicate model id or alias "${key}" for models "${existing}" and "${modelId}"`)
  }

  seen.set(key, modelId)
}

class DefaultModelRegistry implements ModelRegistry {
  private readonly records = new Map<string, NormalizedModelBinding>()
  private readonly lookup = new Map<string, NormalizedModelBinding>()

  constructor(bindings: readonly NormalizedModelBinding[]) {
    for (const binding of bindings) {
      this.records.set(binding.id, binding)
      this.lookup.set(binding.id, binding)
      for (const alias of binding.aliases) {
        this.lookup.set(alias, binding)
      }
    }
  }

  resolveModel(modelId: string): ResolvedModel | undefined {
    const binding = this.lookup.get(modelId)
    if (!binding) {
      return undefined
    }

    return {
      id: binding.id,
      requestedId: modelId,
      backendId: binding.backendId,
      backendModelId: binding.backendModelId,
      backend: binding.backend,
      info: this.infoFor(binding),
    }
  }

  listModels(): readonly ModelInfo[] {
    return Array.from(this.records.values()).map((binding) => this.infoFor(binding))
  }

  async dispose(): Promise<void> {
    const disposed = new Set<GatewayBackend>()
    for (const binding of this.records.values()) {
      if (disposed.has(binding.backend)) {
        continue
      }
      disposed.add(binding.backend)
      await binding.backend.dispose?.()
    }
  }

  private infoFor(binding: NormalizedModelBinding): ModelInfo {
    const backendInfo = binding.backend.getModelInfo(binding.backendModelId) ?? undefined
    return {
      id: binding.id,
      aliases: binding.aliases.length > 0 ? binding.aliases : undefined,
      name: backendInfo?.name ?? binding.id,
      path: backendInfo?.path,
      ownedBy: backendInfo?.ownedBy ?? binding.ownedBy ?? 'local',
      created: backendInfo?.created ?? binding.created,
      capabilities: backendInfo?.capabilities ?? binding.backend.capabilities,
      metadata: {
        ...backendInfo?.metadata,
        ...binding.metadata,
        backendId: binding.backendId,
        backendModelId: binding.backendModelId,
      },
    }
  }
}
