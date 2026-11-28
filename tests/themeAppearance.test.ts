import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaults, settingsSchema, portableConfigSchema } from '../src/shared/model';
import {
  resolveAppearance,
  setThemeColor,
  resetThemeColors,
  themeOptions,
} from '../src/renderer/themeAppearance';
import { ConfigStore } from '../src/main/store';
import { testDirectory } from './helpers';

test('主题调色独立保存、不修改内置色板，单项和整套重置恢复默认', () => {
  const original = structuredClone({ ...defaults, terminalTheme: 'oneMonokai' as const });
  const defaultColor = resolveAppearance(original).terminal.red;
  let next = setThemeColor(original, 'oneMonokai', 'terminal', 'red', '#AABBCC');
  next = setThemeColor(next, 'oneMonokai', 'ui', 'menu', '#123456');
  assert.equal(resolveAppearance(next).terminal.red, '#aabbcc');
  assert.equal(resolveAppearance(next).ui.menu, '#123456');
  assert.equal(resolveAppearance(original).terminal.red, defaultColor);
  assert.equal(
    resolveAppearance(next, 'gray').terminal.red,
    resolveAppearance(original, 'gray').terminal.red,
  );
  next = setThemeColor(next, 'oneMonokai', 'terminal', 'red');
  assert.equal(resolveAppearance(next).terminal.red, defaultColor);
  assert.equal(resolveAppearance(next).ui.menu, '#123456');
  assert.deepEqual(resetThemeColors(next, 'oneMonokai').themeOverrides, {});
});

test('自定义主题支持重启、配置导入导出和独立重置，按实际背景亮度排列', async () => {
  const id = 'custom:12345678-1234-1234-1234-123456789abc' as const;
  const settings = settingsSchema.parse({
    ...defaults,
    terminalTheme: id,
    customThemes: [
      {
        id,
        name: '我的灰色',
        base: 'gray',
        colors: { terminal: { background: '#eeeeee', red: '#8a0000' }, ui: { text: '#121212' } },
      },
    ],
  });
  const store = new ConfigStore(await testDirectory('theme-colors-'));
  await store.load();
  await store.settings(settings);
  const loaded = (await new ConfigStore(store.directory).load()).settings;
  assert.deepEqual(loaded, settings);
  const portable = portableConfigSchema.parse({
    format: 'shellxu-config',
    version: 1,
    profiles: [],
    settings: loaded,
  });
  const imported = new ConfigStore(await testDirectory('theme-import-'));
  await imported.load();
  await imported.importPortable(portable.profiles, portable.settings);
  assert.deepEqual(imported.snapshot().settings.customThemes, settings.customThemes);
  const resolved = resolveAppearance(loaded);
  assert.equal(resolved.base, 'gray');
  assert.equal(resolved.terminal.background, '#eeeeee');
  assert.equal(resolved.ui.bg, '#eeeeee');
  assert.equal(resolved.ui.text, '#121212');
  assert.equal(
    themeOptions(loaded).findIndex((theme) => theme.id === id),
    2,
  );
  const reset = resetThemeColors(loaded, id);
  assert.equal(resolveAppearance(reset).terminal.background, '#808080');
  assert.equal(reset.customThemes[0].name, '我的灰色');
  assert.equal(resolveAppearance(loaded).terminal.red, '#8a0000');
});

test('主题配置拒绝无效颜色、未知颜色键、重复名称和失效的主题引用', () => {
  assert.deepEqual(settingsSchema.parse({}).customThemes, []);
  for (const colors of [{ terminal: { red: 'red' } }, { ui: { unknown: '#ffffff' } }])
    assert.equal(
      settingsSchema.safeParse({ ...defaults, themeOverrides: { oneMonokai: colors } }).success,
      false,
    );
  const id = 'custom:12345678-1234-1234-1234-123456789abc';
  const theme = { id, name: 'test', base: 'gray', colors: { terminal: {}, ui: {} } };
  assert.equal(settingsSchema.safeParse({ ...defaults, terminalTheme: id }).success, false);
  assert.equal(
    settingsSchema.safeParse({ ...defaults, customThemes: [theme, { ...theme, name: 'TEST' }] })
      .success,
    false,
  );
  assert.equal(
    settingsSchema.safeParse({ ...defaults, customThemes: [{ ...theme, id: 'custom:bad' }] })
      .success,
    false,
  );
});
