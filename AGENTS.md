# node-llama-cpp-gateway Technical Design Consensus

This file records the current project-level technical design consensus for `node-llama-cpp-gateway`. It should guide future implementation decisions, but it does not mean the final public API is fully frozen.

## Project Positioning

`node-llama-cpp-gateway` is an npm package for local model access. It exposes `node-llama-cpp` model capabilities through compatibility protocols such as OpenAI-compatible APIs and Anthropic-compatible APIs, either through in-memory fetch mode or through an optional localhost HTTP server.

The primary mental model should remain simple for both direct in-process usage and localhost server usage:

```ts
const gateway = createGateway({
  model,
  protocols: ['openai'],
})

const response = await gateway.fetch('/v1/chat/completions', {
  method: 'POST',
  body: JSON.stringify(payload),
})
```

```ts
await serveGateway({
  model,
  port: 8080,
  protocols: ['openai'],
})
```

The common user tasks are: "I have a local model and want to call it from Node/Electron without a localhost server" and "I have a local model and want to expose it as a local HTTP server through one or more compatibility protocols."

## Internal Layering

Use internal layering, but do not expose that complexity to ordinary npm users.

The currently accepted layers are:

- `core`: Owns unified model invocation semantics, including request normalization, generation, streaming, cancellation, and core error types.
- `adapters`: Owns concrete model bindings such as `node-llama-cpp` session integration. Adapters translate unified gateway requests into model-library calls, but must not leak protocol-specific HTTP details into the model binding.
- `protocols`: Owns external protocol compatibility, including route shape, request parsing, response serialization, stream framing, protocol-specific errors, and model/capability mapping. Protocol implementations must be reusable by both in-memory fetch mode and localhost HTTP server mode.
- `in-memory fetch`: Owns direct in-process `fetch`-style invocation for Node/Electron callers. It must not start a localhost server, must not use Hono, and must still use the same OpenAI/Anthropic/etc. protocol implementations.
- `server`: Owns the optional localhost HTTP binding, including Hono integration, middleware, CORS, logging, and port listening.

Design boundaries:

- The gateway core should not depend on Hono.
- The gateway core should not know OpenAI, Anthropic, or other protocol-specific details.
- The concrete `node-llama-cpp` dependency should be isolated in the adapter layer, not in protocol handlers or Hono bindings.
- The protocol layer should convert external protocol schemas into unified internal requests, then convert internal results back into protocol responses.
- Hono should remain a localhost HTTP server implementation detail, not the core gateway abstraction and not the in-memory fetch implementation.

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
const model = createNodeLlamaCppModel({ session })
```

```ts
const gateway = createGateway({
  model,
  protocols: ['openai'],
})

const response = await gateway.fetch('/v1/chat/completions', {
  method: 'POST',
  body: JSON.stringify(payload),
})
```

```ts
await serveGateway({
  model,
  port: 8080,
  protocols: ['openai'],
})
```

```ts
const app = createGatewayApp({
  model,
  protocols: ['openai', 'anthropic'],
})
```

Advanced users may use lower-level protocol factories:

```ts
openAIProtocol()
anthropicProtocol()
```

Do not emphasize internal constructors such as `createGatewayCore` in the main README unless a concrete need for direct non-HTTP usage appears.

The package must provide a real `node-llama-cpp` adapter for ordinary usage, not only a generic `GatewayModel` facade. The generic `GatewayModel` interface remains useful for tests, custom backends, and advanced integrations.

For OpenAI-compatible Chat Completions, the default `node-llama-cpp` adapter behavior should be stateless per request. It should reset session history, map incoming OpenAI `messages` into `node-llama-cpp` `ChatHistoryItem[]`, and use the final user message as the generation prompt when one is present. It should not rely on hidden reuse of the previous `LlamaChatSession` history to simulate conversation continuity.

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

In-memory fetch mode is a first-class feature for Node/Electron callers that want direct access to local `node-llama-cpp` model capabilities without a localhost server.

This mode:

- Must not bind a port.
- Must not create a TCP HTTP server.
- Must not use Hono internally.
- Must still use the packaged protocol implementations, such as OpenAI and Anthropic compatibility adapters.
- Should expose a `fetch`-style interface so callers can reuse protocol-shaped requests and responses without paying localhost server overhead.

The intended flow is:

```txt
Node/Electron caller
  -> gateway.fetch(...)
  -> protocol handler
  -> gateway core
  -> node-llama-cpp adapter
  -> node-llama-cpp
```

The localhost server flow is separate:

```txt
HTTP client
  -> localhost TCP server
  -> Hono route binding
  -> protocol handler
  -> gateway core
  -> node-llama-cpp adapter
  -> node-llama-cpp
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
