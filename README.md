# VideoFlow

English | [简体中文](https://github.com/minosniu/VideoFlow/blob/main/README-zh-CN.md)

VideoFlow is a local snapshot browser for video projects that use Git and Git LFS. You can inspect earlier cuts, preview media in the browser, compare clips side by side, copy selected assets into the current workspace, and tag approved cuts without pushing anything to a remote server.

## Quick start

Requirements:
- **Git ≥ 2.40**
- **Git LFS**
- **Node.js ≥ 22.13.0** (needed only for npm installs; the installer provides its own Node runtime)

Install `vf` with the one-line installer.

macOS / Linux:

```sh
curl -fsSL https://github.com/minosniu/VideoFlow/releases/latest/download/install.sh | sh
vf --version
```

Windows (PowerShell):

```powershell
irm https://github.com/minosniu/VideoFlow/releases/latest/download/install.ps1 | iex
vf --version
```

Options:
- Pin a version (**Template**): pass `--version <version>` (or set `VF_VERSION=<version>`).
- Skip modifying your shell profile: pass `--no-modify-path` (Windows: `-NoModifyPath`).
- Uninstall: pass `--uninstall` (Windows: `-Uninstall`).

Alternatively, install from npm:

```sh
npm i -g videoflow
vf --version
```

Start VideoFlow for your project (replace `<your-project>` with the path to an existing Git project):

```sh
vf serve [--repo <your-project>]
```

Open the printed URL in your browser, select a snapshot, and preview a video. Preview does not change your working files.

## Editor tasks

### Browse earlier cuts

Use the commit graph on the left to move through project history. Use the **Releases Only / All Commits** filter to focus on tagged cuts or view every commit. Double-click a commit or tag pill to check it out.

If an asset shows **Missing locally**, fetch the object in your project and refresh:

```sh
git lfs fetch origin <full-sha>
```

If no remote has the object, it cannot be previewed, applied, or saved.

### Compare and play side by side

Click **Compare** to place the earlier and current versions in the Grid. Use **Add to grid** to add more clips (up to 4 videos at once). Use **Play all** and **Pause all** to control them together. Playback is not frame-synchronized.

### Copy a shot from an earlier cut

Select an asset and add it to the cart. Choose **Replace current** to replace the file at the same path, or **Save copy** to add a copy.

Click **Apply** to write only the selected additions to the workspace (**Apply** is disabled when a replace or drop is selected). Use **Save (n)** for replacements, removals, and creating a new snapshot.

If HEAD is detached, Save creates a `draft/...` branch; see the [developer guide](https://github.com/minosniu/VideoFlow/blob/main/docs/developer.md) for details.

### Tag an approved cut

Use the GUI **Release** button, or run:

```sh
vf release [--repo <your-project>] --sha <full-sha> --tag V1 -m "Approved cut"
```

`V1` and `V2` are local tags in your project, not VideoFlow software releases. Nothing is pushed.

### Share a cut for remote review

You need `cloudflared` and a VideoFlow source checkout:

```sh
git clone https://github.com/minosniu/VideoFlow.git
scripts/share-cloudflare.sh --repo <project>
```

Run `scripts/share-cloudflare.sh` from the VideoFlow checkout. It is read-only by default; keep that default for review. Send the URL and the access token through separate channels. Press `Ctrl+C` to stop sharing. See the [remote sharing guide (Chinese)](https://github.com/minosniu/VideoFlow/blob/main/docs/guides/remote-sharing-cloudflare.md).

### Ask an AI assistant

Example request:

> Restore the voiceover from the V1 cut and keep everything else.

The assistant can browse and preview without asking. Before Apply, Save, checkout, or Release, it must show the plan and get your confirmation.

## Install the optional Skill

The Skill supplies instructions only; it does not install `vf`. It requires `npx`.

```sh
npx skills add minosniu/VideoFlow
```

Select `videoflow` and the target assistant. To confirm installation, start a new assistant session and check that `videoflow` appears in its skill list. Running `vf skill path` does not prove the assistant installed the Skill.

For Multica, see [Multica setup](skills/videoflow/integrations/multica/setup.md).

## More information

- [Developer guide](https://github.com/minosniu/VideoFlow/blob/main/docs/developer.md)
- [Changelog](https://github.com/minosniu/VideoFlow/blob/main/CHANGELOG.md)
- [Remote sharing guide (Chinese)](https://github.com/minosniu/VideoFlow/blob/main/docs/guides/remote-sharing-cloudflare.md)

## Attribution

This project is developed with [Multica](https://github.com/multica-ai/multica).

## Initializing a project (`vf init`) and strict LFS Save

Preview layout, `.gitattributes`, and `.gitignore` changes before modifying a project:

```bash
vf init --repo <dir> --dry-run
vf init --repo <dir>
```

Options: `--layout openmontage|minimal`, `--branch <name>` (new repositories only), `--lfs-threshold <bytes>` (default `262144`), repeatable `--lfs-ext <ext>`, `--multica`, and `--json`. `vf init` only runs `git init` and `git lfs install --local` when needed; it never runs `git add`, commits, or migrates history. After applying, review and stage moved files and rules together (for example, `git status`). You can also use the `videoflow` skill to guide repository initialization ("初始化仓库/建库") via [`skills/videoflow/references/repo-init.md`](skills/videoflow/references/repo-init.md).

`vf save --paths` accepts `--strict-lfs`, `--lfs-threshold <bytes>`, and repeatable `--lfs-ext <ext>`. By default, uncovered LFS candidates emit `UNTRACKED_LFS_BINARY` warnings to stderr; with `--strict-lfs`, Save exits with code `28` before committing.
