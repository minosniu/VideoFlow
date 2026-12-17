import fs from 'node:fs';
import path from 'node:path';
import { SmokeScriptError } from './errors.js';

export const ALLOWED_ASSET_IDS = ['still_sky', 'still_sun', 'still_earth'] as const;
export type AllowedAssetId = (typeof ALLOWED_ASSET_IDS)[number];

export const MIN_SCENE_DURATION_MS = 200;
export const MAX_SCENE_DURATION_MS = 5_000;
export const MIN_SCENE_COUNT = 2;
export const MAX_SCENE_COUNT = 3;
export const SCENE_ID_PATTERN = /^scene_[0-9]{2}$/;
export const MAX_TEXT_CHARS = 200;

export const SCRIPT_JSON_REL = 'metadata/script.json';
export const SCENE_PLAN_JSON_REL = 'metadata/scene_plan.json';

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
