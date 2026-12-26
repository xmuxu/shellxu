import { createWriteStream, existsSync, fsync, type WriteStream } from 'node:fs';
import path from 'node:path';

export type LogTimestamp = 'none' | 'time' | 'datetime';

export function timestampPrefix(now: Date, type: 'time' | 'datetime') {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `[${type === 'datetime' ? `${date} ${time}` : time}] `;
}

export function sessionLogFilename(label: string, date = new Date()) {
  const safeLabel = label.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  const pad = (value: number) => String(value).padStart(2, '0');
  const timestamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${safeLabel}-${timestamp}.log`;
}

export function uniqueSessionLogFilename(
  label: string,
  date: Date,
  isAvailable: (filename: string) => boolean,
) {
  const filename = sessionLogFilename(label, date);
  if (isAvailable(filename)) return filename;
  const extension = path.extname(filename);
  const stem = filename.slice(0, -extension.length);
  for (let suffix = 2; ; suffix++) {
    const candidate = `${stem}-${suffix}${extension}`;
    if (isAvailable(candidate)) return candidate;
  }
}

// Stateful across transport chunks: incomplete OSC/CSI sequences must not leak into the next log write.
export class AnsiTextFilter {
  private state: 'text' | 'escape' | 'csi' | 'string' | 'stringEscape' = 'text';
  private controls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
  push(text: string) {
    let result = '';
    let index = 0;
    while (index < text.length) {
      if (this.state === 'text') {
        // Keep printable runs intact, rather than building a string node for
        // every character in every log and agent-output chunk.
        this.controls.lastIndex = index;
        const control = this.controls.exec(text);
        if (!control) return result + text.slice(index);
        result += text.slice(index, control.index);
        index = control.index;
      }
      const c = text[index++];
      const n = c.charCodeAt(0);
      switch (this.state) {
        case 'text':
          if (c === '\x1b') this.state = 'escape';
          else if (n === 0x9b) this.state = 'csi';
          else if ([0x90, 0x98, 0x9d, 0x9e, 0x9f].includes(n)) this.state = 'string';
          else if (
            (n >= 32 && n !== 127 && !(n >= 128 && n < 160)) ||
            c === '\r' ||
            c === '\n' ||
            c === '\t'
          )
            result += c;
          break;
        case 'escape':
          if (c === '[') this.state = 'csi';
          else if (']PX^_'.includes(c)) this.state = 'string';
          else if (n >= 0x30 && n <= 0x7e) this.state = 'text';
          break;
        case 'csi':
          if (n >= 0x40 && n <= 0x7e) this.state = 'text';
          break;
        case 'string':
          if (c === '\x07' || n === 0x9c) this.state = 'text';
          else if (c === '\x1b') this.state = 'stringEscape';
          break;
        case 'stringEscape':
          this.state = c === '\\' ? 'text' : 'string';
          break;
      }
    }
    return result;
  }
}
export class SessionLogger {
  private filter = new AnsiTextFilter();
  private stream: WriteStream;
  private stopped = false;
  private closing?: Promise<void>;
  private queued = 0;
  peakQueued = 0;
  private batch: string[] = [];
  private batchBytes = 0;
  private batchTimer?: NodeJS.Timeout;
  private lineStart = true;
  private flushTimer?: NodeJS.Timeout;
  private descriptor?: number;
  private fileReady = false;
  private lineHasContent = false;
  private previousCarriageReturn = false;
  private previousCarriageReturnWritten = false;
  private lineBreaks = /[\r\n]/g;
  constructor(
    readonly file: string,
    private onError: () => void,
    private timestamp: LogTimestamp = 'datetime',
    append = false,
    private printEmptyLines = true,
  ) {
    this.stream = this.createStream(append ? 'a' : 'wx');
    this.bindStream(this.stream);
  }
  private createStream(flags: 'wx' | 'a') {
    return createWriteStream(this.file, {
      flags,
      encoding: 'utf8',
      mode: 0o600,
      flush: true,
    });
  }
  private bindStream(stream: WriteStream) {
    stream.on('open', (descriptor) => {
      if (this.stream === stream) {
        this.descriptor = descriptor;
        this.fileReady = true;
      }
    });
    stream.on('close', () => {
      if (this.stream === stream) {
        this.descriptor = undefined;
        this.fileReady = false;
      }
    });
    stream.on('error', () => {
      if (this.stream === stream) this.fail();
    });
  }
  private reopenIfDeleted() {
    if (!this.fileReady || existsSync(this.file)) return;
    const previous = this.stream;
    this.descriptor = undefined;
    this.fileReady = false;
    this.stream = this.createStream('a');
    this.bindStream(this.stream);
    previous.end();
  }
  private fail() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.batchTimer);
    clearTimeout(this.flushTimer);
    this.stream.destroy();
    this.onError();
  }
  write(data: string) {
    if (this.stopped) return;
    const plain = this.addTimestamps(this.filter.push(data));
    if (!plain) return;
    const size = Buffer.byteLength(plain);
    if (this.queued + size > 4 * 1024 * 1024) {
      // Preserve already accepted writes even when the disk cannot keep up.
      void this.close();
      this.onError();
      return;
    }
    this.queued += size;
    this.peakQueued = Math.max(this.peakQueued, this.queued);
    this.batch.push(plain);
    this.batchBytes += size;
    if (this.batchBytes >= 32768 || this.batch.length >= 512) this.flushBatch();
    else this.batchTimer ??= setTimeout(() => this.flushBatch(), 8);
  }
  private flushBatch() {
    clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    if (!this.batchBytes) return;
    this.reopenIfDeleted();
    const plain = this.batch.length === 1 ? this.batch[0] : this.batch.join('');
    const size = this.batchBytes;
    this.batch.length = 0;
    this.batchBytes = 0;
    this.stream.write(plain, () => {
      this.queued -= size;
      this.scheduleFlush();
    });
  }
  private scheduleFlush() {
    if (this.stopped || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      if (this.stopped || this.descriptor === undefined) return;
      fsync(this.descriptor, (error) => {
        if (error) this.fail();
      });
    }, 17);
  }
  private addTimestamps(data: string) {
    if (this.timestamp === 'none' && this.printEmptyLines) return data;
    if (
      !this.lineStart &&
      !this.previousCarriageReturn &&
      !data.includes('\r') &&
      !data.includes('\n')
    )
      return data;
    let result = '';
    let index = 0;
    while (index < data.length) {
      const char = data[index++];
      if (this.previousCarriageReturn && char === '\n') {
        if (this.previousCarriageReturnWritten) result += char;
        this.previousCarriageReturn = false;
        this.previousCarriageReturnWritten = false;
        continue;
      }
      this.previousCarriageReturn = false;
      this.previousCarriageReturnWritten = false;
      if (char === '\r') {
        const writeTerminator = this.lineHasContent || this.printEmptyLines;
        if (writeTerminator) result += char;
        this.lineStart = true;
        this.lineHasContent = false;
        this.previousCarriageReturn = true;
        this.previousCarriageReturnWritten = writeTerminator;
        continue;
      }
      if (char === '\n') {
        if (this.lineHasContent || this.printEmptyLines) result += char;
        this.lineStart = true;
        this.lineHasContent = false;
        continue;
      }
      if (this.lineStart && this.timestamp !== 'none') {
        result += timestampPrefix(new Date(), this.timestamp);
        this.lineStart = false;
      }
      this.lineBreaks.lastIndex = index;
      const end = this.lineBreaks.exec(data)?.index ?? data.length;
      result += data.slice(index - 1, end);
      index = end;
      this.lineStart = false;
      this.lineHasContent = true;
    }
    return result;
  }
  async close() {
    if (this.stopped) return this.closing;
    this.flushBatch();
    this.stopped = true;
    clearTimeout(this.flushTimer);
    this.closing = new Promise<void>((resolve) => {
      this.stream.once('close', resolve);
      this.stream.end();
    });
    return this.closing;
  }
}
