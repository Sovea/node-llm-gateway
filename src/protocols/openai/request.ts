import type {
  GatewayChatRequest,
  GatewayNoopOptions,
  GatewayStreamOptions,
  GatewayUnsupportedOptions,
  JsonObject,
} from '../../types'
import { openAIError } from './errors'
import { parseMessage } from './messages'
import { parseResponseFormat } from './response-format'
import { parseToolChoice, parseTools } from './tools'
import { isObject } from './utils'

interface ParseResult {
  request?: GatewayChatRequest
  error?: Response
}

export async function parseChatCompletionRequest(request: Request): Promise<ParseResult> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return { error: openAIError('Request body must be valid JSON', 400) }
  }

  if (!isObject(body)) {
    return { error: openAIError('Request body must be a JSON object', 400) }
  }

  if ('functions' in body || 'function_call' in body) {
    return { error: openAIError('Legacy functions/function_call are not supported; use tools/tool_choice', 400) }
  }

  if (body.n !== undefined && body.n !== 1) {
    return { error: openAIError('n > 1 is not supported by the MVP', 400) }
  }

  if (typeof body.model !== 'string' || !body.model) {
    return { error: openAIError('model is required', 400, 'invalid_request_error', 'model') }
  }

  if (!Array.isArray(body.messages)) {
    return { error: openAIError('messages must be an array', 400, 'invalid_request_error', 'messages') }
  }

  const messages = body.messages.map((message, index) => parseMessage(message, index))
  const invalidMessage = messages.find((message) => message.error)
  if (invalidMessage?.error) {
    return { error: invalidMessage.error }
  }

  const tools = parseTools(body.tools)
  if (tools.error) {
    return { error: tools.error }
  }

  const toolChoice = parseToolChoice(body.tool_choice)
  if (toolChoice.error) {
    return { error: toolChoice.error }
  }

  const responseFormat = parseResponseFormat(body.response_format)
  if (responseFormat.error) {
    return { error: responseFormat.error }
  }

  if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== 'boolean') {
    return { error: openAIError('parallel_tool_calls must be a boolean', 400, 'invalid_request_error', 'parallel_tool_calls') }
  }

  const maxTokens = getMaxTokens(body)
  if (maxTokens.error) {
    return { error: maxTokens.error }
  }

  const unsupported = parseUnsupportedOptions(body)
  if (unsupported.error) {
    return { error: unsupported.error }
  }

  const streamOptions = parseStreamOptions(body)
  if (streamOptions.error) {
    return { error: streamOptions.error }
  }

  const sampling = parseSamplingOptions(body)
  if (sampling.error) {
    return { error: sampling.error }
  }

  return {
    request: {
      model: body.model,
      messages: messages.map((message) => message.value),
      stream: body.stream === true,
      temperature: sampling.value.temperature,
      topP: sampling.value.topP,
      maxTokens: maxTokens.value,
      stop: sampling.value.stop,
      presencePenalty: sampling.value.presencePenalty,
      frequencyPenalty: sampling.value.frequencyPenalty,
      seed: sampling.value.seed,
      tools: tools.value,
      toolChoice: toolChoice.value,
      parallelToolCalls: body.parallel_tool_calls === undefined ? true : body.parallel_tool_calls === true,
      responseFormat: responseFormat.value,
      streamOptions: streamOptions.value,
      unsupportedOptions: unsupported.value,
      noopOptions: parseNoopOptions(body),
      signal: request.signal,
      raw: body,
    },
  }
}

function getMaxTokens(body: JsonObject): { value?: number, error?: Response } {
  if (body.max_completion_tokens !== undefined) {
    if (typeof body.max_completion_tokens !== 'number' || !Number.isFinite(body.max_completion_tokens) || body.max_completion_tokens < 0) {
      return { error: openAIError('max_completion_tokens must be a non-negative number', 400, 'invalid_request_error', 'max_completion_tokens') }
    }

    return { value: body.max_completion_tokens }
  }

  if (body.max_tokens !== undefined) {
    if (typeof body.max_tokens !== 'number' || !Number.isFinite(body.max_tokens) || body.max_tokens < 0) {
      return { error: openAIError('max_tokens must be a non-negative number', 400, 'invalid_request_error', 'max_tokens') }
    }

    return { value: body.max_tokens }
  }

  return {}
}

function parseSamplingOptions(body: JsonObject): {
  value: Pick<GatewayChatRequest, 'temperature' | 'topP' | 'stop' | 'presencePenalty' | 'frequencyPenalty' | 'seed'>
  error?: Response
} {
  const temperature = optionalNumber(body.temperature, 'temperature')
  if (temperature.error) {
    return { value: {}, error: temperature.error }
  }
  if (temperature.value !== undefined && (temperature.value < 0 || temperature.value > 2)) {
    return { value: {}, error: openAIError('temperature must be between 0 and 2', 400, 'invalid_request_error', 'temperature') }
  }

  const topP = optionalNumber(body.top_p, 'top_p')
  if (topP.error) {
    return { value: {}, error: topP.error }
  }
  if (topP.value !== undefined && (topP.value < 0 || topP.value > 1)) {
    return { value: {}, error: openAIError('top_p must be between 0 and 1', 400, 'invalid_request_error', 'top_p') }
  }

  const presencePenalty = optionalNumber(body.presence_penalty, 'presence_penalty')
  if (presencePenalty.error) {
    return { value: {}, error: presencePenalty.error }
  }
  if (presencePenalty.value !== undefined && (presencePenalty.value < -2 || presencePenalty.value > 2)) {
    return { value: {}, error: openAIError('presence_penalty must be between -2 and 2', 400, 'invalid_request_error', 'presence_penalty') }
  }

  const frequencyPenalty = optionalNumber(body.frequency_penalty, 'frequency_penalty')
  if (frequencyPenalty.error) {
    return { value: {}, error: frequencyPenalty.error }
  }
  if (frequencyPenalty.value !== undefined && (frequencyPenalty.value < -2 || frequencyPenalty.value > 2)) {
    return { value: {}, error: openAIError('frequency_penalty must be between -2 and 2', 400, 'invalid_request_error', 'frequency_penalty') }
  }

  const seed = optionalNumber(body.seed, 'seed')
  if (seed.error) {
    return { value: {}, error: seed.error }
  }
  if (seed.value !== undefined && !Number.isInteger(seed.value)) {
    return { value: {}, error: openAIError('seed must be an integer', 400, 'invalid_request_error', 'seed') }
  }

  const stop = parseStop(body.stop)
  if (stop.error) {
    return { value: {}, error: stop.error }
  }

  return {
    value: {
      temperature: temperature.value,
      topP: topP.value,
      stop: stop.value,
      presencePenalty: presencePenalty.value,
      frequencyPenalty: frequencyPenalty.value,
      seed: seed.value,
    },
  }
}

function parseStop(value: unknown): { value?: string | readonly string[], error?: Response } {
  if (value === undefined || value === null) {
    return {}
  }

  if (typeof value === 'string') {
    return { value }
  }

  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    return { error: openAIError('stop must be a string or an array of strings', 400, 'invalid_request_error', 'stop') }
  }

  if (value.length > 4) {
    return { error: openAIError('stop supports up to 4 sequences', 400, 'invalid_request_error', 'stop') }
  }

  return { value }
}

function parseStreamOptions(body: JsonObject): { value: GatewayStreamOptions, error?: Response } {
  const value = body.stream_options
  if (value === undefined) {
    return { value: { includeUsage: false, includeObfuscation: false } }
  }

  if (!isObject(value)) {
    return {
      value: { includeUsage: false, includeObfuscation: false },
      error: openAIError('stream_options must be an object', 400, 'invalid_request_error', 'stream_options'),
    }
  }

  if (body.stream !== true) {
    return {
      value: { includeUsage: false, includeObfuscation: false },
      error: openAIError('stream_options can only be set when stream is true', 400, 'invalid_request_error', 'stream_options'),
    }
  }

  if (value.include_usage !== undefined && typeof value.include_usage !== 'boolean') {
    return {
      value: { includeUsage: false, includeObfuscation: false },
      error: openAIError('stream_options.include_usage must be a boolean', 400, 'invalid_request_error', 'stream_options.include_usage'),
    }
  }

  if (value.include_obfuscation !== undefined && typeof value.include_obfuscation !== 'boolean') {
    return {
      value: { includeUsage: false, includeObfuscation: false },
      error: openAIError('stream_options.include_obfuscation must be a boolean', 400, 'invalid_request_error', 'stream_options.include_obfuscation'),
    }
  }

  if (value.include_obfuscation === true) {
    return {
      value: { includeUsage: false, includeObfuscation: false },
      error: openAIError('stream_options.include_obfuscation is not supported', 400, 'invalid_request_error', 'stream_options.include_obfuscation', 'unsupported_request'),
    }
  }

  return {
    value: {
      includeUsage: value.include_usage === true,
      includeObfuscation: false,
    },
  }
}

function parseUnsupportedOptions(body: JsonObject): { value: GatewayUnsupportedOptions, error?: Response } {
  const unsupported: GatewayUnsupportedOptions = {}

  if (body.logprobs !== undefined) {
    if (typeof body.logprobs !== 'boolean') {
      return { value: unsupported, error: openAIError('logprobs must be a boolean', 400, 'invalid_request_error', 'logprobs') }
    }
    if (body.logprobs) {
      return { value: unsupported, error: unsupportedOption('logprobs') }
    }
    unsupported.logprobs = false
  }

  if (body.top_logprobs !== undefined) {
    if (typeof body.top_logprobs !== 'number' || !Number.isInteger(body.top_logprobs) || body.top_logprobs < 0 || body.top_logprobs > 20) {
      return { value: unsupported, error: openAIError('top_logprobs must be an integer between 0 and 20', 400, 'invalid_request_error', 'top_logprobs') }
    }
    return { value: unsupported, error: unsupportedOption('top_logprobs') }
  }

  if (body.modalities !== undefined) {
    if (!Array.isArray(body.modalities) || !body.modalities.every((item) => typeof item === 'string')) {
      return { value: unsupported, error: openAIError('modalities must be an array of strings', 400, 'invalid_request_error', 'modalities') }
    }
    if (body.modalities.some((modality) => modality !== 'text')) {
      return { value: unsupported, error: unsupportedOption('modalities') }
    }
    unsupported.outputModalities = body.modalities
  }

  for (const [wireName, fieldName] of [
    ['audio', 'audio'],
    ['web_search_options', 'webSearchOptions'],
    ['prediction', 'prediction'],
    ['moderation', 'moderation'],
    ['logit_bias', 'logitBias'],
  ] as const) {
    const value = body[wireName]
    if (value !== undefined) {
      if (!isObject(value)) {
        return { value: unsupported, error: openAIError(`${wireName} must be an object`, 400, 'invalid_request_error', wireName) }
      }
      unsupported[fieldName] = value
      return { value: unsupported, error: unsupportedOption(wireName) }
    }
  }

  for (const [wireName, fieldName] of [
    ['reasoning_effort', 'reasoningEffort'],
    ['verbosity', 'verbosity'],
  ] as const) {
    const value = body[wireName]
    if (value !== undefined) {
      if (typeof value !== 'string') {
        return { value: unsupported, error: openAIError(`${wireName} must be a string`, 400, 'invalid_request_error', wireName) }
      }
      unsupported[fieldName] = value
      return { value: unsupported, error: unsupportedOption(wireName) }
    }
  }

  return { value: unsupported }
}

function parseNoopOptions(body: JsonObject): GatewayNoopOptions {
  const noop: GatewayNoopOptions = {}
  if (isObject(body.metadata)) {
    noop.metadata = body.metadata
  }
  if (typeof body.store === 'boolean') {
    noop.store = body.store
  }
  if (typeof body.user === 'string') {
    noop.user = body.user
  }
  if (typeof body.safety_identifier === 'string') {
    noop.safetyIdentifier = body.safety_identifier
  }
  if (typeof body.prompt_cache_key === 'string') {
    noop.promptCacheKey = body.prompt_cache_key
  }
  if (typeof body.prompt_cache_retention === 'string') {
    noop.promptCacheRetention = body.prompt_cache_retention
  }
  if (typeof body.service_tier === 'string') {
    noop.serviceTier = body.service_tier
  }

  return noop
}

function optionalNumber(value: unknown, param: string): { value?: number, error?: Response } {
  if (value === undefined) {
    return {}
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { error: openAIError(`${param} must be a finite number`, 400, 'invalid_request_error', param) }
  }

  return { value }
}

function unsupportedOption(param: string): Response {
  return openAIError(`${param} is not supported by this OpenAI-compatible gateway`, 400, 'invalid_request_error', param, 'unsupported_request')
}
