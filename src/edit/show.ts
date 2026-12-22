import { listTree, resolveCommitSha, showFileAt } from '../core/index.js';
import {
  readLegacyIdentitiesAt,
  readLegacyRemixesAt,
  readLegacyStagesAt,
  type LegacyRecordEntry,
} from '../readers/legacy/index.js';
import {
  readAssetManifestAt,
  readEditDecisionsAt,
  readScenePlanAt,
} from '../readers/openmontage/index.js';
import { capabilities, type CapabilityEntry } from './capabilities.js';
import type { EvidenceRecord, ProvenanceRef } from './trace.js';

export interface ShowItem {
  id: string;
  role: 'visual' | 'narration' | 'music' | 'asset';
  path?: string;
  sceneId?: string;
  provenance: ProvenanceRef;
}

export interface ShowResult {
  format: 1;
  rev: string;
  sha: string;
  capabilities: CapabilityEntry[];
  items: ShowItem[];
  evidence: EvidenceRecord[];
  legacy: {
    remixes: LegacyRecordEntry[];
    identities: LegacyRecordEntry[];
    stages: LegacyRecordEntry[];
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadEvidenceAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): EvidenceRecord[] {
  const files = listTree(repoDir, sha, env).filter(
    (p) => p.startsWith('videoflow/evidence/') && p.endsWith('.json'),
  );
  const out: EvidenceRecord[] = [];
  for (const file of files) {
    try {
      const parsed: unknown = JSON.parse(showFileAt(repoDir, sha, file, env));
      if (isRecord(parsed) && parsed.kind === 'videoflow.evidence') {
        out.push(parsed as unknown as EvidenceRecord);
      }
    } catch {
      // Corrupt evidence records are skipped from verified provenance.
    }
  }
  return out;
}

/**
 * Read-only view of a single revision (`vf show <rev>`).
 * Reads exclusively from Git objects; zero dependency on ~/.videoflow.
 */
export function showRevision(
  repoDir: string,
  rev: string,
  env?: NodeJS.ProcessEnv,
): ShowResult {
  const sha = resolveCommitSha(repoDir, rev, env);
  const caps = capabilities(repoDir, sha, env);
  const scenePlan = readScenePlanAt(repoDir, sha, env);
  const assetManifest = readAssetManifestAt(repoDir, sha, env);
  const editDecisions = readEditDecisionsAt(repoDir, sha, env);
  const evidence = loadEvidenceAt(repoDir, sha, env);
  const legacy = {
    remixes: readLegacyRemixesAt(repoDir, sha, env),
    identities: readLegacyIdentitiesAt(repoDir, sha, env),
    stages: readLegacyStagesAt(repoDir, sha, env),
  };

  const items: ShowItem[] = [];
  const cuts =
    editDecisions.status === 'ok' && Array.isArray(editDecisions.data?.cuts)
      ? editDecisions.data.cuts
      : [];

  for (const cut of cuts) {
    if (!isRecord(cut)) continue;
    const cutId = typeof cut.id === 'string' ? cut.id : typeof cut.cut_id === 'string' ? cut.cut_id : undefined;
    const sceneId =
      typeof cut.scene_id === 'string'
        ? cut.scene_id
        : typeof cut.sceneId === 'string'
          ? cut.sceneId
          : undefined;
    const sourcePath = typeof cut.source === 'string' ? cut.source : undefined;
    const role: 'visual' | 'narration' | 'music' =
      cut.role === 'narration' || cut.role === 'music' ? cut.role : 'visual';

    const ev = evidence.find(
      (e) =>
        (cutId !== undefined && e.use.cutId === cutId) ||
        (sceneId !== undefined && e.use.sceneId === sceneId && e.use.role === role),
    );

    const provenance: ProvenanceRef = ev
      ? {
          sourceReleaseId: ev.source.releaseId,
          sourceSha: ev.source.sha,
          sourcePath: ev.source.path,
          confidence: 'verified',
          basis: `videoflow/evidence/@${sha.slice(0, 7)}`,
        }
      : {
          confidence: 'unknown',
          basis: `artifacts/edit_decisions.json@${sha.slice(0, 7)}`,
        };

    items.push({
      id: cutId ?? sceneId ?? sourcePath ?? 'unknown',
      role,
      path: sourcePath,
      sceneId,
      provenance,
    });
  }

  // If no edit_decisions cuts exist, surface asset_manifest items read-only.
  if (items.length === 0 && assetManifest.status === 'ok' && Array.isArray(assetManifest.data?.assets)) {
    for (const asset of assetManifest.data.assets) {
      if (!isRecord(asset)) continue;
      const assetId = typeof asset.id === 'string' ? asset.id : undefined;
      const assetPath = typeof asset.path === 'string' ? asset.path : undefined;
      items.push({
        id: assetId ?? assetPath ?? 'unknown',
        role: 'asset',
        path: assetPath,
        provenance: {
          confidence: 'unknown',
          basis: `artifacts/asset_manifest.json@${sha.slice(0, 7)}`,
        },
      });
    }
  }

  void scenePlan;
  return {
    format: 1,
    rev,
    sha,
    capabilities: caps,
    items,
    evidence,
    legacy,
  };
}
