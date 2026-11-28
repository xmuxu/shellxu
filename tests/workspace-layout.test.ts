import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adjacentSessionId,
  closeSessionPane,
  dockSessionRight,
  paneEntries,
  type WorkspaceNode,
} from '../src/renderer/workspaceLayout';

test('关闭分屏中的一个会话后压缩对应窗格并保留其他会话', () => {
  const layout: WorkspaceNode = {
    type: 'split',
    id: 'root',
    direction: 'vertical',
    ratio: 0.67,
    first: {
      type: 'split',
      id: 'left-pair',
      direction: 'vertical',
      ratio: 0.5,
      first: { type: 'pane', id: 'left', sessionId: 'session-1' },
      second: { type: 'pane', id: 'middle', sessionId: 'session-2' },
    },
    second: { type: 'pane', id: 'right', sessionId: 'session-3' },
  };

  const next = closeSessionPane(layout, 'session-3', ['session-1', 'session-2']);
  const panes = paneEntries(next).map(({ pane }) => pane);

  assert.deepEqual(
    panes.map((pane) => pane.sessionId),
    ['session-1', 'session-2'],
  );
  assert.equal(next.type, 'split');
  if (next.type === 'split') assert.equal(next.second.type, 'pane');
  assert.equal(adjacentSessionId(layout, 'session-3', ['session-1', 'session-2']), 'session-2');
});

test('关闭中间窗格后优先定位到右侧紧邻会话', () => {
  const layout: WorkspaceNode = {
    type: 'split',
    id: 'root',
    direction: 'vertical',
    ratio: 0.5,
    first: { type: 'pane', id: 'left', sessionId: 'session-1' },
    second: {
      type: 'split',
      id: 'right-pair',
      direction: 'vertical',
      ratio: 0.5,
      first: { type: 'pane', id: 'middle', sessionId: 'session-2' },
      second: { type: 'pane', id: 'right', sessionId: 'session-3' },
    },
  };
  assert.equal(adjacentSessionId(layout, 'session-2', ['session-1', 'session-3']), 'session-3');
});

test('关闭唯一窗格的会话时，自动显示另一个仍打开的会话', () => {
  const layout: WorkspaceNode = { type: 'pane', id: 'only', sessionId: 'session-1' };
  const next = closeSessionPane(layout, 'session-1', ['session-2', 'session-3']);

  assert.deepEqual(
    paneEntries(next).map(({ pane }) => pane.sessionId),
    ['session-2'],
  );
});

test('拖出当前标签时相邻标签留在左侧，拖动会话移到右侧且不复制', () => {
  const initial: WorkspaceNode = { type: 'pane', id: 'only', sessionId: 'C' };
  let n = 0;
  const result = dockSessionRight(initial, 'only', 'C', ['A', 'B', 'C'], () => 'new-' + ++n)!;
  assert.deepEqual(
    paneEntries(result.layout).map(({ pane }) => pane.sessionId),
    ['B', 'C'],
  );
  assert.equal(initial.sessionId, 'C');
  const moved = dockSessionRight(result.layout, 'only', 'A', ['A', 'B', 'C'], () => 'new-' + ++n)!;
  assert.deepEqual(
    paneEntries(moved.layout).map(({ pane }) => pane.sessionId),
    ['B', 'A', 'C'],
  );
  const c = paneEntries(moved.layout).find(({ pane }) => pane.sessionId === 'C')!.pane;
  const again = dockSessionRight(moved.layout, 'only', 'C', ['A', 'B', 'C'], () => 'new-' + ++n)!;
  assert.equal(paneEntries(again.layout).length, 3);
  assert.equal(paneEntries(again.layout).filter(({ pane }) => pane.sessionId === 'C').length, 1);
  assert.ok(!paneEntries(again.layout).some(({ pane }) => pane.id === c.id));
});

test('单标签不能复制为两个窗格；空窗格可直接接入，最多四个窗格', () => {
  const one: WorkspaceNode = { type: 'pane', id: 'only', sessionId: 'A' };
  assert.equal(dockSessionRight(one, 'only', 'A', ['A']), undefined);
  assert.equal(dockSessionRight(one, 'missing', 'B', ['A', 'B']), undefined);
  assert.equal(dockSessionRight(one, 'only', 'unknown', ['A', 'B']), undefined);
  const empty: WorkspaceNode = { type: 'pane', id: 'empty' };
  assert.equal(
    paneEntries(dockSessionRight(empty, 'empty', 'B', ['B'])!.layout)[0].pane.sessionId,
    'B',
  );
  let next: WorkspaceNode = one,
    n = 0;
  for (const id of ['B', 'C', 'D'])
    next = dockSessionRight(
      next,
      'only',
      id,
      ['A', 'B', 'C', 'D', 'E'],
      () => 'new-' + ++n,
    )!.layout;
  assert.equal(paneEntries(next).length, 4);
  assert.equal(dockSessionRight(next, 'only', 'E', ['A', 'B', 'C', 'D', 'E']), undefined);
});
