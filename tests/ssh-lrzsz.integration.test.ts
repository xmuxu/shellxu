import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { connect as connectTcp } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { utils } from 'ssh2';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SshAdapter } from '../src/main/transports/ssh';
import { AnsiTextFilter } from '../src/main/logger';
import type { TransportContext } from '../src/main/transports/types';
import { sshProfile, testDirectory } from './helpers';
import { until } from './ssh-server';

const enabled = process.env.SHELLXU_TEST_LRZSZ === '1';
const bashQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
function wsl(script: string) {
  const result = spawnSync('wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-lc', script], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'WSL 命令失败');
  return result.stdout.trim();
}
async function waitForPort(port: number, child: ReturnType<typeof spawn>, getOutput: () => string) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(`临时 sshd 退出 (${child.exitCode})：${getOutput()}`);
    const connected = await new Promise<boolean>((resolve) => {
      const socket = connectTcp(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (connected) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('临时 WSL SSH 服务未启动');
}

test('真实 lrzsz over SSH：rz 上传与 sz 下载', { skip: !enabled }, async () => {
  const id = randomUUID().replaceAll('-', '');
  const remoteDirectory = `/tmp/shellxu-lrzsz-${id}`;
  const sshDirectory = `${remoteDirectory}/ssh`;
  const testFiles = await testDirectory('lrzsz-');
  const uploadFile = path.join(testFiles, 'upload.bin');
  const downloadDirectory = path.join(testFiles, 'downloads');
  const payload = Buffer.from(
    Array.from({ length: 192 * 1024 }, (_, index) => (index * 47) & 0xff),
  );
  await writeFile(uploadFile, payload);
  const key = utils.generateKeyPairSync('ed25519');
  const privateKeyPath = path.join(testFiles, 'id_ed25519');
  await writeFile(privateKeyPath, key.private);
  const username = wsl('id -un');
  const port = 42000 + (Number.parseInt(id.slice(0, 4), 16) % 18000);
  let sshd: ReturnType<typeof spawn> | undefined;
  let transport: Awaited<ReturnType<SshAdapter['open']>> | undefined;
  let sshdOutput = '';
  try {
    wsl(
      `set -e; mkdir -p ${bashQuote(sshDirectory)}; chmod 700 ${bashQuote(sshDirectory)}; ` +
        `ssh-keygen -q -t ed25519 -N '' -f ${bashQuote(`${sshDirectory}/host`)}; ` +
        `printf '%s\\n' ${bashQuote(key.public)} > ${bashQuote(`${sshDirectory}/authorized_keys`)}; ` +
        `chmod 600 ${bashQuote(`${sshDirectory}/authorized_keys`)}; ` +
        `printf '%s\\n' ` +
        [
          `Port ${port}`,
          'ListenAddress 0.0.0.0',
          `HostKey ${sshDirectory}/host`,
          `PidFile ${sshDirectory}/sshd.pid`,
          `AuthorizedKeysFile ${sshDirectory}/authorized_keys`,
          `AllowUsers ${username}`,
          'PubkeyAuthentication yes',
          'PasswordAuthentication no',
          'KbdInteractiveAuthentication no',
          'UsePAM no',
          'StrictModes no',
          'LogLevel ERROR',
        ]
          .map((line) => bashQuote(line))
          .join(' ') +
        ` > ${bashQuote(`${sshDirectory}/sshd_config`)}; ` +
        `/usr/sbin/sshd -t -f ${bashQuote(`${sshDirectory}/sshd_config`)}`,
    );
    sshd = spawn(
      'wsl.exe',
      ['-d', 'Ubuntu', '--exec', '/usr/sbin/sshd', '-D', '-e', '-f', `${sshDirectory}/sshd_config`],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    sshd.stdout?.on('data', (chunk) => (sshdOutput += chunk.toString()));
    sshd.stderr?.on('data', (chunk) => (sshdOutput += chunk.toString()));
    try {
      await waitForPort(port, sshd, () => sshdOutput);
    } catch (error) {
      const diagnostics = wsl(
        `ss -tlpn | grep ':${port} ' || true; ps -ef | grep '[s]shd -D' || true; ` +
          `cat ${bashQuote(`${sshDirectory}/sshd_config`)}`,
      );
      throw new Error(
        `${error instanceof Error ? error.message : error}: ${sshdOutput}\n${diagnostics}`,
      );
    }

    let terminalOutput = '';
    const context: TransportContext = {
      signal: new AbortController().signal,
      cols: 100,
      rows: 30,
      onData: (data) => (terminalOutput += data.toString('latin1')),
      onClose() {},
      verifyHost: async () => true,
    };
    transport = await new SshAdapter(
      () => ({ upload: testFiles, download: downloadDirectory }),
      async () => uploadFile,
    ).open(
      sshProfile({
        host: '127.0.0.1',
        port,
        username,
        auth: 'key',
        privateKeyPath,
      }),
      context,
    );
    const historyMarker = `HISTORY_${id.slice(0, 8)}`;
    await transport.write(Buffer.from(`HISTFILE=/dev/null; printf '${historyMarker}\\n'\r`));
    const historyLines = () =>
      new AnsiTextFilter()
        .push(terminalOutput)
        .replaceAll('\r', '')
        .split('\n')
        .filter((line) => line === historyMarker).length;
    await until(() => historyLines() === 1, '远端 Shell 命令未执行');
    await transport.write(Buffer.from('\x1b[A\r'));
    await until(() => historyLines() === 2, 'SSH 原生方向键未重跑历史命令');
    await transport.write(
      Buffer.from(
        `mkdir -p ${remoteDirectory}/color-dir; touch ${remoteDirectory}/plain-file; ls ${remoteDirectory}\r`,
      ),
    );
    await until(
      () => /\x1b\[[0-9;]*mcolor-dir/.test(terminalOutput),
      '真实 SSH 彩色目录列表未输出',
    );
    assert.match(terminalOutput, /\x1b\[[0-9;]*mcolor-dir/);
    assert.ok(!terminalOutput.includes('ShellXuColor;'), '初始化标记不能进入终端或日志');
    await transport.write(
      Buffer.from(`mkdir -p ${remoteDirectory} && cd ${remoteDirectory} && rz -y\r`),
    );
    await until(() => terminalOutput.includes('upload.bin | 100%'));
    const uploaded = wsl(`base64 -w0 ${bashQuote(`${remoteDirectory}/upload.bin`)}`);
    assert.deepEqual(Buffer.from(uploaded, 'base64'), payload);
    await until(
      () => terminalOutput.slice(terminalOutput.indexOf('upload.bin | 100%')).includes('$ '),
      '上传结束后未返回提示符',
    );

    const downloadSize = 16 * 1024 * 1024;
    const downloadPayload = Buffer.allocUnsafe(downloadSize);
    for (let index = 0; index < downloadSize; index++) downloadPayload[index] = (index * 13) & 0xff;
    const generator =
      `open(${JSON.stringify(`${remoteDirectory}/download.bin`)}, "wb").write(` +
      `bytes((i * 13) & 255 for i in range(${downloadSize})))`;
    wsl(`python3 -c ${bashQuote(generator)}`);
    await transport.write(Buffer.from(`sz ${remoteDirectory}/download.bin\r`));
    await until(
      () => terminalOutput.includes('download.bin | 100%'),
      '大文件 ZMODEM 下载未完成',
      60000,
    );
    assert.deepEqual(await readFile(path.join(downloadDirectory, 'download.bin')), downloadPayload);
    assert.ok(!terminalOutput.includes('B000000000000000'));
  } finally {
    transport?.close();
    sshd?.kill();
    try {
      wsl(
        `test ! -f ${bashQuote(`${sshDirectory}/sshd.pid`)} || kill -TERM "$(cat ${bashQuote(`${sshDirectory}/sshd.pid`)})"; sleep 0.2`,
      );
      wsl(`rm -rf -- ${bashQuote(remoteDirectory)}`);
    } catch {}
  }
});
