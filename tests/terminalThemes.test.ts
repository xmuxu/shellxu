import assert from 'node:assert/strict';
import test from 'node:test';
import { defaults } from '../src/shared/model';
import { contrastRatio } from '../src/renderer/colorContrast';
import {
  lightThemeIds,
  terminalThemes,
  themedKeywordRules,
  terminalThemeOptions,
} from '../src/renderer/terminalThemes';

test('终端主题的输出颜色略微加深且不改变背景色', () => {
  assert.equal(terminalThemes.oneMonokai.background, '#282c34');
  assert.equal(terminalThemes.oneMonokai.green, '#9bca6d');
  assert.equal(terminalThemes.gray.background, '#808080');
  for (const theme of Object.values(terminalThemes)) {
    assert.match(theme.foreground ?? '', /^#[\da-f]{6}$/i);
  }
});

test('浅色和中灰主题的文字及全部 ANSI 颜色对比度足够', () => {
  const luminance = (color: string) => {
    const channels = [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16) / 255);
    const linear = channels.map((channel) =>
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    );
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const keys = [
    'foreground',
    'black',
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
  ] as const;
  for (const id of lightThemeIds) {
    const theme = terminalThemes[id];
    for (const key of keys) {
      const foreground = luminance(theme[key]!);
      const background = luminance(theme.background!);
      const contrast =
        (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
      // Colored ink on mid-gray keeps >=3:1; the default black ink and
      // the light themes retain >=4.5:1.
      assert.ok(
        contrast >= (id === 'gray' ? 3 : 4.5),
        `${id}.${key} contrast is only ${contrast.toFixed(2)}:1`,
      );
    }
  }
});

test('中灰主题修正关键词高亮对比度，不改动用户保存的颜色', () => {
  const original = structuredClone(defaults.keywordRules);
  const adjusted = themedKeywordRules(original, 'gray');
  for (const rule of adjusted) assert.ok(contrastRatio(rule.color, '#808080') >= 3.1);
  assert.equal(terminalThemes.gray.foreground, '#080808');
  assert.equal(terminalThemes.gray.white, '#101010');
  assert.equal(terminalThemes.gray.brightWhite, '#121212');
  const red = adjusted[0].color.match(/[\da-f]{2}/gi)!.map((value) => parseInt(value, 16));
  assert.ok(red[0] > 80 && red[0] > red[1] * 2 && red[0] > red[2] * 2);
  assert.deepEqual(original, defaults.keywordRules);
  assert.equal(themedKeywordRules(original, 'oneMonokai'), original);
});

test('CRT 经典保留参考配色的背景、普通文字和橙绿强调色，彩色输出可读', () => {
  const theme = terminalThemes.crtClassic;
  assert.equal(theme.background, '#1e1f1a');
  assert.equal(theme.foreground, '#839396');
  assert.equal(theme.brightBlue, '#d39351');
  assert.equal(theme.green, '#559650');
  for (const key of [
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
  ] as const) {
    assert.ok(contrastRatio(theme[key]!, theme.background!) >= 4.5, key + ' contrast is too low');
  }
});

test('Sublime Classic / Spectrum 与恢复的 Monokai Pro 独立保存并保持配色', () => {
  assert.equal(terminalThemes.sublimeClassic.background, '#272822');
  assert.equal(terminalThemes.sublimeClassic.green, '#a6e22e');
  assert.equal(terminalThemes.sublimeSpectrum.background, '#222222');
  assert.equal(terminalThemes.sublimeSpectrum.cyan, '#5ad4e6');
  assert.equal(terminalThemes.monokaiPro.background, '#2d2a2e');
  assert.equal(terminalThemes.monokaiPro.red, '#ff6188');
  for (const theme of [
    terminalThemes.sublimeClassic,
    terminalThemes.sublimeSpectrum,
    terminalThemes.monokaiPro,
  ]) {
    for (const key of [
      'foreground',
      'red',
      'green',
      'yellow',
      'blue',
      'magenta',
      'cyan',
      'brightBlack',
    ] as const)
      assert.ok(contrastRatio(theme[key]!, theme.background!) >= 3);
  }
});

test('主题按底色亮度从浅到深排列，已移除 ShellXu 深色', () => {
  assert.equal(terminalThemeOptions.length, 10);
  assert.ok(terminalThemeOptions.every((option) => option.id !== ('shellxu' as string)));
  let previous = Infinity;
  for (const option of terminalThemeOptions) {
    const brightness = contrastRatio(terminalThemes[option.id].background!, '#000000');
    assert.ok(brightness <= previous, option.name + ' brightness order is wrong');
    previous = brightness;
  }
});
