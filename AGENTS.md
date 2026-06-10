# @sovea/node-llm-gateway Implementation Notes

This file records the current implementation state and project-level constraints for `@sovea/node-llm-gateway`. Keep it aligned with source code, tests, and README. Do not document planned work as if it already exists.

## Current Positioning

`@sovea/node-llm-gateway` is an npm package for local model access from Node/Electron. It exposes local backend model capabilities through OpenAI-compatible Chat Completions, either through an in-memory `fetch` facade or through an optional localhost HTTP server.

Implemented protocol support is OpenAI Chat Completions only:

```ts
const gateway = createGateway({
  modelRegistry,
  protocols: ['openai'],
})

const response = await gateway.fetch('/v1/chat/completions', {
  method: 'POST',
  body: JSON.stringify(payload),
})
```

```ts
const served = serveGateway({
  modelRegistry,
  port: 8080,
  protocols: ['openai'],
})
```

Anthropic-compatible APIs, OpenAI Responses API, embeddings, legacy completions, and gateway-side tool execution are not implemented.

## Public API Shape

Keep the public facade simple:

- `createModelRegistry(...)` owns declared models, artifact resolution, lazy loading, optional preload, alias lookup, same-model serialization, and disposal.
- `createGateway({ modelRegistry, protocols })` owns protocol registration and in-memory request dispatch.
- `createGatewayApp(...)` adapts the same gateway routes to a Hono app.
- `serveGateway(...)` owns localhost server binding and server lifecycle.
- `openAIProtocol(...)` is the currently implemented protocol factory.

Current public backend helpers:

- `nodeLlamaCppModel(...)`
- `createNodeLlamaCppModel(...)`
- `llamaCppServerModel(...)`
- `llamaCppArtifacts(...)`
- `resolveLlamaCppArtifacts(...)`
- `modelRegistryEntry(...)`

The generic gateway API should continue to receive a `ModelRegistry`. Do not restore a direct `createGateway({ model })` style entry point.

## Internal Boundaries

Preserve the existing layering:

- `types.ts`: shared gateway contracts and error classes.
- `gateway.ts`: protocol normalization, route registration, duplicate route checks, fetch dispatch, and backend-neutral gateway core.
- `model-registry.ts`: model declarations, artifact-backed node-llama-cpp loading, lazy loading, preloading, aliases, request serialization, and disposal.
- `protocols/openai/*`: OpenAI request parsing, validation, error formatting, response formatting, and SSE framing.
- `adapters/node-llama-cpp/*`: in-process `node-llama-cpp` session integration.
- `adapters/llama-cpp-server/*`: private or remote `llama-server` client/process integration.
- `server/hono.ts`: optional localhost server binding only.

Design boundaries:

- Gateway core must not depend on Hono.
- Gateway core must not know protocol-specific OpenAI details beyond receiving normalized `GatewayChatRequest` objects.
- Protocol handlers must not import concrete backend implementations.
- Backend adapters must not own public OpenAI route semantics.
- In-memory `gateway.fetch(...)` must not start a client-facing gateway server.

## Model Registry

`createModelRegistry(...)` currently accepts model factory entries, not raw `{ id, source }` objects.

Use the artifact-based node adapter shape:

```ts
const registry = await createModelRegistry({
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
```

Registry behavior that should be preserved:

- empty model lists are configuration errors
- duplicate ids and aliases are configuration errors
- `getModel(idOrAlias)` lazy-loads and reuses the loaded model
- concurrent first loads for the same model share one load promise
- registry-loaded models serialize same-model generation to protect mutable sessions
- different model entries may run concurrently
- `preload: true` preloads all models, `preload: ['id']` preloads selected models
- per-entry `preload: true` is also supported
- `dispose()` releases loaded resources in reverse load order when resources expose `dispose()`

## Artifact Resolution

`llamaCppArtifacts(...)` supports a required `model` artifact and an optional `mmproj` artifact.

Artifacts resolve through `node-llama-cpp`'s `resolveModelFile(...)`. The gateway should not implement its own downloader or cryptographic validation.

Cache behavior:

- artifact cache path: `<cacheDir>/artifacts/<readable-name>-<hash>/`
- source query strings are stripped from the cache hash by default
- `cacheId` creates an explicit cache namespace when query strings or external metadata are part of identity
- `artifact.resolve` options are passed to `resolveModelFile(...)` with `cli` defaulting to `false`
- explicit Hugging Face file sources like `hf:user/model/path/to/file.gguf#branch` are normalized before resolution
- Windows path-resolved Hugging Face artifacts are recovered when practical

## OpenAI Protocol

The only built-in protocol name is currently:

```ts
type GatewayProtocolName = 'openai'
```

`openAIProtocol({ basePath })` defaults to `/v1` and registers:

- `POST /v1/chat/completions`

Supported request features:

- non-streaming and SSE streaming responses
- model routing by registry id or alias
- roles `developer`, `system`, `user`, `assistant`, `tool`, and deprecated `function`
- user content parts `text`, `image_url`, `input_audio`, and `file`
- assistant `tool_calls`, legacy assistant `function_call`, and assistant `refusal` content parts
- `temperature`, `top_p`, `max_tokens`, `max_completion_tokens`, `stop`, `presence_penalty`, `frequency_penalty`, and `seed`
- function `tools`, `tool_choice`, and `parallel_tool_calls`
- `response_format` values `text`, `json_object`, and `json_schema`
- `stream_options.include_usage`

Accepted no-op OpenAI platform fields:

- `metadata`
- `store`
- `user`
- `safety_identifier`
- `prompt_cache_key`
- `prompt_cache_retention`
- `service_tier`

Unsupported request options must return OpenAI-shaped `invalid_request_error` responses before backend invocation. Current unsupported cases include:

- `n > 1`
- request-level legacy `functions` / `function_call`
- `logprobs: true` and `top_logprobs`
- non-text output `modalities` and `audio`
- `web_search_options`, `prediction`, `moderation`, `reasoning_effort`, `verbosity`, and `logit_bias`
- custom tools and custom or `allowed_tools` tool choices
- `stream_options.include_obfuscation`

Malformed messages and content parts should fail during protocol parsing, not inside adapters.

## Content Parts And Capabilities

Current internal content parts are:

```ts
type GatewayContentPart =
  | { type: 'text'; text: string; raw?: unknown }
  | { type: 'image'; image: { url?: string; data?: string; mimeType?: string; detail?: string }; raw?: unknown }
  | { type: 'audio'; audio: { data?: string; format?: string; mimeType?: string }; raw?: unknown }
  | { type: 'file'; file: { data?: string; id?: string; filename?: string }; raw?: unknown }
  | { type: 'refusal'; refusal: string; raw?: unknown }
```

There is no internal `video` part in the current implementation.

The OpenAI protocol parses multimodal payloads into structured parts. Backend adapters then either map them or reject them:

- `node-llama-cpp` rejects `image`, `audio`, and `file` input explicitly.
- `llama-server` validates requested input modalities against declared or probed capabilities, then forwards supported OpenAI-compatible content parts upstream.

Do not add implicit local file loading, remote media fetching, transcoding, or authentication policy inside protocol parsing. Add explicit hooks later if real caller requirements justify them.

## node-llama-cpp Backend

`nodeLlamaCppModel(...)` resolves artifacts, loads `node-llama-cpp`, creates a model, context, sequence, and `LlamaChatSession`, then wraps it with `createNodeLlamaCppModel(...)`.

`createNodeLlamaCppModel(...)` behavior:

- default `resetHistoryPerRequest` is `true`
- default `documentFunctionParams` is `true`
- text-only input is enforced
- OpenAI messages are mapped into `node-llama-cpp` chat history
- when the final message is a user message, that message becomes the generation prompt and earlier messages become history
- prior assistant `tool_calls` and matching `tool` messages are represented as `ChatModelFunctionCall` history entries
- request aborts propagate through `signal` and `stopOnAbortSignal`
- `max_tokens`, `temperature`, `top_p`, `seed`, `stop`, `frequency_penalty`, and `presence_penalty` are mapped into prompt options
- JSON mode and Structured Outputs use `session.model.llama.createGrammarForJsonSchema(...)`
- unsupported strict schema subsets are rejected before generation
- tool schemas are validated before generation
- grammar-constrained output and tool calling are rejected when requested in the same generation
- tool handlers are sentinels that capture model-requested tool calls; the gateway does not execute tools
- streaming uses `node-llama-cpp` callbacks when available and falls back to streaming the complete result

Because `node-llama-cpp` function calling is handler-based, an intercepted generation may only return the first handler-triggered tool call. The generic gateway and `llama-server` adapter can still represent multiple tool calls when the backend returns them.

## llama-server Backend

`llamaCppServerModel(...)` supports managed and remote modes.

Managed mode:

- requires `binaryPath`
- requires `artifacts.model`; accepts optional `artifacts.mmproj`
- starts one private `llama-server` process per model entry
- defaults to host `127.0.0.1`
- defaults to an automatically selected private port
- defaults `startupTimeoutMs` to `120000`
- starts with `shell: false`
- passes `--host`, `--port`, `-m`, optional `--mmproj`, optional `--api-key`, then user `args`
- supports `cwd`, `env`, `args`, explicit `port`, and `apiKey`
- `apiKey: 'auto'` generates an internal key and sends it on internal requests
- readiness checks `/health`, `/v1/models`, and `/props`
- startup failures, readiness timeouts, early exits, and later exits map to `backend_unavailable`
- disposal first kills the child process, then force-kills the process tree after a short timeout

Remote mode:

- requires `mode: 'remote'`
- requires `baseUrl`
- supports custom `headers`, `apiKey`, and `fetch`
- does not own process lifecycle

Request/response behavior:

- non-streaming requests call upstream `/v1/chat/completions`
- streaming requests parse upstream SSE and convert it to gateway stream events
- request bodies start from the original OpenAI request body, with normalized `model`, `messages`, and `stream`
- `temperature` and `max_tokens` are set from normalized gateway fields when needed
- `extraBody` may be an object or function and is merged last
- non-2xx upstream responses map to `GatewayError`
- invalid upstream response shapes map to `invalid_backend_response`
- only the first upstream choice is currently mapped

The implementation does not currently vendor, download, compile, or update `llama.cpp` binaries. It also does not currently add UI-disabling flags automatically.

## Server Lifecycle

`serveGateway(...)` defaults to `hostname: '127.0.0.1'` and `port: 8080`.

Returned `ServedGateway` includes:

- `app`
- `gateway`
- `server`
- `url`
- `ready`
- `close()`
- `dispose()`

Lifecycle behavior:

- `ready` resolves when the Hono server is listening
- `close()` closes only the HTTP server by default
- `close()` disposes the registry when `disposeModelRegistryOnClose: true`
- `dispose()` always closes the server and disposes the registry
- `dispose()` is idempotent
- `shutdownHooks: true` installs best-effort `SIGINT` and `SIGTERM` cleanup and exits with 130 or 143
- shutdown hooks are disabled by default for embedded usage

## Error Semantics

Use `GatewayError` for backend or core failures that should preserve status and code through protocol formatting.

Known model lookup failures should use:

- status: `400`
- code: `model_not_found`

Backend unavailability should use:

- status: `503`
- code: `backend_unavailable`

Invalid backend response shapes should use:

- status: `502`
- code: `invalid_backend_response`

Unsupported user request shapes should use:

- status: `400`
- code: `unsupported_request`

OpenAI protocol errors should remain OpenAI-shaped in `protocols/openai/errors.ts`.

## Testing And Development

Primary commands:

```bash
pnpm install
pnpm test -- --run
pnpm run typecheck
pnpm run build
```

Tests currently cover protocol parsing/formatting, streaming, registry behavior, artifact caching, node-llama-cpp adapter behavior, managed and remote llama-server adapters, and Hono server lifecycle. Add tests when changing public behavior, protocol validation, backend mapping, process lifecycle, or resource disposal.

## Future Work Guardrails

Do not introduce generalized abstractions until source code has real pressure for them:

- generic transport systems
- lifecycle plugin systems
- dependency injection containers
- route capability graphs
- complex plugin registries

When adding a protocol or backend:

- keep protocol semantics out of gateway core
- keep concrete backend dependencies out of protocols and server binding
- require protocols to be explicitly declared
- make capability checks explicit and testable
- distinguish implemented behavior from design direction in README and this file
