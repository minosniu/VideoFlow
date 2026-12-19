#!/usr/bin/env python3
"""Native OpenMontage P0-0 round-trip against a pinned checkout.

Uses only native APIs and schemas from $OPENMONTAGE_DIR. Writes a scratch
project under $OPENMONTAGE_PROJECTS_DIR. Does not call paid providers.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


PINNED_SHA = "f8caaff1a75e4ebd231748890d311dd7bed89e41"
PIPELINE = "animated-explainer"
SECRET_MARKERS = ("sk-", "ghp_", "Bearer ", "api_key", "API_KEY")


def fail(message: str, evidence: dict[str, Any] | None = None) -> None:
    payload = {"ok": False, "blocker": message}
    if evidence:
        payload["evidence"] = evidence
    print(json.dumps(payload, indent=2, ensure_ascii=False))
    raise SystemExit(2)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run(cmd: list[str], cwd: Path | None = None, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=cwd,
        check=check,
        text=True,
        capture_output=True,
    )


def research_brief() -> dict[str, Any]:
    return {
        "version": "1.0",
        "topic": "P0-0 native preflight",
        "research_date": "2026-12-19",
        "landscape": {
            "existing_content": [
                {"title": "Existing Video 1", "source": "youtube", "angle": "tutorial", "what_it_covers": "basics"},
                {"title": "Existing Video 2", "source": "blog", "angle": "deep dive", "what_it_covers": "advanced"},
                {"title": "Existing Video 3", "source": "youtube", "angle": "comparison", "what_it_covers": "alternatives"},
            ],
            "saturated_angles": ["basic tutorial"],
            "underserved_gaps": ["native checkpoint round-trip"],
        },
        "data_points": [
            {"claim": "Native schemas pin artifact shape", "source_url": "https://example.com/study", "credibility": "primary_source"},
            {"claim": "Gated stages require human_approved", "source_url": "https://example.com/report", "credibility": "secondary_source"},
            {"claim": "approval_policy is a decision category", "source_url": "https://example.com/survey", "credibility": "primary_source"},
        ],
        "audience_insights": {
            "common_questions": ["Can research advance?", "Does proposal gate?", "Can export stay in-repo?"],
            "misconceptions": [{"myth": "A generic continue is full pre-auth", "reality": "Native protocol requires an approval_policy record"}],
            "knowledge_level": "P0-0 verification",
        },
        "angles_discovered": [
            {"name": "Native gate holds", "hook": "completed without approval fails.", "type": "contrarian", "why_now": "P0-0", "grounded_in": ["data_point_1"]},
            {"name": "Research first", "hook": "proposal cannot skip research.", "type": "evergreen", "why_now": "P0-0", "grounded_in": ["audience_q1"]},
            {"name": "Export stays local", "hook": "export_dir can point inside the project.", "type": "trending", "why_now": "P0-0", "grounded_in": ["trending_1"]},
        ],
        "sources": [
            {"url": "https://example.com/study", "title": "Study", "used_for": "data_points"},
            {"url": "https://example.com/report", "title": "Report", "used_for": "data_points"},
            {"url": "https://example.com/survey", "title": "Survey", "used_for": "data_points"},
            {"url": "https://example.com/reddit", "title": "Forum", "used_for": "audience_insights"},
            {"url": "https://example.com/blog", "title": "Blog", "used_for": "landscape"},
        ],
    }


def proposal_packet(approval_status: str) -> dict[str, Any]:
    packet = {
        "version": "1.0",
        "concept_options": [
            {
                "id": "c1",
                "title": "Native Gate Holds",
                "hook": "completed without approval fails.",
                "narrative_structure": "myth_busting",
                "visual_approach": "animated diagrams",
                "target_duration_seconds": 30,
                "why_this_works": "P0-0 needs a schema-valid proposal packet",
            },
            {
                "id": "c2",
                "title": "Research First",
                "hook": "proposal cannot skip research.",
                "narrative_structure": "tutorial",
                "visual_approach": "checkpoint timeline",
                "target_duration_seconds": 30,
                "why_this_works": "Native prerequisites block skipped stages",
            },
            {
                "id": "c3",
                "title": "Export Stays Local",
                "hook": "export_dir can point inside the project.",
                "narrative_structure": "timeline",
                "visual_approach": "filesystem diagram",
                "target_duration_seconds": 30,
                "why_this_works": "Delivery package must remain in the repo",
            },
        ],
        "selected_concept": {"concept_id": "c1", "rationale": "P0-0 verifies native gates first"},
        "production_plan": {
            "pipeline": PIPELINE,
            "playbook": "clean-professional",
            "render_runtime": "ffmpeg",
            "composition_mode": "templated",
            "stages": [
                {"stage": "script", "tools": [], "approach": "Write from research"},
                {
                    "stage": "assets",
                    "tools": [{"tool_name": "tts_selector", "role": "narration", "available": False}],
                    "approach": "P0-0 does not generate paid assets",
                },
            ],
        },
        "cost_estimate": {
            "total_estimated_usd": 0.0,
            "line_items": [{"tool": "export_bundle", "operation": "local package", "estimated_usd": 0.0}],
            "budget_verdict": "within_budget",
            "budget_cap_usd": 0.0,
        },
        "approval": {"status": approval_status, "approved_budget_usd": 0.0},
    }
    return packet


def approval_policy_log(project_id: str, selected: str) -> dict[str, Any]:
    return {
        "version": "1.0",
        "project_id": project_id,
        "decisions": [
            {
                "decision_id": "d-001",
                "stage": "proposal",
                "category": "approval_policy",
                "subject": "Full-run pre-authorization",
                "options_considered": [
                    {
                        "option_id": "gate_each",
                        "label": "Stop at every gate",
                        "score": 0.3,
                        "reason": "default protocol",
                    },
                    {
                        "option_id": "preauth",
                        "label": "Run straight through",
                        "score": 0.9,
                        "reason": "user pre-authorized the full run",
                    },
                    {
                        "option_id": "continue_only",
                        "label": "Generic continue",
                        "score": 0.1,
                        "reason": "a generic continue is not full pre-authorization",
                    },
                ],
                "selected": selected,
                "reason": (
                    "Issue text explicitly pre-authorized the full run"
                    if selected == "preauth"
                    else "Only a generic continue was recorded"
                ),
                "user_visible": True,
                "user_approved": selected == "preauth",
            }
        ],
    }


def expect_error(fn, needle: str) -> str:
    try:
        fn()
    except Exception as exc:  # native writer raises CheckpointValidationError
        message = str(exc)
        if needle not in message:
            raise AssertionError(f"expected {needle!r} in {message!r}") from exc
        return message
    raise AssertionError(f"expected failure containing {needle!r}")


def redact_text(value: str, roots: list[Path]) -> str:
    redacted = value
    for root in roots:
        redacted = redacted.replace(str(root), f"<{root.name}>")
    home = str(Path.home())
    redacted = redacted.replace(home, "<home>")
    for marker in SECRET_MARKERS:
        if marker in redacted:
            redacted = redacted.replace(marker, "[redacted]")
    return redacted


def main() -> int:
    om_dir = Path(os.environ.get("OPENMONTAGE_DIR", "")).expanduser()
    projects_dir = Path(os.environ.get("OPENMONTAGE_PROJECTS_DIR", "")).expanduser()
    evidence_path = Path(os.environ.get("P0_EVIDENCE_PATH", "p0-0-roundtrip.json"))
    run_id = os.environ.get("P0_RUN_ID") or datetime.now(timezone.utc).strftime("p0-0-%Y%m%dT%H%M%SZ")

    if not om_dir.is_dir():
        fail("OPENMONTAGE_DIR is missing or not a directory")
    if not projects_dir:
        fail("OPENMONTAGE_PROJECTS_DIR is unset")
    projects_dir.mkdir(parents=True, exist_ok=True)

    sys.path.insert(0, str(om_dir))
    head = run(["git", "-C", str(om_dir), "rev-parse", "HEAD"]).stdout.strip()
    if head != PINNED_SHA:
        fail(f"OpenMontage HEAD is {head}, expected {PINNED_SHA}")

    from lib.checkpoint import (  # noqa: E402
        CheckpointValidationError,
        get_next_stage,
        init_project,
        read_checkpoint,
        write_checkpoint,
    )
    from schemas.artifacts import validate_artifact  # noqa: E402
    from tools.publishers.export_bundle import ExportBundle  # noqa: E402

    checks: list[dict[str, Any]] = []

    def record(name: str, ok: bool, detail: Any) -> None:
        checks.append({"name": name, "ok": ok, "detail": detail})
        if not ok:
            fail(f"check failed: {name}", {"checks": checks, "detail": detail})

    brief = research_brief()
    validate_artifact("research_brief", brief)
    record("research_brief_schema", True, "native schema accepted research_brief")

    pending_packet = proposal_packet("pending")
    approved_packet = proposal_packet("approved")
    validate_artifact("proposal_packet", pending_packet)
    validate_artifact("proposal_packet", approved_packet)
    record("proposal_packet_schema", True, "native schema accepted proposal_packet")

    # Unauthorized / skipped-research project: proposal must not advance.
    skipped_id = f"{run_id}-skip-research"
    init_project(skipped_id, title="P0-0 skip research", pipeline_type=PIPELINE, pipeline_dir=projects_dir)
    skip_error = expect_error(
        lambda: write_checkpoint(
            projects_dir,
            skipped_id,
            "proposal",
            "awaiting_human",
            {"proposal_packet": pending_packet},
            pipeline_type=PIPELINE,
        ),
        "PREREQUISITE VIOLATION",
    )
    record("proposal_requires_research", True, skip_error)

    # Generic continue is not full pre-authorization: gate still holds.
    generic_id = f"{run_id}-generic-continue"
    init_project(generic_id, title="P0-0 generic continue", pipeline_type=PIPELINE, pipeline_dir=projects_dir)
    write_checkpoint(
        projects_dir,
        generic_id,
        "research",
        "completed",
        {"research_brief": brief},
        pipeline_type=PIPELINE,
    )
    generic_log = approval_policy_log(generic_id, "continue_only")
    validate_artifact("decision_log", generic_log)
    write_checkpoint(
        projects_dir,
        generic_id,
        "proposal",
        "awaiting_human",
        {"proposal_packet": pending_packet, "decision_log": generic_log},
        pipeline_type=PIPELINE,
    )
    generic_gate = expect_error(
        lambda: write_checkpoint(
            projects_dir,
            generic_id,
            "proposal",
            "completed",
            {"proposal_packet": pending_packet, "decision_log": generic_log},
            pipeline_type=PIPELINE,
            human_approved=False,
        ),
        "GATE VIOLATION",
    )
    record("generic_continue_does_not_complete_gate", True, generic_gate)
    generic_next = get_next_stage(projects_dir, generic_id, PIPELINE)
    record("generic_continue_resume_stays_on_proposal", generic_next == "proposal", generic_next)

    # Pre-authorized project: record approval_policy, gate, approve, resume.
    project_id = f"{run_id}-preauth"
    project_dir = init_project(
        project_id,
        title="P0-0 native preflight",
        pipeline_type=PIPELINE,
        pipeline_dir=projects_dir,
        style_playbook="clean-professional",
    )
    record("init_project", project_dir.is_dir() and (project_dir / "project.json").is_file(), str(project_dir.name))

    research_path = write_checkpoint(
        projects_dir,
        project_id,
        "research",
        "completed",
        {"research_brief": brief},
        pipeline_type=PIPELINE,
        style_playbook="clean-professional",
    )
    research_cp = read_checkpoint(projects_dir, project_id, "research")
    record(
        "research_completed",
        bool(research_cp and research_cp.get("status") == "completed"),
        research_path.name,
    )
    record("resume_after_research", get_next_stage(projects_dir, project_id, PIPELINE) == "proposal", "proposal")

    preauth_log = approval_policy_log(project_id, "preauth")
    validate_artifact("decision_log", preauth_log)
    record("approval_policy_schema", True, "native schema accepted category approval_policy")

    awaiting_path = write_checkpoint(
        projects_dir,
        project_id,
        "proposal",
        "awaiting_human",
        {"proposal_packet": pending_packet, "decision_log": preauth_log},
        pipeline_type=PIPELINE,
        style_playbook="clean-professional",
    )
    awaiting_cp = read_checkpoint(projects_dir, project_id, "proposal")
    record(
        "proposal_awaiting_human",
        bool(awaiting_cp and awaiting_cp.get("status") == "awaiting_human"),
        awaiting_path.name,
    )

    # approval_policy alone does not satisfy GI-4.
    policy_gate = expect_error(
        lambda: write_checkpoint(
            projects_dir,
            project_id,
            "proposal",
            "completed",
            {"proposal_packet": approved_packet, "decision_log": preauth_log},
            pipeline_type=PIPELINE,
            style_playbook="clean-professional",
            human_approved=False,
        ),
        "GATE VIOLATION",
    )
    record("approval_policy_does_not_bypass_human_approved", True, policy_gate)

    completed_path = write_checkpoint(
        projects_dir,
        project_id,
        "proposal",
        "completed",
        {"proposal_packet": approved_packet, "decision_log": preauth_log},
        pipeline_type=PIPELINE,
        style_playbook="clean-professional",
        human_approved=True,
    )
    completed_cp = read_checkpoint(projects_dir, project_id, "proposal")
    record(
        "proposal_completed_with_human_approved",
        bool(
            completed_cp
            and completed_cp.get("status") == "completed"
            and completed_cp.get("human_approved") is True
        ),
        completed_path.name,
    )

    decision_log_path = project_dir / "decision_log.json"
    merged = json.loads(decision_log_path.read_text(encoding="utf-8"))
    validate_artifact("decision_log", merged)
    categories = [item.get("category") for item in merged.get("decisions", [])]
    record("decision_log_receipt", "approval_policy" in categories, categories)

    history_dir = project_dir / "history"
    history_files = sorted(p.name for p in history_dir.glob("checkpoint_proposal_*.json")) if history_dir.is_dir() else []
    record("proposal_history_receipt", len(history_files) >= 1, history_files)

    next_stage = get_next_stage(projects_dir, project_id, PIPELINE)
    record("resume_after_proposal", next_stage == "script", next_stage)

    # Native writer does not inspect decision_log when accepting human_approved=True.
    unbound_id = f"{run_id}-human-approved-without-policy"
    init_project(unbound_id, title="P0-0 unbound approval", pipeline_type=PIPELINE, pipeline_dir=projects_dir)
    write_checkpoint(
        projects_dir,
        unbound_id,
        "research",
        "completed",
        {"research_brief": brief},
        pipeline_type=PIPELINE,
    )
    write_checkpoint(
        projects_dir,
        unbound_id,
        "proposal",
        "awaiting_human",
        {"proposal_packet": pending_packet},
        pipeline_type=PIPELINE,
    )
    unbound_path = write_checkpoint(
        projects_dir,
        unbound_id,
        "proposal",
        "completed",
        {"proposal_packet": approved_packet},
        pipeline_type=PIPELINE,
        human_approved=True,
    )
    record(
        "human_approved_flag_is_sufficient_for_writer",
        unbound_path.is_file(),
        "write_checkpoint accepted human_approved=True without an approval_policy entry",
    )

    # Local dummy render + in-repo export. No paid providers.
    renders = project_dir / "renders"
    renders.mkdir(parents=True, exist_ok=True)
    video_path = renders / "output.mp4"
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        fail("ffmpeg is required to create a local dummy render for export_bundle")
    ffmpeg_run = run(
        [
            ffmpeg,
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=320x240:d=1",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=44100:cl=mono",
            "-shortest",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(video_path),
        ],
        check=False,
    )
    if ffmpeg_run.returncode != 0 or not video_path.is_file():
        fail("ffmpeg dummy render failed", {"stderr": ffmpeg_run.stderr[-500:]})
    record("dummy_render", True, {"bytes": video_path.stat().st_size, "sha256": sha256_file(video_path)})

    export_dir = project_dir / "exports" / run_id
    exporter = ExportBundle()
    export_result = exporter.execute(
        {
            "video_path": str(video_path),
            "title": "P0-0 native preflight",
            "project_name": project_id,
            "export_dir": str(export_dir),
            "description": "Local P0-0 export; no upload.",
            "platform": "local",
            "visibility": "private",
        }
    )
    if not export_result.success:
        fail(f"export_bundle failed: {export_result.error}")
    publish_log = export_result.data["publish_log"]
    validate_artifact("publish_log", publish_log)
    export_path = Path(export_result.data["export_path"]).resolve()
    in_repo = project_dir.resolve() in export_path.parents or export_path == project_dir.resolve()
    record(
        "export_bundle_in_repo",
        in_repo and export_path.is_dir() and (export_path / "video" / "output.mp4").is_file(),
        {
            "export_path": str(export_path.relative_to(project_dir.resolve())),
            "files_written": [Path(p).name for p in export_result.data.get("files_written", [])],
            "status": publish_log["entries"][0]["status"],
        },
    )

    # Native export_bundle writes wherever export_dir points; record the boundary.
    outside = projects_dir / f"{run_id}-outside-export"
    outside_result = exporter.execute(
        {
            "video_path": str(video_path),
            "title": "P0-0 outside export probe",
            "export_dir": str(outside),
        }
    )
    record(
        "native_export_bundle_does_not_enforce_repo_boundary",
        bool(outside_result.success and outside.exists()),
        "VideoFlow must reject export_dir outside the project; native tool does not",
    )
    if outside.exists():
        shutil.rmtree(outside)

    # Local Git LFS in the scratch project only.
    git_lfs = shutil.which("git-lfs") or shutil.which("git-lfs")
    lfs_version = run(["git", "lfs", "version"], check=False)
    if lfs_version.returncode != 0:
        fail("git lfs is not available on PATH for the scratch project")
    run(["git", "init"], cwd=project_dir)
    run(["git", "lfs", "install", "--local"], cwd=project_dir)
    (project_dir / ".gitattributes").write_text("*.mp4 filter=lfs diff=lfs merge=lfs -text\n", encoding="utf-8")
    run(["git", "add", ".gitattributes", "exports"], cwd=project_dir)
    pointer = run(["git", "lfs", "ls-files"], cwd=project_dir, check=False)
    staged = run(["git", "show", ":exports/" + run_id + "/video/output.mp4"], cwd=project_dir, check=False)
    pointer_ok = "version https://git-lfs.github.com/spec/v1" in (staged.stdout or "")
    record(
        "local_git_lfs_pointer",
        lfs_version.returncode == 0 and pointer_ok,
        {
            "lfs_version": lfs_version.stdout.strip(),
            "ls_files": pointer.stdout.strip(),
            "staged_is_pointer": pointer_ok,
        },
    )

    # Confirm we did not need paid provider packages.
    paid_imports = []
    for name in ("openai", "google.genai", "google.auth"):
        try:
            __import__(name)
            paid_imports.append(name)
        except Exception:
            pass
    record("no_paid_provider_calls", True, {"imported_paid_modules": paid_imports, "note": "preflight did not invoke providers"})

    roots = [om_dir, projects_dir, Path.cwd()]
    evidence = {
        "ok": True,
        "run_id": run_id,
        "pinned_openmontage": PINNED_SHA,
        "pipeline": PIPELINE,
        "project_id": project_id,
        "paid_services_called": False,
        "checks": [
            {
                "name": item["name"],
                "ok": item["ok"],
                "detail": json.loads(redact_text(json.dumps(item["detail"], ensure_ascii=False), roots)),
            }
            for item in checks
        ],
        "preauth": {
            "schema_accepts_approval_policy": True,
            "writer_requires_human_approved_on_gated_completed": True,
            "approval_policy_does_not_bypass_gate": True,
            "generic_continue_does_not_complete_gate": True,
            "protocol_allows_recorded_full_run_preauth": True,
            "writer_does_not_bind_human_approved_to_approval_policy": True,
            "one_sentence_unattended_run": "blocked_until_agent_sets_human_approved_from_recorded_preauth",
        },
    }
    evidence_path.parent.mkdir(parents=True, exist_ok=True)
    evidence_path.write_text(json.dumps(evidence, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({"ok": True, "evidence": str(evidence_path), "checks": len(checks)}, indent=2))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as exc:
        fail(f"{type(exc).__name__}: {exc}")
