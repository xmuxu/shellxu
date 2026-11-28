import { randomBytes } from 'node:crypto';
import type { Client } from 'ssh2';

// Probe a separate channel: unsupported commands/shells leave the terminal alone.
export function supportsLsColor(client: Client): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (supported: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(supported);
    };
    const timer = setTimeout(() => finish(false), 1500);
    try {
      client.exec(
        'command -v alias >/dev/null 2>&1 && command ls --color=auto -d . >/dev/null 2>&1',
        (error, stream) => {
          if (error) return finish(false);
          if (settled) {
            stream.close();
            return;
          }
          stream.resume();
          stream.stderr.resume();
          stream.on('error', () => finish(false));
          stream.on('close', (code: number) => finish(code === 0));
        },
      );
    } catch {
      finish(false);
    }
  });
}

// Hide only our own startup line through a session-specific OSC delimiter.
// Ordinary ANSI colours and subsequent output pass through byte-for-byte.
export class SshColorStartup {
  private readonly marker = `\x1b]633;ShellXuColor;${randomBytes(16).toString('hex')}\x07`;
  readonly command = ` alias ls='ls --color=auto'; printf '${this.marker.replace('\x1b', '\\033').replace('\x07', '\\007')}'\r`;
  private pending = Buffer.alloc(0);
  private done = false;
  push(data: Buffer): Buffer {
    if (this.done) return data;
    this.pending = Buffer.concat([this.pending, data]);
    const end = this.pending.indexOf(this.marker);
    if (end < 0) return this.pending.length > 65536 ? this.flush() : Buffer.alloc(0);
    const echoStart = this.pending.indexOf(" alias ls='ls --color=auto'");
    const prefixEnd =
      echoStart >= 0 && echoStart < end ? this.pending.lastIndexOf('\n', echoStart) + 1 : end;
    const result = Buffer.concat([
      this.pending.subarray(0, prefixEnd),
      this.pending.subarray(end + Buffer.byteLength(this.marker)),
    ]);
    this.done = true;
    this.pending = Buffer.alloc(0);
    return result;
  }
  flush(): Buffer {
    const result = this.pending;
    this.pending = Buffer.alloc(0);
    this.done = true;
    return result;
  }
}
