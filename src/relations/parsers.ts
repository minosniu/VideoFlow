import type { ComponentRole } from '../contract/ids.js';

export interface ManifestAsset {
  id: string;
  type: string;
  path: string;
  sceneId: string;
  sectionId?: string;
  durationSeconds?: number;
  index: number;
}

export interface EditUse {
  assetKey: string;
  referrerPath: string;
  pointer: string;
  role: ComponentRole;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function roleForAssetType(type: string): ComponentRole {
  if (type === 'narration' || type === 'audio') return 'narration';
  if (type === 'music') return 'music';
  if (type === 'sfx') return 'sfx';
  if (type === 'subtitle') return 'subtitle';
  if (['image', 'video', 'animation', 'diagram'].includes(type)) return 'visual';
  return 'other';
}

export function parseAssetManifest(value: unknown): ManifestAsset[] {
  const root = asRecord(value);
  const assets = Array.isArray(root?.assets) ? root.assets : [];
  return assets.flatMap((item, index) => {
    const row = asRecord(item);
    if (row === null || typeof row.id !== 'string' || typeof row.path !== 'string') {
      return [];
    }
    const voice = asRecord(row.voice_performance);
    const parsed: ManifestAsset = {
      id: row.id,
      type: typeof row.type === 'string' ? row.type : 'other',
      path: row.path,
      sceneId: typeof row.scene_id === 'string' ? row.scene_id : '',
      index,
    };
    if (typeof voice?.source_section_id === 'string') {
      parsed.sectionId = voice.source_section_id;
    }
    if (typeof row.duration_seconds === 'number') {
      parsed.durationSeconds = row.duration_seconds;
    }
    return [parsed];
  });
}

export function parseScriptSections(value: unknown): Array<{ id: string; index: number }> {
  const root = asRecord(value);
  const sections = Array.isArray(root?.sections) ? root.sections : [];
  return sections.flatMap((item, index) => {
    const row = asRecord(item);
    return typeof row?.id === 'string' ? [{ id: row.id, index }] : [];
  });
}

export function parseEditUses(value: unknown): EditUse[] {
  const root = asRecord(value);
  if (root === null) {
    return [];
  }
  const uses: EditUse[] = [];
  const cuts = Array.isArray(root.cuts) ? root.cuts : [];
  cuts.forEach((item, index) => {
    const row = asRecord(item);
    if (typeof row?.source === 'string') {
      uses.push({
        assetKey: row.source,
        referrerPath: 'artifacts/edit_decisions.json',
        pointer: `/cuts/${index}/source`,
        role: 'visual',
      });
    }
  });
  const audio = asRecord(root.audio);
  const narration = asRecord(audio?.narration);
  const segments = Array.isArray(narration?.segments) ? narration.segments : [];
  segments.forEach((item, index) => {
    const row = asRecord(item);
    if (typeof row?.asset_id === 'string') {
      uses.push({
        assetKey: row.asset_id,
        referrerPath: 'artifacts/edit_decisions.json',
        pointer: `/audio/narration/segments/${index}/asset_id`,
        role: 'narration',
      });
    }
  });
  const music = asRecord(audio?.music);
  if (typeof music?.asset_id === 'string') {
    uses.push({
      assetKey: music.asset_id,
      referrerPath: 'artifacts/edit_decisions.json',
      pointer: '/audio/music/asset_id',
      role: 'music',
    });
  }
  if (Array.isArray(audio?.music)) {
    audio.music.forEach((item, index) => {
      const row = asRecord(item);
      if (typeof row?.asset_id === 'string') {
        uses.push({
          assetKey: row.asset_id,
          referrerPath: 'artifacts/edit_decisions.json',
          pointer: `/audio/music/${index}/asset_id`,
          role: 'music',
        });
      }
    });
  }
  const sfx = Array.isArray(audio?.sfx) ? audio.sfx : [];
  sfx.forEach((item, index) => {
    const row = asRecord(item);
    if (typeof row?.asset_id === 'string') {
      uses.push({
        assetKey: row.asset_id,
        referrerPath: 'artifacts/edit_decisions.json',
        pointer: `/audio/sfx/${index}/asset_id`,
        role: 'sfx',
      });
    }
  });
  const subtitles = asRecord(root.subtitles);
  if (typeof subtitles?.source === 'string') {
    uses.push({
      assetKey: subtitles.source,
      referrerPath: 'artifacts/edit_decisions.json',
      pointer: '/subtitles/source',
      role: 'subtitle',
    });
  }
  const overlays = Array.isArray(root.overlays) ? root.overlays : [];
  overlays.forEach((item, index) => {
    const row = asRecord(item);
    const key = typeof row?.asset_id === 'string' ? row.asset_id : typeof row?.source === 'string' ? row.source : '';
    if (key !== '') {
      uses.push({
        assetKey: key,
        referrerPath: 'artifacts/edit_decisions.json',
        pointer: `/overlays/${index}/asset_id`,
        role: 'music',
      });
    }
  });
  return uses;
}

export function parseRenderOutputs(value: unknown): string[] {
  const root = asRecord(value);
  const outputs = Array.isArray(root?.outputs) ? root.outputs : [];
  return outputs.flatMap((item) => {
    const row = asRecord(item);
    return typeof row?.path === 'string' ? [row.path] : [];
  });
}

export function parsePublishExports(value: unknown): string[] {
  const root = asRecord(value);
  const entries = Array.isArray(root?.entries) ? root.entries : [];
  return entries.flatMap((item) => {
    const row = asRecord(item);
    return typeof row?.export_path === 'string' ? [row.export_path] : [];
  });
}
