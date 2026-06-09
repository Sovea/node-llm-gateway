# @sovea/node-llm-gateway Technical Design Consensus

This file records the current project-level technical design consensus for `@sovea/node-llm-gateway`. It should guide future implementation decisions, but it does not mean the final public API is fully frozen.

## Project Positioning

`@sovea/node-llm-gateway` is an npm package for local model access. It exposes local backend model capabilities through compatibility protocols such as OpenAI-compatible APIs and Anthropic-compatible APIs, either through in-memory fetch mode or through an optional localhost HTTP server.

The initial backend is `node-llama-cpp`. The accepted direction is to also support `llama.cpp` through a `llama-server` backend so the project can reach llama.cpp capabilities that may not yet be exposed by `node-llama-cpp`, including multimodal inputs when supported by the selected `llama-server` build and model.

The primary mental model should remain simple for both direct in-process usage and localhost server usage:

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
await serveGateway({
  modelRegistry,
  port: 8080,
  protocols: ['openai'],
})
```

The common user tasks are: "I have a local model and want to call it from Node/Electron without a localhost server" and "I have a local model and want to expose it as a local HTTP server through one or more compatibility protocols."

## Internal Layering

Use internal layering, but do not expose that complexity to ordinary npm users.

The currently accepted layers are:

- `core`: Owns unified model invocation semantics, including request normalization, generation, streaming, cancellation, and core error types.
- `adapters`: Owns concrete model bindings such as `node-llama-cpp` session integration and `llama-server` process/client integration. Adapters translate unified gateway requests into backend calls, but must not leak protocol-specific HTTP details into the gateway core.
- `protocols`: Owns external protocol compatibility, including route shape, request parsing, response serialization, stream framing, protocol-specific errors, and model/capability mapping. Protocol implementations must be reusable by both in-memory fetch mode and localhost HTTP server mode.
- `in-memory fetch`: Owns direct in-process `fetch`-style invocation for Node/Electron callers. It must not start a localhost server, must not use Hono, and must still use the same OpenAI/Anthropic/etc. protocol implementations.
- `server`: Owns the optional localhost HTTP binding, including Hono integration, middleware, CORS, logging, and port listening.

Design boundaries:

- The gateway core should not depend on Hono.
- The gateway core should not know OpenAI, Anthropic, or other protocol-specific details.
- Concrete backend dependencies and process details, including `node-llama-cpp` imports and `llama-server` subprocess management, should be isolated in adapter/registry code, not in protocol handlers or Hono bindings.
- The protocol layer should convert external protocol schemas into unified internal requests, then convert internal results back into protocol responses.
- Hono should remain a localhost HTTP server implementation detail, not the core gateway abstraction and not the in-memory fetch implementation.

## Backend Strategy

The project should preserve a simple public facade while allowing multiple backend implementations behind `ModelRegistry`.

Accepted backend families:

- `node-llama-cpp`: In-process adapter for direct `node-llama-cpp` sessions and model resolution.
- `llama.cpp server`: Adapter for a `llama-server` HTTP API, in either managed or remote mode.
- Custom `GatewayModel`: Escape hatch for tests and advanced integrations.

`createGateway` should stay backend-neutral. It owns protocol registration and request dispatch, not backend-specific cache directories, binary paths, ports, or process lifecycle. Backend-specific setup belongs in model registry/model factory APIs.

The registry should evolve toward backend-neutral model declarations or backend factory entries, for example:

```ts
const registry = await createModelRegistry({
  models: [
    nodeLlamaCppModel({
      id: 'text-local',
      source: 'hf:user/model:Q4_K_M',
      cacheDir: './models',
    }),
    llamaCppServerModel({
      id: 'vision-local',
      binaryPath: 'D:/llama.cpp/llama-server.exe',
      modelPath: 'D:/models/vision-model.gguf',
      mmprojPath: 'D:/models/mmproj-vision-model.gguf',
      args: ['--ctx-size', '8192'],
    }),
  ],
})
```

The exact public API is not fully frozen, but the generic `createGateway({ modelRegistry, protocols })` shape should remain the main mental model.

## llama.cpp Server Backend

The `llama.cpp` backend should use `llama-server` as a backend implementation detail. It should support two modes:

- `managed`: The user provides a `llama-server` executable path and model parameters. The gateway package starts, probes, uses, and stops the subprocess.
- `remote`: The user provides a `baseUrl` for an already-running `llama-server` or compatible service. This is an advanced escape hatch and should not be the primary ordinary-user path.

The project should not vendor, download, compile, or update `llama.cpp` or `llama-server` binaries in the first pass. The user or outer application owns installation and binary selection. The gateway owns lifecycle management only after an explicit `binaryPath` is provided.

Managed `llama-server` requirements:

- Start processes with `child_process.spawn(binaryPath, args, { shell: false, ... })`; do not accept a single shell command string.
- Bind to `127.0.0.1` by default.
- Prefer an automatically selected private port by default.
- Treat the internal `llama-server` URL as private implementation detail, not the client-facing API.
- Generate or accept an internal API key when practical, and send it on internal requests.
- Disable public UI features by default when the selected `llama-server` supports it.
- Support `cwd`, `env`, extra args, startup timeout, readiness probing, stderr/stdout diagnostics, and clean disposal.
- Start lazily on first model use by default, while allowing preload to start processes early.
- Propagate request aborts to internal HTTP requests and generation where possible.

The internal implementation should stay split into clear pieces:

```txt
LlamaCppServerProcess
  -> binary path, args, port allocation, spawn, health check, shutdown, logs

LlamaCppServerClient
  -> /v1/chat/completions calls, SSE parsing, /props or /v1/models probing

LlamaCppServerModel
  -> GatewayChatRequest mapping, capability checks, GatewayChatResult mapping
```

Do not make Hono a transparent reverse proxy to `llama-server` by default. Client-visible requests should enter the gateway and pass through protocol parsing, core model routing, capability/error normalization, and then the backend adapter:

```txt
HTTP client
  -> gateway Hono server
  -> protocol handler
  -> gateway core
  -> llama.cpp server backend adapter
  -> private llama-server HTTP API
```

`gateway.fetch(...)` follows the same protocol/core/backend path. If the selected backend is managed `llama-server`, it may start a private local subprocess and private localhost port; this does not mean `gateway.fetch(...)` itself exposes a public HTTP server.

One managed `llama-server` process per declared model should be the default first implementation. `llama-server` router mode can support multiple models from one server, but should be treated as an advanced shared-backend feature after the single-model managed path is solid. Router mode has more complicated model loading, multimodal `mmproj` layout, resource contention, and debugging behavior, so it should not be the first ordinary-user default.

## Multimodal Request Model

The gateway should represent message content as structured content parts instead of relying on `unknown` or stringified protocol payloads.

Accepted internal direction:

```ts
type GatewayContentPart =
  | { type: 'text'; text: string; raw?: unknown }
  | { type: 'image'; image: { url?: string; data?: string; mimeType?: string; detail?: string }; raw?: unknown }
  | { type: 'audio'; audio: { url?: string; data?: string; format?: string; mimeType?: string }; raw?: unknown }
  | { type: 'video'; video: { url?: string; data?: string; mimeType?: string }; raw?: unknown }
```

Protocol handlers should parse protocol-specific multimodal payloads, such as OpenAI `image_url` and `input_audio`, into these internal parts. Backend adapters should then either map supported parts into the backend's request shape or reject unsupported modalities with a clear protocol-formatted request error.

The `node-llama-cpp` adapter should not silently stringify image/audio/video parts into prompts. Until that backend supports those modalities, it should return an explicit unsupported request error for non-text inputs.

The `llama-server` backend should map supported content parts to the OpenAI-compatible request shape accepted by the selected `llama-server` version, while keeping backend-specific extras such as `chat_template_kwargs` or other llama.cpp options in adapter-level configuration.

Large file loading, media transcoding, authentication for remote media URLs, and local file path resolution should not be implicit default behavior. If needed, expose explicit hooks such as request transforms or media resolvers so outer applications can own those policies.

Model capabilities should be represented explicitly enough to validate requests before generation when practical. Capabilities may be declared by the user or auto-probed from `llama-server` endpoints such as `/props` or `/v1/models` when available. Auto-probing must have a manual fallback because llama.cpp server behavior can vary by version and build.

## Protocol Registration

OpenAI, Anthropic, and other protocols should not all be enabled implicitly when the gateway starts.

Protocols change HTTP-visible behavior, including routes, headers, error formats, stream formats, and compatibility semantics. They should therefore be explicitly declared when creating a gateway/app.

Recommended ordinary entry point:

```ts
const app = createGatewayApp({
  model,
  protocols: ['openai', 'anthropic'],
})
```

Advanced configuration can use protocol factories:

```ts
const app = createGatewayApp({
  model,
  protocols: [
    openAIProtocol({ basePath: '/v1' }),
    anthropicProtocol(),
  ],
})
```

Principle: if enabling a protocol changes HTTP-visible behavior, it should be explicitly declared.

## Hono Usage

Hono is an appropriate implementation choice for the optional localhost HTTP server binding.

Reasons:

- Good TypeScript experience.
- Lightweight route and middleware model.
- Built around the Web `Request` / `Response` model.
- For this project, the likely bottleneck is model inference and streaming output, not the router.

Usage constraints:

- Hono belongs in the localhost server layer, not in core and not in in-memory fetch mode.
- The core must be directly testable without starting an HTTP server.
- Protocol implementations should not be Hono-specific, because the same packaged OpenAI/Anthropic/etc. protocol logic must be usable by in-memory fetch mode.
- Hono route registration should adapt protocol handlers to HTTP routes, not own the protocol semantics.

Streaming responses should be treated as a first-class concern:

- Propagate `AbortSignal` into the underlying generation logic.
- Set SSE headers explicitly.
- Avoid middleware that buffers streaming responses.
- Keep OpenAI, Anthropic, and other protocol-specific error formats in the protocol layer.
- Surface route conflicts during registration or startup when practical.

## Public API Design

The npm package should expose a simple facade first. Ordinary users should not need to understand the internal `core / protocols / in-memory fetch / server` layering.

Recommended public exports:

```ts
const modelRegistry = await createModelRegistry({
  cacheDir: './models',
  models: [
    {
      id: 'local-llama',
      source: 'hf:user/model:Q4_K_M',
    },
  ],
})
```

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
await serveGateway({
  modelRegistry,
  port: 8080,
  protocols: ['openai'],
})
```

```ts
const app = createGatewayApp({
  modelRegistry,
  protocols: ['openai', 'anthropic'],
})
```

Advanced users may use lower-level protocol factories:

```ts
openAIProtocol()
anthropicProtocol()
```

Do not emphasize internal constructors such as `createGatewayCore` in the main README unless a concrete need for direct non-HTTP usage appears.

The package must provide a real `node-llama-cpp` registry/adapter path for ordinary usage, not only a generic `GatewayModel` facade. The generic `GatewayModel` interface remains useful for tests, custom backends, and advanced integrations, but `createGateway` should receive a `ModelRegistry`.

The package should also provide a real `llama.cpp` / `llama-server` backend path for users who need capabilities not yet surfaced by `node-llama-cpp`, especially multimodal model inputs. This should be presented as another backend option behind the same gateway facade, not as a separate top-level protocol or a transparent proxy product.

For OpenAI-compatible Chat Completions, the default `node-llama-cpp` adapter behavior should be stateless per request. It should reset session history, map incoming OpenAI `messages` into `node-llama-cpp` `ChatHistoryItem[]`, and use the final user message as the generation prompt when one is present. It should not rely on hidden reuse of the previous `LlamaChatSession` history to simulate conversation continuity.

## Model Download, Cache, and Registry

Model download and cache support is useful, but it belongs in the model adapter/registry lifecycle, not in protocol handlers and not as a responsibility of the gateway core.

For `node-llama-cpp` models, the project should reuse `node-llama-cpp`'s public model resolution and download APIs instead of implementing its own downloader.

For managed `llama-server` models, the first pass should require explicit local paths such as `binaryPath`, `modelPath`, and optional `mmprojPath`. Do not download, compile, or install `llama.cpp` binaries as part of this package. Reusing model-file download helpers for managed `llama-server` models can be considered later only if it does not blur backend ownership or imply the package maintains llama.cpp distributions.

The accepted `node-llama-cpp` baseline is to use `resolveModelFile(...)` for:

- HTTP(S) model URLs.
- Hugging Face model URIs such as `hf:<user>/<model>:<quant>`.
- Explicit cache directories through the `directory` option.
- Existing-file reuse and the default size-based validation behavior provided by `node-llama-cpp`.
- Progress callbacks, cancellation, tokens, endpoint overrides, and split GGUF handling when needed.

Do not implement additional checksum or manifest validation in the first pass. `node-llama-cpp`'s current reusable validation is size-based, which is useful for detecting incomplete downloads but is not a cryptographic integrity check. The public API should avoid presenting this as strong verification. Strong checksum validation can be added later only if there is a concrete need and a clear API for single-file and split-file models.

The accepted API direction is to expose a model registry separately from the gateway:

```ts
const registry = await createModelRegistry({
  cacheDir: './models',
  models: [
    {
      id: 'llama-3.1-8b-q4',
      source: 'hf:user/model:Q4_K_M',
    },
  ],
})

const gateway = createGateway({
  modelRegistry: registry,
  protocols: ['openai'],
})
```

Do not keep a direct single-model gateway entry point. Single-model usage should still go through a one-entry `ModelRegistry`.

Design boundaries:

- `createModelRegistry` owns model declarations, backend-specific preparation, model loading/startup, model lookup, and eventual unload/disposal behavior.
- Cache directory handling and download/resolve behavior are backend-specific. They should not be generalized into `createGateway`.
- `createGateway` owns protocol registration and request dispatch. It accepts a `modelRegistry`; it should not directly own `cacheDir`.
- The OpenAI `model` field should select among already declared registry entries. It should not cause arbitrary on-demand downloads from request input.
- A missing requested model should become a protocol-formatted request error.
- OpenAI Chat Completions requests must select a declared model id or alias through the `model` field.
- The gateway core should depend on an abstract model lookup/provider shape, not directly on `node-llama-cpp`.
- `node-llama-cpp` imports for download/loading helpers should remain isolated to adapter/registry code so custom `GatewayModel` users are not forced into node-llama-cpp-specific behavior.
- Per-model concurrency and session safety must be considered before encouraging multi-model server usage; a single mutable `LlamaChatSession` can be unsafe for concurrent requests if reused without coordination.

If a shorter high-level convenience facade is later needed, prefer backend-specific helpers such as `createNodeLlamaCppGateway(...)` or `createLlamaCppServerGateway(...)` instead of putting `cacheDir`, binary paths, download semantics, or process lifecycle directly into the generic `createGateway(...)` API or restoring `createGateway({ model })`.

## MVP Scope

The initial MVP should implement the smallest useful OpenAI-compatible closed loop for localhost server mode, while preserving the internal boundaries needed for in-memory fetch mode.

MVP includes:

- A real `node-llama-cpp` adapter that can wrap a `LlamaChatSession` as a `GatewayModel`.
- OpenAI-compatible `POST /v1/chat/completions`.
- Both non-streaming and streaming responses.
- Function calling through OpenAI-style `tools` / `tool_choice`, including parallel tool calls.
- Structured Outputs through OpenAI-style `response_format: { type: 'json_schema', ... }`.
- Localhost server binding using Hono.

MVP does not include:

- Anthropic-compatible API.
- OpenAI Responses API.
- Legacy completions API.
- Embeddings.
- Gateway-side tool execution.

Function calling means the gateway can return model-generated `tool_calls`; the caller remains responsible for executing tools and sending follow-up `role: 'tool'` messages. The MVP must support multiple tool calls in a single assistant response when the model requests them.

For `node-llama-cpp`, this requires special care because session-level function calling is handler-based. The adapter may use internal sentinel handlers to intercept model-requested function calls and return OpenAI-compatible `tool_calls`, but it must not execute caller tools or continue generation using fake tool results.

When mapping existing OpenAI messages into `node-llama-cpp` history, prior `assistant.tool_calls` and matching `tool` result messages should be paired into `ChatModelFunctionCall` history entries so the second function-calling turn is represented structurally, not only as transcript text.

Structured Outputs means schema-constrained assistant responses via `response_format.type === 'json_schema'`, not merely accepting arbitrary JSON Schema objects.

For `node-llama-cpp`, Structured Outputs should use `session.model.llama.createGrammarForJsonSchema(...)` when available.

## In-Memory Fetch Mode

In-memory fetch mode is a first-class feature for Node/Electron callers that want direct access to local model capabilities without exposing their own localhost HTTP server.

This mode:

- Must not bind a client-facing gateway port.
- Must not create a client-facing TCP HTTP server.
- Must not use Hono internally.
- Must still use the packaged protocol implementations, such as OpenAI and Anthropic compatibility adapters.
- Should expose a `fetch`-style interface so callers can reuse protocol-shaped requests and responses without paying localhost server overhead.

For purely in-process backends such as `node-llama-cpp`, `gateway.fetch(...)` should remain fully in-process. For explicitly configured managed HTTP backends such as `llama-server`, `gateway.fetch(...)` may start and call a private local subprocess server as a backend implementation detail. That private backend server must not be confused with the gateway's optional public localhost server binding.

The intended flow is:

```txt
Node/Electron caller
  -> gateway.fetch(...)
  -> protocol handler
  -> gateway core
  -> backend adapter
  -> local backend
```

The localhost server flow is separate:

```txt
HTTP client
  -> localhost TCP server
  -> Hono route binding
  -> protocol handler
  -> gateway core
  -> backend adapter
  -> local backend
```

## Avoid Over-Engineering

The currently useful abstraction boundary is:

- core
- adapters
- protocols
- in-memory fetch facade
- optional Hono localhost server binding

Do not introduce the following generalized abstractions until real requirements justify them:

- generic transport system
- lifecycle plugin system
- dependency injection container
- route capability graph
- complex plugin registry

Judgment rule: an abstraction should reduce current implementation and testing complexity, not merely serve possible future extensibility.
