import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SshColorStartup } from '../src/main/sshColor';

test('SSH 颜色初始化过滤分块命令回显和私有标记，保留欢迎语、中文与后续 ANSI', () => {
  for (const split of [1, 7, 10000]) {
    const filter = new SshColorStartup();
    const marker = filter.command
      .match(/printf '(.*)'\r/)![1]
      .replace('\\033', '\x1b')
      .replace('\\007', '\x07');
    const source = Buffer.from(
      `欢迎登录\r\nuser$ ${filter.command}\n${marker}user$ \x1b[34mfolder\x1b[0m`,
    );
    const result: Buffer[] = [];
    for (let at = 0; at < source.length; at += split)
      result.push(filter.push(source.subarray(at, at + split)));
    assert.equal(Buffer.concat(result).toString(), '欢迎登录\r\nuser$ \x1b[34mfolder\x1b[0m');
    assert.equal(filter.push(Buffer.from('next')).toString(), 'next');
  }
});

test('SSH 初始化无标记时超时冲刷不丢普通输出，不同连接的标记独立', () => {
  const filter = new SshColorStartup();
  assert.notEqual(filter.command, new SshColorStartup().command);
  assert.equal(filter.push(Buffer.from('普通输出')).length, 0);
  assert.equal(filter.flush().toString(), '普通输出');
  assert.equal(filter.push(Buffer.from('后续')).toString(), '后续');
});
