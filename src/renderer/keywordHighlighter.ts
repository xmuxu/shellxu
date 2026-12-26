import type { IBufferCell, IBufferLine, IDisposable, IMarker, Terminal } from '@xterm/xterm';
import type { KeywordRule } from '../shared/model';

export type KeywordMatch = { start: number; end: number; color: string };

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findKeywordMatches(text: string, rules: KeywordRule[], limit = 200) {
  return matchCompiled(text, compileRules(rules), limit);
}

function compileRules(rules: KeywordRule[]) {
  return rules.flatMap((rule) => {
    if (!rule.enabled || !rule.pattern) return [];
    try {
      return [
        {
          expression: new RegExp(
            rule.regex ? rule.pattern : escapeRegExp(rule.pattern),
            `gu${rule.caseSensitive ? '' : 'i'}`,
          ),
          color: rule.color,
        },
      ];
    } catch {
      return [];
    }
  });
}

function matchCompiled(text: string, rules: ReturnType<typeof compileRules>, limit: number) {
  const matches: KeywordMatch[] = [];
  for (const rule of rules) {
    if (matches.length >= limit) break;
    try {
      const expression = rule.expression;
      expression.lastIndex = 0;
      for (
        let match = expression.exec(text);
        match && matches.length < limit;
        match = expression.exec(text)
      ) {
        if (!match[0].length) {
          expression.lastIndex++;
          continue;
        }
        matches.push({ start: match.index, end: match.index + match[0].length, color: rule.color });
      }
    } catch {
      // Invalid expressions are rejected when settings are saved. Ignore them
      // here as a safeguard for configurations created by older versions.
    }
  }
  return matches.sort((a, b) => a.start - b.start || a.end - b.end);
}

function cellRange(line: IBufferLine, start: number, end: number, scratch: IBufferCell) {
  let offset = 0;
  let startCell = 0;
  let endCell = 0;
  let foundStart = false;
  for (let column = 0; column < line.length; column++) {
    const cell = line.getCell(column, scratch);
    if (!cell || cell.getWidth() === 0) continue;
    const value = cell.getChars() || ' ';
    const next = offset + value.length;
    if (!foundStart && start < next) {
      startCell = column;
      foundStart = true;
    }
    if (end <= next) {
      endCell = column + cell.getWidth();
      return { x: startCell, width: Math.max(1, endCell - startCell) };
    }
    offset = next;
  }
  return { x: startCell, width: Math.max(1, line.length - startCell) };
}

export class KeywordHighlighter {
  private disposables: IDisposable[] = [];
  private rules: ReturnType<typeof compileRules>;
  private scratch: IBufferCell;
  private frame: number | undefined;
  private previousView?: { type: string; firstLine: number; lines: string[] };
  private visible = true;
  private markerLines: { marker: IMarker; line: number }[] = [];
  constructor(
    private terminal: Terminal,
    rules: KeywordRule[],
  ) {
    this.rules = compileRules(rules);
    this.scratch = terminal.buffer.active.getNullCell();
  }
  setRules(rules: KeywordRule[]) {
    this.rules = compileRules(rules);
    this.previousView = undefined;
    if (!this.rules.length) this.clear();
    this.refresh();
  }
  setVisible(visible: boolean) {
    if (this.visible === visible) return;
    this.visible = visible;
    if (!visible) {
      if (this.frame !== undefined) cancelAnimationFrame(this.frame);
      this.frame = undefined;
      this.clear();
    } else {
      this.refresh();
    }
  }
  refresh() {
    if (!this.visible || !this.rules.length) return;
    if (this.frame !== undefined) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      this.render();
    });
  }
  private render() {
    if (!this.rules.length) {
      this.clear();
      return;
    }
    const buffer = this.terminal.buffer.active;
    const firstLine = buffer.viewportY;
    const lastLine = Math.min(buffer.length, firstLine + this.terminal.rows);
    const textLines: string[] = [];
    for (let lineNumber = firstLine; lineNumber < lastLine; lineNumber++) {
      textLines.push(buffer.getLine(lineNumber)?.translateToString(true) || '');
    }
    const previous = this.previousView;
    if (
      previous?.type === buffer.type &&
      previous.firstLine === firstLine &&
      previous.lines.length === textLines.length &&
      textLines.every((line, index) => line === previous.lines[index]) &&
      this.markerLines.every(({ marker, line }) => !marker.isDisposed && marker.line === line)
    )
      return;
    this.clear();
    this.previousView = { type: buffer.type, firstLine, lines: textLines };
    const cursorLine = buffer.baseY + buffer.cursorY;
    let remaining = 200;
    for (let lineNumber = firstLine; lineNumber < lastLine && remaining > 0; lineNumber++) {
      const line = buffer.getLine(lineNumber);
      if (!line) continue;
      const text = textLines[lineNumber - firstLine];
      const matches = matchCompiled(text, this.rules, remaining);
      if (!matches.length) continue;
      const marker = this.terminal.registerMarker(lineNumber - cursorLine);
      if (!marker) continue;
      this.disposables.push(marker);
      this.markerLines.push({ marker, line: lineNumber });
      for (const match of matches) {
        const range = cellRange(line, match.start, match.end, this.scratch);
        const decoration = this.terminal.registerDecoration({
          marker,
          x: range.x,
          width: range.width,
          foregroundColor: match.color,
          layer: 'top',
        });
        if (decoration) this.disposables.push(decoration);
      }
      remaining -= matches.length;
    }
  }
  clear() {
    this.previousView = undefined;
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    this.markerLines = [];
  }
  dispose() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.clear();
  }
}
