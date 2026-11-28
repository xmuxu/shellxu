import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findKeywordMatches, KeywordHighlighter } from '../src/renderer/keywordHighlighter';
import type { KeywordRule } from '../src/shared/model';

const rule = (patch: Partial<KeywordRule> = {}): KeywordRule => ({
  id: 'cde885ba-cd5f-4ba3-a5a6-327a557e46bd',
  pattern: 'error',
  color: '#ff0000',
  regex: false,
  caseSensitive: false,
  enabled: true,
  ...patch,
});

test('关键词高亮支持普通文本、大小写和禁用规则', () => {
  assert.deepEqual(findKeywordMatches('Error ERROR ok', [rule()]), [
    { start: 0, end: 5, color: '#ff0000' },
    { start: 6, end: 11, color: '#ff0000' },
  ]);
  assert.deepEqual(findKeywordMatches('Error ERROR', [rule({ caseSensitive: true })]), []);
  assert.deepEqual(findKeywordMatches('error', [rule({ enabled: false })]), []);
});

test('关键词高亮支持正则表达式并安全忽略无效和零宽匹配', () => {
  const ip = rule({ pattern: '\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b', regex: true, color: '#00ff00' });
  assert.deepEqual(findKeywordMatches('host 192.168.1.20 ready', [ip]), [
    { start: 5, end: 17, color: '#00ff00' },
  ]);
  assert.deepEqual(findKeywordMatches('text', [rule({ pattern: '[', regex: true })]), []);
  assert.deepEqual(findKeywordMatches('text', [rule({ pattern: '^', regex: true })]), []);
});

test('高亮按帧合并刷新，回看内容未变时复用装饰，缓冲区淘汰后重新定位', () => {
  const originalRequest = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const callbacks = new Map<number, FrameRequestCallback>();
  let sequence = 0;
  globalThis.requestAnimationFrame = (callback) => {
    callbacks.set(++sequence, callback);
    return sequence;
  };
  globalThis.cancelAnimationFrame = (id) => {
    callbacks.delete(id);
  };
  const flush = () => {
    const pending = [...callbacks.values()];
    callbacks.clear();
    pending.forEach((callback) => callback(0));
  };
  let scans = 0,
    decorations = 0;
  const markers: { line: number; isDisposed: boolean; dispose(): void }[] = [];
  const scratch = {};
  let cells = 0;
  const fake = {
    rows: 1,
    buffer: {
      active: {
        type: 'normal',
        baseY: 10,
        cursorY: 0,
        viewportY: 3,
        length: 11,
        getNullCell: () => {
          cells++;
          return scratch;
        },
        getLine: () => {
          scans++;
          return {
            length: 5,
            translateToString: () => 'error',
            getCell: (column: number, reusable: unknown) => {
              assert.equal(reusable, scratch);
              return { getWidth: () => 1, getChars: () => 'error'[column] };
            },
          };
        },
      },
    },
    registerMarker: (offset: number) => {
      const marker = {
        line: 10 + offset,
        isDisposed: false,
        dispose() {
          this.isDisposed = true;
        },
      };
      markers.push(marker);
      return marker;
    },
    registerDecoration: () => {
      decorations++;
      return { dispose() {} };
    },
  };
  const highlighter = new KeywordHighlighter(fake as any, [rule()]);
  try {
    for (let n = 0; n < 100; n++) highlighter.refresh();
    assert.equal(callbacks.size, 1);
    flush();
    assert.equal(decorations, 1);
    highlighter.refresh();
    flush();
    assert.equal(decorations, 1);
    markers[0].line--;
    highlighter.refresh();
    flush();
    assert.equal(decorations, 2);
    highlighter.setVisible(false);
    const hiddenScans = scans;
    for (let i = 0; i < 100; i++) highlighter.refresh();
    assert.equal(callbacks.size, 0);
    assert.equal(scans, hiddenScans);
    highlighter.setVisible(true);
    flush();
    assert.equal(decorations, 3);
    assert.equal(cells, 1);
    highlighter.setRules([]);
    flush();
    const before = scans;
    highlighter.refresh();
    flush();
    assert.equal(scans, before);
    highlighter.refresh();
    highlighter.dispose();
    assert.equal(callbacks.size, 0);
  } finally {
    highlighter.dispose();
    globalThis.requestAnimationFrame = originalRequest;
    globalThis.cancelAnimationFrame = originalCancel;
  }
});
