import { getRequiredModel, streamFromComplete } from './model-runtime'
import { openAIProtocol } from './protocols/openai/index'
import type {
  CreateGatewayOptions,
  Gateway,
  GatewayCore,
  GatewayFetchInput,
  GatewayProtocol,
  GatewayProtocolInput,
  HttpMethod,
  ModelRegistry,
  RegisteredGatewayRoute,
} from './types'
import { GatewayConfigurationError as ConfigurationError } from './types'

const defaultRequestOrigin = 'http://gateway.local'

export function createGateway(options: CreateGatewayOptions): Gateway {
  if (!options.protocols.length) {
    throw new ConfigurationError('At least one protocol must be explicitly declared')
  }

  if (!options.modelRegistry) {
    throw new ConfigurationError('A modelRegistry must be provided')
  }

  const core = createGatewayCore(options.modelRegistry)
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

export function createGatewayCore(modelRegistry: ModelRegistry): GatewayCore {
  return {
    async completeChat(request) {
      const model = await getRequiredModel(modelRegistry, request.model)
      return model.completeChat(request)
    },
    async streamChat(request) {
      const model = await getRequiredModel(modelRegistry, request.model)
      if (model.streamChat) {
        return model.streamChat(request)
      }

      return streamFromComplete(model.completeChat(request))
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
  return routes.find((route) => route.method === method && route.path === url.pathname)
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

function jsonResponse(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: {
      'cache-control': 'no-store',
    },
  })
}
