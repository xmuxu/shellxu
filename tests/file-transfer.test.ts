import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import Zmodem from 'zmodem.js';
import { XYModemSender, ZModemSender } from '../src/main/fileTransfer';
import { testDirectory } from './helpers';

const ACK = 0x06,
  NAK = 0x15,
  CRC_REQUEST = 0x43,
  EOT = 0x04;
function crc16(data: Buffer) {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++)
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

test('XMODEM-CRC 分块发送、CRC 校验、重试及进度', async () => {
  const payload = Buffer.from(Array.from({ length: 260 }, (_, i) => i & 0xff));
  const file = path.join(await testDirectory('xmodem-'), 'firmware.bin');
  await writeFile(file, payload);
  const received: Buffer[] = [];
  const progress: Array<{ transferred: number; errors?: number }> = [];
  let sender!: XYModemSender;
  let first = true;
  sender = new XYModemSender(
    'xmodem',
    file,
    async (packet) => {
      if (packet[0] === EOT) {
        sender.consume(Buffer.from([ACK]));
        return;
      }
      const data = packet.subarray(3, 131);
      assert.equal(packet.readUInt16BE(131), crc16(data));
      if (first) {
        first = false;
        sender.consume(Buffer.from([NAK]));
        return;
      }
      received.push(Buffer.from(data));
      sender.consume(Buffer.from([ACK]));
    },
    (value) => progress.push({ transferred: value.transferred, errors: value.errors }),
  );
  const running = sender.run();
  sender.consume(Buffer.from([CRC_REQUEST]));
  await running;
  assert.deepEqual(Buffer.concat(received).subarray(0, payload.length), payload);
  assert.deepEqual(progress, [
    { transferred: 128, errors: 1 },
    { transferred: 256, errors: 1 },
    { transferred: 260, errors: 1 },
  ]);
});

test('YMODEM 发送文件元信息、1K 数据块和结束空块', async () => {
  const payload = Buffer.alloc(1300, 0xa5);
  const file = path.join(await testDirectory('ymodem-'), '固件.bin');
  await writeFile(file, payload);
  let sender!: XYModemSender;
  const packets: Buffer[] = [];
  let eot = false;
  sender = new XYModemSender(
    'ymodem',
    file,
    async (packet) => {
      if (packet[0] === EOT) {
        eot = true;
        sender.consume(Buffer.from([ACK, CRC_REQUEST]));
        return;
      }
      packets.push(Buffer.from(packet));
      sender.consume(Buffer.from(packets.length === 1 ? [ACK, CRC_REQUEST] : [ACK]));
    },
    () => {},
  );
  const running = sender.run();
  sender.consume(Buffer.from([CRC_REQUEST]));
  await running;
  assert.match(packets[0].subarray(3, 131).toString('utf8'), /^固件\.bin\0+1300/);
  assert.equal(packets[1][0], 0x02);
  assert.equal(packets[1].subarray(3, -2).length, 1024);
  assert.equal(packets[1].length, 1029);
  assert.equal(
    packets
      .at(-1)!
      .subarray(3, 131)
      .every((byte) => byte === 0),
    true,
  );
  assert.equal(eot, true);
});

test('ZMODEM 与本地协议接收端完成二进制文件发送', async () => {
  const payload = Buffer.from(Array.from({ length: 20000 }, (_, i) => (i * 31) & 0xff));
  const file = path.join(await testDirectory('zmodem-'), 'image.bin');
  await writeFile(file, payload);
  const Z = Zmodem as any;
  const receiver = new Z.Session.Receive();
  let sender!: ZModemSender;
  const chunks: Buffer[] = [];
  receiver.set_sender((octets: number[]) =>
    queueMicrotask(() => sender.consume(Buffer.from(octets))),
  );
  receiver.on('offer', (offer: any) => {
    offer.accept({ on_input: (octets: number[]) => chunks.push(Buffer.from(octets)) });
  });
  sender = new ZModemSender(
    file,
    async (data) => {
      queueMicrotask(() => receiver.consume([...data]));
    },
    () => {},
  );
  const running = sender.run();
  receiver.start();
  await running;
  assert.deepEqual(Buffer.concat(chunks), payload);
});

test('等待接收端时可以取消发送', async () => {
  const file = path.join(await testDirectory('cancel-transfer-'), 'file.bin');
  await writeFile(file, 'data');
  const sender = new XYModemSender(
    'xmodem',
    file,
    async () => {},
    () => {},
  );
  const running = sender.run();
  sender.cancel();
  await assert.rejects(running, /取消/);
});
