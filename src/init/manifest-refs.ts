import type { ManifestRewrite, ManualRefCheck } from './report.js';

export const SUPPORTED_POINTER_PATTERNS = [
  'asset_manifest.json:/assets/*/path',
  'asset_manifest.json:/assets/*/voice_performance/sample_path',
  'edit_decisions.json:/cuts/*/source',
  'edit_decisions.json:/subtitles/source',
] as const;

function detectIndent(text: string): number | string {
  const match = text.match(/\n([ \t]+)"/);
  return match?.[1] ?? 2;
}

function resolveMoveValue(
  raw: string,
  moveMap: ReadonlyMap<string, string>,
): { oldPath: string; newPath: string } | null {
  if (/^[a-zA-Z]+:\/\//.test(raw) || raw.startsWith('/') || raw.includes('..')) {
    return null;
  }
  const hasDotSlash = raw.startsWith('./');
  const key = hasDotSlash ? raw.slice(2) : raw;
  const target = moveMap.get(key);
  if (!target) return null;
  return {
    oldPath: raw,
    newPath: hasDotSlash ? `./${target}` : target,
  };
}

export interface ManifestPlanResult {
  newContent: string;
  rewrites: ManifestRewrite[];
  manualRefChecks: ManualRefCheck[];
  parseError?: string;
}

export function planManifestRewrites(
  file: string,
  rawText: string,
  moveMap: ReadonlyMap<string, string>,
  assetIds: ReadonlySet<string>,
): ManifestPlanResult {
  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    return {
      newContent: rawText,
      rewrites: [],
      manualRefChecks: [],
      parseError: err instanceof Error ? err.message : String(err),
    };
  }

  const rewrites: ManifestRewrite[] = [];
  const manualRefChecks: ManualRefCheck[] = [];

  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    if (file.endsWith('asset_manifest.json') && Array.isArray(obj.assets)) {
      for (let i = 0; i < obj.assets.length; i++) {
        const asset = obj.assets[i] as Record<string, unknown> | undefined;
        if (!asset || typeof asset !== 'object') continue;
        if (typeof asset.path === 'string') {
          const hit = resolveMoveValue(asset.path, moveMap);
          if (hit) {
            asset.path = hit.newPath;
            rewrites.push({
              file,
              pointer: `/assets/${i}/path`,
              oldPath: hit.oldPath,
              newPath: hit.newPath,
              status: 'planned',
            });
          }
        }
        const vp = asset.voice_performance as Record<string, unknown> | undefined;
        if (vp && typeof vp === 'object' && typeof vp.sample_path === 'string') {
          const hit = resolveMoveValue(vp.sample_path, moveMap);
          if (hit) {
            vp.sample_path = hit.newPath;
            rewrites.push({
              file,
              pointer: `/assets/${i}/voice_performance/sample_path`,
              oldPath: hit.oldPath,
              newPath: hit.newPath,
              status: 'planned',
            });
          }
        }
      }
    }

    if (file.endsWith('edit_decisions.json')) {
      if (Array.isArray(obj.cuts)) {
        for (let i = 0; i < obj.cuts.length; i++) {
          const cut = obj.cuts[i] as Record<string, unknown> | undefined;
          if (!cut || typeof cut !== 'object' || typeof cut.source !== 'string') continue;
          const hit = resolveMoveValue(cut.source, moveMap);
          if (!hit) continue;
          if (assetIds.has(cut.source)) {
            manualRefChecks.push({ file, line: 1, oldPath: cut.source });
            continue;
          }
          cut.source = hit.newPath;
          rewrites.push({
            file,
            pointer: `/cuts/${i}/source`,
            oldPath: hit.oldPath,
            newPath: hit.newPath,
            status: 'planned',
          });
        }
      }
      const subs = obj.subtitles as Record<string, unknown> | undefined;
      if (subs && typeof subs === 'object' && typeof subs.source === 'string') {
        const hit = resolveMoveValue(subs.source, moveMap);
        if (hit) {
          if (assetIds.has(subs.source)) {
            manualRefChecks.push({ file, line: 1, oldPath: subs.source });
          } else {
            subs.source = hit.newPath;
            rewrites.push({
              file,
              pointer: '/subtitles/source',
              oldPath: hit.oldPath,
              newPath: hit.newPath,
              status: 'planned',
            });
          }
        }
      }
    }
  }

  if (rewrites.length === 0) {
    return { newContent: rawText, rewrites, manualRefChecks };
  }

  const trailingNewline = rawText.endsWith('\n') ? '\n' : '';
  const isSingleLine = !rawText.trimEnd().includes('\n');
  const indent = isSingleLine ? undefined : detectIndent(rawText);
  const newContent = `${JSON.stringify(data, null, indent)}${trailingNewline}`;
  return { newContent, rewrites, manualRefChecks };
}

export function scanManualTextRefs(
  file: string,
  text: string,
  oldPaths: readonly string[],
): ManualRefCheck[] {
  if (oldPaths.length === 0) return [];
  const checks: ManualRefCheck[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const oldPath of oldPaths) {
      if (line.includes(oldPath)) {
        checks.push({ file, line: i + 1, oldPath });
      }
    }
  }
  return checks;
}
