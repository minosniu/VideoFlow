import { listIdentityRecordsWithIssuesAt, type IdentityIssue } from '../archive/identity.js';
import { listAssets } from './query.js';

export type DiffChangeType =
  | 'content-replaced'
  | 'renamed'
  | 'reordered'
  | 'derived-rebuild'
  | 'reused'
  | 'regenerated-identical'
  | 'added'
  | 'removed';

export interface DiffItem {
  changeType: DiffChangeType;
  path?: string;
  previousPath?: string;
  contentId?: string;
  previousContentId?: string;
  logicalSceneId?: string;
  role?: string;
}

export interface DiffResult {
  format: 1;
  projectId: string;
  fromSha: string;
  toSha: string;
  items: DiffItem[];
  relations: Array<{ type: string; from: string; to: string }>;
  issues: Array<{ code: string; message: string }>;
}

function sceneOrderMap(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): { orderMap: Map<string, number>; issues: IdentityIssue[] } {
  const orderMap = new Map<string, number>();
  const { records, issues } = listIdentityRecordsWithIssuesAt(repoDir, sha, env);
  const latest = records[records.length - 1];
  if (!latest) return { orderMap, issues };
  latest.mappings.forEach((m, index) => {
    orderMap.set(m.logicalSceneId, m.order ?? index + 1);
  });
  return { orderMap, issues };
}

export function diffSnapshots(options: {
  repoDir: string;
  projectId: string;
  fromSha: string;
  toSha: string;
  regeneratedPaths?: Set<string>;
  env?: NodeJS.ProcessEnv;
}): DiffResult {
  const fromGraph = listAssets({ repoDir: options.repoDir, at: options.fromSha, env: options.env });
  const toGraph = listAssets({ repoDir: options.repoDir, at: options.toSha, env: options.env });
  const fromOrderInfo = sceneOrderMap(options.repoDir, options.fromSha, options.env);
  const toOrderInfo = sceneOrderMap(options.repoDir, options.toSha, options.env);
  const fromOrders = fromOrderInfo.orderMap;
  const toOrders = toOrderInfo.orderMap;
  const fromByPath = new Map(fromGraph.items.filter((i) => i.path).map((i) => [i.path!, i]));
  const toByPath = new Map(toGraph.items.filter((i) => i.path).map((i) => [i.path!, i]));
  const fromByContent = new Map(
    fromGraph.items.filter((i) => i.contentId && i.path).map((i) => [i.contentId!, i]),
  );

  const items: DiffItem[] = [];
  const handledFromPaths = new Set<string>();

  for (const [pathKey, toItem] of toByPath) {
    const fromItem = fromByPath.get(pathKey);
    if (fromItem) {
      handledFromPaths.add(pathKey);
      if (fromItem.contentId === toItem.contentId) {
        const sameLogicalId =
          Boolean(fromItem.logicalSceneId) &&
          fromItem.logicalSceneId === toItem.logicalSceneId;
        const fromOrd = sameLogicalId ? fromOrders.get(fromItem.logicalSceneId!) : undefined;
        const toOrd = sameLogicalId ? toOrders.get(toItem.logicalSceneId!) : undefined;
        const isReordered =
          sameLogicalId && fromOrd !== undefined && toOrd !== undefined && fromOrd !== toOrd;
        const changeType: DiffChangeType = options.regeneratedPaths?.has(pathKey)
          ? 'regenerated-identical'
          : isReordered
            ? 'reordered'
            : 'reused';
        items.push({
          changeType,
          path: pathKey,
          ...(toItem.contentId ? { contentId: toItem.contentId } : {}),
          ...(toItem.logicalSceneId ? { logicalSceneId: toItem.logicalSceneId } : {}),
          ...(toItem.role ? { role: toItem.role } : {}),
        });
      } else {
        const isDerived =
          toItem.role === 'final' ||
          pathKey.includes('mix') ||
          pathKey.endsWith('.srt') ||
          toItem.stage === 'compose';
        items.push({
          changeType: isDerived ? 'derived-rebuild' : 'content-replaced',
          path: pathKey,
          ...(toItem.contentId ? { contentId: toItem.contentId } : {}),
          ...(fromItem.contentId ? { previousContentId: fromItem.contentId } : {}),
          ...(toItem.logicalSceneId ? { logicalSceneId: toItem.logicalSceneId } : {}),
          ...(toItem.role ? { role: toItem.role } : {}),
        });
      }
      continue;
    }

    const renamedFrom = toItem.contentId ? fromByContent.get(toItem.contentId) : undefined;
    if (renamedFrom && renamedFrom.path && !toByPath.has(renamedFrom.path)) {
      handledFromPaths.add(renamedFrom.path);
      items.push({
        changeType: 'renamed',
        path: pathKey,
        previousPath: renamedFrom.path,
        ...(toItem.contentId ? { contentId: toItem.contentId } : {}),
        ...(toItem.logicalSceneId ? { logicalSceneId: toItem.logicalSceneId } : {}),
        ...(toItem.role ? { role: toItem.role } : {}),
      });
    } else {
      items.push({
        changeType: 'added',
        path: pathKey,
        ...(toItem.contentId ? { contentId: toItem.contentId } : {}),
        ...(toItem.logicalSceneId ? { logicalSceneId: toItem.logicalSceneId } : {}),
        ...(toItem.role ? { role: toItem.role } : {}),
      });
    }
  }

  for (const [pathKey, fromItem] of fromByPath) {
    if (!handledFromPaths.has(pathKey)) {
      items.push({
        changeType: 'removed',
        path: pathKey,
        ...(fromItem.contentId ? { previousContentId: fromItem.contentId } : {}),
        ...(fromItem.logicalSceneId ? { logicalSceneId: fromItem.logicalSceneId } : {}),
        ...(fromItem.role ? { role: fromItem.role } : {}),
      });
    }
  }

  return {
    format: 1,
    projectId: options.projectId,
    fromSha: options.fromSha,
    toSha: options.toSha,
    items,
    relations: [],
    issues: [...fromOrderInfo.issues, ...toOrderInfo.issues].map((i) => ({
      code: i.code,
      message: `${i.file}: ${i.message}`,
    })),
  };
}
