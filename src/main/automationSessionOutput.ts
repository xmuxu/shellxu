import { AnsiTextFilter } from './logger';

const capacity = 256 * 1024;

export class AutomationSessionOutput {
  private readonly filter = new AnsiTextFilter();
  private text = '';
  private start = 0;
  private wake?: () => void;

  get cursor() {
    return this.start + this.text.length;
  }

  append(chunk: string) {
    const text = this.filter.push(chunk);
    if (!text) return;
    this.text += text;
    let drop = Math.max(0, this.text.length - capacity);
    if (drop && /[\uDC00-\uDFFF]/.test(this.text[drop])) drop++;
    this.text = this.text.slice(drop);
    this.start += drop;
    this.wake?.();
  }

  read(cursor: number) {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.cursor)
      throw new Error('Invalid session output cursor');
    if (cursor < this.start) throw new Error('Session output at this cursor has expired');
    return { text: this.text.slice(cursor - this.start), nextCursor: this.cursor };
  }

  async wait(marker: string, timeoutMs: number, cursor: number, signal: AbortSignal) {
    const check = () => {
      signal.throwIfAborted();
      const output = this.read(cursor);
      const match = output.text.indexOf(marker);
      if (match < 0) return;
      return {
        matched: true,
        text: output.text.slice(0, match),
        nextCursor: cursor + match + marker.length,
      };
    };
    const immediate = check();
    if (immediate) return immediate;
    return new Promise<ReturnType<typeof this.read> & { matched: boolean }>((resolve, reject) => {
      const settle = (timedOut: boolean) => {
        try {
          const result = check();
          if (!result && !timedOut) return;
          resolve(result ?? { matched: false, ...this.read(cursor) });
        } catch (error) {
          reject(error);
        }
        clearTimeout(timer);
        this.wake = undefined;
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => settle(false);
      const timer = setTimeout(() => settle(true), timeoutMs);
      this.wake = () => settle(false);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
