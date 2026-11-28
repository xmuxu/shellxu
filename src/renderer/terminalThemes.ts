import type { ITheme } from '@xterm/xterm';
import type { KeywordRule } from '../shared/model';
import { readableGrayInk, contrastRatio } from './colorContrast';

import type { TerminalThemeId } from '../shared/themes';
export type { TerminalThemeId } from '../shared/themes';

export function themedKeywordRules(rules: KeywordRule[], theme: TerminalThemeId) {
  return theme === 'gray'
    ? rules.map((rule) => ({ ...rule, color: readableGrayInk(rule.color) }))
    : rules;
}

export const lightThemeIds: readonly TerminalThemeId[] = [
  'solarizedLight',
  'githubLight',
  'mint',
  'gray',
] as const;
export const terminalThemeNames: Record<TerminalThemeId, string> = {
  solarizedDark: 'Solarized Dark',
  oneMonokai: 'One Monokai',
  solarizedLight: 'Solarized Light',
  githubLight: 'GitHub Light',
  mint: '淡绿护眼',
  gray: '中性灰',
  crtClassic: '经典灰',
  sublimeClassic: 'Sublime Classic',
  sublimeSpectrum: 'Sublime Spectrum',
  monokaiPro: 'Monokai Pro',
};
// Terminal adaptation of the author's Classic / Spectrum / Pro palettes:
// https://monokai.pro/terminal (only the dim ANSI gray is lifted for readability).
function editorPalette(
  background: string,
  foreground: string,
  cursor: string,
  selection: string,
  dim: string,
  [red, green, yellow, blue, magenta, cyan]: readonly string[],
): ITheme {
  return {
    background,
    foreground,
    cursor,
    cursorAccent: background,
    selectionBackground: selection,
    selectionForeground: foreground,
    black: background,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    white: foreground,
    brightBlack: dim,
    brightRed: red,
    brightGreen: green,
    brightYellow: yellow,
    brightBlue: blue,
    brightMagenta: magenta,
    brightCyan: cyan,
    brightWhite: foreground,
  };
}
export const terminalThemes: Record<TerminalThemeId, ITheme> = {
  sublimeClassic: editorPalette('#272822', '#fdfff1', '#c0c1b5', '#57584f', '#939084', [
    '#f92672',
    '#a6e22e',
    '#e6db74',
    '#fd971f',
    '#ae81ff',
    '#66d9ef',
  ]),
  sublimeSpectrum: editorPalette('#222222', '#f7f1ff', '#bab6c0', '#525053', '#8f8a93', [
    '#fc618d',
    '#7bd88f',
    '#fce566',
    '#fd9353',
    '#948ae3',
    '#5ad4e6',
  ]),
  monokaiPro: editorPalette('#2d2a2e', '#fcfcfa', '#c1c0c0', '#5b595c', '#969296', [
    '#ff6188',
    '#a9dc76',
    '#ffd866',
    '#fc9867',
    '#ab9df2',
    '#78dce8',
  ]),
  // Based on the local SecureCRT palette: preserve its olive-black canvas,
  // blue-gray default ink, muted orange directories and green executables. Lift the
  // lowest-contrast red/blue/magenta entries for small terminal text.
  crtClassic: {
    background: '#1e1f1a',
    foreground: '#839396',
    cursor: '#ffffff',
    cursorAccent: '#1e1f1a',
    selectionBackground: '#49524a',
    selectionForeground: '#ffffff',
    black: '#1e1f1a',
    red: '#ef6b65',
    green: '#559650',
    yellow: '#a0a000',
    blue: '#0099dd',
    magenta: '#ce62ce',
    cyan: '#509a98',
    white: '#839396',
    brightBlack: '#8c8c8c',
    brightRed: '#ff5f56',
    brightGreen: '#5d9d58',
    brightYellow: '#ffff00',
    brightBlue: '#d39351',
    brightMagenta: '#ff00ff',
    brightCyan: '#5eaaa6',
    brightWhite: '#ffffff',
  },
  gray: {
    background: '#808080',
    foreground: '#080808',
    cursor: '#080808',
    cursorAccent: '#d0d0d0',
    selectionBackground: '#b6ccd8',
    selectionForeground: '#080808',
    black: '#080808',
    red: '#700000',
    green: '#004000',
    yellow: '#403000',
    blue: '#000099',
    magenta: '#600060',
    cyan: '#003a3a',
    white: '#101010',
    brightBlack: '#171717',
    brightRed: '#700000',
    brightGreen: '#004000',
    brightYellow: '#403000',
    brightBlue: '#000099',
    brightMagenta: '#600060',
    brightCyan: '#003a3a',
    brightWhite: '#121212',
  },
  solarizedDark: {
    background: '#002b36',
    foreground: '#839496',
    cursor: '#93a1a1',
    selectionBackground: '#073642',
    black: '#073642',
    red: '#dc322f',
    green: '#859900',
    yellow: '#b58900',
    blue: '#268bd2',
    magenta: '#d33682',
    cyan: '#2aa198',
    white: '#eee8d5',
    brightBlack: '#586e75',
    brightRed: '#cb4b16',
    brightGreen: '#586e75',
    brightYellow: '#657b83',
    brightBlue: '#839496',
    brightMagenta: '#6c71c4',
    brightCyan: '#93a1a1',
    brightWhite: '#fdf6e3',
  },
  oneMonokai: {
    background: '#282c34',
    foreground: '#d7dae0',
    cursor: '#98c379',
    selectionBackground: '#414957',
    black: '#282c34',
    red: '#ff6188',
    green: '#a9dc76',
    yellow: '#ffd866',
    blue: '#78dce8',
    magenta: '#ab9df2',
    cyan: '#78dce8',
    white: '#d7dae0',
    brightBlack: '#727887',
    brightRed: '#ff7b93',
    brightGreen: '#b9e88b',
    brightYellow: '#ffe18a',
    brightBlue: '#8ce5ef',
    brightMagenta: '#beb2f7',
    brightCyan: '#8ce5ef',
    brightWhite: '#ffffff',
  },
  solarizedLight: {
    background: '#fdf6e3',
    foreground: '#586e75',
    cursor: '#657b83',
    selectionBackground: '#d8e4db',
    black: '#073642',
    red: '#b3261e',
    green: '#586b00',
    yellow: '#806000',
    blue: '#17618f',
    magenta: '#a72f67',
    cyan: '#08786f',
    white: '#586e75',
    brightBlack: '#586e75',
    brightRed: '#a3221b',
    brightGreen: '#526400',
    brightYellow: '#765800',
    brightBlue: '#145a86',
    brightMagenta: '#98295d',
    brightCyan: '#087168',
    brightWhite: '#586e75',
  },
  githubLight: {
    background: '#ffffff',
    foreground: '#24292f',
    cursor: '#0969da',
    selectionBackground: '#cce0f5',
    black: '#24292f',
    red: '#a1260d',
    green: '#116329',
    yellow: '#795e26',
    blue: '#0550ae',
    magenta: '#8250df',
    cyan: '#116b74',
    white: '#24292f',
    brightBlack: '#57606a',
    brightRed: '#8f220d',
    brightGreen: '#0e5524',
    brightYellow: '#6c5322',
    brightBlue: '#044795',
    brightMagenta: '#7042c2',
    brightCyan: '#0e5f67',
    brightWhite: '#24292f',
  },
  mint: {
    background: '#dce8d8',
    foreground: '#26352d',
    cursor: '#3b7558',
    selectionBackground: '#c7ddca',
    black: '#26352d',
    red: '#a12d2d',
    green: '#365f24',
    yellow: '#765400',
    blue: '#245d85',
    magenta: '#813d75',
    cyan: '#14665c',
    white: '#26352d',
    brightBlack: '#536258',
    brightRed: '#912626',
    brightGreen: '#315720',
    brightYellow: '#694b00',
    brightBlue: '#205477',
    brightMagenta: '#74366a',
    brightCyan: '#125b53',
    brightWhite: '#26352d',
  },
};

// Keep terminal output hues vivid while reducing the slightly washed-out look
// of the ANSI palette across all themes.
const ansiColorKeys = [
  'foreground',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const satisfies readonly (keyof ITheme)[];

for (const theme of Object.values(terminalThemes)) {
  // These palettes are tuned independently; preserve their ink and muted hues.
  if (
    [
      terminalThemes.gray,
      terminalThemes.crtClassic,
      terminalThemes.sublimeClassic,
      terminalThemes.sublimeSpectrum,
      terminalThemes.monokaiPro,
    ].includes(theme)
  )
    continue;
  for (const key of ansiColorKeys) {
    const color = theme[key];
    if (typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color)) continue;
    const channels = color.slice(1).match(/[\da-f]{2}/gi);
    if (!channels) continue;
    theme[key] = `#${channels
      .map((channel) =>
        Math.round(parseInt(channel, 16) * 0.92)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')}`;
  }
}

// Background luminance determines the visual order, independent of names or
// insertion order, so future palettes stay ordered from light to dark too.
export const terminalThemeOptions = Object.entries(terminalThemeNames)
  .map(([id, name]) => ({ id: id as TerminalThemeId, name }))
  .sort(
    (a, b) =>
      contrastRatio(terminalThemes[b.id].background!, '#000000') -
      contrastRatio(terminalThemes[a.id].background!, '#000000'),
  );
