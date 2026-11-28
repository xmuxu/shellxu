import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import { Server, utils } from 'ssh2';
import Zmodem from 'zmodem.js';
import { SshAdapter } from '../src/main/transports/ssh';
import type { TransportContext } from '../src/main/transports/types';
import type { SessionView } from '../src/shared/model';
import { testDirectory, sshProfile } from './helpers';
import { until } from './ssh-server';

const Z = Zmodem as any;

async function startTransferServer(
  mode: 'rz' | 'sz',
  payload: Buffer,
  options: {
    promptBeforeZmodemEnd?: boolean;
    remoteFileExists?: boolean;
    files?: Array<{ name: string; data: Buffer }>;
  } = {},
) {
  const keys = utils.generateKeyPairSync('ed25519');
  const received: Buffer[] = [];
  const uploaded: Array<{ name: string; chunks: Buffer[]; remaining: number }> = [];
  const server = new Server({ hostKeys: [keys.private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) =>
      ctx.username === 'test' && ctx.method === 'password' && ctx.password === 'test-secret'
        ? ctx.accept()
        : ctx.reject(),
    );
    client.on('ready', () =>
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (allow) => allow());
        session.on('exec', (allow) => {
          const stream = allow();
          stream.end(options.remoteFileExists ? 'SHELLXU_EXISTS\n' : 'SHELLXU_MISSING\n');
        });
        session.on('shell', (allow) => {
          const stream = allow();
          stream.on('error', () => {});
          let started = false;
          let receiver: any;
          let remoteSentry: any;
          if (mode === 'rz') {
            receiver = new Z.Session.Receive();
            receiver.set_sender((octets: number[]) => stream.write(Buffer.from(octets)));
            receiver.on('offer', (offer: any) => {
              const details = offer.get_details();
              const entry = {
                name: details.name,
                chunks: [] as Buffer[],
                remaining: details.files_remaining,
              };
              uploaded.push(entry);
              offer.accept({
                on_input: (octets: number[]) => {
                  const chunk = Buffer.from(octets);
                  received.push(chunk);
                  entry.chunks.push(chunk);
                },
              });
            });
          } else {
            remoteSentry = new Z.Sentry({
              to_terminal() {},
              sender: (octets: number[]) => {
                const bytes = Buffer.from(octets);
                if (options.promptBeforeZmodemEnd && bytes.equals(Buffer.from('OO')))
                  stream.write(Buffer.concat([Buffer.from('\x1b[?2004lremote$ '), bytes]));
                else stream.write(bytes);
              },
              on_retract() {},
              on_detect(detection: any) {
                const transfer = detection.confirm();
                if (transfer.type !== 'send') return;
                void (async () => {
                  const files = options.files || [{ name: 'remote.bin', data: payload }];
                  for (const [index, file] of files.entries()) {
                    const offer = await transfer.send_offer({
                      name: file.name,
                      size: file.data.length,
                      mtime: new Date(),
                      mode: 0o644,
                      files_remaining: files.length - index,
                      bytes_remaining: files
                        .slice(index)
                        .reduce((total, entry) => total + entry.data.length, 0),
                    });
                    assert.ok(offer);
                    if (file.data.length) offer.send(file.data);
                    await offer.end();
                  }
                  await transfer.close();
                })();
              },
            });
          }
          stream.on('data', (data: Buffer) => {
            const text = data.toString();
            if (!started && text.includes(mode)) {
              started = true;
              if (mode === 'rz') {
                stream.write('remote$ rz\r\n');
                stream.write(
                  Buffer.concat([Buffer.from([0x8a]), Buffer.from('rz waiting to receive.')]),
                );
                receiver.start();
              } else {
                stream.write('remote$ sz remote.bin\r\n');
                stream.write('rz\r');
                stream.write(Buffer.from([0x8a]));
                stream.write(Buffer.from(Z.Header.build('ZRQINIT').to_hex()));
              }
              return;
            }
            if (mode === 'rz') receiver.consume([...data]);
            else remoteSentry.consume([...data]);
          });
        });
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port, received, uploaded };
}

function transportContext(
  onTransfer: NonNullable<TransportContext['onTransfer']>,
  onData: TransportContext['onData'] = () => {},
): TransportContext {
  return {
    signal: new AbortController().signal,
    cols: 100,
    rows: 30,
    secret: 'test-secret',
    onData,
    onClose() {},
    onTransfer,
    verifyHost: async () => true,
  };
}

test('SSH ZMODEM: rz 上传完成后在终端打印传输统计，不显示进度弹框', async () => {
  const directory = await testDirectory('ssh-rz-');
  const payload = Buffer.from(Array.from({ length: 96 * 1024 }, (_, i) => (i * 17) & 0xff));
  const uploadFile = path.join(directory, 'upload.bin');
  await writeFile(uploadFile, payload);
  const endpoint = await startTransferServer('rz', payload);
  const progress: Array<NonNullable<SessionView['transfer']>> = [];
  let terminalOutput = '';
  const transport = await new SshAdapter(
    () => ({ upload: directory, download: directory }),
    async () => uploadFile,
  ).open(
    sshProfile({ port: endpoint.port }),
    transportContext(
      (value) => value && progress.push(value),
      (data) => (terminalOutput += data.toString()),
    ),
  );
  try {
    await transport.write(Buffer.from('rz\r'));
    await until(() => Buffer.concat(endpoint.received).length === payload.length);
    await until(() => terminalOutput.includes('ZMODEM 上传完成'));
    assert.deepEqual(Buffer.concat(endpoint.received), payload);
    assert.equal(progress.length, 0);
    assert.match(terminalOutput, /upload\.bin \| 100%/);
    assert.match(terminalOutput, /错误 0/);
    assert.match(terminalOutput, /rz waiting to receive\./);
    assert.doesNotMatch(terminalOutput, /\ufffd|B01[0-9a-f]{12}|\[ShellXu\]/);
  } finally {
    transport.close();
    await new Promise<void>((resolve) => endpoint.server.close(() => resolve()));
  }
});

test('SSH ZMODEM: sz 下载完成后在终端打印传输统计，不显示进度弹框', async () => {
  const directory = await testDirectory('ssh-sz-');
  const payload = Buffer.from(Array.from({ length: 96 * 1024 }, (_, i) => (i * 29) & 0xff));
  const endpoint = await startTransferServer('sz', payload);
  const progress: Array<NonNullable<SessionView['transfer']>> = [];
  let terminalOutput = '';
  const transport = await new SshAdapter(
    () => ({ upload: directory, download: directory }),
    async () => undefined,
  ).open(
    sshProfile({ port: endpoint.port }),
    transportContext(
      (value) => value && progress.push(value),
      (data) => (terminalOutput += data.toString()),
    ),
  );
  try {
    await transport.write(Buffer.from('sz remote.bin\r'));
    const destination = path.join(directory, 'remote.bin');
    await until(() => terminalOutput.includes('ZMODEM 下载完成'));
    assert.deepEqual(await readFile(destination), payload);
    assert.ok(terminalOutput.includes('remote$ sz remote.bin'));
    assert.ok(!terminalOutput.includes('B000000000000000'));
    assert.doesNotMatch(terminalOutput, /(?:^|[\r\n])rz\r/);
    assert.doesNotMatch(terminalOutput, /\ufffd|\[ShellXu\]/);
    assert.equal(progress.length, 0);
    assert.match(terminalOutput, /remote\.bin \| 100%/);
  } finally {
    transport.close();
    await new Promise<void>((resolve) => endpoint.server.close(() => resolve()));
  }
});

test('SSH ZMODEM: rz 一次选择多个文件逐个上传并分别记录统计', async () => {
  const directory = await testDirectory('ssh-rz-batch-');
  const files = [
    { name: 'one.bin', data: Buffer.from([0, 255, 24, 42]) },
    { name: 'empty.txt', data: Buffer.alloc(0) },
    { name: 'three.txt', data: Buffer.from('批量文件内容') },
  ];
  for (const file of files) await writeFile(path.join(directory, file.name), file.data);
  const endpoint = await startTransferServer('rz', Buffer.alloc(0));
  let output = '';
  const transport = await new SshAdapter(
    () => ({ upload: directory, download: directory }),
    async () => files.map((file) => path.join(directory, file.name)),
  ).open(
    sshProfile({ port: endpoint.port }),
    transportContext(
      () => {},
      (data) => (output += data.toString()),
    ),
  );
  try {
    await transport.write(Buffer.from('rz\r'));
    await until(() => (output.match(/ZMODEM 上传完成/g) || []).length === 3);
    assert.deepEqual(
      endpoint.uploaded.map((entry) => ({
        name: entry.name,
        data: Buffer.concat(entry.chunks),
        remaining: entry.remaining,
      })),
      files.map((file, index) => ({ ...file, remaining: files.length - index })),
    );
  } finally {
    transport.close();
    await new Promise<void>((resolve) => endpoint.server.close(() => resolve()));
  }
});

test('SSH ZMODEM: sz 一次接收多个文件，空文件与重复文件名均不覆盖', async () => {
  const directory = await testDirectory('ssh-sz-batch-');
  const files = [
    { name: 'repeat.bin', data: Buffer.from([0, 255, 24, 42]) },
    { name: 'empty.txt', data: Buffer.alloc(0) },
    { name: 'repeat.bin', data: Buffer.from('第二个文件') },
  ];
  const endpoint = await startTransferServer('sz', Buffer.alloc(0), { files });
  let output = '';
  const transport = await new SshAdapter(() => ({ upload: directory, download: directory })).open(
    sshProfile({ port: endpoint.port }),
    transportContext(
      () => {},
      (data) => (output += data.toString()),
    ),
  );
  try {
    await transport.write(Buffer.from('sz repeat.bin empty.txt repeat.bin\r'));
    await until(() => (output.match(/ZMODEM 下载完成/g) || []).length === 3);
    for (const [index, name] of ['repeat.bin', 'empty.txt', 'repeat (1).bin'].entries())
      assert.deepEqual(await readFile(path.join(directory, name)), files[index].data);
  } finally {
    transport.close();
    await new Promise<void>((resolve) => endpoint.server.close(() => resolve()));
  }
});

test('SSH ZMODEM: rz 当前目录存在同名文件时终止上传并在终端提示', async () => {
  const directory = await testDirectory('ssh-rz-duplicate-');
  const payload = Buffer.from('must not overwrite');
  const uploadFile = path.join(directory, 'upload.bin');
  await writeFile(uploadFile, payload);
  const endpoint = await startTransferServer('rz', payload, { remoteFileExists: true });
  let terminalOutput = '';
  const transport = await new SshAdapter(
    () => ({ upload: directory, download: directory }),
    async () => uploadFile,
  ).open(
    sshProfile({ port: endpoint.port }),
    transportContext(
      () => {},
      (data) => (terminalOutput += data.toString()),
    ),
  );
  try {
    await transport.write(Buffer.from('rz\r'));
    await until(() => terminalOutput.includes('当前目录有同名文件，传输已终止'));
    assert.equal(Buffer.concat(endpoint.received).length, 0);
  } finally {
    transport.close();
    await new Promise<void>((resolve) => endpoint.server.close(() => resolve()));
  }
});

test('SSH ZMODEM: sz 提前输出命令提示符时仍完成文件并恢复终端', async () => {
  const directory = await testDirectory('ssh-sz-prompt-');
  const payload = Buffer.from(Array.from({ length: 32 * 1024 }, (_, i) => (i * 31) & 0xff));
  const endpoint = await startTransferServer('sz', payload, { promptBeforeZmodemEnd: true });
  const notices: string[] = [];
  let terminalOutput = '';
  const context = transportContext(
    () => {},
    (data) => (terminalOutput += data.toString()),
  );
  context.onNotice = (notice) => notices.push(notice);
  const transport = await new SshAdapter(
    () => ({ upload: directory, download: directory }),
    async () => undefined,
  ).open(sshProfile({ port: endpoint.port }), context);
  try {
    await transport.write(Buffer.from('sz remote.bin\r'));
    const destination = path.join(directory, 'remote.bin');
    await until(() => terminalOutput.includes('ZMODEM 下载完成'));
    assert.deepEqual(await readFile(destination), payload);
    await until(() => terminalOutput.includes('remote$ '));
    assert.equal(notices.length, 0);
    assert.match(terminalOutput, /remote\.bin \| 100%/);
  } finally {
    transport.close();
    await new Promise<void>((resolve) => endpoint.server.close(() => resolve()));
  }
});
