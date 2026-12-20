import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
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
  rebuiltAt: string;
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

function loadSqliteCtor(): (new (filePath: string) => SqliteDatabaseLike) | null {
  try {
    const mod = require('node:sqlite') as { DatabaseSync?: new (filePath: string) => SqliteDatabaseLike };
    return typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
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
  const rebuiltAt = new Date().toISOString();
  const dir = projectStateDir(options.homeDir, options.projectId);
  fs.mkdirSync(dir, { recursive: true });

  const DatabaseSync = loadSqliteCtor();
  if (DatabaseSync) {
    const dbPath = indexSqlitePath(options.homeDir, options.projectId);
    dropDerivedIndex(options.homeDir, options.projectId);
    const db = new DatabaseSync(dbPath);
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
        CREATE TABLE blob_cache (
          blob_id TEXT PRIMARY KEY,
          parsed_json TEXT NOT NULL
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
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('rebuiltAt', rebuiltAt);
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('projectId', options.projectId);
    } finally {
      db.close();
    }
    return {
      backend: 'sqlite',
      path: dbPath,
      projectId: options.projectId,
      snapshotCount: graph.snapshots.length,
      edgeCount: graph.edges.length,
      rebuiltAt,
    };
  }

  // Fallback to JSON cache when node:sqlite is unavailable
  const jsonPath = indexJsonPath(options.homeDir, options.projectId);
  const payload = {
    format: 1,
    backend: 'json' as const,
    projectId: options.projectId,
    rebuiltAt,
    graph,
    blobCache: {} as Record<string, unknown>,
  };
  fs.writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return {
    backend: 'json',
    path: jsonPath,
    projectId: options.projectId,
    snapshotCount: graph.snapshots.length,
    edgeCount: graph.edges.length,
    rebuiltAt,
  };
}

export function loadDerivedSnapshots(options: {
  homeDir: string;
  repoDir: string;
  projectId: string;
  env?: NodeJS.ProcessEnv;
}): SnapshotGraph {
  const dbPath = indexSqlitePath(options.homeDir, options.projectId);
  const DatabaseSync = loadSqliteCtor();
  if (DatabaseSync && fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    try {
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
    } finally {
      db.close();
    }
  }

  const jsonPath = indexJsonPath(options.homeDir, options.projectId);
  if (fs.existsSync(jsonPath)) {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as { graph: SnapshotGraph };
    return parsed.graph;
  }

  return listSnapshots(options.repoDir, options.env);
}
