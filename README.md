# @sovea/node-llm-gateway

OpenAI-compatible gateway for Node/Electron local LLM backends, including `node-llama-cpp` and `llama.cpp` `llama-server`.

The MVP supports:

- `POST /v1/chat/completions`
- non-streaming and streaming responses
- OpenAI-style `tools` / `tool_choice`, including parallel tool calls
- Structured Outputs via `response_format: { type: 'json_schema', ... }`
- optional localhost server binding through Hono

## Usage

```ts
import { createModelRegistry, serveGateway } from '@sovea/node-llm-gateway'

const modelRegistry = await createModelRegistry({
  cacheDir: './models',
  models: [
    {
      id: 'local-llama',
      source: 'hf:user/model:Q4_K_M',
    },
  ],
})

await serveGateway({
  modelRegistry,
  port: 8080,
  protocols: ['openai'],
})
```

For in-process protocol calls without a localhost server:

```ts
import { createGateway } from '@sovea/node-llm-gateway'

const gateway = createGateway({
  modelRegistry,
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

For custom model backends, implement `ModelRegistry` and return `GatewayModel` instances:

```ts
import type { ModelRegistry } from '@sovea/node-llm-gateway'

const modelRegistry: ModelRegistry = {
  getModel(modelId) {
    if (modelId !== 'local-llama') {
      return undefined
    }

    return {
      async completeChat() {
        return {
          content: 'Hello from a local model',
          finishReason: 'stop',
        }
      },
    }
  },
  listModels() {
    return [{ id: 'local-llama' }]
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
