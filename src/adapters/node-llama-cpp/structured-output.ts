import type {
  GbnfJsonSchema,
  LlamaChatSession,
  LlamaJsonSchemaGrammar,
} from 'node-llama-cpp'
import { validateJsonSchemaSubset } from '../../schema'
import type { GatewayChatRequest } from '../../types'
import { GatewayError } from '../../types'

export async function createResponseGrammar(
  session: LlamaChatSession,
  request: GatewayChatRequest,
): Promise<LlamaJsonSchemaGrammar<GbnfJsonSchema> | undefined> {
  if (request.responseFormat.type === 'text') {
    return undefined
  }

  const schema = request.responseFormat.type === 'json_object'
    ? { type: 'object' }
    : request.responseFormat.jsonSchema.schema
  const strict = request.responseFormat.type === 'json_schema'
    ? request.responseFormat.jsonSchema.strict
    : false
  const errors = validateJsonSchemaSubset(schema, {
    strict,
    location: 'response_format.json_schema.schema',
  })
  if (errors.length > 0) {
    throw new GatewayError(errors.join('; '), {
      status: 400,
      code: 'unsupported_request',
    })
  }

  return session.model.llama.createGrammarForJsonSchema<GbnfJsonSchema>(schema as Readonly<GbnfJsonSchema> & GbnfJsonSchema)
}
