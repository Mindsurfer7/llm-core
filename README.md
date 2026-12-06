# LLM Core

TypeScript and Python libraries for policy-controlled text inference, structured output and tool proposals. They share versioned wire contracts and executable conformance fixtures.

| Package | Import | Runtime |
|---|---|---|
| `@mindsurfer7/llm-core` | `@mindsurfer7/llm-core` | Node.js >=22.23.1; acceptance on Node 22 and 24 |
| `mindsurfer-llm-core` | `llm_core` | Python >=3.12; acceptance on Python 3.12 and 3.13 |

## P0 capabilities

- OpenAI Chat Completions, Anthropic Messages, Google generateContent, and OpenAI-compatible adapters.
- Ordered task routes intersected with provider/model allowlists, data classification, capabilities, context/output limits and hard model pins.
- One total deadline, cancellation, bounded retries and fallback, circuit breaking, and concurrent-call admission.
- Incremental UTF-8/SSE parsing, text and tool-call streams, terminal validation and no replay after semantic output.
- Local JSON Schema and tool-argument validation; no external schema resolution or tool execution.
- Explicit unknown usage, integer USD nanodollar estimates, per-attempt budget reservations and pluggable durable accounting.
- Metadata-only observers. Prompts, responses, credentials and tool arguments are not telemetry.
- Pure request/response protocol helpers for applications that already own admission and transport.

The [contract](docs/CONTRACT.md) defines supported data and failure semantics. Package READMEs contain concrete APIs and examples: [TypeScript](packages/typescript/README.md), [Python](packages/python/README.md).

## Two integration modes

**Full client:** configure approved models and rates, routing policy, adapters and an appropriate budget store; call `LLMClient.complete` or consume `LLMClient.stream`.

**Existing governed transport:** call `prepareRequest` / `prepare_request`, send the prepared body through the application's admitted transport, then call `parseResponse` / `parse_response`. The application keeps its current ledger, authorization, rate limits and retry ownership. Pure helpers perform no network I/O.

Do not nest automatic retry loops. Every actual attempt needs admission, and an ambiguous provider outcome is not proof of a free request.

## Install and versioning

Published npm packages use GitHub Packages. Until publication, a consumer can pin this repository by an immutable commit SHA; compiled JavaScript and declarations are checked in so installation works with `--ignore-scripts`. Python supports a pinned Git dependency with `#subdirectory=packages/python`, or an integrity-checked wheel. See [release and installation](docs/RELEASE.md).

Never use a floating branch as a production dependency. No real provider prices or private keys are bundled: [the model registry sample](registry/models.example.json) is explicitly synthetic and must be replaced with reviewed application configuration.

## Develop and verify

```bash
npm ci --ignore-scripts
python -m pip install -e ./packages/python build
npm run build
npm run typecheck
npm run test:typescript
python -m unittest discover -s packages/python/tests -v
python scripts/verify_contracts.py
python scripts/conformance.py
python scripts/build_artifacts.py
python scripts/smoke_artifacts.py
```

The final command installs the npm tarball and wheel into fresh projects outside the checkout. CI additionally checks that compiled output matches the TypeScript source. Tests use synthetic data and injected transports; no live credentials or paid requests are required.

## Boundaries

Applications retain identity, consent, durable quotas, session state, data retention and approval of actions. The in-memory budget is single-process state; it is not a distributed ledger. Known cost is an estimate at configured rates, not an assertion of the vendor invoice. Missing usage and unsupported cache pricing keep cost unknown.

Portable v1 covers text messages and tools. Audio, image generation, arbitrary multimodal content and provider-specific signed thinking histories require separate application adapters. Regex and format schemas must stay within the documented portable subset. Live model availability, quality, prices and provider data policies require separate verification.

See [security boundaries](SECURITY.md), [architecture](docs/ARCHITECTURE.md) and the recorded [acceptance status](docs/P0-STATUS.md).
