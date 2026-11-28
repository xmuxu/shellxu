import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { utils } from 'ssh2';
import { SshAdapter } from '../src/main/transports/ssh';
import type { TransportContext } from '../src/main/transports/types';
import { sshProfile, testDirectory } from './helpers';
import { startSshServer, until } from './ssh-server';

const context = (patch: Partial<TransportContext> = {}): TransportContext => ({
  signal: new AbortController().signal,
  cols: 100,
  rows: 30,
  secret: 'test-secret',
  onData() {},
  onClose() {},
  verifyHost: async () => true,
  ...patch,
});
test('真实 SSH：密码认证、中文输出、控制键输入和窗口调整', async () => {
  const server = await startSshServer();
  let output = '';
  try {
    const transport = await new SshAdapter().open(
      sshProfile({ port: server.port }),
      context({
        onData: (data) => {
          output += data.toString();
        },
      }),
    );
    await until(() => output.includes('你好 ShellXu'));
    await transport.write(Buffer.from('hello\x03\t\x1b[A'));
    await until(() => output.includes('hello\x03\t\x1b[A'));
    transport.resize!(132, 42);
    await until(() => server.sizes.some((s) => s.cols === 132 && s.rows === 42));
    transport.close();
  } finally {
    await server.close();
  }
});
for (const encrypted of [false, true])
  test(`真实 SSH：${encrypted ? '带口令' : '普通'}私钥认证`, async () => {
    const keys = utils.generateKeyPairSync(
      'ed25519',
      encrypted ? { passphrase: 'key-secret', cipher: 'aes256-cbc', rounds: 8 } : {},
    );
    const server = await startSshServer(keys.public);
    const file = path.join(await testDirectory('key-'), 'id_ed25519');
    await writeFile(file, keys.private);
    try {
      const transport = await new SshAdapter().open(
        sshProfile({ port: server.port, auth: 'key', privateKeyPath: file }),
        context({ secret: encrypted ? 'key-secret' : undefined }),
      );
      transport.close();
    } finally {
      await server.close();
    }
  });
test('SSH：拒绝主机指纹与取消握手不会建立终端', async () => {
  const server = await startSshServer();
  try {
    await assert.rejects(
      new SshAdapter().open(
        sshProfile({ port: server.port }),
        context({ verifyHost: async () => false }),
      ),
    );
    const abort = new AbortController();
    const opening = new SshAdapter().open(
      sshProfile({ port: server.port }),
      context({
        signal: abort.signal,
        verifyHost: async () => {
          abort.abort();
          return true;
        },
      }),
    );
    await assert.rejects(opening, /已取消连接/);
  } finally {
    await server.close();
  }
});
