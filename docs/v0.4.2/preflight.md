# v0.4.2 native preflight notes

P0-0 round-trip verification is not complete. This note records a read-only machine check taken while freezing the P0-1 contract.

## OpenMontage `f8caaff`

- Upstream `calesthio/OpenMontage` and `OpenMontageInc/OpenMontage` both resolve `f8caaff` to `f8caaff1a75e4ebd231748890d311dd7bed89e41`.
- The local checkout `~/code/OpenMontage` is still `08e2151fa02de28a5d6a312b3d575692bf147ad7`. `git cat-file -t f8caaff` fails there.
- The local `origin/main` ref is also `08e2151`. Remote `main` is currently `4daa0566053be270ee6109dee0b0c940bcce7301`.
- At `f8caaff`, `schemas/artifacts/decision_log.schema.json` includes category `approval_policy`. The local `08e2151` schema does not.
- `$OPENMONTAGE_DIR` and `$OPENMONTAGE_PROJECTS_DIR` were unset in this runtime.

## Git LFS

- `git-lfs` is not installed. `git lfs` is not a recognized command.
- No Homebrew or system `git-lfs` binary was found.
- The VideoFlow repository has no `.gitattributes` LFS rules yet.
- `~/.videoflow` and `~/.videoflow/cas` are absent on this machine. P0-1 did not delete any user project or CAS store.

## Other tools observed

- `git` 2.54.0, `ffmpeg` and `ffprobe` are present.
- System `python3` does not import `jsonschema`. `~/code/OpenMontage/.venv` does.

Do not treat this file as a passed P0-0 report.
