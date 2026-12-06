# Build, installation and rollback

## Reproducible source review

1. Change the contract/fixture first when altering portable behavior.
2. Run both native suites and cross-language conformance on Python 3.12/3.13 and Node 22/24.
3. Build TypeScript and include the generated `packages/typescript/dist` in the same review. `npm run check:dist` must report no changes after rebuilding.
4. Build artifacts and install them into fresh environments with `python scripts/smoke_artifacts.py`.
5. Record `artifacts/manifest.json`, which hashes the npm tarball, Python wheel and sdist. Do not substitute source-tree imports for installed-artifact acceptance.

Compiled JS/declarations are committed because some consumers disable install scripts. No consumer-side TypeScript build hook is required. The Python wheel contains runtime modules and typing metadata and does not read contracts from a checkout-relative path.

## Initial pinned installs

Replace `COMMIT_SHA` with the actual reviewed full Git commit SHA. It is a placeholder, not an existing release identifier.

```json
{
  "dependencies": {
    "@mindsurfer7/llm-core": "git+https://github.com/Mindsurfer7/llm-core.git#COMMIT_SHA"
  }
}
```

```text
mindsurfer-llm-core @ git+https://github.com/Mindsurfer7/llm-core.git@COMMIT_SHA#subdirectory=packages/python
```

Use the consumer's normal read-only repository credential if the repository is private. Do not embed a token in a dependency URL, lockfile or Docker build argument. Alternatively, install reviewed local `.tgz` / `.whl` artifacts whose SHA256 matches the manifest; this requires no runtime registry access.

## Package publication

The manual `Publish reviewed packages` workflow accepts the exact package version, reruns acceptance, publishes the npm tarball to GitHub Packages using the workflow token, and stores all release artifacts. It does not activate a consumer flag or deploy an application. GitHub Packages permissions and repository visibility are separate configuration; verify the intended visibility before the first registry release.

Python artifacts are built without assuming an organization registry. A reviewed wheel, a commit-pinned Git install, or a separately configured private Python registry are supported distribution methods. Do not upload to public PyPI as an incidental side effect of this workflow.

## Consumer rollout

Install and pin the artifact in the consumer's build. Run the application's feature-off regression plus feature-on contract/governance tests. Missing SDK dependencies must fail explicitly if the integration flag is enabled; optional tests must not all skip and be reported as successful integration.

Start with the existing provider, exact approved model and one attempt under the application's current admission. Additional routes and providers need explicit model/cost/privacy configuration and their own product evaluations. New generic fallback capabilities are not permission to bypass an existing budget or independent safety model.

Rollback first disables the integration flag and returns to the existing path. Keep the previous dependency/artifact pin for a package rollback. Do not reset or discard outstanding uncertain reservations when rolling back.
