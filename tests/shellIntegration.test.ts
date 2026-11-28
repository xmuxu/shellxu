import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShellIntegrationParser, windowsToWslPath } from '../src/main/shellIntegration';

test('只接受带当前 nonce 的 OSC 633 并从输出移除', () => {
  const events: unknown[] = [];
  const parser = new ShellIntegrationParser('trusted', (event) => events.push(event));
  const payload = Buffer.from(JSON.stringify({ cwd: 'D:\\work' })).toString('base64');
  const first = parser.push(`before\x1b]633;SH;trusted;P;${payload}`);
  const second = parser.push(`\x07after\x1b]633;SH;forged;P;${payload}\x07`);
  assert.equal(first + second + parser.flush(), 'beforeafter');
  assert.deepEqual(events, [{ type: 'cwd', cwd: 'D:\\work', integration: 'rich' }]);
});

test('Windows 路径可转换成 WSL 路径', () => {
  assert.equal(windowsToWslPath('D:\\ProgramFiles\\ShellXu'), '/mnt/d/ProgramFiles/ShellXu');
});
