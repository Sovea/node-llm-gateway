# node-llama-cpp-gateway

OpenAI-compatible local gateway facade for `node-llama-cpp` model adapters.

The MVP supports:

- `POST /v1/chat/completions`
- non-streaming and streaming responses
- OpenAI-style `tools` / `tool_choice`, including parallel tool calls
- Structured Outputs via `response_format: { type: 'json_schema', ... }`
- optional localhost server binding through Hono

## Usage

```ts
import { LlamaChatSession, getLlama } from 'node-llama-cpp'
import { createNodeLlamaCppModel, serveGateway } from 'node-llama-cpp-gateway'

const llama = await getLlama()
const llamaModel = await llama.loadModel({ modelPath: '/path/to/model.gguf' })
const context = await llamaModel.createContext()
const session = new LlamaChatSession({
  contextSequence: context.getSequence(),
})

const model = createNodeLlamaCppModel({ session })

await serveGateway({
  model,
  port: 8080,
  protocols: ['openai'],
})
```

For in-process protocol calls without a localhost server:

```ts
import { createGateway } from 'node-llama-cpp-gateway'

const gateway = createGateway({
  model,
  protocols: ['openai'],
})

const response = await gateway.fetch('/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'local-llama',
    messages: [{ role: 'user', content: 'Say hello' }],
  }),
})
```

The `node-llama-cpp` adapter defaults to resetting session history for each request, matching the stateless OpenAI Chat Completions request model. It maps request `messages` into `node-llama-cpp` chat history, then prompts from the final user message when one is present. Tool calls are returned as OpenAI-compatible `tool_calls`; the gateway does not execute caller tools.

For tests or custom model backends, implement `GatewayModel` directly:

```ts
import type { GatewayModel } from 'node-llama-cpp-gateway'

const model: GatewayModel = {
  async completeChat() {
    return {
      content: 'Hello from a local model',
      finishReason: 'stop',
    }
  },
}
```

## Development

- Install dependencies:

```bash
pnpm install
```

- Run the unit tests:

```bash
pnpm test -- --run
```

- Build the library:

```bash
pnpm run build
```
