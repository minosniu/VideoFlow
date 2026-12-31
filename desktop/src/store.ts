import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RecentRepo } from './ipc.js';

export interface StoreData {
  recents: RecentRepo[];
}

const MAX_RECENTS = 10;

export class DesktopStore {
  private readonly filePath: string;
  private data: StoreData = { recents: [] };

  constructor(userDataDir: string) {
    this.filePath = path.join(userDataDir, 'videoflow-desktop.json');
    this.load();
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoreData>;
      if (Array.isArray(parsed.recents)) {
        this.data.recents = parsed.recents
          .filter(
            (r): r is RecentRepo =>
              typeof r?.id === 'string' &&
              typeof r?.name === 'string' &&
              typeof r?.path === 'string' &&
              typeof r?.lastOpenedAt === 'number',
          )
          .slice(0, MAX_RECENTS);
      }
    } catch {
      this.data = { recents: [] };
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    // Note: tokens and credentials are NEVER persisted in this store.
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  getRecents(): RecentRepo[] {
    return [...this.data.recents];
  }

  getRecentById(id: string): RecentRepo | undefined {
    return this.data.recents.find((r) => r.id === id);
  }

  addRecent(repoPath: string, now = Date.now()): RecentRepo {
    const resolved = path.resolve(repoPath);
    const existing = this.data.recents.find((r) => r.path === resolved);
    const entry: RecentRepo = {
      id: existing?.id ?? crypto.randomUUID(),
      name: path.basename(resolved),
      path: resolved,
      lastOpenedAt: now,
    };
    this.data.recents = [
      entry,
      ...this.data.recents.filter((r) => r.path !== resolved),
    ].slice(0, MAX_RECENTS);
    this.save();
    return entry;
  }

  clearRecents(): void {
    this.data.recents = [];
    this.save();
  }
}
