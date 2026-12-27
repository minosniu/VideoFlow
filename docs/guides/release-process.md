# VideoFlow Release Process

Maintainer runbook for publishing `videoflow` to npm and attaching release artifacts (`.tgz`, `.skill`, `install.sh`, `install.ps1`, `SHA256SUMS`) to GitHub Releases.

## Prerequisites

1. Initiator has confirmed decisions D1 (npm package name), D2 (license), and D3 (release flow).
2. Repository secret `NPM_TOKEN` is configured (first publish uses `NPM_TOKEN`; after the package exists on npm, Trusted Publishing via OIDC can be enabled).

## Steps

1. **Bump version & update docs**
   - Update `package.json`, `package-lock.json`, `src/gui/index.html`, `README.md`, `CHANGELOG.md`, `skills/videoflow/SKILL.md`, `skills/videoflow/references/api-walkthrough.md`, `skills/videoflow/integrations/multica/setup.md`, `test/version.test.ts`, and `test/skill-docs.test.ts`.
   - Open a PR on branch `feat/vX.Y.Z` and wait for CI to pass.

2. **Cut a release candidate (optional / per D3)**
   - Push tag `vX.Y.Z-rc.1` on the PR head (with `package.json` version set to `X.Y.Z-rc.1`).
   - `.github/workflows/release.yml` validates the tag matches `package.json`, runs tests, builds `.tgz`, `.skill`, and `SHA256SUMS`, creates a GitHub prerelease, and publishes to npm under dist-tag `next`.

3. **Acceptance testing**
   - Verify `npm i -g videoflow@next && vf --version && vf skill path`.
   - Verify GUI loads from `vf serve`.
   - Verify Release assets and `shasum -a 256 -c SHA256SUMS`.
   - Verify `multica skill import` via GitHub tag URL, `.skill` archive, and `$(vf skill path)`.

4. **Merge and publish final release**
   - Merge the PR into `main`.
   - Tag `vX.Y.Z` on `main` and push the tag.
   - Confirm GitHub Release lists `videoflow-X.Y.Z.tgz`, `videoflow-skill-vX.Y.Z.skill`, `install.sh`, `install.ps1`, and `SHA256SUMS`, and npm `latest` points to `X.Y.Z`.
