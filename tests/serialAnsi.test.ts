import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSerialAnsi } from '../src/main/serialAnsi';

test('串口终端去除固件常驻的反显色，保留普通 ANSI 颜色', () => {
  const value = normalizeSerialAnsi('\x1b[31;7mERROR\x1b[0m normal \x1b[?5hscreen\x1b[?5l');
  assert.equal(value.text, '\x1b[31mERROR\x1b[0m normal screen');
  assert.equal(value.remainder, '');
});

test('串口反显控制序列跨数据块时仍能正确清理', () => {
  const first = normalizeSerialAnsi('warning \x1b[7');
  assert.equal(first.text, 'warning ');
  assert.equal(first.remainder, '\x1b[7');
  const second = normalizeSerialAnsi('mhighlight', first.remainder);
  assert.equal(second.text, '\x1b[0mhighlight');
  assert.equal(second.remainder, '');
});

test('大块连续串口日志保留中文、空行、非 CSI 控制符和颜色序列', () => {
  const text = '正常中文🚀 English\r\n\r\n\x1b]title\x07'.repeat(10000);
  assert.deepEqual(normalizeSerialAnsi(text), { text, remainder: '' });
  const mixed = text + '\x1b[31mERROR\x1b[0m' + text + '\x1b[7m结束';
  assert.equal(
    normalizeSerialAnsi(mixed).text,
    text + '\x1b[31mERROR\x1b[0m' + text + '\x1b[0m结束',
  );
});

test('串口误入 DEC 绘图字符集时保持日志字母原样，跨数据块也能恢复', () => {
  const first = normalizeSerialAnsi('prefix\x1b(');
  assert.deepEqual(first, { text: 'prefix', remainder: '\x1b(' });
  const second = normalizeSerialAnsi('0gate_mode_monitor\x0e_heartbeat\x0f\r\n', first.remainder);
  assert.deepEqual(second, {
    text: 'gate_mode_monitor_heartbeat\r\n',
    remainder: '',
  });
  const third = normalizeSerialAnsi('\x1b)0session_status\x1b[31mERROR\x1b[0m');
  assert.equal(third.text, 'session_status\x1b[31mERROR\x1b[0m');
});
