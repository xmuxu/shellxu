import { t } from '../shared/uiLanguage';
import { useEffect, useState, type CSSProperties } from 'react';
import { Plus, RotateCcw, X } from 'lucide-react';
import type { ThemeId, TerminalColorKey, InterfaceColorKey } from '../shared/themes';
import {
  defaultAppearance,
  resetThemeColors,
  resolveAppearance,
  setThemeColor,
  themeOptions,
  type ThemeSettings,
} from './themeAppearance';
import { contrastRatio } from './colorContrast';
import { errorText } from './api';

const names: Record<TerminalColorKey | InterfaceColorKey, string> = {
  background: '背景',
  foreground: '普通文字',
  black: '黑色',
  red: '红色',
  green: '绿色',
  yellow: '黄色',
  blue: '蓝色',
  magenta: '品红',
  cyan: '青色',
  white: '白色',
  brightBlack: '亮黑',
  brightRed: '亮红',
  brightGreen: '亮绿',
  brightYellow: '亮黄',
  brightBlue: '亮蓝',
  brightMagenta: '亮品红',
  brightCyan: '亮青',
  brightWhite: '亮白',
  selectionBackground: '选区背景',
  selectionForeground: '选区文字',
  cursor: '光标',
  cursorAccent: '光标内文字',
  text: '主要文字',
  muted: '提示文字',
  menu: '菜单文字',
  accent: '强调色',
  error: '错误提示',
  buttonText: '主要按钮文字',
};
const normal: TerminalColorKey[] = [
  'foreground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
];
const bright: TerminalColorKey[] = [
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
];

function ColorRow({
  name,
  value,
  background,
  minimum,
  onChange,
  onReset,
}: {
  name: string;
  value: string;
  background: string;
  minimum: number;
  onChange(value: string): void;
  onReset(): void;
}) {
  const [hex, setHex] = useState(value);
  const [rgb, setRgb] = useState('');
  const sync = () => {
    setHex(value);
    setRgb([1, 3, 5].map((index) => parseInt(value.slice(index, index + 2), 16)).join(', '));
  };
  useEffect(sync, [value]);
  const low = contrastRatio(value, background) < minimum;
  return (
    <div className="theme-color-row">
      <span>{name}</span>
      <input
        aria-label={t('{0}颜色', name)}
        type="color"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <input
        aria-label={`${name} HEX`}
        required
        pattern="#[0-9a-fA-F]{6}"
        value={hex}
        onChange={(event) => {
          setHex(event.target.value);
          if (/^#[\da-f]{6}$/i.test(event.target.value)) onChange(event.target.value);
        }}
      />
      <input
        aria-label={`${name} RGB`}
        required
        pattern="\s*(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\s*,\s*(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\s*,\s*(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\s*"
        value={rgb}
        onChange={(event) => {
          setRgb(event.target.value);
          const parts = event.target.value.split(',').map((part) => part.trim());
          if (
            parts.length === 3 &&
            parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
          )
            onChange(
              '#' + parts.map((part) => Number(part).toString(16).padStart(2, '0')).join(''),
            );
        }}
      />
      <button
        type="button"
        className="icon-button"
        aria-label={t('重置{0}', name)}
        title={t('恢复默认颜色')}
        onClick={() => {
          sync();
          onReset();
        }}
      >
        <RotateCcw size={14} />
      </button>
      <span
        className="color-contrast-note"
        title={t('与背景对比度 {0}:1', contrastRatio(value, background).toFixed(1))}
      >
        {low ? t('对比偏低') : ''}
      </span>
    </div>
  );
}

export default function ThemeColorsDialog({
  settings,
  onClose,
  onSave,
}: {
  settings: ThemeSettings;
  onClose(): void;
  onSave(settings: ThemeSettings): Promise<void>;
}) {
  const [value, setValue] = useState<ThemeSettings>(() =>
    structuredClone({
      terminalTheme: settings.terminalTheme,
      themeOverrides: settings.themeOverrides,
      customThemes: settings.customThemes,
    }),
  );
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [source, setSource] = useState<ThemeId>(value.terminalTheme);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = resolveAppearance(value);
  const cursorSample = t('光标');
  const defaults = defaultAppearance(value, value.terminalTheme);
  const options = themeOptions(value);
  const validName = (name: string, exclude?: ThemeId) =>
    name.trim().length > 0 &&
    name.trim().length <= 40 &&
    !options.some(
      (option) =>
        option.id !== exclude &&
        option.name.toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
    );
  const row = (group: 'terminal' | 'ui', key: TerminalColorKey | InterfaceColorKey) => {
    const palette = current[group] as Record<string, string>;
    const background =
      group === 'terminal'
        ? key === 'background'
          ? current.terminal.foreground
          : key === 'selectionBackground'
            ? current.terminal.selectionForeground
            : key === 'cursor'
              ? current.terminal.cursorAccent
              : key === 'selectionForeground'
                ? current.terminal.selectionBackground
                : key === 'cursorAccent'
                  ? current.terminal.cursor
                  : current.terminal.background
        : key === 'buttonText'
          ? current.ui.accent
          : current.ui.panel;
    return (
      <ColorRow
        key={`${value.terminalTheme}:${key}`}
        name={t(names[key])}
        value={palette[key]}
        background={background}
        minimum={group === 'ui' ? 4.5 : 3}
        onChange={(color) =>
          setValue((previous) => setThemeColor(previous, previous.terminalTheme, group, key, color))
        }
        onReset={() =>
          setValue((previous) => setThemeColor(previous, previous.terminalTheme, group, key))
        }
      />
    );
  };
  return (
    <div className="modal-backdrop">
      <form
        className="modal theme-colors-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('自定义颜色')}
        style={defaults.variables as CSSProperties}
        onSubmit={(event) => {
          event.preventDefault();
          if (creating) {
            setError(t('请先完成或取消新建主题'));
            return;
          }
          if (current.custom && !validName(current.custom.name, current.custom.id)) {
            setError(t('主题名称不能为空或与其他主题重复'));
            return;
          }
          setBusy(true);
          setError('');
          void onSave(value).catch((reason) => {
            setError(errorText(reason));
            setBusy(false);
          });
        }}
      >
        <header className="modal-header">
          <div>
            <div className="eyebrow">THEME COLORS</div>
            <h2>{t('自定义颜色')}</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label={t('关闭自定义颜色')}
            onClick={onClose}
            disabled={busy}
          >
            <X size={20} />
          </button>
        </header>
        <div className="theme-colors-body">
          <div className="theme-color-toolbar">
            <label>
              {t('主题')}{' '}
              <select
                aria-label={t('调色主题')}
                value={value.terminalTheme}
                onChange={(event) => {
                  setValue((previous) => ({
                    ...previous,
                    terminalTheme: event.target.value as ThemeId,
                  }));
                  setDeleting(false);
                  setError('');
                }}
              >
                {options.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                    {option.custom ? t('（自定义）') : option.modified ? t('（已自定义）') : ''}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="button secondary"
              disabled={busy || value.customThemes.length >= 30}
              onClick={() => {
                setSource(value.terminalTheme);
                setNewName('');
                setCreating(true);
                setError('');
              }}
            >
              <Plus size={15} />
              {t('新增主题')}{' '}
            </button>
          </div>
          {creating && (
            <div className="theme-create">
              <label>
                {t('主题名称')}{' '}
                <input
                  aria-label={t('新主题名称')}
                  maxLength={40}
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                />
              </label>
              <label>
                {t('基于主题')}{' '}
                <select
                  aria-label={t('基础主题')}
                  value={source}
                  onChange={(event) => setSource(event.target.value as ThemeId)}
                >
                  {options.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.name}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  if (!validName(newName)) {
                    setError(t('请输入不重复的主题名称，最多40字'));
                    return;
                  }
                  const origin = resolveAppearance(value, source);
                  const id = `custom:${crypto.randomUUID()}` as const;
                  const colors = structuredClone(
                    origin.custom?.colors ||
                      value.themeOverrides[origin.base] || { terminal: {}, ui: {} },
                  );
                  setValue((previous) => ({
                    ...previous,
                    terminalTheme: id,
                    customThemes: [
                      ...previous.customThemes,
                      { id, name: newName.trim(), base: origin.base, colors },
                    ],
                  }));
                  setCreating(false);
                  setError('');
                }}
              >
                {t('创建主题')}{' '}
              </button>
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  setCreating(false);
                  setError('');
                }}
              >
                {t('取消新建')}{' '}
              </button>
            </div>
          )}
          {current.custom && (
            <div className="theme-custom-meta">
              <label>
                {t('名称')}{' '}
                <input
                  aria-label={t('自定义主题名称')}
                  required
                  maxLength={40}
                  value={current.custom.name}
                  onChange={(event) => {
                    const name = event.target.value;
                    setValue((previous) => ({
                      ...previous,
                      customThemes: previous.customThemes.map((theme) =>
                        theme.id === previous.terminalTheme ? { ...theme, name } : theme,
                      ),
                    }));
                  }}
                />
              </label>
              <span>
                {t('基础：')}
                {options.find((option) => option.id === current.base)?.name}
              </span>
              <button type="button" className="button secondary" onClick={() => setDeleting(true)}>
                {t('删除主题')}{' '}
              </button>
              {deleting && (
                <>
                  <span>{t('确定删除？')}</span>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => {
                      setValue((previous) => ({
                        ...previous,
                        terminalTheme: current.base,
                        customThemes: previous.customThemes.filter(
                          (theme) => theme.id !== current.custom!.id,
                        ),
                      }));
                      setDeleting(false);
                    }}
                  >
                    {t('确认删除')}{' '}
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => setDeleting(false)}
                  >
                    {t('保留')}{' '}
                  </button>
                </>
              )}
            </div>
          )}
          <p className="theme-color-help">
            {t('修改仅作用于当前主题。保存后应用；程序真彩色和关键词高亮仍按各自设置显示。')}{' '}
          </p>
          <div className="theme-color-layout">
            <div className="theme-color-controls">
              <h3>{t('终端文字')}</h3>
              {current.custom && row('terminal', 'background')}
              {normal.map((key) => row('terminal', key))}
              <details>
                <summary>{t('亮色文字')}</summary>
                {bright.map((key) => row('terminal', key))}
              </details>
              <details>
                <summary>{t('选区与光标')}</summary>
                {(
                  [
                    'selectionBackground',
                    'selectionForeground',
                    'cursor',
                    'cursorAccent',
                  ] as TerminalColorKey[]
                ).map((key) => row('terminal', key))}
              </details>
              <details>
                <summary>{t('界面文字')}</summary>
                {(
                  ['text', 'muted', 'menu', 'accent', 'error', 'buttonText'] as InterfaceColorKey[]
                ).map((key) => row('ui', key))}
              </details>
            </div>
            <aside className="theme-preview">
              <h3>{t('即时预览')}</h3>
              <div
                className="theme-terminal-preview"
                style={{
                  background: current.terminal.background,
                  color: current.terminal.foreground,
                }}
              >
                <div>{t('ShellXu · 中文与 English')}</div>
                <div>user@device:~$ ls</div>
                <div className="theme-ansi-preview">
                  {normal.slice(1).map((key) => (
                    <span key={key} style={{ color: current.terminal[key] }}>
                      {t(names[key])}
                    </span>
                  ))}
                </div>
                <div
                  style={{
                    background: current.terminal.selectionBackground,
                    color: current.terminal.selectionForeground,
                    width: 'fit-content',
                  }}
                >
                  {t('选中的文字')}{' '}
                </div>
                <span
                  style={{
                    background: current.terminal.cursor,
                    color: current.terminal.cursorAccent,
                  }}
                >
                  {cursorSample[0]}
                </span>
                {cursorSample.slice(1)}
              </div>
              <div
                className="theme-ui-preview"
                style={{
                  background: current.ui.panel,
                  color: current.ui.text,
                  borderColor: current.ui.border,
                }}
              >
                <div style={{ color: current.ui.menu }}>{t('会话 编辑 视图 工具')}</div>
                <p>{t('界面主要文字')}</p>
                <p style={{ color: current.ui.muted }}>{t('提示文字与说明')}</p>
                <p style={{ color: current.ui.error }}>{t('错误提示示例')}</p>
                <span style={{ color: current.ui.accent }}>{t('强调文字')}</span>
                <span
                  className="theme-preview-button"
                  style={{ background: current.ui.accent, color: current.ui.buttonText }}
                >
                  {t('保存设置')}{' '}
                </span>
              </div>
              <p className="theme-color-help">{t('对比偏低时仍可保存。重置不会影响其他主题。')}</p>
            </aside>
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <footer className="modal-footer">
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() =>
              setValue((previous) => resetThemeColors(previous, previous.terminalTheme))
            }
          >
            <RotateCcw size={15} />
            {t('重置当前主题')}{' '}
          </button>
          <div className="theme-color-actions">
            <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
              {t('取消')}{' '}
            </button>
            <button type="submit" className="button primary" disabled={busy}>
              {busy ? t('正在保存…') : t('保存并应用')}
            </button>
          </div>
        </footer>
      </form>
    </div>
  );
}
