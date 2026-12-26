import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import {
  AnsiTextFilter,
  SessionLogger,
  sessionLogFilename,
  uniqueSessionLogFilename,
  timestampPrefix,
} from '../src/main/logger';
import { testDirectory } from './helpers';

test('跨分块去除 ANSI、OSC、DCS 和控制字符，保留中文与换行', () => {
  const filter = new AnsiTextFilter();
  const chunks = [
    '正常\x1b[3',
    '1m红色\x1b[0m\r\n\x1b]0;窗口',
    '标题\x1b',
    '\\内容\x1bPpayload',
    '\x1b\\结束\x00\x07',
  ];
  assert.equal(chunks.map((s) => filter.push(s)).join(''), '正常红色\r\n内容结束');
});
test('连续文本快速路径在任意分块下保留中文、代理对、空行并隔离控制序列', () => {
  const plain = '中文🚀 English\t\r\n\r\n';
  const source =
    plain +
    '\x1b[31m红色\x1b[0m\x1b]0;标题\x07正文' +
    '\x1bP隐藏🚀\x1b\\\x9b32m绿色\x9b0m\x00\x08\x7f\x90隐藏\x9c结束';
  for (let size = 1; size <= source.length; size++) {
    const filter = new AnsiTextFilter();
    let result = '';
    for (let offset = 0; offset < source.length; offset += size)
      result += filter.push(source.slice(offset, offset + size));
    assert.equal(result, plain + '红色正文绿色结束', `分块大小 ${size}`);
  }
  const text = plain.repeat(10000);
  assert.equal(new AnsiTextFilter().push(text), text);
});

test('日志文件名只包含标签名和精确到秒的本地时间', () => {
  assert.equal(
    sessionLogFilename('设备:调试', new Date(2026, 9, 17, 8, 9, 5, 678)),
    '设备_调试-20261017-080905.log',
  );
});
test('重复标签日志在同一秒内自动分配不同文件名', () => {
  const date = new Date(2026, 9, 17, 8, 9, 5, 678);
  const used = new Set<string>();
  const reserve = () => {
    const filename = uniqueSessionLogFilename('设备', date, (candidate) => !used.has(candidate));
    used.add(filename);
    return filename;
  };
  assert.equal(reserve(), '设备-20261017-080905.log');
  assert.equal(reserve(), '设备-20261017-080905-2.log');
  assert.equal(reserve(), '设备-20261017-080905-3.log');
});
test('日志使用 UTF-8 并在停止时完整落盘', async () => {
  const file = path.join(await testDirectory('logs-'), 'session.log');
  let failed = false;
  const log = new SessionLogger(file, () => {
    failed = true;
  });
  log.write('\x1b[32m你好\x1b[0m\n');
  let visible = '';
  const deadline = Date.now() + 1500;
  while (!visible.includes('你好') && Date.now() < deadline) {
    try {
      visible = await readFile(file, 'utf8');
    } catch {}
    if (!visible.includes('你好')) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.match(visible, /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] 你好\n$/);
  await log.close();
  assert.equal(await readFile(file, 'utf8'), visible);
  assert.equal(failed, false);
});
test('记录日志时文件被删除后自动重建并继续写入', async () => {
  const file = path.join(await testDirectory('log-recreate-'), 'session.log');
  let failed = false;
  const log = new SessionLogger(
    file,
    () => {
      failed = true;
    },
    'none',
  );
  const waitForText = async (expected: string) => {
    let visible = '';
    const deadline = Date.now() + 1500;
    while (!visible.includes(expected) && Date.now() < deadline) {
      try {
        visible = await readFile(file, 'utf8');
      } catch {}
      if (!visible.includes(expected)) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(visible.includes(expected), `log did not contain ${expected}`);
  };
  log.write('before deletion\n');
  await waitForText('before deletion');
  await rm(file);
  log.write('after deletion\n');
  await waitForText('after deletion');
  await log.close();
  assert.equal(await readFile(file, 'utf8'), 'after deletion\n');
  assert.equal(failed, false);
});
test('日志写入失败触发一次错误回调', async () => {
  const directory = await testDirectory('log-error-');
  let count = 0;
  const failed = new Promise<void>((resolve) => {
    const log = new SessionLogger(directory, () => {
      count++;
      resolve();
    });
    log.write('still connected');
  });
  await failed;
  assert.equal(count, 1);
});

test('日志每行固定添加日期、时分秒和毫秒', async () => {
  const directory = await testDirectory('log-timestamp-');
  const datetimeFile = path.join(directory, 'datetime.log');
  const datetimeLog = new SessionLogger(datetimeFile, () => {});
  datetimeLog.write('first\r');
  datetimeLog.write('\nsecond\n');
  await datetimeLog.close();
  assert.match(
    await readFile(datetimeFile, 'utf8'),
    /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] first\r\n\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] second\n$/,
  );
});

test('时间戳保持本地日期和毫秒格式，逐块写入不改变空行与 CRLF', async () => {
  const now = new Date(2026, 0, 2, 0, 3, 4, 5);
  assert.equal(timestampPrefix(now, 'datetime'), '[2026-01-02 00:03:04.005] ');
  assert.equal(timestampPrefix(now, 'time'), '[00:03:04.005] ');
  const directory = await testDirectory('log-spans-');
  const text = 'first\r\n\n\r\n 中文 \rnext\n尾部';
  for (const timestamp of ['none', 'time', 'datetime'] as const) {
    for (const empty of [true, false]) {
      for (const width of [1, 2, 7]) {
        const file = path.join(directory, `${timestamp}-${empty}-${width}.log`);
        const logger = new SessionLogger(
          file,
          () => assert.fail('写入失败'),
          timestamp,
          false,
          empty,
        );
        for (let i = 0; i < text.length; i += width) logger.write(text.slice(i, i + width));
        await logger.close();
        const result = (await readFile(file, 'utf8')).replace(
          /\[(?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2}\.\d{3}\] /g,
          '',
        );
        assert.equal(result, empty ? text : 'first\r\n 中文 \rnext\n尾部');
      }
    }
  }
});

test('日志空行选项默认保留，关闭后移除连续空行并正确处理 CRLF 分块', async () => {
  const directory = await testDirectory('log-empty-lines-');
  const defaultFile = path.join(directory, 'default.log');
  const defaultLogger = new SessionLogger(defaultFile, () => {}, 'none');
  defaultLogger.write('first\n\n');
  defaultLogger.write('\r\nsecond\r');
  defaultLogger.write('\n');
  await defaultLogger.close();
  assert.equal(await readFile(defaultFile, 'utf8'), 'first\n\n\r\nsecond\r\n');

  const filteredFile = path.join(directory, 'filtered.log');
  const filteredLogger = new SessionLogger(filteredFile, () => {}, 'none', false, false);
  filteredLogger.write('first\n\n');
  filteredLogger.write('\r\nsecond\r');
  filteredLogger.write('\n');
  await filteredLogger.close();
  assert.equal(await readFile(filteredFile, 'utf8'), 'first\nsecond\r\n');
});

test('磁盘积压超限时告警并保留已接收的批次', async () => {
  const file = path.join(await testDirectory('logger-limit-'), 'test.log');
  let errors = 0;
  const log = new SessionLogger(file, () => errors++, 'none');
  log.write('accepted');
  log.write('x'.repeat(4 * 1024 * 1024));
  assert.equal(errors, 1);
  await log.close();
  assert.equal(await readFile(file, 'utf8'), 'accepted');
});
