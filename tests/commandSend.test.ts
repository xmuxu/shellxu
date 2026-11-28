import assert from 'node:assert/strict';
import test from 'node:test';
import { writeTerminalCommand } from '../src/renderer/commandSend';

test('命令窗口发送时先恢复暂停的终端输出，再发送命令', async () => {
  const calls: string[] = [];
  await writeTerminalCommand(
    { id: 'serial-1', displayPaused: true },
    'status',
    true,
    async (id) => {
      calls.push(`resume:${id}`);
    },
    async (id, data) => {
      calls.push(`write:${id}:${data}`);
    },
  );
  assert.deepEqual(calls, ['resume:serial-1', 'write:serial-1:status\r']);
});

test('未暂停时不额外恢复输出，且尊重不发送回车设置', async () => {
  const calls: string[] = [];
  await writeTerminalCommand(
    { id: 'ssh-1', displayPaused: false },
    'partial',
    false,
    async () => calls.push('resume'),
    async (id, data) => calls.push(`write:${id}:${data}`),
  );
  assert.deepEqual(calls, ['write:ssh-1:partial']);
});
