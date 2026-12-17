import fs from 'node:fs';
import path from 'node:path';
import { SmokeScriptError } from './errors.js';
import type { IncrementalEditRequest, IncrementalMusicConfig } from './types.js';

export const ALLOWED_ASSET_IDS = ['still_sky', 'still_sun', 'still_earth'] as const;
export type AllowedAssetId = (typeof ALLOWED_ASSET_IDS)[number];

export const MIN_SCENE_DURATION_MS = 200;
export const MAX_SCENE_DURATION_MS = 5_000;
export const MIN_SCENE_COUNT = 2;
export const MAX_SCENE_COUNT = 3;
export const MAX_INCREMENTAL_SCENE_COUNT = 5;
export const SCENE_ID_PATTERN = /^scene_[0-9]{2}$/;
export const MAX_TEXT_CHARS = 200;

export const SCRIPT_JSON_REL = 'metadata/script.json';
export const SCENE_PLAN_JSON_REL = 'metadata/scene_plan.json';
export const INCREMENTAL_EDITS_JSON_REL = 'metadata/incremental_edits.json';
export const DEPENDENCY_INDEX_JSON_REL = 'metadata/dependency_index.json';

export interface SmokeScene {
  id: string;
  narration: string;
  visual: string;
  durationMs: number;
  assetId: AllowedAssetId;
}

export interface SmokeScript {
  topic: string;
  scenes: SmokeScene[];
}

export interface PlannedScene extends SmokeScene {
  startMs: number;
  endMs: number;
}

export interface ScenePlan {
  topic: string;
  totalDurationMs: number;
  scenes: PlannedScene[];
}

const ALLOWED_ASSET_SET = new Set<string>(ALLOWED_ASSET_IDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new SmokeScriptError(
      [
        'Stage script: agent output file is empty.',
        'Fix: ensure `codex exec -o <file>` writes a JSON object matching the T7 scene schema, then retry npm run smoke:local.',
      ].join('\n'),
    );
  }
  const fence = /^```(?:json)?\s*([\s\S]*?)```/m.exec(trimmed);
  const candidate = (fence?.[1] ?? trimmed).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new SmokeScriptError(
      [
        'Stage script: agent output is missing a JSON object.',
        'Fix: prompt the local model for a single JSON object (topic + scenes). Do not send tool commands or URLs.',
      ].join('\n'),
    );
  }
  const slice = candidate.slice(start, end + 1);
  try {
    return JSON.parse(slice) as unknown;
  } catch (cause) {
    throw new SmokeScriptError(
      [
        'Stage script: agent output is not valid JSON.',
        'Fix: require strict JSON (unique scene ids, narration, visual, duration_ms, allowlisted asset_id) with no trailing commentary.',
      ].join('\n'),
      { cause },
    );
  }
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SmokeScriptError(
      [
        `Stage script: "${field}" must be a non-empty string.`,
        'Fix: regenerate the local script so every scene has narration, visual, and a unique id.',
      ].join('\n'),
    );
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_TEXT_CHARS) {
    throw new SmokeScriptError(
      [
        `Stage script: "${field}" exceeds ${MAX_TEXT_CHARS} characters.`,
        'Fix: shorten narration/visual text and keep the synthetic topic brief.',
      ].join('\n'),
    );
  }
  return trimmed;
}

function requireDurationMs(value: unknown, sceneId: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new SmokeScriptError(
      [
        `Stage script: scene "${sceneId}" duration_ms must be an integer.`,
        `Fix: use a positive duration between ${MIN_SCENE_DURATION_MS} and ${MAX_SCENE_DURATION_MS} ms.`,
      ].join('\n'),
    );
  }
  if (value < MIN_SCENE_DURATION_MS || value > MAX_SCENE_DURATION_MS) {
    throw new SmokeScriptError(
      [
        `Stage script: scene "${sceneId}" duration_ms=${value} is out of bounds.`,
        `Fix: keep each scene between ${MIN_SCENE_DURATION_MS} and ${MAX_SCENE_DURATION_MS} ms.`,
      ].join('\n'),
    );
  }
  return value;
}

function requireAssetId(value: unknown, sceneId: string): AllowedAssetId {
  if (typeof value !== 'string' || !ALLOWED_ASSET_SET.has(value)) {
    throw new SmokeScriptError(
      [
        `Stage script: scene "${sceneId}" asset_id is not allowlisted.`,
        `Fix: pick one of ${ALLOWED_ASSET_IDS.join(', ')}. Local compose ignores model URLs and commands.`,
      ].join('\n'),
    );
  }
  return value as AllowedAssetId;
}

export interface ParseSmokeScriptOptions {
  minScenes?: number;
  maxScenes?: number;
}

export function parseSmokeScript(
  raw: string,
  options: ParseSmokeScriptOptions = {},
): SmokeScript {
  const minScenes = options.minScenes ?? MIN_SCENE_COUNT;
  const maxScenes = options.maxScenes ?? MAX_SCENE_COUNT;
  const parsed = extractJsonObject(raw);
  if (!isRecord(parsed)) {
    throw new SmokeScriptError(
      [
        'Stage script: root value must be a JSON object.',
        'Fix: emit { "topic": string, "scenes": [...] } and nothing else.',
      ].join('\n'),
    );
  }
  const topic = requireNonEmptyString(parsed.topic, 'topic');
  const scenesRaw = parsed.scenes;
  if (!Array.isArray(scenesRaw)) {
    throw new SmokeScriptError(
      [
        'Stage script: "scenes" must be an array.',
        `Fix: include ${minScenes}–${maxScenes} scenes with unique ids and allowlisted asset_id values.`,
      ].join('\n'),
    );
  }
  if (scenesRaw.length < minScenes || scenesRaw.length > maxScenes) {
    throw new SmokeScriptError(
      [
        `Stage script: expected ${minScenes}–${maxScenes} scenes, got ${scenesRaw.length}.`,
        `Fix: regenerate with ${minScenes === maxScenes ? minScenes : `${minScenes}–${maxScenes}`} distinct shots for the topic.`,
      ].join('\n'),
    );
  }
  const scenes: SmokeScene[] = [];
  const seen = new Set<string>();
  for (const [index, item] of scenesRaw.entries()) {
    if (!isRecord(item)) {
      throw new SmokeScriptError(
        [
          `Stage script: scenes[${index}] must be an object.`,
          'Fix: each scene needs id, narration, visual, duration_ms, asset_id.',
        ].join('\n'),
      );
    }
    const fallbackId = `scenes[${index}]`;
    const id = requireNonEmptyString(item.id, `${fallbackId}.id`);
    if (!SCENE_ID_PATTERN.test(id)) {
      throw new SmokeScriptError(
        [
          `Stage script: scene id "${id}" must match ${SCENE_ID_PATTERN}.`,
          'Fix: use scene_01, scene_02, scene_03.',
        ].join('\n'),
      );
    }
    if (seen.has(id)) {
      throw new SmokeScriptError(
        [
          `Stage script: duplicate scene id "${id}".`,
          'Fix: give every scene a unique id.',
        ].join('\n'),
      );
    }
    seen.add(id);
    scenes.push({
      id,
      narration: requireNonEmptyString(item.narration, `${id}.narration`),
      visual: requireNonEmptyString(item.visual, `${id}.visual`),
      durationMs: requireDurationMs(item.duration_ms, id),
      assetId: requireAssetId(item.asset_id, id),
    });
  }
  return { topic, scenes };
}

export function deriveScenePlan(script: SmokeScript): ScenePlan {
  let cursor = 0;
  const scenes: PlannedScene[] = script.scenes.map((scene) => {
    const startMs = cursor;
    const endMs = startMs + scene.durationMs;
    cursor = endMs;
    return { ...scene, startMs, endMs };
  });
  return {
    topic: script.topic,
    totalDurationMs: cursor,
    scenes,
  };
}

export function writeScriptArtifacts(projectDir: string, script: SmokeScript, plan: ScenePlan): void {
  const metadataDir = path.join(projectDir, 'metadata');
  fs.mkdirSync(metadataDir, { recursive: true });
  const scriptPath = path.join(projectDir, SCRIPT_JSON_REL);
  const planPath = path.join(projectDir, SCENE_PLAN_JSON_REL);
  fs.writeFileSync(
    scriptPath,
    `${JSON.stringify(
      {
        topic: script.topic,
        scenes: script.scenes.map((scene) => ({
          id: scene.id,
          narration: scene.narration,
          visual: scene.visual,
          duration_ms: scene.durationMs,
          asset_id: scene.assetId,
        })),
      },
      null,
      2,
    )}\n`,
  );
  fs.writeFileSync(
    planPath,
    `${JSON.stringify(
      {
        topic: plan.topic,
        total_duration_ms: plan.totalDurationMs,
        scenes: plan.scenes.map((scene) => ({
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
}

export function loadAgentOutputFile(outputFile: string): string {
  try {
    return fs.readFileSync(outputFile, 'utf8');
  } catch (cause) {
    throw new SmokeScriptError(
      [
        `Stage script: missing agent output file: ${path.basename(outputFile)}.`,
        'Fix: pass `codex exec -o <fresh-file>` and confirm the local model wrote JSON before compose.',
      ].join('\n'),
      { cause },
    );
  }
}

export interface PersistedIncrementalEdits {
  version: 1;
  shots: Record<
    string,
    {
      narration?: string;
      visual?: string;
      durationMs?: number;
      assetId?: AllowedAssetId;
    }
  >;
  shotOrder?: string[];
  music: IncrementalMusicConfig | null;
  visualSettings?: Record<string, unknown>;
  speechSettings?: Record<string, unknown>;
  encoderSettings?: Record<string, unknown>;
}

export function applyIncrementalEditsToScript(
  baseScript: SmokeScript,
  edit: IncrementalEditRequest,
  priorEdits?: PersistedIncrementalEdits | null,
): { script: SmokeScript; persisted: PersistedIncrementalEdits } {
  const baseById = new Map<string, SmokeScene>();
  for (const scene of baseScript.scenes) {
    if (!SCENE_ID_PATTERN.test(scene.id)) {
      throw new SmokeScriptError(`Invalid base scene id "${scene.id}".`);
    }
    if (baseById.has(scene.id)) {
      throw new SmokeScriptError(`Duplicate base scene id "${scene.id}".`);
    }
    baseById.set(scene.id, { ...scene });
  }

  const mergedShotEdits: PersistedIncrementalEdits['shots'] = {};
  if (priorEdits?.shots) {
    for (const [id, patch] of Object.entries(priorEdits.shots)) {
      if (!baseById.has(id)) {
        throw new SmokeScriptError(`Unknown shot id "${id}" in persisted edits.`);
      }
      mergedShotEdits[id] = { ...patch };
    }
  }

  if (edit.shots !== undefined) {
    const seenEditIds = new Set<string>();
    for (const patch of edit.shots) {
      if (typeof patch.id !== 'string' || !SCENE_ID_PATTERN.test(patch.id)) {
        throw new SmokeScriptError(`Invalid shot id "${String(patch.id)}" in edit request.`);
      }
      if (seenEditIds.has(patch.id)) {
        throw new SmokeScriptError(`Duplicate shot id "${patch.id}" in edit request.`);
      }
      if (!baseById.has(patch.id)) {
        throw new SmokeScriptError(`Unknown shot id "${patch.id}" in edit request.`);
      }
      seenEditIds.add(patch.id);
      const nextPatch = { ...(mergedShotEdits[patch.id] ?? {}) };
      if (patch.narration !== undefined) {
        nextPatch.narration = requireNonEmptyString(patch.narration, `${patch.id}.narration`);
      }
      if (patch.visual !== undefined) {
        nextPatch.visual = requireNonEmptyString(patch.visual, `${patch.id}.visual`);
      }
      if (patch.durationMs !== undefined) {
        nextPatch.durationMs = requireDurationMs(patch.durationMs, patch.id);
      }
      if (patch.assetId !== undefined) {
        nextPatch.assetId = requireAssetId(patch.assetId, patch.id);
      }
      mergedShotEdits[patch.id] = nextPatch;
    }
  }

  let effectiveOrder = priorEdits?.shotOrder
    ? [...priorEdits.shotOrder]
    : baseScript.scenes.map((s) => s.id);

  if (edit.shotOrder !== undefined) {
    const seenOrder = new Set<string>();
    for (const id of edit.shotOrder) {
      if (typeof id !== 'string' || !SCENE_ID_PATTERN.test(id)) {
        throw new SmokeScriptError(`Invalid shot id "${String(id)}" in shotOrder.`);
      }
      if (seenOrder.has(id)) {
        throw new SmokeScriptError(`Duplicate shot id "${id}" in shotOrder.`);
      }
      if (!baseById.has(id)) {
        throw new SmokeScriptError(`Unknown shot id "${id}" in shotOrder.`);
      }
      seenOrder.add(id);
    }
    if (seenOrder.size !== baseById.size) {
      throw new SmokeScriptError(
        `shotOrder must include all ${baseById.size} scenes (got ${seenOrder.size}).`,
      );
    }
    effectiveOrder = [...edit.shotOrder];
  } else if (priorEdits?.shotOrder) {
    if (
      effectiveOrder.length !== baseById.size ||
      new Set(effectiveOrder).size !== baseById.size ||
      effectiveOrder.some((id) => !baseById.has(id))
    ) {
      throw new SmokeScriptError('Persisted shotOrder does not match base script scenes.');
    }
  }

  const effectiveScenes: SmokeScene[] = effectiveOrder.map((id) => {
    const base = baseById.get(id)!;
    const patch = mergedShotEdits[id];
    return {
      id: base.id,
      narration: patch?.narration ?? base.narration,
      visual: patch?.visual ?? base.visual,
      durationMs: patch?.durationMs ?? base.durationMs,
      assetId: patch?.assetId ?? base.assetId,
    };
  });

  const music =
    edit.music !== undefined
      ? edit.music
      : priorEdits?.music !== undefined
        ? priorEdits.music
        : null;

  const persisted: PersistedIncrementalEdits = {
    version: 1,
    shots: mergedShotEdits,
    ...(edit.shotOrder !== undefined || priorEdits?.shotOrder !== undefined
      ? { shotOrder: effectiveOrder }
      : {}),
    music,
    ...(edit.visualSettings !== undefined || priorEdits?.visualSettings !== undefined
      ? { visualSettings: { ...(priorEdits?.visualSettings ?? {}), ...(edit.visualSettings ?? {}) } }
      : {}),
    ...(edit.speechSettings !== undefined || priorEdits?.speechSettings !== undefined
      ? { speechSettings: { ...(priorEdits?.speechSettings ?? {}), ...(edit.speechSettings ?? {}) } }
      : {}),
    ...(edit.encoderSettings !== undefined || priorEdits?.encoderSettings !== undefined
      ? { encoderSettings: { ...(priorEdits?.encoderSettings ?? {}), ...(edit.encoderSettings ?? {}) } }
      : {}),
  };

  return {
    script: {
      topic: baseScript.topic,
      scenes: effectiveScenes,
    },
    persisted,
  };
}
