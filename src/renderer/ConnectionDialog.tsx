import { t } from '../shared/uiLanguage';
import {
  cloneElement,
  isValidElement,
  useEffect,
  useState,
  type FormEvent,
  type ReactNode,
  type ReactElement,
} from 'react';
import {
  Cable,
  Check,
  ChevronDown,
  FolderOpen,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  Server,
  SquareTerminal,
  Star,
  X,
} from 'lucide-react';
import { profileSchema, type LocalShellInfo, type Profile, type PortInfo } from '../shared/model';
import { api, errorText } from './api';
import { sortComPorts } from './serialPorts';

export type DialogMode = 'new' | 'edit' | 'quick' | 'connect';
const commonBaudRates = [
  9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1000000, 1500000,
];
export function Field({
  label,
  children,
  wide = false,
}: {
  label: string;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <label className={'field' + (wide ? ' wide' : '')}>
      <span>{label}</span>
      {isValidElement(children) &&
      (children.type === 'input' || children.type === 'select' || children.type === 'textarea')
        ? cloneElement(children as ReactElement<{ 'aria-label': string }>, { 'aria-label': label })
        : children}
    </label>
  );
}
export default function ConnectionDialog({
  initial,
  mode,
  onClose,
  onSubmit,
  recentDirectories = [],
  favoriteDirectories = [],
  onToggleFavorite,
}: {
  initial?: Profile;
  mode: DialogMode;
  onClose(): void;
  onSubmit(
    profile: Profile,
    secret: string | undefined,
    save: boolean,
    connect: boolean,
  ): Promise<void>;
  recentDirectories?: string[];
  favoriteDirectories?: string[];
  onToggleFavorite?(directory: string): Promise<void>;
}) {
  const [kind, setKind] = useState<Profile['kind']>(initial?.kind || 'ssh');
  const [form, setForm] = useState<Record<string, string>>({
    name: initial?.name || '',
    group: initial?.group || '',
    host: initial?.kind === 'ssh' ? initial.host : '',
    port: String(initial?.kind === 'ssh' ? initial.port : 22),
    username: initial?.kind === 'ssh' ? initial.username : '',
    auth: initial?.kind === 'ssh' ? initial.auth : 'password',
    privateKeyPath: initial?.kind === 'ssh' ? initial.privateKeyPath : '',
    timeout: String(initial?.kind === 'ssh' ? initial.timeout : 20),
    keepAliveInterval: String(initial?.kind === 'ssh' ? initial.keepAliveInterval : 15),
    encoding: initial?.encoding || 'utf8',
    path: initial?.kind === 'serial' ? initial.path : '',
    baudRate: String(initial?.kind === 'serial' ? initial.baudRate : 115200),
    dataBits: String(initial?.kind === 'serial' ? initial.dataBits : 8),
    stopBits: String(initial?.kind === 'serial' ? initial.stopBits : 1),
    parity: initial?.kind === 'serial' ? initial.parity : 'none',
    flowControl: initial?.kind === 'serial' ? initial.flowControl : 'none',
    newline: initial?.kind === 'serial' ? initial.newline : 'CR',
    timestamp: initial?.kind === 'serial' ? initial.timestamp : 'none',
    backspace: initial?.kind === 'serial' ? initial.backspace : 'DEL',
    shell: initial?.kind === 'local' ? initial.shell : 'powershell',
    distribution: initial?.kind === 'local' ? initial.distribution : '',
    cwd: initial?.kind === 'local' ? initial.cwd : '',
    args: initial?.kind === 'local' ? initial.args.join('\n') : '',
    environment:
      initial?.kind === 'local'
        ? Object.entries(initial.environment)
            .map(([key, value]) => `${key}=${value}`)
            .join('\n')
        : '',
    startupCommand: initial?.kind === 'local' ? initial.startupCommand : '',
  });
  const [secret, setSecret] = useState('');
  const [secretTouched, setSecretTouched] = useState(false);
  const [remember, setRemember] = useState((initial?.kind === 'ssh' && initial.remember) || false);
  const [keepAlive, setKeepAlive] = useState(initial?.kind === 'ssh' ? initial.keepAlive : true);
  const [localEcho, setLocalEcho] = useState(
    (initial?.kind === 'serial' && initial.localEcho) || false,
  );
  const [ports, setPorts] = useState<PortInfo[]>([]);
  const [shells, setShells] = useState<LocalShellInfo[]>([]);
  const [historyEnabled, setHistoryEnabled] = useState(
    initial?.kind === 'local' ? initial.historyEnabled : true,
  );
  const [refreshing, setRefreshing] = useState(false);
  const [baudRateOpen, setBaudRateOpen] = useState(false);
  const [portListOpen, setPortListOpen] = useState(false);
  const [portSearch, setPortSearch] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (key: string, value: string) => setForm((f) => ({ ...f, [key]: value }));
  const refresh = async () => {
    setRefreshing(true);
    try {
      const result = await api.ports();
      const uniquePorts = sortComPorts(result);
      setPorts(uniquePorts);
      if (!form.path && uniquePorts[0]) set('path', uniquePorts[0].path);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setRefreshing(false);
    }
  };
  const refreshShells = async () => {
    setRefreshing(true);
    try {
      const result = await api.localShells();
      setShells(result);
      const selected = result.find((shell) => shell.kind === form.shell && shell.available);
      const fallback = selected || result.find((shell) => shell.available);
      if (!selected && fallback) set('shell', fallback.kind);
      if (fallback?.kind === 'wsl' && !form.distribution && fallback.distributions?.[0])
        set('distribution', fallback.distributions[0]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setRefreshing(false);
    }
  };
  useEffect(() => {
    if (kind === 'serial') void refresh();
    if (kind === 'local') void refreshShells();
  }, [kind]);
  const submit = async (save: boolean, connect: boolean) => {
    setError('');
    const common = {
      id: initial?.id || crypto.randomUUID(),
      name:
        form.name.trim() ||
        (kind === 'ssh' ? form.host : kind === 'serial' ? form.path : form.shell),
      group: form.group,
      encoding: form.encoding,
    };
    let environment: Record<string, string> = {};
    if (kind === 'local') {
      try {
        environment = Object.fromEntries(
          form.environment
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => {
              const separator = line.indexOf('=');
              if (separator < 1) throw new Error(t('环境变量格式错误：{0}', line));
              return [line.slice(0, separator).trim(), line.slice(separator + 1)];
            }),
        );
      } catch (environmentError) {
        setError(errorText(environmentError));
        return;
      }
    }
    const input =
      kind === 'ssh'
        ? {
            ...common,
            kind,
            host: form.host,
            port: Number(form.port),
            username: form.username,
            auth: form.auth,
            privateKeyPath: form.privateKeyPath,
            timeout: Number(form.timeout),
            keepAlive,
            keepAliveInterval: Number(form.keepAliveInterval),
            remember: save && remember,
          }
        : kind === 'serial'
          ? {
              ...common,
              kind,
              path: form.path,
              baudRate: Number(form.baudRate),
              dataBits: Number(form.dataBits),
              stopBits: Number(form.stopBits),
              parity: form.parity,
              flowControl: form.flowControl,
              newline: form.newline,
              timestamp: form.timestamp,
              backspace: form.backspace,
              localEcho,
            }
          : {
              ...common,
              kind,
              encoding: 'utf8',
              shell: form.shell,
              distribution: form.shell === 'wsl' ? form.distribution : '',
              cwd: form.cwd,
              args: form.args.split(/\r?\n/).filter(Boolean),
              environment,
              startupCommand: form.startupCommand,
              historyEnabled,
            };
    const result = profileSchema.safeParse(input);
    if (!result.success) {
      setError(
        result.error.issues
          .map(
            (i) =>
              ({
                name: t('请输入会话名称'),
                host: t('请输入主机地址'),
                username: t('请输入用户名'),
                path: t('请选择或输入串口'),
                port: t('端口范围为 1–65535'),
                baudRate: t('请输入有效波特率'),
                shell: t('请选择可用的本地 Shell'),
                distribution: t('请选择 WSL 发行版'),
              })[String(i.path[0])] || t(i.message),
          )
          .join('；'),
      );
      return;
    }
    setBusy(true);
    try {
      await onSubmit(result.data, secretTouched ? secret : undefined, save, connect);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const formSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit(mode !== 'quick' && mode !== 'connect', true);
  };
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="modal connection-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="connection-title"
      >
        <header className="modal-header">
          <div>
            <div className="eyebrow">CONNECTION</div>
            <h2 id="connection-title">
              {
                {
                  new: t('新建连接'),
                  edit: t('编辑连接'),
                  quick: t('快速连接'),
                  connect: t('连接会话'),
                }[mode]
              }
            </h2>
          </div>
          <button
            className="icon-button"
            aria-label={t('关闭对话框')}
            onClick={onClose}
            disabled={busy}
          >
            <X size={20} />
          </button>
        </header>
        <form onSubmit={formSubmit}>
          <div className="protocol-picker">
            <button
              type="button"
              className={kind === 'ssh' ? 'selected' : ''}
              onClick={() => setKind('ssh')}
              disabled={busy || mode === 'connect'}
            >
              <Server size={19} />
              <div>
                <strong>SSH</strong>
                <small>{t('远程服务器')}</small>
              </div>
              {kind === 'ssh' && <Check size={16} />}
            </button>
            <button
              type="button"
              className={kind === 'serial' ? 'selected' : ''}
              onClick={() => setKind('serial')}
              disabled={busy || mode === 'connect'}
            >
              <Cable size={19} />
              <div>
                <strong>{t('串口')}</strong>
                <small>{t('本地设备调试')}</small>
              </div>
              {kind === 'serial' && <Check size={16} />}
            </button>
            <button
              type="button"
              className={kind === 'local' ? 'selected' : ''}
              onClick={() => setKind('local')}
              disabled={busy || mode === 'connect'}
            >
              <SquareTerminal size={19} />
              <div>
                <strong>{t('本地终端')}</strong>
                <small>PowerShell / CMD / WSL</small>
              </div>
              {kind === 'local' && <Check size={16} />}
            </button>
          </div>
          <fieldset disabled={busy} className="form-grid">
            <Field label={t('会话名称')}>
              <input
                autoFocus
                placeholder={
                  kind === 'ssh'
                    ? t('例如：开发服务器')
                    : kind === 'serial'
                      ? t('例如：开发板 Console')
                      : t('例如：项目 PowerShell')
                }
                value={form.name}
                onChange={(e) => set('name', e.target.value)}
                maxLength={100}
              />
            </Field>
            <Field label={t('分组')}>
              <input
                placeholder={t('默认分组')}
                value={form.group}
                onChange={(e) => set('group', e.target.value)}
                maxLength={60}
              />
            </Field>
            {kind === 'ssh' ? (
              <>
                <Field label={t('主机地址')}>
                  <input
                    placeholder="192.168.1.100"
                    value={form.host}
                    onChange={(e) => set('host', e.target.value)}
                  />
                </Field>
                <Field label={t('端口')}>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={form.port}
                    onChange={(e) => set('port', e.target.value)}
                  />
                </Field>
                <Field label={t('用户名')}>
                  <input
                    placeholder="root"
                    autoComplete="off"
                    value={form.username}
                    onChange={(e) => set('username', e.target.value)}
                  />
                </Field>
                <Field label={t('认证方式')}>
                  <select
                    value={form.auth}
                    onChange={(e) => {
                      set('auth', e.target.value);
                      setSecret('');
                      setSecretTouched(false);
                    }}
                  >
                    <option value="password">{t('密码')}</option>
                    <option value="key">{t('私钥')}</option>
                  </select>
                </Field>
                {form.auth === 'key' && (
                  <Field label={t('私钥文件')} wide>
                    <div className="input-action">
                      <input
                        placeholder={t('选择已有私钥文件')}
                        value={form.privateKeyPath}
                        onChange={(e) => set('privateKeyPath', e.target.value)}
                      />
                      <button
                        type="button"
                        title={t('选择私钥文件')}
                        onClick={() =>
                          void api
                            .pickKey()
                            .then((file) => {
                              if (file) set('privateKeyPath', file);
                            })
                            .catch((e) => setError(errorText(e)))
                        }
                      >
                        <FolderOpen size={17} />
                      </button>
                    </div>
                  </Field>
                )}
                <Field label={form.auth === 'key' ? t('私钥口令（可选）') : t('密码')} wide>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={secret}
                    placeholder={
                      initial?.kind === 'ssh' && initial.remember
                        ? t('留空沿用已保存的凭据')
                        : t('仅用于本次连接，除非勾选记住')
                    }
                    onChange={(e) => {
                      setSecret(e.target.value);
                      setSecretTouched(true);
                    }}
                    maxLength={1200}
                  />
                </Field>
                {mode !== 'quick' && mode !== 'connect' && (
                  <label className="checkbox wide">
                    <input
                      type="checkbox"
                      checked={remember}
                      onChange={(e) => setRemember(e.target.checked)}
                    />
                    {form.auth === 'key'
                      ? t('使用 Windows 凭据管理器记住口令')
                      : t('使用 Windows 凭据管理器记住密码')}
                  </label>
                )}
                <Field label={t('连接超时（秒）')}>
                  <input
                    type="number"
                    min={3}
                    max={120}
                    value={form.timeout}
                    onChange={(e) => set('timeout', e.target.value)}
                  />
                </Field>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={keepAlive}
                    onChange={(e) => setKeepAlive(e.target.checked)}
                  />
                  {t('启用 SSH KeepAlive')}{' '}
                </label>
                <Field label={t('KeepAlive 间隔（秒）')}>
                  <input
                    type="number"
                    min={5}
                    max={300}
                    disabled={!keepAlive}
                    value={form.keepAliveInterval}
                    onChange={(e) => set('keepAliveInterval', e.target.value)}
                  />
                </Field>
              </>
            ) : kind === 'serial' ? (
              <>
                <Field label={t('串口')} wide>
                  <div
                    className={'serial-port-picker' + (portListOpen ? ' open' : '')}
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget as Node))
                        setPortListOpen(false);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') setPortListOpen(false);
                    }}
                  >
                    <div className="input-action serial-port-actions">
                      <div className="serial-port-control">
                        <input
                          aria-label={t('串口')}
                          placeholder="COM3"
                          value={form.path}
                          onChange={(e) => {
                            set('path', e.target.value);
                            setPortSearch(e.target.value);
                            setPortListOpen(true);
                          }}
                        />
                        <button
                          className="serial-port-dropdown"
                          type="button"
                          aria-label={t('显示可用串口')}
                          title={t('显示全部可用串口')}
                          aria-expanded={portListOpen}
                          onClick={() => {
                            setPortSearch('');
                            setPortListOpen((open) => !open);
                          }}
                        >
                          <ChevronDown size={16} />
                        </button>
                      </div>
                      <button
                        type="button"
                        title={t('刷新串口')}
                        disabled={refreshing}
                        onClick={() => void refresh()}
                      >
                        <RefreshCw size={16} className={refreshing ? 'spin' : ''} />
                      </button>
                    </div>
                    {portListOpen && (
                      <div
                        className="serial-port-options"
                        role="listbox"
                        aria-label={t('可用串口')}
                      >
                        {ports
                          .filter(
                            (port) =>
                              !portSearch.trim() ||
                              port.path.toLowerCase().includes(portSearch.trim().toLowerCase()) ||
                              (port.friendlyName || port.manufacturer || '')
                                .toLowerCase()
                                .includes(portSearch.trim().toLowerCase()),
                          )
                          .map((port) => (
                            <button
                              key={port.path}
                              type="button"
                              role="option"
                              aria-selected={form.path.toLowerCase() === port.path.toLowerCase()}
                              onClick={() => {
                                set('path', port.path);
                                setPortSearch('');
                                setPortListOpen(false);
                              }}
                            >
                              <strong>{port.path}</strong>
                              <span>{port.friendlyName || port.manufacturer || t('串口设备')}</span>
                            </button>
                          ))}
                        {!ports.length && !refreshing && (
                          <small>{t('未发现串口，请插入设备后刷新或手动输入。')}</small>
                        )}
                        {ports.length > 0 &&
                          ports.every(
                            (port) =>
                              portSearch.trim() &&
                              !port.path.toLowerCase().includes(portSearch.trim().toLowerCase()) &&
                              !(port.friendlyName || port.manufacturer || '')
                                .toLowerCase()
                                .includes(portSearch.trim().toLowerCase()),
                          ) && <small>{t('没有匹配的串口')}</small>}
                      </div>
                    )}
                  </div>
                  {!ports.length && !refreshing && (
                    <small className="field-hint">
                      {t('未发现串口，可插入设备后刷新或手动输入。')}
                    </small>
                  )}
                </Field>
                <Field label={t('波特率')}>
                  <div
                    className={'editable-select' + (baudRateOpen ? ' open' : '')}
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget))
                        setBaudRateOpen(false);
                    }}
                  >
                    <input
                      aria-label={t('波特率')}
                      type="text"
                      inputMode="numeric"
                      value={form.baudRate}
                      onClick={() => setBaudRateOpen(true)}
                      onChange={(e) => set('baudRate', e.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'ArrowDown') setBaudRateOpen(true);
                        if (event.key === 'Escape') setBaudRateOpen(false);
                      }}
                    />
                    <button
                      type="button"
                      className="editable-select-toggle"
                      aria-label={t('选择波特率')}
                      aria-haspopup="listbox"
                      aria-expanded={baudRateOpen}
                      onClick={() => setBaudRateOpen((open) => !open)}
                    >
                      <ChevronDown size={16} />
                    </button>
                    {baudRateOpen && (
                      <div
                        className="editable-select-options"
                        role="listbox"
                        aria-label={t('常用波特率')}
                      >
                        {commonBaudRates.map((baudRate) => (
                          <button
                            type="button"
                            role="option"
                            aria-selected={form.baudRate === String(baudRate)}
                            key={baudRate}
                            onClick={() => {
                              set('baudRate', String(baudRate));
                              setBaudRateOpen(false);
                            }}
                          >
                            {baudRate}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </Field>
                <Field label={t('数据位')}>
                  <select value={form.dataBits} onChange={(e) => set('dataBits', e.target.value)}>
                    {[5, 6, 7, 8].map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                </Field>
                <Field label={t('停止位')}>
                  <select value={form.stopBits} onChange={(e) => set('stopBits', e.target.value)}>
                    {[1, 1.5, 2].map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                </Field>
                <Field label={t('校验位')}>
                  <select value={form.parity} onChange={(e) => set('parity', e.target.value)}>
                    <option value="none">{t('无')}</option>
                    <option value="even">{t('偶校验')}</option>
                    <option value="odd">{t('奇校验')}</option>
                    <option value="mark">Mark</option>
                    <option value="space">Space</option>
                  </select>
                </Field>
                <Field label={t('流控')}>
                  <select
                    value={form.flowControl}
                    onChange={(e) => set('flowControl', e.target.value)}
                  >
                    <option value="none">{t('无')}</option>
                    <option value="hardware">{t('RTS/CTS 硬件流控')}</option>
                    <option value="software">{t('XON/XOFF 软件流控')}</option>
                  </select>
                </Field>
                <Field label={t('发送换行')}>
                  <select value={form.newline} onChange={(e) => set('newline', e.target.value)}>
                    <option>CR</option>
                    <option>LF</option>
                    <option>CRLF</option>
                  </select>
                </Field>
                <Field label={t('字符编码')}>
                  <select value={form.encoding} onChange={(e) => set('encoding', e.target.value)}>
                    <option value="utf8">UTF-8</option>
                    <option value="gb18030">{t('GB18030（中文）')}</option>
                  </select>
                </Field>
                <Field label={t('接收时间戳')}>
                  <select value={form.timestamp} onChange={(e) => set('timestamp', e.target.value)}>
                    <option value="none">{t('关闭')}</option>
                    <option value="time">{t('时间（HH:mm:ss.SSS）')}</option>
                    <option value="datetime">{t('日期和时间')}</option>
                  </select>
                </Field>
                <Field label={t('退格键')}>
                  <select
                    value={form.backspace}
                    onChange={(e) => set('backspace', e.target.value)}
                    title={t('Ctrl+Backspace 或 Ctrl+Delete 临时发送另一种退格码')}
                  >
                    <option value="DEL">{t('DEL（0x7F，默认）')}</option>
                    <option value="BS">BS（0x08）</option>
                  </select>
                </Field>
                <label className="checkbox wide local-echo-checkbox">
                  <input
                    type="checkbox"
                    checked={localEcho}
                    onChange={(e) => setLocalEcho(e.target.checked)}
                  />
                  {t('本地回显（仅用于设备不回显输入时）')}{' '}
                </label>
                {localEcho && (
                  <div className="local-echo-warning wide" role="alert">
                    {t('设备自身已经回显时请关闭此项，否则每个输入字符会显示两次。')}{' '}
                  </div>
                )}
                <details className="serial-parameter-help wide">
                  <summary>{t('这些串口参数是什么意思？')}</summary>
                  <dl>
                    <div>
                      <dt>{t('波特率')}</dt>
                      <dd>{t('每秒传输的符号数，必须与设备设置一致。')}</dd>
                    </div>
                    <div>
                      <dt>{t('数据位')}</dt>
                      <dd>{t('每个字符携带的有效数据位，绝大多数设备使用 8。')}</dd>
                    </div>
                    <div>
                      <dt>{t('停止位 / 校验位')}</dt>
                      <dd>{t('标记一帧结束并检查传输错误，常用设置是 1 / 无。')}</dd>
                    </div>
                    <div>
                      <dt>{t('流控')}</dt>
                      <dd>
                        {t('防止收发速度不匹配；通常选无，设备要求时再选 RTS/CTS 或 XON/XOFF。')}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('发送换行 / 本地回显')}</dt>
                      <dd>
                        {t('决定回车键发送 CR、LF 或 CRLF；设备不回显输入时可开启本地回显。')}
                      </dd>
                    </div>
                  </dl>
                </details>
              </>
            ) : (
              <>
                <Field label={t('命令行类型')} wide>
                  <div className="input-action">
                    <select
                      aria-label={t('命令行类型')}
                      value={form.shell}
                      onChange={(event) => {
                        set('shell', event.target.value);
                        const selected = shells.find((shell) => shell.kind === event.target.value);
                        if (selected?.kind === 'wsl' && selected.distributions?.[0])
                          set('distribution', selected.distributions[0]);
                      }}
                    >
                      {shells.map((shell) => (
                        <option key={shell.kind} value={shell.kind} disabled={!shell.available}>
                          {shell.label}
                          {shell.available ? '' : `（${shell.reason}）`}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      title={t('重新检测本地 Shell')}
                      disabled={refreshing}
                      onClick={() => void refreshShells()}
                    >
                      <RefreshCw size={16} className={refreshing ? 'spin' : ''} />
                    </button>
                  </div>
                </Field>
                {form.shell === 'wsl' && (
                  <Field label={t('WSL 发行版')} wide>
                    <select
                      value={form.distribution}
                      onChange={(event) => set('distribution', event.target.value)}
                    >
                      {(shells.find((shell) => shell.kind === 'wsl')?.distributions || []).map(
                        (distribution) => (
                          <option key={distribution}>{distribution}</option>
                        ),
                      )}
                    </select>
                  </Field>
                )}
                <Field label={t('起始目录')} wide>
                  <div className="input-action">
                    <input
                      list="local-directory-suggestions"
                      placeholder={form.shell === 'wsl' ? '~/projects' : t('留空使用用户主目录')}
                      value={form.cwd}
                      onChange={(event) => set('cwd', event.target.value)}
                    />
                    {form.shell !== 'wsl' && (
                      <button
                        type="button"
                        title={t('选择起始目录')}
                        onClick={() =>
                          void api.pickDirectory().then((directory) => {
                            if (directory) set('cwd', directory);
                          })
                        }
                      >
                        <FolderOpen size={17} />
                      </button>
                    )}
                    <button
                      type="button"
                      title={
                        favoriteDirectories.includes(form.cwd) ? t('取消收藏目录') : t('收藏目录')
                      }
                      disabled={!form.cwd.trim()}
                      onClick={() => void onToggleFavorite?.(form.cwd.trim())}
                    >
                      <Star
                        size={17}
                        fill={favoriteDirectories.includes(form.cwd) ? 'currentColor' : 'none'}
                      />
                    </button>
                  </div>
                  <datalist id="local-directory-suggestions">
                    {[...new Set([...favoriteDirectories, ...recentDirectories])].map(
                      (directory) => (
                        <option key={directory} value={directory} />
                      ),
                    )}
                  </datalist>
                </Field>
                <Field label={t('启动参数（每行一个）')}>
                  <textarea
                    value={form.args}
                    placeholder={t('例如：-NoLogo')}
                    onChange={(event) => set('args', event.target.value)}
                  />
                </Field>
                <Field label={t('环境变量（每行 KEY=VALUE）')}>
                  <textarea
                    value={form.environment}
                    placeholder={t('例如：\nNODE_ENV=development')}
                    onChange={(event) => set('environment', event.target.value)}
                  />
                </Field>
                <Field label={t('启动命令（可选）')} wide>
                  <textarea
                    value={form.startupCommand}
                    placeholder={t('Shell 就绪后自动执行')}
                    onChange={(event) => set('startupCommand', event.target.value)}
                  />
                </Field>
                <label className="checkbox wide">
                  <input
                    type="checkbox"
                    checked={historyEnabled}
                    onChange={(event) => setHistoryEnabled(event.target.checked)}
                  />
                  {t('记录到 ShellXu 统一命令历史')}{' '}
                </label>
              </>
            )}
            {kind === 'ssh' && (
              <Field label={t('字符编码')}>
                <select value={form.encoding} onChange={(e) => set('encoding', e.target.value)}>
                  <option value="utf8">UTF-8</option>
                  <option value="gb18030">{t('GB18030（中文）')}</option>
                </select>
              </Field>
            )}
          </fieldset>
          {error && (
            <div role="alert" className="form-error">
              {error}
            </div>
          )}
          <div className="dialog-note">
            <KeyRound size={14} />
            <span>
              {kind === 'local'
                ? t('本地终端以当前 Windows 用户权限运行，不会请求管理员权限。')
                : t('连接参数保存在本机，密码不会写入普通配置文件。')}
            </span>
          </div>
          <footer className="modal-footer">
            <button type="button" className="button ghost" onClick={onClose} disabled={busy}>
              {t('取消')}{' '}
            </button>
            <div>
              {mode !== 'quick' && mode !== 'connect' && (
                <button
                  className="button secondary"
                  type="button"
                  disabled={busy}
                  onClick={() => void submit(true, false)}
                >
                  {t('仅保存')}{' '}
                </button>
              )}
              <button className="button primary" type="submit" disabled={busy}>
                {busy ? (
                  <LoaderCircle size={16} className="spin" />
                ) : (
                  <ChevronDown size={16} className="arrow-right" />
                )}
                {mode === 'quick' || mode === 'connect' ? t('连接') : t('保存并连接')}
              </button>
            </div>
          </footer>
        </form>
      </section>
    </div>
  );
}
