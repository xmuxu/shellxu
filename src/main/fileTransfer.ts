import { t } from '../shared/uiLanguage';
import { basename } from 'node:path';
import { open, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import Zmodem from 'zmodem.js';

export type FileTransferProtocol = 'xmodem' | 'ymodem' | 'zmodem';
export type TransferProgress = { transferred: number; total: number; errors?: number };
export interface FileSender {
  consume(data: Buffer): void;
  run(): Promise<void>;
  cancel(): void;
}
type Writer = (data: Buffer) => Promise<void>;

const SOH = 0x01,
  STX = 0x02,
  EOT = 0x04,
  ACK = 0x06,
  NAK = 0x15,
  CAN = 0x18,
  CRC_REQUEST = 0x43,
  SUB = 0x1a;
function crc16(data: Uint8Array) {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++)
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}
class Inbox {
  private bytes: number[] = [];
  private wake?: () => void;
  constructor(private signal: AbortSignal) {}
  push(data: Buffer) {
    this.bytes.push(...data);
    this.wake?.();
  }
  async oneOf(expected: number[], timeout = 10000): Promise<number> {
    const deadline = Date.now() + timeout;
    while (true) {
      if (this.signal.aborted) throw new Error(t('文件发送已取消'));
      const index = this.bytes.findIndex((b) => expected.includes(b) || b === CAN);
      if (index >= 0) {
        const value = this.bytes[index];
        this.bytes.splice(0, index + 1);
        if (value === CAN) throw new Error(t('接收端取消了文件传输'));
        return value;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(t('等待接收端响应超时，请确认设备已进入接收模式'));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          () => {
            this.wake = undefined;
            resolve();
          },
          Math.min(remaining, 250),
        );
        this.wake = () => {
          clearTimeout(timer);
          this.wake = undefined;
          resolve();
        };
      });
    }
  }
}

export class XYModemSender implements FileSender {
  private controller = new AbortController();
  private inbox = new Inbox(this.controller.signal);
  private errors = 0;
  constructor(
    private protocol: 'xmodem' | 'ymodem',
    private file: string,
    private write: Writer,
    private progress: (value: TransferProgress) => void,
  ) {}
  consume(data: Buffer) {
    this.inbox.push(data);
  }
  cancel() {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    void this.write(Buffer.alloc(8, CAN)).catch(() => {});
  }
  private packet(block: number, data: Buffer, useCrc: boolean) {
    const result = Buffer.alloc(3 + data.length + (useCrc ? 2 : 1));
    result[0] = data.length === 1024 ? STX : SOH;
    result[1] = block & 0xff;
    result[2] = 0xff - result[1];
    data.copy(result, 3);
    if (useCrc) {
      const crc = crc16(data);
      result.writeUInt16BE(crc, result.length - 2);
    } else result[result.length - 1] = data.reduce((sum, byte) => (sum + byte) & 0xff, 0);
    return result;
  }
  private async sendPacket(block: number, data: Buffer, useCrc: boolean) {
    for (let attempt = 0; attempt < 10; attempt++) {
      await this.write(this.packet(block, data, useCrc));
      try {
        if ((await this.inbox.oneOf([ACK, NAK], 10000)) === ACK) return;
        this.errors++;
      } catch (error) {
        this.errors++;
        if (attempt === 9) throw error;
      }
    }
    throw new Error(t('数据块 {0} 重试次数过多', block));
  }
  private async finish() {
    for (let attempt = 0; attempt < 10; attempt++) {
      await this.write(Buffer.from([EOT]));
      const reply = await this.inbox.oneOf([ACK, NAK]);
      if (reply === ACK) return;
    }
    throw new Error(t('接收端未确认文件结束'));
  }
  async run() {
    const info = await stat(this.file);
    if (!info.isFile()) throw new Error(t('只能发送普通文件'));
    const initial = await this.inbox.oneOf(
      this.protocol === 'ymodem' ? [CRC_REQUEST] : [CRC_REQUEST, NAK],
      30000,
    );
    const useCrc = initial === CRC_REQUEST;
    if (this.protocol === 'ymodem') {
      const header = Buffer.alloc(128, 0);
      const name = Buffer.from(basename(this.file), 'utf8');
      const size = Buffer.from(String(info.size));
      if (name.length + size.length + 2 > header.length)
        throw new Error(t('文件名过长，无法使用 YMODEM 发送'));
      name.copy(header);
      size.copy(header, name.length + 1);
      await this.sendPacket(0, header, true);
      await this.inbox.oneOf([CRC_REQUEST], 10000);
    }
    const handle = await open(this.file, 'r');
    try {
      const blockSize = this.protocol === 'ymodem' ? 1024 : 128;
      let block = 1;
      let position = 0;
      while (position < info.size) {
        if (this.controller.signal.aborted) throw new Error(t('文件发送已取消'));
        const data = Buffer.alloc(blockSize, SUB);
        const { bytesRead } = await handle.read(data, 0, blockSize, position);
        await this.sendPacket(block++, data, this.protocol === 'ymodem' || useCrc);
        position += bytesRead;
        this.progress({
          transferred: Math.min(position, info.size),
          total: info.size,
          errors: this.errors,
        });
      }
      await this.finish();
      if (this.protocol === 'ymodem') {
        await this.inbox.oneOf([CRC_REQUEST], 10000);
        await this.sendPacket(0, Buffer.alloc(128, 0), true);
      }
    } finally {
      await handle.close();
    }
  }
}

export class ZModemSender implements FileSender {
  private controller = new AbortController();
  private resolveSession!: (session: any) => void;
  private rejectSession!: (error: Error) => void;
  private sessionPromise: Promise<any>;
  private writeQueue = Promise.resolve();
  private sentry: any;
  constructor(
    private file: string,
    private write: Writer,
    private progress: (value: TransferProgress) => void,
  ) {
    // Create the promise before the sentry starts consuming input. Some devices
    // send ZRINIT immediately, including while the file metadata is being read.
    this.sessionPromise = new Promise((resolve, reject) => {
      this.resolveSession = resolve;
      this.rejectSession = reject;
    });
    this.sentry = new (Zmodem as any).Sentry({
      to_terminal() {},
      sender: (octets: number[]) => {
        this.writeQueue = this.writeQueue.then(() => this.write(Buffer.from(octets)));
        this.writeQueue.catch((error) => this.rejectSession(error));
      },
      on_detect: (detection: any) => {
        if (detection.get_session_role() !== 'send') {
          detection.deny();
          return;
        }
        try {
          this.resolveSession(detection.confirm());
        } catch (error) {
          this.rejectSession(error instanceof Error ? error : new Error(String(error)));
        }
      },
      on_retract: () => this.rejectSession(new Error(t('接收端撤回了 ZMODEM 握手'))),
    });
  }
  consume(data: Buffer) {
    if (!this.controller.signal.aborted) this.sentry.consume(data);
  }
  cancel() {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    void this.write(Buffer.alloc(8, CAN)).catch(() => {});
    this.rejectSession(new Error(t('文件发送已取消')));
  }
  async run() {
    const info = await stat(this.file);
    if (!info.isFile()) throw new Error(t('只能发送普通文件'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const session = await Promise.race([
      this.sessionPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(t('等待 ZMODEM 接收端超时，请先让设备进入 rz/接收模式'))),
          30000,
        );
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    const offer = await session.send_offer({
      name: basename(this.file),
      size: info.size,
      mtime: new Date(info.mtimeMs),
      mode: info.mode,
      files_remaining: 1,
      bytes_remaining: info.size,
    });
    if (!offer) throw new Error(t('接收端拒绝了文件'));
    let transferred = 0;
    for await (const chunk of createReadStream(this.file, { highWaterMark: 8192 })) {
      if (this.controller.signal.aborted) throw new Error(t('文件发送已取消'));
      offer.send(chunk);
      await this.writeQueue;
      transferred += chunk.length;
      this.progress({ transferred, total: info.size });
    }
    await offer.end();
    await this.writeQueue;
    await session.close();
    await this.writeQueue;
  }
}

export function createFileSender(
  protocol: FileTransferProtocol,
  file: string,
  write: Writer,
  progress: (value: TransferProgress) => void,
): FileSender {
  return protocol === 'zmodem'
    ? new ZModemSender(file, write, progress)
    : new XYModemSender(protocol, file, write, progress);
}
