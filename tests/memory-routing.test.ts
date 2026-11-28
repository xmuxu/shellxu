import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeSessionEvent } from '../src/shared/sessionEventRouting';
import {
  TransportRegistry,
  type Transport,
  type TransportAdapter,
} from '../src/main/transports/types';
import { serialProfile } from './helpers';
import { defaults } from '../src/shared/model';
import { themeConfigurationKey } from '../src/renderer/themeAppearance';

test('会话日志只跨界发送给所属终端，工作台只收活动标记，旧订阅保持兼容', () => {
  const data = { type: 'data' as const, id: 'one', data: '中文日志\r\n' };
  assert.equal(routeSessionEvent(data, { sessionId: 'two' }), undefined);
  assert.equal(routeSessionEvent(data, { sessionId: 'one' }), data);
  assert.equal(routeSessionEvent(data), data);
  assert.deepEqual(routeSessionEvent(data, { metadataOnly: true }), {
    type: 'data',
    id: 'one',
    data: '',
  });
  assert.equal(data.data, '中文日志\r\n');
  const state = {
    type: 'state' as const,
    session: { id: 'one', state: 'connected' as const, profile: serialProfile() },
  };
  assert.equal(routeSessionEvent(state, { sessionId: 'two' }), undefined);
  assert.equal(routeSessionEvent(state, { metadataOnly: true }), state);
  const notice = { type: 'notice' as const, id: 'two', message: 'error' };
  assert.equal(routeSessionEvent(notice, { sessionId: 'one' }), undefined);
});

test('连接模块首次使用才加载、并发只加载一次，取消后不启动设备', async () => {
  let loads = 0,
    opens = 0;
  let ready!: (adapter: TransportAdapter) => void;
  const module = new Promise<TransportAdapter>((resolve) => {
    ready = resolve;
  });
  const registry = new TransportRegistry().registerLazy('serial', async () => {
    loads++;
    return module;
  });
  assert.equal(loads, 0);
  const a = new AbortController(),
    b = new AbortController();
  const context = (signal: AbortSignal) => ({
    signal,
    cols: 80,
    rows: 24,
    onData() {},
    onClose() {},
    verifyHost: async () => true,
  });
  const first = registry.open(serialProfile(), context(a.signal));
  const second = registry.open(serialProfile(), context(b.signal));
  assert.equal(loads, 1);
  a.abort();
  const transport = {
    write: async () => {},
    close() {},
    pause() {},
    resume() {},
  } satisfies Transport;
  ready({
    kind: 'serial',
    open: async () => {
      opens++;
      return transport;
    },
  });
  await assert.rejects(first, /已取消连接/);
  assert.equal(await second, transport);
  assert.equal(opens, 1);
  await registry.open(serialProfile(), context(b.signal));
  assert.equal(loads, 1);
});

test('模块加载失败允许重试，配置深拷贝或非当前主题修改不触发终端重设', async () => {
  let attempts = 0;
  const registry = new TransportRegistry().registerLazy('serial', async () => {
    if (++attempts === 1) throw new Error('load failure');
    return {
      kind: 'serial',
      open: async () => ({ write: async () => {}, close() {}, pause() {}, resume() {} }),
    };
  });
  const context = {
    signal: new AbortController().signal,
    cols: 80,
    rows: 24,
    onData() {},
    onClose() {},
    verifyHost: async () => true,
  };
  await assert.rejects(registry.open(serialProfile(), context), /load failure/);
  await registry.open(serialProfile(), context);
  assert.equal(attempts, 2);
  const key = themeConfigurationKey(defaults);
  assert.equal(themeConfigurationKey(structuredClone(defaults)), key);
  assert.equal(
    themeConfigurationKey({
      ...defaults,
      themeOverrides: { gray: { terminal: { red: '#ff0000' }, ui: {} } },
    }),
    key,
  );
  assert.notEqual(
    themeConfigurationKey({
      ...defaults,
      themeOverrides: { sublimeClassic: { terminal: { red: '#ff0000' }, ui: {} } },
    }),
    key,
  );
});
