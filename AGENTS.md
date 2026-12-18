# AGENTS.md

## Local Ollama / Small-Model Execution Rules
- **Model lock:** All local Ollama tests must use `ollama + qwen3.5:9b`. Never switch to `chatgpt:oss` or `gpt-oss:20b`.
- **Avoid compaction loops (32K window):** Do not set `model_auto_compact_token_limit` too low (e.g., `20000` leaves only ~13K working space and causes repeated reread-and-compact loops). Use `26000` (with `model_context_window=32768`) and split heavy stages into short, single-purpose runs.
- **Bounded reads:** Never dump full files larger than 6 KB. Read required sections by line range only.
- **Stop conditions:** Always run local agent CLI commands with a timeout guardrail. Stop immediately on timeout or if auto-compaction fires more than 3 times in one step.
- **Workspace integrity:** Never create local fallback copies under `schemas/`. Always validate against native `$OPENMONTAGE_DIR/schemas/`.
