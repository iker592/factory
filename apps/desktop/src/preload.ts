import { contextBridge, ipcRenderer } from 'electron';

export interface BotyDesktopBridge {
  platform: NodeJS.Platform;
  getServerUrl: () => Promise<string>;
  retry: () => Promise<void>;
  openServerSettings: () => Promise<void>;
  saveServerUrl: (
    url: string,
  ) => Promise<{ ok: true; url: string } | { ok: false; error: string }>;
  closeServerSettings: () => Promise<void>;
}

const bridge: BotyDesktopBridge = {
  platform: process.platform,
  getServerUrl: () => ipcRenderer.invoke('boty:get-server-url'),
  retry: () => ipcRenderer.invoke('boty:retry'),
  openServerSettings: () => ipcRenderer.invoke('boty:open-server-settings'),
  saveServerUrl: (url: string) => ipcRenderer.invoke('boty:save-server-url', url),
  closeServerSettings: () => ipcRenderer.invoke('boty:close-server-settings'),
};

contextBridge.exposeInMainWorld('botyDesktop', bridge);
