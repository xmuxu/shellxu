import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { AgentStatus } from '../shared/agent';
import { api, errorText } from './api';

export default function AgentDialog({
  configFormat,
  onConfigFormatChange,
  onEnabledChange,
  onClose,
}: {
  configFormat: 'codex' | 'json';
  onConfigFormatChange(format: 'codex' | 'json'): Promise<unknown>;
  onEnabledChange(enabled: boolean): Promise<unknown>;
  onClose(): void;
}) {
  const [status, setStatus] = useState<AgentStatus>();
  const [message, setMessage] = useState('');
  const [copyNotice, setCopyNotice] = useState('');
  const [copyVersion, setCopyVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const unsubscribe = api.onAgentStatus(setStatus);
    void api
      .agentStatus()
      .then(setStatus)
      .catch((error) => setMessage(errorText(error)));
    return unsubscribe;
  }, []);
  useEffect(() => {
    if (!copyNotice) return;
    const timer = window.setTimeout(() => setCopyNotice(''), 1000);
    return () => window.clearTimeout(timer);
  }, [copyNotice, copyVersion]);
  async function toggle() {
    setBusy(true);
    setMessage('');
    try {
      const enabled = !status?.enabled;
      setStatus(await api.agentEnable(enabled));
      await onEnabledChange(enabled);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="modal-backdrop">
      <section
        className="modal agent-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="智能体控制"
      >
        <div className="modal-header">
          <div>
            <span className="eyebrow">AGENT CONTROL</span>
            <h2>智能体控制</h2>
          </div>
          <button className="icon-button" aria-label="关闭智能体控制设置" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <div className="agent-dialog-body">
          <section className="agent-section agent-control-section">
            <div className="agent-section-heading">
              <div>
                <h3>本机控制</h3>
                <p>仅限本机，支持 SSH、串口和本地终端；设置自动保存。</p>
              </div>
              <button
                className={'button ' + (status?.enabled ? 'danger' : 'primary')}
                disabled={busy || !status || status.pending}
                onClick={() => void toggle()}
              >
                {status?.pending
                  ? '正在更新…'
                  : status?.enabled
                    ? '关闭智能体控制'
                    : '启用智能体控制'}
              </button>
            </div>
            <p className="agent-safety-note">写入需独占控制，点击“接管”可恢复手动输入。</p>
            {status?.error && (
              <p className="agent-inline-message" role="status">
                {status.error}
              </p>
            )}
            {message && (
              <p className="agent-inline-message" role="status">
                {message}
              </p>
            )}
          </section>

          <section className="agent-section">
            <div className="agent-section-heading agent-client-heading">
              <h3>接入客户端</h3>
              <span className="agent-count">{status?.clients.length || 0}</span>
            </div>
            {!status?.clients.length && <p className="agent-empty">暂无客户端连接</p>}
            {status?.clients.map((client) => (
              <div className="agent-client" key={client.id}>
                <strong>{client.name}</strong>
                <span>
                  {status.leases
                    .filter((lease) => lease.clientId === client.id)
                    .map((lease) => lease.sessionName)
                    .join('、') || '未占用会话'}
                </span>
              </div>
            ))}
            {status?.leases.map((lease) => (
              <div className="agent-client" key={lease.sessionId}>
                <span>
                  {lease.sessionName} · 智能体控制中 · {lease.clientName}
                </span>
                <button
                  className="button secondary compact"
                  onClick={() =>
                    void api
                      .agentTakeover(lease.sessionId)
                      .catch((error) => setMessage(errorText(error)))
                  }
                >
                  接管
                </button>
              </div>
            ))}
          </section>

          <section className="agent-section">
            <div className="agent-section-heading agent-config-heading">
              <div>
                <h3>MCP 配置</h3>
                <p>选择格式，复制到客户端。</p>
              </div>
              <div className="agent-copy-action">
                <div className="agent-config-formats" role="group" aria-label="配置格式选择">
                  <button
                    type="button"
                    className={
                      'button compact ' + (configFormat === 'codex' ? 'primary' : 'secondary')
                    }
                    aria-pressed={configFormat === 'codex'}
                    onClick={() =>
                      void onConfigFormatChange('codex').catch((error) =>
                        setMessage(errorText(error)),
                      )
                    }
                  >
                    Codex
                  </button>
                  <button
                    type="button"
                    className={
                      'button compact ' + (configFormat === 'json' ? 'primary' : 'secondary')
                    }
                    aria-pressed={configFormat === 'json'}
                    onClick={() =>
                      void onConfigFormatChange('json').catch((error) =>
                        setMessage(errorText(error)),
                      )
                    }
                  >
                    Kimi / WorkBuddy
                  </button>
                </div>
                {copyNotice && (
                  <span className="agent-copy-notice" role="status">
                    {copyNotice}
                  </span>
                )}
                <button
                  className="button secondary compact"
                  onClick={() =>
                    void api
                      .clipboardWrite(
                        configFormat === 'codex'
                          ? status?.mcpConfig || ''
                          : status?.mcpConfigJson || '',
                      )
                      .then(() => {
                        setCopyNotice('MCP 配置已复制');
                        setCopyVersion((version) => version + 1);
                      })
                      .catch((error) => setMessage(errorText(error)))
                  }
                >
                  一键复制 MCP 配置
                </button>
              </div>
            </div>
            <textarea
              readOnly
              aria-label="MCP 配置"
              value={
                configFormat === 'codex' ? status?.mcpConfig || '' : status?.mcpConfigJson || ''
              }
              rows={9}
              spellCheck={false}
            />
          </section>
        </div>
        <footer className="modal-footer">
          <button className="button secondary" onClick={onClose}>
            关闭
          </button>
        </footer>
      </section>
    </div>
  );
}
