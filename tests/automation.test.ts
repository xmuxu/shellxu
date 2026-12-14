import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, readdir, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AutomationScriptStore, normalizeAutomationScriptName } from '../src/main/automation';
import { AutomationScriptRunner } from '../src/main/automation';
import { inspectPython } from '../src/main/automationPython';
import { serialProfile, testDirectory } from './helpers';
import type { SessionManager } from '../src/main/sessions';
import type { SessionView } from '../src/shared/model';
import { until } from './ssh-server';

test(
  '脚本打印实时到达，默认不生成日志；显式保存只写脚本输出并限制内存缓冲',
  { skip: process.platform !== 'win32', timeout: 15000 },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'shellxu-stream-'));
    const session = { id: 'stream-test', profile: serialProfile(), state: 'connected' };
    const manager = {
      assertInputAllowed() {},
      observeOutput: () => () => {},
      view: () => session,
      write: async () => {},
    } as unknown as SessionManager;
    const events: import('../src/shared/model').AutomationRunEvent[] = [];
    const runner = new AutomationScriptRunner(directory, manager, (event) => events.push(event));
    try {
      await runner.scriptStore.save(
        '实时输出',
        'Write-Output "实时中文"; Start-Sleep -Milliseconds 1800; Write-Output ("x" * 140000); Start-Sleep -Milliseconds 500',
      );
      const id = await runner.start('实时输出', 'powershell', session.id, 0);
      await until(
        () => events.some((event) => event.type === 'output' && event.text.includes('实时中文')),
        '打印未实时到达',
        5000,
      );
      assert.ok(!events.some((event) => event.type === 'finished' && event.runId === id));
      assert.equal(runner.snapshot()[0].logPath, '');
      await until(
        () =>
          Boolean(
            runner.snapshot()[0]?.outputCursor && runner.snapshot()[0].outputCursor! > 140000,
          ),
        '大输出未到达',
        5000,
      );
      assert.ok(runner.snapshot()[0].output.length <= 100000);
      await until(
        () => events.some((event) => event.type === 'finished' && event.runId === id),
        '脚本未结束',
        5000,
      );
      assert.ok(
        !(await readdir(path.join(directory, 'script-logs'))).some((file) => file.endsWith('.log')),
      );
      await runner.scriptStore.save(
        '保存输出',
        'Write-Output "保存中文"; SendCommand "not-in-log"; Start-Sleep -Milliseconds 100',
      );
      const savedId = await runner.start('保存输出', 'powershell', session.id, 0, undefined, true);
      const log = runner.snapshot()[0].logPath;
      await until(
        () => events.some((event) => event.type === 'finished' && event.runId === savedId),
        '保存脚本未结束',
        5000,
      );
      const content = await readFile(log, 'utf8');
      assert.match(content, /保存中文/);
      assert.ok(!content.includes('not-in-log'));
    } finally {
      await runner.stopAll();
    }
  },
);

test('脚本名称过滤路径字符，并兼容 .ps1 后缀', () => {
  assert.equal(normalizeAutomationScriptName('  串口循环.ps1  '), '串口循环');
  assert.throws(() => normalizeAutomationScriptName('../danger'), /脚本名称仅支持/);
  assert.throws(() => normalizeAutomationScriptName(''), /脚本名称仅支持/);
});

test('脚本以 UTF-8 BOM 保存在独立 scripts 目录并可重新读取', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'shellxu-automation-'));
  const store = new AutomationScriptStore(directory);
  const content = 'Write-Output "设备测试"\nSendCommand "status"';
  await store.save('设备循环', content);
  assert.equal(await store.read('设备循环'), content);
  assert.equal((await store.list()).length, 1);
  assert.ok(
    (await readFile(path.join(store.directory, '设备循环.ps1')))
      .subarray(0, 3)
      .equals(Buffer.from([0xef, 0xbb, 0xbf])),
  );
  assert.ok(
    !(await readFile(path.join(directory, 'config.json')).then(
      () => true,
      () => false,
    )),
  );
});

test('导入重名脚本会采用新名称，不覆盖已有脚本', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'shellxu-automation-import-'));
  const store = new AutomationScriptStore(directory);
  const source = path.join(directory, 'Existing.ps1');
  await writeFile(source, 'Write-Output "原始文件"', 'utf8');
  await store.save('Existing', 'Write-Output "已有内容"');
  const imported = await store.importFile(source);
  assert.equal(imported.name, 'Existing-2');
  assert.equal((await readdir(store.directory)).includes('Existing-2.ps1'), false);
  assert.equal(await store.read('Existing'), 'Write-Output "已有内容"');
  assert.equal(await store.read('Existing-2'), 'Write-Output "原始文件"');
  const reopened = new AutomationScriptStore(directory);
  await reopened.save(imported.name, 'echo updated');
  assert.match(await readFile(source, 'utf8'), /echo updated/);
  const copy = path.join(directory, 'copy.ps1');
  await reopened.saveAs(copy, 'echo copy');
  assert.equal(new AutomationScriptStore(directory).lastSaveDirectory, directory);
  assert.match(await readFile(copy, 'utf8'), /echo copy/);
});

test('同名 Python 与 PowerShell 脚本可独立保存、导入和恢复', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'shellxu-automation-languages-'));
  const store = new AutomationScriptStore(directory);
  const name = '巡检';
  await store.save(name, 'Write-Output "PS"');
  const source = path.join(directory, name + '.PY');
  await writeFile(source, 'print("中文")', 'utf8');
  assert.deepEqual(await store.importFile(source), {
    name,
    language: 'python',
    content: 'print("中文")',
  });
  const reopened = new AutomationScriptStore(directory);
  assert.equal((await reopened.list()).length, 2);
  assert.equal(await reopened.read(name, 'powershell'), 'Write-Output "PS"');
  await reopened.save(name, 'print("更新")', 'python');
  assert.equal(await readFile(source, 'utf8'), 'print("更新")');
  assert.equal(await reopened.read(name, 'powershell'), 'Write-Output "PS"');
  assert.equal(
    (await reopened.saveAs(path.join(directory, '另存.py'), 'print(1)', 'python')).name,
    '另存',
  );
  await assert.rejects(reopened.saveAs(path.join(directory, 'wrong.ps1'), '', 'python'), /\.py/);
  const moved = path.join(directory, 'moved.py');
  await rename(source, moved);
  assert.ok(
    !(await reopened.list()).some((script) => script.name === name && script.language === 'python'),
  );
  await assert.rejects(reopened.read(name, 'python'), /脚本文件已移走/);
  await rename(moved, source);
  assert.ok(
    (await reopened.list()).some((script) => script.name === name && script.language === 'python'),
  );
  assert.equal((await reopened.importFile(source)).name, name);
});

for (const [key, version] of [
  ['SHELLXU_TEST_PYTHON_37', '3.7'],
  ['SHELLXU_TEST_PYTHON_314', '3.14'],
]) {
  test(
    `Python ${version} 实际运行、串口间隔、异常退出及定向停止`,
    {
      skip: !process.env[key] || process.platform !== 'win32',
      timeout: 20000,
    },
    async () => {
      const runtime = await inspectPython(process.env[key]!);
      assert.equal(runtime.version.split('.').slice(0, 2).join('.'), version);
      const parent = await testDirectory('shellxu-python-');
      const directory = path.join(parent, '中文 脚本目录');
      await mkdir(directory);
      const session = { id: 'python-session', profile: serialProfile(), state: 'connected' };
      const sent: Array<{ text: string; at: number }> = [];
      const manager = {
        assertInputAllowed() {},
        observeOutput: () => () => {},
        view: () => session,
        write: async (id: string, text: string) => {
          assert.equal(id, session.id);
          sent.push({ text, at: Date.now() });
        },
      } as unknown as SessionManager;
      const events: import('../src/shared/model').AutomationRunEvent[] = [];
      const runner = new AutomationScriptRunner(
        directory,
        manager,
        (event) => events.push(event),
        async () => runtime,
      );
      const finished = async (id: string) => {
        const find = () =>
          events.find(
            (event): event is Extract<typeof event, { type: 'finished' }> =>
              event.type === 'finished' && event.runId === id,
          );
        await until(() => Boolean(find()), JSON.stringify(events));
        return find()!;
      };
      const save = (content: string) => runner.scriptStore.save('中文 脚本', content, 'python');
      const start = (interval = 0) =>
        runner.start('中文 脚本', 'python', session.id, interval, undefined, true);
      try {
        await save(
          'print("开始中文")\nSendCommand("状态一")\nSendCommand("状态二")\nprint("结束中文")',
        );
        const id = await start(180);
        await until(() => sent.length === 1);
        assert.ok(
          events.some((event) => event.type === 'output' && event.text.includes('开始中文')),
        );
        assert.ok(runner.snapshot().some((run) => run.runId === id));
        assert.equal((await finished(id))?.status, 'completed', JSON.stringify(events));
        assert.deepEqual(
          sent.map(({ text }) => text),
          ['状态一\r', '状态二\r'],
        );
        assert.ok(sent[1].at - sent[0].at >= 165);
        const run = events.find((event) => event.type === 'started' && event.runId === id);
        if (run?.type !== 'started') throw new Error('未找到脚本日志');
        assert.match(await readFile(run.logPath, 'utf8'), /结束中文/);
        await save('raise ValueError("Python 异常")');
        const failing = await start();
        assert.equal((await finished(failing))?.exitCode, 1);
        assert.ok(
          events.some(
            (event) =>
              event.type === 'output' &&
              event.runId === failing &&
              event.text.includes('Python 异常'),
          ),
        );
        await save(
          'from time import sleep\nSendCommand("用户停止")\nsleep(30)\nSendCommand("不应发送")',
        );
        const stopping = await start();
        await until(() => sent.some((item) => item.text === '用户停止\r'));
        await runner.stop(stopping);
        assert.equal((await finished(stopping))?.status, 'stopped');
        await save(
          'from time import sleep\nSendCommand("断线停止")\nsleep(30)\nSendCommand("不应发送")',
        );
        const disconnecting = await start();
        await until(() => sent.some((item) => item.text === '断线停止\r'));
        runner.handleSessionEvent({
          type: 'state',
          session: { ...session, state: 'disconnected' } as SessionView,
        });
        assert.equal((await finished(disconnecting))?.status, 'stopped');
        assert.ok(!sent.some((item) => item.text.includes('不应发送')));
      } finally {
        await runner.stopAll();
      }
    },
  );
}
test(
  'Windows PowerShell 可通过本地 IPC 按间隔向选定串口会话循环发送命令',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'shellxu-automation-run-'));
    const profile = serialProfile({ name: '模拟串口' });
    const session = { id: 'session-test', profile, state: 'connected' };
    const sent: Array<{ text: string; at: number }> = [];
    const manager = {
      assertInputAllowed() {},
      observeOutput: () => () => {},
      view: (id: string) => {
        assert.equal(id, session.id);
        return session;
      },
      write: async (id: string, text: string) => {
        assert.equal(id, session.id);
        sent.push({ text, at: Date.now() });
      },
    } as unknown as SessionManager;
    const events: import('../src/shared/model').AutomationRunEvent[] = [];
    const runner = new AutomationScriptRunner(directory, manager, (event) => events.push(event));
    await runner.scriptStore.save(
      '循环测试',
      'Write-Output "中文输出"\nSendCommand "status 1"\nStart-Sleep -Milliseconds 120\nSendCommand "status 2"\nStart-Sleep -Milliseconds 260\nSendCommand "status 3"\nexit 0',
    );
    const runId = await runner.start('循环测试', 'powershell', session.id, 0, undefined, true);
    runner.handleSessionEvent({
      type: 'data',
      id: session.id,
      data: 'DEVICE-NOISE-NOT-SCRIPT\r\n',
    });
    assert.ok(runner.snapshot().some((run) => run.runId === runId));
    const finished = new Promise<import('../src/shared/model').AutomationRunEvent>(
      (resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('PowerShell 集成运行超时')), 15000);
        const poll = setInterval(() => {
          const event = events.find((item) => item.type === 'finished' && item.runId === runId);
          if (event?.type === 'finished') {
            clearInterval(poll);
            clearTimeout(timer);
            resolve(event);
          }
        }, 25);
      },
    );
    const result = await finished;
    assert.equal(result.type, 'finished');
    assert.equal(result.status, 'completed', JSON.stringify(events));
    assert.deepEqual(
      sent.map((entry) => entry.text),
      ['status 1\r', 'status 2\r', 'status 3\r'],
    );
    assert.ok(sent[1].at - sent[0].at >= 100);
    assert.ok(sent[2].at - sent[1].at >= 230);
    assert.ok(events.some((event) => event.type === 'output' && event.text.includes('中文输出')));
    assert.ok(
      !events.some(
        (event) => event.type === 'output' && ['sent', 'session'].includes(event.source),
      ),
    );
    assert.ok(
      !events.some((event) => event.type === 'output' && event.text.includes('DEVICE-NOISE')),
    );
    const started = events.find((event) => event.type === 'started');
    assert.equal(started?.type, 'started');
    if (started?.type === 'started') {
      const record = await readFile(started.logPath, 'utf8');
      assert.ok(!record.includes('status 1'));
      assert.ok(record.includes('中文输出'));
    }
  },
);

test(
  '手动停止脚本会终止 PowerShell，并取消等待中的下一次发送',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'shellxu-automation-stop-'));
    const profile = serialProfile();
    const session = { id: 'session-stop', profile, state: 'connected' };
    let sendCount = 0;
    const manager = {
      assertInputAllowed() {},
      observeOutput: () => () => {},
      view: () => session,
      write: async () => {
        sendCount++;
      },
    } as unknown as SessionManager;
    const events: import('../src/shared/model').AutomationRunEvent[] = [];
    const runner = new AutomationScriptRunner(directory, manager, (event) => events.push(event));
    await runner.scriptStore.save('持续循环', 'while ($true) { SendCommand "tick" }');
    const runId = await runner.start('持续循环', 'powershell', session.id, 60000);
    const sentTimeout = Date.now() + 10000;
    while (sendCount === 0 && Date.now() < sentTimeout)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sendCount, 1, JSON.stringify(events));
    await runner.stop(runId);
    const finishTimeout = Date.now() + 10000;
    while (
      !events.some((event) => event.type === 'finished' && event.runId === runId) &&
      Date.now() < finishTimeout
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    const result = events.find((event) => event.type === 'finished' && event.runId === runId);
    assert.equal(result?.type, 'finished');
    if (result?.type === 'finished') assert.equal(result.status, 'stopped');
    assert.equal(sendCount, 1);
  },
);

test(
  '不同会话可以并行运行自动化脚本，并能只停止指定会话',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'shellxu-automation-parallel-'));
    const sessions = new Map([
      [
        'serial-a',
        {
          id: 'serial-a',
          profile: serialProfile({ name: '设备 A', path: 'COM3' }),
          state: 'connected',
        },
      ],
      [
        'serial-b',
        {
          id: 'serial-b',
          profile: serialProfile({ name: '设备 B', path: 'COM4' }),
          state: 'connected',
        },
      ],
    ]);
    const sendCounts = new Map<string, number>([
      ['serial-a', 0],
      ['serial-b', 0],
    ]);
    const manager = {
      assertInputAllowed() {},
      observeOutput: () => () => {},
      view: (id: string) => sessions.get(id),
      write: async (id: string) => sendCounts.set(id, (sendCounts.get(id) || 0) + 1),
    } as unknown as SessionManager;
    const events: import('../src/shared/model').AutomationRunEvent[] = [];
    const runner = new AutomationScriptRunner(directory, manager, (event) => events.push(event));
    await runner.scriptStore.save(
      '并行循环',
      'while ($true) { SendCommand "tick"; Start-Sleep -Milliseconds 100 }',
    );
    const runA = await runner.start('并行循环', 'powershell', 'serial-a', 0);
    const runB = await runner.start('并行循环', 'powershell', 'serial-b', 0);
    await assert.rejects(
      runner.start('并行循环', 'powershell', 'serial-a', 0),
      /此会话已有自动化脚本/,
    );
    const sendTimeout = Date.now() + 10000;
    while (
      ((sendCounts.get('serial-a') || 0) === 0 || (sendCounts.get('serial-b') || 0) === 0) &&
      Date.now() < sendTimeout
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok((sendCounts.get('serial-a') || 0) > 0, JSON.stringify(events));
    assert.ok((sendCounts.get('serial-b') || 0) > 0, JSON.stringify(events));
    assert.equal(runner.snapshot().length, 2);

    await runner.stop(runA);
    const finishTimeout = Date.now() + 10000;
    while (
      !events.some((event) => event.type === 'finished' && event.runId === runA) &&
      Date.now() < finishTimeout
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    const stoppedCount = sendCounts.get('serial-b') || 0;
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.ok((sendCounts.get('serial-b') || 0) > stoppedCount);
    assert.deepEqual(
      runner.snapshot().map((run) => run.runId),
      [runB],
    );
    await runner.stop(runB);
    const finalTimeout = Date.now() + 10000;
    while (
      !events.some((event) => event.type === 'finished' && event.runId === runB) &&
      Date.now() < finalTimeout
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(runner.snapshot().length, 0);
  },
);

test(
  '目标会话断开时停止脚本，不再发送排队命令',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'shellxu-automation-disconnect-'));
    const profile = serialProfile();
    const session = { id: 'session-disconnect', profile, state: 'connected' };
    let sendCount = 0;
    const manager = {
      assertInputAllowed() {},
      observeOutput: () => () => {},
      view: () => session,
      write: async () => {
        sendCount++;
      },
    } as unknown as SessionManager;
    const events: import('../src/shared/model').AutomationRunEvent[] = [];
    const runner = new AutomationScriptRunner(directory, manager, (event) => events.push(event));
    await runner.scriptStore.save('断线停止', 'while ($true) { SendCommand "tick" }');
    const runId = await runner.start('断线停止', 'powershell', session.id, 60000);
    const sentTimeout = Date.now() + 10000;
    while (sendCount === 0 && Date.now() < sentTimeout)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sendCount, 1, JSON.stringify(events));
    session.state = 'disconnected';
    runner.handleSessionEvent({ type: 'state', session: session as SessionView });
    const finishTimeout = Date.now() + 10000;
    while (
      !events.some((event) => event.type === 'finished' && event.runId === runId) &&
      Date.now() < finishTimeout
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    const result = events.find((event) => event.type === 'finished' && event.runId === runId);
    assert.equal(result?.type, 'finished');
    if (result?.type === 'finished') assert.equal(result.status, 'stopped');
    assert.equal(sendCount, 1);
  },
);

test(
  '会话写入失败会停止脚本并显示具体错误',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'shellxu-automation-write-error-'));
    const profile = serialProfile();
    const session = { id: 'session-write-error', profile, state: 'connected' };
    const manager = {
      assertInputAllowed() {},
      observeOutput: () => () => {},
      view: () => session,
      write: async () => {
        throw new Error('串口被拔出');
      },
    } as unknown as SessionManager;
    const events: import('../src/shared/model').AutomationRunEvent[] = [];
    const runner = new AutomationScriptRunner(directory, manager, (event) => events.push(event));
    await runner.scriptStore.save('写入失败', 'SendCommand "status"');
    const runId = await runner.start('写入失败', 'powershell', session.id, 0);
    const finishTimeout = Date.now() + 10000;
    while (
      !events.some((event) => event.type === 'finished' && event.runId === runId) &&
      Date.now() < finishTimeout
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    const result = events.find((event) => event.type === 'finished' && event.runId === runId);
    assert.equal(result?.type, 'finished');
    if (result?.type === 'finished') {
      assert.equal(result.status, 'failed');
      assert.match(result.message, /串口被拔出/);
    }
  },
);
