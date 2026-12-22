import type { SnapshotNativeState, SnapshotTreeEntry } from './snapshot.js';

export type CapabilityReasonCode = 'missing' | 'unsupported' | 'corrupt' | 'ambiguous';

export interface CapabilityReason {
  code: CapabilityReasonCode;
  artifact: string;
  message: string;
}

export interface SnapshotCapabilities {
  canReadSource: boolean;
  canWriteTarget: boolean;
  canHistory: boolean;
  canPreview: boolean;
  canImport: boolean;
  canRemixReplace: boolean;
  reasons: CapabilityReason[];
}

/**
 * Compute read/write capabilities for a snapshot.
 * Media-only projects still get history, preview, and import; remix replace requires
 * valid native edit_decisions (and scene_plan/asset_manifest where applicable).
 */
export function checkSnapshotCapabilities(
  treeEntries: SnapshotTreeEntry[],
  native: SnapshotNativeState,
): SnapshotCapabilities {
  const reasons: CapabilityReason[] = [];
  const hasCorruptPointer = treeEntries.some((e) => e.corruptPointer);
  if (hasCorruptPointer) {
    for (const e of treeEntries) {
      if (e.corruptPointer) {
        reasons.push({
          code: 'corrupt',
          artifact: e.path,
          message: `LFS pointer at ${e.path} is corrupt`,
        });
      }
    }
  }

  for (const [label, state] of [
    ['asset_manifest', native.assetManifest],
    ['scene_plan', native.scenePlan],
    ['edit_decisions', native.editDecisions],
  ] as const) {
    if (state.status === 'missing') {
      reasons.push({
        code: 'missing',
        artifact: state.path || label,
        message: `${label} is missing in this snapshot`,
      });
    } else if (state.status === 'corrupt') {
      reasons.push({
        code: 'corrupt',
        artifact: state.path || label,
        message: `${label} is corrupt: ${state.error ?? 'invalid JSON'}`,
      });
    }
  }

  const editOk = native.editDecisions.status === 'present';
  const manifestOk = native.assetManifest.status === 'present';
  const canRemixReplace = editOk && !hasCorruptPointer;

  return {
    canReadSource: true,
    canWriteTarget: canRemixReplace,
    canHistory: true,
    canPreview: true,
    canImport: !hasCorruptPointer,
    canRemixReplace,
    reasons: manifestOk && editOk && !hasCorruptPointer ? [] : reasons,
  };
}
