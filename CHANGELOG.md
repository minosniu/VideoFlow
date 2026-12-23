# Changelog

## 0.5.8

- Complete lean refactor per `v0.5.8.md`:
  - Determine LFS assets strictly from snapshot `filter=lfs` attributes and valid pointers (no extension heuristics).
  - Use `--git-common-dir` for LFS objects and `--absolute-git-dir` for write locks (supports linked worktrees).
  - Replace pick/remix/release/workspace/relations/openmontage modules with a minimal streaming cart engine (`src/cart.ts`), path-scoped save (`src/save.ts`, `src/save-checks.ts`), thin HTTP server (`src/service/server.ts`), single-page vanilla GUI (`src/gui/index.html`, `src/gui/cart-state.js`), and strict CLI (`src/cli.ts`).
  - Removed `yaml` and `mermaid` dependencies; zero runtime dependencies.
  - Reduced production code to ~14 files (~1,800 lines TS/JS/HTML).
