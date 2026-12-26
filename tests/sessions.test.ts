import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import iconv from 'iconv-lite';
import { ConfigStore } from '../src/main/store';
import { SessionManager } from '../src/main/sessions';
import { TransportRegistry, type TransportContext } from '../src/main/transports/types';
import { SshAdapter } from '../src/main/transports/ssh';
import type { CredentialVault } from '../src/main/credentials';
import { defaults, type SessionEvent } from '../src/shared/model';
import { testDirectory, sshProfile, serialProfile } from './helpers';
import { startSshServer, until } from './ssh-server';

const vault: CredentialVault = {
  get: async () => undefined,
  set: async () => {},
  delete: async () => {},
};
async function fixture(registry: TransportRegistry, trust = async () => true) {
  const directory = await testDirectory('sessions-');
  const store = new ConfigStore(directory);
  await store.load();
  const events: SessionEvent[] = [];
  const manager = new SessionManager(registry, store, vault, (e) => events.push(e), trust);
  return { manager, events, store, directory };
}
test('五个真实 SSH 会话独立连接、输入、日志与关闭；已信任主机不再询问', async () => {
  const server = await startSshServer();
  let prompts = 0;
  const { manager, events, directory } = await fixture(
    new TransportRegistry().register(new SshAdapter()),
    async () => {
      prompts++;
      return true;
    },
  );
  try {
    const sessions = Array.from({ length: 5 }, () =>
      manager.create(sshProfile({ port: server.port })),
    );
    await manager.connect(sessions[0].id, 'test-secret');
    await Promise.all(sessions.slice(1).map((s) => manager.connect(s.id, 'test-secret')));
    assert.equal(manager.active().length, 5);
    assert.equal(prompts, 1);
    const file = path.join(directory, 'only-first.log');
    await manager.toggleLog(sessions[0].id, async () => file);
    for (let i = 0; i < 5; i++) await manager.write(sessions[i].id, 'SESSION_' + i);
    await until(() =>
      sessions.every((s, i) =>
        events.some((e) => e.type === 'data' && e.id === s.id && e.data.includes('SESSION_' + i)),
      ),
    );
    await manager.toggleLog(sessions[0].id, async () => undefined);
    const text = await readFile(file, 'utf8');
    assert.ok(text.includes('SESSION_0'));
    assert.ok(!text.includes('SESSION_1'));
    await Promise.all([
      manager.close(sessions[0].id),
      manager.close(sessions[0].id),
      manager.close(sessions[0].id),
    ]);
    assert.equal(manager.active().length, 4);
    await manager.write(sessions[0].id, 'late terminal input');
    manager.resize(sessions[0].id, 80, 24);
    manager.disconnect(sessions[1].id);
    assert.equal(manager.view(sessions[1].id).state, 'disconnected');
    await manager.connect(sessions[1].id);
    assert.equal(manager.view(sessions[1].id).state, 'connected');
  } finally {
    await manager.shutdown();
    await server.close();
  }
});
test('同一保存配置新建终端时复用本次运行中的凭据', async () => {
  const contexts: TransportContext[] = [];
  const { manager } = await fixture(
    new TransportRegistry().register({
      kind: 'ssh',
      open: async (_profile, context) => {
        contexts.push(context);
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  const profile = sshProfile();
  const first = manager.create(profile);
  await manager.connect(first.id, 'session-only-secret');
  const second = manager.create(profile);
  await manager.connect(second.id);
  assert.equal(contexts.length, 2);
  assert.equal(contexts[1].secret, 'session-only-secret');
  await manager.shutdown();
});
test('全局日志设置统一应用到现有及新建会话', async () => {
  const contexts: TransportContext[] = [];
  const { manager, directory } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, context) => {
        contexts.push(context);
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  await manager.configureLogging({
    ...defaults,
    loggingEnabled: true,
    logDirectory: directory,
  });
  const first = manager.create(serialProfile({ name: 'Console A' }));
  await manager.connect(first.id);
  contexts[0].onData(Buffer.from('first\n'));
  const second = manager.create(serialProfile({ name: 'Console B' }));
  await manager.connect(second.id);
  contexts[1].onData(Buffer.from('second\n'));
  await manager.shutdown();
  const files = (await readdir(directory)).filter((file) => file.endsWith('.log'));
  assert.equal(files.length, 2);
  assert.ok(files.some((file) => /^Console A-\d{8}-\d{6}\.log$/.test(file)));
  assert.ok(files.some((file) => /^Console B-\d{8}-\d{6}\.log$/.test(file)));
  const contents = await Promise.all(
    files.map((file) => readFile(path.join(directory, file), 'utf8')),
  );
  assert.ok(contents.some((text) => /\] first\n$/.test(text)));
  assert.ok(contents.some((text) => /\] second\n$/.test(text)));
});
test('每日零点为已连接会话新建日志，跨日输出进入新文件；关闭选项后保持原文件', async () => {
  const contexts: TransportContext[] = [];
  const { manager, directory } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, context) => {
        contexts.push(context);
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  await manager.configureLogging({ ...defaults, loggingEnabled: true, logDirectory: directory });
  const session = manager.create(serialProfile({ name: '跨日设备' }));
  await manager.connect(session.id);
  const firstFile = manager.view(session.id).logging!;
  contexts[0].onData(Buffer.from('BEFORE_MIDNIGHT\n'));
  const tomorrow = new Date();
  tomorrow.setHours(24, 0, 0, 0);
  manager.rotateDailyLogs(tomorrow);
  const secondFile = manager.view(session.id).logging!;
  assert.notEqual(firstFile, secondFile);
  assert.match(path.basename(secondFile), /跨日设备-\d{8}-000000\.log$/);
  contexts[0].onData(Buffer.from('AFTER_MIDNIGHT\n'));
  await manager.shutdown();
  assert.match(await readFile(firstFile, 'utf8'), /BEFORE_MIDNIGHT/);
  assert.doesNotMatch(await readFile(firstFile, 'utf8'), /AFTER_MIDNIGHT/);
  assert.match(await readFile(secondFile, 'utf8'), /AFTER_MIDNIGHT/);
  await manager.configureLogging({
    ...defaults,
    loggingEnabled: true,
    logDirectory: directory,
    logDailyRotation: false,
  });
  const noRotation = manager.create(serialProfile({ name: '固定日志' }));
  const stableFile = manager.view(noRotation.id).logging;
  manager.rotateDailyLogs(tomorrow);
  assert.equal(manager.view(noRotation.id).logging, stableFile);
  await manager.shutdown();
});
test('切换日志目录期间，新输出立即写入新文件而不丢失', async () => {
  const contexts: TransportContext[] = [];
  const { manager, directory } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, context) => {
        contexts.push(context);
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  const nextDirectory = await testDirectory('logs-switched-');
  await manager.configureLogging({ ...defaults, loggingEnabled: true, logDirectory: directory });
  const session = manager.create(serialProfile({ name: '切换目录' }));
  await manager.connect(session.id);
  const firstFile = manager.view(session.id).logging!;
  contexts[0].onData(Buffer.from('OLD_FILE_ONLY\n'));
  const saving = manager.configureLogging({
    ...defaults,
    loggingEnabled: true,
    logDirectory: nextDirectory,
  });
  contexts[0].onData(Buffer.from('NEW_FILE_ONLY\n'));
  await saving;
  const secondFile = manager.view(session.id).logging!;
  await manager.shutdown();
  assert.match(await readFile(firstFile, 'utf8'), /OLD_FILE_ONLY/);
  assert.doesNotMatch(await readFile(firstFile, 'utf8'), /NEW_FILE_ONLY/);
  assert.match(await readFile(secondFile, 'utf8'), /NEW_FILE_ONLY/);
});
test('传输完成后保留文件名、进度、速率、耗时和错误统计供用户查看', async () => {
  const contexts: TransportContext[] = [];
  const { manager } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, context) => {
        contexts.push(context);
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  const session = manager.create(serialProfile());
  await manager.connect(session.id);
  const startedAt = Date.now() - 1200;
  contexts[0].onTransfer?.({
    protocol: 'ymodem',
    direction: 'upload',
    fileName: 'firmware.img',
    transferred: 2048,
    total: 4096,
    startedAt,
    elapsedMs: 1200,
    bytesPerSecond: 1707,
    errors: 2,
    status: 'transferring',
  });
  contexts[0].onTransfer?.({
    protocol: 'ymodem',
    direction: 'upload',
    fileName: 'firmware.img',
    transferred: 4096,
    total: 4096,
    startedAt,
    elapsedMs: 2400,
    bytesPerSecond: 1707,
    errors: 2,
    status: 'completed',
  });
  contexts[0].onTransfer?.(undefined);
  const transfer = manager.view(session.id).transfer!;
  assert.equal(transfer.protocol, 'ymodem');
  assert.equal(transfer.fileName, 'firmware.img');
  assert.equal(transfer.transferred, transfer.total);
  assert.ok(transfer.elapsedMs && transfer.elapsedMs >= 1200);
  assert.equal(transfer.bytesPerSecond, 1707);
  assert.equal(transfer.errors, 2);
  assert.equal(transfer.status, 'completed');
  await manager.close(session.id);
});
test('串口文件传输成功后立即移除传输状态', async () => {
  const contexts: TransportContext[] = [];
  const { manager, directory, events } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, context) => {
        contexts.push(context);
        return {
          write: async () => context.onData(Buffer.from([0x06])),
          close() {},
          pause() {},
          resume() {},
        };
      },
    }),
  );
  const file = path.join(directory, 'tiny.bin');
  await writeFile(file, Buffer.from('x'));
  const session = manager.create(serialProfile());
  await manager.connect(session.id);
  const sending = manager.sendFile(session.id, file, 'xmodem');
  await until(() => Boolean(manager.view(session.id).transfer));
  contexts[0].onData(Buffer.from([0x43]));
  await sending;
  assert.equal(manager.view(session.id).transfer, undefined);
  const output = events
    .filter((event) => event.type === 'data')
    .map((event) => (event.type === 'data' ? event.data : ''))
    .join('');
  assert.match(output, /XMODEM 上传完成：tiny.bin \| 100% \| 1 \/ 1 字节/);
  assert.match(output, /错误 0/);
  await manager.shutdown();
});
test('取消串口文件传输时立即移除传输状态', async () => {
  const writes: Buffer[] = [];
  const { manager, directory, events } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async () => ({
        write: async (data) => {
          writes.push(data);
        },
        close() {},
        pause() {},
        resume() {},
      }),
    }),
  );
  const file = path.join(directory, 'cancel.bin');
  await writeFile(file, Buffer.from('x'));
  const session = manager.create(serialProfile());
  await manager.connect(session.id);
  const sending = manager.sendFile(session.id, file, 'xmodem');
  await until(() => Boolean(manager.view(session.id).transfer));
  manager.cancelFile(session.id);
  assert.equal(manager.view(session.id).transfer, undefined);
  await sending;
  assert.ok(writes.some((data) => data.equals(Buffer.alloc(8, 0x18))));
  const output = events
    .filter((event) => event.type === 'data')
    .map((event) => (event.type === 'data' ? event.data : ''))
    .join('');
  assert.match(output, /XMODEM 上传已取消：cancel.bin \| 0%/);
  await manager.shutdown();
});
test('相同配置创建多个运行会话时，全局日志分别写入独立文件', async () => {
  const contexts: TransportContext[] = [];
  const { manager, directory, events } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, context) => {
        contexts.push(context);
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  await manager.configureLogging({ ...defaults, loggingEnabled: true, logDirectory: directory });
  const profile = serialProfile({ name: '串口配置名' });
  const first = manager.create(profile, '设备控制');
  const second = manager.create(profile, '设备控制 (1)');
  await Promise.all([manager.connect(first.id), manager.connect(second.id)]);
  const firstFile = manager.view(first.id).logging!;
  const secondFile = manager.view(second.id).logging!;
  assert.notEqual(firstFile, secondFile);
  assert.match(path.basename(firstFile), /^设备控制-\d{8}-\d{6}\.log$/);
  assert.match(path.basename(secondFile), /^设备控制 \(1\)-\d{8}-\d{6}\.log$/);
  contexts[1].onData(Buffer.from('before-rename\n'));
  await manager.renameLogLabel(second.id, '自定义标签');
  const renamedFile = manager.view(second.id).logging!;
  assert.match(path.basename(renamedFile), /^自定义标签-\d{8}-\d{6}(?:-\d+)?\.log$/);
  assert.notEqual(renamedFile, secondFile);
  assert.equal((await readdir(directory)).includes(path.basename(secondFile)), false);
  contexts[0].onData(Buffer.from('first-session\n'));
  contexts[1].onData(Buffer.from('second-session\n'));
  await manager.shutdown();
  assert.match(await readFile(firstFile, 'utf8'), /first-session/);
  assert.doesNotMatch(await readFile(firstFile, 'utf8'), /second-session/);
  const renamedContents = await readFile(renamedFile, 'utf8');
  assert.match(renamedContents, /before-rename/);
  assert.match(renamedContents, /second-session/);
  assert.doesNotMatch(renamedContents, /first-session/);
  assert.equal(
    events.some((event) => event.type === 'notice' && event.message.includes('日志写入失败')),
    false,
  );
});
test('断开后重连会创建新日志文件并隔离两次连接的内容', async () => {
  const contexts: TransportContext[] = [];
  const { manager, directory } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, context) => {
        contexts.push(context);
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  await manager.configureLogging({ ...defaults, loggingEnabled: true, logDirectory: directory });
  const session = manager.create(serialProfile({ name: 'Reconnect' }));
  await manager.connect(session.id);
  const firstFile = manager.view(session.id).logging!;
  contexts[0].onData(Buffer.from('FIRST_CONNECTION\n'));
  manager.disconnect(session.id);
  await manager.connect(session.id);
  const secondFile = manager.view(session.id).logging!;
  assert.notEqual(secondFile, firstFile);
  contexts[1].onData(Buffer.from('SECOND_CONNECTION\n'));
  await manager.shutdown();
  const [first, second] = await Promise.all([
    readFile(firstFile, 'utf8'),
    readFile(secondFile, 'utf8'),
  ]);
  assert.match(first, /FIRST_CONNECTION/);
  assert.doesNotMatch(first, /SECOND_CONNECTION/);
  assert.match(second, /SECOND_CONNECTION/);
  assert.doesNotMatch(second, /FIRST_CONNECTION/);
});
test('手动日志在断开重连后也会改写到独立的新文件', async () => {
  const contexts: TransportContext[] = [];
  const { manager, directory } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, context) => {
        contexts.push(context);
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  const session = manager.create(serialProfile({ name: 'Manual reconnect' }));
  await manager.connect(session.id);
  const firstFile = path.join(directory, 'manual-first.log');
  await manager.toggleLog(session.id, async () => firstFile);
  contexts[0].onData(Buffer.from('FIRST_MANUAL\n'));
  manager.disconnect(session.id);
  await manager.connect(session.id);
  const secondFile = manager.view(session.id).logging!;
  assert.notEqual(secondFile, firstFile);
  contexts[1].onData(Buffer.from('SECOND_MANUAL\n'));
  await manager.shutdown();
  const [first, second] = await Promise.all([
    readFile(firstFile, 'utf8'),
    readFile(secondFile, 'utf8'),
  ]);
  assert.match(first, /FIRST_MANUAL/);
  assert.doesNotMatch(first, /SECOND_MANUAL/);
  assert.match(second, /SECOND_MANUAL/);
  assert.doesNotMatch(second, /FIRST_MANUAL/);
});
test('关闭后立即重新开启日志会生成新文件而不触发写入失败', async () => {
  const contexts: TransportContext[] = [];
  const { manager, directory, events } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, context) => {
        contexts.push(context);
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  const enabled = { ...defaults, loggingEnabled: true, logDirectory: directory };
  await manager.configureLogging(enabled);
  const session = manager.create(serialProfile({ name: '快速切换日志' }));
  await manager.connect(session.id);
  const firstFile = manager.view(session.id).logging!;
  contexts[0].onData(Buffer.from('first file\n'));
  await manager.configureLogging({ ...enabled, loggingEnabled: false });
  await manager.configureLogging(enabled);
  const secondFile = manager.view(session.id).logging!;
  assert.notEqual(firstFile, secondFile);
  contexts[0].onData(Buffer.from('second file\n'));
  await manager.shutdown();
  assert.match(await readFile(firstFile, 'utf8'), /first file/);
  assert.match(await readFile(secondFile, 'utf8'), /second file/);
  assert.equal(
    events.some((event) => event.type === 'notice' && event.message.includes('日志写入失败')),
    false,
  );
});
test('主机指纹变化阻止连接，且不弹出首次信任确认', async () => {
  const server = await startSshServer();
  let prompts = 0;
  const { manager, store } = await fixture(
    new TransportRegistry().register(new SshAdapter()),
    async () => {
      prompts++;
      return true;
    },
  );
  try {
    await store.trustHost('127.0.0.1', server.port, 'SHA256:old');
    const s = manager.create(sshProfile({ port: server.port }));
    await manager.connect(s.id, 'test-secret');
    assert.equal(manager.view(s.id).state, 'failed');
    assert.match(manager.view(s.id).error!, /主机指纹已变化/);
    assert.equal(prompts, 0);
  } finally {
    await manager.shutdown();
    await server.close();
  }
});
test('取消连接后迟到的适配器不能重新激活会话', async () => {
  let complete!: () => void;
  let closed = false;
  const registry = new TransportRegistry().register({
    kind: 'ssh',
    open: async () => {
      await new Promise<void>((resolve) => {
        complete = resolve;
      });
      return {
        write: async () => {},
        close: () => {
          closed = true;
        },
        pause() {},
        resume() {},
      };
    },
  });
  const { manager } = await fixture(registry);
  const session = manager.create(sshProfile());
  const pending = manager.connect(session.id, 'secret');
  manager.disconnect(session.id);
  complete();
  await pending;
  assert.equal(manager.view(session.id).state, 'disconnected');
  assert.equal(closed, true);
  await manager.shutdown();
});
test('串口 GB18030 跨字节解码、换行转换、本地回显与终端输出背压', async () => {
  let ctx!: TransportContext;
  const writes: Buffer[] = [];
  let paused = false;
  const registry = new TransportRegistry().register({
    kind: 'serial',
    open: async (_p, context) => {
      ctx = context;
      return {
        write: async (data) => {
          writes.push(data);
        },
        close() {},
        pause() {
          paused = true;
        },
        resume() {
          paused = false;
        },
      };
    },
  });
  const { manager, events } = await fixture(registry);
  const session = manager.create(
    serialProfile({ encoding: 'gb18030', newline: 'CRLF', localEcho: true }),
  );
  await manager.connect(session.id);
  const chinese = iconv.encode('你好', 'gb18030');
  ctx.onData(chinese.subarray(0, 1));
  ctx.onData(chinese.subarray(1));
  assert.equal(
    events
      .filter((e) => e.type === 'data')
      .map((e) => e.type === 'data' && e.data)
      .join(''),
    '你好',
  );
  await manager.write(session.id, '命令\r');
  assert.equal(iconv.decode(writes[0], 'gb18030'), '命令\r\n');
  ctx.onData(Buffer.alloc(300 * 1024, 65));
  assert.equal(paused, false);
  assert.ok(manager.serialStats(session.id)!.pendingChars > 0);
  manager.ack(session.id, 400 * 1024);
  assert.equal(manager.serialStats(session.id)!.pendingChars, 0);
  assert.equal(paused, false);
  ctx.onClose(new Error('设备拔出'));
  assert.equal(manager.view(session.id).state, 'disconnected');
  assert.match(manager.view(session.id).error!, /设备拔出/);
  await manager.shutdown();
});
test('串口历史回填完整发送，随后按下的回车按顺序发送', async () => {
  const writes: string[] = [];
  const { manager } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_, ctx) => ({
        write: async (data) => {
          writes.push(data.toString());
          ctx.onData(Buffer.from('DEVICE LOG\r\n'));
        },
        close() {},
        pause() {},
        resume() {},
      }),
    }),
  );
  const session = manager.create(serialProfile({ newline: 'CRLF' }));
  try {
    await manager.connect(session.id);
    const command = 'debug_wifi_show_connect_status_info中文';
    const replay = manager.write(session.id, '\x1b[C\x7f' + command);
    const enter = manager.write(session.id, '\r');
    await Promise.all([replay, enter]);
    assert.deepEqual(writes, ['\x1b[C\x7f' + command, '\r\n']);
  } finally {
    await manager.shutdown();
  }
});

test('串口输出误入 VT100 绘图字集后日志仍显示普通英文字母', async () => {
  let context!: TransportContext;
  const { manager, events } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, ctx) => {
        context = ctx;
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  const session = manager.create(serialProfile());
  try {
    await manager.connect(session.id);
    context.onData(Buffer.from('[19700101-00:59:01][INFO] \x1b('));
    context.onData(Buffer.from('0gate_mode_monitor\x0e_heartbeat\x0f\r\n'));
    const output = events
      .filter((event) => event.type === 'data' && event.id === session.id)
      .map((event) => (event.type === 'data' ? event.data : ''))
      .join('');
    assert.equal(output, '[19700101-00:59:01][INFO] gate_mode_monitor_heartbeat\r\n');
  } finally {
    await manager.shutdown();
  }
});

test('串口时间戳按行添加，暂停显示时继续记录并在恢复后输出', async () => {
  let ctx!: TransportContext;
  const { manager, events, directory } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_profile, context) => {
        ctx = context;
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  const session = manager.create(serialProfile({ timestamp: 'time' }));
  await manager.connect(session.id);
  const logfile = path.join(directory, 'paused.log');
  await manager.toggleLog(session.id, async () => logfile);
  assert.equal(manager.togglePause(session.id), true);
  ctx.onData(Buffer.from('first\r'));
  ctx.onData(Buffer.from('\nsecond\n'));
  assert.equal(
    events.filter((event) => event.type === 'data' && event.id === session.id).length,
    0,
  );
  await manager.toggleLog(session.id, async () => undefined);
  const logged = await readFile(logfile, 'utf8');
  assert.match(
    logged,
    /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] first\r\n\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] second\n$/,
  );
  assert.equal(manager.togglePause(session.id), false);
  const displayed = events
    .filter((event) => event.type === 'data' && event.id === session.id)
    .map((event) => (event.type === 'data' ? event.data : ''))
    .join('');
  assert.match(
    displayed,
    /^\[\d{2}:\d{2}:\d{2}\.\d{3}\] first\r\n\[\d{2}:\d{2}:\d{2}\.\d{3}\] second\n$/,
  );
  assert.equal(manager.view(session.id).displayPaused, undefined);
  await manager.shutdown();
});
test('串口本地回显可完整退格长输入且不会越过输入起点', async () => {
  const writes: Buffer[] = [];
  const { manager, events } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async () => ({
        write: async (data) => {
          writes.push(data);
        },
        close() {},
        pause() {},
        resume() {},
      }),
    }),
  );
  const session = manager.create(serialProfile({ localEcho: true }));
  await manager.connect(session.id);
  const input = 'abcdefghijklmnopqrstuvwxyz'.repeat(8);
  await manager.write(session.id, input);
  await manager.write(session.id, '\x7f'.repeat(input.length + 10));
  await manager.write(session.id, '\r');
  assert.equal(Buffer.concat(writes).toString(), input + '\x7f'.repeat(input.length + 10) + '\r');
  const echoed = events
    .filter((event) => event.type === 'data' && event.id === session.id)
    .map((event) => (event.type === 'data' ? event.data : ''))
    .join('');
  assert.equal(echoed, input + '\b \b'.repeat(input.length) + '\r');
  await manager.shutdown();
});
test('错误消息剥离凭据，日志失败不改变连接状态', async () => {
  const registry = new TransportRegistry().register({
    kind: 'ssh',
    open: async () => {
      throw new Error('failure: private-secret');
    },
  });
  const { manager } = await fixture(registry);
  const s = manager.create(sshProfile());
  await manager.connect(s.id, 'private-secret');
  assert.ok(!manager.view(s.id).error!.includes('private-secret'));
  await manager.shutdown();
  let ctx!: TransportContext;
  const connected = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_p, c) => {
        ctx = c;
        return { write: async () => {}, close() {}, pause() {}, resume() {} };
      },
    }),
  );
  const serial = connected.manager.create(serialProfile());
  await connected.manager.connect(serial.id);
  await connected.manager.toggleLog(serial.id, async () => connected.directory);
  ctx.onData(Buffer.from('still active'));
  await until(() => connected.events.some((e) => e.type === 'notice'));
  assert.equal(connected.manager.view(serial.id).state, 'connected');
  await connected.manager.shutdown();
});

test('串口界面长时间不确认时限制显示积压，文件仍逐字完整，恢复后继续显示', async () => {
  let ctx!: TransportContext;
  const { manager, events, directory } = await fixture(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_, context) => {
        ctx = context;
        return {
          write: async () => {},
          close() {},
          pause() {
            assert.fail('不应暂停串口');
          },
          resume() {},
        };
      },
    }),
  );
  const { id } = manager.create(serialProfile());
  await manager.connect(id);
  const file = path.join(directory, 'overflow.log');
  await manager.toggleLog(id, async () => file);
  const block = Buffer.alloc(16384, 65);
  for (let i = 0; i < 180; i++) {
    block[0] = 65 + (i % 26);
    ctx.onData(block);
  }
  const stats = manager.serialStats(id)!;
  assert.equal(stats.receivedBytes, 180 * block.length);
  assert.ok(stats.skippedChars > 0 && stats.peakPendingChars <= 2 * 1024 * 1024);
  assert.equal(events.filter((e) => e.type === 'notice').length, 1);
  for (let i = 0; i < 20; i++) manager.ack(id, 256 * 1024);
  assert.equal(manager.serialStats(id)!.pendingChars, 0);
  ctx.onData(Buffer.from('end'));
  assert.ok(events.some((e) => e.type === 'data' && e.data === 'end'));
  await manager.shutdown();
  const expected =
    Array.from(
      { length: 180 },
      (_, i) => String.fromCharCode(65 + (i % 26)) + 'A'.repeat(block.length - 1),
    ).join('') + 'end';
  assert.ok((await readFile(file, 'utf8')).endsWith(expected));
});
