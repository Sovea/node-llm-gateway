import { GatewayError } from '../types'

export interface SerializedError {
  message: string
  name?: string
  stack?: string
  status?: number
  code?: string
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof GatewayError) {
    return {
      message: error.message,
      name: error.name,
      stack: error.stack,
      status: error.status,
      code: error.code,
    }
  }

  if (error instanceof Error) {
    const candidate = error as Error & { status?: unknown, code?: unknown }
    return {
      message: error.message,
      name: error.name,
      stack: error.stack,
      status: typeof candidate.status === 'number' ? candidate.status : undefined,
      code: typeof candidate.code === 'string' ? candidate.code : undefined,
    }
  }

  return {
    message: String(error),
  }
}

export function deserializeError(error: SerializedError): Error {
  const deserialized = typeof error.status === 'number' || error.code
    ? new GatewayError(error.message, {
        status: error.status,
        code: error.code,
      })
    : new Error(error.message)
  if (error.name) {
    deserialized.name = error.name
  }
  if (error.stack) {
    deserialized.stack = error.stack
  }
  return deserialized
}
