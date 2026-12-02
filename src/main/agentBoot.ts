import { t } from '../shared/uiLanguage';
import { setTimeout as delay } from 'node:timers/promises';
import { AnsiTextFilter } from './logger';

type BootOptions = {
  key: string;
  intervalMs: number;
  repeatTimeoutMs: number;
  stopText: string;
  successText?: string;
  successTimeoutMs: number;
};

function watchText(text: string) {
  const signal = new AbortController();
  let tail = '';
  return {
    signal: signal.signal,
    feed(chunk: string) {
      if (signal.signal.aborted) return;
      const combined = tail + chunk;
      if (combined.includes(text)) signal.abort();
      else tail = text.length > 1 ? combined.slice(1 - text.length) : '';
    },
  };
}

export async function rebootIntoUboot(
  options: BootOptions,
  io: {
    signal: AbortSignal;
    write(text: string): Promise<void>;
    observe(receive: (text: string) => void): () => void;
  },
) {
  const started = performance.now();
  type Status =
    | 'entered_uboot'
    | 'enter_sent'
    | 'stop_timeout'
    | 'success_timeout'
    | 'cancelled'
    | 'write_failed';
  let phase: 'reboot' | 'repeat' | 'enter' | 'verify' = 'reboot';
  let keyWrites = 0;
  let rebootSent = false;
  let enterSent = false;
  const stop = watchText(options.stopText);
  const success = options.successText ? watchText(options.successText) : undefined;
  let match = stop;
  const filter = new AnsiTextFilter();
  const unobserve = io.observe((text) => match.feed(filter.push(text)));
  const result = (status: Status, error?: string) => ({
    status,
    phase,
    keyWrites,
    rebootSent,
    enterSent,
    stopMatched: stop.signal.aborted,
    successMatched: success?.signal.aborted ?? false,
    elapsedMs: Math.round(performance.now() - started),
    ...(error ? { error } : {}),
  });
  const write = async (text: string, timeout = 5000) => {
    io.signal.throwIfAborted();
    const timer = new AbortController();
    try {
      await Promise.race([
        io.write(text),
        delay(timeout, undefined, { signal: AbortSignal.any([io.signal, timer.signal]) }).then(
          () => {
            throw new Error(t('SERIAL_WRITE_TIMEOUT: 串口写入未在时限内完成'));
          },
        ),
      ]);
    } finally {
      timer.abort();
    }
  };
  const wait = (target: AbortSignal, ms: number) =>
    delay(ms, undefined, { signal: AbortSignal.any([io.signal, target]) }).catch((error) => {
      if (!target.aborted && !io.signal.aborted) throw error;
    });

  try {
    await write('reboot\r');
    rebootSent = true;
    phase = 'repeat';
    const deadline = performance.now() + options.repeatTimeoutMs;
    while (!stop.signal.aborted) {
      io.signal.throwIfAborted();
      const now = performance.now();
      const remaining = deadline - now;
      if (remaining <= 0) return result('stop_timeout');
      await write(options.key, Math.min(5000, remaining));
      keyWrites++;
      const sleep = Math.min(deadline, now + options.intervalMs) - performance.now();
      if (sleep > 0 && !stop.signal.aborted) await wait(stop.signal, sleep);
    }
    phase = 'enter';
    // Arm before writing Enter so an immediate device response is included.
    if (success) match = success;
    await write('\r');
    enterSent = true;
    if (!success) return result('enter_sent');
    phase = 'verify';
    if (!success.signal.aborted) await wait(success.signal, options.successTimeoutMs);
    io.signal.throwIfAborted();
    return result(success.signal.aborted ? 'entered_uboot' : 'success_timeout');
  } catch (error) {
    const reason: unknown = io.signal.aborted ? io.signal.reason : error;
    const message = reason instanceof Error ? reason.message : String(reason);
    return result(io.signal.aborted ? 'cancelled' : 'write_failed', message);
  } finally {
    unobserve();
  }
}
