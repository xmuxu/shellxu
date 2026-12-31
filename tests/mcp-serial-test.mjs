// Run against an isolated ShellXu instance with logging on and a ready Linux prompt.
// Explicit opt-in: sends a harmless printf, Enter and reconnects the selected serial port.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [exe, directory, port, baud, optIn] = process.argv.slice(2);
assert(
  exe && directory && port && baud && optIn === '--test-serial',
  'Expected exe, data directory, COM port, baud rate and --test-serial',
);
const clients = new Set();
const passed = new Set();
async function connect(name) {
  const client = new Client({ name, version: '1.0.0' });
  clients.add(client);
  await client.connect(
    new StdioClientTransport({
      command: path.resolve(exe),
      args: ['--agent-mcp', '--agent-data-dir', path.resolve(directory)],
    }),
  );
  const call = async (method, args = {}, error) => {
    assert.notEqual(method, 'reboot_into_uboot');
    const result = await client.callTool({ name: method, arguments: args });
    const text = result.content[0].text;
    if (error) {
      assert(result.isError && text.includes(error), method + ': expected ' + error);
      return;
    }
    if (result.isError) throw new Error(method + ': ' + text);
    passed.add(method);
    return JSON.parse(text);
  };
  return { client, call };
}
try {
  const { client, call } = await connect('serial-regression');
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 12);
  const find = async () => {
    const sessions = (await call('list_sessions')).filter(
      (s) => s.type === 'serial' && s.address === port,
    );
    assert.equal(sessions.length, 1);
    return sessions[0];
  };
  const session = await find();
  assert(!session.control && !session.busy);
  const id = { sessionId: session.sessionId };
  const state = await call('get_serial_status', id);
  assert.equal(state.port, port);
  assert.equal(state.sessionId, id.sessionId);
  assert.equal(state.state, 'connected');
  assert.equal(state.baudRate, Number(baud));
  for (const key of [
    'encoding',
    'dataBits',
    'stopBits',
    'flowControl',
    'parity',
    'newline',
    'backspace',
    'localEcho',
    'lastReceivedAt',
  ])
    assert(key in state);
  const acquire = async () => ({ ...id, leaseId: (await call('acquire_session', id)).leaseId });
  await call('acquire_session', { ...id, ttlSeconds: 301 }, 'ttlSeconds');
  const auth = await acquire();
  await call('send_key', { ...auth, key: 'F12' }, 'key');
  await call('mark_debug_log', { ...auth, text: '   ' }, 'text');
  await call('read_output', { ...id, maxBytes: 65537 }, 'maxBytes');
  const owned = await find();
  assert.equal(owned.busy, false);
  assert.equal(owned.control.clientName, 'serial-regression');
  const second = await connect('competing-client');
  await second.call('acquire_session', id, 'SESSION_OWNED');
  await second.call('renew_session', auth, 'LEASE_REVOKED');
  const renewal = await call('renew_session', { ...auth, ttlSeconds: 30 });
  assert(renewal.expiresAt > Date.now());
  const mark = await call('mark_debug_log', { ...auth, text: '  MCP串口回归  ' });
  assert(
    mark.logged && mark.sessionId === id.sessionId && Date.parse(mark.at) && mark.outputCursor,
  );
  const tag = randomUUID().slice(0, 8);
  const sent = await call('send_command', {
    ...auth,
    text: "printf 'MCP_%s_中文_END\\n' " + tag,
    appendEnter: false,
  });
  assert(sent.sent && sent.outputCursor && sent.message && sent.sessionId === id.sessionId);
  const enter = await call('send_key', { ...auth, key: 'Enter' });
  assert(enter.sent && enter.outputCursor && enter.sessionId === id.sessionId);
  const matched = await call('wait_for_output', {
    ...auth,
    cursor: sent.outputCursor,
    text: 'MCP_' + tag + '_中文',
    timeoutMs: 4000,
  });
  assert(matched.matched && !matched.timedOut && !matched.outputGap && !matched.truncated);
  const tail = await call('read_output', { ...id, cursor: matched.nextCursor, waitMs: 1500 });
  assert(tail.text.startsWith('_END') && !tail.truncated);
  assert((await call('get_serial_status', id)).lastReceivedAt > 0);
  const timeout = await call('wait_for_output', { ...id, text: randomUUID(), timeoutMs: 100 });
  assert(timeout.timedOut && !timeout.matched);
  assert((await call('release_session', auth)).released);
  await call('renew_session', auth, 'LEASE_REVOKED');
  await second.call('acquire_session', id);
  await second.client.close();
  clients.delete(second.client);
  await sleep(500);
  const short = await call('acquire_session', { ...id, ttlSeconds: 1 });
  await sleep(1150);
  await call('renew_session', { ...id, leaseId: short.leaseId }, 'LEASE_REVOKED');
  const prior = await acquire();
  const reconnected = await call('reconnect_serial', prior);
  assert.equal(reconnected.state, 'connected');
  assert.equal(reconnected.sessionId, id.sessionId);
  assert.equal(reconnected.port, port);
  assert.equal(reconnected.baudRate, Number(baud));
  await call('renew_session', prior, 'LEASE_REVOKED');
  await call('read_output', { ...id, cursor: tail.nextCursor }, 'OUTPUT_RESET');
  const again = await acquire();
  const result = await call('send_command', { ...again, text: "printf 'OK_%s\\n' " + tag });
  assert(
    (
      await call('wait_for_output', {
        ...again,
        cursor: result.outputCursor,
        text: 'OK_' + tag,
        timeoutMs: 4000,
      })
    ).matched,
  );
  await call('release_session', again);
  assert.equal(passed.size, 11);
  console.log(port, baud, 'PASS', Array.from(passed).join(', '));
} finally {
  for (const c of clients) await c.close();
}
