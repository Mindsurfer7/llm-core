# LLM Core: compatibility-first refactor and adoption plan

Status: proposed, not implemented. Scope: the shared TypeScript and Python library. This is not a rollout plan or an approval to send product data to a model.

Baseline: [P0 acceptance on current main](https://github.com/Mindsurfer7/llm-core/actions/runs/48399238894) passed. Main carries runtime/CI metadata newer than v0.1.0. Refresh the historical status page against this run; it is not evidence of npm/PyPI publication or consumer rollout.

## Decision

Keep one portable, versioned protocol library. Refactor the public surface to make protocol-only use obvious and cheap; improve release evidence. Do not add ecosystem orchestration, distributed policy, or a mandatory gateway. Keep the existing full client supported for applications that explicitly choose it; do not embed it in products that already own admission, transport, or settlement.

The current library already offers pure request/response functions, usage normalization, incremental SSE and an optional full client. The problem is packaging and ownership, not missing agent infrastructure: the TypeScript root entry exports both groups, and Python's root imports both groups and ships HTTPX as a mandatory dependency. Existing API and wire v1 are compatibility constraints, not things to rewrite. The current manifest and README disagree on the minimum Node version; resolve that against tested manifests and build artifacts, not by editing minimums aspirationally.

## Product boundary matrix

| Consumer | Proposed point | Benefit | Status and boundary |
| --- | --- | --- | --- |
| Integron Business OS | TypeScript framing inside an existing model gateway, after transport admission and before its provider-event interpreter | Reuse bounded UTF-8/SSE, keep consistent malformed-stream handling | Narrow local experiment proved both modes against synthetic fixtures. Not production adoption. Keep identity, policy, routing, receipts, finish semantics and budgets with the gateway. |
| Hermes | None by default | No duplicate model loop, context management or provider policy | Do not require Core on the assistant's conversation or tool path. If a future dedicated model-only operation has no native equivalent, reassess the pure contract at that specific edge. |
| Hermes Central | None | Infrastructure remains capable of running without a model provider | Keep provisioning, leases, cleanup and cost governance separate. No Core dependency in a compute worker unless that worker separately owns a specific inference feature. |
| Security Radar | Python codec for optional post-collection evidence extraction | Shared wire validation and usage representation | The narrow optional codec pattern is already implemented; separately qualify any new packaging. Keep deterministic evidence verification, alert authority and data disclosure rules with the product. No scan targeting, execution or automated remediation. |
| Mindsurfing | Python codec behind the admitted, governed text call | Reuse the protocol without replacing accounting or safety | Candidate under review, not production rollout. Keep monetary admission, exact model identity, safety review, and existing audio/moderation paths. |

Dependencies point **product → adapter → Core**. Core must never import a product, business schema, or secret source. An offered tool call is data, never authorization. The owner of each physical attempt is also responsible for cancellation, settlement, and retry decisions; a codec neither dispatches nor retries.

## P0: Specify and freeze the baseline

1. Freeze the public surface in [CONTRACT.md](CONTRACT.md) and [wire.schema.json](../contracts/wire.schema.json). Annotate each public operation as codec-only or execution. Document which limits and framing behavior belong to the codec, which belong to the consumer, and which errors may indicate an ambiguous dispatch. Document unknown usage as distinct from zero and provider-reported amounts as distinct from billable settlement.
2. Capture both languages against fixed expected outputs and errors using [conformance.py](../scripts/conformance.py), not just agreement between SDKs. Add only synthetic fixtures. Capture the v0.1.0 release inputs as immutable digests and verify installed behavior before comparing current main.
3. In the [release guide](RELEASE.md) and SDK READMEs align runtime support with tested versions: current npm minimum Node 22.24.0, matrix Node 22/24/26 and Python 3.12/3.13 if independently green. Distinguish minimum supported from recommended patched runtimes. Confirm actual registry permissions and artifact availability; do not infer availability from repository visibility.

**Gate:** approved owners and contract, reproducible baseline in both languages, consumer invariants recorded. No API change before baseline.

## P1: Add protocol-only entry points without breaking callers

- **TypeScript:** add public subpaths `@mindsurfer7/llm-core/sse` and `@mindsurfer7/llm-core/protocol` to [package.json](../package.json), with ESM and declaration targets. Keep [index.ts](../packages/typescript/src/index.ts) exports and wire v1 intact. Audit `src/sse.ts` for dependency leaks: it currently imports integer validation from the general validation graph, which loads AJV. Move the shared integer bound predicate to a dependency-light internal module, not a second implementation. The protocol subpath may retain validated schema dependencies; the SSE entry must not initialize schema validators or load provider/client modules. Test import graphs from installed artifacts. Do not promise the npm installation is schema-dependency-free unless a later split actually changes the declared dependencies.
- **Python:** add an explicit stable `llm_core.protocol` facade over current helpers and a clear streaming import. [`__init__.py`](../packages/python/src/llm_core/__init__.py) eagerly imports execution; importing a submodule alone therefore does not isolate it. Preserve existing root exports with a reviewed lazy import map plus typing/compatibility tests, and move HTTPX to a client extra only as separately versioned packaging change with explicit migration (existing full-client installs must not silently lose HTTPX). Keep the same import names and return/error semantics; no duplicate providers. Check [pyproject.toml](../packages/python/pyproject.toml) and lock metadata.
- Keep `prepareRequest` / `prepare_request`, `parseResponse` / `parse_response` and SSE APIs unchanged where possible. Expose no consumer-specific role or policy bypass as a new portable field. If an existing governed transport needs nonportable fields or provider-specific metadata, use a narrowly tested product adapter; extend wire v1 only by reviewed, parity-tested compatible additions, otherwise use a major version. Keep transport-owned settlement ahead of downstream schema rejection where needed: a bad response can still be billable.
- Do not create more packages prematurely. A separate tiny framing package is justified only if import-side isolation still cannot meet the size/dependency isolation requirement and at least two consumers need it.

**Gate:** exports and type checking pass outside the source tree, import graph shows no execution modules in pure entry points, no breaks for existing SDK callers, and no network egress from codec tests.

## P2: Prove errors, usage, and lifecycle

| Fixture family | Invariant |
| --- | --- |
| SSE split UTF-8 / LF / CRLF / bare CR, incomplete terminal, malformed JSON, max bytes/events | Exact canonical frames or classified error across SDKs; terminal completion requires the provider-specific finish; accepted compatibility differences documented; no accepting an incomplete result. |
| Usage 0 vs unknown, malformed/partial usage, repeated usage updates, refusal or schema failure after usage | Do not invent usage, refund or double-settle; define which update is authoritative; product ledger settles by attempt ID, including rejected output. |
| Retry and ambiguous timeout/connection, semantic output followed by failure | Pure codec dispatches zero calls. Full client only retries within its explicit policy; no replay after semantic output or unauthorized lookup of another provider; assert exact transport counts and no double reservation. |
| Abort before dispatch, during pending read, after text, idle, cleanup failure | No pre-dispatch admission leak; distinguish ambiguous dispatch from no dispatch. Cancellation promptly stops the read, releases resources, preserves accounting, and does not result in another request. |
| Error normalization, identity mismatch, tool proposals | Stable public error classes without sensitive details. Unknown identity or tool never becomes authorized by decode success. Test truncated/malformed input plus schema guards. |

Run native suites and shared fixtures. Use disposable product-ledger acceptance for settlement and permissions; library tests alone cannot prove policy compliance. For each product, verify flag off parity and flag on exact transport counts, bounded deadlines and scoped errors. Then exercise image build/startup and missing package (flag on must refuse without a hidden fallback). Use only synthetic fixtures and fake endpoints.

**Stop** on replay, missing/extra charges, unbounded input/memory, missing package silently masking a requested gate, newly accepted invalid terminal content, or cross-language disagreement without a documented provider difference. **Go** only with installed artifact and product-specific evidence for the exact digest; widen gradually, with a separately approved flag change and a rollback test. Rollback is flag off or previous pinned artifact; never roll back the ledger or retry a previously ambiguous attempt.

## P3: Version, distribute and decide whether to expand

- Use [RELEASE.md](RELEASE.md), [build_artifacts.py](../scripts/build_artifacts.py) and [smoke_artifacts.py](../scripts/smoke_artifacts.py) as release entry points. In isolated builds produce npm tarball, wheel/sdist, inventory/SBOM and source/commit/runtime provenance. Verify artifact hashes after downloading; test clean dependency installation with lock/constraints, scripts disabled where applicable, and installed imports. Compare rebuilt distributions or document exact nondeterministic fields before claiming reproducibility. Test repeatable dependency vulnerability checks and rollback to a prior verified digest.
- npm currently declares `UNLICENSED`; repository visibility, registry access and permission to redistribute are different. Get an explicit owner decision on licensing, allowed consumers and how matching metadata is represented in both languages and published artifacts. No new registry publication or redistribution before that decision and provenance verification. Avoid floating dependency refs, embedded credentials and silent runtime registry access.
- Preserve release ordering: baseline → additive SDK interfaces → artifact acceptance → one consumer pilot at a time → separate decision on activation. Start with a transport-admitted framing/codec boundary; for Python compare existing optional evidence extraction and governed text as independent candidates. After two verified consumers, measure dependency, behavior and maintenance cost and choose whether to invest further. If separation creates more operational cost than it removes, retain one distribution and document the import boundaries.

Out of scope: a single ecosystem API key, routing consolidation, model discovery, shared memory/tools, agent orchestration, execution fabric, automatic spend, live tests with customer data, production activation, and copying product implementation into this public repository.
