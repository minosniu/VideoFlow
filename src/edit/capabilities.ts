import {
  hasExplicitSceneCutLink,
  readAssetManifestAt,
  readEditDecisionsAt,
  readScenePlanAt,
  type ArtifactStatus,
} from '../readers/openmontage/index.js';

export type CapabilityOp =
  | 'git_files'
  | 'scene_plan'
  | 'asset_manifest'
  | 'edit_decisions'
  | 'scene_use_link';

export interface CapabilityEntry {
  op: CapabilityOp;
  enabled: boolean;
  status: ArtifactStatus;
  missing: string[];
  reason?: string;
}

/**
 * Single capability matrix (spec §2.3).
 * CLI, GUI and the VF Skill all call this function.
 * Each row is evaluated independently without assuming earlier rows exist.
 */
export function capabilities(
  repoDir: string,
  snapshotSha: string,
  env?: NodeJS.ProcessEnv,
): CapabilityEntry[] {
  const scenePlan = readScenePlanAt(repoDir, snapshotSha, env);
  const assetManifest = readAssetManifestAt(repoDir, snapshotSha, env);
  const editDecisions = readEditDecisionsAt(repoDir, snapshotSha, env);
  const link = hasExplicitSceneCutLink(editDecisions);

  const missingForLink: string[] = [];
  if (scenePlan.status !== 'ok') missingForLink.push('artifacts/scene_plan.json');
  if (editDecisions.status !== 'ok') missingForLink.push('artifacts/edit_decisions.json');
  if (scenePlan.status === 'ok' && editDecisions.status === 'ok' && link.status !== 'ok') {
    missingForLink.push('edit_decisions.cuts[].scene_id');
  }

  return [
    {
      op: 'git_files',
      enabled: true,
      status: 'ok',
      missing: [],
    },
    {
      op: 'scene_plan',
      enabled: scenePlan.status === 'ok',
      status: scenePlan.status,
      missing: scenePlan.status === 'ok' ? [] : ['artifacts/scene_plan.json'],
      reason: scenePlan.reason,
    },
    {
      op: 'asset_manifest',
      enabled: assetManifest.status === 'ok',
      status: assetManifest.status,
      missing: assetManifest.status === 'ok' ? [] : ['artifacts/asset_manifest.json'],
      reason: assetManifest.reason,
    },
    {
      op: 'edit_decisions',
      enabled: editDecisions.status === 'ok',
      status: editDecisions.status,
      missing: editDecisions.status === 'ok' ? [] : ['artifacts/edit_decisions.json'],
      reason: editDecisions.reason,
    },
    {
      op: 'scene_use_link',
      enabled: scenePlan.status === 'ok' && editDecisions.status === 'ok' && link.status === 'ok',
      status:
        scenePlan.status !== 'ok'
          ? scenePlan.status
          : editDecisions.status !== 'ok'
            ? editDecisions.status
            : link.status,
      missing: missingForLink,
      reason:
        scenePlan.status !== 'ok'
          ? scenePlan.reason
          : editDecisions.status !== 'ok'
            ? editDecisions.reason
            : link.reason,
    },
  ];
}
