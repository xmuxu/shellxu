import { t } from '../../shared/uiLanguage';
import { SerialPort } from 'serialport';
import type { Profile } from '../../shared/model';
import type { Transport, TransportAdapter, TransportContext } from './types';

// Constructor injection also allows deterministic serial tests without physical COM hardware.
export type SerialFactory = (options: ConstructorParameters<typeof SerialPort>[0]) => SerialPort;
export class SerialAdapter implements TransportAdapter {
  readonly kind = 'serial' as const;
  constructor(private factory: SerialFactory = (options) => new SerialPort(options)) {}
  async open(profile: Profile, ctx: TransportContext): Promise<Transport> {
    if (profile.kind !== 'serial') throw new Error(t('串口配置无效'));
    if (ctx.signal.aborted) throw new Error(t('已取消连接'));
    return new Promise((resolve, reject) => {
      const port = this.factory({
        path: profile.path,
        baudRate: profile.baudRate,
        dataBits: profile.dataBits,
        stopBits: profile.stopBits,
        parity: profile.parity,
        rtscts: profile.flowControl === 'hardware',
        xon: profile.flowControl === 'software',
        xoff: profile.flowControl === 'software',
        autoOpen: false,
        lock: true,
      });
      let ready = false;
      let done = false;
      let closing: Promise<void> | undefined;
      const finish = (error?: Error) => {
        if (done) return;
        done = true;
        ctx.signal.removeEventListener('abort', abort);
        if (ready) ctx.onClose(error);
        else reject(error || new Error(t('串口已关闭')));
        if (port.isOpen) closing = new Promise<void>((resolve) => port.close(() => resolve()));
      };
      const abort = () => finish(new Error(t('已取消连接')));
      ctx.signal.addEventListener('abort', abort, { once: true });
      port.on('error', (error) => finish(error));
      port.on('close', (error?: Error) => finish(error));
      port.on('data', (data) => ctx.onData(data));
      port.open((error) => {
        if (done) {
          if (port.isOpen) port.close(() => {});
          return;
        }
        if (error) return finish(error);
        ready = true;
        resolve({
          write: (data) =>
            new Promise<void>((res, rej) => {
              if (done) return rej(new Error(t('串口已断开')));
              // write's callback only means the bytes entered the driver's queue.
              // Wait for drain before the next command/keystroke in the session
              // write queue; otherwise log-heavy devices can see many tiny
              // outstanding writes while a terminal command is being typed.
              port.write(data, (error) => {
                if (error) return rej(error);
                port.drain((drainError) => (drainError ? rej(drainError) : res()));
              });
            }),
          close: () => {
            finish();
            return closing;
          },
          pause: () => {
            port.pause();
          },
          resume: () => {
            port.resume();
          },
          sendBreak: () =>
            new Promise<void>((res, rej) => {
              port.set({ brk: true }, (error) => {
                if (error) return rej(error);
                setTimeout(() => {
                  port.set({ brk: false }, (error) => (error ? rej(error) : res()));
                }, 250);
              });
            }),
        });
      });
    });
  }
}
