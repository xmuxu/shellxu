import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rename, utimes, writeFile } from 'node:fs/promises';
import { startSshServer } from '../ssh-server';

async function launch(directory?: string, development = false) {
  const root = path.join(process.cwd(), 'test-results', 'desktop');
  await mkdir(root, { recursive: true });
  const data = directory || (await mkdtemp(path.join(root, 'app-')));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !['ELECTRON_RUN_AS_NODE', 'SHELLXU_DEV_URL'].includes(entry[0]),
    ),
  );
  const app = await electron.launch({
    executablePath: process.env.SHELLXU_TEST_EXECUTABLE,
    args: process.env.SHELLXU_TEST_EXECUTABLE ? [] : ['.'],
    cwd: process.cwd(),
    env: {
      ...env,
      SHELLXU_DATA_DIR: data,
      ...(development ? { SHELLXU_DEV_URL: 'http://127.0.0.1:5173' } : {}),
    },
  });
  const page = await app.firstWindow();
  const diagnostics: string[] = [];
  page.on('pageerror', (error) => diagnostics.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') diagnostics.push(message.text());
  });
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().forEach((w) => w.hide());
  });
  try {
    await expect(
      page.locator('.app-header').getByRole('button', { name: /^(新建连接|New Connection)$/ }),
    ).toBeVisible({ timeout: 15000 });
  } catch (error) {
    await app.close();
    throw new Error(String(error) + '\n' + diagnostics.join('\n'));
  }
  return { app, page, data };
}
async function safeClose(app: ElectronApplication) {
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  await app.close();
}

test('界面语言即时切换，英文布局和重启记忆正常', async () => {
  const initial = await launch();
  try {
    const { page, app, data } = initial;
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(950, 650));
    await page.getByRole('button', { name: /^(展开会话管理|Show sessions|Expand session manager)$/ }).click();
    await page.getByRole('button', { name: /^(偏好设置|Preferences)$/ }).click();
    const language = page.getByLabel(/^(界面语言|Interface language)$/);
    await expect(language).toHaveValue('system');
    await language.selectOption('en');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('heading', { name: 'Preferences' })).toBeVisible();
    await expect.poll(async () => {
      const config = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
      return config.settings.uiLanguage;
    }).toBe('en');
    await page.getByRole('button', { name: 'Close preferences' }).click();

    await page.mouse.move(600, 300);
    const sidebarLabel = page.getByRole('button', { name: 'Expand session manager' });
    await expect(sidebarLabel).toHaveText('Session Manager');
    expect(await sidebarLabel.evaluate((button) => {
      const range = document.createRange();
      range.selectNodeContents(button);
      const text = range.getBoundingClientRect();
      const label = button.getBoundingClientRect();
      return text.height > 0 && text.top >= label.top && text.bottom <= label.bottom;
    })).toBe(true);

    await page.locator('.app-header').getByRole('button', { name: 'New Connection', exact: true }).click();
    const connection = page.getByRole('dialog');
    await expect(connection.getByLabel('Host address')).toBeVisible();
    expect(await connection.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await connection.getByLabel('Host address').fill('localhost');
    await connection.getByLabel('Username').fill('tester');
    await connection.getByLabel('Authentication').selectOption('key');
    await connection.getByRole('button', { name: 'Save and Connect' }).click();
    await expect(connection.getByText('Select a private key file', { exact: true })).toBeVisible();
    await connection.getByRole('button', { name: 'Close dialog' }).click();

    await page.locator('.app-menu-bar').getByRole('button', { name: 'Tools', exact: true }).click();
    await page.locator('.app-menu-dropdown').getByRole('button', { name: 'Logging', exact: true }).click();
    const logging = page.getByRole('dialog', { name: 'Log Settings' });
    await expect(logging.getByLabel('Save Session Logs')).toBeVisible();
    await expect(logging.getByLabel('Start a new log at midnight')).toBeVisible();
    expect(await logging.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  } finally {
    await safeClose(initial.app);
  }

  const reloaded = await launch(initial.data);
  try {
    await expect(reloaded.page.locator('html')).toHaveAttribute('lang', 'en');
    await reloaded.page.getByRole('button', { name: /^(Show sessions|Expand session manager)$/ }).click();
    await reloaded.page.getByRole('button', { name: 'Preferences' }).click();
    const language = reloaded.page.getByLabel(/^(界面语言|Interface language)$/);
    await expect(language).toHaveValue('en');
    await language.selectOption('zh-CN');
    await expect(reloaded.page.getByRole('heading', { name: '偏好设置' })).toBeVisible();
    await expect(reloaded.page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  } finally {
    await safeClose(reloaded.app);
  }
});

test('保存日志默认关闭且不生成文件，每日零点新建选项默认开启', async () => {
  const server = await startSshServer();
  const { app, page, data } = await launch();
  try {
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    });
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page
      .locator('.app-menu-dropdown')
      .getByRole('button', { name: '日志', exact: true })
      .click();
    const logging = page.getByRole('dialog', { name: '日志设置' });
    await expect(logging.getByLabel('记录所有会话')).toHaveCount(0);
    await expect(logging.getByLabel('保存日志')).not.toBeChecked();
    const downloads = await app.evaluate(({ app }) => app.getPath('downloads'));
    await expect(logging.getByLabel('日志保存位置')).toHaveValue(downloads);
    await expect(logging.getByLabel('每日零点新建日志')).toBeChecked();
    const optionRows = await logging
      .locator('.log-options-row label')
      .evaluateAll((labels) => labels.map((label) => label.getBoundingClientRect().top));
    expect(Math.max(...optionRows) - Math.min(...optionRows)).toBeLessThan(2);
    await logging.getByRole('button', { name: '关闭日志设置' }).click();
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const connection = page.getByRole('dialog');
    await connection.getByLabel('会话名称', { exact: true }).fill('默认记录');
    await connection.getByLabel('主机地址').fill('127.0.0.1');
    await connection.getByLabel('端口', { exact: true }).fill(String(server.port));
    await connection.getByLabel('用户名').fill('test');
    await connection.getByLabel('密码', { exact: true }).fill('test-secret');
    await connection.getByRole('button', { name: '保存并连接', exact: true }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    server.send('DEFAULT_LOG_OUTPUT\r\n');
    await expect(page.locator('.terminal-pane.active')).toContainText('DEFAULT_LOG_OUTPUT');
    expect((await readdir(data)).filter((file) => file.endsWith('.log'))).toHaveLength(0);
  } finally {
    await safeClose(app);
    await server.close();
  }
});

test('命令窗口默认完整显示两行，拖动高度后重启恢复', async () => {
  let { app, page, data } = await launch();
  try {
    await page.getByRole('button', { name: /新建本地终端/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('命令行类型').selectOption('cmd');
    await dialog.getByLabel('会话名称', { exact: true }).fill('高度测试');
    await dialog.getByRole('button', { name: '保存并连接' }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    const window = page.getByRole('region', { name: '命令窗口' });
    await expect(window).toHaveCSS('height', '99px');
    const input = page.getByLabel('输入命令');
    const sizing = await input.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        height: element.clientHeight,
        twoLines:
          2 * Number.parseFloat(style.lineHeight) +
          Number.parseFloat(style.paddingTop) +
          Number.parseFloat(style.paddingBottom),
      };
    });
    expect(sizing.height).toBeGreaterThanOrEqual(sizing.twoLines);
    const resizer = page.getByRole('separator', { name: '调整命令窗口高度' });
    const box = await resizer.boundingBox();
    if (!box) throw new Error('命令窗口高度调节器不可见');
    await page.mouse.move(box.x + 20, box.y + 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 20, box.y - 40);
    await page.mouse.up();
    await expect
      .poll(async () => {
        const config = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
        return config.settings.commandWindowHeight;
      })
      .toBeGreaterThan(64);
    const saved = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
    await safeClose(app);
    ({ app, page } = await launch(data));
    await page.getByLabel('展开会话管理').click();
    await page.getByTitle('双击连接').filter({ hasText: '高度测试' }).dblclick();
    await expect(page.getByRole('region', { name: '命令窗口' })).toHaveCSS(
      'height',
      `${saved.settings.commandWindowHeight + 35}px`,
    );
  } finally {
    await safeClose(app);
  }
});

test('自动化脚本实时跟随输出、可选保存且重启记住最后脚本', async () => {
  test.setTimeout(60000);
  const server = await startSshServer();
  let { app, page, data } = await launch();
  const openAutomation = async () => {
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('button', { name: '自动化脚本', exact: true }).click();
  };
  try {
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    });
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const connection = page.getByRole('dialog');
    await connection.getByLabel('会话名称', { exact: true }).fill('输出验证');
    await connection.getByLabel('主机地址').fill('127.0.0.1');
    await connection.getByLabel('端口', { exact: true }).fill(String(server.port));
    await connection.getByLabel('用户名').fill('test');
    await connection.getByLabel('密码', { exact: true }).fill('test-secret');
    await connection.getByRole('button', { name: '保存并连接', exact: true }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await page.evaluate(async () => {
      await window.shellxu!.automationSaveScript('AAA', 'powershell', 'Write-Output "AAA"');
      await window.shellxu!.automationSaveScript(
        'ZZZ',
        'powershell',
        '1..100 | ForEach-Object { Write-Output "实时中文 $_" }; Start-Sleep -Milliseconds 2300; Write-Output "结束"',
      );
    });
    await openAutomation();
    const dialog = () => page.getByRole('dialog', { name: '自动化脚本' });
    await expect(dialog().getByLabel('保存运行输出')).not.toBeChecked();
    const draftFile = path.join(data, '快捷保存测试.ps1');
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, draftFile);
    const editor = dialog().getByLabel('PowerShell 脚本内容');
    const run = dialog().getByRole('button', { name: '运行', exact: true });
    const saveHint = dialog().getByText('请先保存脚本，再运行', { exact: true });
    await dialog().getByRole('button', { name: '新建', exact: true }).click();
    await editor.fill('Write-Output "首次保存"');
    await expect(run).toBeDisabled();
    await expect(saveHint).toBeVisible();
    await editor.press('Control+s');
    await expect(run).toBeEnabled();
    await expect(saveHint).toHaveCount(0);
    expect(await readFile(draftFile, 'utf8')).toContain('首次保存');
    await editor.fill('Write-Output "覆盖保存"');
    await expect(run).toBeDisabled();
    await expect(saveHint).toBeVisible();
    await editor.press('Control+s');
    await expect(run).toBeEnabled();
    await expect(saveHint).toHaveCount(0);
    expect(await readFile(draftFile, 'utf8')).toContain('覆盖保存');
    await dialog().getByLabel('脚本列表').selectOption('ZZZ');
    await expect(dialog().getByLabel('脚本名称')).toHaveValue('ZZZ');
    await dialog().getByRole('button', { name: '运行', exact: true }).click();
    const output = dialog().getByLabel('自动化脚本运行输出');
    await expect(output).toContainText('实时中文 100');
    await expect(output).not.toContainText('结束');
    await expect
      .poll(() => output.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThanOrEqual(1);
    await expect(output).toContainText('结束');
    expect(
      (await readdir(path.join(data, 'script-logs'))).filter((file) => file.endsWith('.log')),
    ).toEqual([]);
    const customLogs = path.join(data, '自定义 运行输出');
    await mkdir(customLogs);
    await app.evaluate(({ dialog }, directory) => {
      const defaults: Array<string | undefined> = [];
      (globalThis as any).__automationOutputPickerDefaults = defaults;
      dialog.showOpenDialog = async (windowOrOptions, options?) => {
        defaults.push(
          ((options ?? windowOrOptions) as import('electron').OpenDialogOptions).defaultPath,
        );
        return defaults.length === 1
          ? { canceled: true, filePaths: [] }
          : { canceled: false, filePaths: [directory] };
      };
    }, customLogs);
    const saveOutput = dialog().getByLabel('保存运行输出');
    await saveOutput.click();
    await expect
      .poll(() => app.evaluate(() => (globalThis as any).__automationOutputPickerDefaults.length))
      .toBe(1);
    await expect(saveOutput).not.toBeChecked();
    await saveOutput.click();
    await expect(saveOutput).toBeChecked();
    expect(await app.evaluate(() => (globalThis as any).__automationOutputPickerDefaults)).toEqual([
      path.join(data, 'script-logs'),
      path.join(data, 'script-logs'),
    ]);
    await dialog().getByRole('button', { name: '运行', exact: true }).click();
    await expect(output).not.toContainText('结束');
    await expect
      .poll(async () => (await readdir(customLogs)).filter((file) => file.endsWith('.log')).length)
      .toBe(1);
    await expect(output).toContainText('结束');
    await dialog().getByRole('button', { name: '运行', exact: true }).click();
    await expect
      .poll(async () => (await readdir(customLogs)).filter((file) => file.endsWith('.log')).length)
      .toBe(2);
    await expect(output).toContainText('结束');
    const exportPath = path.join(data, 'automation-export.json');
    await dialog().getByLabel('关闭自动化脚本').click();
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, exportPath);
    await page.locator('.app-menu-bar').getByRole('button', { name: '会话', exact: true }).click();
    await page.getByRole('button', { name: '导出配置', exact: true }).click();
    await expect(page.locator('.toast')).toContainText('配置已导出');
    const exported = JSON.parse(await readFile(exportPath, 'utf8'));
    expect(exported.settings).toMatchObject({
      automationSaveOutput: true,
      automationOutputDirectory: customLogs,
    });
    await safeClose(app);
    ({ app, page } = await launch(data));
    await openAutomation();
    await expect(dialog().getByLabel('脚本列表')).toHaveValue('ZZZ');
    await expect(dialog().getByLabel('保存运行输出')).toBeChecked();
    await dialog().getByLabel('保存运行输出').uncheck();
    await expect(dialog().getByLabel('保存运行输出')).not.toBeChecked();
    await dialog().getByLabel('关闭自动化脚本').click();
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    }, exportPath);
    await page.locator('.app-menu-bar').getByRole('button', { name: '会话', exact: true }).click();
    await page.getByRole('button', { name: '导入配置', exact: true }).click();
    await expect(page.locator('.toast')).toContainText('配置已导入');
    await openAutomation();
    await expect(dialog().getByLabel('保存运行输出')).toBeChecked();
  } finally {
    await safeClose(app);
    await server.close();
  }
});

test('脚本下拉最多 30 项，失效路径隐藏，Python 检测失败醒目显示', async () => {
  const root = path.join(process.cwd(), 'test-results', 'desktop');
  await mkdir(root, { recursive: true });
  const data = await mkdtemp(path.join(root, 'script-options-'));
  const scripts = path.join(data, 'scripts');
  await mkdir(scripts);
  for (let i = 1; i <= 32; i++) {
    const file = path.join(scripts, `script-${i}.ps1`);
    await writeFile(file, 'Write-Output "PowerShell"');
    await utimes(file, 1700000000 + i, 1700000000 + i);
  }
  const obsolete = path.join(data, 'missing.ps1');
  await writeFile(
    path.join(data, 'script-locations.json'),
    JSON.stringify({ files: { missing: obsolete } }),
  );
  await writeFile(
    path.join(data, 'config.json'),
    JSON.stringify({
      version: 1,
      profiles: [],
      settings: { automationLastScript: 'script-1' },
      knownHosts: {},
    }),
  );
  const { app, page } = await launch(data);
  try {
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('automation:python-status');
      ipcMain.handle('automation:python-status', () => {
        throw new Error('未检测到 Python。请安装 Python 3.7 或以上版本，或手动选择 python.exe');
      });
    });
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('button', { name: '自动化脚本', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '自动化脚本' });
    const list = dialog.getByLabel('脚本列表');
    const options = list.locator('option[value]:not([value=""])');
    await expect(list).toHaveValue('script-1');
    await expect(options).toHaveCount(30);
    await expect(options.first()).toHaveAttribute('value', 'script-32');
    await expect(list.locator('option[value="missing"]')).toHaveCount(0);
    const moved = path.join(data, 'script-32.ps1');
    await rename(path.join(scripts, 'script-32.ps1'), moved);
    await list.selectOption('script-32');
    await expect(dialog.getByRole('status')).toContainText('脚本文件已移走');
    await expect(list.locator('option[value="script-32"]')).toHaveCount(0);
    await expect(list).toHaveValue('script-1');
    await dialog.getByRole('button', { name: '新建', exact: true }).click();
    await expect(list.locator('option[value="script-1"]')).toHaveCount(0);
    await expect(options).toHaveCount(30);
    await dialog.getByLabel('语言', { exact: true }).selectOption('python');
    const warning = dialog.getByRole('alert');
    await expect(warning).toContainText('未检测到 Python');
    await expect(warning).toHaveCSS('font-weight', '700');
    await expect(warning).toHaveCSS('white-space', 'normal');
    const colors = await warning.evaluate((node) => {
      const style = getComputedStyle(node);
      const sample = document.createElement('span');
      sample.style.color = 'var(--ui-dialog-warning)';
      node.append(sample);
      const expected = getComputedStyle(sample).color;
      sample.remove();
      return { actual: style.color, expected };
    });
    expect(colors.actual).toBe(colors.expected);
  } finally {
    await safeClose(app);
  }
});

test('Python 自动化脚本选择解释器、保存和运行', async () => {
  const python = process.env.SHELLXU_TEST_PYTHON_37;
  test.skip(!python, '需要 Python 3.7 测试解释器');
  const server = await startSshServer();
  const { app, page, data } = await launch();
  try {
    const filePath = path.join(data, '巡检 脚本.py');
    await app.evaluate(
      ({ dialog }, paths) => {
        dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.python] });
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.filePath });
      },
      { python: python!, filePath },
    );
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const connection = page.getByRole('dialog');
    await connection.getByLabel('会话名称', { exact: true }).fill('Python SSH');
    await connection.getByLabel('主机地址').fill('127.0.0.1');
    await connection.getByLabel('端口', { exact: true }).fill(String(server.port));
    await connection.getByLabel('用户名').fill('test');
    await connection.getByLabel('密码', { exact: true }).fill('test-secret');
    await connection.getByRole('button', { name: '保存并连接', exact: true }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('button', { name: '自动化脚本', exact: true }).click();
    const automation = page.getByRole('dialog', { name: '自动化脚本' });
    await automation.getByLabel('语言', { exact: true }).selectOption('python');
    await automation.getByRole('button', { name: '选择解释器…' }).click();
    await expect(automation.getByText(/Python 3\.7\.\d+ ·/)).toBeVisible();
    const editor = automation.getByLabel('Python 脚本内容');
    await editor.fill('print("Python 中文输出")\nSendCommand("shellxu-python-check")');
    const run = automation.getByRole('button', { name: '运行', exact: true });
    await expect(run).toBeDisabled();
    await editor.press('Control+s');
    await expect(automation.getByLabel('脚本列表')).toHaveValue('巡检 脚本.py');
    await run.click();
    await expect(automation.getByLabel('自动化脚本运行输出')).toContainText('Python 中文输出');
    await expect.poll(() => server.received.join('')).toContain('shellxu-python-check\r');
    expect(await readFile(filePath, 'utf8')).toContain('SendCommand');
    const config = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
    expect(config.settings.automationPythonExecutable).toBe(python);
    expect(config.settings.automationLastScript).toBe('巡检 脚本.py');
  } finally {
    await safeClose(app);
    await server.close();
  }
});

test('自定义颜色：内置主题独立调色、取消、重置、自建主题和重启恢复', async () => {
  test.setTimeout(90000);
  const server = await startSshServer();
  let { app, page, data } = await launch();
  const open = async () => {
    await page.getByLabel('偏好设置', { exact: true }).click();
    await page.getByRole('button', { name: '自定义颜色…', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '自定义颜色', exact: true })).toBeVisible();
  };
  const editor = () => page.getByRole('dialog', { name: '自定义颜色', exact: true });
  try {
    await open();
    await editor().getByLabel('调色主题').selectOption('oneMonokai');
    const original = await editor().getByLabel('红色 HEX', { exact: true }).inputValue();
    await editor().getByLabel('红色 HEX', { exact: true }).fill('#aabbcc');
    await editor().getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('button', { name: '自定义颜色…', exact: true }).click();
    await editor().getByLabel('调色主题').selectOption('oneMonokai');
    await expect(editor().getByLabel('红色 HEX', { exact: true })).toHaveValue(original);
    await editor().getByLabel('红色 HEX', { exact: true }).fill('#aabbcc');
    await editor().getByLabel('调色主题').selectOption('gray');
    await expect(editor().getByLabel('红色 HEX', { exact: true })).not.toHaveValue('#aabbcc');
    await editor().getByLabel('调色主题').selectOption('oneMonokai');
    await expect(editor().getByLabel('红色 HEX', { exact: true })).toHaveValue('#aabbcc');
    await editor().getByRole('button', { name: '重置红色', exact: true }).click();
    await expect(editor().getByLabel('红色 HEX', { exact: true })).toHaveValue(original);
    await editor().getByLabel('红色 RGB', { exact: true }).fill('18, 52, 86');
    await expect(editor().getByLabel('红色 HEX', { exact: true })).toHaveValue('#123456');
    await editor().locator('summary').filter({ hasText: '界面文字' }).click();
    await editor().getByLabel('菜单文字 HEX', { exact: true }).fill('#ccbbff');
    await editor().getByRole('button', { name: '保存并应用', exact: true }).click();
    await expect(page.getByLabel('终端主题')).toHaveValue('oneMonokai');
    await expect(page.locator('.app-menu-item').first().locator(':scope > button')).toHaveCSS(
      'color',
      'rgb(204, 187, 255)',
    );
    await page.getByLabel('关闭设置').click();
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    });
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const connection = page.getByRole('dialog');
    await connection.getByLabel('会话名称', { exact: true }).fill('调色验证');
    await connection.getByLabel('主机地址').fill('127.0.0.1');
    await connection.getByLabel('端口', { exact: true }).fill(String(server.port));
    await connection.getByLabel('用户名').fill('test');
    await connection.getByLabel('密码', { exact: true }).fill('test-secret');
    await connection.getByRole('button', { name: '保存并连接', exact: true }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    server.send('\x1b[31mCUSTOM RED\x1b[0m\r\n');
    await expect(page.locator('.xterm-fg-1').filter({ hasText: 'CUSTOM RED' })).toHaveCSS(
      'color',
      'rgb(18, 52, 86)',
    );
    await open();
    await expect(editor().getByLabel('红色 HEX', { exact: true })).toHaveValue('#123456');
    await editor().getByRole('button', { name: '新增主题', exact: true }).click();
    await editor().getByLabel('新主题名称', { exact: true }).fill('One Monokai');
    await editor().getByRole('button', { name: '创建主题', exact: true }).click();
    await expect(editor().getByRole('alert')).toContainText('不重复');
    await editor().getByLabel('新主题名称', { exact: true }).fill('我的主题');
    await editor().getByRole('button', { name: '创建主题', exact: true }).click();
    await expect(editor().getByLabel('红色 HEX', { exact: true })).toHaveValue('#123456');
    await editor().getByLabel('背景 HEX', { exact: true }).fill('#eeeeee');
    await editor().getByLabel('自定义主题名称', { exact: true }).fill('我的浅灰');
    const id = await editor().getByLabel('调色主题').inputValue();
    await editor().screenshot({ path: 'test-results/custom-theme-editor.png' });
    await editor().getByRole('button', { name: '保存并应用', exact: true }).click();
    await expect(page.locator('.app-shell')).toHaveAttribute('data-theme-id', id);
    await page.getByLabel('关闭设置').click();
    await safeClose(app);
    ({ app, page } = await launch(data));
    await expect(page.locator('.app-shell')).toHaveAttribute('data-theme-id', id);
    await open();
    await expect(editor().getByLabel('背景 HEX', { exact: true })).toHaveValue('#eeeeee');
    await expect(editor().getByLabel('自定义主题名称', { exact: true })).toHaveValue('我的浅灰');
    await editor().getByRole('button', { name: '重置当前主题', exact: true }).click();
    await expect(editor().getByLabel('背景 HEX', { exact: true })).toHaveValue('#282c34');
    await expect(editor().getByLabel('红色 HEX', { exact: true })).toHaveValue(original);
    await editor().getByRole('button', { name: '删除主题', exact: true }).click();
    await editor().getByRole('button', { name: '确认删除', exact: true }).click();
    await expect(editor().getByLabel('调色主题')).toHaveValue('oneMonokai');
    await expect(editor().getByLabel('红色 HEX', { exact: true })).toHaveValue('#123456');
    await editor().getByRole('button', { name: '重置当前主题', exact: true }).click();
    await editor().getByRole('button', { name: '保存并应用', exact: true }).click();
    await page.getByLabel('关闭设置').click();
    const disk = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
    expect(disk.settings.customThemes).toEqual([]);
    expect(disk.settings.themeOverrides).toEqual({});
  } finally {
    await safeClose(app);
    await server.close();
  }
});
test('关闭最右侧标签后切换到左侧相邻会话', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  try {
    await expect(page.locator('.sidebar-footer')).not.toContainText(/v\d+\.\d+/);
    for (const name of ['会话一', '会话二', '会话三']) {
      await page
        .locator('.app-header')
        .getByRole('button', { name: '新建连接', exact: true })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('会话名称', { exact: true }).fill(name);
      await dialog.getByLabel('主机地址').fill('127.0.0.1');
      await dialog.getByLabel('端口', { exact: true }).fill(String(server.port));
      await dialog.getByLabel('用户名').fill('test');
      await dialog.getByLabel('密码', { exact: true }).fill('test-secret');
      await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
      await expect(page.locator('.connection-badge')).toHaveText('已连接');
    }

    await expect(page.locator('.tab')).toHaveCount(3);
    await expect(page.locator('.tab.active .tab-label')).toHaveText('会话三');
    await page.locator('.tab.active .tab-close').click();
    const closeDialog = page.getByRole('dialog').filter({ hasText: '关闭终端标签？' });
    await closeDialog.getByRole('button', { name: '关闭标签', exact: true }).click();

    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tab.active .tab-label')).toHaveText('会话二');
    await expect(page.getByRole('status').filter({ hasText: '会话不存在' })).toHaveCount(0);
  } finally {
    await safeClose(app);
    await server.close();
  }
});
test('Ctrl+Tab 切换会话，并可独立显示命令窗口和快捷命令栏', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    });
    for (const name of ['快捷一', '快捷二']) {
      await page
        .locator('.app-header')
        .getByRole('button', { name: '新建连接', exact: true })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('会话名称', { exact: true }).fill(name);
      await dialog.getByLabel('主机地址').fill('127.0.0.1');
      await dialog.getByLabel('端口', { exact: true }).fill(String(server.port));
      await dialog.getByLabel('用户名').fill('test');
      await dialog.getByLabel('密码', { exact: true }).fill('test-secret');
      await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
      await expect(page.locator('.connection-badge')).toHaveText('已连接');
    }
    await page.keyboard.press('Control+Tab');
    await expect(page.locator('.tab.active .tab-label')).toHaveText('快捷一');
    await page.keyboard.press('Control+Shift+Tab');
    await expect(page.locator('.tab.active .tab-label')).toHaveText('快捷二');

    const viewMenu = page
      .locator('.app-menu-bar')
      .getByRole('button', { name: '视图', exact: true });
    await viewMenu.click();
    const view = page.locator('.app-menu-dropdown').filter({ hasText: '显示命令窗口' });
    await view.getByRole('button', { name: '显示命令窗口', exact: true }).click();
    await expect(page.getByLabel('输入命令')).toHaveCount(0);
    await expect(page.locator('.quick-command-row')).toBeVisible();
    await viewMenu.click();
    await page
      .locator('.app-menu-dropdown')
      .getByRole('button', { name: '显示命令窗口', exact: true })
      .click();
    await expect(page.getByLabel('输入命令')).toBeVisible();
    await viewMenu.click();
    await page
      .locator('.app-menu-dropdown')
      .getByRole('button', { name: '显示快捷命令栏', exact: true })
      .click();
    await expect(page.locator('.quick-command-row')).toHaveCount(0);
    await expect(page.getByLabel('输入命令')).toBeVisible();
    await viewMenu.click();
    await page
      .locator('.app-menu-dropdown')
      .getByRole('button', { name: '显示快捷命令栏', exact: true })
      .click();
    await expect(page.locator('.quick-command-row')).toBeVisible();
    await page.getByRole('button', { name: '新建快捷命令', exact: true }).click();
    const quickDialog = page.getByRole('dialog').filter({ hasText: '新建快捷命令' });
    await quickDialog.getByLabel('按钮名称').fill('命令一');
    await quickDialog.getByLabel('命令内容').fill('echo one');
    await quickDialog.getByRole('button', { name: '保存快捷命令' }).click();
    await page.getByRole('button', { name: '新建快捷命令', exact: true }).click();
    const secondDialog = page.getByRole('dialog').filter({ hasText: '新建快捷命令' });
    await secondDialog.getByLabel('按钮名称').fill('命令二');
    await secondDialog.getByLabel('命令内容').fill('echo two');
    await secondDialog.getByRole('button', { name: '保存快捷命令' }).click();
    const quickButtons = page.locator('.quick-command-send');
    await expect(page.locator('.add-tab')).toHaveCount(0);
    await expect(quickButtons).toHaveText(['命令一', '命令二']);
    await quickButtons.nth(0).dragTo(quickButtons.nth(1));
    await expect(quickButtons).toHaveText(['命令二', '命令一']);
    const quickList = page.locator('.quick-command-list');
    const listBox = await quickList.boundingBox();
    if (!listBox) throw new Error('快捷命令栏未布局');
    await quickList
      .locator('.quick-command')
      .first()
      .dragTo(quickList, {
        targetPosition: { x: listBox.width - 2, y: listBox.height / 2 },
      });
    await expect(quickButtons).toHaveText(['命令一', '命令二']);
  } finally {
    await safeClose(app);
    await server.close();
  }
});
test('快捷按钮导入并运行脚本，切换标签后仍发送到启动时的会话', async () => {
  const first = await startSshServer();
  const second = await startSshServer();
  const { app, page, data } = await launch();
  try {
    const source = path.join(data, 'Quick check.ps1');
    await writeFile(source, 'SendCommand "old-script"');
    await app.evaluate(({ dialog }, file) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, source);
    for (const [name, port] of [
      ['脚本目标', first.port],
      ['另一个会话', second.port],
    ] as const) {
      await page
        .locator('.app-header')
        .getByRole('button', { name: '新建连接', exact: true })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('会话名称', { exact: true }).fill(name);
      await dialog.getByLabel('主机地址').fill('127.0.0.1');
      await dialog.getByLabel('端口', { exact: true }).fill(String(port));
      await dialog.getByLabel('用户名').fill('test');
      await dialog.getByLabel('密码', { exact: true }).fill('test-secret');
      await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
      await expect(page.locator('.connection-badge')).toHaveText('已连接');
    }
    const tab = (name: string) => page.locator('.tab-label').getByText(name, { exact: true });
    await tab('脚本目标').click();
    await page.getByRole('button', { name: '新建快捷命令', exact: true }).click();
    const form = page.getByRole('dialog');
    await form.getByLabel('按钮名称').fill('快捷巡检');
    await form.getByRole('button', { name: '运行脚本', exact: true }).click();
    await form.getByRole('button', { name: '导入…', exact: true }).click();
    await expect(form.getByLabel('脚本', { exact: true })).toHaveValue('powershell:Quick check');
    await form.getByRole('button', { name: '保存快捷按钮', exact: true }).click();
    const button = page.getByRole('button', { name: '快捷巡检', exact: true });
    await writeFile(source, 'Start-Sleep -Milliseconds 900; SendCommand "quick-script-new"');
    await button.click();
    await tab('另一个会话').click();
    await expect.poll(() => first.received.join('')).toContain('quick-script-new');
    await expect(page.locator('.toast')).toHaveText('脚本运行完成');
    expect(second.received.join('')).not.toContain('quick-script-new');
    expect(first.received.join('')).not.toContain('old-script');
    await rename(source, source + '.missing');
    await expect(page.locator('.automation-running-chip')).toHaveCount(0);
    await button.click();
    await expect(
      page.getByText('脚本文件已移走、删除或暂时无法访问', { exact: true }),
    ).toBeVisible();
    const config = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
    expect(config.settings.quickCommands[0]).toMatchObject({
      action: 'script',
      script: { name: 'Quick check', language: 'powershell' },
    });
  } finally {
    await safeClose(app);
    await first.close();
    await second.close();
  }
});

test('偏好设置主题预览相邻，关键词高亮与壁纸默认折叠', async () => {
  const { app, page } = await launch();
  try {
    await expect(page.getByLabel('展开会话管理')).toHaveCSS('letter-spacing', '5px');
    await page.getByLabel('展开会话管理').click();
    await page.getByRole('button', { name: '偏好设置' }).click();
    const themeSelectBox = await page.getByLabel('终端主题').boundingBox();
    const themePreviewBox = await page.locator('.settings-theme-group .font-preview').boundingBox();
    if (!themeSelectBox || !themePreviewBox) throw new Error('主题预览不可见');
    expect(themePreviewBox.y).toBeGreaterThanOrEqual(themeSelectBox.y + themeSelectBox.height);
    expect(themePreviewBox.y - (themeSelectBox.y + themeSelectBox.height)).toBeLessThanOrEqual(12);
    await expect(page.getByLabel('展开关键词高亮设置')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.keyword-rule')).toHaveCount(0);
    await expect(page.getByLabel('展开全局壁纸设置')).toHaveAttribute('aria-expanded', 'false');
    const zmodemSettings = page.locator('.zmodem-settings');
    await expect(zmodemSettings).toBeVisible();
    await expect(zmodemSettings).toHaveCSS(
      'background-color',
      await page
        .locator('.wallpaper-settings')
        .filter({ has: page.getByLabel('展开全局壁纸设置') })
        .evaluate((element) => getComputedStyle(element).backgroundColor),
    );
    await expect(page.getByText(/字体列表按顺序回退/)).toHaveCount(0);
    await expect(page.getByText(/Ctrl \+ 鼠标滚轮可临时缩放/)).toHaveCount(0);
    await expect(page.getByLabel('壁纸透明度')).toHaveCount(0);

    await page.getByLabel('展开关键词高亮设置').click();
    await expect(page.locator('.keyword-rule')).toHaveCount(3);
    await page.getByLabel('展开全局壁纸设置').click();
    await expect(page.getByLabel('壁纸透明度')).toBeVisible();
    await expect(page.getByRole('button', { name: '选择壁纸' })).toBeVisible();
  } finally {
    await safeClose(app);
  }
});
test('会话管理只在顶部标签悬停半秒后展开', async () => {
  const { app, page } = await launch();
  try {
    const sidebar = page.locator('.sidebar');
    const collapsed = page.getByLabel('展开会话管理');
    const collapsedSettings = page.locator('.sidebar.auto-collapsed .sidebar-footer button');
    await page.mouse.move(600, 400);
    await expect(sidebar).toHaveCSS('width', '32px');
    await expect(collapsed).toHaveCSS('writing-mode', 'vertical-rl');
    await expect(collapsed).toHaveCSS('white-space', 'nowrap');
    await expect(collapsedSettings).toBeVisible();
    await expect(collapsedSettings).toHaveAttribute('aria-label', '偏好设置');
    await expect(collapsedSettings.locator('svg')).toHaveClass(/lucide-settings/);
    const labelBounds = await collapsed.boundingBox();
    const sidebarBounds = await sidebar.boundingBox();
    if (!labelBounds || !sidebarBounds) throw new Error('会话管理收起标签不可见');
    await page.mouse.move(
      sidebarBounds.x + sidebarBounds.width / 2,
      labelBounds.y + labelBounds.height + 40,
    );
    await page.waitForTimeout(550);
    await expect(sidebar).toHaveCSS('width', '32px');
    await collapsed.hover();
    await page.waitForTimeout(300);
    await expect(sidebar).toHaveCSS('width', '32px');
    await page.waitForTimeout(300);
    await expect(sidebar).toHaveCSS('width', '260px');
    await expect(page.locator('.sidebar-footer button svg')).toHaveClass(/lucide-settings/);
    await expect(page.locator('.sidebar-footer button span')).toHaveText('偏好设置');
    await page.mouse.move(600, 400);
    await expect(sidebar).toHaveCSS('width', '32px');
  } finally {
    await safeClose(app);
  }
});
test('桌面工作台：保存、搜索、编辑、复制、删除、显示设置和重启恢复', async () => {
  const { app, page, data } = await launch();
  try {
    await expect(page.getByRole('heading', { name: '连接，从这里开始。' })).toBeVisible();
    await expect(page.locator('.welcome-description')).toHaveCSS('font-size', '14px');
    await expect(page.locator('.welcome-tips')).toHaveCSS('font-size', '11px');
    await expect(page.locator('.welcome-privacy')).toHaveCSS('font-size', '12px');
    await expect(page.locator('.app-shell')).toHaveClass(/theme-sublimeClassic/);
    const newConnection = page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true });
    const newConnectionColor = await newConnection.evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    );
    expect(newConnectionColor).toBe('rgb(88, 214, 178)');
    await expect
      .poll(() => page.locator('body').evaluate((node) => getComputedStyle(node).fontFamily))
      .toContain('Courier New');
    await expect(page.locator('.status-brand')).toContainText('ShellXu');
    await expect(page.getByRole('button', { name: '最小化' })).toBeVisible();
    await expect(page.getByRole('button', { name: '最大化' })).toBeVisible();
    await expect(page.getByRole('button', { name: '关闭窗口' })).toBeVisible();
    await page.getByRole('button', { name: '最大化' }).click();
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized()),
      )
      .toBe(true);
    await page.getByRole('button', { name: '还原窗口' }).click();
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized()),
      )
      .toBe(false);
    await expect(
      page.locator('.app-menu-bar').getByRole('button', { name: '会话', exact: true }),
    ).toHaveCSS('font-size', '13px');
    await page.locator('.app-menu-bar').getByRole('button', { name: '关于', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('by xuchaoqing');
    await page.getByRole('dialog').getByText('ShellXu', { exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.locator('.modal-backdrop').click({ position: { x: 4, y: 4 } });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.locator('.app-menu-bar').getByRole('button', { name: '关于', exact: true }).click();
    await page.getByLabel('关闭关于').click();
    const viewMenu = page
      .locator('.app-menu-bar')
      .getByRole('button', { name: '视图', exact: true });
    await viewMenu.click();
    const viewDropdown = page.locator('.app-menu-dropdown').filter({ hasText: '偏好设置' });
    await expect(viewDropdown).toBeVisible();
    const preferencesMenuItem = viewDropdown.getByRole('button', { name: '偏好设置', exact: true });
    await preferencesMenuItem.hover();
    await expect(viewDropdown).toBeVisible();
    await preferencesMenuItem.click();
    await expect(page.getByRole('dialog').filter({ hasText: '偏好设置' })).toBeVisible();
    await page.getByLabel('关闭设置').click();
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page
      .locator('.app-menu-dropdown')
      .getByRole('button', { name: '日志', exact: true })
      .click();
    const logSettings = page.getByRole('dialog', { name: '日志设置' });
    await expect(logSettings.getByText('每行自动添加日期和时间，精确到毫秒')).toHaveCount(0);
    await expect(logSettings.getByText(/日志通常在输出后约/)).toHaveCount(0);
    await expect(logSettings.getByLabel('日志保存位置')).toBeVisible();
    await expect(logSettings.getByLabel('在日志中保留空行')).toBeChecked();
    await logSettings.getByRole('button', { name: '关闭日志设置' }).click();
    await expect(page.locator('.app-menu-bar .window-controls')).toHaveCount(1);
    await expect(page.locator('.app-header .window-controls')).toHaveCount(0);
    await page.getByRole('button', { name: '隐藏菜单栏' }).click();
    await expect(page.locator('.app-menu-bar')).toHaveCount(0);
    await expect(page.locator('.app-header .window-controls')).toHaveCount(1);
    await expect(page.getByRole('button', { name: '显示菜单栏' })).toBeVisible();
    await page.keyboard.press('Space');
    await expect(page.locator('.app-menu-bar')).toHaveCount(0);
    await expect
      .poll(async () => {
        try {
          return JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8')).settings;
        } catch {
          return undefined;
        }
      })
      .toMatchObject({ menuBarVisible: false });
    await page.getByRole('button', { name: '显示菜单栏' }).click();
    await expect(page.locator('.app-menu-bar')).toBeVisible();
    await page.keyboard.press('Space');
    await expect(page.locator('.app-menu-bar')).toBeVisible();
    await page.locator('.app-menu-bar').getByRole('button', { name: '编辑', exact: true }).click();
    await expect(page.locator('.app-menu-dropdown')).toBeVisible();
    await page.locator('.main-panel').hover();
    await expect(page.locator('.app-menu-dropdown')).toBeVisible();
    await page.locator('.main-panel').click({ position: { x: 20, y: 20 } });
    await expect(page.locator('.app-menu-dropdown')).toHaveCount(0);
    await expect(page.locator('.app-menu-bar .window-controls')).toHaveCount(1);
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('会话名称', { exact: true })).toHaveCSS('font-size', '14px');
    await expect(dialog.getByLabel('主机地址')).toHaveCSS('font-size', '14px');
    await expect(dialog.getByLabel('用户名')).toHaveCSS('font-size', '14px');
    await dialog.getByLabel('会话名称', { exact: true }).fill('生产 SSH');
    await dialog.getByLabel('分组', { exact: true }).fill('服务器');
    await dialog.getByLabel('主机地址').fill('10.0.0.10');
    await dialog.getByLabel('用户名').fill('root');
    await expect(dialog.getByLabel('启用 SSH KeepAlive')).toBeChecked();
    await expect(dialog.getByLabel('KeepAlive 间隔（秒）')).toHaveValue('15');
    const keepAliveLabel = dialog
      .locator('label.checkbox')
      .filter({ hasText: '启用 SSH KeepAlive' });
    const keepAliveBounds = await keepAliveLabel.boundingBox();
    if (!keepAliveBounds) throw new Error('KeepAlive checkbox label is not visible');
    await page.mouse.click(
      keepAliveBounds.x + keepAliveBounds.width + 36,
      keepAliveBounds.y + keepAliveBounds.height / 2,
    );
    await expect(dialog.getByLabel('启用 SSH KeepAlive')).toBeChecked();
    const rememberLabel = dialog.locator('label.checkbox.wide');
    const rememberBounds = await rememberLabel.boundingBox();
    if (!rememberBounds) throw new Error('Remember checkbox label is not visible');
    await page.mouse.click(
      rememberBounds.x + rememberBounds.width + 80,
      rememberBounds.y + rememberBounds.height / 2,
    );
    await expect(dialog.getByLabel('使用 Windows 凭据管理器记住密码')).not.toBeChecked();
    await dialog.getByLabel('密码', { exact: true }).fill('must-not-persist');
    await dialog.getByRole('button', { name: '仅保存' }).click();
    await page.getByLabel('展开会话管理').click();
    await expect(page.getByText('生产 SSH', { exact: true })).toBeVisible();
    await expect(page.locator('.session-label strong').first()).toHaveCSS('font-size', '15px');
    await expect(page.locator('.session-label small').first()).toHaveCSS('font-size', '13px');
    await page.getByTitle('双击连接').dblclick();
    await expect(page.getByRole('button', { name: '生产 SSH', exact: true })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByLabel('关闭 生产 SSH').click();
    await page.getByRole('button', { name: '关闭标签', exact: true }).click();
    expect(await readFile(path.join(data, 'config.json'), 'utf8')).not.toContain(
      'must-not-persist',
    );
    await page.getByLabel('展开会话管理').click();
    await page.getByLabel('搜索会话').fill('10.0.0.10');
    await expect(page.getByText('生产 SSH', { exact: true })).toBeVisible();
    await page.getByLabel('搜索会话').fill('not-found');
    await expect(page.getByText('没有匹配的会话')).toBeVisible();
    await page.getByLabel('搜索会话').clear();
    await page.getByLabel('操作 生产 SSH').click();
    await page.locator('.context-menu').getByRole('button', { name: '编辑', exact: true }).click();
    await page.getByRole('dialog').getByLabel('会话名称', { exact: true }).fill('开发 SSH');
    await page.getByRole('button', { name: '仅保存' }).click();
    await page.getByLabel('展开会话管理').click();
    await page.getByLabel('操作 开发 SSH').click();
    await page.getByRole('button', { name: '复制配置' }).click();
    await expect(page.getByText('开发 SSH 副本', { exact: true })).toBeVisible();
    await page.getByLabel('操作 开发 SSH 副本').click();
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
    await expect(page.getByText('开发 SSH 副本', { exact: true })).toHaveCount(0);
    await page.getByLabel('展开会话管理').click();
    const wallpaper = path.join(data, 'wallpaper.png');
    await writeFile(
      wallpaper,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, wallpaper);
    await page.getByRole('button', { name: '偏好设置' }).click();
    await expect(page.getByLabel('终端字体').locator('option')).toHaveCount(9);
    await expect(page.getByLabel('终端字体').locator('option')).not.toContainText([
      '中文紧凑等宽（黑体）',
    ]);
    await page.getByLabel('终端字体').selectOption('JetBrains Mono, Consolas, monospace');
    await expect
      .poll(() => page.evaluate(() => document.fonts.check('17px "JetBrains Mono"')))
      .toBe(true);
    await page.getByLabel('终端字体').selectOption('Courier New, monospace');
    await expect(page.getByLabel('终端字体')).toHaveValue('Courier New, monospace');
    await expect(page.getByLabel('字号', { exact: true })).toHaveValue('17');
    const fontBox = await page.getByLabel('终端字体').boundingBox();
    const fontSizeBox = await page.getByLabel('字号', { exact: true }).boundingBox();
    if (!fontBox || !fontSizeBox) throw new Error('字体设置不可见');
    expect(Math.abs(fontBox.y - fontSizeBox.y)).toBeLessThanOrEqual(1);
    await expect(page.getByLabel('终端缓冲行数')).toHaveValue('5000');
    await expect(page.getByLabel('终端缓冲行数')).toHaveAttribute('max', '100000');
    await expect(page.getByText(/默认 5,000 行，最大 100,000 行/)).toBeVisible();
    await expect(page.locator('.settings-theme-group .font-preview')).toBeVisible();
    await expect(page.getByLabel('展开关键词高亮设置')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.keyword-rule')).toHaveCount(0);
    await expect(page.getByLabel('展开全局壁纸设置')).toHaveAttribute('aria-expanded', 'false');
    const themeSelect = page.getByLabel('终端主题');
    await expect(themeSelect.locator('option')).toHaveText([
      'GitHub Light',
      'Solarized Light',
      '淡绿护眼',
      '中性灰',
      'One Monokai',
      'Monokai Pro',
      'Sublime Classic',
      'Solarized Dark',
      'Sublime Spectrum',
      '经典灰',
    ]);
    await page.getByLabel('展开关键词高亮设置').click();
    await expect(page.locator('.keyword-rule')).toHaveCount(3);
    await page.getByLabel('终端字体').selectOption('Courier New, monospace');
    await page.getByLabel('字号', { exact: true }).fill('18');
    await page.getByLabel('终端缓冲行数').fill('12000');
    await themeSelect.selectOption('oneMonokai');
    await expect(page.locator('.settings-theme-group .font-preview')).toHaveCSS(
      'background-color',
      'rgb(40, 44, 52)',
    );
    await themeSelect.selectOption('gray');
    await expect(page.locator('.settings-theme-group .font-preview')).toHaveCSS(
      'background-color',
      'rgb(128, 128, 128)',
    );
    await themeSelect.selectOption('solarizedLight');
    await expect(page.locator('.settings-theme-group .font-preview')).toHaveCSS(
      'background-color',
      'rgb(253, 246, 227)',
    );
    await themeSelect.selectOption('githubLight');
    await expect(page.locator('.settings-theme-group .font-preview')).toHaveCSS(
      'background-color',
      'rgb(255, 255, 255)',
    );
    await themeSelect.selectOption('mint');
    await expect(page.locator('.settings-theme-group .font-preview')).toHaveCSS(
      'background-color',
      'rgb(220, 232, 216)',
    );
    await themeSelect.selectOption('githubLight');
    await expect(newConnection).toHaveCSS('background-color', newConnectionColor);
    await page.getByLabel('展开全局壁纸设置').click();
    await page.getByRole('button', { name: '选择壁纸' }).click();
    await expect(page.locator('.wallpaper-heading span.wallpaper-path')).toContainText(
      'wallpaper.png',
    );
    await page.getByLabel('壁纸透明度').fill('35');
    await page.getByRole('button', { name: '保存设置' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.app-shell')).toHaveClass(/theme-githubLight/);
    await expect(page.locator('.app-menu-bar')).toHaveCSS('color', 'rgb(31, 35, 40)');
    await page.getByLabel('展开会话管理').click();
    await page.getByRole('button', { name: '偏好设置' }).click();
    await page.getByLabel('终端主题').selectOption('oneMonokai');
    await expect(newConnection).toHaveCSS('background-color', newConnectionColor);
    await page.getByRole('button', { name: '保存设置' }).click();
    await expect(page.locator('.app-shell')).toHaveClass(/theme-oneMonokai/);
    await expect(page.locator('.app-shell')).toHaveClass(/has-wallpaper/);
    await expect(page.locator('.app-wallpaper')).toHaveCSS('opacity', '0.35');
    expect(
      await page
        .locator('.app-shell')
        .evaluate((element) => getComputedStyle(element).getPropertyValue('--ui-panel').trim()),
    ).toBe('#22262d');
    await page.getByLabel('展开会话管理').click();
    await expect(page.locator('.sidebar')).toHaveCSS('width', '260px');
    await page.getByLabel('固定会话管理').click();
    await expect(page.getByLabel('取消固定会话管理')).toHaveAttribute('aria-pressed', 'true');
    await page.getByLabel('取消固定会话管理').click();
    await page.mouse.move(600, 500);
    await expect(page.getByLabel('展开会话管理')).toBeVisible();
    await expect(page.locator('.sidebar')).toHaveCSS('width', '32px');
    await expect
      .poll(async () => JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8')).settings)
      .toMatchObject({
        sidebarCollapsed: false,
        wallpaperPath: wallpaper,
        wallpaperOpacity: 35,
      });
    await page.screenshot({ path: 'test-results/workspace.png' });
  } finally {
    await safeClose(app);
  }
  const reloaded = await launch(data);
  try {
    await expect(reloaded.page.getByLabel('展开会话管理')).toBeVisible();
    await reloaded.page.getByLabel('展开会话管理').click();
    await expect(reloaded.page.getByText('开发 SSH', { exact: true })).toBeVisible();
    await expect(reloaded.page.locator('.sidebar')).toHaveCSS('width', '260px');
    await expect(reloaded.page.locator('.app-menu-bar')).toBeVisible();
    await reloaded.page.getByRole('button', { name: '偏好设置' }).click();
    await expect(reloaded.page.getByLabel('字号', { exact: true })).toHaveValue('18');
    await expect(reloaded.page.getByLabel('终端缓冲行数')).toHaveValue('12000');
    await expect(reloaded.page.getByLabel('终端字体')).toHaveValue('Courier New, monospace');
    await expect(reloaded.page.getByLabel('终端主题')).toHaveValue('oneMonokai');
    await expect(reloaded.page.getByLabel('展开全局壁纸设置')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await reloaded.page.getByLabel('展开全局壁纸设置').click();
    await expect(reloaded.page.getByLabel('壁纸透明度')).toHaveValue('35');
    await expect(reloaded.page.locator('.app-shell')).toHaveClass(/has-wallpaper/);
    expect(await reloaded.page.locator('.tab').count()).toBe(0);
  } finally {
    await safeClose(reloaded.app);
  }
});
test('串口桌面配置：参数默认值、刷新、保存和设备不存在错误', async () => {
  const { app, page, data } = await launch();
  try {
    await page.getByRole('button', { name: /新建串口会话/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('.form-grid')).toHaveCSS('row-gap', '11px');
    await expect(dialog.locator('.field').first()).toHaveCSS('row-gap', '6px');
    await expect(dialog.getByRole('button', { name: '保存并连接' })).toBeInViewport();
    const baudRate = dialog.getByLabel('波特率', { exact: true });
    await dialog.getByRole('button', { name: '显示可用串口' }).click();
    const portOptions = dialog.getByRole('listbox', { name: '可用串口' });
    await expect(portOptions).toBeVisible();
    const serialInput = dialog.getByLabel('串口', { exact: true });
    const serialPicker = dialog.locator('.serial-port-control');
    await expect(serialPicker).toBeVisible();
    const serialInputBox = await serialInput.boundingBox();
    const serialArrowBox = await dialog.getByRole('button', { name: '显示可用串口' }).boundingBox();
    const serialControlBox = await serialPicker.boundingBox();
    const portOptionsBox = await portOptions.boundingBox();
    if (!serialInputBox || !serialArrowBox || !serialControlBox || !portOptionsBox)
      throw new Error('串口选择控件不可见');
    expect(
      Math.abs(serialInputBox.x + serialInputBox.width - serialArrowBox.x),
    ).toBeLessThanOrEqual(1);
    expect(portOptionsBox.x + portOptionsBox.width).toBeLessThanOrEqual(
      serialControlBox.x + serialControlBox.width + 1,
    );
    expect(portOptionsBox.width).toBeLessThanOrEqual(serialControlBox.width + 1);
    await expect(dialog.getByRole('button', { name: '显示可用串口' })).toHaveCSS(
      'border-left-width',
      '1px',
    );
    await dialog.getByRole('button', { name: '显示可用串口' }).click();
    await expect(baudRate).toHaveValue('115200');
    await expect(baudRate).toHaveAttribute('type', 'text');
    await expect(baudRate).toHaveAttribute('inputmode', 'numeric');
    await dialog.getByRole('button', { name: '选择波特率' }).click();
    const baudOptions = dialog.getByRole('listbox', { name: '常用波特率' });
    await expect(baudOptions).toBeVisible();
    await expect(baudOptions.getByRole('option')).toHaveText([
      '9600',
      '19200',
      '38400',
      '57600',
      '115200',
      '230400',
      '460800',
      '921600',
      '1000000',
      '1500000',
    ]);
    await baudOptions.getByRole('option', { name: '230400', exact: true }).click();
    await expect(baudRate).toHaveValue('230400');
    await expect(baudOptions).toHaveCount(0);
    await baudRate.fill('250000');
    await expect(baudRate).toHaveValue('250000');
    await baudRate.fill('115200');
    await baudRate.press('Escape');
    await dialog.getByText('这些串口参数是什么意思？').click();
    await expect(dialog.getByText(/必须与设备设置一致/)).toBeVisible();
    await expect(dialog.getByText(/常用设置是 1 \/ 无/)).toBeVisible();
    await expect(dialog.getByLabel('发送换行', { exact: true })).toHaveValue('CR');
    await expect(dialog.getByLabel('接收时间戳')).toHaveValue('none');
    const localEcho = dialog.getByLabel('本地回显（仅用于设备不回显输入时）');
    await expect(localEcho).not.toBeChecked();
    const echoLabelBounds = await localEcho.locator('..').boundingBox();
    const echoGridBounds = await localEcho.locator('..').locator('..').boundingBox();
    if (!echoLabelBounds || !echoGridBounds) throw new Error('本地回显选项不可见');
    await page.mouse.click(
      echoGridBounds.x + echoGridBounds.width - 8,
      echoLabelBounds.y + echoLabelBounds.height / 2,
    );
    await expect(localEcho).not.toBeChecked();
    await localEcho.check();
    await expect(dialog.getByRole('alert')).toContainText('每个输入字符会显示两次');
    await localEcho.uncheck();
    await expect(dialog.getByText('每个输入字符会显示两次')).toHaveCount(0);
    const encodingBox = await dialog.getByLabel('字符编码').boundingBox();
    const timestampBox = await dialog.getByLabel('接收时间戳').boundingBox();
    expect(encodingBox?.y).toBe(timestampBox?.y);
    await dialog.getByTitle('刷新串口').click();
    await dialog.getByLabel('会话名称', { exact: true }).fill('测试 Console');
    await dialog.getByPlaceholder('COM3').fill('COM9999');
    await dialog.getByRole('button', { name: '保存并连接' }).click();
    await expect(page.locator('.connection-badge')).toHaveText('连接失败');
    await expect(page.locator('.tab-bar')).toHaveCSS('height', '28px');
    await expect(page.locator('.tab.kind-serial .tab-label strong')).toHaveCSS('font-size', '13px');
    await expect(page.locator('.tab.kind-serial .tab-label strong')).toHaveCSS(
      'letter-spacing',
      '0.35px',
    );
    await expect(page.locator('.tab.active .tab-close')).toHaveCSS(
      'background-color',
      'rgb(169, 68, 80)',
    );
    const config = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
    expect(config.profiles[0]).toMatchObject({
      kind: 'serial',
      path: 'COM9999',
      baudRate: 115200,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      flowControl: 'none',
      localEcho: false,
      newline: 'CR',
    });
    await expect(page.locator('.connection-error')).toBeVisible();
  } finally {
    await safeClose(app);
  }
});
test('本地终端：Shell 探测、保存配置、ConPTY 输入输出和退出重启提示', async () => {
  const { app, page, data } = await launch();
  try {
    await page.getByRole('button', { name: /新建本地终端/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: /本地终端/ })).toHaveClass(/selected/);
    const shell = dialog.getByLabel('命令行类型');
    await expect(shell.locator('option')).toHaveCount(5);
    await shell.selectOption('cmd');
    await dialog.getByLabel('会话名称', { exact: true }).fill('本地 CMD');
    await dialog.getByLabel('环境变量（每行 KEY=VALUE）').fill('SHELLXU_LOCAL_TEST=hello-local');
    await dialog.getByLabel('启动命令（可选）').fill('echo local-startup');
    await expect(dialog.getByLabel('记录到 ShellXu 统一命令历史')).toBeChecked();
    await dialog.getByRole('button', { name: '保存并连接' }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await expect.poll(() => page.locator('.xterm-rows').textContent()).toContain('local-startup');
    const terminalInput = page.locator('.xterm-helper-textarea');
    await terminalInput.focus();
    await page.keyboard.type('echo %SHELLXU_LOCAL_TEST%');
    await page.keyboard.press('Enter');
    await expect.poll(() => page.locator('.xterm-rows').textContent()).toContain('hello-local');
    await page.keyboard.press('Control+r');
    const history = page.getByRole('dialog', { name: '命令历史' });
    await expect(history).toBeVisible();
    await expect(
      history.locator('code').filter({ hasText: 'echo %SHELLXU_LOCAL_TEST%' }),
    ).toBeVisible();
    await history.getByLabel('关闭历史').click();
    await terminalInput.focus();
    await page.keyboard.type('exit 7');
    await page.keyboard.press('Enter');
    await expect(page.locator('.connection-badge')).toHaveText('已断开');
    await expect
      .poll(() => page.locator('.xterm-rows').textContent())
      .toContain('本地命令行已退出（退出码 7），按回车键重新启动');
    const config = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
    expect(config.profiles[0]).toMatchObject({
      kind: 'local',
      shell: 'cmd',
      environment: {},
      startupCommand: 'echo local-startup',
      historyEnabled: true,
    });
    const encryptedHistory = await readFile(path.join(data, 'history.dat'));
    expect(encryptedHistory.toString('utf8')).not.toContain('SHELLXU_LOCAL_TEST');
    const encryptedEnvironment = await readFile(path.join(data, 'local-environment.dat'));
    expect(encryptedEnvironment.toString('utf8')).not.toContain('hello-local');
  } finally {
    await safeClose(app);
  }
});
test('五个本地 CMD 标签并发运行且输入输出互不影响', async () => {
  const { app, page } = await launch();
  try {
    await page.getByRole('button', { name: /新建本地终端/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('命令行类型').selectOption('cmd');
    await dialog.getByLabel('会话名称', { exact: true }).fill('并发 CMD');
    await dialog.getByRole('button', { name: '保存并连接' }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await page.getByLabel('展开会话管理').click();
    await page.getByLabel('固定会话管理').click();
    for (let index = 1; index < 5; index++) {
      await page
        .locator('.session-item')
        .filter({ hasText: '并发 CMD' })
        .getByTitle('双击连接')
        .dblclick();
      await expect(page.locator('.tab')).toHaveCount(index + 1);
      await expect(page.locator('.connection-badge')).toHaveText('已连接');
    }
    for (let index = 0; index < 5; index++) {
      await page.locator('.tab').nth(index).locator('.tab-select').click();
      const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
      await input.focus();
      await page.keyboard.type(`echo LOCAL_SESSION_${index}`);
      await page.keyboard.press('Enter');
      await expect
        .poll(() => page.locator('.terminal-pane.active .xterm-rows').textContent())
        .toContain(`LOCAL_SESSION_${index}`);
    }
    await expect(page.getByText('5 个活动连接')).toBeVisible();
  } finally {
    await safeClose(app);
  }
});

test('自动化脚本：通过 PowerShell 循环向选定 SSH 会话发送并记录输出', async () => {
  const server = await startSshServer();
  const { app, page, data } = await launch();
  await app.evaluate(({ dialog }) => {
    (globalThis as any).__overwriteConfirmations = 0;
    dialog.showMessageBox = (async (...args: any[]) => {
      const options = args.at(-1);
      if (options.title === '覆盖已有脚本？') (globalThis as any).__overwriteConfirmations++;
      return { response: 1, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
  try {
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const connectionDialog = page.getByRole('dialog');
    await connectionDialog.getByLabel('会话名称', { exact: true }).fill('脚本测试 SSH');
    await connectionDialog.getByLabel('主机地址').fill('127.0.0.1');
    await connectionDialog.getByLabel('端口', { exact: true }).fill(String(server.port));
    await connectionDialog.getByLabel('用户名').fill('test');
    await connectionDialog.getByLabel('密码', { exact: true }).fill('test-secret');
    await connectionDialog.getByRole('button', { name: '保存并连接', exact: true }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await page.getByRole('button', { name: '脚本测试 SSH', exact: true }).dblclick();
    const tabEditor = page.getByRole('dialog', { name: '编辑会话标签' });
    await tabEditor.getByLabel('标签名称').fill('脚本目标');
    await tabEditor.getByRole('button', { name: '保存', exact: true }).click();

    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('button', { name: '自动化脚本', exact: true }).click();
    let automation = page.getByRole('dialog', { name: '自动化脚本' });
    await expect(automation.getByLabel('PowerShell 脚本内容')).toHaveValue(
      /^# PowerShell 5\.1 脚本（Windows PowerShell）/,
    );
    await expect(automation.getByLabel('最小命令间隔（毫秒）')).toHaveValue('100');
    await expect(automation.getByLabel('自动化脚本目标会话')).toContainText(
      '脚本目标 · test@127.0.0.1',
    );
    const editorBackground = await automation
      .getByLabel('PowerShell 脚本内容')
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    await expect(automation.getByLabel('自动化脚本运行输出')).toHaveCSS(
      'background-color',
      editorBackground,
    );
    await automation.getByLabel('脚本名称').fill('SSH回归');
    await automation
      .getByLabel('PowerShell 脚本内容')
      .fill('for ($i = 1; $i -le 3; $i++) { SendCommand "probe $i"; Write-Output "print $i" }');
    await automation.getByLabel('最小命令间隔（毫秒）').fill('350');
    await automation.getByRole('button', { name: '运行', exact: true }).click();
    await expect(automation.getByRole('status')).toContainText('脚本运行完成', { timeout: 15000 });
    await expect.poll(() => server.received.join('')).toContain('probe 3\r');
    await expect(automation.getByLabel('自动化脚本运行输出')).toContainText('print 3');
    await expect(automation.getByLabel('自动化脚本运行输出')).not.toContainText('probe 3');
    const scripts = path.join(data, 'scripts');
    await expect.poll(() => readdir(scripts)).toContain('SSH回归.ps1');
    expect(await readFile(path.join(scripts, 'SSH回归.ps1'), 'utf8')).toContain('SendCommand');
    expect(await readFile(path.join(data, 'config.json'), 'utf8')).not.toContain('SendCommand');
    await expect
      .poll(async () => JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8')).settings)
      .toMatchObject({ automationCommandIntervalMs: 350 });

    await automation.getByRole('button', { name: '关闭自动化脚本' }).click();
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page
      .locator('.app-menu-dropdown')
      .getByRole('button', { name: '自动化脚本', exact: true })
      .click();
    const reopenedAutomation = page.getByRole('dialog', { name: '自动化脚本' });
    await expect(reopenedAutomation.getByLabel('脚本名称')).toHaveValue('SSH回归');
    await expect(reopenedAutomation.getByLabel('最小命令间隔（毫秒）')).toHaveValue('350');
    automation = reopenedAutomation;

    await automation.getByRole('button', { name: '新建', exact: true }).click();
    await automation.getByLabel('脚本名称').fill('SSH回归');
    await automation.getByLabel('PowerShell 脚本内容').fill('Write-Output "已确认覆盖"');
    await automation.getByRole('button', { name: '另存为', exact: true }).click();
    await expect
      .poll(() => readFile(path.join(scripts, 'SSH回归.ps1'), 'utf8'))
      .toContain('已确认覆盖');
    expect(await app.evaluate(() => (globalThis as any).__overwriteConfirmations)).toBe(1);

    const backgroundDialog = automation;
    await backgroundDialog.getByLabel('脚本名称').fill('后台运行测试');
    await backgroundDialog
      .getByLabel('PowerShell 脚本内容')
      .fill(
        'while ($true) { SendCommand "background"; Write-Output "script-background"; Start-Sleep -Milliseconds 100 }',
      );
    await backgroundDialog.getByRole('button', { name: '运行', exact: true }).click();
    await expect(backgroundDialog.getByLabel('自动化脚本运行输出')).toContainText(
      'script-background',
    );
    await backgroundDialog.getByRole('button', { name: '后台运行', exact: true }).click();
    await expect(backgroundDialog).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: /脚本目标 · 后台运行测试 运行中/ }),
    ).toBeVisible();
    await page.getByRole('button', { name: /脚本目标 · 后台运行测试 运行中/ }).click();
    await expect(page.getByRole('dialog', { name: '自动化脚本' })).toBeVisible();
    await expect(page.getByRole('dialog', { name: '自动化脚本' })).toContainText(
      '当前有 1 个会话的脚本在后台运行',
    );
    await page
      .getByRole('dialog', { name: '自动化脚本' })
      .getByRole('button', { name: '后台运行', exact: true })
      .click();
    await page.getByRole('button', { name: '脚本目标', exact: true }).dblclick();
    const renameWhileRunning = page.getByRole('dialog', { name: '编辑会话标签' });
    await renameWhileRunning.getByLabel('标签名称').fill('脚本目标-已改名');
    await renameWhileRunning.getByRole('button', { name: '保存', exact: true }).click();
    await expect(
      page.getByRole('button', { name: /脚本目标-已改名 · 后台运行测试 运行中/ }),
    ).toBeVisible();
    await page.getByRole('button', { name: /脚本目标-已改名 · 后台运行测试 运行中/ }).click();
    await expect(page.getByRole('dialog', { name: '自动化脚本' })).toContainText(
      '脚本目标-已改名 · 后台运行测试',
    );
    await page
      .getByRole('dialog', { name: '自动化脚本' })
      .getByRole('button', { name: '后台运行', exact: true })
      .click();
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const secondConnection = page.getByRole('dialog');
    await secondConnection.getByLabel('会话名称', { exact: true }).fill('脚本测试 SSH 二');
    await secondConnection.getByLabel('主机地址').fill('127.0.0.1');
    await secondConnection.getByLabel('端口', { exact: true }).fill(String(server.port));
    await secondConnection.getByLabel('用户名').fill('test');
    await secondConnection.getByLabel('密码', { exact: true }).fill('test-secret');
    await secondConnection.getByRole('button', { name: '保存并连接', exact: true }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');

    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('button', { name: '自动化脚本', exact: true }).click();
    const secondAutomation = page.getByRole('dialog', { name: '自动化脚本' });
    await secondAutomation.getByLabel('脚本名称').fill('后台测试二');
    await secondAutomation
      .getByLabel('PowerShell 脚本内容')
      .fill(
        'while ($true) { SendCommand "second"; Write-Output "script-second"; Start-Sleep -Milliseconds 100 }',
      );
    await secondAutomation.getByRole('button', { name: '运行', exact: true }).click();
    await expect(secondAutomation.getByLabel('自动化脚本运行输出')).toContainText('script-second');
    const runOutput = secondAutomation.getByLabel('自动化脚本运行输出');
    const outputSelector = secondAutomation.getByLabel('查看脚本运行输出');
    await expect(runOutput).not.toContainText('script-background');
    const originalTarget = await secondAutomation.getByLabel('目标会话').inputValue();
    await secondAutomation
      .getByRole('button', { name: '脚本目标-已改名 · 后台运行测试', exact: true })
      .click();
    await expect(runOutput).toContainText('script-background');
    await expect(runOutput).not.toContainText('script-second');
    await expect(secondAutomation.getByLabel('目标会话')).toHaveValue(originalTarget);
    await outputSelector.selectOption({ label: '脚本测试 SSH 二 · 后台测试二（运行中）' });
    await expect(runOutput).toContainText('script-second');
    await expect(runOutput).not.toContainText('script-background');
    await secondAutomation
      .getByRole('button', { name: '脚本测试 SSH 二 · 后台测试二', exact: true })
      .click();
    await expect(
      secondAutomation.getByRole('button', { name: '脚本测试 SSH 二 · 后台测试二', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await page.screenshot({ path: 'test-results/automation-selected-run.png' });
    await secondAutomation.getByRole('button', { name: '后台运行', exact: true }).click();
    await expect(
      page.getByRole('button', { name: /脚本测试 SSH 二 · 后台测试二 运行中/ }),
    ).toBeVisible();

    // Clicking A's status chip selects A even while the active terminal is B.
    await page.getByRole('button', { name: /脚本目标-已改名 · 后台运行测试 运行中/ }).click();
    const focusA = page.getByRole('dialog', { name: '自动化脚本' });
    await expect(focusA.getByLabel('自动化脚本运行输出')).toContainText('script-background');
    await expect(focusA.getByLabel('自动化脚本运行输出')).not.toContainText('script-second');
    await focusA.getByRole('button', { name: '后台运行', exact: true }).click();

    await page.getByRole('button', { name: '停止 脚本目标-已改名 的自动化脚本' }).click();
    await expect(
      page.getByRole('button', { name: /脚本目标-已改名 · 后台运行测试 运行中/ }),
    ).toHaveCount(0, { timeout: 10000 });
    await expect(
      page.getByRole('button', { name: /脚本测试 SSH 二 · 后台测试二 运行中/ }),
    ).toBeVisible();
    await page.getByRole('button', { name: /脚本测试 SSH 二 · 后台测试二 运行中/ }).click();
    const finishedOutput = page.getByRole('dialog', { name: '自动化脚本' });
    const selectedB = await finishedOutput.getByLabel('查看脚本运行输出').inputValue();
    await finishedOutput.getByRole('button', { name: '停止 脚本测试 SSH 二 的自动化脚本' }).click();
    await expect(finishedOutput.getByLabel('查看脚本运行输出')).toHaveValue(selectedB);
    await expect(finishedOutput.getByLabel('自动化脚本运行输出')).toContainText('script-second');
    await expect(finishedOutput.getByLabel('自动化脚本运行输出')).toContainText('[stopped]');
    await expect(finishedOutput.getByLabel('自动化脚本运行输出')).not.toContainText(
      'script-background',
    );
    await finishedOutput.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(
      page.getByRole('button', { name: /脚本测试 SSH 二 · 后台测试二 运行中/ }),
    ).toHaveCount(0, { timeout: 10000 });
  } finally {
    await safeClose(app);
    await server.close();
  }
});

test('终端精确拖选与无反显粘贴', async () => {
  const server = await startSshServer();
  const { app, page } = await launch();
  await app.evaluate(({ BrowserWindow, dialog }) => {
    BrowserWindow.getAllWindows().forEach((window) => window.show());
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  try {
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('会话名称', { exact: true }).fill('精确复制测试');
    await dialog.getByLabel('主机地址').fill('127.0.0.1');
    await dialog.getByLabel('端口', { exact: true }).fill(String(server.port));
    await dialog.getByLabel('用户名').fill('test');
    await dialog.getByLabel('密码', { exact: true }).fill('test-secret');
    await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    const pane = page.locator('.terminal-pane.active');
    const probe = 'EDGE_START_0123456789_END';
    server.send(`\x1b[2J\x1b[H${probe}\r\n\x1b[?2004h`);
    const row = pane.locator('.xterm-rows > div').first();
    await expect(row).toHaveText(probe);
    const span = row.locator('span').first();
    const box = await span.boundingBox();
    const rowBox = await row.boundingBox();
    if (!box || !rowBox) throw new Error('字符不可见');
    const rowCenter = rowBox.y + rowBox.height / 2;
    const cell = box.width / (await span.innerText()).length;
    for (const reverse of [false, true]) {
      await page.evaluate(() => window.shellxu!.clipboardWrite('pending'));
      await page.mouse.move(box.x + cell * (reverse ? probe.length + 0.1 : 0.1), rowCenter);
      await page.mouse.down();
      await page.mouse.move(box.x + cell * (reverse ? 0.1 : probe.length + 0.1), rowCenter);
      await page.mouse.up();
      await page.screenshot({ path: `test-results/selection-debug-${reverse}.png` });
      await expect.poll(() => page.evaluate(() => window.shellxu!.clipboardRead())).toBe(probe);
    }
    await page.evaluate(() => window.shellxu!.clipboardWrite('paste-without-highlight'));
    const before = server.received.length;
    await pane.locator('.terminal-mount').click({ button: 'right' });
    await expect.poll(() => server.received.slice(before).join('')).toBe('paste-without-highlight');
    await page.screenshot({ path: 'test-results/terminal-selection-paste.png' });
  } finally {
    await safeClose(app);
    await server.close();
  }
});

test('真实 SSH 桌面终端：五标签隔离、搜索、粘贴保护、日志、重连和沙箱', async () => {
  const server = await startSshServer();
  const { app, page, data } = await launch();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  try {
    for (let i = 0; i < 5; i++) {
      await page
        .locator('.app-header')
        .getByRole('button', { name: '新建连接', exact: true })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('会话名称', { exact: true }).fill('SSH-' + i);
      await dialog.getByLabel('主机地址').fill('127.0.0.1');
      await dialog.getByLabel('端口', { exact: true }).fill(String(server.port));
      await dialog.getByLabel('用户名').fill('test');
      await dialog.getByLabel('密码', { exact: true }).fill('test-secret');
      await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
      await expect(page.locator('.connection-badge')).toHaveText('已连接');
    }
    await expect(page.locator('.tab')).toHaveCount(5);
    await expect(page.locator('.tab.active .tab-label')).toHaveText('SSH-4');
    await expect(page.locator('.tab.active')).not.toHaveCSS('box-shadow', 'none');
    await expect(page.locator('.tab.active')).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, -2)');
    await expect(page.locator('.tab.active')).toHaveCSS('border-top-left-radius', '6px');
    await expect(page.locator('.tab.active .tab-select')).toHaveCSS('font-weight', '700');
    await expect(page.locator('.tab.kind-ssh .tab-label strong').first()).toHaveCSS(
      'font-size',
      '13px',
    );
    await expect(page.locator('.tab-close')).toHaveCount(1);
    await page.getByLabel('展开会话管理').click();
    await page.getByLabel('固定会话管理').click();
    await page
      .locator('.session-item')
      .filter({ hasText: 'SSH-4' })
      .getByTitle('双击连接')
      .dblclick();
    await expect(page.locator('.tab')).toHaveCount(6);
    await expect(page.locator('.tab.active .tab-label')).toHaveText('SSH-4 (1)');
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await page.getByLabel('取消固定会话管理').click();
    await page.locator('.tab.active .tab-close').click();
    const closeTabDialog = page.getByRole('dialog').filter({ hasText: '关闭终端标签？' });
    await expect(closeTabDialog).toContainText('并断开当前连接');
    await expect(page.locator('.tab')).toHaveCount(6);
    await closeTabDialog.getByRole('button', { name: '取消', exact: true }).click();
    await page.locator('.tab.active .tab-close').click();
    await closeTabDialog.getByRole('button', { name: '关闭标签', exact: true }).click();
    await expect(page.locator('.tab')).toHaveCount(5);
    await page.getByRole('button', { name: 'SSH-4', exact: true }).dblclick();
    const tabEditor = page.getByRole('dialog', { name: '编辑会话标签' });
    await expect(tabEditor).toContainText('不会更改左侧保存的连接');
    await expect(tabEditor.getByLabel('红色')).toHaveCount(0);
    await tabEditor.getByLabel('标签名称').fill('临时标签名');
    await tabEditor.getByLabel('紫色').click();
    await tabEditor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByRole('button', { name: '临时标签名', exact: true })).toBeVisible();
    await expect(
      page.locator('.session-item .session-label strong').filter({ hasText: 'SSH-4' }),
    ).toHaveCount(1);
    await expect(page.locator('.tab.active')).toHaveCSS('color', 'rgb(189, 147, 249)');
    await page.getByRole('button', { name: '临时标签名', exact: true }).click({ button: 'right' });
    await tabEditor.getByLabel('标签名称').fill('SSH-4');
    await tabEditor.getByLabel('默认颜色').click();
    await tabEditor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('SSH-4', { exact: true })).toHaveCount(2);
    await expect(page.locator('.tab .status-dot')).toHaveCount(0);
    await expect(page.getByText('5 个活动连接')).toBeVisible();
    await expect(page.locator('.status-bar')).toHaveCSS('font-size', '12px');
    await expect(page.getByRole('region', { name: '命令窗口' })).toBeVisible();
    await page.getByLabel('展开会话管理').click();
    await expect
      .poll(() =>
        page.locator('.sidebar').evaluate((element) => element.getBoundingClientRect().width),
      )
      .toBeGreaterThan(200);
    await page.getByLabel('固定会话管理').click();
    await expect(page.locator('.sidebar')).toHaveCSS('width', '260px');
    const panelLeft = await page
      .locator('.main-panel')
      .evaluate((element) => element.getBoundingClientRect().left);
    await expect
      .poll(() =>
        page.locator('.terminal-area').evaluate((element) => element.getBoundingClientRect().left),
      )
      .toBe(panelLeft);
    await expect(page.locator('.terminal-area')).toHaveCSS('border-left-width', '2px');
    await expect(page.locator('.terminal-area')).toHaveCSS('border-top-width', '2px');
    await expect(page.locator('.terminal-area')).toHaveCSS('border-bottom-width', '2px');
    await expect(page.locator('.terminal-pane.active')).toHaveCSS('padding-left', '8px');
    await expect
      .poll(() =>
        page.locator('.tab-bar').evaluate((element) => element.getBoundingClientRect().left),
      )
      .toBe(panelLeft);
    await expect
      .poll(() =>
        page
          .getByRole('region', { name: '命令窗口' })
          .evaluate((element) => element.getBoundingClientRect().left),
      )
      .toBe(panelLeft);
    const commandInput = page.getByLabel('输入命令');
    await expect(commandInput).toHaveCSS('font-size', '16px');
    await commandInput.focus();
    await expect(commandInput).toHaveCSS('box-shadow', 'none');
    await expect(page.getByLabel('新建快捷命令', { exact: true })).toHaveCSS('font-size', '12px');
    await expect(commandInput).toHaveJSProperty('tagName', 'TEXTAREA');
    await commandInput.fill('echo-history-check');
    await commandInput.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('echo-history-check\r');
    await expect(commandInput).toBeFocused();
    await expect(commandInput).toHaveValue('');
    await commandInput.press('ArrowUp');
    await expect(commandInput).toHaveValue('echo-history-check');
    await commandInput.press('ArrowDown');
    await expect(commandInput).toHaveValue('');
    await commandInput.fill('printf one');
    await commandInput.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('printf one\r');
    await commandInput.fill('printf two');
    await commandInput.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('printf two\r');
    await commandInput.fill('printf');
    await commandInput.press('Tab');
    const completionList = page.getByRole('listbox', { name: '历史命令补全' });
    await expect(completionList).toHaveCSS('width', '420px');
    await expect(completionList.getByRole('option').nth(0)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await commandInput.press('Tab');
    await expect(commandInput).toHaveValue('printf one');
    await expect(completionList.getByRole('option').nth(1)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await commandInput.press('Tab');
    await expect(commandInput).toHaveValue('printf two');
    await expect(completionList.getByRole('option').nth(0)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await commandInput.press('Enter');
    await expect(completionList).toHaveCount(0);
    await expect(commandInput).toHaveValue('printf two');
    await commandInput.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('printf two\r');
    await commandInput.fill('echo-history');
    await commandInput.press('Tab');
    await expect(commandInput).toHaveValue('echo-history-check');
    await expect(page.getByRole('listbox', { name: '历史命令补全' })).toContainText(
      '当前会话历史与快捷命令',
    );
    await commandInput.fill('ls');
    await commandInput.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('ls\r');
    await commandInput.fill('l');
    await commandInput.press('Tab');
    await expect(commandInput).toHaveValue('ls');
    await commandInput.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('ls\r');
    await expect(commandInput).toBeFocused();
    await commandInput.fill('command-window-line-one');
    await commandInput.press('Shift+Enter');
    await commandInput.pressSequentially('command-window-line-two');
    await expect(commandInput).toHaveValue('command-window-line-one\ncommand-window-line-two');
    await commandInput.press('Enter');
    await expect
      .poll(() => server.received.join(''))
      .toContain('command-window-line-one\ncommand-window-line-two\r');
    const originalCommandHeight = await page
      .getByRole('region', { name: '命令窗口' })
      .evaluate((element) => element.getBoundingClientRect().height);
    const commandResizer = page.getByRole('separator', { name: '调整命令窗口高度' });
    const commandResizerBox = await commandResizer.boundingBox();
    if (!commandResizerBox) throw new Error('命令窗口高度调节器不可见');
    await page.mouse.move(commandResizerBox.x + 20, commandResizerBox.y + 2);
    await page.mouse.down();
    await page.mouse.move(commandResizerBox.x + 20, commandResizerBox.y - 35);
    await page.mouse.up();
    await expect
      .poll(() =>
        page
          .getByRole('region', { name: '命令窗口' })
          .evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBeGreaterThan(originalCommandHeight);
    const releasedCommandHeight = await page
      .getByRole('region', { name: '命令窗口' })
      .evaluate((element) => element.getBoundingClientRect().height);
    await page.mouse.move(commandResizerBox.x + 20, commandResizerBox.y - 80);
    await expect
      .poll(() =>
        page
          .getByRole('region', { name: '命令窗口' })
          .evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBe(releasedCommandHeight);
    await expect
      .poll(async () => {
        const config = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
        return config.settings.commandWindowHeight;
      })
      .toBeGreaterThan(64);
    await page.getByLabel('新建快捷命令', { exact: true }).click();
    const quickDialog = page.getByRole('dialog');
    await quickDialog.getByLabel('按钮名称').fill('查看用户');
    await quickDialog.getByLabel('命令内容').fill('whoami');
    await quickDialog.getByRole('button', { name: '保存快捷命令' }).click();
    await expect(page.getByRole('button', { name: '查看用户', exact: true })).toBeVisible();
    await expect(page.locator('.quick-command-delete')).toHaveCount(0);
    await commandInput.fill('who');
    await commandInput.press('Tab');
    const quickCompletion = page.getByRole('listbox', { name: '历史命令补全' });
    await expect(quickCompletion).toContainText('whoami');
    await expect(commandInput).toHaveValue('whoami');
    await commandInput.press('Enter');
    await expect(quickCompletion).toHaveCount(0);
    await commandInput.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('whoami\r');
    const receivedBeforeEmptyEnter = server.received.join('').length;
    await commandInput.fill('');
    await commandInput.press('Enter');
    await expect
      .poll(() => server.received.join('').length)
      .toBeGreaterThan(receivedBeforeEmptyEnter);
    await expect.poll(() => server.received.join('').endsWith('\r')).toBe(true);
    await page
      .getByRole('region', { name: '命令窗口' })
      .click({ button: 'right', position: { x: 500, y: 18 } });
    const blankQuickMenu = page.getByRole('menu', { name: '管理快捷命令和分组' });
    await expect(blankQuickMenu.getByRole('menuitem', { name: '新建快捷按钮' })).toBeEnabled();
    await expect(blankQuickMenu.getByRole('menuitem', { name: '删除快捷按钮' })).toBeDisabled();
    await expect(blankQuickMenu.getByRole('menuitem', { name: '新建组' })).toBeEnabled();
    await expect(blankQuickMenu.getByRole('menuitem', { name: '删除当前组' })).toBeDisabled();
    await page.locator('.terminal-area').click({ position: { x: 50, y: 50 } });
    await page.getByRole('button', { name: '查看用户', exact: true }).click({ button: 'right' });
    const quickCommandMenu = page.getByRole('menu', { name: '管理快捷命令 查看用户' });
    await expect(quickCommandMenu.getByRole('menuitem', { name: '编辑快捷按钮' })).toBeEnabled();
    await expect(quickCommandMenu.getByRole('menuitem', { name: '删除快捷按钮' })).toBeEnabled();
    await quickCommandMenu.getByRole('menuitem', { name: '编辑快捷按钮' }).click();
    const editQuickDialog = page.getByRole('dialog', { name: '编辑快捷命令' });
    await expect(editQuickDialog.getByLabel('按钮名称')).toHaveValue('查看用户');
    await expect(editQuickDialog.getByLabel('命令内容')).toHaveValue('whoami');
    await editQuickDialog.getByLabel('按钮名称').fill('查看当前用户');
    await editQuickDialog.getByLabel('命令内容').fill('whoami -u');
    await editQuickDialog.getByRole('button', { name: '保存修改' }).click();
    await expect(page.getByRole('button', { name: '查看当前用户', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '查看当前用户', exact: true }).click();
    await expect.poll(() => server.received.join('')).toContain('whoami -u\r');
    const historyTerminal = page.locator('.terminal-pane.active textarea');
    await historyTerminal.focus();
    await historyTerminal.press('ArrowUp');
    await expect.poll(() => server.received.join('')).toContain('\x1b[A');
    expect(
      JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8')).settings.quickCommands,
    ).toMatchObject([
      { name: '查看当前用户', command: 'whoami -u', sendEnter: true, group: 'default' },
    ]);
    const quickGroupSelect = page.getByLabel('快捷命令分组');
    await expect(page.getByLabel('新建快捷命令组')).toHaveCount(0);
    await expect(quickGroupSelect.locator('option').last()).toHaveText('＋ 新建分组…');
    await quickGroupSelect.selectOption('__shellxu_new_quick_group__');
    await page.getByRole('dialog').getByLabel('组名称').fill('设备调试');
    await page.getByRole('dialog').getByRole('button', { name: '新建分组' }).click();
    await expect(quickGroupSelect).toHaveValue('设备调试');
    expect(
      JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8')).settings
        .quickCommandGroups,
    ).toEqual(['default', '设备调试']);
    await page
      .getByRole('region', { name: '命令窗口' })
      .click({ button: 'right', position: { x: 500, y: 18 } });
    const groupQuickMenu = page.getByRole('menu', { name: '管理快捷命令和分组' });
    await expect(groupQuickMenu.getByRole('menuitem', { name: '删除当前组' })).toBeEnabled();
    await groupQuickMenu.getByRole('menuitem', { name: '删除当前组' }).click();
    await expect(quickGroupSelect).toHaveValue('default');
    await expect(page.getByRole('button', { name: '查看当前用户', exact: true })).toBeVisible();
    await expect
      .poll(async () => {
        const saved = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8')).settings;
        return {
          groups: saved.quickCommandGroups,
          commandGroup: saved.quickCommands[0]?.group,
        };
      })
      .toEqual({ groups: ['default'], commandGroup: 'default' });
    await expect(page.locator('.terminal-pane.active .xterm-decoration')).not.toHaveCount(0);
    server.send(Array.from({ length: 80 }, (_, index) => `scroll-line-${index}`).join('\r\n'));
    await expect(page.locator('.terminal-pane.active')).toContainText('scroll-line-79');
    const activePane = page.locator('.terminal-pane.active');
    const terminalViewport = activePane.locator('.xterm-viewport');
    const viewportBounds = await terminalViewport.boundingBox();
    if (!viewportBounds) throw new Error('终端滚动区域不可见');
    await page.mouse.move(viewportBounds.x + 80, viewportBounds.y + 80);
    for (let index = 0; index < 8; index++) {
      await page.mouse.wheel(0, -600);
      await page.waitForTimeout(45);
    }
    const viewportState = await terminalViewport.evaluate((element) => ({
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    }));
    await page.waitForTimeout(100);
    if (!(await activePane.locator('.scroll-lock').count())) {
      const isScrolledBack = await activePane.getAttribute('data-scrolled-back');
      throw new Error(
        `终端没有进入回看状态: ${JSON.stringify({ ...viewportState, isScrolledBack })}`,
      );
    }
    await expect(
      activePane.getByRole('button', { name: '日志继续接收中 · 回到底部' }),
    ).toBeVisible();
    await commandInput.fill('resume-live-follow');
    await commandInput.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('resume-live-follow\r');
    await expect(activePane.getByRole('button', { name: '日志继续接收中 · 回到底部' })).toHaveCount(
      0,
    );
    server.send('live-follow-after-command');
    await expect(activePane).toContainText('live-follow-after-command');
    const textarea = page.locator('.terminal-pane.active textarea');
    await commandInput.fill('command-window-history-check');
    await commandInput.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('command-window-history-check\r');
    await textarea.focus();
    await textarea.press('ArrowUp');
    await expect.poll(() => server.received.join('')).toContain('\x1b[A');
    await textarea.press('Control+U');
    await textarea.pressSequentially('hello-shellxu');
    await expect.poll(() => server.received.join('')).toContain('hello-shellxu');
    await textarea.press('Enter');
    await expect.poll(() => server.received.join('')).toContain('hello-shellxu\r');
    await textarea.press('ArrowUp');
    await expect.poll(() => server.received.join('')).toContain('\x1b[A');
    const pane = page.locator('.terminal-pane.active');
    const paneBox = await pane.boundingBox();
    if (!paneBox) throw new Error('终端区域不可见');
    await page.mouse.move(paneBox.x + paneBox.width / 2, paneBox.y + paneBox.height / 2);
    const zoomIndicator = page.locator('.terminal-pane.active .terminal-zoom');
    const fontSizeBeforeZoom = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'))
      .settings.fontSize as number;
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await expect(zoomIndicator).toHaveText(`${fontSizeBeforeZoom + 1}px`);
    await page.evaluate(() => window.shellxu!.clipboardWrite('right-click-paste'));
    const clipboardAvailable =
      (await page.evaluate(() => window.shellxu!.clipboardRead())) === 'right-click-paste';
    if (clipboardAvailable) {
      const largeClipboardText = 'large-selection-check-'.repeat(80000);
      await page.evaluate((text) => window.shellxu!.clipboardWrite(text), largeClipboardText);
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText().length))
        .toBe(largeClipboardText.length);
      await app.evaluate(({ clipboard }) => clipboard.clear());
      const resumeSelectionView = pane.locator('.scroll-lock');
      if (await resumeSelectionView.count()) await resumeSelectionView.click();
      const firstRow = pane.locator('.xterm-rows > div').first();
      const originalFirstRow = await firstRow.innerText();
      const probe = 'EDGE_START_0123456789_END';
      server.send(`\x1b7\x1b[1;1H\x1b[2K${probe}\x1b8`);
      await expect(firstRow).toHaveText(probe);
      const screenBox = await pane.locator('.xterm-screen').boundingBox();
      if (!screenBox) throw new Error('终端文本区域不可见');
      const glyph = await firstRow.locator('span').first().boundingBox();
      if (!glyph) throw new Error('终端字符不可见');
      const glyphText = await firstRow.locator('span').first().innerText();
      const cell = glyph.width / glyphText.length;
      await page.mouse.move(screenBox.x + cell * 0.1, screenBox.y + 8);
      await page.mouse.down();
      await page.mouse.move(screenBox.x + cell * (probe.length + 0.1), screenBox.y + 8);
      await page.waitForTimeout(80);
      await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('');
      await page.mouse.up();
      await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe(probe);
      await page.evaluate(() => window.shellxu!.clipboardWrite('reverse-selection-pending'));
      await page.mouse.move(screenBox.x + cell * (probe.length + 0.1), screenBox.y + 8);
      await page.mouse.down();
      await page.mouse.move(screenBox.x + cell * 0.1, screenBox.y + 8);
      await page.mouse.up();
      await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe(probe);
      server.send(`\x1b7\x1b[1;1H\x1b[2K${originalFirstRow}\x1b8\x1b[?2004h`);
      const beforePaste = server.received.length;
      await page.evaluate(() => window.shellxu!.clipboardWrite('right-click-paste'));
      await pane.locator('.terminal-mount').click({
        button: 'right',
        position: { x: paneBox.width / 2, y: paneBox.height / 2 },
      });
      await expect.poll(() => server.received.join('')).toContain('right-click-paste');
      expect(server.received.slice(beforePaste).join('')).not.toContain('\x1b[200~');
      await page.locator('.terminal-pane.active textarea').focus();
      await page.locator('.terminal-pane.active textarea').press('Control+Shift+C');
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('right-click-paste');
    }
    await page.getByRole('button', { name: 'SSH-0', exact: true }).click();
    server.send('background-output\r\n');
    await expect(page.locator('.tab.unread')).toHaveCount(4);
    await expect(page.locator('.tab.unread .activity-dot')).toHaveCount(0);
    await expect(page.locator('.tab.unread').first()).toHaveCSS(
      'border-top-color',
      'rgb(85, 86, 75)',
    );
    await expect(page).toHaveTitle('(4) ShellXu');
    await page.locator('.tab').filter({ hasText: 'SSH-4' }).locator('.tab-select').click();
    await expect(page.locator('.tab.unread')).toHaveCount(3);
    await page.getByTitle('搜索终端 (Ctrl+Shift+F)').click();
    await page.getByLabel('终端内搜索').fill('你好 ShellXu');
    await expect(page.getByText('无匹配', { exact: true })).toHaveCount(0);
    await page.getByLabel('关闭搜索').click();
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, data);
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page
      .locator('.app-menu-dropdown')
      .getByRole('button', { name: '日志', exact: true })
      .click();
    const logSettings = page.getByRole('dialog', { name: '日志设置' });
    await logSettings.getByRole('button', { name: '选择目录…' }).click();
    await expect(logSettings.getByLabel('日志保存位置')).toHaveValue(data);
    await logSettings.getByLabel('保存日志').check();
    await expect(logSettings.getByLabel('每日零点新建日志')).toBeChecked();
    await logSettings.getByRole('button', { name: '保存设置' }).click();
    await expect(logSettings).toHaveCount(0);
    await expect(
      page.locator('.status-bar').getByText('正在记录日志', { exact: true }),
    ).toBeVisible();
    await expect(page.locator('.tab .record-dot')).toHaveCount(0);
    await textarea.focus();
    await textarea.pressSequentially('logged-command');
    await expect
      .poll(async () => {
        const files = (await readdir(data)).filter((file) => file.endsWith('.log'));
        return (
          await Promise.all(files.map((file) => readFile(path.join(data, file), 'utf8')))
        ).join('\n');
      })
      .toContain('logged-command');
    const logFiles = (await readdir(data)).filter((file) => file.endsWith('.log'));
    expect(logFiles).toHaveLength(5);
    expect(logFiles.every((file) => /^SSH-[0-4]-\d{8}-\d{6}\.log$/.test(file))).toBe(true);
    const loggingConfig = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
    expect(loggingConfig.settings).toMatchObject({
      loggingEnabled: true,
      logDirectory: data,
      logTimestamp: 'datetime',
      logPrintEmptyLines: true,
      logDailyRotation: true,
    });
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page
      .locator('.app-menu-dropdown')
      .getByRole('button', { name: '日志', exact: true })
      .click();
    const rotationSettings = page.getByRole('dialog', { name: '日志设置' });
    await rotationSettings.getByLabel('每日零点新建日志').uncheck();
    await rotationSettings.getByLabel('保存日志').uncheck();
    await rotationSettings.getByRole('button', { name: '保存设置' }).click();
    await expect(rotationSettings).toHaveCount(0);
    await expect(
      page.locator('.status-bar').getByText('正在记录日志', { exact: true }),
    ).toHaveCount(0);
    await expect(page.locator('.tab .record-dot')).toHaveCount(0);
    if (clipboardAvailable) {
      await app.evaluate(({ clipboard }) =>
        clipboard.writeText('paste-first-line\npaste-second-line'),
      );
      await app.evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
      });
      await textarea.focus();
      await textarea.press('Control+Shift+V');
      await page
        .locator('.app-header')
        .getByRole('button', { name: '断开连接', exact: true })
        .click();
      await expect(page.locator('.connection-badge')).toHaveText('已断开');
      await expect(page.locator('.terminal-pane.active')).toContainText(
        '当前会话已经断开，按回车键重新连接',
      );
      await expect(page.locator('.tab.active')).toHaveClass(/state-disconnected/);
      await expect(page.locator('.tab.active')).toHaveCSS('color', 'rgb(255, 125, 137)');
      await expect(
        page.locator('.app-header').getByRole('button', { name: '重新连接', exact: true }),
      ).toBeVisible();
      await expect(
        page
          .locator('.app-header')
          .getByRole('button', { name: '重新连接', exact: true })
          .locator('svg.lucide-rotate-cw'),
      ).toBeVisible();
      expect(server.received.join('')).not.toContain('paste-first-line');
      await pane.click();
      await page.keyboard.press('Enter');
      await expect(page.locator('.connection-badge')).toHaveText('已连接');
      await expect(page.locator('.terminal-pane.active')).toContainText('已重新建立连接');
      await expect(page.locator('.terminal-pane.active .xterm-helper-textarea')).toBeFocused();
      await expect(
        page.locator('.app-header').getByRole('button', { name: '断开连接', exact: true }),
      ).toBeVisible();
      await app.evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
      });
      await textarea.focus();
      await textarea.press('Control+Shift+V');
      await expect
        .poll(() => server.received.join(''))
        .toContain('paste-first-line\rpaste-second-line');
      expect(server.received.join('').match(/paste-first-line/g)).toHaveLength(1);
    }
    await page
      .locator('.app-header')
      .getByRole('button', { name: '断开连接', exact: true })
      .click();
    await expect(page.locator('.connection-badge')).toHaveText('已断开');
    await expect(page.locator('.terminal-pane.active')).toContainText(
      '当前会话已经断开，按回车键重新连接',
    );
    await expect(page.locator('.tab.active')).toHaveClass(/state-disconnected/);
    await page.getByRole('button', { name: 'SSH-3', exact: true }).click();
    await page.getByRole('button', { name: 'SSH-4', exact: true }).click();
    await page.keyboard.press('Enter');
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    expect(await page.evaluate(() => typeof (window as any).require)).toBe('undefined');
    expect(errors).toEqual([]);
    await page.screenshot({ path: 'test-results/terminal.png' });
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    });
    await page.getByLabel('关闭 SSH-4').click();
    await page
      .getByRole('dialog')
      .filter({ hasText: '关闭终端标签？' })
      .getByRole('button', { name: '关闭标签', exact: true })
      .click();
    await expect(page.locator('.tab')).toHaveCount(4);
    await expect(page.getByText('4 个活动连接')).toBeVisible();
  } finally {
    await safeClose(app);
    await server.close();
  }
});
test('保存的 SSH 凭据由系统读取，删除配置后清理系统凭据', async () => {
  const server = await startSshServer();
  const { app, page, data } = await launch();
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  try {
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('会话名称', { exact: true }).fill('记住凭据 SSH');
    await dialog.getByLabel('主机地址').fill('127.0.0.1');
    await dialog.getByLabel('端口', { exact: true }).fill(String(server.port));
    await dialog.getByLabel('用户名').fill('test');
    await dialog.getByLabel('密码', { exact: true }).fill('test-secret');
    await dialog.getByLabel('使用 Windows 凭据管理器记住密码').check();
    await dialog.getByRole('button', { name: '仅保存' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await readFile(path.join(data, 'config.json'), 'utf8')).not.toContain('test-secret');
    await page.getByLabel('展开会话管理').click();
    await page.getByText('记住凭据 SSH', { exact: true }).dblclick();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
  } finally {
    await page.evaluate(async () => {
      const api = window.shellxu!;
      for (const p of (await api.bootstrap()).profiles) await api.deleteProfile(p.id);
    });
    await safeClose(app);
    await server.close();
  }
});
test('开发模式可启动并加载 React Refresh，发布模式保持严格 CSP', async () => {
  test.skip(Boolean(process.env.SHELLXU_TEST_EXECUTABLE), '仅在开发 Electron 中验证开发服务器');
  const { createServer } = await import('vite');
  const server = await createServer();
  await server.listen();
  let app: ElectronApplication | undefined;
  try {
    const launched = await launch(undefined, true);
    app = launched.app;
    await expect(launched.page.getByRole('heading', { name: '连接，从这里开始。' })).toBeVisible();
    const csp = await launched.page
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute('content');
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
  } finally {
    if (app) await safeClose(app);
    await server.close();
  }
});

test('导出配置成功提示在一秒后消失', async () => {
  const { app, page, data } = await launch();
  try {
    await app.evaluate(
      ({ dialog }, filePath) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath });
      },
      path.join(data, 'export-test.json'),
    );
    await page.locator('.app-menu-bar').getByRole('button', { name: '会话', exact: true }).click();
    await page.getByRole('button', { name: '导出配置', exact: true }).click();
    const notice = page.locator('.toast');
    await expect(notice).toContainText('配置已导出');
    await page.waitForTimeout(600);
    await expect(notice).toBeVisible();
    await expect(notice).toBeHidden({ timeout: 900 });
    expect(await readFile(path.join(data, 'export-test.json'), 'utf8')).toContain('profiles');
  } finally {
    await safeClose(app);
  }
});

test('标签拖动排序和拖出左右分屏保留会话缓冲；Ctrl+F 留给终端，Ctrl+Shift+F 搜索', async () => {
  test.setTimeout(60000);
  const server = await startSshServer();
  const { app, page } = await launch();
  try {
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    });
    for (const name of ['拖动一', '拖动二', '拖动三']) {
      await page
        .locator('.app-header')
        .getByRole('button', { name: '新建连接', exact: true })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('会话名称', { exact: true }).fill(name);
      await dialog.getByLabel('主机地址').fill('127.0.0.1');
      await dialog.getByLabel('端口', { exact: true }).fill(String(server.port));
      await dialog.getByLabel('用户名').fill('test');
      await dialog.getByLabel('密码', { exact: true }).fill('test-secret');
      await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
      await expect(page.locator('.tab.active .tab-label')).toHaveText(name);
      await expect(page.locator('.connection-badge')).toHaveText('已连接');
      await expect(page.locator('.terminal-pane.active')).toContainText('你好 ShellXu');
      const sessionId = await page.locator('.tab.active').getAttribute('data-session-id');
      await page.evaluate(
        async ({ sessionId, name }) => {
          await window.shellxu!.write(sessionId!, 'BUFFER_' + name + '\r\n');
        },
        { sessionId, name },
      );
      await expect(page.locator('.terminal-pane.active')).toContainText('BUFFER_' + name);
    }
    server.send('\x1b[?1049h');
    const input = page.locator('.terminal-pane.active .xterm-helper-textarea');
    await input.focus();
    const before = server.received.length;
    await input.press('Control+f');
    await expect.poll(() => server.received.slice(before).join('')).toContain('\x06');
    await expect(page.getByLabel('终端内搜索')).toHaveCount(0);
    const searchStart = server.received.length;
    await input.press('Control+Shift+f');
    await expect(page.getByLabel('终端内搜索')).toBeVisible();
    expect(server.received.length).toBe(searchStart);
    await page.getByLabel('关闭搜索').click();
    server.send('\x1b[?1049l');
    await expect(page.locator('.terminal-pane.active')).toContainText('BUFFER_拖动三');
    const drag = async (name: string, x: number, y: number, cancel = false) => {
      const source = await page.getByRole('button', { name, exact: true }).boundingBox();
      if (!source) throw new Error('标签不存在');
      await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, y, { steps: 14 });
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
    };
    const third = await page.getByRole('button', { name: '拖动三', exact: true }).boundingBox();
    if (!third) throw new Error('标签不存在');
    await drag('拖动一', third.x + third.width - 5, third.y + third.height / 2);
    await expect(page.locator('.tab-label strong')).toHaveText(['拖动二', '拖动三', '拖动一']);
    await expect(page.locator('.tab.active .tab-label')).toHaveText('拖动三');
    await expect(page.locator('.terminal-pane.active')).toContainText('BUFFER_拖动三');
    const area = await page.locator('.terminal-area').boundingBox();
    if (!area) throw new Error('终端不存在');
    await drag('拖动三', area.x + area.width / 3, area.y + 100);
    await expect(page.locator('.terminal-pane.visible')).toHaveCount(2);
    await expect(page.locator('.split-separator.vertical')).toHaveCount(1);
    for (const name of ['拖动二', '拖动三'])
      await expect(
        page.locator('.terminal-pane.visible').filter({ hasText: 'BUFFER_' + name }),
      ).toHaveCount(1);
    await expect(page.locator('.tab')).toHaveCount(3);
    const left = await page
      .locator('.terminal-pane.visible')
      .filter({ hasText: 'BUFFER_拖动二' })
      .boundingBox();
    if (!left) throw new Error('左侧终端不存在');
    await drag('拖动三', left.x + 50, left.y + 100);
    await expect(page.locator('.terminal-pane.visible')).toHaveCount(2);
    await expect(
      page.locator('.terminal-pane.visible').filter({ hasText: 'BUFFER_拖动三' }),
    ).toHaveCount(1);
    await drag('拖动一', left.x + 50, left.y + 100, true);
    await expect(page.locator('.tab-split-preview')).toHaveCount(0);
    await expect(page.locator('.terminal-pane.visible')).toHaveCount(2);
    await expect(page.locator('.toast')).toHaveCount(0);
    await expect(page.getByText('3 个活动连接')).toBeVisible();
    await page.locator('.app-menu-bar').getByRole('button', { name: '视图', exact: true }).click();
    await page.getByRole('button', { name: '恢复单窗格', exact: true }).click();
    await expect(page.locator('.terminal-pane.visible')).toHaveCount(1);
    const bar = await page.locator('.tab-bar').boundingBox();
    if (!bar) throw new Error('标签栏不存在');
    await drag('拖动一', bar.x + bar.width - 12, bar.y + bar.height / 2);
    await expect(page.locator('.terminal-pane.visible')).toHaveCount(2);
    await expect(page.locator('.terminal-pane.active')).toContainText('BUFFER_拖动一');
    const first = await page.getByRole('button', { name: '拖动二', exact: true }).boundingBox();
    if (!first) throw new Error('标签不存在');
    await drag('拖动一', first.x + 3, first.y + first.height / 2);
    await expect(page.locator('.tab-label strong')).toHaveText(['拖动一', '拖动二', '拖动三']);
    await expect(page.locator('.terminal-pane.visible')).toHaveCount(2);
    await expect(page.locator('.terminal-pane.active')).toContainText('BUFFER_拖动一');
    await page.screenshot({ path: 'test-results/tab-drag-split.png' });
    await page.getByLabel('关闭 拖动一').click();
    await page
      .getByRole('dialog')
      .filter({ hasText: '关闭终端标签？' })
      .getByRole('button', { name: '关闭标签', exact: true })
      .click();
    await expect(page.locator('.terminal-pane.visible')).toHaveCount(1);
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.toast')).toHaveCount(0);
  } finally {
    await safeClose(app);
    await server.close();
  }
});
