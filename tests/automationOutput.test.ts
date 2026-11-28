import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  automationOutputReducer as reduce,
  emptyAutomationOutput,
} from '../src/renderer/automationOutput';
import type { AutomationRunSnapshot, AutomationRunEvent } from '../src/shared/model';

const job = (id: string, output = ''): AutomationRunSnapshot => ({
  runId: id,
  sessionId: 'session-' + id,
  sessionName: '同名会话',
  scriptName: '脚本-' + id,
  logPath: id + '.log',
  output,
  outputCursor: output.length,
});
const print = (
  id: string,
  text: string,
  outputCursor?: number,
): Extract<AutomationRunEvent, { type: 'output' }> => ({
  type: 'output',
  runId: id,
  sessionName: '同名会话',
  scriptName: '脚本-' + id,
  source: 'script',
  text,
  outputCursor,
});

test('同名会话按运行 ID 隔离输出，切换后其他脚本继续输出不会抢走当前选择', () => {
  let state = reduce(emptyAutomationOutput, {
    type: 'load',
    runs: [job('a'), job('b')],
    activeSessionId: 'session-a',
  });
  state = reduce(state, { type: 'event', event: print('a', 'A 的中文输出\n', 8) });
  state = reduce(state, { type: 'event', event: print('b', 'B 独立输出\n', 7) });
  assert.equal(state.selectedId, 'a');
  assert.equal(state.runs[0].output, 'A 的中文输出\n');
  assert.equal(state.runs[1].output, 'B 独立输出\n');
  state = reduce(state, { type: 'select', runId: 'b' });
  state = reduce(state, { type: 'event', event: print('a', '后台继续\n', 13) });
  assert.equal(state.selectedId, 'b');
  assert.ok(!state.runs[1].output.includes('后台继续'));
});

test('从底部指定任务打开时优先选中该任务，新任务自动选中，停止后保留该任务输出', () => {
  let state = reduce(emptyAutomationOutput, {
    type: 'load',
    runs: [job('a', 'A\n'), job('b', 'B\n')],
    activeSessionId: 'session-a',
    preferredRunId: 'b',
  });
  assert.equal(state.selectedId, 'b');
  state = reduce(state, {
    type: 'event',
    event: { type: 'finished', runId: 'a', status: 'completed', message: 'A 完成' },
  });
  assert.equal(state.selectedId, 'b');
  assert.equal(state.runs[1].output, 'B\n');
  state = reduce(state, {
    type: 'event',
    event: { type: 'finished', runId: 'b', status: 'stopped', message: '用户停止' },
  });
  assert.equal(state.selectedId, 'b');
  assert.match(state.runs[1].output, /B\n[\s\S]*用户停止/);
  state = reduce(state, { type: 'event', event: { type: 'started', ...job('c') } });
  assert.equal(state.selectedId, 'c');
  assert.match(state.runs.find((run) => run.runId === 'b')!.output, /用户停止/);
});

test('重新打开的快照和同时抵达的输出按游标去重，保留真正的新内容', () => {
  let state = reduce(emptyAutomationOutput, {
    type: 'load',
    runs: [job('a', 'abc')],
    activeSessionId: 'session-a',
  });
  state = reduce(state, { type: 'event', event: print('a', 'abc', 3) });
  assert.equal(state.runs[0].output, 'abc');
  state = reduce(state, { type: 'event', event: print('a', 'cde', 5) });
  assert.equal(state.runs[0].output, 'abcde');
  state = reduce(state, { type: 'event', event: { ...print('a', '设备内容'), source: 'session' } });
  assert.equal(state.runs[0].output, 'abcde');
  state = reduce(state, {
    type: 'event',
    event: { type: 'renamed', runId: 'a', sessionName: '新标签名' },
  });
  assert.equal(state.runs[0].sessionName, '新标签名');
});
