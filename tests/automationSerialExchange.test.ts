import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { AutomationScriptRunner } from '../src/main/automation';
import { inspectPython } from '../src/main/automationPython';
import { SessionManager } from '../src/main/sessions';
import { ConfigStore } from '../src/main/store';
import { TransportRegistry, type TransportContext } from '../src/main/transports/types';
import type { AutomationRunEvent } from '../src/shared/model';
import { serialProfile, testDirectory } from './helpers';
import { until } from './ssh-server';

const exec = promisify(execFile);
const python = process.env.SHELLXU_TEST_PYTHON_37 || process.env.SHELLXU_TEST_PYTHON_314;

async function fixture(respond: (text: string, device: TransportContext) => void) {
  const directory = await testDirectory('automation-exchange-');
  const config = new ConfigStore(directory);
  await config.load();
  const sent: string[] = [];
  const events: AutomationRunEvent[] = [];
  let runner: AutomationScriptRunner | undefined;
  const transport = new TransportRegistry().register({
    kind: 'serial',
    async open(_profile, device) {
      return {
        async write(data) {
          const text = data.toString('utf8');
          sent.push(text);
          respond(text, device);
        },
        resize() {},
        pause() {},
        resume() {},
        close() {},
      };
    },
  });
  const manager = new SessionManager(
    transport,
    config,
    { get: async () => undefined, set: async () => {}, delete: async () => {} },
    (event) => runner?.handleSessionEvent(event),
    async () => true,
  );
  runner = new AutomationScriptRunner(
    directory,
    manager,
    (event) => events.push(event),
    python ? () => inspectPython(python) : undefined,
  );
  const session = manager.create(
    serialProfile({ newline: 'CRLF', timestamp: 'datetime', localEcho: true }),
  );
  await manager.connect(session.id);
  async function finish(id: string) {
    const result = () => events.find((event) => event.type === 'finished' && event.runId === id);
    await until(() => Boolean(result()), '脚本未结束', 8000);
    const event = result();
    if (event?.type !== 'finished') throw new Error('Expected completion event');
    return event;
  }
  return {
    directory,
    runner,
    session,
    sent,
    events,
    manager,
    finish,
    async dispose() {
      await runner!.stopAll();
      await manager.close(session.id);
    },
  };
}

test(
  'PowerShell 串口接口保留原始换行，捕获即时及分块输出，支持超时、停止和断线',
  {
    skip: process.platform !== 'win32',
    timeout: 25000,
  },
  async () => {
    const f = await fixture((text, device) => {
      if (text !== 'probe\r') return;
      device.onData(Buffer.from('前缀\x1b[31mRE'));
      setTimeout(() => device.onData(Buffer.from('ADY\x1b[0m尾部')), 40);
    });
    try {
      await f.runner.scriptStore.save(
        'PS exchange',
        `
$cursor = SendText "probe` +
          '`r' +
          `"
$result = WaitForOutput -Text READY -TimeoutMs 2000 -FromCursor $cursor
if (!$result.matched -or $result.text -ne "前缀") { throw "Unexpected match: $($result.text)" }
$tail = ReadOutput -FromCursor $result.nextCursor
if ($tail.text -ne "尾部") { throw "Unexpected tail: $($tail.text)" }
if ((WaitForOutput -Text MISSING -TimeoutMs 20 -FromCursor $tail.nextCursor).matched) { throw "Unexpected match" }
SendCommand "legacy"
`,
      );
      const id = await f.runner.start('PS exchange', 'powershell', f.session.id, 0);
      assert.equal((await f.finish(id))?.status, 'completed', JSON.stringify(f.events));
      assert.deepEqual(f.sent, ['probe\r', 'legacy\r\n']);
      await f.runner.scriptStore.save(
        'PS cancel',
        'SendText "waiting"; WaitForOutput -Text NEVER -TimeoutMs 60000; SendText "late"',
      );
      for (const disconnect of [false, true]) {
        const previous = f.sent.length;
        const run = await f.runner.start('PS cancel', 'powershell', f.session.id, 0);
        await until(() => f.sent.length > previous, '脚本没有进入等待', 5000);
        if (disconnect) await f.manager.disconnect(f.session.id);
        else await f.runner.stop(run);
        assert.equal((await f.finish(run))?.status, 'stopped');
        assert.equal(f.sent.at(-1), 'waiting');
      }
    } finally {
      await f.dispose();
    }
  },
);

test(
  'Python 脚本通过模拟串口读取数据、调用测试 EXE 并回传结果',
  {
    skip: !python || process.platform !== 'win32',
    timeout: 35000,
  },
  async () => {
    let mode = 'ok';
    const f = await fixture((text, device) => {
      if (text === 'status\r' && mode !== 'timeout') {
        device.onData(
          Buffer.from((mode === 'failed' ? 'fixture-fail' : 'fixture-value') + '\r\nRE'),
        );
        setTimeout(() => device.onData(Buffer.from('ADY')), 30);
      }
      if (text === 'fixture-response\r') device.onData(Buffer.from('ACK'));
    });
    try {
      const source = path.join(f.directory, 'helper.cs');
      const helper = path.join(f.directory, '测试 helper.exe');
      await writeFile(
        source,
        `class TestHelper {
      static int Main(string[] args) {
        if (args.Length != 1 || args[0] != "fixture-value") return 7;
        System.Console.Write("fixture-response\\r");
        return 0;
      }
    }`,
      );
      await exec(
        path.join(
          process.env.SystemRoot || 'C:\\Windows',
          'Microsoft.NET',
          'Framework64',
          'v4.0.30319',
          'csc.exe',
        ),
        ['/nologo', '/target:exe', '/out:' + helper, source],
        { windowsHide: true },
      );
      for (mode of ['ok', 'missing', 'failed', 'timeout']) {
        const executable = mode === 'missing' ? helper + '.missing' : helper;
        const script = `
from pathlib import Path
from subprocess import check_output, CREATE_NO_WINDOW

helper = Path(${JSON.stringify(executable)})
if not helper.is_file():
    raise FileNotFoundError(helper)

cursor = SendText("status\\r")
result = WaitForOutput("READY", 1000, cursor)
if not result["matched"]:
    raise TimeoutError("READY")
reply = check_output([str(helper), result["text"].strip()], timeout=5,
                     creationflags=CREATE_NO_WINDOW).decode("ascii")
cursor = SendText(reply)
if not WaitForOutput("ACK", 1000, cursor)["matched"]:
    raise TimeoutError("ACK")
`;
        await f.runner.scriptStore.save('Serial exchange', script, 'python');
        const from = f.sent.length;
        const id = await f.runner.start('Serial exchange', 'python', f.session.id, 0);
        const expected = mode === 'ok' ? 'completed' : 'failed';
        assert.equal((await f.finish(id))?.status, expected, JSON.stringify(f.events));
        assert.deepEqual(
          f.sent.slice(from),
          mode === 'missing'
            ? []
            : mode === 'ok'
              ? ['status\r', 'fixture-response\r']
              : ['status\r'],
        );
      }
    } finally {
      await f.dispose();
    }
  },
);
