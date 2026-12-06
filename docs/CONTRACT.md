# LLM Core contract v1 (P0)

Status: implementation contract, frozen 2026-12-06. Wire objects use snake_case in both languages. TypeScript exports camelCase function names; Python exports snake_case. No product prompts, source files, credentials, tenant records or internal fixtures belong in this repository.

## Boundary and ownership

LLM Core is an execution library. Applications own identity, consent, tools/actions, storage, distributed budgets, session state and model approval. A provider result never authorizes an action. A product with an existing admitted transport must be able to use the pure protocol functions below without creating another HTTP client, retry loop or budget ledger.

Owner of this contract, schemas and conformance fixtures: integration lead. SDK owners must request interface changes explicitly. TypeScript owns packages/typescript; Python owns packages/python. Integrations live in the private consuming repositories. Changes to a package must not mutate another owner's paths.

## Public data objects

`LLMRequest`: `version: 1`, `id: string`, `project_id: string`, `task: string`, `messages: Message[]`, `max_output_tokens: positive integer`, `data_classification: public|internal|confidential|secret`; optional `model` (registry ID, hard pin), `temperature`, `response_schema` (JSON Schema object), `tools: Tool[]`, `tool_choice: auto|none|required`, `reasoning: low|medium|high`, `required_capabilities: Capability[]`.

`Message`: `role: system|user|assistant|tool`, `content: string`, optional `tool_call_id`, `tool_calls: ToolCall[]`. IDs are 1–200 ASCII characters matching `[A-Za-z0-9][A-Za-z0-9._:/-]*`. Tool names match `[A-Za-z_][A-Za-z0-9_-]*` and are at most 64 characters. At most 64 tools/calls are allowed; descriptions are at most 4096 characters. Requests are limited to 1 MiB, depth 40 and 50000 JSON nodes; output caps are at most 1000000 tokens.

`Tool`: `name`, optional `description`, `parameters` (JSON Schema object). `ToolCall`: `id`, `name`, `arguments` (JSON object), optional `provider_data: {google: {thought_signature: string}}`. The latter is an opaque Google continuation token, limited to 65536 UTF-8 bytes, never logged; other providers reject it. No tool execution in this library. All tool arguments are locally validated against the requested tool's schema. Unknown tools are errors. Remote schema references are forbidden; schemas are bounded and validated locally.

`Model`: `id` (registry ID), `provider: openai|anthropic|google|openai_compatible`, `model` (provider model ID), `capabilities: Capability[]`, `context_window`, `max_output_tokens`, `allowed_classifications: Classification[]`, `input_nanos_per_token`, `output_nanos_per_token`, optional `reasoning_levels: string[]`, `enabled` (default true). Costs are nonnegative integer USD nanodollars; no bundled invented prices. Prices and capabilities are caller configuration, not promises of live provider availability.

`Capability`: `tools|json_schema|streaming|reasoning`.

Portable histories begin with optional system messages followed by at least one non-system message. Assistant tool calls must be followed by their matching contiguous tool results before another conversational message. Historical tools can be absent from the current tool list; only newly proposed calls must match current definitions. Draft-07 is the default response-schema dialect; Draft 2020-12 requires an explicit `$schema`. Every JSON number must be finite and have absolute value at most 9007199254740991 (JavaScript's maximum safe integer); fractional values are allowed unless a field requires an integer. JSON integers include finite integral values such as `1.0`; booleans are not integers. Application identities remain strings.

`RoutingPolicy`: `allowed_providers: string[]`, optional `allowed_models: string[]`, `routes: {task: string[]}` (ordered registry IDs; `*` fallback route), `max_attempts` (1..5, default 1), `timeout_ms` (positive total deadline, default 30000), `retry_ambiguous` (default false), `max_retry_delay_ms` (default 1000). Empty allowlists deny; no eligible model fails closed. Secret input is never routed. A request hard pin must still satisfy route and policy. Every fallback is filtered by exactly the same policy and capabilities as the primary.

`Usage`: `input_tokens: integer|null`, `output_tokens: integer|null`, `total_tokens: integer|null`. Unknown stays null. Token values cannot be negative or nonintegral. Cost is a configured-rate estimate, not an assertion of the vendor bill, and is null unless input/output usage and applicable prices are known. Unsupported cache pricing leaves cost unknown. Do not invent a provider-reported model: absent identity is null.

`LLMResponse`: `version:1`, `request_id`, `provider`, `model: string|null` (reported upstream model), `text`, `tool_calls: ToolCall[]`, `finish_reason: stop|tool_calls|length|refusal`, `usage`, `cost_nanos: integer|null`, optional `json` (parsed validated structured output), `attempts: integer`.

`LLMError` / `ProviderError`: safe stable `code`, generic `message`, `retryable`, `request_may_have_executed`, optional `retry_after_ms`. Codes: `configuration`, `invalid_request`, `unsupported`, `policy_denied`, `context_length`, `budget_exceeded`, `circuit_open`, `auth`, `rate_limit`, `unavailable`, `timeout`, `cancelled`, `transport`, `protocol`, `schema`, `refusal`. Never embed raw request/response, headers, credentials or provider exception messages in a public error.

## Required public functions

- `select_candidates(request, models, policy)` / `selectCandidates`: deterministic ordered eligible model objects. Reject invalid config, unknown route IDs, duplicates and unsupported requirements before dispatch. Conservative input estimate is UTF-8 byte length of RFC 8785 canonical JSON of `{messages, tools: [] when omitted, response_schema: null when omitted}`. This fixes Unicode ordering, integer property names, exponent notation and negative zero identically across runtimes. Context admission adds the output cap. Expose this estimate as `estimate_input_tokens` / `estimateInputTokens`; it is an admission estimate, not billed usage. The shared fixtures define the exact serialization.
- `estimate_cost(model, input_tokens, output_tokens)` / `estimateCost`: integer nanos or null for unknown usage; reject invalid values/overflow.
- `prepare_request(request, model, *, stream=False)` / `prepareRequest(request, model, {stream})`: pure mapping to `PreparedRequest {provider,path,body}`. No network, keys or implicit retries. Paths are fixed protocol paths (`/v1/chat/completions`, `/v1/messages`, `/v1beta/models/{encoded-model}:generateContent` / `:streamGenerateContent?alt=sse`). OpenAI body has `store:false`, one candidate; stream includes usage. Schema and tools preserve their semantics; incompatible settings fail before send.
- `parse_response(request, model, body)` / `parseResponse`: pure normalizer, strict single completion, validate response shape, usage, refusal, stop/length, tool names/arguments and structured output. A truncated/refused/malformed structured output raises a typed error. Raw provider model absence remains null. When a request includes tools and a response schema, a tool-call turn validates its tool arguments; the response schema applies to final `stop` text. Duplicate JSON keys and nonfinite numbers are rejected.
- `normalize_http_error(status, retry_after_ms=None)` / `normalizeHttpError`: 401/403 auth nonretryable; 429 rate_limit retryable and not executed; 5xx unavailable retryable but execution ambiguous; 400 invalid_request; other statuses protocol. No provider response text is needed.
- `parse_sse(chunks,...)` / `parseSSE`: incremental bounded UTF-8 SSE framing; handles split codepoints, CRLF, multiple events, terminal markers, malformed/truncated data. Never buffers without a byte/event cap.

## Execution API

`LLMClient` holds configured model registry, routing policy, provider adapters, and optional injected budget store / observer. `complete(request)` and `stream(request)` are async; Python also offers a sync completion wrapper usable outside a running loop. TypeScript cancellation uses an external AbortSignal; Python propagates task cancellation. Export concrete OpenAI, Anthropic, Google, OpenAI-compatible provider adapters and the transport interface.

Provider adapters may be called for a single explicit model with an injected transport. HTTP credentials are constructor configuration only, never serialized into requests/telemetry. Default transports use fixed HTTPS origins, no redirects, bounded connect/body timeouts, bounded response size, total deadline through stream consumption. OpenAI-compatible origin must be explicitly configured and allowed; do not accept endpoints from user requests. Restrict nonstandard endpoints to an injected trusted transport if safe DNS pinning is unavailable. Loopback HTTP is for injected fixture transports only.

Streaming normalized events: `start {request_id,provider,model}`, `text_delta {text}`, `tool_call_delta {index,id?,name?,arguments_delta?}`, `usage {usage}`, `end {response}`. Terminal response is validated. Once any semantic content (text/tool/refusal) is emitted, no fallback/replay. Cancel/timeouts/malformed EOF close the upstream body and preserve uncertain usage.

The deadline is shared across queueing, backoff, attempts and full body consumption. Retryable does not imply safe to replay: ambiguous execution requires explicit `retry_ambiguous=true`. Hard pins never route to another model. There is an overall attempt cap; no hidden SDK/provider retries. Circuit breaker is bounded and per provider/model, injected clock for tests. Do not circuit-break on caller validation/auth policy errors.

## Budgets and observability

Atomic pluggable `reserve(project_id, request_id, amount_nanos)` returning reservation; `settle(reservation, actual_cost_nanos|null, request_may_have_executed)` finalizes once. Reservation precedes EACH attempt. Unknown dispatched outcomes retain the reserved liability; definitive pre-dispatch failure may release. Idempotency keys are single-use; concurrent reservations cannot overspend. If provider reports cost above the admitted ceiling, retain actual spend and reject further overspending. In-memory implementation is process-local only and labelled as such; products retain durable admission.

Observers receive metadata only: request ID, project ID (caller opaque), task, provider/model IDs, attempt, elapsed, code, usage, cost/uncertainty. No messages, prompts, schema bodies, headers, output or tool arguments. Observer failures must not change the result or leak a reservation. Do not log automatically.

## Packaging and acceptance

TypeScript: package `@mindsurfer7/llm-core`, ESM compiled JS plus declarations, Node >=22.23.1. Python: distribution `mindsurfer-llm-core`, import `llm_core`, Python >=3.12; tested 3.12 and 3.13. Core packages have no Django/Celery/Fastify/database imports. Include schemas/registry fixtures in installed artifacts or avoid runtime source-tree lookups entirely. Version starts at 0.1.0.

Shared fixtures are synthetic and versioned under tests/fixtures. SDKs must consume the same fixtures. Acceptance includes protocol payloads/errors, invalid config, capabilities/privacy/pins, structured output, tool validation, retries, timeout/cancel, streaming split/EOF, unknown usage, concurrent budget reservations, circuit recovery, clean installed artifacts, and product feature-off/on regression. All tests are offline by default; network tests require explicit opt-in. No live activation/deployment is implied by code integration.
