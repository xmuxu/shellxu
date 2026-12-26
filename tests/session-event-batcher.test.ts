import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionEventBatcher } from '../src/main/sessionEventBatcher';
import type { SessionEvent } from '../src/shared/model';
import { serialProfile } from './helpers';

test('高频输出按会话合并，跨块中文及 ANSI 完整保留，状态不能超越输出', () => {
  const events: SessionEvent[] = [];
  const batcher = new SessionEventBatcher((e) => events.push(e));
  const original = '\x1b[31m中文\r\n\ud83d\ude80\x1b[0m';
  for (const chunk of original.split('')) {
    batcher.push({ type: 'data', id: 'a', data: chunk });
    batcher.push({ type: 'data', id: 'b', data: chunk });
  }
  assert.equal(events.length, 0);
  batcher.push({
    type: 'state',
    session: { id: 'a', state: 'disconnected', profile: serialProfile() },
  });
  assert.deepEqual(events.slice(0, 2), [
    { type: 'data', id: 'a', data: original },
    { type: 'data', id: 'b', data: original },
  ]);
  assert.equal(events.at(-1)?.type, 'state');
  batcher.dispose();
});

test('达到缓冲上限立即发送，长输出不复制入队，ACK 总长度与原始数据一致', () => {
  const events: SessionEvent[] = [];
  const batcher = new SessionEventBatcher((e) => events.push(e), 8, 8);
  const chunks = ['abc', 'def', 'ghi', '0123456789', '尾部'];
  for (const data of chunks) batcher.push({ type: 'data', id: 'a', data });
  batcher.flush();
  const data = events.filter((e) => e.type === 'data');
  assert.equal(data.map((e) => e.data).join(''), chunks.join(''));
  assert.equal(
    data.reduce((n, e) => n + e.data.length, 0),
    chunks.join('').length,
  );
  assert.equal(data.length, 4);
  batcher.dispose();
});

test('大块数据直接发送，零碎输出大量合并且没有丢字或跨会话串流', () => {
  const events: SessionEvent[] = [];
  const batcher = new SessionEventBatcher((e) => events.push(e));
  const large = { type: 'data' as const, id: 'large', data: 'x'.repeat(8192) };
  batcher.push(large);
  assert.equal(events[0], large);
  for (let i = 0; i < 1000; i++)
    for (let id = 0; id < 5; id++)
      batcher.push({ type: 'data', id: String(id), data: `${id}:${i}\r\n` });
  batcher.flush();
  assert.equal(events.length, 6);
  for (let id = 0; id < 5; id++) {
    const event = events[id + 1];
    assert.equal(event.type, 'data');
    if (event.type === 'data')
      assert.equal(event.data, Array.from({ length: 1000 }, (_, i) => `${id}:${i}\r\n`).join(''));
  }
  batcher.dispose();
});

test('低速数据定时发送，释放后没有延迟输出或遗留定时器', async () => {
  const events: SessionEvent[] = [];
  const batcher = new SessionEventBatcher((e) => events.push(e), 2);
  batcher.push({ type: 'data', id: 'a', data: '命令回显' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(events.length, 1);
  batcher.push({ type: 'data', id: 'a', data: '待关闭' });
  batcher.dispose();
  batcher.push({ type: 'data', id: 'a', data: '已关闭' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(events.length, 1);
});

test('前后台切换只调整下一批的显示等待时间，保留顺序和状态屏障', () => {
  const events: SessionEvent[] = [];
  const delays: number[] = [];
  let delay = 50;
  const batcher = new SessionEventBatcher(
    (e) => events.push(e),
    () => {
      delays.push(delay);
      return delay;
    },
  );
  batcher.push({ type: 'data', id: 'a', data: '中' });
  delay = 8;
  batcher.push({ type: 'data', id: 'a', data: '文' });
  batcher.push({ type: 'notice', id: 'a', message: '提示' });
  batcher.push({ type: 'data', id: 'a', data: '下一条' });
  batcher.flush();
  assert.deepEqual(delays, [50, 8]);
  assert.deepEqual(events, [
    { type: 'data', id: 'a', data: '中文' },
    { type: 'notice', id: 'a', message: '提示' },
    { type: 'data', id: 'a', data: '下一条' },
  ]);
  batcher.dispose();
});
