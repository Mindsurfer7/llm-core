# LLM Core for Python

`mindsurfer-llm-core` provides pure provider codecs and optional asynchronous execution.
Import it as `llm_core`. Python 3.12 and later; no Django, Celery, database or product
dependency. All examples and tests use synthetic model names and prices.

## Installation

Build the package with `python -m pip wheel --no-deps packages/python` from the
repository root, then install the resulting wheel in the consuming application's
environment. Deployment should pin a reviewed release and its artifact hash.

## Existing applications with admitted HTTP transports

Use the pure functions to retain your existing credentials, durable budget,
lease guard and retry loop. These functions perform **no network I/O**:

```python
from llm_core import prepare_request, parse_response, normalize_http_error

prepared = prepare_request(request, configured_model)
# prepared == {"provider": ..., "path": ..., "body": ...}
# Your application sends the request through its authorized transport.
result = parse_response(request, configured_model, response_body)
# For an HTTP failure:
error = normalize_http_error(status_code, retry_after_ms=retry_delay)
```

Requests, model configuration, policies and responses are JSON-native dictionaries.
TypedDict definitions are exported for editor/type checker use. Public request
fields and provider settings are validated; keys and credentials are absent from
wire objects. Provider result model identity remains `None` when the upstream
does not report it. `parse_response` does not infer the configured model as fact.

## Optional execution client

```python
from llm_core import LLMClient, OpenAIProvider, InMemoryBudgetStore

client = LLMClient(
    models=model_registry,              # application-reviewed identities/prices
    policy={
        "allowed_providers": ["openai"],
        "routes": {"*": ["approved-model"]},
        "max_attempts": 1,
        "timeout_ms": 30_000,
    },
    providers={"openai": OpenAIProvider(api_key)},
    budget_store=InMemoryBudgetStore({"project-1": 1_000_000_000}),
)
result = await client.complete(request)
async for event in client.stream(request):
    if event["type"] == "text_delta":
        render(event["text"])
```

`client.complete_sync(request)` may be used outside a running event loop. It
rejects calls made inside an event loop instead of nesting loops or blocking it.
For early termination of streaming, explicitly `await stream.aclose()` or use
`contextlib.aclosing`. Task cancellation propagates as `asyncio.CancelledError`.
Stream deadlines are checked between awaited chunks and on resumption after a
consumer pause; the library does not asynchronously cancel unrelated consumer work.

Concrete adapters: `OpenAIProvider`, `AnthropicProvider`, `GoogleProvider`, and
`OpenAICompatibleProvider` (also exported as `*Adapter`). Each adapter performs
one attempt. Its optional injected `transport.request(prepared, *, headers,
deadline, stream)` returns `HTTPResponse(status, headers, body, close)`, where body
is bytes or an async iterator of byte chunks. An injected transport is trusted
application code; it must enforce authorized endpoints and honor cancellation.

Default HTTPX transports use fixed official HTTPS origins, disable redirects,
environment proxy settings and internal HTTP retries, and bound response/stream
bytes. Compressed response bodies are rejected before parsing. OpenAI-compatible/custom endpoints require an explicitly injected trusted
transport. They cannot be supplied in a user request. Cleanup is bounded; durable
budget callbacks must separately bound their own I/O. Deadline expiry cancels the
pending operation and permits at most 50 ms for cooperative cancellation cleanup;
transport close has a separate bounded cleanup grace. A late adapter value never
becomes a successful response. Durable settlement starts exactly once and can
continue after the caller times out, with the reservation held until it commits.

## Policy, budgets and errors

- Routing is deterministic and ordered. Provider/model allowlists, data classes,
  model capabilities and hard pins apply equally to fallback. `secret` is always
  denied. Unknown registry IDs and malformed policies fail before dispatch.
- The context admission estimate uses the UTF-8 length of RFC 8785 canonical
  JSON of `{messages, tools, response_schema}`, with missing tools `[]` and schema
  `null`. This is a conservative input estimate, not provider tokenization.
- Retries share a total deadline and are bounded to 1–5 total attempts. A retryable
  failure with ambiguous execution is replayed only if `retry_ambiguous=true`.
  Retry-After is never shortened to fit a wait cap. Streaming never falls back
  after text or tool deltas have been emitted.
- Tool calls are data. This package never executes tools. Names and arguments
  must match the tools requested by the application. Google thought signatures
  are retained in `ToolCall.provider_data.google.thought_signature`; sending this
  provider-specific history to a different provider is rejected.
- Structured text is locally validated with JSON Schema draft 7 or 2020-12,
  including the shared format allowlist. The default dialect is draft 7. Email
  uses ASCII dot-atom syntax with a multi-label domain. Regular expression syntax
  follows the host validator; applications should use the common Python/JavaScript
  subset for portable schemas. External schema references are rejected.
  A valid tool-call turn may precede the structured final answer. Refused or
  truncated structured answers do not become valid JSON results.
- `cost_nanos` is an estimate at application-configured token rates, never a bill.
  Missing usage stays `None`; unknown cost also stays `None`. Anthropic cache
  usage without separate configured cache prices yields unknown cost. Google
  thought tokens contribute to output usage, and tool-prompt tokens to input.
- `InMemoryBudgetStore` is atomic **within one process**, bounded, and not durable.
  Each attempt is reserved separately. Unknown dispatched outcomes retain the
  reserved liability, definitive predispatch failures release it, and actual
  overages are recorded. Duplicate reservation IDs cannot be reused. Production
  applications with multiple workers should inject their durable `BudgetStore`.
- Observers are synchronous metadata-only callbacks. Prompts, output, headers,
  tool arguments and schema bodies are never sent. Observer errors do not change
  request results. Use an application-owned queue for asynchronous exporters.
- `LLMError` exposes `code`, `message`, `retryable`,
  `request_may_have_executed` and optional `retry_after_ms`. Provider error bodies
  and credential-bearing exception messages are never included.

## Offline tests

From the repository root:

```bash
PYTHONPATH=packages/python/src python -m unittest discover -s packages/python/tests -v
```

Tests consume the repository's shared synthetic conformance fixtures and exercise
all three provider protocols, streaming/framing, tools, structured output, malformed
adapters, timeouts/cancellation, retry ambiguity, concurrent budget reservations,
observers and circuit recovery. They make no live model calls. Artifact installation
and cross-language parity are separate root-level CI gates.

Protocol references checked during implementation:

- [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
- [Anthropic structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)
- [Anthropic streaming](https://platform.claude.com/docs/en/build-with-claude/streaming)
- [Google GenerateContent](https://ai.google.dev/api/generate-content)

Model availability and provider-specific JSON Schema subsets vary by model.
The operator owns registry approval, capabilities and prices. No live provider
activation, deployment or clinical/security quality guarantee is implied by tests.
