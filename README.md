# VideoFlow

English | [简体中文](https://github.com/minosniu/VideoFlow/blob/main/README-zh-CN.md)

**Visual version history for video projects — without cloud lock-in or `final_v3_really_final.mp4`.**

VideoFlow sits on top of a local Git + Git LFS repository and gives you a browser UI to browse past cuts, compare clips side by side, pull a single shot or voiceover from an earlier version, and tag approved cuts — all on your own machine.

---

## Why VideoFlow?

If you iterate on videos — whether in an NLE, with code/AI pipelines, or in a small team — you quickly hit the same walls:

- **Version chaos:** Copies of folders and files named `cut_v2_new_vo_final2.mp4` make it hard to remember what changed and which version was approved.
- **All-or-nothing rollbacks:** You want *just* the voiceover from Tuesday's cut or *one* B-roll clip from `V1`, while keeping everything else from today.
- **Hard to compare:** Flipping between Finder/Explorer windows to spot differences between two renders is slow.
- **Git is great for history, terrible for video:** Git + Git LFS can store every snapshot cleanly, but you can't watch videos, compare takes, or cherry-pick media files comfortably in a terminal.

VideoFlow bridges that gap: **Git + Git LFS handles the versioned storage, and VideoFlow gives you (and optionally your AI assistant) a visual workspace to inspect, compare, and remix cuts safely.**

---

## What VideoFlow Is — and Is Not

| VideoFlow **IS** | VideoFlow **IS NOT** |
| --- | --- |
| A **local snapshot browser** for video projects backed by Git + Git LFS | **Not a video editor (NLE)** — keep editing in Premiere, DaVinci, CapCut, or your code/AI pipeline |
| A **visual asset picker** to compare takes side by side and pull specific files from earlier cuts | **Not a cloud service or DAM** — your footage stays on your disk; nothing is pushed or uploaded automatically |
| A **safe workflow layer** with preview-before-write, local release tags (`V1`, `V2`), and optional AI-assistant guardrails | **Not a frame-accurate review player** — multi-clip grid playback is for quick visual comparison, not frame-locked sync |

---

## Getting Started

### Prerequisites

- **Git ≥ 2.40**
- **Git LFS**
- **Node.js ≥ 22.13.0** (only required if installing via `npm`; the one-line installer bundles its own Node runtime)

### 1. Install `vf`

**macOS / Linux:**

```sh
curl -fsSL https://github.com/minosniu/VideoFlow/releases/latest/download/install.sh | sh
vf --version
```

**Windows (PowerShell):**

```powershell
irm https://github.com/minosniu/VideoFlow/releases/latest/download/install.ps1 | iex
vf --version
```

**Or via npm:**

```sh
npm i -g videoflow
vf --version
```

<details>
<summary>Installer options (pin version, PATH, uninstall)</summary>

- Pin a version: `--version <version>` (or `VF_VERSION=<version>`)
- Skip modifying shell profile: `--no-modify-path` (Windows: `-NoModifyPath`)
- Uninstall: `--uninstall` (Windows: `-Uninstall`)

</details>

### 2. Initialize a video project (skip if already using Git + Git LFS)

Preview the suggested folder layout, `.gitattributes`, and `.gitignore` rules before changing anything:

```sh
vf init --repo <your-project> --dry-run
vf init --repo <your-project>
```

`vf init` runs `git init` and `git lfs install --local` only when needed. It never commits or rewrites history — review with `git status` and make your first commit when ready.

### 3. Launch VideoFlow

```sh
vf serve [--repo <your-project>]
```

Open the printed local URL in your browser. Click any commit in the history graph to preview media — **browsing and previewing never modify your working files.**

---

## macOS desktop app

For Apple Silicon Macs (arm64; minimum macOS version matches the bundled Electron release), you can download `VideoFlow-<version>-arm64.dmg` or `.zip` from GitHub Releases. The desktop app bundles Node.js and `cloudflared`, and lets you open/switch Git + Git LFS repositories and share read-only previews from the menu bar.

Verify the download checksum against `SHA256SUMS` before opening:

```sh
shasum -a 256 -c SHA256SUMS
```

Because release builds use ad-hoc signing (`Signature=adhoc`) by default, macOS may show a Gatekeeper warning on first launch. Use **System Settings → Privacy & Security → Open Anyway**; do **not** disable Gatekeeper globally or strip quarantine attributes manually. If you prefer a CLI-only setup, install `vf` via `npm i -g videoflow`.

---

## Everyday Workflows

### Browse & compare cuts side by side
- Use the **commit graph** on the left to move through history, and toggle **Releases Only / All Commits** to focus on approved milestones. Double-click a commit or tag to check it out.
- Click **Compare** to place the selected cut next to your current workspace, or **Add to grid** to view up to 4 clips at once with **Play all / Pause all**.
- If a file shows **Missing locally**, fetch it from your Git LFS remote and refresh:
  ```sh
  git lfs fetch origin <full-sha>
  ```

### Pull a shot or voiceover from an earlier cut
1. Select an asset from any past snapshot and add it to the **cart**.
2. Choose **Replace current** (overwrite the same path) or **Save copy** (add alongside it).
3. Click **Apply** to copy new additions into your workspace, or **Save (n)** to apply replacements/removals and record a new snapshot.

*(If HEAD is detached, Save automatically creates a `draft/...` branch; see the [Developer guide](https://github.com/minosniu/VideoFlow/blob/main/docs/developer.md).)*

### Tag an approved cut
Click **Release** in the UI, or run:

```sh
vf release --repo <your-project> --sha <full-sha> --tag V1 -m "Approved cut"
```

Tags like `V1` and `V2` are local Git tags in your video project — nothing is pushed to a remote.

### Share a read-only cut for remote review
Requires [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and a VideoFlow source checkout:

```sh
git clone https://github.com/minosniu/VideoFlow.git
scripts/share-cloudflare.sh --repo <project>
```

Sharing is **read-only by default**. Send the URL and access token through separate channels, and press `Ctrl+C` to stop. See the [Remote sharing guide (Chinese)](https://github.com/minosniu/VideoFlow/blob/main/docs/guides/remote-sharing-cloudflare.md).

### Work with an AI assistant (optional Skill)
You can ask an AI assistant things like:
> *"Restore the voiceover from the V1 cut and keep everything else."*

The assistant can browse and preview freely, and must show a plan and get your confirmation before running Apply, Save, checkout, or Release.

Install the `videoflow` skill (requires `npx`; does not install `vf` itself):

```sh
npx skills add minosniu/VideoFlow
```

Start a new assistant session and confirm `videoflow` appears in its skill list. For Multica, see [Multica setup](skills/videoflow/integrations/multica/setup.md).

---

## More Information

- [Developer guide](https://github.com/minosniu/VideoFlow/blob/main/docs/developer.md) — architecture, CLI flags (including `vf init` and `vf save --strict-lfs`), and detached-HEAD behavior
- [Changelog](https://github.com/minosniu/VideoFlow/blob/main/CHANGELOG.md)
- [Remote sharing guide (Chinese)](https://github.com/minosniu/VideoFlow/blob/main/docs/guides/remote-sharing-cloudflare.md)

## Attribution

This project is developed with [Multica](https://github.com/multica-ai/multica).
