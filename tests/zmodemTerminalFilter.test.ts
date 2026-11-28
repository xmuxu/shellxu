import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ZmodemTerminalFilter } from '../src/main/zmodemTerminalFilter';

test('ZMODEM 显示过滤兼容 lrzsz 高位换行和任意分块，保留提示符及中文', () => {
  const source = Buffer.concat([
    Buffer.from([0x8a]),
    Buffer.from('rz waiting to receive.**\x18B0100000023be50\r'),
    Buffer.from([0x8a, 0x11]),
    Buffer.from('完成：😊 remote$ **\x18B00000000000000\r\n'),
  ]);
  for (let split = 0; split <= source.length; split++) {
    const filter = new ZmodemTerminalFilter();
    assert.equal(
      Buffer.concat([
        filter.push(source.subarray(0, split)),
        filter.push(source.subarray(split)),
      ]).toString(),
      'rz waiting to receive.完成：😊 remote$ ',
    );
  }
  const filter = new ZmodemTerminalFilter();
  assert.equal(
    Buffer.concat([...source].map((byte) => filter.push(Buffer.from([byte])))).toString(),
    'rz waiting to receive.完成：😊 remote$ ',
  );
});

test('普通星号、数字和 UTF-8 的 8a/8d 连续字节不得被删除', () => {
  const text = 'normal * file ** text B00000000000000\r\n上苍';
  const filter = new ZmodemTerminalFilter();
  assert.equal(filter.push(Buffer.from(text)).toString(), text);
});

test('sz 的 rz 接收端唤醒前导与握手一起过滤，普通 rz 命令保留', () => {
  const source = Buffer.from('remote$ sz file\r\nrz\r**\x18B00000000000000\r\nremote$ ');
  for (let split = 0; split <= source.length; split++) {
    const filter = new ZmodemTerminalFilter();
    assert.equal(
      Buffer.concat([
        filter.push(source.subarray(0, split)),
        filter.push(source.subarray(split)),
        filter.flush(),
      ]).toString(),
      'remote$ sz file\r\nremote$ ',
    );
  }
  const filter = new ZmodemTerminalFilter();
  assert.equal(
    Buffer.concat([filter.push(Buffer.from('rz\r\n')), filter.flush()]).toString(),
    'rz\r\n',
  );
});
