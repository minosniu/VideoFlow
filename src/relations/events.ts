import fs from 'node:fs';
import path from 'node:path';
import type { StageEvent } from '../contract/types.js';
import { gitBlobId, isLfsPath, sha256File } from '../git/index.js';
import { latestIdentity, listWorktreeStageRecords, readWorktreeJson } from './read.js';
import {
  parseAssetManifest,
  parseEditUses,
  parsePublishExports,
  parseRenderOutputs,
  parseScriptSections,
  roleForAssetType,
} from './parsers.js';

function contentFor(repoDir: string, rel: string, env?: NodeJS.ProcessEnv): StageEvent['content'] | undefined {
  const abs = path.join(repoDir, rel);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return undefined;
  }
  if (isLfsPath(rel)) {
    const digest = sha256File(abs);
    return { storage: 'lfs', oid: `sha256:${digest.oid}`, bytes: digest.bytes };
  }
  return { storage: 'git', blobId: gitBlobId(repoDir, rel, env), bytes: fs.statSync(abs).size };
}

function contentIdOf(event: StageEvent): string | undefined {
  if (event.content?.storage === 'lfs') return event.content.oid;
  if (event.content?.storage === 'git') return event.content.blobId;
  return undefined;
}

function priorEvents(repoDir: string): StageEvent[] {
  return listWorktreeStageRecords(repoDir).flatMap((record) => record.events);
}

function findProducer(events: StageEvent[], key: string): StageEvent | undefined {
  return [...events].reverse().find(
    (event) =>
      (event.action === 'generate' || event.action === 'import' || event.action === 'copy' || event.action === 'derive' || event.action === 'rename' || event.action === 'replace') &&
      (event.assetId === key || event.path === key),
  );
}

function fallbackEvents(
  repoDir: string,
  runId: string,
  paths: string[],
  env?: NodeJS.ProcessEnv,
): StageEvent[] {
  return paths
    .filter((rel) => !rel.startsWith('videoflow/'))
    .map((rel, index) => {
      const event: StageEvent = {
        eventId: `${runId}:file-${index + 1}`,
        action: 'import',
        inputs: [],
        path: rel,
        evidence: [rel],
      };
      const content = contentFor(repoDir, rel, env);
      if (content !== undefined) {
        event.content = content;
        if (isLfsPath(rel)) {
          event.action = 'generate';
        }
      }
      return event;
    });
}

export function buildStageEvents(options: {
  repoDir: string;
  runId: string;
  stage: string;
  changeId: string;
  paths: string[];
  provided?: StageEvent[];
  env?: NodeJS.ProcessEnv;
}): StageEvent[] {
  if (options.provided && options.provided.length > 0) {
    return options.provided;
  }

  const prior = priorEvents(options.repoDir);
  const identity = latestIdentity(options.repoDir, options.changeId);
  const events: StageEvent[] = [];

  if (options.stage === 'script') {
    const script = readWorktreeJson(options.repoDir, 'artifacts/script.json');
    for (const section of parseScriptSections(script)) {
      events.push({
        eventId: `${options.runId}:${section.id}`,
        action: 'generate',
        inputs: [],
        path: 'artifacts/script.json',
        pointer: `/sections/${section.index}`,
        sectionId: section.id,
        evidence: [`artifacts/script.json#/sections/${section.index}`],
        content: contentFor(options.repoDir, 'artifacts/script.json', options.env),
      });
    }
  }

  if (options.stage === 'scene_plan' && identity !== null) {
    for (const mapping of identity.mappings) {
      const scriptEvent = [...prior].reverse().find((event) => event.sectionId === mapping.sectionId);
      events.push({
        eventId: `${options.runId}:${mapping.sceneId}`,
        action: 'reference',
        inputs: scriptEvent
          ? [{ eventId: scriptEvent.eventId, contentId: contentIdOf(scriptEvent) ?? mapping.sectionId }]
          : [],
        path: mapping.path,
        pointer: mapping.pointer,
        referrerPath: mapping.path,
        sceneId: mapping.sceneId,
        logicalSceneId: mapping.logicalSceneId,
        sectionId: mapping.sectionId,
        evidence: mapping.evidence,
      });
    }
  }

  if (options.stage === 'assets') {
    const manifest = readWorktreeJson(options.repoDir, 'artifacts/asset_manifest.json');
    const assets = parseAssetManifest(manifest);
    assets.forEach((asset) => {
      const mapping = identity?.mappings.find((item) => item.sceneId === asset.sceneId);
      const sectionId = asset.sectionId ?? mapping?.sectionId;
      const scriptEvent = sectionId
        ? [...prior].reverse().find((event) => event.sectionId === sectionId && event.path === 'artifacts/script.json')
        : undefined;
      const globalMusic = asset.type === 'music' && (asset.sceneId === '' || asset.sceneId === 'global');
      const event: StageEvent = {
        eventId: `${options.runId}:${asset.id}`,
        action: 'generate',
        inputs: scriptEvent
          ? [{ eventId: scriptEvent.eventId, contentId: contentIdOf(scriptEvent) ?? sectionId ?? asset.id }]
          : [],
        path: asset.path,
        assetId: asset.id,
        role: roleForAssetType(asset.type),
        evidence: [
          `artifacts/asset_manifest.json#/assets/${asset.index}`,
          `videoflow/receipts/${options.runId}/${asset.id}.json`,
        ],
      };
      const content = contentFor(options.repoDir, asset.path, options.env);
      if (content !== undefined) event.content = content;
      if (!globalMusic && asset.sceneId !== '') event.sceneId = asset.sceneId;
      if (!globalMusic && mapping !== undefined) event.logicalSceneId = mapping.logicalSceneId;
      if (sectionId !== undefined) event.sectionId = sectionId;
      if (asset.durationSeconds !== undefined) event.durationSeconds = asset.durationSeconds;
      const previous = [...prior].reverse().find((item) => item.path === asset.path && item.content !== undefined);
      if (previous !== undefined && contentIdOf(previous) !== contentIdOf(event)) {
        event.action = 'replace';
        event.replacedEventId = previous.eventId;
        event.inputs = [{ eventId: previous.eventId, contentId: contentIdOf(previous) ?? previous.eventId }];
      }
      const renamed = [...prior].reverse().find(
        (item) => item.path !== undefined && item.path !== asset.path && contentIdOf(item) === contentIdOf(event),
      );
      if (renamed !== undefined && previous === undefined) {
        event.action = 'rename';
        event.inputs = [{ eventId: renamed.eventId, contentId: contentIdOf(renamed) ?? renamed.eventId }];
      }
      events.push(event);
    });
  }

  if (options.stage === 'edit') {
    const uses = parseEditUses(readWorktreeJson(options.repoDir, 'artifacts/edit_decisions.json'));
    const refEvents: StageEvent[] = [];
    uses.forEach((use, index) => {
      const producer = findProducer(prior, use.assetKey);
      const refEvent: StageEvent = {
        eventId: `${options.runId}:ref-${index + 1}`,
        action: 'reference',
        inputs: producer
          ? [{ eventId: producer.eventId, contentId: contentIdOf(producer) ?? use.assetKey }]
          : [],
        path: producer?.path,
        assetId: producer?.assetId ?? use.assetKey,
        role: use.role,
        pointer: use.pointer,
        referrerPath: use.referrerPath,
        sceneId: producer?.sceneId,
        logicalSceneId: producer?.logicalSceneId,
        sectionId: producer?.sectionId,
        evidence: [`${use.referrerPath}#${use.pointer}`],
      };
      refEvents.push(refEvent);
      events.push(refEvent);
    });
    const editOutputs = [
      ...new Set(
        options.paths.filter(
          (rel) =>
            rel !== 'artifacts/edit_decisions.json' &&
            !rel.startsWith('videoflow/') &&
            (isLfsPath(rel) || rel.startsWith('edit/')),
        ),
      ),
    ];
    editOutputs.forEach((rel, index) => {
      const event: StageEvent = {
        eventId: `${options.runId}:out-${index + 1}`,
        action: 'derive',
        inputs: refEvents.map((item) => ({
          eventId: item.eventId,
          contentId: item.inputs[0]?.contentId ?? item.eventId,
        })),
        path: rel,
        evidence: [rel, `videoflow/receipts/${options.runId}`],
      };
      const content = contentFor(options.repoDir, rel, options.env);
      if (content !== undefined) event.content = content;
      events.push(event);
    });
  }

  if (options.stage === 'compose') {
    const outputs = parseRenderOutputs(readWorktreeJson(options.repoDir, 'artifacts/render_report.json'));
    const targets = [...new Set([...outputs, ...options.paths.filter((rel) => isLfsPath(rel))])];
    const editRefs = prior.filter((event) => event.action === 'reference' && event.referrerPath === 'artifacts/edit_decisions.json');
    targets.forEach((rel, index) => {
      const outputIndex = outputs.indexOf(rel);
      const event: StageEvent = {
        eventId: `${options.runId}:final-${index + 1}`,
        action: 'derive',
        inputs: editRefs.map((item) => ({
          eventId: item.eventId,
          contentId: item.inputs[0]?.contentId ?? item.eventId,
        })),
        path: rel,
        role: outputIndex >= 0 ? 'final' : 'other',
        evidence: [
          outputIndex >= 0 ? `artifacts/render_report.json#/outputs/${outputIndex}/path` : rel,
          `videoflow/receipts/${options.runId}`,
        ],
      };
      const content = contentFor(options.repoDir, rel, options.env);
      if (content !== undefined) event.content = content;
      events.push(event);
    });
  }

  if (options.stage === 'publish') {
    const exportDirs = parsePublishExports(readWorktreeJson(options.repoDir, 'artifacts/publish_log.json'));
    const exportFiles = options.paths.filter((rel) => rel.startsWith('exports/') && isLfsPath(rel));
    const finals = prior.filter((event) => event.role === 'final' && event.path !== undefined);
    exportFiles.forEach((rel, index) => {
      const content = contentFor(options.repoDir, rel, options.env);
      const source = finals.find((event) => event.content && content && event.content.storage === 'lfs' && content.storage === 'lfs' && event.content.oid === content.oid)
        ?? finals[0];
      const same = source?.content && content && source.content.storage === 'lfs' && content.storage === 'lfs' && source.content.oid === content.oid;
      const event: StageEvent = {
        eventId: `${options.runId}:export-${index + 1}`,
        action: same ? 'copy' : 'derive',
        inputs: source
          ? [{ eventId: source.eventId, contentId: contentIdOf(source) ?? source.eventId }]
          : [],
        path: rel,
        role: 'export',
        evidence: [
          exportDirs[0] ? `artifacts/publish_log.json#/entries/0/export_path` : rel,
        ],
      };
      if (content !== undefined) event.content = content;
      events.push(event);
    });
  }

  if (events.length === 0) {
    return fallbackEvents(options.repoDir, options.runId, options.paths, options.env);
  }
  return events;
}
