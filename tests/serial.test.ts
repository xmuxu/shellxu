import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialPortMock, type SerialPort } from 'serialport';
import { SerialAdapter } from '../src/main/transports/serial';
import type { TransportContext } from '../src/main/transports/types';
import { serialProfile } from './helpers';
import { until } from './ssh-server';

const context = (patch: Partial<TransportContext> = {}): TransportContext => ({
  signal: new AbortController().signal,
  cols: 100,
  rows: 30,
  onData() {},
  onClose() {},
  verifyHost: async () => false,
  ...patch,
});
test('模拟串口：参数、双向字节收发、Break、占用错误和拔出事件', async () => {
  const name = 'MOCK_COM_' + Date.now();
  SerialPortMock.binding.createPort(name, { echo: true, record: true });
  let mock: SerialPortMock;
  let output = '';
  let closed = false;
  const adapter = new SerialAdapter((options) => {
    mock = new SerialPortMock(options);
    return mock as unknown as SerialPort;
  });
  const transport = await adapter.open(
    serialProfile({ path: name, flowControl: 'hardware' }),
    context({
      onData: (d) => {
        output += d.toString();
      },
      onClose: () => {
        closed = true;
      },
    }),
  );
  try {
    assert.equal(mock!.port!.openOptions.baudRate, 115200);
    assert.equal(mock!.port!.openOptions.rtscts, true);
    await transport.write(Buffer.from('你好\r'));
    await until(() => output.includes('你好\r'));
    assert.equal(mock!.port!.recording.toString(), '你好\r');
    await transport.sendBreak!();
    await assert.rejects(
      new SerialAdapter((options) => new SerialPortMock(options) as unknown as SerialPort).open(
        serialProfile({ path: name }),
        context(),
      ),
    );
    mock!.emit('error', new Error('设备已拔出'));
    assert.equal(closed, true);
  } finally {
    transport.close();
  }
});

test('串口写入等待驱动排空后才报告完成', async () => {
  const name = 'MOCK_DRAIN_' + Date.now();
  SerialPortMock.binding.createPort(name, { echo: true, record: true });
  let mock: SerialPortMock;
  const adapter = new SerialAdapter((options) => {
    mock = new SerialPortMock(options);
    return mock as unknown as SerialPort;
  });
  const transport = await adapter.open(serialProfile({ path: name }), context());
  try {
    const originalDrain = mock!.drain.bind(mock!);
    let releaseDrain: (() => void) | undefined;
    mock!.drain = ((callback: (error?: Error | null) => void) => {
      releaseDrain = () => originalDrain(callback);
    }) as typeof mock.drain;
    let completed = false;
    const write = transport.write(Buffer.from('long_command_with_underscores')).then(() => {
      completed = true;
    });
    await until(() => Boolean(releaseDrain));
    assert.equal(completed, false);
    releaseDrain!();
    await write;
    assert.equal(completed, true);
  } finally {
    transport.close();
  }
});
