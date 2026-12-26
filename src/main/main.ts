import { resolveUiLocale, setUiLocale, t } from '../shared/uiLanguage';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  shell as electronShell,
} from 'electron';
import path from 'node:path';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { ConfigStore } from './store';
import { WindowsCredentialVault } from './credentials';
import { SessionManager } from './sessions';
import { TransportRegistry } from './transports/types';
import {
  automationScriptLanguageSchema,
  automationScriptTypes,
  portableConfigSchema,
  profileSchema,
  settingsSchema,
} from '../shared/model';
import { sessionLogFilename } from './logger';
import { detectLocalShells } from './localShells';
import { CommandHistoryStore, WindowsHistoryProtector } from './history';
import { LocalEnvironmentStore } from './localEnvironment';
import { AutomationScriptRunner, normalizeAutomationScriptName } from './automation';
import { findAutomationPython, inspectPython } from './automationPython';
import { AgentServer } from './agentServer';
import { SessionEventBatcher } from './sessionEventBatcher';

// Portable data, browser cache and diagnostics stay beside the app, never under C:\Users by default.
const base =
  process.env.PORTABLE_EXECUTABLE_DIR ||
  (app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath());
const dataDirectory = path.resolve(
  process.env.SHELLXU_DATA_DIR || path.join(base, app.isPackaged ? 'ShellXuData' : '.shellxu-data'),
);
const legacyDataDirectory = path.resolve(
  path.join(base, app.isPackaged ? 'ShellHubData' : '.shellhub-data'),
);
if (!existsSync(dataDirectory) && existsSync(legacyDataDirectory))
  cpSync(legacyDataDirectory, dataDirectory, { recursive: true });
mkdirSync(dataDirectory, { recursive: true });
const temporaryDirectory = path.join(dataDirectory, 'temp');
mkdirSync(temporaryDirectory, { recursive: true });
app.setPath('userData', dataDirectory);
app.setPath('sessionData', path.join(dataDirectory, 'browser'));
app.setPath('crashDumps', path.join(dataDirectory, 'crashes'));
app.setAppLogsPath(path.join(dataDirectory, 'diagnostics'));
app.setName('ShellXu');

let window: BrowserWindow;
let manager: SessionManager;
let automationRunner: AutomationScriptRunner | undefined;
let agentServer: AgentServer;
const store = new ConfigStore(dataDirectory);
const vault = new WindowsCredentialVault(temporaryDirectory);
const idSchema = z.uuid();
const ackCountSchema = z
  .number()
  .int()
  .min(0)
  .max(2 * 1024 * 1024);
const secretSchema = z.string().max(1200).optional();
const devUrl = !app.isPackaged ? process.env.SHELLXU_DEV_URL : undefined;
const indexUrl = pathToFileURL(path.join(__dirname, '../dist/index.html')).href;
function trustedSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) {
  if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
    throw new Error(t('无效的请求来源'));
  const url = event.senderFrame?.url;
  if (devUrl ? new URL(url || '').origin !== new URL(devUrl).origin : url !== indexUrl)
    throw new Error(t('无效的页面来源'));
}
function handle(channel: string, handler: (...args: any[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args) => {
    trustedSender(event);
    try {
      return await handler(...args);
    } catch (e) {
      if (e instanceof z.ZodError)
        throw new Error(
          t('参数无效：') + e.issues.map((i) => i.path.join('.') + ' ' + t(i.message)).join(' · '),
        );
      throw new Error(e instanceof Error ? e.message : t('操作失败'));
    }
  });
}
const wallpaperMimeTypes: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
async function readWallpaperData(file: string) {
  if (!file) return undefined;
  const mime = wallpaperMimeTypes[path.extname(file).toLowerCase()];
  if (!mime) throw new Error(t('壁纸仅支持 PNG、JPG、WEBP 或 GIF 图片'));
  const image = await readFile(file);
  if (image.byteLength > 20 * 1024 * 1024) throw new Error(t('壁纸文件不能超过 20 MB'));
  return `data:${mime};base64,${image.toString('base64')}`;
}
async function main() {
  await app.whenReady();
  const systemLanguage = app.getPreferredSystemLanguages()[0] || app.getLocale();
  setUiLocale(resolveUiLocale('system', systemLanguage));
  const config = await store.load();
  setUiLocale(resolveUiLocale(config.settings.uiLanguage, systemLanguage));
  const history = new CommandHistoryStore(
    new WindowsHistoryProtector(dataDirectory, temporaryDirectory),
    config.settings.localHistoryLimit,
  );
  const localEnvironments = new LocalEnvironmentStore(
    new WindowsHistoryProtector(dataDirectory, temporaryDirectory, 'local-environment.dat'),
  );
  // Load encrypted stores in the background; neither decryption nor an optional wallpaper should
  // delay the first useful frame. Local sessions and history gate only the operations that need them.
  const secureStoresReady = Promise.all([history.load(), localEnvironments.load()]).then(
    async () => {
      for (const profile of config.profiles) {
        if (profile.kind !== 'local' || !Object.keys(profile.environment).length) continue;
        await localEnvironments.set(profile.id, profile.environment);
        await store.saveProfile(profile);
      }
    },
  );
  const wallpaperDataReady = readWallpaperData(config.settings.wallpaperPath).catch(
    () => undefined,
  );
  const hydrateProfiles = (profiles: typeof config.profiles) =>
    profiles.map((profile) =>
      profile.kind === 'local'
        ? { ...profile, environment: localEnvironments.get(profile.id) }
        : profile,
    );
  Menu.setApplicationMenu(null);
  const bounds = config.bounds;
  window = new BrowserWindow({
    width: bounds?.width || 1280,
    height: bounds?.height || 820,
    x: bounds?.x,
    y: bounds?.y,
    minWidth: 950,
    minHeight: 620,
    backgroundColor: '#0d1119',
    title: 'ShellXu',
    icon: path.join(app.getAppPath(), 'assets', 'shellxu-icon.png'),
    frame: false,
    thickFrame: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
      webSecurity: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) =>
    callback(false),
  );
  window.webContents.session.on('will-download', (event) => event.preventDefault());
  let rendererLoaded = false;
  window.webContents.once('did-finish-load', () => {
    rendererLoaded = true;
  });
  const publishBootstrapUpdate = (update: {
    profiles: ReturnType<typeof hydrateProfiles>;
    wallpaperData?: string;
  }) => {
    const send = () => {
      if (!window.isDestroyed()) window.webContents.send('app:bootstrap-update', update);
    };
    if (rendererLoaded) send();
    else window.webContents.once('did-finish-load', send);
  };
  const sessionEvents = new SessionEventBatcher(
    (event) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed())
        window.webContents.send('session:event', event);
    },
    // Only coalesce display IPC. Serial reads, log writes and automation
    // continue at the device's cadence even while minimized.
    () => (window.isVisible() && !window.isMinimized() ? 8 : 50),
  );
  window.on('closed', () => sessionEvents.dispose());
  manager = new SessionManager(
    new TransportRegistry()
      .registerLazy('ssh', async () => {
        const { SshAdapter } = await import('./transports/ssh');
        return new SshAdapter(
          () => {
            const settings = store.snapshot().settings;
            return {
              upload: settings.zmodemUploadDirectory || app.getPath('downloads'),
              download: settings.zmodemDownloadDirectory || app.getPath('downloads'),
            };
          },
          async (directory) => {
            const result = await dialog.showOpenDialog(window, {
              title: t('选择要通过 ZMODEM 上传的文件'),
              defaultPath: directory,
              properties: ['openFile', 'multiSelections'],
            });
            if (result.canceled) return undefined;
            return result.filePaths;
          },
        );
      })
      .registerLazy('serial', async () => new (await import('./transports/serial')).SerialAdapter())
      .registerLazy(
        'local',
        async () => new (await import('./transports/localPty')).LocalPtyAdapter(temporaryDirectory),
      ),
    store,
    vault,
    (event) => {
      sessionEvents.push(event);
      automationRunner?.handleSessionEvent(event);
    },
    async (host, port, fingerprint, signal) => {
      if (signal.aborted) return false;
      const result = await dialog.showMessageBox(window, {
        type: 'question',
        title: t('首次连接 · 验证主机'),
        message: t('是否信任 {0}:{1}？', host, port),
        detail: t(
          '请通过可信渠道核实以下主机指纹：\n\n{0}\n\n信任后将保存此指纹，之后发生变化时会阻止连接。',
          fingerprint,
        ),
        buttons: [t('取消'), t('信任并连接')],
        defaultId: 0,
        cancelId: 0,
        signal,
      });
      return !signal.aborted && result.response === 1;
    },
    history,
  );
  const resolvePython = () =>
    findAutomationPython(store.snapshot().settings.automationPythonExecutable);
  automationRunner = new AutomationScriptRunner(
    dataDirectory,
    manager,
    (event) => {
      if (!window.isDestroyed()) window.webContents.send('automation:event', event);
    },
    resolvePython,
  );
  agentServer = new AgentServer(
    dataDirectory,
    manager,
    (id) => Boolean(automationRunner?.isBusy(id)),
    process.execPath,
    [path.join(__dirname, 'agent.cjs')],
    (status) => {
      if (!window.isDestroyed()) window.webContents.send('agent:status', status);
    },
  );
  // ACL checks and pipe setup can take seconds on Windows 10. Queue restoration
  // before user requests, but let the usable window load while it runs.
  void agentServer.setEnabled(config.settings.agentControlEnabled).catch(() => {});
  handle('agent:status', () => agentServer.status());
  handle('agent:enabled', async (enabled) => {
    const desired = z.boolean().parse(enabled);
    await store.settings({ ...store.snapshot().settings, agentControlEnabled: desired });
    return agentServer.setEnabled(desired);
  });
  handle('agent:takeover', (id) => agentServer.controller.takeover(idSchema.parse(id)));
  void manager.configureLogging(config.settings);
  handle('app:bootstrap', async () => {
    const snapshot = store.snapshot();
    return {
      profiles: snapshot.profiles.map((profile) =>
        profile.kind === 'local' ? { ...profile, environment: {} } : profile,
      ),
      settings: snapshot.settings,
      systemLanguage,
      version: app.getVersion(),
      maximized: window.isMaximized(),
    };
  });
  void secureStoresReady.then(() => {
    publishBootstrapUpdate({ profiles: hydrateProfiles(store.snapshot().profiles) });
  });
  void wallpaperDataReady.then((wallpaperData) => {
    publishBootstrapUpdate({
      profiles: store.snapshot().profiles,
      wallpaperData: wallpaperData || '',
    });
  });
  handle('window:minimize', () => window.minimize());
  handle('window:toggle-maximize', () => {
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
    return window.isMaximized();
  });
  handle('window:close', () => window.close());
  handle('app:settings', async (value) => {
    const settings = await store.settings(settingsSchema.parse(value));
    setUiLocale(resolveUiLocale(settings.uiLanguage, systemLanguage));
    await manager.configureLogging(settings);
    return settings;
  });
  handle('config:export', async () => {
    const snapshot = store.snapshot();
    const portable = portableConfigSchema.parse({
      format: 'shellxu-config',
      version: 1,
      profiles: snapshot.profiles.map((profile) =>
        profile.kind === 'ssh'
          ? { ...profile, remember: false }
          : profile.kind === 'local'
            ? { ...profile, environment: {} }
            : profile,
      ),
      settings: { ...snapshot.settings, automationPythonExecutable: '' },
    });
    const result = await dialog.showSaveDialog(window, {
      title: t('导出 ShellXu 配置'),
      defaultPath: path.join(app.getPath('documents'), 'ShellXu-configuration.json'),
      filters: [{ name: t('ShellXu 配置'), extensions: ['json'] }],
      properties: ['showOverwriteConfirmation'],
    });
    if (result.canceled || !result.filePath) return false;
    await writeFile(result.filePath, JSON.stringify(portable, null, 2), 'utf8');
    return true;
  });
  handle('config:import', async () => {
    const selection = await dialog.showOpenDialog(window, {
      title: t('导入 ShellXu 配置'),
      properties: ['openFile'],
      filters: [{ name: t('ShellXu 配置'), extensions: ['json'] }],
    });
    if (selection.canceled || !selection.filePaths[0]) return undefined;
    const source = await readFile(selection.filePaths[0], 'utf8');
    if (Buffer.byteLength(source, 'utf8') > 5 * 1024 * 1024)
      throw new Error(t('配置文件过大，最多支持 5 MB'));
    const portable = portableConfigSchema.parse(JSON.parse(source));
    const confirmation = await dialog.showMessageBox(window, {
      type: 'warning',
      title: t('导入配置？'),
      message: t('将导入 {0} 个会话，并替换当前偏好设置和快捷命令。', portable.profiles.length),
      detail: t('同 ID 的会话配置将被更新，其他已有会话保留。密码和私钥口令不会从文件导入。'),
      buttons: [t('取消'), t('导入')],
      defaultId: 0,
      cancelId: 0,
    });
    if (confirmation.response !== 1) return undefined;
    const importedProfiles = portable.profiles.map((profile) =>
      profile.kind === 'ssh'
        ? { ...profile, remember: false }
        : profile.kind === 'local'
          ? { ...profile, environment: {} }
          : profile,
    );
    const snapshot = await store.importPortable(importedProfiles, {
      ...portable.settings,
      automationPythonExecutable: store.snapshot().settings.automationPythonExecutable,
    });
    setUiLocale(resolveUiLocale(snapshot.settings.uiLanguage, systemLanguage));
    for (const profile of importedProfiles) {
      if (profile.kind === 'local') await localEnvironments.set(profile.id, {});
    }
    await manager.configureLogging(snapshot.settings);
    const profiles = snapshot.profiles.map((profile) =>
      profile.kind === 'local'
        ? { ...profile, environment: localEnvironments.get(profile.id) }
        : profile,
    );
    publishBootstrapUpdate({ profiles });
    return { profiles, settings: snapshot.settings };
  });
  handle('profile:save', async (input, value) => {
    const profile = profileSchema.parse(input);
    const secret = secretSchema.parse(value);
    const previous = store.snapshot().profiles.find((p) => p.id === profile.id);
    const changed =
      previous &&
      previous.kind === 'ssh' &&
      profile.kind === 'ssh' &&
      (previous.host !== profile.host ||
        previous.port !== profile.port ||
        previous.username !== profile.username ||
        previous.auth !== profile.auth ||
        previous.privateKeyPath !== profile.privateKeyPath);
    if (profile.kind === 'ssh' && profile.remember) {
      if (secret !== undefined) await vault.set(profile.id, secret);
      else if (changed) await vault.delete(profile.id);
    } else if (previous?.kind === 'ssh' && previous.remember) await vault.delete(profile.id);
    if (profile.kind === 'local') await localEnvironments.set(profile.id, profile.environment);
    return hydrateProfiles(await store.saveProfile(profile));
  });
  handle('profile:delete', async (input) => {
    const id = idSchema.parse(input);
    const p = store.snapshot().profiles.find((p) => p.id === id);
    if (p?.kind === 'ssh' && p.remember) await vault.delete(id);
    if (p?.kind === 'local') await localEnvironments.delete(id);
    return hydrateProfiles(await store.deleteProfile(id));
  });
  handle('session:create', async (input, label) => {
    let profile = profileSchema.parse(input);
    if (profile.kind === 'local') {
      await secureStoresReady;
      const protectedEnvironment = localEnvironments.get(profile.id);
      profile = {
        ...profile,
        environment: Object.keys(protectedEnvironment).length
          ? protectedEnvironment
          : profile.environment,
      };
    }
    return manager.create(
      profile,
      label === undefined ? undefined : z.string().trim().min(1).max(100).parse(label),
    );
  });
  handle('session:log-label', async (id, label) => {
    const sessionId = idSchema.parse(id);
    const sessionLabel = z.string().trim().min(1).max(100).parse(label);
    await manager.renameLogLabel(sessionId, sessionLabel);
    automationRunner?.renameSessionLabel(sessionId, sessionLabel);
    if (!window.isDestroyed()) window.webContents.send('agent:status', agentServer.status());
  });
  handle('session:label', (id) => manager.label(idSchema.parse(id)));
  handle('session:connect', async (input, secret) => {
    const id = idSchema.parse(input);
    if (manager.view(id).profile.kind === 'local') await secureStoresReady;
    return manager.connect(id, secretSchema.parse(secret));
  });
  handle('session:disconnect', (id) => manager.disconnect(idSchema.parse(id)));
  handle('session:close', (id) => manager.close(idSchema.parse(id)));
  handle('session:write', (id, data) =>
    manager.write(
      idSchema.parse(id),
      z
        .string()
        .max(1024 * 1024)
        .parse(data),
    ),
  );
  handle('session:resize', (id, cols, rows) =>
    manager.resize(
      idSchema.parse(id),
      z.number().int().min(2).max(1000).parse(cols),
      z.number().int().min(1).max(500).parse(rows),
    ),
  );
  ipcMain.on('session:ack', (event, id, count) => {
    try {
      trustedSender(event);
      manager.ack(idSchema.parse(id), ackCountSchema.parse(count));
    } catch {}
  });
  handle('session:break', (id) => manager.sendBreak(idSchema.parse(id)));
  handle('session:pause', (id) => manager.togglePause(idSchema.parse(id)));
  handle('session:file:send', (id, file, protocol) =>
    manager.sendFile(
      idSchema.parse(id),
      z.string().min(1).max(32767).parse(file),
      z.enum(['xmodem', 'ymodem', 'zmodem']).parse(protocol),
    ),
  );
  handle('session:file:cancel', (id) => manager.cancelFile(idSchema.parse(id)));
  handle('session:log', (id) => {
    const parsed = idSchema.parse(id);
    return manager.toggleLog(parsed, async () => {
      const logs = path.join(dataDirectory, 'logs');
      mkdirSync(logs, { recursive: true });
      const filename = sessionLogFilename(manager.view(parsed).profile.name);
      const result = await dialog.showSaveDialog(window, {
        title: t('选择日志文件（新文件）'),
        defaultPath: path.join(logs, filename),
        filters: [{ name: t('文本日志'), extensions: ['log', 'txt'] }],
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      });
      return result.canceled ? undefined : result.filePath;
    });
  });
  handle('serial:ports', async () => (await import('serialport')).SerialPort.list());
  handle('local:shells', () => detectLocalShells());
  handle('automation:list', () => automationRunner!.scriptStore.list());
  handle('automation:pick-output-directory', async () => {
    const defaultDirectory = automationRunner!.logsDirectory;
    const savedDirectory = store.snapshot().settings.automationOutputDirectory;
    const savedAvailable =
      path.isAbsolute(savedDirectory) &&
      (await stat(savedDirectory).catch(() => undefined))?.isDirectory();
    if (!savedAvailable) await mkdir(defaultDirectory, { recursive: true });
    const result = await dialog.showOpenDialog(window, {
      title: t('选择自动化脚本运行输出保存目录'),
      defaultPath: savedAvailable ? savedDirectory : defaultDirectory,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return undefined;
    const selected = path.resolve(result.filePaths[0]);
    // An empty setting means the default follows this ShellXu data directory.
    return { directory: selected.toLowerCase() === defaultDirectory.toLowerCase() ? '' : selected };
  });
  handle('automation:python-status', () => resolvePython());
  handle('automation:pick-python', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: t('选择本机 Python 解释器'),
      properties: ['openFile'],
      filters: [{ name: t('Python 解释器'), extensions: ['exe'] }],
      defaultPath: store.snapshot().settings.automationPythonExecutable || undefined,
    });
    if (!result.canceled && result.filePaths[0]) return inspectPython(result.filePaths[0]);
  });
  handle('automation:read', (name, language) =>
    automationRunner!.scriptStore.read(
      z.string().min(1).max(100).parse(name),
      automationScriptLanguageSchema.parse(language),
    ),
  );
  handle('automation:confirm-overwrite', async (name, language) => {
    const scriptName = z.string().min(1).max(100).parse(name);
    const scriptLanguage = automationScriptLanguageSchema.parse(language);
    const existing = (await automationRunner!.scriptStore.list()).some(
      (script) =>
        script.language === scriptLanguage &&
        script.name.toLocaleLowerCase() === scriptName.toLocaleLowerCase(),
    );
    if (!existing) return true;
    const confirmation = await dialog.showMessageBox(window, {
      type: 'warning',
      title: t('覆盖已有脚本？'),
      message: t(
        '“{0}{1}”已存在，是否覆盖？',
        scriptName,
        automationScriptTypes[scriptLanguage].extension,
      ),
      detail: t('覆盖后无法恢复原脚本。'),
      buttons: [t('取消'), t('覆盖')],
      defaultId: 0,
      cancelId: 0,
    });
    return confirmation.response === 1;
  });
  handle('automation:save', (name, language, content) =>
    automationRunner!.scriptStore
      .save(
        z.string().min(1).max(100).parse(name),
        z
          .string()
          .max(1024 * 1024)
          .parse(content),
        automationScriptLanguageSchema.parse(language),
      )
      .then(() => automationRunner!.scriptStore.list()),
  );
  handle('automation:save-as', async (name, content, language) => {
    const store = automationRunner!.scriptStore;
    const scriptLanguage = automationScriptLanguageSchema.default('powershell').parse(language);
    const { extension, label } = automationScriptTypes[scriptLanguage];
    const filename = normalizeAutomationScriptName(z.string().max(100).parse(name)) + extension;
    const result = await dialog.showSaveDialog(window, {
      title: t('另存为脚本'),
      defaultPath: path.join(store.lastSaveDirectory || app.getPath('documents'), filename),
      filters: [{ name: label, extensions: [extension.slice(1)] }],
      properties: ['showOverwriteConfirmation'],
    });
    if (!result.canceled && result.filePath)
      return store.saveAs(result.filePath, z.string().parse(content), scriptLanguage);
  });
  handle('automation:import', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: t('导入自动化脚本'),
      properties: ['openFile'],
      filters: [{ name: t('自动化脚本'), extensions: ['ps1', 'py'] }],
    });
    if (result.canceled || !result.filePaths[0]) return undefined;
    return automationRunner!.scriptStore.importFile(result.filePaths[0]);
  });
  handle('automation:run', async (name, language, sessionId, intervalMs) => {
    const scriptName = z.string().min(1).max(100).parse(name);
    const scriptLanguage = automationScriptLanguageSchema.parse(language);
    const targetId = idSchema.parse(sessionId);
    const delay = z.number().int().min(0).max(60000).parse(intervalMs);
    const target = manager.view(targetId);
    if (target.state !== 'connected') throw new Error(t('目标会话当前未连接'));
    if (target.profile.kind !== 'ssh' && target.profile.kind !== 'serial')
      throw new Error(t('自动化脚本仅支持 SSH 和串口会话'));
    const { automationSaveOutput, automationOutputDirectory } = store.snapshot().settings;
    return automationRunner!.start(
      scriptName,
      scriptLanguage,
      targetId,
      delay,
      manager.label(targetId),
      automationSaveOutput,
      automationOutputDirectory,
    );
  });
  handle('automation:stop', (runId) => automationRunner!.stop(z.string().uuid().parse(runId)));
  handle('automation:status', () => automationRunner!.snapshot());
  handle('history:list', async () => {
    await secureStoresReady;
    return history.list();
  });
  handle('history:favorite', (id, favorite) =>
    history.favorite(idSchema.parse(id), z.boolean().parse(favorite)),
  );
  handle('history:delete', (id) => history.delete(idSchema.parse(id)));
  handle('history:clear', () => history.clear());
  handle('dialog:key', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: t('选择 SSH 私钥'),
      properties: ['openFile'],
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
  handle('dialog:directory', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: t('选择本地终端起始目录'),
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
  handle('dialog:log-directory', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: t('选择所有会话的日志保存位置'),
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
  handle('dialog:transfer-directory', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: t('选择 ZMODEM 文件夹'),
      defaultPath: app.getPath('downloads'),
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
  handle('system:downloads-directory', () => app.getPath('downloads'));
  handle('dialog:wallpaper', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: t('选择全局壁纸'),
      properties: ['openFile'],
      filters: [{ name: t('图片'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
    });
    if (result.canceled || !result.filePaths[0]) return undefined;
    const file = result.filePaths[0];
    return { path: file, dataUrl: await readWallpaperData(file) };
  });
  handle('clipboard:read', () => clipboard.readText());
  handle('clipboard:write', (text) => {
    clipboard.writeText(
      z
        .string()
        .max(16 * 1024 * 1024)
        .parse(text),
    );
  });
  handle('system:open-external', async (input) => {
    const value = z.string().url().max(4096).parse(input);
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol))
      throw new Error(t('只允许打开 HTTP/HTTPS 地址'));
    await electronShell.openExternal(url.href);
  });
  handle('system:open-path', async (input) => {
    const value = path.resolve(z.string().min(1).max(32767).parse(input));
    await access(value);
    const error = await electronShell.openPath(value);
    if (error) throw new Error(error);
  });
  handle('dialog:paste', async (input) => {
    const text = z
      .string()
      .max(1024 * 1024)
      .parse(input);
    if (!/[\r\n]/.test(text)) return true;
    const result = await dialog.showMessageBox(window, {
      type: 'warning',
      title: t('确认多行粘贴'),
      message: t('多行文本可能立即执行命令，是否继续？'),
      detail: text.slice(0, 1500) + (text.length > 1500 ? t('\n…（预览已截断）') : ''),
      buttons: [t('取消'), t('粘贴')],
      defaultId: 0,
      cancelId: 0,
    });
    return result.response === 1;
  });
  let quitting = false;
  let closingRequested = false;
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (closingRequested) return;
    closingRequested = true;
    void (async () => {
      if (manager.active().length) {
        const answer = await dialog.showMessageBox(window, {
          type: 'question',
          title: t('退出 ShellXu'),
          message: t('仍有 {0} 个连接，断开并退出？', manager.active().length),
          buttons: [t('取消'), t('退出')],
          defaultId: 0,
          cancelId: 0,
        });
        if (answer.response !== 1) {
          closingRequested = false;
          return;
        }
      }
      quitting = true;
      try {
        await store.bounds({ ...window.getNormalBounds(), maximized: window.isMaximized() });
        await automationRunner?.stopAll();
        await agentServer.setEnabled(false);
        agentServer.controller.dispose();
        await manager.shutdown();
        window.destroy();
      } catch {
        quitting = false;
        closingRequested = false;
        await dialog.showMessageBox(window, {
          type: 'error',
          message: t('保存配置或关闭会话失败，请重试。'),
        });
      }
    })();
  });
  window.on('ready-to-show', () => {
    if (bounds?.maximized) window.maximize();
    window.show();
  });
  if (devUrl) await window.loadURL(devUrl);
  else await window.loadFile(path.join(__dirname, '../dist/index.html'));
}
app.on('window-all-closed', () => app.quit());
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
  main().catch((e) => {
    dialog.showErrorBox(t('ShellXu 启动失败'), e instanceof Error ? e.message : t('未知错误'));
    app.exit(1);
  });
}
