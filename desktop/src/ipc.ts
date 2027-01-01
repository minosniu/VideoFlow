export type ShareMode = 'read-only' | 'write';

export interface RecentRepo {
  id: string;
  name: string;
  path: string;
  lastOpenedAt: number;
}

export interface DesktopStatus {
  version: string;
  activeRepo: { name: string; path: string; port: number } | null;
  recents: Array<{ id: string; name: string; lastOpenedAt: number }>;
  sharing: {
    active: boolean;
    mode: ShareMode;
    url: string | null;
  };
}

export type MainToWorkerMessage =
  | { type: 'open-repo'; reqId: string; gen: number; repoDir: string; coreDir: string }
  | { type: 'close-repo'; reqId: string; gen: number }
  | {
      type: 'start-share';
      reqId: string;
      gen: number;
      repoDir: string;
      readOnly: boolean;
      cloudflaredPath: string;
    }
  | { type: 'stop-share'; reqId: string; gen: number };

export type WorkerToMainMessage =
  | { type: 'repo-ready'; reqId: string; gen: number; repoDir: string; port: number; token: string }
  | { type: 'repo-error'; reqId: string; gen: number; message: string }
  | { type: 'repo-closed'; reqId: string; gen: number }
  | {
      type: 'share-ready';
      reqId: string;
      gen: number;
      url: string;
      port: number;
      readOnly: boolean;
      token: string;
    }
  | { type: 'share-done'; reqId: string; gen: number; reason: string; code?: string; detail?: string }
  | { type: 'error'; reqId: string; gen: number; message: string };

export const IPC_CHANNELS = {
  pickRepo: 'vf:pick-repo',
  openRecent: 'vf:open-recent',
  openDropped: 'vf:open-dropped',
  clearRecents: 'vf:clear-recents',
  installCli: 'vf:install-cli',
  getStatus: 'vf:get-status',
  getVersion: 'vf:get-version',
} as const;

export function isLauncherUrl(urlString: string, expectedFileUrl: string): boolean {
  try {
    const parsed = new URL(urlString);
    const expected = new URL(expectedFileUrl);
    return parsed.protocol === 'file:' && parsed.pathname === expected.pathname;
  } catch {
    return false;
  }
}

export function isLocalOrigin(urlString: string, port: number): boolean {
  try {
    return new URL(urlString).origin === `http://127.0.0.1:${port}`;
  } catch {
    return false;
  }
}
