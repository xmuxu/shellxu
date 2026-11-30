import { test, expect, _electron as electron } from '@playwright/test';
import path from 'node:path';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startSshServer } from '../ssh-server';

test('真实MCP与CLI入口、发布版本地CMD/SSH、多客户端、界面接管和重连撤销', async () => {
  test.setTimeout(90000);
  const root = path.join(process.cwd(), 'test-results', 'agent-desktop');
  await mkdir(root, { recursive: true });
  const data = await mkdtemp(path.join(root, 'app-'));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !['ELECTRON_RUN_AS_NODE', 'SHELLXU_DEV_URL'].includes(entry[0]),
    ),
  );
  const executable =
    process.env.SHELLXU_TEST_EXECUTABLE ||
    path.join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const prefix = process.env.SHELLXU_TEST_EXECUTABLE ? [] : [process.cwd()];
  const app = await electron.launch({
    executablePath: executable,
    args: prefix,
    cwd: process.cwd(),
    env: { ...env, SHELLXU_DATA_DIR: data },
  });
  const page = await app.firstWindow();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await app.evaluate(({ dialog, BrowserWindow }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    BrowserWindow.getAllWindows().forEach((window) => window.hide());
  });
  const ssh = await startSshServer();
  const clients: Client[] = [];
  let cli: ReturnType<typeof spawn> | undefined;
  try {
    await page.getByRole('button', { name: /新建本地终端/ }).click();
    let dialog = page.getByRole('dialog');
    await dialog.getByLabel('命令行类型').selectOption('cmd');
    await dialog.getByLabel('会话名称', { exact: true }).fill('精确目标');
    await dialog.getByLabel('记录到 ShellXu 统一命令历史').uncheck();
    await dialog.getByRole('button', { name: '保存并连接' }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await page
      .locator('.app-header')
      .getByRole('button', { name: '新建连接', exact: true })
      .click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('会话名称', { exact: true }).fill('精确目标');
    await dialog.getByLabel('主机地址').fill('127.0.0.1');
    await dialog.getByLabel('端口', { exact: true }).fill(String(ssh.port));
    await dialog.getByLabel('用户名').fill('test');
    await dialog.getByLabel('密码', { exact: true }).fill('test-secret');
    await dialog.getByRole('button', { name: '保存并连接' }).click();
    await expect(page.locator('.connection-badge')).toHaveText('已连接');
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('button', { name: '智能体控制', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '智能体控制', exact: true });
    await expect(settings.getByRole('button', { name: '关闭智能体控制设置' })).toBeVisible();
    await expect(
      settings.getByRole('button', { name: '启用智能体控制', exact: true }),
    ).toBeEnabled();
    await settings.getByRole('button', { name: '启用智能体控制', exact: true }).click();
    await expect(
      settings.getByRole('button', { name: '关闭智能体控制', exact: true }),
    ).toBeEnabled();
    const configEditor = settings.getByRole('textbox', { name: 'MCP 配置' });
    const configText = await configEditor.inputValue();
    expect(configText).toContain('[mcp_servers.shellxu]');
    expect(configText).toContain(`command = '${executable}'`);
    expect(configText).toContain('env = { ELECTRON_RUN_AS_NODE = "1" }');
    expect(configText).toContain('enabled = true');
    expect(configText).toContain('default_tools_approval_mode = "writes"');
    const command = configText.match(/^command = '([^']*)'$/m)?.[1] ?? '';
    const configArgs = Array.from(configText.matchAll(/^\s+'([^']*)'(,?)$/gm), (match) => match[1]);
    expect(command).toBe(executable);
    expect(configArgs).toEqual([
      process.env.SHELLXU_TEST_EXECUTABLE
        ? path.join(path.dirname(executable), 'resources', 'app.asar', 'dist-electron', 'agent.cjs')
        : path.join(process.cwd(), 'dist-electron', 'agent.cjs'),
      '--agent-mcp',
      '--agent-data-dir',
      data,
    ]);
    await settings.getByRole('button', { name: 'Kimi / WorkBuddy' }).click();
    const jsonConfigText = await configEditor.inputValue();
    const jsonConfig = JSON.parse(jsonConfigText);
    expect(jsonConfig.mcpServers.shellxu.command).toBe(executable);
    expect(jsonConfig.mcpServers.shellxu.args).toEqual(configArgs);
    expect(jsonConfig.mcpServers.shellxu.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' });
    await expect(settings.getByRole('button', { name: '通用三字段', exact: true })).toHaveCount(0);
    await settings.getByRole('button', { name: 'Codex', exact: true }).click();
    const config = { mcpServers: { shellxu: { command, args: configArgs } } };
    const copyButton = settings.getByRole('button', { name: '一键复制 MCP 配置' });
    const copyButtonBefore = await copyButton.boundingBox();
    await copyButton.click();
    const copyNotice = settings.locator('.agent-copy-notice');
    await expect(copyNotice).toHaveText('MCP 配置已复制');
    await expect(copyNotice).toHaveCSS('position', 'absolute');
    expect(await copyButton.boundingBox()).toEqual(copyButtonBefore);
    await expect(copyNotice).toBeHidden({ timeout: 2500 });
    await page.screenshot({ path: path.join(root, 'agent-settings.png') });
    await settings.getByRole('button', { name: '关闭', exact: true }).click();

    async function newClient(name: string) {
      const transport = new StdioClientTransport({
        command: executable,
        args: [...config.mcpServers.shellxu.args],
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
        stderr: 'pipe',
      });
      transport.stderr?.on('data', (bytes) => errors.push(bytes.toString()));
      const client = new Client({ name, version: '1.0' });
      clients.push(client);
      await client.connect(transport);
      return client;
    }
    async function invoke(client: Client, name: string, args = {}): Promise<any> {
      const result: any = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    const a = await newClient('MCP A'),
      b = await newClient('MCP B');
    expect((await a.listTools()).tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'wait_for_output',
        'get_serial_status',
        'mark_debug_log',
        'reconnect_serial',
        'reboot_into_uboot',
      ]),
    );
    const sessions = await invoke(a, 'list_sessions');
    expect(sessions).toHaveLength(2);
    const local = sessions.find((session: any) => session.type === 'local');
    const remote = sessions.find((session: any) => session.type === 'ssh');
    expect(local.sessionId).not.toBe(remote.sessionId);
    expect(sessions.map((session: any) => session.name)).toEqual(
      await page.locator('.tab-label strong').allTextContents(),
    );
    const lease = await invoke(a, 'acquire_session', { sessionId: local.sessionId });
    await expect(invoke(b, 'acquire_session', { sessionId: local.sessionId })).rejects.toThrow(
      'SESSION_OWNED',
    );
    const secondLease = await invoke(b, 'acquire_session', { sessionId: remote.sessionId });
    await expect(page.locator('.agent-tab-indicator').first()).toHaveText('智能体控制中');
    const agentStatusTexts = await page
      .locator('.status-bar .automation-running-chip .automation-status-link')
      .allTextContents();
    expect(agentStatusTexts).toContain(`${local.name} · 智能体控制中`);
    expect(agentStatusTexts).toContain(`${remote.name} · 智能体控制中`);
    expect(
      agentStatusTexts.every((text) => !text.includes('MCP A') && !text.includes('MCP B')),
    ).toBe(true);
    await invoke(a, 'send_command', {
      sessionId: local.sessionId,
      leaseId: lease.leaseId,
      text: 'echo AGENT_LOCAL_中文',
    });
    let output = '';
    await expect
      .poll(async () => {
        const result = await invoke(a, 'read_output', { sessionId: local.sessionId });
        output = result.text;
        return output;
      })
      .toContain('AGENT_LOCAL_中文');
    await invoke(b, 'send_command', {
      sessionId: remote.sessionId,
      leaseId: secondLease.leaseId,
      text: 'AGENT_SSH_中文',
    });
    await expect
      .poll(async () => (await invoke(b, 'read_output', { sessionId: remote.sessionId })).text)
      .toContain('AGENT_SSH_中文');
    await invoke(a, 'send_key', {
      sessionId: local.sessionId,
      leaseId: lease.leaseId,
      key: 'Ctrl+C',
    });
    await page
      .locator('.status-bar .automation-running-chip')
      .filter({ hasText: `${local.name} · 智能体控制中` })
      .first()
      .getByRole('button', { name: `接管 ${local.name}`, exact: true })
      .click();
    await expect(
      invoke(a, 'send_command', {
        sessionId: local.sessionId,
        leaseId: lease.leaseId,
        text: 'never',
      }),
    ).rejects.toThrow('LEASE_REVOKED');
    await b.close();
    await expect.poll(() => page.locator('.agent-tab-indicator').count()).toBe(0);

    cli = process.env.SHELLXU_TEST_EXECUTABLE
      ? spawn(
          process.env.ComSpec || 'cmd.exe',
          [
            '/d',
            '/c',
            'call',
            path.join(path.dirname(executable), 'ShellXuAgent.cmd'),
            '--agent-cli',
            '--agent-data-dir',
            data,
            '--client-name',
            'CLI-test',
          ],
          { env, stdio: 'pipe', windowsHide: true },
        )
      : spawn(
          executable,
          [
            config.mcpServers.shellxu.args[0],
            '--agent-cli',
            '--agent-data-dir',
            data,
            '--client-name',
            'CLI-test',
          ],
          { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'pipe', windowsHide: true },
        );
    const lines = readline.createInterface({ input: cli.stdout! });
    let id = 0;
    const waiting = new Map<number, (value: any) => void>();
    lines.on('line', (line) => {
      const reply = JSON.parse(line);
      waiting.get(reply.id)?.(reply);
      waiting.delete(reply.id);
    });
    cli.stderr!.on('data', (bytes) => errors.push(bytes.toString()));
    const call = (method: string, params = {}) =>
      new Promise<any>((resolve) => {
        const requestId = ++id;
        waiting.set(requestId, resolve);
        cli!.stdin!.write(JSON.stringify({ id: requestId, method, params }) + '\n');
      });
    expect((await call('list_sessions')).result).toHaveLength(2);
    const acquired = await call('acquire_session', { sessionId: local.sessionId });
    expect(acquired.ok).toBe(true);
    expect(
      (
        await call('send_command', {
          sessionId: local.sessionId,
          leaseId: acquired.result.leaseId,
          text: 'echo CLI_PROBE',
        })
      ).ok,
    ).toBe(true);
    await expect
      .poll(async () => (await call('read_output', { sessionId: local.sessionId })).result.text)
      .toContain('CLI_PROBE');
    cli.stdin!.end();
    await new Promise<void>((resolve) => cli!.once('exit', () => resolve()));
    await expect.poll(() => page.locator('.agent-tab-indicator').count()).toBe(0);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    await page.locator('.app-menu-bar').getByRole('button', { name: '工具', exact: true }).click();
    await page.getByRole('button', { name: '智能体控制', exact: true }).click();
    const agentSettings = page.getByRole('dialog', { name: '智能体控制', exact: true });
    await agentSettings.getByRole('button', { name: '关闭智能体控制', exact: true }).click();
    await expect(invoke(a, 'read_output', { sessionId: local.sessionId })).rejects.toThrow(
      /关闭|未连接|尚未启用或正在重启/,
    );
    await agentSettings.getByRole('button', { name: '启用智能体控制', exact: true }).click();
    await expect(
      agentSettings.getByRole('button', { name: '关闭智能体控制', exact: true }),
    ).toBeEnabled();
    await agentSettings.getByRole('button', { name: 'Kimi / WorkBuddy' }).click();
    await agentSettings.getByRole('button', { name: '关闭智能体控制设置' }).click();
    const persisted = JSON.parse(await readFile(path.join(data, 'config.json'), 'utf8'));
    expect(persisted.settings).toMatchObject({
      agentControlEnabled: true,
      agentConfigFormat: 'json',
    });
    expect(JSON.stringify(persisted)).not.toContain('leaseId');
    expect(JSON.stringify(persisted)).not.toContain('agent-control');
    expect(errors.filter((message) => !message.includes('DevTools'))).toEqual([]);
  } finally {
    cli?.kill();
    await Promise.all(clients.map((client) => client.close().catch(() => {})));
    await app.close();
    await ssh.close();
  }
  const restarted = await electron.launch({
    executablePath: executable,
    args: prefix,
    env: { ...env, SHELLXU_DATA_DIR: data },
  });
  try {
    await restarted.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    });
    const restartPage = await restarted.firstWindow();
    await expect(restartPage.locator('.app-header')).toBeVisible();
    await expect
      .poll(() => restartPage.evaluate(() => (window as any).shellxu.agentStatus()))
      .toMatchObject({
        enabled: true,
        pending: false,
        clients: [],
        leases: [],
      });
    const runtime = JSON.parse(
      await readFile(path.join(data, 'agent-control', 'runtime.json'), 'utf8'),
    );
    expect(runtime.token).toMatch(/^[a-f0-9]{64}$/);
    await restartPage
      .locator('.app-menu-bar')
      .getByRole('button', { name: '工具', exact: true })
      .click();
    await restartPage.getByRole('button', { name: '智能体控制', exact: true }).click();
    const restartedSettings = restartPage.getByRole('dialog', { name: '智能体控制', exact: true });
    await expect(
      restartedSettings.getByRole('button', { name: 'Kimi / WorkBuddy' }),
    ).toHaveAttribute('aria-pressed', 'true');
  } finally {
    await restarted.close();
  }
});
