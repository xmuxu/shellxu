import { resolveUiLocale, setUiLocale, t } from '../shared/uiLanguage';
import {
  lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties,
} from 'react';
import {
  Activity,
  ArrowRight,
  Cable,
  Check,
  Columns2,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Copy,
  FileText,
  FileDown,
  FileUp,
  Folder,
  Keyboard,
  KeyRound,
  LoaderCircle,
  Menu,
  Minus,
  MoreHorizontal,
  Pin,
  Pause,
  Pencil,
  Play,
  Plug,
  Plus,
  Power,
  Rows2,
  RotateCw,
  Search,
  Server,
  Settings as SettingsIcon,
  ShieldCheck,
  Square,
  Star,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CommandHistoryEntry,
  AutomationRunStatus,
  AutomationScriptInfo,
  Profile,
  QuickCommand,
  SessionView,
  SplitLayoutNode,
  Settings,
} from '../shared/model';
import { automationScriptTypes, defaults, stateLabels } from '../shared/model';
import { api, errorText } from './api';
import {
  resolveAppearance,
  themeOptions,
  themeConfigurationKey,
  type ThemeSettings,
} from './themeAppearance';
import type { ThemeId } from '../shared/themes';
const ThemeColorsDialog = lazy(() => import('./ThemeColorsDialog'));
import ConnectionDialog, { Field, type DialogMode } from './ConnectionDialog';
import type { TerminalHandle } from './TerminalPane';
import { writeTerminalCommand } from './commandSend';
const TerminalPane = lazy(() => import('./TerminalPane'));
const AutomationDialog = lazy(() => import('./AutomationDialog'));
const AgentDialog = lazy(() => import('./AgentDialog'));

import {
  adjacentSessionId,
  closeSessionPane,
  dockSessionRight,
  firstPaneId,
  paneEntries,
  removePaneNode,
  type WorkspaceNode,
} from './workspaceLayout';

type Tab = SessionView & {
  initialSecret?: string;
  title?: string;
  color?: string;
  autoConnect?: boolean;
};
type PaneRect = { left: number; top: number; width: number; height: number };
const splitSeparators = (
  node: WorkspaceNode,
  rect: PaneRect = { left: 0, top: 0, width: 100, height: 100 },
): Array<{ id: string; direction: 'vertical' | 'horizontal'; rect: PaneRect }> => {
  if (node.type === 'pane') return [];
  const first =
    node.direction === 'vertical'
      ? { ...rect, width: rect.width * node.ratio }
      : { ...rect, height: rect.height * node.ratio };
  const second =
    node.direction === 'vertical'
      ? { ...rect, left: rect.left + first.width, width: rect.width - first.width }
      : { ...rect, top: rect.top + first.height, height: rect.height - first.height };
  return [
    { id: node.id, direction: node.direction, rect },
    ...splitSeparators(node.first, first),
    ...splitSeparators(node.second, second),
  ];
};
const updatePane = (
  node: WorkspaceNode,
  id: string,
  update: (pane: Extract<WorkspaceNode, { type: 'pane' }>) => WorkspaceNode,
): WorkspaceNode => {
  if (node.type === 'pane') return node.id === id ? update(node) : node;
  return {
    ...node,
    first: updatePane(node.first, id, update),
    second: updatePane(node.second, id, update),
  };
};
const updateSplit = (
  node: WorkspaceNode,
  id: string,
  update: (split: Extract<WorkspaceNode, { type: 'split' }>) => WorkspaceNode,
): WorkspaceNode => {
  if (node.type === 'pane') return node;
  if (node.id === id) return update(node);
  return {
    ...node,
    first: updateSplit(node.first, id, update),
    second: updateSplit(node.second, id, update),
  };
};
const findSplitRatio = (node: WorkspaceNode, id: string): number | undefined => {
  if (node.type === 'pane') return undefined;
  if (node.id === id) return node.ratio;
  return findSplitRatio(node.first, id) ?? findSplitRatio(node.second, id);
};
const toPersistedLayout = (
  node: WorkspaceNode,
  tabs: Tab[],
  savedProfiles: Profile[],
): SplitLayoutNode => {
  if (node.type === 'pane') {
    const session = tabs.find((tab) => tab.id === node.sessionId);
    return {
      type: 'pane',
      id: node.id,
      profileId:
        session && savedProfiles.some((profile) => profile.id === session.profile.id)
          ? session.profile.id
          : undefined,
    };
  }
  return {
    type: 'split',
    id: node.id,
    direction: node.direction,
    ratio: node.ratio,
    first: toPersistedLayout(node.first, tabs, savedProfiles),
    second: toPersistedLayout(node.second, tabs, savedProfiles),
  };
};
const runtimeLayout = (node: SplitLayoutNode): WorkspaceNode =>
  node.type === 'pane'
    ? { ...node }
    : { ...node, first: runtimeLayout(node.first), second: runtimeLayout(node.second) };
const newQuickGroupValue = '__shellxu_new_quick_group__';
type TabDragView = { sessionId: string; overTabId?: string; after?: boolean; paneId?: string };
export default function App() {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const profilesRef = useRef<Profile[]>([]);
  profilesRef.current = profiles;
  const bootstrapUpdateRef = useRef<{ profiles?: Profile[]; wallpaperData?: string }>({});
  const [settings, setSettings] = useState<Settings>(defaults);
  const [systemLanguage, setSystemLanguage] = useState(() => navigator.language);
  const uiLocale = resolveUiLocale(settings.uiLanguage, systemLanguage);
  setUiLocale(uiLocale);
  useEffect(() => {
    document.documentElement.lang = uiLocale;
  }, [uiLocale]);
  const appearance = useMemo(() => resolveAppearance(settings), [themeConfigurationKey(settings)]);
  const [sidebarHovered, setSidebarHovered] = useState(false);
  const [sidebarPinned, setSidebarPinned] = useState(false);
  const settingsRef = useRef<Settings>(defaults);
  const settingsSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const [wallpaperData, setWallpaperData] = useState('');
  const [tabs, setTabs] = useState<Tab[]>([]);
  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;
  const [activeId, setActiveId] = useState('');
  const [tabDrag, setTabDrag] = useState<TabDragView>();
  const tabDragCleanup = useRef<(() => void) | undefined>(undefined);
  const suppressTabClickUntil = useRef(0);
  const lastDraggedTab = useRef('');
  useEffect(() => () => tabDragCleanup.current?.(), []);
  const [splitLayout, setSplitLayout] = useState<WorkspaceNode>(
    runtimeLayout(defaults.splitLayout),
  );
  const [focusedPaneId, setFocusedPaneId] = useState(
    firstPaneId(runtimeLayout(defaults.splitLayout)),
  );
  const [tabEditor, setTabEditor] = useState<{ id: string; x: number; y: number }>();
  const [tabNameDraft, setTabNameDraft] = useState('');
  const [tabColorDraft, setTabColorDraft] = useState('');
  const activeIdRef = useRef('');
  activeIdRef.current = activeId;
  const splitLayoutRef = useRef(splitLayout);
  splitLayoutRef.current = splitLayout;
  const focusedPaneIdRef = useRef(focusedPaneId);
  focusedPaneIdRef.current = focusedPaneId;
  const visibleSessionIdsRef = useRef(new Set<string>());
  const [unread, setUnread] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [startupError, setStartupError] = useState('');
  const [toast, setToast] = useState('');
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<{ mode: DialogMode; profile?: Profile }>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [logSettingsOpen, setLogSettingsOpen] = useState(false);
  const [menuId, setMenuId] = useState('');
  const [terminalMenuOpen, setTerminalMenuOpen] = useState(false);
  const [appMenu, setAppMenu] = useState('');
  useEffect(() => {
    const dismissOutsideMenu = (event: Event) => {
      const target = event.composedPath().find((item) => item instanceof Element) as
        | Element
        | undefined;
      if (!target?.closest('.app-menu-bar')) setAppMenu('');
    };
    const dismissOnBlur = () => setAppMenu('');
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAppMenu('');
    };
    // xterm consumes mouse events. Capture before they reach the terminal so
    // clicking/dragging inside it still dismisses the application menu promptly.
    window.addEventListener('pointerdown', dismissOutsideMenu, true);
    window.addEventListener('mousedown', dismissOutsideMenu, true);
    window.addEventListener('blur', dismissOnBlur);
    window.addEventListener('keydown', dismissOnEscape, true);
    return () => {
      window.removeEventListener('pointerdown', dismissOutsideMenu, true);
      window.removeEventListener('mousedown', dismissOutsideMenu, true);
      window.removeEventListener('blur', dismissOnBlur);
      window.removeEventListener('keydown', dismissOnEscape, true);
    };
  }, []);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [automationOpen, setAutomationOpen] = useState(false);
  const [automationFocusRunId, setAutomationFocusRunId] = useState<string>();
  const [agentOpen, setAgentOpen] = useState(false);
  const [automationRuns, setAutomationRuns] = useState<AutomationRunStatus[]>([]);
  const quickScriptRuns = useRef(new Set<string>());
  const [historyEntries, setHistoryEntries] = useState<CommandHistoryEntry[]>();
  const [deleteTarget, setDeleteTarget] = useState<Profile>();
  const [closeTarget, setCloseTarget] = useState<Tab>();
  const [credentialTarget, setCredentialTarget] = useState<Tab>();
  const [credentialValue, setCredentialValue] = useState('');
  const [version, setVersion] = useState('0.1.0');
  const [maximized, setMaximized] = useState(false);
  const [fileDrop, setFileDrop] = useState<{
    session: Tab;
    path: string;
    name: string;
    size: number;
  }>();
  const [quickCommandDialog, setQuickCommandDialog] = useState<{ initial?: QuickCommand }>();
  const [quickCommandMenu, setQuickCommandMenu] = useState<{
    command?: QuickCommand;
    x: number;
    y: number;
  }>();
  const [quickGroupOpen, setQuickGroupOpen] = useState(false);
  const [draggedQuickCommand, setDraggedQuickCommand] = useState('');
  const [activeQuickGroup, setActiveQuickGroup] = useState('default');
  const [commandDrafts, setCommandDrafts] = useState<Record<string, string>>({});
  const [commandCompletions, setCommandCompletions] = useState<
    { sessionId: string; items: string[]; selectedIndex: number } | undefined
  >();
  const commandInput = useRef<HTMLTextAreaElement>(null);
  const commandHistory = useRef<Record<string, string[]>>({});
  const commandHistoryIndex = useRef<Record<string, number>>({});
  const commandHistoryDraft = useRef<Record<string, string>>({});
  const [, refreshCommandHistory] = useState(0);
  const sidebarExpandTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    let mounted = true;
    void api
      .automationStatus()
      .then((snapshot) => {
        if (mounted && snapshot.length)
          setAutomationRuns(snapshot.map(({ output: _output, ...status }) => status));
      })
      .catch(() => {});
    const unsubscribe = api.onAutomationEvent((event) => {
      if (event.type === 'started') {
        setAutomationRuns((current) => [
          ...current.filter((run) => run.runId !== event.runId),
          {
            runId: event.runId,
            scriptName: event.scriptName,
            sessionId: event.sessionId,
            sessionName: event.sessionName,
            logPath: event.logPath,
          },
        ]);
      } else if (event.type === 'renamed') {
        setAutomationRuns((current) =>
          current.map((run) =>
            run.runId === event.runId ? { ...run, sessionName: event.sessionName } : run,
          ),
        );
      } else if (event.type === 'finished') {
        setAutomationRuns((current) => current.filter((run) => run.runId !== event.runId));
        if (quickScriptRuns.current.delete(event.runId)) notify(event.message);
      }
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);
  useEffect(() => {
    return api.onBootstrapUpdate((update) => {
      bootstrapUpdateRef.current = {
        ...bootstrapUpdateRef.current,
        profiles: update.profiles,
        ...(update.wallpaperData !== undefined ? { wallpaperData: update.wallpaperData } : {}),
      };
      profilesRef.current = update.profiles;
      setProfiles(update.profiles);
      if (update.wallpaperData !== undefined) setWallpaperData(update.wallpaperData || '');
    });
  }, []);
  const terminals = useRef(new Map<string, TerminalHandle>());
  const restoreTerminalFocus = useCallback(() => {
    if (
      !document.hasFocus() ||
      document.activeElement !== document.body ||
      document.querySelector('.modal-backdrop, .modal-loading, .app-menu-dropdown')
    )
      return;
    terminals.current.get(activeIdRef.current)?.focus();
  }, []);
  const transientUiOpen = Boolean(
    appMenu ||
      dialog ||
      settingsOpen ||
      logSettingsOpen ||
      aboutOpen ||
      automationOpen ||
      agentOpen ||
      historyEntries ||
      deleteTarget ||
      closeTarget ||
      credentialTarget ||
      fileDrop ||
      quickCommandDialog ||
      quickGroupOpen,
  );
  useEffect(() => {
    if (transientUiOpen) return;
    const frame = requestAnimationFrame(restoreTerminalFocus);
    window.addEventListener('focus', restoreTerminalFocus);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('focus', restoreTerminalFocus);
    };
  }, [transientUiOpen, restoreTerminalFocus]);
  const reconnectRequests = useRef(new Set<string>());
  const closingSessions = useRef(new Set<string>());
  const activeResize = useRef<(() => void) | undefined>(undefined);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notify = (message: string, duration = 6000) => {
    setToast(message);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), duration);
  };
  const run = (promise: Promise<unknown>) => {
    void promise.catch((e) => notify(errorText(e)));
  };
  const persistSettings = (next: Settings) => {
    settingsRef.current = next;
    setSettings(next);
    const save = settingsSaveQueue.current.catch(() => {}).then(() => api.saveSettings(next));
    settingsSaveQueue.current = save.then(
      () => {},
      () => {},
    );
    return save.then((saved) => {
      if (settingsRef.current === next) {
        settingsRef.current = saved;
        setSettings(saved);
      }
      return saved;
    });
  };
  const applySplitLayout = (next: WorkspaceNode, nextTabs = tabsRef.current) => {
    splitLayoutRef.current = next;
    setSplitLayout(next);
    const persisted = toPersistedLayout(next, nextTabs, profilesRef.current);
    void persistSettings({ ...settingsRef.current, splitLayout: persisted }).catch((error) =>
      notify(errorText(error)),
    );
  };
  const assignSession = (id: string, paneId: string, profileId?: string) => {
    const next = updatePane(splitLayoutRef.current, paneId, (pane) => ({
      ...pane,
      sessionId: id,
      profileId,
    }));
    applySplitLayout(next);
    focusedPaneIdRef.current = paneId;
    setFocusedPaneId(paneId);
    activeIdRef.current = id;
    setActiveId(id);
  };
  useEffect(() => {
    if (!api) {
      setStartupError(t('请通过桌面客户端启动 ShellXu：运行 pnpm dev 或 pnpm start。'));
      setLoading(false);
      return;
    }
    void api
      .bootstrap()
      .then(async (data) => {
        const initialProfiles = bootstrapUpdateRef.current.profiles || data.profiles;
        profilesRef.current = initialProfiles;
        setProfiles(initialProfiles);
        settingsRef.current = data.settings;
        setSystemLanguage(data.systemLanguage);
        setSettings(data.settings);
        setVersion(data.version);
        const initialWallpaper = bootstrapUpdateRef.current.wallpaperData ?? data.wallpaperData;
        if (initialWallpaper !== undefined) setWallpaperData(initialWallpaper || '');
        setMaximized(data.maximized);
        // Keep startup consistent with the original workspace: sessions and
        // split panes are opened explicitly, after the user reaches the welcome screen.
        const startupLayout = runtimeLayout(defaults.splitLayout);
        setSplitLayout(startupLayout);
        splitLayoutRef.current = startupLayout;
        const focusPane = firstPaneId(startupLayout);
        setFocusedPaneId(focusPane);
        focusedPaneIdRef.current = focusPane;
        setActiveId('');
        activeIdRef.current = '';
        tabsRef.current = [];
        setTabs([]);
      })
      .catch((e) => setStartupError(errorText(e)))
      .finally(() => setLoading(false));
    const unsubscribe = api.onEvent(
      (event) => {
        if (event.type === 'state')
          setTabs((current) =>
            current.map((tab) =>
              tab.id === event.session.id
                ? { ...tab, ...event.session, title: tab.title, color: tab.color }
                : tab,
            ),
          );
        else if (event.type === 'data' && !visibleSessionIdsRef.current.has(event.id))
          setUnread((current) =>
            current.has(event.id) ? current : new Set(current).add(event.id),
          );
        else if (event.type === 'notice') notify(event.message);
      },
      { metadataOnly: true },
    );
    return () => {
      unsubscribe();
      clearTimeout(toastTimer.current);
    };
  }, []);
  useEffect(() => {
    document.title = unread.size ? `(${unread.size}) ShellXu` : 'ShellXu';
  }, [unread.size]);
  useEffect(
    () => () => {
      activeResize.current?.();
      clearTimeout(sidebarExpandTimer.current);
    },
    [],
  );
  useEffect(() => {
    const reconnectWithEnter = (event: KeyboardEvent) => {
      if (event.key !== 'Enter') return;
      const current = tabsRef.current.find((tab) => tab.id === activeIdRef.current);
      if (!current || !['disconnected', 'failed'].includes(current.state)) return;
      if (
        (event.target as HTMLElement | null)?.closest?.(
          '.modal, .command-window, .sidebar, .app-menu-bar, .app-header',
        )
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (reconnectRequests.current.has(current.id)) return;
      reconnectRequests.current.add(current.id);
      void api
        .connect(current.id)
        .catch((error) => notify(errorText(error)))
        .then(() => requestAnimationFrame(() => terminals.current.get(current.id)?.focus()))
        .finally(() => reconnectRequests.current.delete(current.id));
    };
    document.addEventListener('keydown', reconnectWithEnter, true);
    return () => document.removeEventListener('keydown', reconnectWithEnter, true);
  }, []);
  const active = tabs.find((t) => t.id === activeId);
  const currentPanes = paneEntries(splitLayout);
  visibleSessionIdsRef.current = new Set(
    currentPanes.map(({ pane }) => pane.sessionId).filter((id): id is string => Boolean(id)),
  );
  const activeLocal = active?.profile.kind === 'local' ? active.profile : undefined;
  const connected = tabs.filter((t) => t.state === 'connected').length;
  const activate = (id: string) => {
    const existing = paneEntries(splitLayoutRef.current).find(({ pane }) => pane.sessionId === id);
    const session = tabsRef.current.find((tab) => tab.id === id);
    const focusId =
      existing?.pane.id || focusedPaneIdRef.current || firstPaneId(splitLayoutRef.current);
    if (session && !existing) assignSession(id, focusId, session.profile.id);
    else {
      focusedPaneIdRef.current = focusId;
      setFocusedPaneId(focusId);
      activeIdRef.current = id;
      setActiveId(id);
    }
    setTerminalMenuOpen(false);
    requestAnimationFrame(() => terminals.current.get(id)?.focus());
    setUnread((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  };
  const activateRef = useRef(activate);
  activateRef.current = activate;
  useEffect(() => {
    const switchTab = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.key !== 'Tab' || tabsRef.current.length < 2)
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const current = tabsRef.current.findIndex((tab) => tab.id === activeIdRef.current);
      const delta = event.shiftKey ? -1 : 1;
      const next = (current + delta + tabsRef.current.length) % tabsRef.current.length;
      activateRef.current(tabsRef.current[next].id);
    };
    document.addEventListener('keydown', switchTab, true);
    return () => document.removeEventListener('keydown', switchTab, true);
  }, []);
  useEffect(() => {
    const cancelTransfer = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'c')
        return;
      const tab = tabsRef.current.find((tab) => tab.id === activeIdRef.current);
      if (tab?.profile.kind !== 'serial' || !tab.transfer) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) void api.cancelFile(tab.id).catch((error) => notify(errorText(error)));
    };
    document.addEventListener('keydown', cancelTransfer, true);
    return () => document.removeEventListener('keydown', cancelTransfer, true);
  }, []);
  const reorderQuickCommand = (sourceId: string, targetId?: string, after = false) => {
    if (!sourceId || sourceId === targetId) return;
    const commands = settingsRef.current.quickCommands;
    const source = commands.find((command) => command.id === sourceId);
    const target = targetId ? commands.find((command) => command.id === targetId) : undefined;
    if (!source || (targetId && !target) || (target && source.group !== target.group)) return;
    const group = commands.filter((command) => command.group === source.group);
    const from = group.findIndex((command) => command.id === sourceId);
    const targetIndex = target
      ? group.findIndex((command) => command.id === target.id)
      : group.length;
    const [moved] = group.splice(from, 1);
    const to = targetIndex > from ? targetIndex - 1 : targetIndex;
    group.splice(to + (target && after ? 1 : 0), 0, moved);
    let index = 0;
    const reordered = commands.map((command) =>
      command.group === source.group ? group[index++] : command,
    );
    run(saveSettingsPatch({ quickCommands: reordered }));
  };
  const open = async (profile: Profile, secret?: string) => {
    const existingNames = new Set(tabsRef.current.map((tab) => displayTabName(tab)));
    let title: string | undefined;
    if (tabsRef.current.some((tab) => tab.profile.id === profile.id)) {
      let sequence = 1;
      do title = `${profile.name} (${sequence++})`;
      while (existingNames.has(title));
    }
    const session = await api.create(profile, title || profile.name);
    const tab: Tab = { ...session, initialSecret: secret, autoConnect: true, title };
    const nextTabs = [...tabsRef.current, tab];
    tabsRef.current = nextTabs;
    setTabs(nextTabs);
    const panes = paneEntries(splitLayoutRef.current);
    const focused = panes.find(({ pane }) => pane.id === focusedPaneIdRef.current)?.pane;
    const target =
      focused && !focused.sessionId
        ? focused.id
        : panes.find(({ pane }) => !pane.sessionId)?.pane.id || focused?.id || panes[0].pane.id;
    assignSession(session.id, target, profile.id);
    setUnread((current) => {
      if (!current.has(session.id)) return current;
      const next = new Set(current);
      next.delete(session.id);
      return next;
    });
  };
  const splitFocusedPane = (direction: 'vertical' | 'horizontal') => {
    const leaves = paneEntries(splitLayoutRef.current);
    if (leaves.length >= 4) return notify(t('最多支持 4 个分屏窗格'));
    const focused = leaves.find(({ pane }) => pane.id === focusedPaneIdRef.current)?.pane;
    if (!focused) return;
    const area = document.querySelector<HTMLElement>('.terminal-area');
    const focusedRect = leaves.find(({ pane }) => pane.id === focused.id)?.rect;
    const available = direction === 'vertical' ? area?.clientWidth : area?.clientHeight;
    const extent = direction === 'vertical' ? focusedRect?.width : focusedRect?.height;
    const minimum = direction === 'vertical' ? 320 : 200;
    if (!available || !extent || (available * extent) / 100 < minimum * 2)
      return notify(t('当前空间不足以分屏；每个窗格至少需要 {0}px', minimum));
    const newPane: WorkspaceNode = { type: 'pane', id: crypto.randomUUID() };
    const splitId = crypto.randomUUID();
    const next = updatePane(splitLayoutRef.current, focused.id, (pane) => ({
      type: 'split',
      id: splitId,
      direction,
      ratio: 0.5,
      first: pane,
      second: newPane,
    }));
    focusedPaneIdRef.current = newPane.id;
    setFocusedPaneId(newPane.id);
    activeIdRef.current = '';
    setActiveId('');
    applySplitLayout(next);
  };
  const restoreSinglePane = () => {
    const panes = paneEntries(splitLayoutRef.current);
    const focused = panes.find(({ pane }) => pane.id === focusedPaneIdRef.current)?.pane;
    const pane =
      (focused?.sessionId ? focused : panes.find(({ pane }) => pane.sessionId)?.pane) || focused;
    const sessionId = pane?.sessionId || '';
    const next: WorkspaceNode = {
      type: 'pane',
      id: crypto.randomUUID(),
      sessionId: sessionId || undefined,
      profileId: tabsRef.current.find((tab) => tab.id === sessionId)?.profile.id,
    };
    focusedPaneIdRef.current = next.id;
    setFocusedPaneId(next.id);
    activeIdRef.current = sessionId;
    setActiveId(sessionId);
    applySplitLayout(next);
  };
  const removePane = (paneId: string): void => {
    if (paneEntries(splitLayoutRef.current).length <= 1) return notify(t('至少保留一个终端窗格'));
    const next = removePaneNode(splitLayoutRef.current, paneId);
    if (!next) return;
    const nextPane = paneEntries(next)[0].pane;
    focusedPaneIdRef.current = nextPane.id;
    setFocusedPaneId(nextPane.id);
    activeIdRef.current = nextPane.sessionId || '';
    setActiveId(nextPane.sessionId || '');
    applySplitLayout(next);
  };
  const setPaneSession = (paneId: string, sessionId: string) => {
    const session = tabsRef.current.find((tab) => tab.id === sessionId);
    if (!session) return;
    const existing = paneEntries(splitLayoutRef.current).find(
      ({ pane }) => pane.sessionId === sessionId,
    );
    if (existing) {
      focusedPaneIdRef.current = existing.pane.id;
      setFocusedPaneId(existing.pane.id);
      activeIdRef.current = sessionId;
      setActiveId(sessionId);
      requestAnimationFrame(() => terminals.current.get(sessionId)?.focus());
      return;
    }
    assignSession(sessionId, paneId, session.profile.id);
  };
  const beginTabDrag = (sessionId: string, event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || event.ctrlKey || event.altKey || event.shiftKey) return;
    tabDragCleanup.current?.();
    const target = event.currentTarget;
    const pointerId = event.pointerId;
    const startX = event.clientX,
      startY = event.clientY;
    let dragging = false;
    const locate = (x: number, y: number): TabDragView => {
      const bar = document.querySelector('.tab-bar')?.getBoundingClientRect();
      const area = document.querySelector('.terminal-area')?.getBoundingClientRect();
      if (!bar || !area) return { sessionId };
      const atRightEdge = x >= bar.right - 48 && x <= bar.right && y >= bar.top && y < area.top;
      if (y >= bar.top - 12 && y <= bar.bottom + 10 && !atRightEdge) {
        const elements = [...document.querySelectorAll<HTMLElement>('.tabs .tab')];
        const over =
          elements.find((element) => {
            const rect = element.getBoundingClientRect();
            return x >= rect.left && x <= rect.right;
          }) ||
          (x < (elements[0]?.getBoundingClientRect().left ?? 0) ? elements[0] : elements.at(-1));
        if (!over || x < bar.left || x > bar.right) return { sessionId };
        const rect = over.getBoundingClientRect();
        return {
          sessionId,
          overTabId: over.dataset.sessionId,
          after: x > rect.left + rect.width / 2,
        };
      }
      if (!atRightEdge && (x < area.left || x > area.right || y < area.top || y > area.bottom))
        return { sessionId };
      const px = ((x - area.left) / area.width) * 100;
      const py = Math.max(0, ((y - area.top) / area.height) * 100);
      const entry = paneEntries(splitLayoutRef.current).find(
        ({ rect }) =>
          px >= rect.left &&
          px <= rect.left + rect.width &&
          py >= rect.top &&
          py <= rect.top + rect.height,
      );
      return { sessionId, paneId: entry?.pane.id };
    };
    const show = (next: TabDragView) => {
      setTabDrag((current) =>
        current?.sessionId === next.sessionId &&
        current.overTabId === next.overTabId &&
        current.after === next.after &&
        current.paneId === next.paneId
          ? current
          : next,
      );
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('blur', cancel);
      if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
      setTabDrag(undefined);
      tabDragCleanup.current = undefined;
    };
    const cancel = () => {
      if (dragging) {
        lastDraggedTab.current = sessionId;
        suppressTabClickUntil.current = Date.now() + 350;
      }
      cleanup();
    };
    const keydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      if (!dragging && Math.hypot(e.clientX - startX, e.clientY - startY) < 6) return;
      dragging = true;
      e.preventDefault();
      show(locate(e.clientX, e.clientY));
      // Keep long tab strips usable when dragging towards either edge.
      const strip = document.querySelector<HTMLElement>('.tabs');
      const rect = strip?.getBoundingClientRect();
      if (strip && rect && e.clientY < rect.bottom + 10) {
        if (e.clientX < rect.left + 28) strip.scrollLeft -= 35;
        else if (e.clientX > rect.right - 28) strip.scrollLeft += 35;
      }
    };
    const finish = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      if (!dragging) {
        cleanup();
        return;
      }
      const drop = locate(e.clientX, e.clientY);
      lastDraggedTab.current = sessionId;
      suppressTabClickUntil.current = Date.now() + 350;
      cleanup();
      if (drop.overTabId && drop.overTabId !== sessionId) {
        const next = [...tabsRef.current];
        const from = next.findIndex((tab) => tab.id === sessionId);
        if (from < 0) return;
        const [tab] = next.splice(from, 1);
        const index = next.findIndex((item) => item.id === drop.overTabId);
        if (index < 0) return;
        next.splice(index + (drop.after ? 1 : 0), 0, tab);
        tabsRef.current = next;
        setTabs(next);
      } else if (drop.paneId) {
        const plan = dockSessionRight(
          splitLayoutRef.current,
          drop.paneId,
          sessionId,
          tabsRef.current.map((tab) => tab.id),
        );
        if (!plan)
          return notify(
            tabsRef.current.length < 2
              ? t('至少打开两个标签才能分屏')
              : t('当前无法在此处分屏，最多支持 4 个窗格'),
          );
        const area = document.querySelector<HTMLElement>('.terminal-area');
        const entry = paneEntries(plan.layout).find(({ pane }) => pane.id === plan.paneId)!;
        if (
          !area ||
          (area.clientWidth * entry.rect.width) / 100 < 320 ||
          (area.clientHeight * entry.rect.height) / 100 < 200
        )
          return notify(t('当前空间不足以分屏；每个窗格至少需要 320 × 200px'));
        focusedPaneIdRef.current = plan.paneId;
        setFocusedPaneId(plan.paneId);
        activeIdRef.current = sessionId;
        setActiveId(sessionId);
        applySplitLayout(plan.layout);
        requestAnimationFrame(() => terminals.current.get(sessionId)?.focus());
      }
    };
    tabDragCleanup.current = cleanup;
    target.setPointerCapture(pointerId);
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', keydown, true);
    window.addEventListener('blur', cancel);
  };
  const dragSplit = (
    splitId: string,
    direction: 'vertical' | 'horizontal',
    rect: PaneRect,
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    activeResize.current?.();
    const target = event.currentTarget;
    const pointerId = event.pointerId;
    const start = direction === 'vertical' ? event.clientX : event.clientY;
    const oldRatio = findSplitRatio(splitLayoutRef.current, splitId) ?? 0.5;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', finish);
      target.removeEventListener('pointercancel', finish);
      target.removeEventListener('lostpointercapture', finish);
      if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
      activeResize.current = undefined;
      applySplitLayout(splitLayoutRef.current);
    };
    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      if ((pointer.buttons & 1) === 0) return finish();
      const position = direction === 'vertical' ? pointer.clientX : pointer.clientY;
      const area = target.parentElement as HTMLElement | null;
      const viewport =
        direction === 'vertical'
          ? ((area?.clientWidth || 0) * rect.width) / 100
          : ((area?.clientHeight || 0) * rect.height) / 100;
      if (!viewport) return;
      const minimumRatio = Math.min(0.5, (direction === 'vertical' ? 320 : 200) / viewport);
      const ratio = Math.min(
        1 - minimumRatio,
        Math.max(minimumRatio, oldRatio + (position - start) / viewport),
      );
      const next = updateSplit(splitLayoutRef.current, splitId, (split) => ({ ...split, ratio }));
      splitLayoutRef.current = next;
      setSplitLayout(next);
    };
    void rect;
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', finish);
    target.addEventListener('pointercancel', finish);
    target.addEventListener('lostpointercapture', finish);
    target.setPointerCapture(pointerId);
    activeResize.current = finish;
  };
  const openSaved = (profile: Profile) => {
    setMenuId('');
    run(open(profile));
  };
  const displayTabName = (tab: Tab) => tab.title || tab.profile.name;
  const localExplorerPath = (tab: Tab) => {
    if (tab.profile.kind !== 'local') return '';
    const cwd = tab.currentCwd || tab.profile.cwd;
    if (tab.profile.shell !== 'wsl' || !cwd.startsWith('/')) return cwd;
    return `\\\\wsl$\\${tab.profile.distribution}${cwd.replaceAll('/', '\\')}`;
  };
  const beginTabEdit = (tab: Tab, x: number, y: number) => {
    setTabEditor({
      id: tab.id,
      x: Math.max(8, Math.min(x, window.innerWidth - 286)),
      y: Math.max(8, Math.min(y, window.innerHeight - 210)),
    });
    setTabNameDraft(displayTabName(tab));
    setTabColorDraft(tab.color || '');
  };
  const finishTabEdit = (save = true) => {
    if (save && tabEditor) {
      const title = tabNameDraft.trim().slice(0, 100);
      const editedTab = tabsRef.current.find((item) => item.id === tabEditor.id);
      if (title && editedTab) {
        setTabs((current) =>
          current.map((item) =>
            item.id === tabEditor.id ? { ...item, title, color: tabColorDraft || undefined } : item,
          ),
        );
        if (title !== displayTabName(editedTab)) run(api.renameLogLabel(editedTab.id, title));
      }
    }
    setTabEditor(undefined);
    setTabNameDraft('');
    setTabColorDraft('');
  };
  const submit = async (
    profile: Profile,
    secret: string | undefined,
    save: boolean,
    connect: boolean,
  ) => {
    if (save) {
      const saved = await api.saveProfile(profile, secret);
      profilesRef.current = saved;
      setProfiles(saved);
    }
    if (profile.kind === 'local' && profile.cwd) {
      const recentLocalDirectories = [
        profile.cwd,
        ...settingsRef.current.recentLocalDirectories.filter((item) => item !== profile.cwd),
      ].slice(0, 20);
      await saveSettingsPatch({ recentLocalDirectories });
    }
    if (connect) await open(profile, secret);
  };
  const close = async (id: string) => {
    if (closingSessions.current.has(id)) return;
    closingSessions.current.add(id);
    const oldLayout = splitLayoutRef.current;
    const oldActiveId = activeIdRef.current;
    const oldTabs = tabsRef.current;
    const closedTabIndex = oldTabs.findIndex((tab) => tab.id === id);
    const remaining = oldTabs.filter((tab) => tab.id !== id);
    delete commandHistory.current[id];
    delete commandHistoryIndex.current[id];
    delete commandHistoryDraft.current[id];
    // Tabs can outnumber panes (the normal, unsplit workspace has one pane for many tabs).
    // In that case spatial pane order cannot tell us which tab was next to the closed tab.
    // Prefer the tab immediately to its left, falling back to the right only at the first tab.
    const tabNeighborId =
      closedTabIndex < 0
        ? undefined
        : oldTabs[closedTabIndex - 1]?.id || oldTabs[closedTabIndex + 1]?.id;
    const orderedRemaining = tabNeighborId
      ? [tabNeighborId, ...remaining.filter((tab) => tab.id !== tabNeighborId).map((tab) => tab.id)]
      : remaining.map((tab) => tab.id);
    tabsRef.current = remaining;
    setTabs(remaining);
    const nextLayout = remaining.length
      ? closeSessionPane(splitLayoutRef.current, id, orderedRemaining)
      : (runtimeLayout(defaults.splitLayout) as WorkspaceNode);
    const nextPanes = paneEntries(nextLayout);
    const previousActive = remaining.find((tab) => tab.id === oldActiveId);
    const visibleActive = nextPanes.find(({ pane }) => pane.sessionId === previousActive?.id);
    const adjacentId =
      tabNeighborId ||
      adjacentSessionId(
        oldLayout,
        id,
        remaining.map((tab) => tab.id),
      );
    const adjacent = nextPanes.find(({ pane }) => pane.sessionId === adjacentId);
    const nextVisible = visibleActive || adjacent || nextPanes.find(({ pane }) => pane.sessionId);
    const nextActiveId = previousActive?.id || nextVisible?.pane.sessionId || '';
    const focusedStillExists = nextPanes.find(({ pane }) => pane.id === focusedPaneIdRef.current);
    const closingFocusedSession =
      oldActiveId === id ||
      paneEntries(oldLayout).find(({ pane }) => pane.id === focusedPaneIdRef.current)?.pane
        .sessionId === id;
    const nextFocused =
      closingFocusedSession || !focusedStillExists
        ? adjacent || visibleActive || nextVisible
        : focusedStillExists;
    focusedPaneIdRef.current = nextFocused?.pane.id || firstPaneId(nextLayout);
    setFocusedPaneId(focusedPaneIdRef.current);
    const finalActiveId = closingFocusedSession
      ? nextFocused?.pane.sessionId || nextActiveId
      : nextActiveId;
    activeIdRef.current = finalActiveId;
    setActiveId(finalActiveId);
    applySplitLayout(nextLayout, remaining);
    setUnread((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
    // Update the visible workspace first. Late terminal input/resize events during teardown
    // then cannot keep the just-closed session selected or obscure the adjacent pane.
    try {
      await api.close(id);
    } catch (error) {
      const message = errorText(error);
      if (!/会话不存在/.test(message)) notify(message);
    } finally {
      closingSessions.current.delete(id);
    }
  };
  const copy = async (profile: Profile) => {
    const duplicate = {
      ...profile,
      id: crypto.randomUUID(),
      name: (profile.name + t(' 副本')).slice(0, 100),
      ...(profile.kind === 'ssh' ? { remember: false } : {}),
    };
    const saved = await api.saveProfile(duplicate);
    profilesRef.current = saved;
    setProfiles(saved);
    setMenuId('');
    notify(t('已复制连接配置，未复制凭据'));
  };
  const filtered = profiles.filter((p) =>
    `${p.name} ${p.group} ${
      p.kind === 'ssh' ? p.host : p.kind === 'serial' ? p.path : `${p.shell} ${p.cwd}`
    }`
      .toLowerCase()
      .includes(filter.toLowerCase()),
  );
  const groups = [...new Set(filtered.map((p) => p.group || '默认分组'))].sort((a, b) =>
    a.localeCompare(b, 'zh-CN'),
  );
  const dragSidebar = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    activeResize.current?.();
    const target = event.currentTarget;
    const pointerId = event.pointerId;
    const start = event.clientX;
    const width = settings.sidebarWidth;
    let nextWidth = width;
    let finished = false;
    const pointerUp = (e: PointerEvent) => {
      finish();
      const sidebar = target.closest('.sidebar');
      if (!sidebarPinned && !sidebar?.contains(document.elementFromPoint(e.clientX, e.clientY)))
        setSidebarHovered(false);
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      if ((e.buttons & 1) === 0) {
        finish();
        return;
      }
      nextWidth = Math.round(Math.min(420, Math.max(210, width + e.clientX - start)));
      setSettings((current) => {
        const next = { ...current, sidebarWidth: nextWidth };
        settingsRef.current = next;
        return next;
      });
    };
    const cleanup = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', pointerUp);
      target.removeEventListener('pointercancel', finish);
      target.removeEventListener('lostpointercapture', finish);
      window.removeEventListener('blur', finish);
      if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      activeResize.current = undefined;
      run(persistSettings({ ...settingsRef.current, sidebarWidth: nextWidth }));
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', pointerUp);
    target.addEventListener('pointercancel', finish);
    target.addEventListener('lostpointercapture', finish);
    window.addEventListener('blur', finish);
    target.setPointerCapture(pointerId);
    activeResize.current = finish;
  };
  const dragCommandWindow = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    activeResize.current?.();
    const target = event.currentTarget;
    const pointerId = event.pointerId;
    const start = event.clientY;
    const height = settings.commandWindowHeight;
    let nextHeight = height;
    let finished = false;
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      if ((e.buttons & 1) === 0) {
        finish();
        return;
      }
      nextHeight = Math.round(Math.min(480, Math.max(36, height + start - e.clientY)));
      setSettings((current) => {
        const next = { ...current, commandWindowHeight: nextHeight };
        settingsRef.current = next;
        return next;
      });
    };
    const cleanup = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', finish);
      target.removeEventListener('pointercancel', finish);
      target.removeEventListener('lostpointercapture', finish);
      window.removeEventListener('blur', finish);
      if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      activeResize.current = undefined;
      run(persistSettings({ ...settingsRef.current, commandWindowHeight: nextHeight }));
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', finish);
    target.addEventListener('pointercancel', finish);
    target.addEventListener('lostpointercapture', finish);
    window.addEventListener('blur', finish);
    target.setPointerCapture(pointerId);
    activeResize.current = finish;
  };
  const saveSettingsPatch = async (patch: Partial<Settings>) => {
    return persistSettings({ ...settingsRef.current, ...patch });
  };
  const rememberCommand = (sessionId: string, command: string) => {
    if (!command.trim()) return;
    const history = (commandHistory.current[sessionId] ||= []);
    if (history.at(-1) !== command) history.push(command);
    if (history.length > 200) history.splice(0, history.length - 200);
    commandHistoryIndex.current[sessionId] = history.length;
    commandHistoryDraft.current[sessionId] = '';
    refreshCommandHistory((version) => version + 1);
  };
  const navigateCommandHistory = (
    sessionId: string,
    direction: 'up' | 'down',
    draft: string,
  ): string | undefined => {
    const history = commandHistory.current[sessionId] || [];
    if (!history.length) return undefined;
    let index = commandHistoryIndex.current[sessionId] ?? history.length;
    if (direction === 'up') {
      if (index === history.length) commandHistoryDraft.current[sessionId] = draft;
      index = Math.max(0, index - 1);
    } else if (index < history.length - 1) index++;
    else index = history.length;
    commandHistoryIndex.current[sessionId] = index;
    return index === history.length ? commandHistoryDraft.current[sessionId] || '' : history[index];
  };
  const runQuickButton = async (button: QuickCommand) => {
    if (button.action !== 'script') return sendCommand(button.command, button.sendEnter);
    const target = active;
    if (target?.state !== 'connected') {
      notify(t('请先连接当前会话'));
      return;
    }
    const existing = automationRuns.find((item) => item.sessionId === target.id);
    if (existing) {
      setAutomationFocusRunId(existing.runId);
      setAutomationOpen(true);
      return;
    }
    const runId = await api.automationRunScript(
      button.script.name,
      button.script.language,
      target.id,
      settings.automationCommandIntervalMs,
    );
    quickScriptRuns.current.add(runId);
  };
  const sendCommand = async (
    command: string,
    sendEnter = true,
    clearDraft = false,
    focusTerminal = true,
  ) => {
    if (!active || active.state !== 'connected') {
      notify(t('请先连接当前会话'));
      return;
    }
    if (!command && !sendEnter) return;
    await writeTerminalCommand(active, command, sendEnter, api.togglePause, api.write);
    if (sendEnter) rememberCommand(active.id, command);
    // Scrolling up only moves xterm's viewport; it does not pause transport output.
    // Sending from the command window should resume live-follow even in that case.
    terminals.current.get(active.id)?.resumeFollowing();
    if (clearDraft)
      setCommandDrafts((current) => ({
        ...current,
        [active.id]: '',
      }));
    if (focusTerminal) terminals.current.get(active.id)?.focus();
  };
  const scheduleSidebarExpand = () => {
    clearTimeout(sidebarExpandTimer.current);
    sidebarExpandTimer.current = setTimeout(() => setSidebarHovered(true), 500);
  };
  const cancelSidebarExpand = () => {
    clearTimeout(sidebarExpandTimer.current);
    sidebarExpandTimer.current = undefined;
  };
  const openHistory = () => {
    run(api.historyList().then(setHistoryEntries));
  };
  const useHistory = async (entry: CommandHistoryEntry, execute: boolean) => {
    if (!active || active.profile.kind !== 'local' || active.state !== 'connected') return;
    await api.write(active.id, entry.command + (execute ? '\r' : ''));
    setHistoryEntries(undefined);
    terminals.current.get(active.id)?.focus();
  };
  const releaseMenuFocus = (event: React.MouseEvent<HTMLElement>) => {
    const button = (event.target as HTMLElement).closest('button');
    if (button) {
      button.blur();
      requestAnimationFrame(restoreTerminalFocus);
    }
  };
  if (loading)
    return (
      <div className="startup">
        <LoaderCircle size={28} className="spin" />
        <p>{t('正在打开 ShellXu…')}</p>
      </div>
    );
  if (startupError)
    return (
      <div className="startup">
        <TerminalIcon size={36} />
        <h2>{t('ShellXu 无法启动')}</h2>
        <p role="alert">{startupError}</p>
      </div>
    );
  const windowControls = () => (
    <div className="window-controls" aria-label={t('窗口控制')}>
      <button
        aria-label={t('最小化')}
        title={t('最小化')}
        onClick={() => run(api.minimizeWindow())}
      >
        <Minus size={16} />
      </button>
      <button
        aria-label={maximized ? t('还原窗口') : t('最大化')}
        title={maximized ? t('还原窗口') : t('最大化')}
        onClick={() =>
          void api
            .toggleMaximizeWindow()
            .then(setMaximized)
            .catch((error) => notify(errorText(error)))
        }
      >
        <Square size={13} />
      </button>
      <button
        className="window-close"
        aria-label={t('关闭窗口')}
        title={t('关闭')}
        onClick={() => run(api.closeWindow())}
      >
        <X size={17} />
      </button>
    </div>
  );
  return (
    <div
      className={`app-shell theme-${appearance.base}${appearance.light ? ' is-light-theme' : ''}${wallpaperData ? ' has-wallpaper' : ''}`}
      data-theme-id={settings.terminalTheme}
      style={appearance.variables as CSSProperties}
      onClick={() => {
        if (menuId) setMenuId('');
        if (terminalMenuOpen) setTerminalMenuOpen(false);
        if (appMenu) setAppMenu('');
        if (quickCommandMenu) setQuickCommandMenu(undefined);
      }}
    >
      {wallpaperData && (
        <div
          className="app-wallpaper"
          aria-hidden="true"
          style={{
            backgroundImage: `url("${wallpaperData}")`,
            opacity: settings.wallpaperOpacity / 100,
          }}
        />
      )}
      {settings.menuBarVisible && (
        <nav
          className="app-menu-bar"
          aria-label={t('应用菜单')}
          onClickCapture={releaseMenuFocus}
          onClick={(event) => {
            event.stopPropagation();
            if (!(event.target as HTMLElement).closest('.app-menu-item')) setAppMenu('');
          }}
        >
          <div className="app-menu-item">
            <button
              className={appMenu === 'session' ? 'active' : ''}
              onClick={() => setAppMenu(appMenu === 'session' ? '' : 'session')}
            >
              {t('会话')}{' '}
            </button>
            {appMenu === 'session' && (
              <div className="app-menu-dropdown">
                <button
                  onClick={() => {
                    setAppMenu('');
                    setDialog({ mode: 'new' });
                  }}
                >
                  {t('新建连接')} <kbd>Ctrl+N</kbd>
                </button>
                <span className="menu-separator" />
                <button
                  onClick={() => {
                    setAppMenu('');
                    run(api.exportConfig().then((saved) => saved && notify(t('配置已导出'), 1000)));
                  }}
                >
                  <span className="menu-item-label">
                    <FileDown size={14} /> {t('导出配置')}{' '}
                  </span>
                </button>
                <button
                  onClick={() => {
                    setAppMenu('');
                    run(
                      api.importConfig().then(async (result) => {
                        if (!result) return;
                        profilesRef.current = result.profiles;
                        setProfiles(result.profiles);
                        await persistSettings(result.settings);
                        notify(t('配置已导入；密码和私钥口令需重新输入'));
                      }),
                    );
                  }}
                >
                  <span className="menu-item-label">
                    <FileUp size={14} /> {t('导入配置')}{' '}
                  </span>
                </button>
                <span className="menu-separator" />
                <button
                  disabled={!active}
                  onClick={() => {
                    if (!active) return;
                    setAppMenu('');
                    run(
                      active.state === 'connected' || active.state === 'connecting'
                        ? api.disconnect(active.id)
                        : api.connect(active.id),
                    );
                  }}
                >
                  {active?.state === 'connected' || active?.state === 'connecting'
                    ? t('断开当前会话')
                    : t('重新连接当前会话')}
                </button>
              </div>
            )}
          </div>
          <div className="app-menu-item">
            <button
              className={appMenu === 'edit' ? 'active' : ''}
              onClick={() => setAppMenu(appMenu === 'edit' ? '' : 'edit')}
            >
              {t('编辑')}{' '}
            </button>
            {appMenu === 'edit' && (
              <div className="app-menu-dropdown">
                <button
                  disabled={!active}
                  onClick={() => {
                    if (active) terminals.current.get(active.id)?.selectAll();
                    setAppMenu('');
                  }}
                >
                  {t('全选')} <kbd>Ctrl+A</kbd>
                </button>
                <button
                  disabled={!active}
                  onClick={() => {
                    if (!active) return;
                    const terminal = terminals.current.get(active.id);
                    if (terminal && !terminal.copySelection())
                      notify(t('请先在终端中选择要复制的内容'));
                    setAppMenu('');
                  }}
                >
                  {t('复制')} <kbd>Ctrl+Shift+C</kbd>
                </button>
                <label className="edit-menu-option" onClick={(event) => event.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={settings.copyOnSelect}
                    onChange={(event) =>
                      void persistSettings({ ...settings, copyOnSelect: event.target.checked })
                    }
                  />
                  <span>{t('选中即复制')}</span>
                </label>
                <span className="menu-separator" />
                <button
                  disabled={!active}
                  onClick={() => {
                    if (active) terminals.current.get(active.id)?.paste();
                    setAppMenu('');
                  }}
                >
                  {t('粘贴')} <kbd>Ctrl+Shift+V</kbd>
                </button>
                <button
                  disabled={!active}
                  onClick={() => {
                    if (active) terminals.current.get(active.id)?.search();
                    setAppMenu('');
                  }}
                >
                  {t('查找')} <kbd>Ctrl+Shift+F</kbd>
                </button>
                <span className="menu-separator" />
                <button
                  disabled={!active}
                  onClick={() => {
                    if (active) terminals.current.get(active.id)?.clear();
                    setAppMenu('');
                    if (active) notify(t('已清除“{0}”的终端缓冲区', displayTabName(active)));
                  }}
                >
                  {t('清除当前终端缓冲区')}{' '}
                </button>
                <button
                  disabled={!tabs.length}
                  onClick={() => {
                    terminals.current.forEach((terminal) => terminal.clear());
                    setAppMenu('');
                    notify(t('已清除 {0} 个终端的缓冲区', tabs.length));
                  }}
                >
                  {t('清除全部终端缓冲区')}{' '}
                </button>
              </div>
            )}
          </div>
          <div className="app-menu-item">
            <button
              className={appMenu === 'view' ? 'active' : ''}
              onClick={() => setAppMenu(appMenu === 'view' ? '' : 'view')}
            >
              {t('视图')}{' '}
            </button>
            {appMenu === 'view' && (
              <div className="app-menu-dropdown">
                <button
                  disabled={!active || currentPanes.length >= 4}
                  onClick={() => {
                    splitFocusedPane('vertical');
                    setAppMenu('');
                  }}
                >
                  <span className="menu-check">
                    <Columns2 size={14} />
                  </span>
                  <span className="menu-label">{t('左右分屏')}</span>
                </button>
                <button
                  disabled={!active || currentPanes.length >= 4}
                  onClick={() => {
                    splitFocusedPane('horizontal');
                    setAppMenu('');
                  }}
                >
                  <span className="menu-check">
                    <Rows2 size={14} />
                  </span>
                  <span className="menu-label">{t('上下分屏')}</span>
                </button>
                <button
                  disabled={currentPanes.length <= 1}
                  onClick={() => {
                    restoreSinglePane();
                    setAppMenu('');
                  }}
                >
                  <span className="menu-check" />
                  <span className="menu-label">{t('恢复单窗格')}</span>
                </button>
                <span className="menu-separator" />
                <button
                  onClick={() => {
                    run(
                      saveSettingsPatch({ commandWindowVisible: !settings.commandWindowVisible }),
                    );
                    setAppMenu('');
                  }}
                >
                  <span className="menu-check">
                    {settings.commandWindowVisible && <Check size={14} />}
                  </span>
                  <span className="menu-label">{t('显示命令窗口')}</span>
                </button>
                <button
                  onClick={() => {
                    run(
                      saveSettingsPatch({ quickCommandsVisible: !settings.quickCommandsVisible }),
                    );
                    setAppMenu('');
                  }}
                >
                  <span className="menu-check">
                    {settings.quickCommandsVisible && <Check size={14} />}
                  </span>
                  <span className="menu-label">{t('显示快捷命令栏')}</span>
                </button>
                <span className="menu-separator" />
                <button
                  onClick={() => {
                    setSettingsOpen(true);
                    setAppMenu('');
                  }}
                >
                  {t('偏好设置')}{' '}
                </button>
              </div>
            )}
          </div>
          <div className="app-menu-item">
            <button
              className={appMenu === 'tools' ? 'active' : ''}
              onClick={() => setAppMenu(appMenu === 'tools' ? '' : 'tools')}
            >
              {t('工具')}{' '}
            </button>
            {appMenu === 'tools' && (
              <div className="app-menu-dropdown">
                <button
                  onClick={() => {
                    setAppMenu('');
                    setAutomationOpen(true);
                  }}
                >
                  {t('自动化脚本')}{' '}
                </button>
                <button
                  onClick={() => {
                    setAppMenu('');
                    setAgentOpen(true);
                  }}
                >
                  {t('智能体控制')}{' '}
                </button>
                <button
                  onClick={() => {
                    setAppMenu('');
                    setLogSettingsOpen(true);
                  }}
                >
                  {t('日志')}{' '}
                </button>
              </div>
            )}
          </div>
          <div className="app-menu-item">
            <button
              onClick={() => {
                setAppMenu('');
                setAboutOpen(true);
              }}
            >
              {t('关于')}{' '}
            </button>
          </div>
          {windowControls()}
        </nav>
      )}
      <header className="app-header" onClickCapture={releaseMenuFocus}>
        <div className="header-actions">
          <button
            className="button secondary compact"
            aria-label={settings.menuBarVisible ? t('隐藏菜单栏') : t('显示菜单栏')}
            title={settings.menuBarVisible ? t('隐藏菜单栏') : t('显示菜单栏')}
            onClick={() => {
              setAppMenu('');
              run(saveSettingsPatch({ menuBarVisible: !settings.menuBarVisible }));
            }}
          >
            <Menu size={15} />
            {settings.menuBarVisible ? t('隐藏菜单') : t('显示菜单')}
          </button>
          <button
            className="button primary compact new-connection-button"
            onClick={() => setDialog({ mode: 'new' })}
          >
            <Plus size={16} />
            {t('新建连接')}{' '}
          </button>
          <button
            className="button secondary compact"
            disabled={!active}
            onClick={() => {
              if (!active) return;
              run(
                ['connecting', 'connected'].includes(active.state)
                  ? api.disconnect(active.id)
                  : api.connect(active.id),
              );
            }}
          >
            {active && ['connecting', 'connected'].includes(active.state) ? (
              <Power size={15} />
            ) : (
              <RotateCw size={15} />
            )}
            {active && ['connecting', 'connected'].includes(active.state)
              ? t('断开连接')
              : t('重新连接')}
          </button>
        </div>
        {!settings.menuBarVisible && windowControls()}
      </header>
      <main className="workspace">
        <aside
          className={'sidebar' + (sidebarHovered ? '' : ' auto-collapsed')}
          style={{ width: sidebarHovered ? settings.sidebarWidth : 32 }}
          onMouseLeave={() => {
            cancelSidebarExpand();
            if (!sidebarPinned && !activeResize.current) setSidebarHovered(false);
          }}
        >
          <button
            className="sidebar-collapsed-label"
            aria-label={t('展开会话管理')}
            title={t('停留约 0.5 秒以展开会话管理')}
            onMouseEnter={scheduleSidebarExpand}
            onMouseLeave={cancelSidebarExpand}
            onClick={() => {
              cancelSidebarExpand();
              setSidebarHovered(true);
            }}
          >
            {t('会话管理')}
          </button>
          <div className="sidebar-heading">
            <span>{t('会话管理')}</span>
            <span className="count-badge">{profiles.length}</span>
            <div className="sidebar-heading-actions">
              <button
                className="icon-button"
                title={t('新建连接')}
                onClick={() => setDialog({ mode: 'new' })}
              >
                <Plus size={17} />
              </button>
              <button
                className={'icon-button sidebar-pin-button' + (sidebarPinned ? ' pinned' : '')}
                title={sidebarPinned ? t('取消固定会话管理') : t('固定会话管理')}
                aria-label={sidebarPinned ? t('取消固定会话管理') : t('固定会话管理')}
                aria-pressed={sidebarPinned}
                onClick={() => {
                  setSidebarPinned((pinned) => !pinned);
                  setSidebarHovered(true);
                }}
              >
                <Pin size={16} />
              </button>
            </div>
          </div>
          <div className="sidebar-search">
            <Search size={15} />
            <input
              aria-label={t('搜索会话')}
              placeholder={t('搜索名称或地址…')}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <span>⌕</span>
          </div>
          <div className="session-list">
            {!profiles.length && (
              <div className="sidebar-empty">
                <Folder size={28} strokeWidth={1.3} />
                <p>{t('还没有保存的会话')}</p>
                <button onClick={() => setDialog({ mode: 'new' })}>
                  {t('创建第一个连接')} <Plus size={13} />
                </button>
              </div>
            )}
            {!!profiles.length && !filtered.length && (
              <p className="no-results">{t('没有匹配的会话')}</p>
            )}
            {groups.map((group) => (
              <div className="session-group" key={group}>
                <button
                  className="group-heading"
                  onClick={() =>
                    setCollapsed((previous) => {
                      const next = new Set(previous);
                      if (next.has(group)) next.delete(group);
                      else next.add(group);
                      return next;
                    })
                  }
                >
                  {collapsed.has(group) ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <Folder size={14} />
                  <span>{group === '默认分组' ? t('默认分组') : group}</span>
                  <small>{filtered.filter((p) => (p.group || '默认分组') === group).length}</small>
                </button>
                {!collapsed.has(group) &&
                  filtered
                    .filter((p) => (p.group || '默认分组') === group)
                    .map((profile) => (
                      <div
                        key={profile.id}
                        className={
                          'session-item' + (active?.profile.id === profile.id ? ' selected' : '')
                        }
                      >
                        <button
                          className="session-open"
                          onDoubleClick={() => openSaved(profile)}
                          onClick={() => setMenuId('')}
                          title={t('双击连接')}
                        >
                          <span className={'protocol-icon ' + profile.kind}>
                            {profile.kind === 'ssh' ? (
                              <Server size={17} />
                            ) : profile.kind === 'serial' ? (
                              <Cable size={17} />
                            ) : (
                              <TerminalIcon size={17} />
                            )}
                          </span>
                          <span className="session-label">
                            <strong>{profile.name}</strong>
                            <small>
                              {profile.kind === 'ssh'
                                ? `${profile.username}@${profile.host}`
                                : profile.kind === 'serial'
                                  ? `${profile.path} · ${profile.baudRate}`
                                  : `${profile.shell}${profile.cwd ? ` · ${profile.cwd}` : ''}`}
                            </small>
                          </span>
                          {tabs.some(
                            (t) => t.profile.id === profile.id && t.state === 'connected',
                          ) && <i className="status-dot connected" />}
                        </button>
                        <button
                          className="session-menu-toggle"
                          aria-label={t('操作 {0}', profile.name)}
                          onClick={(e) => {
                            e.stopPropagation();
                            setMenuId(menuId === profile.id ? '' : profile.id);
                          }}
                        >
                          <MoreHorizontal size={17} />
                        </button>
                        {menuId === profile.id && (
                          <div className="context-menu" onClick={(e) => e.stopPropagation()}>
                            <button onClick={() => openSaved(profile)}>
                              <Plug size={15} />
                              {t('连接')}{' '}
                            </button>
                            <button
                              onClick={() => {
                                setDialog({ mode: 'edit', profile });
                                setMenuId('');
                              }}
                            >
                              <Pencil size={15} />
                              {t('编辑')}{' '}
                            </button>
                            <button onClick={() => run(copy(profile))}>
                              <Copy size={15} />
                              {t('复制配置')}{' '}
                            </button>
                            <button
                              className="danger-text"
                              onClick={() => {
                                setDeleteTarget(profile);
                                setMenuId('');
                              }}
                            >
                              <Trash2 size={15} />
                              {t('删除')}{' '}
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
              </div>
            ))}
          </div>
          <div className="sidebar-footer">
            <button
              aria-label={t('偏好设置')}
              title={t('偏好设置')}
              onClick={() => setSettingsOpen(true)}
            >
              <SettingsIcon size={17} />
              <span>{t('偏好设置')}</span>
            </button>
          </div>
          <div className="sidebar-resizer" onPointerDown={dragSidebar} />
        </aside>
        <section className="main-panel">
          <nav className="tab-bar" aria-label={t('终端标签页')}>
            <div className="tabs">
              {tabs.length === 0 ? (
                <span className="welcome-tab">
                  <TerminalIcon size={15} />
                  {t('工作台')}{' '}
                </span>
              ) : (
                tabs.map((tab) => (
                  <div
                    data-session-id={tab.id}
                    className={
                      'tab ' +
                      (tabDrag?.sessionId === tab.id ? 'dragging ' : '') +
                      (tabDrag?.overTabId === tab.id && tabDrag.sessionId !== tab.id
                        ? tabDrag.after
                          ? 'drop-after '
                          : 'drop-before '
                        : '') +
                      (tab.id === activeId ? 'active ' : '') +
                      (unread.has(tab.id) ? 'unread ' : '') +
                      `state-${tab.state} kind-${tab.profile.kind}`
                    }
                    key={tab.id}
                    style={
                      tab.color && !['disconnected', 'failed'].includes(tab.state)
                        ? { color: tab.color, borderTopColor: tab.color }
                        : undefined
                    }
                    onContextMenu={(event) => {
                      event.preventDefault();
                      activate(tab.id);
                      beginTabEdit(tab, event.clientX, event.clientY);
                    }}
                  >
                    <button
                      className="tab-select"
                      aria-label={displayTabName(tab)}
                      title={t('双击或右键编辑标签属性')}
                      onPointerDown={(event) => beginTabDrag(tab.id, event)}
                      onClick={() => {
                        if (
                          lastDraggedTab.current !== tab.id ||
                          Date.now() >= suppressTabClickUntil.current
                        )
                          activate(tab.id);
                      }}
                      onDoubleClick={(event) => {
                        if (
                          lastDraggedTab.current === tab.id &&
                          Date.now() < suppressTabClickUntil.current
                        )
                          return;
                        const bounds = event.currentTarget.getBoundingClientRect();
                        beginTabEdit(tab, bounds.left, bounds.bottom + 4);
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.key !== 'Enter' ||
                          !['disconnected', 'failed'].includes(tab.state)
                        )
                          return;
                        event.preventDefault();
                        run(api.connect(tab.id));
                      }}
                    >
                      <span className="tab-label">
                        <strong>{displayTabName(tab)}</strong>
                        {tab.agentControl && (
                          <span className="agent-tab-indicator" title={t('智能体控制中')}>
                            {t('智能体控制中')}{' '}
                          </span>
                        )}
                      </span>
                    </button>
                    {tab.id === activeId && (
                      <button
                        className="tab-close"
                        aria-label={t('关闭 {0}', displayTabName(tab))}
                        onClick={() => setCloseTarget(tab)}
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
            {active && (
              <div className="active-session-summary">
                <span>
                  {active.profile.kind === 'ssh'
                    ? `${active.profile.username}@${active.profile.host}:${active.profile.port}`
                    : active.profile.kind === 'serial'
                      ? `${active.profile.path} / ${active.profile.baudRate}`
                      : `${active.profile.shell}${active.currentCwd || active.profile.cwd ? ` / ${active.currentCwd || active.profile.cwd}` : ''}`}
                </span>
                <span className={'connection-badge ' + active.state}>
                  {t(stateLabels[active.state])}
                </span>
              </div>
            )}
            {active && (
              <div className="tab-bar-tools">
                <button
                  title={t('搜索终端 (Ctrl+Shift+F)')}
                  onClick={() => terminals.current.get(active.id)?.search()}
                >
                  <Search size={15} />
                </button>
                {active.profile.kind === 'serial' && (
                  <>
                    <button
                      aria-label={t('串口工具菜单')}
                      title={t('更多串口工具')}
                      className={terminalMenuOpen ? 'active' : ''}
                      onClick={(event) => {
                        event.stopPropagation();
                        setTerminalMenuOpen((open) => !open);
                      }}
                    >
                      <MoreHorizontal size={16} />
                    </button>
                    {terminalMenuOpen && (
                      <div className="terminal-menu" onClick={(event) => event.stopPropagation()}>
                        <button
                          className={active.displayPaused ? 'paused' : ''}
                          disabled={active.state !== 'connected'}
                          onClick={() => {
                            run(api.togglePause(active.id));
                            setTerminalMenuOpen(false);
                          }}
                        >
                          {active.displayPaused ? <Play size={15} /> : <Pause size={15} />}
                          {active.displayPaused ? t('继续显示串口输出') : t('暂停显示串口输出')}
                        </button>
                        <button
                          disabled={active.state !== 'connected'}
                          onClick={() => {
                            run(api.sendBreak(active.id));
                            setTerminalMenuOpen(false);
                          }}
                        >
                          <Activity size={15} />
                          {t('发送 Break')}{' '}
                        </button>
                      </div>
                    )}
                  </>
                )}
                {active.profile.kind === 'local' && (
                  <>
                    <button
                      aria-label={t('本地终端工具菜单')}
                      title={t('当前目录与历史')}
                      className={terminalMenuOpen ? 'active' : ''}
                      onClick={(event) => {
                        event.stopPropagation();
                        setTerminalMenuOpen((open) => !open);
                      }}
                    >
                      <MoreHorizontal size={16} />
                    </button>
                    {terminalMenuOpen && (
                      <div className="terminal-menu" onClick={(event) => event.stopPropagation()}>
                        <button onClick={openHistory}>
                          <Search size={15} />
                          {t('命令历史 (Ctrl+R)')}{' '}
                        </button>
                        <button
                          disabled={!localExplorerPath(active)}
                          onClick={() =>
                            run(api.clipboardWrite(active.currentCwd || activeLocal?.cwd || ''))
                          }
                        >
                          <Copy size={15} />
                          {t('复制当前目录')}{' '}
                        </button>
                        <button
                          disabled={!localExplorerPath(active)}
                          onClick={() => run(api.openPath(localExplorerPath(active)))}
                        >
                          <Folder size={15} />
                          {t('在资源管理器打开')}{' '}
                        </button>
                        <button
                          disabled={!active.currentCwd && !activeLocal?.cwd}
                          onClick={() => {
                            if (!activeLocal) return;
                            const cwd = active.currentCwd || activeLocal.cwd;
                            setTerminalMenuOpen(false);
                            run(
                              open({
                                ...activeLocal,
                                id: crypto.randomUUID(),
                                cwd,
                              }),
                            );
                          }}
                        >
                          <Plus size={15} />
                          {t('以当前目录复制新标签')}{' '}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </nav>
          {active ? (
            <>
              {active.displayPaused && (
                <div className="display-paused" role="status">
                  <Pause size={14} />
                  <span>{t('屏幕显示已暂停；串口仍在接收，文本日志仍会继续写入。')}</span>
                  <button onClick={() => run(api.togglePause(active.id))}>
                    <Play size={13} />
                    {t('继续显示')}{' '}
                  </button>
                </div>
              )}
              {active.error && (
                <div className="connection-error" role="alert">
                  <span>{active.error}</span>
                  {active.profile.kind === 'ssh' && (
                    <button
                      onClick={() => {
                        setCredentialTarget(active);
                        setCredentialValue('');
                      }}
                    >
                      <KeyRound size={14} />
                      {t('重新输入凭据')}{' '}
                    </button>
                  )}
                </div>
              )}
            </>
          ) : null}
          <div className="terminal-area">
            {tabDrag?.paneId &&
              (() => {
                const entry = currentPanes.find(({ pane }) => pane.id === tabDrag.paneId);
                if (!entry) return null;
                return (
                  <div
                    className="tab-split-preview"
                    role="status"
                    aria-label={t('标签分屏预览')}
                    style={{
                      left: `${entry.rect.left + entry.rect.width / 2}%`,
                      top: `${entry.rect.top}%`,
                      width: `${entry.rect.width / 2}%`,
                      height: `${entry.rect.height}%`,
                    }}
                  >
                    <span>{t('松开在右侧分屏')}</span>
                  </div>
                );
              })()}
            {tabs.map((tab) =>
              (() => {
                const entry = currentPanes.find(({ pane }) => pane.sessionId === tab.id);
                const focused = entry?.pane.id === focusedPaneId;
                return (
                  <Suspense
                    key={tab.id}
                    fallback={<div className="terminal-loading">{t('正在准备终端…')}</div>}
                  >
                    <TerminalPane
                      key={tab.id}
                      ref={(value) => {
                        if (value) terminals.current.set(tab.id, value);
                        else terminals.current.delete(tab.id);
                      }}
                      session={tab}
                      secret={tab.initialSecret}
                      settings={settings}
                      splitRight={Boolean(entry && entry.rect.left > 0)}
                      active={Boolean(entry && focused && tab.id === activeId)}
                      visible={Boolean(entry)}
                      autoConnect={Boolean(tab.autoConnect)}
                      style={
                        entry
                          ? {
                              left: `${entry.rect.left}%`,
                              top: `${entry.rect.top}%`,
                              width: `${entry.rect.width}%`,
                              height: `${entry.rect.height}%`,
                            }
                          : { display: 'none' }
                      }
                      onActivate={() => {
                        if (!entry) return;
                        focusedPaneIdRef.current = entry.pane.id;
                        setFocusedPaneId(entry.pane.id);
                        activeIdRef.current = tab.id;
                        setActiveId(tab.id);
                        setUnread((current) => {
                          if (!current.has(tab.id)) return current;
                          const next = new Set(current);
                          next.delete(tab.id);
                          return next;
                        });
                      }}
                      onError={notify}
                      onFileDrop={(file) => setFileDrop({ session: tab, ...file })}
                      onHistory={openHistory}
                    />
                  </Suspense>
                );
              })(),
            )}
            {tabs.length > 0 &&
              currentPanes.map(({ pane, rect }) =>
                pane.sessionId ? null : (
                  <div
                    className={
                      'empty-terminal-pane' + (focusedPaneId === pane.id ? ' focused' : '')
                    }
                    key={pane.id}
                    style={{
                      left: `${rect.left}%`,
                      top: `${rect.top}%`,
                      width: `${rect.width}%`,
                      height: `${rect.height}%`,
                    }}
                    onMouseDown={() => {
                      focusedPaneIdRef.current = pane.id;
                      setFocusedPaneId(pane.id);
                      activeIdRef.current = '';
                      setActiveId('');
                    }}
                  >
                    <button
                      className="pane-close"
                      title={t('关闭窗格')}
                      aria-label={t('关闭窗格')}
                      onClick={() => removePane(pane.id)}
                    >
                      <X size={15} />
                    </button>
                    <div className="empty-pane-content">
                      <TerminalIcon size={28} />
                      <strong>{t('选择要显示的会话')}</strong>
                      <select
                        aria-label={t('选择会话')}
                        value=""
                        onChange={(event) => setPaneSession(pane.id, event.target.value)}
                      >
                        <option value="" disabled>
                          {t('选择已打开的会话…')}{' '}
                        </option>
                        {tabs
                          .filter(
                            (tab) =>
                              !currentPanes.some(({ pane: item }) => item.sessionId === tab.id),
                          )
                          .map((tab) => (
                            <option key={tab.id} value={tab.id}>
                              {displayTabName(tab)}
                            </option>
                          ))}
                      </select>
                      <button className="empty-pane-new" onClick={() => setDialog({ mode: 'new' })}>
                        <Plus size={15} /> {t('新建连接')}{' '}
                      </button>
                    </div>
                  </div>
                ),
              )}
            {splitSeparators(splitLayout).map((separator) => (
              <div
                key={separator.id}
                className={`split-separator ${separator.direction}`}
                style={
                  separator.direction === 'vertical'
                    ? {
                        left: `${separator.rect.left + separator.rect.width * findSplitRatio(splitLayout, separator.id)!}%`,
                        top: `${separator.rect.top}%`,
                        height: `${separator.rect.height}%`,
                      }
                    : {
                        top: `${separator.rect.top + separator.rect.height * findSplitRatio(splitLayout, separator.id)!}%`,
                        left: `${separator.rect.left}%`,
                        width: `${separator.rect.width}%`,
                      }
                }
                onPointerDown={(event) =>
                  dragSplit(separator.id, separator.direction, separator.rect, event)
                }
              />
            ))}
            {currentPanes.length > 1 &&
              currentPanes.map(({ pane, rect }) =>
                pane.sessionId ? (
                  <button
                    key={`close-${pane.id}`}
                    className="pane-close"
                    title={t('关闭窗格')}
                    aria-label={t('关闭窗格')}
                    style={{
                      left: `calc(${rect.left + rect.width}% - 30px)`,
                      top: `calc(${rect.top}% + 8px)`,
                    }}
                    onClick={() => removePane(pane.id)}
                  >
                    <X size={15} />
                  </button>
                ) : null,
              )}
            {!tabs.length && (
              <div className="welcome">
                <div className="welcome-topline">
                  <span className="tiny-dot" />
                  YOUR CONNECTIONS, ONE PLACE
                </div>
                <div className="hero-terminal">
                  <TerminalIcon size={40} strokeWidth={1.5} />
                  <span className="hero-spark" />
                </div>
                <h1>
                  {t('连接，从这里开始')}
                  <span>。</span>
                </h1>
                <p className="welcome-description">
                  {t('远程服务器与本地设备，在同一个工作空间。')} <br />
                  {t('选择一种连接方式，开始你的终端会话。')}{' '}
                </p>
                <div className="connection-cards">
                  <button onClick={() => setDialog({ mode: 'new' })}>
                    <span className="card-icon ssh">
                      <Server size={23} />
                    </span>
                    <strong>{t('SSH 连接')}</strong>
                    <p>
                      {t('安全连接 Linux 服务器')} <br />
                      {t('支持密码与私钥认证')}{' '}
                    </p>
                    <span className="card-link">
                      {t('新建 SSH 会话')} <ArrowRight size={15} />
                    </span>
                  </button>
                  <button
                    onClick={() =>
                      setDialog({
                        mode: 'new',
                        profile: {
                          id: crypto.randomUUID(),
                          name: '',
                          group: '',
                          kind: 'serial',
                          encoding: 'utf8',
                          path: '',
                          baudRate: 115200,
                          dataBits: 8,
                          stopBits: 1,
                          parity: 'none',
                          flowControl: 'none',
                          localEcho: false,
                          backspace: 'DEL',
                          newline: 'CR',
                          timestamp: 'none',
                        },
                      })
                    }
                  >
                    <span className="card-icon serial">
                      <Cable size={23} />
                    </span>
                    <strong>{t('串口连接')}</strong>
                    <p>
                      {t('连接开发板与串口设备')} <br />
                      {t('灵活配置通信参数')}{' '}
                    </p>
                    <span className="card-link">
                      {t('新建串口会话')} <ArrowRight size={15} />
                    </span>
                  </button>
                  <button
                    onClick={() =>
                      setDialog({
                        mode: 'new',
                        profile: {
                          id: crypto.randomUUID(),
                          name: '',
                          group: '',
                          kind: 'local',
                          encoding: 'utf8',
                          shell: 'powershell',
                          distribution: '',
                          cwd: '',
                          args: [],
                          environment: {},
                          startupCommand: '',
                          historyEnabled: true,
                        },
                      })
                    }
                  >
                    <span className="card-icon local">
                      <TerminalIcon size={23} />
                    </span>
                    <strong>{t('本地终端')}</strong>
                    <p>
                      PowerShell、CMD、WSL
                      <br />
                      {t('与 Git Bash')}{' '}
                    </p>
                    <span className="card-link">
                      {t('新建本地终端')} <ArrowRight size={15} />
                    </span>
                  </button>
                </div>
                <div className="welcome-tips">
                  <Keyboard size={16} />
                  <span>
                    {t('复制')} <kbd>Ctrl Shift C</kbd>
                  </span>
                  <span>
                    {t('粘贴')} <kbd>Ctrl Shift V</kbd>
                  </span>
                  <span>
                    {t('搜索')} <kbd>Ctrl Shift F</kbd>
                  </span>
                </div>
                <div className="welcome-privacy">
                  <ShieldCheck size={14} />
                  {t('配置本地保存 · 凭据由 Windows 安全保管')}{' '}
                </div>
              </div>
            )}
            {active?.transfer && (
              <div className="transfer-progress-overlay" aria-label={t('文件传输进度')}>
                <TransferStatusRow
                  key={`transfer-${active.id}`}
                  tab={active}
                  label={displayTabName(active)}
                  onCancel={() => run(api.cancelFile(active.id))}
                />
              </div>
            )}
          </div>
          {(settings.commandWindowVisible || settings.quickCommandsVisible) && tabs.length > 0 && (
            <section
              className={`command-window${!settings.commandWindowVisible ? ' quick-only' : ''}`}
              aria-label={settings.commandWindowVisible ? t('命令窗口') : t('快捷命令栏')}
              style={{
                height: settings.commandWindowVisible
                  ? settings.commandWindowHeight + (settings.quickCommandsVisible ? 35 : 0)
                  : 35,
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                const commandId = (event.target as HTMLElement).closest<HTMLElement>(
                  '[data-quick-command-id]',
                )?.dataset.quickCommandId;
                setQuickCommandMenu({
                  command: settings.quickCommands.find((command) => command.id === commandId),
                  x: Math.max(8, Math.min(event.clientX, window.innerWidth - 205)),
                  y: Math.max(8, Math.min(event.clientY, window.innerHeight - 210)),
                });
              }}
            >
              {settings.commandWindowVisible && (
                <div
                  className="command-window-resizer"
                  role="separator"
                  aria-label={t('调整命令窗口高度')}
                  aria-orientation="horizontal"
                  onPointerDown={dragCommandWindow}
                />
              )}
              {settings.quickCommandsVisible && (
                <div className="quick-command-row">
                  <button
                    className="new-quick-command"
                    aria-label={t('新建快捷命令')}
                    title={t('新建快捷命令')}
                    disabled={settings.quickCommands.length >= 30}
                    onClick={() => setQuickCommandDialog({})}
                  >
                    <Plus size={14} />
                    {t('新建')}{' '}
                  </button>
                  <select
                    className="quick-group-select"
                    aria-label={t('快捷命令分组')}
                    value={activeQuickGroup}
                    onChange={(event) => {
                      if (event.target.value === newQuickGroupValue) {
                        setQuickGroupOpen(true);
                        return;
                      }
                      setActiveQuickGroup(event.target.value);
                    }}
                  >
                    {settings.quickCommandGroups.map((group) => (
                      <option key={group} value={group}>
                        {group}
                      </option>
                    ))}
                    <option
                      value={newQuickGroupValue}
                      disabled={settings.quickCommandGroups.length >= 20}
                    >
                      {t('＋ 新建分组…')}{' '}
                    </option>
                  </select>
                  <div
                    className="quick-command-list"
                    onDragOver={(event) => {
                      if (draggedQuickCommand) event.preventDefault();
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      const sourceId =
                        event.dataTransfer.getData('text/plain') || draggedQuickCommand;
                      const target = (event.target as HTMLElement).closest<HTMLElement>(
                        '[data-quick-command-id]',
                      );
                      if (!target) reorderQuickCommand(sourceId);
                      else {
                        const bounds = target.getBoundingClientRect();
                        reorderQuickCommand(
                          sourceId,
                          target.dataset.quickCommandId,
                          event.clientX >= bounds.left + bounds.width * 0.35,
                        );
                      }
                      setDraggedQuickCommand('');
                    }}
                  >
                    {settings.quickCommands
                      .filter((command) => command.group === activeQuickGroup)
                      .map((command) => (
                        <div
                          className={`quick-command${draggedQuickCommand === command.id ? ' dragging' : ''}`}
                          key={command.id}
                          data-quick-command-id={command.id}
                          draggable
                          title={t('拖动调整快捷命令位置')}
                          onDragStart={(event) => {
                            setDraggedQuickCommand(command.id);
                            event.dataTransfer.effectAllowed = 'move';
                            event.dataTransfer.setData('text/plain', command.id);
                          }}
                          onDragEnd={() => setDraggedQuickCommand('')}
                          onDragOver={(event) => {
                            if (draggedQuickCommand) event.preventDefault();
                          }}
                        >
                          <button
                            className="quick-command-send"
                            title={
                              command.action === 'script'
                                ? t('运行脚本：{0}', quickScriptLabel(command.script))
                                : command.command
                            }
                            onClick={() => run(runQuickButton(command))}
                          >
                            {command.action === 'script' && <Play size={12} aria-hidden="true" />}
                            {command.name}
                          </button>
                        </div>
                      ))}
                  </div>
                </div>
              )}
              {settings.commandWindowVisible && (
                <div className="command-input-row">
                  <TerminalIcon size={15} />
                  <textarea
                    aria-label={t('输入命令')}
                    style={{ fontFamily: settings.fontFamily }}
                    placeholder={
                      active?.state === 'connected'
                        ? t('输入命令；Enter 发送，Shift+Enter 换行…')
                        : t('会话未连接')
                    }
                    title={t('Tab 可补全本会话历史命令和快捷命令')}
                    value={active ? commandDrafts[active.id] || '' : ''}
                    disabled={active?.state !== 'connected' || Boolean(active.agentControl)}
                    maxLength={4096}
                    ref={commandInput}
                    onChange={(event) => {
                      if (!active) return;
                      setCommandCompletions(undefined);
                      setCommandDrafts((current) => ({
                        ...current,
                        [active.id]: event.target.value,
                      }));
                    }}
                    onKeyDown={(event) => {
                      if (!active) return;
                      const current = commandDrafts[active.id] || '';
                      if (commandCompletions?.sessionId === active.id && event.key === 'Escape') {
                        event.preventDefault();
                        setCommandCompletions(undefined);
                        return;
                      }
                      if (
                        commandCompletions?.sessionId === active.id &&
                        event.key === 'Enter' &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        setCommandDrafts((drafts) => ({
                          ...drafts,
                          [active.id]: commandCompletions.items[commandCompletions.selectedIndex],
                        }));
                        setCommandCompletions(undefined);
                        return;
                      }
                      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                        if (commandCompletions?.sessionId === active.id) {
                          event.preventDefault();
                          const delta = event.key === 'ArrowDown' ? 1 : -1;
                          const selectedIndex =
                            (commandCompletions.selectedIndex +
                              delta +
                              commandCompletions.items.length) %
                            commandCompletions.items.length;
                          setCommandDrafts((drafts) => ({
                            ...drafts,
                            [active.id]: commandCompletions.items[selectedIndex],
                          }));
                          setCommandCompletions({ ...commandCompletions, selectedIndex });
                          return;
                        }
                        const history = commandHistory.current[active.id] || [];
                        if (!history.length) return;
                        event.preventDefault();
                        const previous = navigateCommandHistory(
                          active.id,
                          event.key === 'ArrowUp' ? 'up' : 'down',
                          current,
                        );
                        setCommandDrafts((drafts) => ({
                          ...drafts,
                          [active.id]: previous ?? '',
                        }));
                        return;
                      }
                      if (event.key === 'Tab' && commandCompletions?.sessionId === active.id) {
                        event.preventDefault();
                        const selectedIndex =
                          (commandCompletions.selectedIndex + 1) % commandCompletions.items.length;
                        setCommandDrafts((drafts) => ({
                          ...drafts,
                          [active.id]: commandCompletions.items[selectedIndex],
                        }));
                        setCommandCompletions({ ...commandCompletions, selectedIndex });
                        return;
                      }
                      if (event.key === 'Tab') {
                        const candidates = [
                          ...(commandHistory.current[active.id] || []).slice().reverse(),
                          ...settings.quickCommands.flatMap((command) =>
                            command.action === 'script' ? [] : [command.command],
                          ),
                        ].filter((command, index, list) => list.indexOf(command) === index);
                        const prefix = current.trimStart().toLocaleLowerCase();
                        const matches = candidates.filter(
                          (candidate) =>
                            candidate.toLocaleLowerCase().startsWith(prefix) &&
                            candidate !== current,
                        );
                        if (!matches.length) {
                          event.preventDefault();
                          setCommandCompletions(undefined);
                          return;
                        }
                        event.preventDefault();
                        setCommandCompletions({
                          sessionId: active.id,
                          items: matches.slice(0, 12),
                          selectedIndex: 0,
                        });
                        setCommandDrafts((drafts) => ({ ...drafts, [active.id]: matches[0] }));
                        return;
                      }
                      if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing)
                        return;
                      event.preventDefault();
                      setCommandCompletions(undefined);
                      run(
                        sendCommand(current, true, true, false).finally(() =>
                          commandInput.current?.focus(),
                        ),
                      );
                    }}
                  />
                  {active && commandCompletions?.sessionId === active.id && (
                    <div
                      className="command-completion-list"
                      role="listbox"
                      aria-label={t('历史命令补全')}
                    >
                      <small>{t('Tab 补全 · 当前会话历史与快捷命令')}</small>
                      {commandCompletions.items.map((item, index) => (
                        <button
                          key={`${item}-${index}`}
                          type="button"
                          role="option"
                          aria-selected={index === commandCompletions.selectedIndex}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            setCommandDrafts((drafts) => ({ ...drafts, [active.id]: item }));
                            setCommandCompletions(undefined);
                            commandInput.current?.focus();
                          }}
                        >
                          {item}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}
        </section>
      </main>
      <footer className="status-bar">
        <div>
          <span className="status-brand">
            <TerminalIcon size={13} />
            <strong>
              Shell<span>Xu</span>
            </strong>
          </span>
          <span className="status-separator" />
          <i className={'status-dot ' + (connected ? 'connected' : 'idle')} />
          <span>{connected ? t('{0} 个活动连接', connected) : t('就绪')}</span>
          <span className="status-separator" />
          <span>
            {tabs.length} {t('个会话')}
          </span>
          {tabs
            .filter((tab) => tab.agentControl)
            .map((tab) => (
              <span className="automation-running-chip" key={'agent-' + tab.id}>
                <button className="automation-status-link" onClick={() => setAgentOpen(true)}>
                  {displayTabName(tab)} {t('· 智能体控制中')}{' '}
                </button>
                <button
                  className="button secondary compact"
                  onClick={() => run(api.agentTakeover(tab.id))}
                  aria-label={t('接管 {0}', displayTabName(tab))}
                >
                  {t('接管')}{' '}
                </button>
              </span>
            ))}
          {automationRuns.map((automationRun) => (
            <span className="automation-running-chip" key={automationRun.runId}>
              <button
                className="automation-status-link"
                onClick={() => {
                  setAutomationFocusRunId(automationRun.runId);
                  setAutomationOpen(true);
                }}
                title={t(
                  '{0} 上的脚本 {1} 正在运行；点击查看',
                  automationRun.sessionName,
                  automationRun.scriptName,
                )}
              >
                {automationRun.sessionName} · {automationRun.scriptName} {t('运行中')}{' '}
              </button>
              <button
                className="automation-status-stop"
                aria-label={t('停止 {0} 的自动化脚本', automationRun.sessionName)}
                onClick={() => run(api.automationStopScript(automationRun.runId))}
                title={t('停止 {0} 上的脚本', automationRun.sessionName)}
              >
                <Square size={12} />
              </button>
            </span>
          ))}
        </div>
        <div>
          {settings.loggingEnabled && (
            <span title={settings.logDirectory || t('尚未选择日志目录')}>
              <i className="record-dot" />
              {tabs.some((tab) => tab.logging) ? t('正在记录日志') : t('全局日志已启用')}
            </span>
          )}
          <span>{active?.profile.encoding === 'gb18030' ? 'GB18030' : 'UTF-8'}</span>
          <span>
            {active?.profile.kind === 'serial'
              ? 'SERIAL'
              : active?.profile.kind === 'local'
                ? 'LOCAL'
                : active
                  ? 'SSH2'
                  : 'WINDOWS'}
          </span>
          <ShieldCheck size={13} />
        </div>
      </footer>
      {dialog && (
        <ConnectionDialog
          initial={dialog.profile}
          mode={dialog.mode}
          onClose={() => setDialog(undefined)}
          onSubmit={submit}
          recentDirectories={settings.recentLocalDirectories}
          favoriteDirectories={settings.favoriteLocalDirectories}
          onToggleFavorite={async (directory) => {
            const current = settingsRef.current.favoriteLocalDirectories;
            await saveSettingsPatch({
              favoriteLocalDirectories: current.includes(directory)
                ? current.filter((item) => item !== directory)
                : [directory, ...current].slice(0, 50),
            });
          }}
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          settings={settings}
          onLanguageChange={async (uiLanguage) => {
            const previous = settingsRef.current;
            const next = { ...previous, uiLanguage };
            try {
              await persistSettings(next);
            } catch (error) {
              if (settingsRef.current === next) {
                settingsRef.current = previous;
                setSettings(previous);
              }
              throw error;
            }
          }}
          wallpaperData={wallpaperData}
          onApplyTheme={async (patch) => {
            const previous = settingsRef.current;
            const next = { ...previous, ...patch };
            try {
              return await persistSettings(next);
            } catch (error) {
              if (settingsRef.current === next) {
                settingsRef.current = previous;
                setSettings(previous);
              }
              throw error;
            }
          }}
          onClose={() => setSettingsOpen(false)}
          onSave={async (value, nextWallpaperData) => {
            await persistSettings(value);
            setWallpaperData(nextWallpaperData);
            setSettingsOpen(false);
          }}
        />
      )}
      {logSettingsOpen && (
        <LogSettingsDialog
          settings={settings}
          onClose={() => setLogSettingsOpen(false)}
          onSave={async (value) => {
            await persistSettings(value);
            setLogSettingsOpen(false);
          }}
        />
      )}
      {deleteTarget && (
        <div className="modal-backdrop">
          <section className="modal small-modal" role="dialog" aria-modal="true">
            <h2>{t('删除连接配置？')}</h2>
            <p>
              {t('将删除“')}
              {deleteTarget.name}
              {t('”及保存的凭据。已经打开的会话会继续保留。')}
            </p>
            <div className="modal-footer">
              <button className="button secondary" onClick={() => setDeleteTarget(undefined)}>
                {t('取消')}{' '}
              </button>
              <button
                className="button danger"
                onClick={() =>
                  run(
                    api.deleteProfile(deleteTarget.id).then((value) => {
                      profilesRef.current = value;
                      setProfiles(value);
                      setDeleteTarget(undefined);
                    }),
                  )
                }
              >
                {t('删除')}{' '}
              </button>
            </div>
          </section>
        </div>
      )}
      {closeTarget && (
        <div className="modal-backdrop">
          <section className="modal small-modal" role="dialog" aria-modal="true">
            <h2>{t('关闭终端标签？')}</h2>
            <p>
              {t('将关闭“')}
              {displayTabName(closeTarget)}”
              {['connecting', 'connected'].includes(closeTarget.state)
                ? t('并断开当前连接。')
                : '。'}
            </p>
            <div className="modal-footer">
              <button className="button secondary" onClick={() => setCloseTarget(undefined)}>
                {t('取消')}{' '}
              </button>
              <button
                className="button danger"
                onClick={() => {
                  const target = closeTarget;
                  setCloseTarget(undefined);
                  run(close(target.id));
                }}
              >
                {t('关闭标签')}{' '}
              </button>
            </div>
          </section>
        </div>
      )}
      {credentialTarget && (
        <div className="modal-backdrop">
          <form
            className="modal small-modal"
            role="dialog"
            aria-modal="true"
            onSubmit={(e) => {
              e.preventDefault();
              const id = credentialTarget.id;
              setCredentialTarget(undefined);
              run(api.connect(id, credentialValue));
              setCredentialValue('');
            }}
          >
            <h2>{t('重新输入凭据')}</h2>
            <p>
              {credentialTarget.profile.name} {t('· 仅用于当前会话')}
            </p>
            <Field
              label={
                credentialTarget.profile.kind === 'ssh' && credentialTarget.profile.auth === 'key'
                  ? t('私钥口令')
                  : t('密码')
              }
            >
              <input
                autoFocus
                type="password"
                value={credentialValue}
                maxLength={1200}
                onChange={(e) => setCredentialValue(e.target.value)}
              />
            </Field>
            <div className="modal-footer">
              <button
                className="button secondary"
                type="button"
                onClick={() => {
                  setCredentialTarget(undefined);
                  setCredentialValue('');
                }}
              >
                {t('取消')}{' '}
              </button>
              <button className="button primary" type="submit">
                {t('连接')}{' '}
              </button>
            </div>
          </form>
        </div>
      )}
      {fileDrop && (
        <FileTransferDialog
          value={fileDrop}
          onClose={() => setFileDrop(undefined)}
          onSend={(protocol) => {
            const value = fileDrop;
            setFileDrop(undefined);
            run(api.sendFile(value.session.id, value.path, protocol));
          }}
        />
      )}
      {quickCommandDialog && (
        <QuickCommandDialog
          groups={settings.quickCommandGroups}
          initialGroup={activeQuickGroup}
          initial={quickCommandDialog.initial}
          onClose={() => setQuickCommandDialog(undefined)}
          onSave={async (command) => {
            await saveSettingsPatch({
              quickCommands: settings.quickCommands.some((item) => item.id === command.id)
                ? settings.quickCommands.map((item) => (item.id === command.id ? command : item))
                : [...settings.quickCommands, command],
            });
            setQuickCommandDialog(undefined);
          }}
        />
      )}
      {quickGroupOpen && (
        <QuickGroupDialog
          onClose={() => setQuickGroupOpen(false)}
          onSave={async (group) => {
            if (settings.quickCommandGroups.includes(group)) throw new Error(t('该分组已存在'));
            await saveSettingsPatch({
              quickCommandGroups: [...settings.quickCommandGroups, group],
            });
            setActiveQuickGroup(group);
            setQuickGroupOpen(false);
          }}
        />
      )}
      {aboutOpen && (
        <div
          className="modal-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) setAboutOpen(false);
          }}
        >
          <section className="modal small-modal about-dialog" role="dialog" aria-modal="true">
            <button
              className="icon-button about-close"
              aria-label={t('关闭关于')}
              onClick={() => setAboutOpen(false)}
            >
              <X size={18} />
            </button>
            <TerminalIcon size={36} />
            <h2>ShellXu</h2>
            <p style={{ color: 'var(--ui-muted)' }}>{t('SSH 与串口终端工作台')}</p>
            <strong>by xuchaoqing</strong>
            <small>
              {t('版本')} {version}
            </small>
          </section>
        </div>
      )}
      {agentOpen && (
        <Suspense fallback={<div className="modal-loading">{t('正在打开智能体控制…')}</div>}>
          <AgentDialog
            configFormat={settings.agentConfigFormat}
            onConfigFormatChange={(agentConfigFormat) => saveSettingsPatch({ agentConfigFormat })}
            onEnabledChange={(agentControlEnabled) => saveSettingsPatch({ agentControlEnabled })}
            onClose={() => setAgentOpen(false)}
          />
        </Suspense>
      )}
      {automationOpen && (
        <Suspense fallback={<div className="modal-loading">{t('正在打开自动化脚本…')}</div>}>
          <AutomationDialog
            lastScript={settings.automationLastScript}
            onLastScriptChange={(value) => saveSettingsPatch({ automationLastScript: value })}
            saveOutput={settings.automationSaveOutput}
            onOutputSettingsChange={(enabled, directory) =>
              saveSettingsPatch({
                automationSaveOutput: enabled,
                ...(directory === undefined ? {} : { automationOutputDirectory: directory }),
              })
            }
            pythonExecutable={settings.automationPythonExecutable}
            onPythonExecutableChange={(value) =>
              saveSettingsPatch({ automationPythonExecutable: value })
            }
            minimumCommandIntervalMs={settings.automationCommandIntervalMs}
            onMinimumCommandIntervalChange={(value) =>
              saveSettingsPatch({ automationCommandIntervalMs: value })
            }
            sessions={tabs}
            sessionLabels={Object.fromEntries(tabs.map((tab) => [tab.id, displayTabName(tab)]))}
            activeSessionId={activeId}
            preferredRunId={automationFocusRunId}
            onClose={() => {
              setAutomationOpen(false);
              setAutomationFocusRunId(undefined);
            }}
          />
        </Suspense>
      )}
      {historyEntries && (
        <HistoryDialog
          entries={historyEntries}
          activeShell={active?.profile.kind === 'local' ? active.profile.shell : undefined}
          onClose={() => {
            setHistoryEntries(undefined);
            requestAnimationFrame(() => active && terminals.current.get(active.id)?.focus());
          }}
          onUse={useHistory}
          onFavorite={async (entry) => {
            await api.historyFavorite(entry.id, !entry.favorite);
            setHistoryEntries(await api.historyList());
          }}
          onDelete={async (entry) => {
            await api.historyDelete(entry.id);
            setHistoryEntries(await api.historyList());
          }}
          onClear={async () => {
            await api.historyClear();
            setHistoryEntries([]);
          }}
        />
      )}
      {tabEditor && (
        <form
          className="tab-editor-popover"
          role="dialog"
          aria-label={t('编辑会话标签')}
          style={{ left: tabEditor.x, top: tabEditor.y }}
          onClick={(event) => event.stopPropagation()}
          onSubmit={(event) => {
            event.preventDefault();
            finishTabEdit();
          }}
        >
          <label>
            <span>{t('标签名称')}</span>
            <input
              autoFocus
              aria-label={t('标签名称')}
              value={tabNameDraft}
              maxLength={100}
              onChange={(event) => setTabNameDraft(event.target.value)}
            />
          </label>
          <p className="tab-editor-hint">{t('仅修改当前打开的会话，不会更改左侧保存的连接。')}</p>
          <fieldset>
            <legend>{t('标签颜色')}</legend>
            <button
              type="button"
              className={'tab-color-default' + (tabColorDraft ? '' : ' selected')}
              aria-label={t('默认颜色')}
              onClick={() => setTabColorDraft('')}
            >
              {t('默认')}{' '}
            </button>
            {[
              ['#68ddbd', t('绿色')],
              ['#73a7ff', t('蓝色')],
              ['#bd93f9', t('紫色')],
              ['#e8c982', t('黄色')],
            ].map(([color, label]) => (
              <button
                type="button"
                className={'tab-color-swatch' + (tabColorDraft === color ? ' selected' : '')}
                aria-label={label}
                title={label}
                style={{ background: color }}
                key={color}
                onClick={() => setTabColorDraft(color)}
              />
            ))}
            <input
              type="color"
              aria-label={t('自定义标签颜色')}
              value={tabColorDraft || '#68ddbd'}
              onChange={(event) => setTabColorDraft(event.target.value)}
            />
          </fieldset>
          <div className="tab-editor-actions">
            <button type="button" onClick={() => finishTabEdit(false)}>
              {t('取消')}{' '}
            </button>
            <button type="submit">{t('保存')}</button>
          </div>
        </form>
      )}
      {quickCommandMenu && (
        <div
          className="quick-command-context"
          role="menu"
          aria-label={
            quickCommandMenu.command
              ? t('管理快捷命令 {0}', quickCommandMenu.command.name)
              : t('管理快捷命令和分组')
          }
          style={{ left: quickCommandMenu.x, top: quickCommandMenu.y }}
          onClick={(event) => event.stopPropagation()}
        >
          <button
            role="menuitem"
            onClick={() => {
              setQuickCommandDialog({});
              setQuickCommandMenu(undefined);
            }}
          >
            <Plus size={14} />
            {t('新建快捷按钮')}{' '}
          </button>
          <button
            role="menuitem"
            disabled={!quickCommandMenu.command}
            onClick={() => {
              if (!quickCommandMenu.command) return;
              setQuickCommandDialog({ initial: quickCommandMenu.command });
              setQuickCommandMenu(undefined);
            }}
          >
            <Pencil size={14} />
            {t('编辑快捷按钮')}{' '}
          </button>
          <button
            role="menuitem"
            className="danger-text"
            disabled={!quickCommandMenu.command}
            onClick={() => {
              const command = quickCommandMenu.command;
              if (!command) return;
              setQuickCommandMenu(undefined);
              run(
                saveSettingsPatch({
                  quickCommands: settings.quickCommands.filter((item) => item.id !== command.id),
                }),
              );
            }}
          >
            <Trash2 size={14} />
            {t('删除快捷按钮')}{' '}
          </button>
          <span className="menu-separator" />
          <button
            role="menuitem"
            disabled={settings.quickCommandGroups.length >= 20}
            onClick={() => {
              setQuickGroupOpen(true);
              setQuickCommandMenu(undefined);
            }}
          >
            <Plus size={14} />
            {t('新建组')}{' '}
          </button>
          <button
            role="menuitem"
            className="danger-text"
            disabled={activeQuickGroup === 'default'}
            title={activeQuickGroup === 'default' ? t('default 组不能删除') : undefined}
            onClick={() => {
              if (activeQuickGroup === 'default') return;
              const deletedGroup = activeQuickGroup;
              setQuickCommandMenu(undefined);
              setActiveQuickGroup('default');
              run(
                saveSettingsPatch({
                  quickCommandGroups: settings.quickCommandGroups.filter(
                    (group) => group !== deletedGroup,
                  ),
                  quickCommands: settings.quickCommands.map((command) =>
                    command.group === deletedGroup ? { ...command, group: 'default' } : command,
                  ),
                }).then(() => notify(t('已删除“{0}”组，组内按钮已移到 default', deletedGroup))),
              );
            }}
          >
            <Trash2 size={14} />
            {t('删除当前组')}{' '}
          </button>
        </div>
      )}
      {toast && (
        <div role="status" className="toast">
          <CircleHelp size={17} />
          <span>{toast}</span>
          <button aria-label={t('关闭提示')} onClick={() => setToast('')}>
            <X size={15} />
          </button>
        </div>
      )}
    </div>
  );
}

type QuickScript = Pick<AutomationScriptInfo, 'name' | 'language'>;
const quickScriptKey = (script: QuickScript) => `${script.language}:${script.name}`;
const quickScriptLabel = (script: QuickScript) => {
  const { extension, label } = automationScriptTypes[script.language];
  return `${script.name}${extension} · ${label}`;
};

function QuickCommandDialog({
  groups,
  initialGroup,
  initial,
  onClose,
  onSave,
}: {
  groups: string[];
  initialGroup: string;
  initial?: QuickCommand;
  onClose(): void;
  onSave(command: QuickCommand): Promise<void>;
}) {
  const [name, setName] = useState(initial?.name || '');
  const [action, setAction] = useState<'command' | 'script'>(initial?.action ?? 'command');
  const [command, setCommand] = useState(
    initial?.action === 'script' ? '' : (initial?.command ?? ''),
  );
  const [sendEnter, setSendEnter] = useState(
    initial?.action === 'script' ? true : (initial?.sendEnter ?? true),
  );
  const [scriptKey, setScriptKey] = useState(
    initial?.action === 'script' ? quickScriptKey(initial.script) : '',
  );
  const [scripts, setScripts] = useState<QuickScript[]>([]);
  const [loadingScripts, setLoadingScripts] = useState(false);
  const [group, setGroup] = useState(initial?.group || initialGroup);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const script = scripts.find((item) => quickScriptKey(item) === scriptKey);
  useEffect(() => {
    if (action !== 'script') return;
    let current = true;
    setLoadingScripts(true);
    void api
      .automationListScripts()
      .then(
        (items) => {
          if (current) setScripts(items);
        },
        (reason) => {
          if (current) setError(errorText(reason));
        },
      )
      .finally(() => {
        if (current) setLoadingScripts(false);
      });
    return () => {
      current = false;
    };
  }, [action]);
  const importScript = async () => {
    setBusy(true);
    setError('');
    try {
      const imported = await api.automationImportScript();
      if (!imported) return;
      const { name, language } = imported;
      const key = quickScriptKey(imported);
      setScripts((items) => [
        { name, language },
        ...items.filter((item) => quickScriptKey(item) !== key),
      ]);
      setScriptKey(key);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop">
      <form
        className="modal small-modal quick-command-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-command-title"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || (action === 'script' && (!script || loadingScripts))) return;
          setBusy(true);
          setError('');
          const button = {
            id: initial?.id || crypto.randomUUID(),
            name: name.trim(),
            group,
          };
          void onSave(
            action === 'script' && script
              ? {
                  ...button,
                  action: 'script',
                  script: { name: script.name, language: script.language },
                }
              : { ...button, command, sendEnter },
          ).catch((reason) => {
            setError(errorText(reason));
            setBusy(false);
          });
        }}
      >
        <header className="modal-header">
          <div>
            <div className="eyebrow">QUICK COMMAND</div>
            <h2 id="quick-command-title">
              {action === 'script'
                ? t(initial ? '编辑快捷按钮' : '新建快捷按钮')
                : t(initial ? '编辑快捷命令' : '新建快捷命令')}
            </h2>
          </div>
          <button
            className="icon-button"
            type="button"
            aria-label={t('关闭快捷命令')}
            onClick={onClose}
          >
            <X size={19} />
          </button>
        </header>
        <div className="quick-command-body">
          <div className="quick-command-meta">
            <Field label={t('分组')}>
              <select value={group} onChange={(event) => setGroup(event.target.value)}>
                {groups.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('按钮名称')}>
              <input
                autoFocus
                required
                maxLength={40}
                placeholder={t('例如：查看进程')}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
          </div>
          <div className="quick-action-field">
            <span>{t('动作')}</span>
            <div className="quick-action-picker" role="group" aria-label={t('动作')}>
              {(
                [
                  ['command', '发送终端命令'],
                  ['script', '运行脚本'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={action === value}
                  disabled={busy}
                  onClick={() => {
                    setError('');
                    setAction(value);
                  }}
                >
                  {t(label)}
                </button>
              ))}
            </div>
          </div>
          {action === 'script' ? (
            <>
              <div className="quick-script-picker">
                <Field label={t('脚本')}>
                  <select
                    value={script?.name ? scriptKey : ''}
                    required
                    disabled={busy || loadingScripts}
                    onChange={(event) => setScriptKey(event.target.value)}
                  >
                    <option value="">{t(loadingScripts ? '正在加载脚本…' : '请选择脚本')}</option>
                    {scripts.map((item) => (
                      <option key={quickScriptKey(item)} value={quickScriptKey(item)}>
                        {quickScriptLabel(item)}
                      </option>
                    ))}
                  </select>
                </Field>
                <button
                  className="button secondary"
                  type="button"
                  disabled={busy || loadingScripts}
                  onClick={() => void importScript()}
                >
                  {t('导入…')}
                </button>
              </div>
              <small className="field-hint">
                {t(
                  scriptKey && !script && !loadingScripts
                    ? '脚本文件已移走、删除或暂时无法访问'
                    : '点击按钮后，在当前已连接的串口或 SSH 会话运行。',
                )}
              </small>
            </>
          ) : (
            <>
              <Field label={t('命令内容')}>
                <textarea
                  required
                  maxLength={4096}
                  rows={4}
                  placeholder={t('例如：ps aux | head')}
                  value={command}
                  onChange={(event) => setCommand(event.target.value)}
                />
              </Field>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={sendEnter}
                  onChange={(event) => setSendEnter(event.target.checked)}
                />
                {t('发送命令后追加回车')}{' '}
              </label>
            </>
          )}
          {error && <div className="form-error">{error}</div>}
        </div>
        <footer className="modal-footer">
          <button className="button secondary" type="button" onClick={onClose}>
            {t('取消')}{' '}
          </button>
          <button
            className="button primary"
            type="submit"
            disabled={busy || (action === 'script' && (!script || loadingScripts))}
          >
            {busy
              ? t('保存中…')
              : initial
                ? t('保存修改')
                : t(action === 'script' ? '保存快捷按钮' : '保存快捷命令')}
          </button>
        </footer>
      </form>
    </div>
  );
}

function QuickGroupDialog({
  onClose,
  onSave,
}: {
  onClose(): void;
  onSave(group: string): Promise<void>;
}) {
  const [group, setGroup] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <div className="modal-backdrop">
      <form
        className="modal small-modal"
        role="dialog"
        aria-modal="true"
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          setError('');
          void onSave(group.trim()).catch((reason) => {
            setError(errorText(reason));
            setBusy(false);
          });
        }}
      >
        <h2>{t('新建快捷命令组')}</h2>
        <div className="quick-group-body">
          <Field label={t('组名称')}>
            <input
              autoFocus
              required
              maxLength={40}
              placeholder={t('例如：设备调试')}
              value={group}
              onChange={(event) => setGroup(event.target.value)}
            />
          </Field>
          {error && <div className="form-error">{error}</div>}
        </div>
        <footer className="modal-footer">
          <button className="button secondary" type="button" onClick={onClose}>
            {t('取消')}{' '}
          </button>
          <button className="button primary" type="submit" disabled={busy}>
            {busy ? t('保存中…') : t('新建分组')}
          </button>
        </footer>
      </form>
    </div>
  );
}

function FileTransferDialog({
  value,
  onClose,
  onSend,
}: {
  value: { name: string; size: number };
  onClose(): void;
  onSend(protocol: 'xmodem' | 'ymodem' | 'zmodem'): void;
}) {
  const [protocol, setProtocol] = useState<'xmodem' | 'ymodem' | 'zmodem'>('ymodem');
  return (
    <div className="modal-backdrop">
      <section
        className="modal transfer-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="transfer-title"
      >
        <header className="modal-header">
          <div>
            <div className="eyebrow">SERIAL FILE TRANSFER</div>
            <h2 id="transfer-title">{t('发送文件')}</h2>
          </div>
          <button className="icon-button" aria-label={t('关闭发送文件')} onClick={onClose}>
            <X size={19} />
          </button>
        </header>
        <div className="transfer-body">
          <div className="transfer-file">
            <FileText size={22} />
            <div>
              <strong>{value.name}</strong>
              <small>{formatBytes(value.size)}</small>
            </div>
          </div>
          <p>{t('请先让设备进入对应协议的接收模式，再开始发送。传输期间将暂停普通终端输入。')}</p>
          <div className="transfer-protocols">
            {(['xmodem', 'ymodem', 'zmodem'] as const).map((id) => (
              <button
                key={id}
                className={protocol === id ? 'selected' : ''}
                aria-pressed={protocol === id}
                onClick={() => setProtocol(id)}
              >
                <strong>{id.toUpperCase()}</strong>
                <small>
                  {id === 'xmodem'
                    ? t('兼容性好，单文件')
                    : id === 'ymodem'
                      ? t('携带文件名，1024 字节数据块')
                      : t('流式传输，需设备支持')}
                </small>
                {protocol === id && <Check size={15} />}
              </button>
            ))}
          </div>
        </div>
        <footer className="modal-footer">
          <button className="button secondary" onClick={onClose}>
            {t('取消')}{' '}
          </button>
          <button className="button primary" onClick={() => onSend(protocol)}>
            {t('开始发送')}{' '}
          </button>
        </footer>
      </section>
    </div>
  );
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function TransferStatusRow({
  tab,
  label,
  onCancel,
}: {
  tab: SessionView;
  label: string;
  onCancel: () => void;
}) {
  const transfer = tab.transfer!;
  const [now, setNow] = useState(Date.now());
  const active = transfer.status === 'transferring' || transfer.status === 'waiting';
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [active]);
  const elapsedMs = transfer.elapsedMs ?? Math.max(0, now - (transfer.startedAt ?? now));
  const rate =
    transfer.bytesPerSecond ?? Math.round((transfer.transferred * 1000) / Math.max(1, elapsedMs));
  const percent =
    transfer.status === 'completed'
      ? 100
      : transfer.total
        ? Math.min(100, Math.floor((transfer.transferred / transfer.total) * 100))
        : 0;
  const elapsedSeconds = Math.floor(elapsedMs / 1000);
  const elapsed = [
    Math.floor(elapsedSeconds / 3600),
    Math.floor((elapsedSeconds % 3600) / 60),
    elapsedSeconds % 60,
  ]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
  const stateText =
    transfer.status === 'completed'
      ? t('已完成')
      : transfer.status === 'failed'
        ? t('失败')
        : transfer.status === 'waiting'
          ? t('等待接收')
          : t('传输中');
  return (
    <div
      className={`transfer-progress${transfer.status ? ` ${transfer.status}` : ''}`}
      role="status"
      style={{ '--transfer-percent': `${percent}%` } as CSSProperties}
    >
      <FileText size={18} />
      <strong>{label}</strong>
      <span className="transfer-file-name" title={transfer.fileName}>
        {transfer.direction === 'upload' ? t('上传') : t('下载')} · {transfer.fileName}
      </span>
      <span className="transfer-stat transfer-percent">{percent}%</span>
      <span className="transfer-stat">
        {formatBytes(transfer.transferred)} / {formatBytes(transfer.total)}
      </span>
      <span className="transfer-stat">{formatBytes(rate)}/sec</span>
      <span className="transfer-stat">{elapsed}</span>
      <span className="transfer-stat transfer-errors">{transfer.errors ?? 0} Errors</span>
      <span className="transfer-state">{stateText}</span>
      {active && (
        <button onClick={onCancel} title={t('取消传输 (Ctrl+C)')}>
          {t('取消 (Ctrl+C)')}{' '}
        </button>
      )}
    </div>
  );
}

function fuzzyMatch(value: string, query: string) {
  let index = 0;
  const haystack = value.toLocaleLowerCase();
  for (const character of query.toLocaleLowerCase()) {
    index = haystack.indexOf(character, index);
    if (index < 0) return false;
    index++;
  }
  return true;
}

function HistoryDialog({
  entries,
  activeShell,
  onClose,
  onUse,
  onFavorite,
  onDelete,
  onClear,
}: {
  entries: CommandHistoryEntry[];
  activeShell?: CommandHistoryEntry['shell'];
  onClose(): void;
  onUse(entry: CommandHistoryEntry, execute: boolean): Promise<void>;
  onFavorite(entry: CommandHistoryEntry): Promise<void>;
  onDelete(entry: CommandHistoryEntry): Promise<void>;
  onClear(): Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const [shell, setShell] = useState<string>(activeShell || 'all');
  const [cwd, setCwd] = useState('');
  const [date, setDate] = useState('all');
  const [status, setStatus] = useState('all');
  const [selected, setSelected] = useState(0);
  const filtered = useMemo(() => {
    const now = Date.now();
    const oldest = date === 'today' ? now - 86400000 : date === 'week' ? now - 604800000 : 0;
    return entries.filter((entry) => {
      if (query && !fuzzyMatch(`${entry.command} ${entry.cwd}`, query)) return false;
      if (shell !== 'all' && entry.shell !== shell) return false;
      if (cwd && !entry.cwd.toLocaleLowerCase().includes(cwd.toLocaleLowerCase())) return false;
      if (oldest && new Date(entry.timestamp).getTime() < oldest) return false;
      if (status === 'success' && entry.exitCode !== 0) return false;
      if (status === 'failed' && !(entry.exitCode !== undefined && entry.exitCode !== 0))
        return false;
      if (status === 'unknown' && entry.exitCode !== undefined) return false;
      return true;
    });
  }, [entries, query, shell, cwd, date, status]);
  useEffect(() => setSelected(0), [query, shell, cwd, date, status]);
  const choose = (execute: boolean) => {
    const entry = filtered[selected];
    if (entry) void onUse(entry, execute);
  };
  return (
    <div className="modal-backdrop history-backdrop">
      <section
        className="modal history-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('命令历史')}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onClose();
          else if (event.key === 'ArrowDown') {
            event.preventDefault();
            setSelected((value) => Math.min(filtered.length - 1, value + 1));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setSelected((value) => Math.max(0, value - 1));
          } else if (event.key === 'Enter') {
            event.preventDefault();
            choose(event.ctrlKey);
          }
        }}
      >
        <header className="modal-header">
          <div>
            <div className="eyebrow">COMMAND HISTORY</div>
            <h2>{t('命令历史')}</h2>
          </div>
          <button className="icon-button" aria-label={t('关闭历史')} onClick={onClose}>
            <X size={19} />
          </button>
        </header>
        <div className="history-search">
          <Search size={17} />
          <input
            autoFocus
            aria-label={t('搜索命令历史')}
            placeholder={t('模糊搜索命令或目录…')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="history-filters">
          <select
            aria-label={t('按 Shell 筛选')}
            value={shell}
            onChange={(e) => setShell(e.target.value)}
          >
            <option value="all">{t('全部 Shell')}</option>
            <option value="pwsh">PowerShell 7</option>
            <option value="powershell">Windows PowerShell</option>
            <option value="cmd">CMD</option>
            <option value="wsl">WSL</option>
            <option value="gitBash">Git Bash</option>
          </select>
          <input
            aria-label={t('按目录筛选')}
            placeholder={t('筛选目录')}
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
          />
          <select
            aria-label={t('按日期筛选')}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          >
            <option value="all">{t('全部日期')}</option>
            <option value="today">{t('最近 24 小时')}</option>
            <option value="week">{t('最近 7 天')}</option>
          </select>
          <select
            aria-label={t('按退出状态筛选')}
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="all">{t('全部状态')}</option>
            <option value="success">{t('成功')}</option>
            <option value="failed">{t('失败')}</option>
            <option value="unknown">{t('未知')}</option>
          </select>
        </div>
        <div className="history-list">
          {!filtered.length && <div className="history-empty">{t('没有匹配的历史命令')}</div>}
          {filtered.map((entry, index) => (
            <div
              className={'history-entry' + (index === selected ? ' selected' : '')}
              key={entry.id}
              onMouseEnter={() => setSelected(index)}
              onDoubleClick={() => void onUse(entry, false)}
            >
              <button
                className={'history-star' + (entry.favorite ? ' favorite' : '')}
                aria-label={entry.favorite ? t('取消收藏') : t('收藏')}
                onClick={() => void onFavorite(entry)}
              >
                <Star size={16} fill={entry.favorite ? 'currentColor' : 'none'} />
              </button>
              <div className="history-entry-main">
                <code>{entry.command}</code>
                <small title={entry.cwd}>
                  {entry.shell} · {entry.cwd || t('默认目录')} ·{' '}
                  {new Date(entry.timestamp).toLocaleString('zh-CN')}
                  {entry.exitCode === undefined
                    ? t(' · 状态未知')
                    : t(' · 退出码 {0}', entry.exitCode)}
                  {entry.accuracy === 'bestEffort' ? t(' · 可能不完整') : ''}
                </small>
              </div>
              <button
                className="history-delete"
                aria-label={t('删除历史')}
                onClick={() => void onDelete(entry)}
              >
                <Trash2 size={15} />
              </button>
            </div>
          ))}
        </div>
        <footer className="history-footer">
          <span>{t('Enter 填入 · Ctrl+Enter 直接执行 · ↑↓ 选择')}</span>
          <button
            className="button danger"
            disabled={!entries.length}
            onClick={() => void onClear()}
          >
            {t('清空历史')}{' '}
          </button>
        </footer>
      </section>
    </div>
  );
}

function LogSettingsDialog({
  settings,
  onClose,
  onSave,
}: {
  settings: Settings;
  onClose(): void;
  onSave(settings: Settings): Promise<void>;
}) {
  const [enabled, setEnabled] = useState(settings.loggingEnabled);
  const [directory, setDirectory] = useState(settings.logDirectory);
  const [printEmptyLines, setPrintEmptyLines] = useState(settings.logPrintEmptyLines);
  const [dailyRotation, setDailyRotation] = useState(settings.logDailyRotation);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (settings.logDirectory) return;
    let mounted = true;
    void api
      .downloadsDirectory()
      .then((path) => {
        if (mounted) setDirectory((current) => current || path);
      })
      .catch((reason) => {
        if (mounted) setError(errorText(reason));
      });
    return () => {
      mounted = false;
    };
  }, [settings.logDirectory]);
  return (
    <div className="modal-backdrop">
      <form
        className="modal log-settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('日志设置')}
        onSubmit={(event) => {
          event.preventDefault();
          if (enabled && !directory) {
            setError(t('请先选择日志保存目录。'));
            return;
          }
          setBusy(true);
          void onSave({
            ...settings,
            loggingEnabled: enabled,
            logDirectory: directory,
            logPrintEmptyLines: printEmptyLines,
            logDailyRotation: dailyRotation,
            logTimestamp: 'datetime',
          }).catch((reason) => {
            setError(errorText(reason));
            setBusy(false);
          });
        }}
      >
        <header className="modal-header">
          <div>
            <div className="eyebrow">LOGGING</div>
            <h2>{t('日志设置')}</h2>
          </div>
          <button
            className="icon-button"
            type="button"
            aria-label={t('关闭日志设置')}
            onClick={onClose}
          >
            <X size={19} />
          </button>
        </header>
        <div className="log-settings-body">
          <div className="log-options-row">
            <label className="checkbox log-record-toggle">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              {t('保存日志')}{' '}
            </label>
            <label className="checkbox log-record-toggle">
              <input
                type="checkbox"
                checked={printEmptyLines}
                onChange={(event) => setPrintEmptyLines(event.target.checked)}
              />
              {t('在日志中保留空行')}{' '}
            </label>
            <label className="checkbox log-record-toggle">
              <input
                type="checkbox"
                checked={dailyRotation}
                onChange={(event) => setDailyRotation(event.target.checked)}
              />
              {t('每日零点新建日志')}{' '}
            </label>
          </div>
          <Field label={t('日志保存位置')}>
            <div className="log-directory-control">
              <input
                aria-label={t('日志保存位置')}
                readOnly
                value={directory}
                placeholder={t('请选择日志保存目录')}
                title={directory}
              />
              <button
                className="button secondary"
                type="button"
                onClick={() => {
                  void api
                    .pickLogDirectory()
                    .then((selected) => selected && setDirectory(selected))
                    .catch((reason) => setError(errorText(reason)));
                }}
              >
                {t('选择目录…')}{' '}
              </button>
            </div>
          </Field>
          {error && <div className="form-error">{error}</div>}
        </div>
        <footer className="modal-footer">
          <button className="button secondary" type="button" onClick={onClose} disabled={busy}>
            {t('取消')}{' '}
          </button>
          <button className="button primary" type="submit" disabled={busy}>
            {busy ? t('保存中…') : t('保存设置')}
          </button>
        </footer>
      </form>
    </div>
  );
}

function SettingsDialog({
  settings,
  onLanguageChange,
  wallpaperData,
  onApplyTheme,
  onClose,
  onSave,
}: {
  settings: Settings;
  onLanguageChange(language: Settings['uiLanguage']): Promise<void>;
  wallpaperData: string;
  onClose(): void;
  onSave(settings: Settings, wallpaperData: string): Promise<void>;
  onApplyTheme(settings: ThemeSettings): Promise<Settings>;
}) {
  const [value, setValue] = useState(settings);
  const [colorsOpen, setColorsOpen] = useState(false);
  const preview = resolveAppearance(value).terminal;
  const [wallpaperPreview, setWallpaperPreview] = useState(wallpaperData);
  const [wallpaperExpanded, setWallpaperExpanded] = useState(false);
  const [zmodemExpanded, setZmodemExpanded] = useState(false);
  const [downloadsPath, setDownloadsPath] = useState('');
  const [keywordExpanded, setKeywordExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    void api
      .downloadsDirectory()
      .then(setDownloadsPath)
      .catch((reason) => setError(errorText(reason)));
  }, []);
  if (colorsOpen)
    return (
      <Suspense fallback={<div className="modal-loading">{t('正在打开颜色设置…')}</div>}>
        <ThemeColorsDialog
          settings={value}
          onClose={() => setColorsOpen(false)}
          onSave={async (patch) => {
            const saved = await onApplyTheme(patch);
            setValue((current) => ({
              ...current,
              terminalTheme: saved.terminalTheme,
              themeOverrides: saved.themeOverrides,
              customThemes: saved.customThemes,
            }));
            setColorsOpen(false);
          }}
        />
      </Suspense>
    );
  return (
    <div className="modal-backdrop">
      <form
        className="modal settings-dialog"
        role="dialog"
        aria-modal="true"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          void onSave(value, wallpaperPreview).catch((e) => {
            setError(errorText(e));
            setBusy(false);
          });
        }}
      >
        <header className="modal-header">
          <div>
            <div className="eyebrow">PREFERENCES</div>
            <h2>{t('偏好设置')}</h2>
          </div>
          <button
            className="icon-button"
            type="button"
            aria-label={t('关闭设置')}
            onClick={onClose}
          >
            <X size={19} />
          </button>
        </header>
        <div className="settings-body">
          <Field label={t('界面语言')}>
            <select
              aria-label={t('界面语言')}
              value={value.uiLanguage}
              onChange={(event) => {
                const uiLanguage = event.target.value as Settings['uiLanguage'];
                const previous = value.uiLanguage;
                setValue((current) => ({ ...current, uiLanguage }));
                void onLanguageChange(uiLanguage).catch((reason) => {
                  setValue((current) =>
                    current.uiLanguage === uiLanguage
                      ? { ...current, uiLanguage: previous }
                      : current,
                  );
                  setError(errorText(reason));
                });
              }}
            >
              <option value="system">{t('跟随系统')}</option>
              <option value="zh-CN">简体中文</option>
              <option value="en">English</option>
            </select>
          </Field>
          <div className="settings-font-row">
            <Field label={t('终端字体')}>
              <select
                value={value.fontFamily}
                required
                onChange={(e) => setValue({ ...value, fontFamily: e.target.value })}
              >
                <option value="Cascadia Mono, Consolas, monospace">
                  {t('Cascadia Mono（回退 Consolas）')}{' '}
                </option>
                <option value="Consolas, monospace">Consolas</option>
                <option value="Courier, monospace">Courier</option>
                <option value="Courier New, monospace">Courier New</option>
                <option value="JetBrains Mono, Consolas, monospace">JetBrains Mono</option>
                <option value="Fira Code, Consolas, monospace">Fira Code</option>
                <option value="Source Code Pro, Consolas, monospace">Source Code Pro</option>
                <option value="IBM Plex Mono, Consolas, monospace">IBM Plex Mono</option>
                <option value="Lucida Console, Consolas, monospace">Lucida Console</option>
              </select>
            </Field>
            <Field label={t('字号')}>
              <input
                type="number"
                min={10}
                max={32}
                value={value.fontSize}
                onChange={(e) => setValue({ ...value, fontSize: Number(e.target.value) })}
              />
            </Field>
          </div>
          <div className="settings-buffer-card">
            <Field label={t('终端缓冲行数')}>
              <input
                type="number"
                min={0}
                max={100000}
                value={value.scrollbackLines}
                onChange={(e) => setValue({ ...value, scrollbackLines: Number(e.target.value) })}
              />
              <small className="field-hint">
                {t('默认 5,000 行，最大 100,000 行；数值越大占用内存越多。')}{' '}
              </small>
            </Field>
          </div>
          <div className="settings-theme-group">
            <div className="settings-theme-selector">
              <Field label={t('终端主题')}>
                <select
                  value={value.terminalTheme}
                  onChange={(e) => setValue({ ...value, terminalTheme: e.target.value as ThemeId })}
                >
                  {themeOptions(value).map(({ id, name, custom, modified }) => (
                    <option key={id} value={id}>
                      {name}
                      {custom ? t('（自定义）') : modified ? t('（已自定义）') : ''}
                    </option>
                  ))}
                </select>
              </Field>
              <button
                className="button secondary customize-theme-button"
                type="button"
                onClick={() => setColorsOpen(true)}
              >
                {t('自定义颜色…')}{' '}
              </button>
            </div>
            <div
              className="font-preview"
              style={{
                fontFamily: value.fontFamily,
                fontSize: value.fontSize,
                background: preview.background,
                color: preview.foreground,
              }}
            >
              <span style={{ color: preview.green }}>shellxu</span> ~ ${' '}
              <span style={{ color: preview.blue }}>echo</span>{' '}
              <span style={{ color: preview.yellow }}>{t('你好，世界')}</span>
              <br />
              <small style={{ color: preview.foreground }}>0123456789 ABCDEFG abcdefg</small>
            </div>
          </div>
          <section className="wallpaper-settings zmodem-settings">
            <button
              type="button"
              className="settings-disclosure"
              aria-label={zmodemExpanded ? t('收起 ZMODEM 默认目录') : t('展开 ZMODEM 默认目录')}
              aria-expanded={zmodemExpanded}
              onClick={() => setZmodemExpanded((expanded) => !expanded)}
            >
              <span>
                <strong>{t('ZMODEM 默认目录')}</strong>
                <small className="zmodem-note">{t('SSH 终端运行 rz / sz 时使用')}</small>
              </span>
              <ChevronDown size={16} className={zmodemExpanded ? 'expanded' : ''} />
            </button>
            {zmodemExpanded &&
              (['zmodemUploadDirectory', 'zmodemDownloadDirectory'] as const).map((key) => (
                <div className="wallpaper-heading" key={key}>
                  <div className="wallpaper-path" title={value[key] || downloadsPath}>
                    <span>{key === 'zmodemUploadDirectory' ? t('上传目录') : t('下载目录')}</span>
                    {value[key] || downloadsPath || t('正在获取下载目录…')}
                  </div>
                  <div className="wallpaper-actions">
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => {
                        void api
                          .pickTransferDirectory()
                          .then((directory) => {
                            if (directory) setValue({ ...value, [key]: directory });
                          })
                          .catch((e) => setError(errorText(e)));
                      }}
                    >
                      {key === 'zmodemUploadDirectory' ? t('选择上传目录') : t('选择下载目录')}
                    </button>
                    {value[key] && (
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => setValue({ ...value, [key]: '' })}
                      >
                        {t('默认')}{' '}
                      </button>
                    )}
                  </div>
                </div>
              ))}
          </section>
          <section className="wallpaper-settings">
            <button
              type="button"
              className="settings-disclosure"
              aria-label={wallpaperExpanded ? t('收起全局壁纸设置') : t('展开全局壁纸设置')}
              aria-expanded={wallpaperExpanded}
              onClick={() => setWallpaperExpanded((expanded) => !expanded)}
            >
              <span>
                <strong>{t('全局壁纸')}</strong>
                <small>{t('应用到菜单、会话区和终端背景，最大 20 MB。')}</small>
              </span>
              <ChevronDown size={16} className={wallpaperExpanded ? 'expanded' : ''} />
            </button>
            {wallpaperExpanded && (
              <>
                <div className="wallpaper-heading">
                  <span className="wallpaper-path" title={value.wallpaperPath}>
                    {value.wallpaperPath || t('未设置壁纸')}
                  </span>
                  <div className="wallpaper-actions">
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => {
                        void api
                          .pickWallpaper()
                          .then((selected) => {
                            if (!selected) return;
                            setValue({ ...value, wallpaperPath: selected.path });
                            setWallpaperPreview(selected.dataUrl);
                          })
                          .catch((e) => setError(errorText(e)));
                      }}
                    >
                      {t('选择壁纸')}{' '}
                    </button>
                    {value.wallpaperPath && (
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => {
                          setValue({ ...value, wallpaperPath: '' });
                          setWallpaperPreview('');
                        }}
                      >
                        {t('清除')}{' '}
                      </button>
                    )}
                  </div>
                </div>
                {wallpaperPreview && (
                  <div
                    className="wallpaper-preview"
                    style={{
                      backgroundImage: `url("${wallpaperPreview}")`,
                    }}
                  />
                )}
                <label className="wallpaper-opacity">
                  <span>{t('壁纸透明度')}</span>
                  <input
                    type="range"
                    aria-label={t('壁纸透明度')}
                    min={0}
                    max={100}
                    value={value.wallpaperOpacity}
                    onChange={(e) =>
                      setValue({ ...value, wallpaperOpacity: Number(e.target.value) })
                    }
                  />
                  <output>{value.wallpaperOpacity}%</output>
                </label>
              </>
            )}
          </section>
          <section className="keyword-settings keyword-highlights">
            <div className="keyword-settings-heading">
              <button
                type="button"
                className="settings-disclosure"
                aria-label={keywordExpanded ? t('收起关键词高亮设置') : t('展开关键词高亮设置')}
                aria-expanded={keywordExpanded}
                onClick={() => setKeywordExpanded((expanded) => !expanded)}
              >
                <span>
                  <strong>{t('关键词高亮')}</strong>
                  <small>{t('支持普通文本和 JavaScript 正则表达式，最多 30 条。')}</small>
                </span>
                <ChevronDown size={16} className={keywordExpanded ? 'expanded' : ''} />
              </button>
              {keywordExpanded && (
                <button
                  type="button"
                  disabled={value.keywordRules.length >= 30}
                  onClick={() =>
                    setValue({
                      ...value,
                      keywordRules: [
                        ...value.keywordRules,
                        {
                          id: crypto.randomUUID(),
                          pattern: t('关键词'),
                          color: '#73a7ff',
                          regex: false,
                          caseSensitive: false,
                          enabled: true,
                        },
                      ],
                    })
                  }
                >
                  <Plus size={14} />
                  {t('添加规则')}{' '}
                </button>
              )}
            </div>
            {keywordExpanded && (
              <div className="keyword-rule-list">
                {value.keywordRules.map((rule, index) => {
                  const update = (patch: Partial<typeof rule>) =>
                    setValue({
                      ...value,
                      keywordRules: value.keywordRules.map((item, itemIndex) =>
                        itemIndex === index ? { ...item, ...patch } : item,
                      ),
                    });
                  return (
                    <div
                      className={'keyword-rule' + (rule.enabled ? '' : ' disabled')}
                      key={rule.id}
                    >
                      <input
                        type="checkbox"
                        aria-label={t('启用关键词规则 {0}', index + 1)}
                        checked={rule.enabled}
                        onChange={(e) => update({ enabled: e.target.checked })}
                      />
                      <input
                        aria-label={t('关键词规则 {0}', index + 1)}
                        value={rule.pattern}
                        maxLength={200}
                        onChange={(e) => update({ pattern: e.target.value })}
                      />
                      <input
                        className="keyword-color"
                        type="color"
                        aria-label={t('关键词颜色 {0}', index + 1)}
                        value={rule.color}
                        onChange={(e) => update({ color: e.target.value })}
                      />
                      <label title={t('将内容作为正则表达式匹配')}>
                        <input
                          type="checkbox"
                          checked={rule.regex}
                          onChange={(e) => update({ regex: e.target.checked })}
                        />
                        {t('正则')}{' '}
                      </label>
                      <label title={t('区分字母大小写')}>
                        <input
                          type="checkbox"
                          checked={rule.caseSensitive}
                          onChange={(e) => update({ caseSensitive: e.target.checked })}
                        />
                        Aa
                      </label>
                      <button
                        type="button"
                        aria-label={t('删除关键词规则 {0}', index + 1)}
                        onClick={() =>
                          setValue({
                            ...value,
                            keywordRules: value.keywordRules.filter(
                              (_, itemIndex) => itemIndex !== index,
                            ),
                          })
                        }
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
          {error && <div className="form-error">{error}</div>}
        </div>
        <footer className="modal-footer">
          <button className="button secondary" type="button" onClick={onClose}>
            {t('取消')}{' '}
          </button>
          <button className="button primary" type="submit" disabled={busy}>
            <Check size={15} />
            {t('保存设置')}{' '}
          </button>
        </footer>
      </form>
    </div>
  );
}
