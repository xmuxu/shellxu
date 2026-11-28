import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { FileUp, Play, Plus, Save, X } from 'lucide-react';
import type {
  AutomationRunEvent,
  AutomationScriptInfo,
  AutomationScriptLanguage,
  SessionView,
} from '../shared/model';
import { api, errorText } from './api';
import { automationOutputReducer, emptyAutomationOutput } from './automationOutput';

type Props = {
  sessions: SessionView[];
  sessionLabels: Record<string, string>;
  activeSessionId: string;
  preferredRunId?: string;
  minimumCommandIntervalMs: number;
  lastScript: string;
  onLastScriptChange(value: string): Promise<unknown>;
  onMinimumCommandIntervalChange(value: number): Promise<unknown>;
  onClose(): void;
};

const starterScript = `# PowerShell 5.1 脚本（Windows PowerShell）
# 变量赋值：设置最多查询次数
$maxChecks = 5

# 循环：依次发送状态查询
for ($i = 1; $i -le $maxChecks; $i++) {
  SendCommand "status $i"
  Write-Output "第 $i 次发送 status $i"

  # 等待：两次命令之间暂停 1 秒
  Start-Sleep -Milliseconds 1000

  # 条件判断与退出循环
  if ($i -ge 3) {
    Write-Output "已查询 3 次，退出循环"
    break
  }
}

# 退出：结束整个脚本
exit 0`;

export default function AutomationDialog({
  sessions,
  sessionLabels,
  activeSessionId,
  preferredRunId,
  minimumCommandIntervalMs,
  lastScript,
  onLastScriptChange,
  onMinimumCommandIntervalChange,
  onClose,
}: Props) {
  const eligible = useMemo(
    () =>
      sessions.filter(
        (session) =>
          session.state === 'connected' && ['ssh', 'serial'].includes(session.profile.kind),
      ),
    [sessions],
  );
  const [scripts, setScripts] = useState<AutomationScriptInfo[]>([]);
  const [name, setName] = useState('测试脚本');
  const [loadedName, setLoadedName] = useState('');
  const [content, setContent] = useState(starterScript);
  const [savedContent, setSavedContent] = useState('');
  const [targetId, setTargetId] = useState(
    eligible.some((session) => session.id === activeSessionId)
      ? activeSessionId
      : eligible[0]?.id || '',
  );
  const [intervalMs, setIntervalMs] = useState(String(minimumCommandIntervalMs));
  const [outputState, dispatchOutput] = useReducer(automationOutputReducer, emptyAutomationOutput);
  const runs = outputState.runs.filter((run) => run.status === 'running');
  const selectedRun = outputState.runs.find((run) => run.runId === outputState.selectedId);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(true);
  const [saveOutput, setSaveOutput] = useState(false);
  const outputElement = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const element = outputElement.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [selectedRun?.output, outputState.selectedId]);
  const disabled = busy;
  const needsSave = !loadedName || loadedName !== name || content !== savedContent;
  const runningSessionIds = new Set(runs.map((run) => run.sessionId));

  useEffect(() => {
    let mounted = true;
    void api
      .automationListScripts()
      .then(async (items) => {
        if (!mounted) return;
        setScripts(items);
        if (items.length) {
          const selected = items.find((item) => item.name === lastScript) || items[0];
          setName(selected.name);
          setLoadedName(selected.name);
          const text = await api.automationReadScript(selected.name, 'powershell');
          if (!mounted) return;
          setLoadedName(selected.name);
          setContent(text);
          setSavedContent(text);
        }
      })
      .catch((error) => {
        if (mounted) setMessage(errorText(error));
      })
      .finally(() => {
        if (mounted) setBusy(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    let mounted = true;
    let loading = true;
    const pending: AutomationRunEvent[] = [];
    let frame: ReturnType<typeof setTimeout> | undefined;
    const queued: AutomationRunEvent[] = [];
    const flush = () => {
      frame = undefined;
      if (mounted && queued.length) dispatchOutput({ type: 'events', events: queued.splice(0) });
    };
    const remove = api.onAutomationEvent((event) => {
      if (loading) pending.push(event);
      else {
        const previous = queued.at(-1);
        if (
          event.type === 'output' &&
          previous?.type === 'output' &&
          previous.runId === event.runId &&
          previous.source === event.source
        ) {
          previous.text = (previous.text + event.text).slice(-100_000);
          previous.outputCursor = event.outputCursor;
        } else queued.push(event);
        if (frame === undefined) frame = setTimeout(flush, 32);
      }
    });
    const replay = () => {
      loading = false;
      for (const event of pending) dispatchOutput({ type: 'event', event });
      pending.length = 0;
    };
    void api
      .automationStatus()
      .then((snapshot) => {
        if (!mounted) return;
        dispatchOutput({ type: 'load', runs: snapshot, preferredRunId, activeSessionId });
        replay();
      })
      .catch((error) => {
        if (!mounted) return;
        replay();
        setMessage(errorText(error));
      });
    return () => {
      mounted = false;
      if (frame !== undefined) clearTimeout(frame);
      remove();
    };
  }, []);

  const selectOutput = (runId: string) => {
    dispatchOutput({ type: 'select', runId });
    setMessage('');
  };

  useEffect(() => {
    if (!eligible.some((session) => session.id === targetId)) setTargetId(eligible[0]?.id || '');
  }, [eligible, targetId]);

  const chooseScript = async (key: string) => {
    setBusy(true);
    try {
      const scriptName = key;
      const text = await api.automationReadScript(scriptName, 'powershell');
      setName(scriptName);
      setLoadedName(scriptName);
      setContent(text);
      setSavedContent(text);
      await onLastScriptChange(scriptName);
      setMessage('');
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const saveCurrentScript = async () => {
    const savedName = name
      .trim()
      .replace(/\.ps1$/i, '')
      .trim();
    const existing = scripts.some(
      (script) => script.name.toLocaleLowerCase() === savedName.toLocaleLowerCase(),
    );
    if (existing && savedName.toLocaleLowerCase() !== loadedName.toLocaleLowerCase()) {
      const confirmed = await api.automationConfirmOverwrite(savedName, 'powershell');
      if (!confirmed) return undefined;
    }
    const next = await api.automationSaveScript(savedName, 'powershell', content);
    setSavedContent(content);
    setName(savedName);
    setLoadedName(savedName);
    setScripts(next);
    await onLastScriptChange(savedName);
    return savedName;
  };
  const save = async (asCopy = false) => {
    setBusy(true);
    try {
      if (asCopy || !loadedName || name !== loadedName) {
        const result = await api.automationSaveAs(name, content);
        if (!result) return;
        setSavedContent(content);
        setName(result.name);
        setLoadedName(result.name);
        setScripts(await api.automationListScripts());
        await onLastScriptChange(result.name);
        setMessage('脚本已保存');
      } else if (await saveCurrentScript()) setMessage('脚本已保存');
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    const saveOnShortcut = (event: KeyboardEvent) => {
      if (
        !event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        event.metaKey ||
        event.isComposing ||
        event.key.toLowerCase() !== 's'
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat && !busy && needsSave) void save();
    };
    window.addEventListener('keydown', saveOnShortcut, true);
    return () => window.removeEventListener('keydown', saveOnShortcut, true);
  });
  const importScript = async () => {
    setBusy(true);
    try {
      const imported = await api.automationImportScript();
      if (imported) {
        setName(imported.name);
        setLoadedName(imported.name);
        setContent(imported.content);
        setSavedContent(imported.content);
        setScripts(await api.automationListScripts());
        await onLastScriptChange(imported.name);
        setMessage('已打开脚本，保存时更新源文件');
      }
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const newScript = () => {
    setName('新建脚本');
    setLoadedName('');
    setContent(starterScript);
    setMessage('');
  };
  const runScript = async () => {
    if (needsSave) return;
    setBusy(true);
    setMessage('');
    try {
      await api.automationRunScript(
        loadedName,
        'powershell',
        targetId,
        Number(intervalMs),
        saveOutput,
      );
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const stopScript = async (runId: string) => {
    try {
      await api.automationStopScript(runId);
    } catch (error) {
      setMessage(errorText(error));
    }
  };
  const close = () => {
    onClose();
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && close()}
    >
      <section
        className="modal automation-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="自动化脚本"
      >
        <header className="modal-header">
          <div>
            <div className="eyebrow">AUTOMATION</div>
            <h2>自动化脚本</h2>
          </div>
          <button className="icon-button" aria-label="关闭自动化脚本" onClick={close}>
            <X size={17} />
          </button>
        </header>
        <div className="automation-toolbar">
          <select
            aria-label="脚本列表"
            value={loadedName || ''}
            onChange={(event) => {
              if (event.target.value) void chooseScript(event.target.value);
              else newScript();
            }}
          >
            <option value="">新脚本（未保存）</option>
            {scripts.map((script) => (
              <option key={script.name} value={script.name}>
                {script.name}.ps1 · PowerShell
              </option>
            ))}
          </select>
          <button className="button secondary compact" disabled={disabled} onClick={newScript}>
            <Plus size={14} /> 新建
          </button>
          <button
            className="button secondary compact"
            disabled={disabled}
            onClick={() => void importScript()}
          >
            <FileUp size={14} /> 导入
          </button>
          <button
            className="button secondary compact"
            disabled={disabled}
            onClick={() => void save()}
          >
            <Save size={14} />
            {loadedName &&
            loadedName ===
              name
                .trim()
                .replace(/\.ps1$/i, '')
                .trim()
              ? '保存'
              : '另存为'}
          </button>
          {loadedName && name === loadedName && (
            <button
              className="button secondary compact"
              disabled={disabled}
              onClick={() => void save(true)}
            >
              另存为
            </button>
          )}
        </div>
        <div className="automation-name-row">
          <label>脚本名称</label>
          <input
            aria-label="脚本名称"
            value={name}
            disabled={disabled}
            onChange={(event) => setName(event.target.value)}
          />
          <span>.ps1</span>
        </div>
        <textarea
          className="automation-editor"
          aria-label="PowerShell 脚本内容"
          spellCheck={false}
          value={content}
          disabled={disabled}
          onChange={(event) => setContent(event.target.value)}
        />
        <div className="automation-run-row">
          <label>
            目标会话
            <select
              aria-label="自动化脚本目标会话"
              value={targetId}
              disabled={disabled}
              onChange={(event) => setTargetId(event.target.value)}
            >
              {!eligible.length && <option value="">无已连接的 SSH/串口会话</option>}
              {eligible.map((session) => (
                <option
                  key={session.id}
                  value={session.id}
                  disabled={runningSessionIds.has(session.id)}
                >
                  {sessionLabels[session.id] || session.profile.name}
                  {' · '}
                  {session.profile.kind === 'serial'
                    ? session.profile.path
                    : session.profile.kind === 'ssh'
                      ? `${session.profile.username}@${session.profile.host}`
                      : ''}
                </option>
              ))}
            </select>
          </label>
          <label>
            最小命令间隔（毫秒）
            <input
              aria-label="最小命令间隔（毫秒）"
              type="number"
              min={0}
              max={60000}
              step={100}
              value={intervalMs}
              disabled={disabled}
              onChange={(event) => {
                const value = event.target.value;
                setIntervalMs(value);
                const parsed = Number(value);
                if (value !== '' && Number.isInteger(parsed) && parsed >= 0 && parsed <= 60000) {
                  void onMinimumCommandIntervalChange(parsed).catch((error) =>
                    setMessage(errorText(error)),
                  );
                }
              }}
            />
          </label>
          <button
            className="button primary"
            disabled={
              disabled ||
              !targetId ||
              runningSessionIds.has(targetId) ||
              needsSave ||
              !content.trim() ||
              Number(intervalMs) < 0 ||
              Number(intervalMs) > 60000
            }
            aria-describedby={needsSave ? 'automation-save-hint' : undefined}
            onClick={() => void runScript()}
          >
            <Play size={14} /> 运行
          </button>
        </div>
        {needsSave && !busy && (
          <div className="automation-save-hint" id="automation-save-hint">
            请先保存脚本，再运行
          </div>
        )}
        {runs.length > 0 && (
          <div className="automation-active-runs" aria-label="后台运行脚本列表">
            <strong>后台运行中（{runs.length}）</strong>
            {runs.map((run) => (
              <div
                className={
                  'automation-active-run' +
                  (run.runId === outputState.selectedId ? ' selected' : '')
                }
                key={run.runId}
              >
                <button
                  className="automation-run-select"
                  aria-pressed={run.runId === outputState.selectedId}
                  onClick={() => selectOutput(run.runId)}
                  title={`${sessionLabels[run.sessionId] || run.sessionName} · ${run.scriptName}`}
                >
                  {sessionLabels[run.sessionId] || run.sessionName} · {run.scriptName}
                </button>
                {run.logPath && (
                  <button
                    className="automation-run-log"
                    onClick={() =>
                      void api.openPath(run.logPath).catch((error) => setMessage(errorText(error)))
                    }
                  >
                    记录
                  </button>
                )}
                <button
                  className="automation-run-stop"
                  aria-label={`停止 ${run.sessionName} 的自动化脚本`}
                  onClick={() => void stopScript(run.runId)}
                >
                  停止
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="automation-help">
          <code>SendCommand "命令"</code> 发送；等待用 <code>Start-Sleep -Milliseconds 毫秒</code>
          。最小间隔设为 0 时由脚本控制。
        </div>
        <div className="automation-output-heading">
          <strong>运行输出</strong>
          <label className="checkbox" title="勾选后保存下一次运行的脚本打印与错误输出">
            <input
              type="checkbox"
              checked={saveOutput}
              onChange={(event) => setSaveOutput(event.target.checked)}
            />
            保存运行输出
          </label>
          {outputState.runs.length > 0 && (
            <select
              aria-label="查看脚本运行输出"
              value={outputState.selectedId}
              onChange={(event) => selectOutput(event.target.value)}
            >
              {outputState.runs.map((run) => (
                <option key={run.runId} value={run.runId}>
                  {sessionLabels[run.sessionId] || run.sessionName} · {run.scriptName}（
                  {
                    { running: '运行中', completed: '已完成', stopped: '已停止', failed: '失败' }[
                      run.status
                    ]
                  }
                  ）
                </option>
              ))}
            </select>
          )}
        </div>
        <pre ref={outputElement} className="automation-output" aria-label="自动化脚本运行输出">
          {selectedRun?.output || '这里只显示所选脚本的打印和错误输出。'}
        </pre>
        {(message || selectedRun?.message || runs.length > 0) && (
          <div className="automation-message" role="status">
            {message || selectedRun?.message || `当前有 ${runs.length} 个会话的脚本在后台运行。`}
          </div>
        )}
        <footer className="modal-footer">
          <span className="automation-storage-note">
            脚本保存在 ShellXu 数据目录的 scripts 文件夹
          </span>
          <button className="button secondary compact" onClick={close}>
            {runs.length ? '后台运行' : '关闭'}
          </button>
        </footer>
      </section>
    </div>
  );
}
