import { contextBridge, ipcRenderer } from "electron";

import {
  IPC,
  framelessVoiceIslandInset,
  supportsFramelessVoiceIsland,
  type ComputerStatus,
  type DesktopDriverInstallState,
  type DesktopSettings,
  type DesktopUpdateState,
  type IMessageStatus,
  type LingerDesktopApi,
  type PreviewViewState,
} from "../shared/api.js";

// Sandboxed preload: exposes only window.lingerDesktop, never ipcRenderer.
declare const __DESKTOP_VERSION__: string;

const api: LingerDesktopApi = {
  version: __DESKTOP_VERSION__,
  platform: process.platform as LingerDesktopApi["platform"],
  computer: {
    getStatus: () => ipcRenderer.invoke(IPC.computerStatus),
    onStatus: (callback) => {
      const listener = (_event: unknown, status: ComputerStatus): void =>
        callback(status);
      ipcRenderer.on(IPC.computerStatusEvent, listener);
      return () => {
        ipcRenderer.off(IPC.computerStatusEvent, listener);
      };
    },
    enroll: () => ipcRenderer.invoke(IPC.computerEnroll),
    unenroll: () => ipcRenderer.invoke(IPC.computerUnenroll),
  },
  workspace: {
    pick: () => ipcRenderer.invoke(IPC.workspacePick),
    list: () => ipcRenderer.invoke(IPC.workspaceList),
    revoke: (grantId) => ipcRenderer.invoke(IPC.workspaceRevoke, grantId),
  },
  settings: {
    get: () => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch) => ipcRenderer.invoke(IPC.settingsSet, patch),
    onChange: (callback) => {
      const listener = (_event: unknown, settings: DesktopSettings): void =>
        callback(settings);
      ipcRenderer.on(IPC.settingsEvent, listener);
      return () => {
        ipcRenderer.off(IPC.settingsEvent, listener);
      };
    },
  },
  localAccount: {
    available: () => ipcRenderer.invoke(IPC.localAccountAvailable),
    signIn: () => ipcRenderer.invoke(IPC.localAccountSignIn),
    syncEmail: () => ipcRenderer.invoke(IPC.localAccountSyncEmail),
    syncPassword: (password) =>
      ipcRenderer.invoke(IPC.localAccountSyncPassword, password),
  },
  localServer: {
    owned: () => ipcRenderer.invoke(IPC.localServerOwned),
  },
  update: {
    getState: () => ipcRenderer.invoke(IPC.updateState),
    onState: (callback) => {
      const listener = (_event: unknown, state: DesktopUpdateState): void =>
        callback(state);
      ipcRenderer.on(IPC.updateStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.updateStateEvent, listener);
      };
    },
    install: () => ipcRenderer.invoke(IPC.updateInstall),
    check: () => ipcRenderer.invoke(IPC.updateCheck),
    getInfo: () => ipcRenderer.invoke(IPC.updateInfo),
    setChannel: (channel) => ipcRenderer.invoke(IPC.updateSetChannel, channel),
    reloadPage: () => ipcRenderer.invoke(IPC.updateReloadPage),
    dismissRollbackNotice: () => ipcRenderer.invoke(IPC.updateDismissRollback),
    getChangelog: () => ipcRenderer.invoke(IPC.updateChangelog),
    markChangelogSeen: (version) =>
      ipcRenderer.invoke(IPC.updateMarkChangelogSeen, version),
  },
  connectorOAuth: {
    prepare: () => ipcRenderer.invoke(IPC.connectorOAuthPrepare),
    onReturn: (callback) => {
      const listener = (_event: unknown, account?: string): void =>
        callback(account);
      ipcRenderer.on(IPC.connectorOAuthReturn, listener);
      return () => ipcRenderer.off(IPC.connectorOAuthReturn, listener);
    },
  },
  preview: {
    onFrameRefused: (callback) => {
      const listener = (_event: unknown, name: string, url: string): void =>
        callback(name, url);
      ipcRenderer.on(IPC.previewFrameRefused, listener);
      return () => ipcRenderer.off(IPC.previewFrameRefused, listener);
    },
    view: {
      open: (id, url) => ipcRenderer.invoke(IPC.previewOpen, id, url),
      place: (id, bounds) => ipcRenderer.invoke(IPC.previewPlace, id, bounds),
      hide: (id) => ipcRenderer.invoke(IPC.previewHide, id),
      command: (id, command) =>
        ipcRenderer.invoke(IPC.previewCommand, id, command),
      close: (id) => ipcRenderer.invoke(IPC.previewClose, id),
      onState: (callback) => {
        const listener = (
          _event: unknown,
          id: string,
          state: PreviewViewState,
        ): void => callback(id, state);
        ipcRenderer.on(IPC.previewState, listener);
        return () => ipcRenderer.off(IPC.previewState, listener);
      },
    },
  },
  voiceWindow: {
    floats: true,
    framelessIsland: supportsFramelessVoiceIsland(process.platform),
    framelessIslandInset: framelessVoiceIslandInset(process.platform),
    onClosed: (callback) => {
      const listener = (_event: unknown, frameName: string): void =>
        callback(frameName);
      ipcRenderer.on(IPC.voiceWindowClosed, listener);
      return () => ipcRenderer.off(IPC.voiceWindowClosed, listener);
    },
    setBounds: (frameName, bounds) =>
      ipcRenderer.invoke(IPC.voiceWindowSetBounds, frameName, bounds),
    showMainWindow: () => ipcRenderer.invoke(IPC.voiceWindowShowMain),
  },
  language: {
    set: (language) => ipcRenderer.invoke(IPC.languageSet, language),
  },
  diagnostics: {
    save: () => ipcRenderer.invoke(IPC.diagnosticsSave),
  },
  setupTelemetry: {
    getState: () => ipcRenderer.invoke(IPC.setupTelemetryState),
    respond: (decision) =>
      ipcRenderer.invoke(IPC.setupTelemetryRespond, decision),
  },
  driverUpdate: {
    getCapabilities: () => ipcRenderer.invoke(IPC.driverUpdateCapabilities),
    openNvidiaApp: () => ipcRenderer.invoke(IPC.driverUpdateOpenNvidiaApp),
    openOfficialDownload: () =>
      ipcRenderer.invoke(IPC.driverUpdateOpenDownload),
    openGuide: () => ipcRenderer.invoke(IPC.driverUpdateOpenGuide),
    getInstallState: () => ipcRenderer.invoke(IPC.driverUpdateInstallState),
    onInstallState: (callback) => {
      const listener = (
        _event: unknown,
        state: DesktopDriverInstallState,
      ): void => callback(state);
      ipcRenderer.on(IPC.driverUpdateInstallStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.driverUpdateInstallStateEvent, listener);
      };
    },
    startInstall: (request) =>
      ipcRenderer.invoke(IPC.driverUpdateStartInstall, request),
    clearInstallState: () => ipcRenderer.invoke(IPC.driverUpdateClearState),
  },
  localModelsStorage: {
    openFolder: () => ipcRenderer.invoke(IPC.localModelsStorageOpenFolder),
    revealPath: (targetPath) =>
      ipcRenderer.invoke(IPC.localModelsStorageRevealPath, targetPath),
  },
  artifactFolders: {
    openFolder: (request) =>
      ipcRenderer.invoke(IPC.artifactFoldersOpen, request),
    downloadZip: (request) =>
      ipcRenderer.invoke(IPC.artifactFoldersDownloadZip, request),
    revealZip: (request) =>
      ipcRenderer.invoke(IPC.artifactFoldersRevealZip, request),
  },
  artifactFiles: {
    openWithDefaultApp: (request) =>
      ipcRenderer.invoke(IPC.artifactFilesOpenDefault, request),
    downloadFile: (request) =>
      ipcRenderer.invoke(IPC.artifactFilesDownload, request),
    revealInFolder: (request) =>
      ipcRenderer.invoke(IPC.artifactFilesReveal, request),
  },
  piRuntime: {
    prewarm: (reason) => ipcRenderer.invoke(IPC.piRuntimePrewarm, reason),
  },
  ...(process.platform === "darwin"
    ? {
        permissions: {
          act: (step) => ipcRenderer.invoke(IPC.permissionAct, step),
        },
        imessage: {
          getStatus: () => ipcRenderer.invoke(IPC.imessageStatus),
          onStatus: (callback) => {
            const listener = (_event: unknown, status: IMessageStatus): void =>
              callback(status);
            ipcRenderer.on(IPC.imessageStatusEvent, listener);
            return () => {
              ipcRenderer.off(IPC.imessageStatusEvent, listener);
            };
          },
          set: (patch) => ipcRenderer.invoke(IPC.imessageSet, patch),
          act: (action) => ipcRenderer.invoke(IPC.imessageAct, action),
        },
      }
    : {}),
};

contextBridge.exposeInMainWorld("lingerDesktop", api);

// On macOS the page runs under the traffic lights with no title bar; pages
// style html[data-desktop-chrome="inset"] to leave room and a drag region.
if (process.platform === "darwin") {
  // The root element may not exist yet when the preload runs.
  const mark = (): void =>
    document.documentElement?.setAttribute("data-desktop-chrome", "inset");
  mark();
  document.addEventListener("DOMContentLoaded", mark, { once: true });
}
