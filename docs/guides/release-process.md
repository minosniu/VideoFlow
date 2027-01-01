# VideoFlow Release Process

Maintainer runbook for publishing `videoflow` to npm and attaching release artifacts (`.tgz`, `.skill`, `install.sh`, `install.ps1`, `SHA256SUMS`) to GitHub Releases.

## Prerequisites

1. Initiator has confirmed decisions D1 (npm package name), D2 (license), and D3 (release flow).
2. Repository secret `NPM_TOKEN` is configured (first publish uses `NPM_TOKEN`; after the package exists on npm, Trusted Publishing via OIDC can be enabled).

## Steps

1. **Bump version & update docs**
   - For a release candidate: run `node scripts/release/bump-version.mjs X.Y.Z-rc.N`, add a `CHANGELOG.md` entry, commit, run `npm ci && npm test && node scripts/release/check-pack.mjs && npm run pack:skill`, and verify the tag with `test "$TAG" = "v$(node -p \"require('./package.json').version\")"`.
   - For the final release: repeat with `node scripts/release/bump-version.mjs X.Y.Z`, update `CHANGELOG.md`, commit, run the same checks, and verify the tag with `test "$TAG" = "v$(node -p \"require('./package.json').version\")"`.
   - Do not edit README or Skill prose for routine bumps.
   - Open a PR on branch `feat/vX.Y.Z` and wait for CI to pass.

### `min_vf_version` policy

| Skill capability | First CLI version |
| --- | --- |
| Replace pairs and `syncStatus`/`REQUEST_MISMATCH` in `vf save --plan` | 0.5.24 |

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

## v0.6.0 macOS desktop release artifacts

- Additional release assets: `VideoFlow-<version>-arm64.dmg` and `VideoFlow-<version>-arm64.zip` (built on `macos-14` arm64).
- Tag verification checks `package.json`, `desktop/package.json`, `desktop/package-lock.json` (`version` and `packages[""].version`).
- Default macOS builds use ad-hoc signing (`identity: "-"`, `Signature=adhoc`). If any of the 5 Apple signing/notarization secrets is set, all 5 are required.
- The `publish` job verifies the exact 6 release files (no stray files) before generating a single `SHA256SUMS` and uploading to GitHub Release.
- Release-candidate (`-rc.N`) builds must be accepted on a real Apple Silicon Mac before bumping to the final version.
