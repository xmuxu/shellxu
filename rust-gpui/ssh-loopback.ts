import { utils } from 'ssh2';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { startSshServer } from '../tests/ssh-server';

async function main() {
  if (!process.argv[2])
    throw new Error(
      'Supply the Windows test executable.',
    );
  const key = utils.generateKeyPairSync('ed25519', {
    cipher: 'aes256-ctr',
    passphrase: 'test-key-passphrase',
  });
  const ztest = process.env.SHELLXU_Z_TEST === '1';
  const zdir = ztest ? fs.mkdtempSync(String.raw`\\wsl.localhost\Ubuntu\tmp\shellxu-`) : '';
  const bytes = Buffer.from(Array.from({ length: 20137 }, (_, i) => i % 256));
  let proc: ReturnType<typeof spawn> | undefined;
  let transferred = 0;
  const server = await startSshServer(key.public, (stream, data) => {
    if (!ztest) return false;
    if (proc) {
      proc.stdin!.write(data);
      return true;
    }
    const upload = data.toString() === 'TEST_Z_UPLOAD';
    if (!upload && data.toString() !== 'TEST_Z_DOWNLOAD') return false;
    if (!upload) for (const n of ['z1.bin', 'z2.bin']) fs.writeFileSync(path.join(zdir, n), bytes);
    proc = spawn('wsl.exe', upload ? ['rz', '-b'] : ['sz', '-b', 'z1.bin', 'z2.bin'], {
      cwd: zdir,
      windowsHide: true,
    });
    // Split the first ZMODEM header across SSH reads, beyond the old 120 ms timeout.
    let initial: Buffer | undefined = Buffer.alloc(0);
    const header = Buffer.from('**\x18B');
    proc.stdout!.on('data', (chunk: Buffer) => {
      if (!initial) {
        stream.write(chunk);
        return;
      }
      initial = Buffer.concat([initial, chunk]);
      const offset = initial.indexOf(header);
      if (offset < 0) return;
      stream.write(initial.subarray(0, offset + header.length));
      initial = initial.subarray(offset + header.length);
      proc!.stdout!.pause();
      const source = proc!.stdout!;
      setTimeout(() => {
        stream.write(initial!);
        initial = undefined;
        source.resume();
      }, 250);
    });
    proc.on('close', (code) => {
      proc = undefined;
      if (code !== 0) throw new Error('lrzsz failed');
      for (const n of ['z1.bin', 'z2.bin']) {
        const p = path.join(zdir, n);
        if (!fs.readFileSync(p).equals(bytes)) throw new Error('corrupt bytes');
        fs.unlinkSync(p);
      }
      transferred++;
      stream.write('Z_DONE');
    });
    return true;
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shellxu-probe-'));
  const file = path.join(dir, 'probe.key');
  try {
    fs.writeFileSync(file, key.private);
    execFileSync('icacls.exe', [file, '/inheritance:r', '/grant:r', process.env.USERNAME + ':F'], {
      windowsHide: true,
    });
    const processResult = spawn(
      process.argv[2],
      ['--ignored', '--nocapture', 'windows_ssh_confirms'],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          SHELLXU_TEST_PRIVATE_KEY: file,
          SHELLXU_TEST_SSH_PORT: String(server.port),
        },
        windowsHide: true,
      },
    );
    const [exitCode] = await once(processResult, 'exit');
    if (exitCode !== 0) process.exitCode = 1;
    else if (!server.received.join('').includes('SSH_ROUNDTRIP'))
      throw new Error('The loopback SSH server did not receive the command');
    else if (!server.sizes.some(s => s.cols === 127 && s.rows === 39)) throw new Error('SSH window change missing');
    else if (ztest && transferred !== 2) throw new Error('ZMODEM incomplete');
    else console.log('Loopback SSH round trips passed.', transferred);
  } finally {
    proc?.kill();
    await server.close();
    if (zdir) fs.rmSync(zdir, { recursive: true, force: true });
    fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
