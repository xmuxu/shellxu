import type { Settings } from '../shared/model';
import { t } from '../shared/uiLanguage';
import {
  terminalColorKeys,
  type TerminalThemeId,
  type ThemeId,
  type ThemeColors,
} from '../shared/themes';
import { terminalThemes, terminalThemeOptions, lightThemeIds } from './terminalThemes';
import { contrastRatio } from './colorContrast';

const interfaceDefaults = {
  solarizedDark: {
    bg: '#002b36',
    panel: '#073642',
    raised: '#0b424f',
    header: '#00252e',
    border: '#24505a',
    text: '#93a1a1',
    muted: '#a4b8b8',
    input: '#00252e',
    accent: '#2aa198',
  },
  oneMonokai: {
    bg: '#282c34',
    panel: '#22262d',
    raised: '#343a46',
    header: '#20242b',
    border: '#454c59',
    text: '#d7dae0',
    muted: '#aeb5c2',
    input: '#20242b',
    accent: '#a9dc76',
  },
  solarizedLight: {
    bg: '#fdf6e3',
    panel: '#eee8d5',
    raised: '#fffcf2',
    header: '#eee8d5',
    border: '#c5bda8',
    text: '#26383d',
    muted: '#45575b',
    input: '#fffdf5',
    accent: '#187568',
  },
  githubLight: {
    bg: '#ffffff',
    panel: '#f6f8fa',
    raised: '#ffffff',
    header: '#f6f8fa',
    border: '#d0d7de',
    text: '#1f2328',
    muted: '#424a53',
    input: '#ffffff',
    accent: '#0969da',
  },
  mint: {
    bg: '#dce8d8',
    panel: '#cfdecc',
    raised: '#e7efe3',
    header: '#cfdecc',
    border: '#9fb59f',
    text: '#26352d',
    muted: '#405148',
    input: '#e7efe3',
    accent: '#2f6248',
  },
  gray: {
    bg: '#808080',
    panel: '#999999',
    raised: '#a6a6a6',
    header: '#919191',
    border: '#484848',
    text: '#080808',
    muted: '#171717',
    input: '#b5b5b5',
    accent: '#001828',
  },
  crtClassic: {
    bg: '#1e1f1a',
    panel: '#42433f',
    raised: '#454640',
    header: '#535353',
    border: '#777b70',
    text: '#e6e9e4',
    muted: '#d2d7cd',
    input: '#262722',
    accent: '#ffd18a',
  },
  sublimeClassic: {
    bg: '#272822',
    panel: '#22231e',
    raised: '#34352d',
    header: '#1f201b',
    border: '#55564b',
    text: '#fdfff1',
    muted: '#c7c9bb',
    input: '#1f201b',
    accent: '#a6e22e',
  },
  sublimeSpectrum: {
    bg: '#222222',
    panel: '#292929',
    raised: '#333234',
    header: '#1d1d1d',
    border: '#555158',
    text: '#f7f1ff',
    muted: '#c3bbc8',
    input: '#191919',
    accent: '#7bd88f',
  },
  monokaiPro: {
    bg: '#2d2a2e',
    panel: '#252326',
    raised: '#403e41',
    header: '#242225',
    border: '#514e52',
    text: '#fcfcfa',
    muted: '#c5c3c6',
    input: '#242225',
    accent: '#ffd866',
  },
} as const;
export type ThemeSettings = Pick<Settings, 'terminalTheme' | 'themeOverrides' | 'customThemes'>;
export function themeConfigurationKey(settings: ThemeSettings) {
  const custom = settings.customThemes.find((theme) => theme.id === settings.terminalTheme);
  return JSON.stringify([
    settings.terminalTheme,
    custom?.base,
    custom?.colors ?? settings.themeOverrides[settings.terminalTheme as TerminalThemeId],
  ]);
}

export function resolveAppearance(settings: ThemeSettings, id: ThemeId = settings.terminalTheme) {
  const custom = settings.customThemes.find((theme) => theme.id === id);
  const base: TerminalThemeId =
    custom?.base || (Object.hasOwn(terminalThemes, id) ? (id as TerminalThemeId) : 'oneMonokai');
  const shipped = terminalThemes[base];
  const colors: ThemeColors = custom?.colors ||
    settings.themeOverrides[base] || { terminal: {}, ui: {} };
  const terminal = Object.fromEntries(
    terminalColorKeys.map((key) => [
      key,
      colors.terminal[key] ||
        shipped[key] ||
        (key === 'cursorAccent' ? shipped.background : shipped.foreground),
    ]),
  ) as Record<(typeof terminalColorKeys)[number], string>;
  const tokens = interfaceDefaults[base];
  const light = lightThemeIds.includes(base);
  const ui = {
    ...tokens,
    bg: custom && colors.terminal.background ? colors.terminal.background : tokens.bg,
    menu: tokens.text as string,
    error: base === 'gray' ? '#45000b' : light ? '#a12c39' : '#f28b82',
    buttonText: light ? '#ffffff' : '#101b16',
    ...colors.ui,
  };
  const variables: Record<string, string> = {};
  for (const [key, value] of Object.entries(ui)) {
    variables[key === 'buttonText' ? '--ui-primary-text' : '--ui-' + key] = value;
  }
  // Dialog bodies use the raised surface, including in user-defined themes.
  const warningColors = ['#ffcb69', '#702f00'];
  variables['--ui-dialog-warning'] =
    warningColors.find((color) => contrastRatio(color, ui.raised) >= 4.5) ??
    (contrastRatio('#000000', ui.raised) >= 4.5 ? '#000000' : '#ffffff');
  return { base, terminal, ui, variables, light, custom };
}

export function themeOptions(settings: ThemeSettings) {
  const items = [
    ...terminalThemeOptions.map((option) => ({
      ...option,
      name: t(option.name),
      custom: false,
      modified: Boolean(
        settings.themeOverrides[option.id] &&
          (Object.keys(settings.themeOverrides[option.id]!.terminal).length ||
            Object.keys(settings.themeOverrides[option.id]!.ui).length),
      ),
    })),
    ...settings.customThemes.map((theme) => ({
      id: theme.id,
      name: theme.name,
      custom: true,
      modified: false,
    })),
  ];
  return items.sort(
    (a, b) =>
      contrastRatio(resolveAppearance(settings, b.id).terminal.background, '#000000') -
      contrastRatio(resolveAppearance(settings, a.id).terminal.background, '#000000'),
  );
}

export function defaultAppearance(settings: ThemeSettings, id: ThemeId) {
  const base = resolveAppearance(settings, id).base;
  return resolveAppearance({ ...settings, terminalTheme: base, themeOverrides: {} }, base);
}

export function setThemeColor(
  settings: ThemeSettings,
  id: ThemeId,
  group: 'terminal' | 'ui',
  key: string,
  color?: string,
): ThemeSettings {
  const next = structuredClone(settings);
  const custom = next.customThemes.find((theme) => theme.id === id);
  const colors = custom
    ? custom.colors
    : (next.themeOverrides[id as TerminalThemeId] ||= { terminal: {}, ui: {} });
  const values = colors[group] as Record<string, string>;
  if (color) values[key] = color.toLowerCase();
  else delete values[key];
  if (!custom && !Object.keys(colors.terminal).length && !Object.keys(colors.ui).length)
    delete next.themeOverrides[id as TerminalThemeId];
  return next;
}

export function resetThemeColors(settings: ThemeSettings, id: ThemeId): ThemeSettings {
  const next = structuredClone(settings);
  const custom = next.customThemes.find((theme) => theme.id === id);
  if (custom) custom.colors = { terminal: {}, ui: {} };
  else delete next.themeOverrides[id as TerminalThemeId];
  return next;
}
