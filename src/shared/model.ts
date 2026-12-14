import { z } from 'zod';
import { t, uiLanguageOptions } from './uiLanguage';
import {
  normalizeTerminalTheme,
  terminalThemeIds,
  customThemeIdSchema,
  customThemeSchema,
  themeColorsSchema,
} from './themes';

export const localShellKindSchema = z.enum(['pwsh', 'powershell', 'cmd', 'wsl', 'gitBash']);
export type LocalShellKind = z.infer<typeof localShellKindSchema>;

const common = {
  id: z.uuid(),
  name: z.string().trim().min(1).max(100),
  group: z.string().trim().max(60).default(''),
  encoding: z.enum(['utf8', 'gb18030']).default('utf8'),
};
export const profileSchema = z.discriminatedUnion('kind', [
  z
    .object({
      ...common,
      kind: z.literal('ssh'),
      host: z.string().trim().min(1).max(253),
      port: z.number().int().min(1).max(65535).default(22),
      username: z.string().trim().min(1).max(100),
      auth: z.enum(['password', 'key']),
      privateKeyPath: z.string().max(4096).default(''),
      remember: z.boolean().default(false),
      timeout: z.number().int().min(3).max(120).default(20),
      keepAlive: z.boolean().default(true),
      keepAliveInterval: z.number().int().min(5).max(300).default(15),
    })
    .superRefine((p, ctx) => {
      if (p.auth === 'key' && !p.privateKeyPath.trim())
        ctx.addIssue({ code: 'custom', path: ['privateKeyPath'], message: '请选择私钥文件' });
    }),
  z.object({
    ...common,
    kind: z.literal('serial'),
    path: z.string().min(1).max(256),
    baudRate: z.number().int().min(50).max(4000000).default(115200),
    dataBits: z.union([z.literal(5), z.literal(6), z.literal(7), z.literal(8)]).default(8),
    stopBits: z.union([z.literal(1), z.literal(1.5), z.literal(2)]).default(1),
    parity: z.enum(['none', 'even', 'odd', 'mark', 'space']).default('none'),
    flowControl: z.enum(['none', 'hardware', 'software']).default('none'),
    localEcho: z.boolean().default(false),
    backspace: z.enum(['DEL', 'BS']).default('DEL'),
    newline: z.enum(['CR', 'LF', 'CRLF']).default('CR'),
    timestamp: z.enum(['none', 'time', 'datetime']).default('none'),
  }),
  z.object({
    ...common,
    kind: z.literal('local'),
    shell: localShellKindSchema,
    distribution: z.string().trim().max(100).default(''),
    cwd: z.string().trim().max(4096).default(''),
    args: z.array(z.string().max(2048)).max(40).default([]),
    environment: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_()]*$/), z.string().max(8192))
      .refine((value) => Object.keys(value).length <= 100, '环境变量最多 100 项')
      .default({}),
    startupCommand: z.string().max(65536).default(''),
    historyEnabled: z.boolean().default(true),
  }),
]);
export type Profile = z.infer<typeof profileSchema>;
export type SshProfile = Extract<Profile, { kind: 'ssh' }>;
export type SerialProfile = Extract<Profile, { kind: 'serial' }>;
export type LocalProfile = Extract<Profile, { kind: 'local' }>;
export const keywordRuleSchema = z.object({
  id: z.uuid(),
  pattern: z.string().min(1).max(200),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  regex: z.boolean().default(false),
  caseSensitive: z.boolean().default(false),
  enabled: z.boolean().default(true),
});
export type KeywordRule = z.infer<typeof keywordRuleSchema>;
export const automationScriptLanguageSchema = z.enum(['powershell', 'python']);
const quickButtonSchema = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(40),
  group: z.string().trim().min(1).max(40).default('default'),
});
export const quickCommandSchema = z.union([
  quickButtonSchema.extend({
    action: z.literal('script'),
    script: z.object({
      name: z.string().trim().min(1).max(60),
      language: automationScriptLanguageSchema,
    }),
  }),
  quickButtonSchema.extend({
    action: z.literal('command').optional(),
    command: z.string().min(1).max(4096),
    sendEnter: z.boolean().default(true),
  }),
]);
export type QuickCommand = z.infer<typeof quickCommandSchema>;
export const defaultKeywordRules: KeywordRule[] = [
  {
    id: 'a34f040d-0b19-45f8-9082-3330d2fc6a54',
    pattern: '\\b(ERROR|FAIL|FAILED|FATAL)\\b',
    color: '#ff6b7a',
    regex: true,
    caseSensitive: false,
    enabled: true,
  },
  {
    id: '70d1f792-9da7-45be-9ace-af75b9d38ed7',
    pattern: '\\b(WARN|WARNING)\\b',
    color: '#e8c982',
    regex: true,
    caseSensitive: false,
    enabled: true,
  },
  {
    id: '10ca970d-a70f-43a3-8f54-e6d313609f0c',
    pattern: '\\b(SUCCESS|PASS|OK)\\b',
    color: '#6ed6a5',
    regex: true,
    caseSensitive: false,
    enabled: true,
  },
];
export const splitLayoutNodeSchema: z.ZodType<SplitLayoutNode> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('pane'),
      id: z.uuid(),
      profileId: z.uuid().optional(),
    }),
    z.object({
      type: z.literal('split'),
      id: z.uuid(),
      direction: z.enum(['vertical', 'horizontal']),
      ratio: z.number().min(0.2).max(0.8).default(0.5),
      first: splitLayoutNodeSchema,
      second: splitLayoutNodeSchema,
    }),
  ]),
);
export type SplitLayoutNode =
  | { type: 'pane'; id: string; profileId?: string }
  | {
      type: 'split';
      id: string;
      direction: 'vertical' | 'horizontal';
      ratio: number;
      first: SplitLayoutNode;
      second: SplitLayoutNode;
    };
export const defaultSplitLayout: SplitLayoutNode = {
  type: 'pane',
  id: '00000000-0000-4000-8000-000000000001',
};
export const settingsSchema = z
  .object({
    fontFamily: z.preprocess(
      (value) => (value === 'SimHei, NSimSun, monospace' ? 'Courier New, monospace' : value),
      z.string().trim().min(1).max(120).default('Courier New, monospace'),
    ),
    fontSize: z.number().int().min(10).max(32).default(17),
    scrollbackLines: z
      .number()
      .int()
      .min(0)
      .max(9999999)
      .default(5000)
      .transform((lines) => Math.min(lines, 100000)),
    terminalTheme: z.preprocess(
      normalizeTerminalTheme,
      z.union([z.enum(terminalThemeIds), customThemeIdSchema]).default('sublimeClassic'),
    ),
    themeOverrides: z.partialRecord(z.enum(terminalThemeIds), themeColorsSchema).default({}),
    customThemes: z.array(customThemeSchema).max(30).default([]),
    wallpaperPath: z.string().max(4096).default(''),
    wallpaperOpacity: z.number().int().min(0).max(100).default(25),
    keywordRules: z.array(keywordRuleSchema).max(30).default(defaultKeywordRules),
    sidebarWidth: z.number().int().min(210).max(420).default(260),
    sidebarCollapsed: z.boolean().default(false),
    loggingEnabled: z.boolean().default(false),
    logDirectory: z.string().max(4096).default(''),
    logPrintEmptyLines: z.boolean().default(true),
    logDailyRotation: z.boolean().default(true),
    uiLanguage: z.enum(uiLanguageOptions).default('system'),
    automationCommandIntervalMs: z.number().int().min(0).max(60000).default(100),
    automationLastScript: z.string().max(100).default(''),
    automationSaveOutput: z.boolean().default(false),
    automationOutputDirectory: z.string().max(4096).default(''),
    automationPythonExecutable: z.string().max(4096).default(''),
    agentControlEnabled: z.boolean().default(false),
    agentConfigFormat: z.preprocess(
      (value) => (value === 'fields' ? 'codex' : value),
      z.enum(['codex', 'json']).default('codex'),
    ),
    zmodemUploadDirectory: z.string().max(4096).default(''),
    zmodemDownloadDirectory: z.string().max(4096).default(''),
    copyOnSelect: z.boolean().default(true),
    logTimestamp: z
      .enum(['none', 'time', 'datetime'])
      .default('datetime')
      .transform(() => 'datetime' as const),
    commandWindowVisible: z.boolean().default(true),
    quickCommandsVisible: z.boolean().default(true),
    commandWindowHeight: z.number().int().min(36).max(480).default(64),
    menuBarVisible: z.boolean().default(true),
    quickCommands: z.array(quickCommandSchema).max(30).default([]),
    quickCommandGroups: z
      .array(z.string().trim().min(1).max(40))
      .min(1)
      .max(20)
      .default(['default']),
    localHistoryEnabled: z
      .boolean()
      .default(true)
      .transform(() => true),
    localHistoryLimit: z.number().int().min(100).max(10000).default(10000),
    recentLocalDirectories: z.array(z.string().max(4096)).max(20).default([]),
    favoriteLocalDirectories: z.array(z.string().max(4096)).max(50).default([]),
    splitLayout: splitLayoutNodeSchema.default(defaultSplitLayout),
  })
  .superRefine((settings, ctx) => {
    const ids = new Set<string>(),
      names = new Set<string>();
    for (const [index, theme] of settings.customThemes.entries()) {
      if (ids.has(theme.id) || names.has(theme.name.toLocaleLowerCase())) {
        ctx.addIssue({
          code: 'custom',
          path: ['customThemes', index],
          message: '自定义主题的名称或 ID 重复',
        });
      }
      ids.add(theme.id);
      names.add(theme.name.toLocaleLowerCase());
    }
    if (settings.terminalTheme.startsWith('custom:') && !ids.has(settings.terminalTheme)) {
      ctx.addIssue({ code: 'custom', path: ['terminalTheme'], message: '所选自定义主题不存在' });
    }
    for (const [index, rule] of settings.keywordRules.entries()) {
      if (!rule.regex) continue;
      try {
        new RegExp(rule.pattern, 'u');
      } catch {
        ctx.addIssue({
          code: 'custom',
          path: ['keywordRules', index, 'pattern'],
          message: t('无效的正则表达式：{0}', rule.pattern),
        });
      }
    }
  });
export type Settings = z.infer<typeof settingsSchema>;
export const portableConfigSchema = z.object({
  format: z.literal('shellxu-config'),
  version: z.literal(1),
  profiles: z.array(profileSchema).max(500),
  settings: settingsSchema,
});
export type PortableConfig = z.infer<typeof portableConfigSchema>;
export const defaults: Settings = settingsSchema.parse({});
export type State = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'failed';
export const stateLabels: Record<State, string> = {
  idle: '未连接',
  connecting: '连接中',
  connected: '已连接',
  disconnected: '已断开',
  failed: '连接失败',
};
export type SessionView = {
  agentControl?: { clientName: string; expiresAt: number };
  id: string;
  profile: Profile;
  state: State;
  error?: string;
  logging?: string;
  displayPaused?: boolean;
  exitCode?: number;
  currentCwd?: string;
  integration?: 'rich' | 'bestEffort' | 'none';
  activeCommand?: string;
  transfer?: {
    protocol: 'xmodem' | 'ymodem' | 'zmodem';
    direction?: 'upload' | 'download';
    fileName: string;
    transferred: number;
    total: number;
    startedAt?: number;
    elapsedMs?: number;
    bytesPerSecond?: number;
    errors?: number;
    status?: 'waiting' | 'transferring' | 'completed' | 'failed';
  };
};
export type LocalSessionMetadata =
  | { type: 'cwd'; cwd: string; integration: 'rich' | 'bestEffort' }
  | {
      type: 'commandStart';
      command: string;
      cwd: string;
      startedAt: string;
      accuracy: 'exact' | 'bestEffort';
    }
  | { type: 'commandEnd'; exitCode?: number; endedAt: string };
export type SessionEvent =
  | { type: 'data'; id: string; data: string }
  | { type: 'state'; session: SessionView }
  | { type: 'notice'; id: string; message: string };
export type SessionEventOptions = { sessionId?: string; metadataOnly?: boolean };
export type AutomationScriptLanguage = z.infer<typeof automationScriptLanguageSchema>;
export const automationScriptTypes = {
  powershell: { label: 'PowerShell', extension: '.ps1' },
  python: { label: 'Python', extension: '.py' },
} as const;
export type AutomationPythonRuntime = { executable: string; version: string };
export const automationOutputFolder = 'script-logs';
export type AutomationScriptInfo = {
  name: string;
  language: AutomationScriptLanguage;
  updatedAt: number;
};
export type AutomationRunSnapshot = {
  runId: string;
  scriptName: string;
  sessionId: string;
  sessionName: string;
  logPath: string;
  output: string;
  outputCursor?: number;
};
export type AutomationRunStatus = Omit<AutomationRunSnapshot, 'output'>;
export type AutomationRunEvent =
  | {
      type: 'started';
      runId: string;
      scriptName: string;
      sessionId: string;
      sessionName: string;
      logPath: string;
    }
  | {
      type: 'output';
      runId: string;
      scriptName: string;
      sessionName: string;
      source: 'script' | 'error' | 'sent' | 'session';
      text: string;
      outputCursor?: number;
    }
  | { type: 'renamed'; runId: string; sessionName: string }
  | {
      type: 'finished';
      runId: string;
      status: 'completed' | 'stopped' | 'failed';
      message: string;
      exitCode?: number;
    };
export type PortInfo = { path: string; manufacturer?: string; friendlyName?: string };
export const commandHistoryEntrySchema = z.object({
  id: z.uuid(),
  command: z.string().min(1).max(65536),
  shell: localShellKindSchema,
  cwd: z.string().max(4096),
  timestamp: z.string().datetime(),
  duration: z.number().int().min(0).optional(),
  exitCode: z.number().int().optional(),
  favorite: z.boolean().default(false),
  accuracy: z.enum(['exact', 'bestEffort']),
});
export type CommandHistoryEntry = z.infer<typeof commandHistoryEntrySchema>;
export type LocalShellInfo = {
  kind: LocalShellKind;
  label: string;
  available: boolean;
  executable?: string;
  distributions?: string[];
  reason?: string;
};
export type Bootstrap = {
  profiles: Profile[];
  settings: Settings;
  systemLanguage: string;
  version: string;
  wallpaperData?: string;
  maximized: boolean;
};
export interface Bridge {
  agentStatus(): Promise<import('./agent').AgentStatus>;
  agentEnable(enabled: boolean): Promise<import('./agent').AgentStatus>;
  agentTakeover(id: string): Promise<void>;
  onAgentStatus(listener: (status: import('./agent').AgentStatus) => void): () => void;
  bootstrap(): Promise<Bootstrap>;
  onBootstrapUpdate(
    listener: (update: Pick<Bootstrap, 'profiles' | 'wallpaperData'>) => void,
  ): () => void;
  saveProfile(profile: Profile, secret?: string): Promise<Profile[]>;
  deleteProfile(id: string): Promise<Profile[]>;
  create(profile: Profile, logLabel?: string): Promise<SessionView>;
  renameLogLabel(id: string, logLabel: string): Promise<void>;
  connect(id: string, secret?: string): Promise<void>;
  disconnect(id: string): Promise<void>;
  close(id: string): Promise<void>;
  write(id: string, data: string): Promise<void>;
  resize(id: string, cols: number, rows: number): Promise<void>;
  ack(id: string, count: number): void;
  sendBreak(id: string): Promise<void>;
  toggleLog(id: string): Promise<string | undefined>;
  togglePause(id: string): Promise<boolean>;
  sendFile(id: string, file: string, protocol: 'xmodem' | 'ymodem' | 'zmodem'): Promise<void>;
  cancelFile(id: string): Promise<void>;
  filePath(file: File): string;
  ports(): Promise<PortInfo[]>;
  localShells(): Promise<LocalShellInfo[]>;
  automationListScripts(): Promise<AutomationScriptInfo[]>;
  automationReadScript(name: string, language: AutomationScriptLanguage): Promise<string>;
  automationConfirmOverwrite(name: string, language: AutomationScriptLanguage): Promise<boolean>;
  automationSaveScript(
    name: string,
    language: AutomationScriptLanguage,
    content: string,
  ): Promise<AutomationScriptInfo[]>;
  automationSaveAs(
    name: string,
    content: string,
    language: AutomationScriptLanguage,
  ): Promise<{ name: string } | undefined>;
  automationPythonStatus(): Promise<AutomationPythonRuntime>;
  automationPickOutputDirectory(): Promise<{ directory: string } | undefined>;
  automationPickPython(): Promise<AutomationPythonRuntime | undefined>;
  automationImportScript(): Promise<
    { name: string; language: AutomationScriptLanguage; content: string } | undefined
  >;
  automationRunScript(
    name: string,
    language: AutomationScriptLanguage,
    sessionId: string,
    intervalMs: number,
  ): Promise<string>;
  automationStatus(): Promise<AutomationRunSnapshot[]>;
  automationStopScript(runId: string): Promise<void>;
  onAutomationEvent(listener: (event: AutomationRunEvent) => void): () => void;
  historyList(): Promise<CommandHistoryEntry[]>;
  historyFavorite(id: string, favorite: boolean): Promise<void>;
  historyDelete(id: string): Promise<void>;
  historyClear(): Promise<void>;
  pickKey(): Promise<string | undefined>;
  pickDirectory(): Promise<string | undefined>;
  pickLogDirectory(): Promise<string | undefined>;
  pickTransferDirectory(): Promise<string | undefined>;
  downloadsDirectory(): Promise<string>;
  pickWallpaper(): Promise<{ path: string; dataUrl: string } | undefined>;
  openExternal(url: string): Promise<void>;
  openPath(path: string): Promise<void>;
  saveSettings(settings: Settings): Promise<Settings>;
  exportConfig(): Promise<boolean>;
  importConfig(): Promise<{ profiles: Profile[]; settings: Settings } | undefined>;
  clipboardRead(): Promise<string>;
  clipboardWrite(text: string): Promise<void>;
  confirmPaste(text: string): Promise<boolean>;
  minimizeWindow(): Promise<void>;
  toggleMaximizeWindow(): Promise<boolean>;
  closeWindow(): Promise<void>;
  onEvent(listener: (event: SessionEvent) => void, options?: SessionEventOptions): () => void;
}
declare global {
  interface Window {
    shellxu?: Bridge;
  }
}
