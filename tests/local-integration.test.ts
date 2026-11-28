import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalPtyAdapter } from '../src/main/transports/localPty';
import { detectLocalShells } from '../src/main/localShells';
import { localProfile, testDirectory } from './helpers';
import type { LocalSessionMetadata, LocalShellKind } from '../src/shared/model';

test(
  '真实本地 Shell 通过 ConPTY 输出、上报退出码和命令元数据',
  {
    skip: process.platform !== 'win32' || process.env.SHELLXU_REAL_LOCAL_TEST !== '1',
    timeout: 45000,
  },
  async (context) => {
    const temporaryDirectory = await testDirectory('local-integration-');
    const available = (await detectLocalShells()).filter(
      (shell) =>
        shell.available &&
        (!process.env.SHELLXU_TEST_LOCAL_SHELL ||
          shell.kind === process.env.SHELLXU_TEST_LOCAL_SHELL),
    );
    for (const shell of available) {
      await context.test(shell.label, { timeout: 12000 }, async () => {
        const events: LocalSessionMetadata[] = [];
        let output = '';
        let exitCode: number | undefined;
        const controller = new AbortController();
        const adapter = new LocalPtyAdapter(temporaryDirectory);
        const profile = localProfile({
          shell: shell.kind,
          distribution: shell.kind === 'wsl' ? shell.distributions?.[0] || '' : '',
          cwd: '',
        });
        const done = new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            controller.abort();
            context.diagnostic(`${shell.label} output: ${JSON.stringify(output)}`);
            reject(new Error(`${shell.label} 启动或退出超时；输出：${output}`));
          }, 10000);
          void adapter
            .open(profile, {
              signal: controller.signal,
              cols: 100,
              rows: 30,
              onData: (data) => (output += data.toString('utf8')),
              onMetadata: (metadata) => events.push(metadata),
              onClose: (_error, details) => {
                clearTimeout(timeout);
                exitCode = details?.exitCode;
                resolve();
              },
              verifyHost: async () => false,
            })
            .then((transport) => {
              setTimeout(() => {
                const command = ['pwsh', 'powershell'].includes(shell.kind)
                  ? "Write-Output 'SHELLXU_REAL_LOCAL'; exit 7\r"
                  : shell.kind === 'cmd'
                    ? 'echo SHELLXU_REAL_LOCAL & exit 7\r'
                    : 'echo SHELLXU_REAL_LOCAL; exit 7\r';
                void transport.write(Buffer.from(command));
              }, 900);
            })
            .catch(reject);
        });
        await done;
        assert.match(output, /SHELLXU_REAL_LOCAL/);
        assert.equal(exitCode, 7);
        assert.ok(events.some((event) => event.type === 'commandStart'));
        const start = events.find((event) => event.type === 'commandStart');
        assert.equal(start?.accuracy, shell.kind === 'cmd' ? 'bestEffort' : 'exact');
      });
    }
    if (!process.env.SHELLXU_TEST_LOCAL_SHELL) {
      const kinds = available.map((shell) => shell.kind);
      for (const expected of ['powershell', 'cmd', 'wsl', 'gitBash'] satisfies LocalShellKind[])
        assert.ok(kinds.includes(expected), `${expected} 应在当前验收机器可用`);
    }
  },
);
