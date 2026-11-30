import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AutomationRunEvent, Bridge, SessionEvent } from '../shared/model';
import { routeSessionEvent } from '../shared/sessionEventRouting';

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  ipcRenderer.invoke(channel, ...args);
type BootstrapUpdate = Parameters<Bridge['onBootstrapUpdate']>[0] extends (update: infer U) => void
  ? U
  : never;
let latestBootstrapUpdate: BootstrapUpdate | undefined;
const bootstrapUpdateListeners = new Set<(update: BootstrapUpdate) => void>();
ipcRenderer.on('app:bootstrap-update', (_event, update: BootstrapUpdate) => {
  latestBootstrapUpdate = update;
  for (const listener of bootstrapUpdateListeners) listener(update);
});
const bridge: Bridge = {
  agentStatus: () => invoke('agent:status'),
  agentEnable: (enabled) => invoke('agent:enabled', enabled),
  agentTakeover: (id) => invoke('agent:takeover', id),
  onAgentStatus: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      status: import('../shared/agent').AgentStatus,
    ) => listener(status);
    ipcRenderer.on('agent:status', handler);
    return () => ipcRenderer.removeListener('agent:status', handler);
  },
  bootstrap: () => invoke('app:bootstrap'),
  onBootstrapUpdate: (listener) => {
    bootstrapUpdateListeners.add(listener);
    if (latestBootstrapUpdate) listener(latestBootstrapUpdate);
    return () => bootstrapUpdateListeners.delete(listener);
  },
  saveProfile: (profile, secret) => invoke('profile:save', profile, secret),
  deleteProfile: (id) => invoke('profile:delete', id),
  create: (profile, logLabel) => invoke('session:create', profile, logLabel),
  renameLogLabel: (id, logLabel) => invoke('session:log-label', id, logLabel),
  connect: (id, secret) => invoke('session:connect', id, secret),
  disconnect: (id) => invoke('session:disconnect', id),
  close: (id) => invoke('session:close', id),
  write: (id, data) => invoke('session:write', id, data),
  resize: (id, cols, rows) => invoke('session:resize', id, cols, rows),
  ack: (id, count) => ipcRenderer.send('session:ack', id, count),
  sendBreak: (id) => invoke('session:break', id),
  toggleLog: (id) => invoke('session:log', id),
  togglePause: (id) => invoke('session:pause', id),
  sendFile: (id, file, protocol) => invoke('session:file:send', id, file, protocol),
  cancelFile: (id) => invoke('session:file:cancel', id),
  filePath: (file) => webUtils.getPathForFile(file),
  ports: () => invoke('serial:ports'),
  localShells: () => invoke('local:shells'),
  automationListScripts: () => invoke('automation:list'),
  automationReadScript: (name, language) => invoke('automation:read', name, language),
  automationConfirmOverwrite: (name, language) =>
    invoke('automation:confirm-overwrite', name, language),
  automationSaveScript: (name, language, content) =>
    invoke('automation:save', name, language, content),
  automationSaveAs: (name, content, language) =>
    invoke('automation:save-as', name, content, language),
  automationPythonStatus: () => invoke('automation:python-status'),
  automationPickOutputDirectory: () => invoke('automation:pick-output-directory'),
  automationPickPython: () => invoke('automation:pick-python'),
  automationImportScript: () => invoke('automation:import'),
  automationRunScript: (name, language, sessionId, intervalMs) =>
    invoke('automation:run', name, language, sessionId, intervalMs),
  automationStatus: () => invoke('automation:status'),
  automationStopScript: (runId) => invoke('automation:stop', runId),
  onAutomationEvent: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, event: AutomationRunEvent) =>
      listener(event);
    ipcRenderer.on('automation:event', handler);
    return () => ipcRenderer.removeListener('automation:event', handler);
  },
  historyList: () => invoke('history:list'),
  historyFavorite: (id, favorite) => invoke('history:favorite', id, favorite),
  historyDelete: (id) => invoke('history:delete', id),
  historyClear: () => invoke('history:clear'),
  pickKey: () => invoke('dialog:key'),
  pickDirectory: () => invoke('dialog:directory'),
  pickLogDirectory: () => invoke('dialog:log-directory'),
  pickTransferDirectory: () => invoke('dialog:transfer-directory'),
  downloadsDirectory: () => invoke('system:downloads-directory'),
  pickWallpaper: () => invoke('dialog:wallpaper'),
  openExternal: (url) => invoke('system:open-external', url),
  openPath: (path) => invoke('system:open-path', path),
  saveSettings: (settings) => invoke('app:settings', settings),
  exportConfig: () => invoke('config:export'),
  importConfig: () => invoke('config:import'),
  clipboardRead: () => invoke('clipboard:read'),
  clipboardWrite: (text) => invoke('clipboard:write', text),
  confirmPaste: (text) => invoke('dialog:paste', text),
  minimizeWindow: () => invoke('window:minimize'),
  toggleMaximizeWindow: () => invoke('window:toggle-maximize'),
  closeWindow: () => invoke('window:close'),
  onEvent: (listener, options) => {
    const handler = (_event: Electron.IpcRendererEvent, event: SessionEvent) => {
      const routed = routeSessionEvent(event, options);
      if (routed) listener(routed);
    };
    ipcRenderer.on('session:event', handler);
    return () => {
      ipcRenderer.removeListener('session:event', handler);
    };
  },
};
contextBridge.exposeInMainWorld('shellxu', bridge);
