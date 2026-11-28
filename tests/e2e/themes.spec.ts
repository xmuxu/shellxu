import { test, expect, _electron as electron, type Page } from '@playwright/test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defaults } from '../../src/shared/model';
import { startSshServer } from '../ssh-server';

async function audit(page: Page, scope: string) {
  const issues = await page.locator(scope).evaluateAll((roots) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    const rgba = (color: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    };
    const luminance = (color: number[]) => {
      const v = color.slice(0, 3).map((n) => {
        const c = n / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return v[0] * 0.2126 + v[1] * 0.7152 + v[2] * 0.0722;
    };
    const issues: unknown[] = [];
    for (const root of roots)
      for (const element of [root, ...root.querySelectorAll('*')]) {
        if (
          !(element instanceof HTMLElement) ||
          element.matches('option, script, style, input[type=checkbox], input[type=color]')
        )
          continue;
        const rect = element.getBoundingClientRect();
        if (!rect.width || !rect.height || rect.bottom < 0 || rect.top > innerHeight) continue;
        if (element.closest(':disabled, [aria-hidden=true]')) continue;
        // ANSI black on a black canvas is intentional terminal semantics.
        if (
          element.closest(
            '.theme-crtClassic, .theme-sublimeClassic, .theme-sublimeSpectrum, .theme-monokaiPro',
          ) &&
          element.closest('.xterm-fg-0')
        )
          continue;
        const text =
          element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
            ? element.value || element.placeholder
            : [...element.childNodes]
                .filter((node) => node.nodeType === Node.TEXT_NODE)
                .map((node) => node.textContent)
                .join('')
                .trim();
        if (!text) continue;
        const ancestors: HTMLElement[] = [];
        for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement)
          ancestors.unshift(parent);
        if (
          ancestors.some((node) => {
            const s = getComputedStyle(node);
            return s.visibility === 'hidden' || Number(s.opacity) < 0.8;
          })
        )
          continue;
        let background = [255, 255, 255];
        for (const node of ancestors) {
          const color = rgba(getComputedStyle(node).backgroundColor),
            alpha = color[3] / 255;
          background = background.map((channel, i) => color[i] * alpha + channel * (1 - alpha));
        }
        const style = getComputedStyle(element);
        const isPlaceholder =
          (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) &&
          !element.value;
        const color = rgba(
          isPlaceholder ? getComputedStyle(element, '::placeholder').color : style.color,
        );
        const a = luminance(color),
          b = luminance(background);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const minimum =
          element.closest('.xterm, .font-preview') || parseFloat(style.fontSize) >= 24 ? 3 : 4.5;
        if (ratio + 0.02 < minimum)
          issues.push({
            element: element.className || element.tagName,
            text: text.slice(0, 55),
            color: style.color,
            background,
            ratio: Math.round(ratio * 100) / 100,
          });
      }
    return issues;
  });
  expect(issues, `低对比度文字：${scope}`).toEqual([]);
}

const backgrounds = {
  gray: 'rgb(128, 128, 128)',
  crtClassic: 'rgb(30, 31, 26)',
  sublimeClassic: 'rgb(39, 40, 34)',
  sublimeSpectrum: 'rgb(34, 34, 34)',
  monokaiPro: 'rgb(45, 42, 46)',
};
const foregrounds = {
  gray: 'rgb(8, 8, 8)',
  crtClassic: 'rgb(131, 147, 150)',
  sublimeClassic: 'rgb(253, 255, 241)',
  sublimeSpectrum: 'rgb(247, 241, 255)',
  monokaiPro: 'rgb(252, 252, 250)',
};
for (const theme of [
  'gray',
  'crtClassic',
  'sublimeClassic',
  'sublimeSpectrum',
  'monokaiPro',
] as const) {
  test(theme + '：终端、菜单、偏好和常用弹框的文字对比度，重启后恢复', async () => {
    test.setTimeout(60000);
    await mkdir('test-results/themes', { recursive: true });
    const data = await mkdtemp(path.resolve('test-results/themes/app-'));
    await writeFile(
      path.join(data, 'config.json'),
      JSON.stringify({
        version: 1,
        profiles: [],
        settings: { ...defaults, terminalTheme: theme },
        knownHosts: {},
      }),
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key, value]) =>
          value !== undefined && !['ELECTRON_RUN_AS_NODE', 'SHELLXU_DEV_URL'].includes(key),
      ),
    );
    const server = await startSshServer();
    const app = await electron.launch({
      executablePath: process.env.SHELLXU_TEST_EXECUTABLE,
      args: process.env.SHELLXU_TEST_EXECUTABLE ? [] : ['.'],
      env: { ...env, SHELLXU_DATA_DIR: data },
    });
    try {
      const page = await app.firstWindow();
      await app.evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
      });
      await expect(page.locator('.app-shell')).toHaveClass(new RegExp('theme-' + theme));
      await audit(page, '.welcome');
      await page.getByLabel('偏好设置', { exact: true }).click();
      await expect(page.getByLabel('终端主题')).toHaveValue(theme);
      await expect(page.getByLabel('终端主题').locator('option')).toHaveCount(10);
      await expect(page.locator('.font-preview')).toHaveCSS('background-color', backgrounds[theme]);
      await page.getByLabel('展开关键词高亮设置').click();
      await page.getByLabel('展开全局壁纸设置').click();
      await audit(page, '.modal');
      await page.screenshot({ path: 'test-results/themes/' + theme + '-settings.png' });
      await page.getByLabel('关闭设置').click();
      await page
        .locator('.app-header')
        .getByRole('button', { name: '新建连接', exact: true })
        .click();
      const connection = page.getByRole('dialog');
      await audit(page, '.modal');
      for (const name of ['串口', '本地终端', 'SSH']) {
        await connection
          .getByRole('button', { name: new RegExp(name) })
          .first()
          .click();
        await audit(page, '.modal');
      }
      await connection.getByLabel('会话名称', { exact: true }).fill('中灰验证');
      await connection.getByLabel('主机地址').fill('127.0.0.1');
      await connection.getByLabel('端口', { exact: true }).fill(String(server.port));
      await connection.getByLabel('用户名').fill('test');
      await connection.getByLabel('密码', { exact: true }).fill('test-secret');
      await connection.getByRole('button', { name: '保存并连接', exact: true }).click();
      await expect(page.locator('.connection-badge')).toHaveText('已连接');
      await expect(page.locator('.tab-bar')).toHaveCSS('height', '28px');
      await page.getByRole('button', { name: '中灰验证', exact: true }).dblclick();
      await audit(page, '.tab-editor-popover');
      await page
        .locator('.tab-editor-popover')
        .getByRole('button', { name: '取消', exact: true })
        .click();

      server.send(
        '\x1b[2J\x1b[H' +
          (theme === 'gray'
            ? '中性灰 RGB(128, 128, 128)'
            : '经典灰：灰蓝文字 / 橙色目录 / 绿色脚本') +
          '\r\n' +
          Array.from(
            { length: 16 },
            (_, index) =>
              `\x1b[${index < 8 ? 30 + index : 90 + index - 8}mANSI ${index} 中文 English\x1b[0m\r\n`,
          ).join('') +
          'ERROR WARNING SUCCESS OK\r\n',
      );
      await expect(page.locator('.terminal-pane.active')).toContainText('ANSI 15');
      if (theme === 'sublimeClassic')
        await expect(
          page.locator('.terminal-pane.active .xterm-fg-1').filter({ hasText: 'ANSI 1' }),
        ).toHaveCSS('color', 'rgb(249, 38, 114)');
      await expect(page.locator('.terminal-pane.active .xterm-viewport')).toHaveCSS(
        'background-color',
        backgrounds[theme],
      );
      const screen = page.locator('.terminal-pane.active .xterm-screen');
      const bounds = await screen.boundingBox();
      if (!bounds) throw new Error('终端不可见');
      await page.mouse.move(bounds.x + 120, bounds.y + 80);
      if (theme === 'gray') {
        await expect(screen).toHaveCSS('cursor', /data:image\/svg\+xml/);
        // The cursor asset must decode successfully, including under the packaged CSP.
        const pointer = await screen.evaluate(async (element) => {
          const cursor = getComputedStyle(element).cursor;
          const source = cursor.match(/url\("(.*)"\)/)![1];
          const asset = new Image();
          asset.src = source;
          await asset.decode();
          return [asset.naturalWidth, asset.naturalHeight];
        });
        expect(pointer).toEqual([16, 20]);
        const terminalRows = page.locator('.terminal-pane.active .xterm-rows > div');
        await expect(terminalRows.nth(0)).toHaveCSS('color', 'rgb(8, 8, 8)');
        server.send('\x1b[?1000h');
        await expect(screen).toHaveCSS('cursor', 'default');
        server.send('\x1b[?1000l');
        await expect(screen).toHaveCSS('cursor', /data:image\/svg\+xml/);
      } else {
        await expect(screen).toHaveCSS('cursor', 'text');
        await expect(page.locator('.terminal-pane.active .xterm-rows > div').nth(0)).toHaveCSS(
          'color',
          foregrounds[theme],
        );
      }
      if (theme === 'crtClassic') {
        server.send(
          'user@board:~/project$ ls\r\n\x1b[1;34mandroid13  build  vendor\x1b[0m  \x1b[32mbuild.sh  release.tar.gz\x1b[0m\r\n',
        );
        await expect(page.locator('.xterm-fg-12').filter({ hasText: 'android13' })).toHaveCSS(
          'color',
          'rgb(211, 147, 81)',
        );
        await expect(page.locator('.xterm-fg-2').filter({ hasText: 'build.sh' })).toHaveCSS(
          'color',
          'rgb(85, 150, 80)',
        );
      }
      await audit(page, '.xterm-rows, .app-header, .status-bar, .command-window');
      await page.screenshot({ path: 'test-results/themes/' + theme + '-terminal.png' });
      await page
        .locator('.app-menu-bar')
        .getByRole('button', { name: '编辑', exact: true })
        .click();
      await audit(page, '.app-menu-dropdown');
      await page
        .locator('.app-menu-bar')
        .getByRole('button', { name: '工具', exact: true })
        .click();
      await page.getByRole('button', { name: '自动化脚本', exact: true }).click();
      await audit(page, '.modal');
      await page.getByLabel('关闭自动化脚本').click();
      await page
        .locator('.app-menu-bar')
        .getByRole('button', { name: '工具', exact: true })
        .click();
      await page.getByRole('button', { name: '智能体控制', exact: true }).click();
      await audit(page, '.modal');
      await page.getByLabel('关闭智能体控制设置').click();
      await page
        .locator('.app-menu-bar')
        .getByRole('button', { name: '工具', exact: true })
        .click();
      await page.getByRole('button', { name: '日志', exact: true }).click();
      await audit(page, '.modal');
      await page.getByLabel('关闭日志设置').click();
      await page
        .locator('.app-menu-bar')
        .getByRole('button', { name: '关于', exact: true })
        .click();
      await audit(page, '.modal');
      await page.getByLabel('关闭关于').click();
    } finally {
      await app.evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
      });
      await app.close();
      await server.close();
    }
    const restarted = await electron.launch({
      executablePath: process.env.SHELLXU_TEST_EXECUTABLE,
      args: process.env.SHELLXU_TEST_EXECUTABLE ? [] : ['.'],
      env: { ...env, SHELLXU_DATA_DIR: data },
    });
    try {
      await expect((await restarted.firstWindow()).locator('.app-shell')).toHaveClass(
        new RegExp('theme-' + theme),
      );
    } finally {
      await restarted.close();
    }
  });
}
