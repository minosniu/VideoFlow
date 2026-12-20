import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runGit } from '../git/exec.js';
import { listSnapshots, type SnapshotGraph } from '../git/snapshots.js';
import { projectStateDir } from '../state/paths.js';

const require = createRequire(import.meta.url);

export type IndexBackend = 'sqlite' | 'json';

export interface DerivedIndexInfo {
  backend: IndexBackend;
  path: string;
  projectId: string;
  snapshotCount: number;
  edgeCount: number;
  refsDigest: string;
  rebuiltAt: string;
  sqliteError?: string;
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): void;
    all(...params: unknown[]): Array<Record<string, unknown>>;
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}

function loadSqliteCtor(): {
  ctor: (new (filePath: string) => SqliteDatabaseLike) | null;
  error?: string;
} {
  try {
    const mod = require('node:sqlite') as { DatabaseSync?: new (filePath: string) => SqliteDatabaseLike };
    if (typeof mod.DatabaseSync === 'function') {
      return { ctor: mod.DatabaseSync };
    }
    return { ctor: null, error: 'node:sqlite did not export DatabaseSync' };
  } catch (err) {
    return { ctor: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function computeRefsDigest(repoDir: string, env?: NodeJS.ProcessEnv): string {
  const res = runGit(['for-each-ref', '--format=%(refname) %(objectname)'], {
    cwd: repoDir,
    env,
    allowFail: true,
  });
  return createHash('sha256').update(res.stdout).digest('hex');
}

export function indexSqlitePath(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'index.sqlite');
}

export function indexJsonPath(homeDir: string, projectId: string): string {
  return path.join(projectStateDir(homeDir, projectId), 'index.json');
}

export function dropDerivedIndex(homeDir: string, projectId: string): { removed: string[] } {
  const removed: string[] = [];
  for (const filePath of [
    indexSqlitePath(homeDir, projectId),
    `${indexSqlitePath(homeDir, projectId)}-wal`,
    `${indexSqlitePath(homeDir, projectId)}-shm`,
    indexJsonPath(homeDir, projectId),
  ]) {
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
      removed.push(filePath);
    }
  }
  return { removed };
}

export function rebuildDerivedIndex(options: {
  homeDir: string;
  repoDir: string;
  projectId: string;
  env?: NodeJS.ProcessEnv;
}): DerivedIndexInfo {
  const graph = listSnapshots(options.repoDir, options.env);
  const refsDigest = computeRefsDigest(options.repoDir, options.env);
  const rebuiltAt = new Date().toISOString();
  const dir = projectStateDir(options.homeDir, options.projectId);
  fs.mkdirSync(dir, { recursive: true });

  const { ctor: DatabaseSync, error: sqliteError } = loadSqliteCtor();
  if (DatabaseSync) {
    const dbPath = indexSqlitePath(options.homeDir, options.projectId);
    const tmpPath = `${dbPath}.tmp-${process.pid}-${Date.now()}`;
    const db = new DatabaseSync(tmpPath);
    try {
      db.exec(`
        CREATE TABLE snapshots (
          sha TEXT PRIMARY KEY,
          subject TEXT NOT NULL,
          committed_at TEXT NOT NULL,
          refs_json TEXT NOT NULL,
          releases_json TEXT NOT NULL,
          trailers_json TEXT NOT NULL
        );
        CREATE TABLE parent_edges (
          child_sha TEXT NOT NULL,
          parent_sha TEXT NOT NULL,
          parent_index INTEGER NOT NULL,
          PRIMARY KEY (child_sha, parent_index)
        );
        CREATE TABLE nodes (
          node_id TEXT PRIMARY KEY,
          snapshot_sha TEXT NOT NULL,
          kind TEXT NOT NULL,
          path TEXT,
          content_id TEXT,
          logical_scene_id TEXT
        );
        CREATE TABLE relations (
          rel_id INTEGER PRIMARY KEY AUTOINCREMENT,
          snapshot_sha TEXT NOT NULL,
          type TEXT NOT NULL,
          from_node TEXT NOT NULL,
          to_node TEXT NOT NULL
        );
        CREATE TABLE evidence (
          evidence_id INTEGER PRIMARY KEY AUTOINCREMENT,
          snapshot_sha TEXT NOT NULL,
          source_path TEXT NOT NULL,
          pointer TEXT,
          note TEXT
        );
        CREATE TABLE blob_cache (
          blob_id TEXT PRIMARY KEY,
          parsed_json TEXT NOT NULL
        );
        CREATE TABLE graph_cache (
          snapshot_sha TEXT PRIMARY KEY,
          graph_json TEXT NOT NULL
        );
        CREATE TABLE remix_results (
          snapshot_sha TEXT NOT NULL,
          plan_id TEXT NOT NULL,
          result_id TEXT NOT NULL,
          record_json TEXT NOT NULL,
          PRIMARY KEY (snapshot_sha, plan_id, result_id)
        );
        CREATE TABLE meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      const insertSnap = db.prepare(
        'INSERT INTO snapshots (sha, subject, committed_at, refs_json, releases_json, trailers_json) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertEdge = db.prepare(
        'INSERT INTO parent_edges (child_sha, parent_sha, parent_index) VALUES (?, ?, ?)',
      );
      for (const s of graph.snapshots) {
        insertSnap.run(
          s.sha,
          s.subject,
          s.committedAt,
          JSON.stringify(s.refs),
          JSON.stringify(s.releases),
          JSON.stringify(s.trailers),
        );
      }
      for (const e of graph.edges) {
        insertEdge.run(e.child, e.parent, e.parentIndex);
      }
      const insertMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
      insertMeta.run('rebuiltAt', rebuiltAt);
      insertMeta.run('projectId', options.projectId);
      insertMeta.run('refsDigest', refsDigest);

      const insertNode = db.prepare(
        'INSERT OR IGNORE INTO nodes (node_id, snapshot_sha, kind, path, content_id, logical_scene_id) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertRel = db.prepare(
        'INSERT INTO relations (snapshot_sha, type, from_node, to_node) VALUES (?, ?, ?, ?)',
      );
      const insertEv = db.prepare(
        'INSERT INTO evidence (snapshot_sha, source_path, pointer, note) VALUES (?, ?, ?, ?)',
      );
      for (const s of graph.snapshots) {
        insertNode.run(`snapshot:${s.sha}`, s.sha, 'snapshot', null, null, null);
        for (const rel of s.releases) {
          insertNode.run(`release:${rel}`, s.sha, 'release', null, null, null);
          insertEv.run(s.sha, 'git-tag', rel, `tag ${rel} -> ${s.sha}`);
        }
        for (const [k, v] of Object.entries(s.trailers)) {
          insertEv.run(s.sha, 'git-trailer', k, v);
        }
      }
      for (const e of graph.edges) {
        insertRel.run(e.child, 'parent', `snapshot:${e.child}`, `snapshot:${e.parent}`);
      }
      const insertRemix = db.prepare(
        'INSERT OR REPLACE INTO remix_results (snapshot_sha, plan_id, result_id, record_json) VALUES (?, ?, ?, ?)',
      );
      const insertGraph = db.prepare(
        'INSERT OR REPLACE INTO graph_cache (snapshot_sha, graph_json) VALUES (?, ?)',
      );
      for (const s of graph.snapshots) {
        const resList = runGit(['ls-tree', '-r', '--name-only', s.sha], {
          cwd: options.repoDir,
          env: options.env,
          allowFail: true,
        });
        const treePaths = resList.stdout.split(/\r?\n/).filter(Boolean);
        const remixFiles = treePaths
          .filter((p) => p.startsWith('videoflow/remixes/') && p.includes('/results/') && p.endsWith('.json'));
        for (const rf of remixFiles) {
          const raw = runGit(['show', `${s.sha}:${rf}`], { cwd: options.repoDir, env: options.env, allowFail: true });
          if (raw.status !== 0) continue;
          try {
            const rec = JSON.parse(raw.stdout) as { planId?: string; resultId?: string };
            if (rec.planId && rec.resultId) {
              insertRemix.run(s.sha, rec.planId, rec.resultId, raw.stdout);
            }
          } catch {
            // ignore malformed historical remix result
          }
        }
        // Populate graph_cache for snapshots that have stage or identity records
        const stageFiles = treePaths.filter((p) => p.startsWith('videoflow/stages/') && p.endsWith('.json'));
        const idFiles = treePaths.filter((p) => p.startsWith('videoflow/identity/') && p.endsWith('.json'));
        if (stageFiles.length > 0 || idFiles.length > 0) {
          try {
            const records = stageFiles.map((f) =>
              JSON.parse(runGit(['show', `${s.sha}:${f}`], { cwd: options.repoDir, env: options.env }).stdout) as Record<string, unknown>,
            );
            const identities = idFiles.map((f) =>
              JSON.parse(runGit(['show', `${s.sha}:${f}`], { cwd: options.repoDir, env: options.env }).stdout) as Record<string, unknown>,
            );
            const events: Array<Record<string, unknown>> = [];
            for (const rec of records) {
              const runId = String(rec.runId ?? '');
              const stage = String(rec.stage ?? '');
              const recordPath = `videoflow/stages/${runId}.json`;
              const logRes = runGit(['log', '--diff-filter=A', '-n', '1', '--format=%H', '--', recordPath], {
                cwd: options.repoDir,
                env: options.env,
                allowFail: true,
              });
              const evidenceSha = logRes.stdout.trim() || s.sha;
              const recEvents = Array.isArray(rec.events) ? (rec.events as Array<Record<string, unknown>>) : [];
              for (const ev of recEvents) {
                events.push({ event: ev, stage, runId, recordPath, evidenceSha });
              }
            }
            insertGraph.run(s.sha, JSON.stringify({ snapshotSha: s.sha, records, identities, events }));
          } catch {
            // ignore malformed historical records
          }
        }
      }
    } finally {
      db.close();
    }
    fs.renameSync(tmpPath, dbPath);
    return {
      backend: 'sqlite',
      path: dbPath,
      projectId: options.projectId,
      snapshotCount: graph.snapshots.length,
      edgeCount: graph.edges.length,
      refsDigest,
      rebuiltAt,
    };
  }

  // Fallback to JSON cache when node:sqlite is unavailable (atomic rename)
  const jsonPath = indexJsonPath(options.homeDir, options.projectId);
  const tmpJson = `${jsonPath}.tmp-${process.pid}-${Date.now()}`;
  const payload = {
    format: 1,
    backend: 'json' as const,
    projectId: options.projectId,
    refsDigest,
    rebuiltAt,
    sqliteError,
    graph,
    nodes: [] as unknown[],
    relations: [] as unknown[],
    evidence: [] as unknown[],
    blobCache: {} as Record<string, unknown>,
  };
  fs.writeFileSync(tmpJson, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpJson, jsonPath);
  return {
    backend: 'json',
    path: jsonPath,
    projectId: options.projectId,
    snapshotCount: graph.snapshots.length,
    edgeCount: graph.edges.length,
    refsDigest,
    rebuiltAt,
    ...(sqliteError ? { sqliteError } : {}),
  };
}

export function loadDerivedSnapshots(options: {
  homeDir: string;
  repoDir: string;
  projectId: string;
  env?: NodeJS.ProcessEnv;
}): SnapshotGraph {
  const currentDigest = computeRefsDigest(options.repoDir, options.env);
  const dbPath = indexSqlitePath(options.homeDir, options.projectId);
  const { ctor: DatabaseSync } = loadSqliteCtor();
  if (DatabaseSync && fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    try {
      const digestRow = db.prepare('SELECT value FROM meta WHERE key = ?').get('refsDigest');
      if (digestRow && String(digestRow.value) === currentDigest) {
        const snapRows = db.prepare('SELECT * FROM snapshots').all();
        const edgeRows = db
          .prepare('SELECT * FROM parent_edges ORDER BY child_sha, parent_index')
          .all();
        const parentsByChild = new Map<string, string[]>();
        const edges = edgeRows.map((row) => {
          const child = String(row.child_sha);
          const parent = String(row.parent_sha);
          const parentIndex = Number(row.parent_index);
          const list = parentsByChild.get(child) ?? [];
          list.push(parent);
          parentsByChild.set(child, list);
          return { child, parent, parentIndex };
        });
        const snapshots = snapRows.map((row) => {
          const sha = String(row.sha);
          return {
            sha,
            parents: parentsByChild.get(sha) ?? [],
            subject: String(row.subject),
            committedAt: String(row.committed_at),
            refs: JSON.parse(String(row.refs_json)) as string[],
            releases: JSON.parse(String(row.releases_json)) as string[],
            trailers: JSON.parse(String(row.trailers_json)) as Record<string, string>,
          };
        });
        return { format: 1, repoDir: options.repoDir, snapshots, edges };
      }
    } finally {
      db.close();
    }
  }

  const jsonPath = indexJsonPath(options.homeDir, options.projectId);
  if (fs.existsSync(jsonPath)) {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as {
      refsDigest?: string;
      graph: SnapshotGraph;
    };
    if (parsed.refsDigest === currentDigest) {
      return parsed.graph;
    }
  }

  return listSnapshots(options.repoDir, options.env);
}

export function getDerivedIndexCounts(
  homeDir: string,
  projectId: string,
): { snapshots: number; edges: number; nodes: number; relations: number; evidence: number } | null {
  const dbPath = indexSqlitePath(homeDir, projectId);
  const { ctor: DatabaseSync } = loadSqliteCtor();
  if (DatabaseSync && fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    try {
      const count = (table: string): number =>
        Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c ?? 0);
      return {
        snapshots: count('snapshots'),
        edges: count('parent_edges'),
        nodes: count('nodes'),
        relations: count('relations'),
        evidence: count('evidence'),
      };
    } finally {
      db.close();
    }
  }
  return null;
}

export const queryStats = {
  indexHits: 0,
  liveLoads: 0,
};

export function resetQueryStats(): void {
  queryStats.indexHits = 0;
  queryStats.liveLoads = 0;
}

export function readCachedRemixResults(options: {
  homeDir: string;
  repoDir: string;
  projectId: string;
  snapshotSha: string;
  env?: NodeJS.ProcessEnv;
}): Array<Record<string, unknown>> | null {
  const { ctor: DatabaseSync } = loadSqliteCtor();
  if (!DatabaseSync) return null;
  const dbPath = indexSqlitePath(options.homeDir, options.projectId);
  if (!fs.existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath);
  try {
    const metaRow = db.prepare('SELECT value FROM meta WHERE key = ?').get('refsDigest') as
      | { value?: string }
      | undefined;
    const currentDigest = computeRefsDigest(options.repoDir, options.env);
    if (!metaRow?.value || metaRow.value !== currentDigest) return null;
    const rows = db
      .prepare('SELECT record_json FROM remix_results WHERE snapshot_sha = ?')
      .all(options.snapshotSha) as Array<{ record_json?: string }>;
    queryStats.indexHits += 1;
    return rows.map((r) => JSON.parse(r.record_json ?? '{}') as Record<string, unknown>);
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export function readCachedGraph(options: {
  homeDir: string;
  repoDir: string;
  projectId: string;
  snapshotSha: string;
  env?: NodeJS.ProcessEnv;
}): unknown | null {
  const { ctor: DatabaseSync } = loadSqliteCtor();
  if (!DatabaseSync) return null;
  const dbPath = indexSqlitePath(options.homeDir, options.projectId);
  if (!fs.existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath);
  try {
    const metaRow = db.prepare('SELECT value FROM meta WHERE key = ?').get('refsDigest') as
      | { value?: string }
      | undefined;
    const currentDigest = computeRefsDigest(options.repoDir, options.env);
    if (!metaRow?.value || metaRow.value !== currentDigest) return null;
    const row = db
      .prepare('SELECT graph_json FROM graph_cache WHERE snapshot_sha = ?')
      .get(options.snapshotSha) as { graph_json?: string } | undefined;
    if (!row?.graph_json) return null;
    queryStats.indexHits += 1;
    return JSON.parse(row.graph_json);
  } catch {
    return null;
  } finally {
    db.close();
  }
}
