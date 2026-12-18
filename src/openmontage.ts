import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';
import {
  InvalidPathError,
  OpenMontagePreflightError,
  VideoFlowError,
} from './errors.js';
import {
  assertPlayableProbe,
  defaultRunCommand,
  probeMediaFile,
  type ProbeSummary,
  type RunCommand,
} from './local-media.js';
import { assertWorkflowId } from './paths.js';
import type {
  AgentProfile,
  CasDigest,
  VideoFlowConfig,
  WorkflowSpec,
  WorkflowStage,
} from './types.js';
import { parseWorkflow, workflowRelPath } from './workflow.js';

export const OPENMONTAGE_FINAL_MP4_REL = 'renders/output.mp4';
export const SUPPORTED_OPENMONTAGE_PIPELINE = 'animated-explainer';
export const RESERVED_WORKFLOW_IDS = new Set([
  'animated-explainer',
  'animated-explainer-local',
]);

export interface OpenMontageStageMapping {
  nativeStage: string;
  vfStageId: string;
  producesKeys: readonly string[];
  outputs: readonly string[];
  expectedGate: 'auto' | 'human';
}

export const ANIMATED_EXPLAINER_STAGE_MAP: readonly OpenMontageStageMapping[] = [
  {
    nativeStage: 'research',
    vfStageId: 'research',
    producesKeys: ['research_brief'],
    outputs: ['artifacts/research_brief.json'],
    expectedGate: 'auto',
  },
  {
    nativeStage: 'proposal',
    vfStageId: 'proposal',
    producesKeys: ['proposal_packet', 'decision_log'],
    outputs: ['artifacts/proposal_packet.json', 'decision_log.json'],
    expectedGate: 'human',
  },
  {
    nativeStage: 'script',
    vfStageId: 'script',
    producesKeys: ['script'],
    outputs: ['artifacts/script.json'],
    expectedGate: 'human',
  },
  {
    nativeStage: 'scene_plan',
    vfStageId: 'scene-plan',
    producesKeys: ['scene_plan'],
    outputs: ['artifacts/scene_plan.json'],
    expectedGate: 'human',
  },
  {
    nativeStage: 'assets',
    vfStageId: 'assets',
    producesKeys: ['asset_manifest'],
    outputs: ['artifacts/asset_manifest.json'],
    expectedGate: 'human',
  },
  {
    nativeStage: 'edit',
    vfStageId: 'edit',
    producesKeys: ['edit_decisions'],
    outputs: ['artifacts/edit_decisions.json'],
    expectedGate: 'auto',
  },
  {
    nativeStage: 'compose',
    vfStageId: 'compose',
    producesKeys: ['render_report', 'final_review'],
    outputs: [
      'artifacts/render_report.json',
      'artifacts/final_review.json',
      OPENMONTAGE_FINAL_MP4_REL,
    ],
    expectedGate: 'auto',
  },
  {
    nativeStage: 'publish',
    vfStageId: 'publish',
    producesKeys: ['publish_log'],
    outputs: ['artifacts/publish_log.json'],
    expectedGate: 'human',
  },
] as const;

const KNOWN_PRODUCES_TO_OUTPUTS: Record<string, string> = {
  research_brief: 'artifacts/research_brief.json',
  proposal_packet: 'artifacts/proposal_packet.json',
  decision_log: 'decision_log.json',
  script: 'artifacts/script.json',
  scene_plan: 'artifacts/scene_plan.json',
  asset_manifest: 'artifacts/asset_manifest.json',
  edit_decisions: 'artifacts/edit_decisions.json',
  render_report: 'artifacts/render_report.json',
  final_review: 'artifacts/final_review.json',
  publish_log: 'artifacts/publish_log.json',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findExecutable(cmd: string, pathEnv?: string): string | null {
  if (!cmd || cmd.trim().length === 0) {
    return null;
  }
  if (cmd.includes('/') || cmd.includes(path.sep)) {
    const abs = path.resolve(cmd);
    return isExecutableFile(abs) ? abs : null;
  }
  const searchPath = pathEnv ?? process.env.PATH ?? '';
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, cmd);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveOpenMontageDir(
  config: VideoFlowConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = typeof env.OPENMONTAGE_DIR === 'string' ? env.OPENMONTAGE_DIR.trim() : '';
  const fromConfig = typeof config.openmontage?.dir === 'string' ? config.openmontage.dir.trim() : '';
  const raw = fromEnv.length > 0 ? fromEnv : fromConfig;
  if (raw.length === 0) {
    throw new OpenMontagePreflightError(
      'OpenMontage directory is not configured. Set OPENMONTAGE_DIR or add openmontage.dir to config.json.',
      ['OPENMONTAGE_DIR / config.openmontage.dir is missing'],
    );
  }
  const resolved = path.resolve(raw);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new OpenMontagePreflightError(
      `OpenMontage directory does not exist: ${resolved}`,
      [`missing directory: ${resolved}`],
    );
  }
  if (!stat.isDirectory()) {
    throw new OpenMontagePreflightError(
      `OpenMontage path is not a directory: ${resolved}`,
      [`not a directory: ${resolved}`],
    );
  }
  return resolved;
}

export function buildOpenMontageEnv(
  openmontageDir: string,
  projectDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const absOm = path.resolve(openmontageDir);
  const absProject = path.resolve(projectDir);
  env.OPENMONTAGE_DIR = absOm;
  env.VIDEOFLOW_PROJECT_DIR = absProject;

  const venvBin = path.join(absOm, '.venv', 'bin');
  if (fs.existsSync(venvBin)) {
    const currentPath = env.PATH ?? '';
    env.PATH = currentPath.length > 0 ? `${venvBin}${path.delimiter}${currentPath}` : venvBin;
  }
  return env;
}

export function resolveOpenMontagePython(
  openmontageDir: string,
  pathEnv?: string,
): string | null {
  const venvPython = path.join(openmontageDir, '.venv', 'bin', 'python');
  if (isExecutableFile(venvPython)) {
    return venvPython;
  }
  return findExecutable('python3', pathEnv);
}

export function assertInsideDir(rootDir: string, candidatePath: string, label: string): string {
  let rootReal: string;
  let candidateReal: string;
  try {
    rootReal = fs.realpathSync(rootDir);
  } catch {
    throw new InvalidPathError(`${label}: root directory does not exist: ${rootDir}`);
  }
  const abs = path.isAbsolute(candidatePath)
    ? candidatePath
    : path.resolve(rootDir, candidatePath);
  if (fs.existsSync(abs)) {
    candidateReal = fs.realpathSync(abs);
  } else {
    const parent = path.dirname(abs);
    if (fs.existsSync(parent)) {
      candidateReal = path.join(fs.realpathSync(parent), path.basename(abs));
    } else {
      candidateReal = abs;
    }
  }
  const rel = path.relative(rootReal, candidateReal);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new InvalidPathError(`${label}: path escapes ${rootDir}: ${candidatePath}`);
  }
  return candidateReal;
}

export function normalizeSkillRelPath(rawSkill: string): string {
  let s = rawSkill.trim().replace(/\\/g, '/');
  if (s.startsWith('./')) {
    s = s.slice(2);
  }
  if (!s.startsWith('skills/')) {
    s = `skills/${s}`;
  }
  if (!s.endsWith('.md')) {
    s = `${s}.md`;
  }
  return s;
}

interface ParsedPipelineStage {
  name: string;
  skill?: string;
  human_approval_default?: boolean;
  checkpoint_required?: boolean;
  produces?: string[];
  tools_available?: string[];
  required_tools?: string[];
  optional_tools?: string[];
  required_artifacts_in?: string[];
  optional_artifacts_in?: string[];
  review_focus?: string[];
  success_criteria?: string[];
  sub_stages?: unknown[];
  description?: string;
}

interface ParsedPipelineManifest {
  name: string;
  version: string;
  description?: string;
  stages: ParsedPipelineStage[];
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function parsePipelineManifest(manifestPath: string): ParsedPipelineManifest {
  if (!fs.existsSync(manifestPath)) {
    throw new OpenMontagePreflightError(
      `Pipeline manifest not found: ${manifestPath}`,
      [`missing manifest: ${manifestPath}`],
    );
  }
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const doc = parseDocument(raw);
  if (doc.errors.length > 0) {
    throw new VideoFlowError(
      `Invalid pipeline YAML ${manifestPath}: ${doc.errors[0]?.message ?? 'parse error'}`,
      4,
      'VALIDATION',
    );
  }
  const data: unknown = doc.toJS();
  if (!isRecord(data)) {
    throw new VideoFlowError(`Pipeline manifest ${manifestPath} must be a YAML mapping.`, 4, 'VALIDATION');
  }
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  const versionRaw = data.version;
  const version =
    typeof versionRaw === 'string'
      ? versionRaw.trim()
      : typeof versionRaw === 'number'
        ? String(versionRaw)
        : '';
  if (name !== SUPPORTED_OPENMONTAGE_PIPELINE) {
    throw new VideoFlowError(
      `Unsupported OpenMontage pipeline "${name || '(missing)'}". Only "${SUPPORTED_OPENMONTAGE_PIPELINE}" v2.0 is supported.`,
      4,
      'VALIDATION',
    );
  }
  if (version !== '2.0' && version !== '2') {
    throw new VideoFlowError(
      `Unsupported "${name}" pipeline version "${version || '(missing)'}". Expected version 2.0.`,
      4,
      'VALIDATION',
    );
  }
  if (!Array.isArray(data.stages) || data.stages.length === 0) {
    throw new VideoFlowError(`Pipeline manifest ${manifestPath} has no stages.`, 4, 'VALIDATION');
  }
  const stages: ParsedPipelineStage[] = data.stages.map((entry, idx) => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name.trim().length === 0) {
      throw new VideoFlowError(
        `Pipeline manifest ${manifestPath} stage[${idx}] is missing a valid name.`,
        4,
        'VALIDATION',
      );
    }
    const produces = asStringArray(entry.produces);
    const tools_available = asStringArray(entry.tools_available);
    const required_tools = asStringArray(entry.required_tools);
    const optional_tools = asStringArray(entry.optional_tools);
    const required_artifacts_in = asStringArray(entry.required_artifacts_in);
    const optional_artifacts_in = asStringArray(entry.optional_artifacts_in);
    const review_focus = asStringArray(entry.review_focus);
    const success_criteria = asStringArray(entry.success_criteria);
    return {
      name: entry.name.trim(),
      ...(typeof entry.skill === 'string' ? { skill: entry.skill.trim() } : {}),
      ...(typeof entry.human_approval_default === 'boolean'
        ? { human_approval_default: entry.human_approval_default }
        : {}),
      ...(typeof entry.checkpoint_required === 'boolean'
        ? { checkpoint_required: entry.checkpoint_required }
        : {}),
      ...(produces ? { produces } : {}),
      ...(tools_available ? { tools_available } : {}),
      ...(required_tools ? { required_tools } : {}),
      ...(optional_tools ? { optional_tools } : {}),
      ...(required_artifacts_in ? { required_artifacts_in } : {}),
      ...(optional_artifacts_in ? { optional_artifacts_in } : {}),
      ...(review_focus ? { review_focus } : {}),
      ...(success_criteria ? { success_criteria } : {}),
      ...(Array.isArray(entry.sub_stages) ? { sub_stages: entry.sub_stages } : {}),
      ...(typeof entry.description === 'string' ? { description: entry.description.trim() } : {}),
    };
  });

  return {
    name,
    version,
    ...(typeof data.description === 'string' ? { description: data.description.trim() } : {}),
    stages,
  };
}

export interface OpenMontagePreflightOptions {
  config: VideoFlowConfig;
  agentName?: string;
  pipelineName?: string;
  renderer?: 'remotion' | 'hyperframes' | 'ffmpeg';
  env?: NodeJS.ProcessEnv;
  pathEnv?: string;
}

export interface OpenMontagePreflightResult {
  openmontageDir: string;
  pipelineName: string;
  pythonBin: string;
  ffmpegBin: string;
  ffprobeBin: string;
  agentName: string;
  agentBin: string;
  deferredChecks: string[];
}

export interface PythonBridgeResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: number | null;
}

function runPythonSnippet(
  pythonBin: string,
  code: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): PythonBridgeResult {
  const res = spawnSync(pythonBin, ['-c', code, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    status: res.status,
  };
}

export function detectSelectedRenderer(projectDir: string): 'remotion' | 'hyperframes' | 'ffmpeg' | undefined {
  for (const rel of ['artifacts/edit_decisions.json', 'artifacts/proposal_packet.json']) {
    const abs = path.join(projectDir, rel);
    if (!fs.existsSync(abs)) {
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
      if (!isRecord(parsed)) {
        continue;
      }
      const rt =
        typeof parsed.render_runtime === 'string'
          ? parsed.render_runtime
          : isRecord(parsed.production_plan) && typeof parsed.production_plan.render_runtime === 'string'
            ? parsed.production_plan.render_runtime
            : undefined;
      if (rt === 'remotion' || rt === 'hyperframes' || rt === 'ffmpeg') {
        return rt;
      }
    } catch {
      // ignore unreadable file
    }
  }
  return undefined;
}

export function runOpenMontagePreflight(
  options: OpenMontagePreflightOptions,
): OpenMontagePreflightResult {
  const env = options.env ?? process.env;
  const pathEnv = options.pathEnv ?? env.PATH ?? process.env.PATH ?? '';
  const pipelineName = options.pipelineName ?? SUPPORTED_OPENMONTAGE_PIPELINE;
  const openmontageDir = resolveOpenMontageDir(options.config, env);
  const failures: string[] = [];
  const deferredChecks: string[] = [];

  for (const rel of ['pipeline_defs', 'skills', 'tools', 'schemas', 'lib/checkpoint.py']) {
    const abs = path.join(openmontageDir, rel);
    if (!fs.existsSync(abs)) {
      failures.push(`missing required OpenMontage path: ${rel}`);
    }
  }

  // Check decision_log schema compatibility (must support approval_policy category)
  const decisionLogSchemaPath = path.join(openmontageDir, 'schemas/artifacts/decision_log.schema.json');
  if (!fs.existsSync(decisionLogSchemaPath)) {
    failures.push('missing schemas/artifacts/decision_log.schema.json');
  } else {
    try {
      const schemaRaw = JSON.parse(fs.readFileSync(decisionLogSchemaPath, 'utf8')) as Record<string, unknown>;
      const decisions = isRecord(schemaRaw.properties) ? schemaRaw.properties.decisions : undefined;
      const items = isRecord(decisions) ? decisions.items : undefined;
      const itemProps = isRecord(items) ? items.properties : undefined;
      const category = isRecord(itemProps) ? itemProps.category : undefined;
      const catEnum = isRecord(category) && Array.isArray(category.enum) ? category.enum : [];
      if (!catEnum.includes('approval_policy')) {
        failures.push(
          'incompatible schemas/artifacts/decision_log.schema.json: missing "approval_policy" category (older OpenMontage revision)',
        );
      }
    } catch {
      failures.push('unreadable schemas/artifacts/decision_log.schema.json');
    }
  }

  // Check pipeline manifest and its referenced skills / schemas
  const manifestPath = path.join(openmontageDir, 'pipeline_defs', `${pipelineName}.yaml`);
  if (!fs.existsSync(manifestPath)) {
    failures.push(`missing pipeline manifest: pipeline_defs/${pipelineName}.yaml`);
  } else {
    try {
      const manifest = parsePipelineManifest(manifestPath);
      for (const stage of manifest.stages) {
        if (stage.skill) {
          const skillRel = normalizeSkillRelPath(stage.skill);
          const skillAbs = path.join(openmontageDir, skillRel);
          if (!fs.existsSync(skillAbs)) {
            failures.push(`missing skill referenced by stage "${stage.name}": ${skillRel}`);
          }
        }
        if (stage.produces) {
          for (const key of stage.produces) {
            const schemaRel = `schemas/artifacts/${key}.schema.json`;
            const schemaAbs = path.join(openmontageDir, schemaRel);
            if (!fs.existsSync(schemaAbs)) {
              failures.push(`missing artifact schema for "${key}": ${schemaRel}`);
            }
          }
        }
      }
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }

  // Check executables
  const pythonBin = resolveOpenMontagePython(openmontageDir, pathEnv);
  if (!pythonBin) {
    failures.push('missing Python executable (.venv/bin/python or python3)');
  } else {
    // Check jsonschema availability + lib.checkpoint signature & _enforce_stage_prerequisites
    const probeCode = [
      'import inspect, sys',
      'om_dir = sys.argv[1]',
      'sys.path.insert(0, om_dir)',
      'try:',
      '    import jsonschema',
      'except ImportError:',
      '    print("missing python package: jsonschema", file=sys.stderr)',
      '    sys.exit(2)',
      'try:',
      '    from lib import checkpoint as cp',
      'except Exception as e:',
      '    print(f"cannot import lib.checkpoint: {e}", file=sys.stderr)',
      '    sys.exit(3)',
      'if not hasattr(cp, "write_checkpoint") or not hasattr(cp, "_enforce_stage_prerequisites"):',
      '    print("incompatible lib/checkpoint.py: missing write_checkpoint or _enforce_stage_prerequisites", file=sys.stderr)',
      '    sys.exit(4)',
      'sig = inspect.signature(cp.write_checkpoint)',
      'required_params = {"pipeline_dir", "project_id", "stage", "status", "artifacts", "pipeline_type", "human_approved", "review"}',
      'missing_params = sorted(required_params - set(sig.parameters.keys()))',
      'if missing_params:',
      '    print(f"incompatible lib/checkpoint.py write_checkpoint signature, missing: {missing_params}", file=sys.stderr)',
      '    sys.exit(5)',
    ].join('\n');
    const probeRes = runPythonSnippet(pythonBin, probeCode, [openmontageDir], env, openmontageDir);
    if (!probeRes.ok) {
      failures.push(probeRes.stderr.trim() || 'Python OpenMontage compatibility probe failed');
    }
  }

  const ffmpegBin = findExecutable('ffmpeg', pathEnv);
  if (!ffmpegBin) {
    failures.push('missing ffmpeg executable in PATH');
  }
  const ffprobeBin = findExecutable('ffprobe', pathEnv);
  if (!ffprobeBin) {
    failures.push('missing ffprobe executable in PATH');
  }

  const agentName = options.agentName ?? options.config.defaultAgent;
  const profile: AgentProfile | undefined = options.config.agents[agentName];
  let agentBin: string | null = null;
  if (!profile) {
    failures.push(`unknown agent profile "${agentName}"`);
  } else {
    agentBin = findExecutable(profile.cmd, pathEnv);
    if (!agentBin) {
      failures.push(`missing agent CLI executable "${profile.cmd}" for profile "${agentName}"`);
    }
  }

  // Defer renderer checks until selection
  if (options.renderer === 'remotion') {
    const remotionDir = path.join(openmontageDir, 'remotion-composer');
    if (!fs.existsSync(remotionDir)) {
      failures.push('missing remotion-composer/ directory for selected Remotion renderer');
    }
    if (!findExecutable('node', pathEnv)) {
      failures.push('missing node executable required by remotion-composer');
    }
  } else if (options.renderer === undefined) {
    deferredChecks.push('remotion-composer/ (deferred until renderer selection)');
  }

  if (failures.length > 0) {
    throw new OpenMontagePreflightError(
      `OpenMontage preflight failed:\n${failures.map((f) => `- ${f}`).join('\n')}`,
      failures,
    );
  }

  return {
    openmontageDir,
    pipelineName,
    pythonBin: pythonBin!,
    ffmpegBin: ffmpegBin!,
    ffprobeBin: ffprobeBin!,
    agentName,
    agentBin: agentBin!,
    deferredChecks,
  };
}

export interface ImportOpenMontageOptions {
  openmontageDir: string;
  repoDir: string;
  pipelineName: string;
  outWorkflowId?: string;
}

export interface ImportOpenMontageResult {
  workflowId: string;
  filePath: string;
  relPath: string;
  spec: WorkflowSpec;
}

export function importOpenMontagePipeline(
  options: ImportOpenMontageOptions,
): ImportOpenMontageResult {
  const { openmontageDir, repoDir, pipelineName } = options;
  if (pipelineName !== SUPPORTED_OPENMONTAGE_PIPELINE) {
    throw new VideoFlowError(
      `Unsupported OpenMontage pipeline "${pipelineName}". Only "${SUPPORTED_OPENMONTAGE_PIPELINE}" is supported in v0.4.0.`,
      4,
      'VALIDATION',
    );
  }

  const outWorkflowId = options.outWorkflowId ?? `om-${pipelineName}`;
  assertWorkflowId(outWorkflowId);
  if (RESERVED_WORKFLOW_IDS.has(outWorkflowId)) {
    throw new VideoFlowError(
      `Workflow ID "${outWorkflowId}" is reserved and cannot be overwritten by import-openmontage.`,
      4,
      'VALIDATION',
    );
  }

  const relPath = workflowRelPath(outWorkflowId);
  const outAbs = path.join(repoDir, relPath);
  assertInsideDir(repoDir, outAbs, 'workflow output path');
  if (fs.existsSync(outAbs)) {
    throw new VideoFlowError(
      `Workflow "${outWorkflowId}" already exists at ${relPath}. Refusing to overwrite.`,
      4,
      'VALIDATION',
    );
  }

  const manifestAbs = path.join(openmontageDir, 'pipeline_defs', `${pipelineName}.yaml`);
  assertInsideDir(openmontageDir, manifestAbs, 'pipeline manifest');
  const manifest = parsePipelineManifest(manifestAbs);

  // Verify all 8 stages exist, no duplicates, no missing stages
  const seenNative = new Set<string>();
  const stageByName = new Map<string, ParsedPipelineStage>();
  for (const st of manifest.stages) {
    if (seenNative.has(st.name)) {
      throw new VideoFlowError(
        `Duplicate stage "${st.name}" in pipeline_defs/${pipelineName}.yaml.`,
        4,
        'VALIDATION',
      );
    }
    seenNative.add(st.name);
    stageByName.set(st.name, st);
  }

  const expectedOrder = ANIMATED_EXPLAINER_STAGE_MAP.map((m) => m.nativeStage);
  for (const expectedName of expectedOrder) {
    if (!stageByName.has(expectedName)) {
      throw new VideoFlowError(
        `Missing required stage "${expectedName}" in pipeline_defs/${pipelineName}.yaml.`,
        4,
        'VALIDATION',
      );
    }
  }
  if (manifest.stages.length !== expectedOrder.length) {
    const extras = manifest.stages
      .map((s) => s.name)
      .filter((n) => !expectedOrder.includes(n));
    throw new VideoFlowError(
      `Unexpected extra stage(s) in pipeline_defs/${pipelineName}.yaml: ${extras.join(', ')}`,
      4,
      'VALIDATION',
    );
  }

  const safeDesc = (manifest.description ?? 'OpenMontage animated-explainer v2.0 workflow')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/"/g, '\\"');

  const lines: string[] = [
    '---',
    `name: "OpenMontage Animated Explainer (${manifest.name} v${manifest.version})"`,
    `description: "${safeDesc}"`,
    'runtime: openmontage',
    `openmontage_pipeline: ${manifest.name}`,
    'defaults:',
    '  snapshot: true',
    '---',
    '',
    '## Overview',
    '',
    `Imported from OpenMontage \`pipeline_defs/${pipelineName}.yaml\` (v${manifest.version}).`,
    'Executes each stage in the VideoFlow project directory using native OpenMontage skills, tools, schemas, and checkpoints.',
    '',
  ];

  for (const mapping of ANIMATED_EXPLAINER_STAGE_MAP) {
    const rawStage = stageByName.get(mapping.nativeStage)!;

    // Validate produces keys against known table
    if (rawStage.produces) {
      for (const key of rawStage.produces) {
        if (!Object.hasOwn(KNOWN_PRODUCES_TO_OUTPUTS, key)) {
          throw new VideoFlowError(
            `Unknown produces key "${key}" in stage "${rawStage.name}".`,
            4,
            'VALIDATION',
          );
        }
      }
    }

    const gate: 'auto' | 'human' =
      rawStage.human_approval_default === true
        ? 'human'
        : rawStage.human_approval_default === false
          ? 'auto'
          : mapping.expectedGate;

    let skillRel: string | undefined;
    if (rawStage.skill) {
      skillRel = normalizeSkillRelPath(rawStage.skill);
      const skillAbs = path.join(openmontageDir, skillRel);
      assertInsideDir(openmontageDir, skillAbs, `skill for stage ${rawStage.name}`);
      if (!fs.existsSync(skillAbs)) {
        throw new VideoFlowError(
          `Skill file referenced by stage "${rawStage.name}" does not exist: ${skillRel}`,
          4,
          'VALIDATION',
        );
      }
    }

    const toolSet = new Set<string>([
      ...(rawStage.tools_available ?? []),
      ...(rawStage.required_tools ?? []),
      ...(rawStage.optional_tools ?? []),
    ]);
    const tools = Array.from(toolSet);
    const outputs = [...mapping.outputs];

    lines.push(`## Stage: ${mapping.vfStageId}`);
    lines.push('');
    lines.push('```yaml contract');
    lines.push(`openmontage_stage: ${mapping.nativeStage}`);
    if (skillRel) {
      lines.push(`skill: ${skillRel}`);
    }
    lines.push('outputs:');
    for (const out of outputs) {
      lines.push(`  - ${out}`);
    }
    lines.push(`gate: ${gate}`);
    lines.push('snapshot: true');
    if (tools.length > 0) {
      lines.push('tools:');
      for (const tool of tools) {
        lines.push(`  - ${tool}`);
      }
    } else {
      lines.push('tools: []');
    }
    lines.push('```');
    lines.push('');
    lines.push('### Instructions');
    lines.push('');
    lines.push(
      `Execute OpenMontage stage \`${mapping.nativeStage}\` according to \`pipeline_defs/${pipelineName}.yaml\`.`,
    );
    if (skillRel) {
      lines.push(`Read and follow \`$OPENMONTAGE_DIR/${skillRel}\` before writing outputs.`);
    }
    if (rawStage.required_artifacts_in && rawStage.required_artifacts_in.length > 0) {
      lines.push(`Required input artifacts: ${rawStage.required_artifacts_in.join(', ')}.`);
    }
    if (rawStage.optional_artifacts_in && rawStage.optional_artifacts_in.length > 0) {
      lines.push(`Optional input artifacts: ${rawStage.optional_artifacts_in.join(', ')}.`);
    }
    if (rawStage.required_tools && rawStage.required_tools.length > 0) {
      lines.push(`Required tools: ${rawStage.required_tools.join(', ')}.`);
    }
    if (rawStage.optional_tools && rawStage.optional_tools.length > 0) {
      lines.push(`Optional tools: ${rawStage.optional_tools.join(', ')}.`);
    }
    if (rawStage.review_focus && rawStage.review_focus.length > 0) {
      lines.push(`Review focus: ${rawStage.review_focus.join('; ')}.`);
    }
    if (rawStage.success_criteria && rawStage.success_criteria.length > 0) {
      lines.push(`Success criteria: ${rawStage.success_criteria.join('; ')}.`);
    }
    lines.push('');
    lines.push('### Constraints');
    lines.push('');
    lines.push('- Execute only the current stage; do not advance to the next stage or self-approve human gates.');
    lines.push('- Write all outputs inside `$VIDEOFLOW_PROJECT_DIR` using the exact paths listed in the contract.');
    if (mapping.nativeStage === 'proposal') {
      lines.push('- Submit `artifacts/proposal_packet.json` with `approval.status = "pending"`.');
    }
    if (mapping.nativeStage === 'publish') {
      lines.push('- Local export only. Do not publish externally.');
    }
    lines.push('');
  }

  const markdown = `${lines.join('\n')}\n`;

  // Reparse before writing to guarantee 1 valid contract per stage
  const spec = parseWorkflow(outWorkflowId, markdown);

  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  const tmpPath = `${outAbs}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, markdown, 'utf8');
    fs.renameSync(tmpPath, outAbs);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }

  return {
    workflowId: outWorkflowId,
    filePath: outAbs,
    relPath,
    spec,
  };
}

export function computeFilesDigest(projectDir: string, relPaths: readonly string[]): CasDigest {
  const hash = createHash('sha256');
  const sorted = [...relPaths].sort();
  for (const rel of sorted) {
    const abs = path.join(projectDir, rel);
    hash.update(rel);
    hash.update('\0');
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      hash.update(fs.readFileSync(abs));
    } else {
      hash.update('<missing>');
    }
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

export function validateJsonObjectAgainstSchema(
  openmontageDir: string,
  pythonBin: string,
  schemaRelPath: string,
  dataObj: unknown,
  env: NodeJS.ProcessEnv,
): { valid: boolean; error?: string } {
  const schemaAbs = path.join(openmontageDir, schemaRelPath);
  if (!fs.existsSync(schemaAbs)) {
    return { valid: false, error: `Schema file not found: ${schemaRelPath}` };
  }
  const pyCode = [
    'import json, sys, jsonschema',
    'schema_path, raw_data = sys.argv[1], sys.argv[2]',
    'with open(schema_path, "r", encoding="utf-8") as f: schema = json.load(f)',
    'data = json.loads(raw_data)',
    'jsonschema.validate(instance=data, schema=schema)',
  ].join('\n');

  const res = runPythonSnippet(
    pythonBin,
    pyCode,
    [schemaAbs, JSON.stringify(dataObj)],
    env,
    openmontageDir,
  );
  if (!res.ok) {
    return {
      valid: false,
      error: res.stderr.trim() || res.stdout.trim() || `Schema validation failed for ${schemaRelPath}`,
    };
  }
  return { valid: true };
}

export function validateJsonAgainstSchema(
  openmontageDir: string,
  pythonBin: string,
  schemaRelPath: string,
  artifactAbsPath: string,
  env: NodeJS.ProcessEnv,
): { valid: boolean; error?: string } {
  if (!fs.existsSync(artifactAbsPath)) {
    return { valid: false, error: `Artifact file not found: ${artifactAbsPath}` };
  }
  let parsedArtifact: unknown;
  try {
    parsedArtifact = JSON.parse(fs.readFileSync(artifactAbsPath, 'utf8'));
  } catch (err) {
    return {
      valid: false,
      error: `Invalid JSON in ${path.basename(artifactAbsPath)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isRecord(parsedArtifact)) {
    return {
      valid: false,
      error: `Artifact ${path.basename(artifactAbsPath)} must be a JSON object.`,
    };
  }
  return validateJsonObjectAgainstSchema(openmontageDir, pythonBin, schemaRelPath, parsedArtifact, env);
}

export function assertCheckpointProjectPath(projectsDir: string, projectId: string, projectDir: string): void {
  const expected = fs.realpathSync(projectDir);
  const candidate = fs.realpathSync(path.join(projectsDir, projectId));
  if (expected !== candidate) {
    throw new VideoFlowError(
      `OpenMontage checkpoint path mismatch: realpath(${path.join(projectsDir, projectId)})=${candidate} != realpath(${projectDir})=${expected}`,
      4,
      'VALIDATION',
    );
  }
}

export function loadCanonicalStageArtifacts(
  projectDir: string,
  nativeStage: string,
): Record<string, unknown> {
  const mapping = ANIMATED_EXPLAINER_STAGE_MAP.find((m) => m.nativeStage === nativeStage);
  const artifacts: Record<string, unknown> = {};
  if (!mapping) {
    return artifacts;
  }
  for (const key of mapping.producesKeys) {
    const rel = KNOWN_PRODUCES_TO_OUTPUTS[key];
    if (!rel) {
      continue;
    }
    const abs = path.join(projectDir, rel);
    if (fs.existsSync(abs)) {
      try {
        artifacts[key] = JSON.parse(fs.readFileSync(abs, 'utf8'));
      } catch {
        // leave omitted if unreadable
      }
    }
  }
  return artifacts;
}

export interface WriteCheckpointOptions {
  openmontageDir: string;
  pythonBin: string;
  projectsDir: string;
  projectId: string;
  projectDir: string;
  nativeStage: string;
  status: string;
  artifacts?: Record<string, unknown>;
  humanApproved?: boolean;
  review?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
}

export function writeNativeCheckpoint(options: WriteCheckpointOptions): { ok: boolean; error?: string } {
  assertCheckpointProjectPath(options.projectsDir, options.projectId, options.projectDir);

  const artifacts = options.artifacts ?? loadCanonicalStageArtifacts(options.projectDir, options.nativeStage);
  const payload = JSON.stringify({
    pipeline_type: SUPPORTED_OPENMONTAGE_PIPELINE,
    pipeline_dir: options.projectsDir,
    project_id: options.projectId,
    stage: options.nativeStage,
    status: options.status,
    artifacts,
    human_approved: options.humanApproved ?? false,
    review: options.review ?? null,
    metadata: options.metadata ?? null,
  });

  const pyCode = [
    'import json, sys',
    'from pathlib import Path',
    'om_dir = sys.argv[1]',
    'payload = json.loads(sys.argv[2])',
    'sys.path.insert(0, om_dir)',
    'from lib.checkpoint import write_checkpoint',
    'write_checkpoint(',
    '    Path(payload["pipeline_dir"]),',
    '    payload["project_id"],',
    '    payload["stage"],',
    '    payload["status"],',
    '    payload["artifacts"],',
    '    pipeline_type=payload["pipeline_type"],',
    '    human_approved=bool(payload["human_approved"]),',
    '    review=payload.get("review"),',
    '    metadata=payload.get("metadata"),',
    ')',
  ].join('\n');

  const res = runPythonSnippet(
    options.pythonBin,
    pyCode,
    [options.openmontageDir, payload],
    options.env,
    options.projectDir,
  );
  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || `Failed to write checkpoint for stage ${options.nativeStage}`,
    };
  }
  return { ok: true };
}

export function ensureResearchCheckpoint(
  options: Omit<WriteCheckpointOptions, 'nativeStage' | 'status' | 'humanApproved'>,
): { ok: boolean; error?: string } {
  const cpPath = path.join(options.projectDir, 'checkpoint_research.json');
  if (fs.existsSync(cpPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cpPath, 'utf8')) as unknown;
      if (isRecord(parsed) && parsed.status === 'completed') {
        return { ok: true };
      }
    } catch {
      // rewrite if corrupt
    }
  }
  return writeNativeCheckpoint({
    ...options,
    nativeStage: 'research',
    status: 'completed',
    humanApproved: false,
    review: undefined,
    metadata: { source: 'vf_auto_research_checkpoint', review_status: 'not_reviewed' },
  });
}

export function readNativeCheckpoint(
  projectDir: string,
  nativeStage: string,
): Record<string, unknown> | null {
  const cpPath = path.join(projectDir, `checkpoint_${nativeStage}.json`);
  if (!fs.existsSync(cpPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cpPath, 'utf8')) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPassingReviewObject(review: unknown): boolean {
  if (!isRecord(review)) {
    return false;
  }
  if (review.passed === true) {
    return true;
  }
  if (typeof review.status === 'string') {
    const s = review.status.toLowerCase();
    return s === 'pass' || s === 'passed' || s === 'approved';
  }
  if (typeof review.verdict === 'string') {
    const v = review.verdict.toLowerCase();
    return v === 'pass' || v === 'passed' || v === 'approved';
  }
  return false;
}

function fileSha256(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function findMatchingVideoInExport(exportPath: string, expectedMp4Abs: string): boolean {
  const expectedHash = fileSha256(expectedMp4Abs);
  const stat = fs.statSync(exportPath);
  if (stat.isFile()) {
    return fileSha256(exportPath) === expectedHash;
  }
  if (!stat.isDirectory()) {
    return false;
  }
  const stack = [exportPath];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(abs);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.mp4')) {
        if (fileSha256(abs) === expectedHash) {
          return true;
        }
      }
    }
  }
  return false;
}

export interface StageValidationContext {
  openmontageDir: string;
  pythonBin: string;
  ffprobeBin: string;
  projectsDir: string;
  projectId: string;
  projectDir: string;
  stage: WorkflowStage;
  env: NodeJS.ProcessEnv;
  preRunMtimes?: Map<string, number>;
  postApproval?: boolean;
  runCommand?: RunCommand;
}

export interface StageValidationResult {
  valid: boolean;
  error?: string;
  probe?: ProbeSummary;
  exportBundlePath?: string;
}

export function validateProposalCheckpointRecord(
  cp: Record<string, unknown> | null,
  projectId: string,
  opts?: { allowCompletedApproved?: boolean },
): { ok: boolean; error?: string } {
  if (!cp) {
    return { ok: false, error: 'Stage "proposal" is missing checkpoint_proposal.json with passing review.' };
  }
  if (cp.stage !== 'proposal') {
    return {
      ok: false,
      error: `checkpoint_proposal.json stage mismatch: expected "proposal", got "${String(cp.stage ?? '')}".`,
    };
  }
  if (cp.project_id !== projectId) {
    return {
      ok: false,
      error: `checkpoint_proposal.json project_id mismatch: expected "${projectId}", got "${String(cp.project_id ?? '')}".`,
    };
  }
  if (cp.pipeline_type !== undefined && cp.pipeline_type !== SUPPORTED_OPENMONTAGE_PIPELINE) {
    return {
      ok: false,
      error: `checkpoint_proposal.json pipeline_type mismatch: expected "${SUPPORTED_OPENMONTAGE_PIPELINE}", got "${String(cp.pipeline_type)}".`,
    };
  }
  const status = typeof cp.status === 'string' ? cp.status : '';
  if (opts?.allowCompletedApproved) {
    if (status !== 'completed' || cp.human_approved !== true) {
      return {
        ok: false,
        error: `checkpoint_proposal.json must be completed with human_approved=true after approval (got status="${status}", human_approved=${String(cp.human_approved)}).`,
      };
    }
  } else if (status !== 'awaiting_human') {
    return {
      ok: false,
      error: `checkpoint_proposal.json must have status="awaiting_human" before approval (got "${status || '(missing)'}").`,
    };
  }
  if (!isPassingReviewObject(cp.review)) {
    return {
      ok: false,
      error: 'Stage "proposal" checkpoint review did not pass.',
    };
  }
  return { ok: true };
}

export function computeEffectiveProposalCost(costEstimate: Record<string, unknown> | null): {
  effectiveCost: number;
  requiresBudgetAuth: boolean;
} {
  if (!costEstimate) {
    return { effectiveCost: 0, requiresBudgetAuth: false };
  }
  const total =
    typeof costEstimate.total_estimated_usd === 'number' && Number.isFinite(costEstimate.total_estimated_usd)
      ? Math.max(0, costEstimate.total_estimated_usd)
      : 0;
  let lineSum = 0;
  if (Array.isArray(costEstimate.line_items)) {
    for (const item of costEstimate.line_items) {
      if (isRecord(item) && typeof item.estimated_usd === 'number' && Number.isFinite(item.estimated_usd)) {
        lineSum += Math.max(0, item.estimated_usd);
      }
    }
  }
  const effectiveCost = Math.max(total, lineSum);
  const verdict = typeof costEstimate.budget_verdict === 'string' ? costEstimate.budget_verdict : '';
  const verdictRequiresAuth =
    verdict.length > 0 && verdict !== 'within_budget' && verdict !== 'no_budget_set';
  return {
    effectiveCost,
    requiresBudgetAuth: effectiveCost > 0 || verdictRequiresAuth,
  };
}

export function validateOpenMontageStageOutputs(
  ctx: StageValidationContext,
): StageValidationResult {
  const nativeStage = ctx.stage.contract.openmontage_stage ?? ctx.stage.id.replace(/-/g, '_');

  // 1. Freshness check for outputs if preRunMtimes provided
  if (ctx.preRunMtimes) {
    for (const rel of ctx.stage.contract.outputs) {
      const abs = path.join(ctx.projectDir, rel);
      if (!fs.existsSync(abs)) {
        return { valid: false, error: `Missing required output: ${rel}` };
      }
      const prevMtime = ctx.preRunMtimes.get(rel);
      if (prevMtime !== undefined) {
        const curMtime = fs.statSync(abs).mtimeMs;
        if (curMtime <= prevMtime) {
          return {
            valid: false,
            error: `Output "${rel}" is stale (not updated during this stage run).`,
          };
        }
      }
    }
  }

  // 2. Validate JSON artifacts against native schemas (strict jsonschema)
  const mapping = ANIMATED_EXPLAINER_STAGE_MAP.find((m) => m.nativeStage === nativeStage);
  if (mapping) {
    for (const key of mapping.producesKeys) {
      const artifactRel = KNOWN_PRODUCES_TO_OUTPUTS[key];
      if (!artifactRel) {
        continue;
      }
      const res = validateJsonAgainstSchema(
        ctx.openmontageDir,
        ctx.pythonBin,
        `schemas/artifacts/${key}.schema.json`,
        path.join(ctx.projectDir, artifactRel),
        ctx.env,
      );
      if (!res.valid) {
        return { valid: false, error: `Schema validation failed for ${artifactRel}: ${res.error}` };
      }
    }
  }

  // 3. Validate review data (required before advancing!)
  if (nativeStage === 'research') {
    const cp = readNativeCheckpoint(ctx.projectDir, 'research');
    if (cp && cp.review !== undefined && cp.review !== null && !isPassingReviewObject(cp.review)) {
      return { valid: false, error: 'Stage "research" checkpoint review did not pass.' };
    }
  } else if (nativeStage === 'proposal') {
    const cp = readNativeCheckpoint(ctx.projectDir, 'proposal');
    const cpCheck = validateProposalCheckpointRecord(cp, ctx.projectId, {
      allowCompletedApproved: ctx.postApproval === true,
    });
    if (!cpCheck.ok) {
      return { valid: false, error: cpCheck.error };
    }
  } else if (nativeStage === 'compose') {
    const finalReviewPath = path.join(ctx.projectDir, 'artifacts/final_review.json');
    try {
      const reviewObj = JSON.parse(fs.readFileSync(finalReviewPath, 'utf8')) as unknown;
      if (!isRecord(reviewObj) || reviewObj.status !== 'pass') {
        return { valid: false, error: 'Compose final_review.json status must be "pass".' };
      }
    } catch {
      return { valid: false, error: 'Compose final_review.json is unreadable.' };
    }
  } else {
    const cp = readNativeCheckpoint(ctx.projectDir, nativeStage);
    if (!cp) {
      return {
        valid: false,
        error: `Stage "${nativeStage}" is missing checkpoint_${nativeStage}.json with passing review.`,
      };
    }
    if (!isPassingReviewObject(cp.review)) {
      return {
        valid: false,
        error: `Stage "${nativeStage}" checkpoint review did not pass.`,
      };
    }
  }

  // 4. Proposal-specific check: must start at pending (or already approved/approved_with_changes)
  if (nativeStage === 'proposal') {
    const packetPath = path.join(ctx.projectDir, 'artifacts/proposal_packet.json');
    const packet = JSON.parse(fs.readFileSync(packetPath, 'utf8')) as Record<string, unknown>;
    const approval = isRecord(packet.approval) ? packet.approval : null;
    const status = approval && typeof approval.status === 'string' ? approval.status : '';
    if (status === 'rejected') {
      return { valid: false, error: 'Proposal was rejected.' };
    }
    if (status !== 'pending' && status !== 'approved' && status !== 'approved_with_changes') {
      return {
        valid: false,
        error: `Proposal packet approval.status must be "pending" (got "${status || '(missing)'}").`,
      };
    }
  }

  // 5. Compose media validation (ffprobe + render_report.outputs[].path + final_review.output_path)
  let probe: ProbeSummary | undefined;
  if (nativeStage === 'compose') {
    const mp4Abs = path.join(ctx.projectDir, OPENMONTAGE_FINAL_MP4_REL);
    if (!fs.existsSync(mp4Abs)) {
      return { valid: false, error: `Missing ${OPENMONTAGE_FINAL_MP4_REL}.` };
    }
    const mp4Real = fs.realpathSync(mp4Abs);
    try {
      probe = probeMediaFile(ctx.ffprobeBin, mp4Abs, ctx.runCommand ?? defaultRunCommand);
      assertPlayableProbe(probe, OPENMONTAGE_FINAL_MP4_REL);
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // Check render_report.outputs[].path matches renders/output.mp4
    const reportPath = path.join(ctx.projectDir, 'artifacts/render_report.json');
    try {
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
      const outputs = Array.isArray(report.outputs) ? report.outputs : [];
      const matched = outputs.some((entry) => {
        if (!isRecord(entry) || typeof entry.path !== 'string' || entry.path.trim().length === 0) {
          return false;
        }
        const repAbs = path.resolve(ctx.projectDir, entry.path);
        return fs.existsSync(repAbs) && fs.realpathSync(repAbs) === mp4Real;
      });
      if (!matched) {
        return {
          valid: false,
          error: `render_report.json outputs[].path does not match ${OPENMONTAGE_FINAL_MP4_REL}.`,
        };
      }
    } catch {
      return { valid: false, error: 'render_report.json is unreadable.' };
    }

    // Check final_review.output_path matches renders/output.mp4
    const finalReviewPath = path.join(ctx.projectDir, 'artifacts/final_review.json');
    try {
      const reviewObj = JSON.parse(fs.readFileSync(finalReviewPath, 'utf8')) as Record<string, unknown>;
      const rawOut = typeof reviewObj.output_path === 'string' ? reviewObj.output_path.trim() : '';
      const revAbs = rawOut.length > 0 ? path.resolve(ctx.projectDir, rawOut) : '';
      if (!revAbs || !fs.existsSync(revAbs) || fs.realpathSync(revAbs) !== mp4Real) {
        return {
          valid: false,
          error: `final_review.json output_path (${rawOut || '(missing)'}) does not match ${OPENMONTAGE_FINAL_MP4_REL}.`,
        };
      }
    } catch {
      return { valid: false, error: 'final_review.json is unreadable.' };
    }
  }

  // 6. Publish local export validation (entries[].export_path + matching video inside bundle)
  let exportBundlePath: string | undefined;
  if (nativeStage === 'publish') {
    const mp4Abs = path.join(ctx.projectDir, OPENMONTAGE_FINAL_MP4_REL);
    if (!fs.existsSync(mp4Abs)) {
      return { valid: false, error: `Missing ${OPENMONTAGE_FINAL_MP4_REL} at publish.` };
    }
    try {
      probe = probeMediaFile(ctx.ffprobeBin, mp4Abs, ctx.runCommand ?? defaultRunCommand);
      assertPlayableProbe(probe, OPENMONTAGE_FINAL_MP4_REL);
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const pubPath = path.join(ctx.projectDir, 'artifacts/publish_log.json');
    try {
      const pub = JSON.parse(fs.readFileSync(pubPath, 'utf8')) as Record<string, unknown>;
      const entries = Array.isArray(pub.entries) ? pub.entries : [];
      const exportedEntry = entries.find(
        (e): e is Record<string, unknown> =>
          isRecord(e) &&
          e.status === 'exported' &&
          typeof e.export_path === 'string' &&
          e.export_path.trim().length > 0,
      );
      if (!exportedEntry) {
        return {
          valid: false,
          error: 'publish_log.json is missing an exported entry with entries[].export_path.',
        };
      }
      const rawExport = (exportedEntry.export_path as string).trim();
      const resolvedExport = path.isAbsolute(rawExport)
        ? rawExport
        : path.resolve(ctx.projectDir, rawExport);
      if (!fs.existsSync(resolvedExport)) {
        return {
          valid: false,
          error: `Local export bundle does not exist: ${rawExport}`,
        };
      }
      if (!findMatchingVideoInExport(resolvedExport, mp4Abs)) {
        return {
          valid: false,
          error: `Local export bundle (${rawExport}) does not contain a video matching ${OPENMONTAGE_FINAL_MP4_REL}.`,
        };
      }
      exportBundlePath = resolvedExport;
    } catch {
      return { valid: false, error: 'publish_log.json is unreadable.' };
    }
  }

  return {
    valid: true,
    ...(probe ? { probe } : {}),
    ...(exportBundlePath ? { exportBundlePath } : {}),
  };
}

export interface ProposalApprovalOptions {
  openmontageDir: string;
  pythonBin: string;
  projectsDir: string;
  projectId: string;
  projectDir: string;
  source: 'vf_next' | 'vf_yes';
  approveBudgetUsd?: number;
  env: NodeJS.ProcessEnv;
}

export function synchronizeProposalApproval(
  options: ProposalApprovalOptions,
): { ok: boolean; error?: string } {
  const packetPath = path.join(options.projectDir, 'artifacts/proposal_packet.json');
  const decisionLogPath = path.join(options.projectDir, 'decision_log.json');
  if (!fs.existsSync(packetPath)) {
    return { ok: false, error: 'Missing artifacts/proposal_packet.json.' };
  }

  const origPacketRaw = fs.readFileSync(packetPath, 'utf8');
  const origDecisionLogRaw = fs.existsSync(decisionLogPath)
    ? fs.readFileSync(decisionLogPath, 'utf8')
    : null;

  let packet: Record<string, unknown>;
  try {
    const parsed = JSON.parse(origPacketRaw) as unknown;
    if (!isRecord(parsed)) {
      return { ok: false, error: 'artifacts/proposal_packet.json must be a JSON object.' };
    }
    packet = structuredClone(parsed);
  } catch (err) {
    return {
      ok: false,
      error: `Unreadable proposal_packet.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const approval = isRecord(packet.approval) ? { ...packet.approval } : {};
  const currentStatus = typeof approval.status === 'string' ? approval.status : 'pending';

  if (currentStatus === 'rejected') {
    return { ok: false, error: 'Proposal approval status is rejected. Cannot advance.' };
  }

  // Native sample sub-stage check: if video_analysis_brief.json exists, sample must be approved
  const videoAnalysisPath = path.join(options.projectDir, 'artifacts/video_analysis_brief.json');
  if (fs.existsSync(videoAnalysisPath)) {
    const sampleCp = readNativeCheckpoint(options.projectDir, 'sample');
    if (!sampleCp || sampleCp.status !== 'completed' || sampleCp.human_approved !== true) {
      return {
        ok: false,
        error: 'Proposal requires sample approval (video_analysis_brief.json exists; --yes does not waive sample approval).',
      };
    }
  }

  // Require agent's checkpoint_proposal.json with matching identity, status="awaiting_human", and passing review (R1)
  const existingProposalCp = readNativeCheckpoint(options.projectDir, 'proposal');
  const cpCheck = validateProposalCheckpointRecord(existingProposalCp, options.projectId, {
    allowCompletedApproved: false,
  });
  if (!cpCheck.ok) {
    return {
      ok: false,
      error: cpCheck.error ?? 'Proposal checkpoint is not ready for approval.',
    };
  }

  // Native spend authorization check (B1, M1, R2):
  // NEVER trust agent-written approval.approved_budget_usd.
  // Effective cost = max(total_estimated_usd, sum(line_items[].estimated_usd)); also check budget_verdict.
  const costEstimate = isRecord(packet.cost_estimate) ? packet.cost_estimate : null;
  const { effectiveCost, requiresBudgetAuth } = computeEffectiveProposalCost(costEstimate);
  if (requiresBudgetAuth) {
    if (options.source === 'vf_yes') {
      return {
        ok: false,
        error: `Proposal has effective estimated cost $${effectiveCost} (or non-free budget verdict). --yes confirms VF stage gates only and never authorizes paid spend; run \`vf next ${options.projectId} --approve-budget ${effectiveCost}\` to authorize explicitly.`,
      };
    }
    if (options.approveBudgetUsd === undefined || options.approveBudgetUsd < effectiveCost) {
      return {
        ok: false,
        error: `Proposal has effective estimated cost $${effectiveCost}. Pass \`--approve-budget ${effectiveCost}\` to \`vf next ${options.projectId}\` to explicitly authorize paid spend.`,
      };
    }
    approval.approved_budget_usd = options.approveBudgetUsd;
  }

  // Prepare updated proposal_packet in memory (strictly schema-valid: no extra keys on approval)
  if (currentStatus === 'pending') {
    approval.status = 'approved';
    const existingNotes = typeof approval.user_notes === 'string' ? approval.user_notes.trim() : '';
    approval.user_notes = existingNotes
      ? `${existingNotes} [approved via ${options.source}]`
      : `Approved via ${options.source}`;
    packet.approval = approval;
  }

  // Prepare updated decision_log in memory (strictly schema-valid & idempotent by decision_id)
  let decisionLog: Record<string, unknown> = {
    version: '1.0',
    project_id: options.projectId,
    decisions: [],
  };
  if (origDecisionLogRaw !== null) {
    try {
      const existing = JSON.parse(origDecisionLogRaw) as unknown;
      if (isRecord(existing)) {
        decisionLog = structuredClone(existing);
      }
    } catch {
      // fall back to fresh object
    }
  }
  if (typeof decisionLog.version !== 'string') {
    decisionLog.version = '1.0';
  }
  if (typeof decisionLog.project_id !== 'string') {
    decisionLog.project_id = options.projectId;
  }
  const decisions = Array.isArray(decisionLog.decisions) ? [...decisionLog.decisions] : [];
  const decisionId = 'd-vf-proposal-approval';
  const entry = {
    decision_id: decisionId,
    stage: 'proposal',
    category: 'approval_policy',
    subject: 'Proposal human gate approval',
    options_considered: [
      {
        option_id: options.source,
        label: options.source === 'vf_yes' ? 'VideoFlow --yes gate confirmation' : 'VideoFlow vf next gate approval',
        score: 1,
        reason: `Approved via ${options.source}`,
      },
    ],
    selected: options.source,
    reason: `Proposal gate approved via ${options.source}`,
    user_visible: true,
    user_approved: true,
  };
  const existingIdx = decisions.findIndex((d) => isRecord(d) && d.decision_id === decisionId);
  if (existingIdx >= 0) {
    decisions[existingIdx] = entry;
  } else {
    decisions.push(entry);
  }
  decisionLog.decisions = decisions;

  // Validate BOTH updated objects against native schemas BEFORE writing to disk
  const packetSchemaCheck = validateJsonObjectAgainstSchema(
    options.openmontageDir,
    options.pythonBin,
    'schemas/artifacts/proposal_packet.schema.json',
    packet,
    options.env,
  );
  if (!packetSchemaCheck.valid) {
    return { ok: false, error: `Updated proposal_packet failed schema validation: ${packetSchemaCheck.error}` };
  }
  const logSchemaCheck = validateJsonObjectAgainstSchema(
    options.openmontageDir,
    options.pythonBin,
    'schemas/artifacts/decision_log.schema.json',
    decisionLog,
    options.env,
  );
  if (!logSchemaCheck.valid) {
    return { ok: false, error: `Updated decision_log failed schema validation: ${logSchemaCheck.error}` };
  }

  // Ensure research checkpoint exists before writing proposal checkpoint
  const researchRes = ensureResearchCheckpoint({
    openmontageDir: options.openmontageDir,
    pythonBin: options.pythonBin,
    projectsDir: options.projectsDir,
    projectId: options.projectId,
    projectDir: options.projectDir,
    env: options.env,
  });
  if (!researchRes.ok) {
    return researchRes;
  }

  // Write files and native checkpoint; roll back files if checkpoint write fails
  fs.writeFileSync(packetPath, `${JSON.stringify(packet, null, 2)}\n`, 'utf8');
  fs.writeFileSync(decisionLogPath, `${JSON.stringify(decisionLog, null, 2)}\n`, 'utf8');

  const cpRes = writeNativeCheckpoint({
    openmontageDir: options.openmontageDir,
    pythonBin: options.pythonBin,
    projectsDir: options.projectsDir,
    projectId: options.projectId,
    projectDir: options.projectDir,
    nativeStage: 'proposal',
    status: 'completed',
    artifacts: {
      proposal_packet: packet,
      decision_log: decisionLog,
    },
    humanApproved: true,
    review: existingProposalCp!.review as Record<string, unknown>,
    metadata: {
      approval_status: approval.status,
      approval_source: options.source,
      ...(options.approveBudgetUsd !== undefined
        ? { approved_budget_usd: options.approveBudgetUsd }
        : {}),
    },
    env: options.env,
  });
  if (!cpRes.ok) {
    // Roll back to avoid partial state
    fs.writeFileSync(packetPath, origPacketRaw, 'utf8');
    if (origDecisionLogRaw !== null) {
      fs.writeFileSync(decisionLogPath, origDecisionLogRaw, 'utf8');
    } else if (fs.existsSync(decisionLogPath)) {
      fs.unlinkSync(decisionLogPath);
    }
    return cpRes;
  }

  const finalStatus = typeof approval.status === 'string' ? approval.status : '';
  if (finalStatus !== 'approved' && finalStatus !== 'approved_with_changes') {
    return {
      ok: false,
      error: `Proposal approval status must be "approved" or "approved_with_changes" (got "${finalStatus}").`,
    };
  }

  return { ok: true };
}
