/** Filters only display copies of ZMODEM headers; protocol input stays untouched. */
export class ZmodemTerminalFilter {
  private pending = Buffer.alloc(0);
  private afterHeader = false;
  private utf8Remaining = 0;
  private lineStart = true;

  flush(): Buffer {
    const pending = this.pending;
    this.pending = Buffer.alloc(0);
    if (pending.length) this.lineStart = [10, 13].includes(pending[pending.length - 1]);
    return pending;
  }

  push(input: Buffer): Buffer {
    this.pending = Buffer.concat([this.pending, input]);
    const output: number[] = [];
    while (this.pending.length) {
      const byte = this.pending[0];
      if (this.afterHeader && [13, 10, 0x8a, 0x8d, 0x11].includes(byte)) {
        this.pending = this.pending.subarray(1);
        continue;
      }
      this.afterHeader = false;
      if (this.lineStart && byte === 114) {
        const candidate = this.pending.toString('latin1');
        const preamble = /^rz\r(?:[\n\x8a])?/.exec(candidate);
        if (preamble) {
          const rest = candidate.slice(preamble[0].length);
          const header = /^\*+\x18B00[0-9a-f]{12}/i.exec(rest);
          if (header) {
            this.pending = this.pending.subarray(preamble[0].length + header[0].length);
            this.afterHeader = true;
            continue;
          }
          if (!rest || (rest.length < 64 && /^\*+(?:\x18(?:B[0-9a-f]{0,13})?)?$/i.test(rest)))
            break;
        } else if (candidate === 'r' || candidate === 'rz') break;
      }
      if (byte === 42) {
        const candidate = this.pending.toString('latin1');
        const header = /^\*+\x18B[0-9a-f]{14}/i.exec(candidate);
        if (header) {
          this.pending = this.pending.subarray(header[0].length);
          this.afterHeader = true;
          continue;
        }
        if (this.pending.length < 64 && /^\*+(?:\x18(?:B[0-9a-f]{0,13})?)?$/i.test(candidate))
          break;
      }
      this.pending = this.pending.subarray(1);
      // lrzsz emits high-bit CR/LF outside UTF-8; never remove UTF-8 continuation bytes.
      if (this.utf8Remaining && byte >= 0x80 && byte <= 0xbf) {
        this.utf8Remaining--;
      } else {
        this.utf8Remaining = 0;
        if (byte === 0x8a || byte === 0x8d) {
          this.lineStart = true;
          continue;
        }
        if (byte >= 0xc2 && byte <= 0xdf) this.utf8Remaining = 1;
        else if (byte >= 0xe0 && byte <= 0xef) this.utf8Remaining = 2;
        else if (byte >= 0xf0 && byte <= 0xf4) this.utf8Remaining = 3;
      }
      output.push(byte);
      this.lineStart = byte === 10 || byte === 13;
    }
    return Buffer.from(output);
  }
}
