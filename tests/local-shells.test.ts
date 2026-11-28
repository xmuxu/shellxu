import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectLocalShells, parseWslDistributions } from '../src/main/localShells';

test('解析 WSL 的 UTF-16LE 发行版列表', () => {
  assert.deepEqual(parseWslDistributions(Buffer.from('\uFEFFUbuntu\r\nDebian\r\n', 'utf16le')), [
    'Ubuntu',
    'Debian',
  ]);
});

test(
  'Windows 本地 Shell 探测返回固定且安全的类型',
  { skip: process.platform !== 'win32' },
  async () => {
    const shells = await detectLocalShells();
    assert.deepEqual(
      shells.map((shell) => shell.kind),
      ['pwsh', 'powershell', 'cmd', 'wsl', 'gitBash'],
    );
    assert.equal(shells.find((shell) => shell.kind === 'cmd')?.available, true);
    assert.equal(shells.find((shell) => shell.kind === 'powershell')?.available, true);
  },
);
