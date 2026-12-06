# P0 architecture

## A library in each application process

There is no required shared gateway service, database, cache or web framework. An application installs its native package and supplies its own configuration. TypeScript and Python implementations share the same public data contract and synthetic conformance oracles; implementation code is native to each runtime.

The library has four boundaries:

| Boundary | Responsibility |
|---|---|
| Contract and registry | Validate requests, configured models, rates, schemas and routing policy before dispatch |
| Execution | Admit an attempt, enforce the total deadline, select an eligible model, apply bounded replay policy and circuit state |
| Protocol and transport | Map a canonical request to a provider protocol, bound bytes/events, reject redirects, normalize errors and preserve usage uncertainty |
| Application | Identity, consent, distributed admission, storage, approved tools, session behavior, business validation and billing reconciliation |

## Routing invariants

Routes are ordered registry IDs per task, optionally with a `*` default. An eligible model must satisfy every applicable condition. A hard pin narrows this set; it cannot override privacy or capabilities. All fallback candidates come from the same filtered set. Empty allowlists deny access, and secret-classified inputs are not routed.

Context admission uses a conservative byte-based input estimate and the requested output cap. RFC 8785 canonicalization makes numeric representations, Unicode property ordering and integer-like property names consistent between languages. This estimate is not provider token usage.

The model registry contains configuration supplied by the application. It does not claim that a named model exists, is currently available, satisfies a provider's retention contract or has a particular live price.

## Attempts, streaming and uncertainty

The default is one attempt. Additional retries need explicit configuration, and ambiguous execution additionally requires `retry_ambiguous`. An upstream Retry-After is not shortened to fit the configured wait cap. The total deadline includes queueing, attempts, backoff and body consumption. A cancelled queued call cannot dispatch.

Streaming tracks complete UTF-8/SSE frames, accumulated text/tool fragments and terminal lifecycle. After semantic output, execution is not restarted on another model. A terminal response is checked against emitted content. Truncation, malformed arguments, missing terminal data, or trailing semantic events produce errors instead of a successful end.

Unknown usage stays null. It is not converted to zero. Integer nanodollar estimates are computed only when applicable usage/rates are known. Unsupported cache-specific rates preserve cost uncertainty. Refusals remain refusals; truncated structured output is not accepted as valid JSON.

## Money and cancellation

Each admitted attempt receives its own reservation. A definitive pre-dispatch failure can release it. Unknown dispatched outcomes retain the admitted liability. Settlement is submitted once. A slow durable settlement cannot extend a successful caller result beyond its deadline; the caller receives an ambiguous timeout while the submitted settlement or reservation remains accountable.

The included memory store is atomic within one process and bounded in size. It keeps request keys to prevent duplicate spending within that explicit budget period. Production applications with multiple workers must inject durable atomic storage or keep their existing admission outside the pure protocol helpers.

## Existing application guards

The pure protocol integration does not instantiate an SDK HTTP client or another retry loop. It allows an application to retain fixed endpoints, DNS/egress checks, dispatch-time authorization, model approval and monetary settlement. Product-owned safety review and domain validation still run after generic schema validation.

A tool call is a typed proposal. Neither provider schemas nor the library grant permission to execute it. Backend actions must use the application's deterministic authorization path.

## Data and publication

This repository contains newly implemented generic code and synthetic examples. Application prompts, sensitive policy records, internal source snapshots and private fixtures remain in their own repositories. Runtime keys are constructor inputs and are excluded from errors, registry files, observations and artifacts.
