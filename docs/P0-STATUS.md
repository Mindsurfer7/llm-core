# P0 acceptance status

Local acceptance completed on 2026-12-06 using synthetic providers. This record distinguishes code verification from remote publication and production activation.

| Gate | Observed result |
|---|---|
| TypeScript strict build/typecheck | Passed, TypeScript 5.9.3 |
| Compiled JavaScript/declarations | Checked in; rebuild freshness verified |
| TypeScript native suite | 92 passed on Node 22.23.1; 92 passed on Node 24.22.3; zero skips |
| Python native suite | 66 passed on Python 3.12.16; 66 passed on Python 3.13.5, both with warnings as errors; zero skips |
| Shared contract conformance | 50 frozen cases match both SDKs on both runtime pairs |
| Wire schema and synthetic samples | Validated against the public JSON Schema |
| Installed artifacts | Python wheel imports from a fresh virtual environment; npm tarball imports from a fresh project with install scripts disabled |
| npm production dependencies | No known vulnerabilities reported by the local npm audit at verification time |
| Consumer integration | Separate product branches retain admission/ledger authority and default-disabled feature flags; consumer acceptance belongs to those repositories |
| Remote source / GitHub Actions | Pending repository write access; local test results do not assert a completed remote run |
| Registry publication / production activation | Not performed |

## Release gates

Before publishing a release, repeat the checked-in CI gates on the actual reviewed remote commit and record the artifact manifest. Consumer installations must use the exact reviewed artifact hash or an immutable source commit. Enable each consumer only through its own rollout and governance process.

The native suites are distinct from the shared conformance fixtures: the same fixture count is not multiplied and presented as independent behavioral coverage. No live model calls, provider-price/quality certification or application deployment are included in this acceptance.
