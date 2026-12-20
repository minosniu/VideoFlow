import { createHash } from 'node:crypto';
import { BlockedError } from '../errors.js';
import { gitStdout } from '../git/exec.js';
import { pathExistsAt, showFileAt } from '../git/repo.js';
import { resolveScene } from '../relations/resolve.js';
import { readGeneration } from '../state/store.js';

export type RemixObjectKind =
  | 'shotVisual'
  | 'shotClip'
  | 'shotNarration'
  | 'fullNarration'
  | 'music';

export interface RemixSelectionIntent {
  kind: RemixObjectKind;
  target: string;
  sourceRef: string;
  sourceSelector?: { ordinal?: number; logicalSceneId?: string };
}

export interface RemixIntent {
  format: 1;
  projectId: string;
  baseRef: string;
  generation?: number;
  selections: RemixSelectionIntent[];
}

export interface RemixNarrationSegment {
  id: string;
  sceneId: string;
  path: string;
  startSeconds: number;
  durationSeconds?: number;
}

export interface RemixResolvedSelection {
  index: number;
  kind: RemixObjectKind;
  target: string;
  sourceRef: string;
  sourceReleaseId?: string;
  sourceSha: string;
  sourcePath: string;
  sourcePointer: string;
  sourceDurationSeconds?: number;
  targetDurationSeconds?: number;
  inherited: boolean;
  blobId?: string;
  narrationSegments?: RemixNarrationSegment[];
}

export interface RemixDecision {
  code: 'AV_OVERRUN' | 'TEXT_CHANGE' | 'SUBTITLES' | 'MUSIC_COVERAGE' | 'TRANSITIONS';
  target: string;
  deltaSeconds?: number;
  message: string;
  choices: string[];
}

export interface RemixPlan {
  format: 1;
  planId: string;
  projectId: string;
  baseRef: string;
  baseSha: string;
  generation: number;
  selections: RemixResolvedSelection[];
  blockers: Array<{ code: string; target: string; message: string }>;
  decisions: RemixDecision[];
  rebuildScope: string[];
  planDigest: string;
  createdAt: string;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function readJsonAtSafe(
  repoDir: string,
  sha: string,
  relPaths: string[],
  env?: NodeJS.ProcessEnv,
): { path: string; data: Record<string, unknown> } | null {
  for (const rel of relPaths) {
    if (!pathExistsAt(repoDir, sha, rel, env)) continue;
    const raw = showFileAt(repoDir, sha, rel, env);
    return { path: rel, data: JSON.parse(raw) as Record<string, unknown> };
  }
  return null;
}

function getBlobId(repoDir: string, sha: string, relPath: string, env?: NodeJS.ProcessEnv): string | undefined {
  try {
    return gitStdout(['rev-parse', `${sha}:${relPath}`], { cwd: repoDir, env });
  } catch {
    return undefined;
  }
}

export function planRemix(options: {
  repoDir: string;
  homeDir?: string;
  intent: RemixIntent;
  env?: NodeJS.ProcessEnv;
}): RemixPlan {
  const { repoDir, homeDir, intent, env } = options;
  const baseSha = gitStdout(['rev-parse', '--verify', `${intent.baseRef}^{commit}`], { cwd: repoDir, env });
  const generation =
    intent.generation ?? (homeDir ? readGeneration(homeDir, intent.projectId) : 1);
  const baseManifest = readJsonAtSafe(repoDir, baseSha, ['artifacts/asset_manifest.json', 'asset_manifest.json'], env);
  const manifestDigest = baseManifest ? sha256Hex(JSON.stringify(baseManifest.data)) : null;

  const blockers: Array<{ code: string; target: string; message: string }> = [];
  const decisions: RemixDecision[] = [];
  const selections: RemixResolvedSelection[] = [];
  const seenTargets = new Map<string, RemixSelectionIntent>();

  const sceneDurations = new Map<string, number>();
  const narrationDurations = new Map<string, number>();

  intent.selections.forEach((sel, index) => {
    const dedupeKey = `${sel.kind}:${sel.target}`;
    if (seenTargets.has(dedupeKey)) {
      blockers.push({
        code: 'CONTRADICTING_SELECTIONS',
        target: dedupeKey,
        message: `Multiple selections target ${dedupeKey}`,
      });
      return;
    }
    seenTargets.set(dedupeKey, sel);

    let sourceSha: string;
    try {
      sourceSha = gitStdout(['rev-parse', '--verify', `${sel.sourceRef}^{commit}`], { cwd: repoDir, env });
    } catch {
      blockers.push({
        code: 'SOURCE_REF_MISSING',
        target: dedupeKey,
        message: `Cannot resolve source ref ${sel.sourceRef}`,
      });
      return;
    }

    const sourceReleaseId = /^V[1-9][0-9]*$/.test(sel.sourceRef) ? sel.sourceRef : undefined;
    const inherited = sourceSha === baseSha;

    if (sel.kind === 'shotVisual' || sel.kind === 'shotClip') {
      try {
        const scene = resolveScene(
          repoDir,
          sourceSha,
          sel.sourceSelector ?? { logicalSceneId: sel.target },
          env,
        );
        let sourcePath = scene.thumbnailPath ?? scene.path;
        if (sel.kind === 'shotClip') {
          const sp = readJsonAtSafe(repoDir, sourceSha, ['artifacts/scene_plan.json', 'scene_plan.json'], env);
          const scenes = Array.isArray(sp?.data.scenes) ? (sp!.data.scenes as Array<Record<string, unknown>>) : [];
          const hit = scenes.find((sc) => sc.id === scene.nativeSceneId || sc.logical_scene_id === scene.logicalSceneId);
          if (hit && typeof hit.clip === 'string') {
            sourcePath = hit.clip;
          }
        }
        const blobId = getBlobId(repoDir, sourceSha, sourcePath, env);
        selections.push({
          index,
          kind: sel.kind,
          target: sel.target,
          sourceRef: sel.sourceRef,
          ...(sourceReleaseId ? { sourceReleaseId } : {}),
          sourceSha,
          sourcePath,
          sourcePointer: scene.pointer,
          ...(scene.durationSeconds !== undefined ? { sourceDurationSeconds: scene.durationSeconds } : {}),
          inherited,
          ...(blobId ? { blobId } : {}),
        });
        if (scene.durationSeconds !== undefined) {
          sceneDurations.set(sel.target, scene.durationSeconds);
        }
      } catch (err) {
        blockers.push({
          code: err instanceof BlockedError ? err.message.split(' ')[1] ?? 'AMBIGUOUS_MAPPING' : 'AMBIGUOUS_MAPPING',
          target: dedupeKey,
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (sel.kind === 'fullNarration' || sel.kind === 'shotNarration') {
      const manifest = readJsonAtSafe(repoDir, sourceSha, ['artifacts/asset_manifest.json', 'asset_manifest.json'], env);
      const rawAssets = manifest?.data.assets;
      let narration: Array<Record<string, unknown>> = [];
      if (Array.isArray(rawAssets)) {
        narration = (rawAssets as Array<Record<string, unknown>>).filter((a) => a.type === 'narration');
      } else if (rawAssets && typeof rawAssets === 'object') {
        const obj = rawAssets as Record<string, unknown>;
        if (Array.isArray(obj.narration)) narration = obj.narration as Array<Record<string, unknown>>;
      }
      if (narration.length === 0) {
        const ed = readJsonAtSafe(repoDir, sourceSha, ['artifacts/edit_decisions.json', 'edit_decisions.json'], env);
        const segs = (ed?.data.audio as { narration?: { segments?: unknown } } | undefined)?.narration?.segments;
        if (Array.isArray(segs)) narration = segs as Array<Record<string, unknown>>;
      }
      if (!manifest || narration.length === 0) {
        blockers.push({
          code: 'MISSING_FILE',
          target: dedupeKey,
          message: `No narration segments found at ${sel.sourceRef}`,
        });
        return;
      }
      const sourcePath = manifest.path;
      const blobId = getBlobId(repoDir, sourceSha, sourcePath, env);
      const narrationSegments: RemixNarrationSegment[] = [];
      for (const seg of narration) {
        const sceneId = typeof seg.scene_id === 'string' ? seg.scene_id : '';
        const dur = typeof seg.duration_seconds === 'number' ? seg.duration_seconds : undefined;
        if (typeof seg.start_seconds !== 'number') {
          blockers.push({
            code: 'NARRATION_START_MISSING',
            target: `${dedupeKey}:${typeof seg.id === 'string' ? seg.id : sceneId}`,
            message: `Narration segment is missing numeric start_seconds`,
          });
          continue;
        }
        const start = seg.start_seconds;
        if (sceneId && dur !== undefined) {
          narrationDurations.set(sceneId, dur);
        }
        narrationSegments.push({
          id: typeof seg.id === 'string' ? seg.id : '',
          sceneId,
          path: typeof seg.path === 'string' ? seg.path : '',
          startSeconds: start,
          ...(dur !== undefined ? { durationSeconds: dur } : {}),
        });
      }
      selections.push({
        index,
        kind: sel.kind,
        target: sel.target,
        sourceRef: sel.sourceRef,
        ...(sourceReleaseId ? { sourceReleaseId } : {}),
        sourceSha,
        sourcePath,
        sourcePointer: '/assets/narration',
        inherited,
        ...(blobId ? { blobId } : {}),
        narrationSegments,
      });
      return;
    }

    if (sel.kind === 'music') {
      const manifest = readJsonAtSafe(repoDir, sourceSha, ['artifacts/asset_manifest.json', 'asset_manifest.json'], env);
      const rawAssets = manifest?.data.assets;
      let music: Record<string, unknown> | null = null;
      if (Array.isArray(rawAssets)) {
        music = ((rawAssets as Array<Record<string, unknown>>).find((a) => a.type === 'music') ?? null);
      } else if (rawAssets && typeof rawAssets === 'object') {
        const obj = rawAssets as Record<string, unknown>;
        music = (obj.music ?? null) as Record<string, unknown> | null;
      }
      if (!manifest || !music || typeof music.path !== 'string') {
        blockers.push({
          code: 'MISSING_FILE',
          target: dedupeKey,
          message: `No music asset found at ${sel.sourceRef}`,
        });
        return;
      }
      const blobId = getBlobId(repoDir, sourceSha, music.path, env);
      selections.push({
        index,
        kind: sel.kind,
        target: sel.target,
        sourceRef: sel.sourceRef,
        ...(sourceReleaseId ? { sourceReleaseId } : {}),
        sourceSha,
        sourcePath: music.path,
        sourcePointer: '/assets/music',
        ...(typeof music.duration_seconds === 'number' ? { sourceDurationSeconds: music.duration_seconds } : {}),
        inherited,
        ...(blobId ? { blobId } : {}),
      });
      decisions.push({
        code: 'MUSIC_COVERAGE',
        target: sel.target,
        message: `Music ${music.path} requires fade-out/ducking recomputation for final timeline`,
        choices: ['recompute_mix'],
      });
    }
  });

  // Detect A/V overruns (no auto-trim or speed-up!)
  for (const [sceneId, clipDur] of sceneDurations) {
    const narDur = narrationDurations.get(sceneId);
    if (narDur !== undefined && narDur > clipDur) {
      const delta = Number((narDur - clipDur).toFixed(3));
      decisions.push({
        code: 'AV_OVERRUN',
        target: sceneId,
        deltaSeconds: delta,
        message: `Narration (${narDur}s) exceeds clip (${clipDur}s) by +${delta}s`,
        choices: ['extend_still', 'adjust_narration'],
      });
    }
  }

  const rebuildScope = ['edit', 'compose', 'publish'];
  const digestMaterial = JSON.stringify({
    projectId: intent.projectId,
    baseSha,
    generation,
    manifestDigest,
    selections: selections.map((s) => ({
      kind: s.kind,
      target: s.target,
      sourceSha: s.sourceSha,
      sourcePath: s.sourcePath,
      blobId: s.blobId ?? null,
      inherited: s.inherited,
    })),
    decisions: decisions.map((d) => ({ code: d.code, target: d.target, deltaSeconds: d.deltaSeconds ?? null })),
    rebuildScope,
  });
  const planDigest = sha256Hex(digestMaterial);
  const planId = `rmx-${planDigest.slice(0, 12)}`;

  return {
    format: 1,
    planId,
    projectId: intent.projectId,
    baseRef: intent.baseRef,
    baseSha,
    generation,
    selections,
    blockers,
    decisions,
    rebuildScope,
    planDigest,
    createdAt: new Date().toISOString(),
  };
}
