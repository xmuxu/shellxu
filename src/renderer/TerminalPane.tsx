import { t } from '../shared/uiLanguage';
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { ArrowDown, ArrowUp, Search, X } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';
import type { SessionView, Settings } from '../shared/model';
import { api, errorText } from './api';
import { themedKeywordRules } from './terminalThemes';
import { resolveAppearance, themeConfigurationKey } from './themeAppearance';
import { KeywordHighlighter } from './keywordHighlighter';

// Keep command names such as debug_wifi_status together while punctuation
// and whitespace split words on double click.
const wordSeparators =
  Array.from({ length: 95 }, (_, index) => String.fromCharCode(index + 32))
    .filter((character) => !/[A-Za-z0-9_]/.test(character))
    .join('') + '\t\u00a0，。！？；：“”‘’（）【】《》、·—…';

const quoteLocalPath = (
  value: string,
  shell: 'pwsh' | 'powershell' | 'cmd' | 'wsl' | 'gitBash',
) => {
  if (shell === 'pwsh' || shell === 'powershell') return `'${value.replaceAll("'", "''")}'`;
  if (shell === 'cmd') return `"${value}"`;
  const path = value
    .replace(
      /^([A-Za-z]):\\/,
      (_, drive: string) => `${shell === 'wsl' ? '/mnt' : ''}/${drive.toLowerCase()}/`,
    )
    .replaceAll('\\', '/');
  return `'${path.replaceAll("'", `'\\''`)}'`;
};

export interface TerminalHandle {
  clear(): void;
  search(): void;
  focus(): void;
  resumeFollowing(): void;
  paste(): void;
  selectAll(): void;
  copySelection(): boolean;
}
export default forwardRef<
  TerminalHandle,
  {
    session: SessionView;
    secret?: string;
    settings: Settings;
    splitRight: boolean;
    active: boolean;
    visible: boolean;
    autoConnect: boolean;
    style?: CSSProperties;
    onActivate(): void;
    onError(message: string): void;
    onFileDrop(file: { path: string; name: string; size: number }): void;
    onHistory(): void;
  }
>(function TerminalPane(
  {
    session,
    secret,
    settings,
    splitRight,
    active,
    visible,
    autoConnect,
    style,
    onActivate,
    onError,
    onFileDrop,
    onHistory,
  },
  ref,
) {
  const container = useRef<HTMLDivElement>(null);
  const appearance = useMemo(() => resolveAppearance(settings), [themeConfigurationKey(settings)]);
  const terminal = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const keywordHighlighter = useRef<KeywordHighlighter | null>(null);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState(true);
  const [zoom, setZoom] = useState(settings.fontSize);
  const [scrolledBack, setScrolledBack] = useState(false);
  const scrolledBackRef = useRef(false);
  const updateScrolledBack = (value: boolean) => {
    if (scrolledBackRef.current === value) return;
    scrolledBackRef.current = value;
    setScrolledBack(value);
  };
  const [dragging, setDragging] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const state = useRef(session.state);
  state.current = session.state;
  const previousState = useRef(session.state);
  const reconnectPending = useRef(false);
  const hasConnected = useRef(session.state === 'connected');
  const activeRef = useRef(active);
  activeRef.current = active;
  const connectStarted = useRef(false);
  const errorCallback = useRef(onError);
  errorCallback.current = onError;
  const copyOnSelectRef = useRef(settings.copyOnSelect);
  copyOnSelectRef.current = settings.copyOnSelect;
  const keywordRules = useMemo(
    () => themedKeywordRules(settings.keywordRules, appearance.base),
    [JSON.stringify(settings.keywordRules), appearance.base],
  );
  const selectionTimer = useRef<number | undefined>(undefined);
  const mouseSelecting = useRef(false);
  const clipboardWriteQueue = useRef<Promise<void>>(Promise.resolve());
  const writeClipboard = (text: string) => {
    clipboardWriteQueue.current = clipboardWriteQueue.current
      .catch(() => {})
      .then(() => api.clipboardWrite(text))
      .catch((error) => errorCallback.current(errorText(error)));
  };
  const paste = async (text?: string) => {
    if (state.current !== 'connected') return;
    try {
      const value = text ?? (await api.clipboardRead());
      if (value.length > 1024 * 1024) throw new Error(t('单次粘贴最多支持 1 MB 文本'));
      if (await api.confirmPaste(value)) {
        terminal.current?.clearSelection();
        terminal.current?.paste(value);
      }
    } catch (e) {
      errorCallback.current(errorText(e));
    }
  };
  useImperativeHandle(ref, () => ({
    clear: () => terminal.current?.clear(),
    focus: () => terminal.current?.focus(),
    resumeFollowing: () => {
      terminal.current?.scrollToBottom();
      updateScrolledBack(false);
    },
    search: () => setSearching(true),
    paste: () => {
      void paste();
    },
    selectAll: () => terminal.current?.selectAll(),
    copySelection: () => {
      const term = terminal.current;
      if (!term?.hasSelection()) return false;
      writeClipboard(term.getSelection());
      return true;
    },
  }));
  useEffect(() => {
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily: settings.fontFamily,
      fontSize: settings.fontSize,
      lineHeight: 1.2,
      letterSpacing: 0,
      wordSeparator: wordSeparators,
      altClickMovesCursor: false,
      scrollback: settings.scrollbackLines,
      allowProposedApi: true,
      allowTransparency: true,
      ignoreBracketedPasteMode: true,
      disableStdin: true,
      theme: settings.wallpaperPath
        ? { ...appearance.terminal, background: '#00000000' }
        : appearance.terminal,
    });
    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.open(container.current!);
    if (session.profile.kind === 'serial') term.write('\x1b[?45h');
    const highlighter = new KeywordHighlighter(term, keywordRules);
    keywordHighlighter.current = highlighter;
    highlighter.setVisible(visible);
    terminal.current = term;
    fit.current = fitAddon;
    search.current = searchAddon;
    const report = (e: unknown) => errorCallback.current(errorText(e));
    const updateSelectionVisibility = () => {
      const range = term.getSelectionPosition();
      const first = term.buffer.active.viewportY;
      // xterm 5.5's DOM renderer resets offscreen selection coordinates to zero
      // and can paint a phantom first-row rectangle. Keep the native selection
      // intact for copying and scrolling back, and only suppress that overlay.
      container.current?.classList.toggle(
        'selection-outside-viewport',
        Boolean(range && (range.start.y >= first + term.rows || range.end.y < first)),
      );
    };
    const ime = {
      composing: false,
      start: 0,
      latinDraft: '',
      endedAt: 0,
      shiftHandled: false,
      shiftDown: false,
      lastNativeData: '',
      nativeCount: 0,
      nativeAtShift: 0,
      pending: '',
      forced: '',
      timer: 0,
    };
    const isLatinDraft = (value: string) => /^[A-Za-z][A-Za-z0-9_']*$/.test(value);
    const rememberLatinDraft = (value: string) => {
      if (isLatinDraft(value)) ime.latinDraft = value;
    };
    const sendInput = (data: string) => {
      void api.write(session.id, data).catch(report);
    };
    const input = term.onData((value) => {
      ime.lastNativeData = value;
      ime.nativeCount += 1;
      let data = value;
      if (ime.pending) {
        ime.pending = '';
        window.clearTimeout(ime.timer);
      } else if (ime.forced && data.startsWith(ime.forced)) {
        data = data.slice(ime.forced.length);
        ime.forced = '';
      }
      // A native IME commit wins over our delayed Shift fallback. In particular,
      // do not reuse a previous pinyin draft after selecting a Chinese candidate.
      if (value) {
        ime.latinDraft = '';
        ime.endedAt = 0;
      }
      if (data) sendInput(data);
    });
    const textarea = term.textarea!;
    const compositionStart = () => {
      ime.composing = true;
      ime.start = textarea.value.length;
      ime.latinDraft = '';
      ime.endedAt = 0;
      ime.shiftHandled = false;
      ime.pending = '';
      ime.forced = '';
      window.clearTimeout(ime.timer);
    };
    const compositionUpdate = (event: CompositionEvent) => {
      rememberLatinDraft(event.data);
      // Some Windows IMEs report a converted candidate in event.data while
      // retaining the raw pinyin in xterm's hidden textarea.
      rememberLatinDraft(textarea.value.slice(ime.start));
      rememberLatinDraft(textarea.value);
    };
    const compositionEnd = (event: CompositionEvent) => {
      rememberLatinDraft(event.data);
      rememberLatinDraft(textarea.value.slice(ime.start));
      if (event.data && !isLatinDraft(event.data)) ime.latinDraft = '';
      ime.composing = false;
      ime.endedAt = performance.now();
    };
    const compositionInput = (event: Event) => {
      if (!ime.composing) return;
      rememberLatinDraft((event as InputEvent).data || '');
      rememberLatinDraft(textarea.value.slice(ime.start));
      rememberLatinDraft(textarea.value);
    };
    const queueShiftRecovery = (candidate: string) => {
      if (!isLatinDraft(candidate) || ime.pending || ime.shiftHandled) return;
      // A normal shifted key may already have been sent by xterm on keydown.
      if (ime.nativeCount > ime.nativeAtShift && ime.lastNativeData === candidate) return;
      ime.pending = candidate;
      ime.shiftHandled = true;
      window.clearTimeout(ime.timer);
      ime.timer = window.setTimeout(() => {
        if (ime.pending !== candidate) return;
        ime.pending = '';
        ime.latinDraft = '';
        ime.endedAt = 0;
        ime.forced = candidate;
        sendInput(candidate);
        ime.timer = window.setTimeout(() => (ime.forced = ''), 250);
      }, 60);
    };
    const shiftBeforeInput = (event: Event) => {
      const inputEvent = event as InputEvent;
      if (
        event.target !== textarea ||
        !ime.shiftDown ||
        term.options.disableStdin ||
        inputEvent.inputType !== 'insertText'
      )
        return;
      // Sogou can commit its raw pinyin as insertText on Shift without any
      // composition events. xterm 5.5 ignores that input after Shift keydown.
      queueShiftRecovery(inputEvent.data || '');
    };
    const shiftCommit = (event: KeyboardEvent) => {
      if (
        event.key !== 'Shift' ||
        event.repeat ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        document.activeElement !== textarea ||
        term.options.disableStdin
      )
        return;
      if (event.type === 'keydown') {
        if (!ime.composing && !ime.pending) ime.shiftHandled = false;
        ime.shiftDown = true;
        ime.nativeAtShift = ime.nativeCount;
      }
      if (event.type === 'keyup') ime.shiftDown = false;
      if (
        (!ime.composing && (!ime.endedAt || performance.now() - ime.endedAt > 500)) ||
        ime.shiftHandled
      )
        return;
      const textareaDraft = textarea.value.slice(ime.start);
      const candidate = ime.latinDraft || (isLatinDraft(textareaDraft) ? textareaDraft : '');
      if (!candidate || ime.forced) return;
      // Sogou may end composition before Shift reaches the textarea, or only
      // deliver the Shift keyup. Wait for xterm's native commit before recovery.
      queueShiftRecovery(candidate);
    };
    const clearComposition = () => {
      // xterm clears its textarea on blur, but its composition view can stay
      // active if Windows does not send compositionend during a focus change.
      if (ime.composing) textarea.dispatchEvent(new CompositionEvent('compositionend'));
      ime.composing = false;
      ime.latinDraft = '';
      ime.endedAt = 0;
      ime.shiftHandled = false;
      ime.shiftDown = false;
      ime.pending = '';
      ime.forced = '';
      window.clearTimeout(ime.timer);
    };
    textarea.addEventListener('compositionstart', compositionStart);
    textarea.addEventListener('compositionupdate', compositionUpdate);
    textarea.addEventListener('compositionend', compositionEnd);
    textarea.addEventListener('input', compositionInput);
    textarea.addEventListener('blur', clearComposition);
    window.addEventListener('beforeinput', shiftBeforeInput, true);
    window.addEventListener('keydown', shiftCommit, true);
    window.addEventListener('keyup', shiftCommit, true);
    const resize = term.onResize(({ cols, rows }) => {
      updateSelectionVisibility();
      void api.resize(session.id, Math.min(cols, 1000), Math.min(rows, 500)).catch(report);
    });
    const selection = term.onSelectionChange(() => {
      updateSelectionVisibility();
      if (!copyOnSelectRef.current) return;
      const text = term.getSelection();
      if (selectionTimer.current !== undefined) window.clearTimeout(selectionTimer.current);
      if (text && !mouseSelecting.current)
        selectionTimer.current = window.setTimeout(() => {
          selectionTimer.current = undefined;
          writeClipboard(text);
        }, 35);
    });
    const mouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || !container.current?.contains(event.target as Node)) return;
      mouseSelecting.current = true;
      if (selectionTimer.current !== undefined) {
        window.clearTimeout(selectionTimer.current);
        selectionTimer.current = undefined;
      }
      // xterm's native rectangular selection uses Alt. Translate Ctrl+drag at
      // the DOM boundary so rendering, wide characters and copying stay native.
      if (
        event.ctrlKey &&
        !event.altKey &&
        event.target instanceof Element &&
        !event.target.closest('.xterm-link-layer')
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        event.target.dispatchEvent(
          new MouseEvent('mousedown', {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: event.clientX,
            clientY: event.clientY,
            screenX: event.screenX,
            screenY: event.screenY,
            button: 0,
            buttons: event.buttons,
            detail: 1,
            altKey: true,
            shiftKey: term.modes.mouseTrackingMode !== 'none',
          }),
        );
      }
    };
    const mouseUp = () => {
      if (!mouseSelecting.current) return;
      mouseSelecting.current = false;
      if (!copyOnSelectRef.current) return;
      requestAnimationFrame(() => {
        const selected = term.getSelection();
        if (selected) writeClipboard(selected);
      });
    };
    const scroll = term.onScroll((viewportY) => {
      updateSelectionVisibility();
      updateScrolledBack(viewportY < term.buffer.active.baseY);
      highlighter.refresh();
    });
    // xterm owns the scroll position. DOM scroll events can arrive after a
    // buffer update and report stale geometry while output is still arriving.
    const parsed = term.onWriteParsed(() => {
      updateSelectionVisibility();
      highlighter.refresh();
    });
    const links =
      session.profile.kind === 'local'
        ? term.registerLinkProvider({
            provideLinks(lineNumber, callback) {
              const line =
                term.buffer.active.getLine(lineNumber - 1)?.translateToString(true) || '';
              const expression = /https?:\/\/[^\s<>'"]+|[A-Za-z]:\\[^\r\n<>|"]+/g;
              callback(
                [...line.matchAll(expression)].map((match) => ({
                  text: match[0].trimEnd(),
                  range: {
                    start: { x: (match.index || 0) + 1, y: lineNumber },
                    end: { x: (match.index || 0) + match[0].trimEnd().length, y: lineNumber },
                  },
                  decorations: { pointerCursor: true, underline: true },
                  activate(event, text) {
                    if (!event.ctrlKey) return;
                    const action = /^https?:\/\//i.test(text)
                      ? api.openExternal(text)
                      : api.openPath(text);
                    void action.catch(report);
                  },
                })),
              );
            },
          })
        : undefined;
    const unsubscribe = api.onEvent(
      (event) => {
        if (event.type === 'data' && event.id === session.id) {
          const size = event.data.length;
          term.write(event.data, () => api.ack(session.id, size));
        }
        if (event.type === 'state' && event.session.id === session.id) {
          term.options.disableStdin =
            event.session.state !== 'connected' ||
            Boolean(event.session.transfer) ||
            Boolean(event.session.agentControl) ||
            !activeRef.current;
          if (
            event.session.state === 'connected' &&
            activeRef.current &&
            !event.session.agentControl
          )
            term.focus();
        }
      },
      { sessionId: session.id },
    );
    const pasteHandler = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      void paste(event.clipboardData?.getData('text/plain') || '');
    };
    container.current!.addEventListener('paste', pasteHandler, true);
    const contextMenuHandler = (event: MouseEvent) => {
      event.preventDefault();
      void paste();
    };
    let wheelRemainder = 0;
    const wheelHandler = (event: WheelEvent) => {
      if (!event.ctrlKey) {
        // Update xterm's logical viewport synchronously. Native scrollTop changes
        // can be overwritten by incoming output before the browser's scroll event.
        // Leave full-screen programs and mouse-reporting applications to xterm.
        if (term.buffer.active.type !== 'normal' || term.modes.mouseTrackingMode !== 'none') return;
        const screen = element.querySelector<HTMLElement>('.xterm-screen');
        const rowHeight = screen ? screen.clientHeight / term.rows : 0;
        if (!rowHeight || !event.deltaY) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const lines =
          event.deltaMode === 1
            ? event.deltaY
            : event.deltaMode === 2
              ? event.deltaY * term.rows
              : event.deltaY / rowHeight;
        if (Math.sign(lines) !== Math.sign(wheelRemainder)) wheelRemainder = 0;
        wheelRemainder += lines;
        const wholeLines = Math.trunc(wheelRemainder);
        wheelRemainder -= wholeLines;
        if (wholeLines) term.scrollLines(wholeLines);
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const next = Math.min(40, Math.max(8, term.options.fontSize! + (event.deltaY < 0 ? 1 : -1)));
      if (next === term.options.fontSize) return;
      term.options.fontSize = next;
      setZoom(next);
      requestAnimationFrame(() => fitAddon.fit());
    };
    container.current!.addEventListener('contextmenu', contextMenuHandler, true);
    container.current!.addEventListener('wheel', wheelHandler, { passive: false, capture: true });
    window.addEventListener('mousedown', mouseDown, true);
    window.addEventListener('mouseup', mouseUp);
    term.attachCustomKeyEventHandler((event) => {
      if (
        session.profile.kind === 'serial' &&
        !term.options.disableStdin &&
        (event.key === 'Backspace' || event.key === 'Delete') &&
        !event.altKey
      ) {
        event.preventDefault();
        if (event.type === 'keydown') {
          const useBs = (session.profile.backspace === 'BS') !== event.ctrlKey;
          void api.write(session.id, useBs ? '\b' : '\x7f').catch(report);
        }
        return false;
      }
      if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        if (event.type === 'keydown') term.selectAll();
        return false;
      }
      if (event.ctrlKey && event.shiftKey && ['C', 'V'].includes(event.key.toUpperCase())) {
        event.preventDefault();
        event.stopPropagation();
        if (event.type === 'keydown') {
          if (event.key.toUpperCase() === 'C') {
            if (term.hasSelection()) writeClipboard(term.getSelection());
          } else void paste();
        }
        return false;
      }
      if (event.ctrlKey && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        if (event.type === 'keydown') setSearching(true);
        return false;
      }
      if (
        session.profile.kind === 'local' &&
        event.ctrlKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'r'
      ) {
        event.preventDefault();
        if (event.type === 'keydown') onHistory();
        return false;
      }
      if (event.shiftKey && event.key === 'Insert') {
        event.preventDefault();
        if (event.type === 'keydown') void paste();
        return false;
      }
      return true;
    });
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (container.current?.clientWidth && container.current?.clientHeight) fitAddon.fit();
      });
    });
    observer.observe(container.current!);
    const element = container.current!;
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      if (selectionTimer.current !== undefined) window.clearTimeout(selectionTimer.current);
      element.removeEventListener('paste', pasteHandler, true);
      element.removeEventListener('contextmenu', contextMenuHandler, true);
      element.removeEventListener('wheel', wheelHandler, true);
      window.removeEventListener('mousedown', mouseDown, true);
      window.removeEventListener('mouseup', mouseUp);
      input.dispose();
      window.clearTimeout(ime.timer);
      textarea.removeEventListener('compositionstart', compositionStart);
      textarea.removeEventListener('compositionupdate', compositionUpdate);
      textarea.removeEventListener('compositionend', compositionEnd);
      textarea.removeEventListener('input', compositionInput);
      textarea.removeEventListener('blur', clearComposition);
      window.removeEventListener('beforeinput', shiftBeforeInput, true);
      window.removeEventListener('keydown', shiftCommit, true);
      window.removeEventListener('keyup', shiftCommit, true);
      resize.dispose();
      selection.dispose();
      scroll.dispose();
      parsed.dispose();
      links?.dispose();
      highlighter.dispose();
      keywordHighlighter.current = null;
      unsubscribe();
      term.dispose();
      terminal.current = null;
    };
  }, [session.id]);
  useEffect(() => {
    const term = terminal.current;
    if (!visible || !term || !container.current?.clientWidth || !container.current.clientHeight)
      return;
    fit.current?.fit();
    void api.resize(session.id, term.cols, term.rows).catch((error) => onError(errorText(error)));
    if (autoConnect && session.state === 'idle' && !connectStarted.current) {
      connectStarted.current = true;
      void api.connect(session.id, secret).catch((error) => onError(errorText(error)));
    }
  }, [visible, autoConnect, session.id, session.state, secret, onError]);
  useEffect(() => {
    if (terminal.current) {
      terminal.current.options.fontFamily = settings.fontFamily;
      terminal.current.options.fontSize = settings.fontSize;
      terminal.current.options.letterSpacing = 0;
      terminal.current.options.scrollback = settings.scrollbackLines;
      terminal.current.options.theme = settings.wallpaperPath
        ? { ...appearance.terminal, background: '#00000000' }
        : appearance.terminal;
      keywordHighlighter.current?.setRules(keywordRules);
      setZoom(settings.fontSize);
      if (active && visible) fit.current?.fit();
    }
  }, [
    settings.fontFamily,
    settings.fontSize,
    settings.scrollbackLines,
    appearance,
    settings.wallpaperPath,
    keywordRules,
  ]);
  useEffect(() => {
    // xterm measures glyph cells through canvas. A bundled font can finish
    // loading after the terminal opens, so measure and fit again when ready.
    const family = settings.fontFamily.split(',')[0].trim();
    if (!['JetBrains Mono', 'Fira Code', 'Source Code Pro', 'IBM Plex Mono'].includes(family))
      return;
    let cancelled = false;
    void document.fonts
      .load(`${settings.fontSize}px "${family}"`)
      .then(() => {
        if (cancelled || !terminal.current) return;
        terminal.current.options.fontFamily = settings.fontFamily;
        if (visible) fit.current?.fit();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [settings.fontFamily, settings.fontSize, visible]);
  useEffect(() => {
    keywordHighlighter.current?.setVisible(visible);
    if (active && visible) {
      const frame = requestAnimationFrame(() => {
        fit.current?.fit();
        terminal.current?.focus();
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [active, visible]);
  useEffect(() => {
    if (terminal.current)
      terminal.current.options.disableStdin =
        session.state !== 'connected' ||
        Boolean(session.transfer) ||
        Boolean(session.agentControl) ||
        !active;
  }, [active, session.state, session.transfer, session.agentControl]);
  useEffect(() => {
    const previous = previousState.current;
    previousState.current = session.state;
    if (
      hasConnected.current &&
      session.state === 'connecting' &&
      ['disconnected', 'failed'].includes(previous)
    )
      reconnectPending.current = true;
    const reconnectedDirectly =
      hasConnected.current && ['disconnected', 'failed'].includes(previous);
    if (session.state === 'connected' && (reconnectPending.current || reconnectedDirectly)) {
      reconnectPending.current = false;
      const term = terminal.current;
      if (session.profile.kind === 'serial') term?.write('\x0f\x1b(B\x1b)B');
      term?.write(t('\r\n\u001b[32m[ShellXu] 已重新建立连接。\u001b[0m\r\n'));
      requestAnimationFrame(() => {
        fit.current?.fit();
        term?.scrollToBottom();
        if (activeRef.current) term?.focus();
      });
    }
    if (session.state === 'connected') hasConnected.current = true;
    if (session.state === 'disconnected' && previous !== 'disconnected') {
      if (session.profile.kind === 'serial') terminal.current?.write('\x0f\x1b(B\x1b)B');
      terminal.current?.write(
        session.profile.kind === 'local'
          ? t(
              '\r\n\u001b[31m[ShellXu] 本地命令行已退出{0}，按回车键重新启动。\u001b[0m\r\n',
              session.exitCode === undefined ? '' : t('（退出码 {0}）', session.exitCode),
            )
          : t('\r\n\u001b[31m[ShellXu] 当前会话已经断开，按回车键重新连接。\u001b[0m\r\n'),
      );
    }
  }, [session.state]);
  useEffect(() => {
    if (searching) searchInput.current?.focus();
  }, [searching]);
  const find = (value: string, backwards = false) => {
    setQuery(value);
    if (!value) {
      search.current?.clearDecorations();
      setFound(true);
      return;
    }
    const result = backwards
      ? search.current?.findPrevious(value)
      : search.current?.findNext(value);
    setFound(Boolean(result));
  };
  return (
    <section
      className={
        'terminal-pane' +
        (active ? ' active' : '') +
        (visible ? ' visible' : '') +
        (splitRight ? ' split-right' : '')
      }
      data-scrolled-back={scrolledBack}
      aria-hidden={!visible}
      style={style}
      onMouseDown={onActivate}
      onDragEnter={(event) => {
        event.preventDefault();
        if (session.profile.kind === 'serial' || session.profile.kind === 'local')
          setDragging(true);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        if (event.dataTransfer)
          event.dataTransfer.dropEffect =
            session.profile.kind === 'serial' || session.profile.kind === 'local' ? 'copy' : 'none';
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        const profile = session.profile;
        if (profile.kind === 'ssh') return onError(t('SSH 会话暂不支持拖入本地路径'));
        if (session.state !== 'connected') return onError(t('请先连接会话'));
        const files = [...event.dataTransfer.files];
        if (!files.length) return;
        try {
          if (profile.kind === 'serial') {
            if (files.length !== 1) return onError(t('每次请拖入一个文件'));
            const path = api.filePath(files[0]);
            if (!path) throw new Error(t('无法读取本地文件路径'));
            onFileDrop({ path, name: files[0].name, size: files[0].size });
          } else {
            const value = files
              .map((file) => api.filePath(file))
              .filter(Boolean)
              .map((path) => quoteLocalPath(path, profile.shell))
              .join(' ');
            if (!value) throw new Error(t('无法读取本地路径'));
            void api.write(session.id, value).catch((error) => onError(errorText(error)));
          }
        } catch (error) {
          onError(errorText(error));
        }
      }}
    >
      {searching && (
        <div className="terminal-search">
          <Search size={15} />
          <input
            aria-label={t('终端内搜索')}
            ref={searchInput}
            placeholder={t('搜索终端内容…')}
            value={query}
            onChange={(e) => find(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') find(query, e.shiftKey);
              if (e.key === 'Escape') {
                setSearching(false);
                terminal.current?.focus();
              }
            }}
          />
          {!found && <small>{t('无匹配')}</small>}
          <button title={t('上一个')} onClick={() => find(query, true)}>
            <ArrowUp size={16} />
          </button>
          <button title={t('下一个')} onClick={() => find(query)}>
            <ArrowDown size={16} />
          </button>
          <button
            aria-label={t('关闭搜索')}
            onClick={() => {
              setSearching(false);
              search.current?.clearDecorations();
              terminal.current?.focus();
            }}
          >
            <X size={16} />
          </button>
        </div>
      )}
      {zoom !== settings.fontSize && <div className="terminal-zoom">{zoom}px</div>}
      {scrolledBack && (
        <button
          className="scroll-lock"
          onClick={() => {
            terminal.current?.scrollToBottom();
            updateScrolledBack(false);
            terminal.current?.focus();
          }}
        >
          {t('日志继续接收中 · 回到底部')}{' '}
        </button>
      )}
      {dragging && (
        <div className="terminal-drop-zone">
          {session.profile.kind === 'serial'
            ? t('松开发送文件到串口')
            : t('松开以插入引用后的本地路径')}
        </div>
      )}
      <div className="terminal-mount" ref={container} />
    </section>
  );
});
