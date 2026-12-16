import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { CorruptSnapshotError, MissingCasObjectError } from './errors.js';
import { assertCasDigest, isCasDigest } from './paths.js';
import type { CasDigest, GcResult } from './types.js';

const CLONE_FALLBACK_CODES = new Set([
  'ENOTSUP',
  'EXDEV',
  'EOPNOTSUPP',
  'EINVAL',
  'ENOSYS',
]);

export interface CasStore {
  put(filePath: string): Promise<CasDigest>;
  materialize(digest: CasDigest, destPath: string): void;
  exists(digest: CasDigest): boolean;
  objectPath(digest: CasDigest): string;
  gc(options: { dryRun: boolean }): GcResult;
}

export interface FilesystemCasStoreOptions {
  copyFileSync?: typeof fs.copyFileSync;
}

export async function hashFile(filePath: string): Promise<CasDigest> {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return digestFromHex(hash.digest('hex'));
}

function digestFromHex(hex: string): CasDigest {
  return `sha256:${hex}`;
}

function hexFromDigest(digest: CasDigest): string {
  return digest.slice('sha256:'.length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCloneFallbackError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as NodeJS.ErrnoException).code === 'string' &&
    CLONE_FALLBACK_CODES.has((err as NodeJS.ErrnoException).code as string)
  );
}

function collectDigestsFromSnapshotFile(filePath: string): CasDigest[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (cause) {
    throw new CorruptSnapshotError(filePath, { cause });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new CorruptSnapshotError(filePath, { cause });
  }

  if (!isRecord(parsed) || !isRecord(parsed.stateFiles) || !isRecord(parsed.assets)) {
    throw new CorruptSnapshotError(filePath);
  }

  const digests: CasDigest[] = [];
  for (const value of [
    ...Object.values(parsed.stateFiles),
    ...Object.values(parsed.assets),
  ]) {
    if (typeof value !== 'string' || !isCasDigest(value)) {
      throw new CorruptSnapshotError(filePath);
    }
    digests.push(value);
  }
  return digests;
}

export class FilesystemCasStore implements CasStore {
  readonly homeDir: string;
  private readonly copyFileSyncFn: typeof fs.copyFileSync;

  constructor(homeDir: string, options: FilesystemCasStoreOptions = {}) {
    this.homeDir = homeDir;
    this.copyFileSyncFn = options.copyFileSync ?? fs.copyFileSync;
  }

  casRoot(): string {
    return path.join(this.homeDir, 'cas');
  }

  tmpDir(): string {
    return path.join(this.casRoot(), 'tmp');
  }

  shaRoot(): string {
    return path.join(this.casRoot(), 'sha256');
  }

  objectPath(digest: CasDigest): string {
    assertCasDigest(digest);
    const hex = hexFromDigest(digest);
    const ab = hex.slice(0, 2);
    return path.join(this.shaRoot(), ab, hex);
  }

  exists(digest: CasDigest): boolean {
    const objectPath = this.objectPath(digest);
    try {
      const stat = fs.statSync(objectPath);
      if (!stat.isFile()) {
        return false;
      }
      fs.accessSync(objectPath, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  async put(filePath: string): Promise<CasDigest> {
    fs.mkdirSync(this.tmpDir(), { recursive: true });
    const tmpPath = path.join(this.tmpDir(), `${randomUUID()}.part`);
    const hash = createHash('sha256');
    const hasher = new Transform({
      transform(chunk, _enc, cb) {
        hash.update(chunk);
        cb(null, chunk);
      },
    });

    try {
      await pipeline(
        fs.createReadStream(filePath),
        hasher,
        fs.createWriteStream(tmpPath),
      );
      const digest = digestFromHex(hash.digest('hex'));
      const finalPath = this.objectPath(digest);
      if (this.exists(digest) || fs.existsSync(finalPath)) {
        fs.unlinkSync(tmpPath);
        return digest;
      }

      const fd = fs.openSync(tmpPath, 'r+');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.chmodSync(tmpPath, 0o444);
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      fs.renameSync(tmpPath, finalPath);
      return digest;
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // tmp may not have been created
      }
      throw err;
    }
  }

  materialize(digest: CasDigest, destPath: string): void {
    const src = this.objectPath(digest);
    if (!this.exists(digest)) {
      throw new MissingCasObjectError([digest]);
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const tmpDest = path.join(
      path.dirname(destPath),
      `.${path.basename(destPath)}.${randomUUID()}.tmp`,
    );

    try {
      try {
        this.copyFileSyncFn(src, tmpDest, fs.constants.COPYFILE_FICLONE_FORCE);
      } catch (err) {
        if (!isCloneFallbackError(err)) {
          throw err;
        }
        fs.copyFileSync(src, tmpDest);
      }
      fs.chmodSync(tmpDest, 0o644);
      fs.renameSync(tmpDest, destPath);
    } catch (err) {
      try {
        fs.unlinkSync(tmpDest);
      } catch {
        // tmp may not have been created
      }
      throw err;
    }
  }

  gc(options: { dryRun: boolean }): GcResult {
    const referenced = this.collectReferencedDigests();
    const orphans: CasDigest[] = [];
    const shaRoot = this.shaRoot();
    if (fs.existsSync(shaRoot)) {
      for (const ab of fs.readdirSync(shaRoot, { withFileTypes: true })) {
        if (!ab.isDirectory() || !/^[0-9a-f]{2}$/.test(ab.name)) {
          continue;
        }
        const bucket = path.join(shaRoot, ab.name);
        for (const entry of fs.readdirSync(bucket, { withFileTypes: true })) {
          if (
            !entry.isFile() ||
            !/^[0-9a-f]{64}$/.test(entry.name) ||
            !entry.name.startsWith(ab.name)
          ) {
            continue;
          }
          const digest = digestFromHex(entry.name);
          if (!referenced.has(digest)) {
            orphans.push(digest);
          }
        }
      }
    }

    orphans.sort();
    const deleted: CasDigest[] = [];
    if (!options.dryRun) {
      for (const digest of orphans) {
        fs.unlinkSync(this.objectPath(digest));
        deleted.push(digest);
      }
    }

    return {
      dryRun: options.dryRun,
      referencedCount: referenced.size,
      orphans,
      deleted,
    };
  }

  private collectReferencedDigests(): Set<CasDigest> {
    const referenced = new Set<CasDigest>();
    const projectsDir = path.join(this.homeDir, 'projects');
    if (!fs.existsSync(projectsDir)) {
      return referenced;
    }

    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      const projectPath = path.join(projectsDir, entry.name);
      let snapDir = path.join(projectPath, '.vf', 'snapshots');
      if (entry.isSymbolicLink()) {
        try {
          snapDir = path.join(fs.realpathSync(projectPath), '.vf', 'snapshots');
        } catch {
          continue;
        }
      } else if (!entry.isDirectory()) {
        continue;
      }

      if (!fs.existsSync(snapDir)) {
        continue;
      }

      for (const name of fs.readdirSync(snapDir)) {
        if (!name.endsWith('.json')) {
          continue;
        }
        const file = path.join(snapDir, name);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(file);
        } catch (cause) {
          throw new CorruptSnapshotError(file, { cause });
        }
        if (!stat.isFile()) {
          continue;
        }
        for (const digest of collectDigestsFromSnapshotFile(file)) {
          referenced.add(digest);
        }
      }
    }

    return referenced;
  }
}

export function createCasStore(
  homeDir: string,
  options: FilesystemCasStoreOptions = {},
): FilesystemCasStore {
  return new FilesystemCasStore(homeDir, options);
}
