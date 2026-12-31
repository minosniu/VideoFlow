import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { IPC_CHANNELS } from './ipc.js';

contextBridge.exposeInMainWorld('videoflowDesktop', {
  pickRepo: () => ipcRenderer.invoke(IPC_CHANNELS.pickRepo),
  openRecent: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.openRecent, id),
  clearRecents: () => ipcRenderer.invoke(IPC_CHANNELS.clearRecents),
  installCli: () => ipcRenderer.invoke(IPC_CHANNELS.installCli),
  getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.getStatus),
  getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.getVersion),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
});
