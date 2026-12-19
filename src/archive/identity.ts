import { validateIdentity } from '../contract/index.js';
import type { IdentityRecord } from '../contract/types.js';
import { BlockedError } from '../errors.js';
import { listTree, showFileAt } from '../git/repo.js';
import { latestIdentity, readWorktreeJson } from '../relations/read.js';

interface ScenePlanScene {
  id?: unknown;
  script_section_id?: unknown;
}

export function identityRel(changeId: string, runId: string): string {
  return `videoflow/identity/${changeId}/${runId}.json`;
}

export function buildScenePlanIdentity(options: {
  repoDir: string;
  projectId: string;
  changeId: string;
  runId: string;
}): IdentityRecord {
  const plan = readWorktreeJson(options.repoDir, 'artifacts/scene_plan.json') as {
    scenes?: ScenePlanScene[];
  } | null;
  if (plan === null || !Array.isArray(plan.scenes)) {
    throw new BlockedError(
      'SCENE_PLAN_MISSING',
      ['artifacts/scene_plan.json'],
      'BLOCKED SCENE_PLAN_MISSING: artifacts/scene_plan.json',
    );
  }

  const previous = latestIdentity(options.repoDir, options.changeId);
  const previousByScene = new Map(
    (previous?.mappings ?? []).map((item) => [item.sceneId, item.logicalSceneId]),
  );
  const sectionOwners = new Map<string, string[]>();
  const mappings = plan.scenes.map((scene, index) => {
    const sceneId = typeof scene.id === 'string' ? scene.id : '';
    const sectionId = typeof scene.script_section_id === 'string' ? scene.script_section_id : '';
    if (sceneId === '' || sectionId === '') {
      throw new BlockedError(
        'IDENTITY_AMBIGUOUS',
        [`artifacts/scene_plan.json#/scenes/${index}`],
        `BLOCKED IDENTITY_AMBIGUOUS: scene ${index} is missing id or script_section_id`,
      );
    }
    const owners = sectionOwners.get(sectionId) ?? [];
    owners.push(sceneId);
    sectionOwners.set(sectionId, owners);
    return {
      logicalSceneId: previousByScene.get(sceneId) ?? `logical-${sectionId}`,
      sceneId,
      sectionId,
      path: 'artifacts/scene_plan.json',
      pointer: `/scenes/${index}`,
      evidence: [`artifacts/scene_plan.json#/scenes/${index}/script_section_id`],
    };
  });

  for (const [sectionId, owners] of sectionOwners) {
    if (owners.length > 1) {
      throw new BlockedError(
        'IDENTITY_AMBIGUOUS',
        owners,
        `BLOCKED IDENTITY_AMBIGUOUS: script_section_id ${sectionId} maps to ${owners.join(', ')}`,
      );
    }
  }

  const logicalIds = new Set<string>();
  for (const mapping of mappings) {
    if (logicalIds.has(mapping.logicalSceneId)) {
      throw new BlockedError(
        'IDENTITY_AMBIGUOUS',
        [mapping.logicalSceneId],
        `BLOCKED IDENTITY_AMBIGUOUS: duplicate logicalSceneId ${mapping.logicalSceneId}`,
      );
    }
    logicalIds.add(mapping.logicalSceneId);
  }

  const validated = validateIdentity({
    format: 1,
    projectId: options.projectId,
    changeId: options.changeId,
    runId: options.runId,
    mappings,
  });
  return {
    ...validated,
    mappings,
  };
}

export function listIdentityRecordsAt(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): IdentityRecord[] {
  const files = listTree(repoDir, sha, env).filter(
    (p) => p.startsWith('videoflow/identity/') && p.endsWith('.json'),
  );
  const records: IdentityRecord[] = [];
  for (const file of files) {
    try {
      const raw = showFileAt(repoDir, sha, file, env);
      records.push(validateIdentity(JSON.parse(raw)));
    } catch {
      // skip invalid/unreadable identity records
    }
  }
  return records;
}

export function resolveInheritedIdentity(options: {
  repoDir: string;
  baseSha: string;
  projectId: string;
  changeId: string;
  runId: string;
  identityMap?: Record<string, { logicalSceneId?: string; predecessors?: string[]; relation?: 'renumber' | 'split' | 'merge' }>;
  env?: NodeJS.ProcessEnv;
}): IdentityRecord {
  const baselineRecords = listIdentityRecordsAt(options.repoDir, options.baseSha, options.env);
  const baseline = baselineRecords[baselineRecords.length - 1];
  if (!baseline) {
    throw new BlockedError(
      'IDENTITY_BASELINE_MISSING',
      [options.baseSha],
      `BLOCKED IDENTITY_BASELINE_MISSING: no identity record reachable from ${options.baseSha}`,
    );
  }
  const byScene = new Map(baseline.mappings.map((m) => [m.sceneId, m.logicalSceneId]));
  const plan = readWorktreeJson(options.repoDir, 'artifacts/scene_plan.json') as {
    scenes?: ScenePlanScene[];
  } | null;
  if (plan === null || !Array.isArray(plan.scenes)) {
    throw new BlockedError(
      'SCENE_PLAN_MISSING',
      ['artifacts/scene_plan.json'],
      'BLOCKED SCENE_PLAN_MISSING: artifacts/scene_plan.json',
    );
  }

  const mappings = plan.scenes.map((scene, index) => {
    const sceneId = typeof scene.id === 'string' ? scene.id : '';
    const sectionId = typeof scene.script_section_id === 'string' ? scene.script_section_id : '';
    if (sceneId === '' || sectionId === '') {
      throw new BlockedError(
        'IDENTITY_AMBIGUOUS',
        [`artifacts/scene_plan.json#/scenes/${index}`],
        `BLOCKED IDENTITY_AMBIGUOUS: scene ${index} is missing id or script_section_id`,
      );
    }
    const override = options.identityMap?.[sceneId];
    const inherited = byScene.get(sceneId);
    const logicalSceneId = override?.logicalSceneId ?? inherited;
    if (!logicalSceneId) {
      throw new BlockedError(
        'IDENTITY_AMBIGUOUS',
        [sceneId, sectionId],
        `BLOCKED IDENTITY_AMBIGUOUS: scene ${sceneId} (${sectionId}) has no baseline identity mapping and no explicit identityMap entry`,
      );
    }
    return {
      logicalSceneId,
      sceneId,
      sectionId,
      path: 'artifacts/scene_plan.json',
      pointer: `/scenes/${index}`,
      evidence: [`artifacts/scene_plan.json#/scenes/${index}/script_section_id`],
      order: index + 1,
      ...(override?.predecessors ? { predecessors: override.predecessors } : {}),
      ...(override?.relation ? { relation: override.relation } : {}),
    };
  });

  const seen = new Set<string>();
  for (const m of mappings) {
    if (seen.has(m.logicalSceneId)) {
      throw new BlockedError(
        'IDENTITY_AMBIGUOUS',
        [m.logicalSceneId],
        `BLOCKED IDENTITY_AMBIGUOUS: duplicate logicalSceneId ${m.logicalSceneId}`,
      );
    }
    seen.add(m.logicalSceneId);
  }

  const validated = validateIdentity({
    format: 1,
    projectId: options.projectId,
    changeId: options.changeId,
    runId: options.runId,
    mappings,
  });
  return {
    ...validated,
    mappings,
  };
}
