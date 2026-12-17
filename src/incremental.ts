import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createDefaultCostProviderAdapter,
  createReservationAttempt,
  evaluateBudgetSummary,
  findPriorAttempts,
  loadBudgetPolicy,
  loadCostLedger,
  markAttemptDispatching,
  markAttemptReconciliationRequired,
  recoverLedgerAttempts,
  releaseAttempt,
  saveCostLedger,
  settleAttempt,
  throwBudgetBlockedError,
  type CostProviderAdapter,
  type CostQuote,
} from './budget.js';
import type { CasStore } from './cas.js';
import { hashFile } from './cas.js';
import {
  ReconciliationRequiredError,
  SmokeMediaError,
  SmokeScriptError,
  StalePlanError,
} from './errors.js';
import {
  ASSET_MANIFEST_REL,
  assertSafeProjectRelPathReadOnly,
  buildSrtContent,
  clipRelPath,
  composeFinalVideo,
  DEFAULT_MUSIC_VOLUME,
  EXPLAINER_HEIGHT,
  EXPLAINER_WIDTH,
  generateShotImage,
  generateShotVoice,
  inspectWavFile,
  renderShotClip,
  resolveSubtitleFfmpeg,
  SUBTITLES_SRT_REL,
  type AssetManifest,
  type AssetManifestShot,
  type LocalExplainerDeps,
} from './local-explainer.js';
import {
  assertRequiredEncoders,
  readEncoderList,
  resolveTools,
  type ToolPaths,
} from './local-isolation.js';
import { defaultRunCommand, FINAL_MP4_REL } from './local-media.js';
import {
  applyIncrementalEditsToScript,
  DEPENDENCY_INDEX_JSON_REL,
  deriveScenePlan,
  INCREMENTAL_EDITS_JSON_REL,
  MAX_INCREMENTAL_SCENE_COUNT,
  parseSmokeScript,
  SCENE_ID_PATTERN,
  SCENE_PLAN_JSON_REL,
  SCRIPT_JSON_REL,
  type PersistedIncrementalEdits,
  type SmokeScript,
} from './local-script.js';
import {
  loadProjectMetadata,
  prepareSnapshot as prepareWorkspaceSnapshot,
  readSnapshot,
  writeProjectMetadata,
} from './snapshot.js';
import type {
  CasDigest,
  DependencyIndex,
  IncrementalAction,
  IncrementalEditRequest,
  IncrementalExecutedStep,
  IncrementalExecuteResult,
  IncrementalIndexStatus,
  IncrementalNodeRecord,
  IncrementalPlannedStep,
  IncrementalPreview,
  IncrementalStepKind,
  ProjectMetadata,
  Snapshot,
  StageOutputRecord,
  WorkflowSpec,
} from './types.js';

export const INCREMENTAL_GENERATOR_VERSION = 'local-explainer-v1';
const JOURNAL_REL = '.vf/incremental-journal.json';
const STAGE_ROOT_REL = '.vf/incremental-stage';

export interface IncrementalHooks {
  onNodeExecute?: (nodeId: string, step: IncrementalStepKind, shotId?: string) => void;
  onBeforePublishMetadata?: (projectDir: string) => void | Promise<void>;
  onBeforeWorkspaceReplace?: (projectDir: string) => void | Promise<void>;
  onAfterPartialWorkspaceReplace?: (projectDir: string) => void | Promise<void>;
}

export interface IncrementalOptions {
  pathEnv?: string;
  deps?: LocalExplainerDeps;
  hooks?: IncrementalHooks;
  costAdapter?: CostProviderAdapter;
}

export interface IncrementalPlanOptions {
  costAdapter?: CostProviderAdapter;
}

interface IncrementalJournal {
  version: 1;
  status: 'applying';
  runId: string;
  stageDirRel: string;
  backupPaths: string[];
  createdPaths: string[];
  previousMetadata: ProjectMetadata;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`;
}

function sha256String(value: string): CasDigest {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function isCasDigest(value: unknown): value is CasDigest {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeFileAtomic(absPath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(absPath),
    `.${path.basename(absPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, absPath);
}

export function recoverIncrementalJournal(projectDir: string): boolean {
  const journalAbs = path.join(projectDir, JOURNAL_REL);
  if (!fs.existsSync(journalAbs)) {
    return false;
  }
  let journal: IncrementalJournal | null = null;
  try {
    journal = JSON.parse(fs.readFileSync(journalAbs, 'utf8')) as IncrementalJournal;
  } catch {
    fs.rmSync(journalAbs, { force: true });
    return false;
  }
  if (!journal || journal.version !== 1 || !journal.stageDirRel) {
    fs.rmSync(journalAbs, { force: true });
    return false;
  }
  const stageDirAbs = path.join(projectDir, journal.stageDirRel);
  const backupRoot = path.join(stageDirAbs, 'backup');

  // Guard against undoing later user actions (e.g. checkout moved HEAD after crash)
  let currentHead: string | null | undefined;
  try {
    currentHead = loadProjectMetadata(projectDir).headSnapshotId;
  } catch {
    currentHead = undefined;
  }
  if (
    currentHead !== undefined &&
    journal.previousMetadata &&
    currentHead !== journal.previousMetadata.headSnapshotId
  ) {
    fs.rmSync(journalAbs, { force: true });
    fs.rmSync(stageDirAbs, { recursive: true, force: true });
    return false;
  }

  for (const rel of journal.createdPaths ?? []) {
    const targetAbs = path.join(projectDir, rel);
    fs.rmSync(targetAbs, { force: true });
  }
  for (const rel of journal.backupPaths ?? []) {
    const backupAbs = path.join(backupRoot, rel);
    const targetAbs = path.join(projectDir, rel);
    if (fs.existsSync(backupAbs)) {
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
      fs.copyFileSync(backupAbs, targetAbs);
    }
  }
  if (journal.previousMetadata) {
    writeProjectMetadata(projectDir, journal.previousMetadata);
  }
  fs.rmSync(journalAbs, { force: true });
  fs.rmSync(stageDirAbs, { recursive: true, force: true });
  return true;
}

async function computeBaseSourceDigest(projectDir: string): Promise<{
  baseScript: SmokeScript;
  baseSourceDigest: CasDigest;
}> {
  const scriptAbs = assertSafeProjectRelPathReadOnly(projectDir, SCRIPT_JSON_REL, 'incremental');
  const raw = fs.readFileSync(scriptAbs, 'utf8');
  const baseScript = parseSmokeScript(raw, {
    minScenes: 2,
    maxScenes: MAX_INCREMENTAL_SCENE_COUNT,
  });
  const scriptSha256 = await hashFile(scriptAbs);
  let briefSha256: CasDigest | null = null;
  const briefAbs = path.join(projectDir, 'brief.txt');
  if (fs.existsSync(briefAbs)) {
    const safeBrief = assertSafeProjectRelPathReadOnly(projectDir, 'brief.txt', 'incremental');
    briefSha256 = await hashFile(safeBrief);
  }
  return {
    baseScript,
    baseSourceDigest: sha256String(canonicalJson({ scriptSha256, briefSha256 })),
  };
}

function loadPriorEditsReadOnly(projectDir: string): PersistedIncrementalEdits | null {
  const editsAbs = path.join(projectDir, INCREMENTAL_EDITS_JSON_REL);
  if (!fs.existsSync(editsAbs)) {
    return null;
  }
  const safeAbs = assertSafeProjectRelPathReadOnly(
    projectDir,
    INCREMENTAL_EDITS_JSON_REL,
    'incremental',
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(safeAbs, 'utf8')) as unknown;
  } catch (cause) {
    throw new SmokeScriptError('Persisted incremental_edits.json is malformed JSON.', { cause });
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.shots)) {
    throw new SmokeScriptError('Persisted incremental_edits.json has unsupported schema.');
  }
  return parsed as unknown as PersistedIncrementalEdits;
}

interface NodeSpec {
  nodeId: string;
  step: IncrementalStepKind;
  shotId?: string;
  dependencies: string[];
  inputs: Record<string, unknown>;
  parameters: Record<string, unknown>;
  expectedOutputs: string[];
  checkContent: (projectDir: string, relPath: string) => boolean;
}

function checkPpmContent(projectDir: string, relPath: string): boolean {
  try {
    const abs = assertSafeProjectRelPathReadOnly(projectDir, relPath, 'incremental');
    const buf = fs.readFileSync(abs);
    return buf.length > 16 && buf.subarray(0, 3).toString('ascii') === 'P6\n';
  } catch {
    return false;
  }
}

function checkWavContent(projectDir: string, relPath: string): boolean {
  try {
    const abs = assertSafeProjectRelPathReadOnly(projectDir, relPath, 'incremental');
    const info = inspectWavFile(abs);
    return info.peakAmplitude >= 100 && info.durationMs > 0;
  } catch {
    return false;
  }
}

function checkNonEmptyMediaContent(projectDir: string, relPath: string): boolean {
  try {
    const abs = assertSafeProjectRelPathReadOnly(projectDir, relPath, 'incremental');
    const stat = fs.statSync(abs);
    return stat.size > 0;
  } catch {
    return false;
  }
}

function checkSrtContent(projectDir: string, relPath: string): boolean {
  try {
    const abs = assertSafeProjectRelPathReadOnly(projectDir, relPath, 'incremental');
    const text = fs.readFileSync(abs, 'utf8').trim();
    return text.length > 0 && text.includes('-->');
  } catch {
    return false;
  }
}

function checkManifestContent(projectDir: string, relPath: string): boolean {
  try {
    const abs = assertSafeProjectRelPathReadOnly(projectDir, relPath, 'incremental');
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as Partial<AssetManifest>;
    return (
      isRecord(parsed) &&
      typeof parsed.subtitles === 'string' &&
      Array.isArray(parsed.shots) &&
      parsed.shots.length >= 2
    );
  } catch {
    return false;
  }
}

function validateIndexRecordShape(
  raw: unknown,
  meta: ProjectMetadata,
  baseSourceDigest: CasDigest,
  projectDir: string,
  indexSha256: CasDigest,
): { ok: true; index: DependencyIndex } | { ok: false; reason: string } {
  if (!isRecord(raw)) {
    return { ok: false, reason: 'index root is not an object' };
  }
  if (raw.version !== 1) {
    return { ok: false, reason: `unsupported index version ${String(raw.version)}` };
  }
  if (raw.workflowId !== meta.workflowId || raw.workflowCommit !== meta.workflowCommit) {
    return { ok: false, reason: 'index workflow mismatch' };
  }
  if (raw.baseSourceDigest !== baseSourceDigest) {
    return { ok: false, reason: 'index baseSourceDigest mismatch' };
  }

  // Only trust an index published by executeIncremental itself (engine-incremental provenance,
  // which public createSnapshot / CLI / GUI / TUI cannot set), whose recorded digest matches
  // the on-disk file and whose parent equals baseSnapshotId.
  let snapshotMatch = false;
  if (meta.headSnapshotId) {
    try {
      const headSnap = readSnapshot(projectDir, meta.headSnapshotId);
      const isEngineIncrementalSnap = headSnap.provenance === 'engine-incremental';
      const digestMatchesHead = headSnap.stateFiles[DEPENDENCY_INDEX_JSON_REL] === indexSha256;
      const lineageMatches = headSnap.parent === raw.baseSnapshotId;
      if (isEngineIncrementalSnap && digestMatchesHead && lineageMatches) {
        snapshotMatch = true;
      }
    } catch {
      snapshotMatch = false;
    }
  }
  if (!snapshotMatch) {
    return { ok: false, reason: 'index was not published by engine for current HEAD snapshot' };
  }

  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    return { ok: false, reason: 'index has no nodes' };
  }

  const seenIds = new Set<string>();
  const validSteps = new Set<string>(['image', 'voice', 'clip', 'captions', 'manifest', 'compose']);
  for (const node of raw.nodes) {
    if (!isRecord(node)) {
      return { ok: false, reason: 'malformed node entry' };
    }
    if (typeof node.id !== 'string' || node.id.length === 0 || seenIds.has(node.id)) {
      return { ok: false, reason: `invalid or duplicate node id ${String(node.id)}` };
    }
    if (typeof node.step !== 'string' || !validSteps.has(node.step)) {
      return { ok: false, reason: `invalid step ${String(node.step)}` };
    }
    if (node.shotId !== undefined && (typeof node.shotId !== 'string' || !SCENE_ID_PATTERN.test(node.shotId))) {
      return { ok: false, reason: `invalid shotId ${String(node.shotId)}` };
    }
    if (node.status !== 'completed') {
      return { ok: false, reason: `incomplete node ${node.id}` };
    }
    if (typeof node.generatorVersion !== 'string' || node.generatorVersion.length === 0) {
      return { ok: false, reason: `missing generatorVersion on ${node.id}` };
    }
    if (!Array.isArray(node.dependencies) || !isRecord(node.dependencyHashes)) {
      return { ok: false, reason: `invalid dependencies on ${node.id}` };
    }
    for (const dep of node.dependencies) {
      if (typeof dep !== 'string' || !seenIds.has(dep)) {
        return { ok: false, reason: `invalid or out-of-order dependency ${String(dep)} on ${node.id}` };
      }
      if (!isCasDigest(node.dependencyHashes[dep])) {
        return { ok: false, reason: `invalid dependency hash for ${dep} on ${node.id}` };
      }
    }
    if (!isRecord(node.inputs) || !isRecord(node.parameters)) {
      return { ok: false, reason: `missing inputs/parameters on ${node.id}` };
    }
    if (!Array.isArray(node.outputs) || node.outputs.length === 0) {
      return { ok: false, reason: `missing outputs on ${node.id}` };
    }
    for (const out of node.outputs) {
      if (
        !isRecord(out) ||
        typeof out.path !== 'string' ||
        out.path.includes('..') ||
        path.isAbsolute(out.path) ||
        !isCasDigest(out.sha256)
      ) {
        return { ok: false, reason: `invalid output record on ${node.id}` };
      }
    }
    seenIds.add(node.id);
  }

  return { ok: true, index: raw as unknown as DependencyIndex };
}

async function reconstructIndexFromVerifiedHistory(
  projectDir: string,
  meta: ProjectMetadata,
  baseScript: SmokeScript,
): Promise<Map<string, IncrementalNodeRecord>> {
  const records = new Map<string, IncrementalNodeRecord>();

  // Walk snapshot ancestry from HEAD, trusting ONLY engine-published snapshots (recorded
  // provenance 'engine-incremental' | 'engine-stage', which public createSnapshot cannot set).
  // Legacy v0.2.0 snapshots without provenance are trusted only if independently backed by
  // a completed T9 stageRecord pointing to that exact snapshotId.
  const verifiedStageSnapshotIds = new Set<string>();
  if (meta.stageRecords) {
    for (const rec of Object.values(meta.stageRecords)) {
      if (rec.version === 1 && rec.status === 'completed' && typeof rec.snapshotId === 'string') {
        verifiedStageSnapshotIds.add(rec.snapshotId);
      }
    }
  }

  const verifiedDigests = new Map<string, CasDigest>();

  if (meta.headSnapshotId) {
    let cursor: string | null = meta.headSnapshotId;
    const visited = new Set<string>();
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      try {
        const snap = readSnapshot(projectDir, cursor);
        const isEnginePublished =
          snap.provenance === 'engine-incremental' ||
          snap.provenance === 'engine-stage' ||
          (snap.provenance === undefined && verifiedStageSnapshotIds.has(snap.id));
        if (isEnginePublished) {
          for (const [rel, dig] of Object.entries(snap.stateFiles)) {
            if (!verifiedDigests.has(rel)) verifiedDigests.set(rel, dig);
          }
          for (const [rel, dig] of Object.entries(snap.assets)) {
            if (!verifiedDigests.has(rel)) verifiedDigests.set(rel, dig);
          }
        }
        cursor = snap.parent;
      } catch {
        break;
      }
    }
  }

  if (verifiedDigests.size === 0 && meta.stageRecords) {
    for (const rec of Object.values(meta.stageRecords)) {
      if (rec.version === 1 && rec.status === 'completed') {
        for (const out of rec.outputs) {
          verifiedDigests.set(out.path, out.sha256);
        }
      }
    }
  }

  if (verifiedDigests.size === 0) {
    return records;
  }

  const verifyFile = async (rel: string): Promise<CasDigest | null> => {
    const expected = verifiedDigests.get(rel);
    if (!expected) return null;
    try {
      const abs = assertSafeProjectRelPathReadOnly(projectDir, rel, 'incremental');
      const actual = await hashFile(abs);
      return actual === expected ? actual : null;
    } catch {
      return null;
    }
  };

  // Verify script, plan, manifest
  const scriptOk = await verifyFile(SCRIPT_JSON_REL);
  const planOk = await verifyFile(SCENE_PLAN_JSON_REL);
  const manifestOk = await verifyFile(ASSET_MANIFEST_REL);
  if (!scriptOk || !planOk || !manifestOk) {
    return records;
  }

  // Blocker 1 fix: if incremental_edits.json exists, verify it against HEAD and reconstruct
  // using the verified pre-edit effective script and music (never unedited baseScript / music: null).
  let reconstructedScript = baseScript;
  let reconstructedEdits: PersistedIncrementalEdits | null = null;
  const editsAbs = path.join(projectDir, INCREMENTAL_EDITS_JSON_REL);
  if (fs.existsSync(editsAbs)) {
    const editsOk = await verifyFile(INCREMENTAL_EDITS_JSON_REL);
    if (!editsOk) {
      return records;
    }
    try {
      const loaded = loadPriorEditsReadOnly(projectDir);
      if (loaded) {
        const applied = applyIncrementalEditsToScript(baseScript, {}, loaded);
        reconstructedScript = applied.script;
        reconstructedEdits = applied.persisted;
      }
    } catch {
      return records;
    }
  }

  const visualParams = {
    width: EXPLAINER_WIDTH,
    height: EXPLAINER_HEIGHT,
    ...(reconstructedEdits?.visualSettings ?? {}),
  };
  const speechParams = {
    voice: 'Tingting',
    sampleRate: 44100,
    channels: 1,
    ...(reconstructedEdits?.speechSettings ?? {}),
  };
  const clipParams = {
    width: EXPLAINER_WIDTH,
    height: EXPLAINER_HEIGHT,
    videoCodec: 'libx264',
    audioCodec: 'aac',
    ...(reconstructedEdits?.encoderSettings ?? {}),
  };

  const imageDigests = new Map<string, CasDigest>();
  const voiceDigests = new Map<string, CasDigest>();
  const clipDigests = new Map<string, CasDigest>();

  for (const scene of reconstructedScript.scenes) {
    const imgRel = `assets/generated/${scene.id}_${scene.assetId}.ppm`;
    const imgDig = await verifyFile(imgRel);
    if (imgDig && checkPpmContent(projectDir, imgRel)) {
      imageDigests.set(scene.id, imgDig);
      records.set(`image:${scene.id}`, {
        id: `image:${scene.id}`,
        step: 'image',
        shotId: scene.id,
        status: 'completed',
        generatorVersion: INCREMENTAL_GENERATOR_VERSION,
        dependencies: [],
        dependencyHashes: {},
        inputs: { assetId: scene.assetId, visual: scene.visual },
        parameters: visualParams,
        outputs: [{ path: imgRel, sha256: imgDig }],
      });
    }

    const wavRel = `assets/audio/${scene.id}.wav`;
    const wavDig = await verifyFile(wavRel);
    if (wavDig && checkWavContent(projectDir, wavRel)) {
      voiceDigests.set(scene.id, wavDig);
      records.set(`voice:${scene.id}`, {
        id: `voice:${scene.id}`,
        step: 'voice',
        shotId: scene.id,
        status: 'completed',
        generatorVersion: INCREMENTAL_GENERATOR_VERSION,
        dependencies: [],
        dependencyHashes: {},
        inputs: { narration: scene.narration },
        parameters: speechParams,
        outputs: [{ path: wavRel, sha256: wavDig }],
      });
    }

    const clipRel = clipRelPath(scene.id);
    const clipDig = await verifyFile(clipRel);
    if (
      clipDig &&
      imgDig &&
      wavDig &&
      checkNonEmptyMediaContent(projectDir, clipRel)
    ) {
      clipDigests.set(scene.id, clipDig);
      records.set(`clip:${scene.id}`, {
        id: `clip:${scene.id}`,
        step: 'clip',
        shotId: scene.id,
        status: 'completed',
        generatorVersion: INCREMENTAL_GENERATOR_VERSION,
        dependencies: [`image:${scene.id}`, `voice:${scene.id}`],
        dependencyHashes: {
          [`image:${scene.id}`]: imgDig,
          [`voice:${scene.id}`]: wavDig,
        },
        inputs: { durationMs: scene.durationMs },
        parameters: clipParams,
        outputs: [{ path: clipRel, sha256: clipDig }],
      });
    }
  }

  const allVoicesVerified = reconstructedScript.scenes.every((s) => voiceDigests.has(s.id));
  const srtDig = await verifyFile(SUBTITLES_SRT_REL);
  if (allVoicesVerified && srtDig && checkSrtContent(projectDir, SUBTITLES_SRT_REL)) {
    const depHashes: Record<string, CasDigest> = {};
    for (const s of reconstructedScript.scenes) {
      depHashes[`voice:${s.id}`] = voiceDigests.get(s.id)!;
    }
    records.set('captions', {
      id: 'captions',
      step: 'captions',
      status: 'completed',
      generatorVersion: INCREMENTAL_GENERATOR_VERSION,
      dependencies: reconstructedScript.scenes.map((s) => `voice:${s.id}`),
      dependencyHashes: depHashes,
      inputs: {
        orderedShots: reconstructedScript.scenes.map((s) => ({
          id: s.id,
          narration: s.narration,
          durationMs: s.durationMs,
        })),
      },
      parameters: { format: 'srt' },
      outputs: [{ path: SUBTITLES_SRT_REL, sha256: srtDig }],
    });
  }

  const allImagesVerified = reconstructedScript.scenes.every((s) => imageDigests.has(s.id));
  if (allImagesVerified && allVoicesVerified && srtDig && manifestOk) {
    const depHashes: Record<string, CasDigest> = { captions: srtDig };
    for (const s of reconstructedScript.scenes) {
      depHashes[`image:${s.id}`] = imageDigests.get(s.id)!;
      depHashes[`voice:${s.id}`] = voiceDigests.get(s.id)!;
    }
    records.set('manifest', {
      id: 'manifest',
      step: 'manifest',
      status: 'completed',
      generatorVersion: INCREMENTAL_GENERATOR_VERSION,
      dependencies: [
        ...reconstructedScript.scenes.map((s) => `image:${s.id}`),
        ...reconstructedScript.scenes.map((s) => `voice:${s.id}`),
        'captions',
      ],
      dependencyHashes: depHashes,
      inputs: {
        topic: reconstructedScript.topic,
        orderedShotIds: reconstructedScript.scenes.map((s) => s.id),
        shots: reconstructedScript.scenes,
      },
      parameters: { version: 1 },
      outputs: [{ path: ASSET_MANIFEST_REL, sha256: manifestOk }],
    });
  }

  const allClipsVerified = reconstructedScript.scenes.every((s) => clipDigests.has(s.id));
  const finalDig = await verifyFile(FINAL_MP4_REL);
  let musicInput: { path: string; sha256: CasDigest } | null = null;
  let musicVolume: number | null = null;
  let musicVerified = true;
  if (reconstructedEdits?.music) {
    const musicDig = await verifyFile(reconstructedEdits.music.path);
    if (!musicDig) {
      musicVerified = false;
    } else {
      musicInput = { path: reconstructedEdits.music.path, sha256: musicDig };
      musicVolume = reconstructedEdits.music.volume ?? DEFAULT_MUSIC_VOLUME;
    }
  }

  if (
    musicVerified &&
    allClipsVerified &&
    srtDig &&
    manifestOk &&
    finalDig &&
    checkNonEmptyMediaContent(projectDir, FINAL_MP4_REL)
  ) {
    const depHashes: Record<string, CasDigest> = {
      captions: srtDig,
      manifest: manifestOk,
    };
    for (const s of reconstructedScript.scenes) {
      depHashes[`clip:${s.id}`] = clipDigests.get(s.id)!;
    }
    records.set('compose', {
      id: 'compose',
      step: 'compose',
      status: 'completed',
      generatorVersion: INCREMENTAL_GENERATOR_VERSION,
      dependencies: [
        ...reconstructedScript.scenes.map((s) => `clip:${s.id}`),
        'captions',
        'manifest',
      ],
      dependencyHashes: depHashes,
      inputs: {
        orderedShotIds: reconstructedScript.scenes.map((s) => s.id),
        music: musicInput,
      },
      parameters: {
        musicVolume,
        subtitleStyle: 'Hiragino Sans GB',
        ...(reconstructedEdits?.encoderSettings ?? {}),
      },
      outputs: [{ path: FINAL_MP4_REL, sha256: finalDig }],
    });
  }

  return records;
}

interface InternalPlan {
  preview: IncrementalPreview;
  meta: ProjectMetadata;
  baseScript: SmokeScript;
  baseSourceDigest: CasDigest;
  effectiveScript: SmokeScript;
  persistedEdits: PersistedIncrementalEdits;
  musicAbs?: string;
  musicSha256?: CasDigest;
  nodeSpecs: NodeSpec[];
  priorRecords: Map<string, IncrementalNodeRecord>;
}

function buildNodeSpecs(
  effectiveScript: SmokeScript,
  persistedEdits: PersistedIncrementalEdits,
  musicSha256?: CasDigest,
): NodeSpec[] {
  const specs: NodeSpec[] = [];
  const visualParams = {
    width: EXPLAINER_WIDTH,
    height: EXPLAINER_HEIGHT,
    ...(persistedEdits.visualSettings ?? {}),
  };
  const speechParams = {
    voice: 'Tingting',
    sampleRate: 44100,
    channels: 1,
    ...(persistedEdits.speechSettings ?? {}),
  };
  const clipParams = {
    width: EXPLAINER_WIDTH,
    height: EXPLAINER_HEIGHT,
    videoCodec: 'libx264',
    audioCodec: 'aac',
    ...(persistedEdits.encoderSettings ?? {}),
  };

  for (const scene of effectiveScript.scenes) {
    specs.push({
      nodeId: `image:${scene.id}`,
      step: 'image',
      shotId: scene.id,
      dependencies: [],
      inputs: { assetId: scene.assetId, visual: scene.visual },
      parameters: visualParams,
      expectedOutputs: [`assets/generated/${scene.id}_${scene.assetId}.ppm`],
      checkContent: checkPpmContent,
    });
    specs.push({
      nodeId: `voice:${scene.id}`,
      step: 'voice',
      shotId: scene.id,
      dependencies: [],
      inputs: { narration: scene.narration },
      parameters: speechParams,
      expectedOutputs: [`assets/audio/${scene.id}.wav`],
      checkContent: checkWavContent,
    });
  }

  for (const scene of effectiveScript.scenes) {
    specs.push({
      nodeId: `clip:${scene.id}`,
      step: 'clip',
      shotId: scene.id,
      dependencies: [`image:${scene.id}`, `voice:${scene.id}`],
      inputs: { durationMs: scene.durationMs },
      parameters: clipParams,
      expectedOutputs: [clipRelPath(scene.id)],
      checkContent: checkNonEmptyMediaContent,
    });
  }

  specs.push({
    nodeId: 'captions',
    step: 'captions',
    dependencies: effectiveScript.scenes.map((s) => `voice:${s.id}`),
    inputs: {
      orderedShots: effectiveScript.scenes.map((s) => ({
        id: s.id,
        narration: s.narration,
        durationMs: s.durationMs,
      })),
    },
    parameters: { format: 'srt' },
    expectedOutputs: [SUBTITLES_SRT_REL],
    checkContent: checkSrtContent,
  });

  specs.push({
    nodeId: 'manifest',
    step: 'manifest',
    dependencies: [
      ...effectiveScript.scenes.map((s) => `image:${s.id}`),
      ...effectiveScript.scenes.map((s) => `voice:${s.id}`),
      'captions',
    ],
    inputs: {
      topic: effectiveScript.topic,
      orderedShotIds: effectiveScript.scenes.map((s) => s.id),
      shots: effectiveScript.scenes,
    },
    parameters: { version: 1 },
    expectedOutputs: [ASSET_MANIFEST_REL],
    checkContent: checkManifestContent,
  });

  specs.push({
    nodeId: 'compose',
    step: 'compose',
    dependencies: [
      ...effectiveScript.scenes.map((s) => `clip:${s.id}`),
      'captions',
      'manifest',
    ],
    inputs: {
      orderedShotIds: effectiveScript.scenes.map((s) => s.id),
      music: persistedEdits.music
        ? { path: persistedEdits.music.path, sha256: musicSha256 }
        : null,
    },
    parameters: {
      musicVolume: persistedEdits.music
        ? (persistedEdits.music.volume ?? DEFAULT_MUSIC_VOLUME)
        : null,
      subtitleStyle: 'Hiragino Sans GB',
      ...(persistedEdits.encoderSettings ?? {}),
    },
    expectedOutputs: [FINAL_MP4_REL],
    checkContent: checkNonEmptyMediaContent,
  });

  return specs;
}

function combineOutputDigests(outputs: StageOutputRecord[]): CasDigest {
  if (outputs.length === 1) {
    return outputs[0]!.sha256;
  }
  return sha256String(canonicalJson(outputs));
}

async function evaluateNodeAgainstDisk(
  projectDir: string,
  spec: NodeSpec,
  priorRecord: IncrementalNodeRecord | undefined,
  resolvedDepDigests: Map<string, CasDigest>,
  depActions: Map<string, IncrementalAction>,
  resolveConditional = false,
): Promise<{
  action: IncrementalAction;
  reason: string;
  verifiedOutputDigest?: CasDigest;
}> {
  if (!priorRecord) {
    return { action: 'rebuild', reason: 'no verified index record' };
  }
  if (priorRecord.generatorVersion !== INCREMENTAL_GENERATOR_VERSION) {
    return { action: 'rebuild', reason: 'generator version changed' };
  }
  if (canonicalJson(priorRecord.inputs) !== canonicalJson(spec.inputs)) {
    return { action: 'rebuild', reason: 'inputs changed' };
  }
  if (canonicalJson(priorRecord.parameters) !== canonicalJson(spec.parameters)) {
    return { action: 'rebuild', reason: 'parameters changed' };
  }
  if (canonicalJson(priorRecord.dependencies) !== canonicalJson(spec.dependencies)) {
    return { action: 'rebuild', reason: 'dependency graph changed' };
  }
  if (
    priorRecord.outputs.length !== spec.expectedOutputs.length ||
    priorRecord.outputs.some((o, idx) => o.path !== spec.expectedOutputs[idx])
  ) {
    return { action: 'rebuild', reason: 'expected output paths changed' };
  }

  // Verify current files on disk
  for (const out of priorRecord.outputs) {
    let abs: string;
    try {
      abs = assertSafeProjectRelPathReadOnly(projectDir, out.path, 'incremental');
    } catch {
      return { action: 'rebuild', reason: `output missing or unsafe: ${out.path}` };
    }
    const actualSha = await hashFile(abs);
    if (actualSha !== out.sha256) {
      return { action: 'rebuild', reason: `output hash mismatch: ${out.path}` };
    }
    if (!spec.checkContent(projectDir, out.path)) {
      return { action: 'rebuild', reason: `output failed content check: ${out.path}` };
    }
  }

  // Check dependencies
  const pendingDeps: string[] = [];
  for (const depId of spec.dependencies) {
    const depAction = depActions.get(depId);
    if (!resolveConditional && (depAction === 'rebuild' || depAction === 'conditional')) {
      pendingDeps.push(depId);
      continue;
    }
    const depHash = resolvedDepDigests.get(depId);
    if (!depHash || priorRecord.dependencyHashes[depId] !== depHash) {
      return { action: 'rebuild', reason: `dependency hash mismatch: ${depId}` };
    }
  }

  if (pendingDeps.length > 0) {
    return {
      action: 'conditional',
      reason: `depends on rebuilding upstream: ${pendingDeps.join(', ')}`,
    };
  }

  return {
    action: 'reuse',
    reason: 'inputs, parameters, dependencies, and outputs verified',
    verifiedOutputDigest: combineOutputDigests(priorRecord.outputs),
  };
}

export async function loadEffectiveScriptReadOnly(
  projectDir: string,
): Promise<{
  script: SmokeScript;
  priorEdits: PersistedIncrementalEdits | null;
  baseSourceDigest: CasDigest;
}> {
  const { baseScript, baseSourceDigest } = await computeBaseSourceDigest(projectDir);
  const priorEdits = loadPriorEditsReadOnly(projectDir);
  const { script } = applyIncrementalEditsToScript(baseScript, {}, priorEdits);
  return { script, priorEdits, baseSourceDigest };
}

export async function planIncrementalBuild(
  projectDir: string,
  edit: IncrementalEditRequest,
  planOptions?: IncrementalPlanOptions,
): Promise<InternalPlan & { nodeQuotes: Map<string, CostQuote | null>; nodeInputHashes: Map<string, CasDigest> }> {
  const warnings: string[] = [];
  if (fs.existsSync(path.join(projectDir, JOURNAL_REL))) {
    warnings.push('Interrupted incremental publication journal detected; execution will recover prior state first.');
  }

  const meta = loadProjectMetadata(projectDir);
  const { baseScript, baseSourceDigest } = await computeBaseSourceDigest(projectDir);
  const priorEdits = loadPriorEditsReadOnly(projectDir);
  const { script: effectiveScript, persisted: persistedEdits } = applyIncrementalEditsToScript(
    baseScript,
    edit,
    priorEdits,
  );

  let musicAbs: string | undefined;
  let musicSha256: CasDigest | undefined;
  if (persistedEdits.music) {
    const vol = persistedEdits.music.volume ?? DEFAULT_MUSIC_VOLUME;
    if (typeof vol !== 'number' || !Number.isFinite(vol) || vol <= 0 || vol > 2) {
      throw new SmokeMediaError(`Invalid music volume: ${String(vol)}.`);
    }
    musicAbs = assertSafeProjectRelPathReadOnly(projectDir, persistedEdits.music.path, 'compose');
    const wavInfo = inspectWavFile(musicAbs);
    if (wavInfo.peakAmplitude < 100 || wavInfo.durationMs <= 0) {
      throw new SmokeMediaError(`Music file "${persistedEdits.music.path}" is silent or invalid.`);
    }
    musicSha256 = await hashFile(musicAbs);
  }

  // Load or reconstruct dependency index
  let indexStatus: IncrementalIndexStatus = 'untrusted';
  let priorRecords = new Map<string, IncrementalNodeRecord>();
  const indexAbs = path.join(projectDir, DEPENDENCY_INDEX_JSON_REL);
  let indexSha256: CasDigest | null = null;

  if (fs.existsSync(indexAbs)) {
    try {
      const safeIndexAbs = assertSafeProjectRelPathReadOnly(
        projectDir,
        DEPENDENCY_INDEX_JSON_REL,
        'incremental',
      );
      indexSha256 = await hashFile(safeIndexAbs);
      const parsed = JSON.parse(fs.readFileSync(safeIndexAbs, 'utf8')) as unknown;
      const checked = validateIndexRecordShape(
        parsed,
        meta,
        baseSourceDigest,
        projectDir,
        indexSha256,
      );
      if (checked.ok) {
        indexStatus = 'valid';
        for (const node of checked.index.nodes) {
          priorRecords.set(node.id, node);
        }
      } else {
        warnings.push(`Dependency index untrusted (${checked.reason}); ignoring index and attempting safe reconstruction.`);
      }
    } catch {
      warnings.push('Dependency index is malformed or unreadable; ignoring index and attempting safe reconstruction.');
    }
  } else {
    warnings.push('Dependency index is missing; attempting safe reconstruction from verified history.');
  }

  if (indexStatus !== 'valid') {
    priorRecords = await reconstructIndexFromVerifiedHistory(projectDir, meta, baseScript);
    if (priorRecords.size > 0) {
      indexStatus = 'reconstructed';
    }
  }

  const nodeSpecs = buildNodeSpecs(effectiveScript, persistedEdits, musicSha256);
  const depActions = new Map<string, IncrementalAction>();
  const resolvedDepDigests = new Map<string, CasDigest>();
  const steps: IncrementalPlannedStep[] = [];

  for (const spec of nodeSpecs) {
    const evalRes = await evaluateNodeAgainstDisk(
      projectDir,
      spec,
      priorRecords.get(spec.nodeId),
      resolvedDepDigests,
      depActions,
    );
    depActions.set(spec.nodeId, evalRes.action);
    if (evalRes.verifiedOutputDigest) {
      resolvedDepDigests.set(spec.nodeId, evalRes.verifiedOutputDigest);
    }
    steps.push({
      nodeId: spec.nodeId,
      step: spec.step,
      ...(spec.shotId !== undefined ? { shotId: spec.shotId } : {}),
      action: evalRes.action,
      reason: evalRes.reason,
      dependencies: spec.dependencies,
      outputs: spec.expectedOutputs,
    });
  }

  // Compute confirmation digest binding HEAD, request, and file evidence
  const evidencePaths = new Set<string>([
    SCRIPT_JSON_REL,
    INCREMENTAL_EDITS_JSON_REL,
    DEPENDENCY_INDEX_JSON_REL,
    ASSET_MANIFEST_REL,
    SUBTITLES_SRT_REL,
    FINAL_MP4_REL,
  ]);
  for (const spec of nodeSpecs) {
    for (const out of spec.expectedOutputs) {
      evidencePaths.add(out);
    }
  }
  if (persistedEdits.music) {
    evidencePaths.add(persistedEdits.music.path);
  }
  const fileEvidence: Record<string, string> = {};
  for (const rel of [...evidencePaths].sort()) {
    const abs = path.join(projectDir, rel);
    if (!fs.existsSync(abs)) {
      fileEvidence[rel] = 'missing';
    } else {
      try {
        const safe = assertSafeProjectRelPathReadOnly(projectDir, rel, 'incremental');
        fileEvidence[rel] = await hashFile(safe);
      } catch {
        fileEvidence[rel] = 'unsafe';
      }
    }
  }

  // Compute budget quotes for all planned steps (read-only)
  const policy = loadBudgetPolicy(projectDir);
  const ledger = loadCostLedger(projectDir);
  const adapter =
    planOptions?.costAdapter ?? createDefaultCostProviderAdapter(policy.currency);

  const nodeQuotes = new Map<string, CostQuote | null>();
  const nodeInputHashes = new Map<string, CasDigest>();
  const budgetQuoteItems: Array<{ nodeId: string; quote: CostQuote | null }> = [];
  const plannedByNodeId = new Map(steps.map((s) => [s.nodeId, s]));

  for (const spec of nodeSpecs) {
    const planned = plannedByNodeId.get(spec.nodeId)!;
    const inputHash = sha256String(
      canonicalJson({
        nodeId: spec.nodeId,
        step: spec.step,
        inputs: spec.inputs,
        parameters: spec.parameters,
        dependencies: spec.dependencies,
      }),
    );
    nodeInputHashes.set(spec.nodeId, inputHash);
    if (planned.action === 'reuse') {
      nodeQuotes.set(spec.nodeId, null);
      budgetQuoteItems.push({ nodeId: spec.nodeId, quote: null });
    } else {
      const quote = adapter.quote({
        projectId: meta.id,
        operation: `incremental:${spec.step}`,
        nodeId: spec.nodeId,
        ...(spec.shotId !== undefined ? { shotId: spec.shotId } : {}),
        inputHash,
      });
      nodeQuotes.set(spec.nodeId, quote);
      budgetQuoteItems.push({ nodeId: spec.nodeId, quote });
    }
  }

  const budget = evaluateBudgetSummary({
    policy,
    ledger,
    items: budgetQuoteItems,
  });

  const priorSettledByNode = nodeSpecs.map((spec) => {
    const inputHash = nodeInputHashes.get(spec.nodeId)!;
    const priorSettledIds = findPriorAttempts(ledger, {
      projectId: meta.id,
      operation: `incremental:${spec.step}`,
      nodeId: spec.nodeId,
      inputHash,
    })
      .filter((a) => a.status === 'settled')
      .map((a) => a.attemptId)
      .sort();
    return { nodeId: spec.nodeId, priorSettledIds };
  });

  const digest = sha256String(
    canonicalJson({
      version: 2,
      projectId: meta.id,
      workflowId: meta.workflowId,
      workflowCommit: meta.workflowCommit,
      headSnapshotId: meta.headSnapshotId,
      baseSourceDigest,
      persistedEdits,
      indexStatus,
      warnings,
      fileEvidence,
      steps: steps.map((s) => ({ nodeId: s.nodeId, action: s.action })),
      policy: { currency: policy.currency, limit: policy.limit },
      quotes: budgetQuoteItems.map(({ nodeId, quote }) => ({
        nodeId,
        quote: quote
          ? {
              provider: quote.provider,
              model: quote.model,
              currency: quote.currency,
              unitRate: quote.unitRate,
              estimate: quote.estimate,
            }
          : null,
      })),
      priorSettledByNode,
      budgetEstimate: budget.estimate,
    }),
  );

  return {
    preview: {
      digest,
      baseSnapshotId: meta.headSnapshotId,
      indexStatus,
      steps,
      warnings,
      budget,
    },
    meta,
    baseScript,
    baseSourceDigest,
    effectiveScript,
    persistedEdits,
    ...(musicAbs !== undefined ? { musicAbs } : {}),
    ...(musicSha256 !== undefined ? { musicSha256 } : {}),
    nodeSpecs,
    priorRecords,
    nodeQuotes,
    nodeInputHashes,
  };
}

export async function runIncrementalExecution(params: {
  projectDir: string;
  cas: CasStore;
  workflow: WorkflowSpec;
  edit: IncrementalEditRequest;
  expectedDigest: CasDigest;
  maxTransientRetries: number;
  isTransientError: (err: unknown) => boolean;
  options?: IncrementalOptions;
}): Promise<IncrementalExecuteResult> {
  const {
    projectDir,
    cas,
    workflow,
    edit,
    expectedDigest,
    maxTransientRetries,
    isTransientError,
    options,
  } = params;

  // Recover any interrupted publication journal and ledger attempts first
  recoverIncrementalJournal(projectDir);
  const policy = loadBudgetPolicy(projectDir);
  const adapter =
    options?.costAdapter ?? createDefaultCostProviderAdapter(policy.currency);
  await recoverLedgerAttempts(projectDir, adapter);

  const plan = await planIncrementalBuild(projectDir, edit, { costAdapter: adapter });
  if (plan.preview.digest !== expectedDigest) {
    throw new StalePlanError(
      `Incremental plan is stale (expected digest ${expectedDigest}, got ${plan.preview.digest}). Re-run previewIncremental before executing.`,
      { budget: plan.preview.budget },
    );
  }
  if (!plan.preview.budget.allowed) {
    throwBudgetBlockedError(plan.preview.budget);
  }

  // Whole-plan reservation before the first billable call
  const ledger = loadCostLedger(projectDir);
  const reservedAttemptByNode = new Map<string, string>();
  const runAttemptIds = new Set<string>();
  const approvedEstimate = plan.preview.budget.estimate;
  let reservedCount = 0;
  for (const spec of plan.nodeSpecs) {
    const quote = plan.nodeQuotes.get(spec.nodeId) ?? null;
    if (quote && (quote.estimate === null || quote.estimate > 0)) {
      const attempt = createReservationAttempt({
        projectId: plan.meta.id,
        operation: `incremental:${spec.step}`,
        nodeId: spec.nodeId,
        ...(spec.shotId !== undefined ? { shotId: spec.shotId } : {}),
        inputHash: plan.nodeInputHashes.get(spec.nodeId)!,
        quote,
      });
      ledger.attempts.push(attempt);
      reservedAttemptByNode.set(spec.nodeId, attempt.attemptId);
      runAttemptIds.add(attempt.attemptId);
      reservedCount += 1;
    }
  }
  if (reservedCount > 0) {
    saveCostLedger(projectDir, ledger);
  }

  const runCommand = options?.deps?.runCommand ?? defaultRunCommand;
  let cachedTools: ToolPaths | undefined;
  let cachedFfmpegBin: string | undefined;

  const getTools = (): { tools: ToolPaths; ffmpegBin: string } => {
    if (!cachedTools) {
      const pathEnv = options?.pathEnv ?? process.env.PATH ?? '';
      cachedTools = resolveTools(pathEnv, options?.deps?.which);
      const encoderListing = options?.deps?.encoders
        ? options.deps.encoders(cachedTools.ffmpeg)
        : readEncoderList(cachedTools.ffmpeg);
      assertRequiredEncoders(encoderListing);
      cachedFfmpegBin = resolveSubtitleFfmpeg(
        cachedTools.ffmpeg,
        runCommand,
        options?.deps?.filters,
      );
    }
    return { tools: cachedTools, ffmpegBin: cachedFfmpegBin! };
  };

  const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const stageDirRel = `${STAGE_ROOT_REL}/${runId}`;
  const stageDirAbs = path.join(projectDir, stageDirRel);
  const workDirAbs = path.join(stageDirAbs, 'work');
  const stagedFiles = new Map<string, string>(); // relPath -> absPath in stageDir

  const resolveInputAbs = (relPath: string): string => {
    const staged = stagedFiles.get(relPath);
    if (staged) return staged;
    return assertSafeProjectRelPathReadOnly(projectDir, relPath, 'incremental');
  };

  const executedSteps: IncrementalExecutedStep[] = [];
  const callCounts: Record<string, number> = {};
  const newNodeRecords: IncrementalNodeRecord[] = [];
  const resolvedDepDigests = new Map<string, CasDigest>();
  const resolvedDepActions = new Map<string, IncrementalAction>();
  const wavDurationByShot = new Map<string, number>();

  const sceneById = new Map(plan.effectiveScript.scenes.map((s) => [s.id, s]));

  try {
    fs.mkdirSync(workDirAbs, { recursive: true });

    const plannedByNode = new Map(plan.preview.steps.map((s) => [s.nodeId, s]));
    let anyRebuilt = false;

    for (const spec of plan.nodeSpecs) {
      const planned = plannedByNode.get(spec.nodeId)!;
      const priorRecord = plan.priorRecords.get(spec.nodeId);

      // Re-evaluate conditional nodes using the exact same invalidation rule now that dependencies are resolved
      let finalAction: 'reuse' | 'rebuild';
      let finalReason = planned.reason;

      if (planned.action === 'reuse') {
        finalAction = 'reuse';
      } else if (planned.action === 'conditional') {
        const reeval = await evaluateNodeAgainstDisk(
          projectDir,
          spec,
          priorRecord,
          resolvedDepDigests,
          resolvedDepActions,
          true,
        );
        if (reeval.action === 'reuse') {
          finalAction = 'reuse';
          finalReason = 'upstream produced identical bytes; reused';
        } else {
          finalAction = 'rebuild';
          finalReason = reeval.reason;
        }
      } else {
        finalAction = 'rebuild';
      }

      if (finalAction === 'reuse') {
        const skippedAttemptId = reservedAttemptByNode.get(spec.nodeId);
        if (skippedAttemptId !== undefined) {
          releaseAttempt(projectDir, ledger, skippedAttemptId, 'skipped_reuse');
          reservedAttemptByNode.delete(spec.nodeId);
        }
        const record = priorRecord!;
        resolvedDepActions.set(spec.nodeId, 'reuse');
        resolvedDepDigests.set(spec.nodeId, combineOutputDigests(record.outputs));
        newNodeRecords.push(record);
        callCounts[spec.nodeId] = 0;
        executedSteps.push({
          nodeId: spec.nodeId,
          step: spec.step,
          ...(spec.shotId !== undefined ? { shotId: spec.shotId } : {}),
          action: 'reuse',
          reason: finalReason,
          attempts: 0,
          outputs: record.outputs,
        });
        if (spec.step === 'voice' && spec.shotId) {
          const wavAbs = resolveInputAbs(record.outputs[0]!.path);
          wavDurationByShot.set(spec.shotId, inspectWavFile(wavAbs).durationMs);
        }
        continue;
      }

      // Execute rebuild with bounded transient retries
      anyRebuilt = true;
      const maxAttempts = 1 + maxTransientRetries;
      let attempts = 0;
      let outputs: StageOutputRecord[] = [];
      const nodeQuote = plan.nodeQuotes.get(spec.nodeId) ?? null;
      const isBillableNode =
        nodeQuote !== null && (nodeQuote.estimate === null || nodeQuote.estimate > 0);
      let reusableAttemptId: string | undefined;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        attempts = attempt;
        let currentAttemptId: string | undefined;

        if (isBillableNode && nodeQuote) {
          if (attempt === 1 && reservedAttemptByNode.has(spec.nodeId)) {
            currentAttemptId = reservedAttemptByNode.get(spec.nodeId)!;
            reservedAttemptByNode.delete(spec.nodeId);
          } else if (reusableAttemptId !== undefined) {
            currentAttemptId = reusableAttemptId;
            reusableAttemptId = undefined;
          } else {
            // Distinct billable retry needs a new attempt ID, approved-spend check, and fresh budget admission check
            const retrySummary = evaluateBudgetSummary({
              policy,
              ledger,
              items: [{ nodeId: spec.nodeId, quote: nodeQuote }],
            });
            if (!retrySummary.allowed) {
              throwBudgetBlockedError(retrySummary, {
                nodeId: spec.nodeId,
                step: spec.step,
                ...(spec.shotId !== undefined ? { shotId: spec.shotId } : {}),
              });
            }
            const retryEstimate = nodeQuote.estimate === null ? null : Math.ceil(nodeQuote.estimate);
            if (approvedEstimate !== null && retryEstimate !== null) {
              let committedRunSpend = 0;
              for (const a of ledger.attempts) {
                if (!runAttemptIds.has(a.attemptId) || a.status === 'released') {
                  continue;
                }
                const amt = a.status === 'settled' ? a.amount : a.estimatedAmount;
                if (amt !== null) {
                  committedRunSpend += amt;
                }
              }
              if (committedRunSpend + retryEstimate > approvedEstimate) {
                throw new StalePlanError(
                  `Retry for node "${spec.nodeId}" would exceed confirmed plan estimate (${committedRunSpend + retryEstimate} > ${approvedEstimate}); reconfirmation required.`,
                  {
                    budget: retrySummary,
                    nodeId: spec.nodeId,
                    step: spec.step,
                    ...(spec.shotId !== undefined ? { shotId: spec.shotId } : {}),
                  },
                );
              }
            }
            const retryAttempt = createReservationAttempt({
              projectId: plan.meta.id,
              operation: `incremental:${spec.step}`,
              nodeId: spec.nodeId,
              ...(spec.shotId !== undefined ? { shotId: spec.shotId } : {}),
              inputHash: plan.nodeInputHashes.get(spec.nodeId)!,
              quote: nodeQuote,
            });
            ledger.attempts.push(retryAttempt);
            runAttemptIds.add(retryAttempt.attemptId);
            saveCostLedger(projectDir, ledger);
            currentAttemptId = retryAttempt.attemptId;
          }
          markAttemptDispatching(projectDir, ledger, currentAttemptId);
        }

        try {
          options?.hooks?.onNodeExecute?.(spec.nodeId, spec.step, spec.shotId);
          const outRel = spec.expectedOutputs[0]!;
          const outAbs = path.join(stageDirAbs, 'files', outRel);
          fs.mkdirSync(path.dirname(outAbs), { recursive: true });

          if (spec.step === 'image') {
            const scene = sceneById.get(spec.shotId!)!;
            generateShotImage({
              outPath: outAbs,
              assetId: scene.assetId,
              visual: scene.visual,
              width: EXPLAINER_WIDTH,
              height: EXPLAINER_HEIGHT,
            });
          } else if (spec.step === 'voice') {
            const scene = sceneById.get(spec.shotId!)!;
            const { tools } = getTools();
            const wavInfo = generateShotVoice({
              text: scene.narration,
              outWavPath: outAbs,
              ffmpeg: tools.ffmpeg,
              runCommand,
              workDir: workDirAbs,
              ...(options?.deps?.synthesizeSpeech !== undefined
                ? { synthesizeSpeech: options.deps.synthesizeSpeech }
                : {}),
            });
            wavDurationByShot.set(scene.id, wavInfo.durationMs);
          } else if (spec.step === 'clip') {
            const scene = sceneById.get(spec.shotId!)!;
            const { ffmpegBin } = getTools();
            const imageAbs = resolveInputAbs(`assets/generated/${scene.id}_${scene.assetId}.ppm`);
            const audioAbs = resolveInputAbs(`assets/audio/${scene.id}.wav`);
            const wavDur =
              wavDurationByShot.get(scene.id) ?? inspectWavFile(audioAbs).durationMs;
            const effectiveDurationMs = Math.max(scene.durationMs, wavDur + 300);
            renderShotClip({
              shotId: scene.id,
              imageAbs,
              audioAbs,
              clipAbs: outAbs,
              durationMs: effectiveDurationMs,
              ffmpegBin,
              runCommand,
            });
          } else if (spec.step === 'captions') {
            const shots: AssetManifestShot[] = [];
            let cursorMs = 0;
            for (const scene of plan.effectiveScript.scenes) {
              const audioAbs = resolveInputAbs(`assets/audio/${scene.id}.wav`);
              const wavDur =
                wavDurationByShot.get(scene.id) ?? inspectWavFile(audioAbs).durationMs;
              const durationMs = Math.max(scene.durationMs, wavDur + 300);
              const startMs = cursorMs;
              const endMs = startMs + durationMs;
              cursorMs = endMs;
              shots.push({
                id: scene.id,
                asset_id: scene.assetId,
                narration: scene.narration,
                visual: scene.visual,
                image: `assets/generated/${scene.id}_${scene.assetId}.ppm`,
                audio: `assets/audio/${scene.id}.wav`,
                audio_duration_ms: wavDur,
                start_ms: startMs,
                end_ms: endMs,
                duration_ms: durationMs,
              });
            }
            fs.writeFileSync(outAbs, buildSrtContent(shots), 'utf8');
          } else if (spec.step === 'manifest') {
            const shots: AssetManifestShot[] = [];
            let cursorMs = 0;
            for (const scene of plan.effectiveScript.scenes) {
              const audioAbs = resolveInputAbs(`assets/audio/${scene.id}.wav`);
              const wavDur =
                wavDurationByShot.get(scene.id) ?? inspectWavFile(audioAbs).durationMs;
              const durationMs = Math.max(scene.durationMs, wavDur + 300);
              const startMs = cursorMs;
              const endMs = startMs + durationMs;
              cursorMs = endMs;
              shots.push({
                id: scene.id,
                asset_id: scene.assetId,
                narration: scene.narration,
                visual: scene.visual,
                image: `assets/generated/${scene.id}_${scene.assetId}.ppm`,
                audio: `assets/audio/${scene.id}.wav`,
                audio_duration_ms: wavDur,
                start_ms: startMs,
                end_ms: endMs,
                duration_ms: durationMs,
              });
            }
            const manifest: AssetManifest = {
              topic: plan.effectiveScript.topic,
              subtitles: SUBTITLES_SRT_REL,
              total_duration_ms: cursorMs,
              shots,
            };
            fs.writeFileSync(outAbs, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
          } else if (spec.step === 'compose') {
            const { tools, ffmpegBin } = getTools();
            const clipPaths = plan.effectiveScript.scenes.map((s) =>
              resolveInputAbs(clipRelPath(s.id)),
            );
            const srtAbs = resolveInputAbs(SUBTITLES_SRT_REL);
            composeFinalVideo({
              clipPaths,
              srtAbs,
              outAbs,
              workDir: workDirAbs,
              ffmpegBin,
              ffprobeBin: tools.ffprobe,
              runCommand,
              ...(plan.musicAbs !== undefined ? { musicAbs: plan.musicAbs } : {}),
              ...(plan.persistedEdits.music?.volume !== undefined
                ? { musicVolume: plan.persistedEdits.music.volume }
                : {}),
            });
          }

          if (currentAttemptId !== undefined) {
            settleAttempt(projectDir, ledger, currentAttemptId);
          }

          stagedFiles.set(outRel, outAbs);
          outputs = [{ path: outRel, sha256: await hashFile(outAbs) }];
          break;
        } catch (err) {
          if (currentAttemptId !== undefined) {
            const currentAttempt = ledger.attempts.find((a) => a.attemptId === currentAttemptId);
            if (currentAttempt && currentAttempt.status === 'dispatching') {
              const errRec =
                typeof err === 'object' && err !== null
                  ? (err as Record<string, unknown>)
                  : undefined;
              const errCode = typeof errRec?.code === 'string' ? errRec.code : undefined;
              if (errRec?.providerCharged === false) {
                releaseAttempt(projectDir, ledger, currentAttemptId, errCode ?? 'unsent');
              } else if (errRec?.providerCharged === true) {
                settleAttempt(projectDir, ledger, currentAttemptId);
              } else if (nodeQuote?.deduplicatable === true && attempt < maxAttempts && isTransientError(err)) {
                reusableAttemptId = currentAttemptId;
              } else {
                // Ambiguous dispatch failure / timeout / crash: retain hold and block resubmission
                markAttemptReconciliationRequired(
                  projectDir,
                  ledger,
                  currentAttemptId,
                  errCode ?? 'ambiguous_dispatch',
                );
                const blockedSummary = evaluateBudgetSummary({
                  policy,
                  ledger,
                  items: [{ nodeId: spec.nodeId, quote: nodeQuote }],
                  blockingReconciliation: true,
                });
                throw new ReconciliationRequiredError(
                  `Node "${spec.nodeId}" failed after dispatch; hold retained pending reconciliation (attempt ${currentAttemptId}).`,
                  {
                    budget: blockedSummary,
                    nodeId: spec.nodeId,
                    step: spec.step,
                    ...(spec.shotId !== undefined ? { shotId: spec.shotId } : {}),
                    attemptId: currentAttemptId,
                  },
                  { cause: err },
                );
              }
            }
          }
          if (attempt < maxAttempts && isTransientError(err)) {
            continue;
          }
          throw err;
        }
      }

      const depHashes: Record<string, CasDigest> = {};
      for (const depId of spec.dependencies) {
        depHashes[depId] = resolvedDepDigests.get(depId)!;
      }

      const record: IncrementalNodeRecord = {
        id: spec.nodeId,
        step: spec.step,
        ...(spec.shotId !== undefined ? { shotId: spec.shotId } : {}),
        status: 'completed',
        generatorVersion: INCREMENTAL_GENERATOR_VERSION,
        dependencies: spec.dependencies,
        dependencyHashes: depHashes,
        inputs: spec.inputs,
        parameters: spec.parameters,
        outputs,
      };
      newNodeRecords.push(record);
      resolvedDepActions.set(spec.nodeId, 'rebuild');
      resolvedDepDigests.set(spec.nodeId, combineOutputDigests(outputs));
      callCounts[spec.nodeId] = attempts;
      executedSteps.push({
        nodeId: spec.nodeId,
        step: spec.step,
        ...(spec.shotId !== undefined ? { shotId: spec.shotId } : {}),
        action: 'rebuild',
        reason: finalReason,
        attempts,
        outputs,
      });
    }

    const outputHashes: Record<string, CasDigest> = {};
    for (const rec of newNodeRecords) {
      for (const out of rec.outputs) {
        outputHashes[out.path] = out.sha256;
      }
    }

    // If nothing needed rebuilding AND index was already valid, no workspace write or snapshot needed!
    if (!anyRebuilt && plan.preview.indexStatus === 'valid') {
      fs.rmSync(stageDirAbs, { recursive: true, force: true });
      return {
        digest: plan.preview.digest,
        baseSnapshotId: plan.meta.headSnapshotId,
        snapshot: null,
        indexStatus: plan.preview.indexStatus,
        steps: executedSteps,
        warnings: plan.preview.warnings,
        callCounts,
        outputHashes,
      };
    }

    // Stage metadata files: scene_plan.json, incremental_edits.json, dependency_index.json
    const updatedAt = new Date().toISOString();
    const derivedPlan = deriveScenePlan(plan.effectiveScript);
    const planOutAbs = path.join(stageDirAbs, 'files', SCENE_PLAN_JSON_REL);
    fs.mkdirSync(path.dirname(planOutAbs), { recursive: true });
    fs.writeFileSync(
      planOutAbs,
      `${JSON.stringify(
        {
          topic: derivedPlan.topic,
          total_duration_ms: derivedPlan.totalDurationMs,
          scenes: derivedPlan.scenes.map((scene) => ({
            id: scene.id,
            start_ms: scene.startMs,
            end_ms: scene.endMs,
            duration_ms: scene.durationMs,
            asset_id: scene.assetId,
            narration: scene.narration,
            visual: scene.visual,
          })),
        },
        null,
        2,
      )}\n`,
    );
    stagedFiles.set(SCENE_PLAN_JSON_REL, planOutAbs);

    const editsOutAbs = path.join(stageDirAbs, 'files', INCREMENTAL_EDITS_JSON_REL);
    fs.mkdirSync(path.dirname(editsOutAbs), { recursive: true });
    fs.writeFileSync(editsOutAbs, `${JSON.stringify(plan.persistedEdits, null, 2)}\n`);
    stagedFiles.set(INCREMENTAL_EDITS_JSON_REL, editsOutAbs);

    const newIndex: DependencyIndex = {
      version: 1,
      workflowId: plan.meta.workflowId,
      workflowCommit: plan.meta.workflowCommit,
      baseSnapshotId: plan.meta.headSnapshotId,
      baseSourceDigest: plan.baseSourceDigest,
      updatedAt,
      nodes: newNodeRecords,
    };
    const indexOutAbs = path.join(stageDirAbs, 'files', DEPENDENCY_INDEX_JSON_REL);
    fs.mkdirSync(path.dirname(indexOutAbs), { recursive: true });
    fs.writeFileSync(indexOutAbs, `${JSON.stringify(newIndex, null, 2)}\n`);
    stagedFiles.set(DEPENDENCY_INDEX_JSON_REL, indexOutAbs);

    // Journal workspace replacement so any failure restores prior files & metadata
    const backupRoot = path.join(stageDirAbs, 'backup');
    const backupPaths: string[] = [];
    const createdPaths: string[] = [];
    for (const rel of stagedFiles.keys()) {
      const targetAbs = path.join(projectDir, rel);
      if (fs.existsSync(targetAbs)) {
        const backupAbs = path.join(backupRoot, rel);
        fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
        fs.copyFileSync(targetAbs, backupAbs);
        backupPaths.push(rel);
      } else {
        createdPaths.push(rel);
      }
    }

    const journal: IncrementalJournal = {
      version: 1,
      status: 'applying',
      runId,
      stageDirRel,
      backupPaths,
      createdPaths,
      previousMetadata: plan.meta,
    };
    writeFileAtomic(path.join(projectDir, JOURNAL_REL), `${JSON.stringify(journal, null, 2)}\n`);

    if (options?.hooks?.onBeforeWorkspaceReplace) {
      await options.hooks.onBeforeWorkspaceReplace(projectDir);
    }

    let replacedCount = 0;
    for (const [rel, srcAbs] of stagedFiles.entries()) {
      const targetAbs = path.join(projectDir, rel);
      writeFileAtomic(targetAbs, fs.readFileSync(srcAbs));
      replacedCount += 1;
      if (replacedCount === 1 && options?.hooks?.onAfterPartialWorkspaceReplace) {
        await options.hooks.onAfterPartialWorkspaceReplace(projectDir);
      }
    }

    const lastStage = workflow.stages[workflow.stages.length - 1];
    const currentStageId = lastStage ? lastStage.id : plan.meta.currentStage;
    const snap: Snapshot = await prepareWorkspaceSnapshot(
      projectDir,
      cas,
      'auto:incremental',
      new Date(),
      {
        currentStage: currentStageId,
        parent: plan.meta.headSnapshotId,
        provenance: 'engine-incremental',
      },
    );

    const nextMeta: ProjectMetadata = {
      id: plan.meta.id,
      workflowId: plan.meta.workflowId,
      workflowCommit: plan.meta.workflowCommit,
      headSnapshotId: snap.id,
      currentStage: currentStageId,
      status: 'completed',
      createdAt: plan.meta.createdAt,
      updatedAt: snap.createdAt,
      completedAt: snap.createdAt,
    };

    if (options?.hooks?.onBeforePublishMetadata) {
      await options.hooks.onBeforePublishMetadata(projectDir);
    }

    writeProjectMetadata(projectDir, nextMeta);

    // Clean up journal and staging directory after atomic HEAD publish
    fs.rmSync(path.join(projectDir, JOURNAL_REL), { force: true });
    fs.rmSync(stageDirAbs, { recursive: true, force: true });

    return {
      digest: plan.preview.digest,
      baseSnapshotId: plan.meta.headSnapshotId,
      snapshot: snap,
      indexStatus: plan.preview.indexStatus,
      steps: executedSteps,
      warnings: plan.preview.warnings,
      callCounts,
      outputHashes,
    };
  } catch (err) {
    // Release any remaining provably-unsent reservations from this run
    for (const [, attemptId] of reservedAttemptByNode.entries()) {
      releaseAttempt(projectDir, ledger, attemptId, 'aborted_before_dispatch');
    }
    reservedAttemptByNode.clear();
    // Restore prior workspace state if journal was written, otherwise just clean up stageDir
    if (fs.existsSync(path.join(projectDir, JOURNAL_REL))) {
      recoverIncrementalJournal(projectDir);
    } else {
      fs.rmSync(stageDirAbs, { recursive: true, force: true });
    }
    throw err;
  }
}
