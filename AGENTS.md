# @sovea/node-llm-gateway Implementation Notes

This file records the current implementation state and project-level constraints for `@sovea/node-llm-gateway`. Keep it aligned with source code, tests, and README. Do not document planned work as if it already exists.

## Current Positioning

`@sovea/node-llm-gateway` is an npm package for local model access from Node/Electron. It exposes local backend model capabilities through OpenAI-compatible Chat Completions, either through an in-memory `fetch` facade or through an optional localhost HTTP server.

Implemented protocol support is OpenAI Chat Completions only:

```ts
const gateway = createGateway({
  runtime,
  protocols: ['openai'],
})
```

Anthropic-compatible APIs, OpenAI Responses API, embeddings, legacy completions, and gateway-side tool execution are not implemented.

## Public API Shape

The public API is backend-first:

- `GatewayBackend` is the execution unit. It owns capabilities, optional load/unload, request support checks, generation, streaming, and disposal.
- `ModelBinding` maps a public model id and aliases to a backend plus a backend-specific model id.
- `createModelRegistry(...)` owns public model lookup, alias lookup, model info shaping, and shared backend disposal.
- `createModelRuntime(...)` owns runtime load/unload/status over a backend-aware registry.
- `createGateway({ runtime, protocols })` owns protocol registration and in-memory request dispatch.
- `createGateway({ registry, protocols })` is the lower-level path for a prebuilt backend-aware registry.
- `createGatewayApp(...)` adapts the same gateway routes to a Hono app.
- `serveGateway(...)` owns localhost server binding and server lifecycle.
- `openAIProtocol(...)` is the currently implemented protocol factory.

Current public backend helpers:

- `nodeLlamaCppBackend(...)`
- `defineNodeLlamaCppBackend(...)`
- `llamaCppServerBackend(...)`
- `defineLlamaCppServerBackend(...)`
- `openAICompatibleUpstream(...)`
- `defineOpenAICompatibleUpstream(...)`
- `defineCustomBackend(...)`
- `llamaCppArtifacts(...)`
- `resolveLlamaCppArtifacts(...)`

Do not restore the old model-first `GatewayModel`, `nodeLlamaCppModel(...)`, `llamaCppServerModel(...)`, or `modelRegistryEntry(...)` API.

## Internal Boundaries

Preserve the existing layering:

- `types.ts`: shared gateway contracts and error classes.
- `gateway.ts`: protocol normalization, route registration, duplicate route checks, fetch dispatch, and backend-neutral gateway core.
- `model-registry.ts`: public model bindings, alias lookup, backend metadata shaping, duplicate checks, and shared backend disposal.
- `model-runtime.ts`: runtime load/unload/status and registry-backed runtime adapter.
- `capabilities.ts`: centralized backend capability and `supports(request)` checks.
- `remote-runtime/*`: RPC client/server, in-process bridge, MessagePort adapter, and remote backend proxy for process-boundary runtimes.
- `protocols/openai/*`: OpenAI request parsing, validation, model routes, error formatting, response formatting, and SSE framing.
- `adapters/node-llama-cpp/*`: in-process `node-llama-cpp` backend integration.
- `adapters/llama-cpp-server/*`: private or remote `llama-server` backend integration.
- `adapters/upstreams/openai-compatible/*`: bridge/reuse layer for already-running OpenAI-compatible Chat Completions endpoints.
- `server/hono.ts`: optional localhost server binding only.

Design boundaries:

- Gateway core must not depend on Hono.
- Gateway core must not know protocol-specific OpenAI details beyond receiving normalized `GatewayChatRequest` objects.
- Protocol handlers must not import concrete backend implementations.
- Backend adapters must not own public OpenAI route semantics.
- In-memory `gateway.fetch(...)` must not start a client-facing gateway server.

## Model Registry And Runtime

Use explicit backend instances and model bindings:

```ts
const runtime = createModelRuntime({
  backends: [
    nodeLlamaCppBackend({
      id: 'node-llama',
      cacheDir: './models',
      artifacts: llamaCppArtifacts({
        model: { source: 'hf:user/model:Q4_K_M' },
      }),
    }),
  ],
  models: [
    defineModel({
      id: 'local-llama',
      aliases: ['default'],
      backend: 'node-llama',
      backendModelId: 'local-llama',
    }),
  ],
})
```

Registry behavior that should be preserved:

- duplicate public ids and aliases are configuration errors
- `resolveModel(idOrAlias)` returns public id, requested id, backend id, backend model id, backend, and public model info
- `listModels()` returns public model info, not backend-internal ids as primary ids
- `dispose()` releases shared backend instances only once

Runtime behavior that should be preserved:

- `load(modelId)` calls backend `load({ modelId: backendModelId })` when available
- `unload(modelId)` calls backend `unload({ modelId: backendModelId })` when available
- `status()` reports public id, backend id, backend model id, loaded state, and public info
- backends may lazy-load during generation even if runtime `load()` was not called

## OpenAI Protocol

The only built-in protocol name is currently:

```ts
type GatewayProtocolName = 'openai'
```

`openAIProtocol({ basePath })` defaults to `/v1` and registers:

- `GET /v1/models`
- `GET /v1/models/:id`
- `GET /gateway/models`
- `GET /gateway/models/:id`
- `POST /v1/chat/completions`

Supported request features:

- non-streaming and SSE streaming responses
- model routing by public registry id or alias
- internal backend requests use `backendModelId`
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

Capability checks happen before backend invocation:

- input modalities must be declared by backend capabilities
- streaming requires `features: ['streaming']`
- tools require `features: ['tool_calls']`
- non-text response formats require `features: ['structured_outputs']`
- backend `supports(request)` can reject backend-specific feature combinations

Do not add implicit local file loading, remote media fetching, transcoding, or authentication policy inside protocol parsing.

## node-llama-cpp Backend

`nodeLlamaCppBackend(...)` resolves artifacts, loads `node-llama-cpp`, creates a model, context, sequence, and `LlamaChatSession`, then uses the existing node adapter generation mapping.

Behavior:

- default `resetHistoryPerRequest` is `true`
- default `documentFunctionParams` is `true`
- text-only input is enforced
- OpenAI messages are mapped into `node-llama-cpp` chat history
- request aborts propagate through `signal` and `stopOnAbortSignal`
- JSON mode and Structured Outputs use `session.model.llama.createGrammarForJsonSchema(...)`
- unsupported strict schema subsets are rejected before generation
- tool schemas are validated before generation
- grammar-constrained output and tool calling are rejected when requested in the same generation
- tool handlers are sentinels that capture model-requested tool calls; the gateway does not execute tools
- same-backend generation is serialized to protect mutable sessions

## llama-server Backend And OpenAI-Compatible Upstream Bridge

`llamaCppServerBackend(...)` supports managed and remote modes.

Managed mode:

- requires `binaryPath`
- requires `artifacts.model`; accepts optional `artifacts.mmproj`
- starts one private `llama-server` process per backend instance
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
- can serve multiple public model bindings through different `backendModelId` values

`openAICompatibleUpstream(...)` bridges an already-running OpenAI-compatible Chat Completions endpoint into the runtime. It does not load artifacts, manage model files, or own process lifecycle. It is also reused internally by `llama-server` remote mode and by managed `llama-server` after the private process is ready.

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
- `close()` disposes the runtime or registry when `disposeRuntimeOnClose: true`
- `dispose()` always closes the server and disposes the runtime or registry
- `dispose()` is idempotent
- `shutdownHooks: true` installs best-effort `SIGINT` and `SIGTERM` cleanup and exits with 130 or 143
- shutdown hooks are disabled by default for embedded usage

## Error Semantics

Use `GatewayError` for backend or core failures that should preserve status and code through protocol formatting.

Known model lookup failures should use:

- status: `400` for generation, `404` for model lookup routes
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

Tests cover protocol parsing/formatting, model binding and routing, capability rejection, node-llama-cpp adapter behavior, managed and remote llama-server adapters, OpenAI-compatible upstream mapping, remote runtime transport, and Hono server lifecycle. Add tests when changing public behavior, protocol validation, backend mapping, process lifecycle, or resource disposal.

## Future Work Guardrails

Do not introduce generalized abstractions until source code has real pressure for them:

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
