import { test, expect, _electron as electron, type Page } from '@playwright/test';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { startSshServer } from '../ssh-server';

async function launch() {
  await mkdir('test-results/input', { recursive: true });
  const data = await mkdtemp(path.resolve('test-results/input/app-'));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) =>
        value !== undefined && key !== 'ELECTRON_RUN_AS_NODE' && key !== 'SHELLXU_DEV_URL',
    ),
  );
  const app = await electron.launch({
    executablePath: process.env.SHELLXU_TEST_EXECUTABLE,
    args: process.env.SHELLXU_TEST_EXECUTABLE ? [] : ['.'],
    env: { ...env, SHELLXU_DATA_DIR: data },
  });
  const page = await app.firstWindow();
  await expect(page.locator('.app-header')).toBeVisible();
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  return { app, page };
}
async function connectSsh(page: Page, port: number) {
  await page.locator('.app-header').getByRole('button', { name: '新建连接', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('会话名称', { exact: true }).fill('输入回归');
  await dialog.getByLabel('主机地址').fill('127.0.0.1');
  await dialog.getByLabel('端口', { exact: true }).fill(String(port));
  await dialog.getByLabel('用户名').fill('test');
  await dialog.getByLabel('密码', { exact: true }).fill('test-secret');
  await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
  await expect(page.locator('.connection-badge')).toHaveText('已连接');
}

test('中文输入法按 Shift 正常提交英文拼音时只发送一次', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
    await input.focus();
    const before = server.received.join('').length;
    await input.evaluate((element) => {
      const textarea = element as HTMLTextAreaElement;
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      textarea.value = 'nihao';
      textarea.dispatchEvent(
        new CompositionEvent('compositionupdate', { bubbles: true, data: 'nihao' }),
      );
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'Shift',
          code: 'ShiftLeft',
          keyCode: 16,
        }),
      );
      textarea.dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true, data: 'nihao' }),
      );
    });
    await expect.poll(() => server.received.join('').slice(before)).toBe('nihao');
    await page.waitForTimeout(80);
    expect(server.received.join('').slice(before)).toBe('nihao');
  } finally {
    await app.close();
    await server.close();
  }
});

test('中文输入法按 Shift 清空临时输入时补发英文拼音', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
    await input.focus();
    const before = server.received.join('').length;
    await input.evaluate((element) => {
      const textarea = element as HTMLTextAreaElement;
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      textarea.value = 'nihao';
      textarea.dispatchEvent(
        new CompositionEvent('compositionupdate', { bubbles: true, data: 'nihao' }),
      );
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'Shift',
          code: 'ShiftLeft',
          keyCode: 16,
        }),
      );
      textarea.value = '';
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
    });
    await expect.poll(() => server.received.join('').slice(before)).toBe('nihao');
  } finally {
    await app.close();
    await server.close();
  }
});

test('搜狗先结束组合再发 Shift keyup 时恢复拼音且不重复', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
    await input.focus();
    const before = server.received.join('').length;
    await input.evaluate((element) => {
      const textarea = element as HTMLTextAreaElement;
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      textarea.value = 'debug_wifi_show_connect_status_info';
      textarea.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          inputType: 'insertCompositionText',
          data: 'debug_wifi_show_connect_status_info',
        }),
      );
      textarea.value = '';
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
      textarea.dispatchEvent(
        new KeyboardEvent('keyup', { bubbles: true, key: 'Shift', code: 'ShiftLeft', keyCode: 16 }),
      );
    });
    await expect
      .poll(() => server.received.join('').slice(before))
      .toBe('debug_wifi_show_connect_status_info');
    await page.waitForTimeout(100);
    expect(server.received.join('').slice(before)).toBe('debug_wifi_show_connect_status_info');
  } finally {
    await app.close();
    await server.close();
  }
});

test('搜狗不发组合事件而在 Shift 后一次性插入拼音时仍发送到会话', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
    await input.focus();
    const before = server.received.join('').length;
    await input.evaluate((element) => {
      const textarea = element as HTMLTextAreaElement;
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'Shift',
          code: 'ShiftLeft',
          keyCode: 16,
        }),
      );
      textarea.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: 'nihao',
        }),
      );
      textarea.value = 'nihao';
      textarea.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: 'nihao',
        }),
      );
      textarea.dispatchEvent(
        new KeyboardEvent('keyup', { bubbles: true, key: 'Shift', code: 'ShiftLeft', keyCode: 16 }),
      );
    });
    await expect.poll(() => server.received.join('').slice(before)).toBe('nihao');
    await page.waitForTimeout(100);
    expect(server.received.join('').slice(before)).toBe('nihao');
    await input.evaluate((element) => {
      const textarea = element as HTMLTextAreaElement;
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'Shift',
          code: 'ShiftLeft',
          keyCode: 16,
        }),
      );
      textarea.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: 'ceshi',
        }),
      );
      textarea.value = 'ceshi';
      textarea.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: 'ceshi',
        }),
      );
      textarea.dispatchEvent(
        new KeyboardEvent('keyup', { bubbles: true, key: 'Shift', code: 'ShiftLeft', keyCode: 16 }),
      );
    });
    await expect.poll(() => server.received.join('').slice(before)).toBe('nihaoceshi');
  } finally {
    await app.close();
    await server.close();
  }
});

test('普通 Shift 加字母输入不会被搜狗补发逻辑重复发送', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
    await input.focus();
    const before = server.received.join('').length;
    await input.press('Shift+A');
    await expect.poll(() => server.received.join('').slice(before)).toBe('A');
    await page.waitForTimeout(100);
    expect(server.received.join('').slice(before)).toBe('A');
  } finally {
    await app.close();
    await server.close();
  }
});

test('中文候选词正常提交后按 Shift 不补发旧拼音', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
    await input.focus();
    const before = server.received.join('').length;
    await input.evaluate((element) => {
      const textarea = element as HTMLTextAreaElement;
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      textarea.value = 'nihao';
      textarea.dispatchEvent(
        new CompositionEvent('compositionupdate', { bubbles: true, data: 'nihao' }),
      );
      textarea.value = '你好';
      textarea.dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true, data: '你好' }),
      );
    });
    await expect.poll(() => server.received.join('').slice(before)).toBe('你好');
    await input.evaluate((element) => {
      element.dispatchEvent(
        new KeyboardEvent('keyup', { bubbles: true, key: 'Shift', code: 'ShiftLeft', keyCode: 16 }),
      );
    });
    await page.waitForTimeout(100);
    expect(server.received.join('').slice(before)).toBe('你好');
  } finally {
    await app.close();
    await server.close();
  }
});

test('菜单打断中文组字后恢复终端焦点，旧拼音不发送', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    const terminal = page.locator('.terminal-pane.active');
    const input = terminal.locator('.xterm-helper-textarea');
    await expect(input).toBeFocused();
    const before = server.received.join('').length;
    await input.evaluate((element: HTMLTextAreaElement) => {
      element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      element.value = 'zanshi';
      element.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'zanshi' }));
    });
    await expect(terminal.locator('.composition-view.active')).toHaveText('zanshi');
    await page.locator('.app-menu-bar').getByRole('button', { name: '编辑', exact: true }).click();
    await expect(input).not.toBeFocused();
    await expect(terminal.locator('.composition-view.active')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();

    await page.locator('.app-menu-bar').getByRole('button', { name: '关于', exact: true }).click();
    await page.getByRole('button', { name: '关闭关于' }).click();
    await expect(input).toBeFocused();
    await input.evaluate((element: HTMLTextAreaElement) => {
      element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      element.value = '恢复';
      element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '恢复' }));
    });
    await expect.poll(() => server.received.join('').slice(before)).toBe('恢复');

    const command = page.getByLabel('输入命令', { exact: true });
    await command.focus();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(command).toBeFocused();
  } finally {
    await app.close();
    await server.close();
  }
});

test('终端滚动条常显并加长，保留1px边距且拖动不改变文字布局', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    server.send(
      Array.from({ length: 200 }, (_, index) => `SCROLL ${index} 中文 English\r\n`).join(''),
    );
    const viewport = page.locator('.terminal-pane.active .xterm-viewport');
    const screen = page.locator('.terminal-pane.active .xterm-screen');
    await expect
      .poll(() => viewport.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(1000);
    await expect(viewport).toHaveCSS('right', '1px');
    const initial = await screen.boundingBox();
    const box = await viewport.boundingBox();
    if (!box || !initial) throw new Error('终端不可见');
    const metrics = () =>
      viewport.evaluate((element) => ({
        track: getComputedStyle(element, '::-webkit-scrollbar').width,
        border: getComputedStyle(element, '::-webkit-scrollbar-thumb').borderLeftWidth,
        minimum: getComputedStyle(element, '::-webkit-scrollbar-thumb').minHeight,
        top: element.scrollTop,
        height: element.scrollHeight,
        visible: element.clientHeight,
      }));
    await page.mouse.move(initial.x + 20, initial.y + 20);
    expect((await metrics()).track).toBe('12px');
    expect((await metrics()).border).toBe('0px');
    expect((await metrics()).minimum).toBe('64px');
    const before = await metrics();
    const thumbHeight = Math.max(64, (box.height * before.visible) / before.height);
    await page.mouse.move(box.x + box.width - 3, box.y + box.height - thumbHeight / 2);
    await page.screenshot({ path: 'test-results/scrollbar-hover.png' });
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 3, box.y + box.height / 2, { steps: 12 });
    await page.mouse.up();
    await expect
      .poll(() => viewport.evaluate((element) => element.scrollTop))
      .toBeLessThan(before.top - 100);
    const after = await screen.boundingBox();
    expect(after).toEqual(initial);
    await page.mouse.move(initial.x + 20, initial.y + 20);
    expect((await metrics()).border).toBe('0px');
    await page.screenshot({ path: 'test-results/scrollbar-normal.png' });
  } finally {
    await app.close();
    await server.close();
  }
});

test('SSH 方向键兼容交互菜单；Ctrl 拖选矩形；Courier New 原生字距与中英文复制准确', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
    const command = page.getByLabel('输入命令', { exact: true });
    await command.fill('from-command-window');
    await command.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('from-command-window\r');
    // Sending from the command window restores its focus asynchronously.
    // Wait for that round trip before starting independent terminal input.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await input.focus();
    for (const text of ['first-command', 'second-command', '第三条中文']) {
      await page.keyboard.insertText(text);
      await input.press('Enter');
      await expect.poll(() => server.received.join('')).toContain(text + '\r');
    }
    for (const [key, value] of [
      ['ArrowUp', '\x1b[A'],
      ['ArrowDown', '\x1b[B'],
      ['ArrowLeft', '\x1b[D'],
      ['ArrowRight', '\x1b[C'],
    ]) {
      const before = server.received.length;
      await input.press(key);
      await expect.poll(() => server.received.slice(before).join('')).toBe(value);
    }
    server.send('\x1b[?1h\r\nChoose an option: 1. Allow 2. Deny\r\n');
    await expect(page.locator('.terminal-pane.active')).toContainText('Choose an option');
    for (const [key, value] of [
      ['ArrowUp', '\x1bOA'],
      ['ArrowDown', '\x1bOB'],
    ]) {
      const before = server.received.length;
      await input.press(key);
      await expect.poll(() => server.received.slice(before).join('')).toBe(value);
    }
    server.send('\x1b[?1l');
    server.send('\x1b[2J\x1b[HAA1234ZZ\r\nBB5678YY\r\nCC9012XX\r\n中文测试AB');
    const rows = page.locator('.terminal-pane.active .xterm-rows > div');
    await expect(rows.nth(0)).toHaveText('AA1234ZZ');
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const firstSpan = await rows.nth(0).locator('span').first().boundingBox();
    const firstRow = await rows.nth(0).boundingBox();
    const first =
      firstSpan && firstRow ? { ...firstSpan, y: firstRow.y, height: firstRow.height } : null;
    const last = await rows.nth(2).boundingBox();
    if (!first || !last) throw new Error('测试文本不可见');
    const cell = first.width / 8;
    await page.evaluate(() => window.shellxu!.clipboardWrite('pending'));
    await page.keyboard.down('Control');
    await page.mouse.move(first.x + cell * 2.1, first.y + first.height / 2);
    await page.mouse.down();
    await page.mouse.move(first.x + cell * 6.1, last.y + last.height / 2, { steps: 10 });
    await page.mouse.up();
    await page.keyboard.up('Control');
    await expect
      .poll(() => page.evaluate(() => window.shellxu!.clipboardRead()))
      .toBe(['1234', '5678', '9012'].join(process.platform === 'win32' ? '\r\n' : '\n'));
    server.send('\x1b[?1000h');
    await expect(page.locator('.terminal-pane.active .xterm')).toHaveClass(/enable-mouse-events/);
    const beforeMouse = server.received.length;
    await page.evaluate(() => window.shellxu!.clipboardWrite('pending-mouse-mode'));
    await page.keyboard.down('Control');
    await page.mouse.move(first.x + cell * 2.1, first.y + first.height / 2);
    await page.mouse.down();
    await page.mouse.move(first.x + cell * 6.1, last.y + last.height / 2, { steps: 10 });
    await page.mouse.up();
    await page.keyboard.up('Control');
    await expect
      .poll(() => page.evaluate(() => window.shellxu!.clipboardRead()))
      .toBe(['1234', '5678', '9012'].join(process.platform === 'win32' ? '\r\n' : '\n'));
    expect(server.received.slice(beforeMouse).join('')).toBe('');
    server.send('\x1b[?1000l');
    await expect(page.locator('.terminal-pane.active .xterm')).not.toHaveClass(
      /enable-mouse-events/,
    );
    server.send('\x1b[2J\x1b[H中文测试AB\r\n');
    const chinese = rows.nth(0);
    await expect(chinese).toHaveText('中文测试AB');
    const dimensions = await chinese.evaluate((element) => {
      const style = getComputedStyle(element);
      const canvas = document.createElement('canvas').getContext('2d')!;
      canvas.font = `${style.fontSize} ${style.fontFamily}`;
      const spans = [...element.children];
      return {
        width: spans.reduce((width, span) => width + span.getBoundingClientRect().width, 0),
        ink: canvas.measureText('中文测试AB').width,
        font: style.fontFamily,
        asciiAdvance: canvas.measureText('W').width,
      };
    });
    expect(dimensions.font).toContain('Courier New');
    expect(Math.abs(dimensions.width - cell * 10)).toBeLessThan(0.2);
    expect(Math.abs(cell - dimensions.asciiAdvance)).toBeLessThan(0.1);
    const box = await chinese.locator(':scope > span').first().boundingBox();
    if (!box) throw new Error('中文文本不可见');
    await page.mouse.move(box.x + 0.1, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + dimensions.width + 0.1, box.y + box.height / 2);
    await page.mouse.up();
    await expect
      .poll(() => page.evaluate(() => window.shellxu!.clipboardRead()))
      .toBe('中文测试AB');
    server.send('\x1b[2J\x1b[Habc_def-ghi.jkl/path\r\n');
    await expect(rows.nth(0)).toHaveText('abc_def-ghi.jkl/path');
    const wordRow = await rows.nth(0).boundingBox();
    if (!wordRow) throw new Error('双击测试文本不可见');
    await page.mouse.dblclick(wordRow.x + cell * 2.5, wordRow.y + wordRow.height / 2);
    await expect.poll(() => page.evaluate(() => window.shellxu!.clipboardRead())).toBe('abc_def');
    await page.mouse.dblclick(wordRow.x + cell * 9.5, wordRow.y + wordRow.height / 2);
    await expect.poll(() => page.evaluate(() => window.shellxu!.clipboardRead())).toBe('ghi');
    await page.screenshot({ path: 'test-results/input/chinese-selection.png' });
  } finally {
    await app.close();
    await server.close();
  }
});

test('串口退格、历史输入、传输进度隔离及重连后的字符集恢复', async () => {
  const { app, page } = await launch();
  try {
    await app.evaluate(({ ipcMain, BrowserWindow }) => {
      const writes: string[] = [];
      (globalThis as any).__serialWrites = writes;
      ipcMain.removeHandler('session:connect');
      ipcMain.handle('session:connect', (_event, id) => {
        const view = (globalThis as any).__serialView;
        BrowserWindow.getAllWindows()[0].webContents.send('session:event', {
          type: 'state',
          session: { ...view, id, state: 'connected' },
        });
      });
      ipcMain.removeHandler('session:write');
      ipcMain.handle('session:write', (_event, _id, text) => {
        writes.push(text);
      });
    });
    // Create through the actual connection dialog, with only the hardware boundary mocked.
    for (const mode of ['DEL', 'BS']) {
      await page
        .locator('.app-header')
        .getByRole('button', { name: '新建连接', exact: true })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: '串口', exact: false }).first().click();
      await dialog.getByLabel('会话名称', { exact: true }).fill('串口退格 ' + mode);
      await dialog.getByPlaceholder('COM3').fill('COM9999');
      await dialog.getByLabel('退格键', { exact: true }).selectOption(mode);
      await app.evaluate(async (_electron, selected) => {
        // session:create normally publishes the idle view before connect.
        (globalThis as any).__serialView = {
          profile: { kind: 'serial', backspace: selected, name: '串口', path: 'COM9999' },
        };
      }, mode);
      await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
      await expect(page.locator('.connection-badge')).toHaveText('已连接');
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
      for (const [key, expected] of [
        ['Backspace', mode === 'BS' ? '\b' : '\x7f'],
        ['Delete', mode === 'BS' ? '\b' : '\x7f'],
        ['Control+Backspace', mode === 'BS' ? '\x7f' : '\b'],
        ['Control+Delete', mode === 'BS' ? '\x7f' : '\b'],
      ]) {
        const before = await app.evaluate(() => (globalThis as any).__serialWrites.length);
        await input.press(key);
        await expect
          .poll(() => app.evaluate((_, at) => (globalThis as any).__serialWrites.slice(at), before))
          .toEqual([expected]);
      }
      if (mode === 'DEL') {
        const id = await page.locator('.tab.active').getAttribute('data-session-id');
        await app.evaluate(({ BrowserWindow }, id) => {
          let counter = 0;
          (globalThis as any).__historyLogTimer = setInterval(
            () =>
              BrowserWindow.getAllWindows()[0].webContents.send('session:event', {
                type: 'data',
                id,
                data: `DEVICE LOG ${counter++}\r\n`,
              }),
            8,
          );
        }, id);
        try {
          const commandBox = page.getByLabel('输入命令', { exact: true });
          for (const command of ['older-command', 'first-native', 'first-native']) {
            await commandBox.fill(command);
            await commandBox.press('Enter');
          }
          await expect
            .poll(() => app.evaluate(() => (globalThis as any).__serialWrites.join('')))
            .toContain('first-native\r');
          await input.focus();
          const longCommand = 'debug_wifi_show_connect_status_info';
          await input.pressSequentially(longCommand);
          await input.press('Enter');
          await commandBox.press('ArrowUp');
          await expect(commandBox).toHaveValue('first-native');
          await commandBox.press('ArrowUp');
          await expect(commandBox).toHaveValue('older-command');
          await input.focus();
          const offset = await app.evaluate(() => (globalThis as any).__serialWrites.length);
          await input.press('ArrowUp');
          await input.press('ArrowUp');
          await input.press('ArrowDown');
          await input.press('Enter');
          await expect
            .poll(() =>
              app.evaluate((_, offset) => (globalThis as any).__serialWrites.slice(offset), offset),
            )
            .toEqual(['\x1b[A', '\x1b[A', '\x1b[B', '\r']);
          await expect(page.locator('.terminal-pane.active')).toContainText('DEVICE LOG');
        } finally {
          await app.evaluate(() => clearInterval((globalThis as any).__historyLogTimer));
        }
      }
    }
    const ids = await page
      .locator('.tab[data-session-id]')
      .evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.sessionId!));
    expect(ids).toHaveLength(2);
    await app.evaluate(({ BrowserWindow }, id) => {
      BrowserWindow.getAllWindows()[0].webContents.send('session:event', {
        type: 'state',
        session: {
          id,
          state: 'connected',
          profile: { kind: 'serial', path: 'COM9999', name: '串口退格 DEL', backspace: 'DEL' },
          transfer: {
            protocol: 'ymodem',
            direction: 'upload',
            fileName: 'only-first-session.bin',
            transferred: 512,
            total: 1024,
            startedAt: Date.now(),
            status: 'transferring',
            errors: 0,
          },
        },
      });
    }, ids[0]);
    await page.locator(`.tab[data-session-id="${ids[0]}"]`).click();
    await expect(page.getByLabel('文件传输进度')).toContainText('only-first-session.bin');
    await page.locator(`.tab[data-session-id="${ids[1]}"]`).click();
    await expect(page.getByLabel('文件传输进度')).toHaveCount(0);
    await page.locator(`.tab[data-session-id="${ids[0]}"]`).click();
    await expect(page.getByLabel('文件传输进度')).toContainText('only-first-session.bin');
    await app.evaluate(({ BrowserWindow }, id) => {
      const webContents = BrowserWindow.getAllWindows()[0].webContents;
      webContents.send('session:event', { type: 'data', id, data: '\x1b(0graphics_mode\r\n' });
      webContents.send('session:event', {
        type: 'state',
        session: {
          id,
          state: 'disconnected',
          profile: { kind: 'serial', path: 'COM9999', name: '串口退格 DEL', backspace: 'DEL' },
          transfer: undefined,
        },
      });
    }, ids[0]);
    await expect(page.locator('.connection-badge')).toHaveText('已断开');
    await app.evaluate(({ BrowserWindow }, id) => {
      const webContents = BrowserWindow.getAllWindows()[0].webContents;
      webContents.send('session:event', {
        type: 'state',
        session: {
          id,
          state: 'connected',
          profile: { kind: 'serial', path: 'COM9999', name: '串口退格 DEL', backspace: 'DEL' },
          transfer: undefined,
        },
      });
    }, ids[0]);
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await app.evaluate(({ BrowserWindow }, id) => {
      BrowserWindow.getAllWindows()[0].webContents.send('session:event', {
        type: 'data',
        id,
        data: 'charset_restored_plain_text\r\n',
      });
    }, ids[0]);
    await expect(page.locator('.terminal-pane.active')).toContainText(
      'charset_restored_plain_text',
    );
  } finally {
    await app.close();
  }
});

test('串口 Tab 补全和历史翻选交给设备，显示设备回传的完整命令', async () => {
  const { app, page } = await launch();
  try {
    await app.evaluate(({ ipcMain, BrowserWindow }) => {
      (globalThis as any).__serialWrites = [];
      ipcMain.removeHandler('session:connect');
      ipcMain.handle('session:connect', (_event, id) => {
        BrowserWindow.getAllWindows()[0].webContents.send('session:event', {
          type: 'state',
          session: {
            id,
            state: 'connected',
            profile: { kind: 'serial', path: 'COM9999', name: '补全回归', backspace: 'DEL' },
          },
        });
      });
      ipcMain.removeHandler('session:write');
      ipcMain.handle('session:write', (_event, _id, text) => {
        (globalThis as any).__serialWrites.push(text);
      });
    });
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '串口', exact: false }).first().click();
    await dialog.getByLabel('会话名称', { exact: true }).fill('补全回归');
    await dialog.getByPlaceholder('COM3').fill('COM9999');
    await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    const id = await page.locator('.tab.active').getAttribute('data-session-id');
    const sendDevice = (data: string) =>
      app.evaluate(
        ({ BrowserWindow }, payload) => {
          BrowserWindow.getAllWindows()[0].webContents.send('session:event', {
            type: 'data',
            ...payload,
          });
        },
        { id, data },
      );
    await sendDevice('root@device:/# ');
    const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
    await input.focus();
    await input.pressSequentially('v4l2-sysfs');
    await sendDevice('v4l2-sysfs');
    await expect(page.locator('.terminal-pane.active .xterm-rows')).toContainText(
      'root@device:/# v4l2-sysfs',
    );
    await input.press('Tab');
    await expect
      .poll(() => app.evaluate(() => (globalThis as any).__serialWrites.at(-1)))
      .toBe('\t');
    await sendDevice('-pa');
    await expect(page.locator('.terminal-pane.active .xterm-rows')).toContainText('v4l2-sysfs-pa');
    await sendDevice('th ');
    await expect(page.locator('.terminal-pane.active .xterm-rows')).toContainText(
      'v4l2-sysfs-path',
    );
    await input.press('Enter');
    const offset = await app.evaluate(() => (globalThis as any).__serialWrites.length);
    await input.press('ArrowUp');
    await expect
      .poll(() => app.evaluate((_, at) => (globalThis as any).__serialWrites.slice(at), offset))
      .toEqual(['\x1b[A']);
    await sendDevice('\r\nroot@device:/# v4l2-sysfs-path');
    await expect(page.locator('.terminal-pane.active .xterm-rows')).toContainText(
      'root@device:/# v4l2-sysfs-path',
    );
  } finally {
    await app.close();
  }
});

test('串口高速持续输出和缓冲区淘汰时，小幅滚轮仍能双向回看', async () => {
  test.setTimeout(45000);
  const { app, page } = await launch();
  try {
    await page.evaluate(async () => {
      const api = window.shellxu!;
      const boot = await api.bootstrap();
      await api.saveSettings({ ...boot.settings, scrollbackLines: 5000 });
    });
    await page.reload();
    await expect(page.locator('.app-header')).toBeVisible();
    await app.evaluate(({ ipcMain, BrowserWindow }) => {
      ipcMain.removeHandler('session:connect');
      ipcMain.handle('session:connect', (_event, id) => {
        (globalThis as any).__scrollSessionId = id;
        BrowserWindow.getAllWindows()[0].webContents.send('session:event', {
          type: 'state',
          session: {
            id,
            state: 'connected',
            profile: { kind: 'serial', path: 'COM9999', name: '滚动压力测试', baudRate: 115200 },
          },
        });
      });
    });
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '串口', exact: false }).first().click();
    await dialog.getByLabel('会话名称', { exact: true }).fill('滚动压力测试');
    await dialog.getByPlaceholder('COM3').fill('COM9999');
    await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await app.evaluate(({ BrowserWindow }) => {
      const state = globalThis as any;
      state.__scrollLine = 0;
      const initial = Array.from(
        { length: 6000 },
        () => 'LOG ' + String(state.__scrollLine++).padStart(8, '0') + ' device status OK\r\n',
      ).join('');
      BrowserWindow.getAllWindows()[0].webContents.send('session:event', {
        type: 'data',
        id: state.__scrollSessionId,
        data: initial,
      });
      const send = () => {
        const data = Array.from(
          { length: 8 },
          () => 'LOG ' + String(state.__scrollLine++).padStart(8, '0') + ' device status OK\r\n',
        ).join('');
        BrowserWindow.getAllWindows()[0].webContents.send('session:event', {
          type: 'data',
          id: state.__scrollSessionId,
          data,
        });
      };
      state.__scrollTimer = setInterval(send, 8);
    });
    const viewport = page.locator('.terminal-pane.active .xterm-viewport');
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(2000);
    await viewport.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -1000 }));
    });
    await expect(page.locator('.terminal-pane.active')).toHaveAttribute(
      'data-scrolled-back',
      'true',
    );
    const startLine = await app.evaluate(() => (globalThis as any).__scrollLine);
    // Small wheel ticks must work in both directions while new data is arriving.
    for (const direction of [-1, 1, -1, 1]) {
      const result = await viewport.evaluate(async (el, direction) => {
        const positions: number[] = [];
        for (let tick = 0; tick < 12; tick++) {
          const firstLine = () =>
            Number(
              el
                .parentElement!.querySelector('.xterm-rows > div')!
                .textContent!.match(/LOG (\d+)/)![1],
            );
          const before = firstLine();
          el.dispatchEvent(
            new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: direction * 48 }),
          );
          await new Promise((resolve) => setTimeout(resolve, 24));
          positions.push((firstLine() - before) * direction);
        }
        return positions;
      }, direction);
      expect(result.filter((delta) => delta > 0).length).toBeGreaterThanOrEqual(10);
    }
    expect(await app.evaluate(() => (globalThis as any).__scrollLine)).toBeGreaterThan(
      startLine + 500,
    );
    await page.screenshot({ path: 'test-results/serial-scroll-pressure.png' });
  } finally {
    await app.evaluate(() => clearInterval((globalThis as any).__scrollTimer));
    await app.close();
  }
});

test('选区滚出视口后顶部不出现假高亮，滚回后保留选区和复制内容', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    server.send(
      Array.from(
        { length: 600 },
        (_, i) => 'ROW' + String(i).padStart(4, '0') + ' selection_buffer_text tail\r\n',
      ).join(''),
    );
    const rows = page.locator('.terminal-pane.active .xterm-rows > div');
    await expect(page.locator('.terminal-pane.active .xterm-rows')).toContainText('ROW0599');
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(rows.nth(10)).toContainText('selection_buffer_text');
    const row = rows.nth(10),
      text = (await row.textContent())!;
    const box = await row.boundingBox(),
      span = await row.locator('span').first().boundingBox();
    if (!box || !span) throw new Error('测试日志不可见');
    const cell = span.width / text.length,
      begin = text.indexOf('selection_buffer_text');
    await page.mouse.move(span.x + cell * (begin + 0.1), box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      span.x + cell * (begin + 'selection_buffer_text'.length + 0.1),
      box.y + box.height / 2,
      { steps: 8 },
    );
    await page.mouse.up();
    await expect
      .poll(() => page.evaluate(() => window.shellxu!.clipboardRead()))
      .toBe('selection_buffer_text');
    const selections = page.locator('.terminal-pane.active .xterm-selection > div');
    const visible = () =>
      selections.evaluateAll(
        (elements) =>
          elements.filter(
            (el) =>
              getComputedStyle(el).visibility !== 'hidden' &&
              getComputedStyle(el).display !== 'none' &&
              el.getBoundingClientRect().height > 0 &&
              el.getBoundingClientRect().width > 0,
          ).length,
      );
    await expect.poll(visible).toBeGreaterThan(0);
    const screen = await page.locator('.terminal-pane.active .xterm-screen').boundingBox();
    if (!screen) throw new Error('终端不可见');
    await page.mouse.move(screen.x + screen.width * 0.8, screen.y + screen.height / 2);
    await page.mouse.wheel(0, -1600);
    await expect.poll(visible).toBe(0);
    await page.evaluate(() => window.shellxu!.clipboardWrite('pending'));
    const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
    await input.focus();
    await input.press('Control+Shift+c');
    await expect
      .poll(() => page.evaluate(() => window.shellxu!.clipboardRead()))
      .toBe('selection_buffer_text');
    await page.locator('.terminal-pane.active .scroll-lock').click();
    await expect.poll(visible).toBeGreaterThan(0);
  } finally {
    await app.close();
    await server.close();
  }
});

test('编辑、视图等菜单在终端按下鼠标时即收起，不依赖终端冒泡 click', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await connectSsh(page, server.port);
    const box = await page.locator('.terminal-pane.active .xterm-screen').boundingBox();
    if (!box) throw new Error('终端不可见');
    for (const menu of ['编辑', '视图', '工具', '会话']) {
      await page.locator('.app-menu-bar').getByRole('button', { name: menu, exact: true }).click();
      await expect(page.locator('.app-menu-dropdown')).toBeVisible();
      await page.locator('.app-menu-dropdown').hover();
      await expect(page.locator('.app-menu-dropdown')).toBeVisible();
      await page.mouse.move(box.x + box.width * 0.7, box.y + 80);
      await page.mouse.down();
      await expect(page.locator('.app-menu-dropdown')).toHaveCount(0);
      await page.mouse.move(box.x + box.width * 0.8, box.y + 80, { steps: 4 });
      await page.mouse.up();
    }
  } finally {
    await app.close();
    await server.close();
  }
});
