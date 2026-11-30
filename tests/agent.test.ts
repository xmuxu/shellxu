import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, access } from 'node:fs/promises';
import { AgentController } from '../src/main/agentController';
import { AutomationScriptRunner } from '../src/main/automation';
import net from 'node:net';
import { AgentServer } from '../src/main/agentServer';
import { AgentPipeClient, createAgentConnector } from '../src/main/agentClient';
import { SessionManager } from '../src/main/sessions';
import { ConfigStore } from '../src/main/store';
import { TransportRegistry, type TransportContext } from '../src/main/transports/types';
import { serialProfile, testDirectory, localProfile, sshProfile } from './helpers';
import { defaults } from '../src/shared/model';
import { until } from './ssh-server';

async function fixture(
  closeSerial?: () => Promise<void>,
  onWrite?: (index: number, text: string, context: TransportContext) => void,
) {
  const directory = await testDirectory('agent-');
  const store = new ConfigStore(directory);
  await store.load();
  const contexts: TransportContext[] = [];
  const writes: Array<{ index: number; text: string }> = [];
  const registry = new TransportRegistry();
  for (const kind of ['ssh', 'serial', 'local'] as const)
    registry.register({
      kind,
      open: async (_, context) => {
        const index = contexts.push(context) - 1;
        return {
          write: async (data) => {
            const text = data.toString();
            writes.push({ index, text });
            onWrite?.(index, text, context);
          },
          close: kind === 'serial' && closeSerial ? closeSerial : () => {},
          pause() {},
          resume() {},
        };
      },
    });
  const sessions = new SessionManager(
    registry,
    store,
    { get: async () => undefined, set: async () => {}, delete: async () => {} },
    () => {},
    async () => true,
  );
  const views = [
    sessions.create(serialProfile({ name: 'same', newline: 'CRLF', localEcho: Boolean(onWrite) })),
    sessions.create(sshProfile({ name: 'same' })),
    sessions.create(localProfile({ name: 'same' })),
  ];
  for (const view of views) await sessions.connect(view.id, 'secret');
  return { directory, sessions, contexts, writes, views };
}

test('U-Boot 操作从新输出匹配，立即重复发键，停发后仅回车一次并确认', async () => {
  let keys = 0;
  const f = await fixture(undefined, (index, text, context) => {
    if (index !== 0) return;
    if (text === 'u' && ++keys === 2) {
      context.onData(Buffer.from('\x1b[32mSTOP-'));
      context.onData(Buffer.from('KEY\x1b[0m\r\n'));
    }
    if (text === '\r\n') context.onData(Buffer.from('board-uboot=>'));
  });
  const c = new AgentController(f.sessions, () => false);
  c.enable();
  try {
    const client = c.addClient('boot test');
    const sessionId = f.views[0].id;
    f.contexts[0].onData(Buffer.from('OLD STOP-KEY board-uboot=>\r\n'));
    const lease: any = await c.dispatch(client, 'acquire_session', { sessionId });
    const result: any = await c.dispatch(client, 'reboot_into_uboot', {
      sessionId,
      leaseId: lease.leaseId,
      key: 'u',
      stopText: 'STOP-KEY',
      successText: 'board-uboot=>',
      intervalMs: 10,
      repeatTimeoutMs: 400,
    });
    assert.equal(result.status, 'entered_uboot');
    assert.equal(result.keyWrites, 2);
    assert.equal(result.enterSent, true);
    assert.deepEqual(
      f.writes.map(({ text }) => text),
      ['reboot\r\n', 'u', 'u', '\r\n'],
    );
    assert.match(result.text, /STOP-KEY/);
    assert.doesNotMatch(result.text, /OLD/);
    const timeout: any = await c.dispatch(client, 'reboot_into_uboot', {
      sessionId,
      leaseId: lease.leaseId,
      key: 'b',
      stopText: 'b',
      repeatTimeoutMs: 100,
    });
    // Local echo is visible in the terminal, but it cannot satisfy the stop marker.
    assert.equal(timeout.status, 'stop_timeout');
    assert.equal(timeout.enterSent, false);
    const prior = f.writes.length;
    const running = c.dispatch(client, 'reboot_into_uboot', {
      sessionId,
      leaseId: lease.leaseId,
      key: 'b',
      stopText: 'never arrives',
      intervalMs: 100,
      repeatTimeoutMs: 1000,
    });
    await until(() => f.writes.length >= prior + 2);
    c.takeover(sessionId);
    const last = f.writes.length;
    const cancelled: any = await running;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.enterSent, false);
    assert.equal(f.writes.length, last);
  } finally {
    c.dispose();
    await f.sessions.shutdown();
  }
});

test('智能体串口调试：跨块等待、日志标记、状态及原会话重连', async () => {
  let releaseClose!: () => void;
  const closing = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  const f = await fixture(() => closing);
  const { directory, sessions, views, contexts } = f;
  const id = views[0].id;
  let busy = false;
  const c = new AgentController(sessions, () => busy);
  c.enable();
  try {
    const client = c.addClient('调试测试');
    const call = (method: Parameters<typeof c.dispatch>[1], params: object) =>
      c.dispatch(client, method, { sessionId: id, ...params }) as Promise<any>;
    assert.equal((await call('get_serial_status', {})).lastReceivedAt, null);
    const emit = (text: string) => contexts[0].onData(Buffer.from(text));
    emit('目标\r\n'); // Older output is outside the default wait window.
    const wait = call('wait_for_output', { text: '目标', timeoutMs: 1000 });
    emit('设备输出：目');
    await new Promise<void>((resolve) => setImmediate(resolve));
    emit('标\r\n后续');
    const matched = await wait;
    assert.equal(matched.matched, true);
    assert.equal(matched.text, '设备输出：目标');
    assert.equal((await call('read_output', { cursor: matched.nextCursor })).text, '\r\n后续');
    assert.equal((await call('wait_for_output', { text: '目标', timeoutMs: 10 })).timedOut, true);
    assert.equal(typeof (await call('get_serial_status', {})).lastReceivedAt, 'number');
    assert.equal((await call('get_serial_status', {})).newline, 'CRLF');
    const { leaseId } = await call('acquire_session', {});
    assert.equal((await call('mark_debug_log', { leaseId, text: '日志未开启' })).logged, false);
    await sessions.configureLogging({ ...defaults, loggingEnabled: true, logDirectory: directory });
    const file = sessions.view(id).logging!;
    assert.equal((await call('mark_debug_log', { leaseId, text: '开始测量' })).logged, true);
    const sent = await call('send_command', { leaseId, text: 'help' });
    assert.equal((await call('read_output', { cursor: sent.outputCursor })).text, '');
    busy = true;
    await assert.rejects(call('reconnect_serial', { leaseId }), /SESSION_BUSY/);
    busy = false;
    const waiting = call('wait_for_output', { text: '永不到达' });
    const rejected = assert.rejects(waiting, /OUTPUT_RESET/);
    const reconnecting = call('reconnect_serial', { leaseId });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sessions.view(id).state, 'connecting');
    assert.equal(contexts.length, 3);
    releaseClose();
    const reconnected = await reconnecting;
    assert.equal(contexts.length, 4);
    assert.equal(reconnected.sessionId, id);
    assert.equal(reconnected.state, 'connected');
    assert.equal(reconnected.lastReceivedAt, null);
    await rejected;
    await assert.rejects(call('send_key', { leaseId, key: 'Enter' }), /LEASE_REVOKED/);
    const log = await readFile(file, 'utf8');
    assert.match(log, /调试测试.*开始测量/);
    assert.match(log, /调试测试.*发送命令.*help/);
  } finally {
    releaseClose();
    c.dispose();
    await sessions.shutdown();
  }
});

test('独占、精确ID、串口换行、中文、按键、人工/自动化输入阻断及接管撤销排队请求', async () => {
  const f = await fixture();
  let busy = false;
  const c = new AgentController(f.sessions, () => busy);
  c.enable();
  try {
    const a = c.addClient('A'),
      b = c.addClient('B');
    const id = f.views[0].id;
    const list: any = await c.dispatch(a, 'list_sessions', {});
    assert.equal(list.length, 3);
    const future = f.sessions.create(serialProfile({ name: 'new after enable' }));
    await f.sessions.connect(future.id);
    assert.equal(((await c.dispatch(a, 'list_sessions', {})) as unknown[]).length, 4);
    assert.equal(new Set(list.map((item: any) => item.sessionId)).size, 3);
    assert.ok(!JSON.stringify(list).includes('secret'));
    const lease: any = await c.dispatch(a, 'acquire_session', { sessionId: id });
    await assert.rejects(c.dispatch(b, 'acquire_session', { sessionId: id }), /SESSION_OWNED/);
    await c.dispatch(b, 'acquire_session', { sessionId: f.views[1].id });
    await assert.rejects(f.sessions.write(id, 'manual'), /SESSION_OWNED/);
    assert.throws(() => f.sessions.assertInputAllowed(id), /SESSION_OWNED/);
    await assert.rejects(f.sessions.sendBreak(id), /SESSION_OWNED/);
    await assert.rejects(f.sessions.sendFile(id, 'missing', 'ymodem'), /SESSION_OWNED/);
    await c.dispatch(a, 'send_command', { sessionId: id, leaseId: lease.leaseId, text: '中文' });
    await c.dispatch(a, 'send_key', { sessionId: id, leaseId: lease.leaseId, key: 'Ctrl+C' });
    assert.deepEqual(f.writes, [
      { index: 0, text: '中文\r\n' },
      { index: 0, text: '\x03' },
    ]);
    const queued = c.dispatch(a, 'send_command', {
      sessionId: id,
      leaseId: lease.leaseId,
      text: 'do not send',
    });
    c.takeover(id);
    await assert.rejects(queued, /LEASE_REVOKED/);
    await f.sessions.write(id, 'human');
    busy = true;
    await assert.rejects(c.dispatch(a, 'acquire_session', { sessionId: id }), /SESSION_BUSY/);
    busy = false;
    f.contexts[0].onTransfer?.({
      protocol: 'ymodem',
      file: 'test',
      transferred: 0,
      total: 10,
      direction: 'upload',
    } as any);
    await assert.rejects(c.dispatch(a, 'acquire_session', { sessionId: id }), /SESSION_BUSY/);
    await assert.rejects(f.sessions.writeStrict(randomUUID(), 'input', 'bad'), /会话不存在/);
  } finally {
    c.dispose();
    await f.sessions.shutdown();
  }
});

test('过期、客户端退出、断线重连、关闭服务使旧凭证无效', async () => {
  const f = await fixture();
  const c = new AgentController(f.sessions, () => false);
  c.enable();
  try {
    const a = c.addClient('A'),
      id = f.views[0].id;
    const first: any = await c.dispatch(a, 'acquire_session', { sessionId: id, ttlSeconds: 1 });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await assert.rejects(
      c.dispatch(a, 'send_key', { sessionId: id, leaseId: first.leaseId, key: 'Enter' }),
      /LEASE_REVOKED/,
    );
    const second: any = await c.dispatch(a, 'acquire_session', { sessionId: id });
    f.sessions.disconnect(id);
    await f.sessions.connect(id);
    await assert.rejects(
      c.dispatch(a, 'send_key', { sessionId: id, leaseId: second.leaseId, key: 'Enter' }),
      /LEASE_REVOKED/,
    );
    const third: any = await c.dispatch(a, 'acquire_session', { sessionId: id });
    c.removeClient(a);
    assert.equal(f.sessions.view(id).agentControl, undefined);
    const b = c.addClient('B');
    await assert.rejects(
      c.dispatch(b, 'send_key', { sessionId: id, leaseId: third.leaseId, key: 'Enter' }),
      /LEASE_REVOKED/,
    );
    c.disable();
    await assert.rejects(c.dispatch(b, 'read_output', { sessionId: id }), /CONTROL_DISABLED/);
  } finally {
    c.dispose();
    await f.sessions.shutdown();
  }
});

test('输出按请求范围读取，跨缓存块和多字节边界时游标连续且不漏字', async () => {
  const f = await fixture();
  const c = new AgentController(f.sessions, () => false);
  c.enable();
  try {
    const client = c.addClient('reader');
    const sessionId = f.views[0].id;
    const initial: any = await c.dispatch(client, 'read_output', { sessionId });
    const text = '中文🚀 A\t\r\n'.repeat(40);
    const bytes = Buffer.from(text);
    for (let i = 0; i < bytes.length; i += 7) f.contexts[0].onData(bytes.subarray(i, i + 7));
    for (const maxBytes of [4, 7, 13, 1024, 65536]) {
      let cursor = initial.nextCursor,
        result = '';
      for (let read = 0; read <= bytes.length; read++) {
        const next: any = await c.dispatch(client, 'read_output', { sessionId, cursor, maxBytes });
        assert.ok(Buffer.byteLength(next.text) <= maxBytes);
        assert.ok(!next.text.includes('\ufffd'));
        result += next.text;
        if (!next.hasMore) break;
        assert.notEqual(next.nextCursor, cursor);
        cursor = next.nextCursor;
      }
      assert.equal(result, text);
    }
  } finally {
    c.dispose();
    await f.sessions.shutdown();
  }
});

test('独立输出、ANSI剥离、UTF8字节游标、2MiB淘汰、64KiB上限、等待与重连', async () => {
  const f = await fixture();
  const c = new AgentController(f.sessions, () => false);
  c.enable();
  try {
    const a = c.addClient('A'),
      id = f.views[0].id;
    f.sessions.togglePause(id);
    const initial: any = await c.dispatch(a, 'read_output', { sessionId: id });
    const waiting = c.dispatch(a, 'read_output', {
      sessionId: id,
      cursor: initial.nextCursor,
      waitMs: 1000,
    });
    f.contexts[0].onData(Buffer.from('\x1b[31m你好\x1b[0m\r\n'));
    const output: any = await waiting;
    assert.equal(output.text, '你好\r\n');
    f.contexts[0].onData(Buffer.from('中'.repeat(800000)));
    const read: any = await c.dispatch(a, 'read_output', {
      sessionId: id,
      cursor: output.nextCursor,
    });
    assert.equal(read.truncated, true);
    assert.ok(Buffer.byteLength(read.text) <= 65536);
    assert.ok(!read.text.includes('\ufffd'));
    assert.equal(read.hasMore, true);
    const latest: any = await c.dispatch(a, 'read_output', { sessionId: id });
    const pending = c.dispatch(a, 'read_output', {
      sessionId: id,
      cursor: latest.nextCursor,
      waitMs: 1000,
    });
    f.sessions.disconnect(id);
    await f.sessions.connect(id);
    await assert.rejects(pending, /OUTPUT_RESET|SESSION_DISCONNECTED/);
    await assert.rejects(
      c.dispatch(a, 'read_output', { sessionId: id, cursor: latest.nextCursor }),
      /OUTPUT_RESET/,
    );
  } finally {
    c.dispose();
    await f.sessions.shutdown();
  }
});

test('真实命名管道、认证、持续CLI连接、客户端关闭撤销与发现文件清理', async () => {
  const f = await fixture();
  const server = new AgentServer(
    f.directory,
    f.sessions,
    () => false,
    process.execPath,
    [],
    () => {},
  );
  const client = new AgentPipeClient();
  try {
    assert.equal(server.status().enabled, false);
    await server.setEnabled(true);
    const discovery = JSON.parse(await readFile(server.discovery, 'utf8'));
    assert.equal(discovery.token.length, 64);
    assert.ok(!JSON.stringify(server.status()).includes(discovery.token));
    const denied = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection(discovery.address);
      let text = '';
      socket.on('error', reject);
      socket.on('data', (bytes) => {
        text += bytes.toString();
      });
      socket.on('end', () => resolve(text));
      socket.on('connect', () =>
        socket.write(
          JSON.stringify({ id: 1, method: 'hello', token: 'wrong', clientName: 'intruder' }) + '\n',
        ),
      );
    });
    assert.match(denied, /UNAUTHORIZED/);
    assert.equal(server.status().clients.length, 0);
    await client.connect(f.directory, 'test client');
    const list = await client.request('list_sessions');
    const id = list[0].sessionId;
    const lease = await client.request('acquire_session', { sessionId: id });
    await client.request('send_command', { sessionId: id, leaseId: lease.leaseId, text: 'pipe' });
    assert.equal(f.writes[0].text, 'pipe\r\n');
    await assert.rejects(client.request('launch_process', {}), /UNKNOWN_METHOD/);
    client.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(server.status().leases.length, 0);
    await server.setEnabled(false);
    await assert.rejects(access(server.discovery));
  } finally {
    client.close();
    await server.setEnabled(false);
    server.controller.dispose();
    await f.sessions.shutdown();
  }
});

test('MCP首次读取发现文件失败后可重试，控制服务重启后可重新连接', async () => {
  const f = await fixture();
  const server = new AgentServer(
    f.directory,
    f.sessions,
    () => false,
    process.execPath,
    [],
    () => {},
  );
  const client = new AgentPipeClient();
  const connect = createAgentConnector(client, f.directory);
  try {
    await assert.rejects(connect('late MCP client'), /尚未启用或正在重启/);
    await server.setEnabled(true);
    await connect('late MCP client');
    assert.equal((await client.request('list_sessions')).length, 3);

    await server.setEnabled(false);
    for (let attempt = 0; attempt < 50 && client.isConnected; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(client.isConnected, false);
    await server.setEnabled(true);
    await connect('late MCP client');
    assert.equal((await client.request('list_sessions')).length, 3);
  } finally {
    client.close();
    await server.setEnabled(false);
    server.controller.dispose();
    await f.sessions.shutdown();
  }
});

test('真实脚本运行器与智能体双向互斥；释放后恢复人工输入', async () => {
  const f = await fixture();
  const runner = new AutomationScriptRunner(f.directory, f.sessions, () => {});
  const c = new AgentController(f.sessions, (id) => runner.isBusy(id));
  c.enable();
  try {
    const a = c.addClient('A'),
      id = f.views[0].id;
    await runner.scriptStore.save('agent-conflict', 'Start-Sleep -Seconds 20');
    const lease: any = await c.dispatch(a, 'acquire_session', { sessionId: id });
    await assert.rejects(runner.start('agent-conflict', 'powershell', id, 0), /SESSION_OWNED/);
    await c.dispatch(a, 'renew_session', {
      sessionId: id,
      leaseId: lease.leaseId,
      ttlSeconds: 300,
    });
    await assert.rejects(
      c.dispatch(a, 'renew_session', { sessionId: id, leaseId: lease.leaseId, ttlSeconds: 301 }),
    );
    await c.dispatch(a, 'release_session', { sessionId: id, leaseId: lease.leaseId });
    const starting = runner.start('agent-conflict', 'powershell', id, 0);
    await assert.rejects(c.dispatch(a, 'acquire_session', { sessionId: id }), /SESSION_BUSY/);
    await starting;
    await assert.rejects(c.dispatch(a, 'acquire_session', { sessionId: id }), /SESSION_BUSY/);
    await runner.stopAll();
    await f.sessions.write(id, 'manual');
    assert.equal(f.writes.at(-1)?.text, 'manual');
  } finally {
    await runner.stopAll();
    c.dispose();
    await f.sessions.shutdown();
  }
});
