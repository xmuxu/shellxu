import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Utf8RingBuffer } from '../src/main/utf8RingBuffer';

test('循环输出缓存增长、回绕和淘汰后保留准确的 UTF-8 尾部', () => {
  for (const maximum of [31, 127, 16384]) {
    const ring = new Utf8RingBuffer(maximum);
    let expected = Buffer.alloc(0);
    let seed = 123456789;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const words = ['A', '中', '文', '🚀', '\r\n', '0123456789'];
    for (let turn = 0; turn < 1500; turn++) {
      const data = Buffer.from(words[next() % words.length].repeat(1 + (next() % 25)));
      expected = Buffer.concat([expected, data]);
      let begin = Math.max(0, expected.length - maximum);
      while (begin < expected.length && (expected[begin] & 0xc0) === 0x80) begin++;
      expected = Buffer.from(expected.subarray(begin));
      ring.append(data);
      assert.equal(ring.length, expected.length);
      assert.deepEqual(ring.read(0, maximum), expected);
      assert.ok(!ring.read(0, maximum).toString().includes('\ufffd'));
      const offset = next() % (expected.length + 1);
      const limit = 1 + (next() % 17);
      assert.deepEqual(ring.read(offset, limit), expected.subarray(offset, offset + limit));
    }
  }
});

test('缓存最大保留 2 MiB，大块覆盖后旧结果不变，后续输出仍能回绕', () => {
  const ring = new Utf8RingBuffer();
  const data = Buffer.from('中文🚀\r\n'.repeat(300000));
  ring.append(data);
  assert.ok(ring.length <= 2 * 1024 * 1024);
  const result = ring.read(ring.length - 32, 32);
  const original = Buffer.from(result);
  ring.append(Buffer.from('继续输出\r\n'.repeat(1000)));
  assert.deepEqual(result, original);
  assert.ok(ring.read(0, ring.length).toString().endsWith('继续输出\r\n'.repeat(1000)));
  assert.ok(!ring.read(0, ring.length).toString().includes('\ufffd'));
  assert.equal(ring.read(ring.length, 64).length, 0);
});
