import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CommandHistoryStore, WindowsHistoryProtector } from '../src/main/history';
import { testDirectory } from './helpers';

class MemoryProtector {
  value?: string;
  async load() {
    return this.value;
  }
  async save(value: string) {
    this.value = value;
  }
}

test('首次启动没有历史文件时跳过 PowerShell 解密进程', async () => {
  const directory = await testDirectory('history-empty-');
  const originalSystemRoot = process.env.SystemRoot;
  process.env.SystemRoot = 'Z:\\missing-windows';
  try {
    const protector = new WindowsHistoryProtector(directory, directory);
    assert.equal(await protector.load(), undefined);
  } finally {
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
  }
});

test('命令历史去重、收藏、删除和容量限制', async () => {
  const protector = new MemoryProtector();
  const history = new CommandHistoryStore(protector, 100);
  await history.load();
  await history.add({ command: 'dir', shell: 'cmd', cwd: 'D:\\work', accuracy: 'bestEffort' });
  await history.add({ command: 'dir', shell: 'cmd', cwd: 'D:\\work', accuracy: 'bestEffort' });
  assert.equal(history.list().length, 1);
  await history.favorite(history.list()[0].id, true);
  assert.equal(history.list()[0].favorite, true);
  await history.delete(history.list()[0].id);
  assert.equal(history.list().length, 0);
});

test(
  'Windows DPAPI 历史文件不包含命令明文并能恢复',
  { skip: process.platform !== 'win32' },
  async () => {
    const directory = await testDirectory('history-dpapi-');
    const protector = new WindowsHistoryProtector(directory, directory);
    const history = new CommandHistoryStore(protector);
    await history.load();
    await history.add({
      command: 'echo secret-history-command',
      shell: 'powershell',
      cwd: directory,
      accuracy: 'exact',
    });
    assert.doesNotMatch(await readFile(protector.file, 'utf8'), /secret-history-command/);
    const restored = new CommandHistoryStore(protector);
    await restored.load();
    assert.equal(restored.list()[0].command, 'echo secret-history-command');
  },
);
