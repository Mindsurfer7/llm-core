# LLM Core — TypeScript

A small, explicit LLM protocol and execution library for Node.js 22.23.1 or later. The package ships compiled ESM and TypeScript declarations. It supports OpenAI Chat Completions, Anthropic Messages, Google Generate Content, and a configured OpenAI-compatible endpoint.

The caller supplies the model registry, capability declarations, prices, routing policy, credentials, and any durable accounting. There is no bundled model catalogue, automatic model discovery, or hidden provider selection. Wire fields use `snake_case`; TypeScript functions use `camelCase`.

## Two integration levels

Use the pure functions when an application already owns authorization, transport, retries, and accounting:

```ts
import {
  prepareRequest, parseResponse, normalizeHttpError,
  selectCandidates, estimateInputTokens, estimateCost,
  type LLMRequest, type Model, type RoutingPolicy,
} from '@mindsurfer7/llm-core';

export function prepareAuthorizedAttempt(request: LLMRequest, authorizedModel: Model) {
  // No network call, implicit routing, credential lookup, or retry occurs here.
  return prepareRequest(request, authorizedModel);
}
```

`prepareRequest` returns `{provider, path, body}`. The application sends it through its existing trusted transport and passes the decoded successful JSON body to `parseResponse(request, model, body)`. `normalizeHttpError(status, retryAfterMs?)` normalizes rejected HTTP attempts without exposing a vendor error body. A pure parser does not replace the application's request authorization or account limits.

Use `LLMClient` when the application explicitly delegates routing, execution, retry policy, and admission to this library:

```ts
import {
  LLMClient, OpenAIAdapter, InMemoryBudgetStore,
  type Model, type RoutingPolicy, type LLMRequest,
} from '@mindsurfer7/llm-core';

export function createClient(
  models: Model[],
  policy: RoutingPolicy,
  apiKey: string,
  projectLimitsNanos: Record<string, number>,
) {
  // This example accepts an application-maintained OpenAI-only registry.
  // Supply the corresponding adapters when the registry includes other providers.
  return new LLMClient({
    models,
    policy,
    adapters: [new OpenAIAdapter({ apiKey })],
    budget: new InMemoryBudgetStore(projectLimitsNanos),
    maxConcurrency: 16,
    maxQueued: 1024,
  });
}

export async function answer(client: LLMClient, request: LLMRequest, signal: AbortSignal) {
  const response = await client.complete(request, { signal });
  return { text: response.text, usage: response.usage, cost: response.cost_nanos };
}
```

A registry entry declares `id`, `provider`, upstream `model`, explicit `capabilities`, `context_window`, `max_output_tokens`, `allowed_classifications`, `input_nanos_per_token`, and `output_nanos_per_token`. Optional `reasoning_levels` must enumerate the levels that model actually accepts. Keep registry capability and pricing information maintained by the application. A nanodollar is one billionth of a US dollar; prices and accounting are safe integers.

A policy declares `allowed_providers` and ordered `routes` keyed by task, with `"*"` as the default route. Optional `allowed_models` intersects the route. Empty allowlists deny execution. The request's `model` field is a hard registry-ID pin: retries cannot switch away from it. `secret` input is always rejected. Requests requiring tools, JSON Schema, streaming, or reasoning are admitted only to models declaring those capabilities.

## Requests and results

```ts
const request: LLMRequest = {
  version: 1,
  id: 'request-001',
  project_id: 'project-a',
  task: 'summarize',
  messages: [{ role: 'user', content: 'Summarize the supplied document.' }],
  max_output_tokens: 256,
  data_classification: 'internal',
};
```

Request IDs, project IDs, task names, model IDs, and tool call IDs match `[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}`. Tool names match `[A-Za-z_][A-Za-z0-9_-]{0,63}`. All JSON numbers must be finite and have absolute value at most `Number.MAX_SAFE_INTEGER`; encode larger exact values as strings. A request may contain at most 1,024 messages, 64 tool definitions, and 64 calls per assistant message, with a one-megabyte JSON size bound. System messages lead the conversation. Every historical tool call is followed by its contiguous tool results before the next non-tool message. Previously used tools may be absent from the current tools list.

Responses preserve a missing upstream model or usage count as `null`. `cost_nanos` is an estimate derived from configured rates and reported usage; it is not a vendor invoice. Missing usage or unknown cache-specific pricing produces a `null` cost. Google reasoning/tool prompt counts and Anthropic cached input counts are included in normalized usage; Anthropic cache pricing remains unknown unless the contract can express it.

`estimateInputTokens` is the UTF-8 byte length of RFC 8785 canonical JSON of `{messages, tools, response_schema}`, with omitted tools and schema normalized to `[]` and `null`. It is a conservative admission estimate, not a tokenizer or billable usage measurement. Context admission reserves this estimate plus the output limit. `estimateCost(model, inputTokens, outputTokens)` returns `null` when a count is unknown and rejects integer overflow.

## Tools and structured output

`response_schema` and `tools[].parameters` accept bounded JSON Schema objects. Draft 7 is the default; declare `https://json-schema.org/draft/2020-12/schema` to use Draft 2020-12. Remote references are forbidden, and the validator never fetches them. Local references and harmless annotation keywords are supported. Supported asserted formats are `date`, `time`, `date-time`, `email`, `hostname`, `ipv4`, `ipv6`, `uri`, `uri-reference`, `uuid`, and `regex`; unsupported format names fail before dispatch.

The response schema is validated locally against final JSON text. Malformed JSON, duplicate object keys, invalid Unicode, schema mismatches, refusals, and truncated structured responses cannot become a successful structured result. For a request with both tools and a response schema, a `tool_calls` response validates the tool names and argument schemas; the response schema applies to a later final answer. The library never executes tools.

Google tool calls may carry the opaque, allowlisted `provider_data.google.thought_signature` needed for a subsequent Google turn. This field is retained without logging and cannot be passed to another provider. Anthropic reasoning combined with signed thinking/tool history is outside the v1 portable message contract and is rejected. Input/output messages are text-only; multimodal and arbitrary vendor extensions are outside P0.

## Streaming, cancellation, and retries

```ts
for await (const event of client.stream(request, { signal })) {
  if (event.type === 'text_delta') process.stdout.write(event.text);
  if (event.type === 'end') {
    // Only this event contains a fully validated terminal response.
    console.log(event.response.usage);
  }
}
```

Events are `start`, `text_delta`, `tool_call_delta`, `usage`, and `end`. Tool arguments can be fragmented; use the validated calls on `end` to execute application-authorized tools. Text received before `end` is provisional. A stream with malformed framing, a missing terminal marker, trailing semantic events, invalid tools, or invalid final JSON fails without emitting a successful `end`.

The default total deadline is 30 seconds. It covers queue admission, headers, body reads, stream consumption, retry delays, and waiting for ledger settlement. A settlement submitted before a deadline continues in the background while its reservation retains liability; it is never submitted a second time with conflicting values. Stream idle time, frame size, total bytes, event count, JSON depth, and schema size are independently bounded. The FIFO admission queue defaults to 16 active requests and 1,024 queued requests. Cancellation while queued never dispatches or reserves a budget. Breaking a `for await` loop closes the upstream iterator and settles admitted liability. If manually driving an iterator, call `return()` when abandoning it; an unconsumed generator cannot perform caller-owned cleanup.

The default `max_attempts` is one, with at most five attempts allowed. Definitive transient rejections such as HTTP 429 can retry under the configured bound. Authentication, policy, and malformed-request failures do not retry. Transport failures and 5xx responses may already have executed: retries require explicit `retry_ambiguous: true`. No retry occurs after any text or tool content is exposed. A `Retry-After` longer than `max_retry_delay_ms` ends the operation; it is never shortened to send early. A circuit breaker tracks failed provider/model pairs and permits one recovery probe after its cooldown.

## Budgets, transports, and observability

`InMemoryBudgetStore` is atomic within one JavaScript process. It is suitable for tests and a single-process deployment. It is not a distributed quota service. Supply a durable `BudgetStore` implementation for multiple workers. Each attempt reserves its configured input/output ceiling before dispatch. Known actual cost settles the reservation; uncertain execution retains the admitted liability. Definitive rejection releases it. Request/attempt keys are single-use and settlement is idempotent. Actual cost above the reservation is still charged and prevents later overspend. Without a budget store, the client does not enforce a monetary limit.

The default fetch transport uses fixed public HTTPS vendor origins, rejects redirects, and sends no ambient credentials. A custom OpenAI-compatible origin requires an injected `ProviderTransport`: this is trusted application infrastructure and must enforce its own DNS, network, and egress policy. It must never accept an arbitrary end-user URL. Injected adapters are also validated at the client boundary; public response fields, usage, derived cost, event ordering, and emitted content must match the normalized contract.

An `observer` receives only request/project/task IDs, configured provider/model IDs, attempt, timing, safe error code, usage, cost, and uncertainty. Prompts, output, tools, schemas, headers, signatures, and keys are not included. Observer failures cannot change execution or accounting. Queue telemetry in the application if it needs delivery guarantees; observers are not awaited.

## Build and verification

```sh
npm ci
npm test
npm run typecheck
npm pack
```

Tests are offline and use synthetic data and injected transports. They consume the repository's shared cross-language fixtures and exercise cancellation, replay ambiguity, accounting, stream framing, schema enforcement, concurrency, and package behavior. They do not make paid provider calls. The repository's release process also checks the committed `dist` output and install/import behavior with lifecycle scripts disabled so a dependency pinned to an immutable Git revision is usable in such builds.
