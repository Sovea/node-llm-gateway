# @sovea/node-llm-gateway

OpenAI-compatible gateway for Node/Electron local LLM backends.

The current implementation exposes an explicit OpenAI Chat Completions subset through either:

- an in-memory `fetch`-style gateway for Node/Electron callers
- an optional localhost HTTP server backed by Hono

Implemented backends are:

- `node-llama-cpp`, loaded in-process through a model registry
- `llama.cpp` `llama-server`, either as a managed private subprocess or as a remote compatible server
- custom `GatewayModel` implementations for tests and advanced integrations

Only the OpenAI-compatible protocol is implemented today. Other compatibility protocols are design direction, not current API.

## Install

```bash
pnpm add @sovea/node-llm-gateway node-llama-cpp
```

`node-llama-cpp` is a peer dependency and is required for the `node-llama-cpp` backend and for artifact resolution helpers.

## Quick Start

Create a registry, then use the same registry with either `gateway.fetch(...)` or `serveGateway(...)`.

```ts
import {
  createGateway,
  createModelRegistry,
  llamaCppArtifacts,
  nodeLlamaCppModel,
  serveGateway,
} from '@sovea/node-llm-gateway'

const modelRegistry = await createModelRegistry({
  cacheDir: './models',
  models: [
    nodeLlamaCppModel({
      id: 'local-llama',
      aliases: ['default'],
      artifacts: llamaCppArtifacts({
        model: { source: 'hf:user/model:Q4_K_M' },
      }),
    }),
  ],
})

const gateway = createGateway({
  modelRegistry,
  protocols: ['openai'],
})

const response = await gateway.fetch('/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'default',
    messages: [{ role: 'user', content: 'Say hello' }],
  }),
})

console.log(await response.json())
```

To expose the same protocol over localhost:

```ts
const served = serveGateway({
  modelRegistry,
  port: 8080,
  protocols: ['openai'],
})

await served.ready
console.log(served.url)

// Later:
await served.dispose()
```

`served.close()` closes the HTTP server only by default. `served.dispose()` closes the server and disposes the registry. You can also pass `disposeModelRegistryOnClose: true` to make `close()` dispose loaded models.

## `llama-server` Backend

Use `llamaCppServerModel(...)` when you want to route through `llama.cpp`'s OpenAI-compatible server API.

Managed mode starts a private `llama-server` subprocess. The gateway still handles the public OpenAI-compatible request; it is not a transparent Hono reverse proxy.

```ts
import {
  createModelRegistry,
  llamaCppArtifacts,
  llamaCppServerModel,
} from '@sovea/node-llm-gateway'

const modelRegistry = await createModelRegistry({
  cacheDir: './models',
  models: [
    llamaCppServerModel({
      id: 'vision-local',
      binaryPath: 'D:/llama.cpp/llama-server.exe',
      artifacts: llamaCppArtifacts({
        model: { source: 'D:/models/vision-model.gguf' },
        mmproj: { source: 'D:/models/mmproj-vision-model.gguf' },
      }),
      args: ['--ctx-size', '8192'],
      apiKey: 'auto',
      capabilities: {
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        features: ['streaming'],
      },
    }),
  ],
})
```

Managed defaults:

- host: `127.0.0.1`
- port: automatically selected private port unless `port` is provided
- startup timeout: `120000` ms
- process start: `execa(binaryPath, args, { shell: false, ... })`
- readiness probes: `/health`, `/v1/models`, then `/props`
- disposal: graceful kill, then process-tree kill if it does not exit promptly

Remote mode targets an already-running compatible server:

```ts
const modelRegistry = await createModelRegistry({
  models: [
    llamaCppServerModel({
      mode: 'remote',
      id: 'remote-llama',
      baseUrl: 'http://127.0.0.1:8081',
      apiKey: 'local-secret',
      capabilities: {
        inputModalities: ['text'],
        outputModalities: ['text'],
        features: ['streaming'],
      },
    }),
  ],
})
```

If `capabilities` is omitted or set to `'auto'`, the `llama-server` adapter probes `/props` for input modalities and falls back to text-only streaming capabilities when probing is unavailable. Declare capabilities manually when a selected `llama-server` build or model supports modalities that probing does not report reliably.

## OpenAI-Compatible Surface

Implemented route:

- `POST /v1/chat/completions`

Supported request features:

- non-streaming and SSE streaming responses
- `model` routing through declared registry ids and aliases
- message roles `developer`, `system`, `user`, `assistant`, `tool`, and deprecated `function`
- user content parts `text`, `image_url`, `input_audio`, and `file`, subject to backend capabilities
- assistant `tool_calls`, legacy assistant `function_call`, and assistant `refusal` content parts
- `temperature`, `top_p`, `max_tokens`, `max_completion_tokens`, `stop`, `presence_penalty`, `frequency_penalty`, and `seed`
- OpenAI-style function `tools`, `tool_choice`, and `parallel_tool_calls`
- JSON mode with `response_format: { type: 'json_object' }`
- Structured Outputs with `response_format: { type: 'json_schema', ... }`
- `stream_options.include_usage`

Accepted as local no-ops:

- `metadata`
- `store`
- `user`
- `safety_identifier`
- `prompt_cache_key`
- `prompt_cache_retention`
- `service_tier`

Rejected with OpenAI-shaped `invalid_request_error` responses:

- `n > 1`
- request-level legacy `functions` / `function_call`
- `logprobs: true` and `top_logprobs`
- non-text output modalities and `audio`
- `web_search_options`, `prediction`, `moderation`, `reasoning_effort`, `verbosity`, and `logit_bias`
- custom tools and `allowed_tools`
- `stream_options.include_obfuscation`

The gateway returns OpenAI-shaped errors for validation failures, unknown models, unsupported backend capabilities, and backend failures.

## Backend Notes

The `node-llama-cpp` adapter is stateless per request by default. It resets session history, maps OpenAI messages into `node-llama-cpp` chat history, and uses the final user message as the generation prompt when one is present.

`node-llama-cpp` supports text input only in this gateway. Image, audio, and file parts are rejected explicitly instead of being stringified into prompts.

Function tools are exposed to `node-llama-cpp` as sentinel handlers so model-requested tool calls can be returned to the caller. The gateway does not execute caller tools or continue generation with fake tool results.

Structured Outputs and JSON mode use `session.model.llama.createGrammarForJsonSchema(...)` when available. The `node-llama-cpp` adapter rejects a single generation that combines tool calling with grammar-constrained output.

Registry-loaded models serialize concurrent requests to the same loaded model to protect mutable sessions. Different model entries can run concurrently.

## Artifact Cache

`llamaCppArtifacts(...)` resolves model files through `node-llama-cpp`'s `resolveModelFile(...)`.

Artifact files are cached under:

```txt
<cacheDir>/artifacts/<readable-name>-<hash>/
```

The cache hash is based on the artifact source with query strings removed, so signed URLs and download-only query parameters do not fragment the cache. Use `cacheId` when the query string is part of the actual file identity.

```ts
llamaCppArtifacts({
  model: {
    source: 'https://example.test/model.gguf?signature=...',
    cacheId: 'model-gguf-v1',
  },
})
```

Explicit Hugging Face file artifacts such as `hf:user/model/path/to/file.gguf#branch` are normalized before resolution.

## Custom Models

For custom backends, implement `ModelRegistry` and return `GatewayModel` instances:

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

```bash
pnpm install
pnpm test -- --run
pnpm run typecheck
pnpm run build
```
