import { GatewayError } from '../../types'

export function formatGenerationError(error: unknown): Response {
  if (error instanceof GatewayError) {
    return openAIError(
      error.message,
      error.status,
      error.status >= 500 ? 'server_error' : 'invalid_request_error',
      undefined,
      error.code,
    )
  }

  return openAIError(error instanceof Error ? error.message : 'Model generation failed', 500, 'server_error')
}

export function openAIError(
  message: string,
  status: number,
  type = 'invalid_request_error',
  param?: string,
  code?: string,
): Response {
  return Response.json({
    error: {
      message,
      type,
      param: param ?? null,
      code: code ?? null,
    },
  }, { status })
}
