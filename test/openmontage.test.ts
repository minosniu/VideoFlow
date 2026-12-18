import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createReservationAttempt,
  loadCostLedger,
  markAttemptReconciliationRequired,
  saveBudgetPolicy,
  saveCostLedger,
} from '../src/budget.js';
import { runCli } from '../src/cli.js';
import { parseConfig } from '../src/config.js';
import { createEngine } from '../src/engine.js';
import {
  ConcurrentRunError,
  EXIT_CODE,
  OpenMontagePreflightError,
  PriceUnknownError,
  ReconciliationRequiredError,
} from '../src/errors.js';
import { startGuiServer } from '../src/gui/server.js';
import {
  buildOpenMontageEnv,
  importOpenMontagePipeline,
  resolveOpenMontageDir,
  runOpenMontagePreflight,
} from '../src/openmontage.js';
import { buildStagePrompt } from '../src/runner.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, 'workflows'), { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'VF Test'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'vf@test.local'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function commitAll(repoDir: string, message: string): void {
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir, stdio: 'ignore' });
}

function createFakeOpenMontage(
  rootDir: string,
  opts?: {
    oldCheckpoint?: boolean;
    noJsonschema?: boolean;
    noRemotion?: boolean;
    missingStage?: string;
    duplicateStage?: boolean;
  },
): string {
  const omDir = path.join(rootDir, 'OpenMontage');
  for (const rel of [
    'pipeline_defs',
    'skills/pipelines/explainer',
    'tools',
    'schemas/artifacts',
    'lib',
    '.venv/bin',
  ]) {
    fs.mkdirSync(path.join(omDir, rel), { recursive: true });
  }
  if (!opts?.noRemotion) {
    fs.mkdirSync(path.join(omDir, 'remotion-composer'), { recursive: true });
  }

  // Create a local .venv/bin/python wrapper that exposes a strict offline jsonschema validator
  const siteDir = path.join(omDir, '.venv', 'site');
  fs.mkdirSync(siteDir, { recursive: true });
  if (!opts?.noJsonschema) {
    const jsonschemaStub = [
      'class ValidationError(Exception): pass',
      'def _check(inst, schema, path=""):',
      '    if "const" in schema and inst != schema["const"]:',
      '        raise ValidationError(f"{path}: expected const {schema[\'const\']!r}, got {inst!r}")',
      '    if "enum" in schema and inst not in schema["enum"]:',
      '        raise ValidationError(f"{path}: {inst!r} not in {schema[\'enum\']!r}")',
      '    t = schema.get("type")',
      '    if t == "object":',
      '        if not isinstance(inst, dict): raise ValidationError(f"{path}: expected object")',
      '        for k in schema.get("required", []):',
      '            if k not in inst: raise ValidationError(f"{path}: missing required {k!r}")',
      '        props = schema.get("properties", {})',
      '        if schema.get("additionalProperties") is False:',
      '            extra = [k for k in inst if k not in props]',
      '            if extra: raise ValidationError(f"{path}: Additional properties are not allowed ({extra})")',
      '        for k, v in inst.items():',
      '            if k in props: _check(v, props[k], f"{path}.{k}")',
      '    elif t == "array":',
      '        if not isinstance(inst, list): raise ValidationError(f"{path}: expected array")',
      '        if "minItems" in schema and len(inst) < schema["minItems"]:',
      '            raise ValidationError(f"{path}: minItems {schema[\'minItems\']}")',
      '        if "items" in schema:',
      '            for i, it in enumerate(inst): _check(it, schema["items"], f"{path}[{i}]")',
      '    elif t == "string" and not isinstance(inst, str): raise ValidationError(f"{path}: expected string")',
      '    elif t == "number" and (not isinstance(inst, (int, float)) or isinstance(inst, bool)): raise ValidationError(f"{path}: expected number")',
      '    elif t == "boolean" and not isinstance(inst, bool): raise ValidationError(f"{path}: expected boolean")',
      'def validate(instance, schema):',
      '    _check(instance, schema, "$")',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(siteDir, 'jsonschema.py'), jsonschemaStub, 'utf8');
  }
  const pyWrapper = [
    '#!/bin/sh',
    `export PYTHONPATH="${siteDir}${path.delimiter}$PYTHONPATH"`,
    'exec python3 "$@"',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(omDir, '.venv/bin/python'), pyWrapper, { mode: 0o755 });

  fs.writeFileSync(path.join(omDir, 'AGENT_GUIDE.md'), '# Agent Guide\n', 'utf8');

  const stages = [
    {
      name: 'research',
      skill: 'pipelines/explainer/research-director',
      human_approval_default: false,
      produces: ['research_brief'],
      tools_available: [],
      review_focus: ['Data points are specific and sourced'],
      success_criteria: ['Schema-valid research_brief'],
    },
    {
      name: 'proposal',
      skill: 'pipelines/explainer/proposal-director',
      required_artifacts_in: ['research_brief'],
      human_approval_default: true,
      produces: ['proposal_packet', 'decision_log'],
      tools_available: [],
      review_focus: ['Concept options are genuinely different'],
      success_criteria: ['approval.status is approved or approved_with_changes'],
    },
    {
      name: 'script',
      skill: 'pipelines/explainer/script-director',
      required_artifacts_in: ['proposal_packet'],
      optional_artifacts_in: ['research_brief'],
      human_approval_default: true,
      produces: ['script'],
      tools_available: [],
      review_focus: ['Narrative arc complete'],
    },
    {
      name: 'scene_plan',
      skill: 'pipelines/explainer/scene-director',
      required_artifacts_in: ['script'],
      human_approval_default: true,
      produces: ['scene_plan'],
      tools_available: [],
      review_focus: ['Visual variety'],
    },
    {
      name: 'assets',
      skill: 'pipelines/explainer/asset-director',
      required_artifacts_in: ['scene_plan', 'script'],
      human_approval_default: true,
      produces: ['asset_manifest'],
      required_tools: ['tts_selector', 'image_selector'],
      optional_tools: ['music_gen'],
      tools_available: ['tts_selector', 'image_selector'],
      review_focus: ['All asset files exist on disk'],
    },
    {
      name: 'edit',
      skill: 'pipelines/explainer/edit-director',
      required_artifacts_in: ['scene_plan', 'asset_manifest'],
      human_approval_default: false,
      produces: ['edit_decisions'],
      tools_available: [],
      review_focus: ['No timeline gaps'],
    },
    {
      name: 'compose',
      skill: 'pipelines/explainer/compose-director',
      required_artifacts_in: ['edit_decisions', 'asset_manifest'],
      human_approval_default: false,
      produces: ['render_report', 'final_review'],
      required_tools: ['video_compose', 'audio_mixer'],
      tools_available: ['video_compose', 'audio_mixer'],
      review_focus: ['Output video exists and is playable'],
    },
    {
      name: 'publish',
      skill: 'pipelines/explainer/publish-director',
      required_artifacts_in: ['render_report', 'final_review'],
      human_approval_default: true,
      produces: ['publish_log'],
      tools_available: ['export_bundle'],
      review_focus: ['Local export verified'],
    },
  ].filter((s) => s.name !== opts?.missingStage);

  if (opts?.duplicateStage && stages.length > 0) {
    stages.push(stages[0]!);
  }

  const yamlLines = [
    'name: animated-explainer',
    'version: "2.0"',
    'description: Animated explainer pipeline v2.0',
    'stages:',
  ];
  for (const s of stages) {
    yamlLines.push(`  - name: ${s.name}`);
    yamlLines.push(`    skill: ${s.skill}`);
    yamlLines.push(`    human_approval_default: ${s.human_approval_default}`);
    yamlLines.push(`    produces: [${s.produces.join(', ')}]`);
    yamlLines.push(`    tools_available: [${s.tools_available.join(', ')}]`);
    if (s.required_tools) yamlLines.push(`    required_tools: [${s.required_tools.join(', ')}]`);
    if (s.optional_tools) yamlLines.push(`    optional_tools: [${s.optional_tools.join(', ')}]`);
    if (s.required_artifacts_in) yamlLines.push(`    required_artifacts_in: [${s.required_artifacts_in.join(', ')}]`);
    if (s.optional_artifacts_in) yamlLines.push(`    optional_artifacts_in: [${s.optional_artifacts_in.join(', ')}]`);
    if (s.review_focus) yamlLines.push(`    review_focus: [${s.review_focus.map((r) => JSON.stringify(r)).join(', ')}]`);
    if (s.success_criteria) yamlLines.push(`    success_criteria: [${s.success_criteria.map((r) => JSON.stringify(r)).join(', ')}]`);
    fs.writeFileSync(path.join(omDir, `skills/${s.skill}.md`), `# Skill ${s.name}\n`, 'utf8');
  }
  fs.writeFileSync(path.join(omDir, 'pipeline_defs/animated-explainer.yaml'), `${yamlLines.join('\n')}\n`, 'utf8');

  // Write real f8caaff-faithful schemas (with additionalProperties: false!)
  const schemas: Record<string, unknown> = {
    research_brief: { type: 'object', required: ['version', 'topic'], properties: { version: { type: 'string', const: '1.0' }, topic: { type: 'string' } }, additionalProperties: false },
    proposal_packet: {
      type: 'object',
      required: ['version', 'production_plan', 'cost_estimate', 'approval'],
      properties: {
        version: { type: 'string', const: '1.0' },
        production_plan: { type: 'object', required: ['render_runtime'], properties: { render_runtime: { type: 'string', enum: ['remotion', 'hyperframes', 'ffmpeg'] } }, additionalProperties: false },
        cost_estimate: { type: 'object', required: ['total_estimated_usd'], properties: { total_estimated_usd: { type: 'number' } }, additionalProperties: false },
        approval: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: ['pending', 'approved', 'approved_with_changes', 'rejected'] },
            user_notes: { type: 'string' },
            approved_budget_usd: { type: 'number' },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    decision_log: {
      type: 'object',
      required: ['version', 'project_id', 'decisions'],
      properties: {
        version: { type: 'string', const: '1.0' },
        project_id: { type: 'string' },
        decisions: {
          type: 'array',
          items: {
            type: 'object',
            required: ['decision_id', 'stage', 'category', 'subject', 'options_considered', 'selected', 'reason'],
            properties: {
              decision_id: { type: 'string' },
              stage: { type: 'string' },
              category: { type: 'string', enum: opts?.oldCheckpoint ? ['concept_selection'] : ['concept_selection', 'approval_policy'] },
              subject: { type: 'string' },
              options_considered: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  required: ['option_id', 'label', 'score', 'reason'],
                  properties: { option_id: { type: 'string' }, label: { type: 'string' }, score: { type: 'number' }, reason: { type: 'string' } },
                  additionalProperties: false,
                },
              },
              selected: { type: 'string' },
              reason: { type: 'string' },
              user_visible: { type: 'boolean' },
              user_approved: { type: 'boolean' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    script: { type: 'object', required: ['version', 'lines'], properties: { version: { type: 'string', const: '1.0' }, lines: { type: 'array' } }, additionalProperties: false },
    scene_plan: { type: 'object', required: ['version', 'scenes'], properties: { version: { type: 'string', const: '1.0' }, scenes: { type: 'array' } }, additionalProperties: false },
    asset_manifest: { type: 'object', required: ['version', 'items'], properties: { version: { type: 'string', const: '1.0' }, items: { type: 'array' } }, additionalProperties: false },
    edit_decisions: { type: 'object', required: ['version', 'cuts'], properties: { version: { type: 'string', const: '1.0' }, cuts: { type: 'array' }, render_runtime: { type: 'string' } }, additionalProperties: false },
    render_report: {
      type: 'object',
      required: ['version', 'outputs'],
      properties: {
        version: { type: 'string', const: '1.0' },
        outputs: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['path', 'format', 'resolution', 'duration_seconds'],
            properties: { path: { type: 'string' }, format: { type: 'string' }, resolution: { type: 'string' }, duration_seconds: { type: 'number' } },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    final_review: {
      type: 'object',
      required: ['version', 'output_path', 'status', 'checks'],
      properties: {
        version: { type: 'string', const: '1.0' },
        output_path: { type: 'string' },
        status: { type: 'string', enum: ['pass', 'revise', 'fail'] },
        checks: { type: 'object' },
      },
      additionalProperties: false,
    },
    publish_log: {
      type: 'object',
      required: ['version', 'entries'],
      properties: {
        version: { type: 'string', const: '1.0' },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            required: ['platform', 'status', 'timestamp'],
            properties: {
              platform: { type: 'string' },
              status: { type: 'string', enum: ['published', 'exported', 'failed', 'draft', 'pending_review'] },
              export_path: { type: 'string' },
              timestamp: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  };
  for (const [k, v] of Object.entries(schemas)) {
    fs.writeFileSync(path.join(omDir, `schemas/artifacts/${k}.schema.json`), JSON.stringify(v, null, 2), 'utf8');
  }

  // Real f8caaff-faithful lib/checkpoint.py signature & prerequisite enforcement!
  const checkpointPy = opts?.oldCheckpoint
    ? 'def write_checkpoint(pipeline_dir, project_id, stage, status):\n    pass\n'
    : [
        'import json',
        'from pathlib import Path',
        'STAGES = ["research", "proposal", "script", "scene_plan", "assets", "edit", "compose", "publish"]',
        'GATED = {"proposal", "script", "scene_plan", "assets", "publish"}',
        'def _enforce_stage_prerequisites(pipeline_dir: Path, project_id: str, pipeline_type: str, stage: str, status: str):',
        '    if status not in {"awaiting_human", "completed"}: return',
        '    for pred in STAGES[:STAGES.index(stage)]:',
        '        p = pipeline_dir / project_id / f"checkpoint_{pred}.json"',
        '        if not p.exists(): raise RuntimeError(f"PREREQUISITE VIOLATION: missing {pred}")',
        '        cp = json.loads(p.read_text(encoding="utf-8"))',
        '        if cp.get("status") != "completed": raise RuntimeError(f"PREREQUISITE VIOLATION: {pred} not completed")',
        '        if pred in GATED and not cp.get("human_approved"): raise RuntimeError(f"PREREQUISITE VIOLATION: {pred} not human_approved")',
        'def write_checkpoint(pipeline_dir: Path, project_id: str, stage: str, status: str, artifacts: dict, *, pipeline_type=None, human_approved: bool = False, review=None, metadata=None):',
        '    if not isinstance(pipeline_dir, Path): raise TypeError("pipeline_dir must be pathlib.Path")',
        '    if stage in GATED and status == "completed" and not human_approved: raise RuntimeError("GATE VIOLATION")',
        '    _enforce_stage_prerequisites(pipeline_dir, project_id, pipeline_type, stage, status)',
        '    out = pipeline_dir / project_id / f"checkpoint_{stage}.json"',
        '    doc = {"version": "1.0", "project_id": project_id, "pipeline_type": pipeline_type, "stage": stage, "status": status, "human_approved": human_approved, "artifacts": artifacts, "review": review, "metadata": metadata}',
        '    out.write_text(json.dumps(doc, indent=2), encoding="utf-8")',
        '    return out',
        '',
      ].join('\n');
  fs.writeFileSync(path.join(omDir, 'lib/checkpoint.py'), checkpointPy, 'utf8');
  fs.writeFileSync(path.join(omDir, 'lib/__init__.py'), '', 'utf8');
  return omDir;
}

function createMp4(filePath: string, opts?: { noAudio?: boolean }): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const args = opts?.noAudio
    ? ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', filePath]
    : ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', filePath];
  const res = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed: ${res.stderr}`);
  }
}

function createMockAgentScript(dir: string, validMp4: string, noAudioMp4: string): string {
  const scriptPath = path.join(dir, 'mock-om-agent.mjs');
  const code = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const prompt = process.argv[2] ?? '';
const projectDir = process.env.VIDEOFLOW_PROJECT_DIR || process.cwd();
fs.appendFileSync(path.join(projectDir, '.mock-calls.log'), 'call\\n', 'utf8');

const match = /OpenMontage Stage:\\s*([a-z0-9-]+)/.exec(prompt);
const stage = match ? match[1] : 'unknown';
const mode = process.env.MOCK_OM_MODE || 'ok';

if (mode === 'sleep') {
  await new Promise((r) => setTimeout(r, 800));
}
if (mode === 'fail_once') {
  const flag = path.join(projectDir, '.failed-once');
  if (!fs.existsSync(flag)) {
    fs.writeFileSync(flag, '1');
    process.exit(2);
  }
}

fs.mkdirSync(path.join(projectDir, 'artifacts'), { recursive: true });
const writeCp = (nativeStage, status, review = { status: 'pass', passed: true }) => {
  fs.writeFileSync(
    path.join(projectDir, \`checkpoint_\${nativeStage}.json\`),
    JSON.stringify({
      version: '1.0',
      project_id: path.basename(projectDir),
      pipeline_type: 'animated-explainer',
      stage: nativeStage,
      status,
      human_approved: false,
      review,
    }, null, 2),
  );
};

if (stage === 'research') {
  if (mode === 'bad_schema') {
    fs.writeFileSync(path.join(projectDir, 'artifacts/research_brief.json'), JSON.stringify({ wrong: true }));
  } else {
    fs.writeFileSync(path.join(projectDir, 'artifacts/research_brief.json'), JSON.stringify({ version: '1.0', topic: 'Rainbows' }));
  }
} else if (stage === 'proposal') {
  const runtime = mode === 'remotion_runtime' ? 'remotion' : 'ffmpeg';
  const totalEst = mode === 'require_spend' ? 0.52 : mode === 'agent_prefill_budget' ? 9 : 0;
  const packet = {
    version: '1.0',
    production_plan: { render_runtime: runtime },
    cost_estimate: { total_estimated_usd: totalEst },
    approval: {
      status: mode === 'reject_proposal' ? 'rejected' : 'pending',
      ...(mode === 'agent_prefill_budget' ? { approved_budget_usd: 9 } : {}),
    },
  };
  fs.writeFileSync(path.join(projectDir, 'artifacts/proposal_packet.json'), JSON.stringify(packet, null, 2));
  fs.writeFileSync(path.join(projectDir, 'decision_log.json'), JSON.stringify({ version: '1.0', project_id: path.basename(projectDir), decisions: [] }, null, 2));
  if (mode !== 'missing_proposal_cp') {
    writeCp('proposal', 'awaiting_human');
  }
} else if (stage === 'script') {
  fs.writeFileSync(path.join(projectDir, 'artifacts/script.json'), JSON.stringify({ version: '1.0', lines: ['Hello'] }));
  if (mode !== 'missing_review_cp') writeCp('script', 'awaiting_human');
} else if (stage === 'scene-plan') {
  fs.writeFileSync(path.join(projectDir, 'artifacts/scene_plan.json'), JSON.stringify({ version: '1.0', scenes: [] }));
  writeCp('scene_plan', 'awaiting_human');
} else if (stage === 'assets') {
  fs.writeFileSync(path.join(projectDir, 'artifacts/asset_manifest.json'), JSON.stringify({ version: '1.0', items: [] }));
  writeCp('assets', 'awaiting_human');
} else if (stage === 'edit') {
  fs.writeFileSync(path.join(projectDir, 'artifacts/edit_decisions.json'), JSON.stringify({ version: '1.0', cuts: [] }));
  writeCp('edit', 'completed');
} else if (stage === 'compose') {
  fs.mkdirSync(path.join(projectDir, 'renders'), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, 'artifacts/render_report.json'),
    JSON.stringify({ version: '1.0', outputs: [{ path: 'renders/output.mp4', format: 'mp4', resolution: '320x240', duration_seconds: 1 }] }),
  );
  fs.writeFileSync(
    path.join(projectDir, 'artifacts/final_review.json'),
    JSON.stringify({
      version: '1.0',
      output_path: 'renders/output.mp4',
      status: mode === 'failed_review' ? 'fail' : 'pass',
      checks: {},
    }),
  );
  if (mode === 'no_audio') {
    fs.copyFileSync(${JSON.stringify(noAudioMp4)}, path.join(projectDir, 'renders/output.mp4'));
  } else if (mode === 'zero_duration') {
    fs.writeFileSync(path.join(projectDir, 'renders/output.mp4'), Buffer.alloc(0));
  } else if (mode !== 'stale_mp4') {
    fs.copyFileSync(${JSON.stringify(validMp4)}, path.join(projectDir, 'renders/output.mp4'));
  }
} else if (stage === 'publish') {
  const exportDir = path.join(projectDir, 'exports/local-bundle');
  if (mode !== 'missing_export') {
    fs.mkdirSync(exportDir, { recursive: true });
    fs.copyFileSync(path.join(projectDir, 'renders/output.mp4'), path.join(exportDir, 'output.mp4'));
  }
  fs.writeFileSync(
    path.join(projectDir, 'artifacts/publish_log.json'),
    JSON.stringify({
      version: '1.0',
      entries: [{ platform: 'local', status: 'exported', export_path: 'exports/local-bundle', timestamp: new Date().toISOString() }],
    }),
  );
  writeCp('publish', 'awaiting_human');
}
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return scriptPath;
}

describe('OpenMontage v0.4.0 integration (f8caaff-faithful)', () => {
  it('resolves OPENMONTAGE_DIR, requires jsonschema and f8caaff checkpoint signature (exit 26)', () => {
    const tmp = makeTempDir('vf-om-cfg-');
    const omDir = createFakeOpenMontage(tmp);
    const cfg = parseConfig({
      defaultAgent: 'mock',
      openmontage: { dir: '/nonexistent/path' },
      agents: { mock: { cmd: process.execPath, args: ['{{prompt}}'] } },
    });

    assert.equal(resolveOpenMontageDir(cfg, { OPENMONTAGE_DIR: omDir }), omDir);
    assert.throws(
      () => resolveOpenMontageDir({ defaultAgent: 'mock', agents: cfg.agents }, {}),
      (err: unknown) => err instanceof OpenMontagePreflightError && err.exitCode === EXIT_CODE.OPENMONTAGE_PREFLIGHT,
    );

    const oldOm = createFakeOpenMontage(makeTempDir('vf-om-old-'), { oldCheckpoint: true });
    assert.throws(
      () => runOpenMontagePreflight({ config: cfg, env: { ...process.env, OPENMONTAGE_DIR: oldOm } }),
      (err: unknown) => err instanceof OpenMontagePreflightError && err.exitCode === 26,
    );

    const noJsOm = createFakeOpenMontage(makeTempDir('vf-om-nojs-'), { noJsonschema: true });
    assert.throws(
      () => runOpenMontagePreflight({ config: cfg, env: { ...process.env, OPENMONTAGE_DIR: noJsOm } }),
      (err: unknown) => err instanceof OpenMontagePreflightError && err.exitCode === 26,
    );

    const ok = runOpenMontagePreflight({ config: cfg, env: { ...process.env, OPENMONTAGE_DIR: omDir } });
    assert.equal(ok.openmontageDir, omDir);
    assert.ok(ok.deferredChecks.some((c) => c.includes('remotion-composer')));

    const childEnv = buildOpenMontageEnv(omDir, tmp, { PATH: '/usr/bin' });
    assert.equal(childEnv.OPENMONTAGE_DIR, omDir);
    assert.equal(childEnv.VIDEOFLOW_PROJECT_DIR, tmp);
    assert.notEqual(process.env.OPENMONTAGE_DIR, omDir);
  });

  it('imports animated-explainer v2.0 with review_focus/inputs/tools and rejects invalid/missing/duplicate/symlink', () => {
    const tmp = makeTempDir('vf-om-import-');
    const omDir = createFakeOpenMontage(tmp);
    const repoDir = path.join(tmp, 'repo');
    initGitRepo(repoDir);

    assert.throws(
      () => importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer', outWorkflowId: 'animated-explainer' }),
      /reserved/,
    );
    assert.throws(
      () => importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer', outWorkflowId: 'animated-explainer-local' }),
      /reserved/,
    );

    const res = importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer' });
    assert.equal(res.workflowId, 'om-animated-explainer');
    assert.deepEqual(
      res.spec.stages.map((s) => s.id),
      ['research', 'proposal', 'script', 'scene-plan', 'assets', 'edit', 'compose', 'publish'],
    );
    const assetsStage = res.spec.stages.find((s) => s.id === 'assets')!;
    assert.ok(assetsStage.instructions.includes('Required input artifacts: scene_plan, script'));
    assert.ok(assetsStage.instructions.includes('Required tools: tts_selector, image_selector'));
    assert.ok(assetsStage.instructions.includes('Review focus: All asset files exist on disk'));

    // Reject overwrite of custom --out
    const customRes = importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer', outWorkflowId: 'om-custom' });
    assert.equal(customRes.workflowId, 'om-custom');
    assert.throws(
      () => importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer', outWorkflowId: 'om-custom' }),
      /already exists/,
    );

    // Reject missing stage & duplicate stage
    const missingOm = createFakeOpenMontage(makeTempDir('vf-om-miss-'), { missingStage: 'edit' });
    assert.throws(
      () => importOpenMontagePipeline({ openmontageDir: missingOm, repoDir, pipelineName: 'animated-explainer', outWorkflowId: 'om-miss' }),
      /Missing required stage/,
    );
    const dupOm = createFakeOpenMontage(makeTempDir('vf-om-dup-'), { duplicateStage: true });
    assert.throws(
      () => importOpenMontagePipeline({ openmontageDir: dupOm, repoDir, pipelineName: 'animated-explainer', outWorkflowId: 'om-dup' }),
      /Duplicate stage/,
    );

    // Reject symlink escape
    const outside = makeTempDir('vf-om-out-');
    fs.writeFileSync(path.join(outside, 'escape.md'), '# escape\n');
    fs.unlinkSync(path.join(omDir, 'skills/pipelines/explainer/research-director.md'));
    fs.symlinkSync(path.join(outside, 'escape.md'), path.join(omDir, 'skills/pipelines/explainer/research-director.md'));
    assert.throws(
      () => importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer', outWorkflowId: 'om-sym' }),
      /escapes/,
    );

    // Prompt injection check
    const prompt = buildStagePrompt({
      workflow: res.spec,
      stage: assetsStage,
      existingAssets: ['assets/bg.png'],
      userInstruction: 'Continue',
      openmontageDir: omDir,
      projectDir: path.join(tmp, 'proj'),
    });
    assert.ok(prompt.includes(omDir));
    assert.ok(prompt.includes('artifacts/asset_manifest.json'));
  });

  it('runs all 8 stages with --yes, pauses without --yes, supports checkout rollback and GUI HTTP 206 (workspace + history)', async () => {
    const tmp = makeTempDir('vf-om-e2e-');
    const omDir = createFakeOpenMontage(tmp);
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initGitRepo(repoDir);
    fs.mkdirSync(homeDir, { recursive: true });

    const validMp4 = path.join(tmp, 'valid.mp4');
    const noAudioMp4 = path.join(tmp, 'noaudio.mp4');
    createMp4(validMp4);
    createMp4(noAudioMp4, { noAudio: true });
    const mockAgent = createMockAgentScript(tmp, validMp4, noAudioMp4);

    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        defaultAgent: 'mock-om',
        openmontage: { dir: omDir },
        agents: { 'mock-om': { cmd: mockAgent, args: ['{{prompt}}'] } },
      }),
      'utf8',
    );

    const checkRes = await runCli(['openmontage', 'check'], { homeDir, repoDir });
    assert.equal(checkRes.exitCode, 0);
    const impRes = await runCli(['import-openmontage', 'animated-explainer'], { homeDir, repoDir });
    assert.equal(impRes.exitCode, 0);
    commitAll(repoDir, 'add om-animated-explainer');

    // Full --yes run
    const yesRes = await runCli(
      ['create', 'How rainbows form', '--workflow', 'om-animated-explainer', '--project', 'om-yes', '--agent', 'mock-om', '--yes'],
      { homeDir, repoDir },
    );
    assert.equal(yesRes.exitCode, 0, yesRes.stderr + yesRes.stdout);
    const engine = createEngine({ homeDir, repoDir });
    const yesSnaps = engine.listSnapshots('om-yes');
    assert.equal(yesSnaps.length, 9);

    // Every gated stage has human_approved: true in its native checkpoint
    const yesDir = engine.projectDir('om-yes');
    for (const gated of ['proposal', 'script', 'scene_plan', 'assets', 'publish']) {
      const cp = JSON.parse(fs.readFileSync(path.join(yesDir, `checkpoint_${gated}.json`), 'utf8')) as {
        status: string;
        human_approved: boolean;
      };
      assert.equal(cp.status, 'completed');
      assert.equal(cp.human_approved, true);
    }

    // Checkout rollback restores checkpoints, decision_log, artifacts, and MP4
    const composeSnap = yesSnaps.find((s) => s.label === 'auto:compose')!;
    const publishSnap = yesSnaps.find((s) => s.label === 'gate:publish')!;
    fs.writeFileSync(path.join(yesDir, 'artifacts/research_brief.json'), '{"tampered":true}');
    const plan = await engine.planCheckout('om-yes', composeSnap.id, { force: true });
    await engine.applyCheckout('om-yes', composeSnap.id, plan.target.assets, { force: true });
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(yesDir, 'artifacts/research_brief.json'), 'utf8')).topic,
      'Rainbows',
    );
    assert.ok(fs.existsSync(path.join(yesDir, 'renders/output.mp4')));

    // GUI HTTP 206 on workspace AND history snapshot
    const gui = await startGuiServer({ engine, host: '127.0.0.1', port: 0 });
    try {
      const sbRes = await fetch(`http://127.0.0.1:${gui.port}/api/projects/om-yes/storyboard`);
      assert.equal(sbRes.status, 200);
      const sb = (await sbRes.json()) as { finalVideoUrl: string | null; artifacts?: Array<{ path: string }> };
      assert.ok(sb.finalVideoUrl);
      assert.ok(sb.artifacts && sb.artifacts.some((a) => a.path === 'artifacts/research_brief.json'));

      const wsRange = await fetch(`http://127.0.0.1:${gui.port}${sb.finalVideoUrl}`, {
        headers: { Range: 'bytes=0-15' },
      });
      assert.equal(wsRange.status, 206);

      const histRange = await fetch(
        `http://127.0.0.1:${gui.port}/api/projects/om-yes/snapshots/${publishSnap.id}/asset?path=${encodeURIComponent('renders/output.mp4')}`,
        { headers: { Range: 'bytes=0-15' } },
      );
      assert.equal(histRange.status, 206);
    } finally {
      await gui.close();
    }
  });

  it('covers negative paths: rejected proposal, spend/sample block, tampered digest, missing review, stale/no-audio MP4, missing export, remotion preflight, lock, retry, and budget 19/24', async () => {
    const tmp = makeTempDir('vf-om-neg-');
    const omDir = createFakeOpenMontage(tmp, { noRemotion: true });
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initGitRepo(repoDir);
    fs.mkdirSync(homeDir, { recursive: true });

    const validMp4 = path.join(tmp, 'valid.mp4');
    const noAudioMp4 = path.join(tmp, 'noaudio.mp4');
    createMp4(validMp4);
    createMp4(noAudioMp4, { noAudio: true });
    const mockAgent = createMockAgentScript(tmp, validMp4, noAudioMp4);

    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        defaultAgent: 'mock-om',
        openmontage: { dir: omDir },
        agents: { 'mock-om': { cmd: mockAgent, args: ['{{prompt}}'] } },
      }),
      'utf8',
    );
    importOpenMontagePipeline({ openmontageDir: omDir, repoDir, pipelineName: 'animated-explainer' });
    commitAll(repoDir, 'add om workflow');
    const engine = createEngine({ homeDir, repoDir });

    // 1. Rejected proposal
    await engine.initProject('p-rej', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    await engine.runStage('p-rej', 'go', { agent: 'mock-om' });
    const rejRes = await engine.runStage('p-rej', 'go', {
      agent: 'mock-om',
      env: { ...process.env, MOCK_OM_MODE: 'reject_proposal' },
    });
    assert.ok(rejRes.validationError?.includes('rejected'));
    assert.equal(rejRes.currentStage, 'proposal');

    // 2. B1 + M1: agent pre-filled approved_budget_usd=9 still blocked under --yes;
    //    vf next without --approve-budget blocks (no --yes mention); vf next --approve-budget 0.52 succeeds after digest check!
    await engine.initProject('p-b1', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    await engine.runStage('p-b1', 'go', { agent: 'mock-om' });
    const researchCp = JSON.parse(fs.readFileSync(path.join(engine.projectDir('p-b1'), 'checkpoint_research.json'), 'utf8'));
    assert.equal(researchCp.review, null); // B2: research auto-checkpoint does NOT fabricate a passing review
    await assert.rejects(
      () => engine.runStage('p-b1', 'go', { agent: 'mock-om', yes: true, env: { ...process.env, MOCK_OM_MODE: 'agent_prefill_budget' } }),
      /never authorizes paid spend/i,
    );

    await engine.initProject('p-spend', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    await engine.runStage('p-spend', 'go', { agent: 'mock-om' });
    await engine.runStage('p-spend', 'go', { agent: 'mock-om', env: { ...process.env, MOCK_OM_MODE: 'require_spend' } });
    const noBudgetNext = await runCli(['next', 'p-spend'], { homeDir, repoDir });
    assert.equal(noBudgetNext.exitCode, 4);
    assert.ok(noBudgetNext.stderr.includes('--approve-budget'));
    assert.ok(!noBudgetNext.stderr.includes('--yes'));
    const paidNext = await runCli(['next', 'p-spend', '--approve-budget', '0.52'], { homeDir, repoDir });
    assert.equal(paidNext.exitCode, 0, paidNext.stderr + paidNext.stdout);
    const paidPacket = JSON.parse(fs.readFileSync(path.join(engine.projectDir('p-spend'), 'artifacts/proposal_packet.json'), 'utf8'));
    assert.equal(paidPacket.approval.status, 'approved');
    assert.equal(paidPacket.approval.approved_budget_usd, 0.52);

    // 2b. B2: proposal without checkpoint_proposal.json is blocked
    await engine.initProject('p-b2', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    await engine.runStage('p-b2', 'go', { agent: 'mock-om' });
    const b2Res = await engine.runStage('p-b2', 'go', {
      agent: 'mock-om',
      yes: true,
      env: { ...process.env, MOCK_OM_MODE: 'missing_proposal_cp' },
    });
    assert.ok(b2Res.validationError?.includes('checkpoint_proposal.json'));
    assert.equal(b2Res.currentStage, 'proposal');

    // 3. Pending digest tampering blocks vf next
    await engine.initProject('p-tamper', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    await engine.runStage('p-tamper', 'go', { agent: 'mock-om' });
    await engine.runStage('p-tamper', 'go', { agent: 'mock-om' });
    fs.appendFileSync(path.join(engine.projectDir('p-tamper'), 'artifacts/proposal_packet.json'), '\n');
    await assert.rejects(() => engine.advanceStage('p-tamper'), /pending digest mismatch/i);

    // 4. Deferred remotion-composer check fires once remotion is selected (exit 26)
    await engine.initProject('p-rem', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    await engine.runStage('p-rem', 'go', { agent: 'mock-om' });
    await assert.rejects(
      () => engine.runStage('p-rem', 'go', { agent: 'mock-om', yes: true, env: { ...process.env, MOCK_OM_MODE: 'remotion_runtime' } }),
      (err: unknown) => err instanceof OpenMontagePreflightError && err.exitCode === 26,
    );

    // 5. Missing review checkpoint blocks script stage
    await engine.initProject('p-norev', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    await engine.runStage('p-norev', 'go', { agent: 'mock-om' });
    await engine.runStage('p-norev', 'go', { agent: 'mock-om', yes: true });
    const noRevRes = await engine.runStage('p-norev', 'go', {
      agent: 'mock-om',
      env: { ...process.env, MOCK_OM_MODE: 'missing_review_cp' },
    });
    assert.ok(noRevRes.validationError?.includes('checkpoint_script.json'));

    // 6. Failed review, no-audio MP4, and missing export block advancement
    await engine.initProject('p-media', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    for (let i = 0; i < 6; i++) {
      await engine.runStage('p-media', 'go', { agent: 'mock-om', yes: true });
    }
    const failRev = await engine.runStage('p-media', 'go', { agent: 'mock-om', env: { ...process.env, MOCK_OM_MODE: 'failed_review' } });
    assert.ok(failRev.validationError?.includes('final_review.json'));
    const noAud = await engine.runStage('p-media', 'go', { agent: 'mock-om', env: { ...process.env, MOCK_OM_MODE: 'no_audio' } });
    assert.ok(noAud.validationError?.includes('playable MP4'));
    const zeroDur = await engine.runStage('p-media', 'go', { agent: 'mock-om', env: { ...process.env, MOCK_OM_MODE: 'zero_duration' } });
    assert.ok(zeroDur.validationError);
    // Stale MP4: pre-existing renders/output.mp4 not updated by compose
    fs.copyFileSync(validMp4, path.join(engine.projectDir('p-media'), 'renders/output.mp4'));
    const staleRes = await engine.runStage('p-media', 'go', { agent: 'mock-om', env: { ...process.env, MOCK_OM_MODE: 'stale_mp4' } });
    assert.ok(staleRes.validationError?.includes('stale'));
    // Succeed compose, then fail publish on missing export
    await engine.runStage('p-media', 'go', { agent: 'mock-om' });
    const missExp = await engine.runStage('p-media', 'go', { agent: 'mock-om', env: { ...process.env, MOCK_OM_MODE: 'missing_export' } });
    assert.ok(missExp.validationError?.includes('Local export bundle does not exist'));

    // 7. Concurrency lock during --all & interrupt/retry
    await engine.initProject('p-lock', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    const p1 = engine.runAllStages('p-lock', 'go', { agent: 'mock-om', env: { ...process.env, MOCK_OM_MODE: 'sleep' } });
    await new Promise((r) => setTimeout(r, 100));
    await assert.rejects(() => engine.runAllStages('p-lock', 'go', { agent: 'mock-om' }), ConcurrentRunError);
    await p1;

    await engine.initProject('p-retry', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    const abortedRun = await engine.runAllStages('p-retry', 'go', {
      agent: 'mock-om',
      signal: ac.signal,
      env: { ...process.env, MOCK_OM_MODE: 'sleep' },
    });
    assert.equal(abortedRun.aborted, true);
    assert.equal(abortedRun.currentStage, 'research');
    const r2 = await engine.runAllStages('p-retry', 'go', { agent: 'mock-om' });
    assert.equal(r2.stoppedAtHumanGate, true);
    assert.equal(r2.currentStage, 'proposal');

    // 8. Budget exit codes 19 (PRICE_UNKNOWN) and 24 (RECONCILIATION_REQUIRED)
    await engine.initProject('p-budget', 'om-animated-explainer', { brief: 't\n', requireCleanHead: true });
    const bDir = engine.projectDir('p-budget');
    saveBudgetPolicy(bDir, { version: 1, currency: 'USD', limit: 1_000_000, updatedAt: new Date().toISOString() });
    await assert.rejects(
      () => engine.runStage('p-budget', 'go', { agent: 'mock-om' }),
      (err: unknown) => err instanceof PriceUnknownError && err.exitCode === 19,
    );
    const ledger = loadCostLedger(bDir);
    const recAttempt = createReservationAttempt({
      projectId: 'p-budget',
      operation: 'agent:research',
      stage: 'research',
      inputHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
      quote: {
        provider: 'mock',
        model: 'mock',
        currency: 'USD',
        estimate: 500_000,
        unitRate: 500_000,
        usage: { unit: 'call', quantity: 1 },
      },
    });
    ledger.attempts.push(recAttempt);
    saveCostLedger(bDir, ledger);
    markAttemptReconciliationRequired(bDir, ledger, recAttempt.attemptId, 'simulated_crash');
    await assert.rejects(
      () => engine.runStage('p-budget', 'go', { agent: 'mock-om' }),
      (err: unknown) => err instanceof ReconciliationRequiredError && err.exitCode === 24,
    );
  });

  it('optional real OpenMontage f8caaff integration (gated on OPENMONTAGE_DIR)', { skip: !process.env.OPENMONTAGE_DIR }, async () => {
    const omDir = process.env.OPENMONTAGE_DIR!;
    const tmp = makeTempDir('vf-om-real-');
    const repoDir = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    initGitRepo(repoDir);
    fs.mkdirSync(homeDir, { recursive: true });

    // Real f8caaff mock agent that writes schema-valid research_brief, proposal_packet, decision_log, and checkpoint_proposal
    const realAgent = path.join(tmp, 'real-om-agent.mjs');
    fs.writeFileSync(
      realAgent,
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const prompt = process.argv[2] ?? '';
const dir = process.env.VIDEOFLOW_PROJECT_DIR || process.cwd();
const stage = (/OpenMontage Stage:\\s*([a-z0-9-]+)/.exec(prompt) ?? [])[1];
fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
if (stage === 'research') {
  fs.writeFileSync(path.join(dir, 'artifacts/research_brief.json'), JSON.stringify({
    version: '1.0',
    topic: 'How rainbows form',
    research_date: '2026-12-18',
    landscape: {
      existing_content: [
        { title: 'A', source: 'YouTube', angle: 'optics', what_it_covers: 'refraction' },
        { title: 'B', source: 'YouTube', angle: 'double', what_it_covers: 'reflection' },
        { title: 'C', source: 'Blog', angle: 'colors', what_it_covers: 'spectrum' },
      ],
      saturated_angles: ['basic'],
      underserved_gaps: ['optics'],
    },
    data_points: [
      { claim: 'c1', source_url: 'https://example.com/1', credibility: 'primary_source' },
      { claim: 'c2', source_url: 'https://example.com/2', credibility: 'primary_source' },
      { claim: 'c3', source_url: 'https://example.com/3', credibility: 'secondary_source' },
    ],
    audience_insights: {
      common_questions: ['Why is it curved?', 'Why 7 colors?', 'Why double rainbows?'],
      misconceptions: [{ myth: '7 distinct bands', reality: 'Continuous spectrum' }],
      knowledge_level: 'beginner',
    },
    angles_discovered: [
      { name: 'Optics', hook: 'Look up', type: 'evergreen', why_now: 'timeless' },
      { name: 'Double', hook: 'Two arcs', type: 'narrative', why_now: 'timeless' },
      { name: 'Colors', hook: 'Spectrum', type: 'data_driven', why_now: 'timeless' },
    ],
    sources: [
      { url: 'https://example.com/1', title: 's1', used_for: 'data' },
      { url: 'https://example.com/2', title: 's2', used_for: 'data' },
      { url: 'https://example.com/3', title: 's3', used_for: 'data' },
      { url: 'https://example.com/4', title: 's4', used_for: 'context' },
      { url: 'https://example.com/5', title: 's5', used_for: 'context' },
    ],
  }));
} else if (stage === 'proposal') {
  const paid = process.env.REAL_OM_PAID === '1';
  const understated = process.env.REAL_OM_UNDERSTATED === '1';
  const cpStatus = process.env.REAL_OM_CP_STATUS || 'awaiting_human';
  const cpProjId = process.env.REAL_OM_CP_PROJ_ID || path.basename(dir);
  fs.writeFileSync(path.join(dir, 'artifacts/proposal_packet.json'), JSON.stringify({
    version: '1.0',
    concept_options: [
      { id: 'c1', title: 'Optics', hook: 'Look up', narrative_structure: 'analogy', visual_approach: 'diagrams', target_duration_seconds: 60, why_this_works: 'Clear' },
      { id: 'c2', title: 'Double', hook: 'Two arcs', narrative_structure: 'journey', visual_approach: 'diagrams', target_duration_seconds: 60, why_this_works: 'Deep' },
      { id: 'c3', title: 'Colors', hook: 'Spectrum', narrative_structure: 'story', visual_approach: 'diagrams', target_duration_seconds: 60, why_this_works: 'Visual' },
    ],
    selected_concept: { concept_id: 'c1', rationale: 'Clearest explanation' },
    production_plan: { pipeline: 'animated-explainer', render_runtime: 'ffmpeg', stages: [] },
    cost_estimate: {
      total_estimated_usd: paid ? 0.52 : 0,
      line_items: [{ tool: 'ffmpeg', operation: 'render', estimated_usd: understated ? 4.0 : paid ? 0.52 : 0 }],
      budget_verdict: 'within_budget',
    },
    approval: { status: 'pending', ...(paid ? { approved_budget_usd: 0.52 } : {}) },
  }));
  fs.writeFileSync(path.join(dir, 'decision_log.json'), JSON.stringify({ version: '1.0', project_id: path.basename(dir), decisions: [] }));
  fs.writeFileSync(path.join(dir, 'checkpoint_proposal.json'), JSON.stringify({
    version: '1.0',
    project_id: cpProjId,
    pipeline_type: 'animated-explainer',
    stage: 'proposal',
    status: cpStatus,
    human_approval_required: true,
    human_approved: false,
    review: { status: 'pass', passed: true },
  }));
}
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ defaultAgent: 'real-om', openmontage: { dir: omDir }, agents: { 'real-om': { cmd: realAgent, args: ['{{prompt}}'] } } }),
    );
    const imp = await runCli(['import-openmontage', 'animated-explainer'], { homeDir, repoDir });
    assert.equal(imp.exitCode, 0, imp.stderr);
    commitAll(repoDir, 'import real om');

    // Paid proposal with agent-prefilled approved_budget_usd must STILL be blocked by --yes (B1),
    // then approved explicitly via vf next --approve-budget 0.52 (M1)!
    const engine = createEngine({ homeDir, repoDir });
    await engine.initProject('real-paid', 'om-animated-explainer', { brief: 'How rainbows form\n', requireCleanHead: true });
    const rRes = await engine.runStage('real-paid', 'go', { agent: 'real-om' });
    assert.equal(rRes.validationError, undefined, rRes.validationError);
    assert.equal(rRes.currentStage, 'proposal');
    await assert.rejects(
      () => engine.runStage('real-paid', 'go', { agent: 'real-om', yes: true, env: { ...process.env, REAL_OM_PAID: '1' } }),
      /never authorizes paid spend/i,
    );
    const nextPaid = await runCli(['next', 'real-paid', '--approve-budget', '0.52'], { homeDir, repoDir });
    assert.equal(nextPaid.exitCode, 0, nextPaid.stderr + nextPaid.stdout);
    const state = await engine.getProjectState('real-paid');
    assert.equal(state.metadata.currentStage, 'script');

    // R1: in_progress, completed without human_approved, and wrong project_id are all blocked with unchanged files/snapshots
    await engine.initProject('real-r1', 'om-animated-explainer', { brief: 'How rainbows form\n', requireCleanHead: true });
    await engine.runStage('real-r1', 'go', { agent: 'real-om' });
    const r1SnapsBefore = engine.listSnapshots('real-r1').length;
    for (const envExtra of [
      { REAL_OM_CP_STATUS: 'in_progress' },
      { REAL_OM_CP_STATUS: 'completed' },
      { REAL_OM_CP_PROJ_ID: 'wrong-project' },
    ]) {
      const r1Res = await engine.runStage('real-r1', 'go', {
        agent: 'real-om',
        yes: true,
        env: { ...process.env, ...envExtra },
      });
      assert.ok(r1Res.validationError);
      assert.equal(r1Res.currentStage, 'proposal');
      assert.equal(engine.listSnapshots('real-r1').length, r1SnapsBefore);
      const pkt = JSON.parse(fs.readFileSync(path.join(engine.projectDir('real-r1'), 'artifacts/proposal_packet.json'), 'utf8'));
      assert.equal(pkt.approval.status, 'pending');
    }

    // R2: total_estimated_usd=0 but line_items sum=$4.00 is blocked under --yes and vf next, leaving files/snapshots unchanged
    await engine.initProject('real-r2', 'om-animated-explainer', { brief: 'How rainbows form\n', requireCleanHead: true });
    await engine.runStage('real-r2', 'go', { agent: 'real-om' });
    const r2SnapsBefore = engine.listSnapshots('real-r2').length;
    await assert.rejects(
      () => engine.runStage('real-r2', 'go', { agent: 'real-om', yes: true, env: { ...process.env, REAL_OM_UNDERSTATED: '1' } }),
      /never authorizes paid spend/i,
    );
    assert.equal(engine.listSnapshots('real-r2').length, r2SnapsBefore);
    const r2PktBefore = fs.readFileSync(path.join(engine.projectDir('real-r2'), 'artifacts/proposal_packet.json'), 'utf8');
    const r2LogBefore = fs.readFileSync(path.join(engine.projectDir('real-r2'), 'decision_log.json'), 'utf8');
    const r2NextFail = await runCli(['next', 'real-r2'], { homeDir, repoDir });
    assert.equal(r2NextFail.exitCode, 4);
    assert.equal(fs.readFileSync(path.join(engine.projectDir('real-r2'), 'artifacts/proposal_packet.json'), 'utf8'), r2PktBefore);
    assert.equal(fs.readFileSync(path.join(engine.projectDir('real-r2'), 'decision_log.json'), 'utf8'), r2LogBefore);
    assert.equal(engine.listSnapshots('real-r2').length, r2SnapsBefore);
  });
});
