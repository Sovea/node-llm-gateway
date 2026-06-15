import { randomBytes } from 'node:crypto'
import { assertBackendSupportsRequest } from './capabilities'
import { createRuntimeFromRegistry, requireResolvedModel, streamFromComplete } from './model-runtime'
import { openAIProtocol } from './protocols/openai/index'
import type {
  CreateGatewayOptions,
  Gateway,
  GatewayCore,
  GatewayFetchInput,
  GatewayModelRuntime,
  GatewayProtocol,
  GatewayProtocolInput,
  HttpMethod,
  RegisteredGatewayRoute,
} from './types'
import { GatewayConfigurationError as ConfigurationError } from './types'

const defaultRequestOrigin = 'http://gateway.local'

export function createGateway(options: CreateGatewayOptions): Gateway {
  if (!options.protocols.length) {
    throw new ConfigurationError('At least one protocol must be explicitly declared')
  }

  if (!options.runtime && !options.registry) {
    throw new ConfigurationError('A runtime or registry must be provided')
  }

  if (options.runtime && options.registry) {
    throw new ConfigurationError('Provide either runtime or registry, not both')
  }

  const runtime = options.runtime ?? createRuntimeFromRegistry(options.registry!)
  const core = createGatewayCore(runtime)
  const routes = normalizeProtocols(options.protocols).flatMap((protocol) => {
    return protocol.routes({ core }).map((route) => ({
      ...route,
      protocol: protocol.name,
    }))
  })

  assertUniqueRoutes(routes)

  return {
    routes,
    fetch(input, init) {
      const request = toRequest(input, init)
      const route = matchRoute(routes, request)

      if (!route) {
        return Promise.resolve(jsonResponse({ error: 'Not found' }, 404))
      }

      return route.handle(request)
    },
  }
}

export function createGatewayCore(runtime: GatewayModelRuntime): GatewayCore {
  return {
    async completeChat(request) {
      const resolved = await requireResolvedModel(runtime, request.model)
      const backendRequest = { ...request, model: resolved.backendModelId }
      request.model = resolved.id
      assertBackendSupportsRequest(resolved.backend, backendRequest)
      return resolved.backend.completeChat(backendRequest, {
        requestId: createRequestId(),
        model: resolved.backendModelId,
        publicModelId: resolved.id,
        backendId: resolved.backendId,
        backendModelId: resolved.backendModelId,
        signal: request.signal,
        metadata: request.noopOptions.metadata,
      })
    },
    async streamChat(request) {
      const resolved = await requireResolvedModel(runtime, request.model)
      const backendRequest = { ...request, model: resolved.backendModelId }
      request.model = resolved.id
      assertBackendSupportsRequest(resolved.backend, backendRequest)
      const context = {
        requestId: createRequestId(),
        model: resolved.backendModelId,
        publicModelId: resolved.id,
        backendId: resolved.backendId,
        backendModelId: resolved.backendModelId,
        signal: request.signal,
        metadata: request.noopOptions.metadata,
      }
      if (resolved.backend.streamChat) {
        return resolved.backend.streamChat(backendRequest, context)
      }

      return streamFromComplete(resolved.backend.completeChat(backendRequest, context))
    },
    async listModels() {
      return runtime.listModels()
    },
    async resolveModel(modelId) {
      return runtime.resolveModel(modelId)
    },
  }
}

function normalizeProtocols(protocols: GatewayProtocolInput[]): GatewayProtocol[] {
  return protocols.map((protocol) => {
    if (protocol === 'openai') {
      return openAIProtocol()
    }

    if (typeof protocol === 'string') {
      throw new ConfigurationError(`Unsupported protocol: ${protocol}`)
    }

    return protocol
  })
}

function assertUniqueRoutes(routes: RegisteredGatewayRoute[]): void {
  const seen = new Set<string>()
  for (const route of routes) {
    const key = routeKey(route.method, route.path)
    if (seen.has(key)) {
      throw new ConfigurationError(`Duplicate protocol route registered: ${key}`)
    }
    seen.add(key)
  }
}

function matchRoute(routes: readonly RegisteredGatewayRoute[], request: Request): RegisteredGatewayRoute | undefined {
  const url = new URL(request.url)
  const method = request.method.toUpperCase() as HttpMethod
  return routes.find((route) => route.method === method && pathMatches(route.path, url.pathname))
}

function toRequest(input: GatewayFetchInput, init?: RequestInit): Request {
  if (input instanceof Request) {
    return init ? new Request(input, init) : input
  }

  const url = input instanceof URL ? input : new URL(String(input), defaultRequestOrigin)
  return new Request(url, init)
}

function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`
}

function pathMatches(routePath: string, requestPath: string): boolean {
  if (routePath === requestPath) {
    return true
  }
  const routeParts = routePath.split('/')
  const requestParts = requestPath.split('/')
  if (routeParts.length !== requestParts.length) {
    return false
  }

  return routeParts.every((part, index) => part.startsWith(':') || part === requestParts[index])
}

function jsonResponse(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: {
      'cache-control': 'no-store',
    },
  })
}

function createRequestId(): string {
  return `gw_${randomBytes(12).toString('base64url')}`
}
