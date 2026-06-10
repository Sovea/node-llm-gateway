import type {
  GbnfJsonSchema,
  LlamaChatSession,
  LlamaJsonSchemaGrammar,
} from 'node-llama-cpp'
import type { GatewayChatRequest } from '../../types'

export async function createResponseGrammar(
  session: LlamaChatSession,
  request: GatewayChatRequest,
): Promise<LlamaJsonSchemaGrammar<GbnfJsonSchema> | undefined> {
  if (request.responseFormat.type !== 'json_schema') {
    return undefined
  }

  const schema = request.responseFormat.jsonSchema.schema as Readonly<GbnfJsonSchema> & GbnfJsonSchema
  return session.model.llama.createGrammarForJsonSchema<GbnfJsonSchema>(schema)
}
