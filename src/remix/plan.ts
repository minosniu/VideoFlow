import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BlockedError } from '../errors.js';
import { gitStdout } from '../git/exec.js';
import { isLfsPath, lfsObjectPath, parseLfsPointer, pathExistsAt, showFileAt } from '../git/index.js';
import { resolveScene } from '../relations/resolve.js';
import { readGeneration } from '../state/store.js';
import {
  detectAssetManifestShape,
  detectEditDecisionsShape,
  resolveCutAt,
  resolveMusicAsset,
  resolveNarrationSegments,
  resolveShotClipPath,
} from './native.js';
import {
  computeSceneTimeline,
  computeTargetStarts,
  detectCrossSceneOverlaps,
  type ComputedSegmentTiming,
  type TimelineSegmentInput,
} from './timeline.js';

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
  resolutions?: Record<string, string>;
}

export interface RemixNarrationSegment {
  id: string;
  sceneId: string;
  path: string;
  startSeconds: number;
  endSeconds?: number;
  durationSeconds?: number;
  mediaOid?: string;
  bytes?: number;
  measuredDurationSeconds?: number;
}

export interface RemixResolvedSelection {
  index: number;
  kind: RemixObjectKind;
  target: string;
  sourceRef: string;
  sourceReleaseId?: string;
  sourceSha: string;
  sourcePath: string;
  targetPath?: string;
  sourcePointer: string;
  sourceDurationSeconds?: number;
  targetDurationSeconds?: number;
  measuredDurationSeconds?: number;
  mediaOid?: string;
  bytes?: number;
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
  chosen?: string;
}

export interface RemixRemap {
  sourcePath: string;
  targetPath: string;
  sourceOid: string;
  baseOid: string;
}

export interface RemixIssue {
  code: string;
  target: string;
  message: string;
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
  issues: RemixIssue[];
  remaps: RemixRemap[];
  rebuildScope: string[];
  planDigest: string;
  createdAt: string;
}

function sha256Hex(input: string | Buffer): string {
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

function getMediaInfo(
  repoDir: string,
  sha: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): { mediaOid?: string; bytes?: number; measuredDurationSeconds?: number; missing?: boolean } {
  if (!pathExistsAt(repoDir, sha, relPath, env)) return { missing: true };
  try {
    const raw = execFileSync('git', ['-C', repoDir, 'show', `${sha}:${relPath}`], {
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...env },
    });
    const text = raw.length < 256 ? raw.toString('utf8') : '';
    const ptr = isLfsPath(relPath) ? parseLfsPointer(text) : null;
    if (ptr) {
      const objPath = lfsObjectPath(repoDir, ptr.oid);
      if (!fs.existsSync(objPath)) {
        return { mediaOid: ptr.oid, bytes: ptr.bytes, missing: true };
      }
      let measuredDurationSeconds: number | undefined;
      if (/\.(mp4|mov|mkv|webm|wav|mp3|m4a|aac|flac|ogg)$/i.test(relPath)) {
        measuredDurationSeconds = probeDuration(objPath);
      }
      return {
        mediaOid: ptr.oid,
        bytes: ptr.bytes,
        ...(measuredDurationSeconds !== undefined ? { measuredDurationSeconds } : {}),
      };
    }
    return {
      mediaOid: sha256Hex(raw),
      bytes: raw.length,
    };
  } catch {
    return { missing: true };
  }
}

function probeDuration(filePath: string): number | undefined {
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const num = Number(out);
    return Number.isFinite(num) && num > 0 ? Number(num.toFixed(6)) : undefined;
  } catch {
    return undefined;
  }
}

function decisionKey(d: Pick<RemixDecision, 'code' | 'target'>): string {
  return `${d.code}:${d.target}`;
}

export function planRemix(options: {
  repoDir: string;
  homeDir?: string;
  intent: RemixIntent;
  env?: NodeJS.ProcessEnv;
}): RemixPlan {
  const { repoDir, homeDir, intent, env } = options;

  let baseSha: string;
  try {
    baseSha = gitStdout(['rev-parse', '--verify', `${intent.baseRef}^{commit}`], { cwd: repoDir, env });
  } catch {
    const emptyDigest = sha256Hex(JSON.stringify({ projectId: intent.projectId, baseRef: intent.baseRef, error: 'REF_NOT_FOUND' }));
    return {
      format: 1,
      planId: `rmx-${emptyDigest.slice(0, 12)}`,
      projectId: intent.projectId,
      baseRef: intent.baseRef,
      baseSha: '',
      generation: intent.generation ?? (homeDir ? readGeneration(homeDir, intent.projectId) : 1),
      selections: [],
      blockers: [{ code: 'REF_NOT_FOUND', target: intent.baseRef, message: `Cannot resolve base ref ${intent.baseRef}` }],
      decisions: [],
      issues: [],
      remaps: [],
      rebuildScope: ['edit', 'compose', 'publish'],
      planDigest: emptyDigest,
      createdAt: new Date().toISOString(),
    };
  }

  const generation =
    intent.generation ?? (homeDir ? readGeneration(homeDir, intent.projectId) : 1);
  const baseManifest = readJsonAtSafe(repoDir, baseSha, ['artifacts/asset_manifest.json', 'asset_manifest.json'], env);
  const baseEd = readJsonAtSafe(repoDir, baseSha, ['artifacts/edit_decisions.json', 'edit_decisions.json'], env);
  const baseSp = readJsonAtSafe(repoDir, baseSha, ['artifacts/scene_plan.json', 'scene_plan.json'], env);
  const baseManifestShape = detectAssetManifestShape(baseManifest?.data);
  const baseEdShape = detectEditDecisionsShape(baseEd?.data);
  const manifestDigest = baseManifest ? sha256Hex(JSON.stringify(baseManifest.data)) : null;

  const blockers: Array<{ code: string; target: string; message: string }> = [];
  const decisions: RemixDecision[] = [];
  const issues: RemixIssue[] = [];
  const remaps: RemixRemap[] = [];
  const selections: RemixResolvedSelection[] = [];
  const seenTargets = new Map<string, RemixSelectionIntent>();

  const sceneDurations = new Map<string, number>();
  const narrationDurations = new Map<string, number>();

  // C4: MIXED_TRACK_NARRATION check
  const hasFullNarration = intent.selections.some((s) => s.kind === 'fullNarration');
  const shotNarrationSels = intent.selections.filter((s) => s.kind === 'shotNarration');
  if (hasFullNarration && shotNarrationSels.length > 0) {
    blockers.push({
      code: 'MIXED_TRACK_NARRATION',
      target: 'narration',
      message: 'Cannot mix fullNarration with shotNarration in the same remix plan',
    });
  }

  const checkedShapes = new Set<string>();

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

    const srcManifest = readJsonAtSafe(repoDir, sourceSha, ['artifacts/asset_manifest.json', 'asset_manifest.json'], env);
    const srcEd = readJsonAtSafe(repoDir, sourceSha, ['artifacts/edit_decisions.json', 'edit_decisions.json'], env);
    const srcSp = readJsonAtSafe(repoDir, sourceSha, ['artifacts/scene_plan.json', 'scene_plan.json'], env);

    // C4: SCHEMA_MISMATCH check when source & base shapes differ
    if (!inherited && !checkedShapes.has(sourceSha)) {
      checkedShapes.add(sourceSha);
      const srcManifestShape = detectAssetManifestShape(srcManifest?.data);
      const srcEdShape = detectEditDecisionsShape(srcEd?.data);
      if (
        (baseManifestShape !== 'unknown' && srcManifestShape !== 'unknown' && baseManifestShape !== srcManifestShape) ||
        (baseEdShape !== 'unknown' && srcEdShape !== 'unknown' && baseEdShape !== srcEdShape)
      ) {
        blockers.push({
          code: 'SCHEMA_MISMATCH',
          target: sel.sourceRef,
          message: `Source artifact shape (${srcManifestShape}/${srcEdShape}) differs from base (${baseManifestShape}/${baseEdShape})`,
        });
      }
    }

    if (sel.kind === 'shotVisual' || sel.kind === 'shotClip') {
      try {
        const scene = resolveScene(
          repoDir,
          sourceSha,
          sel.sourceSelector ?? { logicalSceneId: sel.target },
          env,
        );
        let sourcePath = scene.thumbnailPath ?? scene.path;
        let resolvedDur = scene.durationSeconds;
        if (sel.kind === 'shotClip') {
          const clipInfo = resolveShotClipPath({
            manifest: srcManifest?.data,
            editDecisions: srcEd?.data,
            scenePlan: srcSp?.data,
            nativeSceneId: scene.nativeSceneId,
            logicalSceneId: scene.logicalSceneId,
            ordinal: sel.sourceSelector?.ordinal,
          });
          if (clipInfo) {
            sourcePath = clipInfo.path;
            if (clipInfo.durationSeconds !== undefined) resolvedDur = clipInfo.durationSeconds;
          }
        }
        const blobId = getBlobId(repoDir, sourceSha, sourcePath, env);
        const media = getMediaInfo(repoDir, sourceSha, sourcePath, env);
        if (media.missing && !inherited) {
          blockers.push({
            code: 'LFS_MISSING',
            target: dedupeKey,
            message: `Source object ${sourcePath} (${media.mediaOid ?? 'unknown'}) is missing from local LFS store`,
          });
        }
        const effectiveDur = media.measuredDurationSeconds ?? resolvedDur;
        if (
          resolvedDur !== undefined &&
          media.measuredDurationSeconds !== undefined &&
          Math.abs(media.measuredDurationSeconds - resolvedDur) > 0.042
        ) {
          issues.push({
            code: 'DURATION_MISMATCH',
            target: dedupeKey,
            message: `Declared duration (${resolvedDur}s) differs from measured (${media.measuredDurationSeconds}s) for ${sourcePath}`,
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
          sourcePointer: scene.pointer,
          ...(resolvedDur !== undefined ? { sourceDurationSeconds: resolvedDur } : {}),
          ...(media.measuredDurationSeconds !== undefined ? { measuredDurationSeconds: media.measuredDurationSeconds } : {}),
          ...(media.mediaOid ? { mediaOid: media.mediaOid } : {}),
          ...(media.bytes !== undefined ? { bytes: media.bytes } : {}),
          inherited,
          ...(blobId ? { blobId } : {}),
        });
        if (effectiveDur !== undefined) {
          sceneDurations.set(sel.target, effectiveDur);
        }

        // C5: TRANSITIONS & TEXT_CHANGE decisions for non-inherited shot replacements
        if (!inherited) {
          const srcCut = resolveCutAt(srcEd?.data, {
            ordinal: sel.sourceSelector?.ordinal,
            sceneId: scene.nativeSceneId,
            logicalSceneId: scene.logicalSceneId,
          });
          const baseCut = resolveCutAt(baseEd?.data, {
            ordinal: sel.sourceSelector?.ordinal,
            sceneId: sel.target,
            logicalSceneId: sel.target,
          });
          if (srcCut && baseCut) {
            const srcTrans = `${String(srcCut.cut.transition_in ?? '')}:${String(srcCut.cut.transition_duration ?? '')}`;
            const baseTrans = `${String(baseCut.cut.transition_in ?? '')}:${String(baseCut.cut.transition_duration ?? '')}`;
            if (srcTrans !== baseTrans) {
              decisions.push({
                code: 'TRANSITIONS',
                target: sel.target,
                message: `Cut transition differs from base (${srcTrans} vs ${baseTrans})`,
                choices: ['keep_base_transitions', 'use_source_transitions'],
              });
            }
          }
          const srcScenes = Array.isArray(srcSp?.data.scenes) ? (srcSp!.data.scenes as Array<Record<string, unknown>>) : [];
          const baseScenes = Array.isArray(baseSp?.data.scenes) ? (baseSp!.data.scenes as Array<Record<string, unknown>>) : [];
          const srcTextObj = srcScenes.find((s) => s.id === scene.nativeSceneId || s.logical_scene_id === scene.logicalSceneId);
          const baseTextObj = baseScenes.find((s) => s.id === sel.target || s.logical_scene_id === sel.target);
          const srcText = typeof srcTextObj?.narration_text === 'string' ? srcTextObj.narration_text : undefined;
          const baseText = typeof baseTextObj?.narration_text === 'string' ? baseTextObj.narration_text : undefined;
          if (srcText !== undefined && baseText !== undefined && srcText !== baseText) {
            decisions.push({
              code: 'TEXT_CHANGE',
              target: sel.target,
              message: `Narration text differs between source and base for ${sel.target}`,
              choices: ['keep_source_text', 'keep_base_text'],
            });
          }
        }
      } catch (err) {
        blockers.push({
          code: err instanceof BlockedError ? err.reasonCode : 'AMBIGUOUS_MAPPING',
          target: dedupeKey,
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (sel.kind === 'fullNarration' || sel.kind === 'shotNarration') {
      const resolvedSegs = resolveNarrationSegments(srcManifest?.data, srcEd?.data);
      if (!srcManifest || resolvedSegs.length === 0) {
        blockers.push({
          code: 'MISSING_FILE',
          target: dedupeKey,
          message: `No narration segments found at ${sel.sourceRef}`,
        });
        return;
      }
      const sourcePath = srcManifest.path;
      const blobId = getBlobId(repoDir, sourceSha, sourcePath, env);
      const narrationSegments: RemixNarrationSegment[] = [];
      for (const seg of resolvedSegs) {
        if (seg.startSeconds === undefined) {
          blockers.push({
            code: 'NARRATION_START_MISSING',
            target: `${dedupeKey}:${seg.id || seg.sceneId}`,
            message: `Narration segment ${seg.id || seg.sceneId} is missing numeric start_seconds`,
          });
          continue;
        }
        const media = seg.path ? getMediaInfo(repoDir, sourceSha, seg.path, env) : {};
        if (media.missing && !inherited) {
          blockers.push({
            code: 'LFS_MISSING',
            target: `${dedupeKey}:${seg.id || seg.sceneId}`,
            message: `Narration stem ${seg.path} (${media.mediaOid ?? 'unknown'}) is missing from local LFS store`,
          });
        }
        const dur = media.measuredDurationSeconds ?? seg.durationSeconds;
        if (
          seg.durationSeconds !== undefined &&
          media.measuredDurationSeconds !== undefined &&
          Math.abs(media.measuredDurationSeconds - seg.durationSeconds) > 0.042
        ) {
          issues.push({
            code: 'DURATION_MISMATCH',
            target: `${dedupeKey}:${seg.id || seg.sceneId}`,
            message: `Declared duration (${seg.durationSeconds}s) differs from measured (${media.measuredDurationSeconds}s) for ${seg.path}`,
          });
        }
        if (seg.sceneId && dur !== undefined) {
          const prevEnd = narrationDurations.get(seg.sceneId) ?? 0;
          const sceneDur = sceneDurations.get(seg.sceneId) ?? Number.POSITIVE_INFINITY;
          let sourceSceneStart: number | undefined;
          const srcCuts = (srcEd?.data.cuts ?? []) as Array<Record<string, unknown>>;
          if (Array.isArray(srcCuts) && srcCuts.length > 0) {
            const hasExplicitSceneIds = srcCuts.some((c) => typeof c.scene_id === 'string');
            const srcScenes = (Array.isArray(srcSp?.data.scenes) ? srcSp.data.scenes : []) as Array<Record<string, unknown>>;
            if (!hasExplicitSceneIds && srcScenes.length > 0 && srcCuts.length !== srcScenes.length) {
              blockers.push({
                code: 'SCENE_START_UNKNOWN',
                target: `${dedupeKey}:${seg.sceneId}`,
                message: `Cannot map ${srcCuts.length} cuts without scene_id to ${srcScenes.length} scenes`,
              });
              continue;
            }
            let acc = 0;
            for (let ci = 0; ci < srcCuts.length; ci += 1) {
              const c = srcCuts[ci]!;
              const mappedScene = srcScenes[ci];
              const sid =
                typeof c.scene_id === 'string'
                  ? c.scene_id
                  : typeof mappedScene?.scene_id === 'string'
                    ? mappedScene.scene_id
                    : typeof mappedScene?.id === 'string'
                      ? mappedScene.id
                      : undefined;
              if (typeof c.start_seconds === 'number') {
                if (sid === seg.sceneId) {
                  sourceSceneStart = c.start_seconds;
                  break;
                }
              } else if (typeof c.in_seconds === 'number' && typeof c.out_seconds === 'number') {
                if (sid === seg.sceneId) {
                  sourceSceneStart = acc;
                  break;
                }
                acc += c.out_seconds - c.in_seconds;
              }
            }
          }
          if (sourceSceneStart === undefined) {
            if (Array.isArray(srcCuts) && srcCuts.length > 0) {
              blockers.push({
                code: 'SCENE_START_UNKNOWN',
                target: `${dedupeKey}:${seg.sceneId}`,
                message: `Cannot determine source scene start for ${seg.sceneId} from narration source cuts`,
              });
              continue;
            }
            sourceSceneStart = seg.startSeconds ?? 0;
            for (const other of resolvedSegs) {
              if (other.sceneId === seg.sceneId && typeof other.startSeconds === 'number' && other.startSeconds < sourceSceneStart) {
                sourceSceneStart = other.startSeconds;
              }
            }
          }
          const segTimeline = computeSceneTimeline({
            sceneId: seg.sceneId,
            sceneDurationSeconds: sceneDur,
            segments: [
              {
                id: seg.id,
                sceneId: seg.sceneId,
                startSeconds: seg.startSeconds ?? 0,
                measuredDurationSeconds: dur,
                sourceSceneStartSeconds: sourceSceneStart,
                timeBase: 'absolute',
              } satisfies TimelineSegmentInput,
            ],
          });
          narrationDurations.set(seg.sceneId, Math.max(prevEnd, segTimeline.tailOffsetSeconds));
        }
        narrationSegments.push({
          id: seg.id,
          sceneId: seg.sceneId,
          path: seg.path,
          startSeconds: seg.startSeconds,
          ...(seg.endSeconds !== undefined ? { endSeconds: seg.endSeconds } : {}),
          ...(seg.durationSeconds !== undefined ? { durationSeconds: seg.durationSeconds } : {}),
          ...(media.mediaOid ? { mediaOid: media.mediaOid } : {}),
          ...(media.bytes !== undefined ? { bytes: media.bytes } : {}),
          ...(media.measuredDurationSeconds !== undefined ? { measuredDurationSeconds: media.measuredDurationSeconds } : {}),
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

      // C5: SUBTITLES decision when narration is not inherited and subtitles are enabled
      const subs = baseEd?.data.subtitles as { enabled?: boolean } | undefined;
      if (!inherited && subs?.enabled) {
        decisions.push({
          code: 'SUBTITLES',
          target: sel.target,
          message: `Narration changed from ${sel.sourceRef} while subtitles are enabled`,
          choices: ['reuse_source_subtitles', 'regenerate_subtitles_local'],
        });
      }
      return;
    }

    if (sel.kind === 'music') {
      const music = resolveMusicAsset(srcManifest?.data, srcEd?.data);
      if (!srcManifest || !music) {
        blockers.push({
          code: 'MISSING_FILE',
          target: dedupeKey,
          message: `No music asset found at ${sel.sourceRef}`,
        });
        return;
      }
      const blobId = getBlobId(repoDir, sourceSha, music.path, env);
      const media = getMediaInfo(repoDir, sourceSha, music.path, env);
      selections.push({
        index,
        kind: sel.kind,
        target: sel.target,
        sourceRef: sel.sourceRef,
        ...(sourceReleaseId ? { sourceReleaseId } : {}),
        sourceSha,
        sourcePath: music.path,
        sourcePointer: '/assets/music',
        ...(music.durationSeconds !== undefined ? { sourceDurationSeconds: music.durationSeconds } : {}),
        ...(media.measuredDurationSeconds !== undefined ? { measuredDurationSeconds: media.measuredDurationSeconds } : {}),
        ...(media.mediaOid ? { mediaOid: media.mediaOid } : {}),
        ...(media.bytes !== undefined ? { bytes: media.bytes } : {}),
        inherited,
        ...(blobId ? { blobId } : {}),
      });
      decisions.push({
        code: 'MUSIC_COVERAGE',
        target: sel.target,
        message: `Music ${music.path} requires fade-out/ducking recomputation for final timeline`,
        choices: ['recompute_mix'],
        chosen: 'recompute_mix',
      });
    }
  });

  // Detect A/V overruns and cross-scene overlaps via shared timeline helper
  const sceneIds = Array.from(sceneDurations.keys());
  const sceneDurationList = sceneIds.map((id) => sceneDurations.get(id) ?? 0);
  const { starts: sceneStartList } = computeTargetStarts(sceneDurationList);
  const sceneRanges = sceneIds.map((id, i) => ({
    sceneId: id,
    startSeconds: sceneStartList[i] ?? 0,
    durationSeconds: sceneDurationList[i] ?? 0,
  }));
  const allComputedSegments: ComputedSegmentTiming[] = [];

  for (const [sceneId, clipDur] of sceneDurations) {
    const narDur = narrationDurations.get(sceneId);
    if (narDur !== undefined) {
      allComputedSegments.push({
        id: `scene:${sceneId}`,
        sceneId,
        offsetSeconds: 0,
        measuredDurationSeconds: narDur,
        endOffsetSeconds: narDur,
        timeBase: 'relative',
      });
    }
    if (narDur !== undefined && narDur > clipDur + 0.042) {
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
  const overlaps = detectCrossSceneOverlaps({ scenes: sceneRanges, segments: allComputedSegments });
  for (const ov of overlaps) {
    blockers.push({
      code: 'CROSS_SCENE_OVERLAP',
      target: `${ov.sceneId}->${ov.otherSceneId}`,
      message: `Segment ${ov.segmentId} ends at ${ov.endOffsetSeconds}s, overlapping into ${ov.otherSceneId}`,
    });
  }

  // Apply resolutions and auto-choose single-choice decisions
  const resolutions = intent.resolutions ?? {};
  for (const d of decisions) {
    if (d.choices.length === 1) {
      d.chosen = d.choices[0]!;
      continue;
    }
    const val = resolutions[decisionKey(d)] ?? resolutions[d.code];
    if (val && d.choices.includes(val)) {
      d.chosen = val;
    } else if (!d.chosen) {
      blockers.push({
        code: 'DECISION_UNRESOLVED',
        target: decisionKey(d),
        message: `Decision ${decisionKey(d)} requires one of: ${d.choices.join(', ')}`,
      });
    }
  }

  // C6: Detect same-path / different-OID remaps (requires provisional planId computed after)
  const pendingRemaps: Array<{ sel: RemixResolvedSelection; sourceOid: string; baseOid: string }> = [];
  for (const sel of selections) {
    if (sel.inherited || sel.kind === 'fullNarration' || sel.kind === 'shotNarration') continue;
    if (!sel.mediaOid) continue;
    if (!pathExistsAt(repoDir, baseSha, sel.sourcePath, env)) continue;
    const baseMedia = getMediaInfo(repoDir, baseSha, sel.sourcePath, env);
    if (baseMedia.mediaOid && baseMedia.mediaOid !== sel.mediaOid) {
      pendingRemaps.push({ sel, sourceOid: sel.mediaOid, baseOid: baseMedia.mediaOid });
    }
  }

  const rebuildScope = ['edit', 'compose', 'publish'];
  const buildDigestMaterial = (remapList: RemixRemap[]) =>
    JSON.stringify({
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
        mediaOid: s.mediaOid ?? null,
        bytes: s.bytes ?? null,
        measuredDurationSeconds: s.measuredDurationSeconds ?? null,
        inherited: s.inherited,
        narrationSegments: s.narrationSegments?.map((seg) => ({
          id: seg.id,
          path: seg.path,
          mediaOid: seg.mediaOid ?? null,
          measuredDurationSeconds: seg.measuredDurationSeconds ?? null,
        })),
      })),
      decisions: decisions.map((d) => ({
        code: d.code,
        target: d.target,
        deltaSeconds: d.deltaSeconds ?? null,
        chosen: d.chosen ?? null,
      })),
      remaps: remapList,
      rebuildScope,
    });

  let planDigest = sha256Hex(buildDigestMaterial([]));
  let planId = `rmx-${planDigest.slice(0, 12)}`;

  if (pendingRemaps.length > 0) {
    for (const item of pendingRemaps) {
      const targetPath = `assets/remix/${planId}/${path.basename(item.sel.sourcePath)}`;
      item.sel.targetPath = targetPath;
      remaps.push({
        sourcePath: item.sel.sourcePath,
        targetPath,
        sourceOid: item.sourceOid,
        baseOid: item.baseOid,
      });
    }
    planDigest = sha256Hex(buildDigestMaterial(remaps));
    planId = `rmx-${planDigest.slice(0, 12)}`;
  }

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
    issues,
    remaps,
    rebuildScope,
    planDigest,
    createdAt: new Date().toISOString(),
  };
}
