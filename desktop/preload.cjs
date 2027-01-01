'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const IPC_CHANNELS = {
  pickRepo: 'vf:pick-repo',
  openRecent: 'vf:open-recent',
  openDropped: 'vf:open-dropped',
  clearRecents: 'vf:clear-recents',
  installCli: 'vf:install-cli',
  getStatus: 'vf:get-status',
  getVersion: 'vf:get-version',
};

contextBridge.exposeInMainWorld('videoflowDesktop', {
  pickRepo: () => ipcRenderer.invoke(IPC_CHANNELS.pickRepo),
  openRecent: (id) => ipcRenderer.invoke(IPC_CHANNELS.openRecent, id),
  openDropped: (file) => ipcRenderer.invoke(IPC_CHANNELS.openDropped, webUtils.getPathForFile(file)),
  clearRecents: () => ipcRenderer.invoke(IPC_CHANNELS.clearRecents),
  installCli: () => ipcRenderer.invoke(IPC_CHANNELS.installCli),
  getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.getStatus),
  getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.getVersion),
});
