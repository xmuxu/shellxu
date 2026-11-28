import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentLauncherScript, agentStdioExample } from '../src/main/agentStdio';

test('三字段示例按传入安装位置生成，文本与参数列表包含相同的路径和模式', () => {
  const launcher = 'D:\\应用 工具 & MCP\\ShellXu\\ShellXuAgent.cmd';
  const directory = 'D:\\应用 工具 & MCP\\ShellXu\\ShellXuData';
  const config = agentStdioExample(launcher, directory);
  assert.equal(config.type, 'stdio');
  assert.equal(config.command, 'cmd.exe');
  assert.deepEqual(config.args, [
    '/d',
    '/v:off',
    '/c',
    'call',
    launcher,
    '--agent-mcp',
    '--agent-data-dir',
    directory,
  ]);
  assert.equal(
    config.parameters,
    `/d /v:off /c call "${launcher}" --agent-mcp --agent-data-dir "${directory}"`,
  );
  const moved = agentStdioExample('E:\\新目录\\ShellXuAgent.cmd', 'E:\\新目录\\ShellXuData');
  assert.ok(!moved.parameters.includes(directory));
  assert.ok(!moved.parameters.includes('应用 工具'));
});

test('开发入口启动器设置子进程运行模式并保留转发参数', () => {
  const script = agentLauncherScript('C:\\工具 100%\\electron.exe', [
    'C:\\工程\\dist-electron\\agent.cjs',
  ]);
  assert.ok(script.includes('chcp 65001 >nul'));
  assert.ok(script.includes('setlocal DisableDelayedExpansion'));
  assert.ok(script.includes('set "ELECTRON_RUN_AS_NODE=1"'));
  assert.ok(
    script.includes('"C:\\工具 100%%\\electron.exe" "C:\\工程\\dist-electron\\agent.cjs" %*'),
  );
});
