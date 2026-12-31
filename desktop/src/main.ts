import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import {
  BrowserWindow,
  app,
  clipboard,
  dialog,
  ipcMain,
  session,
  shell,
  utilityProcess,
} from 'electron';
import type { DesktopStatus, MainToWorkerMessage, WorkerToMainMessage } from './ipc.js';
import { IPC_CHANNELS, isLauncherUrl, isLocalOrigin } from './ipc.js';
import {
  chooseInstallTarget,
  installLauncher,
  isAppInApplications,
} from './cli-installer.js';
import { RepoSessionState } from './repo-session.js';
import { ShareManager } from './share-manager.js';
import { DesktopStore } from './store.js';
import { DesktopTray } from './tray.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const launcherPath = path.resolve(__dirname, '..', '..', 'ui', 'launcher.html');
const launcherUrl = pathToFileURL(launcherPath).href;
const preloadPath = path.resolve(__dirname, '..', '..', 'preload.cjs');
const workerPath = path.resolve(__dirname, 'worker.js');

const coreDir = app.isPackaged
  ? path.join(process.resourcesPath, 'core')
  : path.resolve(__dirname, '..', '..', '..');
const cloudflaredPath = path.join(process.resourcesPath, 'bin', 'cloudflared');

const store = new DesktopStore(app.getPath('userData'));
const repoState = new RepoSessionState();
const shareManager = new ShareManager();

let win: BrowserWindow | null = null;
let tray: DesktopTray | null = null;
let worker: Electron.UtilityProcess | null = null;
let activeSession: Electron.Session | null = null;
let quitting = false;
let shutdownInProgress = false;
const pendingAcks = new Map<string, () => void>();

function probePortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

function requestWorkerAck(msg: MainToWorkerMessage, timeoutMs = 8_000): Promise<void> {
  if (!worker) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingAcks.delete(msg.reqId);
      resolve();
    }, timeoutMs);
    pendingAcks.set(msg.reqId, () => {
      clearTimeout(timer);
      pendingAcks.delete(msg.reqId);
      resolve();
    });
    sendWorker(msg);
  });
}

async function performGracefulShutdown(): Promise<void> {
  if (shutdownInProgress) return;
  shutdownInProgress = true;
  quitting = true;
  const gen = repoState.getGeneration();
  if (shareManager.getState().active) {
    await requestWorkerAck({ type: 'stop-share', reqId: crypto.randomUUID(), gen });
  }
  if (activeSession) {
    activeSession.webRequest.onBeforeSendHeaders(null);
    await activeSession.clearStorageData();
    activeSession = null;
  }
  if (repoState.getActive()) {
    await requestWorkerAck({ type: 'close-repo', reqId: crypto.randomUUID(), gen });
  }
  app.exit(0);
}

function assertLauncherSender(event: Electron.IpcMainInvokeEvent): void {
  if (!win || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error('Unauthorized IPC sender.');
  }
  if (!isLauncherUrl(event.senderFrame.url, launcherUrl)) {
    throw new Error('IPC allowed only from packaged launcher.');
  }
}

function updateTray(): void {
  const active = repoState.getActive();
  tray?.update(active?.name ?? null, shareManager.getState());
}

function sendWorker(msg: MainToWorkerMessage): void {
  worker?.postMessage(msg);
}

function ensureWorker(): Electron.UtilityProcess {
  if (worker) return worker;
  const proc = utilityProcess.fork(workerPath);
  worker = proc;

  proc.on('message', (raw) => {
    const msg = raw as WorkerToMainMessage;
    const ack = pendingAcks.get(msg.reqId);
    if (ack && (msg.type === 'share-done' || msg.type === 'repo-closed' || msg.type === 'error')) {
      ack();
    }
    if (!repoState.isCurrent(msg.gen)) {
      return; // Drop stale-generation callbacks
    }

    if (msg.type === 'repo-ready') {
      repoState.commitActive(msg.gen, msg.repoDir, msg.port);
      store.addRecent(msg.repoDir);
      const part = `vf-repo-${crypto.randomUUID()}`;
      const repoSession = session.fromPartition(part);
      activeSession = repoSession;
      const origin = `http://127.0.0.1:${msg.port}`;
      repoSession.webRequest.onBeforeSendHeaders((details, callback) => {
        const headers = { ...details.requestHeaders };
        if (isLocalOrigin(details.url, msg.port)) {
          headers.Authorization = `Bearer ${msg.token}`;
        }
        callback({ requestHeaders: headers });
      });

      const repoWin = new BrowserWindow({
        width: 1280,
        height: 820,
        title: `VideoFlow - ${path.basename(msg.repoDir)}`,
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          session: repoSession,
        },
      });
      repoWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      repoWin.webContents.on('will-navigate', (e, url) => {
        if (!isLocalOrigin(url, msg.port)) e.preventDefault();
      });
      repoWin.webContents.on('will-redirect', (e, url) => {
        if (!isLocalOrigin(url, msg.port)) e.preventDefault();
      });
      void repoWin.loadURL(origin);
      updateTray();
      return;
    }

    if (msg.type === 'repo-error') {
      void dialog.showMessageBox({
        type: 'error',
        message: 'Failed to open repository',
        detail: msg.message,
      });
      return;
    }

    if (msg.type === 'share-ready') {
      if (!shareManager.markReady(msg.gen, msg.url, msg.port, msg.readOnly)) return;
      updateTray();
      const modeLabel = msg.readOnly ? 'Read-only' : 'WRITE ENABLED';
      const result = dialog.showMessageBoxSync({
        type: msg.readOnly ? 'info' : 'warning',
        title: `Share Ready (${modeLabel})`,
        message: `Public URL: ${msg.url}`,
        detail: `Access token (shown once): ${msg.token}\n\nSend the URL and token through separate channels.`,
        buttons: ['OK', 'Copy URL', 'Copy Token (risk)'],
        defaultId: 0,
      });
      if (result === 1) {
        clipboard.writeText(msg.url);
      } else if (result === 2) {
        const confirmCopy = dialog.showMessageBoxSync({
          type: 'warning',
          message: 'Copy access token to clipboard?',
          detail: 'Other apps on this Mac may read the clipboard.',
          buttons: ['Cancel', 'Copy Token'],
          defaultId: 0,
        });
        if (confirmCopy === 1) clipboard.writeText(msg.token);
      }
      return;
    }

    if (msg.type === 'share-done') {
      shareManager.clear(msg.gen);
      updateTray();
      if (msg.reason === 'failed') {
        void dialog.showMessageBox({
          type: 'error',
          message: 'Sharing stopped unexpectedly',
          detail: msg.detail ?? msg.code ?? 'Unknown error',
        });
      }
      return;
    }
  });

  proc.on('exit', () => {
    if (worker === proc) worker = null;
    shareManager.clear();
    updateTray();
  });

  return proc;
}

async function openValidatedRepo(targetPath: string): Promise<{ ok: boolean; error?: string }> {
  if (quitting || shutdownInProgress) return { ok: false, error: 'Application is quitting.' };
  const share = shareManager.getState();
  const prevActive = repoState.getActive();
  if (share.active) {
    const choice = dialog.showMessageBoxSync({
      type: 'warning',
      message: 'Stop sharing and switch repository?',
      buttons: ['Cancel', 'Stop sharing and switch'],
      defaultId: 0,
    });
    if (choice !== 1) return { ok: false };
    await requestWorkerAck({
      type: 'stop-share',
      reqId: crypto.randomUUID(),
      gen: repoState.getGeneration(),
    });
  }
  if (activeSession) {
    activeSession.webRequest.onBeforeSendHeaders(null);
    await activeSession.clearStorageData();
    activeSession = null;
  }
  if (prevActive) {
    await requestWorkerAck({
      type: 'close-repo',
      reqId: crypto.randomUUID(),
      gen: prevActive.gen,
    });
    await probePortFree(prevActive.port);
  }
  const gen = repoState.nextGeneration();
  ensureWorker();
  sendWorker({
    type: 'open-repo',
    reqId: crypto.randomUUID(),
    gen,
    repoDir: targetPath,
    coreDir,
  });
  return { ok: true };
}

function startShare(readOnly: boolean): void {
  const active = repoState.getActive();
  if (!active) return;
  if (!readOnly) {
    const choice = dialog.showMessageBoxSync({
      type: 'warning',
      message: 'Enable WRITE mode for public sharing?',
      detail: 'Anyone with the URL and access token will be able to modify this repository.',
      buttons: ['Cancel', 'Start Write Share'],
      defaultId: 0,
    });
    if (choice !== 1) return;
  }
  const gen = repoState.getGeneration();
  shareManager.beginStart(readOnly ? 'read-only' : 'write', gen);
  ensureWorker();
  sendWorker({
    type: 'start-share',
    reqId: crypto.randomUUID(),
    gen,
    repoDir: active.repoDir,
    readOnly,
    cloudflaredPath,
  });
}

function createLauncherWindow(): void {
  win = new BrowserWindow({
    width: 640,
    height: 520,
    title: `VideoFlow v${app.getVersion()}`,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.on('close', (e) => {
    if (!quitting && shareManager.getState().active) {
      e.preventDefault();
      win?.hide();
    }
  });
  void win.loadURL(launcherUrl);
}

ipcMain.handle(IPC_CHANNELS.getVersion, (event) => {
  assertLauncherSender(event);
  return app.getVersion();
});

ipcMain.handle(IPC_CHANNELS.getStatus, (event): DesktopStatus => {
  assertLauncherSender(event);
  const active = repoState.getActive();
  const share = shareManager.getState();
  return {
    version: app.getVersion(),
    activeRepo: active ? { name: active.name, path: active.repoDir, port: active.port } : null,
    recents: store.getRecents().map(({ id, name, lastOpenedAt }) => ({ id, name, lastOpenedAt })),
    sharing: { active: share.active, mode: share.mode, url: share.url },
  };
});

ipcMain.handle(IPC_CHANNELS.pickRepo, async (event) => {
  assertLauncherSender(event);
  const picked = await dialog.showOpenDialog(win!, { properties: ['openDirectory'] });
  if (picked.canceled || picked.filePaths.length === 0) return { ok: false };
  return openValidatedRepo(picked.filePaths[0]!);
});

ipcMain.handle(IPC_CHANNELS.openRecent, async (event, id: unknown) => {
  assertLauncherSender(event);
  if (typeof id !== 'string') return { ok: false, error: 'Invalid recent id.' };
  const recent = store.getRecentById(id);
  if (!recent) return { ok: false, error: 'Recent repository not found.' };
  return openValidatedRepo(recent.path);
});

ipcMain.handle(IPC_CHANNELS.openDropped, async (event, droppedPath: unknown) => {
  assertLauncherSender(event);
  if (typeof droppedPath !== 'string' || droppedPath.length === 0) {
    return { ok: false, error: 'Invalid dropped folder path.' };
  }
  const confirm = dialog.showMessageBoxSync({
    type: 'question',
    message: 'Open dropped repository folder?',
    detail: droppedPath,
    buttons: ['Cancel', 'Open Repository'],
    defaultId: 1,
  });
  if (confirm !== 1) return { ok: false };
  return openValidatedRepo(droppedPath);
});

ipcMain.handle(IPC_CHANNELS.clearRecents, (event) => {
  assertLauncherSender(event);
  store.clearRecents();
  return { ok: true };
});

ipcMain.handle(IPC_CHANNELS.installCli, async (event) => {
  assertLauncherSender(event);
  if (!isAppInApplications(app.getPath('exe'))) {
    return { error: 'Move VideoFlow.app to /Applications before installing the vf CLI.' };
  }
  const { targetPath, needsPathHint } = chooseInstallTarget();
  try {
    const res = installLauncher(targetPath);
    const extra = needsPathHint ? ' Add ~/.local/bin to your PATH if needed.' : '';
    return { ok: true, message: res.message + extra };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
});

app.whenReady().then(() => {
  createLauncherWindow();
  tray = new DesktopTray({
    onShowWindow: () => win?.show(),
    onStartReadOnlyShare: () => startShare(true),
    onStartWriteShare: () => startShare(false),
    onStopShare: () => {
      sendWorker({ type: 'stop-share', reqId: crypto.randomUUID(), gen: repoState.getGeneration() });
    },
    onCopyUrl: () => {
      const url = shareManager.getState().url;
      if (url) clipboard.writeText(url);
    },
    onOpenExternalUrl: () => {
      const url = shareManager.getState().url;
      if (url && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(url)) {
        void shell.openExternal(url);
      }
    },
    onQuit: () => {
      void performGracefulShutdown();
    },
  });
});

app.on('before-quit', (e) => {
  if (!shutdownInProgress) {
    e.preventDefault();
    void performGracefulShutdown();
  }
});
