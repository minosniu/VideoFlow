import { Menu, Tray, nativeImage } from 'electron';
import type { ShareState } from './share-manager.js';

export interface TrayCallbacks {
  onShowWindow: () => void;
  onStartReadOnlyShare: () => void;
  onStartWriteShare: () => void;
  onStopShare: () => void;
  onCopyUrl: () => void;
  onOpenExternalUrl: () => void;
  onQuit: () => void;
}

export class DesktopTray {
  private tray: Tray;

  constructor(private readonly callbacks: TrayCallbacks) {
    this.tray = new Tray(nativeImage.createEmpty());
    this.tray.setToolTip('VideoFlow');
    this.update(null, { active: false, mode: 'read-only', url: null, port: null, gen: 0 });
  }

  update(repoName: string | null, share: ShareState): void {
    const label = share.active
      ? share.mode === 'write'
        ? 'Sharing (WRITE)'
        : 'Sharing (RO)'
      : '';
    this.tray.setTitle(label);

    const template: Electron.MenuItemConstructorOptions[] = [
      { label: repoName ? `Repo: ${repoName}` : 'No repository open', enabled: false },
      { type: 'separator' },
      { label: 'Show Window', click: () => this.callbacks.onShowWindow() },
      { type: 'separator' },
    ];

    if (share.active && share.url) {
      template.push(
        {
          label: share.mode === 'write' ? 'WARNING: Write mode active' : 'Read-only share active',
          enabled: false,
        },
        { label: 'Copy Share URL', click: () => this.callbacks.onCopyUrl() },
        { label: 'Open Share URL in Browser', click: () => this.callbacks.onOpenExternalUrl() },
        { label: 'Stop Sharing', click: () => this.callbacks.onStopShare() },
      );
    } else if (repoName) {
      template.push(
        { label: 'Start Sharing (Read-only)', click: () => this.callbacks.onStartReadOnlyShare() },
        { label: 'Start Sharing (Allow Write)...', click: () => this.callbacks.onStartWriteShare() },
      );
    }

    template.push(
      { type: 'separator' },
      { label: 'Quit VideoFlow', click: () => this.callbacks.onQuit() },
    );

    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  destroy(): void {
    this.tray.destroy();
  }
}
