import type {
  GatewayBackend,
  GatewayBackendCapabilities,
  GatewayChatRequest,
  GatewayInputModality,
} from './types'
import { GatewayError } from './types'

export function assertBackendSupportsRequest(
  backend: GatewayBackend,
  request: GatewayChatRequest,
): void {
  const capabilities = normalizeBackendCapabilities(backend.capabilities)
  const inputModalities = getRequestInputModalities(request)

  for (const modality of inputModalities) {
    if (!capabilities.inputModalities.includes(modality)) {
      throw new GatewayError(`The selected model does not support ${modality} input`, {
        status: 400,
        code: 'unsupported_request',
      })
    }
  }

  if (request.stream && !capabilities.features.includes('streaming')) {
    throw new GatewayError('The selected model does not support streaming', {
      status: 400,
      code: 'unsupported_request',
    })
  }

  if (request.tools.length > 0 && !capabilities.features.includes('tool_calls')) {
    throw new GatewayError('The selected model does not support tool calls', {
      status: 400,
      code: 'unsupported_request',
    })
  }

  if (request.responseFormat.type !== 'text' && !capabilities.features.includes('structured_outputs')) {
    throw new GatewayError('The selected model does not support structured outputs', {
      status: 400,
      code: 'unsupported_request',
    })
  }

  const support = backend.supports?.(request)
  if (support && !support.ok) {
    throw new GatewayError(support.message, {
      status: 400,
      code: support.code === 'invalid_request' ? 'invalid_request' : 'unsupported_request',
    })
  }
}

export function normalizeBackendCapabilities(
  capabilities: GatewayBackendCapabilities,
): GatewayBackendCapabilities {
  return {
    inputModalities: capabilities.inputModalities ?? ['text'],
    outputModalities: capabilities.outputModalities ?? ['text'],
    features: capabilities.features ?? [],
  }
}

export function getRequestInputModalities(request: GatewayChatRequest): GatewayInputModality[] {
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
      if (part.type === 'text') {
        modalities.add('text')
        continue
      }
      if (part.type === 'image' || part.type === 'audio' || part.type === 'file') {
        modalities.add(part.type)
      }
    }
  }

  return Array.from(modalities)
}
