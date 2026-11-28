import { test, expect, _electron as electron } from '@playwright/test';
import path from 'node:path';
import { access } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { probeRawMcp } from '../mcp-stdio';

test('全新解压绿色包在中文、空格目录自动生成配置并通过 MCP 控制本地会话', async () => {
  test.skip(!process.env.SHELLXU_TEST_PORTABLE_DIR, '仅在指定全新绿色包解压目录时运行');
  test.setTimeout(60000);
  const directory = path.resolve(process.env.SHELLXU_TEST_PORTABLE_DIR!);
  const data = path.join(directory, 'ShellXuData');
  expect(
    await access(path.join(data, 'config.json')).then(
      () => true,
      () => false,
    ),
  ).toBe(false);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        ![
          'ELECTRON_RUN_AS_NODE',
          'SHELLXU_DATA_DIR',
          'SHELLXU_DEV_URL',
          'PORTABLE_EXECUTABLE_DIR',
        ].includes(entry[0]),
    ),
  );
  const app = await electron.launch({
    executablePath: path.join(directory, 'ShellXu.exe'),
    args: [],
    cwd: directory,
    env,
  });
  let client: Client | undefined;
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow, dialog }) => {
      BrowserWindow.getAllWindows().forEach((window) => window.hide());
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    });
    await expect(page.getByRole('button', { name: /新建本地终端/ })).toBeVisible();
    await page.getByRole('button', { name: /新建本地终端/ }).click();
    const connection = page.getByRole('dialog');
    await connection.getByLabel('命令行类型').selectOption('cmd');
    await connection.getByLabel('会话名称', { exact: true }).fill('便携接入验证');
    await connection.getByRole('button', { name: '保存并连接' }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('button', { name: '智能体控制', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '智能体控制', exact: true });
    await settings.getByRole('button', { name: '启用智能体控制', exact: true }).click();
    const config = (await page.evaluate(() => window.shellxu!.agentStatus())).mcpStdio;
    expect(config.parameters).toContain(path.join(directory, 'ShellXuAgent.cmd'));
    expect(config.parameters).toContain(data);
    expect(config.parameters).not.toContain(path.resolve('release/win-unpacked'));
    const probe = await probeRawMcp(config.command, config.parameters);
    expect(probe.tools).toHaveLength(7);
    expect(probe.sessions).toHaveLength(1);
    client = new Client({ name: 'Portable-MCP-Probe', version: '1.0' });
    await client.connect(
      new StdioClientTransport({ command: config.command, args: config.args, stderr: 'pipe' }),
    );
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const result: any = await client!.callTool({ name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const sessionId = probe.sessions[0].sessionId;
    const lease = await invoke('acquire_session', { sessionId });
    try {
      await invoke('send_command', {
        sessionId,
        leaseId: lease.leaseId,
        text: 'echo PORTABLE_MCP_OK_中文',
      });
      await expect
        .poll(async () => (await invoke('read_output', { sessionId, leaseId: lease.leaseId })).text)
        .toContain('PORTABLE_MCP_OK_中文');
    } finally {
      await invoke('release_session', { sessionId, leaseId: lease.leaseId });
    }
    await page.screenshot({ path: path.resolve('test-results/agent-portable-config.png') });
    await settings.getByRole('button', { name: '关闭', exact: true }).click();
  } finally {
    await client?.close();
    await app.close();
  }
});
