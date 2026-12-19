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
import type { VideoFlowConfig } from './types.js';

export const OPENMONTAGE_FINAL_MP4_REL = 'renders/output.mp4';
export const SUPPORTED_OPENMONTAGE_PIPELINE = 'animated-explainer';

export interface OpenMontageStageMapping {
  nativeStage: string;
  producesKeys: readonly string[];
  outputs: readonly string[];
  expectedGate: 'auto' | 'human';
}

export const ANIMATED_EXPLAINER_STAGE_MAP: readonly OpenMontageStageMapping[] = [
  {
    nativeStage: 'research',
    producesKeys: ['research_brief'],
    outputs: ['artifacts/research_brief.json'],
    expectedGate: 'auto',
  },
  {
    nativeStage: 'proposal',
    producesKeys: ['proposal_packet', 'decision_log'],
    outputs: ['artifacts/proposal_packet.json', 'decision_log.json'],
    expectedGate: 'human',
  },
  {
    nativeStage: 'script',
    producesKeys: ['script'],
    outputs: ['artifacts/script.json'],
    expectedGate: 'human',
  },
  {
    nativeStage: 'scene_plan',
    producesKeys: ['scene_plan'],
    outputs: ['artifacts/scene_plan.json'],
    expectedGate: 'human',
  },
  {
    nativeStage: 'assets',
    producesKeys: ['asset_manifest'],
    outputs: ['artifacts/asset_manifest.json'],
    expectedGate: 'human',
  },
  {
    nativeStage: 'edit',
    producesKeys: ['edit_decisions'],
    outputs: ['artifacts/edit_decisions.json'],
    expectedGate: 'auto',
  },
  {
    nativeStage: 'compose',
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
    producesKeys: ['publish_log'],
    outputs: ['artifacts/publish_log.json'],
    expectedGate: 'human',
  },
] as const;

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

export function resolveOpenMontageProjectsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw =
    typeof env.OPENMONTAGE_PROJECTS_DIR === 'string' ? env.OPENMONTAGE_PROJECTS_DIR.trim() : '';
  if (raw.length === 0) {
    throw new OpenMontagePreflightError(
      'OPENMONTAGE_PROJECTS_DIR is not configured.',
      ['OPENMONTAGE_PROJECTS_DIR is missing'],
    );
  }
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new OpenMontagePreflightError(
      `OPENMONTAGE_PROJECTS_DIR does not exist: ${resolved}`,
      [`missing directory: ${resolved}`],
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
  try {
    candidateReal = fs.realpathSync(candidatePath);
  } catch {
    throw new InvalidPathError(`${label}: path does not exist: ${candidatePath}`);
  }
  const rel = path.relative(rootReal, candidateReal);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new InvalidPathError(`${label}: path escapes ${rootReal}: ${candidateReal}`);
  }
  return candidateReal;
}

export function normalizeSkillRelPath(rawSkill: string): string {
  let s = rawSkill.trim().replaceAll('\\', '/');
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
  produces?: string[];
}

interface ParsedPipelineManifest {
  name: string;
  version: string;
  stages: ParsedPipelineStage[];
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === 'string');
}

export function parsePipelineManifest(manifestPath: string): ParsedPipelineManifest {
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
    return {
      name: entry.name.trim(),
      ...(typeof entry.skill === 'string' ? { skill: entry.skill.trim() } : {}),
      ...(produces ? { produces } : {}),
    };
  });
  return { name, version, stages };
}

export function nativeSchemaPath(openmontageDir: string, schemaRelPath: string): string {
  const normalized = schemaRelPath.replaceAll('\\', '/');
  if (!normalized.startsWith('schemas/')) {
    throw new InvalidPathError(
      `Native OpenMontage schemas must be read from $OPENMONTAGE_DIR/schemas/: ${schemaRelPath}`,
    );
  }
  return assertInsideDir(openmontageDir, path.join(openmontageDir, normalized), 'native schema');
}

export function resolveOpenMontageRevision(openmontageDir: string): string | null {
  const res = spawnSync('git', ['-C', openmontageDir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (res.status !== 0) {
    return null;
  }
  const sha = (res.stdout ?? '').trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

export function computeManifestDigest(manifestPath: string): string {
  return createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');
}

export interface OpenMontagePreflightOptions {
  config: VideoFlowConfig;
  pipelineName?: string;
  env?: NodeJS.ProcessEnv;
  pathEnv?: string;
}

export interface OpenMontagePreflightResult {
  openmontageDir: string;
  projectsDir: string;
  pipelineName: string;
  pythonBin: string;
  ffmpegBin: string;
  ffprobeBin: string;
  gitLfsBin: string;
  omRevision: string | null;
  manifestDigest: string;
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

export function detectSelectedRenderer(
  projectDir: string,
): 'remotion' | 'hyperframes' | 'ffmpeg' | undefined {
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

function findGitLfs(pathEnv: string): string | null {
  const direct = findExecutable('git-lfs', pathEnv);
  if (direct) {
    return direct;
  }
  const gitBin = findExecutable('git', pathEnv);
  if (!gitBin) {
    return null;
  }
  const res = spawnSync(gitBin, ['lfs', 'version'], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, PATH: pathEnv },
  });
  return res.status === 0 ? gitBin : null;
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

  let projectsDir = '';
  try {
    projectsDir = resolveOpenMontageProjectsDir(env);
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  }

  const decisionLogSchemaPath = path.join(
    openmontageDir,
    'schemas/artifacts/decision_log.schema.json',
  );
  if (!fs.existsSync(decisionLogSchemaPath)) {
    failures.push('missing schemas/artifacts/decision_log.schema.json');
  } else {
    try {
      const schemaRaw = JSON.parse(fs.readFileSync(decisionLogSchemaPath, 'utf8')) as Record<
        string,
        unknown
      >;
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

  const manifestPath = path.join(openmontageDir, 'pipeline_defs', `${pipelineName}.yaml`);
  let manifestDigest = '';
  if (!fs.existsSync(manifestPath)) {
    failures.push(`missing pipeline manifest: pipeline_defs/${pipelineName}.yaml`);
  } else {
    try {
      const manifest = parsePipelineManifest(manifestPath);
      manifestDigest = computeManifestDigest(manifestPath);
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

  const pythonBin = resolveOpenMontagePython(openmontageDir, pathEnv);
  if (!pythonBin) {
    failures.push('missing Python executable (.venv/bin/python or python3)');
  } else {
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

  const gitLfsBin = findGitLfs(pathEnv);
  if (!gitLfsBin) {
    failures.push('missing git-lfs executable');
  }

  if (failures.length > 0) {
    throw new OpenMontagePreflightError(
      `OpenMontage preflight failed:\n${failures.map((f) => `- ${f}`).join('\n')}`,
      failures,
    );
  }

  return {
    openmontageDir,
    projectsDir,
    pipelineName,
    pythonBin: pythonBin!,
    ffmpegBin: ffmpegBin!,
    ffprobeBin: ffprobeBin!,
    gitLfsBin: gitLfsBin!,
    omRevision: resolveOpenMontageRevision(openmontageDir),
    manifestDigest,
    deferredChecks,
  };
}

export function computeFilesDigest(projectDir: string, relPaths: readonly string[]): string {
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
  let schemaAbs: string;
  try {
    schemaAbs = nativeSchemaPath(openmontageDir, schemaRelPath);
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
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
  return validateJsonObjectAgainstSchema(
    openmontageDir,
    pythonBin,
    schemaRelPath,
    parsedArtifact,
    env,
  );
}

export function assertCheckpointProjectPath(
  projectsDir: string,
  projectId: string,
  projectDir: string,
): void {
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

export function validateProposalCheckpointRecord(
  cp: Record<string, unknown> | null,
  projectId: string,
  opts?: { allowCompletedApproved?: boolean },
): { ok: boolean; error?: string } {
  if (!cp) {
    return {
      ok: false,
      error: 'Stage "proposal" is missing checkpoint_proposal.json with passing review.',
    };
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
    typeof costEstimate.total_estimated_usd === 'number' &&
    Number.isFinite(costEstimate.total_estimated_usd)
      ? Math.max(0, costEstimate.total_estimated_usd)
      : 0;
  let lineSum = 0;
  if (Array.isArray(costEstimate.line_items)) {
    for (const item of costEstimate.line_items) {
      if (
        isRecord(item) &&
        typeof item.estimated_usd === 'number' &&
        Number.isFinite(item.estimated_usd)
      ) {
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

export function loadCanonicalStageArtifacts(
  projectDir: string,
  nativeStage: string,
): Record<string, string> {
  const mapping = ANIMATED_EXPLAINER_STAGE_MAP.find((item) => item.nativeStage === nativeStage);
  const artifacts: Record<string, string> = {};
  if (!mapping) {
    return artifacts;
  }
  for (const key of mapping.producesKeys) {
    const rel =
      key === 'decision_log' ? 'decision_log.json' : `artifacts/${key}.json`;
    const abs = path.join(projectDir, rel);
    if (fs.existsSync(abs)) {
      artifacts[key] = abs;
    }
  }
  return artifacts;
}
