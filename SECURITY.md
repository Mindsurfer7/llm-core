# Security boundaries

Use reviewed, pinned package versions. Applications remain responsible for identity, permissions, consent, durable quotas, key custody and approval of tool execution. This library never runs a model-proposed tool.

## Network and data

Built-in transports target fixed HTTPS provider origins, reject redirects and bound bodies and deadlines. An OpenAI-compatible endpoint needs an explicitly injected trusted transport. That transport must validate its origin, pin or independently guard DNS where required, reject redirects and enforce the supplied cancellation and size limits. Do not accept endpoint configuration from prompts or untrusted requests.

Model eligibility is an intersection of route, provider/model allowlists, data classification, capabilities, context/output bounds and explicit model pins. Every fallback uses the same filters. `secret` requests are denied. Credentials belong in adapter construction, never in requests or model registry files.

Schemas and tool arguments are validated locally. External JSON Schema references are not allowed. Provider output remains untrusted even when it passes the requested schema.

## Execution and accounting

Retries are bounded by one total deadline. The default is one attempt. Ambiguous upstream execution is not retried without explicit policy; streaming is never replayed after semantic output. Unknown usage is not zero. Costs are estimates at caller-configured rates; absent usage or unsupported pricing keeps cost unknown.

The included in-memory budget store protects one process only. It does not enforce a shared organization budget across containers, survive restarts or reconcile vendor billing. Use an application's durable, atomic reservation implementation for that purpose. Unknown dispatched outcomes retain liability rather than releasing a reservation automatically.

Observers receive metadata only. Prompts, completions, schemas, tool arguments, headers and API keys must not be logged. Observer failure does not authorize another call or change accounting.

## Reporting

For a suspected vulnerability, use the repository's private security reporting facility when available or contact the owner through an existing private channel. Do not put secrets or exploitable production details in public issues. Synthetic reproduction cases are preferred.

## Testing scope

CI uses synthetic providers and injected transports. Offline contract tests establish protocol mapping and execution behavior; they do not prove a live model's current availability, quality, price, retention policy or provider compliance. Enable live calls only under the application's normal approval and budget controls.
