export type ArtifactShape = 'native' | 'legacy' | 'unknown';

export interface ResolvedNarrationSegment {
  id: string;
  sceneId: string;
  path: string;
  startSeconds: number | undefined;
  endSeconds?: number;
  durationSeconds?: number;
}

export interface ResolvedMusicAsset {
  id?: string;
  path: string;
  durationSeconds?: number;
}

export function detectEditDecisionsShape(data: Record<string, unknown> | null | undefined): ArtifactShape {
  if (!data) return 'unknown';
  const cuts = Array.isArray(data.cuts) ? (data.cuts as Array<Record<string, unknown>>) : [];
  if (cuts.length > 0) {
    const first = cuts[0]!;
    if (typeof first.source === 'string' || typeof first.in_seconds === 'number' || typeof first.out_seconds === 'number') {
      return 'native';
    }
    if (typeof first.scene_id === 'string' || typeof first.path === 'string') {
      return 'legacy';
    }
  }
  const segs = (data.audio as { narration?: { segments?: unknown } } | undefined)?.narration?.segments;
  if (Array.isArray(segs) && segs.length > 0) {
    const first = segs[0] as Record<string, unknown>;
    if (typeof first.asset_id === 'string') return 'native';
    if (typeof first.id === 'string' && typeof first.path === 'string') return 'legacy';
  }
  return 'unknown';
}

export function detectAssetManifestShape(data: Record<string, unknown> | null | undefined): ArtifactShape {
  if (!data) return 'unknown';
  if (Array.isArray(data.assets)) return 'native';
  if (data.assets && typeof data.assets === 'object') return 'legacy';
  return 'unknown';
}

export function resolveCutAt(
  editDecisions: Record<string, unknown> | null | undefined,
  options: { ordinal?: number; explicitCut?: boolean; sceneId?: string; logicalSceneId?: string },
): { cut: Record<string, unknown>; index: number; durationSeconds?: number; startSeconds?: number; shape: ArtifactShape } | null {
  if (!editDecisions || !Array.isArray(editDecisions.cuts)) return null;
  const cuts = editDecisions.cuts as Array<Record<string, unknown>>;
  const shape = detectEditDecisionsShape(editDecisions);
  let idx = -1;
  // Ordinal indexing is only allowed when explicitly requested (e.g. --cut N)
  if (
    options.explicitCut === true &&
    options.ordinal !== undefined &&
    options.ordinal >= 1 &&
    options.ordinal <= cuts.length
  ) {
    idx = options.ordinal - 1;
  } else if (options.sceneId || options.logicalSceneId) {
    idx = cuts.findIndex(
      (c) =>
        (options.sceneId && (c.scene_id === options.sceneId || c.id === options.sceneId)) ||
        (options.logicalSceneId && (c.scene_id === options.logicalSceneId || c.logical_scene_id === options.logicalSceneId)),
    );
  }
  if (idx < 0) return null;
  const cut = cuts[idx]!;
  let durationSeconds: number | undefined;
  if (typeof cut.out_seconds === 'number' && typeof cut.in_seconds === 'number') {
    durationSeconds = Number((cut.out_seconds - cut.in_seconds).toFixed(6));
  } else if (typeof cut.duration_seconds === 'number') {
    durationSeconds = cut.duration_seconds;
  }
  let startSeconds: number | undefined;
  if (typeof cut.start_seconds === 'number') {
    startSeconds = cut.start_seconds;
  } else if (shape === 'native') {
    let acc = 0;
    for (let i = 0; i < idx; i++) {
      const c = cuts[i]!;
      if (typeof c.out_seconds === 'number' && typeof c.in_seconds === 'number') {
        acc += c.out_seconds - c.in_seconds;
      } else if (typeof c.duration_seconds === 'number') {
        acc += c.duration_seconds;
      }
    }
    startSeconds = Number(acc.toFixed(6));
  }
  return {
    cut,
    index: idx,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(startSeconds !== undefined ? { startSeconds } : {}),
    shape,
  };
}

export function resolveShotClipPath(options: {
  manifest: Record<string, unknown> | null | undefined;
  editDecisions: Record<string, unknown> | null | undefined;
  scenePlan: Record<string, unknown> | null | undefined;
  nativeSceneId?: string;
  logicalSceneId?: string;
  ordinal?: number;
}): { path: string; durationSeconds?: number; assetId?: string } | null {
  const { manifest, editDecisions, scenePlan, nativeSceneId, logicalSceneId, ordinal } = options;

  // 1. Native manifest assets[] lookup (type: animation | video)
  if (manifest && Array.isArray(manifest.assets)) {
    const assets = manifest.assets as Array<Record<string, unknown>>;
    const hit = assets.find(
      (a) =>
        (a.type === 'animation' || a.type === 'video') &&
        typeof a.path === 'string' &&
        ((nativeSceneId && a.scene_id === nativeSceneId) ||
          (logicalSceneId && a.scene_id === logicalSceneId)),
    );
    if (hit && typeof hit.path === 'string') {
      const cutInfo = resolveCutAt(editDecisions, { ordinal, sceneId: nativeSceneId, logicalSceneId });
      const dur =
        cutInfo?.durationSeconds ??
        (typeof hit.duration_seconds === 'number' ? hit.duration_seconds : undefined);
      return {
        path: hit.path,
        ...(dur !== undefined ? { durationSeconds: dur } : {}),
        ...(typeof hit.id === 'string' ? { assetId: hit.id } : {}),
      };
    }
  }

  // 2. Fallback to edit_decisions.cuts[ordinal - 1].source (native) or .path (legacy)
  const cutInfo = resolveCutAt(editDecisions, { ordinal, sceneId: nativeSceneId, logicalSceneId });
  if (cutInfo) {
    const src =
      typeof cutInfo.cut.source === 'string'
        ? cutInfo.cut.source
        : typeof cutInfo.cut.path === 'string'
          ? cutInfo.cut.path
          : undefined;
    if (src) {
      return {
        path: src,
        ...(cutInfo.durationSeconds !== undefined ? { durationSeconds: cutInfo.durationSeconds } : {}),
      };
    }
  }

  // 3. Fallback to legacy scene_plan.scenes[].clip
  if (scenePlan && Array.isArray(scenePlan.scenes)) {
    const scenes = scenePlan.scenes as Array<Record<string, unknown>>;
    const hit = scenes.find(
      (sc) =>
        (nativeSceneId && sc.id === nativeSceneId) ||
        (logicalSceneId && sc.logical_scene_id === logicalSceneId),
    );
    if (hit && typeof hit.clip === 'string') {
      return {
        path: hit.clip,
        ...(typeof hit.duration_seconds === 'number' ? { durationSeconds: hit.duration_seconds } : {}),
      };
    }
  }

  return null;
}

export function resolveNarrationSegments(
  manifest: Record<string, unknown> | null | undefined,
  editDecisions: Record<string, unknown> | null | undefined,
): ResolvedNarrationSegment[] {
  const edSegsRaw = (editDecisions?.audio as { narration?: { segments?: unknown } } | undefined)?.narration?.segments;
  const edSegs = Array.isArray(edSegsRaw) ? (edSegsRaw as Array<Record<string, unknown>>) : [];

  // Native manifest: assets[] with type === 'narration', joined to edit_decisions.audio.narration.segments by asset_id
  if (manifest && Array.isArray(manifest.assets)) {
    const narAssets = (manifest.assets as Array<Record<string, unknown>>).filter((a) => a.type === 'narration');
    if (narAssets.length > 0) {
      const edByAssetId = new Map<string, Record<string, unknown>>();
      for (const seg of edSegs) {
        if (typeof seg.asset_id === 'string') {
          edByAssetId.set(seg.asset_id, seg);
        }
      }
      return narAssets.map((asset) => {
        const id = typeof asset.id === 'string' ? asset.id : '';
        const edSeg = edByAssetId.get(id);
        const startSeconds =
          typeof edSeg?.start_seconds === 'number'
            ? edSeg.start_seconds
            : typeof asset.start_seconds === 'number'
              ? asset.start_seconds
              : undefined;
        const endSeconds = typeof edSeg?.end_seconds === 'number' ? edSeg.end_seconds : undefined;
        const durationSeconds =
          typeof asset.duration_seconds === 'number'
            ? asset.duration_seconds
            : startSeconds !== undefined && endSeconds !== undefined
              ? Number((endSeconds - startSeconds).toFixed(6))
              : undefined;
        return {
          id,
          sceneId: typeof asset.scene_id === 'string' ? asset.scene_id : '',
          path: typeof asset.path === 'string' ? asset.path : '',
          startSeconds,
          ...(endSeconds !== undefined ? { endSeconds } : {}),
          ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        };
      });
    }
  }

  // Legacy manifest: assets.narration[]
  if (manifest?.assets && typeof manifest.assets === 'object' && !Array.isArray(manifest.assets)) {
    const obj = manifest.assets as Record<string, unknown>;
    if (Array.isArray(obj.narration)) {
      return (obj.narration as Array<Record<string, unknown>>).map((seg) => ({
        id: typeof seg.id === 'string' ? seg.id : '',
        sceneId: typeof seg.scene_id === 'string' ? seg.scene_id : '',
        path: typeof seg.path === 'string' ? seg.path : '',
        startSeconds: typeof seg.start_seconds === 'number' ? seg.start_seconds : undefined,
        ...(typeof seg.duration_seconds === 'number' ? { durationSeconds: seg.duration_seconds } : {}),
      }));
    }
  }

  // Fallback to edit_decisions.audio.narration.segments
  return edSegs.map((seg) => ({
    id: typeof seg.id === 'string' ? seg.id : typeof seg.asset_id === 'string' ? seg.asset_id : '',
    sceneId: typeof seg.scene_id === 'string' ? seg.scene_id : '',
    path: typeof seg.path === 'string' ? seg.path : '',
    startSeconds: typeof seg.start_seconds === 'number' ? seg.start_seconds : undefined,
    ...(typeof seg.end_seconds === 'number' ? { endSeconds: seg.end_seconds } : {}),
    ...(typeof seg.duration_seconds === 'number' ? { durationSeconds: seg.duration_seconds } : {}),
  }));
}

export function resolveMusicAsset(
  manifest: Record<string, unknown> | null | undefined,
  editDecisions: Record<string, unknown> | null | undefined,
): ResolvedMusicAsset | null {
  const edMusic = (editDecisions?.audio as { music?: Record<string, unknown> } | undefined)?.music;
  const edMusicAssetId = typeof edMusic?.asset_id === 'string' ? edMusic.asset_id : undefined;

  if (manifest && Array.isArray(manifest.assets)) {
    const assets = manifest.assets as Array<Record<string, unknown>>;
    const byId = edMusicAssetId ? assets.find((a) => a.id === edMusicAssetId) : undefined;
    const hit = byId ?? assets.find((a) => a.type === 'music');
    if (hit && typeof hit.path === 'string') {
      return {
        ...(typeof hit.id === 'string' ? { id: hit.id } : {}),
        path: hit.path,
        ...(typeof hit.duration_seconds === 'number' ? { durationSeconds: hit.duration_seconds } : {}),
      };
    }
  }

  if (manifest?.assets && typeof manifest.assets === 'object' && !Array.isArray(manifest.assets)) {
    const obj = manifest.assets as Record<string, unknown>;
    const music = obj.music as Record<string, unknown> | undefined;
    if (music && typeof music.path === 'string') {
      return {
        ...(typeof music.id === 'string' ? { id: music.id } : {}),
        path: music.path,
        ...(typeof music.duration_seconds === 'number' ? { durationSeconds: music.duration_seconds } : {}),
      };
    }
  }

  if (edMusic && typeof edMusic.path === 'string') {
    return {
      path: edMusic.path,
      ...(typeof edMusic.duration_seconds === 'number' ? { durationSeconds: edMusic.duration_seconds } : {}),
    };
  }

  return null;
}
